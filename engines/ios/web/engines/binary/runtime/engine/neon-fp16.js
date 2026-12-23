// Advanced SIMD half-precision arithmetic (FEAT_FP16) for the interpreter (engine/neon.js): the "three same (FP16)" and "two-register miscellaneous (FP16)"
// groups, vector (.4H, .8H) and scalar (H). Every lane is computed on its bits by engine/fp-precise.js (Arm's FPAdd, FPMul, FPMulAdd, FPMax / FPMin and the
// NM forms, FPCompare*, FPRoundInt, FPToFixed, FixedToFP, FPSqrt, FPRecipEstimate, FPRSqrtEstimate, FPRecpX, the fused steps) under FPCR's rounding mode,
// FZ16 and DN, as the hardware computes them whatever path the interpreter is on: there is no faster double-precision shortcut to keep equal to it. The
// flags are dropped on the ordinary path and ORed into FPSR in the precise mode. An encoding of these groups that is unallocated returns false (named by
// the caller); the translator leaves both groups to the interpreter.
import * as P from './fp-precise.js';

const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const H = P.FMT.h, TRUE = 0xffffn, { RN, RP, RM, RZ, TA } = P.MODE;

function read(cpu, reg, count) { const out = new Array(count), v = cpu.vview, o = reg * 16; for (let i = 0; i < count; i++) out[i] = BigInt(v.getUint16(o + 2 * i, true)); return out; }
function write(cpu, reg, values) { const v = cpu.vview, o = reg * 16; cpu.vbuf.fill(0, o, o + 16); for (let i = 0; i < values.length; i++) v.setUint16(o + 2 * i, Number(BigInt.asUintN(16, values[i])), true); }
const commit = (cpu, st) => { if (cpu.mem?.fpPrecise === true) cpu.fpsr |= BigInt(st.flags); return true; };
const pairwise = (a, b, op) => { const all = [...a, ...b], out = []; for (let i = 0; i < a.length; i++) out.push(op(all[2 * i], all[2 * i + 1])); return out; };

/** Advanced SIMD (scalar) three same (FP16): 0 Q U 0111 0 a 10 Rm 00 opcode 1 Rn Rd (scalar: 01 U 11110 a 10 Rm 00 opcode 1 Rn Rd) */
export function threeSameFp16(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), a = bit(word, 23), opcode = field(word, 11, 3), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  const count = scalar ? 1 : q ? 8 : 4, x = read(cpu, rn, count), y = read(cpu, rm, count), st = new P.FpState(cpu.fpcr), key = `${u}${a}${opcode}`;
  const lanewise = op => x.map((v, i) => op(v, y[i]));
  let out;
  if (scalar) {   // the scalar group has only these
    switch (key) {
      case '003': out = lanewise((v, w) => P.mulx(v, w, H, st)); break;                                          // FMULX
      case '004': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'eq') ? TRUE : 0n); break;                 // FCMEQ
      case '007': out = lanewise((v, w) => P.stepFused(v, w, H, st, false)); break;                             // FRECPS
      case '017': out = lanewise((v, w) => P.stepFused(v, w, H, st, true)); break;                              // FRSQRTS
      case '104': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'ge') ? TRUE : 0n); break;                 // FCMGE
      case '105': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'age') ? TRUE : 0n); break;                // FACGE
      case '112': out = lanewise((v, w) => P.add(v, w, H, st, true) & ~H.sign); break;                          // FABD: FPAbs(FPSub), a NaN's sign cleared too
      case '114': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'gt') ? TRUE : 0n); break;                 // FCMGT
      case '115': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'agt') ? TRUE : 0n); break;                // FACGT
      default: return false;
    }
    write(cpu, rd, out); return commit(cpu, st);
  }
  switch (key) {
    case '000': out = lanewise((v, w) => P.minmax(v, w, H, st, true, true)); break;      // FMAXNM
    case '001': case '011': {                                                            // FMLA / FMLS: FPMulAdd(Vd, (negated) Vn, Vm), one rounding
      const acc = read(cpu, rd, count); out = x.map((v, i) => P.fma(acc[i], a ? P.negate(v, H) : v, y[i], H, st)); break;
    }
    case '002': out = lanewise((v, w) => P.add(v, w, H, st)); break;                     // FADD
    case '003': out = lanewise((v, w) => P.mulx(v, w, H, st)); break;                    // FMULX
    case '004': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'eq') ? TRUE : 0n); break;   // FCMEQ
    case '006': out = lanewise((v, w) => P.minmax(v, w, H, st, true, false)); break;     // FMAX
    case '007': out = lanewise((v, w) => P.stepFused(v, w, H, st, false)); break;        // FRECPS
    case '010': out = lanewise((v, w) => P.minmax(v, w, H, st, false, true)); break;     // FMINNM
    case '012': out = lanewise((v, w) => P.add(v, w, H, st, true)); break;               // FSUB
    case '016': out = lanewise((v, w) => P.minmax(v, w, H, st, false, false)); break;    // FMIN
    case '017': out = lanewise((v, w) => P.stepFused(v, w, H, st, true)); break;         // FRSQRTS
    case '100': out = pairwise(x, y, (v, w) => P.minmax(v, w, H, st, true, true)); break;     // FMAXNMP
    case '102': out = pairwise(x, y, (v, w) => P.add(v, w, H, st)); break;                    // FADDP
    case '103': out = lanewise((v, w) => P.mul(v, w, H, st)); break;                          // FMUL
    case '104': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'ge') ? TRUE : 0n); break;   // FCMGE
    case '105': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'age') ? TRUE : 0n); break;  // FACGE
    case '106': out = pairwise(x, y, (v, w) => P.minmax(v, w, H, st, true, false)); break;    // FMAXP
    case '107': out = lanewise((v, w) => P.div(v, w, H, st)); break;                          // FDIV
    case '110': out = pairwise(x, y, (v, w) => P.minmax(v, w, H, st, false, true)); break;    // FMINNMP
    case '112': out = lanewise((v, w) => P.add(v, w, H, st, true) & ~H.sign); break;          // FABD
    case '114': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'gt') ? TRUE : 0n); break;   // FCMGT
    case '115': out = lanewise((v, w) => P.compareLane(v, w, H, st, 'agt') ? TRUE : 0n); break;  // FACGT
    case '116': out = pairwise(x, y, (v, w) => P.minmax(v, w, H, st, false, false)); break;   // FMINP
    default: return false;
  }
  write(cpu, rd, out); return commit(cpu, st);
}

/** Advanced SIMD (scalar) two-register miscellaneous (FP16): 0 Q U 01110 a 1111 00 opcode 10 Rn Rd (scalar: 01 U 11110 a 111100 opcode 10 Rn Rd) */
export function twoRegMiscFp16(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), a = bit(word, 23), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  const count = scalar ? 1 : q ? 8 : 4, x = read(cpu, rn, count), st = new P.FpState(cpu.fpcr), key = `${u}${a}${opcode.toString(2).padStart(5, '0')}`;
  const map = op => x.map(op), toInt = (mode, unsigned) => map(v => P.toFixed(v, H, st, 0, 16, unsigned, mode));
  const vectorOnly = new Set(['0011000', '0011001', '0111000', '0111001', '1011000', '1011001', '1111001', '0101111', '1101111', '1111111']);   // FRINT*, FABS, FNEG, FSQRT
  if (scalar && vectorOnly.has(key)) return false;
  let out;
  switch (key) {
    case '0011000': out = map(v => P.roundInt(v, H, st, RN, false)); break;          // FRINTN
    case '0011001': out = map(v => P.roundInt(v, H, st, RM, false)); break;          // FRINTM
    case '0111000': out = map(v => P.roundInt(v, H, st, RP, false)); break;          // FRINTP
    case '0111001': out = map(v => P.roundInt(v, H, st, RZ, false)); break;          // FRINTZ
    case '1011000': out = map(v => P.roundInt(v, H, st, TA, false)); break;          // FRINTA
    case '1011001': out = map(v => P.roundInt(v, H, st, st.rmode, true)); break;     // FRINTX
    case '1111001': out = map(v => P.roundInt(v, H, st, st.rmode, false)); break;    // FRINTI
    case '0011010': out = toInt(RN, false); break; case '0011011': out = toInt(RM, false); break; case '0011100': out = toInt(TA, false); break;   // FCVTNS / FCVTMS / FCVTAS
    case '0111010': out = toInt(RP, false); break; case '0111011': out = toInt(RZ, false); break;                                             // FCVTPS / FCVTZS
    case '1011010': out = toInt(RN, true); break; case '1011011': out = toInt(RM, true); break; case '1011100': out = toInt(TA, true); break;     // FCVTNU / FCVTMU / FCVTAU
    case '1111010': out = toInt(RP, true); break; case '1111011': out = toInt(RZ, true); break;                                               // FCVTPU / FCVTZU
    case '0011101': out = map(v => P.fromFixed(BigInt.asIntN(16, v), 0, H, st)); break;    // SCVTF
    case '1011101': out = map(v => P.fromFixed(v, 0, H, st)); break;                       // UCVTF
    case '0101100': out = map(v => P.compareLane(v, 0n, H, st, 'gt') ? TRUE : 0n); break;  // FCMGT #0
    case '0101101': out = map(v => P.compareLane(v, 0n, H, st, 'eq') ? TRUE : 0n); break;  // FCMEQ #0
    case '0101110': out = map(v => P.compareLane(v, 0n, H, st, 'lt') ? TRUE : 0n); break;  // FCMLT #0
    case '1101100': out = map(v => P.compareLane(v, 0n, H, st, 'ge') ? TRUE : 0n); break;  // FCMGE #0
    case '1101101': out = map(v => P.compareLane(v, 0n, H, st, 'le') ? TRUE : 0n); break;  // FCMLE #0
    case '0101111': out = map(v => v & ~H.sign); break;                                    // FABS
    case '1101111': out = map(v => v ^ H.sign); break;                                     // FNEG
    case '0111101': out = map(v => P.recipEstimate(v, H, st)); break;                      // FRECPE
    case '1111101': out = map(v => P.rsqrtEstimate(v, H, st)); break;                      // FRSQRTE
    case '1111111': out = map(v => P.sqrt(v, H, st)); break;                               // FSQRT
    case '0111111': if (!scalar) return false; out = map(v => P.recpX(v, H, st)); break;   // FRECPX (scalar only)
    default: return false;
  }
  write(cpu, rd, out); return commit(cpu, st);
}

/** FMLA / FMLS / FMUL / FMULX (by element), half precision: 0 Q U 01111 00 L M Rm(4) opcode H 0 Rn Rd (scalar: 01 U 11111 ...); the element is Vm.H[H:L:M], Vm in V0-V15 */
export function byElementFp16(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), opcode = field(word, 12, 4), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 4);
  const index = (bit(word, 11) << 2) | (bit(word, 21) << 1) | bit(word, 20), count = scalar ? 1 : q ? 8 : 4, x = read(cpu, rn, count), e = read(cpu, rm, 8)[index], st = new P.FpState(cpu.fpcr);
  let out;
  if (opcode === 0b1001) out = x.map(v => (u ? P.mulx : P.mul)(v, e, H, st));                                                         // FMUL / FMULX
  else if (!u && (opcode === 0b0001 || opcode === 0b0101)) { const acc = read(cpu, rd, count); out = x.map((v, i) => P.fma(acc[i], opcode === 0b0101 ? P.negate(v, H) : v, e, H, st)); }   // FMLA / FMLS
  else return false;
  write(cpu, rd, out); return commit(cpu, st);
}
// Arm's Reduce: the halves reduced each, then combined (lo, hi)
const reduce = (v, op) => v.length === 1 ? v[0] : op(reduce(v.slice(0, v.length / 2), op), reduce(v.slice(v.length / 2), op));
/** FMAXNMV / FMINNMV / FMAXV / FMINV, half precision: 0 Q 0 01110 a 0 11000 opcode 10 Rn Rd */
export function acrossLanesFp16(cpu, word) {
  const q = bit(word, 30), min = bit(word, 23), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5), st = new P.FpState(cpu.fpcr);
  if (opcode !== 0b01100 && opcode !== 0b01111) return false;
  const r = reduce(read(cpu, rn, q ? 8 : 4), (a, b) => P.minmax(a, b, H, st, !min, opcode === 0b01100));
  write(cpu, rd, [r]); return commit(cpu, st);
}
/** FADDP / FMAXP / FMINP / FMAXNMP / FMINNMP (scalar), half precision: 01 0 11110 a 0 11000 opcode 10 Rn Rd, the two low halves of Vn */
export function scalarPairwiseFp16(cpu, word) {
  const min = bit(word, 23), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5), st = new P.FpState(cpu.fpcr), [a, b] = read(cpu, rn, 2);
  let r;
  if (opcode === 0b01101 && !min) r = P.add(a, b, H, st);
  else if (opcode === 0b01100 || opcode === 0b01111) r = P.minmax(a, b, H, st, !min, opcode === 0b01100);
  else return false;
  write(cpu, rd, [r]); return commit(cpu, st);
}
/** SCVTF / UCVTF / FCVTZS / FCVTZU (vector and scalar, fixed-point), half precision: immh = 001x, fbits = 32 - immh:immb */
export function shiftFixedFp16(cpu, word, scalar) {
  const q = bit(word, 30), u = bit(word, 29), opcode = field(word, 11, 5), rd = word & 31, rn = field(word, 5, 5), fbits = 32 - field(word, 16, 7);
  const count = scalar ? 1 : q ? 8 : 4, x = read(cpu, rn, count), st = new P.FpState(cpu.fpcr);
  let out;
  if (opcode === 0b11100) out = x.map(v => P.fromFixed(u ? v : BigInt.asIntN(16, v), fbits, H, st));
  else if (opcode === 0b11111) out = x.map(v => P.toFixed(v, H, st, fbits, 16, !!u, RZ));
  else return false;
  write(cpu, rd, out); return commit(cpu, st);
}
