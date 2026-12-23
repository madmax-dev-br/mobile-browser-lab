// Mach-O reader: fat and thin 64-bit images, as the iOS lab needs them to describe an app before running it.
// Reads load commands (segments and sections, linked libraries, build version, encryption info, code signature, rpaths, UUID, entry),
// the symbol table, and the imports of the chained fixups (LC_DYLD_CHAINED_FIXUPS) or, without them, the undefined symbols of the symbol table.
// Nothing here executes or modifies the binary. Offsets that point outside the file throw MachOError by name.

export class MachOError extends Error { constructor(message) { super(message); this.name = 'MachOError'; } }
const fail = (message) => { throw new MachOError(message); };

const MH_MAGIC_64 = 0xfeedfacf, MH_MAGIC = 0xfeedface, FAT_MAGIC = 0xcafebabe, FAT_MAGIC_64 = 0xcafebabf;
export const CPU = { ARM: 12, ARM64: 0x0100000c, ARM64_32: 0x0200000c, X86: 7, X86_64: 0x01000007 };
const FILETYPES = { 1: 'object', 2: 'executable', 3: 'fvmlib', 4: 'core', 5: 'preload', 6: 'dylib', 7: 'dylinker', 8: 'bundle', 9: 'dylib stub', 10: 'dsym', 11: 'kext bundle' };
export const PLATFORMS = { 1: 'macOS', 2: 'iOS', 3: 'tvOS', 4: 'watchOS', 5: 'bridgeOS', 6: 'Mac Catalyst', 7: 'iOS Simulator', 8: 'tvOS Simulator', 9: 'watchOS Simulator', 10: 'DriverKit', 11: 'visionOS', 12: 'visionOS Simulator', 13: 'Firmware', 14: 'sepOS' };
const TOOLS = { 1: 'clang', 2: 'swift', 3: 'ld', 4: 'lld', 5: 'metal', 6: 'airlld', 7: 'airnt', 8: 'airnt plugin', 9: 'airpack', 10: 'gpuarchiver', 11: 'metal-framework' };

const LC = {
  REQ_DYLD: 0x80000000, SEGMENT_64: 0x19, SYMTAB: 0x2, DYSYMTAB: 0xb, LOAD_DYLIB: 0xc, ID_DYLIB: 0xd, LOAD_DYLINKER: 0xe, UUID: 0x1b, CODE_SIGNATURE: 0x1d,
  LOAD_WEAK_DYLIB: 0x80000018, REEXPORT_DYLIB: 0x8000001f, LAZY_LOAD_DYLIB: 0x20, LOAD_UPWARD_DYLIB: 0x80000023, RPATH: 0x8000001c, DYLD_INFO: 0x22, DYLD_INFO_ONLY: 0x80000022,
  ENCRYPTION_INFO: 0x21, ENCRYPTION_INFO_64: 0x2c, VERSION_MIN_MACOSX: 0x24, VERSION_MIN_IPHONEOS: 0x25, VERSION_MIN_TVOS: 0x2f, VERSION_MIN_WATCHOS: 0x30, BUILD_VERSION: 0x32,
  MAIN: 0x80000028, UNIXTHREAD: 0x5, SOURCE_VERSION: 0x2a, FUNCTION_STARTS: 0x26, DYLD_CHAINED_FIXUPS: 0x80000034, DYLD_EXPORTS_TRIE: 0x80000033, SUB_FRAMEWORK: 0x12,
};
const DYLIB_CMDS = new Set([LC.LOAD_DYLIB, LC.LOAD_WEAK_DYLIB, LC.REEXPORT_DYLIB, LC.LAZY_LOAD_DYLIB, LC.LOAD_UPWARD_DYLIB]);

/** "17.0" from a packed xxxx.yy.zz version. */
export const versionString = (v) => { const major = v >>> 16, minor = (v >>> 8) & 0xff, patch = v & 0xff; return patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`; };

/** The architecture name of a cpu type and subtype (the subtype's capability byte is masked off). */
export function archName(cputype, cpusubtype) {
  const sub = cpusubtype & 0xffffff;
  if (cputype === CPU.ARM64) return sub === 2 ? 'arm64e' : sub === 1 ? 'arm64v8' : 'arm64';
  if (cputype === CPU.ARM64_32) return 'arm64_32';
  if (cputype === CPU.X86_64) return 'x86_64';
  if (cputype === CPU.ARM) return 'arm';
  if (cputype === CPU.X86) return 'i386';
  return `cpu${cputype}.${sub}`;
}

const UTF8 = new TextDecoder();
const cstr = (bytes, start, max) => {
  let end = start; const limit = Math.min(bytes.length, start + max);
  while (end < limit && bytes[end] !== 0) end++;
  return UTF8.decode(bytes.subarray(start, end));
};

/**
 * Reads the container: { fat: boolean, slices: [{ cputype, cpusubtype, arch, offset, size, align }] }.
 * A thin file has one slice covering the whole file.
 */
export function readContainer(bytes) {
  if (bytes.length < 8) fail('Not a Mach-O file: shorter than a header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magicBE = view.getUint32(0, false), magicLE = view.getUint32(0, true);
  if (magicBE === FAT_MAGIC || magicBE === FAT_MAGIC_64) {
    const is64 = magicBE === FAT_MAGIC_64, count = view.getUint32(4, false), entry = is64 ? 32 : 20;
    if (count === 0 || count > 32 || 8 + count * entry > bytes.length) fail(`Fat header declares ${count} architectures, which does not fit the file`);
    const slices = [];
    for (let i = 0; i < count; i++) {
      const p = 8 + i * entry;
      const cputype = view.getInt32(p, false) >>> 0, cpusubtype = view.getUint32(p + 4, false);
      const offset = is64 ? Number(view.getBigUint64(p + 8, false)) : view.getUint32(p + 8, false);
      const size = is64 ? Number(view.getBigUint64(p + 16, false)) : view.getUint32(p + 12, false);
      const align = is64 ? view.getUint32(p + 24, false) : view.getUint32(p + 16, false);
      if (offset + size > bytes.length) fail(`Fat slice ${i} (${archName(cputype, cpusubtype)}) runs past the end of the file`);
      slices.push({ cputype, cpusubtype, arch: archName(cputype, cpusubtype), offset, size, align });
    }
    return { fat: true, slices };
  }
  if (magicLE === MH_MAGIC_64 || magicLE === MH_MAGIC) {
    const cputype = view.getUint32(4, true), cpusubtype = view.getUint32(8, true);
    return { fat: false, slices: [{ cputype, cpusubtype, arch: archName(cputype, cpusubtype), offset: 0, size: bytes.length, align: 0 }] };
  }
  fail(`Not a Mach-O file: magic 0x${magicLE.toString(16).padStart(8, '0')}`);
}

/**
 * Parses one thin Mach-O (a subarray of the file for a fat slice). Returns an object describing the image:
 * { arch, cputype, cpusubtype, ptrAuthABI, filetype, filetypeName, flags, pie, segments, sections, dylibs, rpaths, uuid, platform, platformName, minOS, sdk, tools,
 *   legacyMinVersion, entryOffset, encryption: { cryptid, cryptoff, cryptsize } | null, codeSignature: { offset, size } | null, installName,
 *   chainedFixups, symtab: { count, ... }, hasSwift, hasObjC, swiftSections, symbolsParsed }
 * The symbols themselves are read on demand with readSymbols().
 */
export function parseMachO(bytes) {
  if (bytes.length < 32) fail('Mach-O image shorter than its header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic === MH_MAGIC) fail('32-bit Mach-O images are not supported (the lab runs 64-bit arm64)');
  if (magic !== MH_MAGIC_64) fail(`Not a 64-bit little-endian Mach-O image: magic 0x${magic.toString(16).padStart(8, '0')}`);
  const cputype = view.getUint32(4, true), cpusubtype = view.getUint32(8, true), filetype = view.getUint32(12, true);
  const ncmds = view.getUint32(16, true), sizeofcmds = view.getUint32(20, true), flags = view.getUint32(24, true);
  if (32 + sizeofcmds > bytes.length) fail('Load commands run past the end of the image');
  const image = {
    arch: archName(cputype, cpusubtype), cputype, cpusubtype, ptrAuthABI: cputype === CPU.ARM64 && (cpusubtype & 0xffffff) === 2 ? (cpusubtype >>> 24) & 0xf : null,
    filetype, filetypeName: FILETYPES[filetype] ?? `filetype ${filetype}`, flags, pie: !!(flags & 0x200000),
    segments: [], sections: [], dylibs: [], rpaths: [], uuid: null, platform: null, platformName: null, minOS: null, sdk: null, tools: [], legacyMinVersion: null,
    entryOffset: null, encryption: null, codeSignature: null, installName: null, chainedFixups: null, symtab: null, dysymtab: null, dyldInfo: false, functionStarts: null,
    hasSwift: false, hasObjC: false, swiftSections: [], loadCommands: [],
  };
  let p = 32;
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  for (let i = 0; i < ncmds; i++) {
    if (p + 8 > 32 + sizeofcmds) fail(`Load command ${i} starts outside the load commands area`);
    const cmd = view.getUint32(p, true), cmdsize = view.getUint32(p + 4, true);
    if (cmdsize < 8 || p + cmdsize > 32 + sizeofcmds) fail(`Load command ${i} (0x${cmd.toString(16)}) has an invalid size ${cmdsize}`);
    image.loadCommands.push(cmd);
    switch (cmd) {
      case LC.SEGMENT_64: {
        if (cmdsize < 72) fail('LC_SEGMENT_64 is shorter than its structure');
        const segname = cstr(bytes, p + 8, 16), seg = { name: segname, vmaddr: view.getBigUint64(p + 24, true), vmsize: view.getBigUint64(p + 32, true), fileoff: Number(view.getBigUint64(p + 40, true)), filesize: Number(view.getBigUint64(p + 48, true)), maxprot: view.getUint32(p + 56, true), initprot: view.getUint32(p + 60, true), nsects: view.getUint32(p + 64, true), sections: [] };
        if (72 + seg.nsects * 80 > cmdsize) fail(`LC_SEGMENT_64 ${segname} declares ${seg.nsects} sections that do not fit`);
        for (let s = 0; s < seg.nsects; s++) {
          const q = p + 72 + s * 80;
          const sec = { name: cstr(bytes, q, 16), segment: cstr(bytes, q + 16, 16), addr: view.getBigUint64(q + 32, true), size: view.getBigUint64(q + 40, true), offset: view.getUint32(q + 48, true), flags: view.getUint32(q + 64, true) };
          seg.sections.push(sec); image.sections.push(sec);
          if (sec.name.startsWith('__swift')) { image.hasSwift = true; image.swiftSections.push(sec.name); }
          if (sec.name.startsWith('__objc_')) image.hasObjC = true;
        }
        image.segments.push(seg);
        break;
      }
      case LC.SYMTAB: image.symtab = { symoff: view.getUint32(p + 8, true), nsyms: view.getUint32(p + 12, true), stroff: view.getUint32(p + 16, true), strsize: view.getUint32(p + 20, true) }; break;
      case LC.DYSYMTAB: image.dysymtab = { ilocalsym: view.getUint32(p + 8, true), nlocalsym: view.getUint32(p + 12, true), iextdefsym: view.getUint32(p + 16, true), nextdefsym: view.getUint32(p + 20, true), iundefsym: view.getUint32(p + 24, true), nundefsym: view.getUint32(p + 28, true) }; break;
      case LC.LOAD_DYLIB: case LC.LOAD_WEAK_DYLIB: case LC.REEXPORT_DYLIB: case LC.LAZY_LOAD_DYLIB: case LC.LOAD_UPWARD_DYLIB: {
        const nameOff = view.getUint32(p + 8, true);
        image.dylibs.push({ name: cstr(bytes, p + nameOff, cmdsize - nameOff), kind: { [LC.LOAD_DYLIB]: 'normal', [LC.LOAD_WEAK_DYLIB]: 'weak', [LC.REEXPORT_DYLIB]: 'reexport', [LC.LAZY_LOAD_DYLIB]: 'lazy', [LC.LOAD_UPWARD_DYLIB]: 'upward' }[cmd], currentVersion: versionString(view.getUint32(p + 16, true)), compatVersion: versionString(view.getUint32(p + 20, true)) });
        break;
      }
      case LC.ID_DYLIB: { const nameOff = view.getUint32(p + 8, true); image.installName = cstr(bytes, p + nameOff, cmdsize - nameOff); break; }
      case LC.RPATH: { const nameOff = view.getUint32(p + 8, true); image.rpaths.push(cstr(bytes, p + nameOff, cmdsize - nameOff)); break; }
      case LC.UUID: image.uuid = `${hex(bytes.subarray(p + 8, p + 12))}-${hex(bytes.subarray(p + 12, p + 14))}-${hex(bytes.subarray(p + 14, p + 16))}-${hex(bytes.subarray(p + 16, p + 18))}-${hex(bytes.subarray(p + 18, p + 24))}`.toUpperCase(); break;
      case LC.BUILD_VERSION: {
        image.platform = view.getUint32(p + 8, true); image.platformName = PLATFORMS[image.platform] ?? `platform ${image.platform}`;
        image.minOS = versionString(view.getUint32(p + 12, true)); image.sdk = versionString(view.getUint32(p + 16, true));
        const ntools = view.getUint32(p + 20, true);
        for (let t = 0; t < ntools && p + 24 + t * 8 + 8 <= p + cmdsize; t++) image.tools.push({ tool: TOOLS[view.getUint32(p + 24 + t * 8, true)] ?? `tool ${view.getUint32(p + 24 + t * 8, true)}`, version: versionString(view.getUint32(p + 28 + t * 8, true)) });
        break;
      }
      case LC.VERSION_MIN_IPHONEOS: case LC.VERSION_MIN_MACOSX: case LC.VERSION_MIN_TVOS: case LC.VERSION_MIN_WATCHOS: {
        const platform = { [LC.VERSION_MIN_IPHONEOS]: 2, [LC.VERSION_MIN_MACOSX]: 1, [LC.VERSION_MIN_TVOS]: 3, [LC.VERSION_MIN_WATCHOS]: 4 }[cmd];
        image.legacyMinVersion = { platform, minOS: versionString(view.getUint32(p + 8, true)), sdk: versionString(view.getUint32(p + 12, true)) };
        if (image.platform === null) { image.platform = platform; image.platformName = PLATFORMS[platform]; image.minOS = image.legacyMinVersion.minOS; image.sdk = image.legacyMinVersion.sdk; }
        break;
      }
      case LC.MAIN: image.entryOffset = Number(view.getBigUint64(p + 8, true)); break;
      case LC.ENCRYPTION_INFO: case LC.ENCRYPTION_INFO_64: image.encryption = { cryptoff: view.getUint32(p + 8, true), cryptsize: view.getUint32(p + 12, true), cryptid: view.getUint32(p + 16, true), cryptidOffset: p + 16 }; break;
      case LC.CODE_SIGNATURE: image.codeSignature = { offset: view.getUint32(p + 8, true), size: view.getUint32(p + 12, true) }; break;
      case LC.DYLD_INFO: case LC.DYLD_INFO_ONLY: image.dyldInfo = true; break;
      case LC.DYLD_CHAINED_FIXUPS: image.chainedFixups = { offset: view.getUint32(p + 8, true), size: view.getUint32(p + 12, true) }; break;
      case LC.FUNCTION_STARTS: image.functionStarts = { offset: view.getUint32(p + 8, true), size: view.getUint32(p + 12, true) }; break;
      default: break;
    }
    p += cmdsize;
  }
  image.textVmaddr = image.segments.find((s) => s.name === '__TEXT')?.vmaddr ?? null;
  image.vmsize = image.segments.filter((s) => s.name !== '__PAGEZERO').reduce((total, s) => total + s.vmsize, 0n);
  return image;
}

/** The short name of a library by its install name: "/usr/lib/swift/libswiftCore.dylib" -> libswiftCore, "…/SwiftUI.framework/SwiftUI" -> SwiftUI, "@rpath/Foo.debug.dylib" -> Foo.debug. */
export function libraryShortName(installName) {
  const base = installName.split('/').pop();
  return base.replace(/\.dylib$/, '').replace(/\.(\d+\.)*\d+$/, '');
}

/**
 * The imports of an image: { source, imports, undefinedSymbols } where each entry is { name, library (install name or a special label), ordinal, weak }.
 *   imports           what the chained fixups bind (every modern link has them); without them, the undefined symbols of the symbol table.
 *   undefinedSymbols  the undefined symbols of the symbol table with their two-level library ordinal, as `nm -u` lists them. It holds also the weak
 *                     __swift_FORCE_LOAD_ autolink references, which no fixup binds, so it is larger than `imports`.
 */
export function readImports(bytes, image) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const libraryOf = (ordinal) => {
    if (ordinal > 0 && ordinal <= image.dylibs.length) return image.dylibs[ordinal - 1].name;
    if (ordinal === 0) return '(this image)';
    if (ordinal === -1) return '(main executable)';
    if (ordinal === -2) return '(flat lookup)';
    if (ordinal === -3) return '(weak lookup)';
    return `(ordinal ${ordinal} out of range)`;
  };
  const undefinedSymbols = image.symtab ? readUndefinedSymbols(bytes, image).map((s) => ({ name: s.name, library: libraryOf(s.ordinal), ordinal: s.ordinal, weak: s.weak })) : [];
  if (image.chainedFixups) {
    const { offset, size } = image.chainedFixups;
    if (!size) return { source: 'chained-fixups', imports: [], undefinedSymbols };
    if (offset + size > bytes.length || size < 28) fail('LC_DYLD_CHAINED_FIXUPS points outside the image');
    const importsOffset = view.getUint32(offset + 8, true), symbolsOffset = view.getUint32(offset + 12, true), count = view.getUint32(offset + 16, true), format = view.getUint32(offset + 20, true);
    const stride = { 1: 4, 2: 8, 3: 16 }[format];
    if (!stride) fail(`Chained fixups imports format ${format} is not known`);
    if (offset + importsOffset + count * stride > bytes.length) fail('Chained fixups imports table runs past the image');
    const imports = [];
    for (let i = 0; i < count; i++) {
      const q = offset + importsOffset + i * stride;
      let ordinal, weak, nameOffset;
      if (format === 3) { const lo = view.getBigUint64(q, true); ordinal = Number(lo & 0xffffn); weak = ((lo >> 16n) & 1n) === 1n; nameOffset = Number(lo >> 32n); if (ordinal > 0xfff0) ordinal -= 0x10000; }
      else { const word = view.getUint32(q, true); ordinal = word & 0xff; weak = ((word >>> 8) & 1) === 1; nameOffset = word >>> 9; if (ordinal > 0xf0) ordinal -= 0x100; }
      const nameStart = offset + symbolsOffset + nameOffset;
      if (nameStart >= bytes.length) fail(`Chained fixups import ${i} has a name outside the image`);
      imports.push({ name: cstr(bytes, nameStart, 4096), library: libraryOf(ordinal), ordinal, weak });
    }
    return { source: 'chained-fixups', imports, undefinedSymbols };
  }
  if (image.symtab) return { source: 'symbol-table', imports: undefinedSymbols, undefinedSymbols };
  return { source: 'none', imports: [], undefinedSymbols };
}

/** Fast path for readImports(): scans LC_SYMTAB and decodes only external undefined symbols (skipping stabs and defined/local symbols). */
function readUndefinedSymbols(bytes, image) {
  const st = image.symtab; if (!st) return [];
  if (st.symoff + st.nsyms * 16 > bytes.length) fail('Symbol table runs past the end of the image');
  if (st.stroff + st.strsize > bytes.length) fail('String table runs past the end of the image');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [], n = st.nsyms;
  for (let i = 0; i < n; i++) {
    const q = st.symoff + i * 16, type = bytes[q + 4];
    if ((type & 0xef) !== 1) continue;   // !stab (0xe0 === 0), kind === 0 (0x0e === 0), external (0x01 === 1)
    const strx = view.getUint32(q, true), desc = view.getUint16(q + 6, true);
    const name = strx && strx < st.strsize ? cstr(bytes, st.stroff + strx, Math.min(4096, st.strsize - strx)) : '';
    let ordinal = (desc >> 8) & 0xff; if (ordinal === 0xfe) ordinal = -2; else if (ordinal === 0xff) ordinal = -1;
    out.push({ name, ordinal, weak: (desc & 0x40) !== 0 });
  }
  return out;
}

/**
 * The symbol table: [{ name, type, section, desc, value (bigint), undefined, external, ordinal, weak, stab }]. A table of more than `limit` entries is cut there
 * (`readSymbols.truncated` tells how many were left out is not kept; use image.symtab.nsyms for the full count).
 */
export function readSymbols(bytes, image, { limit = Infinity } = {}) {
  const st = image.symtab; if (!st) return [];
  if (st.symoff + st.nsyms * 16 > bytes.length) fail('Symbol table runs past the end of the image');
  if (st.stroff + st.strsize > bytes.length) fail('String table runs past the end of the image');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [], n = Math.min(st.nsyms, limit);
  for (let i = 0; i < n; i++) {
    const q = st.symoff + i * 16;
    const strx = view.getUint32(q, true), type = bytes[q + 4], sect = bytes[q + 5], desc = view.getUint16(q + 6, true), value = view.getBigUint64(q + 8, true);
    const stab = (type & 0xe0) !== 0, kind = type & 0x0e;
    const name = strx && strx < st.strsize ? cstr(bytes, st.stroff + strx, Math.min(4096, st.strsize - strx)) : '';
    const isUndefined = !stab && kind === 0 && (type & 0x01) === 1;
    let ordinal = (desc >> 8) & 0xff; if (ordinal === 0xfe) ordinal = -2; else if (ordinal === 0xff) ordinal = -1;
    out.push({ name, type, section: sect, desc, value, undefined: isUndefined, external: (type & 1) === 1, ordinal, weak: (desc & 0x40) !== 0, stab, typeName: stab ? `stab 0x${type.toString(16)}` : kind === 0 ? 'undefined' : kind === 0xe ? 'section' : kind === 0xa ? 'indirect' : kind === 0x2 ? 'absolute' : 'prebound' });
  }
  return out;
}

/** Counts of imports per library short name, most first: [{ library, installName, count, weak }]. */
export function importsByLibrary(imports) {
  const by = new Map();
  for (const imp of imports) {
    const key = imp.library, entry = by.get(key) ?? { installName: key, library: key.startsWith('(') ? key : libraryShortName(key), count: 0, weakCount: 0 };
    entry.count++; if (imp.weak) entry.weakCount++; by.set(key, entry);
  }
  return [...by.values()].sort((a, b) => b.count - a.count || a.library.localeCompare(b.library));
}

// ------------------------------------------------------------------------------------------------------ code signature
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0, CSMAGIC_CODEDIRECTORY = 0xfade0c02, CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xfade7171, CSMAGIC_EMBEDDED_DER_ENTITLEMENTS = 0xfade7172;

/**
 * Reads the embedded code signature (a big-endian SuperBlob) of a thin image:
 * { identifier, teamId, flags, adhoc, linkerSigned, hashType, entitlementsXml (string | null), hasDerEntitlements, blobs: [{ type, magic }] }.
 * Returns null when the image carries none.
 */
export function readCodeSignature(bytes, image) {
  const sig = image.codeSignature; if (!sig || !sig.size) return null;
  if (sig.offset + sig.size > bytes.length) fail('Code signature runs past the end of the image');
  const blob = bytes.subarray(sig.offset, sig.offset + sig.size), view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  if (blob.length < 12 || view.getUint32(0, false) !== CSMAGIC_EMBEDDED_SIGNATURE) fail('Code signature is not an embedded-signature SuperBlob');
  const count = view.getUint32(8, false);
  if (12 + count * 8 > blob.length) fail('Code signature index runs past the blob');
  const out = { identifier: null, teamId: null, flags: 0, adhoc: false, linkerSigned: false, hashType: null, entitlementsXml: null, hasDerEntitlements: false, blobs: [] };
  for (let i = 0; i < count; i++) {
    const type = view.getUint32(12 + i * 8, false), offset = view.getUint32(16 + i * 8, false);
    if (offset + 8 > blob.length) fail('Code signature blob offset is outside the signature');
    const magic = view.getUint32(offset, false), length = view.getUint32(offset + 4, false);
    out.blobs.push({ type, magic });
    if (magic === CSMAGIC_CODEDIRECTORY) {
      out.flags = view.getUint32(offset + 12, false); out.adhoc = !!(out.flags & 0x2); out.linkerSigned = !!(out.flags & 0x20000);
      const version = view.getUint32(offset + 8, false), identOffset = view.getUint32(offset + 20, false);
      out.hashType = blob[offset + 37];
      out.identifier = cstr(blob, offset + identOffset, 1024);
      if (version >= 0x20200) { const teamOffset = view.getUint32(offset + 48, false); if (teamOffset) out.teamId = cstr(blob, offset + teamOffset, 64); }
    } else if (magic === CSMAGIC_EMBEDDED_ENTITLEMENTS) {
      out.entitlementsXml = new TextDecoder().decode(blob.subarray(offset + 8, offset + length));
    } else if (magic === CSMAGIC_EMBEDDED_DER_ENTITLEMENTS) out.hasDerEntitlements = true;
  }
  return out;
}

/** Reads a section's bytes of a thin image (null if the section has no file contents). */
export function sectionBytes(bytes, image, segmentName, sectionName) {
  const sec = image.sections.find((s) => s.segment === segmentName && s.name === sectionName);
  if (!sec || !sec.offset) return null;
  const size = Number(sec.size);
  if (sec.offset + size > bytes.length) fail(`Section ${segmentName},${sectionName} runs past the end of the image`);
  return bytes.subarray(sec.offset, sec.offset + size);
}
