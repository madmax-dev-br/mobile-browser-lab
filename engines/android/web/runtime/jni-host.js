import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { ACCESSORS as HIDDEN_ACCESSORS, hiddenReflection } from './hidden-members.js?v=c69b9d5d6e0e';
import { constantField, nonConstantField } from './framework-constants.js?v=c69b9d5d6e0e';
import { JavaException } from './apk-runtime.js?v=c69b9d5d6e0e';
import { JNI_FUNCTIONS } from './jni-function-table.js?v=c69b9d5d6e0e';
import { buildElfDescriptor } from './native-descriptor.js?v=c69b9d5d6e0e';
import { parseSignature, bitsDouble, bitsFloat, doubleBits, floatBits } from './host-contract.js?v=c69b9d5d6e0e';
import { NativeLinker, LinkError } from './native-linker.js?v=c69b9d5d6e0e';
import { hostFunction, hostFunctions } from './wasm-host-function.js?v=c69b9d5d6e0e';
import { parseWasm } from './wasm-dylink.js?v=c69b9d5d6e0e';
import { formatVersion, isUnreleased, nightlyCommit } from './rn-version.js?v=c69b9d5d6e0e';
import { BUCKET, inBucket } from './time-breakdown.js?v=c69b9d5d6e0e';
import { Blocked } from './scheduler.js?v=c69b9d5d6e0e';
import { registerWasmMemory, registerNativeHeap } from './unsafe-native.js?v=c69b9d5d6e0e';
import { installDirectBuffers } from './direct-buffers.js?v=c69b9d5d6e0e';
import { writeSkPath } from './skia-path-layout.js?v=c69b9d5d6e0e';
import { createFileSyscalls, SYSCALLS } from './native-file-syscalls.js?v=c69b9d5d6e0e';
import { createPosixFileSyscalls, POSIX_SYSCALLS } from './native-posix-files.js?v=c69b9d5d6e0e';
import { withVariants } from './native-provider-variants.js?v=c69b9d5d6e0e';

// JNI -> WebAssembly bridge.
//
// Native library provider: the *lab* supplies verified WebAssembly modules per (library name, ABI "wasm32"); nothing is ever taken from an APK.
// The modules are relocatable shared libraries in the WebAssembly dynamic-linking convention and are linked by NativeLinker (src/native-linker.js)
// into ONE linear memory and ONE function table per process, the way Android's linker places .so files in one address space; libc/libc++/libc++abi
// are a single base module (libc++_shared.so) shared by all of them, so C++ objects, RTTI, exceptions and jsi::Runtime pointers cross library borders.
// System.loadLibrary(name) / System.load(path) / Runtime.nativeLoad resolve the file name against the app's virtual lib directory, where the
// provider's modules are mounted as ELF descriptors (SONAME + DT_NEEDED, so SoLoader loads dependencies first, in order), then:
//   1. link the library and its DT_NEEDED closure (symbols resolved across libraries in DT_NEEDED order; unresolved ones fail explicitly),
//   2. the first time, build the process JNIEnv/JavaVM in the shared memory: JNIEnv* -> { functions* } with the 235 JNINativeInterface_ slots, each
//      slot a table entry whose body is a JS function over the VM heap (signatures generated from jni.h, scripts/generate-jni-table.py),
//   3. call that library's own JNI_OnLoad(JavaVM*, NULL) (once per library, only for libraries the app loads itself, as ART does) and require a
//      supported version,
//   4. bind `native` Java methods through RegisterNatives or the Java_<class>_<method>[__<signature>] export naming rules.
// A native method with no binding still raises UnsatisfiedLinkError; a JNI function this bridge has not implemented fails with a JNI-specific
// APKError. Handles: local refs live for the duration of a native call (frames), global/weak refs until deleted (no GC, so weak == strong).
//
// ABI: wasm32; jint=i32, jlong=i64 (BigInt in JS), jfloat=f32, jdouble=f64, pointers and jobject/jmethodID/jfieldID handles = i32. The base module
// provides memory management (malloc/free) for the bridge.

const JNI_OK = 0, JNI_ERR = -1, JNI_EVERSION = -3;
const VERSIONS = new Set([0x10001, 0x10002, 0x10004, 0x10006, 0x10008]);
const GLOBAL_BASE = 0x40000000, WEAK_BASE = 0x60000000;
const PRIMITIVES = [['Boolean', 'Z', 1], ['Byte', 'B', 1], ['Char', 'C', 2], ['Short', 'S', 2], ['Int', 'I', 4], ['Long', 'J', 8], ['Float', 'F', 4], ['Double', 'D', 8]];
const mangle = text => { let out = ''; for (const ch of text) { if (ch === '/') out += '_'; else if (ch === '_') out += '_1'; else if (ch === ';') out += '_2'; else if (ch === '[') out += '_3'; else if (/[A-Za-z0-9]/.test(ch)) out += ch; else out += '_0' + ch.charCodeAt(0).toString(16).padStart(4, '0'); } return out; };
const sanitizeAlias = type => type.replace(/\$\$ldr\d+;$/, ';');

/** Soname of the base module: Emscripten's musl libc + LLVM libc++/libc++abi/libunwind, the one C/C++ runtime every native library shares. */
export const BASE_SONAME = 'libc++_shared.so';

/** Lab-controlled registry of WebAssembly native libraries. `add` verifies the pinned SHA-256 before compiling; there is no API that accepts APK bytes. */
export function briefValue(r, type, value) {
  try {
    if (value === null || value === undefined) return 'null';
    if (type === 'J') return `${value}L`; if (type !== 'L' && !type.startsWith('L') && !type.startsWith('[')) return String(value);
    if (typeof value === 'string') return JSON.stringify(value.slice(0, 120));
    const o = r.object(value);
    if (o.type === 'Ljava/lang/String;') return JSON.stringify(r.stringCharacters(value).slice(0, 120));
    if (o.type === '[Ljava/lang/String;') { const items = r.array(value).elements.map(e => e === null ? 'null' : r.stringCharacters(e)); return `String[${items.length}]${JSON.stringify(items).slice(0, Number(globalThis.process?.env?.APKWEB_JNI_TRACE_WIDTH ?? 900))}`; }
    const name = String(o.type).replace(/^L|;$/g, '').split('/').pop();
    if (/^Readable(Native)?(Map|Array)$/.test(name)) {   // the data a JS call carried: ReadableNativeMap/Array.toString() lists it
      const text = r.dispatch({ owner: o.type, name: 'toString', parameters: [], result: 'Ljava/lang/String;', signature: '()Ljava/lang/String;' }, [value], 'virtual');
      return `${name}${JSON.stringify(r.stringCharacters(text).slice(0, Number(globalThis.process?.env?.APKWEB_JNI_TRACE_WIDTH ?? 900)))}`;
    }
    return `${name}@${value.ref}`;
  } catch { return '?'; }
}

const JNI_TRACE = globalThis.process?.env?.APKWEB_JNI_TRACE ? new RegExp(globalThis.process.env.APKWEB_JNI_TRACE) : null;
let nativeTraced = 0;

export class NativeLibraryProvider {
  constructor({ abi = 'wasm32' } = {}) { this.abi = abi; this.modules = new Map(); this.unavailable = new Map(); }
  /** `hostImports(bridge, soname)` may supply imports the linker does not (a library's own host module, e.g. apkweb_sqlcipher): { module: { name: fn } }. Lab code only, never from an APK. */
  async add({ soname, wasm, sha256, needed = null, provenance = null, hostImports = null, apkSha256 = null }) {
    if (!/^lib[\w.+-]+\.so$/.test(soname)) throw new APKError(`Invalid native library name ${soname}`);
    if (!/^[0-9a-f]{64}$/i.test(sha256 ?? '')) throw new APKError(`Native library ${soname} needs a pinned SHA-256`);
    const bytes = wasm instanceof Uint8Array ? wasm : new Uint8Array(wasm);
    const actual = [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (actual !== sha256.toLowerCase()) throw new APKError(`Native library ${soname} does not match its pinned SHA-256 (expected ${sha256}, got ${actual})`, { kind: 'native-library-hash-mismatch' });
    const parsed = parseWasm(bytes, { forLinker: true });
    if (!parsed.dylink) throw new APKError(`Native library ${soname} is not a relocatable wasm32 shared library (no dylink.0 section)`, { kind: 'native-library-format' });
    // DT_NEEDED is what the module's own dylink.0 section says (link order); a provenance record that disagrees is stale
    if (needed && JSON.stringify(needed) !== JSON.stringify(parsed.dylink.needed)) throw new APKError(`Native library ${soname}: provenance DT_NEEDED ${JSON.stringify(needed)} differs from the module's ${JSON.stringify(parsed.dylink.needed)}`, { kind: 'native-library-format' });
    needed = parsed.dylink.needed;
    const module = await WebAssembly.compile(bytes);
    this.unavailable.delete(soname);
    this.modules.set(soname, withVariants(this.modules.get(soname), { soname, abi: this.abi, bytes, sha256: actual, module, parsed, needed, provenance, hostImports, apkSha256, requires: provenance?.requires ?? null, descriptor: buildElfDescriptor({ soname, needed, wasmSha256: actual }) }));
    return this;
  }
  has(soname) { return this.modules.has(soname); }
  get(soname) { return this.modules.get(soname) ?? null; }
  /** The lab knows this library is needed but has no matching build: loading it raises this explicit UnsatisfiedLinkError instead of the generic JNI-required one. */
  markUnavailable(soname, { message, details = {} }) { this.unavailable.set(soname, { message, details }); return this; }
}

const ENOSYS = 38, EBADF = 8;

function createHostImport(owner, fallbackProvider, linker, module, name, soname) {
  const memory = () => linker.memory.buffer;
  const prov = owner.bridge?.provider ?? fallbackProvider;
  const owned = prov?.get(soname)?.hostImports;
  if (owned) {
    const cache = owner.hostImportsOf ??= new Map();
    const own = cache.get(soname) ?? (cache.set(soname, owned(owner.bridge ?? { linker }, soname)), cache.get(soname));
    if (own[module]?.[name]) return own[module][name];
  }
  if (module === 'apkweb_android' && name === 'api_level') return () => owner.bridge.runtime.apiLevel;   // android_get_device_api_level() of lab-built libraries (scripts/wasm/androidx/api-level-compat.c)
  if (module === 'wasi_snapshot_preview1') {
    switch (name) {
      case 'proc_exit': return code => { throw new APKError(`${soname} called exit(${code})`, { kind: 'native-exit', code }); };
      case 'environ_sizes_get': return (count, size) => { const v = new DataView(memory()); v.setUint32(count, 0, true); v.setUint32(size, 0, true); return 0; };
      case 'environ_get': return () => 0;
      case 'args_sizes_get': return (count, size) => { const v = new DataView(memory()); v.setUint32(count, 0, true); v.setUint32(size, 0, true); return 0; };
      case 'args_get': return () => 0;
      case 'clock_time_get': return (_id, _precision, out) => { new DataView(memory()).setBigUint64(out, BigInt(Math.round(performance.now() * 1e6)), true); return 0; };
      case 'clock_res_get': return (_id, out) => { new DataView(memory()).setBigUint64(out, 1000n, true); return 0; };
      case 'random_get': return (ptr, length) => { for (let done = 0; done < length; done += 65536) globalThis.crypto.getRandomValues(new Uint8Array(memory(), ptr + done, Math.min(65536, length - done))); return 0; };
      case 'fd_close': return () => 0;
      case 'fd_seek': return () => 70;
      case 'fd_fdstat_get': case 'fd_read': case 'fd_sync': return () => EBADF;
      case 'fd_write': return (fd, iovs, count, written) => {
        if (fd !== 1 && fd !== 2) return EBADF;
        const v = new DataView(memory()), bytes = new Uint8Array(memory()); let total = 0, text = '';
        for (let i = 0; i < count; i++) { const at = v.getUint32(iovs + i * 8, true), len = v.getUint32(iovs + i * 8 + 4, true); text += new TextDecoder().decode(bytes.subarray(at, at + len)); total += len; }
        v.setUint32(written, total, true); text = text.trimEnd();
        const logged = fd === 2 ? /^([VDIWEF])\/([^:\n]*): ([\s\S]*)$/.exec(text) : null;
        owner.bridge?.runtime?.record(logged ? `LOG ${logged[1]} ${logged[2]}: ${logged[3]}` : `NATIVE ${fd === 1 ? 'stdout' : 'stderr'}: ${text}`); return 0;
      };
      default: return undefined;
    }
  }
  if (module === 'GOT.func') { // functions whose *address* the base takes
    if (name === 'emscripten_console_trace') return hostFunction(['i32'], null, ptr => { const b = new Uint8Array(memory()); let end = ptr; while (b[end]) end++; owner.bridge?.runtime?.record(`LOG E native: ${decodeModifiedUtf8(b.subarray(ptr, end))}`); });
    return undefined;
  }
  if (module === 'env') {
    // Emscripten runtime hooks of the base module. There is no stack unwinder in WebAssembly, so _Unwind_Backtrace reports an empty stack.
    if (name === 'emscripten_notify_memory_growth') return () => {};
    if (name === '_Unwind_Backtrace') return () => 5; // _URC_END_OF_STACK: no frames are available
    if (name === '_dlopen_js' || name === '_dlsym_js') return () => 0; // dlopen/dlsym from native code: no library is loadable by name at run time (the process links its libraries up front), so they fail, as dlopen of a missing library does (Conscrypt probes libandroidio.so this way)
    if (name.startsWith('__syscall_')) return () => -ENOSYS; // an honest "function not implemented", never a made-up success
  }
  return undefined;
}
function createOverride(owner, name, type) {
  const isFile = SYSCALLS[name] !== undefined, wanted = isFile ? SYSCALLS[name] : POSIX_SYSCALLS[name];
  if (!wanted || !type) return undefined;
  if (wanted.params.join() !== type.params.join() || wanted.result !== (type.results[0] ?? null)) return undefined;   // a different signature is not the libc function
  if (isFile) { owner.needsFileSyscalls = true; if (owner.bridge !== null) owner.bridge._ensureFileSyscalls(); }
  return hostFunction(type.params, type.results[0] ?? null, (...args) => owner.bridge._callOverride(name, isFile, args));
}
function installEnvTable(owner, linker, lib) {
  const slots = JNI_FUNCTIONS.length, base = linker.allocTableSlots(slots);
  const tablePtr = lib.malloc(slots * 4), envPtr = lib.malloc(4), invokePtr = lib.malloc(9 * 4), vmPtr = lib.malloc(4);
  const view = () => new DataView(lib.memory.buffer);
  const specs = [], specTargets = [];
  let v = view();
  for (let slot = 0; slot < slots; slot++) {
    const [name, params, result] = JNI_FUNCTIONS[slot];
    if (name === 'reserved') { v.setUint32(tablePtr + slot * 4, 0, true); continue; }
    const fn = (...args) => {
      const h = lib.jniHandlers?.[name];
      if (!h) throw new APKError(`JNI function ${name} is not implemented by this bridge`, { kind: 'jni-unimplemented', function: name });
      return owner.bridge._guardCall(name, () => h(...args));
    };
    specs.push({ params, result, fn });
    specTargets.push(base + slot);
    v.setUint32(tablePtr + slot * 4, base + slot, true);
  }
  v.setUint32(envPtr, tablePtr, true);
  // JavaVM invoke interface: reserved x3, DestroyJavaVM, AttachCurrentThread, DetachCurrentThread, GetEnv, AttachCurrentThreadAsDaemon
  const invokeEntries = [
    [3, ['i32'], 'i32', () => JNI_ERR],
    [4, ['i32', 'i32', 'i32'], 'i32', (_vm, penv) => { view().setUint32(penv, envPtr, true); return JNI_OK; }],
    [5, ['i32'], 'i32', () => JNI_OK],
    [6, ['i32', 'i32', 'i32'], 'i32', (_vm, penv, version) => { if (!VERSIONS.has(version)) { view().setUint32(penv, 0, true); return JNI_EVERSION; } view().setUint32(penv, envPtr, true); return JNI_OK; }],
    [7, ['i32', 'i32', 'i32'], 'i32', (_vm, penv) => { view().setUint32(penv, envPtr, true); return JNI_OK; }],
  ];
  const invokeBase = linker.allocTableSlots(invokeEntries.length);
  for (let i = 0; i < invokeEntries.length; i++) {
    const [slot, params, result, fn] = invokeEntries[i];
    specs.push({ params, result, fn });
    specTargets.push(invokeBase + i);
    v.setUint32(invokePtr + slot * 4, invokeBase + i, true);
  }
  const wrapped = hostFunctions(specs);
  for (let i = 0; i < wrapped.length; i++) lib.table.set(specTargets[i], wrapped[i]);
  v.setUint32(vmPtr, invokePtr, true);
  Object.assign(lib, { envPtr, vmPtr });
}

export class JniBridge {
  /**
   * Pre-links a single-use fresh NativeLinker process with platform wasm32 libraries (e.g. libc++_shared.so + libjavacrypto.so closure)
   * and its JNIEnv/JavaVM table during Worker idle time, without calling JNI_OnLoad. Consumed at most once by one JniBridge.
   */
  static prewarmProcess(provider, preload = ['libjavacrypto.so']) {
    if (!provider?.has?.(BASE_SONAME)) return null;
    const closure = new Set([BASE_SONAME]);
    const queue = [BASE_SONAME, ...preload];
    while (queue.length) {
      const so = queue.shift(), entry = provider.get(so);
      if (!entry || entry.apkSha256 || entry.requires) return null;
      closure.add(so);
      for (const dep of entry.needed ?? []) if (!closure.has(dep)) queue.push(dep);
    }
    const owner = { bridge: null, hostImportsOf: null };
    const linker = new NativeLinker({
      base: BASE_SONAME,
      hostImport: (module, name, soname) => createHostImport(owner, provider, linker, module, name, soname),
      override: (name, _soname, type) => createOverride(owner, name, type),
    });
    for (const so of closure) {
      const entry = provider.get(so);
      linker.register(so, { needed: entry.needed, load: () => ({ module: entry.module, bytes: entry.bytes, parsed: entry.parsed ?? null }) });
    }
    linker.load(BASE_SONAME);
    const proc = { memory: linker.memory, table: linker.table, malloc: linker.malloc, free: linker.free, allocations: new Map(), envPtr: 0, vmPtr: 0, jniHandlers: null };
    installEnvTable(owner, linker, proc);
    for (const so of preload) linker.load(so);
    const sha256s = new Map();
    for (const so of linker.libraries.keys()) sha256s.set(so, provider.get(so).sha256);
    return { owner, linker, proc, sha256s };
  }
  constructor(runtime, provider, platform, prewarmed = null) {
    this.runtime = runtime; this.provider = provider; this.platform = platform; this.prewarmed = prewarmed;
    this.libraries = new Map(); // soname -> linked library, for the libraries the app loaded with System.load*/loadLibrary (their JNI_OnLoad ran, natives bind to them)
    this.linker = null; this.proc = null; // the process-wide linker and JNIEnv/JavaVM are created by the first load
    this.registered = new Map(); // "Lowner;->name(sig)" -> { lib, fn, symbol }
    this.locals = new Map(); this.globals = new Map(); this.frames = []; this.nextLocal = 1; this.nextGlobal = 1; this.nextWeak = 1;
    this.methodIds = [null]; this.fieldIds = [null]; this.methodIdByKey = new Map(); this.fieldIdByKey = new Map();
    this.pending = null; this.callerLoader = null;
    // The provider's modules appear in the app's native library directory (except `platform` ones -- the lab's own libraries for framework classes, e.g. Conscrypt's, which live in the system, not in the app), so File.exists / findLibrary / SoLoader directory sources see them.
    const fs = platform.javaIo.fs();
    fs.mkdirs(`${fs.codePath}/lib/wasm32`); fs.readOnly.add(`${fs.codePath}/lib`);
    for (const [soname, entry] of provider.modules) if (this.#provides(soname) && !entry.platform) fs.mount(`${fs.codePath}/lib/wasm32/${soname}`, entry.descriptor); // ELF descriptor (SONAME/DT_NEEDED of the wasm module), not machine code
  }

  // ---- loading ---------------------------------------------------------------------------------------------------------------------------
  /** The object a JNI reference stands for (for the lab's own native host functions, e.g. jnigraphics in src/arm64/libc-extra.js). */
  valueOf(handle) { return this.#value(Number(handle)); }
  /** Runs native code entered from outside a native method (an ARM64 library's JNI_OnLoad, src/arm64/glue.js) inside a JNI local-reference frame; a Java exception it left pending is thrown. */
  enterNative(body) { const result = this.#enter(null, body); if (this.pending !== null) { const exception = this.pending; this.pending = null; throw new JavaException(exception, this.runtime.object(exception).message ?? null, null); } return result; }
  /** System.loadLibrary(name): returns false when the provider has no such library (caller keeps the genuine UnsatisfiedLinkError path). */
  loadLibrary(name) { const soname = `lib${name}.so`; this.#requireAvailable(soname); this.#requireVersions(soname); return this.#provides(soname) ? (this.#load(soname, 'System.loadLibrary'), true) : false; }
  /** A library is offered to this app when the provider has it and it is not scoped to a different APK (an app's own generated libraries, e.g. libappmodules.so, belong to that app only). */
  #provides(soname) { const entry = this.provider.get(soname); return !!entry && (!entry.apkSha256 || entry.apkSha256 === this.runtime.apkSha256); }
  /**
   * Libraries built from a specific React Native release (`requires` in the provenance: reactNative "0.79.4", hermesBytecodeVersion 96) are handed only to an app
   * built with that release: the app's version is read from its DEX (ReactNativeVersion) and its Hermes bundle header. Anything else, or an app whose version
   * cannot be read, gets an explicit UnsatisfiedLinkError that names the version to build, never a library of another version. Checked for the library and its
   * whole DT_NEEDED closure.
   */
  #requireVersions(soname, seen = new Set(), probe = false) {
    if (seen.has(soname)) return; seen.add(soname);
    const entry = this.provider.get(soname); if (!entry) return;
    const need = entry.requires, app = this.runtime.reactNativeVersion, appText = formatVersion(app), hermes = this.runtime.hermesBytecodeVersion;
    const fail = (why, details) => probe ? (() => { throw { probe: true, details: { ...details, why } }; })() : this.runtime.throwJava('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: library "${soname}" is built by the lab for ${why}`, { kind: 'native-library-unavailable', soname, labReactNative: need?.reactNative ?? null, appReactNative: appText, appHermesBytecodeVersion: hermes ?? null, ...details });
    // The opt-in permissive mode (Controls: "Allow native library version mismatch", load option nativeVersionMismatch): the library is served anyway. Never silent: one trace line per
    // library and the summary's "NATIVE VERSION MISMATCH ALLOWED"; where the versions really differ the app fails later with the VM's own explicit error (a JNI method not found ...).
    const waive = (what) => { const list = (this.runtime.nativeVersionWaivers ??= new Map()); if (!list.has(soname)) { list.set(soname, what); this.runtime.record(`NATIVE VERSION MISMATCH ALLOWED: ${soname} ${what} (permissive mode)`); } };
    if (need?.reactNative && appText !== need.reactNative && this.runtime.nativeVersionMismatch && !probe) waive(`is built for React Native ${need.reactNative}, served to an app of React Native ${appText ?? '(version not readable)'}`);
    else if (need?.reactNative && appText !== need.reactNative) {
      // a nightly or a build from source is not a release the lab can name by its number: the libraries have to be built from the commit the app was built from
      const unreleased = isUnreleased(app), commit = nightlyCommit(app), bytecode = hermes != null ? ` Its JS bundle is Hermes bytecode version ${hermes}${need.hermesBytecodeVersion ? ` (React Native ${need.reactNative} uses ${need.hermesBytecodeVersion})` : ''}.` : '';
      const how = unreleased
        ? `This is not a React Native release but ${app.prerelease ? `a prerelease (nightly or canary)` : 'a build from source whose version was not stamped (0.0.0)'}: its native libraries must be built from the React Native commit the app was built from${commit ? ` (${commit}, from the version string)` : ' (the version does not name it: take it from the app\'s package.json / lock file)'}, as an entry of scripts/wasm/rn-versions.json (scripts/build-native-libs.sh).${bytecode}`
        : `To serve it, add React Native ${appText ?? '<the app\'s version>'} to scripts/wasm/rn-versions.json and build it (scripts/build-native-libs.sh).${bytecode}`;
      fail(`React Native ${need.reactNative}, ${appText ? `but this app ships React Native ${appText}` : 'but the lab could not read this app\'s React Native version from its DEX'}. ${how}`, { neededReactNative: appText, unreleasedReactNative: unreleased, reactNativeCommit: commit });
    }
    if (need?.hermesBytecodeVersion && hermes != null && hermes !== need.hermesBytecodeVersion && this.runtime.nativeVersionMismatch && !probe) waive(`reads Hermes bytecode version ${need.hermesBytecodeVersion}, served to a bundle of version ${hermes}`);
    else if (need?.hermesBytecodeVersion && hermes != null && hermes !== need.hermesBytecodeVersion) {
      fail(`Hermes bytecode version ${need.hermesBytecodeVersion} (the Hermes of React Native ${need.reactNative ?? '?'}), but this app's JS bundle is Hermes bytecode version ${hermes}. Build the Hermes release that produces version ${hermes}`, { neededHermesBytecodeVersion: hermes });
    }
    const ax = need?.androidx;
    if (ax) {   // an open-source androidx library: the app's artifact version comes from META-INF/<artifact>.version
      const have = this.runtime.androidxVersions?.[ax.artifact] ?? null;
      if (!have || !ax.versions.includes(have)) {
        const known = ax.versions.join(', ');
        fail(`${ax.artifact} ${known}, ${have ? `but this app ships ${ax.artifact} ${have}` : `but the lab could not read this app's ${ax.artifact} version (no ${ax.versionFile})`}. To serve it, check that the native sources of that release are the ones in scripts/wasm/androidx-libs.json, add the version there and build it (scripts/build-native-libs.sh androidx)`, { neededAndroidx: `${ax.artifact} ${have ?? '(version not identified)'}`, labAndroidx: `${ax.artifact} ${known}` });
      }
    }
    const fresco = need?.fresco;
    if (fresco) {
      // A Fresco library: Fresco's artifacts carry no version, so the release is identified by the GNU build-id of the copy of this library the APK packages (the official
      // Maven binaries of the releases the lab build stands for); when the opened APK packages none (configuration split), by the Fresco its React Native release pins.
      const known = fresco.versions.join(', '), packaged = this.runtime.packagedBuildIds?.[soname] ?? [];
      const serve = `To serve it, check that the native sources of that release are the ones in scripts/wasm/fresco-libs.json, add the release and the build-ids of its official binaries there and build it (scripts/build-native-libs.sh fresco)`;
      if (packaged.length) {
        const unknown = packaged.find(copy => !copy.buildId || !fresco.buildIds[copy.buildId]);
        if (unknown) fail(`${fresco.artifact} ${known}, but the ${soname} this app packages (lib/${unknown.abi}) ${unknown.buildId ? `has GNU build-id ${unknown.buildId}, which is not the official binary of any of those releases` : 'has no GNU build-id, so its release cannot be identified'}. ${serve}`, { neededFresco: `${fresco.artifact} (${unknown.buildId ? `build-id ${unknown.buildId}` : 'version not identified'})`, labFresco: `${fresco.artifact} ${known}` });
      } else {
        const release = appText ? fresco.reactNative?.[appText] ?? null : null;
        if (!release || !fresco.versions.includes(release)) fail(`${fresco.artifact} ${known}, but this APK packages no ${soname} to identify its release by, and ${appText ? `no Fresco release is recorded for React Native ${appText}` : 'it has no React Native version that would pin one'}. ${serve}`, { neededFresco: `${fresco.artifact} (${appText ? `the one of React Native ${appText}` : 'version not identified'})`, labFresco: `${fresco.artifact} ${known}` });
      }
    }
    for (const dep of entry.needed ?? []) this.#requireVersions(dep, seen, probe);
  }
  /**
   * What the lab can do for a library an app packages, without loading it: { status: 'available' | 'version-gated' | 'missing', needs }. `needs` names the release to build
   * for a version gate. Used by the static API-gap report (src/api-gap-scan.js).
   */
  libraryStatus(soname) {
    if (!this.provider.get(soname) || !this.#provides(soname)) return { status: 'missing' };
    try { this.#requireVersions(soname, new Set(), true); }
    catch (error) {
      if (!error?.probe) throw error;
      const d = error.details; return { status: 'version-gated', needs: d.neededAndroidx ? d.neededAndroidx : d.neededFresco ? d.neededFresco : d.neededReactNative ? `React Native ${d.neededReactNative}` : d.neededHermesBytecodeVersion ? `Hermes bytecode ${d.neededHermesBytecodeVersion}` : `React Native ${d.labReactNative} (app version not identified)` };
    }
    return { status: 'available' };
  }
  #requireAvailable(soname) {
    const missing = this.provider.unavailable?.get(soname); if (!missing || this.provider.has(soname)) return;
    this.runtime.throwJava('Ljava/lang/UnsatisfiedLinkError;', missing.message, missing.details);
  }
  /** System.load(path) / Runtime.nativeLoad: the file must exist in the virtual filesystem and be a provider module. */
  loadPath(path, via = 'System.load') {
    const soname = path.slice(path.lastIndexOf('/') + 1), fs = this.platform.javaIo.fs();
    if (!path.startsWith('/')) this.runtime.throwJava('Ljava/lang/UnsatisfiedLinkError;', `Expected absolute path to library: ${path}`);
    if (!fs.stat(path)) this.runtime.throwJava('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: library "${path}" not found`);
    this.#requireAvailable(soname);
    if (!this.#provides(soname)) return false;
    this.#requireVersions(soname);
    this.#load(soname, via); return true;
  }
  /** The process: one linear memory + function table for every library, and the JNIEnv/JavaVM built in it. Created on first use. */
  #process() {
    if (this.proc) return this.proc;
    const r = this.runtime;
    if (!this.provider.has(BASE_SONAME)) r.throwJava('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: the native library provider has no ${BASE_SONAME} (libc/libc++ base module)`, { kind: 'native-library-base' });
    const pre = this.prewarmed;
    this.prewarmed = null;
    if (pre && pre.owner.bridge === null) {
      let ok = true;
      for (const [so, sha] of pre.sha256s) {
        if (!this.#provides(so) || this.provider.get(so)?.sha256 !== sha) { ok = false; break; }
      }
      if (ok) {
        pre.owner.bridge = this;
        this.linker = pre.linker;
        this.proc = pre.proc;
        for (const [soname, entry] of this.provider.modules) {
          if (this.#provides(soname) && !this.linker.has(soname)) {
            this.linker.register(soname, { needed: entry.needed, load: () => ({ module: entry.module, bytes: entry.bytes, parsed: entry.parsed ?? null }) });
          }
        }
        this.proc.jniHandlers = this.#handlers(this.proc);
        registerWasmMemory(this.runtime, this.linker.memory);
        registerNativeHeap(this.runtime, { kind: 'wasm32', malloc: bytes => this.linker.malloc(bytes), free: address => this.linker.free(address), map: bytes => this.linker.malloc(bytes), unmap: address => this.linker.free(address), owns: address => address > 0 && address < 0x100000000 });
        installDirectBuffers(this.runtime);
        if (pre.owner.needsFileSyscalls) this._ensureFileSyscalls();
        return this.proc;
      }
    }
    const owner = { bridge: this, hostImportsOf: null };
    const linker = new NativeLinker({
      base: BASE_SONAME,
      hostImport: (module, name, soname) => createHostImport(owner, this.provider, linker, module, name, soname),
      override: (name, _soname, type) => createOverride(owner, name, type),
    });
    for (const [soname, entry] of this.provider.modules) if (this.#provides(soname)) linker.register(soname, { needed: entry.needed, load: () => ({ module: entry.module, bytes: entry.bytes, parsed: entry.parsed ?? null }) }); // entry.module/bytes may be fetched on first use
    this.linker = linker;
    try { linker.load(BASE_SONAME); } catch (error) { this.linker = null; r.throwJava('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: ${BASE_SONAME}: ${error.message}`, { kind: 'native-library-instantiate' }); }
    registerWasmMemory(this.runtime, linker.memory);
    // the wasm32 libraries' heap is the process's native memory when the app has no ARM64 process (src/unsafe-native.js nativeHeap): direct buffers and Unsafe memory live there
    registerNativeHeap(this.runtime, { kind: 'wasm32', malloc: bytes => linker.malloc(bytes), free: address => linker.free(address), map: bytes => linker.malloc(bytes), unmap: address => linker.free(address), owns: address => address > 0 && address < 0x100000000 });
    installDirectBuffers(this.runtime);
    this.proc = { memory: linker.memory, table: linker.table, malloc: linker.malloc, free: linker.free, allocations: new Map(), envPtr: 0, vmPtr: 0, jniHandlers: null };
    this.proc.jniHandlers = this.#handlers(this.proc);
    installEnvTable(owner, linker, this.proc);
    return this.proc;
  }
  #load(soname, via) {
    const r = this.runtime;
    if (this.libraries.has(soname)) return;
    const entry = this.provider.get(soname), proc = this.#process();
    let lib;
    try { lib = this.linker.load(soname); }
    catch (error) { if (error instanceof JavaException) throw error; r.throwJava('Ljava/lang/UnsatisfiedLinkError;', `dlopen failed: ${soname}: ${error.message}`, { kind: error instanceof LinkError ? 'native-library-link' : 'native-library-instantiate' }); }
    lib.via = via; this.libraries.set(soname, lib);
    r.record(`JNI loaded ${soname} (${entry.bytes.length} bytes wasm32, sha256 ${entry.sha256.slice(0, 12)}…${lib.deps.length ? `, needs ${lib.deps.map(d => d.soname).join(' ')}` : ''})`);
    const onLoad = lib.exports.JNI_OnLoad;
    if (onLoad && !lib.jniDone) {
      lib.jniDone = true;
      const version = this.#enter(null, () => Number(onLoad(proc.vmPtr, 0)), 'JNI_OnLoad');
      if (!VERSIONS.has(version)) { this.libraries.delete(soname); lib.jniDone = false; r.throwJava('Ljava/lang/UnsatisfiedLinkError;', `JNI_ERR returned from JNI_OnLoad in "${soname}" (version 0x${(version >>> 0).toString(16)})`); }
    }
    lib.loaded = true;
  }
  _ensureFileSyscalls() {
    if (this.fileSyscalls) return this.fileSyscalls;
    const base = this._overrideBase ??= new Proxy({}, { get: (_target, key) => this.linker.symbol(BASE_SONAME, key)?.fn });
    return this.fileSyscalls = createFileSyscalls({ runtime: this.runtime, memory: this.linker.memory, base });
  }
  /** Dispatches a libc/POSIX syscall override lazily against the live runtime and memory. */
  _callOverride(name, isFile, args) {
    const base = this._overrideBase ??= new Proxy({}, { get: (_target, key) => this.linker.symbol(BASE_SONAME, key)?.fn });
    const table = isFile
      ? this._ensureFileSyscalls().implementations
      : (this.posixFiles ??= createPosixFileSyscalls({ runtime: this.runtime, memory: this.linker.memory, base })).implementations;
    return table[name](...args);
  }
  _guardCall(name, body) { return this.#guard(name, body); }

  /** Runs a JNI function body; Java exceptions raised by callbacks become the pending exception (JNI semantics), everything else propagates. */
  #guard(name, body) {
    try { return body(); }
    catch (error) {
      if (error instanceof JavaException) { this.pending = error.value; if ((this.pendingNotes = (this.pendingNotes ?? 0) + 1) <= 40) { const r = this.runtime, o = r.object(error.value); r.record(`JNI ${name}: Java exception pending: ${r.typeOf(error.value)}: ${String(o.message ?? (typeof o.detailMessage === 'string' ? o.detailMessage : '') ?? '').slice(0, 200)}${this.currentLib?.recentCalls ? ` (native caller ${this.currentLib.caller()}; last JNI calls: ${this.currentLib.recentCalls().join(', ')})` : ''}`); } return undefined; }   // recorded (first 40): native code decides what to do with it
      throw error;
    }
  }

  // ---- references ------------------------------------------------------------------------------------------------------------------------
  #local(value) {
    if (value === null || value === 0 || value === undefined) return 0;
    const handle = this.nextLocal++; this.locals.set(handle, value); this.frames.at(-1)?.push(handle); return handle;
  }
  #global(value) { const handle = GLOBAL_BASE + this.nextGlobal++; this.globals.set(handle, value); return handle; }
  #weak(value) { const handle = WEAK_BASE + this.nextWeak++; this.globals.set(handle, value); return handle; }
  #value(handle) {
    if (handle === 0) return null;
    const value = handle >= GLOBAL_BASE ? this.globals.get(handle) : this.locals.get(handle);
    if (value === undefined) throw new APKError(`Invalid JNI reference 0x${handle.toString(16)} (deleted, from another frame, or never created)`, { kind: 'jni-invalid-reference' });
    return value;
  }
  #classType(handle) { const value = this.#value(handle); const type = this.runtime.object(value).classType; if (!type) throw new APKError('JNI jclass argument is not a java.lang.Class', { kind: 'jni-invalid-reference' }); return type; }

  /** Enter native code: a local-reference frame and the caller's loader for FindClass. */
  // A native call that parks its Java thread (a wait of ARM64 native code on a Java thread: src/arm64/threads.js callFromJava) answers a Blocked: its frame (the local references the
  // native code still holds) and the caller's loader stay until the call ends, and the Blocked's finish continues it inside the same frame.
  #enter(method, body, frame = null) {
    const own = Array.isArray(frame) ? frame : Object.assign([], { loader: this.runtime.currentMethod?.dex?.definingLoader ?? null }); this.frames.push(own);
    const outerLoader = this.callerLoader; this.callerLoader = own.loader; let parked = false;
    try {
      const out = inBucket(this.runtime.tb, BUCKET.NATIVE, body);   // native code is the time breakdown's native bucket (src/time-breakdown.js)
      if (out instanceof Blocked) { parked = true; return new Blocked({ ready: out.ready, deadline: out.deadline, reason: out.reason, roots: out.roots, blocker: out.blocker, finish: timedOut => this.#enter(method, () => out.finish(timedOut), own) }); }
      return out;
    } finally {
      const at = this.frames.lastIndexOf(own); if (at >= 0) this.frames.splice(at, 1);
      if (!parked) for (const h of own) this.locals.delete(h);
      this.callerLoader = outerLoader;
    }
  }

  // ---- native method binding and invocation ---------------------------------------------------------------------------------------------
  /** Framework (boot DEX) classes whose `native` methods bind to the lab's platform libraries: the original Conscrypt classes over libjavacrypto.so (src/javacrypto-native.js). */
  servesFramework(owner) { return owner.startsWith('Lcom/android/org/conscrypt/'); }
  bindingFor(method) {
    const key = `${sanitizeAlias(method.owner)}->${method.name}${method.signature}`, registered = this.registered.get(key) ?? this.registered.get(`${method.owner}->${method.name}${method.signature}`);
    if (registered) return registered;
    const className = sanitizeAlias(method.owner).slice(1, -1), shortName = `Java_${mangle(className)}_${mangle(method.name)}`;
    const longName = `${shortName}__${mangle(method.signature.slice(1, method.signature.indexOf(')')))}`;
    for (const lib of this.libraries.values()) for (const symbol of [shortName, longName]) {
      const fn = lib.exports[symbol] ?? lib.exports['_' + symbol];
      if (typeof fn === 'function') { const binding = { lib, fn, symbol }; this.registered.set(key, binding); if (fn.address !== undefined) lib.jniIds?.nativeBound(sanitizeAlias(method.owner), method.name, method.signature, fn.address); return binding; }   // ART's dlsym lookup binds it: the ArtMethod's data_ is the function now
    }
    return null;
  }
  /** Calls a bound native method with VM argument values (compact form: receiver first for instance methods). */
  invoke(binding, method, args, mode) {
    const r = this.runtime, isStatic = mode === 'static';
    const parameters = method.parameters;
    const tracing = JNI_TRACE && nativeTraced < Number(globalThis.process?.env?.APKWEB_JNI_TRACE_MAX ?? 4000) && JNI_TRACE.test(`${method.owner}->${method.name}`);
    if (tracing) { nativeTraced++; r.record(`LOG D JNITrace: native ${String(method.owner).replace(/^L|;$/g, '')}.${method.name}(${parameters.map((t, i) => briefValue(r, t, args[(isStatic ? 0 : 1) + i])).join(', ')})`); }
    return this.#enter(method, () => {
      const wasmArgs = [binding.lib.envPtr ?? this.proc.envPtr, this.#local(isStatic ? r.classObject(method.owner) : args[0])];
      parameters.forEach((type, i) => wasmArgs.push(this.#toWasm(type, args[(isStatic ? 0 : 1) + i])));
      const result = binding.lib.callNative ? binding.lib.callNative(binding, method, wasmArgs) : binding.fn(...wasmArgs);   // ARM64 code runs in its interpreter (src/arm64/jni.js)
      const complete = value => {
        if (value instanceof Blocked) return new Blocked({ ready: value.ready, deadline: value.deadline, reason: value.reason, roots: value.roots, blocker: value.blocker, finish: timedOut => complete(value.finish(timedOut)) });   // parked (see #enter)
        if (this.pending !== null) { const exception = this.pending; this.pending = null; throw new JavaException(exception, r.object(exception).message ?? null, r.object(exception).exceptionDetails ?? null); }
        return this.#fromWasm(method.result, value);
      };
      return complete(result);
    });
  }
  #toWasm(type, value) {
    switch (type) {
      case 'J': return BigInt.asIntN(64, BigInt(value));
      case 'F': return bitsFloat(value);
      case 'D': return bitsDouble(value);
      case 'Z': case 'B': case 'S': case 'C': case 'I': return value | 0;
      default: return this.#local(value);
    }
  }
  #fromWasm(type, raw) {
    switch (type) {
      case 'V': return undefined;
      case 'Z': return (raw & 255) ? 1 : 0;
      case 'B': return (raw << 24) >> 24;
      case 'S': return (raw << 16) >> 16;
      case 'C': return raw & 0xffff;
      case 'I': return typeof raw === 'bigint' ? Number(BigInt.asIntN(32, raw)) : raw | 0;   // a native that returns jlong where Java declares int (androidx datastore): the caller reads the low 32 bits, as from a 64-bit register
      case 'J': return BigInt.asIntN(64, raw);
      case 'F': return floatBits(raw);
      case 'D': return doubleBits(raw);
      default: return this.#value(raw);
    }
  }

  // ---- member lookup ----------------------------------------------------------------------------------------------------------------------
  #findMethod(type, name, signature) {
    const r = this.runtime, { parameters, result } = parseSignature(signature), queue = [type], seen = new Set();
    while (queue.length) {
      const owner = queue.shift(); if (!owner || seen.has(owner)) continue; seen.add(owner);
      const cls = r.classes.get(owner), info = { owner, name, parameters, result, signature, key: `${owner}->${name}${signature}` };
      if (cls) { const def = cls.methods.get(name + signature); if (def) return { ...info, static: !!(def.flags & 8) }; if (r.dex?.bootClasses?.has(owner) && (r.platform?.supports?.(info.key) || r.platform?.declaresAbstract?.(info.key))) return { ...info, static: false, host: true }; queue.push(cls.superclass, ...cls.interfaces); }   // a framework class whose DEX body lacks a member the lab serves itself
      else if (r.methodAvailability({ owner, name, signature })) return { ...info, static: false, host: true };
      else queue.push(r.parent(owner), ...r.interfaces(owner));
      if (name === '<init>' && owner === type && !cls && !r.methodAvailability({ owner, name, signature })) break;
    }
    return null;
  }
  /** The jmethodID of a reflected Method / Constructor member, the value FromReflectedMethod answers for it (and ART's Executable.artMethod: the same ArtMethod*). */
  methodIdOf(member) { return this.#methodId({ ...member.method, static: !!(member.flags & 8) }); }
  /**
   * Executable.artMethod of a reflected member: on ART the address of the method's ArtMethod. With the app's ARM64 native process, that is the ArtMethod the lab lays out
   * in it (src/arm64/art-runtime.js; the process starts if the app has arm64-v8a libraries); without one there is no ART memory to point into and the value is the
   * bridge's jmethodID of the member (what FromReflectedMethod gives the lab's wasm32 libraries).
   */
  artMethodOf(member) {
    const index = this.#methodId({ ...member.method, static: !!(member.flags & 8) });
    this.runtime.arm64?.startProcess?.();
    const art = this.libraries.get('<arm64-v8a>')?.art;
    return art ? art.methodAddress(this.methodIds[index]) : index;
  }
  // jmethodID / jfieldID as one library sees them: the bridge's index for the lab's wasm32 libraries, ART's ArtMethod* / ArtField* (or its opaque odd indices for a debuggable
  // app) for the ARM64 process (lib.jniIds, src/arm64/art-runtime.js)
  #methodHandle(lib, info) { const index = this.#methodId(info); return lib.jniIds ? lib.jniIds.methodHandle(this.methodIds[index], index) : index; }
  #methodInfo(lib, handle) { if (!lib.jniIds) return this.methodIds[handle]; const info = lib.jniIds.methodInfo(Number(handle)); return info ? this.methodIds[this.#methodId(info)] : undefined; }
  #fieldHandle(lib, info) { const index = this.#fieldId(info); return lib.jniIds ? lib.jniIds.fieldHandle(this.fieldIds[index], index) : index; }
  #fieldInfo(lib, handle) { if (!lib.jniIds) return this.fieldIds[handle]; const info = lib.jniIds.fieldInfo(Number(handle)); return info ? this.fieldIds[this.#fieldId(info)] : undefined; }
  /** The jfieldID of a reflected Field member, the value FromReflectedField answers for it to the lab's wasm32 libraries. */
  fieldIdOf(member) { return this.#fieldId({ ...member.field, static: !!(member.flags & 8) }); }
  /** ART's Field.artField of a reflected member: the ArtField the lab lays out in the ARM64 process (as artMethodOf), or the bridge's jfieldID without one. */
  artFieldOf(member) {
    const index = this.#fieldId({ ...member.field, static: !!(member.flags & 8) });
    this.runtime.arm64?.startProcess?.();
    const art = this.libraries.get('<arm64-v8a>')?.art;
    return art ? art.fieldAddress(this.fieldIds[index]) : index;
  }
  #methodId(info) { let id = this.methodIdByKey.get(info.key); if (!id) { id = this.methodIds.length; this.methodIds.push(info); this.methodIdByKey.set(info.key, id); } return id; }
  #fieldId(info) { const key = info.key + (info.static ? '#s' : ''); let id = this.fieldIdByKey.get(key); if (!id) { id = this.fieldIds.length; this.fieldIds.push(info); this.fieldIdByKey.set(key, id); } return id; }
  /**
   * android.graphics.Path.mNativePath (J): on Android the address of the Path's SkPath, which native libraries read directly (androidx graphics-path). The lab's Path is a CanvasKit
   * path owned by the Skia host, so this field is virtual: each read returns the address of an SkPath mirror of the Path's current contents in the process memory,
   * written with the layout of the Skia the lab's API level ships (src/skia-path-layout.js) and rebuilt when the Path changed.
   */
  #nativePathAddress(value) {
    const r = this.runtime, host = r.skiaHost;
    if (!host?.pathSnapshot) throw new APKError('android.graphics.Path.mNativePath is not available: the Skia host is not loaded', { kind: 'native-path-unavailable' });
    const { commands, fillType } = host.pathSnapshot(value), key = value.ref ?? value;
    const cache = this.nativePaths ??= new Map(), entry = cache.get(key);
    const same = entry && entry.fillType === fillType && entry.commands.length === commands.length && entry.commands.every((v, i) => Object.is(v, commands[i]));
    if (same) { cache.delete(key); cache.set(key, entry); return entry.address; }   // most recently used last
    this.#process();
    let written;
    try { written = writeSkPath({ memory: this.proc.memory, malloc: this.proc.malloc }, commands, { apiLevel: r.apiLevel, fillType }); }
    catch (error) { throw new APKError(`Cannot mirror the Path for native code: ${error.message}`, { kind: 'native-path-unsupported', apiLevel: r.apiLevel }); }
    // the previous generation stays allocated (an iterator created before the edit may still be reading it); the one before it is released
    for (const block of entry?.older ?? []) this.proc.free(block);
    cache.delete(key); cache.set(key, { commands: Float32Array.from(commands), fillType, address: written.address, blocks: written.blocks, older: entry?.blocks ?? [] });
    while (cache.size > 512) { const [oldKey, old] = cache.entries().next().value; for (const block of [...old.blocks, ...old.older]) this.proc.free(block); cache.delete(oldKey); }
    return written.address;
  }
  #findField(type, name, signature, isStatic) {
    const r = this.runtime, seen = new Set(), queue = [type];
    if (type === 'Landroid/graphics/Path;' && name === 'mNativePath' && signature === 'J' && !isStatic && r.skiaHost?.pathSnapshot) return { owner: type, name, type: signature, key: `${type}->mNativePath:J`, static: false, nativePath: true };
    while (queue.length) {
      const owner = queue.shift(); if (!owner || seen.has(owner)) continue; seen.add(owner);
      const cls = r.classes.get(owner); if (!cls) continue;
      for (const entry of [...cls.fields, ...cls.staticFields]) {
        const declared = cls.dex.field(entry.index), statics = cls.staticFields.includes(entry);
        if (declared.name === name && declared.type === signature && statics === isStatic) return { owner: declared.owner, name, type: signature, key: declared.key, static: statics };
      }
      queue.push(cls.superclass, ...cls.interfaces);
    }
    // a field of a host-modelled framework class from its member table (src/hidden-members.js: ActivityThread.mH, Executable.artMethod, Field.accessFlags ...), searched up the
    // superclass chain as ART's FindFieldID does
    for (let owner = type, depth = 0; owner && depth < 32; owner = r.classes.get(owner)?.superclass ?? r.parent?.(owner), depth++) {
      if (r.classes.get(owner)) continue;
      const found = hiddenReflection(owner, 'field', name, null, false);
      if (found && found.field.type === signature && !!(found.flags & 8) === isStatic) return { owner, name, type: signature, key: found.field.key, static: isStatic };
    }
    // a compile-time constant of an SDK class the VM has no body for (Context.*_SERVICE, Build.VERSION_CODES.*, ...): the value the platform's class carries, as reflection reads it
    if (isStatic) { for (const owner of [type, ...seen]) { const constant = constantField(owner, name); if (constant && constant.type === signature) return { owner, name, type: signature, key: `${owner}->${name}:${signature}`, static: true, constant: constant.value }; } }
    // a non-constant field of an SDK class the VM hosts (Build.HOST, Build.MODEL, ...): read as bytecode reads it (the host's value, or an explicit unsupported-field stop)
    for (const owner of [type, ...seen]) { const field = nonConstantField(owner, name); if (field && field.type === signature && !!(field.flags & 8) === isStatic) return { owner, name, type: signature, key: `${owner}->${name}:${signature}`, static: isStatic }; }
    return null;
  }
  #throwNew(type, message) {
    const r = this.runtime, exception = r.allocate(type);
    r.dispatch({ owner: type, name: '<init>', parameters: ['Ljava/lang/String;'], result: 'V', signature: '(Ljava/lang/String;)V' }, [exception, message ?? null], 'direct');
    this.pending = exception;
  }

  // ---- the JNI function table -------------------------------------------------------------------------------------------------------------
  /** The JNI function bodies over another native process's memory (src/arm64/jni.js): `lib` gives memory, malloc/free and, for 64-bit code, pointerSize 8 with its own argument decoding. */
  handlersFor(lib) { return this.#handlers(lib); }
  /**
   * The native process given to another runtime of the same app (docs/SNAPSHOT-RESTORE.md stage 4, in one process: the libraries' memory and instances are kept): the
   * runtime and platform the JNI functions act on, and the process JNIEnv's handlers (shared by the WebAssembly libraries) made again over them. The ARM64 process
   * (src/arm64/jni.js keeps its own handlers) is refused by name.
   */
  rebind(runtime, platform) {
    if (this.libraries.has('<arm64-v8a>')) throw new APKError('The native process cannot be given to another runtime: the ARM64 process keeps JNI handlers of the first runtime (src/arm64/jni.js)', { kind: 'native-process-refused' });
    this.runtime = runtime; this.platform = platform;
    if (this.proc?.jniHandlers !== undefined) this.proc.jniHandlers = this.#handlers(this.proc);
  }
  /** A JNI function body with JNI's exception rule (a Java exception from a callback becomes the pending exception and the function returns 0): for bridges outside this file (src/arm64/jni.js). */
  guardJni(name, body, lib = null) { const previous = this.currentLib; this.currentLib = lib; try { return this.#guard(name, body); } finally { this.currentLib = previous; } }
  #handlers(lib) {
    const r = this.runtime, self = this;
    // Pointers are the native code's own addresses; the memory's buffer holds them at address - addressBase (0 for the wasm32 libraries, the ARM64 process's window for 64-bit code)
    let memBuf = null, memView = null, memBytes = null;
    const refreshMem = () => { const b = lib.memory.buffer; if (b !== memBuf) { memBuf = b; memView = new DataView(b); memBytes = new Uint8Array(b); } };
    const view = () => { refreshMem(); return memView; }, bytes = () => { refreshMem(); return memBytes; }, addressBase = lib.addressBase ?? 0, offset = ptr => ptr - addressBase;
    const cString = ptr => {
      const b = bytes(), start = offset(ptr);
      let end = start, ascii = true;
      for (;;) { const c = b[end]; if (c === 0) break; if (c >= 0x80) ascii = false; end++; }
      if (ascii) {
        const len = end - start;
        if (len === 0) return '';
        let s = '', k = start;
        const end4 = end - 3;
        for (; k < end4; k += 4) s += String.fromCharCode(b[k], b[k + 1], b[k + 2], b[k + 3]);
        for (; k < end; k++) s += String.fromCharCode(b[k]);
        return s;
      }
      return decodeModifiedUtf8(b.subarray(start, end));
    };
    const putCString = (text) => { const encoded = encodeModifiedUtf8(text), ptr = lib.malloc(encoded.length + 1); bytes().set(encoded, offset(ptr)); bytes()[offset(ptr) + encoded.length] = 0; return ptr; };
    const stringOf = handle => { const v = self.#value(handle); return v === null ? null : r.stringCharacters(v); };
    const arrayOf = handle => { const v = self.#value(handle); if (v === null) throw new APKError('JNI array argument is null', { kind: 'jni-null' }); return r.array(v); };
    const outOfBounds = (message) => { self.#throwNew('Ljava/lang/ArrayIndexOutOfBoundsException;', message); };
    // ART's JNI checks these arguments in every build (jni_internal.cc CHECK_NON_NULL_ARGUMENT, CheckJNI or not): a null one is JavaVMExt::JniAbort, the process aborts with
    // this message. The lab stops the run the same way, naming the function and the argument, instead of continuing with a pending exception ART never raises.
    const jniAbort = (fn, argument, cause = null) => { throw new APKError(`JNI DETECTED ERROR IN APPLICATION: ${argument} == null in call to ${fn} (ART aborts the process here, with or without CheckJNI)${cause ? `; the null came from a failed lookup the native code did not check: ${cause}` : ''}`, { kind: 'jni-abort', function: fn, argument, ...(cause ? { cause } : {}) }); };
    const h = {};
    // a region copy of n > 0 elements to or from address 0: what native code passed is a null buffer, a segmentation fault on a device
    const nullBuffer = (fn, length) => { throw new APKError(`JNI ${fn}: ${length} elements to copy at address 0 (a NULL buffer from native code; a segmentation fault on a device)`, { kind: 'jni-null-buffer', function: fn }); };

    // -- version / classes
    h.GetVersion = () => 0x10008;
    h.FindClass = (_env, namePtr) => {
      const name = cString(namePtr);
      try { return self.#local(r.resolveClass(name.replaceAll('/', '.'), false, self.callerLoader ?? undefined)); }
      catch (error) { if (error instanceof JavaException) { self.#throwNew('Ljava/lang/NoClassDefFoundError;', name); return 0; } throw error; }
    };
    h.GetSuperclass = (_env, cls) => { const type = self.#classType(cls); const parent = r.classes.get(type)?.flags & 0x200 ? null : r.parent(type); return parent ? self.#local(r.classObject(parent)) : 0; };
    h.IsAssignableFrom = (_env, sub, sup) => r.isSubtype(self.#classType(sub), self.#classType(sup)) ? 1 : 0;
    h.GetObjectClass = (_env, obj) => self.#local(r.classObject(r.typeOf(self.#value(obj))));
    h.IsInstanceOf = (_env, obj, cls) => { const v = self.#value(obj); return v === null || r.isSubtype(r.typeOf(v), self.#classType(cls)) ? 1 : 0; };
    h.IsSameObject = (_env, a, b) => { const x = self.#value(a), y = self.#value(b); return (x === y || (x && y && typeof x === 'object' && typeof y === 'object' && x.ref === y.ref)) ? 1 : 0; };
    h.GetObjectRefType = (_env, obj) => obj === 0 ? 0 : obj >= WEAK_BASE ? 3 : obj >= GLOBAL_BASE ? 2 : 1;

    // -- exceptions
    h.Throw = (_env, obj) => { self.pending = self.#value(obj); return JNI_OK; };
    h.ThrowNew = (_env, cls, msgPtr) => { self.#throwNew(self.#classType(cls), msgPtr ? cString(msgPtr) : null); return JNI_OK; };
    h.ExceptionOccurred = () => self.#local(self.pending);
    h.ExceptionCheck = () => self.pending === null ? 0 : 1;
    h.ExceptionClear = () => { self.pending = null; };
    h.ExceptionDescribe = () => { if (self.pending !== null) r.record(`LOG E jni: pending ${r.typeOf(self.pending)}: ${r.object(self.pending).message ?? ''}`); };
    h.FatalError = (_env, msgPtr) => { throw new APKError(`JNI FatalError: ${cString(msgPtr)}`, { kind: 'jni-fatal' }); };

    // -- references
    h.NewGlobalRef = (_env, obj) => obj === 0 ? 0 : self.#global(self.#value(obj));
    h.DeleteGlobalRef = (_env, obj) => { self.globals.delete(obj); };
    h.NewWeakGlobalRef = (_env, obj) => obj === 0 ? 0 : self.#weak(self.#value(obj));
    h.DeleteWeakGlobalRef = (_env, obj) => { self.globals.delete(obj); };
    h.NewLocalRef = (_env, obj) => self.#local(self.#value(obj));
    h.DeleteLocalRef = (_env, obj) => { self.locals.delete(obj); };
    h.EnsureLocalCapacity = () => JNI_OK;
    h.PushLocalFrame = () => { self.frames.push([]); return JNI_OK; };
    h.PopLocalFrame = (_env, result) => { const value = result === 0 ? null : self.#value(result), frame = self.frames.pop() ?? []; for (const handle of frame) self.locals.delete(handle); return self.#local(value); };
    h.MonitorEnter = (_env, obj) => { const o = r.object(self.#value(obj)); o.jniMonitor = (o.jniMonitor ?? 0) + 1; return JNI_OK; };
    h.MonitorExit = (_env, obj) => { const o = r.object(self.#value(obj)); if (!o.jniMonitor) { self.#throwNew('Ljava/lang/IllegalMonitorStateException;', 'object not locked by thread before MonitorExit'); return JNI_ERR; } o.jniMonitor--; return JNI_OK; };
    h.GetJavaVM = (_env, out) => { if (lib.writePtr) lib.writePtr(out, lib.vmPtr); else view().setUint32(out, lib.vmPtr, true); return JNI_OK; };

    // -- members
    const memberId = (isStatic) => (_env, cls, namePtr, sigPtr) => {
      const type = self.#classType(cls), name = cString(namePtr), signature = cString(sigPtr), info = self.#findMethod(type, name, signature);
      if (!info || (name !== '<init>' && info.static !== isStatic && !info.host)) { r.record?.(`JNI Get${isStatic ? 'Static' : ''}MethodID ${type} ${name}${signature}: ${info ? 'static-ness differs' : 'no such method'} (NoSuchMethodError)`); self.#throwNew('Ljava/lang/NoSuchMethodError;', name); return 0; }
      r.initialize?.(type);
      return self.#methodHandle(lib, { ...info, static: isStatic });
    };
    h.GetMethodID = memberId(false); h.GetStaticMethodID = memberId(true);
    const fieldId = (isStatic) => (_env, cls, namePtr, sigPtr) => {
      const info = self.#findField(self.#classType(cls), cString(namePtr), cString(sigPtr), isStatic);
      if (!info) { self.lastFieldIdFailure = `Get${isStatic ? 'Static' : ''}FieldID ${self.#classType(cls)} ${cString(namePtr)} ${cString(sigPtr)}: no such field`; r.record?.(`JNI ${self.lastFieldIdFailure} (NoSuchFieldError)`); self.#throwNew('Ljava/lang/NoSuchFieldError;', cString(namePtr)); return 0; }
      return self.#fieldHandle(lib, info);
    };
    h.GetFieldID = fieldId(false); h.GetStaticFieldID = fieldId(true);

    // -- calls: argument decoding for "...", va_list (same buffer layout on wasm32) and jvalue*
    const varargs = (parameters, ptr) => {
      if (lib.vaArgs) return lib.vaArgs(parameters, ptr);   // AAPCS64: registers or a va_list structure
      const out = []; let cursor = ptr; const v = view();
      for (const type of parameters) {
        if (type === 'J' || type === 'D') { cursor = (cursor + 7) & ~7; out.push(type === 'J' ? v.getBigInt64(cursor, true) : v.getFloat64(cursor, true)); cursor += 8; }
        else if (type === 'F') { cursor = (cursor + 7) & ~7; out.push(v.getFloat64(cursor, true)); cursor += 8; } // float is promoted to double in varargs
        else { out.push(v.getInt32(cursor, true)); cursor += 4; }
      }
      return out;
    };
    const jvalues = (parameters, ptr) => {
      const v = view(); return parameters.map((type, i) => { const at = offset(ptr) + i * 8; return type === 'J' ? v.getBigInt64(at, true) : type === 'D' ? v.getFloat64(at, true) : type === 'F' ? v.getFloat32(at, true) : type === 'Z' ? v.getUint8(at) : type === 'B' ? v.getInt8(at) : type === 'S' ? v.getInt16(at, true) : type === 'C' ? v.getUint16(at, true) : v.getInt32(at, true); });
    };
    const toVM = (type, raw) => {
      switch (type) {
        case 'Z': return raw & 255 ? 1 : 0; case 'B': return (raw << 24) >> 24; case 'S': return (raw << 16) >> 16; case 'C': return raw & 0xffff; case 'I': return typeof raw === 'bigint' ? Number(BigInt.asIntN(32, raw)) : raw | 0;
        case 'J': return BigInt.asIntN(64, BigInt(raw)); case 'F': return floatBits(raw); case 'D': return doubleBits(raw); default: return self.#value(raw);
      }
    };
    const toJNI = (type, value) => {
      switch (type) {
        case 'V': return undefined; case 'F': return bitsFloat(value); case 'D': return bitsDouble(value); case 'J': return BigInt.asIntN(64, BigInt(value));
        case 'Z': case 'B': case 'S': case 'C': case 'I': return value | 0; default: return self.#local(value);
      }
    };
    // APKWEB_JNI_TRACE=<regex on "Owner->name"> (probe tool): every native-to-Java call whose method matches is written to the VM log as `LOG D JNITrace: ...` with its arguments and its result or exception,
    // up to APKWEB_JNI_TRACE_MAX lines (default 4000). It shows what a React Native app's JavaScript asks of the platform through its TurboModules and what comes back.
    const traceFilter = globalThis.process?.env?.APKWEB_JNI_TRACE ? new RegExp(globalThis.process.env.APKWEB_JNI_TRACE) : null, traceMax = Number(globalThis.process?.env?.APKWEB_JNI_TRACE_MAX ?? 4000);
    let traced = 0;
    const brief = (type, value) => briefValue(r, type, value);
    const callTypeName = code => ({ L: 'Object', Z: 'Boolean', B: 'Byte', C: 'Char', S: 'Short', I: 'Int', J: 'Long', F: 'Float', D: 'Double', V: 'Void' })[code] ?? '';
    const callWith = (mode, kind, resultType) => (_env, objOrCls, ...rest) => {
      const nonvirtual = mode === 'nonvirtual', mid = rest[nonvirtual ? 1 : 0], argPtr = rest[nonvirtual ? 2 : 1];
      const fn = `Call${mode === 'static' ? 'Static' : mode === 'nonvirtual' ? 'Nonvirtual' : ''}${callTypeName(resultType)}Method${kind === 'A' ? 'A' : ''}`;
      if (mode !== 'static' && !objOrCls) jniAbort(fn, 'obj'); if (!mid) jniAbort(fn, 'mid');
      const info = self.#methodInfo(lib, mid); if (!info) throw new APKError(`Invalid jmethodID ${typeof mid === 'number' ? '0x' + mid.toString(16) : String(mid)} in Call${mode === 'static' ? 'Static' : mode === 'nonvirtual' ? 'Nonvirtual' : ''}${resultType ?? ''}Method${kind === 'A' ? 'A' : ''} (the bridge has handed out ${self.methodIds.length - 1})`, { kind: 'jni-invalid-reference', id: Number(mid) });
      const raw = kind === 'A' ? jvalues(info.parameters, argPtr) : varargs(info.parameters, argPtr);
      const values = info.parameters.map((type, i) => toVM(type, raw[i]));
      const words = r.argumentWords(info.parameters, values, mode === 'static' ? {} : { receiver: self.#value(objOrCls) });
      const tracing = traceFilter && traced < traceMax && traceFilter.test(`${info.owner}->${info.name}`);
      const label = tracing ? `${String(info.owner).replace(/^L|;$/g, '')}.${info.name}(${info.parameters.map((t, i) => brief(t, values[i])).join(', ')})` : '';
      let result;
      try {
        if (mode === 'static') result = r.dispatch({ ...info }, words, 'static');
        else if (nonvirtual) result = r.dispatch({ ...info, owner: self.#classType(rest[0]) }, words, info.name === '<init>' ? 'direct' : 'direct');
        else result = r.dispatch(info, words, 'virtual');
      } catch (error) { if (tracing) { traced++; r.record(`LOG D JNITrace: ${label} threw ${String(error?.message ?? error).slice(0, 160)}`); } throw error; }
      if (tracing) { traced++; r.record(`LOG D JNITrace: ${label} -> ${resultType === 'V' ? 'void' : brief(resultType, result)}`); }
      return toJNI(resultType, result);
    };
    const callTypes = [['Object', 'L'], ['Boolean', 'Z'], ['Byte', 'B'], ['Char', 'C'], ['Short', 'S'], ['Int', 'I'], ['Long', 'J'], ['Float', 'F'], ['Double', 'D'], ['Void', 'V']];
    for (const [name, code] of callTypes) for (const mode of ['', 'Nonvirtual', 'Static']) for (const [suffix, kind] of [['', 'V'], ['V', 'V'], ['A', 'A']]) {
      h[`Call${mode}${name}Method${suffix}`] = callWith(mode.toLowerCase() || 'virtual', kind, code);
    }
    h.AllocObject = (_env, cls) => self.#local(r.allocate(self.#classType(cls)));
    const newObject = (kind) => (_env, cls, mid, argPtr) => {
      const info = self.#methodInfo(lib, mid), type = self.#classType(cls);
      if (!info) throw new APKError(`Invalid jmethodID 0x${Number(mid).toString(16)} in NewObject`, { kind: 'jni-invalid-reference', id: Number(mid) });
      const raw = kind === 'A' ? jvalues(info.parameters, argPtr) : varargs(info.parameters, argPtr);
      const object = r.allocate(type);
      r.dispatch({ ...info, owner: info.owner }, r.argumentWords(info.parameters, info.parameters.map((t, i) => toVM(t, raw[i])), { receiver: object }), 'direct');
      return self.#local(object);
    };
    h.NewObject = newObject('V'); h.NewObjectV = newObject('V'); h.NewObjectA = newObject('A');

    // -- reflection <-> IDs (FromReflectedMethod / FromReflectedField / ToReflectedMethod / ToReflectedField): the reflected object carries the member the lab resolved for it
    h.FromReflectedMethod = (_env, obj) => { if (!obj) jniAbort('FromReflectedMethod', 'jlr_method'); const member = r.object(self.#value(obj)).member; if (!member?.method) { self.#throwNew('Ljava/lang/IllegalArgumentException;', 'not a java.lang.reflect.Method or Constructor'); return 0; } return self.#methodHandle(lib, { ...member.method, static: !!(member.flags & 8) }); };
    h.FromReflectedField = (_env, obj) => { if (!obj) jniAbort('FromReflectedField', 'jlr_field'); const member = r.object(self.#value(obj)).member; if (!member?.field) { self.lastFieldIdFailure = 'FromReflectedField of an object that is not a java.lang.reflect.Field'; self.#throwNew('Ljava/lang/IllegalArgumentException;', 'not a java.lang.reflect.Field'); return 0; } return self.#fieldHandle(lib, { ...member.field, static: !!(member.flags & 8) }); };
    h.ToReflectedMethod = (_env, _cls, id, isStatic) => { const info = self.#methodInfo(lib, id); if (!info) throw new APKError('Invalid jmethodID', { kind: 'jni-invalid-reference' }); return self.#local(r.reflectionObject(info.name === '<init>' ? 'constructor' : 'method', { method: info, flags: 1 | (isStatic ? 8 : 0) })); };
    h.ToReflectedField = (_env, _cls, id, isStatic) => { const f = self.#fieldInfo(lib, id); if (!f) throw new APKError('Invalid jfieldID', { kind: 'jni-invalid-reference' }); return self.#local(r.reflectionObject('field', { field: f, flags: 1 | (isStatic ? 8 : 0) })); };

    // -- fields
    // A null jfieldID is what a failed GetFieldID/FromReflectedField answered: ART aborts on it in every build; the abort names that failed lookup, the cause to look at.
    const fieldRef = (id, fn) => { if (!id) jniAbort(fn, 'fid', self.lastFieldIdFailure); const f = self.#fieldInfo(lib, id); if (!f) throw new APKError(`Invalid jfieldID ${typeof id === 'number' ? '0x' + id.toString(16) : String(id)} (the bridge has handed out ${self.fieldIds.length - 1})`, { kind: 'jni-invalid-reference', id: Number(id) }); return f; };
    for (const [name, code] of callTypes.slice(0, 9)) {
      // A field the VM models with live state (src/hidden-members.js ACCESSORS: Executable.artMethod, Field.accessFlags, ActivityThread.mH ...) reads and writes that state, as Field.get / set do
      h[`Get${name}Field`] = (_env, obj, id) => { if (!obj) jniAbort(`Get${name}Field`, 'obj'); const f = fieldRef(id, `Get${name}Field`); if (f.nativePath) return toJNI(code, BigInt(self.#nativePathAddress(self.#value(obj)))); const accessor = HIDDEN_ACCESSORS.get(f.key); if (accessor) return toJNI(code, accessor.get(r, self.#value(obj))); const o = r.object(self.#value(obj)), stored = o.fields.get(f.key); return toJNI(code, stored === undefined ? defaultFor(f.type) : stored); };
      h[`Set${name}Field`] = (_env, obj, id, value) => { if (!obj) jniAbort(`Set${name}Field`, 'obj'); const f = fieldRef(id, `Set${name}Field`), accessor = HIDDEN_ACCESSORS.get(f.key); if (accessor) { if (!accessor.set) throw new APKError(`JNI Set${name}Field of ${f.key}: the lab models this field read-only`, { kind: 'jni-unsupported', function: `Set${name}Field`, field: f.key }); accessor.set(r, self.#value(obj), toVM(code, value)); return; } r.storeField(r.object(self.#value(obj)).fields, f.key, toVM(code, value)); };
      h[`GetStatic${name}Field`] = (_env, _cls, id) => { const f = fieldRef(id, `GetStatic${name}Field`); if ('constant' in f) return toJNI(code, f.constant); return toJNI(code, r.readStatic({ owner: f.owner, name: f.name, type: f.type, key: f.key })); };
      h[`SetStatic${name}Field`] = (_env, _cls, id, value) => { const f = fieldRef(id, `SetStatic${name}Field`); r.writeStatic({ owner: f.owner, name: f.name, type: f.type, key: f.key }, toVM(code, value)); };
    }

    // -- strings
    h.NewStringUTF = (_env, ptr) => ptr === 0 ? 0 : self.#local(cString(ptr));
    h.GetStringUTFLength = (_env, s) => encodeModifiedUtf8(stringOf(s)).length;
    h.GetStringUTFChars = (_env, s, isCopy) => { if (isCopy) view().setUint8(offset(isCopy), 1); const ptr = putCString(stringOf(s)); lib.allocations.set(ptr, 'string'); return ptr; };
    h.ReleaseStringUTFChars = (_env, _s, ptr) => { lib.allocations.delete(ptr); lib.free(ptr); };
    h.GetStringLength = (_env, s) => stringOf(s).length;
    h.GetStringChars = (_env, s, isCopy) => {
      const text = stringOf(s), ptr = lib.malloc(text.length * 2 + 2), at = offset(ptr), v = view(); if (isCopy) v.setUint8(offset(isCopy), 1);
      for (let i = 0; i < text.length; i++) v.setUint16(at + i * 2, text.charCodeAt(i), true); v.setUint16(at + text.length * 2, 0, true); lib.allocations.set(ptr, 'chars'); return ptr;
    };
    h.ReleaseStringChars = (_env, _s, ptr) => { lib.allocations.delete(ptr); lib.free(ptr); };
    h.GetStringCritical = h.GetStringChars; h.ReleaseStringCritical = h.ReleaseStringChars;
    h.NewString = (_env, ptr, length) => { const v = view(), at = offset(ptr); let text = ''; for (let i = 0; i < length; i++) text += String.fromCharCode(v.getUint16(at + i * 2, true)); return self.#local(text); };
    h.GetStringRegion = (_env, s, start, length, out) => {
      const text = stringOf(s); if (start < 0 || length < 0 || start + length > text.length) { self.#throwNew('Ljava/lang/StringIndexOutOfBoundsException;', `region ${start}+${length} out of ${text.length}`); return; }
      const v = view(), at = offset(out); for (let i = 0; i < length; i++) v.setUint16(at + i * 2, text.charCodeAt(start + i), true);
    };
    h.GetStringUTFRegion = (_env, s, start, length, out) => {
      const text = stringOf(s); if (start < 0 || length < 0 || start + length > text.length) { self.#throwNew('Ljava/lang/StringIndexOutOfBoundsException;', `region ${start}+${length} out of ${text.length}`); return; }
      const encoded = encodeModifiedUtf8(text.slice(start, start + length)); bytes().set(encoded, offset(out)); bytes()[offset(out) + encoded.length] = 0;
    };

    // -- arrays
    h.GetArrayLength = (_env, a) => arrayOf(a).elements.length;
    // -- direct buffers (ART semantics): NewDirectByteBuffer calls DirectByteBuffer(long, int) like ART; the buffer's address is the library's own pointer (a wasm32 one, below 4 GiB,
    //    or an ARM64 one, in that process's window), which libcore's Memory/Unsafe natives resolve against the live memory it names (unsafe-native.js registerWasmMemory /
    //    registerArm64Memory), so reads and writes through the ByteBuffer hit the library's memory and survive its growth.
    const DIRECT = 'Ljava/nio/DirectByteBuffer;', BUFFER = 'Ljava/nio/Buffer;';
    h.NewDirectByteBuffer = (_env, address, capacity) => {
      if (capacity < 0n || capacity > 0x7fffffffn) { self.#throwNew('Ljava/lang/IllegalArgumentException;', `negative or too large capacity: ${capacity}`); return 0; }
      r.resolveClass('java.nio.DirectByteBuffer', false);   // ART looks the class up the same way (boot class path)
      const object = r.allocate(DIRECT);
      r.dispatch({ owner: DIRECT, name: '<init>', parameters: ['J', 'I'], result: 'V', signature: '(JI)V' }, r.argumentWords(['J', 'I'], [lib.pointerSize === 8 ? BigInt(address) : BigInt(address >>> 0), Number(capacity)], { receiver: object }), 'direct');
      return self.#local(object);
    };
    const directBuffer = handle => {   // the Buffer object when it is a direct java.nio.Buffer, else null
      const v = self.#value(handle); if (v === null) return null;
      const object = r.object(v); if (!r.isSubtype(object.type, BUFFER)) return null;
      return r.dispatch({ owner: BUFFER, name: 'isDirect', parameters: [], result: 'Z', signature: '()Z' }, r.argumentWords([], [], { receiver: v }), 'virtual') ? object : null;
    };
    h.GetDirectBufferAddress = (_env, buf) => { const object = directBuffer(buf); if (!object) return 0; const address = BigInt(object.fields.get('Ljava/nio/Buffer;->address:J') ?? 0n); if (lib.pointerSize === 8) return lib.memory.contains(Number(address)) ? Number(address) : 0; return address > 0n && address < 0x100000000n && Number(address) < lib.memory.buffer.byteLength ? Number(address) : 0; };   // each library sees the buffers over its own process's memory; any other is NULL ("the memory region is undefined"), never a truncated address
    h.GetDirectBufferCapacity = (_env, buf) => { const object = directBuffer(buf); return object ? BigInt(object.fields.get('Ljava/nio/Buffer;->capacity:I') ?? 0) : -1n; };
    h.NewObjectArray = (_env, length, cls, init) => {
      if (length < 0) { self.#throwNew('Ljava/lang/NegativeArraySizeException;', String(length)); return 0; }
      const array = r.newArray(`[${self.#classType(cls)}`, length), fill = self.#value(init); if (fill !== null) r.array(array).elements.fill(fill); return self.#local(array);
    };
    h.GetObjectArrayElement = (_env, a, i) => { const array = arrayOf(a); if (i < 0 || i >= array.elements.length) { outOfBounds(`length=${array.elements.length}; index=${i}`); return 0; } return self.#local(array.elements[i]); };
    h.SetObjectArrayElement = (_env, a, i, v) => { const array = arrayOf(a); if (i < 0 || i >= array.elements.length) { outOfBounds(`length=${array.elements.length}; index=${i}`); return; } array.elements[i] = self.#value(v); };
    for (const [name, code, size] of PRIMITIVES) {
      const write = (v, at, value) => { switch (code) { case 'Z': v.setUint8(at, value & 1); break; case 'B': v.setInt8(at, value); break; case 'C': v.setUint16(at, value, true); break; case 'S': v.setInt16(at, value, true); break; case 'I': case 'F': v.setInt32(at, value, true); break; default: v.setBigInt64(at, BigInt.asIntN(64, BigInt(value)), true); } };
      const read = (v, at) => { switch (code) { case 'Z': return v.getUint8(at) ? 1 : 0; case 'B': return v.getInt8(at); case 'C': return v.getUint16(at, true); case 'S': return v.getInt16(at, true); case 'I': case 'F': return v.getInt32(at, true); default: return v.getBigInt64(at, true); } };
      // The Java storage (java-arrays.js) has the native byte image of the elements (little-endian, jboolean = 0/1): typed storage copies as bytes, anything else element by element.
      const copyOut = (v, at, cells, start, length) => { if (ArrayBuffer.isView(cells)) new Uint8Array(v.buffer, at, length * size).set(new Uint8Array(cells.buffer, cells.byteOffset + start * size, length * size)); else for (let i = 0; i < length; i++) write(v, at + i * size, cells[start + i]); };
      const copyIn = (v, at, cells, start, length) => { if (ArrayBuffer.isView(cells)) new Uint8Array(cells.buffer, cells.byteOffset + start * size, length * size).set(new Uint8Array(v.buffer, at, length * size)); else for (let i = 0; i < length; i++) cells[start + i] = read(v, at + i * size); };
      h[`New${name}Array`] = (_env, length) => { if (length < 0) { self.#throwNew('Ljava/lang/NegativeArraySizeException;', String(length)); return 0; } return self.#local(r.newArray(`[${code}`, length)); };
      h[`Get${name}ArrayElements`] = (_env, a, isCopy) => {
        const array = arrayOf(a), ptr = lib.malloc(Math.max(1, array.cells.length * size)), v = view(); if (isCopy) v.setUint8(offset(isCopy), 1);
        copyOut(v, offset(ptr), array.cells, 0, array.cells.length); lib.allocations.set(ptr, { array: self.#value(a), code, size }); return ptr;
      };
      h[`Release${name}ArrayElements`] = (_env, a, ptr, mode) => {
        const array = arrayOf(a), v = view();
        if (mode === 0 || mode === 1) copyIn(v, offset(ptr), array.cells, 0, array.cells.length);
        if (mode === 0 || mode === 2) { lib.allocations.delete(ptr); lib.free(ptr); }
      };
      h[`Get${name}ArrayRegion`] = (_env, a, start, length, out) => {
        const array = arrayOf(a); if (start < 0 || length < 0 || start + length > array.elements.length) return outOfBounds(`length=${array.elements.length}; regionStart=${start}; regionLength=${length}`);
        if (length === 0) return;   // a zero-length region touches no memory (its buffer may be NULL), as on ART
        if (!out) nullBuffer(`Get${name}ArrayRegion`, length);
        copyOut(view(), offset(out), array.cells, start, length);
      };
      h[`Set${name}ArrayRegion`] = (_env, a, start, length, src) => {
        const array = arrayOf(a); if (start < 0 || length < 0 || start + length > array.elements.length) return outOfBounds(`length=${array.elements.length}; regionStart=${start}; regionLength=${length}`);
        if (length === 0) return;
        if (!src) nullBuffer(`Set${name}ArrayRegion`, length);
        copyIn(view(), offset(src), array.cells, start, length);
      };
    }
    h.GetPrimitiveArrayCritical = (_env, a, isCopy) => {
      const array = arrayOf(a), code = array.type[1], entry = PRIMITIVES.find(p => p[1] === code); if (!entry) throw new APKError('GetPrimitiveArrayCritical requires a primitive array', { kind: 'jni-bad-argument' });
      return h[`Get${entry[0]}ArrayElements`](_env, a, isCopy);
    };
    h.ReleasePrimitiveArrayCritical = (_env, a, ptr, mode) => { const array = arrayOf(a), entry = PRIMITIVES.find(p => p[1] === array.type[1]); return h[`Release${entry[0]}ArrayElements`](_env, a, ptr, mode); };

    // -- natives
    h.RegisterNatives = (_env, cls, methods, count) => {
      const type = self.#classType(cls), v = view(), wide = lib.nativeMethods ? lib.nativeMethods(methods, count) : null;   // 64-bit code: JNINativeMethod is three 8-byte pointers
      const ownClass = r.classes.get(type), ownMethods = ownClass?.methods ?? null;
      for (let i = 0; i < count; i++) {
        const name = wide ? wide[i].name : cString(v.getUint32(methods + i * 12, true));
        let signature = wide ? wide[i].signature : cString(v.getUint32(methods + i * 12 + 4, true));
        if (signature.charCodeAt(0) === 33) signature = signature.slice(1);
        const index = wide ? wide[i].address : v.getUint32(methods + i * 12 + 8, true);
        // ART's RegisterNatives finds the method in the class or, through FindVirtualMethod, in a superclass (reanimated registers NativeProxyCommon.installJSIBindings on NativeProxy); the binding belongs to the declaring class
        const memberKey = name + signature;
        let owner = type, def = ownMethods?.get(memberKey);
        if (!def) {
          const info = self.#findMethod(type, name, signature);
          owner = info && !info.host ? info.owner : type;
          def = r.classes.get(owner)?.methods.get(memberKey);
        }
        if (!def || !(def.flags & 0x100)) { self.#throwNew('Ljava/lang/NoSuchMethodError;', name); return JNI_ERR; }
        if (wide) { if (!index) { self.#throwNew('Ljava/lang/NoSuchMethodError;', `${name}: null function pointer`); return JNI_ERR; } self.registered.set(`${owner}->${memberKey}`, { lib, address: index, symbol: `<RegisterNatives ${memberKey} 0x${index.toString(16)}>` }); lib.jniIds?.nativeBound(owner, name, signature, index); continue; }
        const fn = lib.table.get(index); if (typeof fn !== 'function') { self.#throwNew('Ljava/lang/NoSuchMethodError;', `${name}: null function pointer`); return JNI_ERR; }
        self.registered.set(`${owner}->${memberKey}`, { lib, fn, symbol: `<RegisterNatives ${memberKey}>` });
      }
      return JNI_OK;
    };
    h.UnregisterNatives = (_env, cls) => { const type = self.#classType(cls); for (const key of [...self.registered.keys()]) if (key.startsWith(type + '->')) { self.registered.delete(key); const member = key.slice(type.length + 2), paren = member.indexOf('('); lib.jniIds?.nativeBound(type, member.slice(0, paren), member.slice(paren), null); } return JNI_OK; };
    return h;
  }
}

const defaultFor = type => type === 'J' || type === 'D' ? 0n : type.startsWith('L') || type.startsWith('[') ? null : 0;

export function decodeModifiedUtf8(b) {
  let out = '';
  for (let i = 0; i < b.length;) {
    const a = b[i++];
    if (a < 0x80) out += String.fromCharCode(a);
    else if ((a & 0xe0) === 0xc0) out += String.fromCharCode(((a & 0x1f) << 6) | (b[i++] & 0x3f));
    else if ((a & 0xf0) === 0xe0) out += String.fromCharCode(((a & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    else { const cp = ((a & 7) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f); out += String.fromCodePoint(cp); }
  }
  return out;
}
export function encodeModifiedUtf8(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) out.push(0xc0, 0x80);
    else if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); // supplementary characters stay as two 3-byte surrogates (CESU-8)
  }
  return Uint8Array.from(out);
}
