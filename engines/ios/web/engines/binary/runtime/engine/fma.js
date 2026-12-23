// Fused multiply-add with ONE rounding, as the arm64 FMADD / FMSUB / FNMADD / FNMSUB and FMLA / FMLS instructions and libm's fma / fmaf compute it.
// Double: Boldo and Melquiond's emulation ("Emulation of FMA and correctly rounded sums: proved algorithms using rounding to odd", IEEE TC 2008,
// algorithm 5.4): the exact product a*b = uh + ul (Dekker's TwoProduct), the exact sum c + uh = th + tl (TwoSum), then RN(th + RO(tl + ul)) where RO is
// rounding to odd, which is correct when nothing overflows or underflows. Outside that range (huge or tiny operands, or a result near the subnormals) the
// exact BigInt computation answers. Single: a product of two binary32 values is exact in binary64, and a binary64 sum rounded to odd and then to binary32
// rounds once (53 >= 2 * 24 + 2).
const SPLIT = 134217729;   // 2^27 + 1
const view = new DataView(new ArrayBuffer(8));
const bitsOf = x => { view.setFloat64(0, x); return view.getBigUint64(0); };
const fromBits = b => { view.setBigUint64(0, BigInt.asUintN(64, b)); return view.getFloat64(0); };
// the neighbor of s on the side of e (s inexact, e the sign of the error), used to make the last bit odd
const toward = (s, e) => fromBits(bitsOf(s) + ((s > 0) === (e > 0) ? 1n : -1n));
const roundToOdd = (x, y) => {
  const s = x + y, bb = s - x, err = (x - (s - bb)) + (y - bb);
  if (err === 0 || !Number.isFinite(s)) return s;
  return (bitsOf(s) & 1n) ? s : toward(s, err);
};
/** a*b + c rounded once, by BigInt arithmetic (any finite operands) */
export function fmaExact(a, b, c) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || a === 0 || b === 0) return a * b + c;
  const dec = x => { const bits = bitsOf(x), e = Number((bits >> 52n) & 0x7ffn), f = bits & 0xfffffffffffffn, m = e ? f | (1n << 52n) : f; return { m: x < 0 ? -m : m, e: (e || 1) - 1075 }; };
  const A = dec(a), B = dec(b), C = c === 0 ? { m: 0n, e: 0 } : dec(c);
  let pm = A.m * B.m, pe = A.e + B.e, cm = C.m, ce = C.e;
  const e = Math.min(pe, ce); pm <<= BigInt(pe - e); cm <<= BigInt(ce - e); const sum = pm + cm;
  if (sum === 0n) return a * b + c;   // an exact zero takes the sign the plain expression gives it
  const neg = sum < 0n, mag = neg ? -sum : sum, top = mag.toString(2).length + e;
  const keepExp = Math.max(top - 53, -1074), sh = keepExp - e; let q;
  if (sh <= 0) q = mag << BigInt(-sh); else { q = mag >> BigInt(sh); const r = mag - (q << BigInt(sh)), half = 1n << BigInt(sh - 1); if (r > half || (r === half && (q & 1n))) q++; }
  const v = Number(q) * 2 ** keepExp; return neg ? -v : v;
}
/** a*b + c in binary64, rounded once */
export function fma(a, b, c) {
  const p = a * b;
  if (!Number.isFinite(p) || !Number.isFinite(c) || a === 0 || b === 0) return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && a !== 0 && b !== 0 ? fmaExact(a, b, c) : p + c;
  const ap = Math.abs(p), ac = Math.abs(c);
  if (ap > 2 ** 1000 || ap < 2 ** -960 || ac > 2 ** 1000 || Math.abs(a) > 2 ** 995 || Math.abs(b) > 2 ** 995 || (c !== 0 && ac < 2 ** -960)) return fmaExact(a, b, c);
  const ca = SPLIT * a, ah = ca - (ca - a), al = a - ah, cb = SPLIT * b, bh = cb - (cb - b), bl = b - bh;
  const ul = ((ah * bh - p) + ah * bl + al * bh) + al * bl;   // a*b = p + ul exactly
  const th = c + p, bb = th - c, tl = (c - (th - bb)) + (p - bb);   // c + p = th + tl exactly
  const z = th + roundToOdd(tl, ul);
  return Math.abs(z) < 2 ** -960 ? fmaExact(a, b, c) : z;
}
/** a*b + c in binary32 (the operands are binary32 values), rounded once */
export function fmaf(a, b, c) { return Math.fround(roundToOdd(c, a * b)); }
