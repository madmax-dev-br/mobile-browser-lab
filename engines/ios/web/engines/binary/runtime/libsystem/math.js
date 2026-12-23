// libm (libsystem_m) and the compiler-rt helpers libSystem re-exports (__udivti3 and friends, 128-bit integers in X0:X1).
// Exact where IEEE 754 defines one result: sqrt, fabs, floor, ceil, trunc, round, rint/nearbyint, fmod, remainder, copysign, fmin/fmax, fdim, fma, frexp, ldexp/scalbn,
// modf, nextafter, ilogb/logb, the conversions. Transcendental functions (sin, cos, exp, log, pow, atan2, cbrt, hypot, ...) delegate to JavaScript's Math, which in
// V8 is a port of fdlibm (<= 1 ulp): close to Apple's libm but NOT guaranteed bit-identical with it; the float variants round that double result to float once.
// The special functions (erf, erfc, lgamma, tgamma, the Bessel functions) are FreeBSD msun's, ported (libsystem/msun.js); their float variants are the
// double function rounded to float, as Apple's lgammaf_r and tgammaf are (tests/src/special-math.c measures the distance to Apple's libm in ulps).
import { msun } from './msun.js';
import { fpHostCall } from './fp-host.js';
import { fma, fmaf } from '../engine/fma.js';   // one rounding, as the FMADD instruction (engine/fma.js)
const D = c => c.getD(0), D1 = c => c.getD(1), F = c => c.getS(0), F1 = c => c.getS(1);
const view = new DataView(new ArrayBuffer(8));
const bitsOf = x => { view.setFloat64(0, x); return view.getBigUint64(0); };
const fromBits = b => { view.setBigUint64(0, BigInt.asUintN(64, b)); return view.getFloat64(0); };
function rint(x) { if (!Number.isFinite(x) || Math.abs(x) >= 2 ** 52) return x; const r = Math.round(x), d = r - x; const v = d === 0.5 && r % 2 !== 0 ? r - 1 : r; return v === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : v; }
function roundAway(x) { if (!Number.isFinite(x)) return x; const t = Math.trunc(x), r = Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t; return r === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : r; }
function frexp(x) { if (x === 0 || !Number.isFinite(x)) return [x, 0]; let b = bitsOf(x), e = Number((b >> 52n) & 0x7ffn); if (e === 0) { const m = x * 2 ** 64; b = bitsOf(m); e = Number((b >> 52n) & 0x7ffn) - 64; } else e = e; const exp = e - 1022; const frac = fromBits((b & ~(0x7ffn << 52n)) | (1022n << 52n)); return [frac, exp]; }
function ldexp(x, n) { if (x === 0 || !Number.isFinite(x)) return x; n = Math.max(-2200, Math.min(2200, n)); while (n > 1000) { x *= 2 ** 1000; n -= 1000; } while (n < -1000) { const step = Math.max(n, -1000); if (step === n) break; x *= 2 ** -1000; n += 1000; } if (n < -1022) { const [f, e] = frexp(x); return exactScale(f, e + n); } return x * 2 ** n; }
function exactScale(frac, exp) { /* frac in [0.5,1), result frac*2^exp rounded once (subnormal range) */ const m = BigInt(Math.round(frac * 2 ** 53)) * (frac < 0 ? 1n : 1n); const neg = frac < 0; let mm = neg ? -m : m; const shift = -1074 - (exp - 53); if (shift <= 0) return (neg ? -1 : 1) * Number(mm) * 2 ** (exp - 53); const q = mm >> BigInt(shift), r = mm - (q << BigInt(shift)), half = 1n << BigInt(shift - 1); let v = q; if (r > half || (r === half && (q & 1n))) v++; return (neg ? -1 : 1) * Number(v) * 2 ** -1074; }
const fmin = (a, b) => Number.isNaN(a) ? b : Number.isNaN(b) ? a : a === 0 && b === 0 ? (Object.is(a, -0) || Object.is(b, -0) ? -0 : 0) : Math.min(a, b);
const fmax = (a, b) => Number.isNaN(a) ? b : Number.isNaN(b) ? a : a === 0 && b === 0 ? (Object.is(a, 0) || Object.is(b, 0) ? 0 : -0) : Math.max(a, b);
function remainder(x, y) { if (!Number.isFinite(x) || Number.isNaN(y) || y === 0) return NaN; if (!Number.isFinite(y)) return x; const r = x % y, ay = Math.abs(y), ar = Math.abs(r); let out = r; if (ar > ay / 2 || (ar === ay / 2 && (Math.trunc(x / y) % 2 !== 0))) out = r - Math.sign(r) * ay; return out === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : out; }
// sin(pi t) and cos(pi t) for |t| <= 1/4, with pi in two parts (pi * t = a + b, b the product's rounding error and pi's tail), so the result is within
// one ulp of macOS's; at t = 1/4 macOS's value (0x3fe6a09e667f3bcc, measured)
const PI_LO = 1.2246467991473532e-16;
const twoProd = (x, y) => { const p = x * y, s = 134217729 * x, xh = s - (s - x), xl = x - xh, u = 134217729 * y, yh = u - (u - y), yl = y - yh; return [p, ((xh * yh - p) + xh * yl + xl * yh) + xl * yl]; };
const QUARTER = 0.7071067811865475;
function sinPiSmall(t) { if (Math.abs(t) === 0.25) return t < 0 ? -QUARTER : QUARTER; const [a, e] = twoProd(Math.PI, t), b = e + PI_LO * t; return Math.sin(a) + b * Math.cos(a); }
function cosPiSmall(t) { if (Math.abs(t) === 0.25) return QUARTER; const [a, e] = twoProd(Math.PI, t), b = e + PI_LO * t; return Math.cos(a) - b * Math.sin(a); }
function sinpi(x) {
  if (!Number.isFinite(x)) return NaN; const ax = Math.abs(x), r = ax % 2, n = Math.round(2 * r), t = r - n / 2;
  const v = [() => sinPiSmall(t), () => cosPiSmall(t), () => -sinPiSmall(t), () => -cosPiSmall(t), () => sinPiSmall(t)][n]();
  return v === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : x < 0 ? -v : v;
}
function cospi(x) {
  if (!Number.isFinite(x)) return NaN; const r = Math.abs(x) % 2, n = Math.round(2 * r), t = r - n / 2;
  const v = [() => cosPiSmall(t), () => -sinPiSmall(t), () => -cosPiSmall(t), () => sinPiSmall(t), () => cosPiSmall(t)][n]();
  return v === 0 ? 0 : v;
}
function tanpi(x) {
  if (!Number.isFinite(x)) return NaN; const neg = x < 0 || Object.is(x, -0), ax = Math.abs(x), r = ax % 1, odd = Math.floor(ax) % 2 === 1;
  let v;
  if (r === 0) v = odd ? -0 : 0;
  else if (r === 0.5) v = odd ? -Infinity : Infinity;
  else { const s = r < 0.5 ? r : 1 - r, m = s === 0.25 ? 1 : s < 0.25 ? sinPiSmall(s) / cosPiSmall(s) : cosPiSmall(0.5 - s) / sinPiSmall(0.5 - s); v = r < 0.5 ? m : -m; }
  return neg ? -v : v;
}
function nextafterf(x, y) {
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN; if (x === y) return y; if (x === 0) return y > 0 ? 2 ** -149 : -(2 ** -149);
  const v = new DataView(new ArrayBuffer(4)); v.setFloat32(0, x); const b = v.getUint32(0); v.setUint32(0, (x < y) === (x > 0) ? b + 1 : b - 1); return v.getFloat32(0);
}
function nextafter(x, y) { if (Number.isNaN(x) || Number.isNaN(y)) return NaN; if (x === y) return y; if (x === 0) return y > 0 ? 2 ** -1074 : -(2 ** -1074); let b = bitsOf(x); b = (x < y) === (x > 0) ? b + 1n : b - 1n; return fromBits(b); }

export function addMath(lib, data) {
  const before = new Set(Object.keys(lib));
  const d1 = (name, fn) => { lib[name] = (p, c) => ({ double: fn(D(c)) }); lib[name + 'f'] = (p, c) => ({ float: Math.fround(fn(F(c))) }); };
  const d2 = (name, fn) => { lib[name] = (p, c) => ({ double: fn(D(c), D1(c)) }); lib[name + 'f'] = (p, c) => ({ float: Math.fround(fn(F(c), F1(c))) }); };
  for (const name of ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'exp', 'expm1', 'log', 'log2', 'log10', 'log1p', 'cbrt']) d1(name, Math[name]);
  d1('exp2', x => 2 ** x); d1('sqrt', Math.sqrt); d1('fabs', Math.abs); d1('floor', Math.floor); d1('ceil', Math.ceil); d1('trunc', Math.trunc); d1('round', roundAway); d1('rint', rint); d1('nearbyint', rint);
  d1('logb', x => x === 0 ? -Infinity : !Number.isFinite(x) ? Math.abs(x) : frexp(x)[1] - 1);
  d2('atan2', Math.atan2); d2('pow', Math.pow); d2('hypot', Math.hypot); d2('fmod', (a, b) => a % b); d2('remainder', remainder); d2('fmin', fmin); d2('fmax', fmax); d2('fdim', (a, b) => Number.isNaN(a) || Number.isNaN(b) ? NaN : a > b ? a - b : 0); d2('nextafter', nextafter);
  lib.nextafterf = (p, c) => ({ float: nextafterf(F(c), F1(c)) });   // one float ulp (the double form rounded to float would not move)
  d2('copysign', (a, b) => { const s = bitsOf(b) >> 63n; const m = bitsOf(a) & ~(1n << 63n); return fromBits(m | (s << 63n)); });
  lib.fma = (p, c) => ({ double: fma(D(c), D1(c), c.getD(2)) });
  lib.fmaf = (p, c) => ({ float: fmaf(F(c), F1(c), c.getS(2)) });
  lib.__sincos_stret = (p, c) => { const x = D(c); c.setD(1, Math.cos(x)); return { double: Math.sin(x) }; };
  lib.__sincosf_stret = (p, c) => { const x = F(c); c.setS(1, Math.fround(Math.cos(x))); return { float: Math.fround(Math.sin(x)) }; };
  lib.__exp10 = (p, c) => ({ double: Math.pow(10, D(c)) });
  lib.__exp10f = (p, c) => ({ float: Math.fround(Math.pow(10, F(c))) });
  // __sinpi / __cospi / __tanpi: the argument is reduced exactly (x mod 2, then to the nearest quarter period), so the integers and half-integers give
  // their exact values with macOS's signs (tests/src/math-gaps.c): sinpi of an integer is a zero with x's sign, cospi of a half-integer is +0, tanpi of an
  // integer is a zero whose sign is x's flipped for odd integers, of a half-integer an infinity (+ for an even integer part, flipped for x < 0)
  lib.__sinpi = (p, c) => ({ double: sinpi(D(c)) }); lib.__sinpif = (p, c) => ({ float: Math.fround(sinpi(F(c))) });
  lib.__cospi = (p, c) => ({ double: cospi(D(c)) }); lib.__cospif = (p, c) => ({ float: Math.fround(cospi(F(c))) });
  lib.__tanpi = (p, c) => ({ double: tanpi(D(c)) }); lib.__tanpif = (p, c) => ({ float: Math.fround(tanpi(F(c))) });
  // the exported __sincos family (the header inlines them over the _stret forms): results through the two pointers, or in d0/d1 (s0/s1)
  const put64 = (p, a, v) => { view.setFloat64(0, v); p.memory.write64(a, view.getBigUint64(0)); }, put32 = (p, a, v) => { view.setFloat32(0, v); p.memory.writeU32(a, view.getUint32(0)); };
  lib.__sincos = (p, c) => { const x = D(c); put64(p, n0(c), Math.sin(x)); put64(p, Number(c.x[1] & 0x00ffffffffffffffn), Math.cos(x)); };
  lib.__sincosf = (p, c) => { const x = F(c); put32(p, n0(c), Math.fround(Math.sin(x))); put32(p, Number(c.x[1] & 0x00ffffffffffffffn), Math.fround(Math.cos(x))); };
  lib.__sincospi = (p, c) => { const x = D(c); put64(p, n0(c), sinpi(x)); put64(p, Number(c.x[1] & 0x00ffffffffffffffn), cospi(x)); };
  lib.__sincospif = (p, c) => { const x = F(c); put32(p, n0(c), Math.fround(sinpi(x))); put32(p, Number(c.x[1] & 0x00ffffffffffffffn), Math.fround(cospi(x))); };
  lib.__sincospi_stret = (p, c) => { const x = D(c), s = sinpi(x), k = cospi(x); c.setD(0, s); c.setD(1, k); };
  lib.__sincospif_stret = (p, c) => { const x = F(c), s = Math.fround(sinpi(x)), k = Math.fround(cospi(x)); c.setS(0, s); c.setS(1, k); };
  // the classification functions behind the header's macros (long double is double on arm64). Measured on macOS: the exported __isnormal* forms (and
  // __inline_isnormal*) answer 1 for a subnormal too (finite and not zero); __fpclassify* tells subnormals apart (FP_SUBNORMAL)
  const FP = { NAN: 1, INFINITE: 2, ZERO: 3, NORMAL: 4, SUBNORMAL: 5 };
  const classify = (x, min) => (Number.isNaN(x) ? FP.NAN : !Number.isFinite(x) ? FP.INFINITE : x === 0 ? FP.ZERO : Math.abs(x) < min ? FP.SUBNORMAL : FP.NORMAL);
  for (const [suffix, get, min] of [['d', D, 2 ** -1022], ['l', D, 2 ** -1022], ['f', F, 2 ** -126]]) {
    lib['__fpclassify' + suffix] = (p, c) => classify(get(c), min);
    for (const pre of ['__', '__inline_']) {
      lib[pre + 'isfinite' + suffix] = (p, c) => (Number.isFinite(get(c)) ? 1 : 0); lib[pre + 'isinf' + suffix] = (p, c) => { const x = get(c); return !Number.isFinite(x) && !Number.isNaN(x) ? 1 : 0; };
      lib[pre + 'isnan' + suffix] = (p, c) => (Number.isNaN(get(c)) ? 1 : 0); lib[pre + 'isnormal' + suffix] = (p, c) => { const x = get(c); return Number.isFinite(x) && x !== 0 ? 1 : 0; };
      lib[pre + 'signbit' + suffix] = suffix === 'f' ? (p, c) => c.vview.getUint32(0, true) >>> 31 : (p, c) => Number(c.vview.getBigUint64(0, true) >> 63n);   // the sign bit, NaN's too
    }
  }
  lib.__math_errhandling = () => 2;   // MATH_ERREXCEPT, as macOS: errno is not set
  lib.ldexp = lib.scalbn = (p, c) => ({ double: ldexp(D(c), Number(BigInt.asIntN(32, c.x[0]))) });
  lib.ldexpf = lib.scalbnf = (p, c) => ({ float: Math.fround(ldexp(F(c), Number(BigInt.asIntN(32, c.x[0])))) });
  lib.frexpl = (p, c) => lib.frexp(p, c);   // long double is double on arm64 Darwin
  lib.frexp = (p, c) => { const [f, e] = frexp(D(c)); p.memory.setInt32(Number(c.x[0]), e); return { double: f }; };
  lib.frexpf = (p, c) => { const [f, e] = frexp(F(c)); p.memory.setInt32(Number(c.x[0]), e); return { float: f }; };
  lib.modf = (p, c) => { const x = D(c), i = Number.isFinite(x) ? Math.trunc(x) : x; p.memory.setFloat64(Number(c.x[0]), i); return { double: Number.isFinite(x) ? (x - i === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : x - i) : Number.isNaN(x) ? x : (x < 0 ? -0 : 0) }; };
  lib.modff = (p, c) => { const x = F(c), i = Number.isFinite(x) ? Math.trunc(x) : x; p.memory.setFloat32(Number(c.x[0]), i); const neg = x < 0 || Object.is(x, -0), fr = Number.isNaN(x) ? x : Number.isFinite(x) ? x - i : 0; return { float: fr === 0 ? (neg ? -0 : 0) : fr }; };   // the fraction has x's sign (also a zero one)
  lib.ilogb = (p, c) => { const x = D(c); return BigInt.asUintN(64, BigInt(x === 0 ? -2147483648 : Number.isNaN(x) ? -2147483648 : !Number.isFinite(x) ? 2147483647 : frexp(x)[1] - 1)); };
  const toInt = (v) => BigInt.asUintN(64, BigInt(Number.isFinite(v) && Math.abs(v) < 2 ** 63 ? v : -(2 ** 63)));
  lib.lround = lib.llround = (p, c) => toInt(roundAway(D(c))); lib.lroundf = lib.llroundf = (p, c) => toInt(roundAway(F(c)));
  lib.lrint = lib.llrint = (p, c) => toInt(rint(D(c))); lib.lrintf = lib.llrintf = (p, c) => toInt(rint(F(c)));
  lib.nan = () => ({ double: NaN }); lib.nanf = () => ({ float: NaN });
  // ---- msun's special functions
  for (const name of ['erf', 'erfc', 'tgamma', 'j0', 'j1', 'y0', 'y1']) { lib[name] = (p, c) => ({ double: msun[name](D(c)) }); lib[name + 'f'] = (p, c) => ({ float: Math.fround(msun[name](F(c))) }); }
  lib.jn = (p, c) => ({ double: msun.jn(Number(BigInt.asIntN(32, c.x[0])), D(c)) }); lib.jnf = (p, c) => ({ float: Math.fround(msun.jn(Number(BigInt.asIntN(32, c.x[0])), F(c))) });
  lib.yn = (p, c) => ({ double: msun.yn(Number(BigInt.asIntN(32, c.x[0])), D(c)) }); lib.ynf = (p, c) => ({ float: Math.fround(msun.yn(Number(BigInt.asIntN(32, c.x[0])), F(c))) });
  // Apple's lgamma_r leaves the sign untouched for +-0, +-inf and NaN (msun sets it): measured by tests/src/special-math.c
  const untouched = x => x === 0 || !Number.isFinite(x);
  const lgammaR = (p, c, x, float) => { const r = msun.lgamma_r(x); if (n0(c) && !untouched(x)) p.memory.setInt32(n0(c), r.sign); return float ? { float: Math.fround(r.value) } : { double: r.value }; };
  const n0 = c => Number(c.x[0] & 0x00ffffffffffffffn);
  lib.lgamma_r = (p, c) => lgammaR(p, c, D(c), false); lib.lgammaf_r = (p, c) => lgammaR(p, c, F(c), true);
  // lgamma / lgammaf set the global signgam (a data symbol of libSystem)
  let signgam = 0; data.signgam = pp => signgam ||= (() => { const a = pp.malloc(8); pp.memory.fill(a, 0, 8); return a; })();
  const lgammaG = (p, x, float) => { const r = msun.lgamma_r(x); if (!untouched(x)) p.memory.setInt32(data.signgam(p), r.sign); return float ? { float: Math.fround(r.value) } : { double: r.value }; };
  lib.lgamma = (p, c) => lgammaG(p, D(c), false); lib.lgammaf = (p, c) => lgammaG(p, F(c), true);
  // ---- compiler-rt: 128-bit integer helpers (arguments and results in X0:X1, low half first)
  const u128 = (c, i) => (c.x[i] & ((1n << 64n) - 1n)) | (c.x[i + 1] << 64n), s128 = (c, i) => BigInt.asIntN(128, u128(c, i));
  const pair = v => { const w = BigInt.asUintN(128, v); return { pair: [w & ((1n << 64n) - 1n), w >> 64n] }; };
  const div0 = what => { throw new Error(`${what}: division by zero (SIGFPE does not exist on arm64; compiler-rt's helper traps)`); };
  lib.__udivti3 = (p, c) => { const b = u128(c, 2); if (!b) div0('__udivti3'); return pair(u128(c, 0) / b); };
  lib.__umodti3 = (p, c) => { const b = u128(c, 2); if (!b) div0('__umodti3'); return pair(u128(c, 0) % b); };
  lib.__divti3 = (p, c) => { const b = s128(c, 2); if (!b) div0('__divti3'); return pair(s128(c, 0) / b); };
  lib.__modti3 = (p, c) => { const b = s128(c, 2); if (!b) div0('__modti3'); return pair(s128(c, 0) % b); };
  lib.__udivmodti4 = (p, c) => { const a = u128(c, 0), b = u128(c, 2); if (!b) div0('__udivmodti4'); const rem = Number(c.x[4]); if (rem) { const r = a % b; p.memory.write64(rem, r & ((1n << 64n) - 1n)); p.memory.write64(rem + 8, r >> 64n); } return pair(a / b); };
  lib.__multi3 = (p, c) => pair(u128(c, 0) * u128(c, 2));
  lib.__muloti4 = (p, c) => { const r = s128(c, 0) * s128(c, 2), ov = BigInt.asIntN(128, r) !== r; p.memory.setInt32(Number(c.x[4]), ov ? 1 : 0); return pair(r); };
  const roundToDouble = v => { const neg = v < 0n, m = neg ? -v : v; if (m < (1n << 53n)) return Number(v); const bl = m.toString(2).length, sh = bl - 53, q = m >> BigInt(sh), r = m - (q << BigInt(sh)), half = 1n << BigInt(sh - 1); let k = q; if (r > half || (r === half && (q & 1n))) k++; const out = Number(k) * 2 ** sh; return neg ? -out : out; };
  lib.__floattidf = (p, c) => ({ double: roundToDouble(s128(c, 0)) }); lib.__floatuntidf = (p, c) => ({ double: roundToDouble(u128(c, 0)) });
  lib.__floattisf = (p, c) => ({ float: Math.fround(roundToDouble(s128(c, 0))) }); lib.__floatuntisf = (p, c) => ({ float: Math.fround(roundToDouble(u128(c, 0))) });   // double then float can round twice: noted in the header (rare: needs > 2^53 with a tie at float precision)
  const fix = (x, signed) => { if (Number.isNaN(x)) return 0n; const t = Math.trunc(x), lo = signed ? -(2 ** 127) : 0, hi = signed ? 2 ** 127 : 2 ** 128; if (t <= lo) return signed ? -(1n << 127n) : 0n; if (t >= hi) return signed ? (1n << 127n) - 1n : (1n << 128n) - 1n; return BigInt(t); };
  lib.__fixdfti = (p, c) => pair(fix(D(c), true)); lib.__fixunsdfti = (p, c) => pair(fix(D(c), false)); lib.__fixsfti = (p, c) => pair(fix(F(c), true)); lib.__fixunssfti = (p, c) => pair(fix(F(c), false));
  // the precise floating-point mode: each libm function marks the flags it would raise as not counted (libsystem/fp-host.js)
  // ---- long double is double on arm64 (both in d registers): each <f>l is its double form (measured: macOS answers them alike, tests/src/math-more.c)
  for (const name of ['acos', 'acosh', 'asin', 'asinh', 'atan', 'atan2', 'atanh', 'cbrt', 'ceil', 'copysign', 'cos', 'cosh', 'erf', 'erfc', 'exp', 'exp2', 'expm1', 'fabs', 'fdim',
    'floor', 'fma', 'fmax', 'fmin', 'fmod', 'hypot', 'ilogb', 'ldexp', 'lgamma', 'lgamma_r', 'llrint', 'llround', 'log', 'log10', 'log1p', 'log2', 'logb', 'lrint', 'lround', 'modf',
    'nearbyint', 'nextafter', 'pow', 'remainder', 'remquo', 'rint', 'round', 'scalbn', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'tgamma', 'trunc', 'frexp', 'nan'])
    if (lib[name] && !lib[name === 'lgamma_r' ? 'lgammal_r' : name + 'l']) lib[name === 'lgamma_r' ? 'lgammal_r' : name + 'l'] = lib[name];
  lib.ilogbf = (p, c) => { const x = F(c); return BigInt.asUintN(64, BigInt(x === 0 || Number.isNaN(x) ? -2147483648 : !Number.isFinite(x) ? 2147483647 : frexp(x)[1] - 1)); };
  // nexttoward: the direction is a long double (a double here, in d1); nexttowardf's x is a float in s0
  lib.nexttoward = lib.nexttowardl = lib.nextafter; lib.nexttowardf = (p, c) => { const x = F(c), y = D1(c); return { float: Number.isNaN(x) || Number.isNaN(y) ? NaN : x === y ? Math.fround(y) : nextafterf(x, y) }; };
  // scalb (x, a double exponent): fdlibm's: NaN for a non-integral exponent, x * fn for an infinite one, the exponent clamped to +-65000
  lib.scalb = (p, c) => { const x = D(c), fn = D1(c); if (Number.isNaN(x) || Number.isNaN(fn)) return { double: x * fn }; if (!Number.isFinite(fn)) return { double: fn > 0 ? x * fn : x / -fn }; if (rint(fn) !== fn) return { double: NaN }; return { double: ldexp(x, Math.max(-65000, Math.min(65000, fn))) }; };
  const longArg = c => { const v = BigInt.asIntN(64, c.x[0]); return Number(v > 100000n ? 100000n : v < -100000n ? -100000n : v); };
  lib.scalbln = lib.scalblnl = (p, c) => ({ double: ldexp(D(c), longArg(c)) }); lib.scalblnf = (p, c) => ({ float: Math.fround(ldexp(F(c), longArg(c))) });
  // nan(tag): the tag's number (strtoull base 0) in the quiet NaN's payload, as macOS (nanl("0x12") is 0x7ff8000000000012)
  const tagOf = (p, c) => { const t = n0(c) ? p.readString(n0(c)) : ''; try { const m = /^\s*(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)/.exec(t); return m ? BigInt(/^0[0-7]+$/.test(m[1]) ? '0o' + m[1].slice(1) : m[1]) : 0n; } catch { return 0n; } };
  lib.nan = lib.nanl = (p, c) => ({ double: NaN, nanBits: 0x7ff8000000000000n | (tagOf(p, c) & 0x7ffffffffffffn) });
  lib.nanf = (p, c) => ({ float: NaN, nanBits: 0x7fc00000n | (tagOf(p, c) & 0x3fffffn) });
  for (const name of Object.keys(lib)) if (!before.has(name) && typeof lib[name] === 'function') { const fn = lib[name]; lib[name] = (p, c) => { if (c.mem?.fpPrecise === true) fpHostCall(c, name); return fn(p, c); }; }
}
