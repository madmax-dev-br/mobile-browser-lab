
// Synchronous pure-JS MD5, SHA-1, SHA-2 digests for the lab's own hosts (the Settings secure-ID hash, SerialVersionUID-style class digests, font-fallback cache keys): host code cannot wait for
// WebCrypto. The java.security API itself -- MessageDigest and every other algorithm an app can name -- is the original libcore + Conscrypt over BoringSSL (src/jca-host.js, framework-aosp/jca-sources.txt).
const rotl = (x, n) => (x << n) | (x >>> (32 - n)), rotr = (x, n) => (x >>> n) | (x << (32 - n));

const KMD5 = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);
const SMD5 = new Uint8Array([7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]);
const WMD5 = new Uint32Array(16);
const W1 = new Int32Array(80);
const W256 = new Int32Array(64);

function md5(data) {
  const bytes = padded(data, 'le'), view = new DataView(bytes.buffer), m = WMD5;
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let o = 0; o < bytes.length; o += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(o + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + KMD5[i] + m[g]) | 0; A = D; D = C; C = B; B = (B + rotl(F, SMD5[(i >> 4) * 4 + (i & 3)])) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  out.setUint32(0, a0 >>> 0, true); out.setUint32(4, b0 >>> 0, true); out.setUint32(8, c0 >>> 0, true); out.setUint32(12, d0 >>> 0, true);
  return new Uint8Array(out.buffer);
}
function padded(data, endian, block = 64, lengthBytes = 8) {
  const total = Math.ceil((data.length + 1 + lengthBytes) / block) * block, out = new Uint8Array(total); out.set(data); out[data.length] = 0x80;
  const view = new DataView(out.buffer), bits = BigInt(data.length) * 8n;
  if (endian === 'le') { view.setUint32(total - 8, Number(bits & 0xffffffffn), true); view.setUint32(total - 4, Number(bits >> 32n), true); }
  else if (lengthBytes === 16) { view.setBigUint64(total - 16, 0n, false); view.setBigUint64(total - 8, bits, false); }
  else view.setBigUint64(total - 8, bits, false);
  return out;
}
function sha1(data) {
  const bytes = padded(data, 'be'), view = new DataView(bytes.buffer), w = W1;
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  for (let o = 0; o < bytes.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(o + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (rotl(a, 5) + f + e + k + w[i]) | 0; e = d; d = c; c = rotl(b, 30); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new DataView(new ArrayBuffer(20));
  out.setUint32(0, h0 >>> 0, false); out.setUint32(4, h1 >>> 0, false); out.setUint32(8, h2 >>> 0, false); out.setUint32(12, h3 >>> 0, false); out.setUint32(16, h4 >>> 0, false);
  return new Uint8Array(out.buffer);
}
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const SHA256_TAIL = new Uint8Array(128);
let fastSha256 = null;
/** Registers an optional Wasm-backed synchronous SHA-256 accelerator; pure-JS SHA-256 remains the fallback. */
export function setFastSha256(fn) { fastSha256 = fn; }
export function clearFastSha256(fn) { if (fastSha256 === fn) fastSha256 = null; }
function sha256(data, is224) {
  if (fastSha256 !== null && data.length >= 256) {
    const fast = fastSha256(data, is224);
    if (fast !== null) return fast;
  }
  let h0 = is224 ? 0xc1059ed8 : 0x6a09e667, h1 = is224 ? 0x367cd507 : 0xbb67ae85, h2 = is224 ? 0x3070dd17 : 0x3c6ef372, h3 = is224 ? 0xf70e5939 : 0xa54ff53a;
  let h4 = is224 ? 0xffc00b31 : 0x510e527f, h5 = is224 ? 0x68581511 : 0x9b05688c, h6 = is224 ? 0x64f98fa7 : 0x1f83d9ab, h7 = is224 ? 0xbefa4fa4 : 0x5be0cd19;
  const w = W256, k = K256, len = data.length, fullEnd = len & ~63;
  // Hash full 64-byte blocks directly from `data` without copying multi-megabyte inputs into a padded buffer.
  for (let o = 0; o < fullEnd; o += 64) {
    for (let i = 0, p = o; i < 16; i++, p += 4) w[i] = (data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3];
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  const rem = len - fullEnd, tailLen = rem + 9 <= 64 ? 64 : 128, tail = SHA256_TAIL;
  tail.fill(0, 0, tailLen);
  for (let i = 0; i < rem; i++) tail[i] = data[fullEnd + i];
  tail[rem] = 0x80;
  const bitHi = Math.floor(len / 0x20000000), bitLo = (len << 3) >>> 0;
  tail[tailLen - 8] = (bitHi >>> 24) & 255; tail[tailLen - 7] = (bitHi >>> 16) & 255; tail[tailLen - 6] = (bitHi >>> 8) & 255; tail[tailLen - 5] = bitHi & 255;
  tail[tailLen - 4] = (bitLo >>> 24) & 255; tail[tailLen - 3] = (bitLo >>> 16) & 255; tail[tailLen - 2] = (bitLo >>> 8) & 255; tail[tailLen - 1] = bitLo & 255;
  for (let o = 0; o < tailLen; o += 64) {
    for (let i = 0, p = o; i < 16; i++, p += 4) w[i] = (tail[p] << 24) | (tail[p + 1] << 16) | (tail[p + 2] << 8) | tail[p + 3];
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  const out = new Uint8Array(is224 ? 28 : 32);
  out[0] = (h0 >>> 24) & 255; out[1] = (h0 >>> 16) & 255; out[2] = (h0 >>> 8) & 255; out[3] = h0 & 255;
  out[4] = (h1 >>> 24) & 255; out[5] = (h1 >>> 16) & 255; out[6] = (h1 >>> 8) & 255; out[7] = h1 & 255;
  out[8] = (h2 >>> 24) & 255; out[9] = (h2 >>> 16) & 255; out[10] = (h2 >>> 8) & 255; out[11] = h2 & 255;
  out[12] = (h3 >>> 24) & 255; out[13] = (h3 >>> 16) & 255; out[14] = (h3 >>> 8) & 255; out[15] = h3 & 255;
  out[16] = (h4 >>> 24) & 255; out[17] = (h4 >>> 16) & 255; out[18] = (h4 >>> 8) & 255; out[19] = h4 & 255;
  out[20] = (h5 >>> 24) & 255; out[21] = (h5 >>> 16) & 255; out[22] = (h5 >>> 8) & 255; out[23] = h5 & 255;
  out[24] = (h6 >>> 24) & 255; out[25] = (h6 >>> 16) & 255; out[26] = (h6 >>> 8) & 255; out[27] = h6 & 255;
  if (!is224) { out[28] = (h7 >>> 24) & 255; out[29] = (h7 >>> 16) & 255; out[30] = (h7 >>> 8) & 255; out[31] = h7 & 255; }
  return out;
}
const K512 = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];
const H512 = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
function sha512(data, is384) {
  const H = is384 ? [0xcbbb9d5dc1059ed8n, 0x629a292a367cd507n, 0x9159015a3070dd17n, 0x152fecd8f70e5939n, 0x67332667ffc00b31n, 0x8eb44a8768581511n, 0xdb0c2e0d64f98fa7n, 0x47b5481dbefa4fa4n] : [...H512];
  const M = (1n << 64n) - 1n, rr = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & M, bytes = padded(data, 'be', 128, 16), view = new DataView(bytes.buffer);
  for (let o = 0; o < bytes.length; o += 128) {
    const w = new Array(80); for (let i = 0; i < 16; i++) w[i] = view.getBigUint64(o + i * 8, false);
    for (let i = 16; i < 80; i++) { const s0 = rr(w[i - 15], 1) ^ rr(w[i - 15], 8) ^ (w[i - 15] >> 7n), s1 = rr(w[i - 2], 19) ^ rr(w[i - 2], 61) ^ (w[i - 2] >> 6n); w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & M; }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 80; i++) { const t1 = (h + (rr(e, 14) ^ rr(e, 18) ^ rr(e, 41)) + ((e & f) ^ (~e & M & g)) + K512[i] + w[i]) & M, t2 = ((rr(a, 28) ^ rr(a, 34) ^ rr(a, 39)) + ((a & b) ^ (a & c) ^ (b & c))) & M; h = g; g = f; f = e; e = (d + t1) & M; d = c; c = b; b = a; a = (t1 + t2) & M; }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) & M; });
  }
  const out = new DataView(new ArrayBuffer(64)); H.forEach((v, i) => out.setBigUint64(i * 8, v, false)); return new Uint8Array(out.buffer, 0, is384 ? 48 : 64);
}
export const DIGESTS = { 'MD5': { fn: md5, length: 16 }, 'SHA-1': { fn: sha1, length: 20 }, 'SHA-224': { fn: d => sha256(d, true), length: 28 }, 'SHA-256': { fn: d => sha256(d, false), length: 32 }, 'SHA-384': { fn: d => sha512(d, true), length: 48 }, 'SHA-512': { fn: d => sha512(d, false), length: 64 } };
