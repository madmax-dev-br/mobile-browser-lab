// A small WebAssembly binary writer for the ARM64 translation tier (src/arm64/translate.js): opcodes, LEB128 immediates, structured control with label depths, and
// the module around one function. Only what the tier emits; the encodings are the WebAssembly core specification's (binary format), memory64, multi-memory and SIMD.

export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, void: 0x40 };
export const OP = {
  unreachable: 0x00, call: 0x10, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, br_if: 0x0d, br_table: 0x0e, return: 0x0f, drop: 0x1a, select: 0x1b,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22, global_get: 0x23,
  i32_load: 0x28, i64_load: 0x29, f64_load: 0x2b, i32_load8_s: 0x2c, i32_load8_u: 0x2d, i32_load16_s: 0x2e, i32_load16_u: 0x2f,
  i64_load8_s: 0x30, i64_load8_u: 0x31, i64_load16_s: 0x32, i64_load16_u: 0x33, i64_load32_s: 0x34, i64_load32_u: 0x35,
  i32_store: 0x36, i64_store: 0x37, f64_store: 0x39, i32_store8: 0x3a, i32_store16: 0x3b, i64_store8: 0x3c, i64_store16: 0x3d, i64_store32: 0x3e,
  i32_const: 0x41, i64_const: 0x42, f64_const: 0x44,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a, i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_lt_u: 0x54, i64_gt_s: 0x55, i64_gt_u: 0x56, i64_le_s: 0x57, i64_le_u: 0x58, i64_ge_s: 0x59, i64_ge_u: 0x5a,
  f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_gt: 0x64, f64_le: 0x65, f64_ge: 0x66, f32_eq: 0x5b, f32_ne: 0x5c, f32_lt: 0x5d, f32_gt: 0x5e, f32_le: 0x5f, f32_ge: 0x60,
  i64_reinterpret_f64: 0xbd, f64_reinterpret_i64: 0xbf, i32_reinterpret_f32: 0xbc, f32_reinterpret_i32: 0xbe, f32_convert_i32_s: 0xb2, f32_convert_i32_u: 0xb3, f32_convert_i64_s: 0xb4, f32_convert_i64_u: 0xb5, f64_copysign: 0xa6, f32_copysign: 0x98,
  f32_load: 0x2a, f32_store: 0x38,
  f32_abs: 0x8b, f32_neg: 0x8c, f32_ceil: 0x8d, f32_floor: 0x8e, f32_trunc: 0x8f, f32_nearest: 0x90, f32_sqrt: 0x91, f32_add: 0x92, f32_sub: 0x93, f32_mul: 0x94, f32_div: 0x95, f32_min: 0x96, f32_max: 0x97,
  f64_abs: 0x99, f64_neg: 0x9a, f64_ceil: 0x9b, f64_floor: 0x9c, f64_trunc: 0x9d, f64_nearest: 0x9e, f64_sqrt: 0x9f, f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3, f64_min: 0xa4, f64_max: 0xa5,
  f32_demote_f64: 0xb6, f64_convert_i32_s: 0xb7, f64_convert_i32_u: 0xb8, f64_convert_i64_s: 0xb9, f64_promote_f32: 0xbb,
  i32_clz: 0x67, i32_ctz: 0x68, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_div_u: 0x6e, i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotr: 0x78,
  i64_clz: 0x79, i64_ctz: 0x7a, i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f, i64_div_u: 0x80, i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88, i64_rotr: 0x8a,
  return_call: 0x12, return_call_indirect: 0x13, i64_trunc_f64_u: 0xb1, i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad, f64_convert_i64_u: 0xba,
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1, i64_extend8_s: 0xc2, i64_extend16_s: 0xc3, i64_extend32_s: 0xc4,
};
export const SAT = { i32_f32_s: 0, i32_f32_u: 1, i32_f64_s: 2, i32_f64_u: 3, i64_f32_s: 4, i64_f32_u: 5, i64_f64_s: 6, i64_f64_u: 7 };   // 0xfc prefix: trunc_sat
export const ATOMIC = {
  fence: 0x03,
  i32_load: 0x10, i64_load: 0x11, i32_store: 0x17, i64_store: 0x18,
  i32_rmw_add: 0x1e, i64_rmw_add: 0x1f, i32_rmw_sub: 0x25, i64_rmw_sub: 0x26,
  i32_rmw_and: 0x2c, i64_rmw_and: 0x2d, i32_rmw_or: 0x33, i64_rmw_or: 0x34, i32_rmw_xor: 0x3a, i64_rmw_xor: 0x3b,
  i32_rmw_xchg: 0x41, i64_rmw_xchg: 0x42, i32_rmw_cmpxchg: 0x48, i64_rmw_cmpxchg: 0x49,
  i64_load8_u: 0x14, i64_load16_u: 0x15, i64_load32_u: 0x16, i64_rmw8_cmpxchg_u: 0x4c, i64_rmw16_cmpxchg_u: 0x4d, i64_rmw32_cmpxchg_u: 0x4e,   // the narrow forms, zero-extended to i64
};
export const SIMD = { v128_load: 0x00, v128_store: 0x0b, v128_const: 0x0c };
// SIMD operators by lane size (8, 16, 32, 64 bits); null where WebAssembly has none
export const V = {
  not: 77, and: 78, andnot: 79, or: 80, xor: 81, bitselect: 82,
  splat: [15, 16, 17, 18], extract: [22, 25, 27, 29], replace: [23, 26, 28, 30],
  eq: [35, 45, 55, 214], gt_s: [39, 49, 59, 217], ge_s: [43, 53, 63, 219], le_s: [41, 51, 61, 218], lt_s: [37, 47, 57, 216], gt_u: [40, 50, 60, null], ge_u: [44, 54, 64, null], lt_u: [38, 48, 58, null],
  abs: [96, 128, 160, 192], neg: [97, 129, 161, 193], popcnt: [98, null, null, null],
  shl: [107, 139, 171, 203], shr_s: [108, 140, 172, 204], shr_u: [109, 141, 173, 205],
  add: [110, 142, 174, 206], sub: [113, 145, 177, 209], mul: [null, 149, 181, null],
  add_sat_s: [111, 143, null, null], add_sat_u: [112, 144, null, null], sub_sat_s: [114, 146, null, null], sub_sat_u: [115, 147, null, null],
  min_s: [118, 150, 182, null], min_u: [119, 151, 183, null], max_s: [120, 152, 184, null], max_u: [121, 153, 185, null], avgr_u: [123, 155, null, null],
  swizzle: 14, bitmask8: 100,
};
// floating-point SIMD operators by lane size (32, 64 bits)
export const VF = { eq: [65, 71], ne: [66, 72], lt: [67, 73], gt: [68, 74], le: [69, 75], ge: [70, 76], abs: [224, 236], add: [228, 240], sub: [229, 241], mul: [230, 242], div: [231, 243], min: [232, 244], max: [233, 245],
  ceil: [103, 116], floor: [104, 117], trunc: [105, 122], nearest: [106, 148] };
// integer SIMD operators beyond V (macho adaptation): pairwise widening adds, widening multiplies by lane size of the source (8, 16, 32 bits), int <-> float of 32-bit lanes
export const VX = {
  extaddPairwise_s: [124, 126, null], extaddPairwise_u: [125, 127, null],
  extmul_low_s: [156, 188, 220], extmul_high_s: [157, 189, 221], extmul_low_u: [158, 190, 222], extmul_high_u: [159, 191, 223],
  trunc_sat_f32_s: 248, trunc_sat_f32_u: 249, convert_i32_s: 250, convert_i32_u: 251,
};

// The encoders take a Number or a BigInt. Indices, offsets and 32-bit constants (nearly every call while a region compiles) take the Number paths, which emit the same bytes
// as the BigInt ones without allocating a BigInt per step; anything else (64-bit constants) goes through BigInt.
export function uleb(out, value) {
  if (typeof value === 'number') {
    if (value >= 0 && value < 0x80) { out.push(value); return; }
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
      let v = value; do { let byte = v & 0x7f; v = Math.floor(v / 128); if (v !== 0) byte |= 0x80; out.push(byte); } while (v !== 0); return;
    }
  }
  let v = BigInt(value);
  do { let byte = Number(v & 0x7fn); v >>= 7n; if (v !== 0n) byte |= 0x80; out.push(byte); } while (v !== 0n);
}
const INT32_MIN = -0x80000000, INT32_MAX = 0x7fffffff;
// a safe integer beyond 32 bits, in Numbers: v - floor(v / 128) * 128 is the low 7 bits (two's complement) and floor(v / 128) the arithmetic shift, exactly
// for every |v| < 2^53 (a division by a power of two and a floor are exact there): the same bytes as the BigInt loop, without a BigInt per step
function slebSafe(out, value) {
  let v = value;
  for (;;) { const q = Math.floor(v / 128), byte = v - q * 128; v = q; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); out.push(done ? byte : byte | 0x80); if (done) return; }
}
// the encodings of the 64-bit constants beyond 2^53 a region uses again and again (masks, M64 halves): made once with BigInts, then copied
const wideSleb = new Map();
function slebWide(out, value) {
  let bytes = wideSleb.get(value);
  if (bytes === undefined) {
    bytes = []; let v = value;
    for (;;) { const byte = Number(v & 0x7fn); v >>= 7n; const done = (v === 0n && !(byte & 0x40)) || (v === -1n && (byte & 0x40)); bytes.push(done ? byte : byte | 0x80); if (done) break; }
    if (wideSleb.size < 4096) wideSleb.set(value, bytes);
  }
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
}
export function sleb(out, value) {
  if (typeof value === 'number') {
    if (value >= -64 && value <= 63) { out.push(value & 0x7f); return; }
    if (Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX) {
      let v = value; for (;;) { const byte = v & 0x7f; v >>= 7; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); out.push(done ? byte : byte | 0x80); if (done) return; }
    }
    if (Number.isSafeInteger(value)) { slebSafe(out, value); return; }
  } else if (typeof value === 'bigint' && value >= -0x80000000n && value <= 0x7fffffffn) {
    let v = Number(value); for (;;) { const byte = v & 0x7f; v >>= 7; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); out.push(done ? byte : byte | 0x80); if (done) return; }
  } else if (typeof value === 'bigint') {
    if (value >= -0x1fffffffffffffn && value <= 0x1fffffffffffffn) { slebSafe(out, Number(value)); return; }
    slebWide(out, value); return;
  }
  slebWide(out, BigInt(value));
}
// i64.const's immediate: the value as a signed 64-bit integer (BigInt.asIntN(64, ...)), its sleb; a safe integer Number is its own signed value
const i64Const = new Map();
const i64Of = value => typeof value === 'number' && Number.isSafeInteger(value) ? value : typeof value === 'bigint' && value >= -0x8000000000000000n && value <= 0x7fffffffffffffffn ? value : BigInt.asIntN(64, BigInt(value));
// Shared byte-buffer encoders for Code (zero JS Array allocation during Wasm emission).
const f64View = new DataView(new ArrayBuffer(8));
const f64Bytes = new Uint8Array(f64View.buffer);
const pushF64 = (out, value) => { f64View.setFloat64(0, value, true); for (let i = 0; i < 8; i++) out.push(f64Bytes[i]); };

/** A function body under construction: typed Uint8Array byte buffer, plus the open structured blocks (for br depths). */
export class Code {
  constructor(initialCap = 256) { this._buf = new Uint8Array(initialCap); this._len = 0; this.level = 0; this.localRefs = null; }
  _grow(need) {
    let cap = this._buf.length;
    while (cap < need) cap <<= 1;
    const next = new Uint8Array(cap);
    next.set(this._buf.subarray(0, this._len), 0);
    this._buf = next;
  }
  _put1(a) { const l = this._len; if (l + 1 > this._buf.length) this._grow(l + 1); this._buf[l] = a; this._len = l + 1; }
  _put2(a, b) { const l = this._len; if (l + 2 > this._buf.length) this._grow(l + 2); this._buf[l] = a; this._buf[l + 1] = b; this._len = l + 2; }
  _uleb(value) {
    if (typeof value === 'number') {
      if (value >= 0 && value < 0x80) { this._put1(value); return; }
      if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
        let l = this._len; if (l + 5 > this._buf.length) this._grow(l + 5);
        const buf = this._buf; let v = value;
        do { let byte = v & 0x7f; v = Math.floor(v / 128); if (v !== 0) byte |= 0x80; buf[l++] = byte; } while (v !== 0);
        this._len = l; return;
      }
    }
    let l = this._len; if (l + 10 > this._buf.length) this._grow(l + 10);
    const buf = this._buf; let v = BigInt(value);
    do { let byte = Number(v & 0x7fn); v >>= 7n; if (v !== 0n) byte |= 0x80; buf[l++] = byte; } while (v !== 0n);
    this._len = l;
  }
  _sleb(value) {
    if (typeof value === 'number') {
      if (value >= -64 && value <= 63) { this._put1(value & 0x7f); return; }
      if (Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX) {
        let l = this._len; if (l + 5 > this._buf.length) this._grow(l + 5);
        const buf = this._buf; let v = value;
        for (;;) { const byte = v & 0x7f; v >>= 7; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); buf[l++] = done ? byte : byte | 0x80; if (done) { this._len = l; return; } }
      }
      if (Number.isSafeInteger(value)) {
        let l = this._len; if (l + 10 > this._buf.length) this._grow(l + 10);
        const buf = this._buf; let v = value;
        for (;;) { const q = Math.floor(v / 128), byte = v - q * 128; v = q; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); buf[l++] = done ? byte : byte | 0x80; if (done) { this._len = l; return; } }
      }
    } else if (typeof value === 'bigint' && value >= -0x80000000n && value <= 0x7fffffffn) {
      let l = this._len; if (l + 5 > this._buf.length) this._grow(l + 5);
      const buf = this._buf; let v = Number(value);
      for (;;) { const byte = v & 0x7f; v >>= 7; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); buf[l++] = done ? byte : byte | 0x80; if (done) { this._len = l; return; } }
    } else if (typeof value === 'bigint' && value >= -0x1fffffffffffffn && value <= 0x1fffffffffffffn) {
      let l = this._len; if (l + 10 > this._buf.length) this._grow(l + 10);
      const buf = this._buf; let v = Number(value);
      for (;;) { const q = Math.floor(v / 128), byte = v - q * 128; v = q; const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)); buf[l++] = done ? byte : byte | 0x80; if (done) { this._len = l; return; } }
    }
    const bv = typeof value === 'bigint' ? value : BigInt(value);
    let bytes = wideSleb.get(bv);
    if (bytes === undefined) {
      bytes = []; let v = bv;
      for (;;) { const byte = Number(v & 0x7fn); v >>= 7n; const done = (v === 0n && !(byte & 0x40)) || (v === -1n && (byte & 0x40)); bytes.push(done ? byte : byte | 0x80); if (done) break; }
      if (wideSleb.size < 4096) wideSleb.set(bv, bytes);
    }
    let l = this._len; if (l + bytes.length > this._buf.length) this._grow(l + bytes.length);
    for (let i = 0; i < bytes.length; i++) this._buf[l++] = bytes[i];
    this._len = l;
  }
  op(...codes) {
    const n = codes.length;
    let l = this._len; if (l + n > this._buf.length) this._grow(l + n);
    const buf = this._buf;
    for (let i = 0; i < n; i++) buf[l++] = codes[i];
    this._len = l; return this;
  }
  i32(value) { this._put1(OP.i32_const); this._sleb(typeof value === 'number' && Number.isInteger(value) ? value | 0 : BigInt.asIntN(32, BigInt(value))); return this; }
  i64(value) { this._put1(OP.i64_const); this._sleb(i64Of(value)); return this; }
  f64(value) {
    let l = this._len; if (l + 9 > this._buf.length) this._grow(l + 9);
    f64View.setFloat64(0, value, true);
    const buf = this._buf; buf[l++] = OP.f64_const;
    for (let i = 0; i < 8; i++) buf[l++] = f64Bytes[i];
    this._len = l; return this;
  }
  get(local) { if (local < 0x80) { if (this.localRefs !== null && local >= 3) this.localRefs.push(this._len + 1); this._put2(OP.local_get, local); } else { this._put1(OP.local_get); this._uleb(local); } return this; }   // a local below 128 is its own uleb
  set(local) { if (local < 0x80) { if (this.localRefs !== null && local >= 3) this.localRefs.push(this._len + 1); this._put2(OP.local_set, local); } else { this._put1(OP.local_set); this._uleb(local); } return this; }
  tee(local) { if (local < 0x80) { if (this.localRefs !== null && local >= 3) this.localRefs.push(this._len + 1); this._put2(OP.local_tee, local); } else { this._put1(OP.local_tee); this._uleb(local); } return this; }
  /** i64.const of a constant used again and again (the guest base of every memory access): its encoding made once, then copied. */
  i64c(value) {
    let bytes = i64Const.get(value);
    if (bytes === undefined) { bytes = [OP.i64_const]; sleb(bytes, i64Of(value)); if (i64Const.size < 1024) i64Const.set(value, bytes); }
    let l = this._len; if (l + bytes.length > this._buf.length) this._grow(l + bytes.length);
    const buf = this._buf;
    for (let i = 0; i < bytes.length; i++) buf[l++] = bytes[i];
    this._len = l; return this;
  }
  global(index) { this._put1(OP.global_get); this._uleb(index); return this; }
  /** A load or store with an explicit memory index (multi-memory memarg: bit 6 of the alignment field). */
  mem(code, memory, offset, align = 0) { this._put1(code); if (memory === 0) this._uleb(align); else { this._uleb(align | 0x40); this._uleb(memory); } this._uleb(offset); return this; }
  /** An atomic load, store, or RMW (0xfe prefix) with explicit natural alignment and memory index. */
  atomic(code, memory, offset, align = 2) { this._put2(0xfe, code); if (memory === 0) this._uleb(align); else { this._uleb(align | 0x40); this._uleb(memory); } this._uleb(offset); return this; }
  fence() { this.op(0xfe, ATOMIC.fence, 0x00); return this; }
  simd(code, memory, offset, align = 0) { this._put1(0xfd); this._uleb(code); if (memory === 0) this._uleb(align); else { this._uleb(align | 0x40); this._uleb(memory); } this._uleb(offset); return this; }
  simdOp(code) { this._put1(0xfd); this._uleb(code); return this; }   // a SIMD instruction without immediates
  lane(code, index) { this._put1(0xfd); this._uleb(code); this._put1(index); return this; }   // extract_lane / replace_lane
  v128(bytes) {
    this._put1(0xfd); this._uleb(SIMD.v128_const);
    let l = this._len; if (l + 16 > this._buf.length) this._grow(l + 16);
    const buf = this._buf; for (let i = 0; i < 16; i++) buf[l++] = bytes[i] & 255;
    this._len = l; return this;
  }
  shuffle(indices) {
    this._put1(0xfd); this._uleb(13);
    let l = this._len; if (l + 16 > this._buf.length) this._grow(l + 16);
    const buf = this._buf; for (let i = 0; i < 16; i++) buf[l++] = indices[i];
    this._len = l; return this;
  }
  open(kind, type = T.void) { this._put2(kind, type); return this.level++; }   // returns the label's position (0 = outermost)
  else() { this._put1(OP.else); return this; }
  end() { this._put1(OP.end); this.level--; return this; }
  br(position) { this._put1(OP.br); this._uleb(this.level - 1 - position); return this; }
  brIf(position) { this._put1(OP.br_if); this._uleb(this.level - 1 - position); return this; }
  brTable(depths, fallback) { this._put1(OP.br_table); this._uleb(depths.length); for (let i = 0; i < depths.length; i++) this._uleb(depths[i]); this._uleb(fallback); return this; }
  get length() { return this._len; }
  bytes() { return this._buf.subarray(0, this._len); }
  get b() { return Array.from(this._buf.subarray(0, this._len)); }
  reset(maxKeep = 65536) { if (this._buf.length > maxKeep) this._buf = new Uint8Array(4096); this._len = 0; this.level = 0; this.localRefs = null; }
  truncate(length, level) { this._len = length; this.level = level; if (this.localRefs !== null) while (this.localRefs.length && this.localRefs[this.localRefs.length - 1] >= length) this.localRefs.pop(); }
}

const ENC = new TextEncoder(), EMPTY_HEAD = new Uint8Array(0);
const ulebLen = (v) => { let n = 1; while (v >= 0x80) { v >>>= 7; n++; } return n; };
const writeUleb = (buf, at, v) => { do { let b = v & 0x7f; v >>>= 7; buf[at++] = v ? b | 0x80 : b; } while (v); return at; };
const section = (out, id, content) => { out.push(id); uleb(out, content.length); for (let i = 0; i < content.length; i++) out.push(content[i]); };
const STATIC_NAMES = Object.create(null);
for (const s of ['m', 'g', 's', 'z', 't', 'h', 'fm', 'ff', 'f', 'h0']) STATIC_NAMES[s] = ENC.encode(s);
const EXPORT_F = Array.from({ length: 256 }, (_, i) => ENC.encode(`f${i}`));
const name = (out, text) => { const bytes = STATIC_NAMES[text] ?? ENC.encode(text); uleb(out, bytes.length); for (let i = 0; i < bytes.length; i++) out.push(bytes[i]); };
const exportFName = (out, i) => { const bytes = i < EXPORT_F.length ? EXPORT_F[i] : ENC.encode(`f${i}`); out.push(bytes.length); for (let j = 0; j < bytes.length; j++) out.push(bytes[j]); };

/**
 * One module: imports m.g (the guest memory, memory64), m.s (the tier's state memory, memory32), m.z (the guest size, mutable i64 global), and one exported function `f`
 * of type (i32 i32 i32) -> f64 with `locals` ([count, type] groups) and `body` (a Code or bytes, without the final end).
 */
export function moduleBytes(locals, body, options = {}) { return modulesOf(locals, [body], options, false); }
/** The same with several functions of the same type and locals in one module (macho adaptation: a wasm module has a fixed cost in the engine, a code page
 *  and its metadata, so the tier batches regions), exported as f0, f1, ... in the order of `bodies`. */
export function moduleBytesMany(locals, bodies, options = {}) { return modulesOf(locals, bodies, options, true); }
// fma (macho adaptation): also import m.fm and m.ff (f64 f64 f64) -> f64, functions (host ? 1 : 0) and +1: engine/fma.js's fma and fmaf, which the fused multiply-adds
// call for the operands their inline path leaves (NaN, infinity, zero, the far ranges), so those answers are the interpreter's own.
export const importedFunctions = ({ host = false, fma = false } = {}) => (host ? 1 : 0) + (fma ? 2 : 0);
// helpers (macho adaptation, macho-tier-9): functions the regions of every module share, placed after the imported functions and before the regions (a region
// calls helper h as function importedFunctions(options) + h): [{ params, results, locals, body }] (value types, [count, type] groups, the bytes without the final
// end). Each has its own type, after the three fixed ones. The regions' exports keep their names (f0, f1, ...).
function modulesOf(locals, bodies, { table = false, host = false, fma = false, shared = false, maxGuestPages = 0, maxStatePages = 0, helpers = [] } = {}, many) {   // host: also import m.h (i32 i32) -> i32, function 0 (the fast host-call path; macho adaptation)   // table: also import m.t, the tier's function table (region chaining; macho adaptation)
  const prefix = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = [3 + helpers.length, 0x60, 3, T.i32, T.i32, T.i32, 1, T.f64, 0x60, 2, T.i32, T.i32, 1, T.i32, 0x60, 3, T.f64, T.f64, T.f64, 1, T.f64];
  for (const h of helpers) { types.push(0x60); uleb(types, h.params.length); types.push(...h.params); uleb(types, h.results.length); types.push(...h.results); }
  section(prefix, 1, types);
  const imports = [(table ? 4 : 3) + (host ? 1 : 0) + (fma ? 2 : 0)];
  name(imports, 'm'); name(imports, 'g');
  if (shared) { imports.push(0x02, 0x07, 0x00); uleb(imports, maxGuestPages); } else imports.push(0x02, 0x04, 0x00);
  name(imports, 'm'); name(imports, 's');
  if (shared) { imports.push(0x02, 0x03, 0x00); uleb(imports, maxStatePages); } else imports.push(0x02, 0x00, 0x00);
  name(imports, 'm'); name(imports, 'z'); imports.push(0x03, T.i64, 0x01);
  if (table) { name(imports, 'm'); name(imports, 't'); imports.push(0x01, 0x70, 0x00, 0x00); }   // table funcref, min 0
  if (host) { name(imports, 'm'); name(imports, 'h'); imports.push(0x00, 0x01); }   // function of type 1
  if (fma) { name(imports, 'm'); name(imports, 'fm'); imports.push(0x00, 0x02); name(imports, 'm'); name(imports, 'ff'); imports.push(0x00, 0x02); }   // functions of type 2
  section(prefix, 2, imports);
  const funcs = []; uleb(funcs, helpers.length + bodies.length); for (let i = 0; i < helpers.length; i++) funcs.push(3 + i); for (let i = 0; i < bodies.length; i++) funcs.push(0); section(prefix, 3, funcs);
  const impCount = importedFunctions({ host, fma }), exportExit = many && helpers.length > 0;
  const exports = []; uleb(exports, bodies.length + (exportExit ? 1 : 0)); const baseIdx = impCount + helpers.length;
  for (let i = 0; i < bodies.length; i++) { if (many) exportFName(exports, i); else name(exports, 'f'); exports.push(0x00); uleb(exports, baseIdx + i); }
  if (exportExit) { name(exports, 'h0'); exports.push(0x00); uleb(exports, impCount); }
  section(prefix, 7, exports);
  let head;
  if (locals === null) {
    head = EMPTY_HEAD;
  } else {
    const headArr = []; uleb(headArr, locals.length); for (const [count, type] of locals) { uleb(headArr, count); headArr.push(type); }
    head = new Uint8Array(headArr);
  }
  // Pre-compute code section size and write directly into one Uint8Array with .set() (avoids 2x byte-by-byte JS Array copies of every region body).
  const helperCode = [];
  for (const h of helpers) { const hb = []; uleb(hb, h.locals.length); for (const [count, type] of h.locals) { uleb(hb, count); hb.push(type); } const b = h.body instanceof Code ? h.body.bytes() : h.body; for (let i = 0; i < b.length; i++) hb.push(b[i]); hb.push(OP.end); uleb(helperCode, hb.length); for (let i = 0; i < hb.length; i++) helperCode.push(hb[i]); }
  let codeLen = ulebLen(helpers.length + bodies.length) + helperCode.length;
  const rawBodies = new Array(bodies.length);
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i] instanceof Code ? bodies[i].bytes() : bodies[i];
    rawBodies[i] = b;
    const bodyLen = head.length + b.length + 1;
    codeLen += ulebLen(bodyLen) + bodyLen;
  }
  const out = new Uint8Array(prefix.length + 1 + ulebLen(codeLen) + codeLen);
  out.set(prefix, 0);
  let at = prefix.length;
  out[at++] = 10;
  at = writeUleb(out, at, codeLen);
  at = writeUleb(out, at, helpers.length + bodies.length);
  out.set(helperCode, at); at += helperCode.length;
  for (let i = 0; i < rawBodies.length; i++) {
    const b = rawBodies[i];
    at = writeUleb(out, at, head.length + b.length + 1);
    out.set(head, at); at += head.length;
    out.set(b, at); at += b.length;
    out[at++] = OP.end;
  }
  return out;
}
