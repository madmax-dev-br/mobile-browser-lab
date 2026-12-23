// Number-register closures of the interpreter's decode cache (engine/decode-cache.js; design: DESIGN-NUMBER-REGISTERS.md).
//
// The register file stays one: cpu.x, a BigUint64Array (the tier's register-file slot when the CPU has one, engine/translate.js attach). cpu.xw is an
// Int32Array over the same 256 bytes (cpu.js syncRegisterView), so register n is the two 32-bit halves xw[2n] (bits 0-31) and xw[2n + 1] (bits 32-63) on
// a little-endian host. The closures here read and write those halves with Number arithmetic and explicit carries, so the hot forms allocate no BigInt;
// every other reader (lab functions, the decoder, the BigInt closures, translated code) sees the same bytes through cpu.x with no copy and no sync.
//
// Each closure does exactly what the decode cache's BigInt closure of the same word does (and so what cpu.execute does): the same register writes, flags,
// pc, memory accesses in the same order, the same faults (memory.check), the same decode-cache invalidation and watched-range reports on a store, the same
// atomic accesses on a memory shared with parallel guest Workers. compileNum returns null for every word it does not cover; the BigInt closure (or the
// decoder) runs it then. Checked by tests/number-registers.test.mjs (random words and random instruction streams against the decoder, the BigInt closures
// and the translation tier).

import { decodeBitMasks } from './cpu.js';

const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const signExtend = (value, bits) => (value << (32 - bits)) >> (32 - bits);
const P32 = 4294967296;
const lo32 = (v) => Number(BigInt.asUintN(32, v)) | 0, hi32 = (v) => Number(BigInt.asUintN(32, v >> 32n)) | 0;
/** The host stores a 64-bit integer low half first (every engine the page runs on): the halves view depends on it. */
export const littleEndianHost = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// ---- memory, by halves: the checks, invalidation, watched ranges and shared-memory atomics of memory.js read / write, without BigInt on the plain path
let H = 0;   // the high half of the last rd64
/** `bytes` (1, 2 or 4) at `address`, zero-extended, as an unsigned Number. */
function rdN(m, address, bytes) {
  const at = address - m.base;
  if (!(at >= 4096 && at + bytes <= m.size)) m.fault(address, bytes, 'read');
  if (bytes === 4) {
    if (m.shared !== true) return (littleEndianHost && (at & 3) === 0 && at < 0x100000000) ? m.u32[at >>> 2] : m.dv.getUint32(at, true);
    return (at & 3) === 0 ? Atomics.load(m.u32Shared ??= new Uint32Array(m.resizable), at / 4) : m.dv.getUint32(at, true);
  }
  if (bytes === 1) return m.u8[at];
  return m.shared === true && (at & 1) === 0 ? Atomics.load(m.u16Shared ??= new Uint16Array(m.resizable), at / 2) : m.dv.getUint16(at, true);
}
/** The 8 bytes at `address`: returns the low half (int32), the high half in H. */
function rd64(m, address) {
  const at = address - m.base;
  if (!(at >= 4096 && at + 8 <= m.size)) m.fault(address, 8, 'read');
  if (m.shared !== true) {
    if (littleEndianHost && (at & 3) === 0 && at < 0x100000000) { const u32 = m.u32, idx = at >>> 2; H = u32[idx + 1] | 0; return u32[idx] | 0; }
    const dv = m.dv; H = dv.getInt32(at + 4, true); return dv.getInt32(at, true);
  }
  if ((at & 7) === 0) { const v = Atomics.load(m.u64Shared ??= new BigUint64Array(m.resizable), at / 8); H = hi32(v); return lo32(v); }
  const dv = m.dv; H = dv.getInt32(at + 4, true); return dv.getInt32(at, true);
}
function wrN(m, address, value, bytes) {
  const at = address - m.base;
  if (!(at >= 4096 && at + bytes <= m.size)) m.fault(address, bytes, 'write');
  const dc = m.decodeCache;
  if (dc !== undefined && at < dc.high && at + bytes > dc.low) {
    if (at >= 0x100000000 || dc.codePages[at >>> 12] === 1 || dc.codePages[(at + bytes - 1) >>> 12] === 1) dc.writtenAt(at, bytes);
  }
  if (bytes === 4) {
    if (m.shared !== true) { if (littleEndianHost && (at & 3) === 0 && at < 0x100000000) m.u32[at >>> 2] = value; else m.dv.setInt32(at, value, true); }
    else if ((at & 3) === 0) Atomics.store(m.u32Shared ??= new Uint32Array(m.resizable), at / 4, value >>> 0);
    else m.dv.setInt32(at, value, true);
  }
  else if (bytes === 1) m.u8[at] = value;
  else if (m.shared === true && (at & 1) === 0) Atomics.store(m.u16Shared ??= new Uint16Array(m.resizable), at / 2, value & 0xffff); else m.dv.setUint16(at, value & 0xffff, true);
  if (at < m.watchHigh && at + bytes > m.watchLow) m.watched(at, bytes);
}
function wr64(m, address, lo, hi) {
  const at = address - m.base;
  if (!(at >= 4096 && at + 8 <= m.size)) m.fault(address, 8, 'write');
  const dc = m.decodeCache;
  if (dc !== undefined && at < dc.high && at + 8 > dc.low) {
    if (at >= 0x100000000 || dc.codePages[at >>> 12] === 1 || dc.codePages[(at + 7) >>> 12] === 1) dc.writtenAt(at, 8);
  }
  if (m.shared !== true) {
    if (littleEndianHost && (at & 3) === 0 && at < 0x100000000) { const u32 = m.u32, idx = at >>> 2; u32[idx] = lo; u32[idx + 1] = hi; }
    else { const dv = m.dv; dv.setInt32(at, lo, true); dv.setInt32(at + 4, hi, true); }
  }
  else if ((at & 7) === 0) Atomics.store(m.u64Shared ??= new BigUint64Array(m.resizable), at / 8, (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0));
  else { const dv = m.dv; dv.setInt32(at, lo, true); dv.setInt32(at + 4, hi, true); }
  if (at < m.watchHigh && at + 8 > m.watchLow) m.watched(at, 8);
}
/** Vt <- `bytes` (1, 2, 4, 8 or 16) at `address`, the rest of the register zero: cpu.vWriteBig(t, mem.read(address, bytes), bytes). */
function vLoad(c, t, address, bytes) {
  const m = c.mem, o = 16 * t, v = c.vview;
  if (bytes === 16) {
    if (m.shared === true) { c.vWriteBig(t, m.read(address, 16), 16); return; }   // the 16-byte atomic halves of memory.js readShared
    const at = m.check(address, 16, 'read'), dv = m.dv, a = dv.getInt32(at, true), b = dv.getInt32(at + 4, true), d = dv.getInt32(at + 8, true), e = dv.getInt32(at + 12, true);
    v.setInt32(o, a, true); v.setInt32(o + 4, b, true); v.setInt32(o + 8, d, true); v.setInt32(o + 12, e, true); return;
  }
  if (bytes === 8) { const l = rd64(m, address), h = H; v.setInt32(o, l, true); v.setInt32(o + 4, h, true); v.setInt32(o + 8, 0, true); v.setInt32(o + 12, 0, true); return; }
  const value = rdN(m, address, bytes); c.vbuf.fill(0, o, o + 16);
  if (bytes === 4) v.setUint32(o, value, true); else if (bytes === 2) v.setUint16(o, value, true); else c.vbuf[o] = value;
}
/** The low `bytes` of Vt to `address`: mem.write(address, cpu.vReadBig(t, bytes), bytes). */
function vStore(c, t, address, bytes) {
  const m = c.mem, o = 16 * t, v = c.vview;
  if (bytes === 16) {
    if (m.shared === true) { m.write(address, c.vReadBig(t, 16), 16); return; }
    const at = m.check(address, 16, 'write'); if (m.decodeCache !== undefined) m.decodeCache.writtenAt(at, 16);
    const dv = m.dv; dv.setInt32(at, v.getInt32(o, true), true); dv.setInt32(at + 4, v.getInt32(o + 4, true), true); dv.setInt32(at + 8, v.getInt32(o + 8, true), true); dv.setInt32(at + 12, v.getInt32(o + 12, true), true);
    if (at < m.watchHigh && at + 16 > m.watchLow) m.watched(at, 16); return;
  }
  if (bytes === 8) wr64(m, address, v.getInt32(o, true), v.getInt32(o + 4, true));
  else wrN(m, address, bytes === 4 ? v.getInt32(o, true) : bytes === 2 ? v.getUint16(o, true) : c.vbuf[o], bytes);
}
/** A data address from a register's halves with Top Byte Ignore (cpu.js tbiAddr): bits 56-63 dropped. Rounds as Number(BigInt) does above 2^53. */
const tbi = (lo, hi) => (lo >>> 0) + (hi & 0xffffff) * P32;

// ---- 64-bit shifts of halves (amount 0-63; for the operand forms the amount is a constant of the instruction): the low half is returned, the high in S
let S = 0;
function shift64(lo, hi, type, amount) {
  if (amount === 0) { S = hi; return lo; }
  switch (type) {
    case 0: if (amount < 32) { S = (hi << amount) | (lo >>> (32 - amount)); return lo << amount; } S = lo << (amount - 32); return 0;   // LSL
    case 1: if (amount < 32) { S = hi >>> amount; return (lo >>> amount) | (hi << (32 - amount)); } S = 0; return (hi >>> (amount - 32)) | 0;   // LSR
    case 2: if (amount < 32) { S = hi >> amount; return (lo >>> amount) | (hi << (32 - amount)); } S = hi >> 31; return hi >> (amount - 32);   // ASR
    default: {   // ROR
      const a = amount >= 32 ? hi : lo, b = amount >= 32 ? lo : hi, s = amount & 31;
      if (s === 0) { S = b; return a; }
      S = (b >>> s) | (a << (32 - s)); return (a >>> s) | (b << (32 - s));
    }
  }
}
function shift32(v, type, amount) {
  if (amount === 0) return v;
  switch (type) { case 0: return v << amount; case 1: return v >>> amount; case 2: return v >> amount; default: return (v >>> amount) | (v << (32 - amount)); }
}
// ---- flags (cpu.js addWithCarry): a - b and a + b on 64-bit halves and on 32-bit values; the result's low half is returned, the high in R
let R = 0;
function subs64(c, al, ah, bl, bh) {
  const l = (al - bl) | 0, borrow = (al >>> 0) < (bl >>> 0) ? 1 : 0, h = (ah - bh - borrow) | 0;
  c.n = h < 0; c.z = (l | h) === 0; c.c = (ah >>> 0) > (bh >>> 0) || (ah === bh && borrow === 0); c.v = ((ah ^ bh) & (ah ^ h)) < 0;
  R = h; return l;
}
function adds64(c, al, ah, bl, bh) {
  const l = (al + bl) | 0, carry = (l >>> 0) < (al >>> 0) ? 1 : 0, h = (ah + bh + carry) | 0;
  c.n = h < 0; c.z = (l | h) === 0; c.c = (ah >>> 0) + (bh >>> 0) + carry > 0xffffffff; c.v = ((ah ^ h) & (bh ^ h)) < 0;
  R = h; return l;
}
function subs32(c, a, b) { const r = (a - b) | 0; c.n = r < 0; c.z = r === 0; c.c = (a >>> 0) >= (b >>> 0); c.v = ((a ^ b) & (a ^ r)) < 0; return r; }
function adds32(c, a, b) { const r = (a + b) | 0; c.n = r < 0; c.z = r === 0; c.c = (r >>> 0) < (a >>> 0); c.v = ((a ^ r) & (b ^ r)) < 0; return r; }
/** The low 64 bits of a x b (halves): low half returned, high in R. */
function mul64(al, ah, bl, bh) {
  const a0 = al & 0xffff, a1 = al >>> 16, b0 = bl & 0xffff, b1 = bl >>> 16;
  const p00 = a0 * b0, p01 = a0 * b1, p10 = a1 * b0, mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  R = (a1 * b1 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16) + Math.imul(ah, bl) + Math.imul(al, bh)) | 0;
  return (mid << 16) | (p00 & 0xffff);
}

const nop = () => {};
/** The number-register closure of the instruction `word` at `at`, or null (the BigInt closure or the decoder runs it). */
export function compileNum(word, at) {
  // ADD / SUB (immediate) without flags: Xd|SP = Xn|SP +/- imm
  if ((word & 0x1f800000) === 0x11000000 && !bit(word, 29)) {
    const sf = bit(word, 31), d = 2 * (word & 31), n = 2 * field(word, 5, 5), imm = field(word, 10, 12) * (bit(word, 22) ? 4096 : 1);
    if (!sf) return bit(word, 30) ? (c) => { const X = c.xw; X[d] = X[n] - imm; X[d + 1] = 0; } : (c) => { const X = c.xw; X[d] = X[n] + imm; X[d + 1] = 0; };
    return bit(word, 30)
      ? (c) => { const X = c.xw, a = X[n]; X[d + 1] = X[n + 1] - ((a >>> 0) < imm ? 1 : 0); X[d] = a - imm; }
      : (c) => { const X = c.xw, a = X[n], l = (a + imm) | 0; X[d + 1] = X[n + 1] + ((l >>> 0) < (a >>> 0) ? 1 : 0); X[d] = l; };
  }
  // ADDS / SUBS (immediate): CMP / CMN and their flag-setting forms
  if ((word & 0x1f800000) === 0x11000000) {
    const sf = bit(word, 31), rd = word & 31, d = 2 * rd, n = 2 * field(word, 5, 5), imm = field(word, 10, 12) * (bit(word, 22) ? 4096 : 1), sub = bit(word, 30);
    if (sf) {
      const f = sub ? subs64 : adds64;
      return rd === 31 ? (c) => { const X = c.xw; f(c, X[n], X[n + 1], imm, 0); } : (c) => { const X = c.xw, l = f(c, X[n], X[n + 1], imm, 0); X[d] = l; X[d + 1] = R; };
    }
    const f = sub ? subs32 : adds32;
    return rd === 31 ? (c) => { f(c, c.xw[n], imm); } : (c) => { const X = c.xw; X[d] = f(c, X[n], imm); X[d + 1] = 0; };
  }
  // logical (immediate): AND / ORR / EOR (Xd|SP) / ANDS (Xd|XZR)
  if ((word & 0x1f800000) === 0x12000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, opc = field(word, 29, 2), rd = word & 31, rn = field(word, 5, 5), d = 2 * rd, n = 2 * rn;
    if (!sf && bit(word, 22)) return null;
    const masks = decodeBitMasks(bit(word, 22), field(word, 10, 6), field(word, 16, 6), true, width); if (!masks) return null;
    const il = lo32(masks.wmask), ih = hi32(masks.wmask), zero = rn === 31;
    return (c) => {
      const X = c.xw, al = zero ? 0 : X[n], ah = zero || !sf ? 0 : X[n + 1];
      const l = opc === 0 || opc === 3 ? al & il : opc === 1 ? al | il : al ^ il, h = opc === 0 || opc === 3 ? ah & ih : opc === 1 ? ah | ih : ah ^ ih;
      if (opc === 3) { c.n = (sf ? h : l) < 0; c.z = (l | h) === 0; c.c = false; c.v = false; if (rd === 31) return; }
      X[d] = l; X[d + 1] = h;
    };
  }
  // bitfield (immediate): SBFM / BFM / UBFM (LSL, LSR, ASR, UXTB/UXTH, SXTB/SXTH/SXTW, UBFX, SBFX, BFI, BFXIL ...)
  if ((word & 0x1f800000) === 0x13000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, opc = field(word, 29, 2), rd = word & 31, rn = field(word, 5, 5), immr = field(word, 16, 6), imms = field(word, 10, 6), d = 2 * rd, n = 2 * rn;
    if (opc === 3 || (!sf && (immr > 31 || imms > 31))) return null;   // the 32-bit forms with immr or imms above 31 are the BigInt closure's
    const masks = decodeBitMasks(bit(word, 22), imms, immr, false, width); if (!masks) return null;
    if (rd === 31) return nop;   // the result goes to XZR; nothing else is written and nothing can fault
    const wl = lo32(masks.wmask), wh = hi32(masks.wmask), tl = lo32(masks.tmask), th = hi32(masks.tmask), zero = rn === 31;
    if (!sf) return (c) => {
      const X = c.xw, src = zero ? 0 : X[n], rot = immr === 0 ? src : (src >>> immr) | (src << (32 - immr)), dst = opc === 1 ? X[d] : 0, bot = (dst & ~wl) | (rot & wl);
      X[d] = opc === 0 ? ((((src >>> imms) & 1) !== 0 ? ~tl : 0) | (bot & tl)) : opc === 1 ? (dst & ~tl) | (bot & tl) : bot & tl; X[d + 1] = 0;
    };
    const swap = immr >= 32, s = immr & 31, signHalf = imms >= 32 ? 1 : 0, signBit = imms & 31;
    return (c) => {
      const X = c.xw, sl = zero ? 0 : X[n], sh = zero ? 0 : X[n + 1], a = swap ? sh : sl, b = swap ? sl : sh;
      const rl = s === 0 ? a : (a >>> s) | (b << (32 - s)), rh = s === 0 ? b : (b >>> s) | (a << (32 - s));
      const dl = opc === 1 ? X[d] : 0, dh = opc === 1 ? X[d + 1] : 0, bl = (dl & ~wl) | (rl & wl), bh = (dh & ~wh) | (rh & wh);
      if (opc === 2) { X[d] = bl & tl; X[d + 1] = bh & th; return; }
      if (opc === 1) { X[d] = (dl & ~tl) | (bl & tl); X[d + 1] = (dh & ~th) | (bh & th); return; }
      const t = (((signHalf ? sh : sl) >>> signBit) & 1) !== 0 ? -1 : 0;
      X[d] = (t & ~tl) | (bl & tl); X[d + 1] = (t & ~th) | (bh & th);
    };
  }
  // logical (shifted register): AND / BIC / ORR / ORN / EOR / EON / ANDS / BICS (TST), MOV (register)
  if ((word & 0x1f000000) === 0x0a000000) {
    const sf = bit(word, 31), opc = field(word, 29, 2), invert = bit(word, 21), type = field(word, 22, 2), amount = field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), d = 2 * rd, n = 2 * rn, m = 2 * rm;
    if (!sf && amount > 31) return null;
    if (opc === 1 && !invert && amount === 0 && rn === 31) {   // MOV (register)
      if (rd === 31) return nop;
      if (rm === 31) return (c) => { const X = c.xw; X[d] = 0; X[d + 1] = 0; };
      return sf ? (c) => { const X = c.xw; X[d] = X[m]; X[d + 1] = X[m + 1]; } : (c) => { const X = c.xw; X[d] = X[m]; X[d + 1] = 0; };
    }
    const zn = rn === 31, zm = rm === 31;
    if (!sf) return (c) => {
      const X = c.xw; let b = zm ? 0 : shift32(X[m], type, amount); if (invert) b = ~b;
      const a = zn ? 0 : X[n], r = opc === 0 || opc === 3 ? a & b : opc === 1 ? a | b : a ^ b;
      if (opc === 3) { c.n = r < 0; c.z = r === 0; c.c = false; c.v = false; }
      if (rd !== 31) { X[d] = r; X[d + 1] = 0; }
    };
    return (c) => {
      const X = c.xw; let bl = 0, bh = 0; if (!zm) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; } if (invert) { bl = ~bl; bh = ~bh; }
      const al = zn ? 0 : X[n], ah = zn ? 0 : X[n + 1];
      const l = opc === 0 || opc === 3 ? al & bl : opc === 1 ? al | bl : al ^ bl, h = opc === 0 || opc === 3 ? ah & bh : opc === 1 ? ah | bh : ah ^ bh;
      if (opc === 3) { c.n = h < 0; c.z = (l | h) === 0; c.c = false; c.v = false; }
      if (rd !== 31) { X[d] = l; X[d + 1] = h; }
    };
  }
  // ADD / SUB / ADDS / SUBS (shifted register), CMP / CMN / NEG
  if ((word & 0x1f200000) === 0x0b000000) {
    const sf = bit(word, 31), sub = bit(word, 30), flags = !!bit(word, 29), type = field(word, 22, 2), amount = field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), d = 2 * rd, n = 2 * rn, m = 2 * rm;
    if (type === 3 || (!sf && amount > 31)) return null;
    const zn = rn === 31, zm = rm === 31;
    if (!sf) {
      const f = sub ? subs32 : adds32;
      return (c) => {
        const X = c.xw, a = zn ? 0 : X[n], b = zm ? 0 : shift32(X[m], type, amount), r = flags ? f(c, a, b) : sub ? (a - b) | 0 : (a + b) | 0;
        if (rd !== 31) { X[d] = r; X[d + 1] = 0; }
      };
    }
    if (flags) {
      const f = sub ? subs64 : adds64;
      return (c) => {
        const X = c.xw; let bl = 0, bh = 0; if (!zm) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; }
        const l = f(c, zn ? 0 : X[n], zn ? 0 : X[n + 1], bl, bh); if (rd !== 31) { X[d] = l; X[d + 1] = R; }
      };
    }
    return sub
      ? (c) => {
        const X = c.xw; let bl = 0, bh = 0; if (!zm) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; }
        const al = zn ? 0 : X[n], ah = zn ? 0 : X[n + 1]; if (rd !== 31) { X[d + 1] = ah - bh - ((al >>> 0) < (bl >>> 0) ? 1 : 0); X[d] = al - bl; }
      }
      : (c) => {
        const X = c.xw; let bl = 0, bh = 0; if (!zm) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; }
        const al = zn ? 0 : X[n], ah = zn ? 0 : X[n + 1], l = (al + bl) | 0; if (rd !== 31) { X[d + 1] = ah + bh + ((l >>> 0) < (al >>> 0) ? 1 : 0); X[d] = l; }
      };
  }
  // CSEL / CSINC / CSINV / CSNEG (CSET, CINC, CNEG ...)
  if ((word & 0x3fe00800) === 0x1a800000) {
    const sf = bit(word, 31), opc = (bit(word, 30) << 1) | bit(word, 10), cond = field(word, 12, 4), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), d = 2 * rd, n = 2 * rn, m = 2 * rm;
    if (rd === 31) return nop;   // XZR: the condition reads only flags
    const zn = rn === 31, zm = rm === 31;
    return (c) => {
      const X = c.xw; let l, h;
      if (c.cond(cond)) { l = zn ? 0 : X[n]; h = zn || !sf ? 0 : X[n + 1]; }
      else {
        const bl = zm ? 0 : X[m], bh = zm || !sf ? 0 : X[m + 1];
        if (opc === 0) { l = bl; h = bh; }
        else if (opc === 1) { l = (bl + 1) | 0; h = sf ? (l === 0 ? bh + 1 : bh) | 0 : 0; }
        else if (opc === 2) { l = ~bl; h = sf ? ~bh : 0; }
        else { l = (-bl) | 0; h = sf ? (l === 0 ? -bh : ~bh) | 0 : 0; }
      }
      X[d] = l; X[d + 1] = h;
    };
  }
  // MOVN / MOVZ / MOVK
  if ((word & 0x1f800000) === 0x12800000) {
    const sf = bit(word, 31), opc = field(word, 29, 2), hw = field(word, 21, 2), rd = word & 31, d = 2 * rd;
    if (opc === 1 || (!sf && hw > 1)) return null;
    if (rd === 31) return nop;   // XZR
    const imm = field(word, 5, 16), il = hw === 0 ? imm : hw === 1 ? imm << 16 : 0, ih = hw === 2 ? imm : hw === 3 ? imm << 16 : 0;
    if (opc === 2) return (c) => { const X = c.xw; X[d] = il; X[d + 1] = ih; };
    if (opc === 0) { const l = ~il, h = sf ? ~ih : 0; return (c) => { const X = c.xw; X[d] = l; X[d + 1] = h; }; }
    const keep = ~(0xffff << ((hw & 1) * 16));
    if (hw < 2) return sf ? (c) => { const X = c.xw; X[d] = (X[d] & keep) | il; } : (c) => { const X = c.xw; X[d] = (X[d] & keep) | il; X[d + 1] = 0; };
    return (c) => { const X = c.xw; X[d + 1] = (X[d + 1] & keep) | ih; };
  }
  // BL (B has no register to write: the BigInt closure is the same)
  if ((word & 0xfc000000) >>> 0 === 0x94000000) {
    const target = at + signExtend(word & 0x3ffffff, 26) * 4, link = at + 4, ll = link | 0, lh = Math.floor(link / P32) | 0;
    return (c) => { const X = c.xw; X[60] = ll; X[61] = lh; c.pc = target; };
  }
  // B.cond (and BC.cond): the condition tested inline on the flags (cpu.js cond), one closure per condition
  if ((word & 0xff000000) >>> 0 === 0x54000000) {
    const target = at + signExtend(field(word, 5, 19), 19) * 4;
    switch (word & 15) {
      case 0: return (c) => { if (c.z) c.pc = target; };                       case 1: return (c) => { if (!c.z) c.pc = target; };
      case 2: return (c) => { if (c.c) c.pc = target; };                       case 3: return (c) => { if (!c.c) c.pc = target; };
      case 4: return (c) => { if (c.n) c.pc = target; };                       case 5: return (c) => { if (!c.n) c.pc = target; };
      case 6: return (c) => { if (c.v) c.pc = target; };                       case 7: return (c) => { if (!c.v) c.pc = target; };
      case 8: return (c) => { if (c.c && !c.z) c.pc = target; };               case 9: return (c) => { if (!(c.c && !c.z)) c.pc = target; };
      case 10: return (c) => { if (c.n === c.v) c.pc = target; };              case 11: return (c) => { if (c.n !== c.v) c.pc = target; };
      case 12: return (c) => { if (c.n === c.v && !c.z) c.pc = target; };      case 13: return (c) => { if (!(c.n === c.v && !c.z)) c.pc = target; };
      default: return (c) => { c.pc = target; };   // AL and NV: always
    }
  }
  // CBZ / CBNZ
  if ((word & 0x7e000000) === 0x34000000) {
    const sf = bit(word, 31), rt = word & 31, target = at + signExtend(field(word, 5, 19), 19) * 4, nonzero = !!bit(word, 24), t = 2 * rt;
    if (rt === 31) return null;
    if (sf) return nonzero ? (c) => { const X = c.xw; if ((X[t] | X[t + 1]) !== 0) c.pc = target; } : (c) => { const X = c.xw; if ((X[t] | X[t + 1]) === 0) c.pc = target; };
    return nonzero ? (c) => { if (c.xw[t] !== 0) c.pc = target; } : (c) => { if (c.xw[t] === 0) c.pc = target; };
  }
  // LDR / STR (immediate, unsigned offset) of a general register: byte, half, word, doubleword; loads zero-extend, LDRSB / LDRSH / LDRSW sign-extend
  if ((word & 0x3f000000) === 0x39000000) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), n = 2 * field(word, 5, 5), rt = word & 31, t = 2 * rt, bytes = 1 << size, offset = field(word, 10, 12) * bytes;
    if (opc === 1) {
      if (rt === 31) return bytes === 8 ? (c) => { const X = c.xw; rd64(c.mem, tbi(X[n], X[n + 1]) + offset); } : (c) => { const X = c.xw; rdN(c.mem, tbi(X[n], X[n + 1]) + offset, bytes); };
      if (bytes === 8) return (c) => { const X = c.xw, l = rd64(c.mem, tbi(X[n], X[n + 1]) + offset); X[t] = l; X[t + 1] = H; };
      return (c) => { const X = c.xw; X[t] = rdN(c.mem, tbi(X[n], X[n + 1]) + offset, bytes); X[t + 1] = 0; };
    }
    if (opc === 0) {
      if (bytes === 8) return rt === 31 ? (c) => { const X = c.xw; wr64(c.mem, tbi(X[n], X[n + 1]) + offset, 0, 0); } : (c) => { const X = c.xw; wr64(c.mem, tbi(X[n], X[n + 1]) + offset, X[t], X[t + 1]); };
      return rt === 31 ? (c) => { const X = c.xw; wrN(c.mem, tbi(X[n], X[n + 1]) + offset, 0, bytes); } : (c) => { const X = c.xw; wrN(c.mem, tbi(X[n], X[n + 1]) + offset, X[t], bytes); };
    }
    if ((opc === 2 && size < 3) || (opc === 3 && size < 2)) {
      const sh = 32 - 8 * bytes, wide = opc === 2;
      if (rt === 31) return (c) => { const X = c.xw; rdN(c.mem, tbi(X[n], X[n + 1]) + offset, bytes); };
      return (c) => { const X = c.xw, v = (rdN(c.mem, tbi(X[n], X[n + 1]) + offset, bytes) << sh) >> sh; X[t] = v; X[t + 1] = wide ? v >> 31 : 0; };
    }
    return null;
  }
  // LDR / STR (immediate, unsigned offset) of a SIMD&FP register (B, H, S, D, Q): the bytes as cpu.vWriteBig / vReadBig move them, the rest of a loaded register zero
  if ((word & 0x3f000000) === 0x3d000000) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), n = 2 * field(word, 5, 5), rt = word & 31, o = 16 * rt, bytes = opc & 2 ? 16 : 1 << size;
    if ((opc & 2) && size !== 0) return null;   // unallocated: the decoder
    const offset = field(word, 10, 12) * bytes;
    if (opc & 1) return (c) => {
      const X = c.xw, address = tbi(X[n], X[n + 1]) + offset, m = c.mem;
      if (bytes === 16) {
        if (m.shared === true) { c.vWriteBig(rt, m.read(address, 16), 16); return; }   // the 16-byte atomic halves of memory.js readShared
        const at = m.check(address, 16, 'read'), dv = m.dv, a = dv.getInt32(at, true), b = dv.getInt32(at + 4, true), d = dv.getInt32(at + 8, true), e = dv.getInt32(at + 12, true), v = c.vview;
        v.setInt32(o, a, true); v.setInt32(o + 4, b, true); v.setInt32(o + 8, d, true); v.setInt32(o + 12, e, true); return;
      }
      if (bytes === 8) { const l = rd64(m, address), h = H, v = c.vview; v.setInt32(o, l, true); v.setInt32(o + 4, h, true); v.setInt32(o + 8, 0, true); v.setInt32(o + 12, 0, true); return; }
      const value = rdN(m, address, bytes); c.vbuf.fill(0, o, o + 16);
      if (bytes === 4) c.vview.setUint32(o, value, true); else if (bytes === 2) c.vview.setUint16(o, value, true); else c.vbuf[o] = value;
    };
    return (c) => {
      const X = c.xw, address = tbi(X[n], X[n + 1]) + offset, m = c.mem, v = c.vview;
      if (bytes === 16) {
        if (m.shared === true) { m.write(address, c.vReadBig(rt, 16), 16); return; }
        const at = m.check(address, 16, 'write'); if (m.decodeCache !== undefined) m.decodeCache.writtenAt(at, 16);
        const dv = m.dv; dv.setInt32(at, v.getInt32(o, true), true); dv.setInt32(at + 4, v.getInt32(o + 4, true), true); dv.setInt32(at + 8, v.getInt32(o + 8, true), true); dv.setInt32(at + 12, v.getInt32(o + 12, true), true);
        if (at < m.watchHigh && at + 16 > m.watchLow) m.watched(at, 16); return;
      }
      if (bytes === 8) wr64(m, address, v.getInt32(o, true), v.getInt32(o + 4, true));
      else wrN(m, address, bytes === 4 ? v.getInt32(o, true) : bytes === 2 ? v.getUint16(o, true) : c.vbuf[o], bytes);
    };
  }
  // LDUR / STUR (unscaled 9-bit offset) and LDR / STR with pre- or post-index writeback, of a SIMD&FP register (B, H, S, D, Q): the access first, then the writeback
  if ((word & 0x3f200000) === 0x3c000000 && (word & 0xc00) !== 0x800) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rn = field(word, 5, 5), n = 2 * rn, rt = word & 31, imm = signExtend(field(word, 12, 9), 9), mode = field(word, 10, 2);
    if ((opc & 2) && size !== 0) return null;   // unallocated: the decoder
    const bytes = opc & 2 ? 16 : 1 << size, pre = mode === 1 ? 0 : imm, writeback = mode !== 0, ih = imm < 0 ? -1 : 0, load = (opc & 1) === 1;
    return (c) => {
      const X = c.xw, bl = X[n], bh = X[n + 1], address = tbi(bl, bh) + pre;
      if (load) vLoad(c, rt, address, bytes); else vStore(c, rt, address, bytes);
      if (writeback) { const l = (bl + imm) | 0; X[n + 1] = bh + ih + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
    };
  }
  // LDP / STP (and LDNP / STNP) of SIMD&FP registers (S, D, Q): the first register's access, then the second's (cpu.js pair), then the writeback
  if ((word & 0x3e000000) === 0x2c000000) {
    const opc = field(word, 30, 2), mode = field(word, 23, 2), load = bit(word, 22), rt2 = field(word, 10, 5), n = 2 * field(word, 5, 5), rt = word & 31;
    if (opc === 3) return null;   // unallocated: the decoder
    const bytes = 4 << opc, offset = signExtend(field(word, 15, 7), 7) * bytes, pre = mode === 1 ? 0 : offset, writeback = mode === 1 || mode === 3, oh = offset < 0 ? -1 : 0;
    return (c) => {
      const X = c.xw, bl = X[n], bh = X[n + 1], address = tbi(bl, bh) + pre;
      if (load) { vLoad(c, rt, address, bytes); vLoad(c, rt2, address + bytes, bytes); } else { vStore(c, rt, address, bytes); vStore(c, rt2, address + bytes, bytes); }
      if (writeback) { const l = (bl + offset) | 0; X[n + 1] = bh + oh + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
    };
  }
  // LDUR / STUR (unscaled 9-bit offset) and LDR / STR with pre- or post-index writeback, of a general register; signed loads as above
  if ((word & 0x3f200000) === 0x38000000 && (word & 0xc00) !== 0x800) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rn = field(word, 5, 5), n = 2 * rn, rt = word & 31, t = 2 * rt, bytes = 1 << size, imm = signExtend(field(word, 12, 9), 9), mode = field(word, 10, 2);
    const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1; if (signed === 0) return null;   // PRFUM and the unallocated forms: the decoder
    const pre = mode === 1 ? 0 : imm, writeback = mode !== 0, ih = imm < 0 ? -1 : 0;
    if (writeback && rt === rn && rn !== 31) return null;   // writeback onto the transfer register: CONSTRAINED UNPREDICTABLE, the decoder's choice
    const load = opc !== 0, sh = 32 - 8 * bytes, wide = signed === 64;
    return (c) => {
      const X = c.xw, bl = X[n], bh = X[n + 1], address = tbi(bl, bh) + pre, m = c.mem;
      if (load) {
        if (bytes === 8) { const l = rd64(m, address); if (rt !== 31) { X[t] = l; X[t + 1] = H; } }
        else { let v = rdN(m, address, bytes); if (signed !== -1) v = (v << sh) >> sh; if (rt !== 31) { X[t] = v; X[t + 1] = wide ? v >> 31 : 0; } }
      } else if (bytes === 8) wr64(m, address, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
      else wrN(m, address, rt === 31 ? 0 : X[t], bytes);
      if (writeback) { const l = (bl + imm) | 0; X[n + 1] = bh + ih + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
    };
  }
  // TBZ / TBNZ
  if ((word & 0x7e000000) === 0x36000000) {
    const b = (bit(word, 31) << 5) | field(word, 19, 5), rt = word & 31, target = at + signExtend(field(word, 5, 14), 14) * 4, nonzero = !!bit(word, 24);
    if (rt === 31) return null;
    const i = 2 * rt + (b >= 32 ? 1 : 0), mask = 1 << (b & 31);
    return nonzero ? (c) => { if ((c.xw[i] & mask) !== 0) c.pc = target; } : (c) => { if ((c.xw[i] & mask) === 0) c.pc = target; };
  }
  // ADR / ADRP: the result is a constant of the instruction's address
  if ((word & 0x1f000000) === 0x10000000) {
    const rd = word & 31, d = 2 * rd, imm = BigInt(signExtend(field(word, 5, 19), 19) * 4 + field(word, 29, 2));
    const value = BigInt.asUintN(64, bit(word, 31) ? (BigInt(at) & ~0xfffn) + (imm << 12n) : BigInt(at) + imm), l = lo32(value), h = hi32(value);
    return rd === 31 ? nop : (c) => { const X = c.xw; X[d] = l; X[d + 1] = h; };
  }
  // BR / BLR / RET (no pointer authentication): the target is read before BLR writes x30; lastIndirect names the jump in a fault report, as the decoder does
  if (((word & 0xff9ffc1f) >>> 0) === 0xd61f0000 && field(word, 21, 2) !== 3) {
    const opc = field(word, 21, 2), rn = field(word, 5, 5), n = 2 * rn;
    if (rn === 31) return null;
    if (opc === 1) { const link = at + 4, ll = link | 0, lh = Math.floor(link / P32) | 0; return (c) => { const X = c.xw, target = (X[n] >>> 0) + (X[n + 1] >>> 0) * P32; c.lastIndirect = at; X[60] = ll; X[61] = lh; c.pc = target; }; }
    return (c) => { const X = c.xw; c.lastIndirect = at; c.pc = (X[n] >>> 0) + (X[n + 1] >>> 0) * P32; };
  }
  // LDR / STR (register offset) of a general register: UXTW / LSL / SXTW / SXTX, scaled when S is set; the address keeps no tag (TBI), as the decoder computes it
  if ((word & 0x3f200c00) === 0x38200800) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), n = 2 * field(word, 5, 5), rt = word & 31, t = 2 * rt, rm = field(word, 16, 5), m = 2 * rm, option = field(word, 13, 3), scale = bit(word, 12) ? size : 0, bytes = 1 << size;
    const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1; if (signed === 0 || !(option & 2)) return null;
    const load = opc !== 0, sh = 32 - 8 * bytes, wide = signed === 64, zm = rm === 31, x64 = (option & 1) === 1, sx = (option & 4) !== 0;
    return (c) => {
      const X = c.xw, ml = zm ? 0 : X[m], mh = zm ? 0 : x64 ? X[m + 1] : sx ? ml >> 31 : 0, ol = shift64(ml, mh, 0, scale), oh = S, bl = X[n], l = (bl + ol) | 0;
      const h = X[n + 1] + oh + ((l >>> 0) < (bl >>> 0) ? 1 : 0), address = tbi(l, h), mem = c.mem;
      if (load) {
        if (bytes === 8) { const v = rd64(mem, address); if (rt !== 31) { X[t] = v; X[t + 1] = H; } }
        else { let v = rdN(mem, address, bytes); if (signed !== -1) v = (v << sh) >> sh; if (rt !== 31) { X[t] = v; X[t + 1] = wide ? v >> 31 : 0; } }
      } else if (bytes === 8) wr64(mem, address, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
      else wrN(mem, address, rt === 31 ? 0 : X[t], bytes);
    };
  }
  // CCMP / CCMN (register or immediate)
  if (((word & 0x3fe00410) >>> 0) === 0x3a400000) {
    const sf = bit(word, 31), isSub = bit(word, 30), imm = bit(word, 11), rm = field(word, 16, 5), rn = field(word, 5, 5), cond = field(word, 12, 4), nzcv = word & 15, n = 2 * rn, m = 2 * rm, zn = rn === 31, zm = rm === 31 || imm;
    if (sf) { const f = isSub ? subs64 : adds64; return (c) => { if (c.cond(cond)) { const X = c.xw; f(c, zn ? 0 : X[n], zn ? 0 : X[n + 1], imm ? rm : zm ? 0 : X[m], zm ? 0 : X[m + 1]); } else c.setNzcv(nzcv); }; }
    const f = isSub ? subs32 : adds32; return (c) => { if (c.cond(cond)) { const X = c.xw; f(c, zn ? 0 : X[n], imm ? rm : zm ? 0 : X[m]); } else c.setNzcv(nzcv); };
  }
  // LSLV / LSRV / ASRV / RORV
  if (((word & 0x7fe0f000) >>> 0) === 0x1ac02000) {
    const sf = bit(word, 31), type = field(word, 10, 2), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), d = 2 * rd, n = 2 * rn, m = 2 * rm;
    if (rd === 31) return nop;
    const zn = rn === 31, zm = rm === 31;
    if (!sf) return (c) => { const X = c.xw; X[d] = zn ? 0 : shift32(X[n], type, zm ? 0 : X[m] & 31); X[d + 1] = 0; };
    return (c) => { const X = c.xw, l = zn ? 0 : shift64(X[n], X[n + 1], type, zm ? 0 : X[m] & 63), h = zn ? 0 : S; X[d] = l; X[d + 1] = h; };
  }
  // MADD / MSUB (MUL / MNEG with XZR): the product modulo 2^width depends only on the operands' low bits
  if (((word & 0x7fe00000) >>> 0) === 0x1b000000) {
    const sf = bit(word, 31), sub = bit(word, 15), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5), d = 2 * rd, n = 2 * rn, m = 2 * rm, a = 2 * ra;
    if (rd === 31) return nop;
    const zn = rn === 31, zm = rm === 31, za = ra === 31;
    if (!sf) return (c) => { const X = c.xw, p = Math.imul(zn ? 0 : X[n], zm ? 0 : X[m]), acc = za ? 0 : X[a]; X[d] = sub ? acc - p : acc + p; X[d + 1] = 0; };
    return (c) => {
      const X = c.xw, pl = mul64(zn ? 0 : X[n], zn ? 0 : X[n + 1], zm ? 0 : X[m], zm ? 0 : X[m + 1]), ph = R, al = za ? 0 : X[a], ah = za ? 0 : X[a + 1];
      if (sub) { X[d + 1] = ah - ph - ((al >>> 0) < (pl >>> 0) ? 1 : 0); X[d] = al - pl; }
      else { const l = (al + pl) | 0; X[d + 1] = ah + ph + ((l >>> 0) < (al >>> 0) ? 1 : 0); X[d] = l; }
    };
  }
  // LDP / STP of 64-bit general registers: post-index (01), signed offset (10), pre-index (11)
  if (((word & 0xfe000000) >>> 0) === 0xa8000000 && field(word, 23, 2) !== 0) {
    const mode = field(word, 23, 2), load = bit(word, 22), rt2 = field(word, 10, 5), n = 2 * field(word, 5, 5), rt = word & 31, t = 2 * rt, t2 = 2 * rt2, offset = signExtend(field(word, 15, 7), 7) * 8;
    const pre = mode === 1 ? 0 : offset, writeback = mode !== 2, oh = offset < 0 ? -1 : 0;
    if (load) return (c) => {
      const X = c.xw, bl = X[n], bh = X[n + 1], address = tbi(bl, bh) + pre, m = c.mem, al = rd64(m, address), ah = H, cl = rd64(m, address + 8), ch = H;
      if (rt !== 31) { X[t] = al; X[t + 1] = ah; } if (rt2 !== 31) { X[t2] = cl; X[t2 + 1] = ch; }
      if (writeback) { const l = (bl + offset) | 0; X[n + 1] = bh + oh + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
    };
    return (c) => {
      const X = c.xw, bl = X[n], bh = X[n + 1], address = tbi(bl, bh) + pre, m = c.mem;
      wr64(m, address, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]); wr64(m, address + 8, rt2 === 31 ? 0 : X[t2], rt2 === 31 ? 0 : X[t2 + 1]);
      if (writeback) { const l = (bl + offset) | 0; X[n + 1] = bh + oh + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
    };
  }
  return null;
}

// ---- direct zero-allocation cold execution (cpu.js runInner directCold): runs 1st-visit cold instructions directly on cpu.xw
// without allocating a closure, block Array, or Map entry. Returns true when handled; false falls back to cpu.execute(word, at).
let WL = 0, WH = 0;
function decodeLogMaskNum(n, imms, immr, sf) {
  if (!sf && n) return false;
  const combined = (n << 6) | (~imms & 0x3f), len = 31 - Math.clz32(combined);
  if (len < 1) return false;
  const levels = (1 << len) - 1;
  if ((imms & levels) === levels) return false;
  const s = imms & levels, r = immr & levels, esize = 1 << len;
  if (esize === 64) {
    const wl = s >= 31 ? -1 : ((1 << (s + 1)) - 1);
    const wh = s >= 32 ? (s === 63 ? -1 : ((1 << (s - 31)) - 1)) : 0;
    WL = shift64(wl, wh, 3, r); WH = S;
    return true;
  }
  let elem = s === 31 ? -1 : ((1 << (s + 1)) - 1);
  if (r !== 0) elem = ((elem >>> r) | (elem << (esize - r))) & (esize === 32 ? -1 : (1 << esize) - 1);
  for (let step = esize; step < 32; step <<= 1) elem |= elem << step;
  WL = elem | 0; WH = sf ? (elem | 0) : 0;
  return true;
}

export function execNum(c, word, at) {
  word |= 0;
  const op0 = (word >>> 25) & 15;
  const X = c.xw;
  // ---- loads & stores (op0 & 5 === 4)
  if ((op0 & 5) === 4) {
    // LDR / STR (unsigned immediate) GP
    if ((word & 0x3f000000) === 0x39000000) {
      const size = (word >>> 30) & 3, opc = (word >>> 22) & 3, n = ((word >>> 5) & 31) << 1, rt = word & 31, t = rt << 1;
      const bytes = 1 << size, addr = tbi(X[n], X[n + 1]) + (((word >>> 10) & 0xfff) << size);
      if (opc === 1) {
        if (bytes === 8) { const l = rd64(c.mem, addr); if (rt !== 31) { X[t] = l; X[t + 1] = H; } }
        else { const v = rdN(c.mem, addr, bytes); if (rt !== 31) { X[t] = v; X[t + 1] = 0; } }
        return true;
      }
      if (opc === 0) {
        if (bytes === 8) wr64(c.mem, addr, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
        else wrN(c.mem, addr, rt === 31 ? 0 : X[t], bytes);
        return true;
      }
      if ((opc === 2 && size < 3) || (opc === 3 && size < 2)) {
        const sh = 32 - 8 * bytes, v = (rdN(c.mem, addr, bytes) << sh) >> sh;
        if (rt !== 31) { X[t] = v; X[t + 1] = opc === 2 ? v >> 31 : 0; }
        return true;
      }
      return false;
    }
    // LDP / STP 64-bit GP
    if (((word & 0xfe000000) >>> 0) === 0xa8000000) {
      const mode = (word >>> 23) & 3;
      if (mode === 0) return false;
      const load = (word >>> 22) & 1, rt2 = (word >>> 10) & 31, n = ((word >>> 5) & 31) << 1, rt = word & 31;
      const offset = ((((word >>> 15) & 0x7f) << 25) >> 25) * 8;
      const bl = X[n], bh = X[n + 1], addr = tbi(bl, bh) + (mode === 1 ? 0 : offset), m = c.mem;
      if (load) {
        const al = rd64(m, addr), ah = H, cl = rd64(m, addr + 8), ch = H;
        if (rt !== 31) { const t = rt << 1; X[t] = al; X[t + 1] = ah; }
        if (rt2 !== 31) { const t2 = rt2 << 1; X[t2] = cl; X[t2 + 1] = ch; }
      } else {
        const t = rt << 1, t2 = rt2 << 1;
        wr64(m, addr, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
        wr64(m, addr + 8, rt2 === 31 ? 0 : X[t2], rt2 === 31 ? 0 : X[t2 + 1]);
      }
      if (mode !== 2) { const l = (bl + offset) | 0; X[n + 1] = bh + (offset < 0 ? -1 : 0) + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
      return true;
    }
    // LDUR / STUR / pre / post GP
    if ((word & 0x3f200000) === 0x38000000 && (word & 0xc00) !== 0x800) {
      const size = (word >>> 30) & 3, opc = (word >>> 22) & 3, rn = (word >>> 5) & 31, rt = word & 31, mode = (word >>> 10) & 3;
      const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1;
      if (signed === 0 || (mode !== 0 && rt === rn && rn !== 31)) return false;
      const n = rn << 1, t = rt << 1, bytes = 1 << size, imm = (((word >>> 12) & 0x1ff) << 23) >> 23;
      const bl = X[n], bh = X[n + 1], addr = tbi(bl, bh) + (mode === 1 ? 0 : imm), m = c.mem;
      if (opc !== 0) {
        if (bytes === 8) { const l = rd64(m, addr); if (rt !== 31) { X[t] = l; X[t + 1] = H; } }
        else { let v = rdN(m, addr, bytes); if (signed !== -1) { const sh = 32 - 8 * bytes; v = (v << sh) >> sh; } if (rt !== 31) { X[t] = v; X[t + 1] = signed === 64 ? v >> 31 : 0; } }
      } else if (bytes === 8) wr64(m, addr, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
      else wrN(m, addr, rt === 31 ? 0 : X[t], bytes);
      if (mode !== 0) { const l = (bl + imm) | 0; X[n + 1] = bh + (imm < 0 ? -1 : 0) + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
      return true;
    }
    // LDR / STR (unsigned immediate) SIMD&FP
    if ((word & 0x3f000000) === 0x3d000000) {
      const size = (word >>> 30) & 3, opc = (word >>> 22) & 3;
      if ((opc & 2) && size !== 0) return false;
      const bytes = (opc & 2) ? 16 : 1 << size, n = ((word >>> 5) & 31) << 1, rt = word & 31;
      const addr = tbi(X[n], X[n + 1]) + ((word >>> 10) & 0xfff) * bytes;
      if (opc & 1) vLoad(c, rt, addr, bytes); else vStore(c, rt, addr, bytes);
      return true;
    }
    // LDP / STP SIMD&FP
    if ((word & 0x3e000000) === 0x2c000000) {
      const opc = (word >>> 30) & 3;
      if (opc === 3) return false;
      const mode = (word >>> 23) & 3, load = (word >>> 22) & 1, rt2 = (word >>> 10) & 31, n = ((word >>> 5) & 31) << 1, rt = word & 31;
      const bytes = 4 << opc, offset = ((((word >>> 15) & 0x7f) << 25) >> 25) * bytes;
      const bl = X[n], bh = X[n + 1], addr = tbi(bl, bh) + (mode === 1 ? 0 : offset);
      if (load) { vLoad(c, rt, addr, bytes); vLoad(c, rt2, addr + bytes, bytes); }
      else { vStore(c, rt, addr, bytes); vStore(c, rt2, addr + bytes, bytes); }
      if (mode === 1 || mode === 3) { const l = (bl + offset) | 0; X[n + 1] = bh + (offset < 0 ? -1 : 0) + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
      return true;
    }
    // LDUR / STUR / pre / post SIMD&FP
    if ((word & 0x3f200000) === 0x3c000000 && (word & 0xc00) !== 0x800) {
      const size = (word >>> 30) & 3, opc = (word >>> 22) & 3;
      if ((opc & 2) && size !== 0) return false;
      const bytes = (opc & 2) ? 16 : 1 << size, n = ((word >>> 5) & 31) << 1, rt = word & 31;
      const imm = (((word >>> 12) & 0x1ff) << 23) >> 23, mode = (word >>> 10) & 3;
      const bl = X[n], bh = X[n + 1], addr = tbi(bl, bh) + (mode === 1 ? 0 : imm);
      if (opc & 1) vLoad(c, rt, addr, bytes); else vStore(c, rt, addr, bytes);
      if (mode !== 0) { const l = (bl + imm) | 0; X[n + 1] = bh + (imm < 0 ? -1 : 0) + ((l >>> 0) < (bl >>> 0) ? 1 : 0); X[n] = l; }
      return true;
    }
    // LDR / STR (register offset) GP
    if ((word & 0x3f200c00) === 0x38200800) {
      const size = (word >>> 30) & 3, opc = (word >>> 22) & 3, option = (word >>> 13) & 7;
      const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1;
      if (signed === 0 || !(option & 2)) return false;
      const n = ((word >>> 5) & 31) << 1, rt = word & 31, t = rt << 1, rm = (word >>> 16) & 31, m = rm << 1;
      const scale = ((word >>> 12) & 1) ? size : 0, bytes = 1 << size;
      const ml = rm === 31 ? 0 : X[m], mh = rm === 31 ? 0 : (option & 1) ? X[m + 1] : (option & 4) ? ml >> 31 : 0;
      const ol = shift64(ml, mh, 0, scale), oh = S, bl = X[n], l = (bl + ol) | 0;
      const addr = tbi(l, X[n + 1] + oh + ((l >>> 0) < (bl >>> 0) ? 1 : 0)), mem = c.mem;
      if (opc !== 0) {
        if (bytes === 8) { const v = rd64(mem, addr); if (rt !== 31) { X[t] = v; X[t + 1] = H; } }
        else { let v = rdN(mem, addr, bytes); if (signed !== -1) { const sh = 32 - 8 * bytes; v = (v << sh) >> sh; } if (rt !== 31) { X[t] = v; X[t + 1] = signed === 64 ? v >> 31 : 0; } }
      } else if (bytes === 8) wr64(mem, addr, rt === 31 ? 0 : X[t], rt === 31 ? 0 : X[t + 1]);
      else wrN(mem, addr, rt === 31 ? 0 : X[t], bytes);
      return true;
    }
    return false;
  }
  // ---- data processing, immediate (op0 & 0xe === 8)
  if ((op0 & 0xe) === 8) {
    // ADD / SUB / ADDS / SUBS (immediate)
    if ((word & 0x1f800000) === 0x11000000) {
      const sf = word < 0, sub = (word >>> 30) & 1, flags = (word >>> 29) & 1;
      const rd = word & 31, d = rd << 1, n = ((word >>> 5) & 31) << 1;
      const imm = ((word >>> 10) & 0xfff) << (((word >>> 22) & 1) ? 12 : 0);
      if (!flags) {
        if (!sf) { X[d] = sub ? X[n] - imm : X[n] + imm; X[d + 1] = 0; return true; }
        const a = X[n];
        if (sub) { X[d + 1] = X[n + 1] - ((a >>> 0) < imm ? 1 : 0); X[d] = a - imm; }
        else { const l = (a + imm) | 0; X[d + 1] = X[n + 1] + ((l >>> 0) < (a >>> 0) ? 1 : 0); X[d] = l; }
        return true;
      }
      if (sf) {
        const l = sub ? subs64(c, X[n], X[n + 1], imm, 0) : adds64(c, X[n], X[n + 1], imm, 0);
        if (rd !== 31) { X[d] = l; X[d + 1] = R; }
      } else {
        const l = sub ? subs32(c, X[n], imm) : adds32(c, X[n], imm);
        if (rd !== 31) { X[d] = l; X[d + 1] = 0; }
      }
      return true;
    }
    // ADR / ADRP
    if ((word & 0x1f000000) === 0x10000000) {
      const rd = word & 31;
      if (rd === 31) return true;
      const imm = ((((word >>> 5) & 0x7ffff) << 13) >> 13) * 4 + ((word >>> 29) & 3);
      const val = word < 0 ? Math.floor(at / 4096) * 4096 + imm * 4096 : at + imm;
      if (val < 0 || val >= 9007199254740992) return false;
      const d = rd << 1, h = Math.floor(val / P32);
      X[d] = (val - h * P32) | 0; X[d + 1] = h | 0;
      return true;
    }
    // MOVN / MOVZ / MOVK
    if ((word & 0x1f800000) === 0x12800000) {
      const sf = word < 0, opc = (word >>> 29) & 3, hw = (word >>> 21) & 3;
      if (opc === 1 || (!sf && hw > 1)) return false;
      const rd = word & 31; if (rd === 31) return true;
      const d = rd << 1, imm = (word >>> 5) & 0xffff;
      const il = hw === 0 ? imm : hw === 1 ? imm << 16 : 0, ih = hw === 2 ? imm : hw === 3 ? imm << 16 : 0;
      if (opc === 2) { X[d] = il; X[d + 1] = ih; }
      else if (opc === 0) { X[d] = ~il; X[d + 1] = sf ? ~ih : 0; }
      else {
        const keep = ~(0xffff << ((hw & 1) * 16));
        if (hw < 2) { X[d] = (X[d] & keep) | il; if (!sf) X[d + 1] = 0; }
        else X[d + 1] = (X[d + 1] & keep) | ih;
      }
      return true;
    }
    // Logical (immediate): AND / ORR / EOR / ANDS
    if ((word & 0x1f800000) === 0x12000000) {
      const sf = word < 0;
      if (!decodeLogMaskNum((word >>> 22) & 1, (word >>> 10) & 63, (word >>> 16) & 63, sf)) return false;
      const opc = (word >>> 29) & 3, rd = word & 31, rn = (word >>> 5) & 31, d = rd << 1, n = rn << 1;
      const al = rn === 31 ? 0 : X[n], ah = rn === 31 || !sf ? 0 : X[n + 1];
      const l = opc === 0 || opc === 3 ? al & WL : opc === 1 ? al | WL : al ^ WL;
      const h = opc === 0 || opc === 3 ? ah & WH : opc === 1 ? ah | WH : ah ^ WH;
      if (opc === 3) { c.n = (sf ? h : l) < 0; c.z = (l | h) === 0; c.c = false; c.v = false; if (rd === 31) return true; }
      X[d] = l; X[d + 1] = h;
      return true;
    }
    // Bitfield (immediate): common UBFM / SBFM fast paths (LSL, LSR, ASR, UXTB, UXTH, SXTB, SXTH, SXTW, UBFX)
    if ((word & 0x1f800000) === 0x13000000) {
      const sf = word < 0, nbit = (word >>> 22) & 1, opc = (word >>> 29) & 3;
      if (opc === 1 || opc === 3 || (sf ? nbit !== 1 : nbit !== 0)) return false;
      const rd = word & 31; if (rd === 31) return true;
      const immr = (word >>> 16) & 63, imms = (word >>> 10) & 63, rn = (word >>> 5) & 31, d = rd << 1, n = rn << 1;
      if (!sf && (immr > 31 || imms > 31)) return false;
      const sl = rn === 31 ? 0 : X[n], sh = rn === 31 || !sf ? 0 : X[n + 1];
      if (opc === 2) {   // UBFM
        if (imms >= immr) {
          const width = imms - immr + 1;
          if (!sf) { X[d] = width === 32 ? sl : ((sl >>> immr) & ((1 << width) - 1)); X[d + 1] = 0; return true; }
          const rl = shift64(sl, sh, 1, immr), rh = S;
          if (width === 64) { X[d] = rl; X[d + 1] = rh; }
          else if (width <= 32) { X[d] = width === 32 ? rl : (rl & ((1 << width) - 1)); X[d + 1] = 0; }
          else { X[d] = rl; X[d + 1] = rh & ((1 << (width - 32)) - 1); }
          return true;
        }
        if (imms + 1 === immr) {   // LSL
          if (!sf) { X[d] = sl << (32 - immr); X[d + 1] = 0; }
          else { X[d] = shift64(sl, sh, 0, 64 - immr); X[d + 1] = S; }
          return true;
        }
        return false;
      }
      // SBFM (opc === 0)
      if (!sf) {
        if (imms === 31) { X[d] = sl >> immr; X[d + 1] = 0; return true; }
        if (immr === 0 && (imms === 7 || imms === 15)) { const sh2 = 31 - imms; X[d] = (sl << sh2) >> sh2; X[d + 1] = 0; return true; }
        return false;
      }
      if (imms === 63) { X[d] = shift64(sl, sh, 2, immr); X[d + 1] = S; return true; }
      if (immr === 0 && (imms === 7 || imms === 15 || imms === 31)) { const sh2 = 31 - imms, v = (sl << sh2) >> sh2; X[d] = v; X[d + 1] = v >> 31; return true; }
      return false;
    }
    return false;
  }
  // ---- branches & system (op0 & 0xe === 0xa)
  if ((op0 & 0xe) === 10) {
    // B / BL
    if ((word & 0x7c000000) === 0x14000000) {
      if (word < 0) { const link = at + 4, lh = Math.floor(link / P32); X[60] = (link - lh * P32) | 0; X[61] = lh | 0; }
      c.pc = at + ((word << 6) >> 6) * 4;
      return true;
    }
    // B.cond
    if (((word & 0xff000000) >>> 0) === 0x54000000) {
      if (c.cond(word & 15)) c.pc = at + ((((word >>> 5) & 0x7ffff) << 13) >> 13) * 4;
      return true;
    }
    // CBZ / CBNZ
    if ((word & 0x7e000000) === 0x34000000) {
      const rt = word & 31; if (rt === 31) return false;
      const t = rt << 1, nz = (word < 0 ? (X[t] | X[t + 1]) : X[t]) !== 0;
      if (nz === (((word >>> 24) & 1) === 1)) c.pc = at + ((((word >>> 5) & 0x7ffff) << 13) >> 13) * 4;
      return true;
    }
    // TBZ / TBNZ
    if ((word & 0x7e000000) === 0x36000000) {
      const rt = word & 31; if (rt === 31) return false;
      const b = ((word < 0 ? 32 : 0) | ((word >>> 19) & 31));
      const set = (X[(rt << 1) + (b >= 32 ? 1 : 0)] & (1 << (b & 31))) !== 0;
      if (set === (((word >>> 24) & 1) === 1)) c.pc = at + ((((word >>> 5) & 0x3fff) << 18) >> 18) * 4;
      return true;
    }
    // BR / BLR / RET (no PAC)
    if (((word & 0xff9ffc1f) >>> 0) === 0xd61f0000) {
      const opc = (word >>> 21) & 3, rn = (word >>> 5) & 31;
      if (opc === 3 || rn === 31) return false;
      const n = rn << 1, target = (X[n] >>> 0) + (X[n + 1] >>> 0) * P32;
      c.lastIndirect = at;
      if (opc === 1) { const link = at + 4, lh = Math.floor(link / P32); X[60] = (link - lh * P32) | 0; X[61] = lh | 0; }
      c.pc = target;
      return true;
    }
    // HINT (NOP, PACIBSP, AUTIBSP, XPACLRI, BTI, ...) & unshared DMB/DSB/ISB
    if (((word & 0xfff8f01f) >>> 0) === 0xd500201f) {
      if (((word >>> 16) & 7) === 3) {
        const crm = (word >>> 8) & 15, op2 = (word >>> 5) & 7;
        if (crm === 0 && op2 === 7) X[61] &= 0xffff;                           // XPACLRI
        else if (crm === 1 && (op2 === 4 || op2 === 6)) X[35] &= 0xffff;       // AUTIA1716 / AUTIB1716
        else if (crm === 3 && (op2 & 4) !== 0) X[61] &= 0xffff;                // AUTIAZ / AUTIASP / AUTIBZ / AUTIBSP
      }
      return true;
    }
    if (((word & 0xfff8f000) >>> 0) === 0xd5003000 && !c.mem.shared && ((word >>> 5) & 7) !== 2) return true;
    return false;
  }
  // ---- data processing, register (op0 & 7 === 5)
  if ((op0 & 7) === 5) {
    // Logical (shifted register) + MOV (register)
    if ((word & 0x1f000000) === 0x0a000000) {
      const sf = word < 0, amount = (word >>> 10) & 63;
      if (!sf && amount > 31) return false;
      const opc = (word >>> 29) & 3, invert = (word >>> 21) & 1, type = (word >>> 22) & 3;
      const rd = word & 31, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, d = rd << 1, n = rn << 1, m = rm << 1;
      if (opc === 1 && !invert && amount === 0 && rn === 31) {
        if (rd !== 31) { if (rm === 31) { X[d] = 0; X[d + 1] = 0; } else { X[d] = X[m]; X[d + 1] = sf ? X[m + 1] : 0; } }
        return true;
      }
      if (!sf) {
        let b = rm === 31 ? 0 : shift32(X[m], type, amount); if (invert) b = ~b;
        const a = rn === 31 ? 0 : X[n], r = opc === 0 || opc === 3 ? a & b : opc === 1 ? a | b : a ^ b;
        if (opc === 3) { c.n = r < 0; c.z = r === 0; c.c = false; c.v = false; }
        if (rd !== 31) { X[d] = r; X[d + 1] = 0; }
        return true;
      }
      let bl = 0, bh = 0;
      if (rm !== 31) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; }
      if (invert) { bl = ~bl; bh = ~bh; }
      const al = rn === 31 ? 0 : X[n], ah = rn === 31 ? 0 : X[n + 1];
      const l = opc === 0 || opc === 3 ? al & bl : opc === 1 ? al | bl : al ^ bl;
      const h = opc === 0 || opc === 3 ? ah & bh : opc === 1 ? ah | bh : ah ^ bh;
      if (opc === 3) { c.n = h < 0; c.z = (l | h) === 0; c.c = false; c.v = false; }
      if (rd !== 31) { X[d] = l; X[d + 1] = h; }
      return true;
    }
    // ADD / SUB / ADDS / SUBS (shifted register)
    if ((word & 0x1f200000) === 0x0b000000) {
      const sf = word < 0, type = (word >>> 22) & 3, amount = (word >>> 10) & 63;
      if (type === 3 || (!sf && amount > 31)) return false;
      const sub = (word >>> 30) & 1, flags = (word >>> 29) & 1;
      const rd = word & 31, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, d = rd << 1, n = rn << 1, m = rm << 1;
      if (!sf) {
        const a = rn === 31 ? 0 : X[n], b = rm === 31 ? 0 : shift32(X[m], type, amount);
        const r = flags ? (sub ? subs32(c, a, b) : adds32(c, a, b)) : (sub ? (a - b) | 0 : (a + b) | 0);
        if (rd !== 31) { X[d] = r; X[d + 1] = 0; }
        return true;
      }
      let bl = 0, bh = 0;
      if (rm !== 31) { bl = shift64(X[m], X[m + 1], type, amount); bh = S; }
      const al = rn === 31 ? 0 : X[n], ah = rn === 31 ? 0 : X[n + 1];
      if (flags) {
        const l = sub ? subs64(c, al, ah, bl, bh) : adds64(c, al, ah, bl, bh);
        if (rd !== 31) { X[d] = l; X[d + 1] = R; }
      } else if (rd !== 31) {
        if (sub) { X[d + 1] = ah - bh - ((al >>> 0) < (bl >>> 0) ? 1 : 0); X[d] = al - bl; }
        else { const l = (al + bl) | 0; X[d + 1] = ah + bh + ((l >>> 0) < (al >>> 0) ? 1 : 0); X[d] = l; }
      }
      return true;
    }
    // CSEL / CSINC / CSINV / CSNEG
    if ((word & 0x3fe00800) === 0x1a800000) {
      const rd = word & 31; if (rd === 31) return true;
      const sf = word < 0, opc = (((word >>> 30) & 1) << 1) | ((word >>> 10) & 1), cond = (word >>> 12) & 15;
      const rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, d = rd << 1, n = rn << 1, m = rm << 1;
      let l, h;
      if (c.cond(cond)) { l = rn === 31 ? 0 : X[n]; h = rn === 31 || !sf ? 0 : X[n + 1]; }
      else {
        const bl = rm === 31 ? 0 : X[m], bh = rm === 31 || !sf ? 0 : X[m + 1];
        if (opc === 0) { l = bl; h = bh; }
        else if (opc === 1) { l = (bl + 1) | 0; h = sf ? (l === 0 ? bh + 1 : bh) | 0 : 0; }
        else if (opc === 2) { l = ~bl; h = sf ? ~bh : 0; }
        else { l = (-bl) | 0; h = sf ? (l === 0 ? -bh : ~bh) | 0 : 0; }
      }
      X[d] = l; X[d + 1] = h;
      return true;
    }
    // CCMP / CCMN
    if (((word & 0x3fe00410) >>> 0) === 0x3a400000) {
      const cond = (word >>> 12) & 15;
      if (!c.cond(cond)) { c.setNzcv(word & 15); return true; }
      const sf = word < 0, sub = (word >>> 30) & 1, imm = (word >>> 11) & 1;
      const rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, n = rn << 1, m = rm << 1;
      const bl = imm ? rm : rm === 31 ? 0 : X[m], bh = imm || rm === 31 ? 0 : X[m + 1];
      if (sf) { if (sub) subs64(c, rn === 31 ? 0 : X[n], rn === 31 ? 0 : X[n + 1], bl, bh); else adds64(c, rn === 31 ? 0 : X[n], rn === 31 ? 0 : X[n + 1], bl, bh); }
      else { if (sub) subs32(c, rn === 31 ? 0 : X[n], bl); else adds32(c, rn === 31 ? 0 : X[n], bl); }
      return true;
    }
    // LSLV / LSRV / ASRV / RORV
    if (((word & 0x7fe0f000) >>> 0) === 0x1ac02000) {
      const rd = word & 31; if (rd === 31) return true;
      const sf = word < 0, type = (word >>> 10) & 3, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, d = rd << 1, n = rn << 1, m = rm << 1;
      if (!sf) { X[d] = rn === 31 ? 0 : shift32(X[n], type, rm === 31 ? 0 : X[m] & 31); X[d + 1] = 0; }
      else { X[d] = rn === 31 ? 0 : shift64(X[n], X[n + 1], type, rm === 31 ? 0 : X[m] & 63); X[d + 1] = rn === 31 ? 0 : S; }
      return true;
    }
    // MADD / MSUB
    if (((word & 0x7fe00000) >>> 0) === 0x1b000000) {
      const rd = word & 31; if (rd === 31) return true;
      const sf = word < 0, sub = (word >>> 15) & 1, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, ra = (word >>> 10) & 31;
      const d = rd << 1, n = rn << 1, m = rm << 1, a = ra << 1;
      if (!sf) { const p = Math.imul(rn === 31 ? 0 : X[n], rm === 31 ? 0 : X[m]), acc = ra === 31 ? 0 : X[a]; X[d] = sub ? acc - p : acc + p; X[d + 1] = 0; return true; }
      const pl = mul64(rn === 31 ? 0 : X[n], rn === 31 ? 0 : X[n + 1], rm === 31 ? 0 : X[m], rm === 31 ? 0 : X[m + 1]), ph = R;
      const al = ra === 31 ? 0 : X[a], ah = ra === 31 ? 0 : X[a + 1];
      if (sub) { X[d + 1] = ah - ph - ((al >>> 0) < (pl >>> 0) ? 1 : 0); X[d] = al - pl; }
      else { const l = (al + pl) | 0; X[d + 1] = ah + ph + ((l >>> 0) < (al >>> 0) ? 1 : 0); X[d] = l; }
      return true;
    }
    return false;
  }
  return false;
}
