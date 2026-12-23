// Mach-O reader (arm64): fat/thin headers and the load commands the loader uses (<mach-o/loader.h>, <mach-o/fat.h>, <mach-o/fixup-chains.h>).
// Pure data: no memory, no process. Everything not understood is recorded, never skipped silently.
import { APKError } from '../engine/apk-error.js';

export const MH_MAGIC_64 = 0xfeedfacf, FAT_MAGIC = 0xcafebabe, FAT_MAGIC_64 = 0xcafebabf;
export const CPU_TYPE_ARM64 = 0x0100000c, CPU_SUBTYPE_ARM64E = 2;
export const MH = { EXECUTE: 2, DYLIB: 6, BUNDLE: 8, TWOLEVEL: 0x80, PIE: 0x200000, HAS_TLV_DESCRIPTORS: 0x800000 };
export const LC = {
  SEGMENT_64: 0x19, SYMTAB: 0x2, DYSYMTAB: 0xb, LOAD_DYLIB: 0xc, ID_DYLIB: 0xd, LOAD_DYLINKER: 0xe, ID_DYLINKER: 0xf, UNIXTHREAD: 0x5,
  LOAD_WEAK_DYLIB: 0x80000018, UUID: 0x1b, RPATH: 0x8000001c, CODE_SIGNATURE: 0x1d, SEGMENT_SPLIT_INFO: 0x1e, REEXPORT_DYLIB: 0x8000001f,
  LAZY_LOAD_DYLIB: 0x20, ENCRYPTION_INFO: 0x21, DYLD_INFO: 0x22, DYLD_INFO_ONLY: 0x80000022, LOAD_UPWARD_DYLIB: 0x80000023, VERSION_MIN_MACOSX: 0x24,
  VERSION_MIN_IPHONEOS: 0x25, FUNCTION_STARTS: 0x26, DYLD_ENVIRONMENT: 0x27, MAIN: 0x80000028, DATA_IN_CODE: 0x29, SOURCE_VERSION: 0x2a,
  DYLIB_CODE_SIGN_DRS: 0x2b, ENCRYPTION_INFO_64: 0x2c, LINKER_OPTION: 0x2d, LINKER_OPTIMIZATION_HINT: 0x2e, BUILD_VERSION: 0x32,
  DYLD_EXPORTS_TRIE: 0x80000033, DYLD_CHAINED_FIXUPS: 0x80000034, FILESET_ENTRY: 0x80000035, ATOM_INFO: 0x36, FUNCTION_VARIANTS: 0x37,
  FUNCTION_VARIANT_FIXUPS: 0x38, TARGET_TRIPLE: 0x39, LAZY_LOAD_DYLIB_INFO: 0x3a,
};
/** dylib_use_command (<mach-o/loader.h>, ld for current OS versions): an LC_LOAD_DYLIB / LC_LOAD_WEAK_DYLIB whose timestamp field is this marker and whose name
 *  offset is 28 carries its linkage in a flags word (dyld's UnsafeHeader::loadCommandToDylibKind): weak link, re-export, upward, delayed initialization. */
export const DYLIB_USE = { MARKER: 0x1a741800, SIZE: 28, WEAK_LINK: 1, REEXPORT: 2, UPWARD: 4, DELAYED_INIT: 8 };
const LC_NAME = Object.fromEntries(Object.entries(LC).map(([k, v]) => [v, 'LC_' + k]));
export const PLATFORM = { 1: 'macOS', 2: 'iOS', 3: 'tvOS', 4: 'watchOS', 5: 'bridgeOS', 6: 'macCatalyst', 7: 'iOS Simulator', 8: 'tvOS Simulator', 9: 'watchOS Simulator', 10: 'DriverKit', 11: 'visionOS', 12: 'visionOS Simulator' };
export const S = { ZEROFILL: 0x1, MOD_INIT_FUNC_POINTERS: 0x9, MOD_TERM_FUNC_POINTERS: 0xa, GB_ZEROFILL: 0xc, THREAD_LOCAL_REGULAR: 0x11, THREAD_LOCAL_ZEROFILL: 0x12, THREAD_LOCAL_VARIABLES: 0x13, THREAD_LOCAL_VARIABLE_POINTERS: 0x14, THREAD_LOCAL_INIT_FUNCTION_POINTERS: 0x15, INIT_FUNC_OFFSETS: 0x16 };
export const VM_PROT = { READ: 1, WRITE: 2, EXECUTE: 4 };

import { utf8 as utf8text } from '../engine/text.js';
const utf8 = new TextEncoder();
// Names are decoded without handing a view to TextDecoder: after fixups __LINKEDIT is read in place from the guest memory, a resizable buffer, and browsers'
// TextDecoder rejects views of one (engine/text.js). ASCII (every symbol name in practice) is decoded by hand, which measured slightly faster than copying
// (tools/decode-names-cost.mjs: 700,944 SwiftUI names, 108 ms against 128 ms); anything else goes through engine/text.js, which copies the view.
export function decodeName(bytes, at, end) { let s = ''; for (let i = at; i < end; i++) { const b = bytes[i]; if (b >= 0x80) return utf8text.decode(bytes.subarray(at, end)); s += String.fromCharCode(b); } return s; }
export function cstr(bytes, at, end = bytes.length) { let e = at; while (e < end && bytes[e] !== 0) e++; return decodeName(bytes, at, e); }
const version = v => `${v >>> 16}.${(v >>> 8) & 0xff}.${v & 0xff}`;

/** The arm64 slice of a fat file (or the thin file itself): { bytes, offset } or an error naming what the file holds. */
export function selectArm64(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), magic = dv.getUint32(0, false);
  if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
    const n = dv.getUint32(4, false), wide = magic === FAT_MAGIC_64, archs = [];
    for (let i = 0; i < n; i++) {
      const o = 8 + i * (wide ? 32 : 20), cputype = dv.getUint32(o, false), sub = dv.getUint32(o + 4, false) & 0x00ffffff;
      const offset = wide ? Number(dv.getBigUint64(o + 8, false)) : dv.getUint32(o + 8, false), size = wide ? Number(dv.getBigUint64(o + 16, false)) : dv.getUint32(o + 12, false);
      archs.push({ cputype, sub, offset, size });
    }
    // dyld's grading for an arm64 iOS Simulator process (GradedArchitectures::launch_simAppleSilicon = { arm64, arm64_alt }): CPU_SUBTYPE_ARM64_ALL (0)
    // first, then CPU_SUBTYPE_ARM64_V8 (1), then other plain arm64 subtypes, and finally arm64e (pointer authentication, emulated with canonicalized pointers)
    const plain = archs.filter(a => a.cputype === CPU_TYPE_ARM64 && a.sub !== CPU_SUBTYPE_ARM64E);
    const arm64e = archs.filter(a => a.cputype === CPU_TYPE_ARM64 && a.sub === CPU_SUBTYPE_ARM64E);
    const arm64 = plain.find(a => a.sub === 0) ?? plain.find(a => a.sub === 1) ?? plain[0] ?? arm64e[0];
    if (!arm64) {
      const names = archs.map(a => a.cputype === CPU_TYPE_ARM64 ? (a.sub === CPU_SUBTYPE_ARM64E ? 'arm64e' : `arm64/${a.sub}`) : `cputype 0x${a.cputype.toString(16)}`);
      throw new APKError(`Mach-O: the fat file has no arm64 or arm64e slice (it has ${names.join(', ')})`, { kind: 'macho-arch' });
    }
    const sliceNames = archs.map(a => a.cputype === CPU_TYPE_ARM64 ? (a.sub === CPU_SUBTYPE_ARM64E ? 'arm64e' : a.sub === 0 ? 'arm64' : `arm64/${a.sub}`) : `cputype 0x${a.cputype.toString(16)}`);
    const all = archs.map((a, i) => ({ index: i, arch: sliceNames[i], cputype: a.cputype, subtype: a.sub, offset: a.offset, size: a.size, ...slicePlatform(bytes, a.offset, a.size) }));
    return { bytes: bytes.subarray(arm64.offset, arm64.offset + arm64.size), fatOffset: arm64.offset, slices: archs.length, slice: { index: archs.indexOf(arm64), of: sliceNames, subtype: arm64.sub, graded: arm64.sub === 0 || arm64.sub === 1, all } };
  }
  return { bytes, fatOffset: 0, slices: 1 };
}
/** A slice's platform and minimum OS from its load commands (LC_BUILD_VERSION, else LC_VERSION_MIN_*), for the reports: { platform, minos } (null when absent). */
function slicePlatform(bytes, offset, size) {
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, Math.min(size, bytes.length - offset)), magic = dv.getUint32(0, true);
    if (magic !== MH_MAGIC_64 && magic !== 0xfeedface) return { platform: null, minos: null };
    let o = magic === MH_MAGIC_64 ? 32 : 28; const n = dv.getUint32(16, true), legacy = { 0x24: 'macOS', 0x25: 'iOS', 0x2f: 'tvOS', 0x30: 'watchOS' }; let found = null;
    for (let i = 0; i < n && o + 8 <= dv.byteLength; i++) {
      const cmd = dv.getUint32(o, true), sz = dv.getUint32(o + 4, true);
      if (cmd === LC.BUILD_VERSION) return { platform: PLATFORM[dv.getUint32(o + 8, true)] ?? `platform ${dv.getUint32(o + 8, true)}`, minos: version(dv.getUint32(o + 12, true)) };
      if (legacy[cmd]) found ??= { platform: legacy[cmd], minos: version(dv.getUint32(o + 8, true)) };
      if (sz < 8) break; o += sz;
    }
    return found ?? { platform: null, minos: null };
  } catch { return { platform: null, minos: null }; }
}
/** The slices of a universal file as report text: "1 x86_64 (iOS Simulator 12.0.0), 2 arm64 (...)". */
export const describeSlices = slice => slice.all.map(s => `${s.index + 1} ${s.arch}${s.cputype === CPU_TYPE_ARM64 ? ` (cpusubtype ${s.subtype})` : ''} at ${s.offset}${s.platform ? `, ${s.platform} ${s.minos}` : ', no platform command'}`).join('; ');

/** Parses a thin arm64 Mach-O image. */
export function parseMachO(fileBytes, path = '?') {
  try { return parseMachOInner(fileBytes, path); }
  catch (error) {   // a read past the end of the file or of a table (a DataView RangeError) is a malformed or truncated file, named
    if (error instanceof RangeError) throw new APKError(`Mach-O: ${path} is truncated or malformed (${error.message}; ${fileBytes?.length ?? '?'} bytes)`, { kind: 'macho-format' });
    throw error;
  }
}
function parseMachOInner(fileBytes, path) {
  const { bytes, fatOffset, slice = null } = selectArm64(fileBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = o => dv.getUint32(o, true), u64 = o => Number(dv.getBigUint64(o, true));
  if (u32(0) !== MH_MAGIC_64) throw new APKError(`Mach-O: ${path} is not a 64-bit Mach-O (magic 0x${u32(0).toString(16)})`, { kind: 'macho-format' });
  const cputype = u32(4), rawSubtype = u32(8), cpusubtype = rawSubtype & 0x00ffffff;
  if (cputype !== CPU_TYPE_ARM64) throw new APKError(`Mach-O: ${path} is for cputype 0x${cputype.toString(16)}, not arm64`, { kind: 'macho-arch' });
  const arm64e = cpusubtype === CPU_SUBTYPE_ARM64E;
  const ptrAuthABI = (rawSubtype & 0x80000000) !== 0 ? ((rawSubtype >>> 24) & 0x7f) : null;
  const m = { path, bytes, fatOffset, slice, arm64e, ptrAuthABI, filetype: u32(12), flags: u32(24), segments: [], sections: [], dylibs: [], rpaths: [], commands: [], unknownCommands: [] };
  const ncmds = u32(16), sizeofcmds = u32(20); let o = 32;
  if (32 + sizeofcmds > bytes.length) throw new APKError(`Mach-O: ${path}: its load commands (${sizeofcmds} bytes) run past the end of the file (${bytes.length} bytes): truncated`, { kind: 'macho-format' });
  for (let i = 0; i < ncmds; i++) {
    const cmd = u32(o), size = u32(o + 4);
    if (size < 8 || o + size > 32 + sizeofcmds) throw new APKError(`Mach-O: ${path}: load command ${i} of ${ncmds} (0x${cmd.toString(16)}) has size ${size} at offset ${o}, outside the ${sizeofcmds} bytes of load commands`, { kind: 'macho-format' });
    m.commands.push(LC_NAME[cmd] ?? `0x${cmd.toString(16)}`);
    switch (cmd) {
      case LC.SEGMENT_64: {
        const seg = { headerOffset: o, name: cstr(bytes, o + 8, o + 24), vmaddr: u64(o + 24), vmsize: u64(o + 32), fileoff: u64(o + 40), filesize: u64(o + 48), maxprot: u32(o + 56), initprot: u32(o + 60), flags: u32(o + 68), sections: [], index: m.segments.length };
        const nsects = u32(o + 64);
        for (let s = 0; s < nsects; s++) {
          const so = o + 72 + s * 80;
          const sect = { name: cstr(bytes, so, so + 16), segname: cstr(bytes, so + 16, so + 32), addr: u64(so + 32), size: u64(so + 40), offset: u32(so + 48), align: u32(so + 52), flags: u32(so + 64), reserved1: u32(so + 68), reserved2: u32(so + 72), segment: seg };
          sect.type = sect.flags & 0xff; sect.headerOffset = so; seg.sections.push(sect); m.sections.push(sect);
        }
        m.segments.push(seg); break;
      }
      case LC.LOAD_DYLIB: case LC.LOAD_WEAK_DYLIB: case LC.REEXPORT_DYLIB: case LC.LOAD_UPWARD_DYLIB: {
        // the dependents dyld counts, in load-command order (UnsafeHeader::forEachLinkedDylib): a bind's library ordinal N is the N-th of these
        const name = cstr(bytes, o + u32(o + 8), o + size), d = { name, cmd: LC_NAME[cmd], ordinal: m.dylibs.length + 1, current: version(u32(o + 16)), compatibility: version(u32(o + 20)) };
        if (u32(o + 12) === DYLIB_USE.MARKER && u32(o + 8) === DYLIB_USE.SIZE && size >= DYLIB_USE.SIZE) {   // dylib_use_command: the flags say the linkage, whatever the command
          let f = u32(o + 24); d.useFlags = f;
          if ((f & DYLIB_USE.REEXPORT) && (f & DYLIB_USE.DELAYED_INIT)) f &= ~DYLIB_USE.DELAYED_INIT;   // illegal combinations, fixed as dyld fixes them (JustInTimeLoader::loadDependents)
          if ((f & DYLIB_USE.REEXPORT) && (f & DYLIB_USE.WEAK_LINK)) f &= ~DYLIB_USE.WEAK_LINK;
          d.kind = f & DYLIB_USE.REEXPORT ? 'reexport' : f & DYLIB_USE.WEAK_LINK ? 'weak' : f & DYLIB_USE.UPWARD ? 'upward' : 'load';
          d.weak = !!(f & DYLIB_USE.WEAK_LINK); d.upward = !!(f & DYLIB_USE.UPWARD); d.delayInit = !!(f & DYLIB_USE.DELAYED_INIT);
        } else d.kind = { [LC.LOAD_DYLIB]: 'load', [LC.LOAD_WEAK_DYLIB]: 'weak', [LC.REEXPORT_DYLIB]: 'reexport', [LC.LOAD_UPWARD_DYLIB]: 'upward' }[cmd];
        m.dylibs.push(d); break;
      }
      // the old LC_LAZY_LOAD_DYLIB is not a dependent dyld counts or loads (forEachLinkedDylib leaves it out): recorded, outside the ordinals
      case LC.LAZY_LOAD_DYLIB: (m.lazyDylibCommands ??= []).push(cstr(bytes, o + u32(o + 8), o + size)); break;
      // ld's lazy-load linkage (-lazy_framework / -lazy_library): no load command for the library; a LINKEDIT blob per library that _dyld_lazy_load reads
      case LC.LAZY_LOAD_DYLIB_INFO: (m.lazyLoadDylibInfo ??= []).push([u32(o + 8), u32(o + 12)]); break;
      case LC.FUNCTION_VARIANTS: m.functionVariants = [u32(o + 8), u32(o + 12)]; break;
      case LC.FUNCTION_VARIANT_FIXUPS: m.functionVariantFixups = [u32(o + 8), u32(o + 12)]; break;
      case LC.TARGET_TRIPLE: m.targetTriple = cstr(bytes, o + u32(o + 8), o + size); break;
      case LC.ID_DYLIB: m.installName = cstr(bytes, o + u32(o + 8), o + size); m.currentVersion = version(u32(o + 16)); break;
      case LC.RPATH: m.rpaths.push(cstr(bytes, o + u32(o + 8), o + size)); break;
      case LC.LOAD_DYLINKER: m.dylinker = cstr(bytes, o + u32(o + 8), o + size); break;
      case LC.MAIN: m.entryoff = u64(o + 8); m.stacksize = u64(o + 16); break;
      case LC.UNIXTHREAD: m.unixThread = true; break;
      case LC.SYMTAB: m.symtab = { symoff: u32(o + 8), nsyms: u32(o + 12), stroff: u32(o + 16), strsize: u32(o + 20) }; break;
      case LC.DYSYMTAB: m.dysymtab = { ilocalsym: u32(o + 8), nlocalsym: u32(o + 12), iextdefsym: u32(o + 16), nextdefsym: u32(o + 20), iundefsym: u32(o + 24), nundefsym: u32(o + 28), indirectsymoff: u32(o + 56), nindirectsyms: u32(o + 60) }; break;
      case LC.DYLD_INFO: case LC.DYLD_INFO_ONLY: m.exportsFrom = 'LC_DYLD_INFO export area'; m.dyldInfo = { rebase: [u32(o + 8), u32(o + 12)], bind: [u32(o + 16), u32(o + 20)], weakBind: [u32(o + 24), u32(o + 28)], lazyBind: [u32(o + 32), u32(o + 36)], exportInfo: [u32(o + 40), u32(o + 44)] }; break;
      case LC.DYLD_CHAINED_FIXUPS: m.chainedFixups = [u32(o + 8), u32(o + 12)]; break;
      case LC.DYLD_EXPORTS_TRIE: m.exportsFrom = 'LC_DYLD_EXPORTS_TRIE'; m.exportsTrie = [u32(o + 8), u32(o + 12)]; break;
      case LC.ENCRYPTION_INFO_64: case LC.ENCRYPTION_INFO: m.encryption = { cryptoff: u32(o + 8), cryptsize: u32(o + 12), cryptid: u32(o + 16) }; break;
      case LC.BUILD_VERSION: { const platform = u32(o + 8); m.build = { platform, platformName: PLATFORM[platform] ?? `platform ${platform}`, minos: version(u32(o + 12)), sdk: version(u32(o + 16)) }; break; }
      case LC.VERSION_MIN_IPHONEOS: m.build ??= { platform: 2, platformName: 'iOS', minos: version(u32(o + 8)), sdk: version(u32(o + 12)), legacy: true }; break;
      case LC.CODE_SIGNATURE: m.codeSignature = { dataoff: u32(o + 8), datasize: u32(o + 12) }; break;
      case LC.UUID: m.uuid = [...bytes.subarray(o + 8, o + 24)].map(b => b.toString(16).padStart(2, '0')).join(''); break;
      case LC.FUNCTION_STARTS: m.functionStarts = [u32(o + 8), u32(o + 12)]; break;
      case LC.DATA_IN_CODE: {   // the data the compiler placed in code sections (jump tables, literal pools): [{ fileoff, length }] of the slice; the instruction scan skips them
        const dataoff = u32(o + 8), datasize = u32(o + 12); m.dataInCode = [];
        for (let e = dataoff; e + 8 <= dataoff + datasize && e + 8 <= bytes.length; e += 8) m.dataInCode.push({ fileoff: u32(e), length: dv.getUint16(e + 4, true) });
        break;
      }
      case LC.SOURCE_VERSION: case LC.DYLIB_CODE_SIGN_DRS: case LC.LINKER_OPTION: case LC.LINKER_OPTIMIZATION_HINT: case LC.SEGMENT_SPLIT_INFO: case LC.ATOM_INFO: break;
      case LC.DYLD_ENVIRONMENT: (m.dyldEnvironment ??= []).push(cstr(bytes, o + u32(o + 8), o + size)); break;
      default: m.unknownCommands.push(`0x${cmd.toString(16)}`);
    }
    o += size;
  }
  // everything links with something: an image with no dependent at all links libSystem (dyld synthesizes it; not the libSystem sub-libraries themselves)
  if (!m.dylibs.length && m.filetype !== 7 && !(m.installName ?? '').startsWith('/usr/lib/system/')) m.dylibs.push({ name: '/usr/lib/libSystem.B.dylib', kind: 'load', ordinal: 1, synthesized: true, current: '1.0.0', compatibility: '1.0.0' });
  // the export trie dyld reads (MachOFile::hasExportTrie): the LAST of LC_DYLD_INFO(_ONLY)'s export area and LC_DYLD_EXPORTS_TRIE in load-command order, even
  // when empty; only an image with neither is searched through its symbol table
  m.exports = m.exportsFrom === 'LC_DYLD_EXPORTS_TRIE' ? { from: m.exportsFrom, range: m.exportsTrie } : m.exportsFrom ? { from: m.exportsFrom, range: m.dyldInfo.exportInfo } : { from: 'LC_SYMTAB (no export trie)', range: null };
  return m;
}

/** ULEB128 as a Number: exact below 2^53 (counts, sizes, offsets inside a file); a larger value throws by name, so it never rounds silently. */
export function uleb(bytes, at) { let result = 0, shift = 0, b; do { b = bytes[at++]; result += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80); if (result > Number.MAX_SAFE_INTEGER) throw new Error(`ULEB128 value at byte ${at} is above 2^53: read it with ulebBig`); return [result, at]; }
/** ULEB128 as a BigInt, exact to 64 bits and beyond. */
export function ulebBig(bytes, at) { let result = 0n, shift = 0n, b; do { b = bytes[at++]; result |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80); return [result, at]; }
/** An export's value: a Number when exact, else a BigInt (ABSOLUTE exports such as __swiftImmortalRefCount = 0x80000004ffffffff). */
const exportValue = (bytes, at) => { const [v, next] = ulebBig(bytes, at); return [v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v, next]; };
export function sleb(bytes, at) { let result = 0n, shift = 0n, b; do { b = bytes[at++]; result |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80); if (b & 0x40) result -= 1n << shift; return [result, at]; }

/** The export trie (LC_DYLD_EXPORTS_TRIE or the dyld info's export area): name -> { flags, offset } | { flags, reexport: { ordinal, name } } | { flags, offset, resolver }. */
export const EXPORT = { KIND_MASK: 3, REGULAR: 0, THREAD_LOCAL: 1, ABSOLUTE: 2, WEAK_DEFINITION: 4, REEXPORT: 8, STUB_AND_RESOLVER: 0x10, STATIC_RESOLVER: 0x20, FUNCTION_VARIANT: 0x20 };   // 0x20: STATIC_RESOLVER in old headers, FUNCTION_VARIANT in current dyld
export function parseExportsTrie(bytes, start, size) {
  const out = new Map(); if (!size) return out;
  const end = start + size, stack = [[start, '']], seen = new Set();
  while (stack.length) {
    const [node, prefix] = stack.pop(); let p = node;
    if (node >= end || seen.has(node)) continue; seen.add(node);   // a malformed trie (a child out of range, or a cycle) is not walked twice
    let terminal; [terminal, p] = uleb(bytes, p);
    if (terminal) {
      let q = p, flags; [flags, q] = uleb(bytes, q);
      if (flags & EXPORT.REEXPORT) { let ordinal; [ordinal, q] = uleb(bytes, q); const name = cstr(bytes, q, end); out.set(prefix, { flags, reexport: { ordinal, name: name || prefix } }); }
      else { let offset; [offset, q] = exportValue(bytes, q); const entry = { flags, offset }; if (flags & EXPORT.STUB_AND_RESOLVER) { let r; [r, q] = uleb(bytes, q); entry.resolver = r; } out.set(prefix, entry); }
    }
    p += terminal;
    const children = bytes[p++];
    for (let i = 0; i < children; i++) {
      let e = p; while (bytes[e] !== 0) e++;
      const label = decodeName(bytes, p, e); p = e + 1;
      let child; [child, p] = uleb(bytes, p);
      stack.push([start + child, prefix + label]);
    }
  }
  return out;
}

/** One name in an export trie, walked from the root without parsing the rest, as dyld walks it (MachOFile::trieWalk, dyld-1378): the same entry shape as
 *  parseExportsTrie, or undefined. A node is the answer only when the name is consumed AND the node has terminal information; a node without it goes on to
 *  its children, so an empty edge label (older ld64 tries hang a terminal leaf under one when a name is also the prefix of others) is followed as dyld
 *  follows it. The first edge whose label is a prefix of the rest of the name is taken; a child offset of 0, out of range or seen before ends the walk
 *  (dyld: malformed trie, not found). */
export function trieLookup(bytes, start, size, name) {
  if (!size) return undefined;
  let ascii = true; const nlen = name.length;
  for (let k = 0; k < nlen; k++) if (name.charCodeAt(k) >= 0x80) { ascii = false; break; }
  const key = ascii ? null : utf8.encode(name), keyLen = ascii ? nlen : key.length;
  const end = start + size; let node = start, i = 0, depth = 0, visited = null;
  while (node < end) {
    let p = node, terminal = bytes[p++];
    if (terminal & 0x80) {
      let r = terminal & 0x7f, sh = 7, b;
      do { b = bytes[p++]; r += (b & 0x7f) * (sh < 28 ? (1 << sh) : 2 ** sh); sh += 7; } while (b & 0x80);
      terminal = r;
    }
    if (i === keyLen && terminal) {
      let q = p, flags; [flags, q] = uleb(bytes, q);
      if (flags & EXPORT.REEXPORT) { let ordinal; [ordinal, q] = uleb(bytes, q); const other = cstr(bytes, q, end); return { flags, reexport: { ordinal, name: other || name } }; }
      let offset; [offset, q] = exportValue(bytes, q); const entry = { flags, offset }; if (flags & EXPORT.STUB_AND_RESOLVER) { let r; [r, q] = uleb(bytes, q); entry.resolver = r; } return entry;
    }
    p += terminal; if (p >= end) return undefined;
    const children = bytes[p++]; let next = -1;
    const c0 = i < keyLen ? (ascii ? name.charCodeAt(i) : key[i]) : -1;
    for (let c = 0; c < children && next < 0; c++) {
      const b0 = bytes[p];
      if (b0 !== 0 && b0 !== c0) {
        // Fast reject on first edge byte: skip straight to terminating NUL and child uleb.
        p++;
        while (p < end && bytes[p] !== 0) p++;
        p++;
        while (bytes[p++] & 0x80) {}
        continue;
      }
      let k = 0, matched = true;   // the edge label against the name's UTF-8 bytes at i (a label longer than the rest of the name is a wrong edge)
      if (ascii) {
        while (p < end && bytes[p] !== 0) { if (matched && (i + k >= keyLen || name.charCodeAt(i + k) !== bytes[p])) matched = false; p++; k++; }
      } else {
        while (p < end && bytes[p] !== 0) { if (matched && (i + k >= keyLen || key[i + k] !== bytes[p])) matched = false; p++; k++; }
      }
      p++;
      let child = bytes[p++];
      if (child & 0x80) {
        let r = child & 0x7f, sh = 7, b;
        do { b = bytes[p++]; r += (b & 0x7f) * (sh < 28 ? (1 << sh) : 2 ** sh); sh += 7; } while (b & 0x80);
        child = r;
      }
      if (matched) {
        if (child === 0 || child > size) return undefined;
        const target = start + child;
        if (target === node) return undefined;
        if (++depth > 12) {
          if (visited === null) visited = new Set([0, node - start]);
          if (visited.has(child)) return undefined;
          visited.add(child);
        }
        next = target; i += k;
      }
    }
    if (next < 0) return undefined;
    node = next;
  }
  return undefined;
}
/** A Map-like view of an export trie that walks it per name and caches the answers. */
export class LazyExports {
  constructor(bytes, start, size, sharedCache = null) { this.bytes = bytes; this.start = start; this.size = size; this.cache = sharedCache ?? new Map(); }
  get(name) { let v = this.cache.get(name); if (v === undefined && !this.cache.has(name)) { v = trieLookup(this.bytes, this.start, this.size, name); this.cache.set(name, v); } return v; }
  has(name) { return this.get(name) !== undefined; }
}

/** nlist_64 entries: { name, type, sect, desc, value }. */
export function readSymbols(m) {
  if (!m.symtab) return [];
  const { symoff, nsyms, stroff, strsize } = m.symtab, dv = new DataView(m.bytes.buffer, m.bytes.byteOffset, m.bytes.byteLength), out = new Array(nsyms);
  for (let i = 0; i < nsyms; i++) {
    const o = symoff + 16 * i, strx = dv.getUint32(o, true);
    out[i] = { name: strx ? cstr(m.bytes, stroff + strx, stroff + strsize) : '', type: m.bytes[o + 4], sect: m.bytes[o + 5], desc: dv.getUint16(o + 6, true), value: (v => v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v)(dv.getBigUint64(o + 8, true)) };   // exact: an N_ABS value may be above 2^53
  }
  return out;
}
/** The exports of an image without any export trie (old linkers), as dyld's "old slow way": the first external N_SECT symbol of each name among the global
 *  symbols (the dysymtab's external-defined range when there is one); N_ABS is not searched. Offsets are relative to `textVmaddr` (the image's __TEXT). */
export function symtabExports(m, textVmaddr) {
  const out = new Map(), d = m.dysymtab, all = readSymbols(m);
  const globals = d && d.nextdefsym ? all.slice(d.iextdefsym, d.iextdefsym + d.nextdefsym) : all;
  for (const s of globals) { if (!(s.type & 0x01) || (s.type & 0xe0) || (s.type & 0x0e) !== 0x0e || out.has(s.name)) continue; out.set(s.name, { flags: s.desc & 0x80 ? EXPORT.WEAK_DEFINITION : 0, offset: s.value - textVmaddr }); }
  return out;
}
