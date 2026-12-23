// PBKDF2's iterations U2..Uc computed by the host (lab_cc_hmac_rounds), for the lab's libcommonCrypto (security/src/commoncrypto/CCDigest.c lab_hmac_rounds).
// The same algorithm as the library's C loop, written here (FIPS 180-4 compression functions, RFC 8018 section 5.2): each U is HMAC(P, U_prev), whose inner and
// outer hash each take one block (the digest fits the block with its padding), starting from the states that hashed the key blocks (ipad, opad) which the
// guest passes in. The host does what the guest's loop does and writes the same bytes (the XOR of U2..Uc into t); the guest's loop stays the CPU path and
// runs when the host answers 0 (launch option hostCrypto: false, the page's ?disable=hostcrypto). The instructions the guest did not run are not counted in
// its steps; the work is reported by the accounting (macho/api-accounts.js: "computed by the host") with the number of compressions.
// tests: tests/host-crypto.test.mjs (RFC 6070 and RFC 7914 vectors, random inputs, host against guest on the same program, both on and off).
const K256 = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
// SHA-512's constants as [hi, lo] pairs: the first 64 bits of the fractional parts of the cube roots of the first 80 primes, computed here in exact integer arithmetic
const K512 = (() => {
  const out = new Int32Array(160); let count = 0;
  const icbrt = v => { let lo = 0n, hi = 1n << 70n; while (lo < hi) { const mid = (lo + hi + 1n) >> 1n; if (mid * mid * mid <= v) lo = mid; else hi = mid - 1n; } return lo; };
  for (let p = 2n; count < 80; p++) {
    let prime = true; for (let d = 2n; d * d <= p; d++) if (p % d === 0n) { prime = false; break; }
    if (!prime) continue;
    const root = icbrt(p << 192n), frac = root & ((1n << 64n) - 1n);   // cbrt(p) * 2^64 truncated, its low 64 bits are the fractional part
    out[2 * count] = Number(frac >> 32n) | 0; out[2 * count + 1] = Number(frac & 0xffffffffn) | 0; count++;
  }
  return out;
})();
const rol = (x, n) => (x << n) | (x >>> (32 - n)), ror = (x, n) => (x >>> n) | (x << (32 - n));

const W1 = new Int32Array(16);
function sha1Block(H, B) {   // H: 5 words, B: the 16 big-endian message words; the schedule rolls in 16 words
  const W = W1; for (let i = 0; i < 16; i++) W[i] = B[i];
  let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], t, x;
  for (let i = 0; i < 16; i++) { t = (((a << 5) | (a >>> 27)) + (d ^ (b & (c ^ d))) + e + 0x5a827999 + W[i]) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
  for (let i = 16; i < 20; i++) { x = W[(i + 13) & 15] ^ W[(i + 8) & 15] ^ W[(i + 2) & 15] ^ W[i & 15]; x = W[i & 15] = (x << 1) | (x >>> 31); t = (((a << 5) | (a >>> 27)) + (d ^ (b & (c ^ d))) + e + 0x5a827999 + x) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
  for (let i = 20; i < 40; i++) { x = W[(i + 13) & 15] ^ W[(i + 8) & 15] ^ W[(i + 2) & 15] ^ W[i & 15]; x = W[i & 15] = (x << 1) | (x >>> 31); t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ed9eba1 + x) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }
  for (let i = 40; i < 60; i++) { x = W[(i + 13) & 15] ^ W[(i + 8) & 15] ^ W[(i + 2) & 15] ^ W[i & 15]; x = W[i & 15] = (x << 1) | (x >>> 31); t = (((a << 5) | (a >>> 27)) + ((b & c) | (d & (b | c))) + e - 0x70e44324 + x) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }   // 0x8f1bbcdc as a signed word
  for (let i = 60; i < 80; i++) { x = W[(i + 13) & 15] ^ W[(i + 8) & 15] ^ W[(i + 2) & 15] ^ W[i & 15]; x = W[i & 15] = (x << 1) | (x >>> 31); t = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e - 0x359d3e2a + x) | 0; e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t; }   // 0xca62c1d6
  H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0; H[4] = (H[4] + e) | 0;
}
const W2 = new Int32Array(64);
function sha256Block(H, B) {
  const W = W2; for (let i = 0; i < 16; i++) W[i] = B[i];
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15], y = W[i - 2];
    W[i] = (W[i - 16] + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + W[i - 7] + (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
  }
  let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + (g ^ (e & (f ^ g))) + K256[i] + W[i]) | 0;
    const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) | (c & (a | b)))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0; H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
}
// SHA-512 over 32-bit halves: H holds 16 words (hi, lo per 64-bit word), B 32 words (hi, lo, big-endian words in order)
const W5 = new Int32Array(160);
function sha512Block(H, B) {
  const W = W5; for (let i = 0; i < 32; i++) W[i] = B[i];
  for (let i = 16; i < 80; i++) {
    const x1 = W[2 * (i - 15)], x0 = W[2 * (i - 15) + 1], y1 = W[2 * (i - 2)], y0 = W[2 * (i - 2) + 1];
    // sigma0 = ror1 ^ ror8 ^ shr7, sigma1 = ror19 ^ ror61 ^ shr6 on (hi, lo)
    const s0h = ((x1 >>> 1) | (x0 << 31)) ^ ((x1 >>> 8) | (x0 << 24)) ^ (x1 >>> 7), s0l = ((x0 >>> 1) | (x1 << 31)) ^ ((x0 >>> 8) | (x1 << 24)) ^ ((x0 >>> 7) | (x1 << 25));
    const s1h = ((y1 >>> 19) | (y0 << 13)) ^ ((y0 >>> 29) | (y1 << 3)) ^ (y1 >>> 6), s1l = ((y0 >>> 19) | (y1 << 13)) ^ ((y1 >>> 29) | (y0 << 3)) ^ ((y0 >>> 6) | (y1 << 26));
    const l = (W[2 * (i - 16) + 1] >>> 0) + (s0l >>> 0) + (W[2 * (i - 7) + 1] >>> 0) + (s1l >>> 0);
    W[2 * i + 1] = l | 0; W[2 * i] = (W[2 * (i - 16)] + s0h + W[2 * (i - 7)] + s1h + Math.floor(l / 4294967296)) | 0;
  }
  let ah = H[0], al = H[1], bh = H[2], bl = H[3], ch = H[4], cl = H[5], dh = H[6], dl = H[7], eh = H[8], el = H[9], fh = H[10], fl = H[11], gh = H[12], gl = H[13], hh = H[14], hl = H[15];
  for (let i = 0; i < 80; i++) {
    // Sigma1(e) = ror14 ^ ror18 ^ ror41, Ch(e, f, g)
    const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23)), S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
    const chh = gh ^ (eh & (fh ^ gh)), chl = gl ^ (el & (fl ^ gl));
    const t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K512[2 * i + 1] >>> 0) + (W[2 * i + 1] >>> 0);
    const t1h = (hh + S1h + chh + K512[2 * i] + W[2 * i] + Math.floor(t1l / 4294967296)) | 0, t1lo = t1l | 0;
    // Sigma0(a) = ror28 ^ ror34 ^ ror39, Maj(a, b, c)
    const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25)), S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
    const mjh = (ah & bh) | (ch & (ah | bh)), mjl = (al & bl) | (cl & (al | bl));
    const t2l = (S0l >>> 0) + (mjl >>> 0), t2h = (S0h + mjh + Math.floor(t2l / 4294967296)) | 0, t2lo = t2l | 0;
    hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
    const nl = (dl >>> 0) + (t1lo >>> 0); el = nl | 0; eh = (dh + t1h + Math.floor(nl / 4294967296)) | 0;
    dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
    const al2 = (t1lo >>> 0) + (t2lo >>> 0); al = al2 | 0; ah = (t1h + t2h + Math.floor(al2 / 4294967296)) | 0;
  }
  const add = (k, hi, lo) => { const l = (H[k + 1] >>> 0) + (lo >>> 0); H[k + 1] = l | 0; H[k] = (H[k] + hi + Math.floor(l / 4294967296)) | 0; };
  add(0, ah, al); add(2, bh, bl); add(4, ch, cl); add(6, dh, dl); add(8, eh, el); add(10, fh, fl); add(12, gh, gl); add(14, hh, hl);
}


// SHA-384/-512 with 64-bit integers: a small WebAssembly module assembled here (the JS version above needs 32-bit halves and is slower than the guest's translated
// code; i64 add/rotate are single instructions in wasm). Memory: H 0, I 64, O 128, B 192, W 320, K 960, T 1600 (64-bit words, little-endian). run(rounds, n)
// does PBKDF2's rounds 2..rounds from the states I and O on the block B (U1 and its padding), XORing the first n words of each U into T. No wasm (the page's
// ?disable=wasm, or a host without it): the JS pairs above (same bytes, tests/host-crypto.test.mjs).
const leb = v => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
const sleb = v => { const o = []; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
const sleb64 = v => { const o = []; v = BigInt(v); for (;;) { const b = Number(v & 0x7fn); v >>= 7n; if ((v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
function sha512Wasm() {
  const lg = i => [0x20, ...leb(i)], ls = i => [0x21, ...leb(i)], c32 = v => [0x41, ...sleb(v)], c64 = v => [0x42, ...sleb64(v)];
  const ld = off => [0x29, 3, ...leb(off)], st = off => [0x37, 3, ...leb(off)], ADD = [0x7c], XOR = [0x85], AND = [0x83], OR = [0x84], SHR = [0x88], ROR = [0x8a], I32ADD = [0x6a];
  const rot = (i, n) => [...lg(i), ...c64(n), ...ROR], shr = (i, n) => [...lg(i), ...c64(n), ...SHR];
  const H = 0, I = 64, O = 128, B = 192, W = 320, K = 960, T = 1600;
  // W[i] = W[i-16] + s0(W[i-15]) + W[i-7] + s1(W[i-2]); the address is W + i, loads at W + i - 120 and so on (offsets are unsigned, so i is kept as the byte index into W)
  const sched = [
    ...c32(128), ...ls(10),
    0x03, 0x40,
      ...lg(10), ...ld(W - 120), ...ls(11), ...rot(11, 1), ...rot(11, 8), ...XOR, ...shr(11, 7), ...XOR,            // s0 on the stack
      ...lg(10), ...ld(W - 128), ...ADD,
      ...lg(10), ...ld(W - 56), ...ADD,
      ...lg(10), ...ld(W - 16), ...ls(11), ...rot(11, 19), ...rot(11, 61), ...XOR, ...shr(11, 6), ...XOR, ...ADD,
      ...ls(8),
      ...lg(10), ...lg(8), ...st(W),
      ...lg(10), ...c32(8), ...I32ADD, ...ls(10), ...lg(10), ...c32(640), 0x49, 0x0d, 0,
    0x0b,
  ];
  const regs = [0, 1, 2, 3, 4, 5, 6, 7], [a, b, c, d, e, f, g, h] = regs;
  const body = [
    // t1 = h + S1(e) + Ch(e, f, g) + K[i] + W[i]
    ...lg(h), ...rot(e, 14), ...rot(e, 18), ...XOR, ...rot(e, 41), ...XOR, ...ADD,
    ...lg(g), ...lg(e), ...lg(f), ...lg(g), ...XOR, ...AND, ...XOR, ...ADD,
    ...lg(10), ...ld(K), ...ADD, ...lg(10), ...ld(W), ...ADD, ...ls(8),
    // t2 = S0(a) + Maj(a, b, c)
    ...rot(a, 28), ...rot(a, 34), ...XOR, ...rot(a, 39), ...XOR,
    ...lg(a), ...lg(b), ...AND, ...lg(c), ...lg(a), ...lg(b), ...OR, ...AND, ...OR, ...ADD, ...ls(9),
    ...lg(g), ...ls(h), ...lg(f), ...ls(g), ...lg(e), ...ls(f), ...lg(d), ...lg(8), ...ADD, ...ls(e), ...lg(c), ...ls(d), ...lg(b), ...ls(c), ...lg(a), ...ls(b), ...lg(8), ...lg(9), ...ADD, ...ls(a),
  ];
  const fix = [];   // H += a..h: an i32 address operand under each store (c32(0)), then the sum
  for (let k = 0; k < 8; k++) fix.push(...c32(0), ...c32(0), ...ld(H + 8 * k), ...lg(k), ...ADD, ...st(H + 8 * k));
  const load = []; for (let k = 0; k < 8; k++) load.push(...c32(0), ...ld(H + 8 * k), ...ls(k));
  const compressBody = [
    ...c32(0), ...ls(10), 0x03, 0x40, ...lg(10), ...lg(10), ...ld(B), ...st(W), ...lg(10), ...c32(8), ...I32ADD, ...ls(10), ...lg(10), ...c32(128), 0x49, 0x0d, 0, 0x0b,
    ...sched, ...load, ...c32(0), ...ls(10), 0x03, 0x40, ...body, ...lg(10), ...c32(8), ...I32ADD, ...ls(10), ...lg(10), ...c32(640), 0x49, 0x0d, 0, 0x0b, ...fix,
  ];
  // run(rounds, n): params 0 = rounds, 1 = n; locals 2 = r, 3 = k (i32)
  const copyState = from => { const o = []; for (let k = 0; k < 8; k++) o.push(...c32(0), ...c32(0), ...ld(from + 8 * k), ...st(H + 8 * k)); return o; };
  const run = [
    ...c32(1), ...ls(2),
    0x02, 0x40, 0x03, 0x40,
      ...lg(2), ...lg(0), 0x4f, 0x0d, 1,   // if r >= rounds break (i32.ge_u)
      ...copyState(I), 0x10, 0,
      ...c32(0), ...ls(3), 0x03, 0x40, ...lg(3), ...lg(3), ...ld(H), ...st(B), ...lg(3), ...c32(8), ...I32ADD, ...ls(3), ...lg(3), ...lg(1), ...c32(3), 0x74, 0x49, 0x0d, 0, 0x0b,
      ...copyState(O), 0x10, 0,
      ...c32(0), ...ls(3), 0x03, 0x40, ...lg(3), ...lg(3), ...ld(H), ...st(B), ...lg(3), ...lg(3), ...ld(T), ...lg(3), ...ld(H), ...XOR, ...st(T), ...lg(3), ...c32(8), ...I32ADD, ...ls(3), ...lg(3), ...lg(1), ...c32(3), 0x74, 0x49, 0x0d, 0, 0x0b,
      ...lg(2), ...c32(1), ...I32ADD, ...ls(2), 0x0c, 0,
    0x0b, 0x0b,
  ];
  const fn = (groups, code) => { const g = groups.flatMap(([n, t]) => [...leb(n), t]); const b = [...leb(groups.length), ...g, ...code, 0x0b]; return [...leb(b.length), ...b]; };
  const section = (id, bytes) => [id, ...leb(bytes.length), ...bytes];
  const types = [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 0], funcs = [2, 0, 1], mem = [1, 0, 1], exports = [2, 1, 0x6d, 2, 0, 3, 0x72, 0x75, 0x6e, 0, 1];
  const code = [2, ...fn([[10, 0x7e], [1, 0x7f], [1, 0x7e]], compressBody), ...fn([[2, 0x7f]], run)];
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, types), ...section(3, funcs), ...section(5, mem), ...section(7, exports), ...section(10, code)]);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes)), m = inst.exports.m, dv = new DataView(m.buffer);
  for (let i = 0; i < 80; i++) { dv.setInt32(K + 8 * i, K512[2 * i + 1], true); dv.setInt32(K + 8 * i + 4, K512[2 * i], true); }
  return { run: inst.exports.run, dv, buf: m.buffer };
}
let wasm512 = undefined;   // undefined: not tried; null: no WebAssembly (the JS pairs run)
export const hostCryptoPaths = { wasm: true };   // tests set wasm: false to run the JS pairs on a host that has WebAssembly

const be32 = (u8, o) => (u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3];
function hmacRoundsWasm(w, alg, istate, ostate, u, t, rounds) {
  const out = alg === 4 ? 48 : 64, dv = w.dv, B = 192, I = 64, O = 128, T = 1600;
  new Uint8Array(w.buf, I, 64).set(istate.subarray(0, 64)); new Uint8Array(w.buf, O, 64).set(ostate.subarray(0, 64));   // the guest's little-endian uint64 words are the module's
  const blk = new Uint8Array(128); blk.set(u.subarray(0, out)); blk[out] = 0x80;
  const word = (src, k) => [be32(src, 8 * k + 4), be32(src, 8 * k)];   // [lo, hi] of the k-th big-endian 64-bit word
  for (let k = 0; k < 16; k++) { const [lo, hi] = word(blk, k); dv.setInt32(B + 8 * k, lo, true); dv.setInt32(B + 8 * k + 4, hi, true); }
  dv.setInt32(B + 120, (128 + out) * 8, true); dv.setInt32(B + 124, 0, true);
  const tb = new Uint8Array(64); tb.set(t.subarray(0, out));
  for (let k = 0; k < 8; k++) { const [lo, hi] = word(tb, k); dv.setInt32(T + 8 * k, lo, true); dv.setInt32(T + 8 * k + 4, hi, true); }
  w.run(rounds >>> 0, out / 8);
  for (let k = 0; k < out / 8; k++) { const hi = dv.getInt32(B + 8 * k + 4, true), lo = dv.getInt32(B + 8 * k, true); for (let j = 0; j < 4; j++) { u[8 * k + j] = hi >>> (24 - 8 * j); u[8 * k + 4 + j] = lo >>> (24 - 8 * j); } }   // U_last, so a call can go on from here
  for (let k = 0; k < out / 8; k++) { const hi = dv.getInt32(T + 8 * k + 4, true), lo = dv.getInt32(T + 8 * k, true); for (let j = 0; j < 4; j++) { t[8 * k + j] = hi >>> (24 - 8 * j); t[8 * k + 4 + j] = lo >>> (24 - 8 * j); } }
  return 2 * Math.max(rounds - 1, 0);
}
/**
 * alg: 1 SHA-1, 2 SHA-224, 3 SHA-256, 4 SHA-384, 5 SHA-512 (CCPseudoRandomAlgorithm). istate / ostate: the digest's state words after the ipad / opad block, as the
 * library keeps them (32-bit words for SHA-1/-224/-256, 64-bit for SHA-384/-512, little-endian bytes); u: U1 (the digest size); t: the running XOR, updated in
 * place: t ^= U2 ^ ... ^ U_rounds, and u is left holding U_rounds (the next call continues from it). Returns the number of compressions run.
 */
export function hmacRounds(alg, istate, ostate, u, t, rounds) {
  if (alg >= 4 && hostCryptoPaths.wasm) {
    if (wasm512 === undefined) { try { wasm512 = sha512Wasm(); } catch { wasm512 = null; } }
    if (wasm512) return hmacRoundsWasm(wasm512, alg, istate, ostate, u, t, rounds);
  }
  const wide = alg >= 4, out = [0, 20, 28, 32, 48, 64][alg], blockWords = wide ? 32 : 16;
  const dv = s => new DataView(s.buffer, s.byteOffset, s.byteLength);
  const words = wide ? 16 : alg === 1 ? 5 : 8, I = new Int32Array(words), O = new Int32Array(words), H = new Int32Array(words), B = new Int32Array(blockWords);
  const di = dv(istate), dO = dv(ostate);
  if (wide) for (let k = 0; k < 8; k++) { I[2 * k] = di.getInt32(8 * k + 4, true); I[2 * k + 1] = di.getInt32(8 * k, true); O[2 * k] = dO.getInt32(8 * k + 4, true); O[2 * k + 1] = dO.getInt32(8 * k, true); }   // (hi, lo) from a little-endian uint64
  else for (let k = 0; k < words; k++) { I[k] = di.getInt32(4 * k, true); O[k] = dO.getInt32(4 * k, true); }
  const compress = alg === 1 ? sha1Block : wide ? sha512Block : sha256Block, outWords = out / 4;   // outWords: 32-bit words of a digest (the 64-bit words are two each, hi first: the big-endian order)
  // the block: U(r-1) in its first words, 0x80 after, zeros, the length in bits at the end ((blockBytes + out) * 8)
  const blockBytes = wide ? 128 : 64, tmp = new Uint8Array(blockBytes); tmp.set(u.subarray(0, out)); tmp[out] = 0x80;
  for (let k = 0; k < blockWords; k++) B[k] = be32(tmp, 4 * k);
  B[blockWords - 1] = (blockBytes + out) * 8 | 0;
  const T = new Int32Array(outWords); for (let k = 0; k < outWords; k++) T[k] = be32(t, 4 * k);
  for (let r = 1; r < rounds; r++) {
    H.set(I); compress(H, B); for (let k = 0; k < outWords; k++) B[k] = H[k];
    H.set(O); compress(H, B); for (let k = 0; k < outWords; k++) { B[k] = H[k]; T[k] ^= H[k]; }
  }
  for (let k = 0; k < outWords; k++) { t[4 * k] = T[k] >>> 24; t[4 * k + 1] = T[k] >>> 16; t[4 * k + 2] = T[k] >>> 8; t[4 * k + 3] = T[k]; u[4 * k] = B[k] >>> 24; u[4 * k + 1] = B[k] >>> 16; u[4 * k + 2] = B[k] >>> 8; u[4 * k + 3] = B[k]; }   // U_last in u: a call can go on from here
  return 2 * Math.max(rounds - 1, 0);
}

/**
 * lab_cc_hmac_rounds(alg, istate, ostate, u, t, rounds) -> 1 when the host computed them, 0 when the guest must (launch option hostCrypto off). In chunks of a few
 * milliseconds, after each of which the engine's heartbeat runs (process.cpu.progress: the CPU profile sample, the embedder's beat and the stop flag), as the guest's
 * own loop would reach it every 2^20 instructions: a stop request ends a long derivation and the page does not look stalled.
 */
const CHUNK = { 1: 20000, 2: 10000, 3: 10000, 4: 6000, 5: 6000 };
export function addHostCrypto(lib) {
  lib.lab_cc_hmac_rounds = (p, c) => {
    if (p.hostCrypto === false) return 0;
    const alg = Number(c.x[0]), rounds = Number(c.x[5]) >>> 0;
    if (alg < 1 || alg > 5) return 0;
    const out = [0, 20, 28, 32, 48, 64][alg], size = alg >= 4 ? 64 : alg === 1 ? 20 : 32, mem = p.memory;
    const is = mem.bytes(Number(c.x[1]), size).slice(), os = mem.bytes(Number(c.x[2]), size).slice(), u = mem.bytes(Number(c.x[3]), out).slice(), t = mem.bytes(Number(c.x[4]), out).slice();
    let left = Math.max(rounds - 1, 0);
    while (left > 0) {
      const n = Math.min(left, CHUNK[alg]); left -= n;
      const blocks = hmacRounds(alg, is, os, u, t, n + 1); p.apiAccounts?.host(alg, blocks);
      mem.copyIn(Number(c.x[4]), t);   // the guest's t is current at every heartbeat (a stop leaves it where the derivation was)
      if (left > 0) c.progress?.(c);
    }
    mem.copyIn(Number(c.x[3]), u);
    return 1;
  };
}
