// Advanced SIMD (NEON) for the ARM64 interpreter (src/arm64/cpu.js): the integer and floating-point vector groups compilers emit for copies, string scans,
// hashing, image and math code. Lanes are read and written as BigInt (integers) or numbers (floats) over the 16-byte registers; each instruction is computed
// lane by lane as the Arm ARM pseudocode defines it. An encoding outside these groups stops the run naming it (Arm64Unsupported), never an approximation.
import { fma, fmaf } from './fma.js';   // FMLA / FMLS round once, as the instructions do
const ONES = Array.from({ length: 129 }, (_, n) => (1n << BigInt(n)) - 1n);   // the lane masks, made once: every vector instruction asks for one
const ones = n => ONES[n] ?? (1n << BigInt(n)) - 1n;
const sx = (v, bits) => BigInt.asIntN(bits, v), ux = (v, bits) => BigInt.asUintN(bits, v);
const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);

// Lanes of 8, 16, 32 and 64 bits are read and written whole through the register file's DataView (little-endian, as the register bytes are laid out) instead of byte by
// byte through BigInt shifts; a 128-bit lane (PMULL's) keeps the byte loop. Same values, same bytes: only the cost of moving them changes.
const logicalWords = new Int32Array(4);   // the result of a vector logical operation before it is written (the destination may be a source)
const neonF64A = new Float64Array(2), neonF64B = new Float64Array(2), neonF64R = new Float64Array(2);
const neonF32A = new Float32Array(4), neonF32B = new Float32Array(4), neonF32R = new Float32Array(4);
const neonU32R = new Uint32Array(4);
const lanesBytewise =(cpu, o, eb, count, out) => { for (let i = 0; i < count; i++) { let v = 0n; for (let b = eb - 1; b >= 0; b--) v = (v << 8n) | BigInt(cpu.vbuf[o + i * eb + b]); out[i] = v; } return out; };
import { tbiAddr } from './cpu.js';
import { threeSameFp16, twoRegMiscFp16, byElementFp16, acrossLanesFp16, scalarPairwiseFp16, shiftFixedFp16 } from './neon-fp16.js';   // the half-precision groups (FEAT_FP16)
import { executeCrypto, inCryptoSpace } from './neon-crypto.js';   // AES, SHA-1, SHA-256, SHA-512, SHA-3 (the Cryptographic Extension)
import { PreciseUnsupported, FpState, FMT, MODE, convert, mulx, minmax, recipEstimate, rsqrtEstimate, recpX, stepFused, recipEstimateInt, rsqrtEstimateInt } from './fp-precise.js';
export function lanes(cpu, reg, esize, count) {
  const out = new Array(count), o = reg * 16, view = cpu.vview, buf = cpu.vbuf;
  switch (esize) {
    case 8: for (let i = 0; i < count; i++) out[i] = BigInt(buf[o + i]); return out;
    case 16: for (let i = 0; i < count; i++) out[i] = BigInt(view.getUint16(o + 2 * i, true)); return out;
    case 32: for (let i = 0; i < count; i++) out[i] = BigInt(view.getUint32(o + 4 * i, true)); return out;
    case 64: for (let i = 0; i < count; i++) out[i] = view.getBigUint64(o + 8 * i, true); return out;
    default: return lanesBytewise(cpu, o, esize / 8, count, out);
  }
}
export function setLanes(cpu, reg, esize, values, totalBytes = 16) {
  const o = reg * 16, eb = esize / 8, view = cpu.vview, buf = cpu.vbuf, count = values.length; buf.fill(0, o, o + 16); void totalBytes;
  switch (esize) {
    case 8: for (let i = 0; i < count; i++) if (values[i] !== undefined) buf[o + i] = Number(BigInt.asUintN(8, values[i])); return;
    case 16: for (let i = 0; i < count; i++) if (values[i] !== undefined) view.setUint16(o + 2 * i, Number(BigInt.asUintN(16, values[i])), true); return;
    case 32: for (let i = 0; i < count; i++) if (values[i] !== undefined) view.setUint32(o + 4 * i, Number(BigInt.asUintN(32, values[i])), true); return;
    case 64: for (let i = 0; i < count; i++) if (values[i] !== undefined) view.setBigUint64(o + 8 * i, BigInt.asUintN(64, values[i]), true); return;
    default: for (let i = 0; i < count; i++) { if (values[i] === undefined) continue; let v = ux(values[i], esize); for (let b = 0; b < eb; b++) { buf[o + i * eb + b] = Number(v & 0xffn); v >>= 8n; } }
  }
}
// the float lane access of the ordinary path: while the precise floating-point mode is armed, an instruction that reaches it is one engine/fp-precise-exec.js
// does not cover, and it stops by name
const notPrecise = cpu => { if (cpu.mem?.fpPrecise === true) throw new PreciseUnsupported(`the Advanced SIMD floating-point instruction 0x${(cpu.neonWord >>> 0).toString(16).padStart(8, '0')}`, cpu.neonAt); };
const flanes = (cpu, reg, esize, count) => { notPrecise(cpu); const out = []; for (let i = 0; i < count; i++) out.push(esize === 64 ? cpu.vview.getFloat64(reg * 16 + 8 * i, true) : cpu.vview.getFloat32(reg * 16 + 4 * i, true)); return out; };
const setFlanes = (cpu, reg, esize, values) => { notPrecise(cpu); const o = reg * 16; cpu.vbuf.fill(0, o, o + 16); values.forEach((v, i) => esize === 64 ? cpu.vview.setFloat64(o + 8 * i, v, true) : cpu.vview.setFloat32(o + 4 * i, v, true)); };
const satS = (v, bits) => { const max = (1n << BigInt(bits - 1)) - 1n, min = -(1n << BigInt(bits - 1)); return v > max ? max : v < min ? min : v; };
const satU = (v, bits) => { const max = ones(bits); return v > max ? max : v < 0n ? 0n : v; };
// the saturating forms below that set FPSR.QC (bit 27, cumulative) when a lane saturates, as Arm's SignedSatQ / UnsignedSatQ do
const QC = 1n << 27n;
const satSQ = (cpu, v, bits) => { const r = satS(v, bits); if (r !== v) cpu.fpsr |= QC; return r; };
const satUQ = (cpu, v, bits) => { const r = satU(v, bits); if (r !== v) cpu.fpsr |= QC; return r; };
const satQ = (cpu, v, bits, unsigned) => unsigned ? satUQ(cpu, v, bits) : ux(satSQ(cpu, v, bits), bits);   // the lane's bits of SatQ(v, bits, unsigned)
/** Arm's shift by register (SSHL / USHL, SQSHL / UQSHL, SRSHL / URSHL, SQRSHL / UQRSHL): the shift is the signed low byte of the second operand's lane, a negative
 *  one shifting right (with `rounding`, 1 << (-shift - 1) added first); the result saturated (FPSR.QC) or truncated to the lane. */
function shiftByRegister(cpu, x, shiftLane, esize, unsigned, rounding, saturating) {
  const sh = Number(sx(shiftLane & 0xffn, 8)), v = unsigned ? x : sx(x, esize);
  let r;
  if (sh >= 0) r = v << BigInt(sh);
  else { const k = BigInt(-sh); r = (rounding ? v + (1n << (k - 1n)) : v) >> k; }
  return saturating ? satQ(cpu, r, esize, unsigned) : ux(r, esize);
}
/** SQDMULH / SQRDMULH: the high half of the doubled product (rounded for SQRDMULH), saturated (only INT_MIN * INT_MIN saturates; FPSR.QC). */
const doublingHigh = (cpu, x, y, esize, rounding) => ux(satSQ(cpu, (2n * sx(x, esize) * sx(y, esize) + (rounding ? 1n << BigInt(esize - 1) : 0n)) >> BigInt(esize), esize), esize);
/** SQRDMLAH / SQRDMLSH (FEAT_RDM): (Vd << esize) plus or minus the doubled product, rounded, its high half saturated (FPSR.QC). */
const doublingAccHigh = (cpu, acc, x, y, esize, sub) => { const p = 2n * sx(x, esize) * sx(y, esize), E = BigInt(esize); return ux(satSQ(cpu, ((sx(acc, esize) << E) + (sub ? -p : p) + (1n << (E - 1n))) >> E, esize), esize); };
/** SQDMULL / SQDMLAL / SQDMLSL: the doubled product saturated to the wide lane, then (for the accumulating forms) added to or subtracted from Vd's wide lane and
 *  saturated again; either saturation sets FPSR.QC. `acc` undefined: SQDMULL. */
const doublingLong = (cpu, x, y, esize, acc, sub) => {
  const wide = 2 * esize, p = satSQ(cpu, 2n * sx(x, esize) * sx(y, esize), wide);
  return acc === undefined ? ux(p, wide) : ux(satSQ(cpu, sub ? sx(acc, wide) - p : sx(acc, wide) + p, wide), wide);
};
const pmul8 = (x, y) => { let r = 0n; for (let k = 0n; k < 8n; k++) if ((x >> k) & 1n) r ^= y << k; return r & 0xffn; };   // PMUL: the low byte of the carry-less product
// the integer three-same opcodes with a scalar form for every size (SQADD, SQSUB, SQSHL, SQRSHL and their U forms) and for 64-bit lanes only (CMGT, CMGE, SSHL,
// SRSHL, ADD / SUB, CMTST / CMEQ and their U forms); SQDMULH / SQRDMULH (10110) have 16- and 32-bit scalar forms. Every other scalar opcode is unallocated.
const SCALAR_ANY_SIZE = new Set([0b00001, 0b00101, 0b01001, 0b01011]), SCALAR_D_ONLY = new Set([0b00110, 0b00111, 0b01000, 0b01010, 0b10000, 0b10001]);
// the vector opcodes for which size 11 (64-bit lanes) is reserved even with Q = 1
const NO_64BIT_LANES = new Set([0b00000, 0b00010, 0b00100, 0b01100, 0b01101, 0b01110, 0b01111, 0b10010, 0b10011, 0b10100, 0b10101, 0b10110]);

/** Executes an Advanced SIMD instruction or returns false when the encoding is not one this module implements. */
export function executeNeon(cpu, word, at) {
  cpu.neonWord = word; cpu.neonAt = at;
  const q = bit(word, 30), u = bit(word, 29), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), bytes = q ? 16 : 8;
  // ---- load/store multiple structures (LD1-4 / ST1-4), post-indexed forms, and single structure (LD1 lane / LD1R)
  if ((word & 0xbf000000) === 0x0c000000 || (word & 0xbf000000) === 0x0d000000) return structures(cpu, word, at);
  if (inCryptoSpace(word)) return executeCrypto(cpu, word);   // the cryptographic groups (and nothing else with bit 31 set): engine/neon-crypto.js
  const top = field(word, 24, 5);   // bits 28:24
  if ((top === 0b01110 || top === 0b11110) && !bit(word, 21) && bit(word, 15) && bit(word, 10)) return threeSameExtra(cpu, word, top === 0b11110);   // SQRDMLAH / SQRDMLSH, SDOT / UDOT / USDOT, SMMLA / UMMLA / USMMLA
  if (top === 0b01110 || top === 0b11110) {
    const scalar = top === 0b11110;
    if (bit(word, 21) && bit(word, 10)) return threeSame(cpu, word, scalar);
    if (bit(word, 21) && field(word, 10, 2) === 0b00) return threeDifferent(cpu, word, scalar);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b0000) return twoRegMisc(cpu, word, scalar);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && !u && !bit(word, 22) && (field(word, 12, 5) === 0b01100 || field(word, 12, 5) === 0b01111)) return scalar ? scalarPairwiseFp16(cpu, word) : acrossLanesFp16(cpu, word);   // (FP16)
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && scalar && !u && !bit(word, 22) && field(word, 12, 5) === 0b01101) return scalarPairwiseFp16(cpu, word);   // FADDP (scalar, FP16)
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && !scalar) return acrossLanes(cpu, word);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && scalar) return scalarPairwise(cpu, word);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1100) return twoRegMiscFp16(cpu, word, scalar);   // two-register miscellaneous (FP16)
    if (!bit(word, 21) && bit(word, 22) && bit(word, 10) && field(word, 14, 2) === 0) return threeSameFp16(cpu, word, scalar);   // three same (FP16)
    // the copy group (DUP, INS, SMOV, UMOV) has bits 23:21 = 000; with bit 22 set the same bits are the half-precision three-same group (FMAXNM, FMULX ...)
    const copyGroup = field(word, 21, 3) === 0;
    if (copyGroup && bit(word, 10) && field(word, 11, 4) === 0b0000 && u === 0 && field(word, 15, 1) === 0) return copy(cpu, word, scalar);
    if (!bit(word, 21) && !bit(word, 10) && bit(word, 11) === 0 && field(word, 22, 2) === 0 && !scalar && !u && field(word, 15, 1) === 0 && false) return false;
    if (!bit(word, 21) && field(word, 10, 2) === 0b10 && !scalar && !u) return permute(cpu, word);
    if (top === 0b01110 && !bit(word, 21) && !bit(word, 10) && u && !scalar && field(word, 22, 2) === 0) { // EXT
      const index = field(word, 11, 4), a = cpu.vbuf.slice(rn * 16, rn * 16 + bytes), b = cpu.vbuf.slice(rm * 16, rm * 16 + bytes), cat = new Uint8Array([...a, ...b]);
      const o = rd * 16; cpu.vbuf.fill(0, o, o + 16); cpu.vbuf.set(cat.subarray(index, index + bytes), o); return true;
    }
    if (!bit(word, 21) && !bit(word, 10) && !u && !scalar && field(word, 22, 2) === 0 && field(word, 10, 2) === 0) return table(cpu, word);
    if (copyGroup && bit(word, 10) && !scalar && field(word, 11, 4) === 0b0011 && !u) return insGeneral(cpu, word);
    if (top === 0b01110 && copyGroup && bit(word, 10) && u && bit(word, 30)) return insElement(cpu, word);   // INS (element): op=1, Q=1
  }
  if ((top === 0b01111 || top === 0b11111) && bit(word, 10) && (field(word, 19, 4) >> 1) === 1 && (field(word, 11, 5) === 0b11100 || field(word, 11, 5) === 0b11111)) return shiftFixedFp16(cpu, word, top === 0b11111);   // fixed-point conversions (FP16)
  if ((top === 0b01111 || top === 0b11111) && !bit(word, 10) && field(word, 22, 2) === 0 && [0b0001, 0b0101, 0b1001].includes(field(word, 12, 4)) && (!u || field(word, 12, 4) === 0b1001)) return byElementFp16(cpu, word, top === 0b11111);   // by element (FP16)
  if ((top === 0b01111 || top === 0b11111) && bit(word, 10) && field(word, 19, 4) !== 0) return shiftImmediate(cpu, word, top === 0b11111);
  if ((top === 0b01111 || top === 0b11111) && !bit(word, 10)) return byElement(cpu, word, top === 0b11111);
  void rd; void at;
  return false;
}

function threeSame(cpu, word, scalar) {
  const q = bit(word, 30) || scalar, u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 11, 5), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  if (opcode >= 0b11000) {   // floating point three same
    const esize = size & 1 ? 64 : 32, count = scalar ? 1 : (q ? 128 : 64) / esize, hi = size >> 1;
    const code = (u << 6) | (hi << 5) | opcode;
    // Fast zero-allocation paths for the hot arithmetic, FMA, FADDP and compare forms (no BigInt/array/object allocations).
    if (code === 0b0011010 || code === 0b0111010 || code === 0b1011011 || code === 0b1011111 || code === 0b1111010 ||
        code === 0b0011001 || code === 0b0111001 || code === 0b1011010 ||
        code === 0b0011100 || code === 0b1011100 || code === 0b1111100 || code === 0b1011101 || code === 0b1111101) {
      notPrecise(cpu);
      const view = cpu.vview, oN = rn * 16, oM = rm * 16, oD = rd * 16;
      const w = cpu.vwords ??= new Uint32Array(cpu.vbuf.buffer, cpu.vbuf.byteOffset, cpu.vbuf.length >> 2), d0 = rd * 4;
      if (esize === 64) {
        for (let i = 0; i < count; i++) { neonF64A[i] = view.getFloat64(oN + (i << 3), true); neonF64B[i] = view.getFloat64(oM + (i << 3), true); }
        if (code === 0b0011100 || code === 0b1011100 || code === 0b1111100 || code === 0b1011101 || code === 0b1111101) {
          for (let i = 0; i < count; i++) {
            const x = neonF64A[i], y = neonF64B[i];
            const ok = code === 0b0011100 ? x === y : code === 0b1011100 ? x >= y : code === 0b1111100 ? x > y : code === 0b1011101 ? Math.abs(x) >= Math.abs(y) : Math.abs(x) > Math.abs(y);
            const v = ok ? 0xffffffff : 0; neonU32R[i * 2] = v; neonU32R[i * 2 + 1] = v;
          }
          w[d0] = neonU32R[0]; w[d0 + 1] = neonU32R[1];
          if (count === 2) { w[d0 + 2] = neonU32R[2]; w[d0 + 3] = neonU32R[3]; } else { w[d0 + 2] = 0; w[d0 + 3] = 0; }
          return true;
        }
        if (code === 0b0011001 || code === 0b0111001) {
          for (let i = 0; i < count; i++) { const acc = view.getFloat64(oD + (i << 3), true); neonF64R[i] = fma(code === 0b0011001 ? neonF64A[i] : -neonF64A[i], neonF64B[i], acc); }
        } else if (code === 0b1011010) {
          if (count === 1) neonF64R[0] = neonF64A[0] + neonF64B[0];
          else { neonF64R[0] = neonF64A[0] + neonF64A[1]; neonF64R[1] = neonF64B[0] + neonF64B[1]; }
        } else {
          for (let i = 0; i < count; i++) {
            const x = neonF64A[i], y = neonF64B[i];
            neonF64R[i] = code === 0b0011010 ? x + y : code === 0b0111010 ? x - y : code === 0b1011011 ? x * y : code === 0b1011111 ? x / y : Math.abs(x - y);
          }
        }
        view.setFloat64(oD, neonF64R[0], true);
        if (count === 2) view.setFloat64(oD + 8, neonF64R[1], true); else { w[d0 + 2] = 0; w[d0 + 3] = 0; }
        return true;
      }
      for (let i = 0; i < count; i++) { neonF32A[i] = view.getFloat32(oN + (i << 2), true); neonF32B[i] = view.getFloat32(oM + (i << 2), true); }
      if (code === 0b0011100 || code === 0b1011100 || code === 0b1111100 || code === 0b1011101 || code === 0b1111101) {
        for (let i = 0; i < count; i++) {
          const x = neonF32A[i], y = neonF32B[i];
          const ok = code === 0b0011100 ? x === y : code === 0b1011100 ? x >= y : code === 0b1111100 ? x > y : code === 0b1011101 ? Math.abs(x) >= Math.abs(y) : Math.abs(x) > Math.abs(y);
          neonU32R[i] = ok ? 0xffffffff : 0;
        }
        for (let i = 0; i < count; i++) w[d0 + i] = neonU32R[i];
        for (let i = count; i < 4; i++) w[d0 + i] = 0;
        return true;
      }
      if (code === 0b0011001 || code === 0b0111001) {
        for (let i = 0; i < count; i++) { const acc = view.getFloat32(oD + (i << 2), true); neonF32R[i] = fmaf(code === 0b0011001 ? neonF32A[i] : -neonF32A[i], neonF32B[i], acc); }
      } else if (code === 0b1011010) {
        if (count === 1) neonF32R[0] = Math.fround(neonF32A[0] + neonF32B[0]);
        else if (count === 2) { neonF32R[0] = Math.fround(neonF32A[0] + neonF32A[1]); neonF32R[1] = Math.fround(neonF32B[0] + neonF32B[1]); }
        else { neonF32R[0] = Math.fround(neonF32A[0] + neonF32A[1]); neonF32R[1] = Math.fround(neonF32A[2] + neonF32A[3]); neonF32R[2] = Math.fround(neonF32B[0] + neonF32B[1]); neonF32R[3] = Math.fround(neonF32B[2] + neonF32B[3]); }
      } else {
        for (let i = 0; i < count; i++) {
          const x = neonF32A[i], y = neonF32B[i];
          neonF32R[i] = Math.fround(code === 0b0011010 ? x + y : code === 0b0111010 ? x - y : code === 0b1011011 ? x * y : code === 0b1011111 ? x / y : Math.abs(x - y));
        }
      }
      for (let i = 0; i < count; i++) view.setFloat32(oD + (i << 2), neonF32R[i], true);
      for (let i = count; i < 4; i++) w[d0 + i] = 0;
      return true;
    }
    const key = `${u}${hi}${opcode.toString(2)}`;
    // FMAX / FMIN / FMAXNM / FMINNM and the pairwise FMAXP / FMINP / FMAXNMP / FMINNMP (vector): Arm's FPMax / FPMin / FPMaxNum / FPMinNum on the lanes' bits
    // (engine/fp-precise.js), so a NaN operand gives its own quieted payload, as the hardware does
    const mm = { '0011110': [true, false, false], '0111110': [false, false, false], '0011000': [true, true, false], '0111000': [false, true, false],
      '1011110': [true, false, true], '1111110': [false, false, true], '1011000': [true, true, true], '1111000': [false, true, true] }[key];
    if (mm) {
      if (esize === 64 && !q) return false;   // .1D: reserved
      if (scalar) return false;   // no scalar form in this group
      const [isMax, nm, pairwise] = mm, st = new FpState(cpu.fpcr), F = esize === 64 ? FMT.d : FMT.s, x = lanes(cpu, rn, esize, count), y = lanes(cpu, rm, esize, count);
      if (!pairwise) { setLanes(cpu, rd, esize, x.map((v, i) => minmax(v, y[i], F, st, isMax, nm))); return true; }
      const pairs = [...x, ...y]; setLanes(cpu, rd, esize, Array.from({ length: count }, (_, i) => minmax(pairs[2 * i], pairs[2 * i + 1], F, st, isMax, nm))); return true;
    }
    if (key === '0011011') {   // FMULX: FMUL, but infinity times zero is 2.0 with the product's sign (engine/fp-precise.js, on the lanes' bits)
      if (esize === 64 && !q) return false;
      notPrecise(cpu);
      const st = new FpState(cpu.fpcr), F = esize === 64 ? FMT.d : FMT.s, x = lanes(cpu, rn, esize, count), y = lanes(cpu, rm, esize, count);
      setLanes(cpu, rd, esize, x.map((v, i) => mulx(v, y[i], F, st))); return true;
    }
    if (key === '0011111' || key === '0111111') {   // FRECPS / FRSQRTS: Arm's fused steps on the lanes' bits (engine/fp-precise.js), the NaN of the negated first operand kept
      if (esize === 64 && !q) return false;
      notPrecise(cpu);
      const st = new FpState(cpu.fpcr), F = esize === 64 ? FMT.d : FMT.s, x = lanes(cpu, rn, esize, count), y = lanes(cpu, rm, esize, count);
      setLanes(cpu, rd, esize, x.map((v, i) => stepFused(v, y[i], F, st, key === '0111111'))); return true;
    }
    return false;
  }
  if (scalar) { if (!SCALAR_ANY_SIZE.has(opcode) && !(SCALAR_D_ONLY.has(opcode) && size === 3) && !(opcode === 0b10110 && (size === 1 || size === 2))) return false; }
  else if (opcode !== 0b00011 && ((size === 3 && (!q || NO_64BIT_LANES.has(opcode))) || (opcode === 0b10110 && size === 0) || (opcode === 0b10011 && u && size !== 0) || (opcode === 0b10111 && u))) return false;   // reserved sizes; ADDP has no U form
  if (opcode === 0b00011) {   // logical: AND BIC ORR ORN EOR BSL BIT BIF, bitwise over the register's 32-bit words (no lanes: the operation is the same on every bit)
    const w = cpu.vwords ??= new Uint32Array(cpu.vbuf.buffer, cpu.vbuf.byteOffset, cpu.vbuf.length >> 2), n = q ? 4 : 2, a0 = rn * 4, b0 = rm * 4, d0 = rd * 4, op = u * 4 + size;
    const r = logicalWords; for (let i = 0; i < n; i++) {
      const x = w[a0 + i], y = w[b0 + i], d = w[d0 + i];
      r[i] = op === 0 ? x & y : op === 1 ? x & ~y : op === 2 ? x | y : op === 3 ? x | ~y : op === 4 ? x ^ y : op === 5 ? (x & d) | (y & ~d) : op === 6 ? (d & ~y) | (x & y) : (d & y) | (x & ~y);
    }
    for (let i = 0; i < n; i++) w[d0 + i] = r[i]; if (!q) { w[d0 + 2] = 0; w[d0 + 3] = 0; }   // a 64-bit operation zeroes the upper half
    return true;
  }
  const esize = 8 << size, count = scalar ? 1 : (q ? 128 : 64) / esize;
  if (esize === 32 && (opcode === 16 || opcode === 19 || opcode === 17 || opcode === 6 || opcode === 7 || opcode === 12 || opcode === 13)) {
    const w = cpu.vwords ??= new Uint32Array(cpu.vbuf.buffer, cpu.vbuf.byteOffset, cpu.vbuf.length >> 2), a0 = rn * 4, b0 = rm * 4, d0 = rd * 4;
    for (let i = 0; i < count; i++) {
      const x = w[a0 + i], y = w[b0 + i];
      let v;
      if (opcode === 16) v = u ? (x - y) >>> 0 : (x + y) >>> 0;
      else if (opcode === 19) v = Math.imul(x, y) >>> 0;
      else if (opcode === 17) v = (u ? x === y : (x & y) !== 0) ? 0xffffffff : 0;
      else if (opcode === 6) v = (u ? x > y : (x | 0) > (y | 0)) ? 0xffffffff : 0;
      else if (opcode === 7) v = (u ? x >= y : (x | 0) >= (y | 0)) ? 0xffffffff : 0;
      else if (opcode === 12) v = (u ? x > y : (x | 0) > (y | 0)) ? x : y;
      else v = (u ? x < y : (x | 0) < (y | 0)) ? x : y;
      neonU32R[i] = v;
    }
    for (let i = 0; i < count; i++) w[d0 + i] = neonU32R[i];
    for (let i = count; i < 4; i++) w[d0 + i] = 0;
    return true;
  }
  const a = lanes(cpu, rn, esize, count), b = lanes(cpu, rm, esize, count), mask = ones(esize), total = q ? 16 : 8;
  const S = v => sx(v, esize), U = v => v, d = lanes(cpu, rd, esize, count);
  let out;
  switch (`${u}${opcode}`) {
    case '016': out = a.map((x, i) => (x + b[i]) & mask); break;                       // ADD
    case '116': out = a.map((x, i) => (x - b[i]) & mask); break;                       // SUB
    case '06': out = a.map((x, i) => S(x) > S(b[i]) ? mask : 0n); break;              // CMGT
    case '16': out = a.map((x, i) => U(x) > U(b[i]) ? mask : 0n); break;              // CMHI
    case '07': out = a.map((x, i) => S(x) >= S(b[i]) ? mask : 0n); break;             // CMGE
    case '17': out = a.map((x, i) => U(x) >= U(b[i]) ? mask : 0n); break;             // CMHS
    case '117': out = a.map((x, i) => x === b[i] ? mask : 0n); break;                 // CMEQ
    case '017': out = a.map((x, i) => (x & b[i]) ? mask : 0n); break;                 // CMTST
    case '019': out = a.map((x, i) => (x * b[i]) & mask); break;                       // MUL
    case '018': out = a.map((x, i) => (d[i] + x * b[i]) & mask); break;               // MLA
    case '118': out = a.map((x, i) => (d[i] - x * b[i]) & mask); break;               // MLS
    case '012': out = a.map((x, i) => S(x) > S(b[i]) ? x : b[i]); break;              // SMAX
    case '112': out = a.map((x, i) => x > b[i] ? x : b[i]); break;                    // UMAX
    case '013': out = a.map((x, i) => S(x) < S(b[i]) ? x : b[i]); break;              // SMIN
    case '113': out = a.map((x, i) => x < b[i] ? x : b[i]); break;                    // UMIN
    case '023': { const pairs = [...a, ...b]; out = Array.from({ length: count }, (_, i) => (pairs[2 * i] + pairs[2 * i + 1]) & mask); break; }   // ADDP
    case '020': { const pairs = [...a, ...b]; out = Array.from({ length: count }, (_, i) => S(pairs[2 * i]) > S(pairs[2 * i + 1]) ? pairs[2 * i] : pairs[2 * i + 1]); break; }   // SMAXP
    case '120': { const pairs = [...a, ...b]; out = Array.from({ length: count }, (_, i) => pairs[2 * i] > pairs[2 * i + 1] ? pairs[2 * i] : pairs[2 * i + 1]); break; }   // UMAXP
    case '021': { const pairs = [...a, ...b]; out = Array.from({ length: count }, (_, i) => S(pairs[2 * i]) < S(pairs[2 * i + 1]) ? pairs[2 * i] : pairs[2 * i + 1]); break; }   // SMINP
    case '121': { const pairs = [...a, ...b]; out = Array.from({ length: count }, (_, i) => pairs[2 * i] < pairs[2 * i + 1] ? pairs[2 * i] : pairs[2 * i + 1]); break; }   // UMINP
    case '01': out = a.map((x, i) => ux(satSQ(cpu, S(x) + S(b[i]), esize), esize)); break;  // SQADD (a saturated lane sets FPSR.QC, as in the four below)
    case '11': out = a.map((x, i) => satUQ(cpu, x + b[i], esize)); break;                    // UQADD
    case '05': out = a.map((x, i) => ux(satSQ(cpu, S(x) - S(b[i]), esize), esize)); break;  // SQSUB
    case '15': out = a.map((x, i) => satUQ(cpu, x - b[i], esize)); break;                    // UQSUB
    case '04': out = a.map((x, i) => ux((S(x) - S(b[i])) >> 1n, esize)); break;             // SHSUB
    case '14': out = a.map((x, i) => ux((x - b[i]) >> 1n, esize)); break;                    // UHSUB
    case '015': out = a.map((x, i) => { const v = S(x) - S(b[i]); return (d[i] + (v < 0n ? -v : v)) & mask; }); break;   // SABA
    case '115': out = a.map((x, i) => (d[i] + (x > b[i] ? x - b[i] : b[i] - x)) & mask); break;                        // UABA
    case '119': out = a.map((x, i) => pmul8(x, b[i])); break;                                // PMUL (8-bit lanes)
    case '022': case '122': out = a.map((x, i) => doublingHigh(cpu, x, b[i], esize, u === 1)); break;   // SQDMULH / SQRDMULH
    case '02': out = a.map((x, i) => ux((S(x) + S(b[i]) + 1n) >> 1n, esize)); break;  // SRHADD
    case '12': out = a.map((x, i) => (x + b[i] + 1n) >> 1n); break;                    // URHADD
    case '00': out = a.map((x, i) => ux((S(x) + S(b[i])) >> 1n, esize)); break;       // SHADD
    case '10': out = a.map((x, i) => (x + b[i]) >> 1n); break;                         // UHADD
    case '014': out = a.map((x, i) => { const v = S(x) - S(b[i]); return ux(v < 0n ? -v : v, esize); }); break;   // SABD
    case '114': out = a.map((x, i) => x > b[i] ? x - b[i] : b[i] - x); break;          // UABD
    // SSHL / USHL, SQSHL / UQSHL, SRSHL / URSHL, SQRSHL / UQRSHL (opcode 010 R S: R rounds, S saturates)
    case '08': case '18': case '09': case '19': case '010': case '110': case '011': case '111': out = a.map((x, i) => shiftByRegister(cpu, x, b[i], esize, u === 1, (opcode & 2) !== 0, (opcode & 1) !== 0)); break;
    default: return false;
  }
  setLanes(cpu, rd, esize, out, total); return true;
}

/** Advanced SIMD three different (vector), and scalar three different (SQDMLAL, SQDMLSL, SQDMULL: element 0, the result a wide scalar). The "2" forms (Q = 1)
 *  take the upper halves of Vn and Vm; the narrowing high-half forms (ADDHN ...) write the lower half of Vd (the upper cleared) or, with Q = 1, its upper half. */
function threeDifferent(cpu, word, scalar) {
  const q = bit(word, 30) && !scalar, u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 4), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  const doubling = opcode === 0b1001 || opcode === 0b1011 || opcode === 0b1101;   // SQDMLAL / SQDMLSL / SQDMULL: U = 0, 16- and 32-bit elements
  if (opcode === 0b1111 || (scalar && !doubling) || (doubling && (u || size === 0 || size === 3)) || (size === 3 && !(opcode === 0b1110 && !u)) || (opcode === 0b1110 && u)) return false;
  const esize = 8 << size, count = scalar ? 1 : 64 / esize, wide = esize * 2, src = (reg) => { const all = lanes(cpu, reg, esize, 128 / esize); return q ? all.slice(count) : all.slice(0, count); };
  const a = src(rn), b = src(rm), ext = v => u ? v : ux(sx(v, esize), wide), mask = ones(wide), acc = lanes(cpu, rd, wide, count);
  let out;
  if (doubling) { out = a.map((x, i) => doublingLong(cpu, x, b[i], esize, opcode === 0b1101 ? undefined : acc[i], opcode === 0b1011)); setLanes(cpu, rd, wide, out); return true; }
  if (opcode === 0b0100 || opcode === 0b0110) {   // ADDHN / RADDHN / SUBHN / RSUBHN (and 2): the high half of each wide sum or difference, rounded for U = 1
    const wa = lanes(cpu, rn, wide, count), wb = lanes(cpu, rm, wide, count), E = BigInt(esize), r = u ? 1n << (E - 1n) : 0n;
    const high = wa.map((x, i) => (ux((opcode === 0b0100 ? x + wb[i] : x - wb[i]) + r, wide) >> E) & ones(esize));
    setLanes(cpu, rd, esize, q ? [...lanes(cpu, rd, esize, count), ...high] : high); return true;
  }
  switch (opcode) {
    case 0b0000: out = a.map((x, i) => (ext(x) + ext(b[i])) & mask); break;                 // UADDL / SADDL
    case 0b0010: out = a.map((x, i) => (ext(x) - ext(b[i])) & mask); break;                 // USUBL / SSUBL
    case 0b0001: { const wa = lanes(cpu, rn, wide, count); out = b.map((y, i) => (wa[i] + ext(y)) & mask); break; }   // UADDW / SADDW: wide Vn + the extended (low or high) half of Vm
    case 0b0011: { const wa = lanes(cpu, rn, wide, count); out = b.map((y, i) => (wa[i] - ext(y)) & mask); break; }   // USUBW / SSUBW
    case 0b1100: out = a.map((x, i) => ux(u ? x * b[i] : sx(x, esize) * sx(b[i], esize), wide)); break;   // UMULL / SMULL
    case 0b1000: out = a.map((x, i) => (acc[i] + ux(u ? x * b[i] : sx(x, esize) * sx(b[i], esize), wide)) & mask); break;   // UMLAL / SMLAL
    case 0b1010: out = a.map((x, i) => (acc[i] - ux(u ? x * b[i] : sx(x, esize) * sx(b[i], esize), wide)) & mask); break;   // UMLSL / SMLSL
    case 0b0111: out = a.map((x, i) => { const v = u ? (x > b[i] ? x - b[i] : b[i] - x) : (() => { const d = sx(x, esize) - sx(b[i], esize); return d < 0n ? -d : d; })(); return v & mask; }); break;   // UABDL / SABDL
    case 0b0101: out = a.map((x, i) => (acc[i] + (u ? (x > b[i] ? x - b[i] : b[i] - x) : ux((() => { const d = sx(x, esize) - sx(b[i], esize); return d < 0n ? -d : d; })(), wide))) & mask); break;   // UABAL / SABAL
    case 0b1110:
      if (!u && size === 3) {   // PMULL / PMULL2 (64 x 64 -> 128, FEAT_PMULL): the carry-less product of the low (high) doublewords
        const x = a[0], y = b[0]; let r = 0n; for (let k = 0n; k < 64n; k++) if ((x >> k) & 1n) r ^= y << k;
        setLanes(cpu, rd, 128, [r]); return true;
      }
      if (u || size !== 0) return false; out = a.map((x, i) => { let r = 0n; for (let k = 0; k < 8; k++) if ((x >> BigInt(k)) & 1n) r ^= b[i] << BigInt(k); return r; }); break;   // PMULL (8-bit)
    default: return false;
  }
  setLanes(cpu, rd, wide, out); return true;
}

const TWO_REG_FP_KEYS = new Set(['0029', '1029', '0127', '0024', '1025', '1125', '0025', '0124', '0125', '1024', '0026', '1026', '0027', '1027', '0028', '1028', '0126', '1126', '1127', '0115', '1115', '1131', '0113', '0112', '1112', '1113', '0114']);
function twoRegMisc(cpu, word, scalar) {
  const q = bit(word, 30) || scalar, u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5), total = q ? 16 : 8;
  if (opcode === 0b10010 || opcode === 0b10100) return narrow(cpu, word, scalar);   // XTN, SQXTN, UQXTN, SQXTUN (vector, and scalar but XTN)
  if (opcode === 0b00011 || opcode === 0b00111) return saturatingMisc(cpu, word, scalar);   // SUQADD, USQADD, SQABS, SQNEG
  if ((opcode === 0b00010 || opcode === 0b00110) && (scalar || size === 3)) return false;   // SADDLP / UADDLP / SADALP / UADALP: no scalar form, size 11 reserved
  if (scalar && (opcode <= 0b00001 || opcode === 0b00100 || opcode === 0b00101)) return false;   // REV*, CLS / CLZ, CNT / NOT / RBIT: no scalar form
  if (u && opcode === 0b10011 && !scalar && size < 3) {   // SHLL / SHLL2: widen each element of the lower (upper) half and shift it left by the element size
    const esize = 8 << size, half = lanes(cpu, rn, esize, 128 / esize).slice(bit(word, 30) ? 64 / esize : 0, (bit(word, 30) ? 2 : 1) * 64 / esize);
    setLanes(cpu, rd, esize * 2, half.map(v => (v << BigInt(esize)) & ones(esize * 2))); return true;
  }
  // FCVTN / FCVTN2 (narrow: double -> single, single -> half), FCVTXN / FCVTXN2 (double -> single, round to odd), FCVTL / FCVTL2 (widen) -- vector forms
  if (!scalar && (size >> 1) === 0 && ((opcode === 0b10110) || (!u && opcode === 0b10111))) {
    const sz = size & 1, high = bit(word, 30), wide = sz ? 64 : 32, narrow = sz ? 32 : 16, count = 64 / narrow;
    if (opcode === 0b10110) {
      if (u && !sz) return false;   // FCVTXN needs sz = 1
      const values = (sz ? flanes(cpu, rn, 64, 2) : flanes(cpu, rn, 32, 4)).map(x => sz ? (u ? toSingleRoundOdd(x) : f32Bits(x)) : f16Bits(x));
      setLanes(cpu, rd, narrow, high ? [...lanes(cpu, rd, narrow, count), ...values] : values); return true;   // FCVTN2 keeps the lower half, FCVTN clears the upper
    }
    const source = lanes(cpu, rn, narrow, 2 * count).slice(high ? count : 0, high ? 2 * count : count);
    setFlanes(cpu, rd, wide, source.map(bits => sz ? f32FromBits(bits) : f16FromBits(bits))); return true;
  }
  if (scalar && u && opcode === 0b10110 && size === 1) { setLanes(cpu, rd, 32, [convert(lanes(cpu, rn, 64, 1)[0], FMT.d, FMT.s, new FpState(cpu.fpcr), MODE.RO)]); return true; }   // FCVTXN (scalar): round to odd
  // the reciprocal estimates: FRECPE / FRSQRTE (vector and scalar), FRECPX (scalar), URECPE / URSQRTE (vector, 32-bit lanes); Arm's tables, bit for bit
  if ((opcode === 0b11101 && size >= 2) || (opcode === 0b11111 && !u && size >= 2 && scalar) || (opcode === 0b11100 && size === 2 && !scalar)) return reciprocalEstimate(cpu, word, scalar, u, size, opcode, rd, rn);
  // floating point two-register forms
  if (opcode >= 0b01100 && (size & 2 || [0b11000, 0b11001, 0b11101, 0b11011, 0b11010, 0b11100, 0b01111, 0b11111].includes(opcode) || [0b01100, 0b01101, 0b01110].includes(opcode))) {
    const esize = size & 1 ? 64 : 32, count = scalar ? 1 : (bit(word, 30) ? 128 : 64) / esize, key = `${u}${size >> 1}${opcode}`;
    const fr = esize === 32 ? Math.fround : x => x;
    if (TWO_REG_FP_KEYS.has(key)) {   // (an integer form with the same size bits, such as XTN, goes on to the integer set below)
    if (key === '0029' || key === '1029') { const a = lanes(cpu, rn, esize, count); setFlanes(cpu, rd, esize, a.map(v => fr(u ? Number(v) : Number(sx(v, esize))))); return true; }   // SCVTF / UCVTF (vector)
    // FABS / FNEG: the sign bit cleared or flipped, every other bit kept (a NaN too: clang builds copysign from FNEG of an all-ones lane, a NaN pattern)
    if (key === '0115' || key === '1115') { const sign = 1n << BigInt(esize - 1); setLanes(cpu, rd, esize, lanes(cpu, rn, esize, count).map(v => key === '0115' ? v & ~sign : v ^ sign)); return true; }
    const a = flanes(cpu, rn, esize, count);
    // saturated to the lane: the bounds compared as the doubles -2^(e-1) / 2^(e-1) (signed) and 0 / 2^e (unsigned), the largest value written as BigInt (macho adaptation:
    // 2^63 - 1 and 2^64 - 1 are not doubles; as Numbers they rounded up to 2^63 / 2^64, which wrapped to INT64_MIN / 0 for a 64-bit lane that saturated high)
    const toInt = (x, signed, round = Math.trunc) => { const t = round(x); if (isNaN(t)) return 0n; const min = signed ? -(2 ** (esize - 1)) : 0, top = signed ? 2 ** (esize - 1) : 2 ** esize; return t <= min ? ux(BigInt(min), esize) : t >= top ? ones(signed ? esize - 1 : esize) : ux(BigInt(t), esize); };
    switch (key) {
      case '0127': setLanes(cpu, rd, esize, a.map(x => toInt(x, true))); return true;   // FCVTZS
      // FRINT<N|M|P|Z|A|X|I> (round to an integral value) and FCVT<N|M|A|P><S|U> (to an integer with that rounding); X and I use FPCR's mode, round to nearest even by default
      case '0024': case '1025': case '1125': setFlanes(cpu, rd, esize, a.map(x => fr(roundEven(x)))); return true;   // FRINTN / FRINTX / FRINTI
      case '0025': setFlanes(cpu, rd, esize, a.map(x => fr(Math.floor(x)))); return true;   // FRINTM
      case '0124': setFlanes(cpu, rd, esize, a.map(x => fr(Math.ceil(x)))); return true;    // FRINTP
      case '0125': setFlanes(cpu, rd, esize, a.map(x => fr(Math.trunc(x)))); return true;   // FRINTZ
      case '1024': setFlanes(cpu, rd, esize, a.map(x => fr(roundAway(x)))); return true;    // FRINTA
      case '0026': case '1026': setLanes(cpu, rd, esize, a.map(x => toInt(x, !u, roundEven))); return true;   // FCVTNS / FCVTNU
      case '0027': case '1027': setLanes(cpu, rd, esize, a.map(x => toInt(x, !u, Math.floor))); return true;  // FCVTMS / FCVTMU
      case '0028': case '1028': setLanes(cpu, rd, esize, a.map(x => toInt(x, !u, roundAway))); return true;   // FCVTAS / FCVTAU
      case '0126': case '1126': setLanes(cpu, rd, esize, a.map(x => toInt(x, !u, Math.ceil))); return true;   // FCVTPS / FCVTPU
      case '1127': setLanes(cpu, rd, esize, a.map(x => toInt(x, false))); return true;  // FCVTZU
      case '1131': setFlanes(cpu, rd, esize, a.map(x => fr(Math.sqrt(x)))); return true; // FSQRT
      case '0113': setLanes(cpu, rd, esize, a.map(x => x === 0 ? ones(esize) : 0n)); return true;   // FCMEQ #0 (opcode 01101; the key '0126' is FCVTPS)
      case '0112': setLanes(cpu, rd, esize, a.map(x => x > 0 ? ones(esize) : 0n)); return true;     // FCMGT #0
      case '1112': setLanes(cpu, rd, esize, a.map(x => x >= 0 ? ones(esize) : 0n)); return true;    // FCMGE #0
      case '1113': setLanes(cpu, rd, esize, a.map(x => x <= 0 ? ones(esize) : 0n)); return true;    // FCMLE #0
      case '0114': setLanes(cpu, rd, esize, a.map(x => x < 0 ? ones(esize) : 0n)); return true;     // FCMLT #0
      default: break;
    }
    }
  }
  const esize = 8 << size, count = scalar ? 1 : (bit(word, 30) ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), mask = ones(esize), S = v => sx(v, esize);
  let out;
  switch (`${u}${opcode}`) {
    case '00': { const g = 64 / esize; out = []; for (let i = 0; i < count; i += g) out.push(...a.slice(i, i + g).reverse()); break; }   // REV64
    case '10': { const g = 32 / esize; out = []; for (let i = 0; i < count; i += g) out.push(...a.slice(i, i + g).reverse()); break; }   // REV32
    case '01': { const g = 16 / esize; out = []; for (let i = 0; i < count; i += g) out.push(...a.slice(i, i + g).reverse()); break; }   // REV16
    case '05': out = a.map(x => { let c = 0n; for (let v = x; v; v >>= 1n) c += v & 1n; return c; }); break;   // CNT
    case '15': if (size === 0) { out = a.map(x => ~x & mask); break; } if (size === 1) { out = a.map(x => { let r = 0n; for (let k = 0; k < 8; k++) if ((x >> BigInt(k)) & 1n) r |= 1n << BigInt(7 - k); return r; }); break; } return false;   // NOT / RBIT
    case '111': out = a.map(x => (-x) & mask); break;                                  // NEG
    case '011': out = a.map(x => S(x) < 0n ? (-x) & mask : x); break;                  // ABS
    case '09': out = a.map(x => x === 0n ? mask : 0n); break;                          // CMEQ #0
    case '08': out = a.map(x => S(x) > 0n ? mask : 0n); break;                         // CMGT #0
    case '18': out = a.map(x => S(x) >= 0n ? mask : 0n); break;                        // CMGE #0
    case '19': out = a.map(x => S(x) <= 0n ? mask : 0n); break;                        // CMLE #0
    case '010': out = a.map(x => S(x) < 0n ? mask : 0n); break;                        // CMLT #0
    case '04': out = a.map(x => { let c = 0n; for (let k = esize - 2; k >= 0 && (((x >> BigInt(k)) & 1n) === ((x >> BigInt(esize - 1)) & 1n)); k--) c++; return c; }); break;   // CLS
    case '14': out = a.map(x => { let c = 0n; for (let k = esize - 1; k >= 0 && !((x >> BigInt(k)) & 1n); k--) c++; return c; }); break;   // CLZ
    case '02': case '12': { const wide = esize * 2, pairs = Array.from({ length: count / 2 }, (_, i) => u ? a[2 * i] + a[2 * i + 1] : ux(sx(a[2 * i], esize) + sx(a[2 * i + 1], esize), wide)); setLanes(cpu, rd, wide, pairs); return true; }   // SADDLP / UADDLP
    case '06': case '16': { const wide = esize * 2, acc = lanes(cpu, rd, wide, count / 2), pairs = Array.from({ length: count / 2 }, (_, i) => ux(acc[i] + (u ? a[2 * i] + a[2 * i + 1] : sx(a[2 * i], esize) + sx(a[2 * i + 1], esize)), wide)); setLanes(cpu, rd, wide, pairs); return true; }   // SADALP / UADALP: the pairwise sums added to the destination's wide lanes
    default: return false;
  }
  setLanes(cpu, rd, esize, out, total); return true;
}

/** XTN / XTN2 (truncate), SQXTN / SQXTN2 (signed to signed), UQXTN / UQXTN2 (unsigned to unsigned), SQXTUN / SQXTUN2 (signed to unsigned): each 2x-wide element
 *  of Vn narrowed into the lower half of Vd (the upper half cleared) or, for the "2" forms (Q = 1), into the upper half (the lower half kept); the scalar forms
 *  (but XTN, which has none) narrow element 0 into a scalar register. A saturated lane sets FPSR.QC. */
function narrow(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  if (size === 3 || (scalar && opcode === 0b10010 && !u)) return false;
  const esize = 8 << size, wide = esize * 2, count = scalar ? 1 : 64 / esize, src = lanes(cpu, rn, wide, count), S = v => sx(v, wide);
  const conv = opcode === 0b10010 ? (u ? v => satUQ(cpu, S(v), esize) : v => v & ones(esize))   // SQXTUN : XTN
    : u ? v => satUQ(cpu, v, esize) : v => ux(satSQ(cpu, S(v), esize), esize);                   // UQXTN : SQXTN
  const out = src.map(conv);
  setLanes(cpu, rd, esize, !scalar && q ? [...lanes(cpu, rd, esize, count), ...out] : out); return true;
}
/** SUQADD (signed saturating add of an unsigned value), USQADD (unsigned saturating add of a signed value), SQABS, SQNEG: vector (a 64-bit lane needs Q = 1)
 *  and scalar; a saturated lane sets FPSR.QC. */
function saturatingMisc(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  if (size === 3 && !q && !scalar) return false;
  const esize = 8 << size, count = scalar ? 1 : (q ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), S = v => sx(v, esize);
  let out;
  if (opcode === 0b00011) { const d = lanes(cpu, rd, esize, count); out = u ? a.map((x, i) => satUQ(cpu, d[i] + S(x), esize)) : a.map((x, i) => ux(satSQ(cpu, S(d[i]) + x, esize), esize)); }   // USQADD : SUQADD
  else out = a.map(x => ux(satSQ(cpu, u ? -S(x) : (S(x) < 0n ? -S(x) : S(x)), esize), esize));   // SQNEG : SQABS
  setLanes(cpu, rd, esize, out); return true;
}
/** Advanced SIMD three same (extra): 0 Q U 01110 size 0 Rm 1 opcode 1 Rn Rd. SDOT / UDOT (FEAT_DotProd), USDOT and SMMLA / UMMLA / USMMLA (FEAT_I8MM); the rest of
 *  the group (FCMLA, FCADD, BFDOT, BFMMLA, BFMLAL) returns false. SQRDMLAH / SQRDMLSH (FEAT_RDM, U = 1, opcodes 0000 / 0001) have scalar forms too. */
function threeSameExtra(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 11, 4), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  if (u && (opcode === 0b0000 || opcode === 0b0001)) {   // SQRDMLAH / SQRDMLSH (vector and scalar, FEAT_RDM): 16- and 32-bit lanes
    if (size === 0 || size === 3) return false;
    const esize = 8 << size, count = scalar ? 1 : (q ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), b = lanes(cpu, rm, esize, count), d = lanes(cpu, rd, esize, count);
    setLanes(cpu, rd, esize, a.map((x, i) => doublingAccHigh(cpu, d[i], x, b[i], esize, opcode === 0b0001))); return true;
  }
  if (scalar || size !== 2) return false;
  const n = lanes(cpu, rn, 8, 16), m = lanes(cpu, rm, 8, 16), s8 = v => sx(v, 8);
  if (opcode === 0b0010 || (opcode === 0b0011 && !u)) {   // SDOT / UDOT / USDOT (vector): each 32-bit lane plus the four products of its bytes
    const fa = opcode === 0b0011 || u ? v => v : s8, fb = u ? v => v : s8, count = q ? 4 : 2, d = lanes(cpu, rd, 32, count);
    setLanes(cpu, rd, 32, d.map((acc, i) => { let sum = acc; for (let k = 4 * i; k < 4 * i + 4; k++) sum += fa(n[k]) * fb(m[k]); return ux(sum, 32); })); return true;
  }
  if ((opcode === 0b0100 || (opcode === 0b0101 && !u)) && q) {   // SMMLA / UMMLA / USMMLA: Vd's 2x2 int32 matrix plus Vn (2x8) times the transpose of Vm (2x8)
    const fa = opcode === 0b0101 || u ? v => v : s8, fb = u ? v => v : s8, d = lanes(cpu, rd, 32, 4);
    setLanes(cpu, rd, 32, d.map((acc, e) => { const i = e >> 1, j = e & 1; let sum = acc; for (let k = 0; k < 8; k++) sum += fa(n[8 * i + k]) * fb(m[8 * j + k]); return ux(sum, 32); })); return true;
  }
  return false;
}

function reciprocalEstimate(cpu, word, scalar, u, size, opcode, rd, rn) {
  const sz = size & 1, esize = sz ? 64 : 32, q = bit(word, 30);
  if (!scalar && sz && !q) return false;   // .1D: reserved
  const count = scalar ? 1 : (q ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count);
  if (opcode === 0b11100) {   // URECPE (the top bit clear: all ones) / URSQRTE (the top two bits clear: all ones); else the 9-bit estimate in bits 31:23
    setLanes(cpu, rd, 32, a.map(x => { const v = Number(x); if (v < (u ? 2 ** 30 : 2 ** 31)) return 0xffffffffn; return BigInt((u ? rsqrtEstimateInt : recipEstimateInt)(v >>> 23)) << 23n; })); return true;
  }
  const st = new FpState(cpu.fpcr), F = sz ? FMT.d : FMT.s, op = opcode === 0b11111 ? recpX : u ? rsqrtEstimate : recipEstimate;
  setLanes(cpu, rd, esize, a.map(x => op(x, F, st))); return true;
}

function scalarPairwise(cpu, word) {   // ADDP (scalar) and FADDP / FMAXP / FMINP / FMAXNMP / FMINNMP (scalar): the two lanes of Vn combined into a scalar
  const u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rn = field(word, 5, 5), rd = word & 31;
  if (!u && opcode === 0b11011 && size === 3) { const [a, b] = lanes(cpu, rn, 64, 2); setLanes(cpu, rd, 64, [(a + b) & ones(64)]); return true; }
  if (!u) return false;
  const esize = size & 1 ? 64 : 32, min = size >> 1;
  if (opcode === 0b01111 || opcode === 0b01100) {   // FMAXP / FMINP, FMAXNMP / FMINNMP: Arm's FPMax / FPMin (Num) on the lanes' bits, a NaN's payload kept
    const [x, y] = lanes(cpu, rn, esize, 2); setLanes(cpu, rd, esize, [minmax(x, y, esize === 64 ? FMT.d : FMT.s, new FpState(cpu.fpcr), !min, opcode === 0b01100)]); return true;
  }
  if (opcode !== 0b01101 || min) return false;
  const [a, b] = flanes(cpu, rn, esize, 2), fr = esize === 32 ? Math.fround : v => v;
  setFlanes(cpu, rd, esize, [fr(a + b)]); return true;   // FADDP
}
function acrossLanes(cpu, word) {
  const q = bit(word, 30), u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  if (u && (opcode === 0b01100 || opcode === 0b01111)) {   // FMAXNMV / FMINNMV, FMAXV / FMINV (single precision, .4S only): Arm's Reduce, (e0 op e1) op (e2 op e3), on the bits
    if (!q || (size & 1)) return false;
    const st = new FpState(cpu.fpcr), x = lanes(cpu, rn, 32, 4), isMax = !(size >> 1), nm = opcode === 0b01100, op = (a, b) => minmax(a, b, FMT.s, st, isMax, nm);
    setLanes(cpu, rd, 32, [op(op(x[0], x[1]), op(x[2], x[3]))]); return true;
  }
  if (size === 3 || (size === 2 && !q)) return false;   // reserved for the integer reductions
  const esize = 8 << size, count = (q ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), S = v => sx(v, esize);
  let r;
  switch (`${u}${opcode}`) {
    case '027': r = a.reduce((x, y) => (x + y) & ones(esize)); break;                   // ADDV
    case '03': case '13': { const wide = esize * 2; r = a.reduce((x, y) => x + (u ? y : ux(S(y), wide)), 0n) & ones(wide); setLanes(cpu, rd, wide, [r]); return true; }   // SADDLV / UADDLV
    case '010': r = a.reduce((x, y) => S(x) > S(y) ? x : y); break;   // SMAXV
    case '110': r = a.reduce((x, y) => x > y ? x : y); break;         // UMAXV
    case '026': r = a.reduce((x, y) => S(x) < S(y) ? x : y); break;   // SMINV
    case '126': r = a.reduce((x, y) => x < y ? x : y); break;         // UMINV
    default: return false;
  }
  setLanes(cpu, rd, esize, [r]); return true;
}

function copy(cpu, word, scalar) {   // DUP (element) and its scalar MOV form
  const q = bit(word, 30), imm5 = field(word, 16, 5), imm4 = field(word, 11, 4), rd = word & 31, rn = field(word, 5, 5);
  if (imm4 !== 0) return false;
  const shift = imm5 & 1 ? 0 : imm5 & 2 ? 1 : imm5 & 4 ? 2 : 3, esize = 8 << shift, index = imm5 >> (shift + 1), value = lanes(cpu, rn, esize, 128 / esize)[index];
  setLanes(cpu, rd, esize, scalar ? [value] : Array((q ? 128 : 64) / esize).fill(value)); return true;
}
function insGeneral(cpu, word) {   // INS (general) is in cpu.js; here: SMOV / UMOV variants reached through this group
  void cpu; void word; return false;
}
function insElement(cpu, word) {   // INS (element): Vd.T[i] = Vn.T[j]
  const imm5 = field(word, 16, 5), imm4 = field(word, 11, 4), rd = word & 31, rn = field(word, 5, 5), shift = imm5 & 1 ? 0 : imm5 & 2 ? 1 : imm5 & 4 ? 2 : 3, eb = 1 << shift;
  const dst = imm5 >> (shift + 1), src = imm4 >> shift;
  cpu.vbuf.copyWithin(rd * 16 + dst * eb, rn * 16 + src * eb, rn * 16 + src * eb + eb); return true;
}
function permute(cpu, word) {   // UZP1/2, TRN1/2, ZIP1/2
  const q = bit(word, 30), size = field(word, 22, 2), opcode = field(word, 12, 3), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  const esize = 8 << size, count = (q ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), b = lanes(cpu, rm, esize, count), half = count / 2, out = [];
  switch (opcode) {
    case 1: case 5: { const part = opcode === 5 ? 1 : 0, cat = [...a, ...b]; for (let i = 0; i < count; i++) out.push(cat[2 * i + part]); break; }   // UZP1 / UZP2
    case 2: case 6: { const part = opcode === 6 ? 1 : 0; for (let i = 0; i < half; i++) { out.push(a[2 * i + part], b[2 * i + part]); } break; }       // TRN1 / TRN2
    case 3: case 7: { const base = opcode === 7 ? half : 0; for (let i = 0; i < half; i++) out.push(a[base + i], b[base + i]); break; }               // ZIP1 / ZIP2
    default: return false;
  }
  setLanes(cpu, rd, esize, out); return true;
}
function table(cpu, word) {   // TBL / TBX with 1-4 table registers
  const q = bit(word, 30), len = field(word, 13, 2) + 1, op = bit(word, 12), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), count = q ? 16 : 8;
  if (field(word, 21, 3) !== 0 && false) return false;
  const tableBytes = []; for (let i = 0; i < len; i++) tableBytes.push(...cpu.vbuf.slice(((rn + i) % 32) * 16, ((rn + i) % 32) * 16 + 16));
  const indices = cpu.vbuf.slice(rm * 16, rm * 16 + count), prior = cpu.vbuf.slice(rd * 16, rd * 16 + 16), o = rd * 16;
  cpu.vbuf.fill(0, o, o + 16);
  for (let i = 0; i < count; i++) cpu.vbuf[o + i] = indices[i] < tableBytes.length ? tableBytes[indices[i]] : op ? prior[i] : 0;
  return true;
}
// shift by immediate: the opcodes whose scalar form exists only for 64-bit elements (immh 1xxx), and the narrowing ones (immh 1xxx reserved; SHRN, RSHRN have no scalar form)
const SHIFT_D_SCALAR = new Set([0b00000, 0b00010, 0b00100, 0b00110, 0b01000, 0b01010]);
function shiftImmediate(cpu, word, scalar) {
  const q = bit(word, 30) || scalar, u = bit(word, 29), immh = field(word, 19, 4), immb = field(word, 16, 3), opcode = field(word, 11, 5), rd = word & 31, rn = field(word, 5, 5);
  const esize = immh & 8 ? 64 : immh & 4 ? 32 : immh & 2 ? 16 : 8, immhb = (immh << 3) | immb, count = scalar ? 1 : (q ? 128 : 64) / esize, mask = ones(esize);
  const narrowing = opcode >= 0b10000 && opcode <= 0b10011;
  if (narrowing || opcode === 0b10100) { if ((immh & 8) || (scalar && (opcode === 0b10100 || (!u && opcode <= 0b10001)))) return false; }
  else if (SHIFT_D_SCALAR.has(opcode) || opcode === 0b01100 || opcode === 0b01110 || opcode === 0b11100 || opcode === 0b11111) {
    if ((opcode === 0b01000 || opcode === 0b01100) && !u) return false;   // SRI and SQSHLU have no U = 0 form
    if (scalar ? SHIFT_D_SCALAR.has(opcode) && !(immh & 8) : (immh & 8) && !bit(word, 30)) return false;   // a scalar of these is 64-bit; a vector of 64-bit lanes needs Q = 1
  } else return false;
  const left = immhb - esize, right = 2 * esize - immhb, a = lanes(cpu, rn, esize, count), d = lanes(cpu, rd, esize, count), S = v => sx(v, esize);
  const rshr = (x, signed, rounding) => ((signed ? S(x) : x) + (rounding ? 1n << BigInt(right - 1) : 0n)) >> BigInt(right);   // the (rounded) shift right, as an integer
  let out;
  switch (`${u}${opcode}`) {
    case '010': out = a.map(x => (x << BigInt(left)) & mask); break;                                  // SHL
    case '00': case '10': case '04': case '14': out = a.map(x => ux(rshr(x, !u, opcode === 0b00100), esize)); break;                 // SSHR / USHR / SRSHR / URSHR
    case '02': case '12': case '06': case '16': out = a.map((x, i) => (d[i] + rshr(x, !u, opcode === 0b00110)) & mask); break;     // SSRA / USRA / SRSRA / URSRA
    case '18': { const m = right >= esize ? 0n : mask >> BigInt(right); out = a.map((x, i) => (d[i] & ~m & mask) | (right >= esize ? 0n : x >> BigInt(right))); break; }   // SRI
    case '110': { const m = (mask << BigInt(left)) & mask; out = a.map((x, i) => (d[i] & ~m & mask) | ((x << BigInt(left)) & mask)); break; }                          // SLI
    case '014': out = a.map(x => satQ(cpu, S(x) << BigInt(left), esize, false)); break;               // SQSHL (immediate): FPSR.QC on saturation, as the two below
    case '114': out = a.map(x => satQ(cpu, x << BigInt(left), esize, true)); break;                   // UQSHL (immediate)
    case '112': out = a.map(x => satQ(cpu, S(x) << BigInt(left), esize, true)); break;                // SQSHLU: signed in, unsigned out
    case '020': case '120': {   // SSHLL / USHLL (SXTL / UXTL): widen the low or high half, shift left
      const src = lanes(cpu, rn, esize, 128 / esize), part = bit(word, 30) ? src.slice(64 / esize) : src.slice(0, 64 / esize), wide = esize * 2;
      setLanes(cpu, rd, wide, part.map(x => ux((u ? x : ux(sx(x, esize), wide)) << BigInt(left), wide))); return true;
    }
    case '016': case '017': case '116': case '117': case '018': case '019': case '118': case '119': {
      // SHRN / RSHRN (truncate), SQSHRUN / SQRSHRUN (signed to unsigned), SQSHRN / SQRSHRN (signed), UQSHRN / UQRSHRN (unsigned): each 2x-wide element of Vn shifted
      // right (rounded for odd opcodes), narrowed into the lower half of Vd (the upper cleared) or, for the "2" forms, its upper half (the lower kept); the
      // scalar forms narrow element 0. A saturated lane sets FPSR.QC.
      const wide = esize * 2, n = scalar ? 1 : 64 / esize, E = BigInt(right), rnd = opcode & 1 ? 1n << (E - 1n) : 0n, srcSigned = !(u && opcode >= 0b10010);
      const vals = lanes(cpu, rn, wide, n).map(x => ((srcSigned ? sx(x, wide) : x) + rnd) >> E);
      const res = !u && opcode <= 0b10001 ? vals.map(v => ux(v, esize)) : vals.map(v => satQ(cpu, v, esize, u === 1));
      setLanes(cpu, rd, esize, !scalar && bit(word, 30) ? [...lanes(cpu, rd, esize, n), ...res] : res); return true;
    }
    case '028': case '128': {   // SCVTF / UCVTF (vector and scalar, fixed-point): integer / 2^fbits
      if (esize < 32) return false;   // half precision
      setFlanes(cpu, rd, esize, a.map(x => { const v = Number(u ? x : S(x)) / 2 ** right; return esize === 32 ? Math.fround(v) : v; })); return true;
    }
    case '031': case '131': {   // FCVTZS / FCVTZU (vector and scalar, fixed-point): value * 2^fbits truncated toward zero and saturated; NaN is 0
      if (esize < 32) return false;
      const min = u ? 0n : -(1n << BigInt(esize - 1)), max = u ? mask : (1n << BigInt(esize - 1)) - 1n;
      out = flanes(cpu, rn, esize, count).map(x => { const t = Math.trunc(x * 2 ** right); return ux(Number.isNaN(t) ? 0n : t <= Number(min) ? min : t >= Number(max) ? max : BigInt(t), esize); }); break;
    }
    default: return false;
  }
  setLanes(cpu, rd, esize, out); return true;
}
function byElement(cpu, word, scalar) {   // by element: the dot products, FMLA / FMLS / FMUL / FMULX, the long and doubling integer forms, MUL / MLA / MLS
  const q = bit(word, 30) || scalar, u = bit(word, 29), size = field(word, 22, 2), l = bit(word, 21), m = bit(word, 20), rmLow = field(word, 16, 4), opcode = field(word, 12, 4), h = bit(word, 11), rd = word & 31, rn = field(word, 5, 5);
  // SDOT / UDOT (by element, FEAT_DotProd: size 10, opcode 1110), USDOT (size 10) / SUDOT (size 00) by element (FEAT_I8MM: U 0, opcode 1111): each 32-bit lane
  // plus the four products of its bytes with the four bytes of Vm's 32-bit element H:L
  if (!scalar && ((opcode === 0b1110 && size === 2) || (opcode === 0b1111 && !u && (size === 2 || size === 0)))) {
    const index = (h << 1) | l, rm = (m << 4) | rmLow, n = lanes(cpu, rn, 8, 16), e = lanes(cpu, rm, 8, 16).slice(4 * index, 4 * index + 4), s8 = v => sx(v, 8), count = bit(word, 30) ? 4 : 2;
    const fa = opcode === 0b1110 ? (u ? v => v : s8) : size === 2 ? v => v : s8, fb = opcode === 0b1110 ? (u ? v => v : s8) : size === 2 ? s8 : v => v, d = lanes(cpu, rd, 32, count);
    setLanes(cpu, rd, 32, d.map((acc, i) => { let sum = acc; for (let k = 0; k < 4; k++) sum += fa(n[4 * i + k]) * fb(e[k]); return ux(sum, 32); })); return true;
  }
  if ((opcode === 0b0001 || opcode === 0b1001 || opcode === 0b0101) && size >= 2 && (!u || opcode === 0b1001)) {   // FMLA / FMUL / FMLS (element), FMULX (element, U = 1)
    if (u) {   // FMULX by element: on the lanes' bits (engine/fp-precise.js)
      const esize = size === 3 ? 64 : 32, index = esize === 64 ? h : (h << 1) | l, rm = (m << 4) | rmLow, count = scalar ? 1 : (q ? 128 : 64) / esize, F = esize === 64 ? FMT.d : FMT.s, st = new FpState(cpu.fpcr);
      if (esize === 64 && (l || !q)) return false;
      const e = lanes(cpu, rm, esize, 128 / esize)[index]; setLanes(cpu, rd, esize, lanes(cpu, rn, esize, count).map(x => mulx(x, e, F, st))); return true;
    }
    const esize = size === 3 ? 64 : 32, index = esize === 64 ? h : (h << 1) | l, rm = (m << 4) | rmLow, count = scalar ? 1 : (q ? 128 : 64) / esize;
    const a = flanes(cpu, rn, esize, count), e = flanes(cpu, rm, esize, 128 / esize)[index], acc = flanes(cpu, rd, esize, count), fr = esize === 32 ? Math.fround : x => x;
    const f = esize === 32 ? fmaf : fma;
    setFlanes(cpu, rd, esize, a.map((x, i) => opcode === 0b1001 ? fr(x * e) : f(opcode === 0b0001 ? x : -x, e, acc[i]))); return true;   // FMLA / FMLS by element: fused
  }
  // the integer forms by element of 16-bit (index H:L:M, Vm in V0-V15) and 32-bit elements (index H:L, Vm in V0-V31): SMULL / UMULL, SMLAL / UMLAL, SMLSL /
  // UMLSL (opcodes 1010, 0010, 0110; vector, the "2" forms from the upper half of Vn), SQDMULL / SQDMLAL / SQDMLSL (U = 0: 1011, 0011, 0111), SQDMULH /
  // SQRDMULH (U = 0: 1100, 1101) and SQRDMLAH / SQRDMLSH (U = 1: 1101, 1111), these four and the doubling long ones with scalar forms too
  const longPlain = opcode === 0b1010 || opcode === 0b0010 || opcode === 0b0110, longDoubling = !u && (opcode === 0b1011 || opcode === 0b0011 || opcode === 0b0111);
  const high = (!u && (opcode === 0b1100 || opcode === 0b1101)) || (u && (opcode === 0b1101 || opcode === 0b1111));
  if (longPlain || longDoubling || high) {
    if ((size !== 1 && size !== 2) || (scalar && longPlain)) return false;
    const esize = 8 << size, index = esize === 16 ? (h << 2) | (l << 1) | m : (h << 1) | l, rm = esize === 16 ? rmLow : (m << 4) | rmLow, e = lanes(cpu, rm, esize, 128 / esize)[index];
    if (high) {
      const count = scalar ? 1 : (bit(word, 30) ? 128 : 64) / esize, a = lanes(cpu, rn, esize, count), acc = lanes(cpu, rd, esize, count);
      setLanes(cpu, rd, esize, a.map((x, i) => u ? doublingAccHigh(cpu, acc[i], x, e, esize, opcode === 0b1111) : doublingHigh(cpu, x, e, esize, opcode === 0b1101))); return true;
    }
    const wide = 2 * esize, count = scalar ? 1 : 64 / esize, a = scalar ? lanes(cpu, rn, esize, 1) : lanes(cpu, rn, esize, 128 / esize).slice(bit(word, 30) ? count : 0, bit(word, 30) ? 2 * count : count);
    const acc = lanes(cpu, rd, wide, count), sub = opcode === 0b0110 || opcode === 0b0111;
    if (longDoubling) { setLanes(cpu, rd, wide, a.map((x, i) => doublingLong(cpu, x, e, esize, opcode === 0b1011 ? undefined : acc[i], sub))); return true; }
    const ext = v => u ? v : sx(v, esize), p = x => ext(x) * ext(e);
    setLanes(cpu, rd, wide, a.map((x, i) => ux(opcode === 0b1010 ? p(x) : sub ? acc[i] - p(x) : acc[i] + p(x), wide))); return true;
  }
  // MUL (element) has U = 0, MLA / MLS (element) U = 1 (with U = 0, opcodes 0000 / 0100 are FMLAL / FMLSL); 16- and 32-bit lanes, no scalar form
  if (!scalar && (size === 1 || size === 2) && ((opcode === 0b1000 && !u) || ((opcode === 0b0000 || opcode === 0b0100) && u))) {   // MUL / MLA / MLS (element)
    const esize = 8 << size, index = esize === 16 ? (h << 2) | (l << 1) | m : (h << 1) | l, rm = esize === 16 ? rmLow : (m << 4) | rmLow, count = (q ? 128 : 64) / esize, mask = ones(esize);
    const a = lanes(cpu, rn, esize, count), e = lanes(cpu, rm, esize, 128 / esize)[index], acc = lanes(cpu, rd, esize, count);
    setLanes(cpu, rd, esize, a.map((x, i) => opcode === 0b1000 ? (x * e) & mask : opcode === 0b0000 ? (acc[i] + x * e) & mask : (acc[i] - x * e) & mask)); return true;
  }
  return false;
}
function structures(cpu, word, at) {
  const q = bit(word, 30), l = bit(word, 22), single = bit(word, 24), post = bit(word, 23), rm = field(word, 16, 5), opcode = field(word, 12, 4), size = field(word, 10, 2), rn = field(word, 5, 5), rt = word & 31;
  const mem = cpu.mem, baseBig = cpu.rsp(rn), base = tbiAddr(baseBig), regBytes = q ? 16 : 8;   // TBI (cpu.js)
  let bytes;
  if (!single) {
    const forms = { 0b0000: [4, 4], 0b0010: [4, 1], 0b0100: [3, 3], 0b0110: [3, 1], 0b0111: [1, 1], 0b1000: [2, 2], 0b1010: [2, 1] }[opcode];
    if (!forms) return false;
    const [regs, interleave] = forms, esize = 8 << size, eb = esize / 8, perReg = regBytes / eb;
    let address = base;
    if (interleave === 1) {   // LD1/ST1 with 1-4 consecutive registers
      for (let r = 0; r < regs; r++) { const reg = (rt + r) % 32; if (l) { const data = mem.bytes(address, regBytes).slice(), o = reg * 16; cpu.vbuf.fill(0, o, o + 16); cpu.vbuf.set(data, o); } else mem.copyIn(address, cpu.vbuf.slice(reg * 16, reg * 16 + regBytes)); address += regBytes; }
    } else {   // LD2/3/4, ST2/3/4: element-interleaved
      if (l) for (let r = 0; r < regs; r++) cpu.vbuf.fill(0, ((rt + r) % 32) * 16, ((rt + r) % 32) * 16 + 16);
      for (let e = 0; e < perReg; e++) for (let r = 0; r < regs; r++) { const reg = (rt + r) % 32, o = reg * 16 + e * eb; if (l) cpu.vbuf.set(mem.bytes(address, eb), o); else mem.copyIn(address, cpu.vbuf.slice(o, o + eb)); address += eb; }
    }
    bytes = address - base;
  } else {
    // single structure: opcode<2:0> is bits 15:13 (the 4-bit `opcode` above is bits 15:12, whose low bit is S); scale = opcode<2:1>, selem = opcode<0>:R + 1
    const opc = opcode >> 1, selem = ((opc & 1) << 1 | bit(word, 21)) + 1, scale = opc >> 1, s = bit(word, 12);
    if (scale === 3) {   // LD1R..LD4R: load and replicate
      if (!l) return false;
      const esize = 8 << size, eb = esize / 8;
      for (let r = 0; r < selem; r++) { const reg = (rt + r) % 32, value = mem.read(base + r * eb, eb); setLanes(cpu, reg, esize, Array(regBytes / eb).fill(value)); }
      bytes = selem * eb;
    } else {
      // scale 2 is a 32-bit lane (size 00, index Q:S) or a 64-bit one (size 01, index Q)
      const eb = scale === 2 && (size & 1) ? 8 : 1 << scale, index = scale === 0 ? (q << 3) | (s << 2) | size : scale === 1 ? (q << 2) | (s << 1) | (size >> 1) : scale === 2 ? (size & 1 ? q : (q << 1) | s) : q;
      for (let r = 0; r < selem; r++) { const o = ((rt + r) % 32) * 16 + index * eb; if (l) cpu.vbuf.set(mem.bytes(base + r * eb, eb), o); else mem.copyIn(base + r * eb, cpu.vbuf.slice(o, o + eb)); }
      bytes = selem * eb;
    }
  }
  if (post) cpu.wsp(rn, baseBig + (rm === 31 ? BigInt(bytes) : cpu.r(rm)));
  void at; return true;
}

// IEEE-754 conversions for FCVTN / FCVTL (round to nearest even, as the default FPCR rounding mode)
const conv = new DataView(new ArrayBuffer(8));
function f32Bits(x) { conv.setFloat32(0, x, true); return BigInt(conv.getUint32(0, true)); }
function f32FromBits(bits) { conv.setUint32(0, Number(bits), true); return conv.getFloat32(0, true); }
/** FCVTXN: double -> single rounded to odd (the result's least significant bit is set when the conversion was inexact), so a later rounding to half is correct. */
function toSingleRoundOdd(x) {
  if (!Number.isFinite(x)) return f32Bits(x);
  conv.setFloat32(0, x, true); let bits = conv.getUint32(0, true); const back = conv.getFloat32(0, true);
  if (back !== x) {   // inexact: take the truncation toward zero, then force the low bit
    if (Math.abs(back) > Math.abs(x)) bits = (bits - 1) >>> 0;
    bits = (bits | 1) >>> 0;
  }
  return BigInt(bits);
}
function f16Bits(x) {
  conv.setFloat32(0, x, true); const f = conv.getUint32(0, true), sign = (f >>> 16) & 0x8000, exp = (f >>> 23) & 0xff, mant = f & 0x7fffff;
  if (exp === 0xff) return BigInt(sign | 0x7c00 | (mant ? 0x200 | (mant >>> 13) : 0));   // infinity, or a quiet NaN keeping the top payload bits
  let e = exp - 127 + 15;
  if (e >= 0x1f) return BigInt(sign | 0x7c00);   // overflow: infinity
  if (e <= 0) {   // subnormal half (or zero)
    if (e < -10) return BigInt(sign);
    const m = mant | 0x800000, shift = 14 - e, half = m >>> shift, rest = m & ((1 << shift) - 1), mid = 1 << (shift - 1);
    return BigInt(sign | (half + (rest > mid || (rest === mid && (half & 1)) ? 1 : 0)));
  }
  let half = (e << 10) | (mant >>> 13); const rest = mant & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1))) half++;   // may carry into the exponent (to infinity), as rounding does
  return BigInt(sign | half);
}
function f16FromBits(bits) {
  const h = Number(bits), sign = h & 0x8000 ? -1 : 1, exp = (h >>> 10) & 0x1f, mant = h & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant ? NaN : sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/** Round to nearest, ties to even (the default rounding of FPCR); keeps -0 and infinities. */
function roundEven(x) { if (!Number.isFinite(x)) return x; const r = Math.round(x); return (Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r) || (x < 0 ? -0 : 0); }
/** Round to nearest, ties away from zero (FRINTA, FCVTA*). */
function roundAway(x) { if (!Number.isFinite(x)) return x; return (Math.sign(x) * Math.round(Math.abs(x))) || (x < 0 ? -0 : 0); }
