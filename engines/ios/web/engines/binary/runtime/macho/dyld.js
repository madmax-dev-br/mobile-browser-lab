// The dynamic loader: maps Mach-O images into the process, builds the dependency graph from LC_LOAD_DYLIB / weak / re-export / upward commands (install names with
// @rpath, @executable_path and @loader_path resolved inside the app bundle and the system image), applies chained fixups or the legacy rebase/bind opcodes, binds
// two-level (flat fallback recorded), runs initializers and terminators, sets up thread-local variables, and answers the dyld API (macho/dyld-api.js).
// Libraries the lab implements itself (libSystem) are "HLE images": their exports are lab functions and data objects.
import { APKError } from '../engine/apk-error.js';
import { parseMachO, LazyExports, symtabExports, cstr, decodeName, describeSlices, MH, S, EXPORT, VM_PROT } from './macho.js';
import { chainedImports, walkChains, applyChainedFixups, isArm64ePointerFormat, decodeArm64eChainedPtr, walkRebaseOpcodes, walkBindOpcodes, ORDINAL } from './fixups.js';
import { wasmHostOn, WASM_HASH_SEED_SLOT } from '../engine/wasm-host.js';
import { PAGE, UNRESOLVED_BASE } from './process.js';
import { tolerate } from '../libsystem/tolerant.js';
const COMPLEX_NAMES = new Set(['cabs', 'cacos', 'cacosh', 'carg', 'casin', 'casinh', 'catan', 'catanh', 'ccos', 'ccosh', 'cexp', 'cimag', 'clog', 'conj', 'cpow', 'cproj', 'creal', 'csin', 'csinh', 'csqrt', 'ctan', 'ctanh'].flatMap(n => [`_${n}`, `_${n}f`, `_${n}l`]));
const UNRESOLVED_HI = Math.floor(UNRESOLVED_BASE / 4294967296);

const dirname = p => p.slice(0, p.lastIndexOf('/')) || '/';
const basename = p => p.slice(p.lastIndexOf('/') + 1);
function normalize(path) { const out = []; for (const part of path.split('/')) { if (part === '' || part === '.') continue; if (part === '..') out.pop(); else out.push(part); } return '/' + out.join('/'); }
const prot = p => `${p & VM_PROT.READ ? 'r' : '-'}${p & VM_PROT.WRITE ? 'w' : '-'}${p & VM_PROT.EXECUTE ? 'x' : '-'}`;
/**
 * An image's symbols in address order, equal addresses in their table order (the order eachSymbol visited them): { addresses: Float64Array, refs: Int32Array }.
 * Each symbol is one number, (address - base) * 2^21 + its index, sorted as a typed array (a native numeric sort: about a third of the time of a comparator
 * sort over the indices, ~25 ms instead of ~75 ms for a SwiftUI image, which the heartbeat and dladdr build while the app starts). The key is exact while
 * every address lies in [base, base + 2^32) and there are fewer than 2^21 symbols; otherwise the comparator sort, which orders the same way.
 */
export function sortedSymbols(addr, ref, base) {
  const n = addr.length, SPAN = 4294967296, IDX = 2097152;
  let fits = n < IDX && Number.isFinite(base);
  if (fits) for (let i = 0; i < n; i++) { const o = addr[i] - base; if (!(o >= 0 && o < SPAN)) { fits = false; break; } }
  const addresses = new Float64Array(n), refs = new Int32Array(n);
  if (fits) {
    const key = new Float64Array(n); for (let i = 0; i < n; i++) key[i] = (addr[i] - base) * IDX + i;
    key.sort();
    for (let k = 0; k < n; k++) { const i = key[k] % IDX; addresses[k] = addr[i]; refs[k] = ref[i]; }
  } else {
    const order = Array.from(addr.keys()).sort((a, b) => addr[a] - addr[b] || a - b);   // stable: equal addresses keep the table's order, the sidecar's after
    for (let k = 0; k < n; k++) { addresses[k] = addr[order[k]]; refs[k] = ref[order[k]]; }
  }
  return { addresses, refs };
}

/**
 * Install names the image answers with other images (an install-name table, ../frameworks-plan/OVERLAYS.md and ../foundation/FOR-ENGINE-OVERLAYS.md): an app
 * that links one of these names binds its symbols, two-level, in the listed images in order; a symbol none of them exports stays unresolved by name under
 * the name the app linked. Used only when the name itself is not a file of the image.
 *   - libswift_DarwinFoundation1/2/3: the SDK's libswiftDarwin re-exports them and they hold module Darwin's names; the lab builds all of module Darwin into
 *     its one libswiftDarwin, so they are aliases of it.
 *   - libswiftCoreGraphics: a re-export stub of CoreGraphics.framework; the CGFloat names it held for deployment targets in [12.2, 16.0) moved to
 *     libswiftCoreFoundation, so both are searched.
 *   - any other /usr/lib/swift/libswiftM.dylib: the thin re-export stub of M.framework (libswiftFoundation, libswiftUIKit, libswiftMapKit, ...), when the image
 *     has that framework.
 */
const SWIFT = '/usr/lib/swift/', framework = m => `/System/Library/Frameworks/${m}.framework/${m}`;
export const ALIASES = new Map([
  ...[1, 2, 3].map(k => [`${SWIFT}libswift_DarwinFoundation${k}.dylib`, { targets: [`${SWIFT}libswiftDarwin.dylib`], why: `module Darwin's names, which the lab's single libswiftDarwin holds (the SDK's libswiftDarwin re-exports libswift_DarwinFoundation${k})` }]),
  // the split platform overlays (Swift 6 SDKs): each is a stub that re-exports one libswift_DarwinFoundationN (libswift_stdio, _time and sys_time: 2;
  // _errno and _math: 1; _signal and unistd: 3), and an app built for a deployment target in [18.0, 26.0) binds Darwin's names there ($ld$previous in the
  // SDK's stubs); the lab's libswiftDarwin holds all of them
  ...[['_errno', 1], ['_math', 1], ['_stdio', 2], ['_time', 2], ['sys_time', 2], ['_signal', 3], ['unistd', 3]].map(([m, k]) => [`${SWIFT}libswift${m}.dylib`, { targets: [`${SWIFT}libswiftDarwin.dylib`], why: `the SDK's libswift${m} re-exports libswift_DarwinFoundation${k}, whose names the lab's single libswiftDarwin holds` }]),
  [`${SWIFT}libswiftCoreGraphics.dylib`, { targets: [framework('CoreGraphics'), `${SWIFT}libswiftCoreFoundation.dylib`], why: 'a re-export stub of CoreGraphics.framework; its CGFloat names live in libswiftCoreFoundation since deployment target 16.0' }],
]);
/** Which slice of a universal file dyld takes for an arm64 iOS Simulator process (GradedArchitectures: CPU_SUBTYPE_ARM64_ALL, then ARM64_V8; arm64e and other
 *  subtypes are not graded) against the lab's, with every slice's architecture, subtype, file offset, platform and minimum OS: the unresolved-import report. */
export function sliceChoice(slice) {
  const all = slice.all ?? [], dyld = all.find(s => s.cputype === 0x0100000c && s.subtype === 0) ?? all.find(s => s.cputype === 0x0100000c && s.subtype === 1);
  return `dyld's grading for an arm64 iOS Simulator process, ARM64_ALL then ARM64_V8, takes ${dyld ? `slice ${dyld.index + 1}` : 'none of them'}${dyld && dyld.index !== slice.index ? `, NOT the lab's slice ${slice.index + 1}` : ''}; slices: ${describeSlices(slice)}`;
}
export function overlayAlias(name) {
  const fixed = ALIASES.get(name); if (fixed) return fixed;
  const m = /^\/usr\/lib\/swift\/libswift([A-Za-z]\w*)\.dylib$/.exec(name);
  return m ? { targets: [framework(m[1])], why: `the thin re-export stub of ${m[1]}.framework (current iOS keeps the overlay's Swift API in the framework)` } : null;
}
/** What an embedder's vfs(path) returned, as the Uint8Array the loader reads: a Uint8Array (any view: a subarray at any offset of any buffer, resizable or
 *  shared), another typed array or DataView (its bytes), an ArrayBuffer or SharedArrayBuffer; null or undefined is "no such file". Anything else (a Promise,
 *  a lazily produced object, a string) is refused by name: the loader reads synchronously (an embedder that brings files later uses fetchImage). */
export function asBytes(value, path) {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)) return new Uint8Array(value);
  const what = typeof value?.then === 'function' ? 'a Promise (the loader reads synchronously: bring the file first, or launch with fetchImage)' : typeof value === 'object' ? `an object (${value.constructor?.name ?? 'no constructor'}) that is not bytes` : `a ${typeof value}`;
  throw new APKError(`dyld: the embedder's file system returned ${what} for ${path}`, { kind: 'embedder', path });
}
/**
 * Where each of `names` appears in the images' symbol tables (an unresolved import's report, Dyld.definedElsewhere): name -> [{ image, s: { type } }], stabs
 * left out. The nlist entries are read in place: a name's bytes are hashed (FNV-1a) as they are walked, and decoded only when the hash is one of a wanted
 * name's, so the scan allocates nothing per entry whatever the size of the tables (tests/loader-stress.test.mjs bounds its heap).
 */
const SYS_SELECTOR_CACHE = new Map();
const SYS_EXPORT_CACHE = new Map();
const SYS_HEADER_SYM_CACHE = new Map();
const SYS_MACHO_CACHE = new Map();
const SYS_CHAINED_IMPORTS_CACHE = new Map();
const SYS_RESOLVED_IMPORTS_CACHE = new Map();
export function clearDyldCaches({ aggressive = false } = {}) {
  SYS_CHAINED_IMPORTS_CACHE.clear();
  SYS_RESOLVED_IMPORTS_CACHE.clear();
  if (aggressive) {
    SYS_SELECTOR_CACHE.clear();
    SYS_EXPORT_CACHE.clear();
    SYS_HEADER_SYM_CACHE.clear();
    SYS_MACHO_CACHE.clear();
  }
}
const THROWN_INTERPOSE_NAMES = new Set(['_objc_exception_throw', '___cxa_throw']);
const SWIFT_ARC_FAST_EXPORTS = new Set([
  '_swift_retain', '_swift_retain_preservemost',
  '_swift_release', '_swift_release_preservemost',
  '_swift_bridgeObjectRetain', '_swift_bridgeObjectRelease',
  '_swift_retain_n', '_swift_release_n',
  '_swift_isUniquelyReferenced_nonNull_native',
  '_swift_allocObject', '_swift_slowAlloc',
  '_swift_deallocObject', '_swift_slowDealloc',
  '__swift_isClassOrObjCExistentialType',
  '_$ss6HasherV9_finalizeSiyF',
  '_$ss6HasherV7combine5bytesySW_tF',
  '_$ss6HasherV8_combineyySuF', '_$ss6HasherV8_combineyys6UInt64VF',
  '_$ss6HasherV5_hash4seed_S2i_SutFZ', '_$ss6HasherV5_hash4seed_S2i_s6UInt64VtFZ',
  '_$ss6HasherV5_hash4seed5bytes5countS2i_s6UInt64VSitFZ',
  '_$ss6HasherV5_hash4seed5bytesS2i_SWtFZ',
]);

export function sysImageDepsSig(image, seen = null) {
  if (image._sysDepsSig !== undefined) return image._sysDepsSig;
  const s = seen ?? new Set();
  if (s.has(image)) return 'C';
  s.add(image);
  const parts = [];
  for (let i = 0; i < image.deps.length; i++) {
    const d = image.deps[i];
    if (d?.image && !d.also) {
      const im = d.image;
      parts.push(`${im.m.uuid ?? ''}:${im.base.toString(16)}`);
      if (d.kind === 'reexport' || d.reexport) parts.push(`[${sysImageDepsSig(im, s)}]`);
    } else if (d?.hle) parts.push('H');
    else parts.push('M');
  }
  const sig = parts.join(',');
  if (!seen) image._sysDepsSig = sig;
  return sig;
}

/**
 * Offline pre-linker called during idle warm-up (worker.mjs warmSystem Phase 2): parses chained imports and resolves
 * static system-to-system bind targets into compact Float64Array entries in SYS_RESOLVED_IMPORTS_CACHE (~120 KiB total,
 * zero segment copying), so Dyld.applyFixups skips export-trie lookups on both first and repeat runs.
 */
export function prewarmSystemFixups(bytesByPath, layout, shouldStop = null) {
  if (!bytesByPath?.size || !layout?.byPath) return 0;
  const simByPath = new Map();
  for (const [p, bytes] of bytesByPath) {
    if (shouldStop?.()) return 0;
    const base = layout.byPath.get(p);
    if (base === undefined || !bytes || bytes.length < 64) continue;
    const machoKey = quickMachoUuidKey(p, bytes);
    let cached = machoKey ? SYS_MACHO_CACHE.get(machoKey) : null;
    if (!cached) {
      try {
        const parsed = parseMachO(bytes, p);
        if (machoKey && parsed.fatOffset === 0 && !parsed.slice) {
          if (SYS_MACHO_CACHE.size >= 128) SYS_MACHO_CACHE.clear();
          cached = { ...parsed, bytes: null, segments: parsed.segments.map(s => ({ ...s })) };
          SYS_MACHO_CACHE.set(machoKey, cached);
        }
      } catch { continue; }
    }
    if (!cached?.uuid || !cached.exports?.range) continue;
    const m = { ...cached, bytes, segments: cached.segments.map(s => ({ ...s })) };
    const segs = m.segments.filter(s => s.name !== '__PAGEZERO' && s.vmsize > 0);
    if (!segs.length) continue;
    const low = Math.min(...segs.map(s => s.vmaddr));
    const text = m.segments.find(s => s.name === '__TEXT' && s.fileoff === 0) ?? segs[0];
    const slide = base - low;
    const expCacheKey = `${p}|${m.uuid}|${m.exports.range[0]}|${m.exports.range[1]}`;
    let sharedExp = SYS_EXPORT_CACHE.get(expCacheKey);
    if (!sharedExp) { if (SYS_EXPORT_CACHE.size >= 128) SYS_EXPORT_CACHE.clear(); SYS_EXPORT_CACHE.set(expCacheKey, sharedExp = new Map()); }
    const exports = new LazyExports(bytes, m.exports.range[0], m.exports.range[1], sharedExp);
    simByPath.set(p, { path: p, m, base: text.vmaddr + slide, unslidBase: text.vmaddr, slide, exports, deps: null });
  }
  const simLookup = (sim, name, seen = null) => {
    if (!sim) return null;
    if (seen !== null) { if (seen.has(sim)) return null; seen.add(sim); }
    const e = sim.exports.get(name);
    if (e) {
      if (e.flags & EXPORT.REEXPORT) {
        const { ordinal, name: other } = e.reexport;
        if (ordinal === 0 || ordinal > sim.deps.length) return null;
        const t = sim.deps[ordinal - 1];
        if (!t?.image) return null;
        return simLookup(t.image, other, other !== name ? null : (seen ?? new Set([sim])));
      }
      if ((e.flags & EXPORT.STUB_AND_RESOLVER) || ((e.flags & EXPORT.FUNCTION_VARIANT) && sim.m.functionVariants)) return null;
      const kind = e.flags & EXPORT.KIND_MASK;
      if (kind === EXPORT.ABSOLUTE) return e.offset === 0 || e.offset === 0n ? null : e.offset;
      const v = sim.base + e.offset;
      return v === 0 ? null : v;
    }
    const rx = sim._reexports;
    if (rx?.length) {
      const nextSeen = seen ?? new Set([sim]);
      for (let i = 0; i < rx.length; i++) {
        if (!rx[i]?.image) return null;
        const v = simLookup(rx[i].image, name, nextSeen);
        if (v !== null) return v;
      }
    }
    return null;
  };
  for (const sim of simByPath.values()) {
    const deps = [], reexports = [];
    for (const d of sim.m.dylibs) {
      let target = simByPath.get(d.name);
      if (!target && d.name.startsWith('@loader_path/')) {
        target = simByPath.get(normalize(`${dirname(sim.path)}/${d.name.slice(13)}`));
      } else if (!target && d.name.startsWith('@rpath/')) {
        const rest = d.name.slice(7);
        for (const rp of sim.m.rpaths ?? []) {
          const baseDir = rp.startsWith('@loader_path/') ? normalize(`${dirname(sim.path)}/${rp.slice(13)}`) : rp === '@loader_path' ? dirname(sim.path) : rp;
          const cand = simByPath.get(normalize(`${baseDir}/${rest}`));
          if (cand) { target = cand; break; }
        }
        if (!target) target = simByPath.get(normalize(`${dirname(sim.path)}/${rest}`));
      }
      if (!target) {
        const alias = ALIASES.get(d.name) ?? overlayAlias(d.name);
        if (alias) {
          const found = alias.targets.map(t => simByPath.get(t)).filter(Boolean);
          if (found.length === 1) target = found[0];
        }
      }
      const isHle = d.name === '/usr/lib/libSystem.B.dylib' || d.name.startsWith('/usr/lib/system/libsystem_') || d.name.startsWith('/lab/');
      const rec = target ? { image: target, kind: d.kind, name: d.name } : isHle ? { hle: true, kind: d.kind, name: d.name } : { missing: true, kind: d.kind, name: d.name };
      deps.push(rec);
      if (d.kind === 'reexport') reexports.push(rec);
    }
    sim.deps = deps;
    sim._reexports = reexports;
  }
  const orderedSims = [...simByPath.values()].sort((a, b) => b.m.bytes.length - a.m.bytes.length);
  let built = 0;
  for (const sim of orderedSims) {
    if (shouldStop?.()) break;
    if (!sim.m.chainedFixups) continue;
    const resKey = `${sim.path}|${sim.m.uuid}|${sysImageDepsSig(sim)}`;
    if (SYS_RESOLVED_IMPORTS_CACHE.has(resKey)) continue;
    const ciKey = `${sim.path}|${sim.m.uuid}|${sim.m.chainedFixups[0]}|${sim.m.chainedFixups[1]}`;
    let ci = SYS_CHAINED_IMPORTS_CACHE.get(ciKey);
    if (!ci) {
      ci = chainedImports(sim.m);
      if (SYS_CHAINED_IMPORTS_CACHE.size >= 128) SYS_CHAINED_IMPORTS_CACHE.clear();
      SYS_CHAINED_IMPORTS_CACHE.set(ciKey, ci);
    }
    const imports = ci.imports, vals = new Float64Array(imports.length);
    let hasComplex = false;
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i];
      if (!hasComplex && COMPLEX_NAMES.has(imp.name)) hasComplex = true;
      if (imp.ordinal <= 0 || THROWN_INTERPOSE_NAMES.has(imp.name) || SWIFT_ARC_FAST_EXPORTS.has(imp.name)) { vals[i] = -1; continue; }
      const dep = sim.deps[imp.ordinal - 1];
      if (!dep?.image) { vals[i] = -1; continue; }
      const v = simLookup(dep.image, imp.name, null);
      vals[i] = typeof v === 'number' && v > 0 && v < UNRESOLVED_BASE ? v : -1;
    }
    if (SYS_RESOLVED_IMPORTS_CACHE.size >= 128) SYS_RESOLVED_IMPORTS_CACHE.clear();
    SYS_RESOLVED_IMPORTS_CACHE.set(resKey, { vals, hasComplex });
    built++;
  }
  return built;
}
function quickMachoUuidKey(path, bytes) {
  if (!(path.startsWith('/usr/') || path.startsWith('/System/')) || bytes.length < 64) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 16384));
  if (dv.getUint32(0, true) !== 0xfeedfacf) return null;
  const ncmds = dv.getUint32(16, true), sizeofcmds = dv.getUint32(20, true);
  if (32 + sizeofcmds > dv.byteLength) return null;
  for (let i = 0, o = 32; i < ncmds && o + 8 <= 32 + sizeofcmds; i++) {
    const cmd = dv.getUint32(o, true), sz = dv.getUint32(o + 4, true);
    if (sz < 8) return null;
    if (cmd === 0x1b && sz >= 24) {
      let hex = `${bytes.length}|`;
      for (let k = 0; k < 16; k++) hex += bytes[o + 8 + k].toString(16).padStart(2, '0');
      return hex;
    }
    o += sz;
  }
  return null;
}
/** Pre-parses a system Mach-O into SYS_MACHO_CACHE during idle warm-up and returns its immutable __TEXT segments for pre-copying into recycled memory. */
export function prewarmMacho(bytes, path) {
  if (!bytes || bytes.length < 64) return null;
  const machoKey = quickMachoUuidKey(path, bytes);
  let m = machoKey ? SYS_MACHO_CACHE.get(machoKey) : null;
  if (!m) {
    m = parseMachO(bytes, path);
    if (machoKey && m.fatOffset === 0 && !m.slice) {
      if (SYS_MACHO_CACHE.size >= 128) SYS_MACHO_CACHE.clear();
      SYS_MACHO_CACHE.set(machoKey, { ...m, bytes: null, segments: m.segments.map(s => ({ ...s })) });
    }
  }
  if (!m?.uuid) return null;
  const segs = m.segments.filter(s => s.name !== '__PAGEZERO' && s.vmsize > 0);
  if (!segs.length) return null;
  const low = Math.min(...segs.map(s => s.vmaddr)), high = Math.max(...segs.map(s => s.vmaddr + s.vmsize));
  const text = m.segments.find(s => s.name === '__TEXT' && s.fileoff === 0) ?? segs[0];
  const size = Math.ceil((high - low) / PAGE) * PAGE;
  const roText = [];
  for (const seg of segs) {
    if ((seg.initprot & VM_PROT.EXECUTE) !== 0 && (seg.initprot & VM_PROT.WRITE) === 0) {
      roText.push({ vmaddr: seg.vmaddr, fileoff: seg.fileoff, filesize: seg.filesize, vmsize: seg.vmsize, sig: `${m.uuid}|${seg.fileoff}|${seg.filesize}|${seg.vmsize}` });
    }
  }
  return { uuid: m.uuid, fatOffset: m.fatOffset ?? 0, low, high, size, textVmaddr: text.vmaddr, roText };
}
export function scanSymbolTables(images, names) {
  const fnv = bytes => { let h = 0x811c9dc5; for (const c of bytes) h = Math.imul(h ^ c, 0x01000193); return h >>> 0; };
  const enc = new TextEncoder(), wanted = new Map(), by = new Map();
  for (const name of new Set(names)) { const h = fnv(enc.encode(name)); (wanted.get(h) ?? wanted.set(h, new Set()).get(h)).add(name); }
  if (!wanted.size) return by;
  for (const image of images) {
    const m = image.m, t = m.symtab; if (!t || m.symtabDeferred) continue;
    const bytes = m.bytes, end = t.stroff + t.strsize; if (t.symoff + 16 * t.nsyms > bytes.length || end > bytes.length) continue;   // a table outside the bytes kept: not read
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0, o = t.symoff; i < t.nsyms; i++, o += 16) {
      const type = bytes[o + 4]; if (type & 0xe0) continue;   // stabs (debug map entries) are not symbols
      const strx = dv.getUint32(o, true); if (!strx) continue;
      const start = t.stroff + strx; let at = start, h = 0x811c9dc5;
      while (at < end && bytes[at] !== 0) { h = Math.imul(h ^ bytes[at], 0x01000193); at++; }
      const set = wanted.get(h >>> 0); if (!set) continue;
      const name = decodeName(bytes, start, at); if (!set.has(name)) continue;
      const l = by.get(name) ?? by.set(name, []).get(name); if (!l.some(e => e.image === image)) l.push({ image, s: { type } });
    }
  }
  return by;
}
/** What an nlist entry's n_type says about a name (an import's report). */
export function symtabVerdict(type) {
  const t = type & 0x0e, ext = type & 0x01, pext = type & 0x10;
  return t === 0x0e ? (ext ? (pext ? 'defines it private-extern (N_PEXT: not exported)' : 'defines it external in its symbol table but its export trie lacks it') : 'defines it as a local symbol (not exported)') : t === 0x02 ? 'has it as N_ABS' : t === 0x0a ? 'has it as an alias (N_INDR)' : t === 0 ? 'imports it (undefined)' : `has it (n_type 0x${type.toString(16)})`;
}
export class Dyld {
  static linkeditInPlace = true;   // compact(): read __LINKEDIT from the guest mapping (false: the earlier copy, kept for A/B measurements)
  /**
   * `vfs(path)`: the bytes of a file of the virtual device (the app bundle and the system image), or null. `hle`: install name -> { name, lookup(symbol) -> address|null }
   * for libraries the lab implements. Paths are virtual: the app bundle is wherever the runner mounts it, the system image is the root.
   */
  constructor(process, { vfs, hle = new Map(), log = null, verbose = undefined, libSystemFiles = ['/usr/lib/system/libunwind.dylib', '/usr/lib/system/libsystem_blocks.dylib', '/usr/lib/system/libcommonCrypto.dylib', '/usr/lib/system/liblab_tre.dylib', '/usr/lib/system/liblab_complex.dylib'], exists = null, release = () => {}, identity = null, sysImageLayout = null } = {}) {
    this.identity = identity;   // identity(path): a key that is equal for two paths of one file (realpath), or null
    this.sysImageLayout = sysImageLayout;
    this.exists = exists ?? (path => !!vfs(path)); this.release = release;   // exists: is there such a file (without reading it); release: the loader no longer needs the file's bytes
    this.libSystemFiles = libSystemFiles;
    this.process = process; process.dyld = this; this.vfs = vfs; this.hle = hle; this.log = typeof log === 'function' && log.length > 0 ? log : () => {}; this.verbose = verbose !== undefined ? !!verbose : false;
    this.images = [];   // Mach-O images in load order (the main executable first)
    this.imageIndex = null; this.lastImageAt = null;   // imageAt's index: the images sorted by start address (rebuilt when one is added), and the last image it answered
    this.byPath = new Map(); this.addImageCallbacks = []; this.removeImageCallbacks = []; this.objcCallbacks = null;
    this.events = [];   // what the loader did that a report lists (flat fallbacks, weak imports left NULL, missing weak libraries)
    this.tlvKeys = new Map();
  }
  // ---- loading
  loadMain(path) {
    if (this.sysImageLayout?.slots) this.process.sysLayoutSlots = this.sysImageLayout.slots;
    try {
      const main = this.loadImage(path, { main: true });
      // libSystem's sub-libraries that exist as real Mach-O files in the system image (an open libunwind): loaded with the program, searched after the lab's functions
      this.libSystemImages = [];
      for (const sub of this.libSystemFiles ?? []) if (this.exists(sub)) { const img = this.loadImage(sub); this.libSystemImages.push(img); this.loadDependencies(img); }
      this.main = main;
      this.loadDependencies(main);
      const before = this.images.filter(i => i.fixed).length;
      for (const image of this.images) if (!image.fixed) this.applyFixups(image);
      this.deferMissingSuperclasses(this.images);
      return main;
    } finally {
      this.process.sysLayoutSlots = null;
    }
  }
  /**
   * loadMain with the files brought as the loader reaches them: `fetch(path)` resolves once vfs(path) answers (the embedder fetches it then), and
   * `fetch.prefetch?.(paths)` is told the files an image names as soon as it is parsed, so the embedder can fetch ahead. Each image's bytes are released once
   * it is mapped and fixed up, as in loadMain, so at most the files being fetched and the one being mapped are held. Same order, same images, same result.
   */
  async loadMainStreaming(path, fetch) {
    if (this.sysImageLayout?.slots) this.process.sysLayoutSlots = this.sysImageLayout.slots;
    try {
      const f0 = fetch(path); if (f0 && typeof f0.then === 'function') await f0;
      const main = this.loadImage(path, { main: true });
      this.libSystemImages = [];
      const subs = (this.libSystemFiles ?? []).filter(sub => this.exists(sub));
      // libSystem's sub-libraries and the main executable's own dependents: the embedder hears them all at once, before the first sub-library is mapped (it may fetch
      // their whole closure ahead); nothing is loaded here, the walk below resolves and loads each one in dyld's order
      if (fetch.prefetch) { const mainDeps = main.m.dylibs.flatMap(d => { try { const r = this.resolveInstallName(d.name, main, []); return r?.path ? [r.path, ...(r.also ?? []).map(a => a.path).filter(Boolean)] : []; } catch { return []; } }); if (subs.length || mainDeps.length) fetch.prefetch([...subs, ...mainDeps]); }
      for (const sub of subs) { const fp = fetch(sub); if (fp && typeof fp.then === 'function') await fp; const img = this.loadImage(sub); this.libSystemImages.push(img); await this.loadDependenciesStreaming(img, fetch); }
      this.main = main;
      await this.loadDependenciesStreaming(main, fetch);
      for (const image of this.images) if (!image.fixed) this.applyFixups(image);
      this.deferMissingSuperclasses(this.images);
      return main;
    } finally {
      this.process.sysLayoutSlots = null;
    }
  }
  async loadDependenciesStreaming(root, fetch) {
    // dyld's order (JustInTimeLoader::loadDependents): an image's direct dependents are all found first, then each one's own, depth first in load-command order
    const visit = async image => {
      if (image.depsLoaded) return; image.depsLoaded = true; this.at('resolve', image);
      const queue = [];
      const plan = image.m.dylibs.map(d => { const tried = []; return { d, tried, resolved: this.resolveInstallName(d.name, image, tried) }; });
      const wanted = plan.flatMap(({ resolved }) => resolved ? [resolved.path, ...(resolved.also ?? []).map(a => a.path)].filter(Boolean) : []);
      if (wanted.length) fetch.prefetch?.(wanted);
      for (const { d, tried, resolved } of plan) {
        // a path resolved before an earlier sibling was loaded may now be that image
        const r = resolved?.path && this.byPath.has(resolved.path) ? { ...resolved, path: undefined, image: this.byPath.get(resolved.path) } : resolved;
        if (r?.path) { const fp = fetch(r.path); if (fp && typeof fp.then === 'function') await fp; }
        for (const a of r?.also ?? []) if (a.path && !this.byPath.has(a.path)) { const fp = fetch(a.path); if (fp && typeof fp.then === 'function') await fp; }
        this.addDependency(image, d, r, queue, tried);
      }
      for (const dep of queue) await visit(dep);
    };
    await visit(root);
  }
  /** dlopen: an image and its dependencies, fixed up; initializers run (returns the image). */
  dlopen(path, from) {
    const resolved = this.resolveInstallName(path, from ?? this.main, []);
    if (!resolved) return null;
    if (resolved.hle) return resolved.hle;
    const before = this.images.length;
    const image = resolved.image ?? this.loadImage(resolved.path);
    this.loadDependencies(image);
    for (const img of this.images.slice(before)) if (!img.fixed) this.applyFixups(img);
    this.deferMissingSuperclasses(this.images.slice(before));
    for (const img of this.images.slice(before)) this.notifyAdded(img);
    this.runInitializers(image);
    image.refs = (image.refs ?? 0) + 1;
    return image;
  }
  /**
   * _dyld_lazy_load(flag, mh): ld's lazy-load linkage (-lazy_framework / -lazy_library; LC_LAZY_LOAD_DYLIB_INFO, no load command for the library). The image's
   * helper calls it on the first use of a symbol of that library while `flag` is 0: as dyld (APIs::_dyld_lazy_load), the library is opened from the image
   * (dlopen_from), each pointer of the blob's fixup chain is bound to its symbol in it (re-exports followed, resolvers run), and the flag set to 1. A library
   * or symbol that is not there stops by name unless the library was weak-linked (its pointers are NULL).
   */
  lazyLoad(flag, mh) {
    const image = this.imageByHeader(mh), p = this.process, mem = p.memory;
    if (!image) throw new APKError(`_dyld_lazy_load(0x${flag.toString(16)}, 0x${mh.toString(16)}): no image has that header`, { kind: 'dyld-lazy-load' });
    for (const [off, size] of image.m.lazyLoadDylibInfo ?? []) {
      const b = image.m.bytes, dv = new DataView(b.buffer, b.byteOffset + off, size), u32 = o => dv.getUint32(o, true);
      if (size < 24) throw new APKError(`${image.shortName}: LC_LAZY_LOAD_DYLIB_INFO blob of ${size} bytes, smaller than its header`, { kind: 'dyld-lazy-load' });
      if (image.base + u32(4) !== flag) continue;
      const path = cstr(b, off + u32(0), off + size), weak = (dv.getUint16(8, true) & 1) !== 0, format = dv.getUint16(10, true), chain = image.base + u32(12), count = u32(16), names = u32(20);
      const symbol = i => { if (i >= count) throw new APKError(`${image.shortName}: lazy-load bind to symbol ${i} of ${count} of ${path}`, { kind: 'dyld-lazy-load' }); return cstr(b, off + u32(names + 4 * i), off + size); };
      let target = null;
      try { target = this.dlopen(path, image); } catch (error) { if (!/^(macho|dyld)/.test(error?.details?.kind ?? '')) throw error; if (!weak) throw new APKError(`lazy load of '${path}' (by ${image.shortName}) failed: ${error.message}`, { kind: 'dyld-lazy-load' }); }
      if (!target && !weak) throw new APKError(`lazy load of '${path}' (by ${image.shortName}) failed: it is not in the app or the system image`, { kind: 'dyld-lazy-load' });
      this.events.push(`${image.shortName} lazy-loaded ${path} (LC_LAZY_LOAD_DYLIB_INFO)${target ? '' : ': weak-linked and absent, its pointers are NULL'}`);
      if (mem.readU32(flag) === 0) {
        const arm64eFmt = isArm64ePointerFormat(format);
        if (format !== 2 && format !== 6 && !arm64eFmt) throw new APKError(`${image.shortName}: the lazy-load chain of ${path} uses pointer format ${format}, which the loader does not apply`, { kind: 'dyld-lazy-load' });
        for (let at = chain, guard = 0; at && guard < 1 << 24; guard++) {
          const lo = mem.readU32(at), hi = mem.readU32(at + 4);
          let isBind = false, symIdx = 0, next = 0, stride = 4;
          if (arm64eFmt) {
            const d = decodeArm64eChainedPtr(format, lo, hi);
            isBind = d.isBind; symIdx = d.index; next = d.next; stride = d.stride;
          } else {
            isBind = (hi >>> 31) !== 0; symIdx = lo & 0xffffff; next = (hi >>> 19) & 0xfff;
          }
          if (isBind) {
            const name = symbol(symIdx);
            let v = target ? (target.lookup ? target.lookup(name) : this.lookupIn(target, name)) : 0;
            if (v === null) { if (!weak) throw new APKError(`lazy load of '${path}' failed to find symbol '${name}' (by ${image.shortName})`, { kind: 'dyld-lazy-load' }); v = 0; }
            mem.write64(at, BigInt.asUintN(64, BigInt(v)));
            if (v === 0 && weak) this.noteZeroSlot(at, image, 0, name, true, path);
          }
          at = next ? at + next * stride : 0;
        }
      }
      mem.writeU32(flag, 1);
      return;
    }
    throw new APKError(`_dyld_lazy_load(0x${flag.toString(16)}) from ${image.shortName}: no LC_LAZY_LOAD_DYLIB_INFO of the image has that flag`, { kind: 'dyld-lazy-load' });
  }
  /** Where the loader is, for a report of an internal error (launch.js finish): the phase and the image being processed. */
  at(phase, image) { this.phase = phase; this.currentImage = typeof image === 'string' ? image : image?.path ?? null; }
  loadImage(path, { main = false } = {}) {
    if (this.byPath.has(path)) return this.byPath.get(path);
    this.at('map', path);
    // one image per file, as dyld: a path that is the same file as a loaded image (a symbolic link: same realpath, or the embedder's alias record when its
    // bundle dereferenced the links) is that image. Two files of the system image with the same LC_UUID are one image too: the system image is the lab's own
    // and holds one build of each library, so a second copy can only be a link its packaging dereferenced (two copies of the Swift runtime would split its
    // state: bridging classes parented in one copy only). In the app's bundle a distinct file with the same bytes stays a distinct image, as on a device.
    const real = this.identity?.(path);
    if (real) { const same = this.images.find(i => i.identity === real); if (same) return this.alias(path, same, 'the same file'); }
    const bytes = asBytes(this.vfs(path), path);
    if (!bytes || bytes.length === 0) throw new APKError(`dyld: cannot read ${path}${bytes ? ' (the file is empty)' : ''}`, { kind: 'dyld-missing' });
    const machoKey = !main ? quickMachoUuidKey(path, bytes) : null;
    const cachedM = machoKey ? SYS_MACHO_CACHE.get(machoKey) : null;
    let m;
    if (cachedM) {
      m = { ...cachedM, path, bytes, compacted: false, inPlace: false, segments: cachedM.segments.map(s => ({ ...s })) };
    } else {
      m = parseMachO(bytes, path);
      if (machoKey && m.fatOffset === 0 && !m.slice) {
        if (SYS_MACHO_CACHE.size >= 128) SYS_MACHO_CACHE.clear();
        SYS_MACHO_CACHE.set(machoKey, { ...m, bytes: null, segments: m.segments.map(s => ({ ...s })) });
      }
    }
    const bundleDir = this.main ? this.main.path.slice(0, this.main.path.lastIndexOf('/')) : null, inBundle = x => !!bundleDir && x.startsWith(bundleDir + '/');
    if (m.uuid && !main && !inBundle(path)) { const same = this.images.find(i => i.m.uuid === m.uuid && !i.main && !inBundle(i.path)); if (same) { (this.sameUuidAliases ??= []).push({ path, image: same.path, uuid: m.uuid }); return this.alias(path, same, `a second copy (LC_UUID ${m.uuid}) of`); } }
    if (m.encryption && m.encryption.cryptid !== 0) throw new APKError(`dyld: ${path} is encrypted (LC_ENCRYPTION_INFO_64 cryptid ${m.encryption.cryptid}: an App Store FairPlay binary); the lab runs only unencrypted developer builds and never decrypts`, { kind: 'macho-encrypted' });
    if (main && m.filetype !== MH.EXECUTE) throw new APKError(`dyld: ${path} is not an executable (filetype ${m.filetype})`, { kind: 'macho-format' });
    if (!main && m.filetype !== MH.DYLIB && m.filetype !== MH.BUNDLE) throw new APKError(`dyld: ${path} is not a dylib (filetype ${m.filetype})`, { kind: 'macho-format' });
    if (m.unknownCommands.length) this.events.push(`${basename(path)}: load commands the loader does not know: ${m.unknownCommands.join(', ')}`);
    const segs = m.segments.filter(s => s.name !== '__PAGEZERO' && s.vmsize > 0);
    const low = Math.min(...segs.map(s => s.vmaddr)), high = Math.max(...segs.map(s => s.vmaddr + s.vmsize));
    const text = m.segments.find(s => s.name === '__TEXT' && s.fileoff === 0) ?? segs[0];
    const p = this.process, size = Math.ceil((high - low) / PAGE) * PAGE;
    // the main executable at its preferred address when it is free (the window starts there); common system libraries at their canonical shared-cache slot when available; every other image wherever the address space has room (a slide)
    const prefSys = !main && this.sysImageLayout?.byPath ? this.sysImageLayout.byPath.get(real ?? path) : undefined;
    let start = low;
    if (prefSys !== undefined && p.mapFixed(prefSys, size, basename(path), 3, { preservePending: true })) {
      start = prefSys;
    } else if (!p.mapFixed(low, size, basename(path), 3, { preservePending: true })) {
      start = p.mapRegion(size, PAGE, basename(path), 3, { preservePending: true });
    }
    const slide = start - low, base = text.vmaddr + slide, fresh = p.lastReservationFresh === true;
    const isImmutableSys = !main && m.uuid && (path.startsWith('/usr/') || path.startsWith('/System/'));
    const textFingerprint = (bytes) => {
      let h = 2166136261 >>> 0;
      const n = bytes.length;
      if (n >= 4) {
        const step = Math.max(4, ((n >>> 2) / 32 | 0) * 4);
        for (let off = 0; off + 4 <= n; off += step) {
          h = Math.imul(h ^ (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)), 16777619) >>> 0;
        }
        const tail = n - 4;
        h = Math.imul(h ^ (bytes[tail] | (bytes[tail + 1] << 8) | (bytes[tail + 2] << 16) | (bytes[tail + 3] << 24)), 16777619) >>> 0;
      }
      return h.toString(16);
    };
    const appTextSigs = [];
    let deferredLinkedit = null;
    for (const seg of segs) {
      const at = seg.vmaddr + slide;
      const isRoExec = m.uuid && (seg.initprot & VM_PROT.EXECUTE) !== 0 && (seg.initprot & VM_PROT.WRITE) === 0;
      const bytes = seg.filesize ? m.bytes.subarray(seg.fileoff, seg.fileoff + Math.min(seg.filesize, seg.vmsize)) : null;
      const roSig = isRoExec ? (isImmutableSys ? `${m.uuid}|${seg.fileoff}|${seg.filesize}|${seg.vmsize}` : (bytes ? `app|${m.uuid}|${seg.fileoff}|${seg.filesize}|${seg.vmsize}|${textFingerprint(bytes)}` : null)) : null;
      if (roSig && p.memory.claimPreservedRO?.(at, seg.vmsize, roSig)) {
        // exact immutable __TEXT bytes already in recycled WebAssembly.Memory
      } else if (isImmutableSys && seg.name === '__LINKEDIT' && fresh && p.memory.resizable && m.exports?.range && m.symtab?.nsyms > 0 && typeof this.vfs.ready === 'function' && seg.filesize > 256 * 1024 && seg.filesize <= seg.vmsize && bytes) {
        // Map only the runtime-required __LINKEDIT tables (chained fixups, dyldInfo, export trie, lazy-load info, function variants/starts, indirect symtab);
        // leave the multi-MiB LC_SYMTAB + string table as untouched virtual zero pages (0 bytes physical RAM) until ensureSymtab() materializes them on demand.
        if (p.memory.pendingPreserved !== null) p.memory.clearPendingPreserved(at, seg.vmsize);
        const leStart = seg.fileoff, leEnd = seg.fileoff + Math.min(seg.filesize, seg.vmsize);
        const needed = [];
        const addNeed = (o, sz) => { if (sz > 0 && o >= leStart && o < leEnd) needed.push([o, Math.min(leEnd, o + sz)]); };
        if (m.chainedFixups) addNeed(m.chainedFixups[0], m.chainedFixups[1]);
        if (m.dyldInfo) { for (const k of ['rebase', 'bind', 'weakBind', 'lazyBind', 'exportInfo']) { const r = m.dyldInfo[k]; if (r) addNeed(r[0], r[1]); } }
        if (m.exports?.range) addNeed(m.exports.range[0], m.exports.range[1]);
        if (m.lazyLoadDylibInfo) for (const r of m.lazyLoadDylibInfo) addNeed(r[0], r[1]);
        if (m.functionVariants) addNeed(m.functionVariants[0], m.functionVariants[1]);
        if (m.functionVariantFixups) addNeed(m.functionVariantFixups[0], m.functionVariantFixups[1]);
        if (m.functionStarts) addNeed(m.functionStarts[0], m.functionStarts[1]);
        if (m.dysymtab?.nindirectsyms) addNeed(m.dysymtab.indirectsymoff, m.dysymtab.nindirectsyms * 4);
        needed.sort((a, b) => a[0] - b[0]);
        const merged = [];
        for (const [s0, e0] of needed) {
          if (merged.length && s0 <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e0);
          else merged.push([s0, e0]);
        }
        for (const [s0, e0] of merged) {
          p.memory.copyInFresh(at + (s0 - leStart), m.bytes.subarray(s0, e0), { skipZeroScan: true });
        }
        m.symtabDeferred = true;
        // Record untouched [start, end) ranges in guest address space so memory recycle never zeroes untouched OS pages.
        const untouched = [];
        let cur = leStart;
        for (const [s0, e0] of merged) {
          const p0 = Math.ceil(cur / PAGE) * PAGE, p1 = Math.floor(s0 / PAGE) * PAGE;
          if (p1 > p0) untouched.push([at + (p0 - leStart), at + (p1 - leStart)]);
          cur = Math.max(cur, e0);
        }
        const tailP0 = Math.ceil(cur / PAGE) * PAGE, tailP1 = Math.floor((leStart + seg.vmsize) / PAGE) * PAGE;
        if (tailP1 > tailP0) untouched.push([at + (tailP0 - leStart), at + (tailP1 - leStart)]);
        if (untouched.length) deferredLinkedit = untouched;
      } else {
        if (p.memory.pendingPreserved !== null) p.memory.clearPendingPreserved(at, seg.vmsize);
        if (bytes) { if (fresh) p.memory.copyInFresh(at, bytes, { skipZeroScan: (seg.initprot & 2) === 0 }); else p.memory.copyIn(at, bytes); }   // into a fresh reservation the file's zero chunks are not written (engine/memory.js copyInFresh)
        if (roSig) p.memory.notePreservedRO?.(at, seg.vmsize, roSig);
      }
      if (!isImmutableSys && roSig) appTextSigs.push([at, at + seg.vmsize, `${roSig}|${base.toString(16)}`]);
      seg.address = at; seg.protection = prot(seg.initprot);
    }
    const image = { path, identity: real ?? null, shortName: basename(path), m, base, slide, start, end: start + size, installName: m.installName ?? path, main, deps: [], segments: segs, initialized: false, fixed: false, refs: 1, ...(deferredLinkedit ? { untouchedRanges: deferredLinkedit } : {}) };
    if (isImmutableSys && p.memory.tier?.registerImmutableSpan) {
      const immSig = `${m.uuid}|${base.toString(16)}`;
      for (const seg of segs) {
        if ((seg.initprot & VM_PROT.EXECUTE) !== 0 && (seg.initprot & VM_PROT.WRITE) === 0 && seg.address !== undefined) {
          p.memory.tier.registerImmutableSpan(seg.address, seg.address + seg.vmsize, immSig);
        }
      }
    } else if (appTextSigs.length && p.memory.tier?.registerImmutableSpan) {
      for (let i = 0; i < appTextSigs.length; i++) p.memory.tier.registerImmutableSpan(appTextSigs[i][0], appTextSigs[i][1], appTextSigs[i][2]);
    }
    // the trie dyld reads (macho.js m.exports: the last of LC_DYLD_INFO's export area and LC_DYLD_EXPORTS_TRIE, even an empty one); only an image with
    // neither is searched through its symbol table
    const expCacheKey = !main && m.uuid && m.exports.range && (path.startsWith('/usr/') || path.startsWith('/System/')) ? `${path}|${m.uuid}|${m.exports.range[0]}|${m.exports.range[1]}` : null;
    let sharedExp = expCacheKey ? SYS_EXPORT_CACHE.get(expCacheKey) : null;
    if (expCacheKey && !sharedExp) { if (SYS_EXPORT_CACHE.size >= 128) SYS_EXPORT_CACHE.clear(); SYS_EXPORT_CACHE.set(expCacheKey, sharedExp = new Map()); }
    image.exports = m.exports.range ? new LazyExports(m.bytes, m.exports.range[0], m.exports.range[1], sharedExp) : this.exportsFromSymtab(image);
    image.exportsFrom = m.exports.range ? `${m.exports.from}, ${m.exports.range[1]} bytes` : m.exports.from;
    if (m.slice && !m.slice.graded) this.events.push(`${path}: a universal file whose arm64 slice has CPU subtype ${m.slice.subtype}, which dyld's arm64 grading does not list (it takes ARM64_ALL, then ARM64_V8); the lab maps it`);
    this.images.push(image); this.byPath.set(path, image);
    // the file's bytes are not needed past this point: after mapping, the loader reads only __LINKEDIT (load commands were parsed), which is now in the guest
    // memory unchanged until the fixups (they write data segments). Compacting here releases each file as soon as it is mapped, before the next one is loaded.
    this.compact(image);
    this.onMapped?.(image, this);   // launch.js onImageMapped: the image's segments are in guest memory (its fixups come later, its code runs later still)
    this.log(`dyld: mapped ${path} at 0x${base.toString(16)} (slide 0x${slide.toString(16)}, ${segs.map(s => `${s.name} ${s.protection}`).join(', ')}; platform ${m.build?.platformName ?? '?'} ${m.build?.minos ?? ''}${m.codeSignature ? `; LC_CODE_SIGNATURE ${m.codeSignature.datasize} bytes, not verified` : ''})`);
    return image;
  }
  alias(path, image, why) { this.byPath.set(path, image); (image.aliases ??= []).push(path); this.events.push(`${path} is ${why} as ${image.path}: one image`); return image; }
  exportsFromSymtab(image) { return symtabExports(image.m, image.base - image.slide); }   // images without any export trie (macho.js symtabExports)
  /** Loads `root`'s dependents in dyld's order (JustInTimeLoader::loadDependents): all of an image's direct dependents first, then each one's own, depth first
   *  in load-command order. The order decides which file an @rpath install name already loaded stands for, and the order of flat and weak-definition lookups. */
  loadDependencies(root) {
    const visit = image => {
      if (image.depsLoaded) return; image.depsLoaded = true; this.at('resolve', image);
      const queue = [];
      for (const d of image.m.dylibs) { const tried = []; this.addDependency(image, d, this.resolveInstallName(d.name, image, tried), queue, tried); }
      for (const dep of queue) visit(dep);
    };
    visit(root);
  }
  /** One LC_LOAD_DYLIB of `image`, resolved: recorded as missing, the lab's libSystem, or a loaded image (queued for its own dependencies). */
  addDependency(image, d, resolved, queue, tried = null) {
    if (d.delayInit && !(this.delayInitNoted ??= new Set()).has(d.name)) { this.delayInitNoted.add(d.name); this.events.push(`${d.name} (of ${image.shortName}) is linked for delayed initialization (dylib_use_command): the lab loads it and runs its initializers at launch, as an ordinary dependent`); }
    if (d.synthesized) this.events.push(`${image.shortName} links no library: dyld gives it libSystem as its only dependent (library ordinal 1), and so does the lab`);
    if (!resolved) {
      if (d.kind === 'weak') { image.deps.push({ kind: d.kind, name: d.name, missing: true, ...(tried?.length ? { tried } : {}) }); this.events.push(`weak library ${d.name} (of ${image.shortName}) not found: its imports are NULL`); return; }
      image.deps.push({ kind: d.kind, name: d.name, missing: true, absent: true, ...(tried?.length ? { tried } : {}) });
      this.events.push(`library ${d.name} (of ${image.shortName}) is not in the app or the system image: every import from it is unresolved`);
      return;
    }
    if (resolved.hle) { image.deps.push({ kind: d.kind, name: d.name, hle: resolved.hle }); return; }
    let dep = resolved.image;
    if (!dep) {
      // a library that is there but cannot be loaded (not a dylib, no arm64 slice, unreadable) fails lazily like a missing one: its imports are
      // unresolved by name and the inventory says why. An encrypted library still stops the load (the lab never runs FairPlay code).
      try { dep = this.loadImage(resolved.path); }
      catch (error) {
        if (!['macho-format', 'dyld-missing'].includes(error?.details?.kind ?? error?.kind)) throw error;
        image.deps.push({ kind: d.kind, name: d.name, missing: true, absent: true, failed: error.message, path: resolved.path });
        this.events.push(`library ${d.name} (of ${image.shortName}) was found at ${resolved.path} but cannot be loaded (${error.message}): every import from it is unresolved`);
        return;
      }
    }
    const also = (resolved.also ?? []).map(r => r.image ?? this.loadImage(r.path));   // an alias with several images (ALIASES): searched after the first
    image.deps.push({ kind: d.kind, name: d.name, image: dep, ...(d.upward ? { upward: true } : {}), ...(d.delayInit ? { delayInit: true } : {}), ...(also.length ? { also } : {}) });
    queue.push(dep, ...also);
  }
  /** An install name -> { hle } | { path } | { image }, or null. dyld's search: @rpath through the rpaths of the loading chain, @executable_path, @loader_path, absolute paths. */
  resolveInstallName(name, loader, tried) {
    const hle = this.hle.get(name) ?? (name.startsWith('/usr/lib/system/') ? this.hle.get('/usr/lib/libSystem.B.dylib') : null);
    if (hle) return { hle };
    const candidates = [];
    if (name.startsWith('@executable_path/')) candidates.push(normalize(dirname(this.main?.path ?? loader.path) + '/' + name.slice(17)));
    else if (name.startsWith('@loader_path/')) candidates.push(normalize(dirname(loader.path) + '/' + name.slice(13)));
    else if (name.startsWith('@rpath/')) {
      // dyld first reuses an image already loaded under this @rpath install name, wherever it was found (Loader::getLoader: "already-loaded-by-rpath",
      // matchesPath compares the install name), before expanding any LC_RPATH
      const loaded = this.images.find(i => i.installName === name);
      if (loaded) { tried.push(`${name} (already loaded as ${loaded.path})`); return { image: loaded }; }
      const rest = name.slice(7);
      for (const img of [loader, ...this.loadChain(loader)]) for (const rp of img.m.rpaths) {
        const expanded = rp.startsWith('@executable_path') ? dirname(this.main?.path ?? img.path) + rp.slice(16) : rp.startsWith('@loader_path') ? dirname(img.path) + rp.slice(12) : rp;
        candidates.push(normalize(expanded + '/' + rest));
      }
      // On iOS 12.2+ (Swift ABI stability), dyld resolves @rpath/libswift*.dylib in /usr/lib/swift/ when not bundled in an LC_RPATH
      if (/^libswift[A-Za-z0-9_]+\.dylib$/.test(rest) && !candidates.includes(SWIFT + rest)) candidates.push(SWIFT + rest);
    } else candidates.push(normalize(name));
    for (const path of candidates) {
      tried.push(path);
      if (this.byPath.has(path)) return { image: this.byPath.get(path) };
      const found = this.images.find(i => i.installName === name && !name.startsWith('@')); if (found) return { image: found };
      if (this.exists(path)) return { path };
      const alias = overlayAlias(path), present = alias?.targets.filter(t => this.byPath.has(t) || this.exists(t)) ?? [];
      if (present.length) {
        if (!(this.overlayAliases ??= new Map()).has(name)) { this.overlayAliases.set(name, present.join(' + ')); this.events.push(`${name} is served by ${present.join(' and ')} (${alias.why}); a symbol ${present.length > 1 ? 'none of them exports' : 'it does not export'} stays unresolved by name`); }
        const [first, ...rest] = present.map(t => this.byPath.has(t) ? { image: this.byPath.get(t) } : { path: t });
        return rest.length ? { ...first, also: rest } : first;
      }
    }
    return null;
  }
  loadChain(image) { const chain = []; for (const img of this.images) if (img !== image && img.deps.some(d => d.image === image)) chain.push(img); if (this.main && this.main !== image) chain.push(this.main); return chain; }
  // ---- symbols
  /** The address `name` has in `lib` (a dependency record or image), following re-exports; null when it does not export it. */
  // `trace` (optional array): what was searched, in order, for a report that says how a symbol was looked up. `resolve`: a symbol with a resolver
  // (EXPORT_SYMBOL_FLAGS_STUB_AND_RESOLVER) answers what its resolver returns (dlsym, _dyld_lazy_load); false answers its stub, as dyld binds an import
  // (measured on the iOS 27 Simulator, tests/build-bind-diff.sh: the slot holds the stub, which calls the resolver on first use)
  lookupIn(dep, name, seen = null, trace = null, resolve = true) {
    if (!dep || dep.missing) { trace?.push(dep ? `${dep.name}: ${dep.failed ? `not loaded (${dep.failed})` : 'not loaded (missing)'}` : 'no library'); return null; }
    if (dep.hle) {   // libSystem: its sub-libraries that are real Mach-O files of the system image (libunwind, libsystem_blocks) are what it re-exports first, then the lab's functions
      if (dep.hle.subImages) for (const img of this.libSystemImages ?? []) { const w = this.lookupIn(img, name, seen, trace, resolve); if (w !== null) return w; }
      const v = dep.hle.lookup(name); trace?.push(`${dep.name ?? dep.hle.name ?? 'libSystem'} (the lab's libSystem): ${v === null ? 'not provided' : 'provided'}`); return v;
    }
    if (dep.also) { for (const target of [dep.image, ...dep.also]) { const v = this.lookupIn(target, name, seen, trace, resolve); if (v !== null) return v; } return null; }
    const image = dep.image ?? dep;
    if (seen !== null) { if (seen.has(image)) return null; seen.add(image); }
    const e = image.exports.get(name);
    if (e) {
      if (e.flags & EXPORT.REEXPORT) {
        const { ordinal, name: other } = e.reexport;
        if (ordinal === 0 || ordinal > image.deps.length) { trace?.push(`${image.shortName} [${image.exportsFrom}]: re-exports ${name} from library ordinal ${ordinal}, out of range (${image.deps.length} dependents): dyld fails this lookup`); if (!trace) this.events.push(`${image.shortName}: re-export of ${name} names library ordinal ${ordinal} of ${image.deps.length}: out of range, as dyld reports it`); return null; }
        const target = image.deps[ordinal - 1];
        trace?.push(`${image.shortName} [${image.exportsFrom}]: re-exports ${name}${other !== name ? ` as ${other}` : ''} from its dependent #${ordinal} ${target.name}`);
        // a renamed re-export starts a fresh search set (dyld: nameChangedAlreadySearched), so an image searched for the old name is searched again for the new one
        const nextSeen = other !== name ? null : (seen ?? new Set([image]));
        return this.lookupIn(target, other, nextSeen, trace, resolve);
      }
      trace?.push(`${image.shortName} [${image.exportsFrom}]: exported`);
      if (e.flags & EXPORT.FUNCTION_VARIANT && !(e.flags & EXPORT.STUB_AND_RESOLVER) && image.m.functionVariants && !(this.variantsNoted ??= new Set()).has(`${image.path}\0${name}`)) { this.variantsNoted.add(`${image.path}\0${name}`); this.events.push(`${image.shortName}: ${name} has function variants (LC_FUNCTION_VARIANTS): the lab binds its default implementation, the one a device without the variants' features runs`); }
      const kind = e.flags & EXPORT.KIND_MASK;
      if (kind === EXPORT.ABSOLUTE) return e.offset;   // the value itself (no slide), exact: a BigInt when above 2^53
      if (e.flags & EXPORT.STUB_AND_RESOLVER && resolve) {
        e.resolved ??= Number(this.process.call(image.base + e.resolver, [])); this.events.push(`resolver of ${name} in ${image.shortName} ran`);
        return e.resolved;
      }
      return image.base + e.offset;
    }
    const reexports = image._reexports ?? (image.depsLoaded ? (image._reexports = image.deps.filter(d => d.kind === 'reexport')) : image.deps.filter(d => d.kind === 'reexport'));
    trace?.push(`${image.shortName} (${image.path}${image.m.slice ? `, slice ${image.m.slice.index + 1} of ${image.m.slice.of.join('+')} (${sliceChoice(image.m.slice)})` : ''}${image.m.build ? `, ${image.m.build.platformName}` : ''}${image.m.uuid ? `, LC_UUID ${image.m.uuid}` : ''}) [${image.exportsFrom}]: not exported${reexports.length ? `; its re-exported libraries: ${reexports.map(d => d.name).join(', ')}` : '; it re-exports no library'}`);
    if (reexports.length) {
      const nextSeen = seen ?? new Set([image]);
      for (let i = 0; i < reexports.length; i++) { const v = this.lookupIn(reexports[i], name, nextSeen, trace, resolve); if (v !== null) return v; }
    }
    return null;
  }
  flatLookup(name, skip = null, resolve = true) {
    for (const image of this.images) { if (image === skip) continue; const v = this.lookupIn(image, name, null, null, resolve); if (v !== null) return { value: v, where: image.shortName }; }
    for (const [installName, h] of this.hle) { const v = h.lookup(name); if (v !== null) return { value: v, where: installName }; }
    return null;
  }
  /** Binds one import of `image`. */
  bindValue(image, ordinal, name, weak) {
    let dep, libName;
    if (ordinal > 0) { dep = image.deps[ordinal - 1]; libName = dep?.name ?? `ordinal ${ordinal}`; if (!dep) throw new APKError(`${image.shortName}: bind of ${name} to library ordinal ${ordinal}, but it has ${image.deps.length} dependents (LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, LC_LOAD_UPWARD_DYLIB): dyld stops on this ordinal too`, { kind: 'macho-fixups' }); }
    else if (ordinal === ORDINAL.SELF) { dep = image; libName = image.shortName; }
    else if (ordinal === ORDINAL.MAIN_EXECUTABLE) { dep = this.main; libName = 'the main executable'; }
    if (ordinal === ORDINAL.FLAT_LOOKUP || ordinal === ORDINAL.WEAK_LOOKUP) {
      const hit = this.flatLookup(name, null, false);
      if (hit) { if (ordinal === ORDINAL.FLAT_LOOKUP) this.note('flat', `${image.shortName}: ${name} bound by flat lookup to ${hit.where}`); if (hit.value === 0 || hit.value === 0n) (this.zeroFound ??= new Set()).add(`${image.path}\0${ordinal}\0${name}`); return hit.value; }
      if (weak) { this.note('weak', `${image.shortName}: weak import ${name} (flat lookup) not found: NULL`); return 0; }
      return this.process.unresolvedAddress(name, ordinal === ORDINAL.FLAT_LOOKUP ? 'flat namespace' : 'weak-definition lookup', image.shortName, { how: () => `${ordinal === ORDINAL.FLAT_LOOKUP ? 'BIND_SPECIAL_DYLIB_FLAT_LOOKUP (-2)' : 'BIND_SPECIAL_DYLIB_WEAK_LOOKUP (-3)'}: every loaded image searched in load order (${this.images.length} images and the lab's libSystem), none exports it${this.definedElsewhere(name)}` });
    }
    const v = this.lookupIn(dep, name, null, null, false);   // (no trace: most binds succeed, and a trace is text made per library searched); a resolver's stub, as dyld binds
    if (v !== null) {
      if (v === 0 || v === 0n) (this.zeroFound ??= new Set()).add(`${image.path}\0${ordinal}\0${name}`);
      if (SWIFT_ARC_FAST_EXPORTS.has(name) && image.installName !== '/usr/lib/swift/libswiftCore.dylib' && dep?.image?.installName === '/usr/lib/swift/libswiftCore.dylib' && wasmHostOn('swift_arc') && wasmHostOn(name.slice(1))) {
        if (!dep.image._hashSeedRegistered) {
          dep.image._hashSeedRegistered = true;
          const seedAddr = this.lookupIn(dep.image, '__swift_stdlib_Hashing_parameters', null, null, false);
          if (typeof seedAddr === 'number' && seedAddr > 0) {
            this.process.hashSeedAddr = seedAddr;
            this.process.memory.tier?.setGuestFallback?.(WASM_HASH_SEED_SLOT, seedAddr);
          }
        }
        return this.process.guestFastHostEntry(name.slice(1), v);
      }
      return this.process.thrown !== undefined ? this.process.thrown.interpose(name, v, image) : v;
    }   // thrown errors: objc_exception_throw through a lab function that records it (macho/thrown-errors.js)   // an absolute symbol of value 0: found, so not a weak import nobody provides
    if (dep && !dep.missing && !dep.hle) {   // two-level lookup failed: the flat fallback, recorded
      const hit = this.flatLookup(name, null, false);
      if (hit) { this.note('flat', `${image.shortName}: ${name} expected in ${libName}, found by flat fallback in ${hit.where}`); return hit.value; }
    }
    if (weak) { this.note('weak', `${image.shortName}: weak import ${name} from ${libName} not found: NULL`); return 0; }
    // tolerant mode: a missing Objective-C class (not its metaclass) is nil, as a weak-linked class whose library is absent is on a device (objc then ignores its subclasses and
    // categories, and a message to it answers nil); named and counted. Strict mode, and every other data symbol in both modes: an address that faults by name.
    if (this.process.tolerant && /^_OBJC_CLASS_\$_/.test(name)) {   // (a metaclass stays guarded: only realizing a subclass reads it, and that cannot answer nil)
      const key = `${libName}\0${name}`, t = this.process.tolerantClasses.get(key);
      if (t) { t.references++; if (!t.importers.includes(image.shortName)) t.importers.push(image.shortName); } else this.process.tolerantClasses.set(key, { symbol: name, library: libName, references: 1, importers: [image.shortName] });
      return 0;
    }
    // what was searched, recorded now for the report (the same lookup again with a trace; it found nothing, so it runs no resolver)
    const trace = []; this.lookupIn(dep, name, new Set(), trace);
    return this.process.unresolvedAddress(name, libName, image.shortName, { how: () => `${this.ordinalText(image, ordinal)}; ${trace.join('; ')}; the flat fallback over every loaded image found it nowhere either${this.definedElsewhere(name)}` });
  }
  /** How a bind's library ordinal reads, for a report: which dependent of the image (its load command and linkage) and the file it is. */
  ordinalText(image, ordinal) {
    if (ordinal === ORDINAL.SELF) return `library ordinal 0 (BIND_SPECIAL_DYLIB_SELF): ${image.shortName} itself`;
    if (ordinal === ORDINAL.MAIN_EXECUTABLE) return `library ordinal -1 (BIND_SPECIAL_DYLIB_MAIN_EXECUTABLE): the main executable ${this.main?.shortName}`;
    const d = image.m.dylibs[ordinal - 1], dep = image.deps[ordinal - 1];
    const linkage = d ? `${d.synthesized ? 'synthesized libSystem' : d.cmd}${d.useFlags !== undefined ? ` (dylib_use_command flags 0x${d.useFlags.toString(16)})` : ''}, ${d.kind}` : '?';
    const file = dep?.image ? `${dep.image.path}${dep.image.installName !== d?.name ? ` (install name ${dep.image.installName})` : ''}` : dep?.hle ? "the lab's libSystem" : 'not loaded';
    return `library ordinal ${ordinal} of ${image.deps.length} in ${image.shortName} (${image.m.chainedFixups ? 'chained fixups' : 'bind opcodes'}${image.m.flags & MH.TWOLEVEL ? ', two-level namespace' : ', flat namespace image'}): ${d?.name} [${linkage}] -> ${file}`;
  }
  /** Where else a name appears in the loaded images' symbol tables (an unresolved import's report): defined but not exported, or only imported. */
  primeSymtabIndex(extraNames = []) {
    const names = this.process.unresolved.map(u => u.name);
    if (extraNames.length) for (const n of extraNames) names.push(n);
    this.symtabIndex = { images: this.images.length, names: this.process.unresolved.length, wanted: new Set(names), by: scanSymbolTables(this.images, names) };
  }
  definedElsewhere(name) {
    // one scan of every loaded image's symbol table for all the unresolved names at once (kept until an image or an unresolved name is added). A large
    // debug app has tens of millions of nlist entries: the scan reads them in place and decodes a name only when its bytes hash like a wanted one, so its
    // memory is the wanted names and the matches, never a copy of a symbol table (a copy as objects exhausted a browser tab's heap on a large app)
    if (!this.symtabIndex || this.symtabIndex.images !== this.images.length || this.symtabIndex.names !== this.process.unresolved.length) {
      this.primeSymtabIndex();
    }
    const found = [];
    for (const { image, s } of this.symtabIndex.by.get(name) ?? []) {
      found.push(`${image.shortName} ${symtabVerdict(s.type)}`);
    }
    return found.length ? `; symbol tables: ${found.join(', ')}` : '; no loaded image names it in its symbol table';
  }
  /**
   * Classes whose superclass is a missing class (an unresolved _OBJC_CLASS_$_ import). objc reads every class's superclass when it maps an image, so a
   * guarded superclass would stop the run there, at load, for a class the app may never use. As dyld does for a weak-linked class whose library is absent,
   * the superclass becomes nil: objc then ignores the class (and its subclasses), as it ignores one whose weak superclass is missing. The class's own
   * references (__objc_classrefs, __objc_superrefs, of every image) are what code uses: in strict mode they get a guarded address that names the class and
   * its missing superclass at the first message; in tolerant mode objc remaps them to nil (a message answers nil), and each class is listed.
   */
  deferMissingSuperclasses(images) {
    const p = this.process, mem = p.memory, newly = new Map();   // class address -> { name, missing: { symbol, library } }
    const unresolvedClass = v => { const u = p.unresolvedOf?.(v); return u && /^_OBJC_CLASS_\$_/.test(u.name) ? u : null; };
    const className = cls => { try { const bits = mem.readPtr(cls + 32), ro = Math.floor(bits / 8) * 8 % 2 ** 47, name = mem.readPtr(ro + 24); return name ? p.readString(name) : `0x${cls.toString(16)}`; } catch { return `0x${cls.toString(16)}`; } };
    const isRoot = cls => { try { const bits = mem.readPtr(cls + 32), ro = Math.floor(bits / 8) * 8 % 2 ** 47; return (mem.readU32(ro) & 2) !== 0; } catch { return true; } };   // RO_ROOT
    const lists = images.map(image => ({ image, classes: this.sectionPointers(image, '__objc_classlist') }));
    for (const { image, classes } of lists) for (const cls of classes) {
      const sup = mem.readPtr(cls + 8);
      if (!sup && p.tolerant && !isRoot(cls)) { newly.set(cls, { name: className(cls), image: image.shortName, missing: { symbol: 'its superclass (a missing class, bound nil)', library: 'a missing library' } }); continue; }
      const u = sup ? unresolvedClass(sup) : null; if (!u) continue;
      mem.writePtr(cls + 8, 0); newly.set(cls, { name: className(cls), image: image.shortName, missing: { symbol: u.name, library: u.library } });
    }
    // their subclasses (in any image of this batch) are ignored by objc as well: their references get the same treatment, naming the missing class at the root
    for (let grew = true; grew;) { grew = false; for (const { image, classes } of lists) for (const cls of classes) { if (newly.has(cls)) continue; const sup = mem.readPtr(cls + 8), root = newly.get(sup) ?? this.deferredClasses?.get(sup); if (root) { newly.set(cls, { name: className(cls), image: image.shortName, missing: root.missing, via: root.name }); grew = true; } } }
    // categories on a missing class: objc reads the category's class when it attaches categories at load; nil is what it ignores (a weak-linked class
    // that is absent). The category's methods could only ever be called through that class, whose every use stops by name (strict) or is nil (tolerant).
    for (const image of images) for (const list of ['__objc_catlist', '__objc_catlist2', '__objc_nlcatlist']) for (const cat of this.sectionPointers(image, list)) {
      const target = mem.readPtr(cat + 8), u = target ? unresolvedClass(target) : null; if (!u) continue;
      mem.writePtr(cat + 8, 0); (this.deferredCategories ??= []).push({ image: image.shortName, cls: u.name, library: u.library });
      this.events.push(`a category in ${image.shortName} extends the missing class ${u.name} from ${u.library}: objc ignores it, as a category on an absent weak-linked class`);
    }
    if (!newly.size) return;
    const all = this.deferredClasses ??= new Map(); for (const [k, v] of newly) all.set(k, v);
    for (const v of newly.values()) this.events.push(`class ${v.name} of ${v.image} has a missing superclass ${v.via ? `(through ${v.via}) ` : ''}${v.missing.symbol}${v.missing.library === 'a missing library' ? '' : ` from ${v.missing.library}`}: objc ignores it, as a class whose weak-linked superclass is absent; ${p.tolerant ? 'its references are nil (tolerant)' : 'its first use stops by name'}`);
    if (p.tolerant) { for (const v of newly.values()) { const key = `${v.missing.library}\0_OBJC_CLASS_$_${v.name}`; p.tolerantClasses.set(key, { symbol: `_OBJC_CLASS_$_${v.name}`, library: `${v.image}, ignored by objc: its superclass is missing`, references: 0, importers: [v.image] }); } return; }
    for (const image of this.images) for (const sect of ['__objc_classrefs', '__objc_superrefs']) {
      const s = image.m.sections.find(x => x.name === sect); if (!s) continue;
      for (let a = s.addr + image.slide; a < s.addr + image.slide + s.size; a += 8) {
        const v = all.get(mem.readPtr(a)); if (!v) continue;
        mem.writePtr(a, p.unresolvedAddress(`_OBJC_CLASS_$_${v.name} (a class of ${v.image} whose superclass ${v.via ? `${v.via}'s superclass ` : ''}${v.missing.symbol} is missing)`, v.missing.library, image.shortName, { derived: true }));
      }
    }
  }
  sectionPointers(image, name) { const s = image.m.sections.find(x => x.name === name); if (!s) return []; const mem = this.process.memory, out = []; for (let a = s.addr + image.slide; a < s.addr + image.slide + s.size; a += 8) out.push(mem.readPtr(a)); return out; }
  /** A slot the fixups bound to 0 (a weak import nobody provides, or a class nil in tolerant mode): kept so a NULL fault can name where its zero came from. */
  noteZeroSlot(at, image, ordinal, name, weak, explicitLib = null) {
    if (this.zeroFound?.has(`${image.path}\0${ordinal}\0${name}`)) return;   // bound to an absolute 0 it exports: dyld binds the same, nothing is missing
    const lib = explicitLib ?? (ordinal > 0 ? image.deps[ordinal - 1]?.name ?? `ordinal ${ordinal}` : 'flat lookup');
    const key = `${image.path}\0${ordinal}\0${name}\0${weak ? 1 : 0}\0${explicitLib ?? ''}`;
    let meta = this._zeroMeta?.get(key);
    if (!meta) {
      meta = { symbol: name, library: lib, ordinal, image: image.shortName, weak: !!weak, img: image, why: weak ? 'a weak import nobody provides, bound NULL' : 'a missing class, nil in tolerant mode' };
      (this._zeroMeta ??= new Map()).set(key, meta);
    }
    (this.zeroSlots ??= new Map()).set(at, meta);
  }
  note(kind, text) {
    const notes = this.notes ??= { flat: [], weak: [] };
    if (kind === 'weak' && notes.weak.length >= 4000) { notes.weakDropped = (notes.weakDropped ?? 0) + 1; return; }
    notes[kind].push(text);
  }
  // ---- fixups
  applyFixups(image) {
    image.fixed = true; this.at('fixups', image);
    const { m } = image, mem = this.process.memory, unslidBase = image.base - image.slide;
    const byOrdWeak = new Map(), value = (ordinal, name, weak) => {
      const ow = (ordinal << 1) | (weak ? 1 : 0);
      let m2 = byOrdWeak.get(ow); if (!m2) byOrdWeak.set(ow, m2 = new Map());
      let v = m2.get(name); if (v === undefined) { v = this.bindValue(image, ordinal, name, weak); m2.set(name, v); }
      return v;
    };
    const memBase = mem.base, memSize = mem.size;
    let rebases = 0, binds = 0, hasComplex = false;
    if (m.chainedFixups) {
      const isSysImg = !image.main && m.uuid && (image.path.startsWith('/usr/') || image.path.startsWith('/System/'));
      const ciKey = isSysImg ? `${image.path}|${m.uuid}|${m.chainedFixups[0]}|${m.chainedFixups[1]}` : null;
      let ci = ciKey ? SYS_CHAINED_IMPORTS_CACHE.get(ciKey) : null;
      if (!ci) {
        ci = chainedImports(m);
        if (ciKey) {
          if (SYS_CHAINED_IMPORTS_CACHE.size >= 128) SYS_CHAINED_IMPORTS_CACHE.clear();
          SYS_CHAINED_IMPORTS_CACHE.set(ciKey, ci);
        }
      }
      const { imports, startsOffset } = ci;
      const resKey = isSysImg ? `${image.path}|${m.uuid}|${sysImageDepsSig(image)}` : null;
      const cachedRes = resKey ? SYS_RESOLVED_IMPORTS_CACHE.get(resKey) : null;
      const resolved = new Array(imports.length).fill(null);
      if (cachedRes) {
        hasComplex = cachedRes.hasComplex;
      } else {
        for (let i = 0; i < imports.length; i++) if (COMPLEX_NAMES.has(imports[i].name)) { hasComplex = true; break; }
      }
      const applied = applyChainedFixups(m, mem, image.base, unslidBase, imports, resolved, value, {
        startsOffset,
        unresolvedBase: UNRESOLVED_BASE,
        staticResolved: cachedRes ? cachedRes.vals : null,
        onZero: (at, imp) => this.noteZeroSlot(at, image, imp.ordinal, imp.name, imp.weak),
        onUnresolved: (at) => (image.unresolvedSlots ??= []).push(at),
      });
      image.pointerFormats = applied.formats;
      rebases = applied.rebases;
      binds = applied.binds;
      if (resKey && !cachedRes) {
        const vals = new Float64Array(imports.length);
        for (let i = 0; i < imports.length; i++) {
          const imp = imports[i], v = resolved[i];
          if (typeof v !== 'number' || v <= 0 || v >= UNRESOLVED_BASE || imp.ordinal <= 0 || THROWN_INTERPOSE_NAMES.has(imp.name) || SWIFT_ARC_FAST_EXPORTS.has(imp.name)) {
            vals[i] = -1;
          } else {
            const dep = image.deps[imp.ordinal - 1];
            vals[i] = dep?.image && !dep.also ? v : -1;
          }
        }
        if (SYS_RESOLVED_IMPORTS_CACHE.size >= 128) SYS_RESOLVED_IMPORTS_CACHE.clear();
        SYS_RESOLVED_IMPORTS_CACHE.set(resKey, { vals, hasComplex });
      }
    } else if (m.dyldInfo) {
      const seg = i => image.m.segments[i];
      const at = (s, off) => { const sg = seg(s); if (!sg) throw new APKError(`${image.shortName}: fixup in segment ${s}, which does not exist`, { kind: 'macho-fixups' }); return sg.vmaddr + image.slide + off; };
      const [ro, rs] = m.dyldInfo.rebase; walkRebaseOpcodes(m, ro, rs, (s, off) => { const a = at(s, off); mem.write64(a, BigInt.asUintN(64, mem.read64(a) + BigInt(image.slide))); rebases++; });
      const doBind = b => { if (!hasComplex && COMPLEX_NAMES.has(b.name)) hasComplex = true; const v = value(b.ordinal, b.name, b.weak); if (v >= UNRESOLVED_BASE) (image.unresolvedSlots ??= []).push(at(b.seg, b.offset)); if (v === 0) this.noteZeroSlot(at(b.seg, b.offset), image, b.ordinal, b.name, b.weak); mem.write64(at(b.seg, b.offset), v === 0 && b.weak ? 0n : BigInt.asUintN(64, BigInt(v) + b.addend)); binds++; };
      const [bo, bs] = m.dyldInfo.bind; walkBindOpcodes(m, bo, bs, doBind);
      const [lo, ls] = m.dyldInfo.lazyBind; walkBindOpcodes(m, lo, ls, doBind, { lazy: true });   // lazy binds are bound at load (the result dyld_stub_binder would reach)
      const [wo, ws] = m.dyldInfo.weakBind;
      walkBindOpcodes(m, wo, ws, b => { if (b.nonWeakDefinition) return; const hit = this.flatLookup(b.name, null, false); if (hit) { mem.write64(at(b.seg, b.offset), BigInt.asUintN(64, BigInt(hit.value) + b.addend)); binds++; } });
      image.pointerFormats = ['LC_DYLD_INFO opcodes'];
    }
    this.setupThreadLocals(image);
    // complex.h is served by FreeBSD msun (liblab_complex.dylib, complex/build-complex.sh), whose answers are not Apple's libm's in every case: named
    // ('complex math', libsystem/tolerant.js) when an image imports one of its functions
    if (hasComplex && this.libSystemImages?.some(i => i.path === '/usr/lib/system/liblab_complex.dylib')) tolerate(this.process, 'complex math');
    image.fixupCounts = { rebases, binds };
    this.compact(image);
    this.log(`dyld: ${image.shortName}: ${rebases} rebases, ${binds} binds (${image.pointerFormats?.join(', ') ?? 'no fixups'})`);
  }
  /** After fixups the loader reads only __LINKEDIT (symbols, export trie). __LINKEDIT is mapped into the guest memory, so the loader reads it there, in place:
   *  a view of the guest buffer placed so that file offset `fileoff` falls on the segment's address (the memory grows in place, so the view stays valid). Where that
   *  is not possible (a buffer copied on growth, an unusual layout), the segment is copied at its file offsets. Either way the file goes. */
  compact(image) {
    const m = image.m, le = m.segments.find(s => s.name === '__LINKEDIT'); if (!le || m.compacted) return;
    const mem = this.process.memory, from = le.address - mem.base - le.fileoff, end = from + le.fileoff + Math.min(le.filesize, le.vmsize);
    if (Dyld.linkeditInPlace && mem.resizable && le.address !== undefined && le.filesize <= le.vmsize && from >= 0 && end <= mem.size) {
      const keep = new Uint8Array(mem.resizable, from, le.fileoff + le.filesize);
      m.bytes = keep; m.compacted = true; m.inPlace = true; if (image.exports?.bytes) image.exports.bytes = keep; this.release(image.path); return;
    }
    const keep = new Uint8Array(m.bytes.length); keep.set(m.bytes.subarray(le.fileoff, le.fileoff + le.filesize), le.fileoff);
    m.bytes = keep; m.compacted = true; if (image.exports?.bytes) image.exports.bytes = keep; this.release(image.path);
  }
  // ---- thread-local variables: each __thread_vars descriptor { thunk, key, offset } gets the lab's tlv_get_addr and a per-image key; a thread's block is made on first use
  setupThreadLocals(image) {
    const tlvSect = image.m.sections.filter(s => s.type === S.THREAD_LOCAL_VARIABLES); if (!tlvSect.length) return;
    const p = this.process, mem = p.memory, templ = image.m.sections.filter(s => s.type === S.THREAD_LOCAL_REGULAR || s.type === S.THREAD_LOCAL_ZEROFILL);
    const start = Math.min(...templ.map(s => s.addr)), end = Math.max(...templ.map(s => s.addr + s.size));
    const tlv = { image, start: start + image.slide, size: templ.length ? end - start : 0, regular: templ.filter(s => s.type === S.THREAD_LOCAL_REGULAR).map(s => ({ at: s.addr - start, from: s.addr + image.slide, size: s.size })), key: this.allocTlvKey() };
    image.tlv = tlv; this.tlvKeys.set(tlv.key, tlv);
    const getter = p.hostEntry('tlv_get_addr', (proc, cpu) => this.tlvGetAddr(Number(cpu.x[0])));
    for (const s of tlvSect) for (let d = s.addr + image.slide; d < s.addr + image.slide + s.size; d += 24) { mem.write64(d, BigInt(getter)); mem.write64(d + 8, BigInt(tlv.key)); }
  }
  allocTlvKey() { this.nextTlvKey ??= 0x200; return this.nextTlvKey++; }   // TSD slots 0x200.. (the pthread keys of the images' thread-local variables)
  tlvGetAddr(descriptor) {
    const p = this.process, mem = p.memory, key = Number(mem.read64(descriptor + 8)), offset = Number(mem.read64(descriptor + 16)), tsd = p.threads.current.tp;
    let block = mem.readPtr(tsd + 8 * key);
    if (!block) {
      const tlv = this.tlvKeys.get(key); if (!tlv) throw new APKError(`tlv_get_addr: descriptor 0x${descriptor.toString(16)} has key ${key}, which no image registered`, { kind: 'macho-tlv' });
      block = p.malloc(Math.max(16, tlv.size)); mem.fill(block, 0, Math.max(16, tlv.size));
      for (const r of tlv.regular) mem.copyIn(block + r.at, mem.bytes(r.from, r.size).slice());
      mem.writePtr(tsd + 8 * key, block);
    }
    return block + offset;
  }
  // ---- initializers and terminators
  initializerAddresses(image) {
    const mem = this.process.memory, out = [];
    for (const s of image.m.sections) {
      if (s.type === S.MOD_INIT_FUNC_POINTERS) for (let a = s.addr + image.slide; a < s.addr + image.slide + s.size; a += 8) out.push(mem.readPtr(a));
      else if (s.type === S.INIT_FUNC_OFFSETS) for (let a = s.addr + image.slide; a < s.addr + image.slide + s.size; a += 4) out.push(image.base + mem.readU32(a));
    }
    return out;
  }
  /** Runs the initializers of `root`'s dependencies bottom-up, then its own (dyld's order). `args`: argc, argv, envp, apple, programVars. */
  runInitializers(root, args = this.initArgs ?? []) {
    const visit = image => {
      if (image.initialized || image.initializing) return; image.initializing = true;
      for (const d of image.deps) if (d.image && d.kind !== 'upward' && !d.upward) visit(d.image);
      // what runs now, for a fault report (process.explainAddress): objc's +load methods of the image, then each of its initializers
      const outer = this.running;
      this.running = `objc's +load methods of ${image.shortName}`; this.objcInit(image); this.at('initializers', image);
      const fns = this.initializerAddresses(image), named = this.verbose ? this.symbolsAtScan(image, fns) : null;   // the traced names: one pass over the image's symbols for all its initializers (each describe built the image's sorted table: ~50 ms before main on a SwiftUI app)
      for (const [k, fn] of fns.entries()) { if (this.verbose) this.log(`dyld: ${image.shortName}: initializer ${this.process.describe(fn, named[k])}`); this.running = { toString: () => `the initializer ${this.process.describe(fn)} of ${image.shortName}` }; this.process.call(fn, args); }   // named only when a report reads it: naming builds the image's symbol table (73 ms for the 81 images of a large app)
      this.running = outer;
      image.initialized = true; image.initializing = false;
    };
    visit(root);
    for (const d of root.deps) if (d.image && (d.kind === 'upward' || d.upward)) visit(d.image);
  }
  runTerminators() {
    for (const image of [...this.images].reverse()) for (const s of image.m.sections) if (s.type === S.MOD_TERM_FUNC_POINTERS && image.initialized)
      for (let a = s.addr + image.slide + s.size - 8; a >= s.addr + image.slide; a -= 8) this.process.call(this.process.memory.readPtr(a), []);
  }
  notifyAdded(image) {
    for (const cb of this.addImageCallbacks) this.process.call(cb, [image.base, image.slide]);
    for (const fn of this.process.ctx?.onImagesChanged ?? []) fn();   // dyld_all_image_infos stays current (macho/dyld-api.js)
    this.objcMapped([image]);
  }
  objcMapped(images) { const cb = this.objcCallbacks; if (!cb?.mapped || !images.length) return; this.at('objc setup', images.length === 1 ? images[0] : `${images.length} images`); cb.mapped(images); }
  objcInit(image) { const cb = this.objcCallbacks; if (cb?.init) { this.at('objc setup', image); cb.init(image); } }
  // ---- queries
  // The image whose mapped range holds an address, or null. Asked for every frame an unwinder steps through (_dyld_find_unwind_sections), every frame a
  // backtrace names, every dladdr: the last image answered first, then a binary search of the images by start address (images never overlap and are
  // only added, never moved), instead of a walk of every image.
  imageAt(address) {
    const last = this.lastImageAt; if (last !== null && address >= last.start && address < last.end) return last;
    let idx = this.imageIndex; if (idx === null || idx.length !== this.images.length) idx = this.imageIndex = this.images.slice().sort((x, y) => x.start - y.start);
    let lo = 0, hi = idx.length - 1;
    while (lo <= hi) { const mid = (lo + hi) >> 1, i = idx[mid]; if (address < i.start) hi = mid - 1; else if (address >= i.end) lo = mid + 1; else { this.lastImageAt = i; return i; } }
    return null;
  }
  // Every named section symbol of an image in table order, then the sidecar's: visit(address, ref) (ref >= 0: an offset into the string table; below 0: -(offset
  // into the sidecar's bytes) - 1). The sidecar's bytes are read once and kept on the image (symbolSide) for every later naming.
  eachSymbol(image, visit) { this.eachTableSymbol(image, visit); this.eachSidecarSymbol(image, visit); }
  /** Materializes deferred LC_SYMTAB + string table bytes for an immutable system image when symbol names are actually needed. */
  ensureSymtab(image, { syncOk = false } = {}) {
    const m = image?.m;
    if (!m?.symtabDeferred) return true;
    if (!syncOk && typeof this.vfs.ready === 'function' && !this.vfs.ready(image.path)) return false;
    const st = m.symtab;
    if (!st) { m.symtabDeferred = false; return true; }
    let raw;
    try { raw = asBytes(this.vfs(image.path), image.path); } catch { return false; }
    if (!raw || st.symoff + 16 * st.nsyms > raw.length || st.stroff + st.strsize > raw.length) return false;
    const b = m.bytes;
    if (!b || st.symoff + 16 * st.nsyms > b.length || st.stroff + st.strsize > b.length) { this.release(image.path); return false; }
    b.set(raw.subarray(st.symoff, st.symoff + 16 * st.nsyms), st.symoff);
    b.set(raw.subarray(st.stroff, st.stroff + st.strsize), st.stroff);
    m.symtabDeferred = false;
    image.untouchedRanges = null;
    this.release(image.path);
    return true;
  }
  eachTableSymbol(image, visit) {
    const m = image.m, st = m.symtab;
    if (!st || !st.nsyms || (m.symtabDeferred && !this.ensureSymtab(image))) return;
    const b = m.bytes, nsyms = st.nsyms, stroff = st.stroff, strsize = st.strsize, slide = image.slide;
    if (((b.byteOffset + st.symoff) & 3) === 0 && st.symoff + 16 * nsyms <= b.byteLength) {
      if (m._symU32Bytes !== b) { m._symU32 = new Uint32Array(b.buffer, b.byteOffset + st.symoff, nsyms * 4); m._symU32Bytes = b; }
      const u32 = m._symU32;
      for (let i = 0, idx = 0; i < nsyms; i++, idx += 4) {
        const w1 = u32[idx + 1];
        if ((w1 & 0xee) !== 0x0e) continue;
        const strx = u32[idx], hi = u32[idx + 3];
        if (!strx || hi >= 0x200000 || strx >= strsize || b[stroff + strx] === 0) continue;
        visit(hi * 4294967296 + u32[idx + 2] + slide, stroff + strx);
      }
      return;
    }
    if (m._dvBytes !== b) { m._dv = new DataView(b.buffer, b.byteOffset, b.byteLength); m._dvBytes = b; }
    const dv = m._dv;
    for (let i = 0; i < nsyms; i++) {
      const o = st.symoff + 16 * i, type = b[o + 4], strx = dv.getUint32(o, true), hi = dv.getUint32(o + 12, true);
      if ((type & 0xee) !== 0x0e || !strx || hi >= 0x200000 || strx >= strsize || b[stroff + strx] === 0) continue;   // N_SECT, not a debugging entry, named, an exact Number
      visit(hi * 4294967296 + dv.getUint32(o + 8, true) + slide, stroff + strx);
    }
  }
  /** Fast single-address symbol table scan (no per-entry JS closure, early-rejects addresses > target). */
  scanTableBestOne(image, address) {
    const m = image.m, st = m.symtab;
    if (!st || !st.nsyms) return null;
    const slide = image.slide, target = address - slide;
    if (m.filetype === MH.DYLIB && m.sections?.length) {
      let minS = m._minSectAddr;
      if (minS === undefined) {
        minS = Infinity;
        for (let i = 0; i < m.sections.length; i++) { const a = m.sections[i].addr; if (a < minS) minS = a; }
        m._minSectAddr = minS;
      }
      if (target < minS) return null;
    }
    if (m.symtabDeferred && !this.ensureSymtab(image)) return null;
    const isSysImg = !image.main && m.uuid && (image.path.startsWith('/usr/') || image.path.startsWith('/System/'));
    const hKey = isSysImg ? `${image.path}|${m.uuid}|${st.stroff}|${st.strsize}|${target}` : null;
    if (hKey && SYS_HEADER_SYM_CACHE.has(hKey)) {
      const c = SYS_HEADER_SYM_CACHE.get(hKey);
      return c ? { a: c.a + slide, r: c.r } : null;
    }
    const b = m.bytes, nsyms = st.nsyms, stroff = st.stroff, strsize = st.strsize;
    let bestU = -1, bestR = 0;
    if (target >= 0 && ((b.byteOffset + st.symoff) & 3) === 0 && st.symoff + 16 * nsyms <= b.byteLength) {
      if (m._symU32Bytes !== b) { m._symU32 = new Uint32Array(b.buffer, b.byteOffset + st.symoff, nsyms * 4); m._symU32Bytes = b; }
      const u32 = m._symU32, tHi = Math.floor(target / 4294967296), tLo = target >>> 0;
      const d = m.dysymtab;
      // Only scan defined symbol ranges (skip nundefsym imports); preserve exact scan order for tie-breaking.
      let r0s = 0, r0e = nsyms, r1s = 0, r1e = 0;
      if (d && d.ilocalsym + d.nlocalsym <= nsyms && d.iextdefsym + d.nextdefsym <= nsyms) {
        if (d.nlocalsym === 0) { r0s = d.iextdefsym; r0e = d.iextdefsym + d.nextdefsym; }
        else if (d.nextdefsym === 0) { r0s = d.ilocalsym; r0e = d.ilocalsym + d.nlocalsym; }
        else if (d.ilocalsym + d.nlocalsym === d.iextdefsym) { r0s = d.ilocalsym; r0e = d.iextdefsym + d.nextdefsym; }
        else if (d.iextdefsym + d.nextdefsym === d.ilocalsym) { r0s = d.iextdefsym; r0e = d.ilocalsym + d.nlocalsym; }
        else if (d.ilocalsym < d.iextdefsym) { r0s = d.ilocalsym; r0e = d.ilocalsym + d.nlocalsym; r1s = d.iextdefsym; r1e = d.iextdefsym + d.nextdefsym; }
        else { r0s = d.iextdefsym; r0e = d.iextdefsym + d.nextdefsym; r1s = d.ilocalsym; r1e = d.ilocalsym + d.nlocalsym; }
      }
      let bHi = -1, bLo = 0;
      const scanRange = (from, to) => {
        if (tHi === 0) {
          for (let i = from, idx = from * 4; i < to; i++, idx += 4) {
            if (u32[idx + 3] !== 0) continue;
            const lo = u32[idx + 2];
            if (lo > tLo || (bHi === 0 && lo < bLo)) continue;
            if ((u32[idx + 1] & 0xee) !== 0x0e) continue;
            const strx = u32[idx];
            if (!strx || strx >= strsize || b[stroff + strx] === 0) continue;
            bHi = 0; bLo = lo; bestR = stroff + strx;
          }
        } else {
          for (let i = from, idx = from * 4; i < to; i++, idx += 4) {
            const hi = u32[idx + 3];
            if (hi > tHi || hi >= 0x200000) continue;
            const lo = u32[idx + 2];
            if (hi === tHi && lo > tLo) continue;
            if (hi < bHi || (hi === bHi && lo < bLo)) continue;
            const w1 = u32[idx + 1];
            if ((w1 & 0xee) !== 0x0e) continue;
            const strx = u32[idx];
            if (!strx || strx >= strsize || b[stroff + strx] === 0) continue;
            bHi = hi; bLo = lo; bestR = stroff + strx;
          }
        }
      };
      scanRange(r0s, r0e);
      if (r1e > r1s) scanRange(r1s, r1e);
      if (bHi >= 0) bestU = bHi * 4294967296 + bLo;
    } else {
      this.eachTableSymbol(image, (a, r) => { if (a <= address && a >= (bestU < 0 ? -1 : bestU + slide)) { bestU = a - slide; bestR = r; } });
    }
    if (hKey) {
      if (SYS_HEADER_SYM_CACHE.size >= 4096) SYS_HEADER_SYM_CACHE.clear();
      SYS_HEADER_SYM_CACHE.set(hKey, bestU >= 0 ? { a: bestU, r: bestR } : null);
    }
    return bestU >= 0 ? { a: bestU + slide, r: bestR } : null;
  }
  // a served image strips local symbols (strip -x) into a sidecar next to the file (tools/build-served-image.mjs): "<vmaddr hex> <name>" per line, read
  // only here, when an address is named, never to run. Its bytes are kept (names are decoded from them on demand); a ref below 0 points into them.
  readSidecar(image) {
    if (image.symbolSide === undefined) {
      const sidecar = image.path + '.symbols'; image.symbolSide = null;
      if (this.exists(sidecar)) { const bytes = this.vfs(sidecar); if (bytes) { image.symbolSide = bytes.slice(); this.release(sidecar); } }   // our own copy: the vfs may drop or reuse its buffer once released
    }
    return image.symbolSide;
  }
  eachSidecarSymbol(image, visit) {
    const side = this.readSidecar(image);
    if (side) for (let at = 0; at < side.length;) {
      let end = side.indexOf(10, at); if (end < 0) end = side.length;
      const sp = side.indexOf(32, at);
      if (sp > at && sp < end - 1) { let v = 0; for (let k = at; k < sp; k++) { const ch = side[k]; v = v * 16 + (ch <= 57 ? ch - 48 : (ch | 32) - 87); } visit(v + image.slide, -(sp + 2)); }
      at = end + 1;
    }
  }
  /**
   * Resolves a set of addresses in `image` in ONE streaming pass over its symbol table and `.symbols` sidecar WITHOUT retaining `image.symbolSide`
   * (no 2x `bytes.slice()` copy) and WITHOUT building `image.sorted`. Populates `image.addrCache` with the resolved symbols so subsequent
   * `symbolAt` / `describe` calls (e.g. `profileReport`) hit O(1) without pinning tens of MiB of sidecar text. Returns true if a non-empty sidecar was read.
   */
  scanSidecarOnce(image, addresses) {
    if (!image || !addresses?.length) return false;
    const uncached = [];
    for (let i = 0; i < addresses.length; i++) {
      const a = addresses[i];
      if (a >= image.start && a < image.end && !image.addrCache?.has(a)) uncached.push(a);
    }
    if (!uncached.length) return !!(image.symbolSide?.length || image._sidecarScanned);
    const n = uncached.length;
    const bestA = new Float64Array(n).fill(-1);
    const bestR = new Int32Array(n);
    const bestNames = new Array(n).fill(null);
    // 1. Check in-image symtab (if present and not deferred)
    if (image.m?.symtab?.nsyms > 0 && !image.m.symtabDeferred) {
      this.eachTableSymbol(image, (a, r) => {
        for (let k = 0; k < n; k++) if (a <= uncached[k] && a >= bestA[k]) { bestA[k] = a; bestR[k] = r; }
      });
    }
    // 2. Stream `.symbols` sidecar directly from vfs (64 KiB chunks when scanLines is supported, zero multi-MiB buffer retention)
    let hadSidecar = false;
    const sidecar = image.path + '.symbols';
    let side = image.symbolSide;
    const ownRead = side === undefined;
    const slide = image.slide;
    const chunkOff = new Int32Array(n), chunkEnd = new Int32Array(n), chunkHit = new Uint8Array(n);
    let filePos = 0;
    const scanChunk = (buf, len) => {
      if (len <= 0) return;
      hadSidecar = true;
      let anyHit = false;
      for (let at = 0; at < len;) {
        let end = buf.indexOf(10, at);
        if (end < 0 || end >= len) end = len;
        let sp = -1;
        for (let k = at; k < end; k++) { if (buf[k] === 32) { sp = k; break; } }
        if (sp > at && sp < end - 1) {
          let v = 0;
          for (let k = at; k < sp; k++) { const ch = buf[k]; v = v * 16 + (ch <= 57 ? ch - 48 : (ch | 32) - 87); }
          const addr = v + slide;
          for (let k = 0; k < n; k++) {
            if (addr <= uncached[k] && addr >= bestA[k]) {
              bestA[k] = addr;
              bestR[k] = -(filePos + sp + 2);
              chunkOff[k] = sp + 1;
              chunkEnd[k] = end;
              chunkHit[k] = 1;
              anyHit = true;
            }
          }
        }
        at = end + 1;
      }
      if (anyHit) {
        for (let k = 0; k < n; k++) {
          if (chunkHit[k]) { bestNames[k] = decodeName(buf, chunkOff[k], chunkEnd[k]); chunkHit[k] = 0; }
        }
      }
      filePos += len;
    };
    if (ownRead && this.exists(sidecar) && typeof this.vfs.scanLines === 'function') {
      try { this.vfs.scanLines(sidecar, scanChunk); } catch {}
    } else {
      if (ownRead && this.exists(sidecar)) {
        try { side = this.vfs(sidecar); } catch { side = null; }
      }
      if (side && side.length > 0) {
        scanChunk(side, side.length);
        if (ownRead) this.release(sidecar);
      }
    }
    image.scanned ??= new Map();
    const ac = image.addrCache ??= new Map();
    for (let k = 0; k < n; k++) {
      if (bestA[k] < 0) { ac.set(uncached[k], null); continue; }
      const r = bestR[k];
      let sym = image.scanned.get(r);
      if (!sym) {
        const name = bestNames[k] !== null ? bestNames[k] : this.symbolName(image, r);
        sym = { name, address: bestA[k] };
        image.scanned.set(r, sym);
      }
      if (ac.size < 8192) ac.set(uncached[k], sym);
    }
    if (hadSidecar) image._sidecarScanned = true;
    return hadSidecar;
  }
  // What the sidecar contributes to naming `address` WITHOUT reading it, from the hints its manifest entry carries (tools/symbol-hints.mjs, through the
  // embedder's vfs.symbolHints): null when no line of it is at or below the address (below its lowest address), { address, ref, name } for an address the
  // hints answer (the image's initializers), undefined when the sidecar must be read (no hints, read already, or another address). The answer is the one
  // eachSidecarSymbol's scan keeps: the highest address at or below, the later line on equal addresses, with the same ref (the name's offset in the file).
  sidecarHint(image, address) {
    if (image.symbolSide !== undefined) return undefined;
    let h = image.symbolHints;
    if (h === undefined) {
      h = image.symbolHints = null; const raw = this.vfs.symbolHints?.(image.path + '.symbols');
      if (raw && typeof raw.low === 'string') { h = image.symbolHints = { low: parseInt(raw.low, 16), at: new Map() }; for (const [q, [a, nameAt, name]] of Object.entries(raw.at ?? {})) h.at.set(parseInt(q, 16), { address: parseInt(a, 16), ref: -nameAt - 1, name }); }
    }
    if (!h) return undefined;
    const q = address - image.slide; if (q < h.low) return null;
    const e = h.at.get(q); if (!e) return undefined;
    return { address: e.address + image.slide, ref: e.ref, name: e.name };
  }
  // Every symbol of the image's table, then the sidecar's answer for each of `addresses` (sidecarHint), into bestA/bestR as the scan of both would leave them;
  // false (nothing done) when a hint is missing for one of them. Marks the image: its sidecar was left unread (sidecarDeferred).
  scanWithHints(image, addresses, bestA, bestR) {
    const hints = addresses.map(a => a >= image.start && a < image.end ? this.sidecarHint(image, a) : null);
    if (hints.some(h => h === undefined)) return false;
    const n = addresses.length;
    if (n === 1) {
      const hit = this.scanTableBestOne(image, addresses[0]);
      if (hit) { bestA[0] = hit.a; bestR[0] = hit.r; }
    } else {
      this.eachTableSymbol(image, (a, r) => { for (let k = 0; k < n; k++) if (a <= addresses[k] && a >= bestA[k]) { bestA[k] = a; bestR[k] = r; } });
    }
    for (let k = 0; k < n; k++) { const h = hints[k]; if (h && h.address <= addresses[k] && h.address >= bestA[k]) { bestA[k] = h.address; bestR[k] = h.ref; (image.hintNames ??= new Map()).set(h.ref, h.name); } }
    image.sidecarDeferred = true; return true;
  }
  symbolName(image, r) {
    if (r >= 0) { const st = image.m.symtab; return cstr(image.m.bytes, r, st.stroff + st.strsize); }
    if (image.symbolSide === undefined && image.hintNames?.has(r)) return image.hintNames.get(r);   // answered by a hint: the sidecar is not read for it
    const side = image.symbolSide, from = -r - 1; let end = side.indexOf(10, from); if (end < 0) end = side.length; return decodeName(side, from, end);
  }
  // The defined section symbols of an image, sorted by address, for naming an address (dladdr, fault reports, backtraces). Kept compact: an address and
  // where its name is (an offset into the image's string table, or into the symbol sidecar's bytes) per symbol, in typed arrays; a name is decoded only
  // when it is asked for. A SwiftUI image has about 250,000 of them: as { name, address } objects with decoded names they held about 30 MiB for the whole run
  // after a single dladdr (measured in Chrome, tools/chrome-memory.mjs).
  symbols(image) {
    if (!image.sorted) {
      const addr = [], ref = [];
      this.eachSymbol(image, (a, r) => { addr.push(a); ref.push(r); });
      const s = image.sorted = { ...sortedSymbols(addr, ref, image.start), cache: new Map() };
      s.at = k => {   // the k-th symbol as { name, address } (one object per symbol asked for, so dladdr's namePtr stays cached on it)
        let sym = s.cache.get(k);
        if (!sym) { sym = image.scanned?.get(s.refs[k]) ?? { name: this.symbolName(image, s.refs[k]), address: s.addresses[k] }; s.cache.set(k, sym); }   // the object a first scan gave keeps its namePtr
        return sym;
      };
    }
    return image.sorted;
  }
  // The symbol at or before an address: the first query of an image scans its symbols once without building the table (one dladdr per image, as
  // NSBundle bundleForClass: does, cost about 60 ms of tables at a large app's start-up in Chrome); the second builds the table. Both answer the same symbol:
  // the highest address at or below, the later one in table-then-sidecar order on equal addresses.
  // An address the sidecar's hints answer (sidecarHint: an image's own header, its initializers) is named by a scan of the table alone, also after the first
  // query, as long as the sidecar is unread: the table is then built only when another address is named. Every answer is kept in `scanned` (one object per
  // symbol: the table hands out the same one later, so dladdr's namePtr stays cached on it).
  symbolAt(image, address) {
    if (!image.scanned && !image.sorted) { image.addrCache = undefined; image.scanCount = 0; }
    if (image.addrCache !== undefined) {
      const cached = image.addrCache.get(address);
      if (cached !== undefined) return cached;
    }
    if (!image.sorted && image.symbolSide === undefined) {
      const bA = new Float64Array([-1]), bR = new Int32Array(1);
      if (this.scanWithHints(image, [address], bA, bR)) {
        image.scanned ??= new Map(); if (bA[0] < 0) return null;
        let sym = image.scanned.get(bR[0]); if (!sym) { sym = { name: this.symbolName(image, bR[0]), address: bA[0] }; image.scanned.set(bR[0], sym); }
        (image.addrCache ??= new Map()).set(address, sym);
        return sym;
      }
    }
    const scanCount = image.scanned ? (image.scanCount ?? 0) : 0;
    const scanLimit = (image.m?.symtab?.nsyms ?? 0) > 20000 ? 2 : 4;
    if (!image.sorted && scanCount < scanLimit) {
      let bestA = -1, bestR = 0;
      const hit = this.scanTableBestOne(image, address);
      if (hit) { bestA = hit.a; bestR = hit.r; }
      this.eachSidecarSymbol(image, (a, r) => { if (a <= address && a >= bestA) { bestA = a; bestR = r; } });
      image.scanned ??= new Map(); image.scanCount = scanCount + 1;
      const sym = bestA < 0 ? null : (image.scanned.get(bestR) ?? (() => { const s = { name: this.symbolName(image, bestR), address: bestA }; image.scanned.set(bestR, s); return s; })());
      (image.addrCache ??= new Map()).set(address, sym);
      return sym;
    }
    const sym = this.symbolAtSorted(image, address);
    if ((image.addrCache ??= new Map()).size < 4096) image.addrCache.set(address, sym);
    return sym;
  }
  // The symbols at or before several addresses of one image, in one pass over its symbols, without the sorted table and without changing what later
  // symbolAt calls do (the same answer as symbolAt for each: the highest address at or below, the later one in table-then-sidecar order on equal addresses).
  // An address outside the image answers undefined (describe then looks it up itself).
  symbolsAtScan(image, addresses) {
    const n = addresses.length;
    if (n === 1) {
      const addr = addresses[0];
      if (!(addr >= image.start && addr < image.end)) return [undefined];
      if (image.addrCache !== undefined) {
        const cached = image.addrCache.get(addr);
        if (cached !== undefined) return [cached];
      }
      if (image.sorted) {
        const sym = this.symbolAtSorted(image, addr);
        if ((image.addrCache ??= new Map()).size < 4096) image.addrCache.set(addr, sym);
        return [sym];
      }
      const bA = new Float64Array([-1]), bR = new Int32Array(1);
      if (this.scanWithHints(image, addresses, bA, bR)) {
        const sym = bA[0] < 0 ? null : (image.scanned?.get(bR[0]) ?? { name: this.symbolName(image, bR[0]), address: bA[0] });
        if ((image.addrCache ??= new Map()).size < 4096) image.addrCache.set(addr, sym);
        return [sym];
      }
      let bestA = -1, bestR = 0;
      const hit = this.scanTableBestOne(image, addr);
      if (hit) { bestA = hit.a; bestR = hit.r; }
      this.eachSidecarSymbol(image, (a, r) => { if (a <= addr && a >= bestA) { bestA = a; bestR = r; } });
      const sym = bestA < 0 ? null : (image.scanned?.get(bestR) ?? { name: this.symbolName(image, bestR), address: bestA });
      if ((image.addrCache ??= new Map()).size < 4096) image.addrCache.set(addr, sym);
      return [sym];
    }
    const bestA = new Float64Array(n).fill(-1), bestR = new Int32Array(n), inside = addresses.map(a => a >= image.start && a < image.end);
    if (!inside.some(Boolean)) return addresses.map(() => undefined);
    if (image.sorted) return addresses.map((a, k) => inside[k] ? this.symbolAtSorted(image, a) : undefined);
    if (!this.scanWithHints(image, addresses, bestA, bestR)) this.eachSymbol(image, (a, r) => { for (let k = 0; k < n; k++) if (a <= addresses[k] && a >= bestA[k]) { bestA[k] = a; bestR[k] = r; } });   // the hints answer an image's initializers without its sidecar
    return addresses.map((a, k) => !inside[k] ? undefined : bestA[k] < 0 ? null : (image.scanned?.get(bestR[k]) ?? { name: this.symbolName(image, bestR[k]), address: bestA[k] }));
  }
  symbolAtSorted(image, address) { const s = this.symbols(image), a = s.addresses; let lo = 0, hi = a.length - 1, best = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (a[mid] <= address) { best = mid; lo = mid + 1; } else hi = mid - 1; } return best < 0 ? null : s.at(best); }
  // Can the image's addresses be named now without a synchronous read of its sidecar (the embedder's vfs.ready: its bytes are in memory)? The heartbeat names
  // an image that cannot by offset until they are (macho/heartbeat.js).
  namingReady(image) {
    if (image.m?.symtabDeferred && typeof this.vfs.ready === 'function' && !this.vfs.ready(image.path)) return false;
    if (image.sorted || image.symbolSide !== undefined || typeof this.vfs.ready !== 'function') return true;
    const sidecar = image.path + '.symbols'; return !this.exists(sidecar) || this.vfs.ready(sidecar) === true;
  }
  section(image, segname, sectname) { const s = image.m.sections.find(x => x.segname === segname && x.name === sectname); return s ? { address: s.addr + image.slide, size: s.size } : null; }
  imageByHeader(mh) { return this.images.find(i => i.base === mh) ?? null; }
  /** The per-library summary of imports nobody provides: [{ library, count, symbols, requesters }]. */
  /** Every library the loaded images ask for, by state: the lab's libSystem, loaded from the system image or the app bundle, served by an overlay alias,
   *  missing from the system or the bundle, or present but failed; with the importers and the unresolved count. Install names only, no host paths. */
  libraryStates() {
    const bundle = this.main ? dirname(this.main.path) : null, inBundle = p => !!bundle && (p === bundle || p.startsWith(bundle + '/'));
    const counts = new Map(this.unresolvedSummary().map(u => [u.library, u.count])), out = new Map();
    for (const image of this.images) for (const d of image.deps) {
      let e = out.get(d.name);
      if (!e) {
        const bundled = d.image ? inBundle(d.image.path) : d.name.startsWith('@') || (d.path ? inBundle(d.path) : false);
        const state = d.hle ? 'lab libSystem' : d.image ? (this.overlayAliases?.has(d.name) ? `served by ${this.overlayAliases.get(d.name)} (overlay alias)` : bundled ? 'in bundle, loaded' : 'present (system image)')
          : d.failed ? `${bundled ? 'in bundle' : 'system image'}, failed: ${d.failed}` : d.kind === 'weak' ? `missing (weak: imports NULL)` : bundled ? 'in bundle, missing' : 'missing system';
        e = { library: d.name, state, weak: d.kind === 'weak', importers: new Set(), unresolved: counts.get(d.name) ?? 0, path: d.image && inBundle(d.image.path) ? d.image.path.slice(bundle.length + 1) : null };
        out.set(d.name, e);
      }
      e.importers.add(image.shortName);
    }
    return [...out.values()].map(e => ({ ...e, importers: [...e.importers] }));
  }
  /**
   * The unresolved imports by kind, per library, from where each one's guarded address was bound (read after the fixups): a slot a __stubs entry jumps
   * through is a FUNCTION, a class reference (an _OBJC_CLASS_$_ name, __objc_classrefs / __objc_superrefs) a CLASS, any other slot DATA (a global, or a
   * function whose address is taken). A data import cannot be lazy as a call is: its first access faults by name in both modes.
   */
  unresolvedByKind() {
    const p = this.process, kinds = this.unresolvedKinds();
    const by = new Map();
    p.unresolved.forEach((u, i) => { if (u.derived) return; const e = by.get(u.library) ?? by.set(u.library, { library: u.library, data: 0, function: 0, class: 0, dataSymbols: [] }).get(u.library); const k = kinds.get(i) ?? 'data'; e[k]++; if (k === 'data' && e.dataSymbols.length < 50) e.dataSymbols.push(u.name); });
    return [...by.values()].sort((a, b) => b.data - a.data || (b.function + b.class) - (a.function + a.class));
  }
  /** The GOT/lazy-pointer slots the image's stubs (__stubs, __auth_stubs) jump through: a slot in this set holds a function. */
  stubSlotsOf(image) {
    const mem = this.process.memory;
    const stubSlots = new Set();
      for (const sect of image.m.sections.filter(x => x.name === '__stubs' || x.name === '__auth_stubs')) {
        const size = sect.name === '__auth_stubs' ? 16 : 12;
        for (let a = sect.addr + image.slide; a + 8 <= sect.addr + image.slide + sect.size; a += size) {
          let adrp, next; try { adrp = mem.readU32(a); next = mem.readU32(a + 4); } catch { break; }
          if (((adrp & 0x9f000000) >>> 0) !== 0x90000000) continue;
          const imm = (((adrp >>> 29) & 3) | (((adrp >>> 5) & 0x7ffff) << 2)), page = Math.floor(a / 4096) * 4096 + ((imm << 11) >> 11) * 4096;
          if (((next & 0xffc00000) >>> 0) === 0xf9400000) stubSlots.add(page + ((next >>> 10) & 0xfff) * 8); else if (((next & 0xff800000) >>> 0) === 0x91000000) stubSlots.add(page + ((next >>> 10) & 0xfff));
        }
      }
    return stubSlots;
  }
  /**
   * The Objective-C selectors the images `want(image)` accepts name in their __objc_selrefs (every message their code sends, Swift's @objc calls
   * included) that no loaded image implements: no method of that name in any class, metaclass or category method list of any mapped image (the app's
   * own and the system's). A message with such a selector stops the run as an unrecognized selector wherever it is sent; the analysis cannot say
   * whether it is sent (a selector behind respondsToSelector:, or answered by forwarding or a method added at run time, is listed too). Read from
   * the mapped images before any initializer runs; no name table is kept beyond the wanted selectors. The names of the app's own protocols' methods
   * are left out (the toolchain gives each a selref; they are what an adopter implements, not messages). Returns [{ name, images: [short names] }] sorted.
   */
  missingSelectors(want = () => true) {
    const p = this.process, mem = p.memory, wanted = new Map();   // selector name -> Set of the images that name it
    const str = a => { try { return a ? p.readString(a) : ''; } catch { return ''; } };
    for (const image of this.images) {
      if (!want(image)) continue;
      for (const at of this.sectionPointers(image, '__objc_selrefs')) { const n = str(at); if (n) (wanted.get(n) ?? wanted.set(n, new Set()).get(n)).add(image.shortName); }
    }
    if (!wanted.size) return [];
    const delWanted = (name) => wanted.delete(name);
    const methods = (list, onName) => {   // a method_list_t: big entries (name pointer) or small ones (a relative offset to a selref)
      if (!list) return;
      try {
        const flags = mem.readU32(list), count = mem.readU32(list + 4), entsize = flags & 0xfffc, small = (flags & 0x80000000) !== 0;
        if (entsize < 12 || entsize > 64 || count > 65536) return;
        for (let i = 0, e = list + 8; i < count && (onName !== delWanted || wanted.size); i++, e += entsize) {
          let name;
          if (small) { const rel = mem.readU32(e) | 0; name = str(mem.readPtr(e + rel)); }
          else name = str(mem.readPtr(e));
          if (name) onName(name);
        }
      } catch { /* an unreadable list: its names stay wanted */ }
    };
    // a protocol's method lists name what an adopter may implement (the toolchain gives each name a selref), not messages the app sends: left out
    for (const image of this.images) {
      if (!want(image)) continue;
      for (const proto of this.sectionPointers(image, '__objc_protolist')) { if (!proto) continue; for (const off of [24, 32, 40, 48]) { try { methods(mem.readPtr(proto + off), delWanted); } catch { /* unreadable */ } } }
    }
    const roMethods = (cls, onName) => { try { const ro = Math.floor(mem.readPtr(cls + 32) / 8) * 8 % 2 ** 47; if (ro) methods(mem.readPtr(ro + 32), onName); } catch { /* not a class */ } };
    const scanImage = (image, onName) => {
      for (const cls of this.sectionPointers(image, '__objc_classlist')) { if (!cls) continue; roMethods(cls, onName); try { const meta = mem.readPtr(cls); if (meta) roMethods(meta, onName); } catch { /* no metaclass */ } }
      for (const list of ['__objc_catlist', '__objc_catlist2', '__objc_nlcatlist']) for (const cat of this.sectionPointers(image, list)) { if (!cat) continue; try { methods(mem.readPtr(cat + 16), onName); methods(mem.readPtr(cat + 24), onName); } catch { /* unreadable */ } }
    };
    for (const image of this.images) {
      if (!wanted.size) break;
      const cacheKey = !image.main && image.m.uuid && (image.path.startsWith('/usr/') || image.path.startsWith('/System/')) ? `${image.path}|${image.m.uuid}` : null;
      if (cacheKey) {
        let sysSet = SYS_SELECTOR_CACHE.get(cacheKey);
        if (!sysSet) {
          sysSet = new Set();
          scanImage(image, (name) => sysSet.add(name));
          if (SYS_SELECTOR_CACHE.size < 512) SYS_SELECTOR_CACHE.set(cacheKey, sysSet);
        }
        for (const name of wanted.keys()) if (sysSet.has(name)) wanted.delete(name);
      } else {
        scanImage(image, delWanted);
      }
    }
    return [...wanted].map(([name, images]) => ({ name, images: [...images].sort() })).sort((a, b) => a.name.localeCompare(b.name));
  }
  /** The weak imports of the images `want(image)` accepts that nobody provides (dyld binds them to NULL): a Map importing image name -> Map library -> { library, functions, data, classes } (Sets of names). A function is told from data by its stub (as unresolvedKinds does). Reads the slots recorded at bind time, no symbol table. */
  weakNullImports(want = () => true, { explain = false } = {}) {
    const per = new Map(), stubs = new Map();
    for (const [at, z] of this.zeroSlots ?? []) {
      if (!z.weak || !want(z.img)) continue;
      let st = stubs.get(z.img); if (!st) stubs.set(z.img, st = this.stubSlotsOf(z.img));
      const libs = per.get(z.image) ?? per.set(z.image, new Map()).get(z.image), e = libs.get(z.library) ?? libs.set(z.library, { library: z.library, functions: new Set(), data: new Set(), classes: new Set() }).get(z.library);
      if (/^_OBJC_CLASS_\$_/.test(z.symbol)) e.classes.add(z.symbol.replace(/^_OBJC_CLASS_\$_/, '')); else if (st.has(at)) { e.functions.add(z.symbol); e.data.delete(z.symbol); } else if (!e.functions.has(z.symbol)) e.data.add(z.symbol);
      if (!e.first) e.first = z;   // the library's first NULL slot: its lookup is explained (weakLookups)
    }
    if (explain) this.weakLookups(per);
    return per;
  }
  /**
   * For each library of weakNullImports, how its first weak import was looked up, as the strong unresolved report says it (ordinalText, the traced lookup:
   * the file, slice, UUID, export source and size, the re-exports followed), whether the library itself was found (the paths tried when it was not), and
   * what every loaded image's symbol table says about the name: e.how (text) and e.example (the name). One symbol-table scan for all the libraries' names
   * (scanSymbolTables, nothing per nlist entry); nothing is kept per slot.
   */
  weakLookups(per) {
    const firsts = []; for (const libs of per.values()) for (const e of libs.values()) if (e.first) firsts.push(e);
    if (!firsts.length) return;
    const reuse = this.symtabIndex && this.symtabIndex.images === this.images.length && firsts.every(e => this.symtabIndex.wanted?.has(e.first.symbol));
    const tables = reuse ? this.symtabIndex.by : scanSymbolTables(this.images, firsts.map(e => e.first.symbol));
    for (const e of firsts) {
      const z = e.first, image = z.img, ordinal = z.ordinal; delete e.first;
      const trace = [], flat = ordinal === ORDINAL.FLAT_LOOKUP || ordinal === ORDINAL.WEAK_LOOKUP;
      let head;
      if (flat) head = `${ordinal === ORDINAL.FLAT_LOOKUP ? 'BIND_SPECIAL_DYLIB_FLAT_LOOKUP (-2)' : 'BIND_SPECIAL_DYLIB_WEAK_LOOKUP (-3)'}: every loaded image searched in load order (${this.images.length} images and the lab's libSystem), none exports it`;
      else {
        head = ordinal === undefined ? `library ${z.library}` : this.ordinalText(image, ordinal);
        const dep = ordinal > 0 ? image.deps[ordinal - 1] : ordinal === ORDINAL.SELF ? image : ordinal === ORDINAL.MAIN_EXECUTABLE ? this.main : null;
        if (dep?.missing) trace.push(`the library itself was not found${dep.tried?.length ? ` (tried ${dep.tried.join(', ')})` : ''}${dep.failed ? `; found at ${dep.path} but not loaded: ${dep.failed}` : ''}: dyld leaves every import of a missing weak-linked library NULL`);
        else { this.lookupIn(dep, z.symbol, new Set(), trace); if (dep && !dep.hle) trace.push('the flat fallback over every loaded image found it nowhere either'); }
      }
      const found = [], exporters = [];
      for (const { image: img, s } of tables.get(z.symbol) ?? []) found.push(`${img.shortName} ${symtabVerdict(s.type)}`);
      // another loaded image that exports the name (its trie): a two-level bind does not search it, so a name found here points at the ordinal or the file chosen
      for (const img of this.images) if (img.exports?.get?.(z.symbol)) exporters.push(`${img.shortName} (${img.path})`);
      e.example = z.symbol;
      e.how = `${head}${trace.length ? `; ${trace.join('; ')}` : ''}${exporters.length ? `; exported by ${exporters.join(', ')}, which this bind does not search` : '; no loaded image exports it'}${found.length ? `; symbol tables: ${found.join(', ')}` : '; no loaded image names it in its symbol table'}`;
    }
  }
  /** unresolved index -> 'function' | 'class' | 'data' (see unresolvedByKind) */
  unresolvedKinds() {
    const p = this.process, mem = p.memory, kinds = new Map();   // unresolved index -> kind
    const uIndex = new Map();
    for (let i = 0; i < p.unresolved.length; i++) uIndex.set(p.unresolved[i], i);
    for (const image of this.images) {
      if (!image.unresolvedSlots?.length) continue;
      const stubSlots = this.stubSlotsOf(image);
      // the slots the fixups bound to an unresolved address (applyFixups records them): only these can hold one, so the report reads them instead of every word
      // of every data section (a 200 MiB __data took 200 ms); the value read now, as before, so a slot the program rewrote since counts as what it holds
      const sects = image.m.sections.filter(x => /^__(got|auth_got|la_symbol_ptr|objc_classrefs|objc_superrefs|data|const|objc_data)$/.test(x.name));
      for (const a of image.unresolvedSlots) {
        const sect = sects.find(x => a >= x.addr + image.slide && a + 8 <= x.addr + image.slide + x.size); if (!sect) continue;
        let v; try { v = mem.readPtr(a); } catch { continue; }
        const u = p.unresolvedOf(v); if (!u || u.derived) continue;
        const i = uIndex.get(u), k = /^_OBJC_(META)?CLASS_\$_/.test(u.name) || /^__objc_(classrefs|superrefs|data)$/.test(sect.name) ? 'class' : stubSlots.has(a) ? 'function' : 'data';
        const was = kinds.get(i); if (!was || (was === 'data' && k === 'function')) kinds.set(i, k);
      }
    }
    return kinds;
  }
  unresolvedSummary() {
    const by = new Map();
    for (const u of this.process.unresolved) { if (u.derived) continue; const e = by.get(u.library) ?? by.set(u.library, { library: u.library, symbols: [], requesters: new Set() }).get(u.library); e.symbols.push(u.name); for (const r of u.requesters) e.requesters.add(r); }
    return [...by.values()].map(e => ({ ...e, count: e.symbols.length, requesters: [...e.requesters] })).sort((a, b) => b.count - a.count);
  }
}
