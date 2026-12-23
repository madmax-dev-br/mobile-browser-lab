// Fixups of a mapped Mach-O image: LC_DYLD_CHAINED_FIXUPS (<mach-o/fixup-chains.h>) and the legacy LC_DYLD_INFO rebase / bind / weak-bind / lazy-bind opcodes.
// Both walk the image's own data and report each fixup to the loader: rebase(address, imageOffset) and bind(address, import, addend). No value is invented here.
import { APKError } from '../engine/apk-error.js';
import { cstr, uleb, ulebBig, sleb } from './macho.js';
// offsets that a bind opcode adds may be negative (two's complement in 64 bits): added as BigInt and wrapped, never through a rounded Number
const addAddr = (offset, b, p) => { const [n, next] = ulebBig(b, p); return [Number(BigInt.asIntN(64, BigInt(offset) + n)), next]; };

export const CHAINED_PTR = { 1: 'DYLD_CHAINED_PTR_ARM64E', 2: 'DYLD_CHAINED_PTR_64', 3: 'DYLD_CHAINED_PTR_32', 4: 'DYLD_CHAINED_PTR_32_CACHE', 5: 'DYLD_CHAINED_PTR_32_FIRMWARE', 6: 'DYLD_CHAINED_PTR_64_OFFSET', 7: 'DYLD_CHAINED_PTR_ARM64E_KERNEL', 8: 'DYLD_CHAINED_PTR_64_KERNEL_CACHE', 9: 'DYLD_CHAINED_PTR_ARM64E_USERLAND', 10: 'DYLD_CHAINED_PTR_ARM64E_FIRMWARE', 11: 'DYLD_CHAINED_PTR_X86_64_KERNEL_CACHE', 12: 'DYLD_CHAINED_PTR_ARM64E_USERLAND24', 13: 'DYLD_CHAINED_PTR_ARM64E_SHARED_CACHE', 14: 'DYLD_CHAINED_PTR_ARM64E_SEGMENTED' };
export const isArm64ePointerFormat = (f) => f === 1 || f === 7 || f === 9 || f === 10 || f === 12 || f === 13;
const isSupportedPointerFormat = (f) => f === 2 || f === 6 || isArm64ePointerFormat(f);
/** Decodes one 64-bit arm64e chained pointer entry (`lo`, `hi` uint32 halves). Strips PAC signing metadata to canonical offsets/ordinals. */
export function decodeArm64eChainedPtr(pointerFormat, lo, hi) {
  const auth = (hi >>> 31) & 1;
  const isBind = (hi >>> 30) & 1;
  const next = (hi >>> 19) & 0x7ff;
  const stride = (pointerFormat === 7 || pointerFormat === 10) ? 4 : 8;
  if (isBind) {
    const index = pointerFormat === 12 ? (lo & 0xffffff) : (lo & 0xffff);
    const addend = auth ? 0 : (((hi & 0x7ffff) << 13) >> 13);
    return { isBind: true, auth, next, stride, index, addend };
  }
  if (auth) {
    // dyld_chained_ptr_arm64e_auth_rebase: 32-bit target offset from image mach_header (base)
    return { isBind: false, auth: 1, next, stride, target: lo >>> 0, high8: 0, vmaddr: false };
  }
  // dyld_chained_ptr_arm64e_rebase: 43-bit target (bits 0..42) + 8-bit high8 (bits 43..50)
  const target = (lo >>> 0) + (hi & 0x7ff) * 4294967296;
  const high8 = (hi >>> 11) & 0xff;
  return { isBind: false, auth: 0, next, stride, target, high8, vmaddr: pointerFormat === 1 };
}
const IMPORT_FORMAT = { 1: 'DYLD_CHAINED_IMPORT', 2: 'DYLD_CHAINED_IMPORT_ADDEND', 3: 'DYLD_CHAINED_IMPORT_ADDEND64' };
export const ORDINAL = { SELF: 0, MAIN_EXECUTABLE: -1, FLAT_LOOKUP: -2, WEAK_LOOKUP: -3 };

/** The imports table of the chained fixups: [{ ordinal, name, weak, addend }]. */
export function chainedImports(m) {
  const [off, size] = m.chainedFixups, b = m.bytes, dv = new DataView(b.buffer, b.byteOffset + off, size);
  const version = dv.getUint32(0, true), startsOffset = dv.getUint32(4, true), importsOffset = dv.getUint32(8, true), symbolsOffset = dv.getUint32(12, true);
  const count = dv.getUint32(16, true), format = dv.getUint32(20, true), symbolsFormat = dv.getUint32(24, true);
  if (version !== 0) throw new APKError(`${m.path}: chained fixups version ${version} is not known`, { kind: 'macho-fixups' });
  if (symbolsFormat !== 0) throw new APKError(`${m.path}: chained fixups with compressed (zlib) symbol names are not supported`, { kind: 'macho-fixups' });
  if (!IMPORT_FORMAT[format]) throw new APKError(`${m.path}: chained fixups imports format ${format} is not known`, { kind: 'macho-fixups' });
  const imports = [], names = off + symbolsOffset;
  for (let i = 0; i < count; i++) {
    let ordinal, weak, nameOffset, addend = 0n;
    if (format === 3) { const lo = dv.getUint32(importsOffset + 16 * i, true), hi = dv.getUint32(importsOffset + 16 * i + 4, true); ordinal = lo & 0xffff; weak = (lo >>> 16) & 1; nameOffset = hi; addend = dv.getBigInt64(importsOffset + 16 * i + 8, true); if (ordinal > 0xfff0) ordinal -= 0x10000; }
    else { const stride = format === 2 ? 8 : 4, v = dv.getUint32(importsOffset + stride * i, true); ordinal = v & 0xff; weak = (v >>> 8) & 1; nameOffset = v >>> 9; if (format === 2) addend = BigInt(dv.getInt32(importsOffset + 8 * i + 4, true)); if (ordinal > 0xf0) ordinal -= 0x100; }
    imports.push({ ordinal, weak: !!weak, name: cstr(b, names + nameOffset), addend });
  }
  return { imports, startsOffset, format };
}

/**
 * Walks every chain of the image. `mem` reads and writes 64-bit values at absolute addresses of the mapped image (base = the image's mach_header address).
 * Reports rebase(address, targetOffset, high8) — targetOffset is relative to the image's preferred base for DYLD_CHAINED_PTR_64 (a vmaddr minus the
 * unslid base) and relative to the mach_header for DYLD_CHAINED_PTR_64_OFFSET — and bind(address, importIndex, addend).
 */
export function walkChains(m, mem, base, unslidBase, { rebase, bind }, { startsOffset: givenStartsOffset } = {}) {
  const [off] = m.chainedFixups, b = m.bytes, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const startsOffset = givenStartsOffset ?? chainedImports(m).startsOffset, starts = off + startsOffset, segCount = dv.getUint32(starts, true), formats = new Set();
  const fast = !mem.watched && !mem.shared && mem.u8;
  const u32 = fast ? (mem._u32 && mem._u32.buffer === mem.u8.buffer && mem._u32.byteLength === mem.u8.byteLength ? mem._u32 : (mem._u32 = new Uint32Array(mem.u8.buffer, mem.u8.byteOffset, mem.u8.byteLength >>> 2))) : null;
  const memBase = mem.base, memSize = mem.size;
  for (let s = 0; s < segCount; s++) {
    const infoOffset = dv.getUint32(starts + 4 + 4 * s, true); if (!infoOffset) continue;
    const si = starts + infoOffset, pageSize = dv.getUint16(si + 4, true), pointerFormat = dv.getUint16(si + 6, true), segmentOffset = Number(dv.getBigUint64(si + 8, true)), pageCount = dv.getUint16(si + 20, true);
    formats.add(pointerFormat);
    if (!isSupportedPointerFormat(pointerFormat)) throw new APKError(`${m.path}: segment ${m.segments[s]?.name ?? s} uses chained pointer format ${CHAINED_PTR[pointerFormat] ?? pointerFormat}, which the loader does not apply`, { kind: 'macho-fixups', format: CHAINED_PTR[pointerFormat] ?? pointerFormat });
    const arm64eFmt = isArm64ePointerFormat(pointerFormat);
    for (let p = 0; p < pageCount; p++) {
      const start = dv.getUint16(si + 22 + 2 * p, true); if (start === 0xffff) continue;
      let at = base + segmentOffset + p * pageSize + start;
      for (;;) {   // 32-bit halves (no BigInt per pointer)
        let lo, hi;
        if (u32 && (at & 3) === 0) {
          const offAt = at - memBase; if (offAt < 4096 || offAt + 8 > memSize) mem.fault(at, 8, 'read');
          const idx = offAt >>> 2; lo = u32[idx]; hi = u32[idx + 1];
        } else { lo = mem.readU32(at); hi = mem.readU32(at + 4); }
        if (arm64eFmt) {
          const d = decodeArm64eChainedPtr(pointerFormat, lo, hi);
          if (d.isBind) bind(at, d.index, d.addend);
          else rebase(at, d.vmaddr ? d.target - unslidBase : d.target, d.high8);
          if (!d.next) break;
          at += d.next * d.stride;
        } else {
          const next = (hi >>> 19) & 0xfff;
          if (hi >>> 31) bind(at, lo & 0xffffff, lo >> 24);
          else { const target = lo + (hi & 0xf) * 4294967296, high8 = (hi >>> 4) & 0xff; rebase(at, pointerFormat === 2 ? target - unslidBase : target, high8); }
          if (!next) break;
          at += next * 4;
        }
      }
    }
  }
  return [...formats].map(f => CHAINED_PTR[f]);
}

/**
 * Inlined fast chained-fixups applier for Dyld.applyFixups: zero per-pointer JS closures, 32-bit integer carry for rebase arithmetic,
 * and direct Uint32Array read/write when memory is unguarded. Returns { formats, rebases, binds }.
 */
export function applyChainedFixups(m, mem, base, unslidBase, imports, resolved, resolveImport, { startsOffset: givenStartsOffset, onZero, onUnresolved, unresolvedBase, staticResolved = null } = {}) {
  const [off] = m.chainedFixups, b = m.bytes, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const startsOffset = givenStartsOffset ?? chainedImports(m).startsOffset, starts = off + startsOffset, segCount = dv.getUint32(starts, true), formats = new Set();
  const fast = !mem.watched && !mem.watchedPages?.length && !mem.shared && mem.u8;
  const u32 = fast ? (mem._u32 && mem._u32.buffer === mem.u8.buffer && mem._u32.byteLength === mem.u8.byteLength ? mem._u32 : (mem._u32 = new Uint32Array(mem.u8.buffer, mem.u8.byteOffset, mem.u8.byteLength >>> 2))) : null;
  const dc = mem.decodeCache;
  const memBase = mem.base, memSize = mem.size;
  const slide = base - unslidBase;
  const baseLo = base >>> 0, baseHi = Math.floor(base / 4294967296);
  const slideLo = slide >>> 0, slideHi = Math.floor(slide / 4294967296);
  const minIdx = 1024, maxIdx = memSize >>> 2;
  let rebases = 0, binds = 0;
  for (let s = 0; s < segCount; s++) {
    const infoOffset = dv.getUint32(starts + 4 + 4 * s, true); if (!infoOffset) continue;
    const si = starts + infoOffset, pageSize = dv.getUint16(si + 4, true), pointerFormat = dv.getUint16(si + 6, true), segmentOffset = Number(dv.getBigUint64(si + 8, true)), pageCount = dv.getUint16(si + 20, true);
    formats.add(pointerFormat);
    if (!isSupportedPointerFormat(pointerFormat)) throw new APKError(`${m.path}: segment ${m.segments[s]?.name ?? s} uses chained pointer format ${CHAINED_PTR[pointerFormat] ?? pointerFormat}, which the loader does not apply`, { kind: 'macho-fixups', format: CHAINED_PTR[pointerFormat] ?? pointerFormat });
    const arm64eFmt = isArm64ePointerFormat(pointerFormat);
    const addLo = pointerFormat === 2 ? slideLo : baseLo, addHi = pointerFormat === 2 ? slideHi : baseHi;
    const seg = m.segments[s];
    const segBaseAt = base + segmentOffset;
    if (u32 && dc !== undefined) {
      const segOff = seg ? seg.vmaddr + slide - memBase : segBaseAt - memBase;
      const segLen = seg ? seg.vmsize : pageCount * pageSize;
      if (segOff < dc.high && segOff + segLen > dc.low) dc.writtenAt(segOff, segLen);
    }
    if (arm64eFmt) {
      for (let p = 0; p < pageCount; p++) {
        const start = dv.getUint16(si + 22 + 2 * p, true); if (start === 0xffff) continue;
        let at = segBaseAt + p * pageSize + start;
        for (;;) {
          let lo, hi, idx = -1;
          if (u32 && (at & 3) === 0) {
            const offAt = at - memBase; if (offAt < 4096 || offAt + 8 > memSize) mem.fault(at, 8, 'read');
            idx = offAt >>> 2; lo = u32[idx]; hi = u32[idx + 1];
          } else { lo = mem.readU32(at); hi = mem.readU32(at + 4); }
          const d = decodeArm64eChainedPtr(pointerFormat, lo, hi);
          if (d.isBind) {
            const imp = imports[d.index]; if (!imp) throw new APKError(`${m.path}: chained bind to import ${d.index} of ${imports.length}`, { kind: 'macho-fixups' });
            let target = staticResolved !== null ? staticResolved[d.index] : -1;
            if (target < 0) {
              target = resolved[d.index];
              if (target === null) target = resolved[d.index] = resolveImport(imp.ordinal, imp.name, imp.weak);
            }
            const val = target === 0 && imp.weak ? 0n : BigInt.asUintN(64, BigInt(target) + imp.addend + BigInt(d.addend));
            mem.write64(at, val);
            binds++;
            if (target === 0) onZero?.(at, imp);
            else if (target >= unresolvedBase) onUnresolved?.(at);
          } else {
            const rebased = (d.vmaddr ? d.target + slide : base + d.target);
            const val = BigInt.asUintN(64, BigInt(rebased)) | (BigInt(d.high8) << 56n);
            mem.write64(at, val);
            rebases++;
          }
          if (!d.next) break;
          at += d.next * d.stride;
        }
      }
      continue;
    }
    const segAligned = u32 !== null && ((segBaseAt - memBase) & 3) === 0 && (pageSize & 3) === 0;
    const segBaseIdx = segAligned ? ((segBaseAt - memBase) >>> 2) : -1;
    const pageWords = pageSize >>> 2;
    for (let p = 0; p < pageCount; p++) {
      const start = dv.getUint16(si + 22 + 2 * p, true); if (start === 0xffff) continue;
      if (segAligned && (start & 3) === 0) {
        let idx = segBaseIdx + p * pageWords + (start >>> 2);
        for (;;) {
          if (idx < minIdx || idx + 2 > maxIdx) mem.fault(memBase + idx * 4, 8, 'read');
          const lo = u32[idx], hi = u32[idx + 1];
          const next = (hi >>> 19) & 0xfff;
          if (hi >>> 31) {
            const index = lo & 0xffffff, addend = lo >> 24;
            const imp = imports[index]; if (!imp) throw new APKError(`${m.path}: chained bind to import ${index} of ${imports.length}`, { kind: 'macho-fixups' });
            let target = staticResolved !== null ? staticResolved[index] : -1;
            if (target < 0) {
              target = resolved[index];
              if (target === null) target = resolved[index] = resolveImport(imp.ordinal, imp.name, imp.weak);
            }
            if (addend === 0 && imp.addend === 0n && typeof target === 'number' && target >= 0) {
              const v = target === 0 && imp.weak ? 0 : target;
              u32[idx] = v >>> 0; u32[idx + 1] = Math.floor(v / 4294967296);
            } else {
              mem.write64(memBase + idx * 4, target === 0 && imp.weak ? 0n : BigInt.asUintN(64, BigInt(target) + imp.addend + BigInt(addend)));
            }
            binds++;
            if (target === 0) onZero?.(memBase + idx * 4, imp);
            else if (target >= unresolvedBase) onUnresolved?.(memBase + idx * 4);
          } else {
            const sumLo = addLo + lo;
            u32[idx] = sumLo >>> 0;
            u32[idx + 1] = (addHi + (hi & 0xf) + (sumLo >= 4294967296 ? 1 : 0) + (((hi >>> 4) & 0xff) << 24)) >>> 0;
            rebases++;
          }
          if (!next) break;
          idx += next;
        }
        continue;
      }
      let at = segBaseAt + p * pageSize + start;
      for (;;) {
        let lo, hi, idx = -1;
        if (u32 && (at & 3) === 0) {
          const offAt = at - memBase; if (offAt < 4096 || offAt + 8 > memSize) mem.fault(at, 8, 'read');
          idx = offAt >>> 2; lo = u32[idx]; hi = u32[idx + 1];
        } else { lo = mem.readU32(at); hi = mem.readU32(at + 4); }
        const next = (hi >>> 19) & 0xfff;
        if (hi >>> 31) {
          const index = lo & 0xffffff, addend = lo >> 24;
          const imp = imports[index]; if (!imp) throw new APKError(`${m.path}: chained bind to import ${index} of ${imports.length}`, { kind: 'macho-fixups' });
          let target = staticResolved !== null ? staticResolved[index] : -1;
          if (target < 0) {
            target = resolved[index];
            if (target === null) target = resolved[index] = resolveImport(imp.ordinal, imp.name, imp.weak);
          }
          if (addend === 0 && imp.addend === 0n && typeof target === 'number' && target >= 0) {
            const v = target === 0 && imp.weak ? 0 : target, wlo = v >>> 0, whi = Math.floor(v / 4294967296);
            if (idx >= 0) { u32[idx] = wlo; u32[idx + 1] = whi; }
            else { mem.writeU32(at, wlo); mem.writeU32(at + 4, whi); }
          } else {
            mem.write64(at, target === 0 && imp.weak ? 0n : BigInt.asUintN(64, BigInt(target) + imp.addend + BigInt(addend)));
          }
          binds++;
          if (target === 0) onZero?.(at, imp);
          else if (target >= unresolvedBase) onUnresolved?.(at);
        } else {
          const sumLo = addLo + lo;
          const wlo = sumLo >>> 0;
          const whi = (addHi + (hi & 0xf) + (sumLo >= 4294967296 ? 1 : 0) + (((hi >>> 4) & 0xff) << 24)) >>> 0;
          if (idx >= 0) { u32[idx] = wlo; u32[idx + 1] = whi; }
          else { mem.writeU32(at, wlo); mem.writeU32(at + 4, whi); }
          rebases++;
        }
        if (!next) break;
        at += next * 4;
      }
    }
  }
  return { formats: [...formats].map(f => CHAINED_PTR[f]), rebases, binds };
}

/**
 * Offline pre-linker for canonical system images (warmSystem): applies all chained rebases and static system-to-system
 * binds directly onto copied segment buffers, collecting dynamic binds (HLE, weak, flat, interposed) into a compact list.
 */
export function prelinkChainedFixups(m, base, unslidBase, imports, startsOffset, resolveStatic) {
  const [off] = m.chainedFixups, b = m.bytes, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const starts = off + startsOffset, segCount = dv.getUint32(starts, true), formats = new Set();
  const slide = base - unslidBase;
  const baseLo = base >>> 0, baseHi = Math.floor(base / 4294967296);
  const slideLo = slide >>> 0, slideHi = Math.floor(slide / 4294967296);
  const resolved = new Array(imports.length).fill(undefined);
  const segs = [], dynamicBinds = [];
  let rebases = 0, binds = 0;
  for (let s = 0; s < segCount; s++) {
    const infoOffset = dv.getUint32(starts + 4 + 4 * s, true); if (!infoOffset) continue;
    const seg = m.segments[s];
    if (!seg || seg.name === '__TEXT' || seg.name === '__LINKEDIT' || seg.filesize <= 0 || seg.fileoff + seg.filesize > b.length) return null;
    const si = starts + infoOffset, pageSize = dv.getUint16(si + 4, true), pointerFormat = dv.getUint16(si + 6, true), segmentOffset = Number(dv.getBigUint64(si + 8, true)), pageCount = dv.getUint16(si + 20, true);
    if (pointerFormat !== 2 && pointerFormat !== 6) return null;
    formats.add(pointerFormat);
    const segBaseOff = seg.vmaddr - unslidBase;
    const segBytes = b.slice(seg.fileoff, seg.fileoff + seg.filesize);
    const segU32 = new Uint32Array(segBytes.buffer, segBytes.byteOffset, segBytes.byteLength >>> 2);
    const segDv = new DataView(segBytes.buffer, segBytes.byteOffset, segBytes.byteLength);
    const addLo = pointerFormat === 2 ? slideLo : baseLo, addHi = pointerFormat === 2 ? slideHi : baseHi;
    for (let p = 0; p < pageCount; p++) {
      const start = dv.getUint16(si + 22 + 2 * p, true); if (start === 0xffff) continue;
      let rel = segmentOffset - segBaseOff + p * pageSize + start;
      for (;;) {
        if (rel < 0 || rel + 8 > segBytes.length) return null;
        let lo, hi, idx = -1;
        if ((rel & 3) === 0) { idx = rel >>> 2; lo = segU32[idx]; hi = segU32[idx + 1]; }
        else { lo = segDv.getUint32(rel, true); hi = segDv.getUint32(rel + 4, true); }
        const next = (hi >>> 19) & 0xfff;
        if (hi >>> 31) {
          const index = lo & 0xffffff, addend = lo >> 24;
          const imp = imports[index]; if (!imp) return null;
          let target = resolved[index];
          if (target === undefined) target = resolved[index] = resolveStatic(imp.ordinal, imp.name, imp.weak);
          if (target === null) {
            dynamicBinds.push(base + segBaseOff + rel, index, addend);
          } else if (addend === 0 && imp.addend === 0n && typeof target === 'number' && target >= 0) {
            const wlo = target >>> 0, whi = Math.floor(target / 4294967296);
            if (idx >= 0) { segU32[idx] = wlo; segU32[idx + 1] = whi; }
            else { segDv.setUint32(rel, wlo, true); segDv.setUint32(rel + 4, whi, true); }
          } else {
            const v = BigInt.asUintN(64, BigInt(target) + imp.addend + BigInt(addend));
            segDv.setBigUint64(rel, v, true);
          }
          binds++;
        } else {
          const sumLo = addLo + lo;
          const wlo = sumLo >>> 0;
          const whi = (addHi + (hi & 0xf) + (sumLo >= 4294967296 ? 1 : 0) + (((hi >>> 4) & 0xff) << 24)) >>> 0;
          if (idx >= 0) { segU32[idx] = wlo; segU32[idx + 1] = whi; }
          else { segDv.setUint32(rel, wlo, true); segDv.setUint32(rel + 4, whi, true); }
          rebases++;
        }
        if (!next) break;
        rel += next * 4;
      }
    }
    segs.push({ vmaddrOff: segBaseOff, bytes: segBytes });
  }
  return { segs, dynamicBinds, formats: [...formats].map(f => CHAINED_PTR[f]), rebases, binds };
}

/** The rebase opcodes: callback(segmentIndex, segmentOffset) for each pointer to slide. */
export function walkRebaseOpcodes(m, start, size, callback) {
  const b = m.bytes, end = start + size; let p = start, type = 0, seg = 0, offset = 0, n;
  const step = () => { if (type !== 1) throw new APKError(`${m.path}: rebase type ${type} (only REBASE_TYPE_POINTER is valid on arm64)`, { kind: 'macho-fixups' }); callback(seg, offset); };
  while (p < end) {
    const byte = b[p++], op = byte & 0xf0, imm = byte & 0x0f;
    switch (op) {
      case 0x00: return;
      case 0x10: type = imm; break;
      case 0x20: seg = imm; [offset, p] = uleb(b, p); break;
      case 0x30: [offset, p] = addAddr(offset, b, p); break;
      case 0x40: offset += imm * 8; break;
      case 0x50: for (let i = 0; i < imm; i++) { step(); offset += 8; } break;
      case 0x60: [n, p] = uleb(b, p); for (let i = 0; i < n; i++) { step(); offset += 8; } break;
      case 0x70: step(); [offset, p] = addAddr(offset + 8, b, p); break;
      case 0x80: { let count, skip; [count, p] = uleb(b, p); [skip, p] = uleb(b, p); for (let i = 0; i < count; i++) { step(); offset += 8 + skip; } break; }
      default: throw new APKError(`${m.path}: unknown rebase opcode 0x${byte.toString(16)}`, { kind: 'macho-fixups' });
    }
  }
}

/** The bind opcodes (bind, weak bind, lazy bind): callback({ seg, offset, ordinal, name, weak, addend, nonWeakDefinition }) for each bind. */
export function walkBindOpcodes(m, start, size, callback, { lazy = false } = {}) {
  const b = m.bytes, end = start + size; let p = start, ordinal = 0, name = '', flags = 0, type = 1, addend = 0n, seg = 0, offset = 0, n;
  const step = () => { if (type !== 1) throw new APKError(`${m.path}: bind type ${type} (only BIND_TYPE_POINTER is valid on arm64)`, { kind: 'macho-fixups' }); callback({ seg, offset, ordinal, name, weak: !!(flags & 1), nonWeakDefinition: !!(flags & 8), addend }); };
  while (p < end) {
    const byte = b[p++], op = byte & 0xf0, imm = byte & 0x0f;
    switch (op) {
      case 0x00: if (!lazy) return; break;   // lazy bind info: each entry ends with DONE
      case 0x10: ordinal = imm; break;
      case 0x20: [ordinal, p] = uleb(b, p); break;
      case 0x30: ordinal = imm ? (imm | 0xf0) - 0x100 : 0; break;
      case 0x40: { flags = imm; let e = p; while (b[e] !== 0) e++; name = cstr(b, p, e); p = e + 1; break; }
      case 0x50: type = imm; break;
      case 0x60: [addend, p] = sleb(b, p); break;
      case 0x70: seg = imm; [offset, p] = uleb(b, p); break;
      case 0x80: [offset, p] = addAddr(offset, b, p); break;
      case 0x90: step(); offset += 8; break;
      case 0xa0: step(); [offset, p] = addAddr(offset + 8, b, p); break;
      case 0xb0: step(); offset += 8 + imm * 8; break;
      case 0xc0: { let count, skip; [count, p] = uleb(b, p); [skip, p] = uleb(b, p); for (let i = 0; i < count; i++) { step(); offset += 8 + skip; } break; }
      case 0xd0: throw new APKError(`${m.path}: BIND_OPCODE_THREADED (arm64e threaded binds) is not supported`, { kind: 'macho-fixups' });
      default: throw new APKError(`${m.path}: unknown bind opcode 0x${byte.toString(16)}`, { kind: 'macho-fixups' });
    }
  }
}
