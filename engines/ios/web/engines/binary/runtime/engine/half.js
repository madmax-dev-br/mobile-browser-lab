// IEEE binary16 for the interpreter's half-precision forms (macho adaptation; engine/cpu.js): bits <-> numbers, rounding to nearest even (with a sticky
// residual so that a double that is exactly a half tie but stands for a value just above or below it rounds as the exact value would), and NaN conversion
// between formats as Arm's FPConvertNaN does (the sign kept, the fraction's top bits kept, the result quiet).
const dv = new DataView(new ArrayBuffer(8));

export function halfToNumber(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1024 + m) * 2 ** (e - 25);
}
/** v (a double; NaN gives the default NaN 0x7e00) rounded to binary16, ties to even; `sticky` is the sign of what v leaves out of the exact value (0: v is exact). */
export function numberToHalf(v, sticky = 0) {
  if (Number.isNaN(v)) return 0x7e00;
  const sign = v < 0 || Object.is(v, -0) ? 0x8000 : 0, a = Math.abs(v), st = sign ? -sticky : sticky;
  if (a === Infinity) return sign | 0x7c00;
  if (a === 0) return sign;
  dv.setFloat64(0, a); const e = Math.max(((dv.getUint16(0) >> 4) & 0x7ff) - 1023, -14), quantum = 2 ** (e - 10), q = a / quantum;   // exact: a power of two
  let r = Math.floor(q); const frac = q - r;
  if (frac > 0.5 || (frac === 0.5 && (st > 0 || (st === 0 && r % 2 === 1)))) r++;
  if (r === 0) return sign;
  let exp = e, mant = r; if (mant >= 2048) { mant /= 2; exp++; }
  if (mant < 1024) return sign | mant;   // subnormal (exp is -14)
  if (exp > 15) return sign | 0x7c00;
  return sign | ((exp + 15) << 10) | (mant - 1024);
}
/** A NaN's bits converted from `from` to `to` bits wide (16, 32, 64): Arm's FPConvertNaN. */
export function convertNaN(bits, from, to) {
  const B = BigInt, fracBits = { 16: 10n, 32: 23n, 64: 52n }, sign = (B(bits) >> B(from - 1)) & 1n, frac = B(bits) & ((1n << fracBits[from]) - 1n);
  const shifted = fracBits[to] >= fracBits[from] ? frac << (fracBits[to] - fracBits[from]) : frac >> (fracBits[from] - fracBits[to]);
  const exp = (1n << B(to - 1)) - (1n << fracBits[to]);   // all exponent bits
  return (sign << B(to - 1)) | exp | (1n << (fracBits[to] - 1n)) | shifted;
}
