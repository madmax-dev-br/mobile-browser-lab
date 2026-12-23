// libmacho (re-exported by libSystem): the architecture table of <mach-o/arch.h> and the header walks of <mach-o/getsect.h>.
// The table is libmacho's own (61 entries, the order and the descriptions printed by NXGetAllArchInfos on macOS 27.2 and the iOS 27 Simulator, which
// agree: tests/src/libmacho.c); the lookups follow libmacho's rules as measured there. The getsect walks read the load commands in memory exactly as
// libmacho's C does (getsectbynamefromheader takes a 32-bit header and finds nothing in a 64-bit image; getsectdata answers the unslid address).
// NXFindBestFatArch is libsystem/system-misc.js's; NXFindBestFatArch_64, NXCombineCpuSubtypes and get_end / get_etext / get_edata are not provided
// (unresolved by name).
import { APKError } from '../engine/apk-error.js';
import { n, s32, u32 } from './libc.js';

// [name, cputype, cpusubtype, byteorder (NX_LittleEndian 1, NX_BigEndian 2, NX_UnknownByteOrder 0), description]
const TABLE = [
  ["hppa",11,0,2,"HP-PA"],["i386",7,3,1,"Intel 80x86"],["x86_64",16777223,3,1,"Intel x86-64"],["x86_64h",16777223,8,1,"Intel x86-64h Haswell"],["i860",15,0,2,"Intel 860"],
  ["m68k",6,1,2,"Motorola 68K"],["m88k",13,0,2,"Motorola 88K"],["ppc",18,0,2,"PowerPC"],["ppc64",16777234,0,2,"PowerPC 64-bit"],["sparc",14,0,2,"SPARC"],["arm",12,0,1,"ARM"],
  ["arm64",16777228,0,1,"ARM64"],["arm64_32",33554444,1,1,"ARM64_32"],["arm64e",16777228,2,1,"ARM64E"],["arm64e.x1",16777228,12,1,"arm64e.x1"],["any",-1,-1,0,"Architecture Independent"],
  ["veo",255,2,2,"veo"],["hppa7100LC",11,1,2,"HP-PA 7100LC"],["m68030",6,3,2,"Motorola 68030"],["m68040",6,2,2,"Motorola 68040"],["i486",7,4,1,"Intel 80486"],
  ["i486SX",7,132,1,"Intel 80486SX"],["pentium",7,5,1,"Intel Pentium"],["i586",7,5,1,"Intel 80586"],["pentpro",7,22,1,"Intel Pentium Pro"],["i686",7,22,1,"Intel Pentium Pro"],
  ["pentIIm3",7,54,1,"Intel Pentium II Model 3"],["pentIIm5",7,86,1,"Intel Pentium II Model 5"],["pentium4",7,10,1,"Intel Pentium 4"],["x86_64h",7,8,1,"Intel x86-64h Haswell"],
  ["ppc601",18,1,2,"PowerPC 601"],["ppc603",18,3,2,"PowerPC 603"],["ppc603e",18,4,2,"PowerPC 603e"],["ppc603ev",18,5,2,"PowerPC 603ev"],["ppc604",18,6,2,"PowerPC 604"],
  ["ppc604e",18,7,2,"PowerPC 604e"],["ppc750",18,9,2,"PowerPC 750"],["ppc7400",18,10,2,"PowerPC 7400"],["ppc7450",18,11,2,"PowerPC 7450"],["ppc970",18,100,2,"PowerPC 970"],
  ["ppc970-64",16777234,100,2,"PowerPC 970 64-bit"],["armv4t",12,5,1,"arm v4t"],["armv5",12,7,1,"arm v5"],["xscale",12,8,1,"arm xscale"],["armv6",12,6,1,"arm v6"],
  ["armv6m",12,14,1,"arm v6m"],["armv7",12,9,1,"arm v7"],["armv7f",12,10,1,"arm v7f"],["armv7s",12,11,1,"arm v7s"],["armv7k",12,12,1,"arm v7k"],["armv7m",12,15,1,"arm v7m"],
  ["armv7em",12,16,1,"arm v7em"],["armv8m.base",12,18,1,"arm v8m.base"],["armv8m.main",12,17,1,"arm v8m.main"],["armv8.1m.main",12,19,1,"arm v8.1m.main"],["armv8",12,13,1,"arm v8"],
  ["arm64",16777228,1,1,"arm64 v8"],["little",-1,0,1,"Little Endian"],["big",-1,1,2,"Big Endian"],["veo1",255,1,2,"veo 1"],["veo2",255,2,2,"veo 2"],
];
const ENTRY = 32;   // sizeof(NXArchInfo): name, cputype, cpusubtype, byteorder, (pad), description
const CPU_TYPE_I386 = 7, CPU_TYPE_POWERPC = 18, CPU_SUBTYPE_MASK = 0xff000000 | 0, CPU_SUBTYPE_MULTIPLE = -1;
const LC_SEGMENT = 0x1, LC_SEGMENT_64 = 0x19, MH_OBJECT = 0x1;

export function addLibMacho(lib, data, ctx) {
  // ---- the architecture table: one array of NXArchInfo in guest memory, terminated by an entry whose name is NULL
  let table = 0;
  const tableAt = p => {
    if (table) return table;
    const mem = p.memory; table = p.malloc(ENTRY * (TABLE.length + 1)); mem.fill(table, 0, ENTRY * (TABLE.length + 1));
    TABLE.forEach(([name, type, sub, order, desc], i) => { const at = table + ENTRY * i; mem.writePtr(at, p.allocString(name)); mem.writeU32(at + 8, type >>> 0); mem.writeU32(at + 12, sub >>> 0); mem.writeU32(at + 16, order); mem.writePtr(at + 24, p.allocString(desc)); });
    return table;
  };
  const inTable = (p, at) => { const t = tableAt(p); return at >= t && at < t + ENTRY * TABLE.length && (at - t) % ENTRY === 0; };
  // NXGetArchInfoFromCpuType: the first entry of that CPU type whose subtype matches without the capability bits (CPU_SUBTYPE_MULTIPLE: the first of the
  // type); an i386 or PowerPC subtype the table lacks gets an allocated entry (a copy of the type's first entry with that subtype and a description of
  // its own, freed by NXFreeArchInfo); any other unknown pair is NULL
  const fromCpuType = (p, type, sub) => {
    const t = tableAt(p), mem = p.memory;
    for (let i = 0; i < TABLE.length; i++) { const [, ty, su] = TABLE[i]; if (ty === type && (sub === CPU_SUBTYPE_MULTIPLE || (su & ~CPU_SUBTYPE_MASK) === (sub & ~CPU_SUBTYPE_MASK))) return t + ENTRY * i; }
    if (type !== CPU_TYPE_I386 && type !== CPU_TYPE_POWERPC) return 0;
    const first = TABLE.findIndex(e => e[1] === type), q = p.malloc(ENTRY);
    mem.copyIn(q, mem.bytes(t + ENTRY * first, ENTRY).slice()); mem.writeU32(q + 12, sub >>> 0);
    const desc = type === CPU_TYPE_I386 ? `Intel family ${sub & 15} model ${(sub >>> 4) & 0x0fffffff}` : `PowerPC cpusubtype ${sub >>> 0}`;
    mem.writePtr(q + 24, p.allocString(desc)); return q;
  };
  lib.NXGetAllArchInfos = p => tableAt(p);
  lib.NXGetArchInfoFromCpuType = (p, c) => fromCpuType(p, s32(c, 0), s32(c, 1));
  lib.NXGetArchInfoFromName = (p, c) => { const name = p.readString(n(c, 0)), i = TABLE.findIndex(e => e[0] === name); return i < 0 ? 0 : tableAt(p) + ENTRY * i; };
  // NXGetLocalArchInfo: the host's CPU type and subtype, as host_info(HOST_BASIC_INFO) answers them (libsystem/mach-host.js), looked up in the table
  lib.NXGetLocalArchInfo = p => fromCpuType(p, ctx.hostCpu.type, ctx.hostCpu.subtype);
  lib.NXFreeArchInfo = (p, c) => {
    const at = n(c, 0);
    if (!at) throw new APKError('NXFreeArchInfo(NULL): libmacho reads the entry\'s description before freeing it, so a NULL argument faults (EXC_BAD_ACCESS), as on macOS and the iOS Simulator', { kind: 'libsystem-fault' });
    if (inTable(p, at)) return;
    p.free(p.memory.readPtr(at + 24)); p.free(at);
  };

  // ---- the header walks (libmacho getsecbyname.c): the load commands follow the header (28 bytes for mach_header, 32 for mach_header_64); a segment
  // matches by name (or any segment of an MH_OBJECT file), its sections follow the segment command (56 / 72 bytes), each 68 / 80 bytes long
  const swap32 = v => (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0;
  const nameIs = (mem, at, want) => { const w = new TextEncoder().encode(want); for (let i = 0; i < 16; i++) { const a = mem.byte(at + i), b = i < w.length ? w[i] : 0; if (a !== b) return false; if (a === 0) return true; } return true; };   // strncmp(.., 16) == 0
  const walk = (p, mh, seg, sect, wide, fSwap = false) => {
    const mem = p.memory; if (!mh) throw new APKError('a getsect / getseg header walk was given a NULL header: libmacho reads its ncmds and faults', { kind: 'libsystem-fault' });
    const rd = at => { const v = mem.readU32(at) >>> 0; return fSwap ? swap32(v) : v; };
    const ncmds = rd(mh + 16), filetype = rd(mh + 12), want = wide ? LC_SEGMENT_64 : LC_SEGMENT, segSize = wide ? 72 : 56, sectSize = wide ? 80 : 68;
    let sgp = mh + (wide ? 32 : 28);
    for (let i = 0; i < ncmds; i++) {
      if (rd(sgp) === want && (nameIs(mem, sgp + 8, seg) || filetype === MH_OBJECT)) {
        const nsects = rd(sgp + (wide ? 64 : 48)); let sp = sgp + segSize;
        for (let j = 0; j < nsects; j++) { if (nameIs(mem, sp, sect) && nameIs(mem, sp + 16, seg)) return sp; sp += sectSize; }
      }
      sgp += rd(sgp + 4);
    }
    return 0;
  };
  const str = (p, c, i) => p.readString(n(c, i));
  lib.getsectbynamefromheader = (p, c) => walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), false);
  lib.getsectbynamefromheaderwithswap = (p, c) => walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), false, u32(c, 3) !== 0);
  lib.getsectbynamefromheader_64 = (p, c) => walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), true);
  lib.getsectbynamefromheaderwithswap_64 = (p, c) => walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), true, u32(c, 3) !== 0);
  // getsectdatafromheader[_64](mh, seg, sect, &size): the section's size and its addr field as written in the file (not slid); none: size 0, NULL
  const sectData = (p, sp, sizePtr, wide) => {
    const mem = p.memory;
    if (!sp) { if (wide) mem.write64(sizePtr, 0n); else mem.writeU32(sizePtr, 0); return 0; }
    if (wide) { mem.write64(sizePtr, mem.read64(sp + 40)); return Number(mem.read64(sp + 32)); }
    mem.writeU32(sizePtr, mem.readU32(sp + 36)); return mem.readU32(sp + 32) >>> 0;
  };
  lib.getsectdatafromheader = (p, c) => { const sp = walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), false); const mem = p.memory, at = n(c, 3); if (!sp) { mem.write64(at, 0n); return 0; } mem.write64(at, BigInt(mem.readU32(sp + 36) >>> 0)); return mem.readU32(sp + 32) >>> 0; };   // size is an unsigned long *
  lib.getsectdatafromheader_64 = (p, c) => sectData(p, walk(p, n(c, 0), str(p, c, 1), str(p, c, 2), true), n(c, 3), true);
  // the main executable's (_mh_execute_header) sections: getsectbyname gives the section_64 record, getsectdata its unslid address and size
  const main = p => p.dyld.main.base;
  lib.getsectbyname = (p, c) => walk(p, main(p), str(p, c, 0), str(p, c, 1), true);
  lib.getsectdata = (p, c) => sectData(p, walk(p, main(p), str(p, c, 0), str(p, c, 1), true), n(c, 2), true);
  // getsectdatafromFramework(name, seg, sect, &size): the first image whose file name (after the last '/') is `name`; its section's slid address
  lib.getsectdatafromFramework = (p, c) => {
    const want = str(p, c, 0), mem = p.memory, sizePtr = n(c, 3);
    for (const img of p.dyld.images) {
      const path = img.path ?? '', slash = path.lastIndexOf('/'), base = slash >= 0 && slash + 1 < path.length ? path.slice(slash + 1) : path;
      if (base !== want) continue;
      const sp = walk(p, img.base, str(p, c, 1), str(p, c, 2), true);
      if (!sp) { mem.write64(sizePtr, 0n); return 0; }
      mem.write64(sizePtr, mem.read64(sp + 40)); return Number(mem.read64(sp + 32)) + (img.slide ?? 0);
    }
    mem.write64(sizePtr, 0n); return 0;
  };
}
