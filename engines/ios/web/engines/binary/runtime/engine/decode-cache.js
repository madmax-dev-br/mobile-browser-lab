// Decoded-instruction cache of the ARM64 interpreter (src/arm64/cpu.js). Decoding an instruction and building its BigInt constants on every execution dominated the
// interpreter's time; here each address is decoded once into a closure `step(cpu)` that the run loop calls after it has advanced pc past the instruction. The most
// frequent forms get their own closures with the constants precomputed (ADD/SUB immediate without flags, MOVZ/MOVN/MOVK, MOV between registers, B/BL/B.cond/CBZ/CBNZ,
// LDR/STR with an unsigned offset, LDP/STP of general registers); every other instruction gets a closure that calls the full decoder with its word, which also saves
// the fetch. The semantics are the decoder's: each closure does what cpu.execute does for that word.
//
// The cache lives on the process's memory (every thread of the process shares it). A write into a 4 KiB page holding a cached instruction drops that page's entries, so
// code a library writes, decrypts or patches at run time is decoded again before it runs. The same pages carry the translation tier's regions (src/arm64/translate.js):
// dropping a page drops its translations.

import { decodeBitMasks, ror, ones, TBI, tbiAddr } from './cpu.js';
import { compileNum, littleEndianHost } from './decode-num.js';

const M64 = (1n << 64n) - 1n, M32 = 0xffffffffn;
const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const signExtend = (value, bits) => (value << (32 - bits)) >> (32 - bits);
const PAGE = 4096;
const BLOCK_FRONT = 1 << 13;   // entries of the blocks' direct-mapped front (DecodeCache.block)

// macho adaptation: the cache keeps two generations. Decoded steps go into the young map; when it holds `generation` instructions it becomes the old one and the
// previous old one is dropped; a step found in the old map moves back to the young one. Code that runs keeps its steps, code that ran once (initializers, the
// first frames' one-time paths) lets them go, so the cache's size follows the working set instead of everything ever executed. 0 keeps every step (one map).
export const decodeTuning = { generation: 1 << 15, extended: true, blocks: true, blockMax: 32, numRegs: littleEndianHost, blockFront: true, directCold: 12 };   // directCold: cold straight-line blocks execute directly via decode-num.js execNum for their first N visits (0/false: compile on 1st visit, for A/B) without allocating closures/arrays/map entries   // blockFront: the direct-mapped front of the blocks map (false: the map alone, for A/B)   // numRegs: the hot forms on the registers' 32-bit halves (engine/decode-num.js; false: the BigInt closures, for A/B: ?engine-query=regs=big)   // blocks: the run loop dispatches straight-line blocks of decoded steps (cpu.js run)   // extended: the closures added for the forms tools/interp-profile.mjs found (false: the earlier set, for A/B)

export class DecodeCache {
  // Keys are offsets from the process's base (src/arm64/memory.js): small integers, which the maps hash and compare faster than the window's large addresses.
  constructor(memory) {
    this.memory = memory; this.base = memory.base ?? 0; this.steps = new Map(); this.old = null; this.pages = new Set(); this.low = Infinity; this.high = -Infinity; this.dropped = 0; this.blocks = new Map(); this.oldBlocks = null; this.epoch = 0; this.cleared = 0;
    // a direct-mapped front of the young blocks map (decodeTuning.blockFront): a block found there is the one the map holds for that key in the current young
    // generation (each entry records the generation it was put in; one from an older generation goes the map's way, which moves it back to the young map, as
    // before), and a dropped page empties it. The map's get hashed a large offset (a heap number) on every block, the run loop's largest single cost.
    this.codePages = new Uint8Array(0);   // pages as a bitmap: 1 for each page in this.pages (a store's quick test in writtenAt; the Set stays the record)
    this.flips = 0; this.frontMask = BLOCK_FRONT - 1; this.frontKeys = new Float64Array(BLOCK_FRONT).fill(-1); this.frontGens = new Int32Array(BLOCK_FRONT); this.frontBlocks = new Array(BLOCK_FRONT).fill(null);
    // Cold block visit counter (256 KiB saturating counters: first N visits run directly via execNum, then compile into this.blocks so loops stay fast)
    // and per-page 1024-bit executed bitset so ran(key) stays exact for translated-region discovery (executedOnly) without Map/closure allocations.
    this.seenCold = new Uint8Array(1 << 18);
    this.ranPages = new Map(); this.lastRanPage = -1; this.lastRanBits = null;
    const sd = memory.sharedDecode ?? null;
    if (sd && sd.blocks instanceof Map) {
      const mode = `${decodeTuning.numRegs ? 1 : 0}:${decodeTuning.extended ? 1 : 0}:${decodeTuning.blockMax}:${this.base}`;
      if (sd.mode !== mode) { sd.mode = mode; sd.blocks.clear(); }
      this.shared = sd.blocks;
      this.sharedHasEntries = sd.blocks.size > 0;
    } else {
      this.shared = null;
      this.sharedHasEntries = false;
    }
  }
  /** Looks up an already-compiled (or preserved cross-run shared) block without compiling on a miss. */
  lookupBlock(key) {
    let b = this.blocks.get(key);
    if (b === undefined) {
      b = this.oldBlocks?.get(key);
      if (b === undefined && this.sharedHasEntries && this.cleared === 0) {
        const hit = this.shared.get(key);
        if (hit !== undefined && this.memory.matchesPreservedRO?.(key, hit.byteLen, hit.sig)) {
          b = hit.block;
          this.trackRange(key, hit.byteLen);
        }
      }
      if (b === undefined) return undefined;
      const limit = decodeTuning.generation >> 2;
      if (limit > 0 && this.blocks.size >= limit) { this.oldBlocks = this.blocks; this.blocks = new Map(); this.frontBlocks.fill(null); this.flips++; }
      this.blocks.set(key, b);
    }
    const h = (key >>> 2) & (BLOCK_FRONT - 1);
    this.frontKeys[h] = key; this.frontGens[h] = this.flips; this.frontBlocks[h] = b;
    return b;
  }
  /** True on a cold block's first `limit` visits (saturates so hot blocks always compile into this.blocks). */
  tryColdOnce(key, limit = 1) {
    const idx = ((key >>> 2) ^ Math.floor(key / 1048576)) & 0x3ffff;
    const c = this.seenCold[idx];
    if (c >= limit) return false;
    this.seenCold[idx] = c + 1;
    return true;
  }
  /** Returns the 1024-bit executed-instruction bitset for 4 KiB page `page`, tracking `page` as code once. */
  ranBitsForPage(page) {
    if (page === this.lastRanPage) return this.lastRanBits;
    let bits = this.ranPages.get(page);
    if (bits === undefined) {
      bits = new Uint32Array(32);
      this.ranPages.set(page, bits);
      if (!this.pages.has(page)) {
        this.pages.add(page); this.memory.tier?.mark(page);
        if (page >= this.codePages.length) { const grown = new Uint8Array(Math.max(page + 1, 2 * this.codePages.length)); grown.set(this.codePages); this.codePages = grown; }
        this.codePages[page] = 1;
      }
      const pStart = page * PAGE, pEnd = pStart + PAGE;
      if (pStart < this.low) this.low = pStart;
      if (pEnd > this.high) this.high = pEnd;
    }
    this.lastRanPage = page; this.lastRanBits = bits;
    return bits;
  }
  // macho adaptation: straight-line blocks for the run loop (cpu.js run): from `at`, the decoded steps up to and including the first instruction that can
  // branch (B, BL, B.cond, CBZ/CBNZ, TBZ/TBNZ, BR/BLR/RET, exception generation), at most blockMax, never past the 4 KiB page. Every step of a block runs when
  // the block runs (only a branch, a fault or a lab-function call leaves early, and those end blocks or the run), so the steps map still holds only
  // instructions that executed (the tier's executedOnly reads it). Blocks share the steps' generations and are dropped with their page.
  block(cpu, at) {
    const key = at - this.base, h = (key >>> 2) & (BLOCK_FRONT - 1);
    if (this.frontKeys[h] === key && this.frontGens[h] === this.flips && decodeTuning.blockFront) return this.frontBlocks[h];
    let b = this.blocks.get(key);
    if (b === undefined) {
      b = this.oldBlocks?.get(key);
      if (b === undefined && this.sharedHasEntries && this.cleared === 0) {
        const hit = this.shared.get(key);
        if (hit !== undefined && this.memory.matchesPreservedRO?.(key, hit.byteLen, hit.sig)) {
          b = hit.block;
          this.trackRange(key, hit.byteLen);
        }
      }
      if (b === undefined) {
        b = [];
        for (let pc = at, limit = decodeTuning.blockMax; ; pc += 4) {
          const w = this.memory.fetch32(pc);   // read once: the step (when it is decoded now) and the block's end both use it
          b.push(this.get(cpu, pc, w));
          if (endsBlock(w) || b.length >= limit || ((pc + 4 - this.base) & (PAGE - 1)) === 0 || !this.memory.contains(pc + 4, 4)) break;
        }
      }
      const limit = decodeTuning.generation >> 2;
      if (limit > 0 && this.blocks.size >= limit) { this.oldBlocks = this.blocks; this.blocks = new Map(); this.frontBlocks.fill(null); this.flips++; }
      this.blocks.set(key, b);
    }
    this.frontKeys[h] = key; this.frontGens[h] = this.flips; this.frontBlocks[h] = b;
    return b;
  }
  /** The step of the instruction at `at` (decoded now when it is not cached yet). */
  get(cpu, at, word) {
    const key = at - this.base;
    let step = this.steps.get(key);
    if (step === undefined) {
      step = this.old?.get(key);
      if (step === undefined) { if (word === undefined) word = this.memory.fetch32(at); step = (decodeTuning.numRegs ? compileNum(word, at) : null) ?? compile(word, at) ?? ((c) => c.execute(word, at)); this.track(key); }
      const limit = decodeTuning.generation;
      if (limit > 0 && this.steps.size >= limit) { this.dropped += this.old?.size ?? 0; this.old = this.steps; this.steps = new Map(); }
      this.steps.set(key, step);
    }
    return step;
  }
  get size() { return this.steps.size + (this.old?.size ?? 0); }
  /** Exports decoded blocks belonging to preserved immutable __TEXT segments into the cross-run shared decode map (zero cost during run execution). */
  exportToShared() {
    if (!this.shared || this.cleared !== 0) return 0;
    const mem = this.memory;
    if (!mem?.preservedRO || mem.preservedRO.size === 0) return 0;
    let added = 0;
    const flush = (map) => {
      if (!map) return;
      for (const [key, b] of map) {
        if (this.shared.size >= 8192) break;
        if (this.shared.has(key)) continue;
        const byteLen = b.length * 4;
        const sig = mem.findPreservedSig(key, byteLen);
        if (sig !== null) { this.shared.set(key, { sig, block: b, byteLen }); added++; }
      }
    };
    flush(this.blocks);
    flush(this.oldBlocks);
    if (added > 0) this.sharedHasEntries = true;
    return added;
  }
  /** Releases cached interpreted closures/blocks while keeping executed-bitmaps (ranPages) and code-page write guards intact. */
  trim({ aggressive = false } = {}) {
    let dropped = (this.old?.size ?? 0);
    this.old = null;
    this.oldBlocks = null;
    this.frontKeys.fill(-1);
    this.frontBlocks.fill(null);
    this.flips++;
    if (aggressive) {
      dropped += this.steps.size;
      this.steps = new Map();
      this.blocks = new Map();
    }
    this.dropped += dropped;
    return dropped;
  }
  /** Drops cached decoded closures and block arrays while retaining code-page write guards. */
  clear() {
    this.dropped += this.steps.size + (this.old?.size ?? 0);
    this.steps = new Map(); this.old = null;
    this.blocks = new Map(); this.oldBlocks = null;
    this.frontKeys.fill(-1); this.frontBlocks.fill(null); this.flips++; this.epoch++; this.cleared++;
    this.seenCold.fill(0); this.ranPages.clear(); this.lastRanPage = -1; this.lastRanBits = null;
  }
  /** Did the instruction at offset `key` run (the tier's executedOnly)? Its step in either generation, a block starting there, or a 1st-visit cold bit. */
  ran(key) {
    if (this.steps.has(key) || this.old?.has(key) === true || this.blocks.has(key) || this.oldBlocks?.has(key) === true) return true;
    const page = Math.floor(key / PAGE);
    const bits = page === this.lastRanPage ? this.lastRanBits : this.ranPages.get(page);
    if (bits === undefined) return false;
    const wi = (key & (PAGE - 1)) >>> 2;
    return (bits[wi >>> 5] & (1 << (wi & 31))) !== 0;
  }
  /** The page of the instruction at offset `key` holds code (a write to it drops its decoded instructions, and the tier's translations of it). */
  track(key) {
    const page = Math.floor(key / PAGE);
    if (!this.pages.has(page)) {
      this.pages.add(page); this.memory.tier?.mark(page);
      if (page >= this.codePages.length) { const grown = new Uint8Array(Math.max(page + 1, 2 * this.codePages.length)); grown.set(this.codePages); this.codePages = grown; }
      this.codePages[page] = 1;
    }   // the translation tier's code-page map (src/arm64/translate.js): translated stores there leave first
    if (key < this.low) this.low = key; if (key + 4 > this.high) this.high = key + 4;
  }
  /** Tracks every 4 KiB code page covered by [key, key + byteLen) in one pass (used by Arm64Tier.prepare). */
  trackRange(key, byteLen) {
    const p0 = Math.floor(key / PAGE), p1 = Math.floor((key + byteLen - 1) / PAGE);
    let cp = this.codePages;
    for (let page = p0; page <= p1; page++) {
      if (page < cp.length && cp[page] === 1) continue;
      if (!this.pages.has(page)) {
        this.pages.add(page); this.memory.tier?.mark(page);
        if (page >= cp.length) { const grown = new Uint8Array(Math.max(page + 1, 2 * cp.length)); grown.set(cp); cp = this.codePages = grown; }
        cp[page] = 1;
      }
    }
    if (key < this.low) this.low = key;
    if (key + byteLen > this.high) this.high = key + byteLen;
  }
  /** A write of `length` bytes at `address`: drops the cached instructions of the pages it touches. */
  written(address, length) { this.writtenAt(address - this.base, length); }
  /** The same for a write at offset `address` from the process's base (what src/arm64/memory.js has at hand). */
  writtenAt(address, length) {
    if (address >= this.high || address + length <= this.low) return;
    if (length <= 16) { const cp = this.codePages, p0 = Math.floor(address / PAGE), p1 = Math.floor((address + Math.max(length, 1) - 1) / PAGE); if (cp[p0] !== 1 && cp[p1] !== 1) return; }   // a store into pages without code (the usual)
    for (let page = Math.floor(Math.max(address, this.low) / PAGE), last = Math.floor((Math.min(address + Math.max(length, 1), this.high) - 1) / PAGE); page <= last; page++) {   // only the pages that can hold code
      if (!this.pages.has(page)) continue;
      for (let at = page * PAGE, end = at + PAGE; at < end; at += 4) { this.steps.delete(at); this.old?.delete(at); this.blocks.delete(at); this.oldBlocks?.delete(at); }
      this.pages.delete(page); this.codePages[page] = 0; this.ranPages.delete(page); if (this.lastRanPage === page) { this.lastRanPage = -1; this.lastRanBits = null; } this.epoch++; this.memory.tier?.dropPage(page); this.memory.dropPreservedAt?.(page * PAGE, PAGE); this.frontKeys.fill(-1);   // epoch: a block that is running stops after the write (cpu.js run)
    }
  }
}

export const origBlock = DecodeCache.prototype.block;

/** Instructions that can change pc other than to the next one: they end a block. */
export function endsBlock(w) {
  return (w & 0x7c000000) === 0x14000000 || (w & 0xff000010) === 0x54000000 || (w & 0x7e000000) === 0x34000000 || (w & 0x7e000000) === 0x36000000
    || ((w & 0xfe000000) >>> 0) === 0xd6000000 || ((w & 0xff000000) >>> 0) === 0xd4000000;
}

// NZCV of a - b and a + b, as Arm64Cpu.addWithCarry computes them, with fewer BigInt operations; the 32-bit forms in Numbers (operands below 2^32)
const SIGN64 = 1n << 63n;
function subs64(c, a, b) { const r = (a - b) & M64; c.n = r >= SIGN64; c.z = r === 0n; c.c = a >= b; c.v = ((a ^ b) & (a ^ r)) >= SIGN64; return r; }
function adds64(c, a, b) { const s = a + b, r = s & M64; c.n = r >= SIGN64; c.z = r === 0n; c.c = s !== r; c.v = ((a ^ r) & (b ^ r)) >= SIGN64; return r; }
function subs32(c, a, b) { const r = (a - b) >>> 0; c.n = r >= 0x80000000; c.z = r === 0; c.c = a >= b; c.v = (((a ^ b) & (a ^ r)) & 0x80000000) !== 0; return BigInt(r); }
function adds32(c, a, b) { const s = a + b, r = s >>> 0; c.n = r >= 0x80000000; c.z = r === 0; c.c = s > 0xffffffff; c.v = (((a ^ r) & (b ^ r)) & 0x80000000) !== 0; return BigInt(r); }
const low32 = v => Number(BigInt.asUintN(32, v));
export function compile(word, at) {
  // ADD / SUB (immediate) without flags: Xd|SP = Xn|SP +/- imm
  if ((word & 0x1f800000) === 0x11000000 && !bit(word, 29)) {
    const sf = bit(word, 31), rd = word & 31, rn = field(word, 5, 5), imm = BigInt(field(word, 10, 12)) << (bit(word, 22) ? 12n : 0n), mask = sf ? M64 : M32;
    return bit(word, 30) ? (c) => { c.x[rd] = (c.x[rn] - imm) & mask; } : (c) => { c.x[rd] = (c.x[rn] + imm) & mask; };
  }
  // ADDS / SUBS (immediate): CMP / CMN and their flag-setting forms
  if ((word & 0x1f800000) === 0x11000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, rd = word & 31, rn = field(word, 5, 5), imm = BigInt(field(word, 10, 12)) << (bit(word, 22) ? 12n : 0n), sub = bit(word, 30), b = sub ? ~imm : imm;
    if (sf) { const f = sub ? subs64 : adds64; return rd === 31 ? (c) => { f(c, c.x[rn], imm); } : (c) => { c.x[rd] = f(c, c.x[rn], imm); }; }
    const f = sub ? subs32 : adds32, i32 = Number(imm); return rd === 31 ? (c) => { f(c, low32(c.x[rn]), i32); } : (c) => { c.x[rd] = f(c, low32(c.x[rn]), i32); };
  }
  // logical (immediate): AND / ORR / EOR / ANDS
  if ((word & 0x1f800000) === 0x12000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, mask = ones(width), opc = field(word, 29, 2), rd = word & 31, rn = field(word, 5, 5);
    if (!sf && bit(word, 22)) return null;
    const masks = decodeBitMasks(bit(word, 22), field(word, 10, 6), field(word, 16, 6), true, width); if (!masks) return null;
    const imm = masks.wmask, top = BigInt(width - 1);
    return (c) => {
      const a = rn === 31 ? 0n : c.x[rn] & mask, result = opc === 0 || opc === 3 ? a & imm : opc === 1 ? a | imm : a ^ imm;
      if (opc === 3) { c.n = (result >> top) === 1n; c.z = result === 0n; c.c = false; c.v = false; if (rd !== 31) c.x[rd] = result; } else c.x[rd] = result;
    };
  }
  // bitfield (immediate): SBFM / BFM / UBFM (LSL, LSR, ASR, UXTB/UXTH, SXTB/SXTH/SXTW, BFI, BFXIL ...)
  if ((word & 0x1f800000) === 0x13000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, mask = ones(width), opc = field(word, 29, 2), rd = word & 31, rn = field(word, 5, 5), immr = field(word, 16, 6), imms = field(word, 10, 6);
    if (opc === 3) return null;
    const masks = decodeBitMasks(bit(word, 22), imms, immr, false, width); if (!masks) return null;
    const { wmask, tmask } = masks, notW = ~wmask, notT = ~tmask, sign = BigInt(imms);
    return (c) => {
      const src = rn === 31 ? 0n : c.x[rn] & mask, dst = opc === 1 ? (rd === 31 ? 0n : c.x[rd] & mask) : 0n, bot = (dst & notW) | (ror(src, immr, width) & wmask);
      let result;
      if (opc === 0) { const t = ((src >> sign) & 1n) ? mask : 0n; result = ((t & notT) | (bot & tmask)) & mask; }
      else if (opc === 1) result = ((dst & notT) | (bot & tmask)) & mask;
      else result = bot & tmask;
      if (rd !== 31) c.x[rd] = result;
    };
  }
  // logical (shifted register): AND / BIC / ORR / ORN / EOR / EON / ANDS / BICS (TST)
  if ((word & 0x1f000000) === 0x0a000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, mask = ones(width), opc = field(word, 29, 2), invert = bit(word, 21), type = field(word, 22, 2), amount = field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
    if (!sf && amount > 31) return null;
    const plain = type === 0 && amount === 0, top = BigInt(width - 1);
    return (c) => {
      const raw = rm === 31 ? 0n : c.x[rm]; let b = plain ? raw & mask : c.shifted(raw, type, amount, width); if (invert) b = ~b & mask;
      const a = rn === 31 ? 0n : c.x[rn] & mask, result = opc === 0 || opc === 3 ? a & b : opc === 1 ? a | b : a ^ b;
      if (opc === 3) { c.n = (result >> top) === 1n; c.z = result === 0n; c.c = false; c.v = false; }
      if (rd !== 31) c.x[rd] = result;
    };
  }
  // ADD / SUB / ADDS / SUBS (shifted register), CMP / CMN / NEG
  if ((word & 0x1f200000) === 0x0b000000) {
    const sf = bit(word, 31), width = sf ? 64 : 32, sub = bit(word, 30), flags = !!bit(word, 29), type = field(word, 22, 2), amount = field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
    if (type === 3 || (!sf && amount > 31)) return null;
    if (flags && type === 0 && amount === 0) {   // CMP / CMN / SUBS / ADDS of two registers, unshifted: the flag helpers above
      if (sf) { const f = sub ? subs64 : adds64; return (c) => { const r = f(c, rn === 31 ? 0n : c.x[rn], rm === 31 ? 0n : c.x[rm]); if (rd !== 31) c.x[rd] = r; }; }
      const f = sub ? subs32 : adds32; return (c) => { const r = f(c, rn === 31 ? 0 : low32(c.x[rn]), rm === 31 ? 0 : low32(c.x[rm])); if (rd !== 31) c.x[rd] = r; };
    }
    return (c) => {
      const a = rn === 31 ? 0n : c.x[rn], b = c.shifted(rm === 31 ? 0n : c.x[rm], type, amount, width), result = c.addWithCarry(a, sub ? ~b : b, sub, width, flags);
      if (rd !== 31) c.x[rd] = result;
    };
  }
  // CSEL / CSINC / CSINV / CSNEG (CSET, CINC, CNEG ...)
  if ((word & 0x3fe00800) === 0x1a800000) {
    const sf = bit(word, 31), mask = sf ? M64 : M32, opc = (bit(word, 30) << 1) | bit(word, 10), cond = field(word, 12, 4), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
    return (c) => {
      let result;
      if (c.cond(cond)) result = rn === 31 ? 0n : c.x[rn] & mask;
      else { const b = rm === 31 ? 0n : c.x[rm] & mask; result = opc === 0 ? b : opc === 1 ? (b + 1n) & mask : opc === 2 ? ~b & mask : (-b) & mask; }
      if (rd !== 31) c.x[rd] = result;
    };
  }
  // MOVN / MOVZ / MOVK
  if ((word & 0x1f800000) === 0x12800000) {
    const sf = bit(word, 31), opc = field(word, 29, 2), hw = field(word, 21, 2), rd = word & 31;
    if (opc === 1 || (!sf && hw > 1)) return null;
    const imm = BigInt(field(word, 5, 16)) << BigInt(hw * 16), mask = sf ? M64 : M32;
    if (rd === 31) return () => {};   // XZR
    if (opc === 2) return (c) => { c.x[rd] = imm; };
    if (opc === 0) { const value = ~imm & mask; return (c) => { c.x[rd] = value; }; }
    const keep = ~(0xffffn << BigInt(hw * 16)) & mask; return (c) => { c.x[rd] = (c.x[rd] & keep) | imm; };
  }
  // MOV (register): ORR Xd, XZR, Xm with no shift
  if ((word & 0x7fe0ffe0) === 0x2a0003e0) {
    const sf = bit(word, 31), rd = word & 31, rm = field(word, 16, 5); if (rd === 31) return () => {};
    if (rm === 31) return (c) => { c.x[rd] = 0n; };
    return sf ? (c) => { c.x[rd] = c.x[rm]; } : (c) => { c.x[rd] = c.x[rm] & M32; };
  }
  // B / BL
  if ((word & 0x7c000000) === 0x14000000) {
    const target = at + signExtend(word & 0x3ffffff, 26) * 4;
    if (bit(word, 31)) { const link = BigInt(at + 4); return (c) => { c.x[30] = link; c.pc = target; }; }
    return (c) => { c.pc = target; };
  }
  // B.cond
  if ((word & 0xff000010) === 0x54000000) {
    const target = at + signExtend(field(word, 5, 19), 19) * 4, cond = word & 15;
    return (c) => { if (c.cond(cond)) c.pc = target; };
  }
  // CBZ / CBNZ
  if ((word & 0x7e000000) === 0x34000000) {
    const sf = bit(word, 31), rt = word & 31, target = at + signExtend(field(word, 5, 19), 19) * 4, nonzero = !!bit(word, 24);
    if (rt === 31) return nonzero ? () => {} : (c) => { c.pc = target; };
    return sf ? (c) => { if ((c.x[rt] === 0n) !== nonzero) c.pc = target; } : (c) => { if (((c.x[rt] & M32) === 0n) !== nonzero) c.pc = target; };
  }
  // LDR / STR (immediate, unsigned offset) of a general register: byte, half, word, doubleword; loads zero-extend
  if ((word & 0x3f000000) === 0x39000000) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rn = field(word, 5, 5), rt = word & 31, bytes = 1 << size, offset = field(word, 10, 12) * bytes;
    if (opc === 1) return rt === 31 ? (c) => { c.mem.read(tbiAddr(c.x[rn]) + offset, bytes); } : (c) => { c.x[rt] = c.mem.read(tbiAddr(c.x[rn]) + offset, bytes); };
    if (opc === 0) return rt === 31 ? (c) => { c.mem.write(tbiAddr(c.x[rn]) + offset, 0n, bytes); } : (c) => { c.mem.write(tbiAddr(c.x[rn]) + offset, c.x[rt], bytes); };   // TBI (cpu.js)
    // macho adaptation: the signed loads (LDRSB / LDRSH / LDRSW, to 64 bits when opc is 2, to 32 bits when 3); PRFM (size 3, opc 2) and the unallocated forms stay the decoder's
    if (opc === 2 && size < 3 && decodeTuning.extended) { const bits = 8 * bytes; return rt === 31 ? (c) => { c.mem.read(tbiAddr(c.x[rn]) + offset, bytes); } : (c) => { c.x[rt] = BigInt.asUintN(64, BigInt.asIntN(bits, c.mem.read(tbiAddr(c.x[rn]) + offset, bytes))); }; }
    if (opc === 3 && size < 2 && decodeTuning.extended) { const bits = 8 * bytes; return rt === 31 ? (c) => { c.mem.read(tbiAddr(c.x[rn]) + offset, bytes); } : (c) => { c.x[rt] = BigInt.asUintN(32, BigInt.asIntN(bits, c.mem.read(tbiAddr(c.x[rn]) + offset, bytes))); }; }
    return null;
  }
  // ---- macho adaptation: the forms the interpreter profile of SwiftUI apps showed going through the generic decoder (tools/interp-profile.mjs)
  if (!decodeTuning.extended) return null;
  // LDUR / STUR (unscaled 9-bit offset) and LDR / STR with pre- or post-index writeback, of a general register; signed loads as above
  if ((word & 0x3f200000) === 0x38000000 && (word & 0xc00) !== 0x800) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rn = field(word, 5, 5), rt = word & 31, bytes = 1 << size, imm = signExtend(field(word, 12, 9), 9), mode = field(word, 10, 2);
    const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1; if (signed === 0) return null;   // PRFUM and the unallocated forms: the decoder
    const pre = mode === 1 ? 0 : imm, writeback = mode !== 0, immBig = BigInt(imm);
    if (writeback && rt === rn && rn !== 31) return null;   // writeback onto the transfer register: CONSTRAINED UNPREDICTABLE, the decoder's choice
    const load = opc !== 0, bits = 8 * bytes;
    return (c) => {
      const baseBig = c.x[rn], address = tbiAddr(baseBig) + pre;
      if (load) { const v = c.mem.read(address, bytes); if (rt !== 31) c.x[rt] = signed === -1 ? v : signed === 64 ? BigInt.asUintN(64, BigInt.asIntN(bits, v)) : BigInt.asUintN(32, BigInt.asIntN(bits, v)); }
      else c.mem.write(address, rt === 31 ? 0n : c.x[rt], bytes);
      if (writeback) c.x[rn] = (baseBig + immBig) & M64;
    };
  }
  // TBZ / TBNZ
  if ((word & 0x7e000000) === 0x36000000) {
    const b = (bit(word, 31) << 5) | field(word, 19, 5), rt = word & 31, target = at + signExtend(field(word, 5, 14), 14) * 4, nonzero = !!bit(word, 24), mask = 1n << BigInt(b);
    if (rt === 31) return nonzero ? () => {} : (c) => { c.pc = target; };
    return nonzero ? (c) => { if ((c.x[rt] & mask) !== 0n) c.pc = target; } : (c) => { if ((c.x[rt] & mask) === 0n) c.pc = target; };
  }
  // ADR / ADRP: the result is a constant of the instruction's address
  if ((word & 0x1f000000) === 0x10000000) {
    const rd = word & 31, imm = BigInt(signExtend(field(word, 5, 19), 19) * 4 + field(word, 29, 2));
    const value = BigInt.asUintN(64, bit(word, 31) ? (BigInt(at) & ~0xfffn) + (imm << 12n) : BigInt(at) + imm);
    return rd === 31 ? () => {} : (c) => { c.x[rd] = value; };
  }
  // BR / BLR / RET (no pointer authentication): the target is read before BLR writes x30; lastIndirect names the jump in a fault report, as the decoder does
  if (((word & 0xff9ffc1f) >>> 0) === 0xd61f0000 && field(word, 21, 2) !== 3) {
    const opc = field(word, 21, 2), rn = field(word, 5, 5);
    if (opc === 1) { const link = BigInt(at + 4); return (c) => { const target = rn === 31 ? 0 : Number(c.x[rn]); c.lastIndirect = at; c.x[30] = link; c.pc = target; }; }
    return (c) => { c.lastIndirect = at; c.pc = rn === 31 ? 0 : Number(c.x[rn]); };
  }
  // LDR / STR (register offset) of a general register: UXTW / LSL / SXTW / SXTX, scaled when S is set; the address keeps no tag (TBI), as the decoder computes it
  if ((word & 0x3f200c00) === 0x38200800) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rn = field(word, 5, 5), rt = word & 31, rm = field(word, 16, 5), option = field(word, 13, 3), scale = bit(word, 12) ? size : 0, bytes = 1 << size;
    const signed = opc === 2 ? (size < 3 ? 64 : 0) : opc === 3 ? (size < 2 ? 32 : 0) : -1; if (signed === 0 || !(option & 2)) return null;
    const load = opc !== 0, bits = 8 * bytes;
    return (c) => {
      const address = Number(BigInt.asUintN(64, c.x[rn] + c.extended(rm === 31 ? 0n : c.x[rm], option, scale, 64)) & TBI);
      if (load) { const v = c.mem.read(address, bytes); if (rt !== 31) c.x[rt] = signed === -1 ? v : signed === 64 ? BigInt.asUintN(64, BigInt.asIntN(bits, v)) : BigInt.asUintN(32, BigInt.asIntN(bits, v)); }
      else c.mem.write(address, rt === 31 ? 0n : c.x[rt], bytes);
    };
  }
  // CCMP / CCMN (register or immediate): the decoder's arithmetic and flags (cpu.js addWithCarry / setNzcv)
  if (((word & 0x3fe00410) >>> 0) === 0x3a400000) {
    const width = bit(word, 31) ? 64 : 32, isSub = bit(word, 30), imm = bit(word, 11), rm = field(word, 16, 5), rn = field(word, 5, 5), cond = field(word, 12, 4), nzcv = word & 15, bImm = BigInt(rm), carry = isSub ? 1 : 0;
    if (width === 64) { const f = isSub ? subs64 : adds64; return (c) => { if (c.cond(cond)) f(c, c.r(rn), imm ? bImm : c.r(rm)); else c.setNzcv(nzcv); }; }   // the flag helpers above
    const f = isSub ? subs32 : adds32, i32 = rm; return (c) => { if (c.cond(cond)) f(c, low32(c.r(rn)), imm ? i32 : low32(c.r(rm))); else c.setNzcv(nzcv); };
  }
  // LSLV / LSRV / ASRV / RORV
  if (((word & 0x7fe0f000) >>> 0) === 0x1ac02000) {
    const width = bit(word, 31) ? 64 : 32, mask = width === 64 ? M64 : M32, W = BigInt(width), type = field(word, 10, 2), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5);
    return (c) => { c.w(rd, c.shifted(c.r(rn) & mask, type, Number((c.r(rm) & mask) % W), width)); };
  }
  // MADD / MSUB (MUL / MNEG with XZR): the product modulo 2^width depends only on the operands' low bits
  if (((word & 0x7fe00000) >>> 0) === 0x1b000000) {
    const width = bit(word, 31) ? 64 : 32, mask = width === 64 ? M64 : M32, sub = bit(word, 15), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5);
    return sub ? (c) => { c.w(rd, (c.r(ra) - c.r(rn) * c.r(rm)) & mask); } : (c) => { c.w(rd, (c.r(ra) + c.r(rn) * c.r(rm)) & mask); };
  }
  // LDP / STP of 64-bit general registers: post-index (01), signed offset (10), pre-index (11)
  if (((word & 0xfe000000) >>> 0) === 0xa8000000 && field(word, 23, 2) !== 0) {
    const mode = field(word, 23, 2), load = bit(word, 22), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31, offset = signExtend(field(word, 15, 7), 7) * 8;
    const pre = mode === 1 ? 0 : offset, writeback = mode !== 2;
    if (load) return (c) => {
      const baseBig = c.x[rn], address = tbiAddr(baseBig) + pre, a = c.mem.read(address, 8), b = c.mem.read(address + 8, 8);
      if (rt !== 31) c.x[rt] = a; if (rt2 !== 31) c.x[rt2] = b; if (writeback) c.x[rn] = (baseBig + BigInt(offset)) & ((1n << 64n) - 1n);
    };
    return (c) => {
      const baseBig = c.x[rn], address = tbiAddr(baseBig) + pre;
      c.mem.write(address, rt === 31 ? 0n : c.x[rt], 8); c.mem.write(address + 8, rt2 === 31 ? 0n : c.x[rt2], 8); if (writeback) c.x[rn] = (baseBig + BigInt(offset)) & ((1n << 64n) - 1n);
    };
  }
  return null;
}
