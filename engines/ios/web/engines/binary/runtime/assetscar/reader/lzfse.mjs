// LZFSE and LZVN decoders, written here in JavaScript from the published format of
// the open-source reference implementation (https://github.com/lzfse/lzfse, BSD-3-Clause,
// Copyright (c) 2015-2016 Apple Inc.): block magics, v1/v2 block headers, the
// frequency-table coding, the FSE (tANS) decoder tables, the L/M/D value tables and
// the LZVN opcode set. No code from the reference is included; see FORMAT.md.
// Verified against streams produced by macOS `compression_tool` (tests/lzfse.test.mjs).

export class LzfseError extends Error {}

const MAGIC_END = 0x24787662;   // 'bvx$'
const MAGIC_RAW = 0x2d787662;   // 'bvx-'
const MAGIC_V1 = 0x31787662;    // 'bvx1'
const MAGIC_V2 = 0x32787662;    // 'bvx2'
const MAGIC_LZVN = 0x6e787662;  // 'bvxn'

const L_SYMBOLS = 20, M_SYMBOLS = 20, D_SYMBOLS = 64, LIT_SYMBOLS = 256;
const L_STATES = 64, M_STATES = 64, D_STATES = 256, LIT_STATES = 1024;

const L_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 5, 8];
const M_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 5, 8, 11];
// D extra bits run 0,0,0,0,1,1,1,1,...,15,15,15,15: index i has (i >> 2) extra bits.
const D_EXTRA = Array.from({ length: 64 }, (_, i) => i >> 2);
// Each base is the previous base plus the previous symbol's value range (2^extra).
function bases(extra) { const b = [0]; for (let i = 1; i < extra.length; i++) b.push(b[i - 1] + (1 << extra[i - 1])); return b; }
const L_BASE = bases(L_EXTRA), M_BASE = bases(M_EXTRA), D_BASE = bases(D_EXTRA);

function clz32(x) { return Math.clz32(x); }

// FSE decoder table for literals: per state {k, symbol, delta}
function literalTable(nstates, freq) {
  const k = new Int8Array(nstates), sym = new Uint8Array(nstates), delta = new Int32Array(nstates);
  const nclz = clz32(nstates);
  let t = 0, sum = 0;
  for (let i = 0; i < freq.length; i++) {
    const f = freq[i];
    if (!f) continue;
    sum += f;
    if (sum > nstates) throw new LzfseError('LZFSE: literal frequencies exceed state count');
    const kk = clz32(f) - nclz;
    const j0 = ((2 * nstates) >> kk) - f;
    for (let j = 0; j < f; j++, t++) {
      sym[t] = i;
      if (j < j0) { k[t] = kk; delta[t] = ((f + j) << kk) - nstates; }
      else { k[t] = kk - 1; delta[t] = (j - j0) << (kk - 1); }
    }
  }
  return { k, sym, delta };
}

// FSE value decoder table: per state {totalBits, valueBits, delta, vbase}
function valueTable(nstates, freq, extra, base) {
  const total = new Uint8Array(nstates), vbits = new Uint8Array(nstates), delta = new Int32Array(nstates), vbase = new Int32Array(nstates);
  const nclz = clz32(nstates);
  let t = 0, sum = 0;
  for (let i = 0; i < freq.length; i++) {
    const f = freq[i];
    if (!f) continue;
    sum += f;
    if (sum > nstates) throw new LzfseError('LZFSE: frequencies exceed state count');
    const kk = clz32(f) - nclz;
    const j0 = ((2 * nstates) >> kk) - f;
    for (let j = 0; j < f; j++, t++) {
      vbits[t] = extra[i]; vbase[t] = base[i];
      if (j < j0) { total[t] = kk + extra[i]; delta[t] = ((f + j) << kk) - nstates; }
      else { total[t] = kk - 1 + extra[i]; delta[t] = (j - j0) << (kk - 1); }
    }
  }
  return { total, vbits, delta, vbase };
}

// Backward bit reader: bytes are consumed from `end` down to `start`; bits come MSB first
// within each byte; the first (-initBits) bits of the last byte are padding (initBits in -7..0).
class RevBits {
  constructor(buf, start, end, initBits) {
    // The reference reads whole 64-bit words and may touch bytes below the payload
    // start (they are masked off); bytes past `start` read as 0 here and are never used.
    this.buf = buf; this.start = start; this.p = end; this.acc = 0; this.n = 0;
    this.refill();
    const skip = -initBits;
    if (skip < 0 || skip > 7) throw new LzfseError('LZFSE: bad bit count');
    if (skip) { if (this.pull(skip) !== 0) throw new LzfseError('LZFSE: nonzero padding bits'); }
  }
  refill() {
    while (this.n <= 40) {
      let b = 0;
      if (this.p > this.start) b = this.buf[--this.p];
      this.acc = this.acc * 256 + b; this.n += 8;
    }
  }
  pull(n) {
    if (n === 0) return 0;
    if (this.n < n) this.refill();
    this.n -= n;
    const d = 2 ** this.n;
    const r = Math.floor(this.acc / d);
    this.acc -= r * d;
    return r;
  }
}

function decodeFreqs(bytes, p, end, out) {
  // variable-length codes, LSB first (see FORMAT.md, LZFSE)
  const NB = [2, 3, 2, 5, 2, 3, 2, 8, 2, 3, 2, 5, 2, 3, 2, 14, 2, 3, 2, 5, 2, 3, 2, 8, 2, 3, 2, 5, 2, 3, 2, 14];
  const VAL = [0, 2, 1, 4, 0, 3, 1, -1, 0, 2, 1, 5, 0, 3, 1, -1, 0, 2, 1, 6, 0, 3, 1, -1, 0, 2, 1, 7, 0, 3, 1, -1];
  let acc = 0, nb = 0;
  for (let i = 0; i < out.length; i++) {
    while (p < end && nb + 8 <= 32) { acc = (acc | (bytes[p] << nb)) >>> 0; nb += 8; p++; }
    const b = acc & 31, n = NB[b];
    let v;
    if (n === 8) v = 8 + ((acc >>> 4) & 0xf);
    else if (n === 14) v = 24 + ((acc >>> 4) & 0x3ff);
    else v = VAL[b];
    if (n > nb) throw new LzfseError('LZFSE: truncated frequency table');
    out[i] = v;
    acc = acc >>> n; nb -= n;
  }
  if (nb >= 8 || p !== end) throw new LzfseError('LZFSE: frequency table size mismatch');
}

class Out {
  constructor(cap) { this.buf = new Uint8Array(Math.max(cap, 64)); this.n = 0; }
  ensure(extra) {
    if (this.n + extra <= this.buf.length) return;
    let c = this.buf.length * 2; while (c < this.n + extra) c *= 2;
    const nb = new Uint8Array(c); nb.set(this.buf.subarray(0, this.n)); this.buf = nb;
  }
  match(d, m) {
    if (d <= 0 || d > this.n) throw new LzfseError(`LZFSE/LZVN: match distance ${d} out of range at ${this.n}`);
    this.ensure(m);
    const b = this.buf; let s = this.n - d, o = this.n;
    for (let i = 0; i < m; i++) b[o++] = b[s++];
    this.n = o;
  }
  bytes() { return this.buf.subarray(0, this.n); }
}

function decodeCompressedBlock(src, p, out, h) {
  // h: {nRaw, nLiterals, nMatches, nLitPayload, nLmdPayload, literalBits, litState[4], lmdBits, lState, mState, dState, freqs, payload}
  const lFreq = h.freqs.subarray(0, 20), mFreq = h.freqs.subarray(20, 40), dFreq = h.freqs.subarray(40, 104), litFreq = h.freqs.subarray(104, 360);
  const lit = literalTable(LIT_STATES, litFreq);
  const lT = valueTable(L_STATES, lFreq, L_EXTRA, L_BASE);
  const mT = valueTable(M_STATES, mFreq, M_EXTRA, M_BASE);
  const dT = valueTable(D_STATES, dFreq, D_EXTRA, D_BASE);
  // literals
  const nLit = (h.nLiterals + 3) & ~3;
  const literals = new Uint8Array(nLit + 4);
  {
    const bits = new RevBits(src, h.payload, h.payload + h.nLitPayload, h.literalBits);
    const st = h.litState.slice();
    for (let i = 0; i < nLit; i += 4) {
      for (let j = 0; j < 4; j++) {
        const s = st[j];
        if (s >= LIT_STATES) throw new LzfseError('LZFSE: literal state out of range');
        literals[i + j] = lit.sym[s];
        st[j] = lit.delta[s] + bits.pull(lit.k[s]);
      }
    }
  }
  // L, M, D
  const start = out.n;
  out.ensure(h.nRaw);
  const lmdStart = h.payload + h.nLitPayload;
  const bits = new RevBits(src, lmdStart, lmdStart + h.nLmdPayload, h.lmdBits);
  let ls = h.lState, ms = h.mState, ds = h.dState, D = -1, lp = 0;
  const vdec = (T, s) => {
    const v = bits.pull(T.total[s]);
    const vb = T.vbits[s];
    const hi = Math.floor(v / (1 << vb)), lo = v - hi * (1 << vb);
    return [T.delta[s] + hi, T.vbase[s] + lo];
  };
  for (let i = 0; i < h.nMatches; i++) {
    let r = vdec(lT, ls); ls = r[0]; const L = r[1];
    r = vdec(mT, ms); ms = r[0]; const M = r[1];
    r = vdec(dT, ds); ds = r[0]; if (r[1]) D = r[1];
    if (ls >= L_STATES || ms >= M_STATES || ds >= D_STATES) throw new LzfseError('LZFSE: state out of range');
    if (lp + L > h.nLiterals) throw new LzfseError('LZFSE: literal overrun');
    out.ensure(L + M);
    out.buf.set(literals.subarray(lp, lp + L), out.n); out.n += L; lp += L;
    if (M) out.match(D, M);
  }
  if (out.n - start !== h.nRaw) throw new LzfseError(`LZFSE: block produced ${out.n - start} bytes, header says ${h.nRaw}`);
}

/** Decode an LZVN payload from src[p, end) appending to out. Returns position after eos. */
export function lzvnDecodeInto(src, p, end, out) {
  let D = 0;
  const lits = (L) => {
    if (p + L > end) throw new LzfseError('LZVN: truncated literals');
    out.ensure(L); out.buf.set(src.subarray(p, p + L), out.n); out.n += L; p += L;
  };
  while (p < end) {
    const op = src[p];
    let L = 0, M = 0;
    if (op >= 0xf0) { // sml_m / lrg_m
      if (op === 0xf0) { M = src[p + 1] + 16; p += 2; } else { M = op & 15; p += 1; }
      out.match(D, M); continue;
    }
    if (op >= 0xe0) { // sml_l / lrg_l
      if (op === 0xe0) { L = src[p + 1] + 16; p += 2; } else { L = op & 15; p += 1; }
      lits(L); continue;
    }
    if (op >= 0xd0 || (op >= 0x70 && op < 0x80)) throw new LzfseError(`LZVN: undefined opcode 0x${op.toString(16)}`);
    if (op >= 0xa0 && op < 0xc0) { // med_d 101LLMMM DDDDDDMM DDDDDDDD
      const w = src[p + 1] | (src[p + 2] << 8);
      L = (op >> 3) & 3; M = (((op & 7) << 2) | (w & 3)) + 3; D = w >> 2; p += 3;
      lits(L); out.match(D, M); continue;
    }
    const low = op & 7;
    L = (op >> 6) & 3; M = ((op >> 3) & 7) + 3;
    if (low === 6) {
      if (L === 0) {
        if (op === 0x06) return p + 8; // eos (+7 padding bytes)
        if (op === 0x0e || op === 0x16) { p += 1; continue; } // nop
        throw new LzfseError(`LZVN: undefined opcode 0x${op.toString(16)}`);
      }
      p += 1; lits(L); out.match(D, M); continue; // pre_d
    }
    if (low === 7) { D = src[p + 1] | (src[p + 2] << 8); p += 3; lits(L); out.match(D, M); continue; } // lrg_d
    D = (low << 8) | src[p + 1]; p += 2; lits(L); out.match(D, M); // sml_d
  }
  throw new LzfseError('LZVN: missing end-of-stream opcode');
}

export function lzvnDecode(src, sizeHint = 0) {
  const out = new Out(sizeHint || src.length * 4);
  lzvnDecodeInto(src, 0, src.length, out);
  return out.bytes().slice();
}

/** Decode a complete LZFSE stream (sequence of bvx* blocks ending with bvx$). */
export function lzfseDecode(src, sizeHint = 0) {
  if (!(src instanceof Uint8Array)) src = new Uint8Array(src);
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const out = new Out(sizeHint || src.length * 4);
  let p = 0;
  for (;;) {
    if (p + 4 > src.length) throw new LzfseError('LZFSE: truncated stream (no end-of-stream block)');
    const magic = dv.getUint32(p, true);
    if (magic === MAGIC_END) return out.bytes().slice();
    if (magic === MAGIC_RAW) {
      const n = dv.getUint32(p + 4, true); p += 8;
      if (p + n > src.length) throw new LzfseError('LZFSE: truncated raw block');
      out.ensure(n); out.buf.set(src.subarray(p, p + n), out.n); out.n += n; p += n; continue;
    }
    if (magic === MAGIC_LZVN) {
      const nRaw = dv.getUint32(p + 4, true), nPay = dv.getUint32(p + 8, true); p += 12;
      const s = out.n;
      lzvnDecodeInto(src, p, p + nPay, out);
      if (out.n - s !== nRaw) throw new LzfseError(`LZVN block produced ${out.n - s} bytes, header says ${nRaw}`);
      p += nPay; continue;
    }
    if (magic === MAGIC_V1) {
      const g = (o) => dv.getUint32(p + o, true);
      const h = {
        nRaw: g(4), nLiterals: g(12), nMatches: g(16), nLitPayload: g(20), nLmdPayload: g(24),
        literalBits: dv.getInt32(p + 28, true),
        litState: [0, 1, 2, 3].map((i) => dv.getUint16(p + 32 + 2 * i, true)),
        lmdBits: dv.getInt32(p + 40, true),
        lState: dv.getUint16(p + 44, true), mState: dv.getUint16(p + 46, true), dState: dv.getUint16(p + 48, true),
        freqs: new Uint16Array(360),
      };
      for (let i = 0; i < 360; i++) h.freqs[i] = dv.getUint16(p + 50 + 2 * i, true);
      h.payload = p + 770;
      decodeCompressedBlock(src, p, out, h);
      p = h.payload + h.nLitPayload + h.nLmdPayload; continue;
    }
    if (magic === MAGIC_V2) {
      const nRaw = dv.getUint32(p + 4, true);
      const f0 = dv.getBigUint64(p + 8, true), f1 = dv.getBigUint64(p + 16, true), f2 = dv.getBigUint64(p + 24, true);
      const fld = (v, off, n) => Number((v >> BigInt(off)) & ((1n << BigInt(n)) - 1n));
      const h = {
        nRaw,
        nLiterals: fld(f0, 0, 20), nLitPayload: fld(f0, 20, 20), nMatches: fld(f0, 40, 20), literalBits: fld(f0, 60, 3) - 7,
        litState: [fld(f1, 0, 10), fld(f1, 10, 10), fld(f1, 20, 10), fld(f1, 30, 10)],
        nLmdPayload: fld(f1, 40, 20), lmdBits: fld(f1, 60, 3) - 7,
        lState: fld(f2, 32, 10), mState: fld(f2, 42, 10), dState: fld(f2, 52, 10),
        freqs: new Uint16Array(360),
      };
      const headerSize = fld(f2, 0, 32);
      if (headerSize < 32 || p + headerSize > src.length) throw new LzfseError('LZFSE: bad v2 header size');
      decodeFreqs(src, p + 32, p + headerSize, h.freqs);
      h.payload = p + headerSize;
      decodeCompressedBlock(src, p, out, h);
      p = h.payload + h.nLitPayload + h.nLmdPayload; continue;
    }
    throw new LzfseError(`LZFSE: unknown block magic 0x${magic.toString(16)} at offset ${p}`);
  }
}
