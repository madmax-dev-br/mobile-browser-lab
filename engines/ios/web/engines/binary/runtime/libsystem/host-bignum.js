// The big-number work of the lab's Security.framework computed by the host (JS BigInt), for its RSA and EC keys (security/src/Security/SecBignumHost.c):
//   lab_mp_exptmod(G, X, P, Y, digitBits)          Y = G^X mod P: LibTomMath's mp_exptmod (patches/libtommath/0001-lab-host-bignum.patch of the security
//                                                  front): the Miller-Rabin rounds of RSA prime generation, RSA's private-key operations (CRT, blinding) and public ones
//   lab_mp_invmod(a, b, c, digitBits)              c = 1/a mod b: LibTomMath's mp_invmod (RSA blinding, d and qInv of a new key, ECDSA's inverses); 0 when a has no inverse
//   lab_mp_strong_lucas(a, digitBits)              LibTomMath's mp_prime_strong_lucas_selfridge, its steps written again here (the Lucas half of the BPSW test)
//   lab_mp_prime_is_divisible(a, digitBits, n)     LibTomMath's s_mp_prime_is_divisible: whether one of the first n primes (its table s_mp_prime_tab) divides a
//   lab_ecc_mulmod(k, G, R, a, modulus, flags)     LibTomCrypt's ecc_ptmul: k*G (key generation, ECDSA's ephemeral key, ECDH); and the public-key check of
//                                                  ltc_ecc_verify_key (order * Q = O: patches/libtomcrypt/0001-lab-host-ecc-order-check.patch)
//   lab_ecc_mul2add(A, kA, B, kB, C, ma, modulus, digitBits)   LibTomCrypt's ecc_mul2add: kA*A + kB*B mapped to affine (ECDSA verification)
// Each is a pure function of its inputs: the host writes the same number the guest's code computes (the number is unique: G^X mod P, a point of the curve), and
// the guest's random bytes, its candidates, its trial division and the order of its steps stay in the guest, so a key is the same for the same random bytes on
// both paths (tests/host-bignum.test.mjs). The host answers 0 and writes nothing when the guest must compute it: launch option hostCrypto: false (the page's
// ?disable=hostcrypto, as for PBKDF2: libsystem/host-crypto.js), an input outside what is written here (a negative number, a modulus of one, a point not in affine
// form, a scalar of zero), an exceptional case of the curve arithmetic (two equal x in an addition, the point at infinity on the way or as the result), or a
// destination too small. The instructions the guest did not run are not in its steps; the accounting (macho/api-accounts.js) reports what the host computed.
//
// Layouts (LibTomMath 1.x, arm64): mp_int { int used; int alloc; mp_sign sign; mp_digit *dp; } at 0, 4, 8, 16; digits of digitBits (60) bits in uint64 words,
// least significant first, the digits from used to alloc zero. ecc_point { void *x, *y, *z; } (mp_int pointers). Montgomery form (LibTomMath's): x * R mod p,
// R = 2^(digitBits * p.used).
import { n } from './libc.js';

function readMp(mem, at, bits) {
  const used = mem.readU32(at) | 0, sign = mem.readU32(at + 8), dp = mem.readPtr(at + 16);
  if (used < 0 || used > 4096) return null;
  if (used === 0) return 0n;
  const b = mem.bytes(dp, used * 8), dv = new DataView(b.buffer, b.byteOffset, used * 8), sh = BigInt(bits);
  let v = 0n; for (let i = used - 1; i >= 0; i--) v = (v << sh) | dv.getBigUint64(8 * i, true);
  return sign === 0 ? v : -v;
}
const digitsOf = (v, bits) => { let c = 0; while (v > 0n) { v >>= BigInt(bits); c++; } return c; };
// room in the destination for v (non-negative): checked for every destination before anything is written
const fits = (mem, at, v, bits) => (mem.readU32(at + 4) | 0) >= digitsOf(v, bits);
function writeMp(mem, at, v, bits) {
  const alloc = mem.readU32(at + 4) | 0, dp = mem.readPtr(at + 16), out = new Uint8Array(alloc * 8), dv = new DataView(out.buffer), sh = BigInt(bits), mask = (1n << sh) - 1n;
  let used = 0; for (let x = v; x > 0n; x >>= sh) dv.setBigUint64(8 * used++, x & mask, true);
  if (alloc) mem.copyIn(dp, out);
  mem.writeU32(at, used); mem.writeU32(at + 8, 0);
}

export function modPow(g, x, p) {   // left-to-right sliding window of 5 bits, Barrett reduction (about 1.7 times faster than BigInt's % at 512..2048 bits); x >= 0, p > 1
  g %= p; if (g < 0n) g += p;
  if (x === 0n) return 1n % p;
  const k = BigInt(p.toString(2).length), mu = (1n << (2n * k)) / p, km1 = k - 1n, kp1 = k + 1n;
  const red = v => { let r = v - (((v >> km1) * mu) >> kp1) * p; while (r >= p) r -= p; return r; };   // v < p^2 < 2^2k: r < 3p before the subtractions
  const bits = x.toString(2), tbl = [g], g2 = red(g * g); for (let i = 1; i < 16; i++) tbl.push(red(tbl[i - 1] * g2));
  let r = 1n, i = 0;
  while (i < bits.length) {
    if (bits.charCodeAt(i) === 48) { r = red(r * r); i++; continue; }
    let j = Math.min(i + 5, bits.length); while (bits.charCodeAt(j - 1) === 48) j--;
    const w = parseInt(bits.slice(i, j), 2); for (let q = i; q < j; q++) r = red(r * r);
    r = red(r * tbl[(w - 1) >> 1]); i = j;
  }
  return r;
}
function modInv(a, m) {   // 1/a mod m by the extended Euclid algorithm, or null when gcd(a, m) is not 1
  let [r0, r1, s0, s1] = [m, ((a % m) + m) % m, 0n, 1n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  return r0 === 1n ? ((s0 % m) + m) % m : null;
}
const gcdN = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
function jacobi(a, n) {   // n odd positive
  a %= n; if (a < 0n) a += n;
  let t = 1;
  while (a !== 0n) {
    while ((a & 1n) === 0n) { a >>= 1n; const r = n & 7n; if (r === 3n || r === 5n) t = -t; }
    [a, n] = [n, a]; if ((a & 3n) === 3n && (n & 3n) === 3n) t = -t; a %= n;
  }
  return n === 1n ? t : 0;
}
/**
 * The strong Lucas-Selfridge test as LibTomMath's mp_prime_strong_lucas_selfridge runs it (Selfridge's D in 5, -7, 9, ...; P = 1, Q = (1 - D)/4; n + 1 = d 2^s;
 * U_d, V_d by the same doubling steps; then V_{d 2^r}), including its early answer when 1 < gcd(a, D) < a. Returns true or false, or null for an input it does
 * not take (the guest runs its own): a even or below 3, or no D below 10^6.
 */
export function strongLucasSelfridge(a) {
  if (a < 3n || (a & 1n) === 0n) return null;
  const mod = x => { const r = x % a; return r < 0n ? r + a : r; };
  let D = 5, sign = 1, Ds;
  for (;;) {
    Ds = sign * D; sign = -sign;
    const g = BigInt(gcdN(Number(a % BigInt(D)), D) || D);   // gcd(a, D), D small
    if (g > 1n && g < a) return false;
    if (jacobi(BigInt(Ds), a) === -1) break;
    D += 2; if (D > 1e6) return null;
  }
  const Q = BigInt((1 - Ds) / 4), DsB = BigInt(Ds);
  let d = a + 1n, s = 0; while ((d & 1n) === 0n) { d >>= 1n; s++; }
  let U = 1n, V = 1n, U2m = 1n, V2m = 1n, Qm = Q, Q2m = 2n * Q, Qkd = Q;
  const nbits = d.toString(2).length;
  for (let u = 1; u < nbits; u++) {
    U2m = mod(U2m * V2m); V2m = mod(V2m * V2m - Q2m); Qm = mod(Qm * Qm); Q2m = 2n * Qm;
    if ((d >> BigInt(u)) & 1n) {
      const T1 = U2m * V, T2 = U * V2m, T3 = V2m * V, T4 = U2m * U * DsB;
      U = T1 + T2; if (U & 1n) U += a; U /= 2n;
      V = T3 + T4; if (V & 1n) V += a; V /= 2n;
      U = mod(U); V = mod(V); Qkd = mod(Qkd * Qm);
    }
  }
  if (U === 0n || V === 0n) return true;
  let Q2kd = 2n * Qkd;
  for (let r = 1; r < s; r++) {
    V = mod(V * V - Q2kd);
    if (V === 0n) return true;
    if (r < s - 1) { Qkd = mod(Qkd * Qkd); Q2kd = 2n * Qkd; }
  }
  return false;
}

// the first primes (LibTomMath's s_mp_prime_tab: the first 256), multiplied in groups below 2^48 so one BigInt remainder serves several of them
const PRIMES = (() => { const out = []; for (let q = 2; out.length < 1024; q++) { let pr = true; for (let d = 2; d * d <= q; d++) if (q % d === 0) { pr = false; break; } if (pr) out.push(q); } return out; })();
const groupsCache = new Map();
function groupsOf(count) {
  let g = groupsCache.get(count); if (g) return g;
  g = []; let cur = [], prod = 1;
  for (const q of PRIMES.slice(0, count)) { if (prod * q > 2 ** 48) { g.push({ m: BigInt(prod), qs: cur }); cur = []; prod = 1; } cur.push(q); prod *= q; }
  if (cur.length) g.push({ m: BigInt(prod), qs: cur });
  groupsCache.set(count, g); return g;
}
/** Whether one of the first `count` primes divides a (a >= 0), in the table's order: the answer of LibTomMath's trial division. */
export function divisibleBySmallPrime(a, count) {
  for (const { m, qs } of groupsOf(count)) { const r = Number(a % m); for (const q of qs) if (r % q === 0) return true; }
  return false;
}

// ---- the curve: Jacobian coordinates [X, Y, Z] over p with y^2 = x^3 + a x + b (b is not needed); EXC: an exceptional case, the host gives the work back
const EXC = Symbol('exceptional');
function curve(p, a) {
  const m = x => { const r = x % p; return r < 0n ? r + p : r; };
  const dbl = ([X, Y, Z]) => {
    if (Y === 0n) throw EXC;
    const XX = m(X * X), YY = m(Y * Y), YYYY = m(YY * YY), ZZ = m(Z * Z), S = m(4n * X * YY), M = m(3n * XX + a * m(ZZ * ZZ)), X3 = m(M * M - 2n * S);
    return [X3, m(M * (S - X3) - 8n * YYYY), m(2n * Y * Z)];
  };
  const add = (P, Q) => {
    const [X1, Y1, Z1] = P, [X2, Y2, Z2] = Q, Z1Z1 = m(Z1 * Z1), Z2Z2 = m(Z2 * Z2);
    const U1 = m(X1 * Z2Z2), U2 = m(X2 * Z1Z1), S1 = m(Y1 * Z2 * Z2Z2), S2 = m(Y2 * Z1 * Z1Z1);
    if (U1 === U2) throw EXC;   // P = Q or P = -Q
    const H = m(U2 - U1), R = m(S2 - S1), HH = m(H * H), HHH = m(H * HH), V = m(U1 * HH), X3 = m(R * R - HHH - 2n * V);
    return [X3, m(R * (V - X3) - S1 * HHH), m(H * Z1 * Z2)];
  };
  const mul = (k, P) => {   // fixed 4-bit windows from the top; k > 0
    const T = [null, P, dbl(P)]; for (let i = 3; i < 16; i++) T.push(add(T[i - 1], P));
    const hex = k.toString(16); let acc = null;
    for (const c of hex) {
      if (acc) acc = dbl(dbl(dbl(dbl(acc))));
      const w = parseInt(c, 16); if (w) acc = acc ? add(acc, T[w]) : T[w];
    }
    if (!acc || acc[2] === 0n) throw EXC;
    return acc;
  };
  const affine = ([X, Y, Z]) => { const zi = modInv(Z, p); if (zi === null) throw EXC; const zi2 = m(zi * zi); return [m(X * zi2), m(Y * zi2 * zi)]; };
  return { m, dbl, add, mul, affine };
}
/** k*G on y^2 = x^3 + a x + b mod p, G affine: [x, y] affine, or null when the host does not take it (an exceptional case, a zero scalar). */
export function ecMul(k, gx, gy, a, p) {
  if (k <= 0n) return null;
  try { const c = curve(p, a); return c.affine(c.mul(k, [gx, gy, 1n])); } catch (e) { if (e === EXC) return null; throw e; }
}
/** Whether n*Q is the point at infinity (Q affine), computed as (n-1)*Q = -Q: true, or null when the host does not answer (n*Q is not infinity, or an exceptional case). */
export function ecOrderIsInfinity(order, qx, qy, a, p) {
  if (order <= 2n) return null;
  try { const c = curve(p, a), [x, y] = c.affine(c.mul(order - 1n, [qx, qy, 1n])); return x === qx && y === c.m(-qy) ? true : null; } catch (e) { if (e === EXC) return null; throw e; }
}
/** kA*A + kB*B (A, B affine), as [x, y], or null. */
export function ecMul2Add(kA, ax, ay, kB, bx, by, a, p) {
  if (kA <= 0n || kB <= 0n) return null;
  try { const c = curve(p, a); return c.affine(c.add(c.mul(kA, [ax, ay, 1n]), c.mul(kB, [bx, by, 1n]))); } catch (e) { if (e === EXC) return null; throw e; }
}

const BEAT_MS = 40;   // the engine's heartbeat (c.progress: the profile sample, the embedder's beat, the stop flag) at least this often while the host computes
function beat(p, c, t0) {
  const t = performance.now(); p.apiAccounts?.hostBignum(null, 0, t - t0);
  if (t - (p.hostBignumBeat ?? 0) >= BEAT_MS) { p.hostBignumBeat = t; c.progress?.(c); }
}

export function addHostBignum(lib) {
  lib.lab_mp_exptmod = (p, c) => {
    if (p.hostCrypto === false) return 0;
    const t0 = performance.now(), mem = p.memory, bits = Number(c.x[4]);
    const G = readMp(mem, n(c, 0), bits), X = readMp(mem, n(c, 1), bits), P = readMp(mem, n(c, 2), bits), Y = n(c, 3);
    if (G === null || X === null || P === null || G < 0n || X < 0n || P <= 1n) return 0;
    const r = modPow(G, X, P);
    if (!fits(mem, Y, r, bits)) return 0;
    writeMp(mem, Y, r, bits);
    p.apiAccounts?.hostBignum('exptmod', P.toString(2).length, 0); beat(p, c, t0);
    return 1;
  };
  lib.lab_mp_invmod = (p, c) => {
    if (p.hostCrypto === false) return 0;
    const t0 = performance.now(), mem = p.memory, bits = Number(c.x[3]);
    const A = readMp(mem, n(c, 0), bits), B = readMp(mem, n(c, 1), bits), C = n(c, 2);
    if (A === null || B === null || A < 0n || B <= 1n) return 0;
    const r = modInv(A, B); if (r === null || !fits(mem, C, r, bits)) return 0;   // no inverse: the guest's code answers (MP_VAL)
    writeMp(mem, C, r, bits);
    p.apiAccounts?.hostBignum('invmod', B.toString(2).length, 0); beat(p, c, t0);
    return 1;
  };
  lib.lab_mp_strong_lucas = (p, c) => {   // 1: a strong Lucas probable prime, 0: composite, -1: the guest runs its own test
    if (p.hostCrypto === false) return -1;
    const t0 = performance.now(), a = readMp(p.memory, n(c, 0), Number(c.x[1]));
    if (a === null) return -1;
    const r = strongLucasSelfridge(a); if (r === null) return -1;
    p.apiAccounts?.hostBignum('lucas', a.toString(2).length, 0); beat(p, c, t0);
    return r ? 1 : 0;
  };
  lib.lab_mp_prime_is_divisible = (p, c) => {   // 1: divisible, 0: not, -1: the guest runs its own loop
    if (p.hostCrypto === false) return -1;
    const t0 = performance.now(), count = Number(c.x[2]); if (count < 1 || count > PRIMES.length) return -1;
    const a = readMp(p.memory, n(c, 0), Number(c.x[1])); if (a === null) return -1;
    const r = divisibleBySmallPrime(a < 0n ? -a : a, count);
    p.apiAccounts?.hostBignum('trialdiv', a.toString(2).length, 0); beat(p, c, t0);
    return r ? 1 : 0;
  };
  const point = (mem, at, bits) => { const z = mem.readPtr(at + 16); return [readMp(mem, mem.readPtr(at), bits), readMp(mem, mem.readPtr(at + 8), bits), z ? readMp(mem, z, bits) : 1n]; };
  const writePoint = (mem, at, x, y, z, bits) => {
    const ax = mem.readPtr(at), ay = mem.readPtr(at + 8), az = mem.readPtr(at + 16);
    if (!az || !fits(mem, ax, x, bits) || !fits(mem, ay, y, bits) || !fits(mem, az, z, bits)) return false;
    writeMp(mem, ax, x, bits); writeMp(mem, ay, y, bits); writeMp(mem, az, z, bits); return true;
  };
  // flags: map (bit 0), the order check (bit 1: R is NULL, k the group's order; 1 when k*G is the point at infinity: ltc_ecc_verify_key's test 3), digit bits (8..15)
  lib.lab_ecc_mulmod = (p, c) => {
    if (p.hostCrypto === false) return 0;
    const t0 = performance.now(), mem = p.memory, flags = Number(c.x[5]), map = flags & 1, bits = (flags >> 8) & 0xff;
    const k = readMp(mem, n(c, 0), bits), [gx, gy, gz] = point(mem, n(c, 1), bits), a = readMp(mem, n(c, 3), bits), P = readMp(mem, n(c, 4), bits);
    if ([k, gx, gy, gz, a, P].some(v => v === null) || P <= 3n || gz !== 1n || gx < 0n || gy < 0n || gx >= P || gy >= P) return 0;
    if (flags & 2) {
      if (!ecOrderIsInfinity(k, gx, gy, ((a % P) + P) % P, P)) return 0;
      p.apiAccounts?.hostBignum('eccheck', P.toString(2).length, 0); beat(p, c, t0);
      return 1;
    }
    const r = ecMul(k, gx, gy, ((a % P) + P) % P, P); if (!r) return 0;
    // map: affine (z = 1); otherwise LibTomCrypt's projective form in Montgomery representation, here the same point with Z = 1: (x R, y R, R) mod p
    const R = map ? 1n : (1n << BigInt(bits * digitsOf(P, bits))) % P;
    if (!writePoint(mem, n(c, 2), r[0] * R % P, r[1] * R % P, R, bits)) return 0;
    p.apiAccounts?.hostBignum('ecmul', P.toString(2).length, 0); beat(p, c, t0);
    return 1;
  };
  lib.lab_ecc_mul2add = (p, c) => {   // ma: the curve's a in Montgomery form, or NULL for a = -3
    if (p.hostCrypto === false) return 0;
    const t0 = performance.now(), mem = p.memory, bits = Number(c.x[7]);
    const [ax, ay, az] = point(mem, n(c, 0), bits), kA = readMp(mem, n(c, 1), bits), [bx, by, bz] = point(mem, n(c, 2), bits), kB = readMp(mem, n(c, 3), bits);
    const maAt = n(c, 5), P = readMp(mem, n(c, 6), bits), ma = maAt ? readMp(mem, maAt, bits) : -3n;
    if ([ax, ay, az, kA, bx, by, bz, kB, P, ma].some(v => v === null) || P <= 3n || az !== 1n || bz !== 1n || [ax, ay, bx, by].some(v => v < 0n || v >= P)) return 0;
    const a = maAt ? ma * modInv((1n << BigInt(bits * digitsOf(P, bits))) % P, P) % P : P - 3n;
    const r = ecMul2Add(kA, ax, ay, kB, bx, by, a, P); if (!r) return 0;
    if (!writePoint(mem, n(c, 4), r[0], r[1], 1n, bits)) return 0;
    p.apiAccounts?.hostBignum('ec2mul', P.toString(2).length, 0); beat(p, c, t0);
    return 1;
  };
}
