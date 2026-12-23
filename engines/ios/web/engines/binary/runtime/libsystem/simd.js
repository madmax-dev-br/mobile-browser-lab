// The simd library's exported functions (simd/math.h, simd/extern.h; libsystem_m): the vector math forms _simd_<f>_f4 / _d2 (and the older __sin_f4,
// __cos_f4, __sin_d2, __cos_d2), the matrix inverses __invert_f2..d4 and the geometric predicates _simd_orient_* / _simd_incircle_* / _simd_insphere_*.
// - Vector math: each lane is the lab's scalar function of the same name (libsystem/math.js), so a lane is exactly what sinf / sin answers in the lab.
//   Apple's vector implementations are their own algorithms: on tests/src/simd-math.c they differ from Apple's scalar libm by one ulp in about 2% of the
//   lanes, so they and the lab are within the bounds tests/simd-math.test.mjs measures, not bit-identical (the libm stance of libsystem/math.js).
// - Inverses: the adjugate over the determinant, in the matrix's precision (bounds in the test; Apple's own elimination order is not published).
// - Predicates: the determinant computed exactly (BigInt) and rounded once, so the sign is always right (what the functions promise) and the value is the
//   correctly rounded determinant.
// Arguments as the AAPCS64 passes them: a vector or a homogeneous aggregate of up to four short vectors in v0..v7, larger ones by reference (x0; a
// returned one through x8); a _Float16 in h0.
import { fpHostCall } from './fp-host.js';
import { tolerate } from './tolerant.js';

const dv = new DataView(new ArrayBuffer(8));
const halfToNumber = h => { const s = h >> 15 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1024 + m) * 2 ** (e - 25); };
// an exact value num * 2^exp (num a BigInt) rounded to nearest even in a binary format with `mant` significand bits and minimum normal exponent `emin`
function roundExact(num, exp, mant, emin, emax) {
  if (num === 0n) return 0;
  const neg = num < 0n, a = neg ? -num : num, top = a.toString(2).length - 1 + exp;
  if (top > emax) return neg ? -Infinity : Infinity;
  const lsb = Math.max(top - (mant - 1), emin - (mant - 1)), drop = lsb - exp;
  let q;
  if (drop > 0) { const d = BigInt(drop); q = a >> d; const rem = a - (q << d), half = 1n << (d - 1n); if (rem > half || (rem === half && (q & 1n))) q++; }
  else q = a << BigInt(-drop);
  let v = Number(q) * 2 ** Math.max(lsb, -1074); if (lsb < -1074) v *= 2 ** (lsb + 1074);
  if (Math.abs(v) >= 2 ** (emax + 1)) return neg ? -Infinity : Infinity;
  return neg ? -v : v;
}
const FORMATS = { d: [53, -1022, 1023], f: [24, -126, 127], h: [11, -14, 15] };
const SCALE = 1100n;   // every finite input (a double, or a float or half widened) is an integer times 2^-1100
const big = x => { if (x === 0) return 0n; dv.setFloat64(0, x); const b = dv.getBigUint64(0), e = Number((b >> 52n) & 0x7ffn), m = b & 0xfffffffffffffn, mant = e ? m | (1n << 52n) : m, sh = BigInt((e ? e : 1) - 1075) + SCALE, v = sh >= 0n ? mant << sh : mant >> -sh; return b >> 63n ? -v : v; };
const det2 = (a, b, c, d) => a * d - b * c;
const det3 = m => m[0][0] * det2(m[1][1], m[1][2], m[2][1], m[2][2]) - m[0][1] * det2(m[1][0], m[1][2], m[2][0], m[2][2]) + m[0][2] * det2(m[1][0], m[1][1], m[2][0], m[2][1]);
const det4 = m => { let s = 0n; for (let j = 0; j < 4; j++) { const minor = [1, 2, 3].map(r => m[r].filter((_, k) => k !== j)); s += (j % 2 ? -1n : 1n) * m[0][j] * det3(minor); } return s; };
// the predicates on exact integers (the inputs times 2^1100): [value, degree]
const PRED = {
  orient_v2: ([x, y]) => [det2(x[0], x[1], y[0], y[1]), 2],
  orient_p2: ([a, b, c]) => [det2(b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]), 2],
  incircle_p2: ([x, a, b, c]) => { const r = [a, b, c].map(p => { const dx = p[0] - x[0], dy = p[1] - x[1]; return [dx, dy, dx * dx + dy * dy]; }); return [det3(r), 4]; },
  orient_v3: ([x, y, z]) => [det3([x, y, z]), 3],
  orient_p3: ([a, b, c, d]) => [det3([a, b, c].map(p => [p[0] - d[0], p[1] - d[1], p[2] - d[2]])), 3],
  insphere_p3: ([x, a, b, c, d]) => [det4([a, b, c, d].map(p => { const q = [p[0] - x[0], p[1] - x[1], p[2] - x[2]]; return [...q, q[0] * q[0] + q[1] * q[1] + q[2] * q[2]]; })), 5],
};
// the same in floating point, for a NaN or an infinity among the inputs (the exact form needs finite ones)
const PRED_FLOAT = {
  orient_v2: ([x, y]) => x[0] * y[1] - x[1] * y[0],
  orient_p2: ([a, b, c]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
  incircle_p2: ([x, a, b, c]) => { const r = [a, b, c].map(p => { const dx = p[0] - x[0], dy = p[1] - x[1]; return [dx, dy, dx * dx + dy * dy]; }); return r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0]) + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]); },
  orient_v3: ([x, y, z]) => x[0] * (y[1] * z[2] - y[2] * z[1]) - x[1] * (y[0] * z[2] - y[2] * z[0]) + x[2] * (y[0] * z[1] - y[1] * z[0]),
  orient_p3: ([a, b, c, d]) => PRED_FLOAT.orient_v3([a, b, c].map(p => [p[0] - d[0], p[1] - d[1], p[2] - d[2]])),
  insphere_p3: () => NaN,
};
function predicate(kind, points, fmt) {
  if (points.some(p => p.some(v => !Number.isFinite(v)))) { const v = PRED_FLOAT[kind](points); return Number.isFinite(v) ? v : NaN; }
  const [value, degree] = PRED[kind](points.map(p => p.map(big)));
  const [mant, emin, emax] = FORMATS[fmt];
  return roundExact(value, -Number(SCALE) * degree, mant, emin, emax);
}

export function addSimd(lib, data = {}) {
  // ---- the identity matrices (simd/matrix.h: extern const simd_<t>NxN matrix_identity_<t>NxN): N columns of the N-lane vector type, whose 3-lane form
  // takes the 4-lane size (16 bytes for float, 32 for double, 8 for half), the diagonal 1.0
  for (const [t, bytes, one] of [['half', 2, 0x3c00n], ['float', 4, 0x3f800000n], ['double', 8, 0x3ff0000000000000n]]) {
    for (const n of [2, 3, 4]) {
      data[`matrix_identity_${t}${n}x${n}`] = p => {
        const column = bytes * (n === 3 ? 4 : n), size = column * n, a = p.malloc(size), mem = p.memory; mem.fill(a, 0, size);
        for (let i = 0; i < n; i++) mem.write(a + i * column + i * bytes, one, bytes);
        return a;
      };
    }
  }
  // ---- lanes of the v registers
  const lanes = (c, reg, n, size) => { const o = reg * 16, out = []; for (let i = 0; i < n; i++) out.push(size === 4 ? c.vview.getFloat32(o + 4 * i, true) : size === 8 ? c.vview.getFloat64(o + 8 * i, true) : halfToNumber(c.vview.getUint16(o + 2 * i, true))); return out; };
  const setLanes = (c, reg, values, size) => { const o = reg * 16; c.vbuf.fill(0, o, o + 16); values.forEach((v, i) => Number.isNaN(v) ? (size === 4 ? c.vview.setUint32(o + 4 * i, 0x7fc00000, true) : c.vview.setBigUint64(o + 8 * i, 0x7ff8000000000000n, true)) : size === 4 ? c.vview.setFloat32(o + 4 * i, v, true) : c.vview.setFloat64(o + 8 * i, v, true)); };   // a NaN is the default NaN, as Apple's answers on the corpus
  const memLanes = (p, a, n, size) => { const out = []; for (let i = 0; i < n; i++) { if (size === 4) { dv.setUint32(0, p.memory.readU32(a + 4 * i)); out.push(dv.getFloat32(0)); } else { dv.setBigUint64(0, p.memory.read64(a + 8 * i)); out.push(dv.getFloat64(0)); } } return out; };
  const putLanes = (p, a, values, size) => values.forEach((v, i) => { if (size === 4) { dv.setFloat32(0, v); p.memory.writeU32(a + 4 * i, dv.getUint32(0)); } else { dv.setFloat64(0, v); p.memory.write64(a + 8 * i, dv.getBigUint64(0)); } });
  const ptr = (c, i) => Number(c.x[i] & 0x00ffffffffffffffn);
  // a scalar function of the lab called on plain numbers (the stand-in has no memory: lgamma goes through lgamma_r with no sign pointer)
  const scalarOf = name => { const fn = lib[name]; if (!fn) throw new Error(`libsystem/simd.js: no scalar ${name}`); return (p, args) => { const fake = { getD: i => args[i], getS: i => args[i], x: [0n, 0n, 0n, 0n] }, r = fn(p, fake); return r.double ?? r.float; }; };
  const SCALAR = { lgamma: 'lgamma_r', sinpi: '__sinpi', cospi: '__cospi', tanpi: '__tanpi', exp10: '__exp10' };
  const scalarName = (f, float) => { const base = SCALAR[f] ?? f; if (!float) return base; return base === 'lgamma_r' ? 'lgammaf_r' : base + 'f'; };
  const vec = (name, f, arity, exact = false) => {
    for (const [suffix, n, size, float] of [['f4', 4, 4, true], ['d2', 2, 8, false]]) {
      const s = scalarOf(scalarName(f, float)), fname = name.replace('%', suffix);
      lib[fname] = (p, c) => { fpHostCall(c, fname); if (exact !== true) tolerate(p, 'simd vector math'); const args = []; for (let r = 0; r < arity; r++) args.push(lanes(c, r, n, size)); setLanes(c, 0, args[0].map((_, i) => s(p, args.map(a => a[i]))), size); };
    }
  };
  for (const f of ['acos', 'asin', 'atan', 'cos', 'sin', 'tan', 'cospi', 'sinpi', 'tanpi', 'acosh', 'asinh', 'atanh', 'cosh', 'sinh', 'tanh', 'exp', 'exp2', 'exp10', 'expm1',
    'log', 'log2', 'log10', 'log1p', 'cbrt', 'erf', 'erfc', 'tgamma', 'lgamma']) vec(`_simd_${f}_%`, f, 1);
  vec('_simd_round_%', 'round', 1, true);
  for (const f of ['atan2', 'hypot', 'pow', 'fmod', 'remainder']) vec(`_simd_${f}_%`, f, 2);
  vec('_simd_nextafter_%', 'nextafter', 2, true);
  vec('_simd_fma_%', 'fma', 3, true);
  vec('__sin_%', 'sin', 1); vec('__cos_%', 'cos', 1);
  for (const [suffix, n, size, float] of [['f4', 4, 4, true], ['d2', 2, 8, false]]) {   // void (x, *sin, *cos)
    for (const [f, sf, cf] of [['sincos', 'sin', 'cos'], ['sincospi', '__sinpi', '__cospi']]) {
      const ss = scalarOf(float ? sf + 'f' : sf), cs = scalarOf(float ? cf + 'f' : cf), fname = `_simd_${f}_${suffix}`;
      lib[fname] = (p, c) => { fpHostCall(c, fname); tolerate(p, 'simd vector math'); const x = lanes(c, 0, n, size); putLanes(p, ptr(c, 0), x.map(v => ss(p, [v])), size); putLanes(p, ptr(c, 1), x.map(v => cs(p, [v])), size); };
    }
  }
  // ---- matrix inverses: columns in v0.. (float2x2 .. double2x2), or by reference for the 32-byte double3 / double4 columns
  const inverse = (m, round) => {   // m[col][row]; the adjugate over the determinant, each operation rounded with `round`
    const n = m.length, a = (r, k) => m[k][r];
    const minor = (r, k) => { const rows = [...Array(n).keys()].filter(i => i !== r), cols = [...Array(n).keys()].filter(j => j !== k); return detR(rows.map(i => cols.map(j => a(i, j)))); };
    const detR = M => M.length === 1 ? M[0][0] : M.length === 2 ? round(round(M[0][0] * M[1][1]) - round(M[0][1] * M[1][0])) : M[0].reduce((s, v, j) => round(s + round((j % 2 ? -1 : 1) * round(v * detR(M.slice(1).map(row => row.filter((_, k) => k !== j)))))), 0);
    const det = detR([...Array(n).keys()].map(r => [...Array(n).keys()].map(k => a(r, k)))), inv = round(1 / det);
    return [...Array(n).keys()].map(k => [...Array(n).keys()].map(r => round(round(((r + k) % 2 ? -1 : 1) * minor(k, r)) * inv)));   // inverse[col k][row r] = cofactor(k, r) / det
  };
  for (const [name, n, size, byRef] of [['__invert_f2', 2, 4, false], ['__invert_f3', 3, 4, false], ['__invert_f4', 4, 4, false], ['__invert_d2', 2, 8, false], ['__invert_d3', 3, 8, true], ['__invert_d4', 4, 8, true]]) {
    const round = size === 4 ? Math.fround : x => x;
    lib[name] = (p, c) => {
      fpHostCall(c, name);
      const cols = byRef ? [...Array(n).keys()].map(k => memLanes(p, ptr(c, 0) + 32 * k, n, size)) : [...Array(n).keys()].map(k => lanes(c, k, n, size));
      const out = inverse(cols, round);
      if (byRef) out.forEach((col, k) => { putLanes(p, ptr(c, 8) + 32 * k, [...col, ...Array(4 - n).fill(0)], size); });
      else out.forEach((col, k) => setLanes(c, k, col, size));
    };
  }
  // ---- geometric predicates: the vectors in v0.. (the double3 forms take a pointer to the vectors, 32 bytes apart); the result in s0 / d0 / h0
  const result = (c, v, fmt) => { if (fmt === 'f') c.setS(0, v); else if (fmt === 'd') c.setD(0, v); else { c.vbuf.fill(0, 0, 16); c.vview.setUint16(0, numberToHalf(v), true); } };
  for (const [kind, count, dims] of [['orient_v2', 2, 2], ['orient_p2', 3, 2], ['incircle_p2', 4, 2], ['orient_v3', 3, 3], ['orient_p3', 4, 3], ['insphere_p3', 5, 3]]) {
    const [shape, d] = [kind.slice(0, -1).replace(/_[vp]$/, ''), kind.at(-1)], letter = kind.split('_')[1][0];
    for (const [fmt, size] of [['f', 4], ['d', 8], ['h', 2]]) {
      const fname = `_simd_${shape}_${letter}${fmt}${d}`, byRef = fmt === 'd' && dims === 3;
      lib[fname] = (p, c) => {
        const pts = byRef ? [...Array(count).keys()].map(k => memLanes(p, ptr(c, 0) + 32 * k, 3, 8)) : [...Array(count).keys()].map(k => lanes(c, k, dims, size));
        result(c, predicate(kind, pts, fmt), fmt);
      };
    }
  }
}
// ---- the half-precision math.h functions (__fabsf16 ... __fmaf16; _Float16 in h0, h1, h2): each the exactly rounded result (fma by the exact product
// and sum, sqrt and hypot in double first, where rounding twice cannot change a half result for sqrt), rint ties-to-even, round ties-away, as macOS
export function addHalfMath(lib) {
  const h = (c, r) => c.vview.getUint16(r * 16, true), num = (c, r) => halfToNumber(h(c, r));
  const out = (c, bits) => { c.vbuf.fill(0, 0, 16); c.vview.setUint16(0, bits, true); };
  const toHalf = v => (Number.isNaN(v) ? 0x7e00 : !Number.isFinite(v) ? (v > 0 ? 0x7c00 : 0xfc00) : numberToHalf(v === 0 ? v : roundExact(big(v), -Number(SCALE), 11, -14, 15)));
  const quiet = b => b | 0x0200, isNaNh = b => (b & 0x7c00) === 0x7c00 && (b & 0x3ff) !== 0;
  const op1 = fn => (p, c) => { const b = h(c, 0); if (isNaNh(b)) return out(c, quiet(b)); out(c, toHalf(fn(halfToNumber(b)))); };
  const rintE = x => { if (!Number.isFinite(x) || x === 0) return x; const r = Math.round(x), v = r - x === 0.5 && r % 2 !== 0 ? r - 1 : r; return v === 0 ? (x < 0 ? -0 : 0) : v; };
  const away = x => { if (!Number.isFinite(x)) return x; const t = Math.trunc(x), r = Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t; return r === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : r; };
  const signed0 = (x, v) => (v === 0 ? (x < 0 || Object.is(x, -0) ? -0 : 0) : v);
  lib.__fabsf16 = (p, c) => out(c, h(c, 0) & 0x7fff);
  lib.__copysignf16 = (p, c) => out(c, (h(c, 0) & 0x7fff) | (h(c, 1) & 0x8000));
  lib.__sqrtf16 = op1(Math.sqrt);
  lib.__ceilf16 = op1(x => signed0(x, Math.ceil(x))); lib.__floorf16 = op1(x => signed0(x, Math.floor(x))); lib.__truncf16 = op1(x => signed0(x, Math.trunc(x)));
  lib.__rintf16 = op1(rintE); lib.__roundf16 = op1(away);
  lib.__hypotf16 = (p, c) => { const a = h(c, 0), b = h(c, 1); const x = halfToNumber(a), y = halfToNumber(b); if (!Number.isFinite(x) && !Number.isNaN(x) || !Number.isFinite(y) && !Number.isNaN(y)) return out(c, 0x7c00); if (isNaNh(a) || isNaNh(b)) return out(c, quiet(isNaNh(a) ? a : b)); out(c, toHalf(Math.sqrt(x * x + y * y))); };
  lib.__nextafterf16 = (p, c) => { const a = h(c, 0), b = h(c, 1), x = halfToNumber(a), y = halfToNumber(b); if (isNaNh(a) || isNaNh(b)) return out(c, quiet(isNaNh(a) ? a : b)); if (x === y) return out(c, b); if (x === 0) return out(c, y > 0 ? 1 : 0x8001); out(c, (x < y) === (x > 0) ? a + 1 : a - 1); };
  const minmax = max => (p, c) => { const a = h(c, 0), b = h(c, 1); if (isNaNh(a)) return out(c, isNaNh(b) ? quiet(a) : b); if (isNaNh(b)) return out(c, a); const x = halfToNumber(a), y = halfToNumber(b);
    if (x === y) return out(c, max ? (a & b) : (a | b)); out(c, (max ? x > y : x < y) ? a : b); };   // +0 is larger than -0
  lib.__fmaxf16 = minmax(true); lib.__fminf16 = minmax(false);
  lib.__fmaf16 = (p, c) => { const bs = [h(c, 0), h(c, 1), h(c, 2)], [x, y, z] = bs.map(halfToNumber); const nan = bs.find(isNaNh); if (nan !== undefined) return out(c, quiet(nan));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return out(c, toHalf(x * y + z));
    const prod = big(x) * big(y), sum = prod + (big(z) << SCALE); if (sum === 0n) return out(c, toHalf((x * y === 0 ? x * y : Math.sign(x * y) * 0) + z === 0 && (Object.is(x * y + z, -0)) ? -0 : 0));
    out(c, numberToHalf(roundExact(sum, -2 * Number(SCALE), 11, -14, 15))); };
}
// a number (already rounded to half by roundExact, or a NaN / infinity) as binary16 bits
function numberToHalf(v) {
  if (Number.isNaN(v)) return 0x7e00; const s = v < 0 || Object.is(v, -0) ? 0x8000 : 0, a = Math.abs(v);
  if (a === Infinity || a >= 65520) return s | 0x7c00; if (a === 0) return s;
  if (a < 2 ** -14) return s | Math.round(a / 2 ** -24);
  const e = Math.floor(Math.log2(a)), m = Math.round((a / 2 ** e - 1) * 1024); return m === 1024 ? s | ((e + 16) << 10) : s | ((e + 15) << 10) | m;
}
