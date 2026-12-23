// AArch64 (A64) user-mode interpreter for the app's own arm64-v8a native libraries (src/arm64/, docs/ARM64-NATIVE.md).
//
// It executes the library's machine code instruction by instruction over a flat little-endian memory (src/arm64/memory.js); it never patches or skips code. Hot code
// is also compiled to WebAssembly by the translation tier (src/arm64/translate.js), which does exactly what this interpreter does and hands back to it what it does not
// translate. General registers are BigInt (X0..X30, SP), the 32 vector registers are 16 bytes each, NZCV are booleans. An address at or above HOST_BASE is a host
// entry (a libc or JNI function the lab provides, src/arm64/libc.js, src/arm64/jni.js; code reaches it through the 16-byte stub src/arm64/process.js gives each one): branching there calls the JavaScript body with the AAPCS64 argument
// registers and returns to X30. An encoding this interpreter does not implement stops the run with an Arm64Unsupported error naming the encoding: nothing is
// emulated by approximation.
import { APKError } from './apk-error.js';
import { executeNeon } from './neon.js';
import { fma, fmaf } from './fma.js';
import { halfToNumber, numberToHalf, convertNaN } from './half.js';
const nudgeView = new DataView(new ArrayBuffer(8));
/** the double next to v towards the sign of `toward` (one ulp: it cannot cross a single-precision boundary, only break a tie the way the exact value would) */
const nudge = (v, toward) => { nudgeView.setFloat64(0, v); const b = nudgeView.getBigUint64(0); nudgeView.setBigUint64(0, (toward > 0) === (v > 0) ? b + 1n : b - 1n); return nudgeView.getFloat64(0); };
import { executePrecise } from './fp-precise-exec.js';
import { ALL_FLAGS, FMT, FpState, minmax, fma as fmaBits } from './fp-precise.js';
import { DecodeCache, decodeTuning, endsBlock, origBlock } from './decode-cache.js';
import { execNum } from './decode-num.js';

export const M64 = (1n << 64n) - 1n, M32 = 0xffffffffn;
// Top Byte Ignore (macho adaptation): Darwin arm64 user space runs with TCR_EL1.TBI0 set and, on the PAC hardware every iOS 17/18 device has, TBID0 (TBI for data
// accesses only; xnu osfmk/arm64/proc_reg.h). Every data address drops bits 56-63; instruction fetch and branch targets keep them (a tagged pc faults).
export const TBI = 0x00ffffffffffffffn;
export const PAC_INST_MASK = 0x0000ffffffffffffn;
export const PAC_DATA_MASK = 0xff00ffffffffffffn;
export const PACGA_MUL = 0x9e3779b185ebca87n;
/** A data address as a Number with TBI applied: the cheap path for the usual untagged address (below 2^56), the mask only for a tagged one. */
export function tbiAddr(v) { const a = Number(v); return a < 72057594037927936 ? a : Number(v & TBI); }
export const HOST_BASE = 0x7f0000000000;   // host entries: HOST_BASE + 16 * index (never mapped memory)
export const RETURN_SENTINEL = 0x7effffff0000;
export const BLOCKED = Symbol('arm64-blocked');   // a host function's answer when the calling native thread must wait (src/arm64/threads.js)   // X30 of a call made from JavaScript: reaching it ends Arm64Cpu.call

export class Arm64Unsupported extends APKError {
  constructor(message, details = {}) { super(message, { kind: 'arm64-unsupported', ...details }); }
}

const sx = (value, bits) => BigInt.asIntN(bits, value);
const ux = (value, bits) => BigInt.asUintN(bits, value);
const bit = (word, n) => (word >>> n) & 1;
const field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const signExtendInt = (value, bits) => (value << (32 - bits)) >> (32 - bits);
const hex = n => '0x' + (n >>> 0).toString(16).padStart(8, '0');

// BigInt constants by number: building a BigInt per instruction (a mask, a shift amount) was a large share of the interpreter's time
const ONES = Array.from({ length: 129 }, (_, n) => (1n << BigInt(n)) - 1n), SMALL = Array.from({ length: 129 }, (_, n) => BigInt(n));
function ones(n) { return ONES[n] ?? (1n << BigInt(n)) - 1n; }
function ror(value, shift, width) { const s = shift % width; if (s === 0) return value; return ((value >> SMALL[s]) | (value << SMALL[width - s])) & ONES[width]; }
function replicate(value, esize, width) { let out = 0n; for (let i = 0; i < width; i += esize) out |= value << BigInt(i); return out & ones(width); }
/** DecodeBitMasks (Arm ARM): the wmask and tmask of a logical immediate / bitfield instruction. */
function decodeBitMasks(n, imms, immr, immediate, width) {
  const combined = (n << 6) | (~imms & 0x3f), len = 31 - Math.clz32(combined);
  if (len < 1) return null;
  const levels = (1 << len) - 1;
  if (immediate && (imms & levels) === levels) return null;
  const s = imms & levels, r = immr & levels, diff = (s - r) & levels, esize = 1 << len;
  const welem = ones(s + 1), telem = ones(diff + 1);
  return { wmask: replicate(ror(welem, r, esize), esize, width), tmask: replicate(telem, esize, width) };
}

export { decodeBitMasks, ror, ones };   // also src/arm64/decode-cache.js
export class Arm64Cpu {
  constructor(memory, { host = () => { throw new Error('no host'); }, maxSteps = 2e9, translate = true } = {}) {
    this.mem = memory; this.host = host; this.maxSteps = maxSteps;
    this.x = new BigUint64Array(32);   // x[31] is SP; becomes a direct view of the tier's state slot when attached
    this.xw = new Int32Array(this.x.buffer, this.x.byteOffset, 64);   // the same registers as 32-bit halves (engine/decode-num.js): xw[2n] bits 0-31 of Xn, xw[2n + 1] bits 32-63
    this.vbuf = new Uint8Array(32 * 16); this.vview = new DataView(this.vbuf.buffer);
    this.n = false; this.z = false; this.c = false; this.v = false;
    this.pc = 0; this.tpidr = 0n; this.fpcr = 0n; this.fpsr = 0n; this.fpUnknown = memory?.fpPrecise === true ? 0 : ALL_FLAGS; this.steps = 0; this.exclusive = null; this.tierResume = -1; this.tierHold = 0; this.engineDepth = 0;
    // The runaway guard (runaway()): a device has no instruction budget. Code that can be preempted (a native thread in its slices, a Java thread's native call that parks
    // between quanta: src/arm64/threads.js) is never stopped by an instruction count; a call made synchronously from JavaScript (nested > 0: the main thread's native
    // methods, JNI_OnLoad, a call nested in a JNI callback) cannot be preempted, and when no wall-clock limit watches it (`watched()`, the operation monitor: the main
    // thread's event cap, the operation budget) maxSteps instructions without returning end it, as the only thing that can.
    this.budgetFrom = 0;   // cpu.steps when the outermost synchronous call from JavaScript began
    // the translation tier (src/arm64/translate.js): hot code runs as WebAssembly over this memory; the vector registers then live in the tier's register-file slot
    const tier = translate ? memory?.translationTier?.() : null;
    if (tier) { this.tierWanted = true; this.attachTier(tier); }
  }
  /** A register-file slot of the tier for this CPU; when every slot is taken the CPU runs interpreted and asks again at its next run (a slot frees when a thread ends). */
  attachTier(tier) { const slot = tier.attach(this); if (slot >= 0) { this.tier = tier; this.tierSlot = slot; this.tierWanted = false; this.syncRegisterView(); } }
  /** cpu.xw follows cpu.x: the tier replaces cpu.x when it attaches or detaches the CPU (engine/translate.js attach / detach), and the halves view must be
   *  over the same bytes. Checked when a run starts (no closure runs outside run), so a slot change made between runs is always seen. */
  syncRegisterView() { const x = this.x, xw = this.xw; if (xw.buffer !== x.buffer || xw.byteOffset !== x.byteOffset) this.xw = new Int32Array(x.buffer, x.byteOffset, 64); }
  // ---- registers
  r(n) { return n === 31 ? 0n : this.x[n]; }                  // Xn / XZR
  rsp(n) { return this.x[n]; }                                  // Xn / SP
  w(n, value) { if (n !== 31) this.x[n] = value & M64; }
  wsp(n, value) { this.x[n] = value & M64; }
  r32(n) { return this.r(n) & M32; }
  setWide(n, value, wide) { this.w(n, wide ? value : value & M32); }
  get sp() { return this.x[31]; } set sp(v) { this.x[31] = BigInt(v) & M64; }
  // vector registers: little-endian bytes, Vn[0] is the low element
  vReadBig(n, bytes) { const o = n * 16; return bytes === 8 ? this.vview.getBigUint64(o, true) : bytes === 4 ? BigInt(this.vview.getUint32(o, true)) : bytes === 2 ? BigInt(this.vview.getUint16(o, true)) : bytes === 1 ? BigInt(this.vbuf[o]) : this.vview.getBigUint64(o, true) | (this.vview.getBigUint64(o + 8, true) << 64n); }
  vWriteBig(n, value, bytes) { const o = n * 16; this.vbuf.fill(0, o, o + 16); if (bytes === 16) { this.vview.setBigUint64(o, value & M64, true); this.vview.setBigUint64(o + 8, (value >> 64n) & M64, true); } else if (bytes === 8) this.vview.setBigUint64(o, value & M64, true); else if (bytes === 4) this.vview.setUint32(o, Number(value & M32), true); else if (bytes === 2) this.vview.setUint16(o, Number(value & 0xffffn), true); else this.vbuf[o] = Number(value & 0xffn); }
  getD(n) { return this.vview.getFloat64(n * 16, true); } setD(n, value) { const o = n * 16; this.vbuf.fill(0, o, o + 16); this.vview.setFloat64(o, value, true); }
  getS(n) { return this.vview.getFloat32(n * 16, true); } setS(n, value) { const o = n * 16; this.vbuf.fill(0, o, o + 16); this.vview.setFloat32(o, value, true); }
  // ---- flags
  nzcv() { return (this.n ? 8 : 0) | (this.z ? 4 : 0) | (this.c ? 2 : 0) | (this.v ? 1 : 0); }
  setNzcv(f) { this.n = !!(f & 8); this.z = !!(f & 4); this.c = !!(f & 2); this.v = !!(f & 1); }
  cond(code) {
    let result;
    switch (code >> 1) {
      case 0: result = this.z; break; case 1: result = this.c; break; case 2: result = this.n; break; case 3: result = this.v; break;
      case 4: result = this.c && !this.z; break; case 5: result = this.n === this.v; break; case 6: result = this.n === this.v && !this.z; break; default: result = true;
    }
    return (code & 1) && code !== 15 ? !result : result;
  }
  addWithCarry(a, b, carry, width, setFlags) {
    const mask = ONES[width], ua = a & mask, ub = b & mask, unsigned = ua + ub + (carry ? 1n : 0n), result = unsigned & mask;
    if (setFlags) {   // V: both operands of one sign and the result of the other (the same as comparing the signed sum, without converting to signed)
      const top = SMALL[width - 1]; this.n = (result >> top) === 1n; this.z = result === 0n; this.c = unsigned !== result; this.v = (((ua ^ result) & (ub ^ result)) >> top) !== 0n;
    }
    return result;
  }

  // ---- running
  /** Calls the function at `address` with integer arguments in X0..X7 (and doubles in D0..D7 when `floats` gives them) and returns X0 (and D0/S0 on request). */
  // A CPU whose own run is parked (`parked`: a Java thread's native call preempted at any instruction, or suspended in a lab function it will retry with its argument
  // registers, src/arm64/threads.js) keeps its whole context across a call made on it meanwhile; otherwise the call keeps only what AAPCS64 asks of a callee (the code
  // that called the lab function expects the caller-saved registers to change).
  call(address, args = [], options = {}) {
    const context = this.parked === true ? this.saveContext() : null;
    // macho adaptation: a call made from a lab function leaves the caller's argument and scratch registers (X0-X18, V0-V7) as they were, so the lab function
    // reads its own arguments after calling guest code (a block's copy helper, a callback) exactly as before; the callee's result is the return value
    const args0 = this.x.slice(0, 19), vargs0 = this.vbuf.slice(0, 128);
    const saved = this.beginCall(address, args, options);
    this.nested = (this.nested ?? 0) + 1;   // inside a call made from JavaScript a wait cannot suspend the thread: the waiting host function runs the other threads itself
    let outcome; try { outcome = this.run(RETURN_SENTINEL); } finally { this.nested--; if (context !== null && outcome !== 'done') this.restoreContext(context); }
    if (outcome !== 'done') throw new APKError(`ARM64 interpreter: a native call ended as '${outcome}' (pc 0x${this.pc.toString(16)})`, { kind: 'arm64-threads' });
    const result = this.endCall(saved, options.returns);
    if (context !== null) this.restoreContext(context);
    else { for (let i = 0; i < 19; i++) this.x[i] = args0[i]; this.vbuf.set(vargs0, 0); }
    return result;
  }
  /** The whole register context (general registers, SP, PC, flags, vector registers, FPCR/FPSR, TPIDR); the exclusive monitor is cleared on restore, as an exception return clears it. */
  saveContext() { return { x: this.x.slice(), pc: this.pc, nzcv: this.nzcv(), v: this.vbuf.slice(), fpcr: this.fpcr, fpsr: this.fpsr, fpUnknown: this.fpUnknown, tpidr: this.tpidr }; }
  restoreContext(c) { for (let i = 0; i < 32; i++) this.x[i] = c.x[i]; this.pc = c.pc; this.setNzcv(c.nzcv); this.vbuf.set(c.v); this.fpcr = c.fpcr; this.fpsr = c.fpsr; this.fpUnknown = c.fpUnknown ?? this.fpUnknown; this.tpidr = c.tpidr; this.exclusive = null; }
  /** The first half of call(): the arguments in place, pc at the function and X30 at the sentinel; run(RETURN_SENTINEL) executes it (a thread that can park continues it later), endCall ends it. */
  beginCall(address, args = [], { floats = [] } = {}) {
    if (!((this.nested ?? 0) > 0)) this.budgetFrom = this.steps;   // each outermost native call has the whole budget (a long-lived thread's earlier calls do not use it up)
    const saved = { lr: this.x[30], pc: this.pc, sp: this.sp };   // sp too: stack-passed arguments lower it, and the interrupted caller's frame must be where it left it
    for (let i = 0; i < 8; i++) if (i < args.length) this.x[i] = BigInt.asUintN(64, BigInt(args[i]));
    floats.forEach((value, i) => { if (value.kind === 'float') this.setS(i, value.value); else this.setD(i, value.value ?? value); });
    if (args.length > 8) { const extra = args.slice(8); let sp = Number(this.sp) - 8 * extra.length; sp -= sp % 16; this.sp = sp; extra.forEach((value, i) => this.mem.write64(sp + 8 * i, BigInt.asUintN(64, BigInt(value)))); }
    this.x[30] = BigInt(RETURN_SENTINEL); this.pc = Number(address);
    return saved;
  }
  /** The result of a call that reached the sentinel (X0, or D0/S0 with `returns` 'd'/'s'), and the caller's lr, pc and sp back. */
  endCall(saved, returns = 'x') {
    const result = returns === 'd' ? this.getD(0) : returns === 's' ? this.getS(0) : this.x[0];
    this.x[30] = saved.lr; this.pc = saved.pc; this.sp = saved.sp;
    return result;
  }
  /** Runs until `stopAt` ('done'), or `budget` instructions ('yield'), or a host function that must wait for another thread ('blocked': pc stays on that call to retry it). */
  // With the translation tier, a branch target (and a return from a lab function) is where translated code is entered: tier.enter runs it while it can and returns how
  // many instructions it executed, never more than the budget allows and never past the instruction where the next heartbeat falls (src/arm64/translate.js).
  // macho adaptation: an exception leaving run() (a fault, a trap, a lab function's stop) hands the thread's registers, as they were at the stop and after
  // the translated code wrote them back, to the fault report (memory.onCrash, macho/process.js captureCrash) before any caller's finally changes them
  // macho adaptation: with the time profile on (memory.timeProfile, macho/profile.js), the wall time from here to the return is this thread's guest code (lab
  // functions and translation inside it are timed apart): two clock reads per run(), none per instruction
  // One executor per thread: a CPU whose registers are on a parallel guest Worker (`onWorker`, lab-ui engines/binary/guest-thread-pool.mjs) is never run here at
  // the same time (two executors on one register file run the same code twice: every release done twice), and `engineDepth` tells the pool the CPU is on this
  // JavaScript stack; either case stops by name instead of running on.
  run(stopAt, budget = Infinity) {
    if (this.onWorker) throw new APKError(`ARM64 engine: thread ${this.onWorker.tid}'s registers are on parallel guest Worker ${this.onWorker.worker} and the engine was asked to run the same thread at once (pc 0x${this.pc.toString(16)}); one thread runs on one executor at a time`, { kind: 'arm64-threads', pc: this.pc });
    const mem = this.mem, tp = mem.timeProfile, outer = this.engineDepth === 0; this.engineDepth++;
    if (outer) { this.stepsMark = this.steps; mem.runningCpus.add(this); }   // the steps ledger the guest clock reads (engine/clock.js steps): settled when the outermost run ends
    const depth = tp !== undefined ? tp.enterGuest(this) : -1;
    try {
      return this.runInner(stopAt, budget);
    } catch (error) {
      mem.onCrash?.(error, this);
      throw error;
    } finally {
      if (depth >= 0) tp.leave(depth);
      this.engineDepth--;
      if (outer) { mem.stepsSettled += this.steps - this.stepsMark; mem.runningCpus.delete(this); }
    }
  }
  /** Steps a thread ran outside run() (a slice on a parallel guest Worker, lab-ui guest-thread-pool.mjs): counted on the CPU and in the steps ledger. */
  addSteps(n) { this.steps += n; this.mem.stepsSettled = (this.mem.stepsSettled ?? 0) + n; }
  runInner(stopAt, budget = Infinity) {
    if (this.tierWanted === true && this.tier === undefined && this.exited !== true) { const t = this.mem.translationTier?.(); if (t && t.free.length) this.attachTier(t); }
    this.syncRegisterView();
    const mem = this.mem, cache = mem.decodeCache ??= new DecodeCache(mem), tier = this.tier, blocks = decodeTuning.blocks, dbg = mem.debugger ?? null;
    if (dbg === null && blocks && this.singleStep !== true) return this.runFast(stopAt, budget, mem, cache, tier);
    return this.runDebug(stopAt, budget, mem, cache, tier, blocks, dbg);
  }
  /** Fast execution loop when no debugger is attached and block execution is active: zero breakpoint/pause/singleStep overhead in the hot loop. */
  runFast(stopAt, budget, mem, cache, tier) {
    let left = budget;
    const base = cache.base, frontKeys = cache.frontKeys, frontGens = cache.frontGens, frontBlocks = cache.frontBlocks, frontMask = cache.frontMask, useFront = decodeTuning.blockFront;
    const baseColdLimit = decodeTuning.directCold === true ? 1 : (decodeTuning.directCold | 0);
    // When the Wasm translation tier is active on a real process (>2 MiB window), keep cold blocks on zero-allocation execNum until Wasm translates hot regions (saves ~30 MiB DecodeCache closure heap).
    const directColdLimit = (baseColdLimit > 0 && tier !== undefined && mem.size > 2 * 1048576) ? Math.max(baseColdLimit, 255) : baseColdLimit;
    const useDirectCold = directColdLimit > 0 && decodeTuning.numRegs && !mem.shared && mem.size > 2 * 1048576 && cache.block === origBlock;
    const seenCold = cache.seenCold;
    const hopAt = this.engineDepth === 1 ? this.hopAt : undefined;
    const inputFlag = this.engineDepth === 1 && (this.nested ?? 0) === 0 ? this.inputFlag : undefined;
    while (this.pc !== stopAt) {
      if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) return 'yield';
      if (this.pc >= HOST_BASE) {
        const returnTo = Number(this.x[30]); if (this.host(this, (this.pc - HOST_BASE) / 16) === BLOCKED) return 'blocked'; if (this.exited) return 'exited'; if (this.jumpTo !== undefined) { this.pc = this.jumpTo; this.jumpTo = undefined; } else this.pc = returnTo;
        if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); }
        continue;
      }
      const pc0 = this.pc, key0 = pc0 - base, h0 = (key0 >>> 2) & frontMask;
      let steps = useFront && frontKeys[h0] === key0 && frontGens[h0] === cache.flips ? frontBlocks[h0] : undefined;
      if (steps === undefined) {
        if (useDirectCold && key0 >= 4096 && key0 + 4 <= mem.size && key0 < 0x100000000 && (key0 & 3) === 0) {
          if (cache.blocks.size !== 0 || cache.oldBlocks !== null || cache.sharedHasEntries) steps = cache.lookupBlock(key0);
          if (steps === undefined) {
            const cIdx = ((key0 >>> 2) ^ (key0 >>> 20)) & 0x3ffff, cVal = seenCold[cIdx];
            if (cVal < directColdLimit) {
              seenCold[cIdx] = cVal + 1;
              if (left <= 0) return 'yield';
              const page = key0 >>> 12, pEndRaw = (page + 1) * 4096, pageEndOff = pEndRaw < mem.size ? pEndRaw : mem.size;
              const avail = (pageEndOff - key0) >>> 2, maxLen = decodeTuning.blockMax;
              const n = left < maxLen ? (left < avail ? left : avail) : (maxLen < avail ? maxLen : avail);
              const from = left, epoch = cache.epoch, u32 = mem.u32;
              const bits = page === cache.lastRanPage ? cache.lastRanBits : cache.ranBitsForPage(page);
              const toHb = 0x100000 - (this.steps & 0xfffff);
              let i = 0, early = false;
              if (n < toHb && this.tierResume === -1) {
                for (let at = pc0, off = key0; i < n; i++, at += 4, off += 4) {
                  const w = u32[off >>> 2];
                  bits[(off & 4095) >>> 7] |= 1 << ((off >>> 2) & 31);
                  this.steps++;
                  const nextPc = at + 4;
                  this.pc = nextPc;
                  if (!execNum(this, w, at)) this.execute(w, at);
                  if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
                  if (endsBlock(w) || cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
                }
              } else {
                for (let at = pc0, off = key0; i < n; i++, at += 4, off += 4) {
                  const w = u32[off >>> 2];
                  bits[(off & 4095) >>> 7] |= 1 << ((off >>> 2) & 31);
                  if ((++this.steps & 0xfffff) === 0) {
                    if (this.progress !== undefined) this.progress(this);
                    if (this.steps - this.budgetFrom > this.maxSteps && (this.nested ?? 0) > 0 && this.watched?.() !== true) this.runaway();
                    if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) { this.pc = at; return 'yield'; }
                  }
                  const nextPc = at + 4;
                  this.pc = nextPc;
                  if (!execNum(this, w, at)) this.execute(w, at);
                  if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
                  if (at === this.tierResume) { this.tierResume = -1; if (tier !== undefined && nextPc !== stopAt) { const k = tier.enter(this, stopAt, from - i - 1); if (k > 0) { left = from - i - 1 - k; early = true; break; } } }
                  if (endsBlock(w) || cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
                }
              }
              if (!early) left = from - n;
              continue;
            }
          }
        }
        if (steps === undefined) steps = cache.block(this, pc0);
      }
      const epoch = cache.epoch, len = steps.length, n = left < len ? left : len, from = left;
      if (n <= 0) return 'yield';
      const toHb = 0x100000 - (this.steps & 0xfffff);
      let i = 0, early = false;
      if (n < toHb && this.tierResume === -1) {
        for (let at = pc0; i < n; i++, at += 4) {
          this.steps++;
          const nextPc = at + 4;
          this.pc = nextPc;
          steps[i](this);
          if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
          if (cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
        }
      } else {
        for (let at = pc0; i < n; i++, at += 4) {
          if ((++this.steps & 0xfffff) === 0) {
            if (this.progress !== undefined) this.progress(this);
            if (this.steps - this.budgetFrom > this.maxSteps && (this.nested ?? 0) > 0 && this.watched?.() !== true) this.runaway();
            if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) { this.pc = at; return 'yield'; }
          }
          const nextPc = at + 4;
          this.pc = nextPc;
          steps[i](this);
          if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
          if (at === this.tierResume) { this.tierResume = -1; if (tier !== undefined && nextPc !== stopAt) { const k = tier.enter(this, stopAt, from - i - 1); if (k > 0) { left = from - i - 1 - k; early = true; break; } } }
          if (cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
        }
      }
      if (!early) { left = from - n; if (n < len) return 'yield'; }
    }
    return 'done';
  }
  /** Debug/single-step/non-block execution loop with breakpoint and pause inspection. */
  runDebug(stopAt, budget, mem, cache, tier, blocks, dbg) {
    let left = budget;
    const base = cache.base, frontKeys = cache.frontKeys, frontGens = cache.frontGens, frontBlocks = cache.frontBlocks, frontMask = cache.frontMask, useFront = decodeTuning.blockFront;
    const baseColdLimit = decodeTuning.directCold === true ? 1 : (decodeTuning.directCold | 0);
    const directColdLimit = (baseColdLimit > 0 && tier !== undefined && mem.size > 2 * 1048576) ? Math.max(baseColdLimit, 255) : baseColdLimit;
    const useDirectCold = directColdLimit > 0 && decodeTuning.numRegs && !mem.shared && mem.size > 2 * 1048576 && cache.block === origBlock;
    const seenCold = cache.seenCold;
    // a hop (engine/threads.js slice): the scheduler gives this thread to a parallel guest Worker as soon as its pc is code the Workers run (hopAt(pc), lab-ui
    // guest-thread-pool.mjs takes): the run yields there, before translated code would run it on the engine. Only the outermost run of this CPU: a guest call
    // made by a lab function (a nested run) returns to that function as always.
    const hopAt = this.engineDepth === 1 ? this.hopAt : undefined;
    const inputFlag = this.engineDepth === 1 && (this.nested ?? 0) === 0 ? this.inputFlag : undefined;
    while (this.pc !== stopAt) {
      if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) return 'yield';
      const dbgActive = dbg !== null && (dbg.breakpoints?.size > 0 || dbg.pauseRequested === true || this.singleStep === true);
      if (this.pc >= HOST_BASE) {
        const returnTo = Number(this.x[30]); if (this.host(this, (this.pc - HOST_BASE) / 16) === BLOCKED) return 'blocked'; if (this.exited) return 'exited'; if (this.jumpTo !== undefined) { this.pc = this.jumpTo; this.jumpTo = undefined; } else this.pc = returnTo;   // jumpTo: longjmp's target
        if (this.singleStep === true) { this.singleStep = false; return 'step'; }
        if (!dbgActive && tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); }
        continue;
      }
      if (!dbgActive && blocks) {   // macho adaptation: one lookup per straight-line block (decode-cache.js block), each instruction with the same budget, heartbeat and pc as below
        const pc0 = this.pc, key0 = pc0 - base, h0 = (key0 >>> 2) & frontMask;
        let steps = useFront && frontKeys[h0] === key0 && frontGens[h0] === cache.flips ? frontBlocks[h0] : undefined;
        if (steps === undefined) {
          if (useDirectCold && key0 >= 4096 && key0 + 4 <= mem.size && key0 < 0x100000000 && (key0 & 3) === 0) {
            if (cache.blocks.size !== 0 || cache.oldBlocks !== null || cache.sharedHasEntries) steps = cache.lookupBlock(key0);
            if (steps === undefined) {
              const cIdx = ((key0 >>> 2) ^ (key0 >>> 20)) & 0x3ffff, cVal = seenCold[cIdx];
              if (cVal < directColdLimit) {
                seenCold[cIdx] = cVal + 1;
                if (left <= 0) return 'yield';
                const page = key0 >>> 12, pEndRaw = (page + 1) * 4096, pageEndOff = pEndRaw < mem.size ? pEndRaw : mem.size;
                const avail = (pageEndOff - key0) >>> 2, maxLen = decodeTuning.blockMax;
                const n = left < maxLen ? (left < avail ? left : avail) : (maxLen < avail ? maxLen : avail);
                const from = left, epoch = cache.epoch, u32 = mem.u32;
                const bits = page === cache.lastRanPage ? cache.lastRanBits : cache.ranBitsForPage(page);
              const toHb = 0x100000 - (this.steps & 0xfffff);
              let i = 0, early = false;
              if (n < toHb && this.tierResume === -1) {
                for (let at = pc0, off = key0; i < n; i++, at += 4, off += 4) {
                  const w = u32[off >>> 2];
                  bits[(off & 4095) >>> 7] |= 1 << ((off >>> 2) & 31);
                  this.steps++;
                  const nextPc = at + 4;
                  this.pc = nextPc;
                  if (!execNum(this, w, at)) this.execute(w, at);
                  if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
                  if (endsBlock(w) || cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
                }
              } else {
                for (let at = pc0, off = key0; i < n; i++, at += 4, off += 4) {
                  const w = u32[off >>> 2];
                  bits[(off & 4095) >>> 7] |= 1 << ((off >>> 2) & 31);
                  if ((++this.steps & 0xfffff) === 0) {
                    if (this.progress !== undefined) this.progress(this);
                    if (this.steps - this.budgetFrom > this.maxSteps && (this.nested ?? 0) > 0 && this.watched?.() !== true) this.runaway();
                    if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) { this.pc = at; return 'yield'; }
                  }
                  const nextPc = at + 4;
                  this.pc = nextPc;
                  if (!execNum(this, w, at)) this.execute(w, at);
                  if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
                  if (at === this.tierResume) { this.tierResume = -1; if (tier !== undefined && nextPc !== stopAt) { const k = tier.enter(this, stopAt, from - i - 1); if (k > 0) { left = from - i - 1 - k; early = true; break; } } }
                  if (endsBlock(w) || cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
                }
              }
              if (!early) left = from - n;
              continue;
              }
            }
          }
          if (steps === undefined) steps = cache.block(this, pc0);
        }
        const epoch = cache.epoch, len = steps.length, n = left < len ? left : len, from = left;   // the budget checked once per block
        if (n <= 0) return 'yield';
        const toHb = 0x100000 - (this.steps & 0xfffff);
        let i = 0, early = false;   // the budget left is computed only when the block is left (early, or at its end)
        if (n < toHb && this.tierResume === -1) {
          for (let at = pc0; i < n; i++, at += 4) {
            this.steps++;
            const nextPc = at + 4;
            this.pc = nextPc;
            steps[i](this);
            if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
            if (cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }
          }
        } else {
          for (let at = pc0; i < n; i++, at += 4) {
            if ((++this.steps & 0xfffff) === 0) {
              if (this.progress !== undefined) this.progress(this);
              if (this.steps - this.budgetFrom > this.maxSteps && (this.nested ?? 0) > 0 && this.watched?.() !== true) this.runaway();
              if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) { this.pc = at; return 'yield'; }
            }
            const nextPc = at + 4;
            this.pc = nextPc;
            steps[i](this);
            if (this.pc !== nextPc) { left = from - i - 1; early = true; if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; } if (tier !== undefined && this.pc < HOST_BASE && this.pc !== stopAt) { if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); } break; }
            if (at === this.tierResume) { this.tierResume = -1; if (tier !== undefined && nextPc !== stopAt) { const k = tier.enter(this, stopAt, from - i - 1); if (k > 0) { left = from - i - 1 - k; early = true; break; } } }   // after an instruction the tier refused (translate.js resume)
            if (cache.epoch !== epoch || nextPc === stopAt) { left = from - i - 1; early = true; break; }   // the block's page was written (its code may have changed), or the caller's stop address
          }
        }
        if (!early) { left = from - n; if (n < len) return 'yield'; }   // the budget ran out inside the block: the same instruction yields as with a check per instruction
        continue;
      }
      if (dbgActive) {
        if (dbg.pauseRequested === true) { dbg.pauseRequested = false; return 'pause'; }
        if (dbg.breakpoints?.has(this.pc)) {
          if (this.skipBreakpointAt === this.pc) this.skipBreakpointAt = -1;
          else return 'breakpoint';
        }
      }
      if (--left < 0) return 'yield';
      if ((++this.steps & 0xfffff) === 0) {   // every 2^20 instructions: the progress report (the Worker's heartbeat names the native code while it runs; the monitor's limits), the runaway guard
        if (this.progress !== undefined) this.progress(this);
        if (this.steps - this.budgetFrom > this.maxSteps && (this.nested ?? 0) > 0 && this.watched?.() !== true) this.runaway();
        if (inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0) { this.pc = at; return 'yield'; }
      }
      const at = this.pc, step = cache.get(this, at);   // decoded once per address (src/arm64/decode-cache.js)
      this.pc += 4;
      step(this);
      if (this.svcBlocked) { this.svcBlocked = false; return 'blocked'; }
      if (this.singleStep === true) { this.singleStep = false; return 'step'; }
      if (!dbgActive && tier !== undefined && (this.pc !== at + 4 || at === this.tierResume) && this.pc < HOST_BASE && this.pc !== stopAt) { if (at === this.tierResume) this.tierResume = -1; if (hopAt !== undefined && hopAt(this.pc)) return 'yield'; left -= tier.enter(this, stopAt, left); }
    }
    return 'done';
  }
  /** The runaway guard: a synchronous native call ran maxSteps instructions without returning, nothing can preempt it and no wall-clock limit watches it. */
  runaway() {
    const steps = this.steps - this.budgetFrom, who = this.threadLabel?.();
    throw new APKError(`ARM64 interpreter: runaway guard: a native call made synchronously from Java${who ? ` (${who})` : ''} ran ${steps} instructions without returning (instruction budget ${this.maxSteps}), at pc 0x${this.pc.toString(16)} (${this.where(this.pc)}); `
      + 'a synchronous call cannot be preempted and no wall-clock limit of the operation monitor watches this run (no operation budget, not inside a main-thread event), so this count is what ends it', { kind: 'arm64-budget', pc: this.pc, steps, thread: who ?? null });
  }
  /** `address` as library+offset when the process can name it (Arm64Cpu.describe is set by src/arm64/process.js). */
  where(address) { return this.describe?.(address) ?? `0x${address.toString(16)}`; }
  unsupported(word, at, what) { const from = this.lastIndirect; throw new Arm64Unsupported(`ARM64 interpreter: ${what} (instruction ${hex(word)} at ${this.where(at)}) is not implemented${from !== undefined ? `; the last indirect branch was at ${this.where(from)} (x30 ${this.where(Number(this.x[30]))})` : ''}`, { word, pc: at, lastIndirect: from }); }

  execute(word, at) {
    const op0 = field(word, 25, 4);
    if ((op0 & 0b1110) === 0b1000) return this.dataImmediate(word, at);
    if ((op0 & 0b1110) === 0b1010) return this.branchSystem(word, at);
    if ((op0 & 0b0101) === 0b0100) return this.loadStore(word, at);
    if ((op0 & 0b0111) === 0b0101) return this.dataRegister(word, at);
    if ((op0 & 0b0111) === 0b0111) return this.simdFp(word, at);
    return this.unsupported(word, at, 'an unallocated or reserved encoding');
  }

  // ---- data processing, immediate
  dataImmediate(word, at) {
    const op = field(word, 23, 3), sf = bit(word, 31), width = sf ? 64 : 32, rd = word & 31, rn = field(word, 5, 5);
    switch (op) {
      case 0b000: case 0b001: {   // ADR / ADRP
        const immlo = field(word, 29, 2), immhi = signExtendInt(field(word, 5, 19), 19), imm = BigInt((immhi * 4) + immlo);
        if (bit(word, 31)) this.w(rd, (BigInt(at) & ~0xfffn) + (imm << 12n)); else this.w(rd, BigInt(at) + imm);
        return;
      }
      case 0b010: {   // ADD/SUB immediate
        const isSub = bit(word, 30), setFlags = bit(word, 29), shift = bit(word, 22), imm = BigInt(field(word, 10, 12)) << (shift ? 12n : 0n);
        const a = this.rsp(rn), b = isSub ? ~imm : imm, result = this.addWithCarry(a, b, isSub ? 1 : 0, width, setFlags);
        if (setFlags) this.w(rd, result); else this.wsp(rd, result);
        return;
      }
      case 0b100: {   // logical immediate
        const opc = field(word, 29, 2), masks = decodeBitMasks(bit(word, 22), field(word, 10, 6), field(word, 16, 6), true, width);
        if (!masks || (!sf && bit(word, 22))) return this.unsupported(word, at, 'a reserved logical immediate');
        const a = this.r(rn) & ones(width), imm = masks.wmask;
        let result = opc === 0 || opc === 3 ? a & imm : opc === 1 ? a | imm : a ^ imm;
        if (opc === 3) { this.n = (result >> BigInt(width - 1)) === 1n; this.z = result === 0n; this.c = false; this.v = false; this.w(rd, result); }
        else this.wsp(rd, result);
        return;
      }
      case 0b101: {   // move wide
        const opc = field(word, 29, 2), hw = field(word, 21, 2), imm = BigInt(field(word, 5, 16)) << BigInt(hw * 16);
        if (opc === 0) this.w(rd, ~imm & ones(width));
        else if (opc === 2) this.w(rd, imm);
        else if (opc === 3) { const mask = 0xffffn << BigInt(hw * 16); this.w(rd, ((this.r(rd) & ~mask) | imm) & ones(width)); }
        else return this.unsupported(word, at, 'a reserved move-wide encoding');
        return;
      }
      case 0b110: {   // bitfield: SBFM / BFM / UBFM
        const opc = field(word, 29, 2), immr = field(word, 16, 6), imms = field(word, 10, 6), masks = decodeBitMasks(bit(word, 22), imms, immr, false, width);
        if (!masks) return this.unsupported(word, at, 'a reserved bitfield encoding');
        const src = this.r(rn) & ones(width), dst = opc === 1 ? this.r(rd) & ones(width) : 0n, rotated = ror(src, immr, width);
        let bot = (dst & ~masks.wmask) | (rotated & masks.wmask);
        if (opc === 0) { const top = ((src >> BigInt(imms)) & 1n) ? ones(width) : 0n; this.w(rd, ((top & ~masks.tmask) | (bot & masks.tmask)) & ones(width)); }
        else if (opc === 1) this.w(rd, ((dst & ~masks.tmask) | (bot & masks.tmask)) & ones(width));
        else if (opc === 2) this.w(rd, bot & masks.tmask);
        else return this.unsupported(word, at, 'a reserved bitfield opc');
        return;
      }
      case 0b111: {   // EXTR
        const rm = field(word, 16, 5), lsb = field(word, 10, 6), hi = this.r(rn) & ones(width), lo = this.r(rm) & ones(width);
        const concat = (hi << BigInt(width)) | lo; this.w(rd, (concat >> BigInt(lsb)) & ones(width));
        return;
      }
      default: return this.unsupported(word, at, 'an add/sub-with-tags immediate');
    }
  }

  // ---- branches, exception generation, system
  branchSystem(word, at) {
    const op0 = field(word, 29, 3);
    if ((op0 & 3) === 0 && field(word, 26, 3) === 0b101) {   // B / BL
      const offset = signExtendInt(word & 0x3ffffff, 26) * 4;
      if (bit(word, 31)) this.x[30] = BigInt(at + 4);
      this.pc = at + offset; return;
    }
    if (op0 === 0b010 && !bit(word, 25)) {   // B.cond
      const offset = signExtendInt(field(word, 5, 19), 19) * 4; if (this.cond(word & 15)) this.pc = at + offset; return;
    }
    if ((op0 & 3) === 1 && !bit(word, 25)) {   // CBZ / CBNZ
      const sf = bit(word, 31), rt = word & 31, value = sf ? this.r(rt) : this.r32(rt), offset = signExtendInt(field(word, 5, 19), 19) * 4;
      if ((value === 0n) !== !!bit(word, 24)) this.pc = at + offset; return;
    }
    if ((op0 & 3) === 1 && bit(word, 25)) {   // TBZ / TBNZ
      const b = (bit(word, 31) << 5) | field(word, 19, 5), rt = word & 31, offset = signExtendInt(field(word, 5, 14), 14) * 4;
      if ((((this.r(rt) >> BigInt(b)) & 1n) === 1n) === !!bit(word, 24)) this.pc = at + offset; return;
    }
    if (op0 === 0b110 && field(word, 25, 4) === 0b1011) {   // unconditional branch (register): BR / BLR / RET and ARMv8.3 PAC forms
      const opc = field(word, 21, 4), op2 = field(word, 16, 5), op3 = field(word, 10, 6), rn = field(word, 5, 5), rm = word & 31;
      if (op2 !== 31) return this.unsupported(word, at, 'a branch-register encoding');
      if (op3 === 0) {
        if (rm !== 0) return this.unsupported(word, at, 'a branch-register encoding');
        const target = Number(this.r(rn)); this.lastIndirect = at;   // where the last BR / BLR / RET was: names the jump in a fault report
        if (opc === 0) { this.pc = target; return; }                              // BR
        if (opc === 1) { this.x[30] = BigInt(at + 4); this.pc = target; return; } // BLR
        if (opc === 2) { this.pc = target; return; }                              // RET
        return this.unsupported(word, at, 'ERET/DRPS');
      }
      if (op3 === 2 || op3 === 3) {   // ARMv8.3 pointer-authenticated branches (BRAA/B/Z, BLRAA/B/Z, RETAA/B): strip PAC bits to canonical address
        if ((opc === 0 && rm === 31) || opc === 8) { this.lastIndirect = at; this.pc = Number(this.r(rn) & PAC_INST_MASK); return; }                             // BRAAZ / BRABZ / BRAA / BRAB
        if ((opc === 1 && rm === 31) || opc === 9) { const target = Number(this.r(rn) & PAC_INST_MASK); this.lastIndirect = at; this.x[30] = BigInt(at + 4); this.pc = target; return; }   // BLRAAZ / BLRABZ / BLRAA / BLRAB
        if (opc === 2 && rn === 31 && rm === 31) { this.lastIndirect = at; this.pc = Number(this.x[30] & PAC_INST_MASK); return; }                               // RETAA / RETAB
      }
      return this.unsupported(word, at, 'a pointer-authenticated branch');
    }
    if (op0 === 0b110 && field(word, 24, 2) === 0b00) {   // exception generation
      const opc = field(word, 21, 3), ll = word & 3;
      if (opc === 0 && ll === 1) { if (this.host(this, 'svc') === BLOCKED) { this.pc = at; this.svcBlocked = true; } return; }   // a waiting system call is retried
      if (opc === 1 && ll === 0) {   // the trap's place by image and symbol; the frame registers as they were, for the fault report (macho/provenance.js)
        const imm = field(word, 5, 16);
        throw new APKError(`ARM64 native code executed BRK #${imm} at ${this.where(at)} (an abort or a trap in the library${imm === 1 ? '; BRK #1 is the trap compiled code emits for a Swift fatal error, a failed precondition or an arithmetic overflow, and for __builtin_trap' : ''})`, { kind: 'arm64-brk', pc: at, imm, fp: Number(this.x[29]), lr: Number(this.x[30]) });
      }
      return this.unsupported(word, at, 'an exception-generation instruction');
    }
    if (op0 === 0b110 && field(word, 22, 4) === 0b0100) return this.system(word, at);
    return this.unsupported(word, at, 'a branch/system encoding');
  }
  system(word, at) {
    const l = bit(word, 21), op0 = field(word, 19, 2), op1 = field(word, 16, 3), crn = field(word, 12, 4), crm = field(word, 8, 4), op2 = field(word, 5, 3), rt = word & 31;
    if (op0 === 0 && crn === 2 && l === 0 && rt === 31) {   // hints: NOP, YIELD, WFE, WFI, SEV, BTI, and hint-space PAC/AUT/XPACLRI
      if (op1 === 3) {
        if (crm === 0 && op2 === 7) this.x[30] &= PAC_INST_MASK;                         // XPACLRI
        else if (crm === 1 && (op2 === 4 || op2 === 6)) this.x[17] &= PAC_INST_MASK;     // AUTIA1716 / AUTIB1716
        else if (crm === 3 && (op2 & 4) !== 0) this.x[30] &= PAC_INST_MASK;              // AUTIAZ / AUTIASP / AUTIBZ / AUTIBSP
      }
      return;
    }
    if (op0 === 0 && crn === 3 && l === 0) { if (op2 === 2) this.exclusive = null; else if ((op2 === 4 || op2 === 5) && this.mem.shared === true) this.mem.fence(); return; }   // barriers: DSB, DMB, ISB, SB (one thread of memory at a time, unless the memory is shared with parallel guest Workers: DSB / DMB order this thread's accesses against theirs); CLREX clears the exclusive monitor
    if (op0 === 0 && crn === 4 && l === 0) return this.unsupported(word, at, 'an MSR (immediate) to PSTATE');
    if (op0 >= 2) {   // MRS / MSR (register)
      const key = `${op0}.${op1}.${crn}.${crm}.${op2}`;
      if (key === '3.3.13.0.2') { if (l) this.w(rt, this.tpidr); else this.tpidr = this.r(rt); return; }   // TPIDR_EL0
      if (key === '3.3.13.0.3' && l) { this.w(rt, this.tpidrro ?? this.tpidr); return; }   // TPIDRRO_EL0 (macho adaptation: Darwin's thread pointer, the TSD block; read-only from EL0)
      if (key === '3.3.4.2.0') { if (l) this.w(rt, BigInt(this.nzcv()) << 28n); else this.setNzcv(Number((this.r(rt) >> 28n) & 15n)); return; }   // NZCV
      // FPCR / FPSR: a write of the flags, or of FPCR's rounding mode, flush-to-zero or default-NaN bits, arms the precise floating-point mode (engine/fp-precise.js);
      // a read of flags the lab did not count (before that) stops by name
      if (key === '3.3.4.4.0') { if (l) this.w(rt, this.fpcr); else { this.fpcr = this.r(rt) & 0xffffffffn; if (this.fpcr & 0x3c00000n) this.armFpPrecise('MSR FPCR', at); } return; }      // FPCR
      if (key === '3.3.4.4.1') { if (l) { this.fpFlagsKnown(ALL_FLAGS, 'MRS FPSR', at); this.w(rt, this.fpsr); } else { this.fpsr = this.r(rt) & 0xffffffffn; this.fpUnknown = 0; this.armFpPrecise('MSR FPSR', at); } return; }      // FPSR
      if (key === '3.3.14.0.2' && l) { this.w(rt, BigInt(Math.floor((this.clockMs?.() ?? performance.now()) * (this.cntfrq ?? 24000000) / 1000)) & M64); return; }   // CNTVCT_EL0 at the device's counter frequency (libsystem/device.js timebaseHz), from the process's clock
      if (key === '3.3.14.0.0' && l) { this.w(rt, BigInt(this.cntfrq ?? 24000000)); return; }                                           // CNTFRQ_EL0
      if (key === '3.3.0.0.7' && l) { this.w(rt, 0x0004n << 16n | 4n); return; }                                  // DCZID_EL0: DC ZVA permitted, 64-byte blocks
      if (key === '3.3.0.0.1' && l) { this.w(rt, 0x8444c004n); return; }                                         // CTR_EL0: 64-byte lines
      if (op0 === 3 && op1 === 0 && crn === 0 && l) { this.w(rt, 0n); return; }                                   // ID_* registers read from EL0 (as the kernel emulates them: no optional features)
      return this.unsupported(word, at, `system register ${key}`);
    }
    if (op0 === 1 && crn === 7 && l === 0) {   // DC / IC: ZVA zeroes a block; cache maintenance has no effect on this memory
      if (op1 === 3 && crm === 4 && op2 === 1) { const addr = Number(this.r(rt) & TBI & ~63n); this.mem.fill(addr, 0, 64); }
      return;
    }
    return this.unsupported(word, at, 'a system instruction');
  }

  // ---- data processing, register
  shifted(value, type, amount, width) {
    const mask = ONES[width], v = value & mask, s = SMALL[amount];
    switch (type) { case 0: return (v << s) & mask; case 1: return v >> s; case 2: return ux(sx(v, width) >> s, width); default: return ror(v, amount, width); }
  }
  extended(value, option, shift, width) {
    const len = [8, 16, 32, 64][option & 3], signed = option & 4;
    let v = ux(value, len); if (signed) v = ux(sx(v, len), 64);
    return (v << SMALL[shift]) & ONES[width];
  }
  dataRegister(word, at) {
    const sf = bit(word, 31), width = sf ? 64 : 32, rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), op1 = bit(word, 28), op2 = field(word, 21, 4);
    if (!op1 && !(op2 & 8)) {   // logical (shifted register)
      const opc = field(word, 29, 2), n = bit(word, 21), type = field(word, 22, 2), amount = field(word, 10, 6);
      if (!sf && amount > 31) return this.unsupported(word, at, 'a 32-bit shift amount above 31');
      let b = this.shifted(this.r(rm), type, amount, width); if (n) b = ~b & ones(width);
      const a = this.r(rn) & ones(width), result = opc === 0 || opc === 3 ? a & b : opc === 1 ? a | b : a ^ b;
      if (opc === 3) { this.n = (result >> BigInt(width - 1)) === 1n; this.z = result === 0n; this.c = false; this.v = false; }
      this.w(rd, result); return;
    }
    if (!op1 && (op2 & 8)) {   // add/sub shifted or extended register
      const isSub = bit(word, 30), setFlags = bit(word, 29);
      let a, b;
      if (!bit(word, 21)) { a = this.r(rn); b = this.shifted(this.r(rm), field(word, 22, 2), field(word, 10, 6), width); }
      else { a = this.rsp(rn); b = this.extended(this.r(rm), field(word, 13, 3), field(word, 10, 3), width); }
      const result = this.addWithCarry(a, isSub ? ~b : b, isSub ? 1 : 0, width, setFlags);
      if (bit(word, 21) && !setFlags) this.wsp(rd, result); else this.w(rd, result);
      return;
    }
    const op = field(word, 21, 4);
    if (op === 0b0000) {   // ADC / ADCS / SBC / SBCS
      const isSub = bit(word, 30), setFlags = bit(word, 29), b = this.r(rm);
      this.w(rd, this.addWithCarry(this.r(rn), isSub ? ~b : b, this.c ? 1 : 0, width, setFlags)); return;
    }
    if (op === 0b0010) {   // conditional compare (register / immediate)
      const isSub = bit(word, 30), imm = bit(word, 11), b = imm ? BigInt(rm) : this.r(rm);
      if (this.cond(field(word, 12, 4))) this.addWithCarry(this.r(rn), isSub ? ~b : b, isSub ? 1 : 0, width, true); else this.setNzcv(word & 15);
      return;
    }
    if (op === 0b0100) {   // CSEL / CSINC / CSINV / CSNEG
      const opc = (bit(word, 30) << 1) | bit(word, 10);
      if (this.cond(field(word, 12, 4))) { this.w(rd, this.r(rn) & ones(width)); return; }
      let b = this.r(rm) & ones(width);
      if (opc === 1) b = (b + 1n) & ones(width); else if (opc === 2) b = ~b & ones(width); else if (opc === 3) b = (-b) & ones(width);
      this.w(rd, b); return;
    }
    if (op === 0b0110) {
      if (bit(word, 30)) {   // data processing (1 source)
        const opcode = field(word, 10, 6), opcode2 = field(word, 16, 5);
        if (opcode2 === 1 && sf && !bit(word, 29)) {   // ARMv8.3 PAC / AUT / XPAC (1-source)
          if (opcode <= 3) return;                                                       // PACIA / PACIB / PACDA / PACDB (canonical)
          if (opcode === 4 || opcode === 5) { this.w(rd, this.r(rd) & PAC_INST_MASK); return; }   // AUTIA / AUTIB
          if (opcode === 6 || opcode === 7) { this.w(rd, this.r(rd) & PAC_DATA_MASK); return; }   // AUTDA / AUTDB
          if (rn === 31) {
            if (opcode <= 11) return;                                                    // PACIZA / PACIZB / PACDZA / PACDZB
            if (opcode === 12 || opcode === 13 || opcode === 16) { this.w(rd, this.r(rd) & PAC_INST_MASK); return; }   // AUTIZA / AUTIZB / XPACI
            if (opcode === 14 || opcode === 15 || opcode === 17) { this.w(rd, this.r(rd) & PAC_DATA_MASK); return; }   // AUTDZA / AUTDZB / XPACD
          }
          return this.unsupported(word, at, 'a pointer-authentication instruction');
        }
        const v = this.r(rn) & ones(width);
        if (opcode2 !== 0) return this.unsupported(word, at, 'a pointer-authentication instruction');
        let result;
        if (opcode === 0) { result = 0n; for (let i = 0; i < width; i++) if ((v >> BigInt(i)) & 1n) result |= 1n << BigInt(width - 1 - i); }          // RBIT
        else if (opcode === 1) result = this.reverseBytes(v, width, 16);                                                                                   // REV16
        else if (opcode === 2) result = width === 64 ? this.reverseBytes(v, 64, 32) : this.reverseBytes(v, 32, 32);                                       // REV32 / REV (32)
        else if (opcode === 3) result = this.reverseBytes(v, 64, 64);                                                                                       // REV (64)
        else if (opcode === 4) { let c = 0; for (let i = width - 1; i >= 0 && !((v >> BigInt(i)) & 1n); i--) c++; result = BigInt(c); }                 // CLZ
        else if (opcode === 5) { const top = (v >> BigInt(width - 1)) & 1n; let c = 0; for (let i = width - 2; i >= 0 && ((v >> BigInt(i)) & 1n) === top; i--) c++; result = BigInt(c); }   // CLS
        else return this.unsupported(word, at, 'a data-processing (1 source) opcode');
        this.w(rd, result); return;
      }
      const opcode = field(word, 10, 6), a = this.r(rn) & ones(width), b = this.r(rm) & ones(width);   // data processing (2 source)
      if (opcode === 2 || opcode === 3) {   // UDIV / SDIV (division by zero is 0)
        if (b === 0n) { this.w(rd, 0n); return; }
        if (opcode === 2) { this.w(rd, a / b); return; }
        const q = sx(a, width) / sx(b, width); this.w(rd, ux(q, width)); return;
      }
      if (opcode >= 8 && opcode <= 11) { const amount = Number(b % BigInt(width)); this.w(rd, this.shifted(a, opcode - 8, amount, width)); return; }   // LSLV / LSRV / ASRV / RORV
      if (opcode === 12 && sf && !bit(word, 29)) {   // PACGA Xd, Xn, Xm|SP: deterministic 32-bit auth tag in bits [63:32]
        const mod = this.rsp(rm);
        this.w(rd, (((a ^ mod) * PACGA_MUL) & 0xffffffff00000000n));
        return;
      }
      return this.unsupported(word, at, 'a data-processing (2 source) opcode (CRC32 / PAC)');
    }
    if (op1 && (op2 & 8)) {   // data processing (3 source)
      const op31 = field(word, 21, 3), o0 = bit(word, 15), ra = field(word, 10, 5);
      if (op31 === 0) { const p = (this.r(rn) * this.r(rm)) & ones(width), acc = this.r(ra) & ones(width); this.w(rd, (o0 ? acc - p : acc + p) & ones(width)); return; }   // MADD / MSUB
      if (op31 === 1 || op31 === 5) { const signed = op31 === 1, p = signed ? sx(this.r(rn), 32) * sx(this.r(rm), 32) : ux(this.r(rn), 32) * ux(this.r(rm), 32); this.w(rd, ux(o0 ? this.r(ra) - p : this.r(ra) + p, 64)); return; }   // SMADDL/SMSUBL/UMADDL/UMSUBL
      if (op31 === 2) { this.w(rd, ux((sx(this.r(rn), 64) * sx(this.r(rm), 64)) >> 64n, 64)); return; }   // SMULH
      if (op31 === 6) { this.w(rd, ((this.r(rn) * this.r(rm)) >> 64n) & M64); return; }                  // UMULH
      return this.unsupported(word, at, 'a data-processing (3 source) opcode');
    }
    return this.unsupported(word, at, 'a data-processing (register) encoding');
  }
  reverseBytes(v, width, container) {
    let out = 0n;
    for (let c = 0; c < width; c += container) { const chunk = (v >> BigInt(c)) & ones(container); let r = 0n; for (let i = 0; i < container; i += 8) r |= ((chunk >> BigInt(i)) & 0xffn) << BigInt(container - 8 - i); out |= r << BigInt(c); }
    return out;
  }

  // ---- loads and stores
  loadStore(word, at) {
    const cls = field(word, 27, 3), v = bit(word, 26);   // bits [29:27]
    if (cls === 0b001 && !v) return this.exclusiveOrdered(word, at);                 // load/store exclusive, ordered, compare-and-swap
    if (cls === 0b011 && !bit(word, 24)) return this.literal(word, at);              // load register (literal)
    if (cls === 0b101) return this.pair(word, at);                                   // load/store pair
    if (cls === 0b111) return this.single(word, at);                                 // load/store register (all other forms)
    if (cls === 0b001 && v) { if (executeNeon(this, word, at)) return; return this.unsupported(word, at, 'an Advanced SIMD structure load/store form'); }   // LD1-4 / ST1-4 / LD1R, src/arm64/neon.js
    if (cls === 0b011 && !v && bit(word, 24) && !bit(word, 21) && field(word, 10, 2) === 0) return this.rcpcUnscaled(word, at);   // LDAPUR / STLUR (FEAT_LRCPC2)
    return this.unsupported(word, at, 'a load/store encoding (memory tagging)');
  }
  /** LDAPUR, LDAPURS* and STLUR (FEAT_LRCPC2, unscaled signed 9-bit offset): the LDUR/STUR forms with acquire / release order. The lab's guest threads run
   *  one at a time on one thread of memory, so every access is already seen in program order and the ordering adds nothing to do (as DMB). */
  rcpcUnscaled(word, at) {
    const size = field(word, 30, 2), opc = field(word, 22, 2), rt = word & 31, bytes = 1 << size;
    const address = tbiAddr(this.rsp(field(word, 5, 5))) + signExtendInt(field(word, 12, 9), 9);
    if (opc === 0) this.mem.write(address, this.r(rt), bytes);                               // STLURB / STLURH / STLUR (W, X)
    else if (opc === 1) this.w(rt, this.mem.read(address, bytes));                           // LDAPURB / LDAPURH / LDAPUR (W, X): zero-extended
    else if (opc === 2 && size < 3) this.w(rt, this.load(address, bytes, true, 64));         // LDAPURSB / LDAPURSH / LDAPURSW to X
    else if (opc === 3 && size < 2) this.w(rt, this.load(address, bytes, true, 32));         // LDAPURSB / LDAPURSH to W
    else return this.unsupported(word, at, 'a reserved LDAPUR/STLUR form');
  }
  load(address, bytes, signed, destWidth) {
    const value = this.mem.read(address, bytes);
    return signed ? ux(sx(value, bytes * 8), destWidth) : value;
  }
  literal(word, at) {
    const opc = field(word, 30, 2), v = bit(word, 26), rt = word & 31, address = at + signExtendInt(field(word, 5, 19), 19) * 4;
    if (v) { const bytes = [4, 8, 16][opc]; this.vWriteBig(rt, this.mem.read(address, bytes), bytes); return; }
    if (opc === 0) this.w(rt, this.mem.read(address, 4)); else if (opc === 1) this.w(rt, this.mem.read(address, 8)); else if (opc === 2) this.w(rt, ux(sx(this.mem.read(address, 4), 32), 64));
    // opc 3: PRFM (literal), no effect
  }
  pair(word, at) {
    const opc = field(word, 30, 2), v = bit(word, 26), mode = field(word, 23, 2), l = bit(word, 22), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31;
    const bytes = v ? 4 << opc : opc === 2 ? 8 : 4, signed = !v && opc === 1, offset = signExtendInt(field(word, 15, 7), 7) * bytes;
    const baseBig = this.rsp(rn), base = tbiAddr(baseBig), address = mode === 1 ? base : base + offset;
    if (l) {
      if (v) { this.vWriteBig(rt, this.mem.read(address, bytes), bytes); this.vWriteBig(rt2, this.mem.read(address + bytes, bytes), bytes); }
      else { const a = this.load(address, bytes, signed, 64), b = this.load(address + bytes, bytes, signed, 64); this.w(rt, a); this.w(rt2, b); }
    } else {
      if (v) { this.mem.write(address, this.vReadBig(rt, bytes), bytes); this.mem.write(address + bytes, this.vReadBig(rt2, bytes), bytes); }
      else { this.mem.write(address, this.r(rt), bytes); this.mem.write(address + bytes, this.r(rt2), bytes); }
    }
    if (mode === 1 || mode === 3) this.wsp(rn, baseBig + BigInt(offset));   // the written-back register keeps its tag
  }
  single(word, at) {
    const size = field(word, 30, 2), v = bit(word, 26), opc = field(word, 22, 2), rn = field(word, 5, 5), rt = word & 31;
    let address, writeback = null; const baseBig = this.rsp(rn);
    if (bit(word, 24)) address = tbiAddr(baseBig) + field(word, 10, 12) * (v ? (opc & 2 ? 16 : 1 << size) : 1 << size);   // unsigned immediate
    else if (bit(word, 21)) {
      const sub = field(word, 10, 2);
      if (sub === 0b10) {   // register offset
        const option = field(word, 13, 3), s = bit(word, 12), scale = v ? (opc & 2 ? 4 : size) : size;
        address = Number(BigInt.asUintN(64, baseBig + this.extended(this.r(field(word, 16, 5)), option, s ? scale : 0, 64)) & TBI);
      } else if (sub === 0b00 && !v) return this.atomic(word, at);
      else if (!v && size === 3 && (sub === 0b01 || sub === 0b11)) {   // ARMv8.3 LDRAA / LDRAB Xt, [Xn|SP, #simm10*8]{!}
        const sBit = bit(word, 22), imm9 = field(word, 12, 9), wb = bit(word, 11);
        const simm10 = signExtendInt((sBit << 9) | imm9, 10) * 8;
        const cleanBase = baseBig & PAC_DATA_MASK;
        const addr = tbiAddr(cleanBase) + simm10;
        const val = this.mem.read(addr, 8);
        this.w(rt, val);
        if (wb) this.wsp(rn, (cleanBase + BigInt(simm10)) & M64);
        return;
      } else return this.unsupported(word, at, 'a load/store with pointer authentication');
    } else {
      const imm9 = signExtendInt(field(word, 12, 9), 9), mode = field(word, 10, 2), base = tbiAddr(baseBig);
      if (mode === 0 || mode === 2) address = base + imm9;            // unscaled (LDUR/STUR), unprivileged
      else if (mode === 1) { address = base; writeback = baseBig + BigInt(imm9); } // post-index (the register keeps its tag)
      else { address = base + imm9; writeback = baseBig + BigInt(imm9); }             // pre-index
    }
    if (v) {
      const bytes = opc & 2 ? 16 : 1 << size;
      if (opc & 1) this.vWriteBig(rt, this.mem.read(address, bytes), bytes); else this.mem.write(address, this.vReadBig(rt, bytes), bytes);
    } else {
      const bytes = 1 << size;
      if (opc === 0) this.mem.write(address, this.r(rt), bytes);
      else if (opc === 1) this.w(rt, this.mem.read(address, bytes));
      else if (size === 3 && opc === 2) { /* PRFM */ }
      else if (opc === 2) this.w(rt, this.load(address, bytes, true, 64));
      else if (opc === 3 && size < 2) this.w(rt, this.load(address, bytes, true, 32));
      else return this.unsupported(word, at, 'a reserved load/store opc');
    }
    if (writeback !== null) this.wsp(rn, writeback);
  }
  exclusiveOrdered(word, at) {
    const size = field(word, 30, 2), o2 = bit(word, 23), l = bit(word, 22), o1 = bit(word, 21), rs = field(word, 16, 5), o0 = bit(word, 15), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31;
    const bytes = 1 << size, address = tbiAddr(this.rsp(rn));
    if (o2 === 0 && o1 === 0) {   // LDXR / LDAXR / STXR / STLXR (one thread of memory at a time: the monitor is the address)
      // with a memory shared with parallel guest Workers (memory.shared), another thread's store does not clear this monitor: the store succeeds only when the
      // memory still holds what the load read, compared and stored in one atomic step (memory.casN), as translated code does (engine/translate.js SEXCLVAL)
      if (l) { const v = this.mem.shared === true ? this.mem.atomicLoad(address, bytes) : this.mem.read(address, bytes); this.w(rt, v); this.exclusive = address; this.exclusiveValue = v; }
      else {
        let ok = this.exclusive === address;
        if (ok) { if (this.mem.shared === true && this.exclusiveValue !== undefined && this.exclusiveValue !== null) { const want = this.exclusiveValue & ones(bytes * 8); ok = this.mem.casN(address, want, this.r(rt) & ones(bytes * 8), bytes) === want; } else this.mem.write(address, this.r(rt), bytes); }
        this.w(rs, ok ? 0n : 1n); this.exclusive = null; this.exclusiveValue = null;
      }
      return;
    }
    if (o2 === 0 && o1 === 1) {   // LDXP / LDAXP / STXP / STLXP
      if (size < 2) return this.casp(word, at, size, rs, rt2, rt, address);
      if (this.mem.shared === true) return this.exclusivePairShared(l, bytes, rs, rt, rt2, address);
      if (l) { this.w(rt, this.mem.read(address, bytes)); this.w(rt2, this.mem.read(address + bytes, bytes)); this.exclusive = address; }
      else { const ok = this.exclusive === address; if (ok) { this.mem.write(address, this.r(rt), bytes); this.mem.write(address + bytes, this.r(rt2), bytes); } this.w(rs, ok ? 0n : 1n); this.exclusive = null; }
      return;
    }
    if (o2 === 1 && o1 === 0) {   // LDAR / STLR / LDLAR / STLLR (atomic, so ordered, on a memory shared with parallel guest Workers: a release store publishes what was written before it)
      if (this.mem.shared === true) { if (l) this.w(rt, this.mem.atomicLoad(address, bytes)); else this.mem.atomicStore(address, this.r(rt), bytes); return; }
      if (l) this.w(rt, this.mem.read(address, bytes)); else this.mem.write(address, this.r(rt), bytes);
      return;
    }
    if (o2 === 1 && o1 === 1) {   // CAS / CASA / CASL / CASAL
      const expected = this.r(rs) & ones(bytes * 8), current = this.mem.casN(address, expected, this.r(rt) & ones(bytes * 8), bytes);   // atomic on a shared memory
      this.w(rs, current); void o0; return;
    }
    return this.unsupported(word, at, 'a load/store exclusive encoding');
  }
  /** CASP / CASPA / CASPL / CASPAL (FEAT_LSE, compare and swap pair; size 0: two W registers, 1: two X registers): the pair at the address (Rs's value at the lower
   *  address) is compared with <Rs, Rs+1>; when both equal, <Rt, Rt+1> is stored; <Rs, Rs+1> receives the old pair either way. As CAS here, the exclusive monitor
   *  is left as it is and the acquire / release order adds nothing (one guest thread runs at a time on one memory). An odd Rs or Rt is CONSTRAINED UNPREDICTABLE
   *  and Rt2 other than 11111 is unallocated: both stop by name. */
  casp(word, at, size, rs, rt2, rt, address) {
    if (rt2 !== 31) return this.unsupported(word, at, 'an unallocated CASP form (Rt2 is not 11111)');
    if ((rs & 1) || (rt & 1)) return this.unsupported(word, at, 'a CASP with an odd register of a pair (CONSTRAINED UNPREDICTABLE)');
    const bytes = size ? 8 : 4, mask = ones(bytes * 8);
    if (this.mem.shared === true) {   // atomic against parallel guest Workers (engine/translate.js casp): two W registers as one 8-byte compare-and-exchange, two X under the pair lock
      if (bytes === 4) { const want = (this.r(rs) & M32) | ((this.r(rs + 1) & M32) << 32n), old = this.mem.casN(address, want, (this.r(rt) & M32) | ((this.r(rt + 1) & M32) << 32n), 8); this.w(rs, old & M32); this.w(rs + 1, old >> 32n); return; }
      const k = this.mem.pairLock(address); let old0, old1;
      try { old0 = this.mem.read(address, 8); old1 = this.mem.read(address + 8, 8); if (old0 === this.r(rs) && old1 === this.r(rs + 1)) { this.mem.write(address, this.r(rt), 8); this.mem.write(address + 8, this.r(rt + 1), 8); } } finally { this.mem.pairUnlock(k); }
      this.w(rs, old0); this.w(rs + 1, old1); return;
    }
    const old0 = this.mem.read(address, bytes), old1 = this.mem.read(address + bytes, bytes);
    if (old0 === (this.r(rs) & mask) && old1 === (this.r(rs + 1) & mask)) { const n0 = this.r(rt) & mask, n1 = this.r(rt + 1) & mask; this.mem.write(address, n0, bytes); this.mem.write(address + bytes, n1, bytes); }
    this.w(rs, old0); this.w(rs + 1, old1);
  }
  /** LDXP / STXP on a memory shared with parallel guest Workers (as translated code: engine/translate.js exclusiveOrdered): the load keeps what it read, and the
   *  store succeeds only when the memory still holds it, compared and stored in one atomic step: one 8-byte compare-and-exchange for two W registers, the pair
   *  lock (memory.pairLock) for two X registers. */
  exclusivePairShared(l, bytes, rs, rt, rt2, address) {
    const mem = this.mem;
    if (bytes === 4) {
      if (l) { const v = mem.atomicLoad(address, 8); this.w(rt, v & M32); this.w(rt2, v >> 32n); this.exclusive = address; this.exclusiveValue = v; return; }
      let ok = this.exclusive === address && this.exclusiveValue !== undefined && this.exclusiveValue !== null;
      if (ok) { const want = this.exclusiveValue & M64; ok = mem.casN(address, want, (this.r(rt) & M32) | ((this.r(rt2) & M32) << 32n), 8) === want; }
      this.w(rs, ok ? 0n : 1n); this.exclusive = null; this.exclusiveValue = null; return;
    }
    if (l) {
      const k = mem.pairLock(address); let lo, hi; try { lo = mem.read(address, 8); hi = mem.read(address + 8, 8); } finally { mem.pairUnlock(k); }
      this.w(rt, lo); this.w(rt2, hi); this.exclusive = address; this.exclusiveValue = lo; this.exclusiveValue2 = hi; return;
    }
    let ok = this.exclusive === address && this.exclusiveValue !== undefined && this.exclusiveValue !== null && this.exclusiveValue2 !== undefined && this.exclusiveValue2 !== null;
    if (ok) {
      const k = mem.pairLock(address);
      try { ok = mem.read(address, 8) === this.exclusiveValue && mem.read(address + 8, 8) === this.exclusiveValue2; if (ok) { mem.write(address, this.r(rt), 8); mem.write(address + 8, this.r(rt2), 8); } } finally { mem.pairUnlock(k); }
    }
    this.w(rs, ok ? 0n : 1n); this.exclusive = null; this.exclusiveValue = null; this.exclusiveValue2 = null;
  }
  atomic(word, at) {   // LSE atomic memory operations (LDADD, LDCLR, LDEOR, LDSET, LDSMAX, LDSMIN, LDUMAX, LDUMIN, SWP, LDAPR)
    const size = field(word, 30, 2), rs = field(word, 16, 5), o3 = bit(word, 15), opc = field(word, 12, 3), rn = field(word, 5, 5), rt = word & 31;
    const bytes = 1 << size, width = bytes * 8, address = tbiAddr(this.rsp(rn)), operand = this.r(rs) & ones(width);
    if (o3 && opc !== 0 && opc !== 4) return this.unsupported(word, at, 'an atomic encoding');
    if (o3 && opc === 4) { this.w(rt, this.mem.shared === true ? this.mem.atomicLoad(address, bytes) : this.mem.read(address, bytes)); return; }   // LDAPR
    // read, compute, compare-and-exchange until no other thread stored in between (memory.casN: atomic on a memory shared with parallel guest Workers)
    for (;;) { const old = this.mem.read(address, bytes), next = o3 ? operand : this.atomicNext(opc, old, operand, width); if (this.mem.casN(address, old, next, bytes) === old) { this.w(rt, old); return; } }
  }
  atomicNext(opc, old, operand, width) {
    let next;
    switch (opc) {
      case 0: next = (old + operand) & ones(width); break; case 1: next = old & ~operand; break; case 2: next = old ^ operand; break; case 3: next = old | operand; break;
      case 4: next = sx(old, width) > sx(operand, width) ? old : operand; break; case 5: next = sx(old, width) < sx(operand, width) ? old : operand; break;
      case 6: next = old > operand ? old : operand; break; default: next = old < operand ? old : operand;
    }
    return next;
  }

  // ---- floating point and Advanced SIMD (the scalar FP set and the vector moves compilers emit for copies)
  /** The precise floating-point mode, for the whole process from now on (memory.fpPrecise): the translation tier leaves floating-point instructions to the interpreter. */
  armFpPrecise(by, at) {
    if (this.mem.fpPrecise === true) return;
    this.mem.fpPrecise = true; this.mem.fpPreciseArmed = { by, at: at === undefined ? null : at };
    const log = globalThis.process?.env?.LAB_FP_ARM_LOG;   // investigations: where the precise mode was armed, one line per process, appended to that file
    if (log) import('node:fs').then(fs => fs.appendFileSync(log, `${globalThis.process.argv.slice(2).join(' ')}\t${by}\tat ${at === undefined ? '-' : this.where?.(at) ?? at}\tcaller ${this.where?.(Number(this.x[30]) - 4) ?? '?'}\n`)).catch(() => {});
    this.tier?.setFpPrecise?.();
  }
  /** A read of the exception flags in `mask`: stopped by name when some were raised where the lab did not count them. */
  fpFlagsKnown(mask, what, at) {
    if (!(this.fpUnknown & mask)) return;
    throw new APKError(`${what}${at !== undefined ? ` at 0x${at.toString(16)}` : ''}: the floating-point exception flags it reads (0x${(this.fpUnknown & mask).toString(16)}) are not known to the lab: ${this.fpUnknownWhy ?? 'they were raised before the program first set or cleared them, and the lab counts them only from then on'}`, { kind: 'arm64-fp-flags' });
  }
  simdFp(word, at) {
    if (this.mem.fpPrecise === true && executePrecise(this, word, at)) return;
    const top = field(word, 24, 8);
    if ((top & 0b01011111) === 0b00011110 && bit(word, 21)) return this.fpScalar(word, at);
    if ((top & 0b01011111) === 0b00011111) return this.fpThreeSource(word, at);
    if ((top & 0b01011111) === 0b00011110 && !bit(word, 21)) return this.fpFixedConvert(word, at);
    return this.simdVector(word, at);
  }
  // macho adaptation: half precision (type 3, FEAT_FP16) as well: a half operand is read as its exact value; a result computed in double is rounded to half once
  // (exact for +, -, *, and rounding twice cannot change a half result for /, sqrt and the conversions from single or double; FMADD passes its residual)
  fpType(word, at) { const type = field(word, 22, 2); if (type === 0) return 's'; if (type === 1) return 'd'; if (type === 3) return 'h'; return this.unsupported(word, at, 'a floating-point encoding with type 2'); }
  fget(t, n) { return t === 'd' ? this.getD(n) : t === 'h' ? halfToNumber(this.vview.getUint16(n * 16, true)) : this.getS(n); }
  fset(t, n, value, sticky = 0) { if (t === 'd') this.setD(n, value); else if (t === 'h') this.setH(n, numberToHalf(value, sticky)); else this.setS(n, Math.fround(sticky && Number.isFinite(value) && value !== 0 ? nudge(value, sticky) : value)); }
  setH(n, bits) { const o = n * 16; this.vbuf.fill(0, o, o + 16); this.vview.setUint16(o, bits, true); }
  fpScalar(word, at) {
    const rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), bits10 = field(word, 10, 2);
    if (field(word, 10, 6) === 0) return this.fpIntConvert(word, at);
    const t = this.fpType(word, at);
    if (bits10 === 0b01) {   // FCCMP / FCCMPE
      if (this.cond(field(word, 12, 4))) this.fcompare(this.fget(t, rn), this.fget(t, rm)); else this.setNzcv(word & 15); return;
    }
    if (bits10 === 0b10) {   // 2 source
      const op = field(word, 12, 4);
      if (op >= 4 && op <= 7) {   // FMAX FMIN FMAXNM FMINNM: Arm's FPMax / FPMin / FPMaxNum / FPMinNum on the registers' bits, as the vector forms (a NaN operand gives its own quieted payload, a quiet NaN against a number gives the number; macho adaptation, 2026-11-30: they computed Math.max / Math.min of the values before)
        const F = t === 'd' ? FMT.d : t === 'h' ? FMT.h : FMT.s; this.vWriteBig(rd, minmax(this.vReadBig(rn, F.bytes), this.vReadBig(rm, F.bytes), F, new FpState(this.fpcr), !(op & 1), op >= 6), F.bytes); return;
      }
      const a = this.fget(t, rn), b = this.fget(t, rm);
      const r = [a * b, a / b, a + b, a - b, undefined, undefined, undefined, undefined, -(a * b)][op];
      if (r === undefined) return this.unsupported(word, at, 'a floating-point 2-source opcode');
      this.fset(t, rd, r); return;
    }
    if (bits10 === 0b11) { const bytes = t === 'd' ? 8 : t === 'h' ? 2 : 4; this.vWriteBig(rd, this.vReadBig(this.cond(field(word, 12, 4)) ? rn : rm, bytes), bytes); return; }   // FCSEL: a bit copy (macho adaptation: no NaN quieting, as Arm)
    if (field(word, 10, 3) === 0b100) {   // FMOV (immediate)
      const imm8 = field(word, 13, 8), sign = imm8 >> 7, exp = ((imm8 >> 4) & 7), frac = imm8 & 15;
      const e = (exp & 4) ? exp - 7 : exp + 1, value = (1 + frac / 16) * Math.pow(2, e) * (sign ? -1 : 1);   // VFPExpandImm: imm8 0x70 is 1.0, 0x00 is 2.0, 0x60 is 0.5
      this.fset(t, rd, value); return;
    }
    if (field(word, 10, 4) === 0b1000) {   // FCMP / FCMPE
      const b = (word & 8) ? 0 : this.fget(t, rm); this.fcompare(this.fget(t, rn), b); return;
    }
    if (field(word, 10, 5) === 0b10000) {   // 1 source
      const opcode = field(word, 15, 6), a = this.fget(t, rn);
      switch (opcode) {
        case 0: case 1: case 2: { const bytes = t === 'd' ? 8 : t === 'h' ? 2 : 4, sign = t === 'd' ? 1n << 63n : t === 'h' ? 1n << 15n : 1n << 31n, v = this.vReadBig(rn, bytes); this.vWriteBig(rd, opcode === 0 ? v : opcode === 1 ? v & ~sign : v ^ sign, bytes); return; }   // FMOV / FABS / FNEG: bit operations (macho adaptation: no NaN quieting, as Arm)
        case 3: if (this.quietNaN(t, rd, rn, a)) return; this.fset(t, rd, Math.sqrt(a)); return;
        case 4: case 5: case 7: {   // FCVT to single / double / half (a NaN keeps its sign and top fraction bits, quieted)
          const to = opcode === 4 ? 's' : opcode === 5 ? 'd' : 'h'; if (to === t) return this.unsupported(word, at, 'an FCVT to its own precision');
          if (Number.isNaN(a)) { const W = { s: 32, d: 64, h: 16 }, v = convertNaN(this.vReadBig(rn, W[t] / 8), W[t], W[to]); this.vWriteBig(rd, v, W[to] / 8); return; }
          this.fset(to, rd, a); return;
        }
        case 8: case 9: case 10: case 11: case 12: case 14: case 15: if (this.quietNaN(t, rd, rn, a)) return; break;
        default: break;
      }
      switch (opcode) {
        case 8: this.fset(t, rd, roundTiesEven(a)); return; case 9: this.fset(t, rd, Math.ceil(a)); return; case 10: this.fset(t, rd, Math.floor(a)); return;
        case 11: this.fset(t, rd, Math.trunc(a)); return; case 12: this.fset(t, rd, a < 0 ? -Math.round(-a) : Math.round(a)); return; case 14: case 15: this.fset(t, rd, roundTiesEven(a)); return;
        default: return this.unsupported(word, at, 'a floating-point 1-source opcode');
      }
    }
    return this.unsupported(word, at, 'a floating-point data-processing encoding');
  }
  /** An arithmetic operation on a NaN returns that NaN quieted (Arm FPProcessNaN, default-NaN mode off): true when it did (macho adaptation; the JS rounding functions return the input bits unchanged). */
  quietNaN(t, rd, rn, a) { if (!Number.isNaN(a)) return false; const bytes = t === 'd' ? 8 : t === 'h' ? 2 : 4; this.vWriteBig(rd, this.vReadBig(rn, bytes) | (t === 'd' ? 1n << 51n : t === 'h' ? 1n << 9n : 1n << 22n), bytes); return true; }
  fcompare(a, b) { if (isNaN(a) || isNaN(b)) this.setNzcv(0b0011); else if (a === b) this.setNzcv(0b0110); else if (a < b) this.setNzcv(0b1000); else this.setNzcv(0b0010); }
  fpThreeSource(word, at) {
    const t = this.fpType(word, at), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5), o1 = bit(word, 21), o0 = bit(word, 15);
    const a = this.fget(t, ra), n = this.fget(t, rn), m = this.fget(t, rm), f = t === 's' ? fmaf : fma;   // fused: one rounding (engine/fma.js)
    if (t === 'h') {   // half: the product of two halves is exact in double; the sum's rounding residual (two-sum) decides a half tie
      const [x, z, sg] = !o1 && !o0 ? [n, a, 1] : !o1 && o0 ? [-n, a, 1] : o1 && !o0 ? [n, a, -1] : [n, -a, 1], pr = x * m, sum = pr + z, bb = sum - pr, err = (pr - (sum - bb)) + (z - bb);
      this.fset('h', rd, sg * sum, Number.isFinite(err) ? sg * Math.sign(err) : 0); return;
    }
    // Arm's operands: FMSUB negates Rn, FNMADD Ra and Rn, FNMSUB Ra (opa_neg = o1, op1_neg = o0 != o1), so an exact zero takes the sign FPMulAdd gives it (macho
    // adaptation, 2026-11-30: FNMADD was computed as -(n*m + a), -0 where the hardware gives +0). An infinite or NaN operand: FPMulAdd on the bits (Arm's NaN
    // choice, Invalid's default NaN), never the host's NaN of a JavaScript operation; the translation tier leaves those operands here.
    const negA = o1 === 1, negN = o0 !== o1;
    if (!Number.isFinite(a) || !Number.isFinite(n) || !Number.isFinite(m)) {
      const F = t === 'd' ? FMT.d : FMT.s, sign = t === 'd' ? 1n << 63n : 1n << 31n; let ab = this.vReadBig(ra, F.bytes), nb = this.vReadBig(rn, F.bytes); const mb = this.vReadBig(rm, F.bytes);
      if (negA) ab ^= sign; if (negN) nb ^= sign;
      this.vWriteBig(rd, fmaBits(ab, nb, mb, F, new FpState(this.fpcr)), F.bytes); return;
    }
    this.fset(t, rd, f(negN ? -n : n, m, negA ? -a : a));   // FMADD, FMSUB, FNMADD, FNMSUB
  }
  fpIntConvert(word, at) {
    const sf = bit(word, 31), type = field(word, 22, 2), rmode = field(word, 19, 2), opcode = field(word, 16, 3), rd = word & 31, rn = field(word, 5, 5), width = sf ? 64 : 32;
    if (opcode === 6 || opcode === 7) {   // FMOV between general and FP registers
      if (type === 2 && rmode === 1) { if (opcode === 7) { const o = rd * 16 + 8; this.vview.setBigUint64(o, this.r(rn), true); } else this.w(rd, this.vview.getBigUint64(rn * 16 + 8, true)); return; }   // FMOV Vd.D[1]
      const bytes = type === 1 ? 8 : type === 0 ? 4 : type === 3 ? 2 : this.unsupported(word, at, 'an FMOV with a type 2 register');   // type 3: FMOV Wd/Xd, Hn and Hd, Wn/Xn (the low 16 bits)
      if (opcode === 7) this.vWriteBig(rd, this.r(rn) & ones(bytes * 8), bytes); else this.w(rd, this.vReadBig(rn, bytes));
      return;
    }
    const t = type === 1 ? 'd' : type === 0 ? 's' : type === 3 ? 'h' : this.unsupported(word, at, 'a floating-point/integer conversion with type 2');
    if (opcode === 2 || opcode === 3) {   // SCVTF / UCVTF
      const raw = this.r(rn) & ones(width), int = opcode === 2 ? sx(raw, width) : raw, value = Number(int);
      this.fset(t, rd, value, t === 'd' ? 0 : Math.sign(Number(int - BigInt(value)))); return;   // the residual of a 64-bit integer rounded to double, for single and half
    }
    if (opcode <= 1 || opcode === 4 || opcode === 5) {   // FCVT{N,P,M,Z}{S,U} (opcode 0/1) and FCVTA{S,U} (4/5)
      const a = this.fget(t, rn), signed = opcode === 0 || opcode === 4;
      let rounded = opcode >= 4 ? (a < 0 ? -Math.round(-a) : Math.round(a)) : rmode === 0 ? roundTiesEven(a) : rmode === 1 ? Math.ceil(a) : rmode === 2 ? Math.floor(a) : Math.trunc(a);
      let result;
      if (isNaN(rounded)) result = 0n;
      else {
        const min = signed ? -(2 ** (width - 1)) : 0, max = signed ? 2 ** (width - 1) - 1 : 2 ** width - 1;
        if (rounded <= min) result = BigInt(min); else if (rounded >= max) result = signed ? (1n << BigInt(width - 1)) - 1n : ones(width); else result = BigInt(rounded);
      }
      this.w(rd, ux(result, width)); return;
    }
    return this.unsupported(word, at, 'a floating-point/integer conversion');
  }
  /** SCVTF / UCVTF (scalar, fixed-point): integer / 2^fbits; FCVTZS / FCVTZU (scalar, fixed-point): value * 2^fbits truncated toward zero and saturated. */
  fpFixedConvert(word, at) {
    const sf = bit(word, 31), type = field(word, 22, 2), rmode = field(word, 19, 2), opcode = field(word, 16, 3), fbits = 64 - field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), width = sf ? 64 : 32;
    if (!sf && fbits > 32) return this.unsupported(word, at, 'a fixed-point conversion with a reserved scale');
    const t = type === 1 ? 'd' : type === 0 ? 's' : this.unsupported(word, at, 'a half-precision fixed-point conversion');
    if (rmode === 0 && (opcode === 2 || opcode === 3)) { const raw = this.r(rn) & ones(width), value = opcode === 2 ? Number(sx(raw, width)) : Number(raw); this.fset(t, rd, value / 2 ** fbits); return; }
    if (rmode === 3 && (opcode === 0 || opcode === 1)) {
      const signed = opcode === 0, scaled = Math.trunc(this.fget(t, rn) * 2 ** fbits), min = signed ? -(2 ** (width - 1)) : 0, max = signed ? 2 ** (width - 1) - 1 : 2 ** width - 1;
      const result = isNaN(scaled) ? 0n : scaled <= min ? BigInt(min) : scaled >= max ? (signed ? (1n << BigInt(width - 1)) - 1n : ones(width)) : BigInt(scaled);
      this.w(rd, ux(result, width)); return;
    }
    return this.unsupported(word, at, 'a fixed-point conversion');
  }
  simdVector(word, at) {
    if (executeNeon(this, word, at)) return;   // src/arm64/neon.js: the Advanced SIMD groups
    const q = bit(word, 30), rd = word & 31, rn = field(word, 5, 5), bytes = q ? 16 : 8;
    // MOVI / MVNI / ORR / BIC (vector, immediate)
    if ((word & 0x9ff80400) === 0x0f000400) {
      const op = bit(word, 29), cmode = field(word, 12, 4), abc = field(word, 16, 3), defgh = field(word, 5, 5), imm8 = (abc << 5) | defgh;
      if (bit(word, 11)) {   // o2 = 1: FMOV (vector, immediate), half precision (FEAT_FP16) is the only form: VFPExpandImm for N = 16, a:NOT(b):b:b:cd:efgh:000000
        if (cmode !== 15 || op) return this.unsupported(word, at, 'an Advanced SIMD modified immediate with o2 = 1');
        const b6 = (imm8 >> 6) & 1, h = ((imm8 >> 7) << 15) | ((b6 ? 0 : 1) << 14) | (b6 ? 0x3000 : 0) | ((imm8 & 0x3f) << 6), imm64 = replicate(BigInt(h), 16, 64);
        this.vWriteBig(rd, q ? imm64 | (imm64 << 64n) : imm64, bytes); return;
      }
      let imm64;
      const rep = (v, esize) => replicate(BigInt(v >>> 0), esize, 64);   // >>> 0: imm8 << 24 is negative as a JS int
      const shifted32 = cmode < 8, shifted16 = cmode >= 8 && cmode < 12;
      if ((shifted32 || shifted16) && (cmode & 1)) {   // ORR / BIC (vector, immediate): OR in, or clear, the shifted byte in every 32- or 16-bit lane
        const mask = shifted32 ? rep(imm8 << (8 * (cmode >> 1)), 32) : rep(imm8 << (8 * ((cmode >> 1) & 1)), 16), wide = q ? mask | (mask << 64n) : mask, old = this.vReadBig(rd, 16);
        this.vWriteBig(rd, op ? old & ~wide & ((1n << 128n) - 1n) : old | wide, bytes); return;
      }
      if (shifted32) imm64 = rep(imm8 << (8 * (cmode >> 1)), 32);
      else if (shifted16) imm64 = rep(imm8 << (8 * ((cmode >> 1) & 1)), 16);
      else if (cmode === 12) imm64 = rep((imm8 << 8) | 0xff, 32);
      else if (cmode === 13) imm64 = rep((imm8 << 16) | 0xffff, 32);
      else if (cmode === 14 && !op) imm64 = rep(imm8, 8);
      else if (cmode === 14 && op) { imm64 = 0n; for (let i = 0; i < 8; i++) if ((imm8 >> i) & 1) imm64 |= 0xffn << BigInt(8 * i); }
      else {   // cmode 15: FMOV (vector, immediate), single precision (op 0) or double (op 1, Q 1)
        const a = (imm8 >> 7) & 1, b = (imm8 >> 6) & 1, cdefgh = imm8 & 0x3f;
        if (!op) { const bits = (a << 31) | ((b ? 0b011111 : 0b100000) << 25) | (cdefgh << 19); imm64 = rep(bits >>> 0, 32); }
        else { if (!q) return this.unsupported(word, at, 'FMOV (vector, immediate) with op 1 and Q 0'); imm64 = (BigInt(a) << 63n) | (BigInt(b ? 0xff : 0x100) << 54n) | (BigInt(cdefgh) << 48n); }
        this.vWriteBig(rd, q ? imm64 | (imm64 << 64n) : imm64, bytes); return;
      }
      if (op && cmode !== 14) imm64 = ~imm64 & M64;
      this.vWriteBig(rd, q ? imm64 | (imm64 << 64n) : imm64, bytes); return;
    }
    // ORR (vector, register): MOV Vd, Vn when Rm == Rn
    if ((word & 0xbfe0fc00) === 0x0ea01c00) { const rm = field(word, 16, 5); this.vWriteBig(rd, this.vReadBig(rn, 16) | this.vReadBig(rm, 16), bytes); return; }
    // DUP (general): replicate a general register
    if ((word & 0xbfe0fc00) === 0x0e000c00) {
      const imm5 = field(word, 16, 5), esize = imm5 & 1 ? 8 : imm5 & 2 ? 16 : imm5 & 4 ? 32 : 64, value = this.r(rn) & ones(esize), full = replicate(value, esize, 64);
      this.vWriteBig(rd, q ? full | (full << 64n) : full, bytes); return;
    }
    // INS (general) and UMOV / MOV (to general)
    if ((word & 0xbfe0fc00) === 0x0e002c00) {   // SMOV: sign-extend a vector element into a general register
      const imm5 = field(word, 16, 5), shift = imm5 & 1 ? 0 : imm5 & 2 ? 1 : 2, index = imm5 >> (shift + 1), ebytes = 1 << shift; let v = 0n;
      for (let i = 0; i < ebytes; i++) v |= BigInt(this.vbuf[rn * 16 + index * ebytes + i]) << BigInt(8 * i);
      const value = BigInt.asIntN(8 * ebytes, v); this.w(rd, bit(word, 30) ? BigInt.asUintN(64, value) : BigInt.asUintN(32, value)); return;
    }
    if ((word & 0xffe0fc00) === 0x4e001c00 || (word & 0xbfe0fc00) === 0x0e003c00) {
      const imm5 = field(word, 16, 5), shift = imm5 & 1 ? 0 : imm5 & 2 ? 1 : imm5 & 4 ? 2 : 3, index = imm5 >> (shift + 1), ebytes = 1 << shift, o = index * ebytes;
      if (bit(word, 13) === 0 && bit(word, 30)) { const off = rd * 16 + o; const v = this.r(rn); for (let i = 0; i < ebytes; i++) this.vbuf[off + i] = Number((v >> BigInt(8 * i)) & 0xffn); return; }   // INS Vd.T[i], Xn
      let v = 0n; for (let i = 0; i < ebytes; i++) v |= BigInt(this.vbuf[rn * 16 + o + i]) << BigInt(8 * i); this.w(rd, v); return;
    }
    return this.unsupported(word, at, 'an Advanced SIMD vector instruction');
  }
}

function roundTiesEven(a) { if (!isFinite(a)) return a; const f = Math.floor(a), d = a - f, r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1; return r === 0 && (a < 0 || Object.is(a, -0)) ? -0 : r; }   // macho adaptation: a negative value that rounds to zero is -0 (FRINTN(-0.3) = -0.0)
