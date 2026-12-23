// The Cryptographic Extension and its relatives for the interpreter (engine/neon.js): AESE / AESD / AESMC / AESIMC (FEAT_AES), SHA1C / SHA1P / SHA1M / SHA1H /
// SHA1SU0 / SHA1SU1 and SHA256H / SHA256H2 / SHA256SU0 / SHA256SU1 (FEAT_SHA1, FEAT_SHA256), SHA512H / SHA512H2 / SHA512SU0 / SHA512SU1 (FEAT_SHA512),
// EOR3 / BCAX / RAX1 / XAR (FEAT_SHA3). Each is computed as the Arm ARM pseudocode defines it (AESShiftRows, AESSubBytes, AESMixColumns and their inverses;
// SHAchoose, SHAparity, SHAmajority, SHAhashSIGMA0/1, SHA256hash, the ROL of the concatenated state), on the register bits. The S-box is built from its
// definition (the multiplicative inverse in GF(2^8) and the affine map of FIPS-197), not copied. An encoding of these groups that is unallocated, or one of the
// SM3 / SM4 forms the lab does not implement, returns false and the caller stops the run by name. The translator leaves all of them to the interpreter.

const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const M64 = (1n << 64n) - 1n;

// ---- AES tables, from the definition
const xtime = b => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;
const gmul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xtime(a); b >>= 1; } return r; };
const SBOX = new Uint8Array(256), INV_SBOX = new Uint8Array(256);
for (let x = 0; x < 256; x++) {
  let inv = 0; if (x) for (let y = 1; y < 256; y++) if (gmul(x, y) === 1) { inv = y; break; }
  let s = inv; for (let k = 1; k <= 4; k++) s ^= ((inv << k) | (inv >> (8 - k))) & 0xff;
  SBOX[x] = s ^ 0x63; INV_SBOX[s ^ 0x63] = x;
}
// byte i of the result is byte SHIFT[i] of the operand (the state is column-major: byte r + 4c is row r, column c)
const SHIFT = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11], INV_SHIFT = [0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3];
const state = new Uint8Array(16), tmp = new Uint8Array(16);

function aes(cpu, word) {   // 0100 1110 size 10100 opcode 10 Rn Rd (size 00)
  const opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5), buf = cpu.vbuf, d = rd * 16, n = rn * 16;
  if (field(word, 22, 2) !== 0 || opcode < 0b00100 || opcode > 0b00111) return false;
  if (opcode <= 0b00101) {   // AESE / AESD: AddRoundKey (Vd EOR Vn), then (Inv)ShiftRows and (Inv)SubBytes
    const shift = opcode === 0b00100 ? SHIFT : INV_SHIFT, box = opcode === 0b00100 ? SBOX : INV_SBOX;
    for (let i = 0; i < 16; i++) tmp[i] = buf[d + i] ^ buf[n + i];
    for (let i = 0; i < 16; i++) state[i] = box[tmp[shift[i]]];
  } else {   // AESMC / AESIMC: (Inv)MixColumns of Vn
    const [c0, c1, c2, c3] = opcode === 0b00110 ? [2, 3, 1, 1] : [14, 11, 13, 9];
    for (let c = 0; c < 4; c++) {
      const a = [buf[n + 4 * c], buf[n + 4 * c + 1], buf[n + 4 * c + 2], buf[n + 4 * c + 3]];
      for (let r = 0; r < 4; r++) state[4 * c + r] = gmul(a[r], c0) ^ gmul(a[(r + 1) & 3], c1) ^ gmul(a[(r + 2) & 3], c2) ^ gmul(a[(r + 3) & 3], c3);
    }
  }
  buf.set(state, d); return true;
}

// ---- SHA-1 / SHA-256 on 32-bit words (numbers, >>> 0)
const rol = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0, ror = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const choose = (x, y, z) => (((y ^ z) & x) ^ z) >>> 0, parity = (x, y, z) => (x ^ y ^ z) >>> 0, majority = (x, y, z) => ((x & y) | ((x | y) & z)) >>> 0;
const sigma0 = x => (ror(x, 2) ^ ror(x, 13) ^ ror(x, 22)) >>> 0, sigma1 = x => (ror(x, 6) ^ ror(x, 11) ^ ror(x, 25)) >>> 0;
const words = (cpu, reg) => { const v = cpu.vview, o = reg * 16; return [v.getUint32(o, true), v.getUint32(o + 4, true), v.getUint32(o + 8, true), v.getUint32(o + 12, true)]; };
const setWords = (cpu, reg, w) => { const v = cpu.vview, o = reg * 16; cpu.vbuf.fill(0, o, o + 16); for (let i = 0; i < w.length; i++) v.setUint32(o + 4 * i, w[i] >>> 0, true); return true; };

function sha1Hash(x, y, w, f) {   // SHA1C / SHA1P / SHA1M: X the 128-bit state (4 words), Y the 32-bit one; <Y, X> = ROL(Y:X, 32) after each element
  x = x.slice();
  for (let e = 0; e < 4; e++) {
    const t = f(x[1], x[2], x[3]);
    y = (y + rol(x[0], 5) + t + w[e]) >>> 0;
    x[1] = rol(x[1], 30);
    const top = x[3]; x[3] = x[2]; x[2] = x[1]; x[1] = x[0]; x[0] = y; y = top;
  }
  return x;
}
function sha256Hash(x, y, w, part1) {   // SHA256hash(X, Y, W, part1); <Y, X> = ROL(Y:X, 32) after each element
  x = x.slice(); y = y.slice();
  for (let e = 0; e < 4; e++) {
    const chs = choose(y[0], y[1], y[2]), maj = majority(x[0], x[1], x[2]), t = (y[3] + sigma1(y[0]) + chs + w[e]) >>> 0;
    x[3] = (t + x[3]) >>> 0;
    y[3] = (t + sigma0(x[0]) + maj) >>> 0;
    const xTop = x[3], yTop = y[3];
    x[3] = x[2]; x[2] = x[1]; x[1] = x[0]; x[0] = yTop;
    y[3] = y[2]; y[2] = y[1]; y[1] = y[0]; y[0] = xTop;
  }
  return part1 ? x : y;
}

function shaThree(cpu, word) {   // 0101 1110 size 0 Rm 0 opcode 00 Rn Rd (size 00)
  const opcode = field(word, 12, 3), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  if (field(word, 22, 2) !== 0 || opcode === 0b111) return false;
  const d = words(cpu, rd), n = words(cpu, rn), m = words(cpu, rm);
  switch (opcode) {
    case 0b000: return setWords(cpu, rd, sha1Hash(d, n[0], m, choose));     // SHA1C
    case 0b001: return setWords(cpu, rd, sha1Hash(d, n[0], m, parity));     // SHA1P
    case 0b010: return setWords(cpu, rd, sha1Hash(d, n[0], m, majority));   // SHA1M
    case 0b011: { const r = [d[2], d[3], n[0], n[1]]; return setWords(cpu, rd, r.map((v, i) => v ^ d[i] ^ m[i])); }   // SHA1SU0: (Vn<63:0>:Vd<127:64>) EOR Vd EOR Vm
    case 0b100: return setWords(cpu, rd, sha256Hash(d, n, m, true));        // SHA256H (Qd, Qn, Vm.4S)
    case 0b101: return setWords(cpu, rd, sha256Hash(n, d, m, false));       // SHA256H2 (Qd, Qn, Vm.4S)
    default: {   // SHA256SU1
      const t0 = [n[1], n[2], n[3], m[0]], s1 = x => (ror(x, 17) ^ ror(x, 19) ^ (x >>> 10)) >>> 0, r = [];
      for (let e = 0; e < 2; e++) r[e] = (s1(m[2 + e]) + d[e] + t0[e]) >>> 0;
      for (let e = 2; e < 4; e++) r[e] = (s1(r[e - 2]) + d[e] + t0[e]) >>> 0;
      return setWords(cpu, rd, r);
    }
  }
}
function shaTwo(cpu, word) {   // 0101 1110 size 10100 opcode 10 Rn Rd (size 00)
  const opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  if (field(word, 22, 2) !== 0 || opcode > 0b00010) return false;
  const n = words(cpu, rn);
  if (opcode === 0b00000) return setWords(cpu, rd, [rol(n[0], 30)]);   // SHA1H: Sd = ROL(Sn, 30)
  const d = words(cpu, rd);
  if (opcode === 0b00001) {   // SHA1SU1
    const t = [d[0] ^ n[1], d[1] ^ n[2], d[2] ^ n[3], d[3]];
    return setWords(cpu, rd, [rol(t[0], 1), rol(t[1], 1), rol(t[2], 1), (rol(t[3], 1) ^ rol(t[0], 2)) >>> 0]);
  }
  const t = [d[1], d[2], d[3], n[0]];   // SHA256SU0
  return setWords(cpu, rd, t.map((x, e) => ((ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + d[e]) >>> 0));
}

// ---- SHA-512 and SHA-3 on 64-bit lanes (BigInt)
const ror64 = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & M64, rol64 = (x, n) => ror64(x, (64 - n) % 64);
const dwords = (cpu, reg) => { const v = cpu.vview, o = reg * 16; return [v.getBigUint64(o, true), v.getBigUint64(o + 8, true)]; };
const setDwords = (cpu, reg, lo, hi) => { const v = cpu.vview, o = reg * 16; v.setBigUint64(o, lo & M64, true); v.setBigUint64(o + 8, hi & M64, true); return true; };

function sha512Three(cpu, word) {   // 1100 1110 011 Rm 1 O 00 opcode Rn Rd
  if (bit(word, 14)) return false;   // SM3PARTW1 / SM3PARTW2 / SM4EKEY
  const opcode = field(word, 10, 2), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
  const [nl, nh] = dwords(cpu, rn), [ml, mh] = dwords(cpu, rm), [dl, dh] = dwords(cpu, rd);
  switch (opcode) {
    case 0: {   // SHA512H (Qd, Qn, Vm.2D): X = Vn, Y = Vm, W = Vd
      const S1 = x => ror64(x, 14) ^ ror64(x, 18) ^ ror64(x, 41);
      const hi = (((mh & nl) ^ (~mh & M64 & nh)) + S1(mh) + dh) & M64, t = (hi + ml) & M64;
      const lo = (((t & mh) ^ (~t & M64 & nl)) + S1(t) + dl) & M64;
      return setDwords(cpu, rd, lo, hi);
    }
    case 1: {   // SHA512H2 (Qd, Qn, Vm.2D)
      const S0 = x => ror64(x, 28) ^ ror64(x, 34) ^ ror64(x, 39);
      const hi = (((nl & mh) ^ (nl & ml) ^ (mh & ml)) + S0(ml) + dh) & M64;
      const lo = (((hi & ml) ^ (hi & mh) ^ (mh & ml)) + S0(hi) + dl) & M64;
      return setDwords(cpu, rd, lo, hi);
    }
    case 2: {   // SHA512SU1 (Vd.2D, Vn.2D, Vm.2D)
      const s1 = x => ror64(x, 19) ^ ror64(x, 61) ^ (x >> 6n);
      return setDwords(cpu, rd, dl + s1(nl) + ml, dh + s1(nh) + mh);
    }
    default: return setDwords(cpu, rd, nl ^ rol64(ml, 1), nh ^ rol64(mh, 1));   // RAX1: Vn EOR ROL(Vm, 1)
  }
}
function sha512Two(cpu, word) {   // 1100 1110 1100 0000 1000 opcode Rn Rd
  if (field(word, 10, 2) !== 0) return false;   // SM4E and the unallocated forms
  const rd = word & 31, rn = field(word, 5, 5), [nl] = dwords(cpu, rn), [dl, dh] = dwords(cpu, rd), s0 = x => ror64(x, 1) ^ ror64(x, 8) ^ (x >> 7n);
  return setDwords(cpu, rd, dl + s0(dh), dh + s0(nl));   // SHA512SU0
}
function fourReg(cpu, word) {   // 1100 1110 0 Op0 Rm 0 Ra Rn Rd: EOR3 / BCAX (SM3SS1 is not implemented)
  const op0 = field(word, 21, 2), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5);
  if (op0 > 1) return false;
  const [nl, nh] = dwords(cpu, rn), [ml, mh] = dwords(cpu, rm), [al, ah] = dwords(cpu, ra);
  if (op0 === 0) return setDwords(cpu, rd, nl ^ ml ^ al, nh ^ mh ^ ah);              // EOR3
  return setDwords(cpu, rd, nl ^ (ml & ~al & M64), nh ^ (mh & ~ah & M64));             // BCAX: Vn EOR (Vm AND NOT Va)
}
function xar(cpu, word) {   // 1100 1110 100 Rm imm6 Rn Rd: ROR(Vn EOR Vm, imm6) in each 64-bit lane
  const rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), imm6 = field(word, 10, 6);
  const [nl, nh] = dwords(cpu, rn), [ml, mh] = dwords(cpu, rm), r = x => imm6 === 0 ? x : ror64(x, imm6);
  return setDwords(cpu, rd, r(nl ^ ml), r(nh ^ mh));
}

/** The cryptographic groups: true when `word` is one of them and was executed; false otherwise (an unallocated form of these groups, SM3 / SM4, or another group). */
export function executeCrypto(cpu, word) {
  if (((word & 0xff3e0c00) >>> 0) === 0x4e280800) return aes(cpu, word);           // crypto AES (size checked inside)
  if (((word & 0xff208c00) >>> 0) === 0x5e000000) return shaThree(cpu, word);      // crypto three-register SHA
  if (((word & 0xff3e0c00) >>> 0) === 0x5e280800) return shaTwo(cpu, word);        // crypto two-register SHA
  if (!bit(word, 31)) return false;
  if (((word & 0xffe0b000) >>> 0) === 0xce608000) return sha512Three(cpu, word);   // crypto three-register SHA512 (and SM3PARTW / SM4EKEY)
  if (((word & 0xfffff000) >>> 0) === 0xcec08000) return sha512Two(cpu, word);     // crypto two-register SHA512 (and SM4E)
  if (((word & 0xff808000) >>> 0) === 0xce000000) return fourReg(cpu, word);       // crypto four-register
  if (((word & 0xffe00000) >>> 0) === 0xce800000) return xar(cpu, word);           // XAR
  return false;
}
/** Does `word` fall in one of the cryptographic groups' encoding spaces (so that no other Advanced SIMD group decodes it)? */
export function inCryptoSpace(word) {
  return ((word & 0xff3e0c00) >>> 0) === 0x4e280800 || ((word & 0xff208c00) >>> 0) === 0x5e000000 || ((word & 0xff3e0c00) >>> 0) === 0x5e280800 || (bit(word, 31) === 1);
}
