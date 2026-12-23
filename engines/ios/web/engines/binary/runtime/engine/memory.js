// The flat address space of the ARM64 native process (src/arm64/): one little-endian buffer that holds the addresses [base, base + size). The process places it at
// a fixed window of the 64-bit address space (src/unsafe-native.js ARM64_WINDOW), apart from the wasm32 libraries' memory (below 4 GiB) and the lab's other native
// ranges, as a device's mmap regions are, so a pointer either side hands to Java names one memory. Libraries are mapped by src/arm64/elf.js, the heap (malloc) and
// the thread stacks by src/arm64/process.js. An access outside it (the first page of the window included, so NULL plus a small offset) is a segmentation fault: it
// stops the run with an error naming the address and the instruction, as SIGSEGV would end the process.
// `u8` and `dv` are views of the buffer itself, indexed by address - base: code outside this file uses the methods, which take addresses.
import { APKError } from './apk-error.js';
import { Arm64Tier, tierSupported, pairLockIndex } from './translate.js';

let sharedMem64Cache;
/** True when this engine supports shared WebAssembly memory64 + growable SharedArrayBuffer views (requires COOP/COEP in browsers). */
export function sharedMemory64Supported() {
  if (sharedMem64Cache !== undefined) return sharedMem64Cache;
  try {
    if (typeof SharedArrayBuffer !== 'function') return (sharedMem64Cache = false);
    const m = new WebAssembly.Memory({ address: 'i64', initial: 1n, maximum: 2n, shared: true });
    const b = m.toResizableBuffer?.();
    return (sharedMem64Cache = !!(b instanceof SharedArrayBuffer && b.growable === true));
  } catch {
    return (sharedMem64Cache = false);
  }
}

export class Arm64Memory {
  // The address space is one resizable ArrayBuffer grown in place: the operating system backs its pages only when they are touched, so a large reservation (a runtime that
  // maps gigabytes PROT_NONE and commits pieces, as the Dart VM does) costs what is used, not what is reserved. Where an engine refuses a resizable buffer that large, the
  // address space is a plain buffer copied on growth, limited to 1 GiB.
  // With the translation tier (src/arm64/translate.js, `translate` true, the default) the buffer is a WebAssembly memory64's resizable view: the same buffer, grown in
  // place, that translated code reads and writes directly. Where the engine lacks memory64 or resizable views of it, the memory is a plain resizable buffer and the
  // interpreter runs alone.
  constructor(bytes = 32 * 1024 * 1024, { maxBytes = 4 * 1024 * 1024 * 1024, base = 0, translate = true, shared = false, recycled = null } = {}) {
    this.cpu = null;   // set by the process: names the faulting instruction
    this.base = base;   // the lowest address the buffer holds (the process's window, src/arm64/process.js; 0 for a bare memory)
    this.tier = undefined;   // the translation tier, made by the first CPU that asks (translationTier)
    this.shared = false;   // true when backed by a shared WebAssembly.Memory (SharedArrayBuffer) for parallel guest Workers
    this.watchLow = Infinity; this.watchHigh = -Infinity;   // the span of the watched ranges (watch)
    this.preservedRO = null; this.pendingPreserved = null; this._roList = null; this._roLast = null; this.roEpoch = 0; this.sharedDecode = null;
    this.runningCpus = new Set(); this.stepsSettled = 0;
    if (recycled && translate && !shared && bytes % 65536 === 0 && recycled.wasmMemory && recycled.maxBytes >= bytes && tierSupported()) {
      try {
        const memory = recycled.wasmMemory, buffer = memory.toResizableBuffer();
        if (buffer.byteLength < bytes) memory.grow(BigInt((bytes - buffer.byteLength) / 65536));
        const u8 = new Uint8Array(buffer), usedEnd = Math.min(recycled.usedEnd ?? buffer.byteLength, buffer.byteLength);
        const keep = Array.isArray(recycled.preservedRO) ? recycled.preservedRO.filter(r => r.at >= 0 && r.len > 0 && r.at + r.len <= buffer.byteLength).sort((a, b) => a.at - b.at) : [];
        if (Array.isArray(recycled.dirtyRanges)) {
          // Zero only the mapped writable ranges from the previous run (skipping untouched gaps between canonical image slots) minus preservedRO.
          let ki = 0;
          for (let d = 0; d < recycled.dirtyRanges.length; d++) {
            let cur = Math.max(0, recycled.dirtyRanges[d][0]);
            const end = Math.min(recycled.dirtyRanges[d][1], usedEnd);
            if (cur >= end) continue;
            while (ki < keep.length && keep[ki].at + keep[ki].len <= cur) ki++;
            for (let j = ki; j < keep.length && keep[j].at < end; j++) {
              const r = keep[j];
              if (r.at > cur) u8.fill(0, cur, Math.min(r.at, end));
              if (r.at + r.len > cur) cur = r.at + r.len;
              if (cur >= end) break;
            }
            if (cur < end) u8.fill(0, cur, end);
          }
        } else {
          let cur = 0;
          for (let i = 0; i < keep.length; i++) {
            const r = keep[i];
            if (r.at > cur) u8.fill(0, cur, Math.min(r.at, usedEnd));
            if (r.at + r.len > cur) cur = r.at + r.len;
          }
          if (cur < usedEnd) u8.fill(0, cur, usedEnd);
        }
        this.wasmMemory = memory; this.maxBytes = recycled.maxBytes; this.resizable = buffer; this.u8 = u8; this.u32 = new Uint32Array(buffer); this.dv = new DataView(buffer); this.size = buffer.byteLength;
        if (keep.length) {
          this.pendingPreserved = new Map();
          for (let i = 0; i < keep.length; i++) this.pendingPreserved.set(keep[i].at, keep[i]);
        }
        return;
      } catch { /* fall back to fresh allocation */ }
    }
    if (translate && bytes % 65536 === 0 && tierSupported()) {
      const wantShared = shared === true && sharedMemory64Supported();
      for (const limit of [maxBytes, 4 * 1024 ** 3, 2 * 1024 ** 3]) {
        if (wantShared) {
          try {
            const memory = new WebAssembly.Memory({ address: 'i64', initial: BigInt(bytes / 65536), maximum: BigInt(Math.floor(limit / 65536)), shared: true }), buffer = memory.toResizableBuffer();
            if (buffer instanceof SharedArrayBuffer) {
              this.wasmMemory = memory; this.shared = true; this.maxBytes = Math.floor(limit / 65536) * 65536; this.resizable = buffer; this.u8 = new Uint8Array(buffer); this.u32 = new Uint32Array(buffer); this.dv = new DataView(buffer); this.size = bytes; return;
            }
          } catch { /* try next smaller reservation or unshared */ }
        }
        try {
          const memory = new WebAssembly.Memory({ address: 'i64', initial: BigInt(bytes / 65536), maximum: BigInt(Math.floor(limit / 65536)) }), buffer = memory.toResizableBuffer();
          this.wasmMemory = memory; this.maxBytes = Math.floor(limit / 65536) * 65536; this.resizable = buffer; this.u8 = new Uint8Array(buffer); this.u32 = new Uint32Array(buffer); this.dv = new DataView(buffer); this.size = bytes; return;
        } catch { /* the next, smaller reservation */ }
      }
    }
    for (const limit of [maxBytes, 4 * 1024 ** 3, 2 * 1024 ** 3]) {
      try { const buffer = new ArrayBuffer(bytes, { maxByteLength: limit }); if (buffer.resizable) { this.maxBytes = limit; this.resizable = buffer; this.u8 = new Uint8Array(buffer); this.u32 = new Uint32Array(buffer); this.dv = new DataView(buffer); this.size = bytes; return; } } catch { /* the next, smaller reservation */ }
    }
    this.maxBytes = 1024 ** 3; this.resize(bytes);
  }
  resize(bytes) {
    if (bytes > this.maxBytes) throw new APKError(`ARM64 native memory would exceed ${this.maxBytes / 1048576} MiB of address space`, { kind: 'arm64-out-of-memory' });
    if (this.wasmMemory) {   // a WebAssembly memory grows by whole 64 KiB pages, with memory.grow (its resizable view follows; resizing the view past 4 GiB is not reliable in every engine)
      bytes = Math.ceil(bytes / 65536) * 65536;
      if (bytes > this.resizable.byteLength) this.wasmMemory.grow(BigInt((bytes - this.resizable.byteLength) / 65536));
      if (this.resizable.byteLength !== bytes) throw new APKError(`ARM64 native memory could not grow to ${bytes / 1048576} MiB`, { kind: 'arm64-out-of-memory' });
      this.size = bytes; this.tier?.resized(); return;
    }
    if (this.resizable) { this.resizable.resize(bytes); this.size = bytes; return; }   // in place: u8 and dv track the length
    const next = new Uint8Array(bytes); if (this.u8) next.set(this.u8);
    this.u8 = next; this.u32 = new Uint32Array(next.buffer); this.dv = new DataView(next.buffer); this.size = bytes;
  }
  get buffer() { return this.u8.buffer; }   // the live buffer (offset = address - base)
  /** The translation tier of this memory (src/arm64/translate.js), made once; null when the memory or the engine cannot run it. */
  translationTier() { if (this.tier === undefined) this.tier = Arm64Tier.create(this); return this.tier; }
  /** `length` bytes at `address` may hold code that changed by other means than a write (mprotect, munmap): their decoded and translated instructions go. */
  invalidateCode(address, length) { const at = address - this.base; this.decodeCache?.writtenAt(at, length); this.dropPreservedAt(at, length); }
  /** The buffer covers the addresses up to `end` (an address, not a length). */
  ensure(end) {
    end -= this.base;
    if (end <= this.size) return;
    // Resizable / memory64 buffers grow in place without copying: double up to 64 MiB, then grow in 16 MiB steps so mapped apps do not overshoot by 64-128 MiB.
    let size;
    if (this.wasmMemory || this.resizable) {
      const STEP = 16 * 1024 * 1024, LINEAR_AT = 64 * 1024 * 1024;
      if (end <= LINEAR_AT) { size = 32 * 1024 * 1024; while (size < end) size *= 2; if (size < this.size) size = Math.ceil(end / 65536) * 65536; }
      else size = Math.ceil(end / STEP) * STEP;
    } else {
      size = this.size; while (size < end) size *= 2;
    }
    this.resize(Math.min(size, Math.max(end, this.maxBytes)));
  }
  fault(address, length, kind) {
    const override = this.faultOverride?.(Number(address), kind); if (override) throw override;   // macho adaptation: a fault the process can name better (a class whose superclass is missing)
    const cpu = this.activeCpu?.() ?? this.cpu, pc = !cpu ? ' (in a lab function)' : kind === 'instruction fetch' && cpu.pc === address ? ` (a branch to it; x30 ${cpu.where?.(Number(cpu.x[30])) ?? '?'}${cpu.lastIndirect !== undefined ? `, the last indirect branch was at ${cpu.where?.(cpu.lastIndirect)}` : ''})` /* macho adaptation: name the branch that reached an unmapped address */ : cpu.pc < 4 ? ' (in a lab function called from Java)' : cpu.pc >= 0x7f0000000000 ? ` (in ${cpu.where?.(cpu.pc) ?? 'a lab function'} called from ${cpu.where?.(Number(cpu.x[30])) ?? 'native code'})` : ` (pc ${cpu.where?.(cpu.pc - 4) ?? '0x' + (cpu.pc - 4).toString(16)}, x30 ${cpu.where?.(Number(cpu.x[30])) ?? '0x' + Number(cpu.x[30]).toString(16)})`;
    const recent = this.recentCalls?.() ?? [], explained = this.explainAddress?.(Number(address));
    throw new APKError(`ARM64 native code: segmentation fault, ${kind} of ${length} bytes at 0x${Number(address).toString(16)}${pc}${explained ? `; ${explained}` : ''}${recent.length ? `; last lab functions called: ${recent.join(', ')}` : ''}`, { kind: 'arm64-segfault', address: Number(address), ...(explained ? { cause: explained } : {}) });
  }
  /** The buffer offset of `length` bytes at `address`, or a segmentation fault. */
  check(address, length, kind) { const at = address - this.base; if (length !== 0 && !(at >= 4096 && at + length <= this.size)) this.fault(address, length, kind); return at; }   // a zero-length access touches nothing (write(fd, NULL, 0) is valid)
  /** Does the process memory hold `length` bytes at `address`? */
  contains(address, length = 1) { const at = address - this.base; return at >= 4096 && at + length <= this.size; }
  fetch32(address) { return this.dv.getUint32(this.check(address, 4, 'instruction fetch'), true); }
  // With a memory shared with parallel guest Workers an aligned access of 2, 4 or 8 bytes (and each aligned 8-byte half of 16) goes through Atomics: a DataView
  // access of a SharedArrayBuffer is not single-copy atomic in V8 (it moves the bytes one by one: a 64-bit value another Worker writes at the same time can be
  // read half old, half new, measured), while an aligned load or store on a device is (Arm ARM B2.2.1), and code publishes pointers with plain stores relying on it.
  read(address, bytes) {
    const at = this.check(address, bytes, 'read');
    if (this.shared === true && (bytes === 16 ? (at & 7) === 0 : (bytes === 8 || bytes === 4 || bytes === 2) && (at & (bytes - 1)) === 0)) return this.readShared(at, bytes);
    switch (bytes) {
      case 1: return BigInt(this.u8[at]); case 2: return BigInt(this.dv.getUint16(at, true)); case 4: return BigInt(this.dv.getUint32(at, true));
      case 8: return this.dv.getBigUint64(at, true); default: return this.dv.getBigUint64(at, true) | (this.dv.getBigUint64(at + 8, true) << 64n);
    }
  }
  write(address, value, bytes) {
    const at = this.check(address, bytes, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, bytes);
    if (this.shared === true && (bytes === 16 ? (at & 7) === 0 : (bytes === 8 || bytes === 4 || bytes === 2) && (at & (bytes - 1)) === 0)) this.writeShared(at, value, bytes);
    else switch (bytes) {
      case 1: this.u8[at] = Number(value & 0xffn); break; case 2: this.dv.setUint16(at, Number(value & 0xffffn), true); break;
      case 4: this.dv.setUint32(at, Number(value & 0xffffffffn), true); break; case 8: this.dv.setBigUint64(at, BigInt.asUintN(64, value), true); break;
      default: this.dv.setBigUint64(at, BigInt.asUintN(64, value), true); this.dv.setBigUint64(at + 8, BigInt.asUintN(64, value >> 64n), true);
    }
    if (at < this.watchHigh && at + bytes > this.watchLow) this.watched(at, bytes);
  }
  read64(address) { return this.read(address, 8); } write64(address, value) { this.write(address, BigInt(value), 8); }
  readShared(at, bytes) {
    switch (bytes) {
      case 2: return BigInt(Atomics.load(this.u16Shared ??= new Uint16Array(this.resizable), at / 2)); case 4: return BigInt(Atomics.load(this.u32Shared ??= new Uint32Array(this.resizable), at / 4));
      case 8: return Atomics.load(this.u64Shared ??= new BigUint64Array(this.resizable), at / 8);
      default: { const v = this.u64Shared ??= new BigUint64Array(this.resizable); return Atomics.load(v, at / 8) | (Atomics.load(v, at / 8 + 1) << 64n); }
    }
  }
  writeShared(at, value, bytes) {
    switch (bytes) {
      case 2: Atomics.store(this.u16Shared ??= new Uint16Array(this.resizable), at / 2, Number(value & 0xffffn)); break; case 4: Atomics.store(this.u32Shared ??= new Uint32Array(this.resizable), at / 4, Number(value & 0xffffffffn)); break;
      case 8: Atomics.store(this.u64Shared ??= new BigUint64Array(this.resizable), at / 8, BigInt.asUintN(64, value)); break;
      default: { const v = this.u64Shared ??= new BigUint64Array(this.resizable); Atomics.store(v, at / 8, BigInt.asUintN(64, value)); Atomics.store(v, at / 8 + 1, BigInt.asUintN(64, value >> 64n)); }
    }
  }
  readU32(address) { const at = this.check(address, 4, 'read'); return this.shared === true && (at & 3) === 0 ? Atomics.load(this.u32Shared ??= new Uint32Array(this.resizable), at / 4) : this.dv.getUint32(at, true); }
  writeU32(address, value) { const at = this.check(address, 4, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, 4); if (this.shared === true && (at & 3) === 0) Atomics.store(this.u32Shared ??= new Uint32Array(this.resizable), at / 4, value >>> 0); else this.dv.setUint32(at, value >>> 0, true); this.after(at, 4); }
  // A 32-bit lock word the lab's own lock functions share with the Wasm fast paths (engine/wasm-host.js): with a shared memory, parallel guest Workers take
  // and release the same words with atomic compare-and-exchange while this Worker runs, so a plain read then write here could let two threads own one lock
  // (the owner written last wins, and its unlock then finds another owner). Aligned words use Atomics on a shared memory; everything else is plain.
  /** Compare-and-exchange of the 32-bit word at `address`: stores `value` when it holds `expected`; returns the value it held. */
  cas32(address, expected, value) {
    const at = this.check(address, 4, 'write');
    if (this.shared === true && (at & 3) === 0) { const old = Atomics.compareExchange(this.i32Shared ??= new Int32Array(this.resizable), at / 4, expected | 0, value | 0) >>> 0; if (old === (expected >>> 0)) { if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, 4); this.after(at, 4); } return old; }
    const old = this.dv.getUint32(at, true); if (old === (expected >>> 0)) this.writeU32(address, value); return old;
  }
  /** Compare-and-exchange of 1, 2, 4 or 8 bytes at `address` (BigInt values, unsigned): stores `value` when the memory holds `expected` and returns what it held.
   *  Atomic on a shared memory for an aligned access (the interpreter's store-exclusive, CAS and LSE atomics, against parallel guest Workers); plain otherwise. */
  casN(address, expected, value, bytes) {
    const at = this.check(address, bytes, 'write');
    if (this.shared === true && bytes <= 8 && (at & (bytes - 1)) === 0) {
      const bits = bytes * 8; let old;
      if (bytes === 8) old = BigInt.asUintN(64, Atomics.compareExchange(this.i64Shared ??= new BigInt64Array(this.resizable), at / 8, BigInt.asIntN(64, expected), BigInt.asIntN(64, value)));
      else {
        const view = bytes === 4 ? (this.i32Shared ??= new Int32Array(this.resizable)) : bytes === 2 ? (this.i16Shared ??= new Int16Array(this.resizable)) : (this.i8Shared ??= new Int8Array(this.resizable));
        old = BigInt.asUintN(bits, BigInt(Atomics.compareExchange(view, at / bytes, Number(BigInt.asIntN(bits, expected)), Number(BigInt.asIntN(bits, value)))));
      }
      if (old === BigInt.asUintN(bits, expected)) { if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, bytes); this.after(at, bytes); }
      return old;
    }
    const old = this.read(address, bytes); if (old === expected) this.write(address, value, bytes); return old;
  }
  // 128-bit pair atomics (LDXP / STXP and CASP of two X registers): neither JavaScript nor WebAssembly has a 16-byte atomic, so with a memory shared with
  // parallel guest Workers every 16-byte pair operation, interpreted here or translated (engine/translate.js pairLocked), holds one of the tier's pair locks
  // (a word in the tier's shared state memory, chosen by the address: pairLockIndex) while it reads, compares and writes the two halves. The section is a few
  // loads and stores to an address already checked, so a Worker waiting for it spins only that long. Without a shared memory (or a tier) only one thread runs
  // at a time and no lock is taken (-1).
  /** Takes the pair lock of `address`; returns its index in the tier's Int32Array, or -1 when none is needed. Release with pairUnlock. */
  pairLock(address) {
    const t = this.tier;
    if (this.shared !== true || !t || t.pairLocksAt === undefined) return -1;
    const at = (t.pairLocksAt >> 2) + pairLockIndex(address), i32 = t.i32;
    while (Atomics.compareExchange(i32, at, 0, 1) !== 0) { /* another Worker's section of a few loads and stores */ }
    return at;
  }
  pairUnlock(at) { if (at >= 0) Atomics.store(this.tier.i32, at, 0); }
  /** A full barrier (DMB / DSB) on a memory shared with parallel guest Workers: an atomic read-modify-write orders the plain accesses on both sides of it. */
  fence() { if (this.shared === true) Atomics.or(this.i32Shared ??= new Int32Array(this.resizable), 0, 0); }
  /** An atomic (release) store of 8 bytes on a shared memory, when aligned; plain otherwise. */
  store64(address, value) { this.atomicStore(address, BigInt.asUintN(64, BigInt(value)), 8); }
  /** An atomic load / store of 1, 2, 4 or 8 bytes (BigInt, unsigned) on a shared memory when aligned (the interpreter's LDAR / STLR / LDAXR / LDAPR: ordered against
   *  the parallel guest Workers' accesses, as the release store that publishes what was written before it); plain otherwise. */
  atomicLoad(address, bytes) {
    const at = this.check(address, bytes, 'read');
    if (this.shared !== true || (at & (bytes - 1)) !== 0) return this.read(address, bytes);
    if (bytes === 8) return BigInt.asUintN(64, Atomics.load(this.i64Shared ??= new BigInt64Array(this.resizable), at / 8));
    const view = bytes === 4 ? (this.i32Shared ??= new Int32Array(this.resizable)) : bytes === 2 ? (this.i16Shared ??= new Int16Array(this.resizable)) : (this.i8Shared ??= new Int8Array(this.resizable));
    return BigInt.asUintN(bytes * 8, BigInt(Atomics.load(view, at / bytes)));
  }
  atomicStore(address, value, bytes) {
    const at = this.check(address, bytes, 'write');
    if (this.shared !== true || (at & (bytes - 1)) !== 0) { this.write(address, value, bytes); return; }
    if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, bytes);
    if (bytes === 8) Atomics.store(this.i64Shared ??= new BigInt64Array(this.resizable), at / 8, BigInt.asIntN(64, value));
    else { const view = bytes === 4 ? (this.i32Shared ??= new Int32Array(this.resizable)) : bytes === 2 ? (this.i16Shared ??= new Int16Array(this.resizable)) : (this.i8Shared ??= new Int8Array(this.resizable)); Atomics.store(view, at / bytes, Number(BigInt.asIntN(bytes * 8, value))); }
    this.after(at, bytes);
  }
  /** An atomic load / store of the 32-bit word at `address` (see cas32). */
  load32(address) { const at = this.check(address, 4, 'read'); return this.shared === true && (at & 3) === 0 ? Atomics.load(this.i32Shared ??= new Int32Array(this.resizable), at / 4) >>> 0 : this.dv.getUint32(at, true); }
  store32(address, value) { const at = this.check(address, 4, 'write'); if (this.shared === true && (at & 3) === 0) { if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, 4); Atomics.store(this.i32Shared ??= new Int32Array(this.resizable), at / 4, value | 0); this.after(at, 4); } else this.writeU32(address, value); }
  readPtr(address) { return Number(this.read(address, 8)); } writePtr(address, value) { this.write(address, BigInt(value), 8); }
  // single values for the lab's own functions (libc and the rest): typed reads and writes at an address, little-endian unless `little` is false (network byte order)
  byte(address) { return this.u8[this.check(address, 1, 'read')]; } setByte(address, value) { const at = this.check(address, 1, 'write'); this.written(address, 1); this.u8[at] = value; this.after(at, 1); }
  int16(address) { return this.dv.getInt16(this.check(address, 2, 'read'), true); } setInt16(address, value) { const at = this.check(address, 2, 'write'); this.written(address, 2); this.dv.setInt16(at, value, true); this.after(at, 2); }
  uint16(address, little = true) { return this.dv.getUint16(this.check(address, 2, 'read'), little); } setUint16(address, value, little = true) { const at = this.check(address, 2, 'write'); this.written(address, 2); this.dv.setUint16(at, value, little); this.after(at, 2); }
  int32(address) { return this.dv.getInt32(this.check(address, 4, 'read'), true); } setInt32(address, value) { const at = this.check(address, 4, 'write'); this.written(address, 4); this.dv.setInt32(at, value, true); this.after(at, 4); }
  float32(address) { return this.dv.getFloat32(this.check(address, 4, 'read'), true); } setFloat32(address, value) { const at = this.check(address, 4, 'write'); this.written(address, 4); this.dv.setFloat32(at, value, true); this.after(at, 4); }
  float64(address) { return this.dv.getFloat64(this.check(address, 8, 'read'), true); } setFloat64(address, value) { const at = this.check(address, 8, 'write'); this.written(address, 8); this.dv.setFloat64(at, value, true); this.after(at, 8); }
  written(address, length) { if (this.decodeCache !== undefined) this.decodeCache.writtenAt(address - this.base, length); }
  // Watched ranges (MAP_SHARED mappings, src/arm64/libc.js): a write into one is reported to onWrite(address, length) once it is done, so the file and the other mappings of
  // it see it at once, as one page of memory mapped twice does on a device. The translation tier's stores to watched pages leave to the interpreter, which reports them.
  watch(address, length) {
    const at = address - this.base; this.watchLow = Math.min(this.watchLow, at); this.watchHigh = Math.max(this.watchHigh, at + length);
    (this.watchedPages ??= []).push([Math.floor(at / 4096), Math.ceil((at + length) / 4096)]); this.tier?.watch(Math.floor(at / 4096), Math.ceil((at + length) / 4096));
  }
  after(at, length) { if (at < this.watchHigh && at + length > this.watchLow) this.watched(at, length); }
  watched(at, length) { this.onWrite?.(at + this.base, length); }
  /** Bytes written into a watched range on behalf of another mapping of the same file: no report back (the caller is the report). */
  mirror(address, bytes) { const at = this.check(address, bytes.length, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, bytes.length); this.u8.set(bytes, at); }
  bytes(address, length) { const at = this.check(address, length, 'read'); return this.u8.subarray(at, at + length); }
  copyIn(address, data) { const at = this.check(address, data.length, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, data.length); this.u8.set(data, at); this.after(at, data.length); }
  /** Copies `length` bytes from `src` to `dst` in place (overlapping-safe, zero temporary buffer allocation). */
  move(dst, src, length) {
    if (!length) return;
    const atSrc = this.check(src, length, 'read'), atDst = this.check(dst, length, 'write');
    if (this.decodeCache !== undefined) this.decodeCache.writtenAt(atDst, length);
    this.u8.copyWithin(atDst, atSrc, atSrc + length);
    this.after(atDst, length);
  }
  /**
   * Copies `data` to `address` as copyIn does, for a range the caller knows was never written since the memory was made (a fresh reservation of the address
   * space, which reads as zero): a 64 KiB chunk of `data` that is all zero is not written, so mapping a file there backs only the chunks that hold a nonzero
   * byte (a large zero-filled data section stays unbacked until the program writes it). The destination is not read: on macOS reading an untouched page
   * backs it too. The bytes the program reads are the same as after copyIn.
   */
  copyInFresh(address, data, { skipZeroScan = false } = {}) {
    const at = this.check(address, data.length, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, data.length);
    const CHUNK = 65536, n = data.length;
    if (skipZeroScan || n < 4 * CHUNK) { this.u8.set(data, at); this.after(at, n); return; }
    const aligned = (data.byteOffset & 3) === 0;
    const wordsAll = aligned ? new Int32Array(data.buffer, data.byteOffset, n >>> 2) : null;
    const zero = (from, len) => {
      if (wordsAll && (from & 3) === 0) {
        const w0 = from >>> 2, w = len >>> 2;
        if (w > 0) {
          if (wordsAll[w0] !== 0 || wordsAll[w0 + w - 1] !== 0 || wordsAll[w0 + (w >>> 1)] !== 0) return false;
          for (let k = w0 + 1, endW = w0 + w - 1; k < endW; k++) if (wordsAll[k] !== 0) return false;
        }
        for (let i = from + (w << 2), end = from + len; i < end; i++) if (data[i]) return false;
        return true;
      }
      let i = from; const end = from + len;
      for (; i < end && (data.byteOffset + i) & 3; i++) if (data[i]) return false;
      const w = (end - i) >> 2, v = new Int32Array(data.buffer, data.byteOffset + i, w);
      if (w > 0 && (v[0] !== 0 || v[w - 1] !== 0 || v[w >>> 1] !== 0)) return false;
      for (let k = 1; k < w - 1; k++) if (v[k] !== 0) return false;
      for (i += w * 4; i < end; i++) if (data[i]) return false;
      return true;
    };
    for (let off = 0; off < n; off += CHUNK) { const len = Math.min(CHUNK, n - off); if (!zero(off, len)) this.u8.set(data.subarray(off, off + len), at + off); }
    this.after(at, n);
  }
  /**
   * Zero-fills `length` bytes at `address` (a fresh anonymous mapping over existing pages: MAP_FIXED, MADV_DONTNEED). Pages that were never written already read as zero and are
   * left untouched, so zeroing a large reserved range does not back it: only the 64 KiB chunks that hold a nonzero byte are cleared.
   */
  zero(address, length) {
    const at = this.check(address, length, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, length);
    const CHUNK = 65536, end = at + length;
    let i = at;
    for (; i < end && i % 8; i++) this.u8[i] = 0;
    for (; i + 8 <= end; i += CHUNK) {
      const words = Math.min(CHUNK, end - i) >>> 3, view = new BigUint64Array(this.u8.buffer, i, words);
      let dirty = false; for (let k = 0; k < words; k++) if (view[k] !== 0n) { dirty = true; break; }
      if (dirty) view.fill(0n);
      if (words * 8 < CHUNK) { i += words * 8; break; }
    }
    for (; i < end; i++) this.u8[i] = 0;
    this.after(at, length);
  }
  fill(address, value, length) { const at = this.check(address, length, 'write'); if (this.decodeCache !== undefined) this.decodeCache.writtenAt(at, length); this.u8.fill(value, at, at + length); this.after(at, length); }
  /** Records an immutable read-only __TEXT mapping so a recycled WebAssembly.Memory on a kept Worker can skip re-copying identical pages. */
  notePreservedRO(address, length, sig) {
    if (!this.wasmMemory || this.shared || !sig || !(length > 0)) return;
    const at = address - this.base;
    if (at < 0 || at + length > this.size) return;
    (this.preservedRO ??= new Map()).set(at, { at, len: length, sig });
    this._roList = null; this._roLast = null;
  }
  /** Claims a preserved read-only __TEXT mapping from a recycled WebAssembly.Memory; returns true when the exact bytes are already in place. */
  claimPreservedRO(address, length, sig) {
    if (!this.pendingPreserved || !sig) return false;
    const at = address - this.base, hit = this.pendingPreserved.get(at);
    if (!hit || hit.len !== length || hit.sig !== sig) return false;
    this.pendingPreserved.delete(at);
    (this.preservedRO ??= new Map()).set(at, hit);
    this._roList = null; this._roLast = null;
    return true;
  }
  /** Returns the immutable __TEXT signature covering [at, at + byteLen), or null if not fully inside a preserved RO segment. */
  findPreservedSig(at, byteLen) {
    if (!this.preservedRO || !(byteLen > 0)) return null;
    const end = at + byteLen, last = this._roLast;
    if (last !== null && at >= last.at && end <= last.end) return last.sig;
    let list = this._roList;
    if (list === null) {
      list = [];
      for (const r of this.preservedRO.values()) list.push({ at: r.at, end: r.at + r.len, sig: r.sig });
      list.sort((a, b) => a.at - b.at);
      this._roList = list;
    }
    let lo = 0, hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1, r = list[mid];
      if (at < r.at) hi = mid - 1;
      else if (at >= r.end) lo = mid + 1;
      else { if (end <= r.end) { this._roLast = r; return r.sig; } return null; }
    }
    return null;
  }
  matchesPreservedRO(at, byteLen, sig) {
    return sig !== null && this.findPreservedSig(at, byteLen) === sig;
  }
  /** Zeroes and removes any unclaimed preserved RO entries overlapping [address, address + length). */
  clearPendingPreserved(address, length) {
    if (!this.pendingPreserved || !(length > 0)) return;
    const at = address - this.base, end = at + length;
    for (const [k, r] of this.pendingPreserved) {
      if (r.at < end && r.at + r.len > at) {
        const zEnd = Math.min(r.at + r.len, this.u8.length);
        if (r.at >= 0 && zEnd > r.at) this.u8.fill(0, r.at, zEnd);
        this.pendingPreserved.delete(k);
      }
    }
  }
  /** Drops any preserved RO entry overlapping [at, at + len) (called if a tracked code page is ever written to). */
  dropPreservedAt(at, len) {
    const end = at + len;
    let dropped = false;
    if (this.preservedRO) for (const [k, r] of this.preservedRO) if (r.at < end && r.at + r.len > at) { this.preservedRO.delete(k); this._roList = null; this._roLast = null; this.roEpoch++; dropped = true; }
    if (this.pendingPreserved) for (const [k, r] of this.pendingPreserved) if (r.at < end && r.at + r.len > at) this.pendingPreserved.delete(k);
    if (dropped) this.tier?.dropImmutableAt?.(at, len);
  }
  /** Zeroes any unclaimed preserved RO ranges from a recycled WebAssembly.Memory before guest code executes. */
  finalizeRecycled() {
    if (!this.pendingPreserved) return;
    for (const r of this.pendingPreserved.values()) {
      const end = Math.min(r.at + r.len, this.u8.length);
      if (r.at >= 0 && end > r.at) this.u8.fill(0, r.at, end);
    }
    this.pendingPreserved = null;
  }
  /** Detaches the underlying unshared WebAssembly.Memory for instant reuse on a kept Worker after the process ends. */
  detachForRecycle(usedEnd = this.size, dirtyRanges = null) {
    if (!this.wasmMemory || this.shared) return null;
    const rec = {
      wasmMemory: this.wasmMemory,
      maxBytes: this.maxBytes,
      usedEnd: Math.min(Math.max(0, usedEnd), this.size),
      dirtyRanges: Array.isArray(dirtyRanges) ? dirtyRanges : null,
      preservedRO: this.preservedRO ? [...this.preservedRO.values()] : [],
    };
    this.wasmMemory = null; this.resizable = null; this.u8 = null; this.u32 = null; this.dv = null;
    this.preservedRO = null; this.pendingPreserved = null; this._roList = null; this._roLast = null; this.roEpoch = 0; this.sharedDecode = null;
    return rec;
  }
  cString(address, limit = 1 << 20) { const at = this.check(address, 1, 'read'), stop = Math.min(this.size, at + limit + 1), k = this.u8.subarray(at, stop).indexOf(0); if (k < 0) this.fault(address, stop - at, 'unterminated string read'); return this.u8.subarray(at, at + k); }   // macho adaptation: indexOf (native) instead of a byte loop: objc's and dyld's name lookups call it constantly
}
