import { APKError, DexFile } from './apk-runtime.js?v=c69b9d5d6e0e';
import { createVectorNativeBindings } from './vector-native.js?v=c69b9d5d6e0e';
import { createMatrixNativeBindings } from './matrix-native.js?v=c69b9d5d6e0e';
import { createCharsetNativeBindings } from './charset-native.js?v=c69b9d5d6e0e';
import { createSqliteNativeBindings } from './sqlite-native.js?v=c69b9d5d6e0e';
import { createJavaTimeNativeBindings } from './java-time-native.js?v=c69b9d5d6e0e';
import { createMathNativeBindings } from './math-native.js?v=c69b9d5d6e0e';
import { createUnsafeNativeBindings } from './unsafe-native.js?v=c69b9d5d6e0e';
import { createZipNativeBindings } from './zip-native.js?v=c69b9d5d6e0e';
import { createLibcoreIoNativeBindings } from './libcore-io-native.js?v=c69b9d5d6e0e';
import { createNetworkNativeBindings } from './network-native.js?v=c69b9d5d6e0e';
import { createServicesNativeBindings } from './services-native.js?v=c69b9d5d6e0e';
import { createParcelNativeBindings } from './parcel-native.js?v=c69b9d5d6e0e';
import { createInputNativeBindings } from './input-native.js?v=c69b9d5d6e0e';
import { createViewHiddenNativeBindings } from './view-hidden-native.js?v=c69b9d5d6e0e';
import { createAudioNativeBindings } from './audio-native.js?v=c69b9d5d6e0e';
import { createFileObserverNativeBindings } from './file-observer-native.js?v=c69b9d5d6e0e';
import { createRegionNativeBindings } from './region-native.js?v=c69b9d5d6e0e';
import { createRenderThreadAnimators } from './rt-animators.js?v=c69b9d5d6e0e';
import { createIcuConverterNativeBindings } from './icu-converter-native.js?v=c69b9d5d6e0e';
import { createCoreApiNativeBindings } from './core-api-natives.js?v=c69b9d5d6e0e';
import { createMessageQueueNativeBindings } from './message-queue-native.js?v=c69b9d5d6e0e';
import { createProcessNativeBindings } from './process-native.js?v=c69b9d5d6e0e';
import { createTextLayoutNativeBindings } from './text-layout-native.js?v=c69b9d5d6e0e';
import { createColorFilterNativeBindings } from './color-filter-native.js?v=c69b9d5d6e0e';
import { createRenderNodeNativeBindings } from './rendernode-native.js?v=c69b9d5d6e0e';
import { createHardwareBufferNativeBindings } from './hardware-buffer-native.js?v=c69b9d5d6e0e';
import { createAnimatedVectorNativeBindings } from './animated-vector-native.js?v=c69b9d5d6e0e';
import { createRegexNativeBindings } from './regex-native.js?v=c69b9d5d6e0e';
import { createMemoryFileNativeBindings } from './memory-file-native.js?v=c69b9d5d6e0e';
import { IDENTITY_PROPERTIES, deviceProperty } from './device-identity.js?v=c69b9d5d6e0e';
import { methodHandleNativeBindings } from './method-handles.js?v=c69b9d5d6e0e';
import { noteDigest } from './shared-asset-bytes.js?v=c69b9d5d6e0e';

const MAX_FRAMEWORK_BYTES = 64 * 1024 * 1024;
const NATIVE_GET_INT = 'Landroid/os/SystemProperties;->native_get_int(Ljava/lang/String;I)I';
let cachedStatelessBindings = null;
function statelessNativeBindings() {
  if (cachedStatelessBindings) return cachedStatelessBindings;
  const list = [];
  for (const [key] of createRenderThreadAnimators(null).bindings) list.push([key, (runtime, args) => runtime.platform.rtAnimators.table.get(key)(runtime, args)]);
  for (const entry of [...createVectorNativeBindings(), ...createMatrixNativeBindings(), ...createCharsetNativeBindings(), ...createTextLayoutNativeBindings(), ...createColorFilterNativeBindings(), ...createHardwareBufferNativeBindings(), ...createRenderNodeNativeBindings(), ...createRegexNativeBindings(), ...createNetworkNativeBindings(), ...createServicesNativeBindings(), ...createParcelNativeBindings(), ...createInputNativeBindings(), ...createViewHiddenNativeBindings(), ...createAudioNativeBindings(), ...createFileObserverNativeBindings(), ...createRegionNativeBindings(), ...createAnimatedVectorNativeBindings(), ...createSqliteNativeBindings(), ...createJavaTimeNativeBindings(), ...createMathNativeBindings(), ...createUnsafeNativeBindings(), ...createZipNativeBindings(), ...createMemoryFileNativeBindings(), ...createLibcoreIoNativeBindings(), ...createIcuConverterNativeBindings(), ...createCoreApiNativeBindings(), ...createMessageQueueNativeBindings(), ...createProcessNativeBindings()]) list.push(entry);
  const methodHandles = new Map();
  methodHandleNativeBindings(methodHandles);
  for (const entry of methodHandles) list.push(entry);
  return cachedStatelessBindings = list;
}

/**
 * Explicit VM system properties. These describe the web device model, never host telemetry: the device identity (src/device-identity.js, the build.prop of the lab's Android 13
 * user image), the display density and SDK extension levels of an android-13 device, and whatever `properties` a test sets over them. The identity's ABI properties follow the
 * runtime's ABI configuration (deviceProperty).
 */
export function createFrameworkNativeBindings({ properties = {}, onBoundary = null } = {}) {
  const state = new Map([...IDENTITY_PROPERTIES, ...(properties instanceof Map ? properties : Object.entries({ 'ro.sf.lcd_density': '160', 'build.version.extensions.r': '3', 'build.version.extensions.s': '3', 'build.version.extensions.t': '3', ...properties }))]);
  const lookup = (runtime, key) => deviceProperty(runtime, key, state);
  const bindings = new Map([[NATIVE_GET_INT, (runtime, args, method) => {
    const [key, fallback] = args;
    if (typeof key !== 'string' || !Number.isInteger(fallback)) throw new APKError('Invalid SystemProperties native_get_int arguments');
    const text = lookup(runtime, key)?.trim() ?? null;
    let value = fallback | 0;
    if (text !== null && /^[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text)) {
      const negative = text.startsWith('-'), unsigned = text.replace(/^[+-]/, '');
      const number = Number(unsigned) * (negative ? -1 : 1);
      if (Number.isSafeInteger(number) && number >= -2147483648 && number <= 2147483647) value = number | 0;
    }
    onBoundary?.({ key: method.key, property: key, value, source: 'explicit-web-device-properties' });
    runtime.record(`PROPERTY ${key}=${value} [web-device-model]`);
    return value;
  }]]);
  bindings.set('Landroid/os/SystemProperties;->native_get_boolean(Ljava/lang/String;Z)Z',(runtime,[key,fallback],method)=>{
    if(typeof key!=='string'||![0,1].includes(fallback))throw new APKError('Invalid SystemProperties native_get_boolean arguments');
    const value=lookup(runtime,key);
    // Android13 system/libbase/parsebool.cpp: exact, case-sensitive spellings.
    const result=['1','y','yes','on','true'].includes(value)?1:['0','n','no','off','false'].includes(value)?0:fallback;
    onBoundary?.({key:method.key,property:key,value:result,source:'explicit-web-device-properties'});
    runtime.record(`PROPERTY ${key}=${!!result} [web-device-model]`);return result;
  });
  // SystemProperties.getLong -> property_get_int64 (android::base::ParseInt<int64_t>): decimal or 0x hex with an optional sign, within the int64 range, else the default.
  bindings.set('Landroid/os/SystemProperties;->native_get_long(Ljava/lang/String;J)J',(runtime,[key,fallback],method)=>{
    if(typeof key!=='string'||typeof fallback!=='bigint')throw new APKError('Invalid SystemProperties native_get_long arguments');
    const text=lookup(runtime,key)?.trim()??null;let value=fallback;
    if(text!==null&&/^[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text)){const negative=text.startsWith('-'),digits=text.replace(/^[+-]/,''),parsed=BigInt(digits)*(negative?-1n:1n);if(parsed>=-(2n**63n)&&parsed<2n**63n)value=parsed;}
    onBoundary?.({key:method.key,property:key,value:String(value),source:'explicit-web-device-properties'});runtime.record(`PROPERTY ${key}=${value} [web-device-model]`);return value;
  });
  // SystemProperties.addChangeCallback(Runnable) registers the process for property-change callbacks. The web device's properties never change while an app runs, so no callback is ever due;
  // native_report_sysprop_change would only notify other processes, of which there are none.
  bindings.set('Landroid/os/SystemProperties;->native_add_change_callback()V',(runtime)=>{runtime.record('PROPERTY change callback registered [web-device properties are constant while the app runs]');});
  bindings.set('Landroid/os/SystemProperties;->native_report_sysprop_change()V',()=>{});
  // SystemProperties.find(name) -> __system_property_find: a handle to a property the web device model has, 0 (find() answers null) for one it lacks. A handle reads the same table the
  // key-based natives read (the original PropertyInvalidatedCache polls its nonce property this way; the unset nonce means "never cache").
  const handleKeys = [], SP = 'Landroid/os/SystemProperties;->';
  bindings.set(`${SP}native_find(Ljava/lang/String;)J`, (runtime, [key]) => {
    if (typeof key !== 'string') throw new APKError('Invalid SystemProperties native_find arguments');
    if (lookup(runtime, key) === null) return 0n;
    let at = handleKeys.indexOf(key); if (at < 0) at = handleKeys.push(key) - 1;
    return BigInt(at + 1);
  });
  for (const [signature, keyed] of [['native_get(J)Ljava/lang/String;', 'native_get(Ljava/lang/String;)Ljava/lang/String;'], ['native_get_int(JI)I', 'native_get_int(Ljava/lang/String;I)I'], ['native_get_long(JJ)J', 'native_get_long(Ljava/lang/String;J)J'], ['native_get_boolean(JZ)Z', 'native_get_boolean(Ljava/lang/String;Z)Z']]) {
    bindings.set(`${SP}${signature}`, (runtime, [handle, ...rest], method) => {
      const key = handleKeys[Number(handle) - 1]; if (key === undefined) throw new APKError(`Invalid SystemProperties property handle ${handle}`);
      return bindings.get(`${SP}${keyed}`)(runtime, [key, ...rest], { ...method, key: `${SP}${keyed}` });
    });
  }
  // SystemProperties.get(key[, default]) -> android::base::GetProperty (android_os_SystemProperties.cpp): the stored value, else the default ("" without one); an empty value
  // reads as the default too ("the default if the property is empty or doesn't exist", libbase properties.h).
  for (const [signature, hasDefault] of [['native_get(Ljava/lang/String;)Ljava/lang/String;', false], ['native_get(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', true]]) bindings.set(`Landroid/os/SystemProperties;->${signature}`, (runtime, args, method) => {
    const key = args[0]; if (typeof key !== 'string') throw new APKError('Invalid SystemProperties native_get arguments');
    const stored = lookup(runtime, key), found = stored !== null && stored !== '', value = found ? stored : hasDefault ? args[1] : '';
    onBoundary?.({ key: method.key, property: key, value, source: 'explicit-web-device-properties' }); runtime.record(`PROPERTY ${key}=${found ? value : '<unset>'} [web-device-model]`); return value;
  });
  for (const name of ['newUnpaddedArray', 'newNonMovableArray']) {
    const fn = (runtime, args) => {
      runtime.object(args[0]); const component = runtime.object(args[1]).classType;
      if (!component || component === 'V') runtime.throwJava('Ljava/lang/IllegalArgumentException;', 'Invalid array component type');
      const value = runtime.newArray('[' + component, args[2]);
      runtime.object(value).nonMovable = name === 'newNonMovableArray';
      return value;
    };
    if (name === 'newUnpaddedArray') fn.isDefaultNewUnpaddedArray = true;
    bindings.set(`Ldalvik/system/VMRuntime;->${name}(Ljava/lang/Class;I)Ljava/lang/Object;`, fn);
  }
  bindings.set('Ldalvik/system/VMRuntime;->addressOf(Ljava/lang/Object;)J', (runtime, args) => {
    runtime.object(args[0]); const value = args[1];
    if (value === null || value === 0) return 0n;
    const object = runtime.object(value);
    if (!object.type.startsWith('[')) runtime.throwJava('Ljava/lang/IllegalArgumentException;', 'not an array');
    if (!/^\[[ZBCSIJFD]$/.test(object.type)) runtime.throwJava('Ljava/lang/IllegalArgumentException;', 'not a primitive array');
    if (!object.nonMovable) runtime.throwJava('Ljava/lang/RuntimeException;', 'Trying to get address of movable array object');
    return runtime.nativeArrayHandle(value);
  });
  const referenceField='Ljava/lang/ref/Reference;->referent:Ljava/lang/Object;';
  for(const [name,signature]of [['getReferent','()Ljava/lang/Object;'],['refersTo0','(Ljava/lang/Object;)Z'],['clearReferent','()V']])bindings.set(`Ljava/lang/ref/Reference;->${name}${signature}`,(runtime,args)=>{
    const object=runtime.object(args[0]),referent=object.fields.get(referenceField)??null;
    if(name==='getReferent')return referent;
    if(name==='clearReferent'){runtime.storeField(object.fields,referenceField,null);return;}
    return referent===args[1]||(referent?.ref!==undefined&&referent.ref===args[1]?.ref)?1:0;
  });
  bindings.set('Ldalvik/system/VMRuntime;->setTargetSdkVersionNative(I)V',(runtime,args,method)=>{
    runtime.object(args[0]);const target=args[1];if(!Number.isInteger(target)||target<1)throw new APKError('Invalid VM target SDK bootstrap');
    runtime.targetSdkVersion=target;runtime.record(`TARGET_SDK ${target} [actual APK manifest / virtual ART compatibility profile]`);
    onBoundary?.({key:method.key,value:target,source:'actual-apk-target-sdk'});
  });
  // VMRuntime.setDedupeHiddenApiWarnings(boolean): StrictMode toggles whether hidden-API warnings repeat (detectNonSdkApiUsage). The lab raises no hidden-API warnings; the flag is only kept.
  bindings.set('Ldalvik/system/VMRuntime;->setDedupeHiddenApiWarnings(Z)V',(runtime,args)=>{runtime.dedupeHiddenApiWarnings=!!args[0];});
  // android.media.MediaDrm / MediaCrypto (the original classes): the lab device has no DRM plugin installed (like an emulator image without Widevine), which is what the JNI layer answers
  // for every scheme -- no crypto scheme is supported and creating a MediaDrm / MediaCrypto fails exactly as frameworks/base/media/jni does when the plugin factory finds no plugin.
  bindings.set('Landroid/media/MediaDrm;->native_init()V', () => {});
  bindings.set('Landroid/media/MediaDrm;->isCryptoSchemeSupportedNative([BLjava/lang/String;I)Z', () => 0);
  bindings.set('Landroid/media/MediaDrm;->native_setup(Ljava/lang/Object;[BLjava/lang/String;)V', (runtime) => { runtime.throwJava('Landroid/media/UnsupportedSchemeException;', 'Failed to instantiate drm object.'); });
  bindings.set('Landroid/media/MediaCrypto;->native_init()V', () => {});
  bindings.set('Landroid/media/MediaCrypto;->isCryptoSchemeSupportedNative([B)Z', () => 0);
  bindings.set('Landroid/media/MediaCrypto;->native_setup([B[B)V', (runtime) => { runtime.throwJava('Landroid/media/MediaCryptoException;', 'Failed to instantiate crypto object.'); });
  // java.lang.reflect.Parameter.getAnnotationNative(executable, index, annotationClass) (art java_lang_reflect_Parameter.cc): the runtime-visible annotation of that type on the parameter, or null.
  bindings.set('Ljava/lang/reflect/Parameter;->getAnnotationNative(Ljava/lang/reflect/Executable;ILjava/lang/Class;)Ljava/lang/annotation/Annotation;', (runtime, [executable, index, annotationClass]) => {
    const owner = runtime.typeOf(executable), rows = runtime.dispatch({ owner, name: 'getParameterAnnotations', parameters: [], result: '[[Ljava/lang/annotation/Annotation;', signature: '()[[Ljava/lang/annotation/Annotation;' }, [executable], 'virtual');
    const wanted = runtime.object(annotationClass).classType, row = runtime.array(rows).elements[index];
    return runtime.array(row).elements.find(annotation => runtime.typeOf(annotation) === wanted) ?? null;
  });
  // The web device has no atrace/kernel tracing session. Original Trace.java
  // decides whether to emit each section/counter from this explicit tag mask.
  // Emission and enablement natives remain unbound rather than reporting success.
  const defaultTraceTags = runtime => {
    runtime.record('TRACE enabled tags=0 [web-device profiling disabled]'); return 0n;
  };
  defaultTraceTags.isDefaultTraceEnabledTags = true;
  bindings.set('Landroid/os/Trace;->nativeGetEnabledTags()J', defaultTraceTags);
  // Trace.setAppTracingAllowed (android_os_Trace.cpp -> atrace_set_tracing_enabled): only sets whether app sections may be traced once a session asks for them; with no
  // session (enabled tags 0 above) nothing is ever emitted either way. The flag is kept on the runtime and recorded.
  bindings.set('Landroid/os/Trace;->nativeSetAppTracingAllowed(Z)V', (runtime, [allowed]) => { runtime.appTracingAllowed = !!allowed; runtime.record(`TRACE app tracing allowed=${!!allowed} [no tracing session]`); });
  for (const [key, binding] of statelessNativeBindings()) bindings.set(key, binding);
  bindings.systemProperties = state;   // the same table for native code (src/arm64/glue.js: __system_property_get / find / foreach)
  return bindings;
}

async function sha256(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    const pre = globalThis.__apkBootstrapDigests?.get(bytes.buffer);
    if (pre !== undefined) { globalThis.__apkBootstrapDigests.delete(bytes.buffer); return pre; }
  }
  const input = typeof SharedArrayBuffer === 'function' && bytes.buffer instanceof SharedArrayBuffer ? bytes.slice() : bytes;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += (digest[i] < 16 ? '0' : '') + digest[i].toString(16);
  return hex;
}

async function responseBytes(response, limit, label) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (declared > limit) throw new APKError(`${label} exceeds size limit`);
  if (!response.body?.getReader) { const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.length > limit) throw new APKError(`${label} exceeds size limit`); return bytes; }
  const reader = response.body.getReader(), chunks = []; let length = 0;
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    length += value.byteLength;
    if (length > limit) { await reader.cancel(); throw new APKError(`${label} exceeds size limit`); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Loads a source-compiled AOSP DEX layer as code, not a generated list of framework shims. */
export class FrameworkProvider {
  constructor({ bytes = null, url = new URL('../framework-aosp/framework.dex', import.meta.url), filename = 'framework-aosp/framework.dex', metadata = {}, provenanceURL = null,
    expectedSha256 = null, properties = {}, fetchImpl = globalThis.fetch, nativeBindings = null, onBoundary = null, inflatePool = null } = {}) {
    this.bytes = bytes; this.url = url;this.filename=filename; this.metadata = metadata; this.provenanceURL = provenanceURL; this.expectedSha256 = expectedSha256;
    this.inflatePool = inflatePool;
    // WorkerGlobalScope.fetch is a WebIDL method: preserve its global receiver rather
    // than accidentally invoking the extracted function with this provider as `this`.
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : fetchImpl;
    this._bindingOptions = { properties, onBoundary, extra: nativeBindings };
    this._nativeBindings = null;
    if (nativeBindings) for (const [key, binding] of nativeBindings instanceof Map ? nativeBindings : Object.entries(nativeBindings)) {
      if (typeof binding !== 'function') throw new APKError(`Framework native binding is not callable: ${key}`);
    }
    this.pending = null;
  }
  get nativeBindings() {
    if (this._nativeBindings !== null) return this._nativeBindings;
    const bindings = createFrameworkNativeBindings({ properties: this._bindingOptions.properties, onBoundary: this._bindingOptions.onBoundary });
    const extra = this._bindingOptions.extra;
    if (extra) for (const [key, binding] of extra instanceof Map ? extra : Object.entries(extra)) bindings.set(key, binding);
    return this._nativeBindings = bindings;
  }
  async load({ onProgress = null } = {}) {
    if (!this.pending) this.pending = this.loadOnce(onProgress).catch(error => { this.pending = null; throw error; });
    return this.pending;
  }
  async loadOnce(onProgress) {
    await onProgress?.({ phase: 'framework', completed: 0, total: 1, message: 'Loading source-compiled AOSP framework DEX' });
    // the provenance and the DEX are fetched together (one round trip, not two); the DEX is checked against the provenance's SHA-256 once both are in
    const readProvenance = async () => {
      if (!this.provenanceURL) return this.metadata;
      if (typeof this.fetchImpl !== 'function') throw new APKError('Framework provenance requires a static asset fetch or injected metadata');
      const response = await this.fetchImpl(this.provenanceURL);
      if (!response.ok) throw new APKError(`AOSP provenance asset could not be loaded (${response.status})`);
      return { ...JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await responseBytes(response, 4 * 1024 * 1024, 'AOSP provenance'))), ...this.metadata };
    };
    const readBytes = async () => {
      if (this.bytes) return this.bytes instanceof Uint8Array ? this.bytes : new Uint8Array(this.bytes);
      if (typeof this.fetchImpl !== 'function') throw new APKError('AOSP framework requires injected bytes or a local static asset URL');
      const response = await this.fetchImpl(this.url);
      if (!response.ok) throw new APKError(`AOSP framework asset could not be loaded (${response.status}): ${this.url}`);
      return responseBytes(response, MAX_FRAMEWORK_BYTES, 'AOSP framework asset');
    };
    const [sourceMetadata, bytes] = await Promise.all([readProvenance(), readBytes()]);
    if (bytes.byteLength > MAX_FRAMEWORK_BYTES) throw new APKError('AOSP framework DEX exceeds 64 MiB limit');
    const hashPromise = sha256(bytes, this.inflatePool);
    const filename = this.filename;
    let dex = null, dexError = null;
    try { dex = new DexFile(bytes, { filename, maxBytes: MAX_FRAMEWORK_BYTES }); } catch (error) { dexError = error; }
    const hash = await hashPromise;
    if (hash) noteDigest(bytes, hash);
    const expectedSha256 = this.expectedSha256 ?? sourceMetadata.sha256 ?? null;
    if (expectedSha256 && !hash) throw new APKError('SHA-256 verification requires Web Crypto for the AOSP framework');
    if (expectedSha256 && hash !== expectedSha256.toLowerCase()) throw new APKError('AOSP framework SHA-256 mismatch');
    if (dexError) throw dexError;
    const metadata = { ...sourceMetadata, enabled: true, filename, bytes: bytes.byteLength, sha256: hash, virtualAndroidApiLevel: sourceMetadata.virtualAndroidApiLevel ?? 28,
      classes: dex.classes.size, methods: dex.methods.length, nativeBoundaries: [...this.nativeBindings.keys()],
      source: 'source-compiled-AOSP', policy: 'curated-boot-parent-first' };
    await onProgress?.({ phase: 'framework', completed: 1, total: 1, message: `AOSP DEX ready: ${dex.classes.size} framework classes` });
    return { files: [{ filename, dex }], nativeBindings: this.nativeBindings, metadata };
  }
}
