// The precise floating-point mode of the interpreter: every floating-point instruction computed exactly (BigInt arithmetic on the operands' bits) and
// rounded as Arm's FPRound does, under FPCR's rounding mode (RMode), flush-to-zero (FZ) and default-NaN (DN) bits, raising FPSR's cumulative exception
// flags (IOC, DZC, OFC, UFC, IXC, IDC). It follows the Arm Architecture Reference Manual's pseudocode (FPUnpack, FPRound, FPProcessNaNs, FPAdd, FPMul,
// FPDiv, FPSqrt, FPMulAdd, FPMax / FPMin / FPMaxNum / FPMinNum, FPCompare, FPRoundInt, FPToFixed, FixedToFP, FPConvert).
//
// The fast path (JavaScript doubles: round to nearest, no flags) stays the default. The mode is armed for the whole process (memory.fpPrecise) the first
// time the program sets or clears the flags (MSR FPSR, feclearexcept and the other fenv calls of libsystem) or sets FPCR to anything but the defaults; from
// then on the interpreter runs every floating-point instruction here and the translation tier leaves them to it (engine/translate.js). Flags raised before
// arming were not counted: a read of them (MRS FPSR, fetestexcept) before the program cleared them stops by name (cpu.fpUnknown).
//
// Covered: the scalar set (FADD FSUB FMUL FNMUL FDIV FMAX FMIN FMAXNM FMINNM, FSQRT, FCVT between single and double, FRINT N/P/M/Z/A/X/I, FCMP / FCMPE /
// FCCMP / FCCMPE, FMADD FMSUB FNMADD FNMSUB, SCVTF / UCVTF and FCVT{N,P,M,Z,A}{S,U} with general registers, the fixed-point conversions) and the vector forms
// compilers emit for them (three same, two-register miscellaneous, by element, pairwise, across lanes, fixed-point shifts), and the reciprocal estimates and
// steps (FRECPE FRSQRTE FRECPX FRECPS FRSQRTS, scalar and vector), FMULX (scalar, vector, by element) and FCVTXN (round to odd). Half precision is not
// covered.
// A vector floating-point instruction outside this set stops by name in the precise mode (engine/neon.js flanes).
import { APKError } from './apk-error.js';

export const IOC = 1, DZC = 2, OFC = 4, UFC = 8, IXC = 16, IDC = 128, ALL_FLAGS = 0x9f;
const RN = 0, RP = 1, RM = 2, RZ = 3, TA = 4, RO = 5;   // FPCR.RMode values, ties-away (FRINTA / FCVTA) and round to odd (FCVTXN)
export const FMT = {
  s: { N: 32, p: 24, E: 8, bias: 127, emin: -126, bytes: 4 },
  d: { N: 64, p: 53, E: 11, bias: 1023, emin: -1022, bytes: 8 },
  h: { N: 16, p: 11, E: 5, bias: 15, emin: -14, bytes: 2 },   // half precision (FEAT_FP16): flushed by FPCR.FZ16, never by FZ, and an input flushed by FZ16 raises no Input Denormal
};
for (const f of Object.values(FMT)) { f.frac = BigInt(f.p - 1); f.fracMask = (1n << f.frac) - 1n; f.expMax = (1 << f.E) - 1; f.sign = 1n << BigInt(f.N - 1); f.qbit = 1n << (f.frac - 1n); f.dnan = (BigInt(f.expMax) << f.frac) | f.qbit; f.inf = BigInt(f.expMax) << f.frac; }

export class PreciseUnsupported extends APKError {
  constructor(what, at) { super(`${what}${at !== undefined ? ` at 0x${at.toString(16)}` : ''}: not implemented in the lab's precise floating-point mode (armed because the program set or cleared the floating-point exception flags or changed FPCR)`, { kind: 'arm64-unsupported' }); }
}

/** The state of one instruction: FPCR's controls and the flags it raises. */
export class FpState {
  constructor(fpcr) { this.flags = 0; this.rmode = Number((fpcr >> 22n) & 3n); this.fz = ((fpcr >> 24n) & 1n) === 1n; this.dn = ((fpcr >> 25n) & 1n) === 1n; this.fz16 = ((fpcr >> 19n) & 1n) === 1n; }
}

const bitlen = m => m.toString(2).length;
export function unpack(bits, f, st) {
  const s = Number(bits >> BigInt(f.N - 1)) & 1, exp = Number((bits >> f.frac) & BigInt(f.expMax)), frac = bits & f.fracMask;
  if (exp === 0) {
    if (frac === 0n) return { k: 'zero', s, bits };
    if (f.N === 16 ? st.fz16 : st.fz) { if (f.N !== 16) st.flags |= IDC; return { k: 'zero', s, bits }; }
    return { k: 'num', s, m: frac, e: f.emin - (f.p - 1), bits };
  }
  if (exp === f.expMax) return frac === 0n ? { k: 'inf', s, bits } : { k: frac & f.qbit ? 'qnan' : 'snan', s, bits };
  return { k: 'num', s, m: frac | (1n << f.frac), e: exp - f.bias - (f.p - 1), bits };
}
const zero = (s, f) => (s ? f.sign : 0n), inf = (s, f) => (s ? f.sign : 0n) | f.inf;
const isNaN_ = x => x.k === 'qnan' || x.k === 'snan';
function processNaN(x, f, st) { if (x.k === 'snan') st.flags |= IOC; return st.dn ? f.dnan : x.bits | f.qbit; }
function processNaNs(list, f, st) { for (const x of list) if (x.k === 'snan') return processNaN(x, f, st); for (const x of list) if (x.k === 'qnan') return processNaN(x, f, st); return null; }
const invalid = (f, st) => { st.flags |= IOC; return f.dnan; };

/** FPRound: the exact value (-1)^s * m * 2^e (m > 0) in format f, rounded with `mode`; flags into st. */
export function round(s, m, e, f, st, mode = st.rmode) {
  const exponent = e + bitlen(m) - 1, tiny = exponent < f.emin;
  if ((f.N === 16 ? st.fz16 : st.fz) && tiny) { st.flags |= UFC; return zero(s, f); }   // flush to zero: Underflow, not Inexact
  let q = (tiny ? f.emin : exponent) - (f.p - 1), mant, inexact = false;
  const shift = q - e;
  if (shift <= 0) mant = m << BigInt(-shift);
  else {
    const sh = BigInt(shift), rem = m & ((1n << sh) - 1n), half = 1n << (sh - 1n); mant = m >> sh; inexact = rem !== 0n;
    const up = mode === RN ? rem > half || (rem === half && (mant & 1n) === 1n) : mode === RP ? inexact && !s : mode === RM ? inexact && !!s : mode === TA ? rem >= half : false;
    if (up) { mant++; if (mant === 1n << BigInt(f.p)) { mant >>= 1n; q++; } }
    if (mode === RO && inexact) mant |= 1n;   // round to odd: truncated, the last bit set when anything was dropped
  }
  if (tiny && inexact) st.flags |= UFC;
  const biased = mant >> f.frac ? q + (f.p - 1) + f.bias : 0;
  if (biased >= f.expMax) {
    st.flags |= OFC | IXC;
    const toInf = mode === RN || mode === TA || (mode === RP && !s) || (mode === RM && !!s);
    return toInf ? inf(s, f) : (s ? f.sign : 0n) | (BigInt(f.expMax - 1) << f.frac) | f.fracMask;
  }
  if (inexact) st.flags |= IXC;
  return (s ? f.sign : 0n) | (BigInt(biased) << f.frac) | (mant & f.fracMask);
}
/** x + y exactly (both numbers or zeros), as a signed mantissa and exponent */
function sum(sx, mx, ex, sy, my, ey) {
  if (!mx) return { M: sy ? -my : my, e: ey }; if (!my) return { M: sx ? -mx : mx, e: ex };
  const e = Math.min(ex, ey); return { M: (sx ? -mx : mx) * (1n << BigInt(ex - e)) + (sy ? -my : my) * (1n << BigInt(ey - e)), e };
}
const fromSigned = (M, e, f, st) => (M === 0n ? zero(st.rmode === RM ? 1 : 0, f) : round(M < 0n ? 1 : 0, M < 0n ? -M : M, e, f, st));

export function add(a, b, f, st, negateB = false) {
  const x = unpack(a, f, st), y = unpack(b, f, st), n = processNaNs([x, y], f, st); if (n !== null) return n;
  const ys = negateB ? 1 - y.s : y.s;
  if (x.k === 'inf' && y.k === 'inf' && x.s !== ys) return invalid(f, st);
  if (x.k === 'inf') return inf(x.s, f); if (y.k === 'inf') return inf(ys, f);
  if (x.k === 'zero' && y.k === 'zero' && x.s === ys) return zero(x.s, f);
  const r = sum(x.s, x.m ?? 0n, x.e ?? 0, ys, y.m ?? 0n, y.e ?? 0); return fromSigned(r.M, r.e, f, st);
}
export function mul(a, b, f, st) {
  const x = unpack(a, f, st), y = unpack(b, f, st), n = processNaNs([x, y], f, st); if (n !== null) return n;
  const s = x.s ^ y.s;
  if ((x.k === 'inf' && y.k === 'zero') || (x.k === 'zero' && y.k === 'inf')) return invalid(f, st);
  if (x.k === 'inf' || y.k === 'inf') return inf(s, f); if (x.k === 'zero' || y.k === 'zero') return zero(s, f);
  return round(s, x.m * y.m, x.e + y.e, f, st);
}
export function div(a, b, f, st) {
  const x = unpack(a, f, st), y = unpack(b, f, st), n = processNaNs([x, y], f, st); if (n !== null) return n;
  const s = x.s ^ y.s;
  if ((x.k === 'inf' && y.k === 'inf') || (x.k === 'zero' && y.k === 'zero')) return invalid(f, st);
  if (x.k === 'inf' || y.k === 'zero') { if (x.k !== 'inf') st.flags |= DZC; return inf(s, f); }
  if (x.k === 'zero' || y.k === 'inf') return zero(s, f);
  const k = f.p + 3 + Math.max(0, bitlen(y.m) - bitlen(x.m)), num = x.m << BigInt(k), q = num / y.m, r = num % y.m;
  return round(s, (q << 1n) | (r ? 1n : 0n), x.e - y.e - k - 1, f, st);
}
function isqrt(n) { if (n < 2n) return n; let x = 1n << BigInt(Math.ceil(bitlen(n) / 2)); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; } }
export function sqrt(a, f, st) {
  const x = unpack(a, f, st); if (isNaN_(x)) return processNaN(x, f, st);
  if (x.k === 'zero') return zero(x.s, f); if (x.s) return invalid(f, st); if (x.k === 'inf') return inf(0, f);
  let m = x.m, e = x.e; if (e & 1) { m <<= 1n; e -= 1; }
  const k = f.p + 3, M = m << BigInt(2 * k), r = isqrt(M);
  return round(0, (r << 1n) | (r * r !== M ? 1n : 0n), (e - 2 * k) / 2 - 1, f, st);
}
/** FPMulAdd(addend, op1, op2): addend + op1 * op2 with one rounding */
export function fma(addend, op1, op2, f, st) {
  const A = unpack(addend, f, st), X = unpack(op1, f, st), Y = unpack(op2, f, st), infZero = (X.k === 'inf' && Y.k === 'zero') || (X.k === 'zero' && Y.k === 'inf');
  if (A.k === 'qnan' && infZero) return invalid(f, st);
  const n = processNaNs([A, X, Y], f, st); if (n !== null) return n;
  const sP = X.s ^ Y.s, infP = X.k === 'inf' || Y.k === 'inf', zeroP = X.k === 'zero' || Y.k === 'zero';
  if (infZero || (A.k === 'inf' && infP && A.s !== sP)) return invalid(f, st);
  if ((A.k === 'inf' && !A.s) || (infP && !sP)) return inf(0, f); if ((A.k === 'inf' && A.s) || (infP && sP)) return inf(1, f);
  if (A.k === 'zero' && zeroP && A.s === sP) return zero(A.s, f);
  const r = sum(A.s, A.m ?? 0n, A.e ?? 0, sP, zeroP ? 0n : X.m * Y.m, zeroP ? 0 : X.e + Y.e); return fromSigned(r.M, r.e, f, st);
}
/** -1, 0, 1 comparing two non-NaN unpacked values */
function cmp(x, y) {
  if (x.k === 'inf' && y.k === 'inf') return x.s === y.s ? 0 : x.s ? -1 : 1;
  if (x.k === 'inf') return x.s ? -1 : 1; if (y.k === 'inf') return y.s ? 1 : -1;
  const d = sum(x.s, x.m ?? 0n, x.e ?? 0, 1 - y.s, y.m ?? 0n, y.e ?? 0).M;   // x - y
  return d === 0n ? 0 : d < 0n ? -1 : 1;
}
/** FPCompare: NZCV; signaling (FCMPE) raises Invalid for any NaN, quiet (FCMP) only for a signaling one */
export function compare(a, b, f, st, signaling) {
  const x = unpack(a, f, st), y = unpack(b, f, st);
  if (isNaN_(x) || isNaN_(y)) { if (signaling || x.k === 'snan' || y.k === 'snan') st.flags |= IOC; return 0b0011; }
  const c = cmp(x, y); return c === 0 ? 0b0110 : c < 0 ? 0b1000 : 0b0010;
}
/** the vector comparisons (FCMEQ quiet; FCMGE / FCMGT / FACGE / FACGT signaling): true or false */
export function compareLane(a, b, f, st, op) {
  let x = unpack(a, f, st), y = unpack(b, f, st);
  if (isNaN_(x) || isNaN_(y)) { if (op !== 'eq' || x.k === 'snan' || y.k === 'snan') st.flags |= IOC; return false; }
  if (op === 'age' || op === 'agt') { x = { ...x, s: 0 }; y = { ...y, s: 0 }; }
  const c = cmp(x, y); return op === 'eq' ? c === 0 : op === 'ge' || op === 'age' ? c >= 0 : op === 'gt' || op === 'agt' ? c > 0 : op === 'le' ? c <= 0 : c < 0;
}
/** FPMax / FPMin, and the NM forms (a quiet NaN against a number gives the number) */
export function minmax(a, b, f, st, isMax, nm) {
  let x = unpack(a, f, st), y = unpack(b, f, st);
  if (nm) { if (x.k === 'qnan' && !isNaN_(y)) x = { k: 'inf', s: isMax ? 1 : 0, bits: inf(isMax ? 1 : 0, f) }; else if (y.k === 'qnan' && !isNaN_(x)) y = { k: 'inf', s: isMax ? 1 : 0, bits: inf(isMax ? 1 : 0, f) }; }
  const n = processNaNs([x, y], f, st); if (n !== null) return n;
  if (x.k === 'zero' && y.k === 'zero') return zero(isMax ? x.s & y.s : x.s | y.s, f);
  const c = cmp(x, y), pick = (isMax ? c > 0 : c < 0) ? x : y;
  return pick.k === 'zero' ? zero(pick.s, f) : pick.k === 'inf' ? inf(pick.s, f) : round(pick.s, pick.m, pick.e, f, st);
}
/** the magnitude m * 2^e rounded to an integer with `mode` (sign s): { mag, inexact } */
function toIntegral(s, m, e, mode) {
  if (e >= 0) return { mag: m << BigInt(e), inexact: false };
  const sh = BigInt(-e); let mag = m >> sh; const rem = m & ((1n << sh) - 1n), half = 1n << (sh - 1n), inexact = rem !== 0n;
  const up = mode === RN ? rem > half || (rem === half && (mag & 1n) === 1n) : mode === RP ? inexact && !s : mode === RM ? inexact && !!s : mode === TA ? rem >= half : false;
  if (up) mag++; return { mag, inexact };
}
/** FPRoundInt (FRINT*): `exact` raises Inexact when the value changes (FRINTX) */
export function roundInt(a, f, st, mode, exact) {
  const x = unpack(a, f, st); if (isNaN_(x)) return processNaN(x, f, st);
  if (x.k === 'zero') return zero(x.s, f); if (x.k === 'inf') return inf(x.s, f);
  const { mag, inexact } = toIntegral(x.s, x.m, x.e, mode);
  if (exact && inexact) st.flags |= IXC;
  return mag === 0n ? zero(x.s, f) : round(x.s, mag, 0, f, { ...st, flags: 0, fz: false, fz16: false });
}
/** FPToFixed: the value times 2^fbits rounded with `mode` into a width-bit integer (as an unsigned BigInt), saturated with Invalid */
export function toFixed(a, f, st, fbits, width, unsigned, mode) {
  const x = unpack(a, f, st), W = BigInt(width), max = unsigned ? (1n << W) - 1n : (1n << (W - 1n)) - 1n, min = unsigned ? 0n : -(1n << (W - 1n));
  const sat = v => { st.flags |= IOC; return BigInt.asUintN(width, v); };
  if (isNaN_(x)) { st.flags |= IOC; return 0n; }
  if (x.k === 'inf') return sat(x.s ? min : max);
  if (x.k === 'zero') return 0n;
  const { mag, inexact } = toIntegral(x.s, x.m, x.e + fbits, mode), v = x.s ? -mag : mag;
  if (v > max) return sat(max); if (v < min) return sat(min);
  if (inexact) st.flags |= IXC;
  return BigInt.asUintN(width, v);
}
/** FixedToFP: the integer (a signed BigInt) / 2^fbits rounded into f */
export function fromFixed(v, fbits, f, st, mode = st.rmode) { if (v === 0n) return 0n; return round(v < 0n ? 1 : 0, v < 0n ? -v : v, -fbits, f, st, mode); }
/** FPConvert between single and double */
export function convert(a, from, to, st, mode = st.rmode) {
  const x = unpack(a, from, st);
  if (isNaN_(x)) {
    if (x.k === 'snan') st.flags |= IOC; if (st.dn) return to.dnan;
    const frac = a & from.fracMask, payload = to.frac >= from.frac ? frac << (to.frac - from.frac) : frac >> (from.frac - to.frac);
    return (x.s ? to.sign : 0n) | to.inf | to.qbit | payload;
  }
  if (x.k === 'zero') return zero(x.s, to); if (x.k === 'inf') return inf(x.s, to);
  return round(x.s, x.m, x.e, to, st, mode);
}
export const negate = (bits, f) => bits ^ f.sign;
export const MODE = { RN, RP, RM, RZ, TA, RO };
/** FPMulX (FMULX): FPMul, except that infinity times zero is 2.0 with the sign of the product */
export function mulx(a, b, f, st) {
  const x = unpack(a, f, st), y = unpack(b, f, st), n = processNaNs([x, y], f, st); if (n !== null) return n;
  if ((x.k === 'inf' && y.k === 'zero') || (x.k === 'zero' && y.k === 'inf')) return (x.s ^ y.s ? f.sign : 0n) | (BigInt(f.bias + 1) << f.frac);
  return mulRest(x, y, f, st);
}
function mulRest(x, y, f, st) {
  const s = x.s ^ y.s;
  if (x.k === 'inf' || y.k === 'inf') return inf(s, f); if (x.k === 'zero' || y.k === 'zero') return zero(s, f);
  return round(s, x.m * y.m, x.e + y.e, f, st);
}

// ---- the reciprocal and reciprocal square root estimates and steps (FRECPE, FRSQRTE, FRECPX, FRECPS, FRSQRTS; URECPE, URSQRTE): Arm's FPRecipEstimate,
// FPRSqrtEstimate, FPRecpX, FPRecipStepFused, FPRSqrtStepFused, RecipEstimate and RecipSqrtEstimate, bit for bit (FPCR.AH = 0, so no FEAT_RPRES increased
// precision). The ordinary interpreter path (engine/neon.js) calls them too, with the default FPCR and its flags dropped: an estimate is a table, not an
// approximation, so both paths answer the same bits as the hardware.
/** RecipEstimate(a): a in 256..511 (0.5 <= x < 1 in steps of 1/512), the estimate in 256..511 */
const RECIP = Array.from({ length: 512 }, (_, a) => { if (a < 256) return 0; const b = Math.floor(2 ** 19 / (a * 2 + 1)); return (b + 1) >> 1; });
/** RecipSqrtEstimate(a): a in 128..511 (0.25 <= x < 1), the estimate in 256..511 */
const RSQRT = Array.from({ length: 512 }, (_, a0) => {
  if (a0 < 128) return 0;
  const a = a0 < 256 ? a0 * 2 + 1 : (((a0 >> 1) << 1) + 1) * 2; let b = 512;
  while (a * (b + 1) * (b + 1) < 2 ** 28) b++;
  return (b + 1) >> 1;
});
export const recipEstimateInt = a => RECIP[a], rsqrtEstimateInt = a => RSQRT[a];
const M52 = (1n << 52n) - 1n;
/** the operand's fraction widened to 52 bits, and its biased exponent */
const fraction52 = (bits, f) => ({ fraction: (bits & f.fracMask) << (52n - f.frac), exp: Number((bits >> f.frac) & BigInt(f.expMax)) });
const maxNormal = (s, f) => (s ? f.sign : 0n) | (BigInt(f.expMax - 1) << f.frac) | f.fracMask;
/** FPRecipEstimate (FRECPE) */
export function recipEstimate(a, f, st) {
  const x = unpack(a, f, st);
  if (isNaN_(x)) return processNaN(x, f, st);
  if (x.k === 'inf') return zero(x.s, f);
  if (x.k === 'zero') { st.flags |= DZC; return inf(x.s, f); }
  const top = x.e + bitlen(x.m) - 1;   // floor(log2 |value|)
  if (top < -(1 << (f.E - 1))) {   // the reciprocal overflows
    const toInf = st.rmode === RN ? true : st.rmode === RP ? !x.s : st.rmode === RM ? !!x.s : false;
    st.flags |= OFC | IXC; return toInf ? inf(x.s, f) : maxNormal(x.s, f);
  }
  if ((f.N === 16 ? st.fz16 : st.fz) && top >= f.bias - 1) { st.flags |= UFC; return zero(x.s, f); }   // the result would be subnormal: flushed to zero
  let { fraction, exp } = fraction52(a, f);
  if (exp === 0) { if (!((fraction >> 51n) & 1n)) { exp = -1; fraction = (fraction << 2n) & M52; } else fraction = (fraction << 1n) & M52; }
  let resultExp = 2 * f.bias - 1 - exp, frac = BigInt(RECIP[0x100 | Number(fraction >> 44n)] & 0xff) << 44n;
  if (resultExp === 0) frac = (1n << 51n) | (frac >> 1n);
  else if (resultExp === -1) { frac = (1n << 50n) | (frac >> 2n); resultExp = 0; }
  return (x.s ? f.sign : 0n) | (BigInt(resultExp) << f.frac) | (frac >> (52n - f.frac));
}
/** FPRSqrtEstimate (FRSQRTE) */
export function rsqrtEstimate(a, f, st) {
  const x = unpack(a, f, st);
  if (isNaN_(x)) return processNaN(x, f, st);
  if (x.k === 'zero') { st.flags |= DZC; return inf(x.s, f); }
  if (x.s) return invalid(f, st);
  if (x.k === 'inf') return 0n;
  let { fraction, exp } = fraction52(a, f);
  if (exp === 0) { while (!((fraction >> 51n) & 1n)) { fraction = (fraction << 1n) & M52; exp--; } fraction = (fraction << 1n) & M52; }
  const scaled = exp & 1 ? 0x80 | Number(fraction >> 45n) : 0x100 | Number(fraction >> 44n), resultExp = Math.floor((3 * f.bias - 1 - exp) / 2);
  return (BigInt(resultExp) << f.frac) | (BigInt(RSQRT[scaled] & 0xff) << (f.frac - 8n));
}
/** FPRecpX (FRECPX): the exponent inverted, the fraction cleared */
export function recpX(a, f, st) {
  const x = unpack(a, f, st);
  if (isNaN_(x)) return processNaN(x, f, st);
  const exp = Number((a >> f.frac) & BigInt(f.expMax)), sign = x.s ? f.sign : 0n;
  return sign | (BigInt(exp === 0 ? f.expMax - 1 : ~exp & f.expMax) << f.frac);
}
/** FPRecipStepFused (FRECPS, 2 - a*b) and FPRSqrtStepFused (FRSQRTS, (3 - a*b) / 2), each rounded once; the first operand is negated before its NaN is chosen */
export function stepFused(a, b, f, st, rsqrt) {
  const X = unpack(negate(a, f), f, st), Y = unpack(b, f, st), n = processNaNs([X, Y], f, st); if (n !== null) return n;
  if ((X.k === 'inf' && Y.k === 'zero') || (X.k === 'zero' && Y.k === 'inf')) return rsqrt ? (BigInt(f.bias) << f.frac) | f.qbit : BigInt(f.bias + 1) << f.frac;   // 1.5 or 2.0
  if (X.k === 'inf' || Y.k === 'inf') return inf(X.s ^ Y.s, f);
  const zeroP = X.k === 'zero' || Y.k === 'zero', r = sum(0, rsqrt ? 3n : 1n, rsqrt ? 0 : 1, X.s ^ Y.s, zeroP ? 0n : X.m * Y.m, zeroP ? 0 : X.e + Y.e);
  return fromSigned(r.M, rsqrt ? r.e - 1 : r.e, f, st);
}
