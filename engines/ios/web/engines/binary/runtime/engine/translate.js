// The ARM64 translation tier (docs/ARM64-NATIVE.md "Translation tier"): hot code of the app's arm64-v8a libraries is compiled into WebAssembly functions that run over the
// interpreter's own memory and register file, with the interpreter (src/arm64/cpu.js) as the fallback for everything not translated. It changes how fast the library's
// instructions run, never what they do: every translated instruction does exactly what Arm64Cpu.execute does for that word, and the differential tests
// (tests/arm64-translate.test.mjs) run the same code both ways and compare registers, flags and memory.
//
// Shape (the design of browser x86 emulators that emit WebAssembly per hot region):
//  - The guest memory (src/arm64/memory.js) is a WebAssembly memory64 seen by JavaScript through a resizable buffer, so a translated load or store is one WebAssembly access;
//    the tier's own "state" memory holds each CPU's register file slot (X0-X30, SP, V0-V31, NZCV, the instruction count, the exit reason, TPIDR_EL0, the exclusive monitor)
//    and a byte per 4 KiB guest page that marks pages holding decoded or translated code. A CPU's vector registers live in its slot permanently (cpu.vbuf is a view of it);
//    the general registers and flags are copied in when translated code is entered and back when it returns to the interpreter.
//  - A region is the set of basic blocks reachable by direct branches from a hot branch target (a target the interpreter reached `threshold` times), within a window,
//    compiled into one function: a loop over a br_table, so branches inside the region are WebAssembly branches and only a branch out of it returns (a call to a callee
//    in the window, and a return to the instruction after such a call, stay inside). Every basic block start is an entry. Registers are WebAssembly locals inside the function, loaded at its start and stored at its exits.
//  - Exits are precise: an instruction the tier does not translate, an access outside the memory (a segmentation fault), a store into a page holding code, an exhausted
//    budget: the function stores the state as it was before that instruction and returns its address with reason 1, and the interpreter executes it (and faults there, with
//    its usual report). Nothing in a translated function can trap.
//  - Preemption is exact: the caller gives each call the number of instructions it may run (the scheduler's budget, and no further than the instruction where the
//    interpreter's 2^20-instruction heartbeat falls), each block checks it on entry, and the count of executed instructions is added to cpu.steps. Translated code returns
//    to the scheduler exactly where the interpreter would have.
//  - Invalidation: a page's translations and decoded instructions go when the page is written by the interpreter or a lab function (src/arm64/decode-cache.js), when it is
//    mprotect'ed or unmapped, and translated stores to such a page leave the translated code before storing, so the interpreter's write drops them first. Code written or
//    unpacked at run time is decoded again before it runs.
import { decodeBitMasks } from './cpu.js';
import { DecodeCache } from './decode-cache.js';
import { ATOMIC, Code, OP, SIMD, SAT, T, V, moduleBytes, moduleBytesMany, VF, VX, uleb } from './wasm-emit.js';
import { buildWasmHost, WASM_HEAP_BYTES, WASM_GUEST_FALLBACK_BASE, WASM_GUEST_FALLBACK_BYTES, SFALLBACK, HS, WASM_COUNT_AT, WASM_COUNTED_KINDS } from './wasm-host.js';
import { fma as fmaJs, fmaf as fmafJs } from './fma.js';
import { APKError } from './apk-error.js';

const PAGE = 4096, SLOT = 1024, MAX_SLOTS = 256, HEAT_ENTRIES = 1 << 19;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const parsedAppCacheMemo = new WeakMap();
// tierTuning.sweepEvict (Arm64Tier.maybeCompact): the sweep is armed at this share of the caps, armed again after this long under them, needs this long between
// its arming and its run (else up to SWEEP_OVERSHOOT of the caps is let through), and is enough when it leaves the live code under SWEEP_ENOUGH of the caps
const SWEEP_ARM_AT = 0.6, SWEEP_REARM_MS = 5000, SWEEP_MIN_MS = 250, SWEEP_OVERSHOOT = 1.25, SWEEP_ENOUGH = 0.85;
// The pair locks (macho adaptation, parallel guest threads): with a memory shared with parallel guest Workers, every 16-byte pair atomic (LDXP / STXP / CASP of
// two X registers), translated (pairLocked below) or interpreted (engine/memory.js pairLock), holds the lock word of its address in the state memory while it
// reads, compares and writes the two halves: neither WebAssembly nor JavaScript has a 16-byte atomic. One table of PAIR_LOCKS words, after the heap state.
export const PAIR_LOCKS = 256;
/** The pair lock of a guest address (the same in translated code: pairLockAddress): bits of the low 32 bits, 16-byte granules apart. */
export function pairLockIndex(address) { return ((address >>> 4) ^ (address >>> 12)) & (PAIR_LOCKS - 1); }
// The constants of a region that depend on where things are in this process (macho adaptation, the system translation cache): a guest address (an i64 or f64
// constant: a branch target, a return address, an ADR/ADRP result, a literal's address, the pc of an exit), the lab-function stubs' base, the chain cache's place
// in the state memory. compileRegion records their byte offsets in a body when the tier's recordRelocs is set; relocateBody writes other values there.
export const RELOC = { I64: 1, F64: 2, STUBS: 3, HASH_AT: 4 };
const RELOC_OP = { 1: OP.i64_const, 2: OP.f64_const, 3: OP.i64_const, 4: OP.i32_const };
/** The function body `body` with each relocation [offset, kind, value] given value(kind, value) instead (an i64/i32 constant is re-encoded at its own LEB length:
 *  nothing in a function body refers to byte offsets, so the result is the body compileRegion would emit with those values). Throws when an offset does not hold the
 *  constant its kind names. */
export function relocateBody(body, relocs, value) {
  let order = relocs;
  if (relocs.length > 1) {
    let sorted = true;
    for (let i = 1; i < relocs.length; i++) if (relocs[i][0] < relocs[i - 1][0]) { sorted = false; break; }
    if (!sorted) order = [...relocs].sort((a, b) => a[0] - b[0]);
  }
  let at = 0, outPos = 0;
  for (let i = 0; i < order.length; i++) {
    const r = order[i], pos = r[0], kind = r[1], v = r[2];
    if (pos < at || body[pos] !== RELOC_OP[kind]) throw new Error(`relocation at ${pos} (kind ${kind}) does not name a constant of its kind`);
    let end = pos + 1;
    if (kind === RELOC.F64) end += 8; else { while (body[end] & 0x80) end++; end++; }
    if (end > body.length) throw new Error(`relocation at ${pos} runs past the body`);
    const chunk = pos - at;
    ensureRelocScratch(outPos + chunk + 16);
    if (chunk > 0) { relocScratch.set(body.subarray(at, pos), outPos); outPos += chunk; }
    outPos = writeRelocConst(outPos, kind, value(kind, v));
    at = end;
  }
  const tail = body.length - at;
  ensureRelocScratch(outPos + tail);
  if (tail > 0) { relocScratch.set(body.subarray(at), outPos); outPos += tail; }
  return relocScratch.slice(0, outPos);
}
let relocScratch = new Uint8Array(65536);
const relocF64Buf = new ArrayBuffer(8), relocF64View = new DataView(relocF64Buf), relocF64U8 = new Uint8Array(relocF64Buf);
function ensureRelocScratch(need) {
  if (need <= relocScratch.length) return;
  let len = relocScratch.length;
  while (len < need) len *= 2;
  const next = new Uint8Array(len);
  next.set(relocScratch);
  relocScratch = next;
}
function writeSlebScratch(outPos, val) {
  ensureRelocScratch(outPos + 12);
  if (typeof val === 'number' && Number.isSafeInteger(val)) {
    if (val >= -64 && val <= 63) { relocScratch[outPos++] = val & 0x7f; return outPos; }
    let v = val;
    for (;;) {
      const q = Math.floor(v / 128), byte = v - q * 128; v = q;
      const done = (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40));
      relocScratch[outPos++] = done ? byte : byte | 0x80;
      if (done) return outPos;
    }
  }
  let v = BigInt.asIntN(64, BigInt(val));
  for (;;) {
    const byte = Number(v & 0x7fn); v >>= 7n;
    const done = (v === 0n && !(byte & 0x40)) || (v === -1n && (byte & 0x40));
    relocScratch[outPos++] = done ? byte : byte | 0x80;
    if (done) return outPos;
  }
}
function writeRelocConst(outPos, kind, nv) {
  ensureRelocScratch(outPos + 12);
  if (kind === RELOC.F64) {
    relocScratch[outPos++] = OP.f64_const;
    relocF64View.setFloat64(0, nv, true);
    relocScratch.set(relocF64U8, outPos);
    return outPos + 8;
  }
  if (kind === RELOC.HASH_AT) {
    relocScratch[outPos++] = OP.i32_const;
    const v = typeof nv === 'number' && Number.isInteger(nv) ? (nv | 0) : Number(BigInt.asIntN(32, BigInt(nv)));
    return writeSlebScratch(outPos, v);
  }
  relocScratch[outPos++] = OP.i64_const;
  const v = typeof nv === 'number' && Number.isSafeInteger(nv) && nv >= 0 ? nv : BigInt.asIntN(64, BigInt.asUintN(64, BigInt(nv)));
  return writeSlebScratch(outPos, v);
}
/** Streaming relocation directly from an encoded relocation table without allocating intermediate tuples. */
export function relocateEncodedBody(record, codeLen, origin, value) {
  let rt = codeLen, rEnd = record.length, last = 0, at = 0, outPos = 0;
  const bodyLen = codeLen;
  while (rt < rEnd) {
    let delta = 0, m = 1, b;
    do { if (rt >= rEnd) throw new Error('relocations run past their table'); b = record[rt++]; delta += (b & 127) * m; m *= 128; } while (b & 128);
    const pos = last + delta; last = pos;
    if (rt >= rEnd) throw new Error('relocations run past their table');
    const kind = record[rt++];
    if (!RELOC_OP[kind]) throw new Error(`relocation kind ${kind} is not one`);
    let v = 0;
    if (kind === RELOC.I64 || kind === RELOC.F64) {
      let sv = 0, sm = 1, sb;
      do { if (rt >= rEnd) throw new Error('relocations run past their table'); sb = record[rt++]; sv += (sb & 127) * sm; sm *= 128; } while (sb & 128);
      v = origin + (sb & 64 ? sv - sm : sv);
    }
    if (pos < at || record[pos] !== RELOC_OP[kind]) throw new Error(`relocation at ${pos} (kind ${kind}) does not name a constant of its kind`);
    let end = pos + 1;
    if (kind === RELOC.F64) end += 8; else { while (record[end] & 0x80 && end < bodyLen) end++; end++; }
    if (end > bodyLen) throw new Error(`relocation at ${pos} runs past the body`);
    const chunk = pos - at;
    ensureRelocScratch(outPos + chunk + 16);
    if (chunk > 0) {
      if (chunk <= 24) { for (let k = at; k < pos; k++) relocScratch[outPos++] = record[k]; }
      else { relocScratch.set(record.subarray(at, pos), outPos); outPos += chunk; }
    }
    outPos = writeRelocConst(outPos, kind, value(kind, v));
    at = end;
  }
  const tail = bodyLen - at;
  ensureRelocScratch(outPos + tail);
  if (tail > 0) {
    if (tail <= 24) { for (let k = at; k < bodyLen; k++) relocScratch[outPos++] = record[k]; }
    else { relocScratch.set(record.subarray(at, bodyLen), outPos); outPos += tail; }
  }
  return relocScratch.slice(0, outPos);
}
/** Fast direct relocation for shipped system cache records (no per-region callback closure). */
function relocateSystemBody(record, codeLen, origin, imageBase, stubsBase, hashAt) {
  let rt = codeLen, rEnd = record.length, last = 0, at = 0, outPos = 0;
  const bodyLen = codeLen;
  while (rt < rEnd) {
    let delta = 0, m = 1, b;
    do { if (rt >= rEnd) throw new Error('relocations run past their table'); b = record[rt++]; delta += (b & 127) * m; m *= 128; } while (b & 128);
    const pos = last + delta; last = pos;
    if (rt >= rEnd) throw new Error('relocations run past their table');
    const kind = record[rt++];
    if (!RELOC_OP[kind]) throw new Error(`relocation kind ${kind} is not one`);
    let nv;
    if (kind === RELOC.I64 || kind === RELOC.F64) {
      let sv = 0, sm = 1, sb;
      do { if (rt >= rEnd) throw new Error('relocations run past their table'); sb = record[rt++]; sv += (sb & 127) * sm; sm *= 128; } while (sb & 128);
      nv = imageBase + origin + (sb & 64 ? sv - sm : sv);
    } else if (kind === RELOC.STUBS) {
      if (!stubsBase) throw new Error('the lab functions\' stubs are not mapped');
      nv = stubsBase;
    } else {
      nv = hashAt;
    }
    if (pos < at || record[pos] !== RELOC_OP[kind]) throw new Error(`relocation at ${pos} (kind ${kind}) does not name a constant of its kind`);
    let end = pos + 1;
    if (kind === RELOC.F64) end += 8; else { while (record[end] & 0x80 && end < bodyLen) end++; end++; }
    if (end > bodyLen) throw new Error(`relocation at ${pos} runs past the body`);
    const chunk = pos - at;
    ensureRelocScratch(outPos + chunk + 16);
    if (chunk > 0) {
      if (chunk <= 24) { for (let k = at; k < pos; k++) relocScratch[outPos++] = record[k]; }
      else { relocScratch.set(record.subarray(at, pos), outPos); outPos += chunk; }
    }
    outPos = writeRelocConst(outPos, kind, nv);
    at = end;
  }
  const tail = bodyLen - at;
  ensureRelocScratch(outPos + tail);
  if (tail > 0) {
    if (tail <= 24) { for (let k = at; k < bodyLen; k++) relocScratch[outPos++] = record[k]; }
    else { relocScratch.set(record.subarray(at, bodyLen), outPos); outPos += tail; }
  }
  return relocScratch.slice(0, outPos);
}
function systemKeyOf({ baseN, hostBase, host, chain, hashWays, hashSets, shared = false, pairLocksDelta = 0 }) {
  const { batch, syncBatch, budgetHold, wasmLibc, asyncCompile, warmThreshold, adaptiveLargeThreshold, prefetchBatches, bootPrefetchBatches, maxRegions, maxCompiledBytes, maxKeptBytes, cacheStubShare, sysReoffer, sysPrefetchBound, sysSpecLazy, keepAcrossReset, resetBackoff, sysWarm, sysLateWarm, sysLateWarmAhead, monoEnter, casp, simdShiftV, simdFma, sweepEvict, idleWarm, exitHist, ...tuning } = tierTuning;
  void syncBatch; void idleWarm; void exitHist; void sweepEvict; void monoEnter; void casp; void simdShiftV; void simdFma; void sysSpecLazy; void keepAcrossReset; void resetBackoff; void sysWarm; void sysLateWarm; void sysLateWarmAhead; void batch; void budgetHold; void wasmLibc; void asyncCompile; void warmThreshold; void adaptiveLargeThreshold; void prefetchBatches; void bootPrefetchBatches; void maxRegions; void maxCompiledBytes; void maxKeptBytes; void cacheStubShare; void sysReoffer; void sysPrefetchBound;
  return JSON.stringify({ v: TIER_VERSION, tuning, base: baseN, hostBase: host ? hostBase : 0, host: !!host, chain, hashWays, hashSets, ...(shared ? { shared: 4, pairLocks: pairLocksDelta } : {}) });
}
/** The key of an app batch's compiled module (compiledModules.byBatch, the embedder's persistent moduleCache): content-addressed. Two 32-bit lanes over the
 *  tier's cache key, the module options and, for each region in order, its first address, its instruction checksum and EVERY BYTE of its function body, so
 *  a stored module is found only for the bodies it was compiled from. The earlier key (fnv36 of the key, the addresses and the checksums: 32 bits) found a
 *  module of other bodies on a hash collision, and a module of another build's code generation for the same instructions; both were installed unchecked. */
export function appBatchKey(prefix, group) {
  let a = 0x811c9dc5, b = 0x9e3779b9, n = 0;
  const str = s => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = (Math.imul(b ^ c, 0x85ebca6b) + a) >>> 0; } };
  str(prefix);
  for (const r of group) {
    str(`|${r.spans[0][0].toString(16)}_${r.sum}_${r.bytes?.length ?? -1}|`);
    const u8 = r.bytes; if (!u8) continue; n += u8.length;
    const words = u8.length >>> 2, aligned = (u8.byteOffset & 3) === 0, w32 = aligned ? new Uint32Array(u8.buffer, u8.byteOffset, words) : null;
    for (let i = 0; i < words; i++) {
      const w = w32 ? w32[i] : (u8[4 * i] | (u8[4 * i + 1] << 8) | (u8[4 * i + 2] << 16) | (u8[4 * i + 3] << 24)) >>> 0;
      a = Math.imul(a ^ w, 0x01000193) >>> 0; b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
    }
    for (let i = words * 4; i < u8.length; i++) { a = Math.imul(a ^ u8[i], 0x01000193) >>> 0; b = (Math.imul(b ^ u8[i], 0x85ebca6b) + a) >>> 0; }
  }
  return `app:${a.toString(36)}_${b.toString(36)}_${n.toString(36)}`;
}
export function fnv36(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0; return h.toString(36); }
const sysBatchPrefixMemo = new Map();
export function computeSystemBatchKey(sysKey, hashAt, stubsBase, lazy, group) {
  const pKey = `${sysKey}:${hashAt}:${stubsBase}:${lazy ? 1 : 0}`;
  let pair = sysBatchPrefixMemo.get(pKey);
  if (pair === undefined) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < pKey.length; i++) {
      const ch = pKey.charCodeAt(i);
      a = Math.imul(a ^ ch, 0x01000193) >>> 0;
      b = (Math.imul(b ^ ch, 0x85ebca6b) + a) >>> 0;
    }
    pair = [a, b];
    if (sysBatchPrefixMemo.size >= 64) sysBatchPrefixMemo.clear();
    sysBatchPrefixMemo.set(pKey, pair);
  }
  let a = pair[0], b = pair[1];
  for (let i = 0; i < group.length; i++) {
    const r = group[i];
    const ib = r.imageBase, pc0 = r.spans ? r.spans[0][0] : (ib + (r.spanData ? r.spanData[r.spanOff] : r.relSpans[0][0]));
    const ibLo = ib >>> 0, ibHi = Math.floor(ib / 4294967296) >>> 0;
    const pcLo = pc0 >>> 0, pcHi = Math.floor(pc0 / 4294967296) >>> 0;
    a = Math.imul(a ^ ibLo, 0x01000193) >>> 0; b = (Math.imul(b ^ ibHi, 0x85ebca6b) + a) >>> 0;
    a = Math.imul(a ^ pcLo, 0x01000193) >>> 0; b = (Math.imul(b ^ pcHi, 0x85ebca6b) + a) >>> 0;
    const sum = r.sum;
    for (let k = 0; k < sum.length; k++) {
      const ch = sum.charCodeAt(k);
      a = Math.imul(a ^ ch, 0x01000193) >>> 0;
      b = (Math.imul(b ^ ch, 0x85ebca6b) + a) >>> 0;
    }
  }
  return `sys:${a.toString(36)}_${b.toString(36)}`;
}
export function defaultSystemTierLayout(maxBytes = 4 * 1024 * 1024 * 1024, { baseN = 0xfff00000, stubsBase = 0x102210000, hostBase = 0x7f0000000000 } = {}) {
  const maxGuestPages = Math.ceil(maxBytes / 65536);
  const bitmapBytes = Math.ceil(maxBytes / PAGE) + 16;
  const slotsAt = Math.ceil(bitmapBytes / SLOT) * SLOT;
  const chain = tierTuning.chain !== false && tailCallsSupported();
  const hashAt = slotsAt + MAX_SLOTS * SLOT;
  const entries = 2 ** Math.round(Math.log2(Math.max(1024, Number(tierTuning.hashEntries) || 65536)));
  const hashWays = tierTuning.hashWays === 2 ? 2 : 1;
  const hashSets = entries / hashWays;
  const hostKindAt = hashAt + entries * 8;
  const lockWaitersAt = hostKindAt + 65536;
  const defaultZoneAt = lockWaitersAt + 8;
  const heapStateAt = defaultZoneAt + 16;
  const maxStatePages = Math.ceil((heapStateAt + WASM_HEAP_BYTES + WASM_GUEST_FALLBACK_BYTES + 16) / 65536);
  const host = tierTuning.host !== false;
  const helperCfg = { chain, shared: false, hashAt, hashSets, hashWays, baseN, host: host ? { hostBase, stubsBase } : null };
  const moduleOptions = { table: chain, host, fma: true, shared: false, maxGuestPages, maxStatePages, helpers: helpersOf(helperCfg) };
  const systemKey = systemKeyOf({ baseN, hostBase, host, chain, hashWays, hashSets, shared: false });
  const lazy = tierTuning.sysSpecLazy !== false;
  const batch = Math.max(1, tierTuning.batch ?? 64);
  const envSig = `${baseN}:${hashAt}:${host ? stubsBase : 0}:${host ? hostBase : 0}:0:0:${chain ? 1 : 0}:${hashWays}:${hashSets}`;
  return { baseN, stubsBase, hostBase, hashAt, hashWays, hashSets, chain, envSig, maxGuestPages, maxStatePages, moduleOptions, systemKey, lazy, batch };
}
/** Relocates a packed batch of shipped system cache records and builds their Wasm module bytes (used by background compiler Workers). */
export function compileSystemBatch(packed, meta, { stubsBase, hashAt, moduleOptions, keepBodies = false }) {
  const n = meta.length, bodies = new Array(n);
  for (let i = 0; i < n; i++) {
    const m = meta[i];
    bodies[i] = relocateSystemBody(packed.subarray(m[0], m[0] + m[1]), m[2], m[3], m[4], stubsBase, hashAt);
  }
  const wasmBytes = moduleBytesMany(null, bodies, moduleOptions);
  return { wasmBytes, bodies: keepBodies ? bodies : null };
}
const parsedTierBlobs = new WeakMap();
/** A system-cache blob: [u32 header length][JSON header][bodies]; the header's `regions` give each body's length in order. { head, bodies }, or { error } naming why it is not one. */
export function readTierBlob(blob) {
  const u8 = blob instanceof Uint8Array ? blob : ArrayBuffer.isView(blob) ? new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength) : blob instanceof ArrayBuffer ? new Uint8Array(blob) : null;
  if (!u8 || u8.length < 4) return { error: `not a cache blob (${u8 ? `${u8.length} bytes` : typeof blob})` };
  if (blob instanceof Uint8Array) {
    const cached = parsedTierBlobs.get(blob);
    if (cached !== undefined) return cached;
  }
  const jl = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true); if (4 + jl > u8.length) return { error: `its header (${jl} bytes) runs past the blob (${u8.length} bytes)` };
  let head; try { head = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + jl))); } catch (e) { return { error: `its header is not JSON (${e.message})` }; }
  if (!head || typeof head !== 'object' || !Array.isArray(head.regions)) return { error: 'its header has no region list' };
  const bodies = []; let at = 4 + jl;
  for (const [i, r] of head.regions.entries()) { if (!r || !Number.isInteger(r.length) || r.length < 0 || at + r.length > u8.length) return { error: `region ${i} of ${head.regions.length} runs past the blob` }; bodies.push(u8.subarray(at, at + r.length)); at += r.length; }
  const out = { head, bodies };
  if (blob instanceof Uint8Array) parsedTierBlobs.set(blob, out);
  return out;
}
/** A region's relocations as bytes: per relocation the offset's distance from the previous one (unsigned LEB), the kind (a byte) and, for a guest address, its
 *  distance from `origin` (signed LEB; the image offset of the region's first instruction). */
export function encodeRelocs(relocs, origin) {
  const out = [], u = v => { do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b |= 128; out.push(b); } while (v > 0); }, sv = v => { for (;;) { const b = ((v % 128) + 128) % 128; v = (v - b) / 128; const done = (v === 0 && !(b & 64)) || (v === -1 && (b & 64)); out.push(done ? b : b | 128); if (done) return; } };
  let last = 0; for (const [pos, kind, v] of [...relocs].sort((a, b) => a[0] - b[0])) { u(pos - last); last = pos; out.push(kind); if (kind === RELOC.I64 || kind === RELOC.F64) sv(v - origin); }
  return Uint8Array.from(out);
}
export function decodeRelocs(bytes, origin) {
  const relocs = []; let at = 0, last = 0;
  const u = () => { let v = 0, m = 1, b; do { if (at >= bytes.length) throw new Error('relocations run past their table'); b = bytes[at++]; v += (b & 127) * m; m *= 128; } while (b & 128); return v; };
  const sv = () => { let v = 0, m = 1, b; do { if (at >= bytes.length) throw new Error('relocations run past their table'); b = bytes[at++]; v += (b & 127) * m; m *= 128; } while (b & 128); return b & 64 ? v - m : v; };
  while (at < bytes.length) { const pos = last + u(); last = pos; const kind = bytes[at++]; if (!RELOC_OP[kind]) throw new Error(`relocation kind ${kind} is not one`); relocs.push([pos, kind, kind === RELOC.I64 || kind === RELOC.F64 ? origin + sv() : 0]); }
  return relocs;
}
export function writeTierBlob(head, bodies) {
  const h = new TextEncoder().encode(JSON.stringify(head)), total = 4 + h.length + bodies.reduce((n, p) => n + p.length, 0), out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, h.length, true); out.set(h, 4); let at = 4 + h.length; for (const p of bodies) { out.set(p, at); at += p.length; }
  return out;
}
// slot layout (bytes from the slot's start)
const SX = 0, SV = 256, SN = 768, SZ = 772, SC = 776, SVF = 780, SCNT = 784, SREASON = 788, STPIDR = 792, SEXCL = 800, SEXCLV = 808, SLAST = 816, STPIDRRO = 832, SDIRTY = 840, SINFL = 848, SALLOW0 = 852;
const SFPCRX = 856, SFPFLAGS = 860, SEXCLVAL = 864;   // SEXCLVAL: value loaded by LDXR for lock-free atomic STXR cmpxchg in shared-memory mode
const SEXCLVAL2 = 960, SNEXT = 1008;   // SNEXT (budgetEdges, the f64 after engine/wasm-host.js WASM_COUNT_AT's counters): the pc a region function is entered at (JavaScript and the exit helper write it before a call), which a region that refuses its entry returns   // the second value an LDXP loaded (shared-memory mode: STXP stores only when the memory still holds both); after SCOUNT's counters
if (SNEXT < WASM_COUNT_AT + 4 * WASM_COUNTED_KINDS.length || SNEXT + 8 > SLOT) throw new Error('translate.js slot layout: SNEXT overlaps the Wasm host counters or leaves the slot');
// function locals: params S (slot), entry (block index), allowed (instructions); X0..X30 and SP; i64 temps; flags; count; reason; i32 temps; next pc
const P_S = 0, P_ENTRY = 1, P_ALLOWED = 2, X = n => 3 + n, T0 = 35, T1 = 36, T2 = 37, T3 = 38, T4 = 39, T5 = 40, T6 = 41, TO = 42;
const LN = 43, LZ = 44, LC = 45, LV = 46, CNT = 47, REASON = 48, U0 = 49, U1 = 50, U2 = 51, NPC = 53;
const LOCALS = [[40, T.i64], [10, T.i32], [1, T.i64], [2, T.f64], [2, T.f32], [14, T.f64], [1, T.v128], [2, T.i64], [1, T.i32], [4, T.i64], [2, T.i64]];   // ... the last four: the access groups' (memGroups, GL)   // i64 NPC; f64 F0, F1; f32 G0, G1 (the scalar FP forms: macho adaptation); f64 FA..FZ (the fused multiply-adds and the precise mode's checks)
const LOCAL_TYPE = (() => { const t = new Uint8Array(96); let idx = 3; for (const [cnt, ty] of LOCALS) for (let i = 0; i < cnt; i++) t[idx++] = ty; return t; })();
const COMPACT_TYPES = [T.i64, T.i32, T.f64, T.f32, T.v128];
const _usedLocals = new Uint8Array(96), _remapLocals = new Uint8Array(96);
function packRegionLocals(pro, e, epi) {
  _usedLocals.fill(0);
  const parts = [pro, e, epi];
  for (let p = 0; p < 3; p++) {
    const b = parts[p]._buf, refs = parts[p].localRefs;
    for (let i = 0; i < refs.length; i++) _usedLocals[b[refs[i]]] = 1;
  }
  const groups = [];
  let next = 3;
  for (let ti = 0; ti < COMPACT_TYPES.length; ti++) {
    const ty = COMPACT_TYPES[ti];
    let cnt = 0;
    for (let id = 3; id < 82; id++) if (_usedLocals[id] && LOCAL_TYPE[id] === ty) { _remapLocals[id] = next++; cnt++; }
    if (cnt > 0) groups.push(cnt, ty);
  }
  for (let p = 0; p < 3; p++) {
    const b = parts[p]._buf, refs = parts[p].localRefs;
    for (let i = 0; i < refs.length; i++) { const pos = refs[i]; b[pos] = _remapLocals[b[pos]]; }
  }
  const head = new Uint8Array(1 + groups.length);
  head[0] = groups.length >> 1;
  for (let i = 0; i < groups.length; i++) head[1 + i] = groups[i];
  return head;
}
const F0 = 54, F1 = 55, G0 = 56, G1 = 57;
const FA = 58, FB = 59, FC = 60, FPR = 61, FAH = 62, FAL = 63, FBH = 64, FBL = 65, FUL = 66, FTH = 67, FTL = 68, FS = 69, FE = 70, FZ = 71, VT0 = 72;
const EXIT = 0, TOP = 1;   // label positions
// lazy flags (tierTuning.lazyFlags): a flag-setting add, subtract or logical instruction keeps its operands (LFA, LFB) and its kind (LFK) instead of computing
// N, Z, C and V; a condition reads them fused (a SUBS / CMP and a B.cond or CSEL become one compare), and the four flags are made only where something reads
// them without knowing the kind (materialize). LFK 0: the flags are the eager LN, LZ, LC, LV. The slot holds them at SFK, SFA, SFB next to SN..SVF; syncOut makes the flags.
const LFA = 73, LFB = 74, LFK = 75, SFA = 872, SFB = 880, SFK = 888;
const K_ADD64 = 1, K_SUB64 = 2, K_ADD32 = 3, K_SUB32 = 4, K_LOGIC64 = 5, K_LOGIC32 = 6;
/** N, Z, C, V (bits 3..0) of a lazy kind and its operands (BigInt), as the interpreter has them: the JavaScript side of materialize (syncOut). */
export function lazyNzcv(kind, a, b) {
  const w = kind === K_ADD32 || kind === K_SUB32 || kind === K_LOGIC32 ? 32 : 64, mask = w === 64 ? M64 : M32, top = BigInt(w - 1);
  a &= mask; b &= mask;
  let r, c = 0n, v = 0n;
  if (kind === K_LOGIC64 || kind === K_LOGIC32) r = a;
  else if (kind === K_ADD64 || kind === K_ADD32) { r = (a + b) & mask; c = r < a ? 1n : 0n; v = ((a ^ r) & (b ^ r)) >> top & 1n; }
  else { r = (a - b) & mask; c = a >= b ? 1n : 0n; v = ((a ^ b) & (a ^ r)) >> top & 1n; }
  return Number((r >> top & 1n) << 3n | (r === 0n ? 4n : 0n) | c << 1n | v);
}
/** The same from the operands' 32-bit halves (unsigned Numbers, as the slot's i32 view has them): no BigInt per exit (syncOut). tests/tier8.test.mjs checks
 *  it against lazyNzcv. */
export function lazyNzcvWords(kind, alo, ahi, blo, bhi) {
  if (kind === K_ADD32 || kind === K_SUB32 || kind === K_LOGIC32) {
    let r, c = 0, v = 0;
    if (kind === K_LOGIC32) r = alo;
    else if (kind === K_ADD32) { const s = alo + blo; r = s >>> 0; c = s > 0xffffffff ? 1 : 0; v = ((alo ^ r) & (blo ^ r)) >>> 31; }
    else { r = (alo - blo) >>> 0; c = alo >= blo ? 1 : 0; v = ((alo ^ blo) & (alo ^ r)) >>> 31; }
    return (r >>> 31) << 3 | (r === 0 ? 4 : 0) | c << 1 | v;
  }
  let rlo, rhi, c = 0, v = 0;
  if (kind === K_LOGIC64) { rlo = alo; rhi = ahi; }
  else if (kind === K_ADD64) { const lo = alo + blo, hi = ahi + bhi + (lo > 0xffffffff ? 1 : 0); rlo = lo >>> 0; rhi = hi >>> 0; c = hi > 0xffffffff ? 1 : 0; v = ((ahi ^ rhi) & (bhi ^ rhi)) >>> 31; }
  else { const lo = alo - blo; rlo = lo >>> 0; rhi = (ahi - bhi - (lo < 0 ? 1 : 0)) >>> 0; c = ahi > bhi || (ahi === bhi && alo >= blo) ? 1 : 0; v = ((ahi ^ bhi) & (ahi ^ rhi)) >>> 31; }
  return (rhi >>> 31) << 3 | (rlo === 0 && rhi === 0 ? 4 : 0) | c << 1 | v;
}
// instrumentation (tierTuning.countTransitions, off by default; tools/perf-study.mjs --transitions): per-slot i32 counters of how translated code leaves a block
// for another region, and of the register traffic of region entries and exits. The kind of the last exit is kept at SKIND for the chained count.
const SKIND = 892, SCOUNT = 896;
export const TRANSITION_KINDS = ['exit: direct branch or call out of the region', 'exit: RET', 'exit: BR X16/X17', 'exit: BLR', 'exit: BR (other)', 'RET to a return point in the region',
  'chained: direct', 'chained: RET', 'chained: BR X16/X17', 'chained: BLR', 'chained: BR (other)', 'lab function (fast path)', 'register stores at exits', 'register loads at entries', 'region entries'];
const counted = (c, k, v = 1) => { if (tierTuning.countTransitions) c.get(P_S).get(P_S).mem(OP.i32_load, 1, SCOUNT + 4 * k).i32(v).op(OP.i32_add).mem(OP.i32_store, 1, SCOUNT + 4 * k); return c; };
const popcount = m => { let c = 0; for (m >>>= 0; m; m &= m - 1) c++; return c; };
const M32 = 0xffffffffn, M64 = (1n << 64n) - 1n, MIN64 = -(1n << 63n);
// region shape and hotness (macho adaptation: tunable, see TUNING.md / tools/stats.mjs; the defaults are the Android lab's)
// The chaining cache entry of a shared tier (parallel guest Workers): word 0 is the tag, the target's key + 1 in its low CHAIN_KEY_BITS bits (a key is an offset in
// the guest window, below 2^34) and above them a check of word 1 (the table index, and the block in the high half); see chainTag and the region epilogue.
const CHAIN_KEY_BITS = 35, CHAIN_KEY_MASK = (1n << 35n) - 1n, CHAIN_MUL_TABLE = 0x9e3779b1 | 0, CHAIN_MUL_BLOCK = 0x85ebca77 | 0;
const chainCheck = (table, block) => ((Math.imul(table, CHAIN_MUL_TABLE) + Math.imul(block, CHAIN_MUL_BLOCK)) >>> 0) >>> 3;
const chainTag = (key, table, block) => BigInt(key + 1) | (BigInt(chainCheck(table, block)) << 35n);
export const TIER_VERSION = 'macho-tier-14';   // bump when the emitted code changes: a persistent cache from another version is never used (importCache names it)
// what an app's own translation cache holds (cacheKey only; the shipped system cache's key is unchanged): 2, only the regions that ran (sysSpecLazy). A cache
// saved before held every shipped region compiled ahead of need as well (about 4x the regions of what ran, each compiled again on every warm visit): not read
export const APP_CACHE_SET = 2;
export const tierTuning = { chain: true, host: true, resume: true, threshold: 64, window: 32 * 1024, maxInsns: 2000, maxBlocks: 64, executedOnly: true, intraFuncCold: true, batch: 128, syncBatch: 4,
  // macho-tier-7 (PERFORMANCE-STUDY.md rows 1, 5, 9; each measured, and each checked by the differential tests before its default went on; false / the old value gives the earlier tier):
  hashEntries: 1 << 18, hashWays: 2,   // the chain cache: entries (a power of two) and ways (1 direct-mapped, 2 two-way set-associative); was 65536 x 1. Measured (Node, showcase / 10-realistic): JS-to-wasm calls per entry 10.2 / 6.1 at 64K x 1, 5.1 / 2.5 at 256K x 1, 2.6 / 2.0 at 1M x 1, 1.9 / 1.2 at 256K x 2 (4 MiB)
  fpFused: true,         // FMADD / FMSUB / FNMADD / FNMSUB translated (one rounding, as engine/fma.js)
  simdMore: true,        // FMAXNM / FMINNM (scalar), XTN, the across-lanes and pairwise forms, the long / wide forms, int <-> float conversions in vector registers, FP max / min (vector)
  // macho-tier-8 (calls, returns, flags and memory checks; tests/tier8.test.mjs checks each against the interpreter, on and off):
  leanExit: true,        // a region's exit no longer keeps the dirty-register mask in the slot, and stores the reason only when it returns to JavaScript (not on a chained call)
  memCheck: true,        // no TBI mask on an address whose base cannot carry a tag in practice (SP, ADRP's register in the block, a literal): Emitter.access
  lazyFlags: true,       // flag-setting add / subtract / logical instructions keep their operands; conditions read them fused (LFK, LFA, LFB)
  sharedBails: true,     // one exit sequence per block for its bails (compileRegion)
  stubInline: true,      // a call or jump to a linker stub (ADRP / LDR / BR X16) outside the window takes the stub's instructions into the region (discover, isStub)
  returnPrune: true,     // an indirect branch compares its target only with the return points it can land on, as i64, and a lab function's path is emitted once (returnPoints)
  heatTable: true,       // hotness counted in a fixed table of counters instead of a Map cleared at 200 000 addresses (a large app kept losing its counts)
  budgetHold: true,      // a stop at a block longer than what is left of the allowance (the slice's end, the heartbeat) hands the rest of the allowance to the interpreter instead of one entry and exit per instruction up to it (Arm64Tier.enter)
  fpPreciseTier: true,   // with the precise floating-point mode armed, only the floating-point arithmetic is the interpreter's (not every instruction of the SIMD and FP group), and the common scalar forms stay translated with FPSR's flags computed exactly while FPCR is the default
  wasmLibc: true,        // pure-Wasm fast path for hot libSystem functions (memcpy, memmove, memset, bzero, memcmp, strlen, malloc/calloc/free, pthread_mutex, __chkstk_darwin, pthread_getspecific, uncontended os_unfair_lock)
  asyncCompile: true,    // compile batches and cache prefetches in parallel on V8's background WebAssembly thread pool (launchSliced only; sync launch stays synchronous)
  warmThreshold: 64,     // runtime hotness threshold (keeps threshold: 64 in cacheKey/systemKey so shipped .tcache blobs stay valid).
  adaptiveLargeThreshold: true,   // when true and warmThreshold === 64, raises effective threshold to 96 on >=80 MiB images (lean Node/CLI RAM); worker.mjs can opt out
  prefetchBatches: 1,   // parallel WebAssembly.compile batches prefetched ahead in fromSystemCache / fromCache
  bootPrefetchBatches: 1,   // lean async compile pipeline before frame 1 (worker.mjs sets 0 on large browser apps; not in cacheKey/systemKey)
  sysWarm: 5,            // minimum executions before compiling a shipped launch-part region on large UI images (>=512 imported regions); worker.mjs tunes higher for lean browser RAM (not in cacheKey/systemKey)
  maxRegions: 24000,     // soft cap on live compiled Wasm regions: resetting the code cache at a safe slice boundary lets V8 GC cold boot/initializer Wasm modules on huge apps (0 = unbounded)
  maxCompiledBytes: 20 * 1024 * 1024,   // soft cap on live compiled Wasm bytecode bytes (0 = unbounded); resetBackoff still scales up to 80 MiB for massive apps
  maxKeptBytes: 6 * 1024 * 1024,        // cap on raw function bodies retained in JS heap for persistent translation cache export
  sysReoffer: true,      // after a code-cache reset the shipped system cache's records are offered again (resetCodeCache); off: they were gone for the run
  sysPrefetchBound: true,   // shipped system regions compiled ahead of need only while the live code is under half the caps (prefetchSystemCache)
  sysSpecLazy: true,     // a shipped system region compiled ahead of need (prefetchSystemCache, the rest of fromSystemCache's batch) is speculative until its entry is first
                         // reached: its chain-cache entries are published then (Arm64Tier.reached), so every first entry, from the interpreter or from another region,
                         // passes entryKnown, and the app's own cache (exportCache) takes only the regions that ran. The emitted code is the same (not in a key)
  sysLateWarm: 16,       // a region of a later part of the shipped system cache (the interaction part, imported after the first frame: importSystemCache's `late`)
                         // runs translated only once its entry has been reached this many times (hotness counted as for code not translated yet); until then the
                         // interpreter runs it, as without the part, and when hot it is the shipped body (compiled ahead, or alone on this thread), not a translation.
                         // A first tap reaches over a thousand such regions once each: entering each one translated (its function compiled on its first call) cost
                         // the tap more than interpreting them (03-counter's first tap 86 -> 113 ms). 0: used when first reached, as a launch part's region is
                         // (BRINGUP-LOG.md round 50). Not in a key: the emitted code is the same
  sysLateWarmAhead: 2,   // the same threshold for a later part's region already compiled ahead (speculative, entryKnown: entering it costs no compile on this
                         // thread, only its function's first call and the tier's entry and exit); null: sysLateWarm. Chrome, 13-navigation-deep, 5 interleaved
                         // runs each: push again first change 42 -> 30 ms (round 49's ungated 32), first push 110 -> 101 ms, first tap 52 / 55 ms and its
                         // settled frame 602 / 598 ms (0 made the tap 62 ms). ?engine-query=tune=sysLateWarmAhead:N. Not in a key
  resetBackoff: 2,       // when a reset of the code cache follows the previous one within 2 s of wall time (the live code outgrew the caps at once: the next reset
                         // comes as soon as the working set is compiled again, and each one re-warms, re-translates and re-compiles it), this tier's caps double, up
                         // to this many times (0: off, the caps are fixed). Measured with maxCompiledBytes 8 MiB on a Codable-heavy launch (lab-ui/tools/make-codable-startup-app.mjs):
                         // off, 202 resets and no first frame in 40 s; 2, 4 resets and the first frame at 16.0 s (13.4 s with the default caps, which it never resets twice in 2 s)
  idleWarm: 0,           // warm-up in the app's idle time (0: off by default for lean RAM; ?engine-query=tune=idleWarm:N). Once the app has reached its event loop (Arm64Tier.idleWarmOn, set by the sliced
                         // launcher at the main thread's first wait for the embedder), code not translated yet that is reached this many times is queued, and
                         // while every guest thread waits (between two frames of an animation, between two touches) the launcher has the queue translated in
                         // short turns (Arm64Tier.idleWork): shipped regions of a later part are made live, the rest is translated and compiled in the
                         // background. Without it such code ran in the interpreter until its 64th arrival (warmThreshold / sysLateWarm), each arrival a
                         // return from translated code and an entry back: a tap's handlers reach about ten thousand such addresses once each, so the
                         // first 63 taps each paid for them (lab-ui/NOTES.md, idle warm-up). A region's first run translated costs more than interpreting
                         // it once (its function is compiled on its first call), so the first use of a screen after the warm-up is slower and the later ones
                         // faster: Chrome, 3 interleaved runs, 0 / 3 / 8: tab switch 1st 100 / 139 / 114 ms and 3rd-5th 81 / 60 / 64 ms, the heavy frame of a
                         // push 1st 319 / 342 / 328 ms and 3rd-5th 174 / 132 / 134 ms, a tap's release 4th-8th 34 / 26 / 30 ms. 8 keeps most of the gain
                         // with the smaller first-use cost. The same code runs either way; not in a key
  sweepEvict: true,      // when the live code reaches the caps, the modules none of whose regions ran since the sweep was armed (cold start-up and one-time code) are
                         // dropped, their regions killed and their table slots emptied, and everything that ran stays (Arm64Tier.armSweep / sweep); the whole code
                         // cache is reset only when that frees too little. A reset drops the working set too: every hot region is warmed up, translated and compiled
                         // again in the middle of whatever the user is doing (Chrome, 13-navigation-deep, a first visit: the reset fell in the second push and its
                         // longest frame took 700 ms; 300 ms without the reset). Not with a memory shared with parallel guest Workers (their tables are filled by
                         // message), nor with keepAcrossReset. The emitted code is the same (not in a key). ?engine-query=tune=sweepEvict:0: the reset alone
  keepAcrossReset: false,   // a reset of the code cache keeps the translated bodies it drops (within maxKeptBytes, counted over the whole run): each is offered again when its
                            // entry is next reached (no warm-up in the interpreter, no translating again), and the app's translation cache saved at the end holds the
                            // run's FIRST regions (the launch path) instead of only those made after the last reset; the emitted code is the same (not in cacheKey)
  // macho-tier-9 (code size: a region's machine code is compiled lazily on its first call, at about 60 MB/s of WebAssembly in Chrome's baseline compiler, so its
  // bytes are start-up time; tests/tier9.test.mjs checks each against the interpreter, on and off):
  outlineExit: true,     // one exit helper per module (exitHelper): the instruction count, the reason, the chain cache's lookup and tail call, and the lab functions'
                         // fast path, once per module instead of in every region; a region's indirect branch no longer carries the lab function path (a BR / BLR / RET
                         // to a lab function leaves the region, and the helper calls it and goes on at X30 through the chain cache)
  directBranch: true,    // a branch to a later block of the region is a WebAssembly br to it (not through the loop's br_table), a conditional branch counts its
                         // block once (not on each way), and a check that leaves passes its exit code under its condition (br_if): fewer bytes and dispatches
  memGroups: true,       // a block's loads and stores through one base register (Xn|SP, its writebacks followed) are checked once, at the first of them, for all
                         // of them (the memory's bounds and, for the stores, the code-page bitmap), each access with its immediate in the access's own offset; and X29
                         // joins SP and ADRP's registers as a base that cannot carry a TBI tag in practice (memCheck). A check that fails leaves at the first access
                         // of the group (the interpreter runs from there), so nothing the guest sees changes (Emitter.memGroups)
  // macho-tier-10 (tests/tier10.test.mjs checks each against the interpreter, on and off):
  budgetEdges: true,     // the budget is checked where a region is entered (the whole allowance must cover its longest run of instructions without a backward branch, else
                         // the function returns at once, reason 2) and at each backward branch (what is left must cover the target block's longest such run), instead of
                         // before every block: translated code still never runs past the allowance (exact preemption), and a refused entry hands what is left of it to
                         // the interpreter (Arm64Tier.enter). Needs directBranch, outlineExit and sharedBails (else the check per block)
  pcConstI64: true,      // a guest pc wanted as an f64 (an exit's next pc, the last indirect branch) is an i64.const and a conversion: 7 bytes instead of 9
  storePageWord: true,   // a store's code-page check reads the bitmap bytes of the page of its first byte and the next page in one 16-bit load (a span is at most
                         // 4096 bytes): a store just below a code page leaves for the interpreter, which stores it, as a store into one does
  baseLocal: true,       // the guest window's base (+4096) in a local, loaded once per region, for the checks of accesses whose offsets are all >= 0 (their group's
                         // span then starts at the base register: an address in the window's first page leaves for the interpreter, as one below it does)
  limitLocal: true,      // the window's size - 4096 - 64 in a local, loaded once per region, as the limit of every check of a span of at most 64 bytes (an access
                         // in the window's last 64 bytes leaves for the interpreter; the size only grows, so the limit loaded at entry stays a safe one)
  tbiBail: true,         // no TBI mask on any base register: a tagged address is outside the window, so it leaves for the interpreter, which masks it
  cacheStubShare: true,  // a cached region (app or shipped system cache) is not refused because a linker-stub block of it (stubInline) is already another region's entry (Arm64Tier.overlapsLive); the emitted code is the same, so it is not in cacheKey / systemKey
  monoEnter: true,       // monomorphic Wasm entry trampoline importing m.t (table): avoids V8 IC polymorphism on e.fn(...) calls (not in cacheKey / systemKey)
  casp: true,            // translate 32/64-bit CASP/CASPA/CASPL/CASPAL in non-shared memory (not in cacheKey / systemKey so shipped .tcache keys stay valid)
  simdShiftV: true,      // translate 64-bit 2-lane vector register shift SSHL.2D / USHL.2D (not in cacheKey / systemKey)
  simdFma: true,         // translate vector FMLA / FMLS (.2D / .4S / .2S) on finite operands (not in cacheKey / systemKey)
  inlineCallee: true,    // macho-tier-11: inline small leaf callees (BL / B within ±16 MiB, <= 56 insns, <= 8 blocks) into caller regions to cut region transitions & register spills
  directReg: false,      // macho-tier-11: experimental direct-slot GPR access (compactLocals + local GPRs is faster in TurboFan)
};   // batch (macho adaptation): regions per wasm module (1: one module each)   // measured (tools/perf.mjs): the Android defaults were threshold 32, maxBlocks 160, executedOnly false   // executedOnly: a region takes only the blocks the interpreter already ran (their start is in the decode cache)

const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const signExtend = (value, bits) => (value << (32 - bits)) >> (32 - bits);

// Region chaining (macho adaptation): a region that leaves for a target which is the start of a block of another live region tail-calls that region's function
// (return_call_indirect through the tier's table) instead of returning to JavaScript. A direct-mapped cache in the state memory maps a target (as an offset from
// the guest base) to (table index, block index); JavaScript fills it when regions are registered and clears it when they die. The count of executed instructions
// accumulates in the slot (JavaScript zeroes it before each call), and every chained call gets what is left of the caller's allowance, so the budget and the
// heartbeat fall exactly where they did. Without wasm tail calls the tier runs unchained.
// The cache's size and ways are tierTuning.hashEntries / hashWays (macho adaptation, PERFORMANCE-STUDY.md section 4.1: at 65 536 direct-mapped entries a UI app's
// regions missed it and went back to the JavaScript loop ten times per entry). Two ways: a set of two 16-byte entries, the newer first.
let tailCalls;
export function tailCallsSupported() {
  if (tailCalls !== undefined) return tailCalls;
  try { tailCalls = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 0x12, 0, 0x0b])); } catch { tailCalls = false; }
  return tailCalls;
}

/** Does this engine run the tier's modules (memory64, multi-memory, SIMD, resizable buffers of a WebAssembly memory)? Checked once. */
let supported;
export function tierSupported() {
  if (supported !== undefined) return supported;
  try {
    const g = new WebAssembly.Memory({ address: 'i64', initial: 1n, maximum: 2n }), s = new WebAssembly.Memory({ initial: 1, maximum: 1 }), z = new WebAssembly.Global({ value: 'i64', mutable: true }, 65536n);
    if (typeof g.toResizableBuffer !== 'function') return (supported = false);
    const c = new Code(); c.get(P_S).i64(0).simd(SIMD.v128_load, 0, 16).simd(SIMD.v128_store, 1, 0).f64(1.5);
    const f = new WebAssembly.Instance(new WebAssembly.Module(moduleBytes([[1, T.i64]], c)), { m: { g, s, z } }).exports.f;
    supported = f(0, 0, 0) === 1.5;
  } catch { supported = false; }
  return supported;
}

// ---- the emitter of one region
class Emitter extends Code {
  constructor(base, precise = false, fmaIndex = 0, shared = false) { super(); this.at = TO; this.groups = null; this.base = base; this.reads = new Uint8Array(32); this.writes = new Uint8Array(32); this.directMask = 0; this.directWrites = 0; this.flagsUsed = false; this.flagsWritten = false; this.k = 0; this.pc = 0; this.precise = precise; this.fmaIndex = fmaIndex; this.shared = shared; }
  resetForRegion(base, precise = false, fmaIndex = 0, shared = false) {
    super.reset();
    this.at = TO; this.groups = null; this.base = base; this.base4096 = undefined;
    this.reads.fill(0); this.writes.fill(0);
    this.directMask = 0; this.directWrites = 0;
    this.flagsUsed = false; this.flagsWritten = false;
    this.k = 0; this.pc = 0; this.precise = precise; this.fmaIndex = fmaIndex; this.shared = shared;
    this.relocs = null; this.pairLocks = null;
    this.lazy = false; this.lazyW = false; this.eagerW = false; this.eagerR = false; this.matR = false;
    this.memCheck = false; this.direct = false; this.pcI64Const = false; this.pageWord = false;
    this.baseLocal = false; this.limitLocal = false; this.tbiBail = false;
    this.usesBase = false; this.usesLimit = false;
    this.shared0 = undefined; this.edges = false;
    this.fk = null; this.pendingEager = false; this.adrpRegs = 0; this.noTag = false; this.memg = null;
  }
  x(n) { if (n === 31) return this.i64(0); if ((this.directMask & (1 << n)) !== 0) return this.get(P_S).mem(OP.i64_load, 1, SX + 8 * n); this.reads[n] = 1; return this.get(X(n)); }          // Xn / XZR
  /** Is Xn|SP (base register n of an address) one that cannot carry a TBI tag in practice: SP, or a register ADRP set earlier in this block (tierTuning.memCheck)? */
  untaggedBase(n) { return this.tbiBail === true || this.memCheck === true && (n === 31 || (this.adrpRegs & (1 << n)) !== 0 || (n === 29 && this.groups !== null)); }
  xsp(n) { if ((this.directMask & (1 << n)) !== 0) return this.get(P_S).mem(OP.i64_load, 1, SX + 8 * n); this.reads[n] = 1; return this.get(X(n)); }                                           // Xn / SP
  setx(n) { if (n === 31) return this.op(OP.drop); this.adrpRegs &= ~(1 << n); if ((this.directMask & (1 << n)) !== 0) { this.directWrites |= 1 << n; return this.set(T6).get(P_S).get(T6).mem(OP.i64_store, 1, SX + 8 * n); } this.writes[n] = 1; return this.set(X(n)); }
  setxsp(n) { this.adrpRegs &= ~(1 << n); if ((this.directMask & (1 << n)) !== 0) { this.directWrites |= 1 << n; return this.set(T6).get(P_S).get(T6).mem(OP.i64_store, 1, SX + 8 * n); } this.writes[n] = 1; return this.set(X(n)); }
  x32(n) { return this.x(n).op(OP.i32_wrap_i64); }
  setx32(n) { return this.op(OP.i64_extend_i32_u).setx(n); }
  flag(local) {
    this.flagsUsed = true;
    if (this.lazy) {   // tierTuning.lazyFlags: a lazy kind known here gives the flag from its operands; an unknown one is made first (materialize)
      if (this.fk === null) this.materialize();
      if (this.fk !== 0) return this.flagOf(this.fk, local);
      this.eagerR = true;
    }
    return this.get(local);
  }
  setFlag(local) { this.flagsUsed = this.flagsWritten = true; this.eagerW = this.pendingEager = true; return this.set(local); }
  /** Lazy flags: kind `kind` with operands a, b (i64, or i32 when `w32`; the subtrahend itself for a subtraction) on the stack. */
  setLazy(kind, w32) {
    if (w32) { this.op(OP.i64_extend_i32_u).set(LFB).op(OP.i64_extend_i32_u).set(LFA); } else this.set(LFB).set(LFA);
    this.i32(kind).set(LFK); this.fk = kind; this.flagsUsed = this.flagsWritten = true; this.lazyW = true; return this;
  }
  /** The flag `which` (LN, LZ, LC, LV) of the lazy kind `kind` (known here) from LFA, LFB, as an i32 0 / 1. */
  flagOf(kind, which) {
    const w32 = kind === K_ADD32 || kind === K_SUB32 || kind === K_LOGIC32, a = () => { this.get(LFA); if (w32) this.op(OP.i32_wrap_i64); return this; }, b = () => { this.get(LFB); if (w32) this.op(OP.i32_wrap_i64); return this; };
    const o = w32 ? { add: OP.i32_add, sub: OP.i32_sub, xor: OP.i32_xor, and: OP.i32_and, eqz: OP.i32_eqz, ltu: OP.i32_lt_u, geu: OP.i32_ge_u } : { add: OP.i64_add, sub: OP.i64_sub, xor: OP.i64_xor, and: OP.i64_and, eqz: OP.i64_eqz, ltu: OP.i64_lt_u, geu: OP.i64_ge_u };
    const logic = kind === K_LOGIC64 || kind === K_LOGIC32, add = kind === K_ADD64 || kind === K_ADD32, r = () => { a(); if (!logic) { b(); this.op(add ? o.add : o.sub); } return this; };
    if (which === LN) { r(); return this.topOfStack(w32 ? 32 : 64); }
    if (which === LZ) { r(); return this.op(o.eqz); }
    if (logic) return this.i32(0);
    if (which === LC) { if (add) { r(); a(); } else { a(); b(); } return this.op(add ? o.ltu : o.geu); }
    if (add) { a(); r(); this.op(o.xor); b(); r(); this.op(o.xor, o.and); } else { a(); b(); this.op(o.xor); a(); r(); this.op(o.xor, o.and); }   // V: (a ^ r) & (b ^ r) for an addition, (a ^ b) & (a ^ r) for a subtraction
    return this.topOfStack(w32 ? 32 : 64);
  }
  /** Lazy flags whose kind is not known here: LN..LV made from LFK, LFA, LFB at run time (LFK 0: they are already), then LFK 0. */
  materialize() {
    this.matR = true;
    this.get(LFK).open(OP.if);
    for (const k of [K_SUB64, K_ADD64, K_SUB32, K_ADD32, K_LOGIC64, K_LOGIC32]) { this.get(LFK).i32(k).op(OP.i32_eq).open(OP.if); for (const f of [LN, LZ, LC, LV]) this.flagOf(k, f).set(f); this.end(); }
    this.i32(0).set(LFK);
    this.end();
    this.fk = 0;
  }
  /** Leaves through the exit: the state before the current instruction, which the interpreter then executes (reason 1). */
  bail(reason = 1) {
    const code = this.bailCode(reason); if (code !== null) return this.i32(code).br(EXIT);   // tierTuning.sharedBails (compileRegion)
    return this.get(CNT).i32(this.k).op(OP.i32_add).set(CNT).pcI64(this.pc).set(NPC).i32(reason).set(REASON).exit();
  }
  /** Leaves through EXIT (with -1, not a bail, when EXIT carries one: tierTuning.sharedBails). */
  exit() { if (this.shared0 !== undefined) this.i32(-1); return this.br(EXIT); }
  // guest addresses as constants (macho adaptation, the system translation cache): the same bytes as i64 / f64, and when `relocs` is set (a run that builds
  // the shipped cache) their places are recorded, so that relocateBody can move the region to another load address of its image (RELOC below)
  pcI64(value) { if (this.relocs) this.relocs.push([this.length, RELOC.I64, Number(BigInt.asUintN(64, BigInt(value)))]); return this.i64(value); }
  pcF64(value) { if (this.pcI64Const === true) return this.pcI64(value).op(OP.f64_convert_i64_u); if (this.relocs) this.relocs.push([this.length, RELOC.F64, value]); return this.f64(value); }   // pcConstI64: exact below 2^53
  /** The address operand minus the window's base + 4096 - `lo`: the base local (baseLocal) when `lo` is 0. */
  baseMinus(lo) { if (this.baseLocal === true && lo === 0) { this.usesBase = true; return this.get(BASEL).op(OP.i64_sub); } return this.i64c(lo === 0 ? (this.base4096 ??= this.base + 4096n) : this.base + 4096n - BigInt(lo)).op(OP.i64_sub); }
  /** Is the checked offset on the stack past what an access spanning `span` bytes may start at (i32 1: leave)? The limit local (limitLocal) for a span of at most LIMIT_SPAN. */
  limit(span) { if (this.limitLocal === true && span <= LIMIT_SPAN) { this.usesLimit = true; return this.get(LIMIT).op(OP.i64_gt_u); } return this.global(0).i64(4096 + span).op(OP.i64_sub, OP.i64_gt_u); }
  /** The code-page check of a store's bytes [first, last] from local `local` + `from` (both pages in one 16-bit load under storePageWord), as an i32: non-zero when one holds code. */
  pageCheck(local, from, last) {
    this.get(local); if (from) this.i64(from).op(OP.i64_add); this.i64(12).op(OP.i64_shr_u, OP.i32_wrap_i64);
    if (this.pageWord === true && last - from < 4096) return this.mem(OP.i32_load16_u, 1, 1);
    this.mem(OP.i32_load8_u, 1, 1);
    if (last > from) this.get(local).i64(last).op(OP.i64_add).i64(12).op(OP.i64_shr_u, OP.i32_wrap_i64).mem(OP.i32_load8_u, 1, 1).op(OP.i32_or);
    return this;
  }
  bailIf() { this.open(OP.if); this.bail(); return this.end(); }   // on an i32 condition
  /** A bail when the i32 condition `cond` emits holds: with sharedBails and directBranch, its exit code first and a br_if that carries it (else bailIf). */
  bailWhen(cond, reason = 1) {
    const code = this.bailCode(reason);
    if (code === null || this.direct !== true) { cond(); this.open(OP.if); this.bail(reason); return this.end(); }
    this.i32(code); cond(); this.brIf(EXIT); return this.op(OP.drop);
  }
  /** The exit code of a bail at the current instruction (sharedBails), or null when it has none. */
  bailCode(reason = 1) {
    if (this.shared0 === undefined || this.pc - this.shared0 < 0 || this.pc - this.shared0 >= 4 * (1 << 20)) return null;
    if (this.edges === true) return this.k < 1024 ? (this.pc - this.shared0) / 4 * 2048 + this.k * 2 + (reason === 2 ? 1 : 0) : null;   // budgetEdges: bit 0 the reason (1 + bit), bits 1-10 the index
    return this.k < 2048 && reason === 1 ? (this.pc - this.shared0) / 4 * 2048 + this.k : null;
  }
  /** The condition `code` (Arm ARM ConditionHolds) as an i32 0/1. */
  cond(code) {
    const base = code >> 1, invert = (code & 1) && code !== 15;
    if (this.lazy && base !== 7 && (this.fk === K_SUB64 || this.fk === K_SUB32)) {   // after SUBS / CMP: the condition as one compare of the operands (lazy flags)
      this.flagsUsed = true;
      const w32 = this.fk === K_SUB32, a = () => { this.get(LFA); if (w32) this.op(OP.i32_wrap_i64); return this; }, b = () => { this.get(LFB); if (w32) this.op(OP.i32_wrap_i64); return this; };
      const I = w32 ? { eq: OP.i32_eq, ne: OP.i32_ne, geu: OP.i32_ge_u, ltu: OP.i32_lt_u, gtu: OP.i32_gt_u, leu: OP.i32_le_u, ges: OP.i32_ge_s, lts: OP.i32_lt_s, gts: OP.i32_gt_s, les: OP.i32_le_s, sub: OP.i32_sub, z: () => this.i32(0) }
        : { eq: OP.i64_eq, ne: OP.i64_ne, geu: OP.i64_ge_u, ltu: OP.i64_lt_u, gtu: OP.i64_gt_u, leu: OP.i64_le_u, ges: OP.i64_ge_s, lts: OP.i64_lt_s, gts: OP.i64_gt_s, les: OP.i64_le_s, sub: OP.i64_sub, z: () => this.i64(0) };
      if (base === 3) { this.flagOf(this.fk, LV); if (invert) this.op(OP.i32_eqz); return this; }   // VS / VC
      a(); b();
      switch (base) {
        case 0: return this.op(invert ? I.ne : I.eq);          // EQ / NE
        case 1: return this.op(invert ? I.ltu : I.geu);        // CS / CC
        case 2: this.op(I.sub); I.z(); return this.op(invert ? I.ges : I.lts);   // MI / PL
        case 4: return this.op(invert ? I.leu : I.gtu);        // HI / LS
        case 5: return this.op(invert ? I.lts : I.ges);        // GE / LT
        case 6: return this.op(invert ? I.les : I.gts);        // GT / LE
      }
    }
    switch (base) {
      case 0: this.flag(LZ); break; case 1: this.flag(LC); break; case 2: this.flag(LN); break; case 3: this.flag(LV); break;
      case 4: this.flag(LC).flag(LZ).op(OP.i32_eqz, OP.i32_and); break;
      case 5: this.flag(LN).flag(LV).op(OP.i32_eq); break;
      case 6: this.flag(LN).flag(LV).op(OP.i32_eq).flag(LZ).op(OP.i32_eqz, OP.i32_and); break;
      default: return this.i32(1);
    }
    if (invert) this.op(OP.i32_eqz);
    return this;
  }
  /** a + b + carry at `width` from the two values in (i64 T0, T1) or (i32 U0, U1); result in T2 / U2; NZCV when `flags`. carry: 0, 1 or 'c' (the C flag). */
  addWithCarry(width, carry, flags) {
    const w64 = width === 64, A = w64 ? T0 : U0, B = w64 ? T1 : U1, R = w64 ? T2 : U2, add = w64 ? OP.i64_add : OP.i32_add, xor = w64 ? OP.i64_xor : OP.i32_xor, and = w64 ? OP.i64_and : OP.i32_and;
    this.get(A).get(B).op(add);
    if (carry === 1) { if (w64) this.i64(1); else this.i32(1); this.op(add); } else if (carry === 'c') { this.flag(LC); if (w64) this.op(OP.i64_extend_i32_u); this.op(add); }
    this.set(R);
    if (!flags) return this;
    if (this.lazy && carry !== 'c' && !this.noLazy) {   // tierTuning.lazyFlags: the operands (a subtraction's B is ~subtrahend) and the kind
      this.get(A).get(B); if (carry === 1) { if (w64) this.i64(-1).op(OP.i64_xor); else this.i32(-1).op(OP.i32_xor); }
      return this.setLazy(carry === 1 ? (w64 ? K_SUB64 : K_SUB32) : (w64 ? K_ADD64 : K_ADD32), !w64);
    }
    const lt = w64 ? OP.i64_lt_u : OP.i32_lt_u, le = w64 ? OP.i64_le_u : OP.i32_le_u;
    if (carry === 0) this.get(R).get(A).op(lt); else if (carry === 1) this.get(R).get(A).op(le); else this.get(R).get(A).op(le).get(R).get(A).op(lt).flag(LC).op(OP.select);
    this.setFlag(LC);
    this.top(R, width).setFlag(LN);
    this.get(R); if (w64) this.op(OP.i64_eqz); else this.op(OP.i32_eqz); this.setFlag(LZ);
    this.get(A).get(R).op(xor).get(B).get(R).op(xor).op(and); this.topOfStack(width).setFlag(LV);
    return this;
  }
  /** The top bit (the sign) of local `r` at `width`, as i32. */
  top(r, width) { this.get(r); return this.topOfStack(width); }
  topOfStack(width) { if (width === 64) return this.i64(63).op(OP.i64_shr_u, OP.i32_wrap_i64); return this.i32(31).op(OP.i32_shr_u); }
  /** N and Z from the result in local `r` (i64 at 64, i32 at 32), C and V clear: the logical instructions' flags. */
  logicFlags(r, width) {
    if (this.lazy) { this.get(r); if (width === 32) this.i32(0); else this.i64(0); return this.setLazy(width === 32 ? K_LOGIC32 : K_LOGIC64, width === 32); }
    this.top(r, width).setFlag(LN); this.get(r).op(width === 64 ? OP.i64_eqz : OP.i32_eqz).setFlag(LZ); this.i32(0).setFlag(LC); this.i32(0).setFlag(LV);
    return this;
  }
  /** Xm shifted (type 0 LSL, 1 LSR, 2 ASR, 3 ROR) by a constant, as i64 (64) or i32 (32). */
  shifted(rm, type, amount, width) {
    if (width === 64) { this.x(rm); if (amount) this.i64(amount).op([OP.i64_shl, OP.i64_shr_u, OP.i64_shr_s, OP.i64_rotr][type]); }
    else { this.x32(rm); if (amount) this.i32(amount).op([OP.i32_shl, OP.i32_shr_u, OP.i32_shr_s, OP.i32_rotr][type]); }
    return this;
  }
  /** Xm extended (option: UXTB..SXTX) and shifted left, as i64. */
  extended(rm, option, shift) {
    this.x(rm);
    switch (option) { case 0: this.i64(0xff).op(OP.i64_and); break; case 1: this.i64(0xffff).op(OP.i64_and); break; case 2: this.i64(M32).op(OP.i64_and); break; case 4: this.op(OP.i64_extend8_s); break; case 5: this.op(OP.i64_extend16_s); break; case 6: this.op(OP.i64_extend32_s); break; default: break; }
    if (shift) this.i64(shift).op(OP.i64_shl);
    return this;
  }
  // ---- guest memory
  /** The address (i64) on the stack is checked for an access of `n` bytes (a store when `store`): outside the memory, or a store into a page holding code, leaves
   *  through the exit; otherwise TO holds address - base - 4096, which the access uses with offset 4096. */
  access(n, store) {
    // TBI: data addresses ignore bits 56-63 (engine/cpu.js TBI; macho adaptation). Not masked (tierTuning.memCheck) when the base cannot carry a tag in
    // practice: SP, a register set by ADRP earlier in the block, a literal's address. A tagged one there is outside the memory unmasked, so the check below
    // leaves for the interpreter, which masks it: the same result, slower.
    if (this.noTag) this.noTag = false; else this.tbi();
    this.baseMinus(0).tee(TO).limit(n).bailIf();
    if (store) this.pageCheck(TO, 0, n - 1).bailIf();
    return this;
  }
  /** The address on the stack without its top byte (TBI): two shifts under memGroups (6 bytes of WebAssembly, an AND with a 56-bit mask before). */
  tbi() { return this.groups !== null ? this.i64(8).op(OP.i64_shl).i64(8).op(OP.i64_shr_u) : this.i64c(0x00ffffffffffffffn).op(OP.i64_and); }
  load(bytes, signed, offset = 0) {   // from the checked address, as i64 (zero- or sign-extended to 64 bits)
    this.get(this.at);
    const code = bytes === 8 ? OP.i64_load : bytes === 4 ? (signed ? OP.i64_load32_s : OP.i64_load32_u) : bytes === 2 ? (signed ? OP.i64_load16_s : OP.i64_load16_u) : (signed ? OP.i64_load8_s : OP.i64_load8_u);
    return this.mem(code, 0, 4096 + offset);
  }
  storeOp(bytes, offset = 0) { return this.mem(bytes === 8 ? OP.i64_store : bytes === 4 ? OP.i64_store32 : bytes === 2 ? OP.i64_store16 : OP.i64_store8, 0, 4096 + offset); }
  /** Vt <- `bytes` bytes at the checked address (+offset), the rest of the register zeroed (as the interpreter's vWriteBig). */
  loadVector(t, bytes, offset = 0) {
    const at = SV + 16 * t;
    if (bytes === 16) return this.get(P_S).get(this.at).simd(SIMD.v128_load, 0, 4096 + offset).simd(SIMD.v128_store, 1, at);
    this.get(P_S).load(bytes, false, offset).mem(OP.i64_store, 1, at);
    return this.get(P_S).i64(0).mem(OP.i64_store, 1, at + 8);
  }
  storeVector(t, bytes, offset = 0) {
    const at = SV + 16 * t;
    if (bytes === 16) return this.get(this.at).get(P_S).simd(SIMD.v128_load, 1, at).simd(SIMD.v128_store, 0, 4096 + offset);
    this.get(this.at).get(P_S).mem(bytes === 8 ? OP.i64_load : bytes === 4 ? OP.i64_load32_u : bytes === 2 ? OP.i64_load16_u : OP.i64_load8_u, 1, at);
    return this.storeOp(bytes, offset);
  }
  /** T0 = Xn|SP, T1 = T0 + imm (the effective address); an address that wraps around 2^64 leaves through the exit (the interpreter adds without wrapping and faults). */
  baseImm(rn, imm) {
    if (this.untaggedBase(rn)) this.noTag = true;
    this.xsp(rn).tee(T0);
    if (imm) this.i64(imm).op(OP.i64_add);
    this.set(T1);
    // When base >= 1 MiB and |imm| < 64 KiB, any 2^64 wrap lands below 64 KiB or above 2^56 - 64 KiB (after TBI), which access()'s [base+4096, base+size] check already catches.
    if (imm !== 0 && (this.base < 0x100000n || Math.abs(imm) >= 0x10000)) {
      if (imm > 0) this.get(T1).get(T0).op(OP.i64_lt_u).bailIf(); else this.get(T1).get(T0).op(OP.i64_gt_u).bailIf();
    }
    return this;
  }
  /** memGroups: the check of the access group starting at the current instruction (group g of memGroupsOf): its local gets Xn|SP (without its top byte unless
   *  the base cannot carry one) + lo - base - 4096, and the whole span [lo, hi) of its accesses must lie in the memory, and the span of its stores must not
   *  touch a page holding code; otherwise the run leaves here, before the first access of the group, and the interpreter runs it. */
  groupCheck(g) {
    this.bailWhen(() => { this.xsp(g.rn); if (!this.untaggedBase(g.rn)) this.tbi(); this.baseMinus(g.lo).tee(g.lidx).limit(g.hi - g.lo); });
    if (g.slo !== null) this.bailWhen(() => this.pageCheck(g.lidx, g.slo - g.lo, g.shi - 1 - g.lo));
    return this;
  }
}

/** The plain loads and stores whose address is Xn|SP plus a constant (single registers and pairs: unsigned offset, unscaled, pre- and post-index): { rn,
 *  imm (the address's offset from Xn|SP), wb (the writeback's addend, or null), n (bytes), store, dst (the general registers it loads, a mask) }, or null.
 *  The forms single() and pair() translate, and nothing else (memGroups). */
function plainAccess(word) {
  if ((field(word, 25, 4) & 0b0101) !== 0b0100) return null;   // not a load or store (emitInsn)
  const cls = field(word, 27, 3), v = bit(word, 26), rn = field(word, 5, 5), rt = word & 31;
  if (cls === 0b101) {   // pair()
    const opc = field(word, 30, 2), mode = field(word, 23, 2), l = bit(word, 22), rt2 = field(word, 10, 5);
    if (opc === 3 || (!v && opc === 1 && !l)) return null;
    const bytes = v ? 4 << opc : opc === 2 ? 8 : 4, offset = signExtend(field(word, 15, 7), 7) * bytes;
    return { rn, imm: mode === 1 ? 0 : offset, wb: mode === 1 || mode === 3 ? offset : null, n: 2 * bytes, store: !l, dst: l && !v ? (rt < 31 ? 1 << rt : 0) | (rt2 < 31 ? 1 << rt2 : 0) : 0 };
  }
  if (cls !== 0b111) return null;
  const size = field(word, 30, 2), opc = field(word, 22, 2);
  if (!bit(word, 24) && bit(word, 21) && field(word, 10, 2) === 0b00 && !v) return null;   // atomics
  if (v && (opc & 2) && size !== 0) return null;
  let store;
  if (v) store = !(opc & 1); else if (opc === 0) store = true; else if (opc === 1) store = false; else if (opc === 2) { if (size === 3) return null; store = false; } else if (size < 2) store = false; else return null;
  const bytes = v ? (opc & 2 ? 16 : 1 << size) : 1 << size, dst = !store && !v && rt < 31 ? 1 << rt : 0;
  if (bit(word, 24)) return { rn, imm: field(word, 10, 12) * (v ? (opc & 2 ? 16 : 1 << size) : 1 << size), wb: null, n: bytes, store, dst };
  if (bit(word, 21)) return null;   // register offset
  const imm9 = signExtend(field(word, 12, 9), 9), mode = field(word, 10, 2);
  return { rn, imm: mode === 1 ? 0 : imm9, wb: mode === 1 || mode === 3 ? imm9 : null, n: bytes, store, dst };
}
const GROUP_LOCALS = 4, GL = 76, BASEL = 80, LIMIT = 81, LIMIT_SPAN = 64;   // LIMIT (limitLocal): the window's size - 4096 - LIMIT_SPAN   // BASEL (baseLocal): the window's base + 4096   // the locals of the access groups of more than one access (LOCALS' last i64s)
/** memGroups: the access groups of a block, by the index of their accesses (an array, null where an instruction is not in one): consecutive plain accesses
 *  through one base register that nothing else writes in between (their own writebacks are followed: each access's offset is from the base's value at the
 *  group's first), spanning at most 4096 bytes, each offset within 64 KiB (so an address that wraps around 2^64 fails the check as the access would: the
 *  window's base is at least 1 MiB). A group of one uses TO; larger ones one of GROUP_LOCALS locals, while they last (none free: their accesses go alone). */
function memGroupsOf(e, block) {
  const n = block.insns.length, at = new Array(n).fill(null); if (e.base < 0x100000n) return at;
  const open = new Map(), all = [];
  const close = rn => { const g = open.get(rn); if (g) { open.delete(rn); g.last = g.members[g.members.length - 1]; } };
  for (let i = 0; i < n; i++) {
    const { word, pc } = block.insns[i], a = plainAccess(word);
    if (a && !(a.wb !== null && (a.dst & (1 << a.rn)) !== 0)) {   // (a load with writeback into its own base goes alone, as before)
      let g = open.get(a.rn);
      const off = (g ? g.delta : 0) + a.imm;
      if (g && (Math.abs(off) >= 0x10000 || Math.max(g.hi, off + a.n) - Math.min(g.lo, off) > 4096)) { close(a.rn); g = undefined; }
      if (!g && Math.abs(a.imm) < 0x10000) { g = { rn: a.rn, delta: 0, lo: a.imm, hi: a.imm + a.n, slo: null, shi: null, members: [], first: i, lidx: TO }; open.set(a.rn, g); all.push(g); }
      if (g) {
        const o = g.delta + a.imm; g.lo = Math.min(g.lo, o); g.hi = Math.max(g.hi, o + a.n);
        if (a.store) { g.slo = g.slo === null ? o : Math.min(g.slo, o); g.shi = g.shi === null ? o + a.n : Math.max(g.shi, o + a.n); }
        g.members.push(i); at[i] = { g, off: o, wb: a.wb };
        if (a.wb !== null) g.delta += a.wb;
      }
    }
    // every register this instruction writes (as the emitter marks them) ends the groups through it, but a group's own writeback
    if (!open.size) continue;
    const w = a ? a.dst | (a.wb !== null ? 1 << a.rn : 0) : writesOf(word, pc, e); for (const rn of [...open.keys()]) if (w & (1 << rn) && !(at[i]?.g?.rn === rn && at[i].wb !== null && !(a.dst & (1 << rn)))) close(rn);
  }
  for (const rn of [...open.keys()]) close(rn);
  if (e.baseLocal === true) for (const g of all) if (g.lo > 0) g.lo = 0;   // baseLocal: checked from the base register itself (one constant for every such group)
  // locals: a group of one uses TO; larger ones a free group local for [first, last]
  const busy = new Array(GROUP_LOCALS).fill(-1);
  for (const g of all) {
    if (g.members.length < 2) continue;
    const k = busy.findIndex(end => end < g.first);
    if (k < 0) {   // no local free: each access alone, at its offset from the base as it is at that access
      for (const i of g.members) { const a = plainAccess(block.insns[i].word), one = { rn: g.rn, delta: 0, lo: a.imm, hi: a.imm + a.n, slo: a.store ? a.imm : null, shi: a.store ? a.imm + a.n : null, members: [i], first: i, last: i, lidx: TO }; at[i] = { g: one, off: a.imm, wb: a.wb }; }
      continue;
    }
    busy[k] = g.last; g.lidx = GL + k;
  }
  return at;
}
/** The general registers (a mask, SP as bit 31) instruction `word` writes, as the emitter marks them (setx / setxsp). */
function writesOf(word, pc, e) {
  const s = scratchEmitter; s.writes.fill(0); s.truncate(0, 0); s.base = e.base; s.precise = e.precise; s.relocs = undefined; s.groups = null; s.memg = null; s.at = TO;
  emitInsn(s, word, pc);
  let m = 0; for (let r = 0; r < 32; r++) if (s.writes[r]) m |= 1 << r;
  return m;
}

// ---- instructions. Each returns null (not translated: nothing emitted) or { kind } with kind 'op' (straight-line), 'jump' / 'call' (target), 'cond' (target; the
// condition is left on the stack), 'indirect' (NPC set). Validation comes before emission.
function emitInsn(e, word, at) {
  const op0 = field(word, 25, 4);
  if ((op0 & 0b1110) === 0b1000) return dataImmediate(e, word, at);
  if ((op0 & 0b1110) === 0b1010) return branchSystem(e, word, at);
  if ((op0 & 0b0101) === 0b0100) return loadStore(e, word, at);
  if ((op0 & 0b0111) === 0b0101) return dataRegister(e, word);
  if ((op0 & 0b0111) === 0b0111) return simdData(e, word);
  return null;
}
const OK = { kind: 'op' };

function dataImmediate(e, word, at) {
  const op = field(word, 23, 3), sf = bit(word, 31), width = sf ? 64 : 32, rd = word & 31, rn = field(word, 5, 5);
  switch (op) {
    case 0b000: case 0b001: {   // ADR / ADRP
      const imm = BigInt(signExtend(field(word, 5, 19), 19) * 4 + field(word, 29, 2));
      e.pcI64(BigInt.asUintN(64, bit(word, 31) ? (BigInt(at) & ~0xfffn) + (imm << 12n) : BigInt(at) + imm)).setx(rd); if (rd !== 31) e.adrpRegs |= 1 << rd; return OK;
    }
    case 0b010: {   // ADD / SUB (immediate), with or without flags
      const sub = bit(word, 30), flags = bit(word, 29), imm = BigInt(field(word, 10, 12)) << (bit(word, 22) ? 12n : 0n);
      if (width === 64) {
        if (!flags) { e.xsp(rn).i64(imm).op(sub ? OP.i64_sub : OP.i64_add).setxsp(rd); return OK; }
        e.xsp(rn).set(T0).i64(sub ? ~imm : imm).set(T1).addWithCarry(64, sub ? 1 : 0, true).get(T2).setx(rd); return OK;
      }
      if (!flags) { e.xsp(rn).op(OP.i32_wrap_i64).i32(Number(imm)).op(sub ? OP.i32_sub : OP.i32_add, OP.i64_extend_i32_u).setxsp(rd); return OK; }
      e.xsp(rn).op(OP.i32_wrap_i64).set(U0).i32(Number(sub ? ~imm & M32 : imm)).set(U1).addWithCarry(32, sub ? 1 : 0, true).get(U2).setx32(rd); return OK;
    }
    case 0b100: {   // logical (immediate)
      const opc = field(word, 29, 2), n = bit(word, 22);
      if (!sf && n) return null;
      const masks = decodeBitMasks(n, field(word, 10, 6), field(word, 16, 6), true, width); if (!masks) return null;
      const imm = masks.wmask;
      e.x(rn); if (width === 32) e.i64(M32).op(OP.i64_and);
      e.i64(imm).op(opc === 0 || opc === 3 ? OP.i64_and : opc === 1 ? OP.i64_or : OP.i64_xor);
      if (opc === 3) { e.set(T2); if (width === 64) e.logicFlags(T2, 64); else { e.get(T2).op(OP.i32_wrap_i64).set(U2).logicFlags(U2, 32); } e.get(T2).setx(rd); }
      else e.setxsp(rd);
      return OK;
    }
    case 0b101: {   // MOVN / MOVZ / MOVK
      const opc = field(word, 29, 2), hw = field(word, 21, 2);
      if (opc === 1 || (!sf && hw > 1)) return null;
      const shift = BigInt(hw * 16), imm = BigInt(field(word, 5, 16)) << shift, mask = sf ? M64 : M32;
      if (opc === 2) e.i64(imm).setx(rd);
      else if (opc === 0) e.i64(~imm & mask).setx(rd);
      else e.x(rd).i64(~(0xffffn << shift) & mask).op(OP.i64_and).i64(imm).op(OP.i64_or).setx(rd);
      return OK;
    }
    case 0b110: {   // SBFM / BFM / UBFM
      const opc = field(word, 29, 2), n = bit(word, 22), immr = field(word, 16, 6), imms = field(word, 10, 6);
      if (opc === 3 || n !== sf || (!sf && (immr > 31 || imms > 31))) return null;
      const masks = decodeBitMasks(n, imms, immr, false, width); if (!masks) return null;
      const mask = sf ? M64 : M32, { wmask, tmask } = masks;
      // src = Xn & mask (T0); rotated (T1); bot = (dst & ~wmask) | (rotated & wmask)
      e.x(rn); if (!sf) e.i64(M32).op(OP.i64_and); e.set(T0);
      if (immr === 0) e.get(T0); else if (sf) e.get(T0).i64(immr).op(OP.i64_rotr); else e.get(T0).i64(immr).op(OP.i64_shr_u).get(T0).i64(32 - immr).op(OP.i64_shl).op(OP.i64_or).i64(M32).op(OP.i64_and);
      e.i64(wmask).op(OP.i64_and);
      if (opc === 1) { e.x(rd).i64(~wmask & mask).op(OP.i64_and).op(OP.i64_or); }   // BFM: the destination's other bits
      e.set(T1);   // bot
      if (opc === 0) {   // SBFM: top = replicated bit imms of src
        e.i64(0).get(T0).i64(imms).op(OP.i64_shr_u).i64(1).op(OP.i64_and).op(OP.i64_sub).i64(~tmask & mask).op(OP.i64_and).get(T1).i64(tmask).op(OP.i64_and).op(OP.i64_or);
      } else if (opc === 1) e.x(rd).i64(~tmask & mask).op(OP.i64_and).get(T1).i64(tmask).op(OP.i64_and).op(OP.i64_or);
      else e.get(T1).i64(tmask).op(OP.i64_and);
      e.setx(rd); return OK;
    }
    case 0b111: {   // EXTR
      const n = bit(word, 22), rm = field(word, 16, 5), lsb = field(word, 10, 6);
      if (field(word, 29, 2) !== 0 || bit(word, 21) || n !== sf || (!sf && lsb > 31)) return null;
      if (sf) { if (lsb === 0) e.x(rm); else e.x(rm).i64(lsb).op(OP.i64_shr_u).x(rn).i64(64 - lsb).op(OP.i64_shl).op(OP.i64_or); e.setx(rd); }
      else { if (lsb === 0) e.x32(rm); else e.x32(rm).i32(lsb).op(OP.i32_shr_u).x32(rn).i32(32 - lsb).op(OP.i32_shl).op(OP.i32_or); e.setx32(rd); }
      return OK;
    }
    default: return null;
  }
}

function branchSystem(e, word, at) {
  if ((word & 0x7c000000) === 0x14000000) {   // B / BL
    const target = at + signExtend(word & 0x3ffffff, 26) * 4;
    if (bit(word, 31)) { e.pcI64(at + 4).setx(30); return { kind: 'call', target }; }
    return { kind: 'jump', target };
  }
  if ((word & 0xff000000) === 0x54000000) {   // B.cond (and BC.cond)
    e.cond(word & 15); return { kind: 'cond', target: at + signExtend(field(word, 5, 19), 19) * 4 };
  }
  if ((word & 0x7e000000) === 0x34000000) {   // CBZ / CBNZ
    const sf = bit(word, 31), rt = word & 31;
    if (sf) e.x(rt).op(OP.i64_eqz); else e.x32(rt).op(OP.i32_eqz);
    if (bit(word, 24)) e.op(OP.i32_eqz);
    return { kind: 'cond', target: at + signExtend(field(word, 5, 19), 19) * 4 };
  }
  if ((word & 0x7e000000) === 0x36000000) {   // TBZ / TBNZ
    const b = (bit(word, 31) << 5) | field(word, 19, 5), rt = word & 31;
    e.x(rt).i64(b).op(OP.i64_shr_u).i64(1).op(OP.i64_and, OP.i32_wrap_i64); if (!bit(word, 24)) e.op(OP.i32_eqz);
    return { kind: 'cond', target: at + signExtend(field(word, 5, 14), 14) * 4 };
  }
  const indirect = (word & 0xfffffc1f) >>> 0;
  if (indirect === 0xd61f0000 || indirect === 0xd63f0000 || indirect === 0xd65f0000) {   // BR / BLR / RET
    const rn = field(word, 5, 5);
    e.x(rn).set(NPC);
    e.get(P_S).pcI64(at).mem(OP.i64_store, 1, SLAST);   // the last indirect branch (named in fault reports)
    if (indirect === 0xd63f0000) e.pcI64(at + 4).setx(30);
    return { kind: 'indirect' };
  }
  if (((word & 0xfe1ff800) >>> 0) === 0xd61f0800) {   // ARMv8.3 PAC branches: BRAA/B/Z, BLRAA/B/Z, RETAA/B
    const opc = field(word, 21, 4), rn = field(word, 5, 5), rm = word & 31;
    if ((opc === 0 && rm === 31) || opc === 8) {
      e.x(rn).i64(0x0000ffffffffffffn).op(OP.i64_and).set(NPC);
      e.get(P_S).pcI64(at).mem(OP.i64_store, 1, SLAST);
      return { kind: 'indirect' };
    }
    if ((opc === 1 && rm === 31) || opc === 9) {
      e.x(rn).i64(0x0000ffffffffffffn).op(OP.i64_and).set(NPC);
      e.get(P_S).pcI64(at).mem(OP.i64_store, 1, SLAST);
      e.pcI64(at + 4).setx(30);
      return { kind: 'indirect' };
    }
    if (opc === 2 && rn === 31 && rm === 31) {
      e.x(30).i64(0x0000ffffffffffffn).op(OP.i64_and).set(NPC);
      e.get(P_S).pcI64(at).mem(OP.i64_store, 1, SLAST);
      return { kind: 'indirect' };
    }
  }
  if (((word & 0xffc00000) >>> 0) === 0xd5000000) return system(e, word);
  return null;   // SVC, BRK, HLT, ERET: the interpreter
}
function system(e, word) {
  const l = bit(word, 21), op0 = field(word, 19, 2), op1 = field(word, 16, 3), crn = field(word, 12, 4), crm = field(word, 8, 4), op2 = field(word, 5, 3), rt = word & 31;
  if (op0 === 0 && crn === 2 && l === 0 && rt === 31) {   // hints (NOP, YIELD, PACIASP, BTI, XPACLRI, AUTI*...)
    if (op1 === 3) {
      if ((crm === 0 && op2 === 7) || (crm === 3 && (op2 & 4) !== 0)) e.x(30).i64(0x0000ffffffffffffn).op(OP.i64_and).setx(30);
      else if (crm === 1 && (op2 === 4 || op2 === 6)) e.x(17).i64(0x0000ffffffffffffn).op(OP.i64_and).setx(17);
    }
    return OK;
  }
  if (op0 === 0 && crn === 3 && l === 0) {   // barriers; CLREX clears the exclusive monitor
    if (op2 === 2) e.get(P_S).i32(0).mem(OP.i32_store, 1, SEXCLV);
    else if (e.shared && (op2 === 4 || op2 === 5)) e.fence();   // DSB / DMB memory barrier in shared-memory mode
    return OK;
  }
  if (op0 === 3 && op1 === 3 && crn === 13 && crm === 0 && op2 === 2) {   // TPIDR_EL0
    if (l) e.get(P_S).mem(OP.i64_load, 1, STPIDR).setx(rt); else e.get(P_S).x(rt).mem(OP.i64_store, 1, STPIDR);
    return OK;
  }
  if (op0 === 3 && op1 === 3 && crn === 13 && crm === 0 && op2 === 3 && l) { e.get(P_S).mem(OP.i64_load, 1, STPIDRRO).setx(rt); return OK; }   // TPIDRRO_EL0 (macho adaptation)
  if (op0 === 3 && op1 === 3 && crn === 4 && crm === 2 && op2 === 0) {   // NZCV
    if (l) { e.flag(LN).i32(31).op(OP.i32_shl).flag(LZ).i32(30).op(OP.i32_shl).op(OP.i32_or).flag(LC).i32(29).op(OP.i32_shl).op(OP.i32_or).flag(LV).i32(28).op(OP.i32_shl).op(OP.i32_or).op(OP.i64_extend_i32_u).setx(rt); return OK; }
    e.x(rt).i64(28).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U0);
    for (const [local, b] of [[LN, 3], [LZ, 2], [LC, 1], [LV, 0]]) e.get(U0).i32(b).op(OP.i32_shr_u).i32(1).op(OP.i32_and).setFlag(local);
    return OK;
  }
  if (op0 === 1 && crn === 7 && l === 0 && !(op1 === 3 && crm === 4 && op2 === 1)) return OK;   // cache maintenance (DC / IC) other than DC ZVA: no effect on this memory
  return null;
}

function dataRegister(e, word) {
  const sf = bit(word, 31), width = sf ? 64 : 32, rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), op1 = bit(word, 28), op2 = field(word, 21, 4);
  if (!op1 && !(op2 & 8)) {   // logical (shifted register)
    const opc = field(word, 29, 2), n = bit(word, 21), type = field(word, 22, 2), amount = field(word, 10, 6);
    if (!sf && amount > 31) return null;
    const w64 = width === 64;
    e.shifted(rm, type, amount, width); if (n) { if (w64) e.i64(-1).op(OP.i64_xor); else e.i32(-1).op(OP.i32_xor); }
    if (w64) e.set(T1).x(rn).get(T1); else e.set(U1).x32(rn).get(U1);
    e.op(w64 ? [OP.i64_and, OP.i64_or, OP.i64_xor, OP.i64_and][opc] : [OP.i32_and, OP.i32_or, OP.i32_xor, OP.i32_and][opc]);
    if (opc === 3) { e.set(w64 ? T2 : U2).logicFlags(w64 ? T2 : U2, width).get(w64 ? T2 : U2); }
    if (w64) e.setx(rd); else e.setx32(rd);
    return OK;
  }
  if (!op1 && (op2 & 8)) {   // add / sub, shifted or extended register
    const sub = bit(word, 30), flags = bit(word, 29), w64 = width === 64;
    if (!bit(word, 21)) {   // shifted
      const type = field(word, 22, 2), amount = field(word, 10, 6);
      if (type === 3 || (!sf && amount > 31)) return null;
      if (w64) { e.x(rn).set(T0).shifted(rm, type, amount, 64); if (sub) e.i64(-1).op(OP.i64_xor); e.set(T1).addWithCarry(64, sub ? 1 : 0, flags).get(T2).setx(rd); }
      else { e.x32(rn).set(U0).shifted(rm, type, amount, 32); if (sub) e.i32(-1).op(OP.i32_xor); e.set(U1).addWithCarry(32, sub ? 1 : 0, flags).get(U2).setx32(rd); }
      return OK;
    }
    const option = field(word, 13, 3), shift = field(word, 10, 3);   // extended
    if (shift > 4 || field(word, 22, 2) !== 0) return null;
    if (w64) { e.xsp(rn).set(T0).extended(rm, option, shift); if (sub) e.i64(-1).op(OP.i64_xor); e.set(T1).addWithCarry(64, sub ? 1 : 0, flags).get(T2); }
    else { e.xsp(rn).op(OP.i32_wrap_i64).set(U0).extended(rm, option, shift).op(OP.i32_wrap_i64); if (sub) e.i32(-1).op(OP.i32_xor); e.set(U1).addWithCarry(32, sub ? 1 : 0, flags).get(U2).op(OP.i64_extend_i32_u); }
    if (flags) e.setx(rd); else e.setxsp(rd);
    return OK;
  }
  const op = field(word, 21, 4);
  if (op === 0b0000) {   // ADC / ADCS / SBC / SBCS
    if (field(word, 10, 6) !== 0) return null;
    const sub = bit(word, 30), flags = bit(word, 29);
    if (width === 64) { e.x(rn).set(T0).x(rm); if (sub) e.i64(-1).op(OP.i64_xor); e.set(T1).addWithCarry(64, 'c', flags).get(T2).setx(rd); }
    else { e.x32(rn).set(U0).x32(rm); if (sub) e.i32(-1).op(OP.i32_xor); e.set(U1).addWithCarry(32, 'c', flags).get(U2).setx32(rd); }
    return OK;
  }
  if (op === 0b0010) {   // CCMP / CCMN (register, immediate)
    if (bit(word, 10) || bit(word, 4) || !bit(word, 29)) return null;
    const sub = bit(word, 30), imm = bit(word, 11), nzcv = word & 15, w64 = width === 64;
    e.cond(field(word, 12, 4)).open(OP.if); e.noLazy = true;   // the flags of both arms: eager
    if (w64) { e.x(rn).set(T0); if (imm) e.i64(rm); else e.x(rm); if (sub) e.i64(-1).op(OP.i64_xor); e.set(T1).addWithCarry(64, sub ? 1 : 0, true); }
    else { e.x32(rn).set(U0); if (imm) e.i32(rm); else e.x32(rm); if (sub) e.i32(-1).op(OP.i32_xor); e.set(U1).addWithCarry(32, sub ? 1 : 0, true); }
    e.noLazy = false;
    e.else().i32((nzcv >> 3) & 1).setFlag(LN).i32((nzcv >> 2) & 1).setFlag(LZ).i32((nzcv >> 1) & 1).setFlag(LC).i32(nzcv & 1).setFlag(LV).end();
    return OK;
  }
  if (op === 0b0100) {   // CSEL / CSINC / CSINV / CSNEG
    if (bit(word, 11) || bit(word, 29)) return null;
    const opc = (bit(word, 30) << 1) | bit(word, 10), mask = sf ? M64 : M32;
    e.x(rn); if (!sf) e.i64(M32).op(OP.i64_and);
    e.x(rm);
    if (opc === 1) e.i64(1).op(OP.i64_add); else if (opc === 2) e.i64(-1).op(OP.i64_xor); else if (opc === 3) e.set(T0).i64(0).get(T0).op(OP.i64_sub);
    if (!sf || opc !== 0) e.i64(mask).op(OP.i64_and);
    e.cond(field(word, 12, 4)).op(OP.select).setx(rd);
    return OK;
  }
  if (op === 0b0110) {
    if (bit(word, 29)) return null;
    if (bit(word, 30)) return oneSource(e, word, sf, rd, rn);
    const opcode = field(word, 10, 6), w64 = width === 64;   // two source
    if (opcode === 2 || opcode === 3) {   // UDIV / SDIV: division by zero is 0, the most negative value / -1 is itself
      if (w64) {
        e.x(rm).tee(T1).op(OP.i64_eqz).open(OP.if, T.i64); e.i64(0).else();
        if (opcode === 2) e.x(rn).get(T1).op(OP.i64_div_u);
        else { e.x(rn).tee(T0).i64(MIN64).op(OP.i64_eq).get(T1).i64(-1).op(OP.i64_eq, OP.i32_and).open(OP.if, T.i64); e.i64(MIN64).else().get(T0).get(T1).op(OP.i64_div_s).end(); }
        e.end().setx(rd);
      } else {
        e.x32(rm).tee(U1).op(OP.i32_eqz).open(OP.if, T.i32); e.i32(0).else();
        if (opcode === 2) e.x32(rn).get(U1).op(OP.i32_div_u);
        else { e.x32(rn).tee(U0).i32(-0x80000000).op(OP.i32_eq).get(U1).i32(-1).op(OP.i32_eq, OP.i32_and).open(OP.if, T.i32); e.i32(-0x80000000).else().get(U0).get(U1).op(OP.i32_div_s).end(); }
        e.end().setx32(rd);
      }
      return OK;
    }
    if (opcode >= 8 && opcode <= 11) {   // LSLV / LSRV / ASRV / RORV: the amount is Rm modulo the width, as WebAssembly's shifts take it
      if (w64) e.x(rn).x(rm).op([OP.i64_shl, OP.i64_shr_u, OP.i64_shr_s, OP.i64_rotr][opcode - 8]).setx(rd);
      else e.x32(rn).x32(rm).op([OP.i32_shl, OP.i32_shr_u, OP.i32_shr_s, OP.i32_rotr][opcode - 8]).setx32(rd);
      return OK;
    }
    if (opcode === 12 && w64) {   // PACGA Xd, Xn, Xm|SP: matches cpu.js PACGA_MUL
      e.x(rn).xsp(rm).op(OP.i64_xor).i64(0x9e3779b185ebca87n).op(OP.i64_mul).i64(0xffffffff00000000n).op(OP.i64_and).setx(rd);
      return OK;
    }
    return null;   // CRC32
  }
  if (op1 && (op2 & 8)) {   // data processing (3 source)
    const op31 = field(word, 21, 3), o0 = bit(word, 15), ra = field(word, 10, 5);
    if (field(word, 29, 2) !== 0) return null;
    if (op31 === 0) {   // MADD / MSUB
      if (sf) { e.x(rn).x(rm).op(OP.i64_mul).set(T0); if (o0) e.x(ra).get(T0).op(OP.i64_sub); else e.x(ra).get(T0).op(OP.i64_add); e.setx(rd); }
      else { e.x32(rn).x32(rm).op(OP.i32_mul).set(U0); if (o0) e.x32(ra).get(U0).op(OP.i32_sub); else e.x32(ra).get(U0).op(OP.i32_add); e.setx32(rd); }
      return OK;
    }
    if (!sf) return null;
    if (op31 === 1 || op31 === 5) {   // SMADDL / SMSUBL / UMADDL / UMSUBL
      const ext = op31 === 1 ? OP.i64_extend_i32_s : OP.i64_extend_i32_u;
      e.x32(rn).op(ext).x32(rm).op(ext).op(OP.i64_mul).set(T0); if (o0) e.x(ra).get(T0).op(OP.i64_sub); else e.x(ra).get(T0).op(OP.i64_add); e.setx(rd);
      return OK;
    }
    if ((op31 === 2 || op31 === 6) && !o0) {   // SMULH / UMULH: the high half of the 128-bit product, from 32-bit limbs
      e.x(rn).set(T0).x(rm).set(T1); umulh(e);   // T2 = high (unsigned)
      if (op31 === 2) {   // signed: subtract b when a < 0 and a when b < 0
        e.get(T2).get(T1).i64(0).get(T0).i64(0).op(OP.i64_lt_s).op(OP.select).op(OP.i64_sub).get(T0).i64(0).get(T1).i64(0).op(OP.i64_lt_s).op(OP.select).op(OP.i64_sub).set(T2);
      }
      e.get(T2).setx(rd); return OK;
    }
    return null;
  }
  return null;
}
/** T2 = high 64 bits of T0 * T1 (unsigned); T3..T6 scratch. */
function umulh(e) {
  const lo = l => e.get(l).i64(M32).op(OP.i64_and), hi = l => e.get(l).i64(32).op(OP.i64_shr_u);
  lo(T0); lo(T1); e.op(OP.i64_mul).i64(32).op(OP.i64_shr_u).set(T3);                                                   // k = (aL*bL) >> 32
  hi(T0); lo(T1); e.op(OP.i64_mul).get(T3).op(OP.i64_add).set(T4);                                                    // t = aH*bL + k
  e.get(T4).i64(32).op(OP.i64_shr_u).set(T5);                                                                         // w2 = t >> 32
  lo(T0); hi(T1); e.op(OP.i64_mul).get(T4).i64(M32).op(OP.i64_and).op(OP.i64_add).i64(32).op(OP.i64_shr_u).set(T6);    // k2 = (aL*bH + (t & M32)) >> 32
  hi(T0); hi(T1); e.op(OP.i64_mul).get(T5).op(OP.i64_add).get(T6).op(OP.i64_add).set(T2);                              // aH*bH + w2 + k2
}
const BSWAP = [[8, 0x00ff00ff00ff00ffn], [16, 0x0000ffff0000ffffn]];
/** Swaps adjacent `size`-bit fields of the i64 in T0 (mask selects the low fields). */
function swapFields(e, size, mask) { e.get(T0).i64(size).op(OP.i64_shr_u).i64(mask).op(OP.i64_and).get(T0).i64(mask).op(OP.i64_and).i64(size).op(OP.i64_shl).op(OP.i64_or).set(T0); }
function oneSource(e, word, sf, rd, rn) {
  const opcode = field(word, 10, 6), opcode2 = field(word, 16, 5);
  if (opcode2 === 1 && sf) {   // ARMv8.3 PAC / AUT / XPAC (1-source)
    if (opcode <= 3) return OK;
    if (opcode === 4 || opcode === 5) { e.x(rd).i64(0x0000ffffffffffffn).op(OP.i64_and).setx(rd); return OK; }
    if (opcode === 6 || opcode === 7) { e.x(rd).i64(0xff00ffffffffffffn).op(OP.i64_and).setx(rd); return OK; }
    if (rn === 31) {
      if (opcode <= 11) return OK;
      if (opcode === 12 || opcode === 13 || opcode === 16) { e.x(rd).i64(0x0000ffffffffffffn).op(OP.i64_and).setx(rd); return OK; }
      if (opcode === 14 || opcode === 15 || opcode === 17) { e.x(rd).i64(0xff00ffffffffffffn).op(OP.i64_and).setx(rd); return OK; }
    }
    return null;
  }
  if (opcode2 !== 0 || opcode > 5 || (!sf && opcode === 3)) return null;
  if (opcode === 4 || opcode === 5) {   // CLZ / CLS (CLS = CLZ(x ^ (x >> 1, arithmetic)) - 1)
    if (sf) { if (opcode === 4) e.x(rn).op(OP.i64_clz); else e.x(rn).tee(T0).get(T0).i64(1).op(OP.i64_shr_s).op(OP.i64_xor, OP.i64_clz).i64(1).op(OP.i64_sub); e.setx(rd); }
    else { if (opcode === 4) e.x32(rn).op(OP.i32_clz); else e.x32(rn).tee(U0).get(U0).i32(1).op(OP.i32_shr_s).op(OP.i32_xor, OP.i32_clz).i32(1).op(OP.i32_sub); e.setx32(rd); }
    return OK;
  }
  e.x(rn); if (!sf) e.i64(M32).op(OP.i64_and); e.set(T0);
  if (opcode === 0) {   // RBIT: swap bits, pairs, nibbles, then the bytes
    swapFields(e, 1, 0x5555555555555555n); swapFields(e, 2, 0x3333333333333333n); swapFields(e, 4, 0x0f0f0f0f0f0f0f0fn);
    for (const [s, m] of BSWAP) swapFields(e, s, m); e.get(T0).i64(32).op(OP.i64_rotr).set(T0);
    if (!sf) e.get(T0).i64(32).op(OP.i64_shr_u).set(T0);
  } else if (opcode === 1) swapFields(e, 8, 0x00ff00ff00ff00ffn);   // REV16
  else if (opcode === 2) { for (const [s, m] of BSWAP) swapFields(e, s, m); }   // REV32 (64-bit) / REV (32-bit): the bytes of each word
  else { for (const [s, m] of BSWAP) swapFields(e, s, m); e.get(T0).i64(32).op(OP.i64_rotr).set(T0); }   // REV (64-bit)
  e.get(T0).setx(rd); return OK;
}

function loadStore(e, word, at) {
  const cls = field(word, 27, 3), v = bit(word, 26);
  if (cls === 0b001 && !v) return exclusiveOrdered(e, word);
  if (cls === 0b011 && !bit(word, 24)) return literal(e, word, at);
  if (cls === 0b101) return pair(e, word);
  if (cls === 0b111) return single(e, word);
  if (cls === 0b001 && v && (word & 0xbf000000) === 0x0c000000) return structures(e, word);
  if (cls === 0b001 && v && (word & 0xbf000000) === 0x0d000000) return singleStructure(e, word);
  return null;   // single-structure SIMD loads and stores, LDAPR/STLUR, memory tagging: the interpreter
}
function literal(e, word, at) {
  const opc = field(word, 30, 2), v = bit(word, 26), rt = word & 31, address = at + signExtend(field(word, 5, 19), 19) * 4;
  if (v) { if (opc === 3) return null; const bytes = [4, 8, 16][opc]; e.noTag = e.memCheck === true; e.pcI64(BigInt.asUintN(64, BigInt(address))).access(bytes, false).loadVector(rt, bytes); return OK; }
  if (opc === 3) return OK;   // PRFM (literal): no effect
  const bytes = opc === 1 ? 8 : 4;
  e.noTag = e.memCheck === true; e.pcI64(BigInt.asUintN(64, BigInt(address))).access(bytes, false).load(bytes, opc === 2).setx(rt);
  return OK;
}
function pair(e, word) {
  const opc = field(word, 30, 2), v = bit(word, 26), mode = field(word, 23, 2), l = bit(word, 22), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31;
  if (opc === 3 || (!v && opc === 1 && !l)) return null;
  const bytes = v ? 4 << opc : opc === 2 ? 8 : 4, signed = !v && opc === 1, offset = signExtend(field(word, 15, 7), 7) * bytes;
  const m = e.memg?.[e.k];
  if (m) {   // memGroups: checked with its group (groupCheck), at its offset from the group's local
    const d = m.off - m.g.lo; e.at = m.g.lidx;
    if (l) {
      if (v) e.loadVector(rt, bytes, d).loadVector(rt2, bytes, d + bytes);
      else e.load(bytes, signed, d).set(T2).load(bytes, signed, d + bytes).set(T3).get(T2).setx(rt).get(T3).setx(rt2);
    } else if (v) e.storeVector(rt, bytes, d).storeVector(rt2, bytes, d + bytes);
    else e.get(e.at).x(rt).storeOp(bytes, d).get(e.at).x(rt2).storeOp(bytes, d + bytes);
    e.at = TO;
    if (m.wb !== null) { e.xsp(rn); if (m.wb) e.i64(m.wb).op(OP.i64_add); e.setxsp(rn); }
    return OK;
  }
  e.baseImm(rn, mode === 1 ? 0 : offset).get(T1).access(2 * bytes, !l);
  if (l) {
    if (v) e.loadVector(rt, bytes).loadVector(rt2, bytes, bytes);
    else e.load(bytes, signed).set(T2).load(bytes, signed, bytes).set(T3).get(T2).setx(rt).get(T3).setx(rt2);
  } else if (v) e.storeVector(rt, bytes).storeVector(rt2, bytes, bytes);
  else e.get(TO).x(rt).storeOp(bytes).get(TO).x(rt2).storeOp(bytes, bytes);
  if (mode === 1 || mode === 3) { e.get(T0); if (offset) e.i64(offset).op(OP.i64_add); e.setxsp(rn); }
  return OK;
}
function single(e, word) {
  const size = field(word, 30, 2), v = bit(word, 26), opc = field(word, 22, 2), rn = field(word, 5, 5), rt = word & 31;
  if (!bit(word, 24) && bit(word, 21) && !v) {
    const sub = field(word, 10, 2);
    if (sub === 0b00) return atomic(e, word);   // bits 23:22 are the atomics' acquire / release
    if (size === 3 && (sub === 0b01 || sub === 0b11)) {   // ARMv8.3 LDRAA / LDRAB Xt, [Xn|SP, #simm10*8]{!}
      const sBit = bit(word, 22), imm9 = field(word, 12, 9), wb = bit(word, 11);
      const simm10 = signExtend((sBit << 9) | imm9, 10) * 8;
      e.xsp(rn).i64(0xff00ffffffffffffn).op(OP.i64_and).tee(T0);
      if (simm10) e.i64(simm10).op(OP.i64_add);
      e.set(T1).get(T1).access(8, false).load(8, false).setx(rt);
      if (wb) { e.get(T0); if (simm10) e.i64(simm10).op(OP.i64_add); e.setxsp(rn); }
      return OK;
    }
  }
  if (v && (opc & 2) && size !== 0) return null;
  const scale = v ? (opc & 2 ? 16 : 1 << size) : 1 << size;
  // the operation, decided first: vector load/store, store, load (zero / sign to 64 / sign to 32), prefetch
  let kind;
  if (v) kind = opc & 1 ? 'vload' : 'vstore';
  else if (opc === 0) kind = 'store'; else if (opc === 1) kind = 'load';
  else if (opc === 2) kind = size === 3 ? 'prfm' : 'load64s';
  else if (size < 2) kind = 'load32s'; else return null;
  let writeback = null;   // the value to write back to Xn|SP (an emitter of i64), after the access
  const m = kind !== 'prfm' ? e.memg?.[e.k] : undefined;
  if (m) {   // memGroups: checked with its group (groupCheck), at its offset from the group's local
    const bytes = v ? (opc & 2 ? 16 : 1 << size) : 1 << size, d = m.off - m.g.lo; e.at = m.g.lidx;
    switch (kind) {
      case 'vload': e.loadVector(rt, bytes, d); break;
      case 'vstore': e.storeVector(rt, bytes, d); break;
      case 'store': e.get(e.at).x(rt).storeOp(bytes, d); break;
      case 'load': e.load(bytes, false, d).setx(rt); break;
      case 'load64s': e.load(bytes, true, d).setx(rt); break;
      default: e.load(bytes, true, d).i64(M32).op(OP.i64_and).setx(rt);
    }
    e.at = TO;
    if (m.wb !== null) { e.xsp(rn); if (m.wb) e.i64(m.wb).op(OP.i64_add); e.setxsp(rn); }
    return OK;
  }
  if (bit(word, 24)) {   // unsigned immediate
    if (kind === 'prfm') return OK;
    e.baseImm(rn, field(word, 10, 12) * scale);
  } else if (bit(word, 21)) {
    if (field(word, 10, 2) !== 0b10) return null;
    const option = field(word, 13, 3); if (!(option & 2)) return null;   // UXTW, LSL (UXTX), SXTW, SXTX
    if (kind === 'prfm') return OK;
    e.xsp(rn).extended(field(word, 16, 5), option, bit(word, 12) ? Math.log2(scale) : 0).op(OP.i64_add).set(T1);
  } else {
    const imm9 = signExtend(field(word, 12, 9), 9), mode = field(word, 10, 2);
    if (kind === 'prfm') { if (mode === 0) return OK; return null; }   // PRFUM; other prefetch forms are unallocated
    if (mode === 1) { e.baseImm(rn, 0); writeback = imm9; }
    else if (mode === 3) { e.baseImm(rn, imm9); writeback = imm9; }
    else e.baseImm(rn, imm9);
  }
  const bytes = v ? (opc & 2 ? 16 : 1 << size) : 1 << size;
  e.get(T1).access(bytes, kind === 'store' || kind === 'vstore');
  switch (kind) {
    case 'vload': e.loadVector(rt, bytes); break;
    case 'vstore': e.storeVector(rt, bytes); break;
    case 'store': e.get(TO).x(rt).storeOp(bytes); break;
    case 'load': e.load(bytes, false).setx(rt); break;
    case 'load64s': e.load(bytes, true).setx(rt); break;
    default: e.load(bytes, true).i64(M32).op(OP.i64_and).setx(rt);   // sign-extended to 32 bits, zero above
  }
  if (writeback !== null) { e.get(T0); if (writeback) e.i64(writeback).op(OP.i64_add); e.setxsp(rn); }
  return OK;
}
// shared-memory atomics of every width (macho adaptation, parallel guest threads): with a memory shared with parallel guest Workers every exclusive, CAS and LSE
// form is one WebAssembly atomic (an i64 atomic load or compare-and-exchange of 1, 2, 4 or 8 bytes, zero-extended), or holds the pair lock (16-byte pairs):
// a plain read then write would lose another Worker's store made in between. Misaligned forms leave for the interpreter (an atomic traps when misaligned).
const ALOAD = [ATOMIC.i64_load8_u, ATOMIC.i64_load16_u, ATOMIC.i64_load32_u, ATOMIC.i64_load], ACMPXCHG = [ATOMIC.i64_rmw8_cmpxchg_u, ATOMIC.i64_rmw16_cmpxchg_u, ATOMIC.i64_rmw32_cmpxchg_u, ATOMIC.i64_rmw_cmpxchg];
const log2Bytes = bytes => bytes === 8 ? 3 : bytes === 4 ? 2 : bytes === 2 ? 1 : 0, widthMask = bytes => bytes < 8 ? (1n << BigInt(8 * bytes)) - 1n : M64;
/** The checked address's `bytes` (i64, zero-extended), atomically. */
const aload = (e, bytes) => e.get(TO).atomic(ALOAD[log2Bytes(bytes)], 0, 4096, log2Bytes(bytes));
/** [checked address (TO), expected, replacement] -> the value the memory held; the replacement stored when it equalled expected (both i64, the width's bits). */
const acmpxchg = (e, bytes) => e.atomic(ACMPXCHG[log2Bytes(bytes)], 0, 4096, log2Bytes(bytes));
/** Takes the pair lock (PAIR_LOCKS, pairLockIndex) of the guest address in T1, its state address left in U2; the section between it and pairUnlocked is a few
 *  loads and stores of an address already checked (nothing in it can leave the function). The table's place is relative to the chain cache's (RELOC.HASH_AT). */
function pairLocked(e) {
  e.get(T1).op(OP.i32_wrap_i64).tee(U2).i32(4).op(OP.i32_shr_u).get(U2).i32(12).op(OP.i32_shr_u, OP.i32_xor).i32(PAIR_LOCKS - 1).op(OP.i32_and).i32(2).op(OP.i32_shl);
  if (e.relocs) e.relocs.push([e.length, RELOC.HASH_AT, e.pairLocks.hashAt]);
  e.i32(e.pairLocks.hashAt).op(OP.i32_add).i32(e.pairLocks.delta).op(OP.i32_add).set(U2);
  e.open(OP.loop); e.get(U2).i32(0).i32(1).atomic(ATOMIC.i32_rmw_cmpxchg, 1, 0, 2).op(OP.br_if, 0); e.end();
}
const pairUnlocked = e => e.get(U2).i32(0).atomic(ATOMIC.i32_store, 1, 0, 2);
function exclusiveOrdered(e, word) {
  const size = field(word, 30, 2), o2 = bit(word, 23), l = bit(word, 22), o1 = bit(word, 21), rs = field(word, 16, 5), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31, bytes = 1 << size;
  const monitorHere = () => e.get(P_S).mem(OP.i32_load, 1, SEXCLV).get(P_S).mem(OP.i64_load, 1, SEXCL).get(T1).op(OP.i64_eq, OP.i32_and);
  const arm = () => { e.get(P_S).i32(1).mem(OP.i32_store, 1, SEXCLV); e.get(P_S).get(T1).mem(OP.i64_store, 1, SEXCL); };
  const clear = () => e.get(P_S).i32(0).mem(OP.i32_store, 1, SEXCLV);
  const alignCheck = (b) => { if (b > 1) e.get(TO).i64(b - 1).op(OP.i64_and, OP.i64_eqz, OP.i32_eqz).bailIf(); };
  const status = () => { e.get(U0).op(OP.i64_extend_i32_u).setx(rs); clear(); return OK; };
  if (o2 === 0 && o1 === 0) {   // LDXR / LDAXR / STXR / STLXR
    e.xsp(rn).set(T1);
    if (e.shared) {   // the load keeps its value (SEXCLVAL); the store is a compare-and-exchange against it
      if (l) { e.get(T1).access(bytes, false); alignCheck(bytes); aload(e, bytes).tee(T2).setx(rt); arm(); e.get(P_S).get(T2).mem(OP.i64_store, 1, SEXCLVAL); return OK; }
      e.i32(1).set(U0);   // default: failed (Rs = 1)
      monitorHere(); e.open(OP.if);
      e.get(T1).access(bytes, true); alignCheck(bytes);
      e.get(TO).get(P_S).mem(OP.i64_load, 1, SEXCLVAL).tee(T2).x(rt); if (bytes < 8) e.i64(widthMask(bytes)).op(OP.i64_and);
      acmpxchg(e, bytes).get(T2).op(OP.i64_ne).set(U0);
      e.end();
      return status();
    }
    if (l) { e.get(T1).access(bytes, false).load(bytes, false).setx(rt); arm(); return OK; }
    monitorHere(); e.tee(U0).open(OP.if); e.get(T1).access(bytes, true).get(TO).x(rt).storeOp(bytes); e.end();
    e.get(U0).op(OP.i32_eqz, OP.i64_extend_i32_u).setx(rs); clear(); return OK;
  }
  if (o2 === 0 && o1 === 1) {   // LDXP / LDAXP / STXP / STLXP; size 0 and 1: CASP
    if (size < 2) return e.shared ? (e.pairLocks ? casp(e, word) : null) : (tierTuning.casp !== false ? casp(e, word) : null);
    e.xsp(rn).set(T1);
    if (e.shared && bytes === 4) {   // a pair of words: one 8-byte atomic, its value kept whole (SEXCLVAL)
      if (l) { e.get(T1).access(8, false); alignCheck(8); aload(e, 8).tee(T2).i64(M32).op(OP.i64_and).setx(rt); e.get(T2).i64(32).op(OP.i64_shr_u).setx(rt2); arm(); e.get(P_S).get(T2).mem(OP.i64_store, 1, SEXCLVAL); return OK; }
      e.i32(1).set(U0); monitorHere(); e.open(OP.if);
      e.get(T1).access(8, true); alignCheck(8);
      e.get(TO).get(P_S).mem(OP.i64_load, 1, SEXCLVAL).tee(T2).x(rt).i64(M32).op(OP.i64_and).x(rt2).i64(32).op(OP.i64_shl, OP.i64_or);
      acmpxchg(e, 8).get(T2).op(OP.i64_ne).set(U0);
      e.end();
      return status();
    }
    if (e.shared) {   // two X registers: under the pair lock, the store only when the memory still holds both values the load read (SEXCLVAL, SEXCLVAL2)
      if (!e.pairLocks) return null;
      if (l) {
        e.get(T1).access(16, false); alignCheck(16); pairLocked(e); e.load(8, false).set(T2).load(8, false, 8).set(T3); pairUnlocked(e);
        e.get(T2).setx(rt).get(T3).setx(rt2); arm(); e.get(P_S).get(T2).mem(OP.i64_store, 1, SEXCLVAL); e.get(P_S).get(T3).mem(OP.i64_store, 1, SEXCLVAL2); return OK;
      }
      e.i32(1).set(U0); monitorHere(); e.open(OP.if);
      e.get(T1).access(16, true); alignCheck(16); pairLocked(e);
      e.load(8, false).get(P_S).mem(OP.i64_load, 1, SEXCLVAL).op(OP.i64_eq).load(8, false, 8).get(P_S).mem(OP.i64_load, 1, SEXCLVAL2).op(OP.i64_eq, OP.i32_and).open(OP.if);
      e.get(TO).x(rt).storeOp(8).get(TO).x(rt2).storeOp(8, 8).i32(0).set(U0);
      e.end(); pairUnlocked(e);
      e.end();
      return status();
    }
    if (l) { e.get(T1).access(2 * bytes, false).load(bytes, false).set(T2).load(bytes, false, bytes).set(T3).get(T2).setx(rt).get(T3).setx(rt2); arm(); return OK; }
    monitorHere(); e.tee(U0).open(OP.if); e.get(T1).access(2 * bytes, true).get(TO).x(rt).storeOp(bytes).get(TO).x(rt2).storeOp(bytes, bytes); e.end();
    e.get(U0).op(OP.i32_eqz, OP.i64_extend_i32_u).setx(rs); clear(); return OK;
  }
  if (o2 === 1 && o1 === 0) {   // LDAR / STLR / LDLAR / STLLR
    e.xsp(rn).access(bytes, !l);
    if (e.shared && bytes > 1) alignCheck(bytes);
    if (e.shared) {
      if (l) aload(e, bytes).setx(rt);
      else if (bytes === 8) e.get(TO).x(rt).atomic(ATOMIC.i64_store, 0, 4096, 3);
      else if (bytes === 4) e.get(TO).x32(rt).atomic(ATOMIC.i32_store, 0, 4096, 2);
      else { e.fence(); e.get(TO).x(rt).storeOp(bytes); e.fence(); }
      return OK;
    }
    if (l) e.load(bytes, false).setx(rt); else e.get(TO).x(rt).storeOp(bytes);
    return OK;
  }
  if (rt2 !== 31) return null;
  // CAS / CASA / CASL / CASAL: the old value to Rs; the new one stored when the old one equals Rs
  e.xsp(rn).access(bytes, true);
  if (e.shared) {
    alignCheck(bytes);
    e.get(TO).x(rs); if (bytes < 8) e.i64(widthMask(bytes)).op(OP.i64_and); e.x(rt); acmpxchg(e, bytes).setx(rs);
    return OK;
  }
  e.load(bytes, false).set(T2);
  e.get(T2).x(rs); if (bytes < 8) e.i64((1n << BigInt(8 * bytes)) - 1n).op(OP.i64_and); e.op(OP.i64_eq).open(OP.if); e.get(TO).x(rt).storeOp(bytes); e.end();
  e.get(T2).setx(rs);
  return OK;
}
/** CASP / CASPA / CASPL / CASPAL (as the interpreter's casp): two W registers or two X registers compare-and-exchange.
 *  Odd Rs/Rt or Rt2 != 31 stops in the interpreter (which reports by name). */
function casp(e, word) {
  const sz = bit(word, 30), rs = field(word, 16, 5), rt2 = field(word, 10, 5), rn = field(word, 5, 5), rt = word & 31;
  if (rt2 !== 31 || (rs & 1) || (rt & 1)) return null;
  if (!e.shared) {
    const bytes = sz ? 8 : 4;
    e.xsp(rn).access(2 * bytes, true);
    e.load(bytes, false).set(T2).load(bytes, false, bytes).set(T3);
    if (sz) e.get(T2).x(rs).op(OP.i64_eq).get(T3).x(rs + 1).op(OP.i64_eq, OP.i32_and).open(OP.if);
    else e.get(T2).x(rs).i64(M32).op(OP.i64_and).op(OP.i64_eq).get(T3).x(rs + 1).i64(M32).op(OP.i64_and).op(OP.i64_eq, OP.i32_and).open(OP.if);
    e.get(TO).x(rt).storeOp(bytes).get(TO).x(rt + 1).storeOp(bytes, bytes);
    e.end();
    e.get(T2).setx(rs).get(T3).setx(rs + 1);
    return OK;
  }
  e.xsp(rn).set(T1);
  const alignCheck = (b) => { e.get(TO).i64(b - 1).op(OP.i64_and, OP.i64_eqz, OP.i32_eqz).bailIf(); };
  if (!sz) {
    e.get(T1).access(8, true); alignCheck(8);
    e.get(TO).x(rs).i64(M32).op(OP.i64_and).x(rs + 1).i64(32).op(OP.i64_shl, OP.i64_or).x(rt).i64(M32).op(OP.i64_and).x(rt + 1).i64(32).op(OP.i64_shl, OP.i64_or);
    acmpxchg(e, 8).tee(T2).i64(M32).op(OP.i64_and).setx(rs); e.get(T2).i64(32).op(OP.i64_shr_u).setx(rs + 1);
    return OK;
  }
  e.get(T1).access(16, true); alignCheck(16); pairLocked(e);
  e.load(8, false).set(T2).load(8, false, 8).set(T3);
  e.get(T2).x(rs).op(OP.i64_eq).get(T3).x(rs + 1).op(OP.i64_eq, OP.i32_and).open(OP.if); e.get(TO).x(rt).storeOp(8).get(TO).x(rt + 1).storeOp(8, 8); e.end();
  pairUnlocked(e);
  e.get(T2).setx(rs).get(T3).setx(rs + 1);
  return OK;
}
/** The new value of an LSE operation (opc; SWP when o3) from the old one in T2 and the operand in T3 (both the width's bits), on the stack. */
function lseNext(e, o3, opc, size) {
  if (o3) return e.get(T3);
  switch (opc) {
    case 0: return e.get(T2).get(T3).op(OP.i64_add); case 1: return e.get(T2).get(T3).i64(-1).op(OP.i64_xor).op(OP.i64_and);
    case 2: return e.get(T2).get(T3).op(OP.i64_xor); case 3: return e.get(T2).get(T3).op(OP.i64_or);
    default: {
      const signExt = [OP.i64_extend8_s, OP.i64_extend16_s, OP.i64_extend32_s][size], signed = opc === 4 || opc === 5, max = opc === 4 || opc === 6, cmp = signed ? (max ? OP.i64_gt_s : OP.i64_lt_s) : (max ? OP.i64_gt_u : OP.i64_lt_u);
      e.get(T2).get(T3).get(T2); if (signed && size < 3) e.op(signExt); e.get(T3); if (signed && size < 3) e.op(signExt); return e.op(cmp, OP.select);
    }
  }
}
function atomic(e, word) {   // LSE: LDADD, LDCLR, LDEOR, LDSET, LDSMAX, LDSMIN, LDUMAX, LDUMIN, SWP, LDAPR
  const size = field(word, 30, 2), rs = field(word, 16, 5), o3 = bit(word, 15), opc = field(word, 12, 3), rn = field(word, 5, 5), rt = word & 31, bytes = 1 << size;
  if (o3 && opc !== 0 && opc !== 4) return null;
  const mask = widthMask(bytes);
  const store = !(o3 && opc === 4);
  e.xsp(rn).access(bytes, store);
  if (e.shared && (bytes === 4 || bytes === 8) && (o3 || opc <= 3)) {
    e.get(TO).i64(bytes - 1).op(OP.i64_and, OP.i64_eqz, OP.i32_eqz).bailIf();
    if (!store) {
      // LDAPR
      if (bytes === 8) e.get(TO).atomic(ATOMIC.i64_load, 0, 4096, 3).setx(rt);
      else e.get(TO).atomic(ATOMIC.i32_load, 0, 4096, 2).op(OP.i64_extend_i32_u).setx(rt);
      return OK;
    }
    if (bytes === 8) {
      e.get(TO).x(rs);
      if (!o3 && opc === 1) e.i64(-1).op(OP.i64_xor);
      const opCode = o3 ? ATOMIC.i64_rmw_xchg : [ATOMIC.i64_rmw_add, ATOMIC.i64_rmw_and, ATOMIC.i64_rmw_xor, ATOMIC.i64_rmw_or][opc];
      e.atomic(opCode, 0, 4096, 3).setx(rt);
    } else {
      e.get(TO).x32(rs);
      if (!o3 && opc === 1) e.i32(-1).op(OP.i32_xor);
      const opCode = o3 ? ATOMIC.i32_rmw_xchg : [ATOMIC.i32_rmw_add, ATOMIC.i32_rmw_and, ATOMIC.i32_rmw_xor, ATOMIC.i32_rmw_or][opc];
      e.atomic(opCode, 0, 4096, 2).op(OP.i64_extend_i32_u).setx(rt);
    }
    return OK;
  }
  if (e.shared) {   // the byte and halfword forms, and the min / max ones: a compare-and-exchange loop (read, compute, store unless another thread stored first)
    if (bytes > 1) e.get(TO).i64(bytes - 1).op(OP.i64_and, OP.i64_eqz, OP.i32_eqz).bailIf();
    if (!store) { aload(e, bytes).setx(rt); return OK; }   // LDAPRB / LDAPRH
    e.x(rs); if (bytes < 8) e.i64(mask).op(OP.i64_and); e.set(T3);
    e.open(OP.loop);
    aload(e, bytes).set(T2);
    e.get(TO).get(T2); lseNext(e, o3, opc, size); acmpxchg(e, bytes).get(T2).op(OP.i64_ne).op(OP.br_if, 0);
    e.end();
    e.get(T2).setx(rt);
    return OK;
  }
  e.load(bytes, false).set(T2);   // old
  e.x(rs); if (bytes < 8) e.i64(mask).op(OP.i64_and); e.set(T3);   // operand
  if (store) { e.get(TO); lseNext(e, o3, opc, size); e.storeOp(bytes); }
  e.get(T2).setx(rt);
  return OK;
}

// ---- FMOV (general): a bit copy between a general register and a vector register (no rounding, no NaN handling: exact in WebAssembly). Code that keeps doubles NaN-boxed in
// general registers (a JavaScript engine's values) moves them through these at every arithmetic step. To a vector register the rest of the register is cleared (S, D forms);
// the D[1] forms read or write the upper half only. Register 31 is XZR, as for the interpreter.
function fmovGeneral(e, word) {
  const rd = word & 31, rn = field(word, 5, 5), base = (word & 0xfffffc00) >>> 0;
  if (base === 0x1e260000) { e.get(P_S).mem(OP.i64_load32_u, 1, vreg(rn)).setx(rd); return OK; }   // FMOV Wd, Sn
  if (base === 0x9e660000) { e.get(P_S).mem(OP.i64_load, 1, vreg(rn)).setx(rd); return OK; }   // FMOV Xd, Dn
  if (base === 0x9eae0000) { e.get(P_S).mem(OP.i64_load, 1, vreg(rn) + 8).setx(rd); return OK; }   // FMOV Xd, Vn.D[1]
  if (base === 0x1e270000 || base === 0x9e670000) {   // FMOV Sd, Wn / FMOV Dd, Xn
    e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd));
    e.get(P_S).x(rn); if (base === 0x1e270000) e.i64(M32).op(OP.i64_and); e.mem(OP.i64_store, 1, vreg(rd)); return OK;
  }
  if (base === 0x9eaf0000) { e.get(P_S).x(rn).mem(OP.i64_store, 1, vreg(rd) + 8); return OK; }   // FMOV Vd.D[1], Xn
  return undefined;
}

// ---- scalar floating point (macho adaptation), the forms whose WebAssembly operation gives what Arm64Cpu.fpScalar / fpIntConvert / fpThreeSource compute (the
// interpreter is the reference): FMOV (register, immediate), FABS, FNEG, FSQRT, FCVT between S and D, FRINTN/P/M/Z/X/I, FADD, FSUB, FMUL, FDIV, FNMUL, FMAX, FMIN,
// FMAXNM, FMINNM (a NaN operand gives the other one, as the interpreter), FCMP/FCMPE (register, #0.0), FCSEL, SCVTF/UCVTF and FCVT{N,P,M,Z}{S,U} with general
// registers, FMADD/FMSUB/FNMADD/FNMSUB (one rounding: engine/fma.js's algorithm inline, its JavaScript functions imported for the operands the inline path leaves).
// Single precision: the interpreter computes in double and rounds to float once, which for these operations equals the float operation (no double rounding for
// +, -, *, /, sqrt). SCVTF to S rounds once (the interpreter's residual nudge; f32.convert). FCCMP/FCCMPE (the FCMP flags or the immediate, by condition) and FRINTA
// (trunc, then away from zero when the exact fraction is at least one half) too. FCVTA* and the half-precision forms are left to the interpreter.
//
// The precise floating-point mode (engine/fp-precise.js; macho adaptation, tierTuning.fpPreciseTier): once the program touched the floating-point environment the
// interpreter computes every floating-point instruction exactly with FPSR's flags. The tier then keeps what does no floating-point arithmetic (moves, FABS / FNEG /
// FCSEL / FMOV bit operations, the integer vector set), and translates the common scalar forms with the flags computed exactly: while FPCR is the default (round to
// nearest, no flush-to-zero, no default NaN; otherwise each leaves for the interpreter), for operands that are not NaN or infinite, and in the ranges where the
// error-free transformations below are exact (TwoSum, Dekker's product, the expansion of a fused sum), raising IXC, OFC, UFC as Arm's FPRound does (tininess
// before rounding). Anything else -- a NaN, an infinity, division by zero, an out-of-range conversion, a vector floating-point form -- leaves for the interpreter.
const fload = (e, t, n) => e.get(P_S).mem(t === 'd' ? OP.f64_load : OP.f32_load, 1, vreg(n));
/** Sn / Dn as f64 (single precision promoted, as the interpreter's fget reads it). */
const fload64 = (e, t, n) => { fload(e, t, n); if (t === 's') e.op(OP.f64_promote_f32); return e; };
/** Vd (scalar S or D) <- the value `push()` leaves on the stack; the rest of the register cleared, as setD / setS do. */
function fwrite(e, t, rd, push) {
  push(); e.set(t === 'd' ? F0 : G0);
  e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd));
  e.get(P_S).get(t === 'd' ? F0 : G0).mem(t === 'd' ? OP.f64_store : OP.f32_store, 1, vreg(rd)); return OK;
}
const fop = (t, d, s) => t === 'd' ? d : s;
const DMAX = Number.MAX_VALUE, F32MAX = 3.4028234663852886e38, F32MIN_NORMAL = 2 ** -126, SPLIT = 134217729;
const OFC = 4, UFC = 8, IXC = 16;   // FPSR's cumulative flags (Overflow, Underflow, Inexact; Invalid Operation and Divide by Zero leave for the interpreter)
const absLe = (e, l, k) => e.get(l).op(OP.f64_abs).f64(k).op(OP.f64_le);
const absGe = (e, l, k) => e.get(l).op(OP.f64_abs).f64(k).op(OP.f64_ge);
const nan2 = (e, a, b) => e.get(a).get(a).op(OP.f64_ne).get(b).get(b).op(OP.f64_ne).op(OP.i32_or);   // either f64 local a NaN, as i32
/** The precise mode: leaves for the interpreter while FPCR is not the default (the forms below compute round to nearest only). */
const preciseGuard = e => e.get(P_S).mem(OP.i32_load, 1, SFPCRX).bailIf();
/** FPSR |= the i32 on the stack (the slot's accumulator, ORed into cpu.fpsr when translated code returns). */
const raise = e => { e.set(U2); e.get(P_S).get(P_S).mem(OP.i32_load, 1, SFPFLAGS).get(U2).op(OP.i32_or).mem(OP.i32_store, 1, SFPFLAGS); return e; };
/** i32 select of two constants by the i32 on the stack */
const pick = (e, yes, no) => { e.set(U1).i32(yes).i32(no).get(U1).op(OP.select); return e; };
/** (s, err) = TwoSum(x, y) of f64 locals, Knuth's: exact for finite x, y when x + y does not overflow. FE is scratch: x, y, s are not FE. */
function twoSum(e, x, y, s, err) {
  e.get(x).get(y).op(OP.f64_add).set(s);
  e.get(s).get(x).op(OP.f64_sub).set(FE);
  e.get(x).get(s).get(FE).op(OP.f64_sub).op(OP.f64_sub).get(y).get(FE).op(OP.f64_sub).op(OP.f64_add).set(err);
}
/** hi + lo = x, Veltkamp's split as engine/fma.js computes it (FE scratch) */
function split(e, x, hi, lo) { e.f64(SPLIT).get(x).op(OP.f64_mul).set(FE); e.get(FE).get(FE).get(x).op(OP.f64_sub).op(OP.f64_sub).set(hi); e.get(x).get(hi).op(OP.f64_sub).set(lo); }
/** err = x * y - p exactly, p = x * y already in local p (Dekker, as engine/fma.js: ((ah*bh - p) + ah*bl + al*bh) + al*bl); |x|, |y| <= 2^995 and |p| >= 2^-960. */
function twoProdErr(e, x, y, p, err) {
  split(e, x, FAH, FAL); split(e, y, FBH, FBL);
  e.get(FAH).get(FBH).op(OP.f64_mul).get(p).op(OP.f64_sub).get(FAH).get(FBL).op(OP.f64_mul).op(OP.f64_add).get(FAL).get(FBH).op(OP.f64_mul).op(OP.f64_add).get(FAL).get(FBL).op(OP.f64_mul).op(OP.f64_add).set(err);
}
/** The f64 `s` made odd toward err (engine/fma.js roundToOdd's last step, err the sign of the rounding error): when err != 0, s finite and its last bit even,
 *  s steps one unit toward err; s stays otherwise. On the stack. */
function oddToward(e, s, err) {
  e.get(err).f64(0).op(OP.f64_ne); absLe(e, s, DMAX); e.op(OP.i32_and).get(s).op(OP.i64_reinterpret_f64).tee(T3).i64(1).op(OP.i64_and, OP.i64_eqz, OP.i32_and).open(OP.if, T.f64);
  e.get(T3).i64(1).i64(-1).get(s).f64(0).op(OP.f64_gt).get(err).f64(0).op(OP.f64_gt).op(OP.i32_eq).op(OP.select).op(OP.i64_add).op(OP.f64_reinterpret_i64);
  e.else().get(s).end();
}
const callFma = (e, single) => e.get(FA).get(FB).get(FC).op(OP.call, e.fmaIndex + single);
/** FA * FB + FC rounded once to double, in FZ: engine/fma.js fma. Its fast path inline (Dekker's product, TwoSum, the sum's error rounded to odd); the rest (NaN,
 *  infinity, zero, the far ranges, a result near the subnormals) by the imported fma itself, or (precise) the interpreter. Precise: IXC when inexact. */
function fmaD(e, precise) {
  e.get(FA).get(FB).op(OP.f64_mul).set(FPR);
  absLe(e, FPR, 2 ** 1000); absGe(e, FPR, 2 ** -960); e.op(OP.i32_and); absLe(e, FC, 2 ** 1000); e.op(OP.i32_and); absLe(e, FA, 2 ** 995); e.op(OP.i32_and); absLe(e, FB, 2 ** 995); e.op(OP.i32_and);
  e.get(FC).f64(0).op(OP.f64_eq); absGe(e, FC, 2 ** -960); e.op(OP.i32_or, OP.i32_and);
  const body = () => {
    twoProdErr(e, FA, FB, FPR, FUL);                       // a*b = p + ul
    twoSum(e, FC, FPR, FTH, FTL);                          // c + p = th + tl
    twoSum(e, FTL, FUL, FS, FE); e.get(FE).set(FBL);       // tl + ul = s + err (roundToOdd)
    oddToward(e, FS, FBL); e.get(FTH).op(OP.f64_add).set(FZ);   // th + RO(tl + ul)
  };
  e.set(U0);
  e.get(FA).f64(0).op(OP.f64_eq).get(FB).f64(0).op(OP.f64_eq).op(OP.i32_or).tee(U1);   // a zero factor: p + c, exact (engine/fma.js does the same; the operands are finite)
  if (!precise) {
    e.open(OP.if); e.get(FPR).get(FC).op(OP.f64_add).set(FZ);
    e.else().get(U0).open(OP.if); body(); absGe(e, FZ, 2 ** -960).op(OP.i32_eqz).open(OP.if); callFma(e, 0).set(FZ); e.end();
    e.else(); callFma(e, 0).set(FZ); e.end();
    e.end();
    return;
  }
  e.get(U0).op(OP.i32_or, OP.i32_eqz).bailIf();
  e.get(U1).open(OP.if); e.get(FPR).get(FC).op(OP.f64_add).set(FZ); e.else();
  body(); absGe(e, FZ, 2 ** -960).op(OP.i32_eqz).bailIf();
  // exact? c + p + ul - z, grown into a nonoverlapping expansion (Shewchuk's Grow-Expansion), is zero when every component is
  twoSum(e, FUL, FTL, FAH, FAL); twoSum(e, FAH, FTH, FBH, FBL);           // [FAL, FBL, FBH] = c + p + ul
  e.get(FZ).op(OP.f64_neg).set(FS);
  twoSum(e, FS, FAL, FA, FB); twoSum(e, FA, FBL, FC, FTL); twoSum(e, FC, FBH, FAH, FUL);   // [FB, FTL, FUL, FAH] = that - z
  e.get(FB).f64(0).op(OP.f64_ne).get(FTL).f64(0).op(OP.f64_ne).op(OP.i32_or).get(FUL).f64(0).op(OP.f64_ne).op(OP.i32_or).get(FAH).f64(0).op(OP.f64_ne).op(OP.i32_or);
  pick(e, IXC, 0); raise(e);
  e.end();
}
/** FA * FB + FC (binary32 values as f64) rounded once to binary32 (engine/fma.js fmaf: the exact product, the sum rounded to odd, then to float), an f32 on the stack.
 *  Precise: NaN / infinity leave; IXC, OFC, UFC as FPRound. */
function fmaS(e, precise) {
  e.get(FA).get(FB).op(OP.f64_mul).set(FPR);
  twoSum(e, FC, FPR, FS, FE); e.get(FE).set(FTL);
  if (!precise) { absLe(e, FS, DMAX).open(OP.if, T.f64); oddToward(e, FS, FTL); e.else(); callFma(e, 1); e.end(); e.op(OP.f32_demote_f64); return; }
  absLe(e, FS, DMAX).op(OP.i32_eqz).bailIf();
  oddToward(e, FS, FTL); e.op(OP.f32_demote_f64).set(G1);
  e.get(G1).op(OP.f64_promote_f32).op(OP.f64_neg).set(FZ);
  twoSum(e, FZ, FTL, FA, FB); twoSum(e, FA, FS, FC, FUL);   // th + tl - r = [FB, FUL, FC]
  e.get(FB).f64(0).op(OP.f64_ne).get(FUL).f64(0).op(OP.f64_ne).op(OP.i32_or).get(FC).f64(0).op(OP.f64_ne).op(OP.i32_or).set(U0);   // inexact
  e.get(FS).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_lt).get(FS).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_eq).get(FS).get(FTL).op(OP.f64_mul).f64(0).op(OP.f64_lt).op(OP.i32_and).op(OP.i32_or).set(U1);   // tiny before rounding
  e.get(G1).op(OP.f32_abs).f64(F32MAX).op(OP.f32_demote_f64).op(OP.f32_gt).open(OP.if, T.i32); e.i32(OFC | IXC);
  e.else().get(U0).open(OP.if, T.i32); e.i32(UFC | IXC).i32(IXC).get(U1).op(OP.select); e.else().i32(0).end(); e.end();
  raise(e).get(G1);
}
/** FMADD / FMSUB / FNMADD / FNMSUB, single and double: n*m + a, (-n)*m + a, (-n)*m + (-a), n*m + (-a), as Arm64Cpu.fpThreeSource (finite operands). */
function fpThreeSourceT(e, word) {
  if (!tierTuning.fpFused) return null;
  const type = field(word, 22, 2), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5), o1 = bit(word, 21), o0 = bit(word, 15);
  if (type > 1 || bit(word, 31) || bit(word, 29)) return null;
  const t = type ? 'd' : 's';
  if (e.precise) preciseGuard(e);
  fload64(e, t, rn); if (o0 !== o1) e.op(OP.f64_neg); e.set(FA);   // Arm's operands: FMSUB -n; FNMADD -a, -n; FNMSUB -a
  fload64(e, t, rm).set(FB);
  fload64(e, t, ra); if (o1) e.op(OP.f64_neg); e.set(FC);
  if (e.precise) { absLe(e, FA, DMAX); absLe(e, FB, DMAX); e.op(OP.i32_and); absLe(e, FC, DMAX); e.op(OP.i32_and, OP.i32_eqz).bailIf(); }   // an infinite or NaN operand: the interpreter
  else nan2(e, FA, FB).get(FC).get(FC).op(OP.f64_ne, OP.i32_or).bailIf();   // a NaN operand: the interpreter (Arm's NaN rules on the bits)
  const fused = () => { if (t === 'd') { fmaD(e, e.precise); e.get(FZ); } else fmaS(e, e.precise); };
  if (e.precise) return fwrite(e, t, rd, fused);
  // an infinite operand (no NaN): Arm's FPMulAdd gives the infinite product (when it is one) or the infinite addend, and the default NaN for infinity times
  // zero or infinities of opposite signs (Invalid Operation), as the interpreter's fmaBits; the double-rounded wasm sum could give a NaN where the exact one is infinite
  const INF = Infinity, isInf = l => e.get(l).op(OP.f64_abs).f64(INF).op(OP.f64_eq);
  return fwrite(e, t, rd, () => {
    isInf(FA); isInf(FB); e.op(OP.i32_or).tee(U0); isInf(FC); e.op(OP.i32_or).open(OP.if, t === 'd' ? T.f64 : T.f32);
    e.get(U0); e.get(FA).f64(0).op(OP.f64_eq).get(FB).f64(0).op(OP.f64_eq).op(OP.i32_or); isInf(FC); e.get(FA).get(FB).op(OP.f64_mul).get(FC).op(OP.f64_ne).op(OP.i32_and, OP.i32_or, OP.i32_and).set(U1);   // invalid
    if (t === 'd') { e.i64(0x7ff8000000000000n).op(OP.f64_reinterpret_i64); e.get(FA).get(FB).op(OP.f64_mul).get(FC).get(U0).op(OP.select); e.get(U1).op(OP.select); }
    else { e.i32(0x7fc00000).op(OP.f32_reinterpret_i32); e.get(FA).get(FB).op(OP.f64_mul).get(FC).get(U0).op(OP.select).op(OP.f32_demote_f64); e.get(U1).op(OP.select); }
    e.else(); fused(); e.end();
  });
}
/** The precise mode's two-source forms (FMUL FDIV FADD FSUB FMAX FMIN FMAXNM FMINNM FNMUL): operands that are not NaN or infinite, the flags of FPRound. */
function preciseTwoSource(e, t, op, rd, rn, rm) {
  if (op > 8) return null;
  preciseGuard(e);
  fload64(e, t, rn).set(FA); fload64(e, t, rm).set(FB);
  absLe(e, FA, DMAX); absLe(e, FB, DMAX); e.op(OP.i32_and, OP.i32_eqz).bailIf();   // NaN or infinity: the interpreter
  const d = t === 'd', out = l => { e.get(l); if (!d) e.op(OP.f32_demote_f64); };
  if (op >= 4 && op <= 7) return fwrite(e, t, rd, () => { e.get(FA).get(FB).op(op & 1 ? OP.f64_min : OP.f64_max); if (!d) e.op(OP.f32_demote_f64); });   // no NaN: no flag
  if (op === 2 || op === 3) {   // FADD / FSUB: TwoSum; a tiny sum is exact (no Underflow)
    if (op === 3) e.get(FB).op(OP.f64_neg).set(FB);
    twoSum(e, FA, FB, FS, FTL);
    if (d) { absLe(e, FS, DMAX).open(OP.if, T.i32); e.get(FTL).f64(0).op(OP.f64_ne); pick(e, IXC, 0); e.else().i32(OFC | IXC).end(); raise(e); return fwrite(e, t, rd, () => out(FS)); }
    e.get(FS).op(OP.f32_demote_f64).set(G1);
    e.get(G1).op(OP.f32_abs).f64(F32MAX).op(OP.f32_demote_f64).op(OP.f32_le).open(OP.if, T.i32); e.get(FTL).f64(0).op(OP.f64_ne).get(G1).op(OP.f64_promote_f32).get(FS).op(OP.f64_ne).op(OP.i32_or); pick(e, IXC, 0); e.else().i32(OFC | IXC).end();
    raise(e); return fwrite(e, t, rd, () => e.get(G1));
  }
  if (op === 0 || op === 8) {   // FMUL / FNMUL
    e.get(FA).get(FB).op(OP.f64_mul).set(FPR);
    if (d) {
      e.get(FA).f64(0).op(OP.f64_eq).get(FB).f64(0).op(OP.f64_eq).op(OP.i32_or).set(U0);   // a zero operand: exact
      absLe(e, FPR, DMAX).op(OP.i32_eqz).tee(U1);                                         // overflow
      e.get(U0).op(OP.i32_or); absLe(e, FA, 2 ** 995); absLe(e, FB, 2 ** 995); e.op(OP.i32_and); absGe(e, FPR, 2 ** -960); e.op(OP.i32_and, OP.i32_or, OP.i32_eqz).bailIf();   // else Dekker's range
      twoProdErr(e, FA, FB, FPR, FUL);
      e.get(U1).open(OP.if, T.i32); e.i32(OFC | IXC); e.else().get(U0).open(OP.if, T.i32); e.i32(0); e.else().get(FUL).f64(0).op(OP.f64_ne); pick(e, IXC, 0); e.end(); e.end();
      raise(e); return fwrite(e, t, rd, () => { e.get(FPR); if (op === 8) e.op(OP.f64_neg); });
    }
    e.get(FPR).op(OP.f32_demote_f64).set(G1);   // the product of two floats is exact in double
    e.get(G1).op(OP.f32_abs).f64(F32MAX).op(OP.f32_demote_f64).op(OP.f32_gt).open(OP.if, T.i32); e.i32(OFC | IXC);
    e.else().get(G1).op(OP.f64_promote_f32).get(FPR).op(OP.f64_ne).open(OP.if, T.i32); absLe(e, FPR, F32MIN_NORMAL).get(FPR).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_ne).op(OP.i32_and); pick(e, UFC | IXC, IXC); e.else().i32(0).end(); e.end();
    raise(e); return fwrite(e, t, rd, () => { e.get(G1); if (op === 8) e.op(OP.f32_neg); });
  }
  // FDIV: a zero divisor leaves (Divide by Zero, Invalid)
  e.get(FB).f64(0).op(OP.f64_eq).bailIf();
  e.get(FA).get(FB).op(OP.f64_div).set(FPR);
  if (d) {
    e.get(FA).f64(0).op(OP.f64_eq).set(U0);
    absLe(e, FPR, DMAX).op(OP.i32_eqz).tee(U1);
    e.get(U0).op(OP.i32_or); absLe(e, FPR, 2 ** 995); absGe(e, FPR, 2 ** -960); e.op(OP.i32_and); absLe(e, FB, 2 ** 995); e.op(OP.i32_and); absLe(e, FA, 2 ** 1000); e.op(OP.i32_and); absGe(e, FA, 2 ** -960); e.op(OP.i32_and, OP.i32_or, OP.i32_eqz).bailIf();
    e.get(FPR).get(FB).op(OP.f64_mul).set(FS); twoProdErr(e, FPR, FB, FS, FUL);   // q * b = FS + FUL: exact when that is a
    e.get(U1).open(OP.if, T.i32); e.i32(OFC | IXC); e.else().get(U0).open(OP.if, T.i32); e.i32(0); e.else().get(FS).get(FA).op(OP.f64_ne).get(FUL).f64(0).op(OP.f64_ne).op(OP.i32_or); pick(e, IXC, 0); e.end(); e.end();
    raise(e); return fwrite(e, t, rd, () => e.get(FPR));
  }
  e.get(FPR).op(OP.f32_demote_f64).set(G1);
  e.get(G1).op(OP.f64_promote_f32).tee(FS).get(FB).op(OP.f64_mul).set(FTL);   // r * b, exact in double
  e.get(G1).op(OP.f32_abs).f64(F32MAX).op(OP.f32_demote_f64).op(OP.f32_gt).open(OP.if, T.i32); e.i32(OFC | IXC);
  e.else().get(FTL).get(FA).op(OP.f64_ne).open(OP.if, T.i32);
  e.get(FS).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_lt).get(FS).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_eq).get(FA).op(OP.f64_abs).get(FTL).op(OP.f64_abs).op(OP.f64_lt).op(OP.i32_and).op(OP.i32_or);   // tiny before rounding
  pick(e, UFC | IXC, IXC); e.else().i32(0).end(); e.end();
  raise(e); return fwrite(e, t, rd, () => e.get(G1));
}
function fpScalar(e, word) {
  const rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), type = field(word, 22, 2), bits10 = field(word, 10, 2);
  if (bit(word, 31) && field(word, 10, 6) !== 0) return null;
  if (field(word, 10, 6) === 0) return fpIntConvertT(e, word);
  if (type > 1 || bit(word, 29) || bit(word, 31)) return null;
  const t = type === 1 ? 'd' : 's', P = e.precise;
  if (bits10 === 0b10) {   // 2 source
    const op = field(word, 12, 4);
    if (P) return preciseTwoSource(e, t, op, rd, rn, rm);
    if (op >= 4 && op <= 7) {   // FMAX FMIN FMAXNM FMINNM: on numbers one IEEE max / min (both give +0 for max(-0, +0)); a NaN operand (Arm's NaN rules, the interpreter's minmax) leaves for the interpreter
      if (op >= 6 && !tierTuning.simdMore) return null;
      fload64(e, t, rn).set(FA); fload64(e, t, rm).set(FB); nan2(e, FA, FB).bailIf();
      return fwrite(e, t, rd, () => { fload(e, t, rn); fload(e, t, rm); e.op(fop(t, op & 1 ? OP.f64_min : OP.f64_max, op & 1 ? OP.f32_min : OP.f32_max)); });
    }
    const code = [fop(t, OP.f64_mul, OP.f32_mul), fop(t, OP.f64_div, OP.f32_div), fop(t, OP.f64_add, OP.f32_add), fop(t, OP.f64_sub, OP.f32_sub)][op];
    if (op === 8) return fwrite(e, t, rd, () => { fload(e, t, rn); fload(e, t, rm); e.op(fop(t, OP.f64_mul, OP.f32_mul), fop(t, OP.f64_neg, OP.f32_neg)); });   // FNMUL: -(a * b)
    if (code === undefined) return null;
    return fwrite(e, t, rd, () => { fload(e, t, rn); fload(e, t, rm); e.op(code); });
  }
  if (bits10 === 0b11) {   // FCSEL: a bit copy of the selected register's low element
    const load = t === 'd' ? OP.i64_load : OP.i64_load32_u;
    e.get(P_S).mem(load, 1, vreg(rn)).get(P_S).mem(load, 1, vreg(rm)).cond(field(word, 12, 4)).op(OP.select).set(T0);
    e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd)); e.get(P_S).get(T0).mem(OP.i64_store, 1, vreg(rd)); return OK;
  }
  if (bits10 === 0b01) {   // FCCMP / FCCMPE: the condition holds, NZCV as FCMP; it does not, NZCV the immediate
    const A = t === 'd' ? F0 : G0, B = t === 'd' ? F1 : G1, lt = fop(t, OP.f64_lt, OP.f32_lt), eq = fop(t, OP.f64_eq, OP.f32_eq), ne = fop(t, OP.f64_ne, OP.f32_ne), imm = word & 15;
    if (P) { preciseGuard(e); fload64(e, t, rn).set(FA); fload64(e, t, rm).set(FB); nan2(e, FA, FB).bailIf(); }   // a NaN operand (Invalid Operation): the interpreter
    e.cond(field(word, 12, 4)).set(U0); fload(e, t, rn).set(A); fload(e, t, rm).set(B);
    e.get(A).get(B).op(lt).i32((imm >> 3) & 1).get(U0).op(OP.select).setFlag(LN);
    e.get(A).get(B).op(eq).i32((imm >> 2) & 1).get(U0).op(OP.select).setFlag(LZ);
    e.get(A).get(B).op(lt, OP.i32_eqz).i32((imm >> 1) & 1).get(U0).op(OP.select).setFlag(LC);
    e.get(A).get(A).op(ne).get(B).get(B).op(ne).op(OP.i32_or).i32(imm & 1).get(U0).op(OP.select).setFlag(LV); return OK;
  }
  if (field(word, 10, 3) === 0b100) {   // FMOV (immediate): VFPExpandImm, as the interpreter computes it
    if (field(word, 5, 5) !== 0) return null;
    const imm8 = field(word, 13, 8), sign = imm8 >> 7, exp = (imm8 >> 4) & 7, frac = imm8 & 15, ex = (exp & 4) ? exp - 7 : exp + 1, value = (1 + frac / 16) * Math.pow(2, ex) * (sign ? -1 : 1);
    return fwrite(e, t, rd, () => { e.f64(value); if (t === 's') e.op(OP.f32_demote_f64); });
  }
  if (field(word, 10, 4) === 0b1000) {   // FCMP / FCMPE (register, or #0.0): NZCV as fcompare
    if (field(word, 0, 3) !== 0) return null;
    const A = t === 'd' ? F0 : G0, B = t === 'd' ? F1 : G1, lt = fop(t, OP.f64_lt, OP.f32_lt), eq = fop(t, OP.f64_eq, OP.f32_eq), ne = fop(t, OP.f64_ne, OP.f32_ne);
    fload(e, t, rn).set(A);
    if (word & 8) { e.f64(0); if (t === 's') e.op(OP.f32_demote_f64); } else fload(e, t, rm);
    e.set(B);
    if (P) { preciseGuard(e); e.get(A).get(A).op(ne).get(B).get(B).op(ne).op(OP.i32_or).bailIf(); }   // a NaN operand (Invalid Operation): the interpreter
    e.get(A).get(B).op(lt).setFlag(LN); e.get(A).get(B).op(eq).setFlag(LZ); e.get(A).get(B).op(lt, OP.i32_eqz).setFlag(LC);
    e.get(A).get(A).op(ne).get(B).get(B).op(ne).op(OP.i32_or).setFlag(LV); return OK;
  }
  if (field(word, 10, 5) === 0b10000) {   // 1 source
    const opcode = field(word, 15, 6);
    if (P && opcode >= 3) {   // (FMOV, FABS, FNEG: bits, as below)
      if (![3, 4, 5, 8, 9, 10, 11, 12, 14, 15].includes(opcode) || (opcode === 4 && t !== 'd') || (opcode === 5 && t !== 's')) return null;
      preciseGuard(e); fload64(e, t, rn).set(FA); e.get(FA).get(FA).op(OP.f64_ne).bailIf();   // NaN: the interpreter
      if (opcode === 3) {   // FSQRT: never overflows or underflows; inexact unless r * r == a
        if (t === 's') {
          e.get(FA).f64(0).op(OP.f64_ge); absLe(e, FA, F32MAX); e.op(OP.i32_and, OP.i32_eqz).bailIf();
          e.get(FA).op(OP.f64_sqrt, OP.f32_demote_f64).tee(G1).op(OP.f64_promote_f32).tee(FS).get(FS).op(OP.f64_mul).get(FA).op(OP.f64_ne); pick(e, IXC, 0); raise(e);
          return fwrite(e, t, rd, () => e.get(G1));
        }
        e.get(FA).f64(0).op(OP.f64_eq).tee(U0); e.get(FA).f64(2 ** -960).op(OP.f64_ge).get(FA).f64(2 ** 1000).op(OP.f64_le).op(OP.i32_and, OP.i32_or, OP.i32_eqz).bailIf();
        e.get(FA).op(OP.f64_sqrt).set(FPR); e.get(FPR).get(FPR).op(OP.f64_mul).set(FS); twoProdErr(e, FPR, FPR, FS, FUL);
        e.get(FS).get(FA).op(OP.f64_ne).get(FUL).f64(0).op(OP.f64_ne).op(OP.i32_or).get(U0).op(OP.i32_eqz, OP.i32_and); pick(e, IXC, 0); raise(e);
        return fwrite(e, t, rd, () => e.get(FPR));
      }
      if (opcode === 4) {   // FCVT Sd, Dn: Overflow, Inexact, Underflow (tiny before rounding) as FPRound
        e.get(FA).op(OP.f32_demote_f64).set(G1);
        e.get(G1).op(OP.f32_abs).f64(F32MAX).op(OP.f32_demote_f64).op(OP.f32_gt); absLe(e, FA, DMAX); e.op(OP.i32_and).open(OP.if, T.i32); e.i32(OFC | IXC);
        e.else().get(G1).op(OP.f64_promote_f32).get(FA).op(OP.f64_ne).open(OP.if, T.i32); absLe(e, FA, F32MIN_NORMAL).get(FA).op(OP.f64_abs).f64(F32MIN_NORMAL).op(OP.f64_ne).op(OP.i32_and); pick(e, UFC | IXC, IXC); e.else().i32(0).end(); e.end();
        raise(e); return fwrite(e, 's', rd, () => e.get(G1));
      }
      if (opcode === 5) return fwrite(e, 'd', rd, () => e.get(FA));   // FCVT Dd, Sn: exact
      if (opcode === 14) { fload(e, t, rn).op(fop(t, OP.f64_nearest, OP.f32_nearest)); if (t === 's') e.op(OP.f64_promote_f32); e.get(FA).op(OP.f64_ne); pick(e, IXC, 0); raise(e); }   // FRINTX: Inexact when the value changes
      // the other FRINT forms raise nothing for a number; computed as below
    }
    const un = { 0: null, 1: fop(t, OP.f64_abs, OP.f32_abs), 2: fop(t, OP.f64_neg, OP.f32_neg), 3: fop(t, OP.f64_sqrt, OP.f32_sqrt), 8: fop(t, OP.f64_nearest, OP.f32_nearest), 9: fop(t, OP.f64_ceil, OP.f32_ceil), 10: fop(t, OP.f64_floor, OP.f32_floor), 11: fop(t, OP.f64_trunc, OP.f32_trunc), 14: fop(t, OP.f64_nearest, OP.f32_nearest), 15: fop(t, OP.f64_nearest, OP.f32_nearest) };
    if (opcode === 12) {   // FRINTA: t = trunc(a); |a - t| (exact) >= 0.5 gives t + copysign(1, a), else t (keeps -0, infinities; NaN as the other FRINT forms)
      const X = t === 'd' ? F1 : G1, f = (d, s1) => fop(t, d, s1);
      return fwrite(e, t, rd, () => {
        fload(e, t, rn).set(X);
        e.get(X).op(f(OP.f64_trunc, OP.f32_trunc)); e.f64(1); if (t === 's') e.op(OP.f32_demote_f64); e.get(X).op(f(OP.f64_copysign, OP.f32_copysign)).op(f(OP.f64_add, OP.f32_add));
        e.get(X).op(f(OP.f64_trunc, OP.f32_trunc));
        e.get(X).get(X).op(f(OP.f64_trunc, OP.f32_trunc)).op(f(OP.f64_sub, OP.f32_sub)).op(f(OP.f64_abs, OP.f32_abs)); e.f64(0.5); if (t === 's') e.op(OP.f32_demote_f64); e.op(f(OP.f64_ge, OP.f32_ge));
        e.op(OP.select);
      });
    }
    if (opcode === 4 && t === 'd') return fwrite(e, 's', rd, () => { fload(e, 'd', rn); e.op(OP.f32_demote_f64); });   // FCVT Sd, Dn
    if (opcode === 5 && t === 's') return fwrite(e, 'd', rd, () => { fload(e, 's', rn); e.op(OP.f64_promote_f32); });   // FCVT Dd, Sn
    if (!(opcode in un)) return null;
    return fwrite(e, t, rd, () => { fload(e, t, rn); if (un[opcode] !== null) e.op(un[opcode]); });
  }
  return null;
}
function fpIntConvertT(e, word) {
  const sf = bit(word, 31), type = field(word, 22, 2), rmode = field(word, 19, 2), opcode = field(word, 16, 3), rd = word & 31, rn = field(word, 5, 5);
  if (type > 1 || bit(word, 29)) return null;
  const t = type === 1 ? 'd' : 's', P = e.precise;
  if ((opcode === 2 || opcode === 3) && rmode === 0) {   // SCVTF / UCVTF: the integer rounded once (to S as well: the interpreter's residual nudge does that), as the interpreter
    const signed = opcode === 2;
    if (P) {   // Inexact when the value is not the integer: converted back (2^63 / 2^64, which do not convert back, are inexact)
      preciseGuard(e);
      if (sf) {
        e.x(rn).op(signed ? (t === 'd' ? OP.f64_convert_i64_s : OP.f32_convert_i64_s) : (t === 'd' ? OP.f64_convert_i64_u : OP.f32_convert_i64_u)); if (t === 's') e.op(OP.f64_promote_f32); e.set(FA);
        e.get(FA).f64(signed ? 2 ** 63 : 2 ** 64).op(OP.f64_ge).get(FA).op(0xfc, signed ? SAT.i64_f64_s : SAT.i64_f64_u).x(rn).op(OP.i64_ne).op(OP.i32_or);
      } else {
        e.x32(rn).op(signed ? OP.f64_convert_i32_s : OP.f64_convert_i32_u).set(FB);   // exact
        e.get(FB); if (t === 's') e.op(OP.f32_demote_f64, OP.f64_promote_f32); e.set(FA); e.get(FA).get(FB).op(OP.f64_ne);
      }
      pick(e, IXC, 0); raise(e);
      return fwrite(e, t, rd, () => { e.get(FA); if (t === 's') e.op(OP.f32_demote_f64); });
    }
    return fwrite(e, t, rd, () => {
      if (sf) e.x(rn).op(signed ? (t === 'd' ? OP.f64_convert_i64_s : OP.f32_convert_i64_s) : (t === 'd' ? OP.f64_convert_i64_u : OP.f32_convert_i64_u));
      else e.x32(rn).op(signed ? (t === 'd' ? OP.f64_convert_i32_s : OP.f32_convert_i32_s) : (t === 'd' ? OP.f64_convert_i32_u : OP.f32_convert_i32_u));
    });
  }
  if (opcode <= 1) {   // FCVT{N,P,M,Z}{S,U}: round as rmode says, then saturate (NaN is 0): trunc_sat of the rounded value
    const sat = sf ? (t === 'd' ? (opcode ? SAT.i64_f64_u : SAT.i64_f64_s) : (opcode ? SAT.i64_f32_u : SAT.i64_f32_s)) : (t === 'd' ? (opcode ? SAT.i32_f64_u : SAT.i32_f64_s) : (opcode ? SAT.i32_f32_u : SAT.i32_f32_s));
    if (P) {   // a NaN or a rounded value out of range (Invalid Operation, saturated): the interpreter; Inexact when rounding changed the value
      preciseGuard(e); fload64(e, t, rn).set(FA);
      e.get(FA); if (rmode !== 3) e.op([OP.f64_nearest, OP.f64_ceil, OP.f64_floor][rmode]); else e.op(OP.f64_trunc); e.set(FS);
      const w = sf ? 64 : 32;
      if (opcode) e.get(FS).f64(0).op(OP.f64_ge).get(FS).f64(2 ** w).op(OP.f64_lt).op(OP.i32_and);
      else e.get(FS).f64(-(2 ** (w - 1))).op(OP.f64_ge).get(FS).f64(2 ** (w - 1)).op(OP.f64_lt).op(OP.i32_and);
      e.op(OP.i32_eqz).bailIf();
      e.get(FS).get(FA).op(OP.f64_ne); pick(e, IXC, 0); raise(e);
      e.get(FS).op(0xfc, sf ? (opcode ? SAT.i64_f64_u : SAT.i64_f64_s) : (opcode ? SAT.i32_f64_u : SAT.i32_f64_s)); if (!sf) e.op(OP.i64_extend_i32_u);
      e.setx(rd); return OK;
    }
    fload(e, t, rn);
    if (rmode !== 3) e.op([fop(t, OP.f64_nearest, OP.f32_nearest), fop(t, OP.f64_ceil, OP.f32_ceil), fop(t, OP.f64_floor, OP.f32_floor)][rmode]);
    e.op(0xfc, sat); if (!sf) e.op(OP.i64_extend_i32_u);
    e.setx(rd); return OK;
  }
  return null;
}

// ---- Advanced SIMD: the integer vector forms with an exact WebAssembly SIMD counterpart (src/arm64/neon.js and Arm64Cpu.simdVector are the reference). Vector
// registers live in the CPU's slot of the state memory; a 64-bit (Q = 0) result clears the upper half, as the interpreter's setLanes and vWriteBig do. Floating
// point beyond the three-same forms of fpThreeSameV, scalar forms (but FABD and DUP element), widening / narrowing / pairwise / across-lanes forms and the rest
// return null: the interpreter.
const LOW = [255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0], ZERO = new Array(16).fill(0);
const vreg = n => SV + 16 * n;
const EXTEND = { low_s: [135, 167, 199], high_s: [136, 168, 200], low_u: [137, 169, 201], high_u: [138, 170, 202] };   // i16x8 / i32x4 / i64x2.extend_{low,high}_{s,u} of 8- / 16- / 32-bit lanes
/** Vd <- the v128 that `value()` pushes (its upper half cleared for a 64-bit form). */
function vwrite(e, rd, q, value) { e.get(P_S); value(); if (!q) e.v128(LOW).simdOp(V.and); e.simd(SIMD.v128_store, 1, vreg(rd)); return OK; }
const vread = (e, n) => e.get(P_S).simd(SIMD.v128_load, 1, vreg(n));
const elemShift = imm5 => imm5 & 1 ? 0 : imm5 & 2 ? 1 : imm5 & 4 ? 2 : 3;
const bytesOf = big => { const out = []; for (let i = 0; i < 16; i++) out.push(Number((big >> BigInt(8 * i)) & 0xffn)); return out; };
const replicate = (value, esize) => { let out = 0n; for (let i = 0; i < 64; i += esize) out |= value << BigInt(i); return out & M64; };
const THREE_SAME = {   // `${u}${opcode}`: the operator by lane size
  '016': V.add, '116': V.sub, '117': V.eq, '06': V.gt_s, '07': V.ge_s, '16': V.gt_u, '17': V.ge_u, '019': V.mul,
  '012': V.max_s, '112': V.max_u, '013': V.min_s, '113': V.min_u, '01': V.add_sat_s, '11': V.add_sat_u, '05': V.sub_sat_s, '15': V.sub_sat_u, '12': V.avgr_u,
};
function simdData(e, word) {
  const top = field(word, 24, 8);
  const fmov = fmovGeneral(e, word); if (fmov !== undefined) return fmov;
  if ((top & 0b01011111) === 0b00011110 && bit(word, 21)) return fpScalar(e, word);   // scalar floating point (data processing, compares, conversions)
  if ((top & 0b01011111) === 0b00011111) return fpThreeSourceT(e, word);   // FMADD, FMSUB, FNMADD, FNMSUB
  if ((top & 0b01011111) === 0b00011110) return null;   // fixed-point conversions: the interpreter
  const q = bit(word, 30), u = bit(word, 29), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), top5 = field(word, 24, 5);
  if (bit(word, 31)) return null;
  if (((word & 0xffa0fc00) >>> 0) === 0x7ea0d400) { if (e.precise) return null; const t = bit(word, 22) ? 'd' : 's'; return fwrite(e, t, rd, () => { fload(e, t, rn); fload(e, t, rm); e.op(fop(t, OP.f64_sub, OP.f32_sub), fop(t, OP.f64_abs, OP.f32_abs)); }); }   // FABD (scalar)
  if (((word & 0xffe0fc00) >>> 0) === 0x5e000400) {   // DUP (element, scalar), MOV Vd.<T>[0]-style: one element into the low lane, the rest cleared
    const imm5 = field(word, 16, 5), shift = elemShift(imm5), index = imm5 >> (shift + 1); if ((imm5 & 15) === 0) return null;
    e.get(P_S).mem([OP.i64_load8_u, OP.i64_load16_u, OP.i64_load32_u, OP.i64_load][shift], 1, vreg(rn) + index * (1 << shift)).set(T0);
    e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd)); e.get(P_S).get(T0).mem(OP.i64_store, 1, vreg(rd)); return OK;
  }
  if (top5 === 0b11110 && tierTuning.simdMore && bit(word, 21) && field(word, 10, 2) === 0b10) {   // scalar: the conversions and compares against zero, ADDP, FADDP
    if (field(word, 17, 4) === 0) return fpTwoRegMisc(e, word, true, 1, u, rd, rn) ?? null;
    if (field(word, 17, 4) === 0b1000) return scalarPairwiseT(e, word, u, rd, rn);
  }
  if (top5 === 0b01110) {
    if (bit(word, 21) && bit(word, 10)) return threeSameV(e, word, q, u, rd, rn, rm);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0) return twoRegMiscV(e, word, q, u, rd, rn);
    if (bit(word, 21) && field(word, 10, 2) === 0 && field(word, 12, 4) === 0b1110 && !u && field(word, 22, 2) === 0) return pmull8(e, q, rd, rn, rm);
    if (bit(word, 21) && field(word, 10, 2) === 0 && tierTuning.simdMore) return longV(e, word, q, u, rd, rn, rm);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && tierTuning.simdMore) return acrossLanesV(e, word, q, u, rd, rn);
    if (bit(word, 21)) return null;
    if (bit(word, 10) && field(word, 22, 2) !== 0) return null;   // bits 23:21 must be 000 for the copy group (bit 22 set: the half-precision three-same group)
    if (bit(word, 10) && field(word, 11, 4) === 0 && !u && !bit(word, 15)) {   // DUP (element)
      const imm5 = field(word, 16, 5), shift = elemShift(imm5), index = imm5 >> (shift + 1);
      if ((imm5 & 15) === 0 || (shift === 3 && !q)) return null;
      return vwrite(e, rd, q, () => { vread(e, rn).lane(V.extract[shift], index).simdOp(V.splat[shift]); });
    }
    if (field(word, 10, 2) === 0b10 && !u) return permuteV(e, word, q, rd, rn, rm);
    if (!bit(word, 10) && u && field(word, 22, 2) === 0) {   // EXT
      const index = field(word, 11, 4); if (bit(word, 15) || (!q && index > 7)) return null;
      const lanes = []; for (let i = 0; i < 16; i++) { const k = index + i; lanes.push(q ? k : k < 8 ? k : k < 16 ? 16 + k - 8 : 0); }
      return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.shuffle(lanes); });
    }
    if (!bit(word, 10) && !u && field(word, 22, 2) === 0 && field(word, 10, 2) === 0) return tableV(e, word, q, rd, rn, rm);
    if (bit(word, 10) && u && q && !bit(word, 15)) {   // INS (element)
      const imm5 = field(word, 16, 5), imm4 = field(word, 11, 4), shift = elemShift(imm5), eb = 1 << shift; if ((imm5 & 15) === 0) return null;
      const dst = imm5 >> (shift + 1), src = imm4 >> shift, at = vreg(rd) + dst * eb, from = vreg(rn) + src * eb;
      const [ld, st] = [[OP.i32_load8_u, OP.i32_store8], [OP.i32_load16_u, OP.i32_store16], [OP.i32_load, OP.i32_store], [OP.i64_load, OP.i64_store]][shift];
      e.get(P_S).get(P_S).mem(ld, 1, from).mem(st, 1, at); return OK;
    }
    if (((word & 0xbfe0fc00) >>> 0) === 0x0e000c00) {   // DUP (general)
      const imm5 = field(word, 16, 5), shift = elemShift(imm5); if ((imm5 & 15) === 0 || (shift === 3 && !q)) return null;
      return vwrite(e, rd, q, () => { e.x(rn); if (shift < 3) e.op(OP.i32_wrap_i64); e.simdOp(V.splat[shift]); });
    }
    if (((word & 0xbfe0fc00) >>> 0) === 0x0e002c00) {   // SMOV
      const imm5 = field(word, 16, 5), shift = imm5 & 1 ? 0 : imm5 & 2 ? 1 : 2, index = imm5 >> (shift + 1); if ((imm5 & 7) === 0 || (shift === 2 && !q)) return null;
      e.get(P_S).mem([OP.i64_load8_s, OP.i64_load16_s, OP.i64_load32_s][shift], 1, vreg(rn) + index * (1 << shift)); if (!q) e.i64(M32).op(OP.i64_and); e.setx(rd); return OK;
    }
    if (((word & 0xffe0fc00) >>> 0) === 0x4e001c00) {   // INS (general)
      const imm5 = field(word, 16, 5), shift = elemShift(imm5), index = imm5 >> (shift + 1); if ((imm5 & 15) === 0) return null;
      e.get(P_S).x(rn).mem([OP.i64_store8, OP.i64_store16, OP.i64_store32, OP.i64_store][shift], 1, vreg(rd) + index * (1 << shift)); return OK;
    }
    if (((word & 0xbfe0fc00) >>> 0) === 0x0e003c00) {   // UMOV
      const imm5 = field(word, 16, 5), shift = elemShift(imm5), index = imm5 >> (shift + 1); if ((imm5 & 15) === 0 || (shift === 3) !== !!q) return null;
      e.get(P_S).mem([OP.i64_load8_u, OP.i64_load16_u, OP.i64_load32_u, OP.i64_load][shift], 1, vreg(rn) + index * (1 << shift)).setx(rd); return OK;
    }
    return null;
  }
  if (top5 === 0b01111 && bit(word, 10)) {
    if (field(word, 19, 4) !== 0) return shiftImmediateV(e, word, q, u, rd, rn);
    if (((word & 0x9ff80400) >>> 0) === 0x0f000400 && !bit(word, 11)) return modifiedImmediate(e, word, q, rd);
  }
  // FMUL (by element, vector: .2s / .4s / .2d): exact IEEE 754 lane multiply after NaN check (eliminates top UI/graphics bail words).
  if (top5 === 0b01111 && !bit(word, 10) && !u && !e.precise && tierTuning.simdMore) {
    const size = field(word, 22, 2), opcode = field(word, 12, 4);
    if (opcode === 0b1001 && size >= 2) {
      const sz = size === 3 ? 1 : 0, l = bit(word, 21), m = bit(word, 20), h = bit(word, 11);
      if (sz && (l || !q)) return null;
      const idx = sz ? h : (h << 1) | l, rmE = (m << 4) | field(word, 16, 4);
      const eb = sz ? 8 : 4, base = idx * eb, lanes = [];
      for (let k = 0; k < 16; k++) lanes.push(base + (k % eb));
      // Check NaN on rn (low half if !q) and on the broadcast element of rmE.
      vread(e, rn); vread(e, rn); e.simdOp(VF.ne[sz]);
      if (!q) e.v128(LOW).simdOp(V.and);
      vread(e, rmE); vread(e, rmE); e.shuffle(lanes); e.set(VT0);
      e.get(VT0).get(VT0).simdOp(VF.ne[sz]).simdOp(V.or).simdOp(83).bailIf();
      return vwrite(e, rd, q, () => { vread(e, rn).get(VT0).simdOp(VF.mul[sz]); });
    }
  }
  return null;
}
// A NaN lane in a vector floating-point operand leaves for the interpreter (the instruction is executed there): which NaN payload a vector operation of two
// NaNs gives is not the same in the interpreter's lane arrays and in WebAssembly SIMD, and the interpreter is the reference. A 64-bit form checks its low half.
function bailOnNaN(e, sz, q, regs) {
  regs.forEach((r, i) => { vread(e, r); vread(e, r); e.simdOp(VF.ne[sz]); if (i) e.simdOp(V.or); });
  if (!q) e.v128(LOW).simdOp(V.and);
  e.simdOp(83).bailIf();   // v128.any_true
}
// floating-point three same (vector): FADD, FSUB, FMUL, FDIV, FABD, FCMEQ, FCMGE, FCMGT on 4S / 2S / 2D, as neon.js threeSame computes them (single precision through
// double, rounded once: the float operation for these). The rest (FMAX/FMIN and the NM forms, FMLA/FMLS, pairwise, FACGE/FACGT): the interpreter.
function fpThreeSameV(e, word, q, u, rd, rn, rm) {
  const size = field(word, 22, 2), opcode = field(word, 11, 5), sz = size & 1, key = `${u}${size >> 1}${opcode.toString(2)}`;
  if (sz && !q) return null;
  if (e.precise) return null;   // floating-point arithmetic: the precise mode's interpreter
  if (tierTuning.simdMore) {
    const mm = { '0011110': VF.max, '0111110': VF.min, '0011000': VF.max, '0111000': VF.min }[key];   // FMAX FMIN FMAXNM FMINNM: one operation on numbers
    if (mm) { bailOnNaN(e, sz, q, [rn, rm]); return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.simdOp(mm[sz]); }); }
    const pw = { '1011110': VF.max, '1111110': VF.min, '1011000': VF.max, '1111000': VF.min, '1011010': VF.add }[key];   // FMAXP FMINP FMAXNMP FMINNMP FADDP
    if (pw) { bailOnNaN(e, sz, q, [rn, rm]); const [even, odd] = pairLanes(4 << sz, (q ? 16 : 8) >> (2 + sz)); return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.shuffle(even); vread(e, rn); vread(e, rm); e.shuffle(odd); e.simdOp(pw[sz]); }); }
  }
  if (tierTuning.simdFma !== false && (key === '0011001' || key === '0111001')) {
    // Vector FMLA / FMLS (.2D, .4S, .2S): bail to interpreter if any active lane is NaN or infinite (x - x is NaN iff x is NaN/Inf)
    [rn, rm, rd].forEach((r, i) => { vread(e, r); vread(e, r); e.simdOp(VF.sub[sz]).tee(VT0).get(VT0).simdOp(VF.ne[sz]); if (i) e.simdOp(V.or); });
    if (!q) e.v128(LOW).simdOp(V.and);
    e.simdOp(83).bailIf();
    const neg = key === '0111001', stride = sz ? 8 : 4, count = (q ? 16 : 8) / stride;
    const loadLane64 = (r, off) => { e.get(P_S).mem(sz ? OP.f64_load : OP.f32_load, 1, vreg(r) + off); if (!sz) e.op(OP.f64_promote_f32); };
    for (let i = 0; i < count; i++) {
      const off = i * stride;
      loadLane64(rn, off); if (neg) e.op(OP.f64_neg); e.set(FA);
      loadLane64(rm, off); e.set(FB);
      loadLane64(rd, off); e.set(FC);
      if (sz) { fmaD(e, false); e.get(P_S).get(FZ).mem(OP.f64_store, 1, vreg(rd) + off); }
      else { e.get(P_S); fmaS(e, false); e.mem(OP.f32_store, 1, vreg(rd) + off); }
    }
    if (!q) e.get(P_S).i64(0).mem(OP.i64_store, 1, vreg(rd) + 8);
    return OK;
  }
  const op = { '0011010': VF.add, '0111010': VF.sub, '1011011': VF.mul, '1011111': VF.div, '0011100': VF.eq, '1011100': VF.ge, '1111100': VF.gt }[key];
  if (key === '1111010') { bailOnNaN(e, sz, q, [rn, rm]); return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.simdOp(VF.sub[sz]).simdOp(VF.abs[sz]); }); }   // FABD
  if (!op) return null;
  if (op !== VF.eq && op !== VF.ge && op !== VF.gt) bailOnNaN(e, sz, q, [rn, rm]);
  return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.simdOp(op[sz]); });
}
function threeSameV(e, word, q, u, rd, rn, rm) {
  const size = field(word, 22, 2), opcode = field(word, 11, 5);
  if (opcode >= 0b11000) return fpThreeSameV(e, word, q, u, rd, rn, rm);
  if (opcode === 0b00011) {   // AND BIC ORR ORN EOR BSL BIT BIF
    const op = u * 4 + size;
    return vwrite(e, rd, q, () => {
      if (op === 5) { vread(e, rn); vread(e, rm); vread(e, rd); e.simdOp(V.bitselect); return; }   // BSL: (n & d) | (m & ~d)
      if (op === 6) { vread(e, rn); vread(e, rd); vread(e, rm); e.simdOp(V.bitselect); return; }   // BIT: (n & m) | (d & ~m)
      if (op === 7) { vread(e, rd); vread(e, rn); vread(e, rm); e.simdOp(V.bitselect); return; }   // BIF: (d & m) | (n & ~m)
      vread(e, rn); vread(e, rm);
      if (op === 3) e.simdOp(V.not).simdOp(V.or); else e.simdOp([V.and, V.andnot, V.or, null, V.xor][op]);
    });
  }
  if (size === 3 && !q) return null;
  const key = `${u}${opcode}`;
  if (tierTuning.simdShiftV !== false && size === 3 && (key === '18' || key === '08')) {
    e.get(P_S).mem(OP.i64_load, 1, vreg(rn)).set(T0);
    e.get(P_S).mem(OP.i64_load, 1, vreg(rn) + 8).set(T1);
    e.get(P_S).mem(OP.i32_load8_s, 1, vreg(rm)).set(U0);
    e.get(P_S).mem(OP.i32_load8_s, 1, vreg(rm) + 8).set(U1);
    for (const [valL, shL, off] of [[T0, U0, 0], [T1, U1, 8]]) {
      e.get(P_S);
      e.get(shL).i32(0).op(OP.i32_ge_s).open(OP.if, T.i64);
        e.i64(0).get(valL).get(shL).op(OP.i64_extend_i32_u, OP.i64_shl).get(shL).i32(64).op(OP.i32_ge_s, OP.select);
      e.op(OP.else);
        e.i32(0).get(shL).op(OP.i32_sub).set(U2);
        if (u) e.i64(0).get(valL).get(U2).op(OP.i64_extend_i32_u, OP.i64_shr_u).get(U2).i32(64).op(OP.i32_ge_s, OP.select);
        else e.get(valL).i32(63).get(U2).i32(63).get(U2).op(OP.i32_lt_s, OP.select).op(OP.i64_extend_i32_u, OP.i64_shr_s);
      e.end();
      e.mem(OP.i64_store, 1, vreg(rd) + off);
    }
    return OK;
  }
  if (key === '017') { const eq = V.eq[size]; return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.simdOp(V.and).v128(ZERO).simdOp(eq).simdOp(V.not); }); }   // CMTST
  if (key === '018' || key === '118') {   // MLA / MLS
    const mul = V.mul[size]; if (!mul) return null;
    return vwrite(e, rd, q, () => { vread(e, rd); vread(e, rn); vread(e, rm); e.simdOp(mul).simdOp(key === '018' ? V.add[size] : V.sub[size]); });
  }
  const pairwise = tierTuning.simdMore && { '023': V.add, '020': V.max_s, '120': V.max_u, '021': V.min_s, '121': V.min_u }[key];   // ADDP SMAXP UMAXP SMINP UMINP
  if (pairwise) {
    if (!pairwise[size] || (size === 3 && key !== '023')) return null;
    const [even, odd] = pairLanes(1 << size, (q ? 16 : 8) >> size);
    return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.shuffle(even); vread(e, rn); vread(e, rm); e.shuffle(odd); e.simdOp(pairwise[size]); });
  }
  const code = THREE_SAME[key]?.[size]; if (!code) return null;
  const wrapping = SATURATING[key];
  if (wrapping) {   // SQADD / UQADD / SQSUB / UQSUB: a lane that saturates sets FPSR.QC, which only the interpreter writes; the instruction leaves for it then
    vread(e, rn); vread(e, rm); e.simdOp(code); vread(e, rn); vread(e, rm); e.simdOp(wrapping[size]).simdOp(V.eq[size]).simdOp(V.not);
    if (!q) e.v128(LOW).simdOp(V.and);
    e.simdOp(83).bailIf();   // v128.any_true: some lane differs from the wrapping result
  }
  return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.simdOp(code); });
}
const SATURATING = { '01': V.add, '11': V.add, '05': V.sub, '15': V.sub };   // the saturating forms of THREE_SAME, and the wrapping operation that gives the same lanes when none saturates
function twoRegMiscV(e, word, q, u, rd, rn) {
  const size = field(word, 22, 2), opcode = field(word, 12, 5), key = `${u}${opcode}`;
  if (size === 3 && !q) return null;
  if (tierTuning.simdMore) {
    if (key === '018') return narrowV(e, q, size, rd, rn);   // XTN / XTN2
    if (key === '02' || key === '12' || key === '06' || key === '16') return addPairsLongV(e, q, u, size, opcode, rd, rn);   // SADDLP UADDLP SADALP UADALP
    if (opcode >= 0b01100) { const fp = fpTwoRegMisc(e, word, false, q, u, rd, rn); if (fp !== undefined) return fp; }
  }
  const reverse = { '00': 8, '10': 4, '01': 2 }[key];   // REV64 / REV32 / REV16: the elements of each container, reversed
  if (reverse) {
    const eb = 1 << size; if (eb >= reverse) return null;
    const lanes = []; for (let k = 0; k < 16; k++) { const base = k - (k % reverse), o = k % reverse, i = Math.floor(o / eb), j = o % eb; lanes.push(base + (reverse / eb - 1 - i) * eb + j); }
    return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rn); e.shuffle(lanes); });
  }
  if (key === '119') { if (size === 3) return null; return vwrite(e, rd, 1, () => { vread(e, rn).simdOp(EXTEND[q ? 'high_u' : 'low_u'][size]).i32(8 << size).simdOp(V.shl[size + 1]); }); }   // SHLL / SHLL2: the low (high) half widened, shifted left by the element size (neon.js twoRegMisc)
  if (key === '05') { if (size) return null; return vwrite(e, rd, q, () => { vread(e, rn).simdOp(V.popcnt[0]); }); }   // CNT
  if (key === '15') { if (size) return null; return vwrite(e, rd, q, () => { vread(e, rn).simdOp(V.not); }); }         // NOT (MVN)
  if (key === '111' || key === '011') return vwrite(e, rd, q, () => { vread(e, rn).simdOp(key === '111' ? V.neg[size] : V.abs[size]); });   // NEG / ABS
  const zero = { '09': V.eq, '08': V.gt_s, '18': V.ge_s, '19': V.le_s, '010': V.lt_s }[key];   // CMEQ / CMGT / CMGE / CMLE / CMLT against zero
  if (zero) return vwrite(e, rd, q, () => { vread(e, rn).v128(ZERO).simdOp(zero[size]); });
  return null;
}
function permuteV(e, word, q, rd, rn, rm) {   // UZP1/2, TRN1/2, ZIP1/2 as byte shuffles of the interpreter's lane lists
  const size = field(word, 22, 2), opcode = field(word, 12, 3);
  if (bit(word, 15) || (size === 3 && !q) || opcode === 0 || opcode === 4) return null;
  const eb = 1 << size, count = (q ? 16 : 8) / eb, half = count / 2, src = [];   // src: [register (0 = n, 1 = m), lane] per output lane
  if (opcode === 1 || opcode === 5) { const part = opcode === 5 ? 1 : 0; for (let i = 0; i < count; i++) { const k = 2 * i + part; src.push(k < count ? [0, k] : [1, k - count]); } }
  else if (opcode === 2 || opcode === 6) { const part = opcode === 6 ? 1 : 0; for (let i = 0; i < half; i++) src.push([0, 2 * i + part], [1, 2 * i + part]); }
  else { const base = opcode === 7 ? half : 0; for (let i = 0; i < half; i++) src.push([0, base + i], [1, base + i]); }
  const lanes = new Array(16).fill(0); src.forEach(([reg, lane], i) => { for (let j = 0; j < eb; j++) lanes[i * eb + j] = reg * 16 + lane * eb + j; });
  return vwrite(e, rd, q, () => { vread(e, rn); vread(e, rm); e.shuffle(lanes); });
}
function tableV(e, word, q, rd, rn, rm) {   // TBL / TBX with 1-4 table registers: a swizzle per table register, the index rebased by 16 for each
  const len = field(word, 13, 2) + 1, tbx = bit(word, 12); if (bit(word, 15)) return null;
  return vwrite(e, rd, q, () => {
    for (let k = 0; k < len; k++) { vread(e, (rn + k) % 32); vread(e, rm); if (k) e.v128(new Array(16).fill(16 * k)).simdOp(V.sub[0]); e.simdOp(V.swizzle); if (k) e.simdOp(V.or); }
    if (tbx) { vread(e, rd); vread(e, rm).v128(new Array(16).fill(16 * len)).simdOp(V.lt_u[0]); e.simdOp(V.bitselect); }   // TBX: the old byte where the index is out of range
  });
}
function shiftImmediateV(e, word, q, u, rd, rn) {   // SHL, SSHR, USHR, SSRA, USRA
  const immh = field(word, 19, 4), immhb = (immh << 3) | field(word, 16, 3), opcode = field(word, 11, 5), size = immh & 8 ? 3 : immh & 4 ? 2 : immh & 2 ? 1 : 0, esize = 8 << size;
  if (size === 3 && !q) return null;
  const left = immhb - esize, right = 2 * esize - immhb, key = `${u}${opcode}`;
  const shifted = signed => { if (signed) vread(e, rn).i32(Math.min(right, esize - 1)).simdOp(V.shr_s[size]); else if (right >= esize) e.v128(ZERO); else vread(e, rn).i32(right).simdOp(V.shr_u[size]); };
  if (key === '010') return vwrite(e, rd, q, () => { vread(e, rn).i32(left).simdOp(V.shl[size]); });
  if (key === '020' || key === '120') {   // SSHLL / USHLL (SXTL / UXTL) and the "2" forms: the low (Q = 0) or high (Q = 1) half widened (signed / unsigned), shifted left; a 128-bit result
    if (immh & 8) return null;   // reserved
    return vwrite(e, rd, 1, () => { vread(e, rn).simdOp(EXTEND[(q ? 'high_' : 'low_') + (u ? 'u' : 's')][size]); if (left) e.i32(left).simdOp(V.shl[size + 1]); });
  }
  if (key === '00' || key === '10') return vwrite(e, rd, q, () => shifted(key === '00'));
  if (key === '02' || key === '12') return vwrite(e, rd, q, () => { vread(e, rd); shifted(key === '02'); e.simdOp(V.add[size]); });
  if (key === '110' || key === '18') {   // SLI / SRI: the shifted Vn, and the bits of Vd the shift leaves (neon.js shiftImmediate)
    const mask = (1n << BigInt(esize)) - 1n, keep = key === '110' ? ~(mask << BigInt(left)) & mask : right >= esize ? mask : ~(mask >> BigInt(right)) & mask;
    let wide = 0n; for (let i = 0; i < 128; i += esize) wide |= keep << BigInt(i);
    if (key === '18' && right >= esize) return vwrite(e, rd, q, () => { vread(e, rd); });
    return vwrite(e, rd, q, () => { vread(e, rd).v128(bytesOf(wide)).simdOp(V.and); vread(e, rn).i32(key === '110' ? left : right).simdOp(key === '110' ? V.shl[size] : V.shr_u[size]); e.simdOp(V.or); });
  }
  return null;
}
// PMULL / PMULL2 (8-bit polynomial multiply long): the low (Q = 0) or high (Q = 1) eight bytes of Vn and Vm widened to 16-bit lanes; the product is the XOR of
// Vm's lanes shifted left by k wherever bit k of Vn's lane is set, k = 0..7 (neon.js threeDifferent). 64-bit PMULL (the crypto extension) stays the interpreter's.
function pmull8(e, q, rd, rn, rm) {
  const widen = q ? 138 : 137;   // i16x8.extend_high_i8x16_u / extend_low_i8x16_u
  const ONE = new Array(16).fill(0).map((_, i) => (i & 1 ? 0 : 1));
  e.get(P_S);
  for (let k = 0; k < 8; k++) {
    vread(e, rn).simdOp(widen); if (k) e.i32(k).simdOp(V.shr_u[1]); e.v128(ONE).simdOp(V.and).simdOp(V.neg[1]);   // 0xffff where bit k of a is set
    vread(e, rm).simdOp(widen); if (k) e.i32(k).simdOp(V.shl[1]); e.simdOp(V.and);
    if (k) e.simdOp(V.xor);
  }
  e.simd(SIMD.v128_store, 1, vreg(rd)); return OK;
}
function modifiedImmediate(e, word, q, rd) {   // MOVI / MVNI / ORR / BIC (vector, immediate), FMOV (vector, immediate): Arm64Cpu.simdVector's constants
  const op = bit(word, 29), cmode = field(word, 12, 4), imm8 = (field(word, 16, 3) << 5) | field(word, 5, 5), rep = (v, esize) => replicate(BigInt(v >>> 0), esize);
  const shifted32 = cmode < 8, shifted16 = cmode >= 8 && cmode < 12;
  if ((shifted32 || shifted16) && (cmode & 1)) {
    const mask = shifted32 ? rep(imm8 << (8 * (cmode >> 1)), 32) : rep(imm8 << (8 * ((cmode >> 1) & 1)), 16), wide = bytesOf(mask | (mask << 64n));
    return vwrite(e, rd, q, () => { vread(e, rd).v128(wide).simdOp(op ? V.andnot : V.or); });
  }
  let imm64;
  if (shifted32) imm64 = rep(imm8 << (8 * (cmode >> 1)), 32);
  else if (shifted16) imm64 = rep(imm8 << (8 * ((cmode >> 1) & 1)), 16);
  else if (cmode === 12) imm64 = rep((imm8 << 8) | 0xff, 32);
  else if (cmode === 13) imm64 = rep((imm8 << 16) | 0xffff, 32);
  else if (cmode === 14 && !op) imm64 = rep(imm8, 8);
  else if (cmode === 14) { imm64 = 0n; for (let i = 0; i < 8; i++) if ((imm8 >> i) & 1) imm64 |= 0xffn << BigInt(8 * i); }
  else {
    const a = (imm8 >> 7) & 1, b = (imm8 >> 6) & 1, cdefgh = imm8 & 0x3f;
    if (!op) imm64 = rep((a << 31) | ((b ? 0b011111 : 0b100000) << 25) | (cdefgh << 19), 32);
    else { if (!q) return null; imm64 = (BigInt(a) << 63n) | (BigInt(b ? 0xff : 0x100) << 54n) | (BigInt(cdefgh) << 48n); }
    return vwrite(e, rd, q, () => { e.v128(bytesOf(imm64 | (imm64 << 64n))); });
  }
  if (op && cmode !== 14) imm64 = ~imm64 & M64;
  return vwrite(e, rd, q, () => { e.v128(bytesOf(imm64 | (imm64 << 64n))); });
}
// LD1-LD4 / ST1-ST4 (single structure, one lane) and LD1R-LD4R (load and replicate), with post-index: neon.js structures' single-structure branch
function singleStructure(e, word) {
  const q = bit(word, 30), l = bit(word, 22), post = bit(word, 23), rm = field(word, 16, 5), opcode = field(word, 12, 4), size = field(word, 10, 2), rn = field(word, 5, 5), rt = word & 31;
  if (!post && rm !== 0) return null;
  const opc = opcode >> 1, selem = ((opc & 1) << 1 | bit(word, 21)) + 1, scale = opc >> 1, s = bit(word, 12);
  let eb, index;
  if (scale === 3) { if (!l || s) return null; eb = 1 << size; }
  else if (scale === 2) { if (size > 1 || (size === 1 && s)) return null; eb = size ? 8 : 4; index = size ? q : (q << 1) | s; }
  else if (scale === 1) { if (size & 1) return null; eb = 2; index = (q << 2) | (s << 1) | (size >> 1); }
  else { eb = 1; index = (q << 3) | (s << 2) | size; }
  const total = selem * eb, shift = Math.log2(eb), [load, store] = [[OP.i64_load8_u, OP.i64_store8], [OP.i64_load16_u, OP.i64_store16], [OP.i64_load32_u, OP.i64_store32], [OP.i64_load, OP.i64_store]][shift];
  e.xsp(rn).tee(T1).access(total, !l);
  for (let r = 0; r < selem; r++) {
    const reg = (rt + r) % 32;
    if (scale === 3) { vwrite(e, reg, q, () => { e.get(TO).mem(load, 0, 4096 + r * eb); if (shift < 3) e.op(OP.i32_wrap_i64); e.simdOp(V.splat[shift]); }); continue; }
    const lane = vreg(reg) + index * eb;
    if (l) e.get(P_S).get(TO).mem(load, 0, 4096 + r * eb).mem(store, 1, lane); else e.get(TO).get(P_S).mem(load, 1, lane).mem(store, 0, 4096 + r * eb);
  }
  if (post) {
    if (rm === 31) e.get(T1).i64(total).op(OP.i64_add);
    else { e.x(rm).i64(1n << 52n).op(OP.i64_ge_u).bailIf(); e.get(T1).x(rm).op(OP.i64_add); }
    e.setxsp(rn);
  }
  return OK;
}
function structures(e, word) {   // LD1-LD4 / ST1-ST4 (multiple structures), with post-index
  const q = bit(word, 30), l = bit(word, 22), post = bit(word, 23), rm = field(word, 16, 5), opcode = field(word, 12, 4), size = field(word, 10, 2), rn = field(word, 5, 5), rt = word & 31;
  const forms = { 0b0000: [4, 4], 0b0010: [4, 1], 0b0100: [3, 3], 0b0110: [3, 1], 0b0111: [1, 1], 0b1000: [2, 2], 0b1010: [2, 1] }[opcode];
  if (!forms || bit(word, 21) || (!post && rm !== 0) || (forms[1] > 1 && size === 3 && !q)) return null;
  const [regs, interleave] = forms, regBytes = q ? 16 : 8, total = regs * regBytes, eb = 1 << size;
  e.xsp(rn).tee(T1).access(total, !l);
  if (interleave === 1) { for (let r = 0; r < regs; r++) if (l) e.loadVector((rt + r) % 32, regBytes, r * regBytes); else e.storeVector((rt + r) % 32, regBytes, r * regBytes); }
  else {
    if (l) for (let r = 0; r < regs; r++) e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg((rt + r) % 32));
    const [load, store] = [[OP.i64_load8_u, OP.i64_store8], [OP.i64_load16_u, OP.i64_store16], [OP.i64_load32_u, OP.i64_store32], [OP.i64_load, OP.i64_store]][size];
    let offset = 0;
    for (let k = 0; k < regBytes / eb; k++) for (let r = 0; r < regs; r++, offset += eb) {
      const lane = vreg((rt + r) % 32) + k * eb;
      if (l) e.get(P_S).get(TO).mem(load, 0, 4096 + offset).mem(store, 1, lane); else e.get(TO).get(P_S).mem(load, 1, lane).mem(store, 0, 4096 + offset);
    }
  }
  if (post) {
    if (rm === 31) e.get(T1).i64(total).op(OP.i64_add);
    else { e.x(rm).i64(1n << 52n).op(OP.i64_ge_u).bailIf(); e.get(T1).x(rm).op(OP.i64_add); }   // the interpreter adds Numbers: exact below 2^52
    e.setxsp(rn);
  }
  return OK;
}

// ---- more Advanced SIMD (macho adaptation, tierTuning.simdMore): the narrowing, across-lanes, pairwise, long and wide integer forms, int <-> float conversions,
// FRINT, FSQRT, FABS / FNEG and compares against zero in vector (and the scalar conversions and compares) registers, FP max / min / FADDP (vector). engine/neon.js
// is the reference: the lanes it computes as BigInt are computed here with the WebAssembly SIMD operation that gives the same bits (extadd_pairwise, extmul,
// extend, narrowing shuffles, trunc_sat / convert, IEEE max / min, which equal Arm's FPMax / FPMin on numbers); a NaN lane leaves for the interpreter, as in
// fpThreeSameV. 64-bit int <-> float lanes, which WebAssembly SIMD lacks, are converted one by one with the scalar operations.
/** the byte shuffles of a pairwise operation over the concatenation Vn:Vm (`count` lanes of `eb` bytes per register): its even and its odd lanes */
function pairLanes(eb, count) {
  const at = j => (j < count ? j * eb : 16 + (j - count) * eb), even = [], odd = [];
  for (let i = 0; i < count; i++) for (let k = 0; k < eb; k++) { even.push(at(2 * i) + k); odd.push(at(2 * i + 1) + k); }
  while (even.length < 16) { even.push(0); odd.push(0); }
  return [even, odd];
}
const lowBytes = bytes => Array.from({ length: 16 }, (_, i) => (i < bytes ? 255 : 0));
/** XTN / XTN2: the low half of each wide lane of Vn, into the lower half of Vd (the upper cleared) or (Q = 1) its upper half (the lower kept) */
function narrowV(e, q, size, rd, rn) {
  if (size === 3) return null;
  const eb = 1 << size, lanes = [];
  for (let i = 0; i < 8 / eb; i++) for (let k = 0; k < eb; k++) lanes.push(2 * eb * i + k);
  if (!q) return vwrite(e, rd, 0, () => { vread(e, rn); vread(e, rn); e.shuffle([...lanes, ...lanes]); });
  return vwrite(e, rd, 1, () => { vread(e, rd); vread(e, rn); e.shuffle([0, 1, 2, 3, 4, 5, 6, 7, ...lanes.map(k => 16 + k)]); });
}
/** Vd <- the integer `value()` pushes (i32, or i64 for 8 bytes) as a scalar of `bytes` bytes, the rest of the register cleared (setLanes of one lane) */
function scalarOut(e, rd, bytes, value) {
  value(); e.set(bytes === 8 ? T0 : U0);
  e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd));
  if (bytes === 8) e.get(P_S).get(T0).mem(OP.i64_store, 1, vreg(rd)); else e.get(P_S).get(U0).mem(bytes === 1 ? OP.i32_store8 : bytes === 2 ? OP.i32_store16 : OP.i32_store, 1, vreg(rd));
  return OK;
}
/** the four i32 lanes of the v128 on the stack, added (wrapping) */
function addLanes32(e) { e.set(VT0); for (let i = 0; i < 4; i++) { e.get(VT0).lane(V.extract[2], i); if (i) e.op(OP.i32_add); } return e; }
// across lanes: ADDV, SADDLV / UADDLV, SMAXV / UMAXV / SMINV / UMINV (neon.js acrossLanes)
function acrossLanesV(e, word, q, u, rd, rn) {
  const size = field(word, 22, 2), opcode = field(word, 12, 5), key = `${u}${opcode}`;
  if (!['027', '03', '13', '010', '110', '026', '126'].includes(key) || size === 3 || (size === 2 && !q)) return null;
  const eb = 1 << size, src = () => { vread(e, rn); if (!q) e.v128(LOW).simdOp(V.and); };
  if (key === '027') return scalarOut(e, rd, eb, () => { src(); if (size === 0) e.simdOp(VX.extaddPairwise_u[0]); if (size <= 1) e.simdOp(VX.extaddPairwise_u[1]); addLanes32(e); });   // the sum modulo 2^esize
  if (key === '03' || key === '13') {   // the sum of the (sign-) extended lanes, at twice the width
    const pw = u ? VX.extaddPairwise_u : VX.extaddPairwise_s;
    if (size < 2) return scalarOut(e, rd, 2 * eb, () => { src(); if (size === 0) e.simdOp(pw[0]); e.simdOp(pw[1]); addLanes32(e); });
    return scalarOut(e, rd, 8, () => { src(); e.set(VT0); for (let i = 0; i < 4; i++) { e.get(VT0).lane(V.extract[2], i).op(u ? OP.i64_extend_i32_u : OP.i64_extend_i32_s); if (i) e.op(OP.i64_add); } });
  }
  const op = { '010': V.max_s, '110': V.max_u, '026': V.min_s, '126': V.min_u }[key][size];
  return scalarOut(e, rd, eb, () => {   // folded: each lane against the one `w` bytes away, w = 8, 4, ... down to the lane size; a 64-bit form first doubles its low half
    vread(e, rn); if (!q) { vread(e, rn); e.shuffle([0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7]); }
    e.set(VT0);
    for (let w = 8; w >= eb; w >>= 1) { e.get(VT0).get(VT0).get(VT0).shuffle(Array.from({ length: 16 }, (_, i) => i ^ w)).simdOp(op).set(VT0); }
    e.get(VT0).lane(V.extract[size], 0);
  });
}
// the long and wide forms (three different): SADDL / UADDL, SSUBL / USUBL, SADDW / UADDW, SSUBW / USUBW, SMULL / UMULL, SMLAL / UMLAL, SMLSL / UMLSL and their "2"
// forms (Q = 1: the upper halves of the narrow operands); a 128-bit result (neon.js threeDifferent)
function longV(e, word, q, u, rd, rn, rm) {
  const size = field(word, 22, 2), opcode = field(word, 12, 4);
  if (size === 3) return null;
  const s = u ? 'u' : 's', ext = EXTEND[(q ? 'high_' : 'low_') + s][size], W = size + 1, mul = VX[`extmul_${q ? 'high' : 'low'}_${s}`][size];
  switch (opcode) {
    case 0b0000: case 0b0010: return vwrite(e, rd, 1, () => { vread(e, rn).simdOp(ext); vread(e, rm).simdOp(ext); e.simdOp(opcode ? V.sub[W] : V.add[W]); });
    case 0b0001: case 0b0011: return vwrite(e, rd, 1, () => { vread(e, rn); vread(e, rm).simdOp(ext); e.simdOp(opcode === 1 ? V.add[W] : V.sub[W]); });
    case 0b1100: return vwrite(e, rd, 1, () => { vread(e, rn); vread(e, rm); e.simdOp(mul); });
    case 0b1000: case 0b1010: return vwrite(e, rd, 1, () => { vread(e, rd); vread(e, rn); vread(e, rm); e.simdOp(mul).simdOp(opcode === 0b1000 ? V.add[W] : V.sub[W]); });
    default: return null;
  }
}
// SADDLP / UADDLP, SADALP / UADALP: the sums of adjacent lane pairs at twice the width (added to Vd's wide lanes)
function addPairsLongV(e, q, u, size, opcode, rd, rn) {
  if (size === 3) return null;
  const s = u ? 'u' : 's';
  return vwrite(e, rd, q, () => {
    if (opcode === 6) vread(e, rd);
    vread(e, rn); if (!q) e.v128(LOW).simdOp(V.and);
    if (size < 2) e.simdOp(VX[`extaddPairwise_${s}`][size]);
    else {
      e.set(VT0); const pad = [0, 0, 0, 0, 0, 0, 0, 0];
      e.get(VT0).get(VT0).shuffle([0, 1, 2, 3, 8, 9, 10, 11, ...pad]).simdOp(EXTEND[`low_${s}`][2]);
      e.get(VT0).get(VT0).shuffle([4, 5, 6, 7, 12, 13, 14, 15, ...pad]).simdOp(EXTEND[`low_${s}`][2]).simdOp(V.add[3]);
    }
    if (opcode === 6) e.simdOp(V.add[size + 1]);
  });
}
// the floating-point two-register forms (neon.js twoRegMisc, the keys u, size >> 1, opcode): conversions, FRINT, FSQRT, compares against zero, FABS / FNEG
const FP2 = {
  '0029': { cvt: 's' }, '1029': { cvt: 'u' },
  '0127': { toInt: 's', round: 'trunc' }, '1127': { toInt: 'u', round: 'trunc' }, '0026': { toInt: 's', round: 'nearest' }, '1026': { toInt: 'u', round: 'nearest' },
  '0027': { toInt: 's', round: 'floor' }, '1027': { toInt: 'u', round: 'floor' }, '0126': { toInt: 's', round: 'ceil' }, '1126': { toInt: 'u', round: 'ceil' },
  '0113': { cmp: VF.eq }, '0112': { cmp: VF.gt }, '1112': { cmp: VF.ge }, '1113': { cmp: VF.le }, '0114': { cmp: VF.lt },
  '0115': { bits: 'abs' }, '1115': { bits: 'neg' },
  '0024': { frint: 'nearest' }, '1025': { frint: 'nearest' }, '1125': { frint: 'nearest' }, '0025': { frint: 'floor' }, '0124': { frint: 'ceil' }, '0125': { frint: 'trunc' }, '1131': { sqrt: true },
};
const SQRT = [227, 239], ROUND_SCALAR = { nearest: OP.f64_nearest, floor: OP.f64_floor, ceil: OP.f64_ceil, trunc: OP.f64_trunc };
/** undefined: not one of these keys (the caller goes on); null: not translated; OK */
function fpTwoRegMisc(e, word, scalar, q, u, rd, rn) {
  const size = field(word, 22, 2), opcode = field(word, 12, 5), key = `${u}${size >> 1}${opcode}`, sz = size & 1, kind = FP2[key];
  if (!kind) return undefined;
  if (e.precise && !kind.bits) return null;   // floating-point arithmetic: the precise mode's interpreter
  if (scalar && !(kind.cvt || kind.toInt || kind.cmp)) return null;
  if (!scalar && sz && !q) return null;   // .1D: reserved (the interpreter runs it as one lane)
  const mask = scalar ? lowBytes(4 << sz) : q ? null : LOW, eb = 4 << sz;
  const out = value => { e.get(P_S); value(); if (mask) e.v128(mask).simdOp(V.and); e.simd(SIMD.v128_store, 1, vreg(rd)); return OK; };
  if (kind.bits) { const sign = bytesOf(sz ? 1n << 63n | 1n << 127n : (0x80000000n | 0x80000000n << 32n | 0x80000000n << 64n | 0x80000000n << 96n)); return out(() => { vread(e, rn).v128(sign).simdOp(kind.bits === 'abs' ? V.andnot : V.xor); }); }
  if (kind.cmp) return out(() => { vread(e, rn).v128(ZERO).simdOp(kind.cmp[sz]); });
  if (kind.frint) { bailOnNaN(e, sz, q, [rn]); return out(() => { vread(e, rn).simdOp(VF[kind.frint][sz]); }); }
  if (kind.sqrt) {   // a NaN or a negative lane (a NaN result) leaves for the interpreter
    vread(e, rn); vread(e, rn); e.simdOp(VF.ne[sz]); vread(e, rn).v128(ZERO).simdOp(VF.lt[sz]).simdOp(V.or); if (!q) e.v128(LOW).simdOp(V.and); e.simdOp(83).bailIf();
    return out(() => { vread(e, rn).simdOp(SQRT[sz]); });
  }
  if (!sz) {   // 32-bit lanes
    if (kind.cvt) return out(() => { vread(e, rn).simdOp(kind.cvt === 'u' ? VX.convert_i32_u : VX.convert_i32_s); });
    return out(() => { vread(e, rn); if (kind.round !== 'trunc') e.simdOp(VF[kind.round][0]); e.simdOp(kind.toInt === 'u' ? VX.trunc_sat_f32_u : VX.trunc_sat_f32_s); });
  }
  const count = scalar ? 1 : 2;   // 64-bit lanes, one by one
  for (let i = 0; i < count; i++) {
    if (kind.cvt) e.get(P_S).mem(OP.i64_load, 1, vreg(rn) + 8 * i).op(kind.cvt === 'u' ? OP.f64_convert_i64_u : OP.f64_convert_i64_s).op(OP.i64_reinterpret_f64);
    else { e.get(P_S).mem(OP.f64_load, 1, vreg(rn) + 8 * i); if (kind.round !== 'trunc') e.op(ROUND_SCALAR[kind.round]); e.op(0xfc, kind.toInt === 'u' ? SAT.i64_f64_u : SAT.i64_f64_s); }
    e.set(T0 + i);
  }
  e.get(P_S).v128(ZERO).simd(SIMD.v128_store, 1, vreg(rd));
  for (let i = 0; i < count; i++) e.get(P_S).get(T0 + i).mem(OP.i64_store, 1, vreg(rd) + 8 * i);
  void eb; return OK;
}
// ADDP (scalar): the two 64-bit lanes added; FADDP (scalar): the two lanes added (a NaN lane leaves) -- neon.js scalarPairwise
function scalarPairwiseT(e, word, u, rd, rn) {
  const size = field(word, 22, 2), opcode = field(word, 12, 5);
  if (!u && opcode === 0b11011 && size === 3) return scalarOut(e, rd, 8, () => { e.get(P_S).mem(OP.i64_load, 1, vreg(rn)).get(P_S).mem(OP.i64_load, 1, vreg(rn) + 8).op(OP.i64_add); });
  if (u && opcode === 0b01101 && !(size >> 1) && !e.precise) {
    const sz = size & 1, t = sz ? 'd' : 's', load = fop(t, OP.f64_load, OP.f32_load);
    bailOnNaN(e, sz, sz, [rn]);
    return fwrite(e, t, rd, () => { e.get(P_S).mem(load, 1, vreg(rn)).get(P_S).mem(load, 1, vreg(rn) + (sz ? 8 : 4)).op(fop(t, OP.f64_add, OP.f32_add)); });
  }
  return null;
}

// ---- regions
// Reuse one scratch Emitter for instruction classification during discover() instead of allocating a new Emitter + typed arrays per instruction.
const scratchEmitter = new Emitter(0n, false);
/** Classifies the instruction `word` at `at` for a region: the result of emitInsn into a scratch emitter (null: not translated). */
function classify(base, word, at, precise = false) {
  scratchEmitter.truncate(0, 0); scratchEmitter.base = base; scratchEmitter.precise = precise; scratchEmitter.relocs = undefined;
  return emitInsn(scratchEmitter, word, at);
}
/** Does the tier translate this instruction word (at address `at`; `precise`: with the precise floating-point mode armed)? The tests' coverage measure. */
export function translatable(word, at = 0x10000, precise = false) { return classify(0n, word >>> 0, at, precise) !== null; }

/** Is there a stub at `at`: ADRP X16, page; LDR X16, [X16, #offset]; BR X16 (or the same with X17), the shape of the linker's __stubs entries? */
function isStub(mem, at) {
  if (!mem.contains(at, 12)) return false;
  const a = mem.fetch32(at) >>> 0, l = mem.fetch32(at + 4) >>> 0, b = mem.fetch32(at + 8) >>> 0, r = a & 31;
  return (r === 16 || r === 17) && ((a & 0x9f000000) >>> 0) === 0x90000000 && ((l & 0xffc003ff) >>> 0) === (0xf9400000 | r << 5 | r) >>> 0 && b === (0xd61f0000 | r << 5) >>> 0;
}

/** Reads the current GOT target of a verified linker stub (ADRP Xr, page; LDR Xr, [Xr, #off]; BR Xr), or 0. */
function stubGotTarget(mem, at) {
  const a = mem.fetch32(at) >>> 0, l = mem.fetch32(at + 4) >>> 0;
  const imm = signExtend(((a >>> 5) & 0x7ffff) << 2 | ((a >>> 29) & 3), 21) * 4096;
  const gotAddr = Math.floor(at / 4096) * 4096 + imm + (((l >>> 10) & 0xfff) * 8);
  if (!mem.contains(gotAddr, 8)) return 0;
  return mem.readPtr(gotAddr);
}

/** Discovers a tiny leaf stub callee (e.g. swift_retain/swift_release/swift_bridgeObjectRetain/Release fast path) for guarded cross-image inlining. */
function tryInlineStubCallee(mem, tier, start, executed, precise) {
  const MAX_INSNS = 28, MAX_BLOCKS = 4;
  const cScanned = new Map(), cLeaders = new Set([start]), cWork = [start];
  let hasRet = false;
  while (cWork.length) {
    let pc = cWork.pop();
    for (;;) {
      if (cScanned.has(pc)) break;
      if (!mem.contains(pc, 4) || cScanned.size >= MAX_INSNS) return null;
      const word = mem.fetch32(pc), info = precise && !tierTuning.fpPreciseTier && ((word >>> 25) & 7) === 7 ? null : classify(tier.base, word, pc, precise);
      cScanned.set(pc, { word, info });
      if (!info) return null;
      if (info.kind === 'op') { pc += 4; continue; }
      if (info.kind === 'call') {
        if (!executed || executed.ran(info.target - mem.base)) return null;
        break;
      }
      if (info.kind === 'indirect') {
        const ind = (word & 0xfffffc1f) >>> 0;
        if (ind === 0xd65f0000) { hasRet = true; break; }
        return null;
      }
      if (info.kind === 'jump') {
        if (Math.abs(info.target - start) <= 256 && (!executed || executed.ran(info.target - mem.base))) {
          if (!cLeaders.has(info.target)) {
            if (cLeaders.size >= MAX_BLOCKS) return null;
            cLeaders.add(info.target); cWork.push(info.target);
          }
        }
        break;
      }
      if (info.kind === 'cond') {
        for (const t of [info.target, pc + 4]) {
          if (Math.abs(t - start) <= 256 && (!executed || executed.ran(t - mem.base)) && !cLeaders.has(t)) {
            if (cLeaders.size >= MAX_BLOCKS) return null;
            cLeaders.add(t); cWork.push(t);
          }
        }
        break;
      }
      break;
    }
  }
  return hasRet && cScanned.size > 0 ? { cScanned, cLeaders } : null;
}

function tryInlineCallee(mem, tier, start, executed, precise, minPc, maxPc) {
  const MAX_CALLEE_INSNS = 56, MAX_CALLEE_BLOCKS = 8, MAX_CALLEE_CALLS = 2, MAX_SPAN = 20 * 1024 * 1024;
  if (Math.max(maxPc, start) - Math.min(minPc, start) >= MAX_SPAN) return null;
  const cScanned = new Map(), cLeaders = new Set([start]), cWork = [start];
  let lo = start, hi = start, hasRetOrJump = false, calls = 0;
  while (cWork.length) {
    let pc = cWork.pop();
    for (;;) {
      if (cScanned.has(pc)) break;
      if (!mem.contains(pc, 4) || cScanned.size >= MAX_CALLEE_INSNS) return null;
      if (pc < lo) lo = pc;
      if (pc > hi) hi = pc;
      if (Math.max(maxPc, hi) - Math.min(minPc, lo) >= MAX_SPAN) return null;
      const word = mem.fetch32(pc), info = precise && !tierTuning.fpPreciseTier && ((word >>> 25) & 7) === 7 ? null : classify(tier.base, word, pc, precise);
      cScanned.set(pc, { word, info });
      if (!info) return null;
      if (info.kind === 'op') { pc += 4; continue; }
      if (info.kind === 'call') {
        if (!executed || executed.ran(info.target - mem.base) || ++calls > MAX_CALLEE_CALLS) return null;   // allow only cold/unexecuted slow-path BL (e.g. retain/release/resolve fast paths)
        const retPc = pc + 4;
        if (Math.abs(retPc - start) <= 1024 && executed.ran(retPc - mem.base) && !cLeaders.has(retPc)) {
          if (cLeaders.size >= MAX_CALLEE_BLOCKS) return null;
          cLeaders.add(retPc); cWork.push(retPc);
        }
        break;
      }
      if (info.kind === 'indirect') {
        const ind = (word & 0xfffffc1f) >>> 0;
        if (ind === 0xd63f0000) return null;   // BLR inside callee: skip
        if (ind === 0xd65f0000) hasRetOrJump = true;
        break;
      }
      if (info.kind === 'jump') {
        hasRetOrJump = true;
        if (Math.abs(info.target - start) <= 1024 && (!executed || executed.ran(info.target - mem.base))) {
          if (!cLeaders.has(info.target)) {
            if (cLeaders.size >= MAX_CALLEE_BLOCKS) return null;
            cLeaders.add(info.target); cWork.push(info.target);
          }
        }
        break;
      }
      if (info.kind === 'cond') {
        for (const t of [info.target, pc + 4]) {
          if (Math.abs(t - start) <= 1024 && (!executed || executed.ran(t - mem.base)) && !cLeaders.has(t)) {
            if (cLeaders.size >= MAX_CALLEE_BLOCKS) return null;
            cLeaders.add(t); cWork.push(t);
          }
        }
        break;
      }
      break;
    }
  }
  return hasRetOrJump && cScanned.size > 0 ? { cScanned, cLeaders, lo, hi } : null;
}

function isColdStopInsn(word) {
  const w = word >>> 0;
  // PACIBSP / PACIASP / BTI / BRK (trap/fatalError) / STP X29, X30, [SP, #-...]! (new function prologue)
  if (w === 0xd503237f || w === 0xd503233f || (w & 0xffe0001f) === 0xd4200000) return true;
  if ((w & 0xffc07fff) === 0xa9807bfd && (w & 0x00200000) !== 0) return true;   // STP x29, x30, [sp, #-imm]!
  return false;
}

function discover(tier, entry) {
  const mem = tier.memory, scanned = new Map(), leaders = new Set([entry]), work = [entry], near = pc => Math.abs(pc - entry) <= tierTuning.window, MAX_INSNS = tierTuning.maxInsns, MAX_BLOCKS = tierTuning.maxBlocks, executed = tierTuning.executedOnly ? mem.decodeCache ?? null : null;
  const inlineOn = tierTuning.inlineCallee === true, INLINE_WINDOW = 16 * 1024 * 1024, MAX_SPAN = 20 * 1024 * 1024, precise = tier.fpPrecise === true;
  const stubCalleeOn = inlineOn && tierTuning.stubInline && !tier.recordRelocs && tierTuning.stubCalleeInline !== false && !tierTuning.countTransitions;
  const stubTargets = stubCalleeOn ? new Map() : null;
  const intraColdOn = executed !== null && tierTuning.intraFuncCold === true;
  const coldLeaders = intraColdOn ? new Set() : null;
  const MAX_COLD_BLOCKS = 8, MAX_COLD_INSNS = 64, INTRA_COLD_MAX = 1024;
  let minPc = entry, maxPc = entry, inlines = 0, coldBlocks = 0, coldInsns = 0;
  while (work.length && scanned.size < MAX_INSNS) {
    let pc = work.pop();
    const isColdBlock = coldLeaders !== null && coldLeaders.has(pc);
    for (;;) {
      if (scanned.has(pc) || !mem.contains(pc, 4) || scanned.size >= MAX_INSNS) break;
      if (isColdBlock && coldInsns >= MAX_COLD_INSNS) break;
      const word = mem.fetch32(pc);
      if (isColdBlock && isColdStopInsn(word)) break;
      if (pc < minPc) minPc = pc;
      if (pc > maxPc) maxPc = pc;
      const info = precise && !tierTuning.fpPreciseTier && ((word >>> 25) & 7) === 7 ? null : classify(tier.base, word, pc, precise);   // the precise floating-point mode: its floating-point arithmetic is the interpreter's (fpPreciseTier off: the whole scalar FP and Advanced SIMD group)
      scanned.set(pc, { word, info });
      if (isColdBlock) coldInsns++;
      if (!info) {   // resume (macho adaptation): the instruction after one the tier refuses starts a block, so the interpreter runs only that one instruction (cpu.js run)
        const t = pc + 4; if (!isColdBlock && tierTuning.resume && near(t) && !leaders.has(t) && (!executed || executed.ran(t - mem.base))) { leaders.add(t); work.push(t); }
        break;
      }
      if (info.kind === 'op') { pc += 4; continue; }
      if (isColdBlock) break;   // depth 1 only: cold intra-function arms never expand further calls/branches or inline callees
      const next = [];
      if (info.kind === 'jump') next.push(info.target); else if (info.kind === 'cond') next.push(info.target, pc + 4); else if (info.kind === 'call') next.push(info.target, pc + 4);   // a call: the callee and the return point
      else if (info.kind === 'indirect' && ((word & 0xfffffc1f) >>> 0) === 0xd63f0000) next.push(pc + 4);   // BLR: continue at the return point when executed (matches returnPoints)
      for (const t of next) {
        if (!near(t) || leaders.has(t) || Math.max(maxPc, t) - Math.min(minPc, t) >= MAX_SPAN) continue;
        if (!executed || executed.ran(t - mem.base)) {
          leaders.add(t); work.push(t);
        } else if (intraColdOn && coldBlocks < MAX_COLD_BLOCKS && coldInsns < MAX_COLD_INSNS && t >= entry && t - entry <= INTRA_COLD_MAX && (info.kind === 'cond' || t === pc + 4)) {
          // Include bounded forward intra-function cold cond arms and BL/BLR return continuations to eliminate mid-function exitCold churn without following BL callees.
          if (mem.contains(t, 4) && !isColdStopInsn(mem.fetch32(t))) {
            coldBlocks++; coldLeaders.add(t); leaders.add(t); work.push(t);
          }
        }
      }
      // a call or jump to a stub out of the window (tierTuning.stubInline): its three instructions join the region, so the call leaves the region once, at the
      // stub's BR, for its callee (or a lab function's fast path), instead of through a region of the stub's own
      if ((info.kind === 'call' || info.kind === 'jump') && !near(info.target) && !leaders.has(info.target)) {
        if (tierTuning.stubInline && isStub(mem, info.target)) {
          leaders.add(info.target); work.push(info.target);
          if (stubCalleeOn && inlines < 28 && leaders.size + 4 <= MAX_BLOCKS && scanned.size + 28 <= MAX_INSNS) {
            const calleePc = stubGotTarget(mem, info.target);
            const stubsBase = tier.host?.stubsBase ?? 0;
            if (calleePc >= mem.base + 4096 && calleePc < 0x7f0000000000 && !(stubsBase && calleePc >= stubsBase && calleePc < stubsBase + 32 * 65536) && (!executed || executed.ran(calleePc - mem.base))) {
              const ce = tier.entries.get(calleePc - tier.baseN);
              const calleeSafe = tier.sysPersisted === undefined || (ce !== undefined && ce.region.spec !== true && ce.fn !== null);
              if (calleeSafe) {
                if (leaders.has(calleePc)) {
                  stubTargets.set(info.target + 8, calleePc);
                } else {
                  const inl = tryInlineStubCallee(mem, tier, calleePc, executed, precise);
                  if (inl) {
                    inlines++;
                    for (const l of inl.cLeaders) leaders.add(l);
                    for (const [k, v] of inl.cScanned) if (!scanned.has(k)) scanned.set(k, v);
                    stubTargets.set(info.target + 8, calleePc);
                  }
                }
              }
            }
          }
        } else if (inlineOn && inlines < 20 && leaders.size + 8 <= MAX_BLOCKS && scanned.size + 56 <= MAX_INSNS && Math.abs(info.target - entry) <= INLINE_WINDOW && (!executed || executed.ran(info.target - mem.base))) {
          const inl = tryInlineCallee(mem, tier, info.target, executed, precise, minPc, maxPc);
          if (inl) {
            inlines++;
            if (inl.lo < minPc) minPc = inl.lo;
            if (inl.hi > maxPc) maxPc = inl.hi;
            for (const l of inl.cLeaders) leaders.add(l);
            for (const [k, v] of inl.cScanned) if (!scanned.has(k)) scanned.set(k, v);
          }
        }
      }
      break;
    }
  }
  // blocks: from each leader that starts with a translated instruction, up to a terminator, an untranslated instruction or the next leader
  let starts = [...leaders].filter(pc => scanned.get(pc)?.info);
  if (starts.length > MAX_BLOCKS) starts = starts.sort((a, b) => Math.abs(a - entry) - Math.abs(b - entry)).slice(0, MAX_BLOCKS);   // the blocks nearest the entry
  starts.sort((a, b) => a - b);
  const isStart = new Set(starts), blocks = [];
  for (const start of starts) {
    const insns = []; let pc = start, end;
    for (;;) {
      const s = scanned.get(pc);
      if (!s) { end = { kind: 'fall', target: pc }; break; }
      if (!s.info) { end = { kind: 'bail', pc }; break; }
      insns.push({ pc, word: s.word });
      if (s.info.kind !== 'op') { end = { kind: 'term' }; break; }
      pc += 4;
      if (isStart.has(pc)) { end = { kind: 'fall', target: pc }; break; }
    }
    const blk = { start, insns, end };
    if (stubTargets && insns.length) {
      const st = stubTargets.get(insns[insns.length - 1].pc);
      if (st !== undefined && isStart.has(st)) blk.stubTarget = st;
    }
    blocks.push(blk);
  }
  return blocks;
}

// The fast host-call path (macho adaptation): an indirect branch to a lab function (its HOST_BASE entry, or its code stub, whose 4 instructions are counted as the
// interpreter would execute them) calls the import m.h with the slot and the function's index, after storing X0-X7, X30 and SP to the slot. h runs the function
// exactly as Arm64Process.dispatchHost would, if it is one the embedder marked safe (no guest callback, no jump, no exit): it answers 0 (done: X0/X1 are in the
// slot, continue at X30), 2 (done, but code pages changed: leave at X30) or 1 (not done: leave for the interpreter at the branch target, the slow path).
function emitHostCall(e, tier, after = null) {
  const { hostBase, stubsBase } = tier.host;
  if (tierTuning.returnPrune) return emitHostCallOnce(e, tier, after);
  const call = () => {
    for (const r of [0, 1, 2, 3, 4, 5, 6, 7, 20, 30, 31]) e.get(P_S).xsp(r).mem(OP.i64_store, 1, SX + 8 * r);
    counted(e, 11);
    e.get(P_S).get(CNT).mem(OP.i32_store, 1, SINFL);   // the instructions this function has run, so that a lab function sees the exact count (a virtual clock: engine/clock.js)
    e.get(P_S).get(U1).op(OP.call, 0).tee(U2).i32(1).op(OP.i32_ne).open(OP.if);   // done
    e.get(P_S).mem(OP.i64_load, 1, SX).setx(0); e.get(P_S).mem(OP.i64_load, 1, SX + 8).setx(1);
    e.x(30).set(NPC);
    e.get(U2).i32(2).op(OP.i32_eq).open(OP.if); e.i32(0).set(REASON).exit(); e.end();
    e.end();
  };
  e.get(NPC).tee(T6).i64(hostBase).op(OP.i64_sub).tee(T5).i64(16 * 65536).op(OP.i64_lt_u).open(OP.if);
  e.get(T5).i64(4).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U1); call();
  e.else();
  if (stubsBase) {
    e.get(T6); if (e.relocs) e.relocs.push([e.length, RELOC.STUBS, stubsBase]); e.i64(stubsBase).op(OP.i64_sub).tee(T5).i64(32 * 65536).op(OP.i64_lt_u).get(CNT).i32(4).op(OP.i32_add).get(P_ALLOWED).op(OP.i32_le_u).op(OP.i32_and).open(OP.if);
    e.get(T5).i64(5).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U1);
    e.get(CNT).i32(4).op(OP.i32_add).set(CNT);   // the stub's MOVZ, MOVK, MOVK, BR
    call();
    e.get(U2).i32(1).op(OP.i32_eq).open(OP.if); e.get(CNT).i32(4).op(OP.i32_sub).set(CNT); e.end();   // not done: the interpreter runs the stub
    e.end();
  }
  e.end();
}

// The same path with one copy of the call (tierTuning.returnPrune; the earlier form emitted it twice, a sixth of a region's bytes): U1 the lab function's index,
// U0 1 when the branch went to its code stub. `after` (optional) emits code run when the function is done (X30 in NPC): the return-point compares of a BR / BLR.
function emitHostCallOnce(e, tier, after) {
  const { hostBase, stubsBase } = tier.host;
  e.i32(-1).set(U1);
  e.get(NPC).tee(T6).i64(hostBase).op(OP.i64_sub).tee(T5).i64(16 * 65536).op(OP.i64_lt_u).open(OP.if);
  e.get(T5).i64(4).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U1); e.i32(0).set(U0);
  if (stubsBase) {
    e.else();
    e.get(T6); if (e.relocs) e.relocs.push([e.length, RELOC.STUBS, stubsBase]); e.i64(stubsBase).op(OP.i64_sub).tee(T5).i64(32 * 65536).op(OP.i64_lt_u).get(CNT).i32(4).op(OP.i32_add).get(P_ALLOWED).op(OP.i32_le_u).op(OP.i32_and).open(OP.if);
    e.get(T5).i64(5).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U1); e.i32(1).set(U0);
    e.get(CNT).i32(4).op(OP.i32_add).set(CNT);   // the stub's MOVZ, MOVK, MOVK, BR
    e.end();
  }
  e.end();
  e.get(U1).i32(-1).op(OP.i32_ne).open(OP.if);
  for (const r of [0, 1, 2, 3, 4, 5, 6, 7, 20, 30, 31]) e.get(P_S).xsp(r).mem(OP.i64_store, 1, SX + 8 * r);
  counted(e, 11);
  e.get(P_S).get(CNT).mem(OP.i32_store, 1, SINFL);   // the instructions this function has run, so that a lab function sees the exact count (a virtual clock: engine/clock.js)
  e.get(P_S).get(U1).op(OP.call, 0).tee(U2).i32(1).op(OP.i32_ne).open(OP.if);   // done
  e.get(P_S).mem(OP.i64_load, 1, SX).setx(0); e.get(P_S).mem(OP.i64_load, 1, SX + 8).setx(1);
  e.x(30).set(NPC);
  e.get(U2).i32(2).op(OP.i32_eq).open(OP.if); e.i32(0).set(REASON).exit(); e.end();
  if (after) after();
  e.else();
  if (stubsBase) { e.get(U0).open(OP.if); e.get(CNT).i32(4).op(OP.i32_sub).set(CNT); e.end(); }   // not done: the interpreter runs the stub
  e.end();
  e.end();
}

// The return points each block's indirect branch can land on inside the region (tierTuning.returnPrune): for a RET, the instruction after each in-region call
// (BL) whose callee can reach the block by the region's direct branches; for a BR or BLR, which leave for a lab function that returns to X30, the same, and for a
// BLR the instruction after it. Every other return point compared at every indirect branch was a compare that could not match (a callee outside the region returns
// from its own region, and its RET chains back here through the cache). Which points are compared changes only where the region is left, never what runs.
function returnPoints(tier, blocks, index) {
  const n = blocks.length, succ = blocks.map(() => []), calls = [], own = new Array(n).fill(null);
  blocks.forEach((b, k) => {
    if (b.end.kind === 'fall') { const j = index.get(b.end.target); if (j !== undefined) succ[k].push(j); return; }
    if (b.end.kind !== 'term' || !b.insns.length) return;
    const last = b.insns[b.insns.length - 1], info = classify(tier.base, last.word, last.pc), rp = index.get(last.pc + 4);
    if (!info) return;
    if (info.kind === 'jump' || info.kind === 'call' || info.kind === 'cond') { const j = index.get(info.target); if (j !== undefined) succ[k].push(j); }
    if (b.stubTarget !== undefined) { const j = index.get(b.stubTarget); if (j !== undefined) succ[k].push(j); }
    if ((info.kind === 'cond' || info.kind === 'call') && rp !== undefined) succ[k].push(rp);
    if (info.kind === 'call' && rp !== undefined && index.has(info.target)) calls.push([index.get(info.target), last.pc + 4]);
    if (info.kind === 'indirect' && ((last.word & 0xfffffc1f) >>> 0) === 0xd63f0000 && rp !== undefined) own[k] = last.pc + 4;   // BLR
  });
  const reach = new Map();   // reach.get(t)[k]: block k is reachable from block t by the region's direct branches; needed only from the in-region callees t
  for (const [t] of calls) if (!reach.has(t)) { const seen = new Uint8Array(n), work = [t]; seen[t] = 1; while (work.length) for (const j of succ[work.pop()]) if (!seen[j]) { seen[j] = 1; work.push(j); } reach.set(t, seen); }
  return blocks.map((_, k) => { const out = own[k] !== null ? [own[k]] : []; for (const [t, pc] of calls) if (reach.get(t)[k] && !out.includes(pc)) out.push(pc); return out.slice(0, 24); });
}

// The exit helper (tierTuning.outlineExit; macho-tier-9): every region of a module leaves through it, with its registers and flags already stored to the slot by
// its own epilogue: (S, npc, reason, allowed, count) -> npc. It adds the count to the slot's, and for a branch out of the region (reason 0): a lab function at npc
// (its HOST_BASE entry, or its code stub, whose 4 instructions count as the interpreter would execute them) is called through the fast path as the region's own
// path did (the slot holds X0-X7, X30 and SP, and every other register), and the run goes on at X30; then a target that is a block of a live region is
// tail-called with what is left of the allowance (the chain cache, as the region's epilogue did). Otherwise the reason is stored for JavaScript and npc returned.
// Built from the tier's layout once per module (moduleOptions): nothing in it is a region's, so a cached region's body does not carry it.
const XH = { S: 0, NPC: 1, REASON: 2, ALLOWED: 3, CNT: 4, D: 5, K: 6, IDX: 7, ST: 8, STUB: 9, SET: 10, REM: 11, U: 12 };
export function exitHelper(cfg) {
  const c = new Code(), { S, NPC, REASON, ALLOWED, CNT, D, K, IDX, ST, STUB, SET, REM, U } = XH, count = tierTuning.countTransitions === true;
  const bump = (k, v = 1) => { if (count) c.get(S).get(S).mem(OP.i32_load, 1, SCOUNT + 4 * k).i32(v).op(OP.i32_add).mem(OP.i32_store, 1, SCOUNT + 4 * k); };
  const flushCnt = () => c.get(S).get(S).mem(OP.i32_load, 1, SALLOW0).get(REM).op(OP.i32_sub).mem(OP.i32_store, 1, SCNT);
  const leave = () => { flushCnt(); c.get(S).i32(0).mem(OP.i32_store, 1, SREASON).get(NPC).op(OP.f64_convert_i64_u, OP.return); };
  c.get(ALLOWED).get(CNT).op(OP.i32_sub).set(REM);   // remaining allowance across the chain (SCNT is written once on exit to JS, zero RMW on chained transitions)
  c.get(REASON).open(OP.if);
  if (cfg.host) {
    c.get(REASON).i32(3).op(OP.i32_ne).open(OP.if);
    flushCnt();
    c.get(S).get(REASON).mem(OP.i32_store, 1, SREASON).get(NPC).op(OP.f64_convert_i64_u, OP.return);   // a bail or budget stop: the interpreter's
    c.end();
    const { hostBase, stubsBase } = cfg.host;
    c.i32(-1).set(IDX).i32(0).set(STUB);
    c.get(NPC).i64(hostBase).op(OP.i64_sub).tee(D).i64(16 * 65536).op(OP.i64_lt_u).open(OP.if);
    c.get(D).i64(4).op(OP.i64_shr_u, OP.i32_wrap_i64).set(IDX);
    if (stubsBase) {
      c.else();
      c.get(NPC).i64(stubsBase).op(OP.i64_sub).tee(D).i64(32 * 65536).op(OP.i64_lt_u).get(REM).i32(4).op(OP.i32_ge_u).op(OP.i32_and).open(OP.if);
      c.get(D).i64(5).op(OP.i64_shr_u, OP.i32_wrap_i64).set(IDX).i32(1).set(STUB);
      c.get(REM).i32(4).op(OP.i32_sub).set(REM);   // the stub's MOVZ, MOVK, MOVK, BR
      c.end();
    }
    c.end();
    c.get(IDX).i32(-1).op(OP.i32_ne).open(OP.if);
    bump(11);
    c.get(S).get(S).mem(OP.i32_load, 1, SALLOW0).get(REM).op(OP.i32_sub).mem(OP.i32_store, 1, SINFL);   // exact executed count in SINFL (SCNT is 0 while in Wasm; clock.js sees SCNT + SINFL)
    c.get(S).get(IDX).op(OP.call, 0).tee(ST).op(OP.i32_eqz).open(OP.if);   // done (0): X0 / X1 are in the slot; on at X30
    c.get(S).mem(OP.i64_load, 1, SX + 8 * 30).set(NPC);
    c.else();
    c.get(ST).i32(3).op(OP.i32_eq).open(OP.if);   // guest fast-host fallback (3): chain directly to real guest dylib function at [S + SFALLBACK]
    c.get(STUB).open(OP.if); c.get(REM).i32(4).op(OP.i32_add).set(REM); c.end();
    c.get(S).mem(OP.i64_load, 1, SFALLBACK).set(NPC);
    c.else();
    c.get(ST).i32(2).op(OP.i32_eq).open(OP.if);   // code pages changed (2): leave at X30
    c.get(S).mem(OP.i64_load, 1, SX + 8 * 30).set(NPC);
    leave();
    c.else();   // not done (1): the interpreter runs the lab function (or its stub) at npc
    c.get(STUB).open(OP.if); c.get(REM).i32(4).op(OP.i32_add).set(REM); c.end();
    leave();
    c.end();
    c.end();
    c.end();
    c.end();
  } else {
    flushCnt();
    c.get(S).get(REASON).mem(OP.i32_store, 1, SREASON).get(NPC).op(OP.f64_convert_i64_u, OP.return);
  }
  c.end();
  if (cfg.chain) {   // a target that is a block of a live region: tail-call it with what is left of the allowance (see compileRegion's epilogue without the helper)
    const ways = cfg.hashWays;
    const chained = () => { if (count) c.get(S).mem(OP.i32_load, 1, SKIND).i32(4).op(OP.i32_mul).get(S).op(OP.i32_add).tee(U).get(U).mem(OP.i32_load, 1, SCOUNT + 24).i32(1).op(OP.i32_add).mem(OP.i32_store, 1, SCOUNT + 24); };
    c.get(REM).i32(0).op(OP.i32_gt_u).open(OP.if);
    if (budgetEdgesOn()) {
      const snextLim = Math.max(4096, (tierTuning.maxInsns ?? 2000) + 1);
      c.get(REM).i32(snextLim).op(OP.i32_lt_u).open(OP.if);
      c.get(S).get(NPC).op(OP.f64_convert_i64_u).mem(OP.f64_store, 1, SNEXT);   // budgetEdges: only needed when REM could refuse a region entry
      c.end();
    }
    if (cfg.shared === true) {
      c.get(NPC).i64(cfg.baseN).op(OP.i64_sub).set(K);
      c.get(K).i64(2).op(OP.i64_shr_u, OP.i32_wrap_i64).i32(cfg.hashSets - 1).op(OP.i32_and).i32(ways === 2 ? 5 : 4).op(OP.i32_shl).i32(cfg.hashAt).op(OP.i32_add).set(SET);
      for (let w = 0; w < ways; w++) {
        c.get(SET).atomic(ATOMIC.i64_load, 1, 16 * w + 8, 3).set(D);
        c.get(SET).atomic(ATOMIC.i64_load, 1, 16 * w, 3);
        c.get(K).i64(1).op(OP.i64_add);
        c.get(D).op(OP.i32_wrap_i64).i32(CHAIN_MUL_TABLE).op(OP.i32_mul).get(D).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).i32(CHAIN_MUL_BLOCK).op(OP.i32_mul).op(OP.i32_add);
        c.i32(3).op(OP.i32_shr_u, OP.i64_extend_i32_u).i64(CHAIN_KEY_BITS).op(OP.i64_shl, OP.i64_or, OP.i64_eq);
        c.get(D).op(OP.i32_wrap_i64).op(0xfc, 16, 0).op(OP.i32_lt_u, OP.i32_and);   // table.size 0: an entry past this instance's table is not chained
        c.open(OP.if); chained();
        c.get(S).get(D).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).get(REM).get(D).op(OP.i32_wrap_i64).op(OP.return_call_indirect, 0, 0);
        c.end();
      }
    } else {
      // Unshared packed 8-byte 1-load chain cache: rotr(NPC - baseN, 2) < 0xffffffff checks 4-byte alignment, bounds [0, 16 GiB - 4), and non-zero tag
      c.get(NPC).i64(cfg.baseN).op(OP.i64_sub).i64(2).op(OP.i64_rotr).tee(K).i64(0xffffffff).op(OP.i64_lt_u).open(OP.if);
      c.get(K).op(OP.i32_wrap_i64).tee(U).i32(1).op(OP.i32_add).set(IDX);
      c.get(U).i32(cfg.hashSets - 1).op(OP.i32_and).i32(ways === 2 ? 4 : 3).op(OP.i32_shl).i32(cfg.hashAt).op(OP.i32_add).set(SET);
      for (let w = 0; w < ways; w++) {
        c.get(SET).mem(OP.i64_load, 1, 8 * w).tee(D).op(OP.i32_wrap_i64).get(IDX).op(OP.i32_eq).open(OP.if);
        chained();
        c.get(D).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).set(ST);
        c.get(S).get(ST).i32(255).op(OP.i32_and).get(REM).get(ST).i32(8).op(OP.i32_shr_u).op(OP.return_call_indirect, 0, 0);
        c.end();
      }
      c.end();
    }
    c.end();
  }
  flushCnt();
  c.get(S).i32(0).mem(OP.i32_store, 1, SREASON).get(NPC).op(OP.f64_convert_i64_u);   // not chained: the reason JavaScript reads
  return { params: [T.i32, T.i64, T.i32, T.i32, T.i32], results: [T.f64], locals: [[2, T.i64], [6, T.i32]], body: c.bytes().slice() };
}
/** The helpers of a module for the tier (or a compiler Worker's config) `cfg` (wasm-emit.js modulesOf `helpers`): the exit helper when tierTuning.outlineExit. */
export function helpersOf(cfg) { return tierTuning.outlineExit === true ? (budgetEdgesOn() ? [exitHelper(cfg), refusalHelper()] : [exitHelper(cfg)]) : []; }
/** tierTuning.budgetEdges, with the forms it needs (directBranch, outlineExit, sharedBails). */
function budgetEdgesOn() { return tierTuning.budgetEdges === true && tierTuning.directBranch === true && tierTuning.outlineExit === true && tierTuning.sharedBails === true; }
/** budgetEdges: the refusal helper, (S, allowed) -> pc: a region entered with an allowance below its bound writes the accumulated count (SALLOW0 - allowed)
 *  and returns the pc it was entered at (SNEXT) with reason 2, having run nothing itself. */
function refusalHelper() {
  const c = new Code();
  c.get(0).get(0).mem(OP.i32_load, 1, SALLOW0).get(1).op(OP.i32_sub).mem(OP.i32_store, 1, SCNT);
  c.get(0).i32(2).mem(OP.i32_store, 1, SREASON).get(0).mem(OP.f64_load, 1, SNEXT);
  return { params: [T.i32, T.i32], results: [T.f64], locals: [], body: c.bytes().slice() };
}

function directRegMask(tier, blocks, index) {
  const n = blocks.length;
  const inLoop = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const b = blocks[k];
    const markBack = (t) => { const j = index.get(t); if (j !== undefined && j <= k) for (let i = j; i <= k; i++) inLoop[i] = 1; };
    if (b.end.kind === 'fall') { markBack(b.end.target); continue; }
    if (b.end.kind !== 'term' || !b.insns.length) continue;
    const last = b.insns[b.insns.length - 1], w = last.word >>> 0, op0 = (w >>> 25) & 0xf;
    if ((op0 & 0xe) === 0xa) {
      if ((w & 0x7c000000) === 0x14000000) markBack(last.pc + signExtend(w & 0x3ffffff, 26) * 4);
      else if ((w & 0xff000010) === 0x54000000 || (w & 0x7e000000) === 0x34000000) markBack(last.pc + signExtend((w >>> 5) & 0x7ffff, 19) * 4);
      else if ((w & 0x7e000000) === 0x36000000) markBack(last.pc + signExtend((w >>> 5) & 0x3fff, 14) * 4);
    }
  }
  const rCnt = new Uint16Array(32), wCnt = new Uint16Array(32), bCnt = new Uint16Array(32);
  let loopMask = 0;
  for (let k = 0; k < n; k++) {
    let seen = 0;
    const rd = (r) => { rCnt[r]++; seen |= 1 << r; };
    const wr = (r) => { wCnt[r]++; seen |= 1 << r; };
    const insns = blocks[k].insns;
    for (let i = 0; i < insns.length; i++) {
      const w = insns[i].word >>> 0, op0 = (w >>> 25) & 0xf, r0 = w & 31, r5 = (w >>> 5) & 31, r16 = (w >>> 16) & 31;
      if ((op0 & 0xe) === 0xa) {   // branches & system
        if ((w & 0x7c000000) === 0x14000000) { if (w >>> 31) wr(30); }
        else if ((w & 0x7e000000) === 0x34000000 || (w & 0x7e000000) === 0x36000000) { if (r0 < 31) rd(r0); }
        else if ((w & 0xfffffc1f) >>> 0 === 0xd61f0000 || (w & 0xfffffc1f) >>> 0 === 0xd65f0000) { if (r5 < 31) rd(r5); }
        else if ((w & 0xfffffc1f) >>> 0 === 0xd63f0000) { if (r5 < 31) rd(r5); wr(30); }
        else if (((w & 0xffc00000) >>> 0) === 0xd5000000) { if (r0 < 31) { rd(r0); wr(r0); } }
      } else if ((op0 & 0xe) === 0x8) {   // data immediate
        const op = (w >>> 23) & 7;
        if (op <= 1) { if (r0 < 31) wr(r0); }   // ADR/ADRP
        else if (op === 5) { const opc = (w >>> 29) & 3; if (r0 < 31) { if (opc === 3) rd(r0); wr(r0); } }   // MOVZ/MOVN/MOVK
        else if (op === 2 || op === 3) { rd(r5); if ((w & 0x20000000) === 0 || r0 < 31) wr(r0); }   // ADD/SUB imm
        else if (op === 4) { if (r5 < 31) rd(r5); if (((w >>> 29) & 3) !== 3 || r0 < 31) wr(r0); }   // logical imm
        else { if (r5 < 31) rd(r5); if (op === 7 && r16 < 31) rd(r16); if (r0 < 31) wr(r0); }   // BFM / EXTR
      } else if ((op0 & 5) === 4) {   // load / store
        const cls = (w >>> 27) & 7, v = (w >>> 26) & 1;
        if (cls === 3 && !v) { if (r0 < 31) wr(r0); }   // LDR literal
        else if (cls === 5) {   // LDP / STP
          const l = (w >>> 22) & 1, mode = (w >>> 23) & 3, r10 = (w >>> 10) & 31;
          rd(r5); if (mode === 1 || mode === 3) wr(r5);
          if (!v) { if (l) { if (r0 < 31) wr(r0); if (r10 < 31) wr(r10); } else { if (r0 < 31) rd(r0); if (r10 < 31) rd(r10); } }
        } else if (cls === 7) {   // single load / store / atomic
          const opc = (w >>> 22) & 3, store = v ? !(opc & 1) : opc === 0;
          rd(r5);
          if (!((w >>> 24) & 1)) {
            if ((w >>> 21) & 1) { if (r16 < 31) rd(r16); }
            else { const mode = (w >>> 10) & 3; if (mode === 1 || mode === 3) wr(r5); }
          }
          if (!v && r0 < 31) { if (store) rd(r0); else wr(r0); }
        } else { rd(r5); if (r0 < 31) { rd(r0); wr(r0); } if (r16 < 31) { rd(r16); wr(r16); } }
      } else if ((op0 & 7) === 5) {   // data reg
        if (r5 < 31) rd(r5); if (r16 < 31) rd(r16);
        if (((w >>> 24) & 0x1f) === 0x1b) { const r10 = (w >>> 10) & 31; if (r10 < 31) rd(r10); }   // MADD/MSUB
        if (r0 < 31) wr(r0);
      } else {   // SIMD/FP (conservatively mark r0, r5 as read+write so GPR-FP ops stay local unless single-use)
        if (r0 < 31) { rd(r0); wr(r0); } if (r5 < 31) { rd(r5); wr(r5); }
      }
    }
    if (inLoop[k]) loopMask |= seen;
    for (let m = seen; m !== 0; ) { const lsb = m & -m; bCnt[31 - Math.clz32(lsb)]++; m ^= lsb; }
  }
  let mask = 0;
  for (let r = 0; r < 32; r++) {
    if ((loopMask & (1 << r)) !== 0) continue;
    const rc = rCnt[r], wc = wCnt[r], tot = rc + wc;
    if (tot === 0) continue;
    // Direct slot access wins strictly for single-use write-only (1 store vs 1 load + 1 store) and single-use read-only (1 load only when reached, zero prologue load)
    if ((rc === 0 && wc === 1) || (rc === 1 && wc === 0)) {
      mask |= 1 << r;
    }
  }
  return mask;
}

let _compileBusy = false;
const _scratchE = new Emitter(0n), _scratchPro = new Code(1024), _scratchEpi = new Code(1024);
const _brTableCache = [];
const brTableIndices = (n) => {
  let a = _brTableCache[n];
  if (a === undefined) { a = new Array(n); for (let i = 0; i < n; i++) a[i] = i; if (n <= 256) _brTableCache[n] = a; }
  return a;
};

function compileRegion(tier, blocks) {
  const reuse = !_compileBusy;
  if (reuse) _compileBusy = true;
  try {
  const e = reuse ? _scratchE : new Emitter(tier.base, tier.fpPrecise === true, tier.host ? 1 : 0, tier.shared === true);
  if (reuse) e.resetForRegion(tier.base, tier.fpPrecise === true, tier.host ? 1 : 0, tier.shared === true);
  const index = new Map(), n = blocks.length;
  for (let i = 0; i < n; i++) index.set(blocks[i].start, i);
  e.localRefs = [];
  if (tierTuning.directReg === true) e.directMask = directRegMask(tier, blocks, index);
  if (tier.recordRelocs === true) e.relocs = [];
  if (tier.shared === true && tier.pairLocksAt !== undefined) e.pairLocks = { hashAt: tier.hashAt, delta: tier.pairLocksAt - tier.hashAt };   // the pair locks (pairLocked)
  e.lazy = tierTuning.lazyFlags === true; e.lazyW = e.eagerW = e.matR = false; e.memCheck = tierTuning.memCheck === true;
  if (tierTuning.memGroups === true) e.groups = true;
  e.direct = tierTuning.directBranch === true;
  e.pcI64Const = tierTuning.pcConstI64 === true; e.pageWord = tierTuning.storePageWord === true; e.baseLocal = tierTuning.baseLocal === true; e.limitLocal = tierTuning.limitLocal === true; e.tbiBail = tierTuning.tbiBail === true;
  const outline = tierTuning.outlineExit === true, exitIndex = (tier.host ? 1 : 0) + 2;   // the exit helper: the module's first function after m.h, m.fm and m.ff (helpersOf)
  // return points: the instruction after a call inside the region, where a RET (any indirect branch) lands without leaving the function (at most 24, the nearest first)
  const returns = blocks.filter(b => b.end.kind === 'term' && b.insns.length && bit(b.insns[b.insns.length - 1].word, 31) && (b.insns[b.insns.length - 1].word & 0x7c000000) === 0x14000000)
    .map(b => b.insns[b.insns.length - 1].pc + 4).filter(pc => index.has(pc)).slice(0, 24);
  const landing = tierTuning.returnPrune ? returnPoints(tier, blocks, index) : null;
  // one exit to the interpreter per region (tierTuning.sharedBails): EXIT's block carries an i32, -1 for an exit that is not a bail, and for a bail (the
  // distance of its instruction's block... from the region's first instruction / 4) * 2048 + its index in its block; the count and the address are made
  // once, after EXIT (was: the whole exit at every bail, about a fifth of a region's bytes).
  const shared = tierTuning.sharedBails === true;
  if (shared) {
    let bestStart = blocks[0].start, bestCount = 0;
    for (let i = 0; i < n; i++) {
      const s0 = blocks[i].start;
      let cnt = 0;
      for (let j = i; j < n && blocks[j].start - s0 < 4 * (1 << 20); j++) cnt++;
      if (cnt > bestCount) { bestCount = cnt; bestStart = s0; }
    }
    e.shared0 = bestStart;
  }
  // tierTuning.budgetEdges: the forward branches each block's code takes (recorded as they are emitted, so the bounds count every one), and the backward
  // branches' checks, whose bound (the target's L) is written once every block is emitted (a 3-byte constant)
  const edges = budgetEdgesOn(), fwd = edges ? blocks.map(() => []) : null, patches = edges ? [] : null;
  e.edges = edges;
  e.open(OP.block, shared ? T.i32 : T.void);
  e.open(OP.loop);
  for (let i = 0; i < n; i++) e.open(OP.block);
  if (n > 1) e.get(P_ENTRY).brTable(brTableIndices(n), 0);
  const direct = tierTuning.directBranch === true;
  /** To block j from block k's code: a br to block j's code when it comes later (directBranch), else through the loop's br_table. */
  const jump = (j, k) => {
    if (edges) { if (j > k) fwd[k].push(j); else budgetBack(j); }
    if (direct && j > k) e.br(n + 1 - j); else if (n === 1) e.br(TOP); else e.i32(j).set(P_ENTRY).br(TOP);
  };
  /** budgetEdges: before a backward branch to block j (CNT counts the block that branches), what is left must cover block j's bound, else the run leaves at j (reason 2). */
  const budgetBack = j => { const pc = e.pc, k0 = e.k; e.pc = blocks[j].start; e.k = 0; e.bailWhen(() => { e.get(CNT); patches.push([e.length + 1, j]); e.op(OP.i32_const, 0x80, 0x80, 0, OP.i32_add).get(P_ALLOWED).op(OP.i32_gt_u); }, 2); e.pc = pc; e.k = k0; };
  const goto = (target, len, k, inIf, count = true) => {
    if (count) e.get(CNT).i32(len).op(OP.i32_add).set(CNT);
    const j = index.get(target);
    if (j === undefined) { if (tierTuning.countTransitions) counted(e, 0).get(P_S).i32(0).mem(OP.i32_store, 1, SKIND); e.pcI64(target).set(NPC).i32(0).set(REASON).exit(); return; }
    if (!inIf && j === k + 1) { if (edges) fwd[k].push(j); return; }   // the next block follows
    jump(j, k);
  };
  blocks.forEach((block, k) => {
    e.end();   // block k's label: its code follows
    emitBlock(block, k);
  });
  function emitBlock(block, k) {
    const len = block.insns.length;
    e.k = 0; e.pc = block.start; if (!edges) e.bailWhen(() => e.get(CNT).i32(len).op(OP.i32_add).get(P_ALLOWED).op(OP.i32_gt_u));   // the budget: as a bail before the block's first instruction (budgetEdges: at entries and backward branches)
    let info = null; e.fk = null; e.pendingEager = false; e.adrpRegs = 0; e.noTag = false;   // lazy flags: their kind is not known at a block's start (any block is an entry)
    e.memg = e.groups !== null ? memGroupsOf(e, block) : null;
    for (let i = 0; i < len; i++) {
      const { pc, word } = block.insns[i];
      e.k = i; e.pc = pc;
      const m = e.memg?.[i]; if (m && m.g.first === i) e.groupCheck(m.g);
      // Peephole: RBIT Xd, Xn; CLZ Xd, Xd (same sf, rd === rn2 === rd2, rd !== 31) -> single i64.ctz / i32.ctz (avoids 35-op software RBIT)
      if (i + 1 < len) {
        const w0 = word >>> 0, w1 = block.insns[i + 1].word >>> 0;
        if ((w0 & 0x7ffffc00) === 0x5ac00000 && (w1 & 0x7ffffc00) === 0x5ac01000 && (w0 >>> 31) === (w1 >>> 31)) {
          const rd = w0 & 31, rn = (w0 >>> 5) & 31, rd2 = w1 & 31, rn2 = (w1 >>> 5) & 31;
          if (rd === rn2 && rd === rd2 && rd !== 31) {
            if (w0 >>> 31) e.x(rn).op(OP.i64_ctz).setx(rd);
            else e.x32(rn).op(OP.i32_ctz).setx32(rd);
            info = OK; i++; continue;
          }
        }
      }
      info = emitInsn(e, word, pc);
      if (e.lazy && e.pendingEager) { e.i32(0).set(LFK); e.fk = 0; e.pendingEager = false; }
      if (!info) throw new Error(`ARM64 tier: 0x${word.toString(16)} at 0x${pc.toString(16)} classified but not emitted`);
    }
    const last = block.insns[len - 1];
    if (block.end.kind === 'bail') { e.k = len; e.pc = block.end.pc; e.bail(); return; }
    if (block.end.kind === 'fall') { goto(block.end.target, len, k, false); return; }
    switch (info.kind) {
      case 'jump': goto(info.target, len, k, false); break;
      case 'call': goto(info.target, len, k, false); break;   // X30 is set: a callee in the region is entered directly
      case 'cond':
        if (direct) { e.get(CNT).i32(len).op(OP.i32_add).set(CNT); e.open(OP.if); goto(info.target, len, k, true, false); e.end(); goto(last.pc + 4, len, k, false, false); break; }   // the block counted once, under the condition
        e.open(OP.if); goto(info.target, len, k, true); e.end(); goto(last.pc + 4, len, k, false); break;
      case 'indirect': {
        e.get(CNT).i32(len).op(OP.i32_add).set(CNT);
        const w = last.word >>> 0, isRet = (w & 0xfffffc1f) >>> 0 === 0xd65f0000;
        if (!isRet && block.stubTarget !== undefined) {
          const stIdx = index.get(block.stubTarget);
          if (stIdx !== undefined) {
            e.get(NPC).pcI64(block.stubTarget).op(OP.i64_eq).open(OP.if);
            jump(stIdx, k);
            e.end();
          }
        }
        if (outline) {   // tierTuning.outlineExit: a lab function is the exit helper's; a RET may still land on a return point here (returnPrune: those it can reach)
          if (landing) { if (isRet) for (const pc of landing[k]) { e.get(NPC).pcI64(pc).op(OP.i64_eq).open(OP.if); counted(e, 5); jump(index.get(pc), k); e.end(); } }
          else for (const pc of returns) { e.get(NPC).pcI64(pc).op(OP.i64_eq).open(OP.if); counted(e, 5); jump(index.get(pc), k); e.end(); }
        } else if (landing) {   // tierTuning.returnPrune: only the return points a branch from this block can land on, compared as i64 (returnPoints)
          const rps = landing[k], cmp = r => { for (const pc of rps) { (r < 0 ? e.get(NPC) : e.x(r)).pcI64(pc).op(OP.i64_eq).open(OP.if); counted(e, 5); jump(index.get(pc), k); e.end(); } };
          if (tier.host) emitHostCall(e, tier, isRet || !rps.length ? null : () => cmp(30));   // a lab function returns to X30: from a BR or BLR, compared after it is done
          if (isRet) cmp(-1);
        } else {
          if (tier.host) emitHostCall(e, tier);
          for (const pc of returns) { e.get(NPC).pcI64(pc).op(OP.i64_eq).open(OP.if); counted(e, 5); jump(index.get(pc), k); e.end(); }
        }
        if (tierTuning.countTransitions) { const rn = field(w, 5, 5), kind = isRet ? 1 : (w & 0xfffffc1f) >>> 0 === 0xd63f0000 ? 3 : rn === 16 || rn === 17 ? 2 : 4; counted(e, kind).get(P_S).i32(kind).mem(OP.i32_store, 1, SKIND); }
        e.i32(outline && tier.host && !isRet ? 3 : 0).set(REASON).exit(); break;
      }
      default: throw new Error('ARM64 tier: a block ends with a straight-line instruction');
    }
  }
  e.end();   // loop
  if (shared) {   // the bail's count and address (the loop never falls through: the -1 only types the block)
    e.i32(-1).end().tee(U0).i32(0).op(OP.i32_ge_s).open(OP.if);
    if (edges) e.get(CNT).get(U0).i32(1).op(OP.i32_shr_u).i32(1023).op(OP.i32_and, OP.i32_add).set(CNT);
    else e.get(CNT).get(U0).i32(2047).op(OP.i32_and, OP.i32_add).set(CNT);
    e.get(U0).i32(11).op(OP.i32_shr_u).i32(2).op(OP.i32_shl, OP.i64_extend_i32_u).pcI64(e.shared0).op(OP.i64_add).set(NPC);
    if (edges) e.get(U0).i32(1).op(OP.i32_and).i32(1).op(OP.i32_add).set(REASON); else e.i32(1).set(REASON);
    e.end(); e.shared0 = undefined;
  } else e.end();   // exit block
  // prologue (loads) and epilogue (stores) around the body
  const pro = reuse ? (_scratchPro.reset(), _scratchPro) : new Code(), epi = reuse ? (_scratchEpi.reset(), _scratchEpi) : new Code(), epiRelocs = e.relocs ? [] : null;
  pro.localRefs = []; epi.localRefs = [];
  if (edges) {   // budgetEdges: an entry the allowance does not cover returns at once (the refusal helper: reason 2, the entered pc)
    const L = new Array(n).fill(0); let most = 0;   // L[k]: the most instructions a run from block k's start executes before it leaves or branches backward (a longest path: forward branches only)
    for (let k = n - 1; k >= 0; k--) { let m = 0; for (const j of fwd[k]) if (L[j] > m) m = L[j]; L[k] = blocks[k].insns.length + m; if (L[k] > most) most = L[k]; }
    for (const [at, j] of patches) { const v = L[j]; if (v >= 1 << 20) throw new Error('ARM64 tier: a budget bound past 2^20'); e._buf[at] = (v & 127) | 128; e._buf[at + 1] = ((v >> 7) & 127) | 128; e._buf[at + 2] = v >> 14; }
    if (most > 0) {
      pro.get(P_ALLOWED).i32(most).op(OP.i32_lt_u).open(OP.if);
      pro.get(P_S).get(P_ALLOWED).op(tier.chain ? OP.return_call : OP.call, exitIndex + 1); if (!tier.chain) pro.op(OP.return);
      pro.end();
    }
  }
  if (e.usesBase) pro.i64c(tier.base + 4096n).set(BASEL);   // baseLocal
  if (e.usesLimit) pro.global(0).i64(4096 + LIMIT_SPAN).op(OP.i64_sub).set(LIMIT);   // limitLocal (the window only grows: Arm64Memory.resize)
  let epiMask = 0, proLoads = 0, epiStores = 0;
  for (let r = 0; r < 32; r++) {
    if (e.reads[r] || e.writes[r]) { pro.get(P_S).mem(OP.i64_load, 1, SX + 8 * r).set(X(r)); proLoads++; }
    if (e.writes[r]) { epiMask |= 1 << r; epi.get(P_S).get(X(r)).mem(OP.i64_store, 1, SX + 8 * r); epiStores++; }
  }
  const writeMask = epiMask | e.directWrites;
  if (e.lazy) {   // lazy flags: what is stored is what the region writes (LFK whenever it writes flags); what is loaded is that and what materialize reads
    const stK = e.lazyW || e.eagerW || e.matR, stAB = e.lazyW, stE = e.eagerW || e.matR, ldAB = stAB || e.matR, ldK = stK;
    if (ldK) pro.get(P_S).mem(OP.i32_load, 1, SFK).set(LFK);
    if (ldAB) { pro.get(P_S).mem(OP.i64_load, 1, SFA).set(LFA); pro.get(P_S).mem(OP.i64_load, 1, SFB).set(LFB); }
    if (stE) for (const [local, at] of [[LN, SN], [LZ, SZ], [LC, SC], [LV, SVF]]) pro.get(P_S).mem(OP.i32_load, 1, at).set(local);
    if (stK) epi.get(P_S).get(LFK).mem(OP.i32_store, 1, SFK);
    if (stAB) { epi.get(P_S).get(LFA).mem(OP.i64_store, 1, SFA); epi.get(P_S).get(LFB).mem(OP.i64_store, 1, SFB); }
    if (stE) for (const [local, at] of [[LN, SN], [LZ, SZ], [LC, SC], [LV, SVF]]) epi.get(P_S).get(local).mem(OP.i32_store, 1, at);
    e.flagsUsed = e.flagsWritten = false;   // done here
  }
  if (e.flagsUsed) for (const [local, at] of [[LN, SN], [LZ, SZ], [LC, SC], [LV, SVF]]) pro.get(P_S).mem(OP.i32_load, 1, at).set(local);
  if (tierTuning.countTransitions) { counted(pro, 13, proLoads + (e.flagsUsed ? 4 : 0)); counted(pro, 14); counted(epi, 12, epiStores + (e.flagsWritten ? 4 : 0)); }
  if (e.flagsWritten) for (const [local, at] of [[LN, SN], [LZ, SZ], [LC, SC], [LV, SVF]]) epi.get(P_S).get(local).mem(OP.i32_store, 1, at);
  // the count accumulates (a chain of calls adds up), the written registers are or'ed into SDIRTY, the reason is the last call's
  const lean = tierTuning.leanExit === true;
  if (outline) {   // the exit helper does the rest (exitHelper): a tail call when the engine has them, else a call whose answer is the region's
    if (!lean) { epi.get(P_S).get(P_S).mem(OP.i32_load, 1, SDIRTY).i32(writeMask).op(OP.i32_or).mem(OP.i32_store, 1, SDIRTY); epi.get(P_S).get(REASON).mem(OP.i32_store, 1, SREASON); }
    epi.get(P_S).get(NPC).get(REASON).get(P_ALLOWED).get(CNT).op(tier.chain ? OP.return_call : OP.call, exitIndex);
  }
  if (!outline) epi.get(P_S).get(P_S).mem(OP.i32_load, 1, SCNT).get(CNT).op(OP.i32_add).mem(OP.i32_store, 1, SCNT);   // the dirty mask is not kept (syncOut copies every register when they are not the slot's own), and the reason is stored only when the call returns
  if (!outline && !lean) epi.get(P_S).get(P_S).mem(OP.i32_load, 1, SDIRTY).i32(writeMask).op(OP.i32_or).mem(OP.i32_store, 1, SDIRTY);
  if (!outline && (!lean || !tier.chain)) epi.get(P_S).get(REASON).mem(OP.i32_store, 1, SREASON);
  if (!outline && tier.chain) {   // a branch out of the region (reason 0) to a block of a live region: tail-call it with what is left of the allowance
    epi.get(REASON).op(OP.i32_eqz).get(P_ALLOWED).get(CNT).op(OP.i32_gt_u, OP.i32_and).open(OP.if);
    const ways = tier.hashWays;
    if (tier.shared === true) {
      epi.get(NPC).i64(tier.baseN).op(OP.i64_sub).set(T0);
      epi.get(T0).i64(2).op(OP.i64_shr_u, OP.i32_wrap_i64).i32(tier.hashSets - 1).op(OP.i32_and).i32(16 * ways).op(OP.i32_mul); epiRelocs?.push([epi.length, RELOC.HASH_AT, tier.hashAt]); epi.i32(tier.hashAt).op(OP.i32_add).set(U0);
      for (let w = 0; w < ways; w++) {
        epi.get(U0).atomic(ATOMIC.i64_load, 1, 16 * w + 8, 3).set(T1);
        epi.get(U0).atomic(ATOMIC.i64_load, 1, 16 * w, 3);
        epi.get(T0).i64(1).op(OP.i64_add);
        epi.get(T1).op(OP.i32_wrap_i64).i32(CHAIN_MUL_TABLE).op(OP.i32_mul).get(T1).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).i32(CHAIN_MUL_BLOCK).op(OP.i32_mul).op(OP.i32_add);
        epi.i32(3).op(OP.i32_shr_u, OP.i64_extend_i32_u).i64(CHAIN_KEY_BITS).op(OP.i64_shl, OP.i64_or, OP.i64_eq);
        epi.get(T1).op(OP.i32_wrap_i64).op(0xfc, 16, 0).op(OP.i32_lt_u, OP.i32_and);   // table.size 0
        epi.open(OP.if);
        if (tierTuning.countTransitions) epi.get(P_S).mem(OP.i32_load, 1, SKIND).i32(4).op(OP.i32_mul).get(P_S).op(OP.i32_add).tee(U1).get(U1).mem(OP.i32_load, 1, SCOUNT + 24).i32(1).op(OP.i32_add).mem(OP.i32_store, 1, SCOUNT + 24);
        epi.get(P_S).get(T1).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).get(P_ALLOWED).get(CNT).op(OP.i32_sub).get(T1).op(OP.i32_wrap_i64).op(OP.return_call_indirect, 0, 0);
        epi.end();
      }
    } else {
      epi.get(NPC).i64(tier.baseN).op(OP.i64_sub).i64(2).op(OP.i64_rotr).tee(T0).i64(0xffffffff).op(OP.i64_lt_u).open(OP.if);
      epi.get(T0).op(OP.i32_wrap_i64).tee(U1).i32(1).op(OP.i32_add).set(U2);
      epi.get(U1).i32(tier.hashSets - 1).op(OP.i32_and).i32(ways === 2 ? 4 : 3).op(OP.i32_shl); epiRelocs?.push([epi.length, RELOC.HASH_AT, tier.hashAt]); epi.i32(tier.hashAt).op(OP.i32_add).set(U0);
      for (let w = 0; w < ways; w++) {
        epi.get(U0).mem(OP.i64_load, 1, 8 * w).tee(T1).op(OP.i32_wrap_i64).get(U2).op(OP.i32_eq).open(OP.if);
        if (tierTuning.countTransitions) epi.get(P_S).mem(OP.i32_load, 1, SKIND).i32(4).op(OP.i32_mul).get(P_S).op(OP.i32_add).tee(U1).get(U1).mem(OP.i32_load, 1, SCOUNT + 24).i32(1).op(OP.i32_add).mem(OP.i32_store, 1, SCOUNT + 24);
        epi.get(T1).i64(32).op(OP.i64_shr_u, OP.i32_wrap_i64).set(U1);
        epi.get(P_S).get(U1).i32(255).op(OP.i32_and).get(P_ALLOWED).get(CNT).op(OP.i32_sub).get(U1).i32(8).op(OP.i32_shr_u).op(OP.return_call_indirect, 0, 0);
        epi.end();
      }
      epi.end();
    }
    epi.end();
    if (lean) epi.get(P_S).get(REASON).mem(OP.i32_store, 1, SREASON);   // not chained: the reason JavaScript reads
  }
  if (!outline) epi.get(NPC).op(OP.f64_convert_i64_u);
  const localHead = packRegionLocals(pro, e, epi);
  const proBytes = pro.bytes(), eBytes = e.bytes(), epiBytes = epi.bytes();
  const body = new Uint8Array(localHead.length + proBytes.length + eBytes.length + epiBytes.length);
  body.set(localHead, 0); body.set(proBytes, localHead.length); body.set(eBytes, localHead.length + proBytes.length); body.set(epiBytes, localHead.length + proBytes.length + eBytes.length);
  if (!e.relocs) return { body, writeMask };
  const relocs = [...e.relocs.map(([at, kind, v]) => [at + localHead.length + proBytes.length, kind, v]), ...epiRelocs.map(([at, kind, v]) => [at + localHead.length + proBytes.length + eBytes.length, kind, v])];
  return { body, writeMask, relocs };
  } finally {
    if (reuse) { _scratchE.localRefs = null; _scratchPro.localRefs = null; _scratchEpi.localRefs = null; _compileBusy = false; }
  }
}

/**
 * The compiler Workers' half of a translation (Arm64Tier with a compiler pool, the page's ?engine-query=tcompile=worker): the bodies (compileRegion) and the
 * module (moduleBytesMany) of regions whose blocks the tier's own discover() found on its thread. compileRegion reads only the blocks, the layout in `config`
 * and tierTuning (the tier's whole tuning travels in config.tuning), so the bytes are the ones Arm64Tier.translate makes for the same blocks on its own thread
 * (tests/tcompile-worker.test.mjs compares them). Every address is a plain number (64-bit guest addresses above 4 GiB included): no 32-bit masks.
 */
export function compileBlocksBatch(list, config) {
  const saved = {};
  for (const [k, v] of Object.entries(config.tuning ?? {})) { saved[k] = tierTuning[k]; tierTuning[k] = v; }
  try {
    const tier = { base: BigInt(config.baseN), baseN: config.baseN, fpPrecise: config.fpPrecise === true, chain: !!config.chain, hashWays: config.hashWays, hashSets: config.hashSets, hashAt: config.hashAt,
      host: config.host ?? null, shared: config.shared === true, pairLocksAt: config.pairLocksAt };
    const bodies = [], writeMasks = [];
    for (const blocks of list) { const { body, writeMask } = compileRegion(tier, blocks); bodies.push(body); writeMasks.push(writeMask); }
    // the module's helpers made here from the same layout and tuning as the bodies (helpersOf), whatever config.module carries
    const helperCfg = { chain: tier.chain, shared: tier.shared, hashAt: tier.hashAt, hashSets: tier.hashSets, hashWays: tier.hashWays, baseN: tier.baseN, host: tier.host };
    return { bodies, writeMasks, wasmBytes: moduleBytesMany(null, bodies, { ...config.module, helpers: helpersOf(helperCfg) }) };
  } finally {
    for (const [k, v] of Object.entries(saved)) tierTuning[k] = v;
  }
}

function buildEnterTrampoline(table) {
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    1, 16, 2, 0x60, 3, T.i32, T.i32, T.i32, 1, T.f64, 0x60, 4, T.i32, T.i32, T.i32, T.i32, 1, T.f64,
    2, 9, 1, 1, 0x6d, 1, 0x74, 0x01, 0x70, 0x00, 0x00,
    3, 2, 1, 1,
    7, 9, 1, 5, 0x65, 0x6e, 0x74, 0x65, 0x72, 0x00, 0x00,
    10, 15, 1, 13, 0x00, OP.local_get, 0, OP.local_get, 1, OP.local_get, 2, OP.local_get, 3, OP.return_call_indirect, 0x00, 0x00, OP.end,
  ]);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { m: { t: table } }).exports.enter;
}

// ---- the tier of one process memory
export class Arm64Tier {
  /** The tier of `memory` (src/arm64/memory.js), or null when the memory or the engine cannot run it. */
  static create(memory, options = {}) { if (!memory.wasmMemory || !tierSupported()) return null; return new Arm64Tier(memory, options); }
  // A filter in front of entryAt's map lookups (macho adaptation): `known` marks, by the heat table's slot of a key, every key ever put in `entries` or in the
  // indexes of the persistent, shipped system and kept caches (an alias only costs the lookups). The interpreter asks entryAt at every taken branch, and
  // most of those addresses are in none of them (about 1.4 M of 2.2 M lookups to the first frame of a UI app): an unmarked key goes straight to its hotness.
  // The indexes are marked when they are assigned (the setters below), the entries when they are registered; nothing is unmarked (a reset leaves marks).
  get persisted() { return this._persisted; }
  set persisted(index) { this._persisted = index; if (index) this.markKeys(index); }
  get sysPersisted() { return this._sysPersisted; }
  set sysPersisted(index) { this._sysPersisted = index; if (index) this.markKeys(index); }
  get again() { return this._again; }
  set again(index) { this._again = index; if (index) this.markKeys(index); }
  markKeys(index) { const known = this.known; for (const key of index.keys()) known[(key >>> 2) & (HEAT_ENTRIES - 1)] = 1; }
  constructor(memory, { threshold = tierTuning.threshold } = {}) {
    this.known = new Uint8Array(HEAT_ENTRIES);
    this.memory = memory; this.base = BigInt(memory.base); this.baseN = memory.base; this.threshold = threshold; this.explicitThreshold = threshold !== tierTuning.threshold; this.fastWarmLimit = 0;
    this.shared = memory.shared === true;
    this.maxGuestPages = Math.ceil(memory.maxBytes / 65536);
    this.asyncCompile = false; this.readyModules = []; this.inFlightCompiles = 0; this.prefetchInFlight = 0; this.invalidationEpoch = 0; this.bootTierUpSent = 0; this.tieredMods = new WeakSet();
    this.compilerPool = null; this.prewarmPool = null; this.onModuleCompiled = null;
    this.liveRegions = 0; this.liveBytes = 0; this.activeCalls = 0;
    this.sweepEpoch = 0; this.sweepSeq = 0; this.sweepArmedAt = 0; this.moduleGroups = new Set();   // tierTuning.sweepEvict (armSweep / sweep)
    this.bitmapBytes = Math.ceil(memory.maxBytes / PAGE) + 16; this.slotsAt = Math.ceil(this.bitmapBytes / SLOT) * SLOT;
    this.chain = tierTuning.chain !== false && tailCallsSupported(); this.hashAt = this.slotsAt + MAX_SLOTS * SLOT;
    const entries = 2 ** Math.round(Math.log2(Math.max(1024, Number(tierTuning.hashEntries) || 65536))); this.hashWays = tierTuning.hashWays === 2 ? 2 : 1; this.hashSets = entries / this.hashWays;
    this.heatCounts = tierTuning.heatTable === false ? null : new Uint16Array(HEAT_ENTRIES);
    this.idleWarmOn = false; this.idleQueue = []; this.idleMark = null; this.recordLaunchIdle = false; this.launchIdleQueue = [];   // tierTuning.idleWarm: addresses queued for the idle warm-up, and which slots were queued (once each)   // hotness by address, aliased modulo HEAT_ENTRIES (an alias only reaches the threshold sooner)
    this.hostKindAt = this.hashAt + entries * (this.shared ? 16 : 8);
    this.lockWaitersAt = this.hostKindAt + 65536;
    this.defaultZoneAt = this.lockWaitersAt + 8;
    this.heapStateAt = this.defaultZoneAt + 16;
    // the pair locks (PAIR_LOCKS words after the heap state): only a memory shared with parallel guest Workers has them (the unshared layout is unchanged)
    if (this.shared) this.pairLocksAt = Math.ceil((this.heapStateAt + WASM_HEAP_BYTES) / 64) * 64;
    this.guestFallbackAt = Math.ceil((this.shared ? this.pairLocksAt + 4 * PAIR_LOCKS : this.heapStateAt + WASM_HEAP_BYTES) / 8) * 8;
    const pages = Math.ceil((this.guestFallbackAt + WASM_GUEST_FALLBACK_BYTES + 16) / 65536);
    this.maxStatePages = pages;
    this.state = new WebAssembly.Memory({ initial: pages, maximum: pages, ...(this.shared ? { shared: true } : {}) });
    const buffer = this.state.buffer; this.bytes = new Uint8Array(buffer); this.i32 = new Int32Array(buffer); this.big = new BigUint64Array(buffer); this.f64 = new Float64Array(buffer);
    this.sizeGlobal = new WebAssembly.Global({ value: 'i64', mutable: true }, BigInt(memory.size));
    this.imports = { m: { g: memory.wasmMemory, s: this.state, z: this.sizeGlobal, fm: fmaJs, ff: fmafJs } };
    if (this.chain) {
      this.table = new WebAssembly.Table({ element: 'anyfunc', initial: 0 });
      this.tableLen = 0; this.tableCap = 0;
      this.imports.m.t = this.table;
      this.enterTable = tierTuning.monoEnter !== false ? buildEnterTrampoline(this.table) : null;
    }
    // the fast host-call path: the embedder (macho/process.js) sets memory.hostFast = { hostBase, stubsBase, safe(index), dispatch(cpu, index) } before guest code runs
    this.host = tierTuning.host === false ? null : memory.hostFast ?? null; this.slotCpu = new Map(); this.lastSlot = -1; this.lastCpu = null;
    if (this.host) {
      // directCall: the interpreter called the Wasm host itself (callWasmHost); a call it hands back is answered by the interpreter's own dispatch
      const jsHost = (S, index) => (this.directCall ? 1 : this.fastHost(S, index));
      const wasmHost = tierTuning.wasmLibc !== false ? buildWasmHost({ guestMemory: memory.wasmMemory, stateMemory: this.state, sizeGlobal: this.sizeGlobal, jsFallback: jsHost, baseN: this.baseN, bitmapLimit: this.bitmapBytes - 16, hostKindAt: this.hostKindAt, lockWaitersAt: this.lockWaitersAt, defaultZoneAt: this.defaultZoneAt, heapStateAt: this.heapStateAt, guestFallbackAt: this.guestFallbackAt, mainThreadPort: this.host.mainThreadPort ?? 0, shared: this.shared, maxGuestPages: this.maxGuestPages, maxStatePages: this.maxStatePages, slotsAt: this.slotsAt }) : null;
      this.wasmHostReady = !!wasmHost;
      if (this.slotsAt !== Math.ceil(this.bitmapBytes / 1024) * 1024 || SLOT !== 1024) throw new APKError('ARM64 translation tier: the register-file slots are not where engine/wasm-host.js (a guest-thread Worker) finds them', { kind: 'arm64-tier' });
      this.imports.m.h = wasmHost ?? jsHost; this.wasmHost = wasmHost; this.directCall = false; this.hostCountsDone = new Float64Array(WASM_COUNTED_KINDS.length);
      if (wasmHost && this.host.wasmKinds) for (let i = 0; i < this.host.wasmKinds.length; i++) if (this.host.wasmKinds[i]) this.bytes[this.hostKindAt + i] = this.host.wasmKinds[i];
      if (this.host.defaultZone) { this.big[this.defaultZoneAt >> 3] = BigInt(this.host.defaultZone); this.big[(this.heapStateAt + HS.DEFAULT_ZONE) >> 3] = BigInt(this.host.defaultZone); }
      if (this.host.heapZone) this.big[(this.heapStateAt + HS.HEAP_ZONE) >> 3] = BigInt(this.host.heapZone);
      if (this.host.heapHistoryOn) this.i32[(this.heapStateAt + HS.HISTORY) >> 2] = 1;
    }
    this.entries = new Map(); this.heat = new Map(); this.pages = new Map(); this.free = []; this.nextSlot = 0; this.bailWords = new Map(); this.watchedPages = new Set();
    this.released = new FinalizationRegistry(index => this.free.push(index));
    this.counters = { regions: 0, blocks: 0, instructions: 0, failed: 0, compileMs: 0, bytes: 0, entries: 0, executed: 0, invalidated: 0 };
    if (memory.fpPrecise === true) this.fpPrecise = true;
    const cache = memory.decodeCache; if (cache) for (const page of cache.pages) this.mark(page);
    for (const [first, end] of memory.watchedPages ?? []) this.watch(first, end);
  }
  /** A register-file slot for `cpu` (its general and vector registers become direct views of it), or -1 when every slot is taken. */
  attach(cpu) {
    const index = this.free.length ? this.free.pop() : this.nextSlot < MAX_SLOTS ? this.nextSlot++ : -1;
    if (index < 0) { this.counters.slotsRefused = (this.counters.slotsRefused ?? 0) + 1; return -1; }
    const S = this.slotsAt + index * SLOT, holder = this.slotCpu.get(S)?.deref();
    // one register file per CPU: a slot still held by another attached CPU is never handed out again (two CPUs on one slot run each other's registers)
    if (holder !== undefined && holder !== cpu && holder.tier === this && holder.tierSlot === S) throw new APKError(`ARM64 translation tier: register-file slot ${index} would be given to a second CPU while another CPU still holds it`, { kind: 'arm64-threads', slot: index });
    this.harvestHostCounts(S); this.bytes.fill(0, S, S + SLOT); this.slotCpu.set(S, new WeakRef(cpu));
    this.released.register(cpu, index, cpu);   // a CPU that is gone without detach gives its slot back when it is collected
    const xbuf = new BigUint64Array(this.big.buffer, S + SX, 32); xbuf.set(cpu.x); cpu.x = xbuf;
    const vbuf = new Uint8Array(this.big.buffer, S + SV, 512); vbuf.set(cpu.vbuf); cpu.vbuf = vbuf; cpu.vview = new DataView(this.big.buffer, S + SV, 512); cpu.vwords = undefined;
    cpu._tierTpSlot = -1; cpu._tierTpSynced = null; cpu._tierTpRoSynced = null; cpu._tierLastClear = false;
    this.counters.slotsAttached = (this.counters.slotsAttached ?? 0) + 1;
    return S;
  }
  /** The CPU's thread ended (engine/threads.js): its slot is free at once for the next thread. Waiting for the CPU to be collected was not enough: the process
   *  keeps every ended thread's record (pthread_join, the report), so after MAX_SLOTS threads had ever been created every new one ran on the interpreter
   *  only (measured: 5000 created and joined threads, then a PBKDF2 at 19 M instructions/s instead of 1.6 G). The registers become the CPU's own again. */
  detach(cpu) {
    const S = cpu.tierSlot; if (S === undefined || cpu.tier !== this) return;
    const ownX = new BigUint64Array(32); ownX.set(cpu.x); cpu.x = ownX;
    const own = new Uint8Array(512); own.set(cpu.vbuf); cpu.vbuf = own; cpu.vview = new DataView(own.buffer); cpu.vwords = undefined;
    if (cpu.onWorker) throw new APKError(`ARM64 translation tier: thread ${cpu.onWorker.tid} ended on the engine while its registers are on parallel guest Worker ${cpu.onWorker.worker}`, { kind: 'arm64-threads' });
    const index = (S - this.slotsAt) / SLOT; if (this.free.includes(index)) throw new APKError(`ARM64 translation tier: register-file slot ${index} freed twice`, { kind: 'arm64-threads', slot: index });
    this.harvestHostCounts(S, true); this.released.unregister(cpu); this.slotCpu.delete(S); if (this.lastSlot === S) { this.lastSlot = -1; this.lastCpu = null; } this.free.push(index);
    cpu.tier = undefined; cpu.tierSlot = undefined; cpu.tierWanted = false;
    this.counters.slotsReleased = (this.counters.slotsReleased ?? 0) + 1;
  }
  resized() { this.sizeGlobal.value = BigInt(this.memory.size); }
  mark(page) { if (page >= 0 && page < this.bitmapBytes - 16) this.bytes[page] = 1; }
  /** Pages whose stores the interpreter must see (src/arm64/memory.js watch): translated stores to them leave first, whether or not they hold code. */
  watch(first, end) { for (let page = first; page < end; page++) { this.watchedPages.add(page); this.mark(page); } }
  /** The page's decoded instructions were dropped (a write, mprotect, munmap): its translations go too. */
  dropPage(page) {
    if (page >= 0 && page < this.bitmapBytes - 16) this.bytes[page] = this.watchedPages.has(page) ? 1 : 0;
    const regions = this.pages.get(page); if (!regions) return;
    this.codeChanged = true; this.invalidationEpoch++;
    for (const region of [...regions]) this.kill(region);
    this.pages.delete(page);
  }
  /** The precise floating-point mode was armed (engine/fp-precise.js): every translation goes (it may hold floating-point instructions), and new ones leave the
   *  scalar floating-point and Advanced SIMD group to the interpreter; translated code running now leaves at its next host call (codeChanged). */
  setFpPrecise() {
    if (this.fpPrecise === true) return;
    this.fpPrecise = true; this.codeChanged = true; this.invalidationEpoch++; this.persisted = undefined; this.again = undefined; this.retired = undefined; this.sysPersisted = undefined; this.sysAll = undefined; this.readyModules.length = 0;
    for (const regions of [...this.pages.values()]) for (const region of [...regions]) this.kill(region);
    for (const [key, e] of [...this.entries]) if (!e.region) this.entries.delete(key);
    this.counters.fpPreciseAt = this.counters.executed;
  }
  kill(region) {
    if (!region.alive) return; region.alive = false; this.counters.invalidated++;
    if (region.fn) { this.liveRegions = Math.max(0, (this.liveRegions ?? 1) - 1); this.liveBytes = Math.max(0, (this.liveBytes ?? 0) - (region.codeLen ?? 0)); }
    if (this.chain && region.fn) for (const pc of region.starts) this.hashClear(pc - this.baseN, region.tableIndex);
    for (const pc of region.starts) if (this.entries.get(pc - this.baseN)?.region === region) this.entries.delete(pc - this.baseN);
    for (const page of region.pages) this.pages.get(page)?.delete(region);
    if (region.fn) this.onRegionKilled?.(region);   // the parallel guest Workers drop their copy (lab-ui guest-thread-pool.mjs)
    region.fn = null; region.bytes = null;
  }
  /** Drops all compiled Wasm modules and swaps in a fresh WebAssembly.Table at a safe top-level boundary so V8 can GC cold startup Wasm code on huge apps. */
  resetCodeCache() {
    if ((this.activeCalls ?? 0) !== 0 || (this.parallelActive ?? 0) !== 0 || this.recordRelocs) return false;
    const keep = tierTuning.keepAcrossReset === true && this.keepBytes === true && this.fpPrecise !== true;
    if (keep) this.retire();
    this.codeChanged = true; this.invalidationEpoch++;
    for (const e of this.entries.values()) { if (e.region) { e.region.alive = false; e.region.fn = null; e.region.bytes = null; e.region.inFlight = false; e.region.inFlightGroup = null; } }
    this.entries.clear();
    this.pages.clear();
    this.memory.decodeCache?.clear?.();
    if (this.queue) this.queue.length = 0;
    this.idleQueue.length = 0; this.launchIdleQueue.length = 0; this.idleMark?.fill(0);
    for (const item of this.readyModules) { if (item.group) { item.group.done = true; item.group.wasmBytes = null; item.group.units = null; } }
    this.readyModules.length = 0;
    if (this.chain) {
      this.bytes.fill(0, this.hashAt, this.hashAt + this.hashSets * this.hashWays * (this.shared ? 16 : 8));
      // Shared: the parallel guest Workers keep their own tables, filled by message; the new table's indices start past the old ones so an index in the cache
      // never names, in a Worker's table, a function of another region from before the reset (the old slots stay empty here and are never in the cache again).
      this.table = new WebAssembly.Table({ element: 'anyfunc', initial: this.shared === true ? this.table.length : 0 });
      this.tableLen = this.table.length; this.tableCap = this.table.length;
      this.imports.m.t = this.table;
      this.enterTable = tierTuning.monoEnter !== false ? buildEnterTrampoline(this.table) : null;
    }
    this.sweepEpoch = 0; this.moduleGroups.clear();
    this.liveRegions = 0; this.liveBytes = 0; if (!keep) this.keptBytes = 0;   // kept bodies (retired) still count against maxKeptBytes
    if (keep) this.offerRetired();
    // the shipped system regions this run had used went with the reset: their records are offered again (each still checked against the mapped instructions when
    // first reached), so system code is not translated again from its instructions after a reset of a large app (it was: every one, for the rest of the run)
    if (this.sysAll && this.fpPrecise !== true && tierTuning.sysReoffer !== false) {
      const index = new Map(), baseN = this.baseN; this.sysOrder = this.sysAll.slice();
      for (const rec of this.sysOrder) {
        if (!rec) continue;
        const ib = rec.imageBase;
        if (rec.spanData) {
          for (let p = rec.spanOff, e = p + rec.spanLen * 2; p < e; p += 2) { const k = ib + rec.spanData[p] - baseN; if (!index.has(k)) index.set(k, rec); }
        } else {
          const rel = rec.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (!index.has(k)) index.set(k, rec); }
        }
      }
      this.sysPersisted = index; this.counters.sysCacheReoffered = (this.counters.sysCacheReoffered ?? 0) + 1;
    }
    this.counters.codeCacheResets = (this.counters.codeCacheResets ?? 0) + 1;
    this.onCodeCacheReset?.();   // the parallel guest Workers drop theirs too (lab-ui guest-thread-pool.mjs)
    return true;
  }
  /** keepAcrossReset: the bodies of the live regions, with the instructions they were made from (spans, checksum), kept as records before a reset drops them;
   *  keyed by the first block's start, in the order they were first kept (the run's order: the launch path first). Bounded by maxKeptBytes (keptBytes is
   *  not cleared by the reset): a region made after the cap is full keeps no body, as without this. */
  /** Returns the Wasm function body bytes for a live region (relocating a system-cache region lazily only when retiring or exporting). */
  regionBytes(r) {
    if (r.bytes) return r.bytes;
    if (r.sysRec && this.keepBytes) {
      const sr = r.sysRec;
      const origin = sr.spanData ? sr.spanData[sr.spanOff] : (sr.spans ? sr.spans[0][0] - sr.imageBase : sr.relSpans[0][0]);
      return relocateSystemBody(sr.record, sr.code, origin, sr.imageBase, this.host?.stubsBase ?? 0, this.hashAt);
    }
    return null;
  }
  retire() {
    const out = this.retired ??= new Map(), seen = new Set();
    const maxKept = this.recordRelocs ? Infinity : tierTuning.maxKeptBytes ?? (24 * 1048576);
    for (const e of this.entries.values()) {
      const r = e.region; if (!r || !r.alive || !r.fn || seen.has(r) || r.spec === true) continue; seen.add(r);   // a speculative region never reached: offered again by the shipped cache (sysReoffer)
      const hadBytes = !!r.bytes;
      const bytes = this.regionBytes(r); if (!bytes) continue;
      if (!hadBytes) {
        if ((this.keptBytes ?? 0) + bytes.length > maxKept) continue;
        this.keptBytes = (this.keptBytes ?? 0) + bytes.length;
      }
      const sum = this.spanSum(r.spans); if (!sum) continue;
      out.set(r.spans[0][0] - this.baseN, { spans: r.spans, sum, writeMask: r.writeMask, length: bytes.length, bytes });
    }
    this.counters.retired = out.size;
  }
  /** After a reset: every kept record is offered again (taken when its entry is next reached, fromRetired). */
  offerRetired() {
    if (!this.retired?.size) { this.again = undefined; return; }
    const order = [...this.retired.values()], index = new Map();
    order.forEach((rec, i) => { rec.againOrder = i; for (const [start] of rec.spans) { const k = start - this.baseN; if (!index.has(k)) index.set(k, rec); } });
    this.again = index; this.againOrder = order;
  }
  /** A kept record whose entry is reached again: compiled with the records kept after it (up to `batch`, in the run's order: what ran next then is likely
   *  to run next now), each checked against the instructions now mapped (a changed one is not used). No compiling ahead (prefetchCache): only what is reached
   *  comes back, so the live code stays under the caps the reset keeps. */
  fromRetired(key) {
    const rec = this.again.get(key); if (!rec) return undefined;
    const started = performance.now(), take = r => { for (const [start] of r.spans) this.again.delete(start - this.baseN); this.againOrder[r.againOrder] = null; };
    take(rec);
    if (this.spanSum(rec.spans) !== rec.sum || this.overlapsLive(rec.spans)) { this.counters.retiredMisses = (this.counters.retiredMisses ?? 0) + 1; return undefined; }
    const group = [rec], batch = Math.max(1, tierTuning.batch ?? 1);
    for (let i = rec.againOrder + 1; i < this.againOrder.length && group.length < batch; i++) {
      const r = this.againOrder[i]; if (!r) continue; take(r);
      if (this.spanSum(r.spans) === r.sum && !this.overlapsLive(r.spans)) group.push(r); else this.counters.retiredMisses = (this.counters.retiredMisses ?? 0) + 1;
    }
    let units = [];
    try { units = group.map(r => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, kept: true }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: r.bytes }; }); this.activate(units); }
    catch {   // a body this engine cannot compile again (not expected: it compiled before): these regions are translated again when hot
      for (const u of units) this.kill?.(u.region);
      for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN);
      this.again = undefined; return undefined;
    }
    const c = this.counters; c.retiredHits = (c.retiredHits ?? 0) + group.length; c.retiredMs = (c.retiredMs ?? 0) + performance.now() - started;
    return this.entries.get(key);
  }
  /** Selects the highest-value untiered modules (reached launch/app modules & late interaction modules first, hot functions first for ~3x faster coverage) for background TurboFan tier-up. */
  collectHotTierUpCandidates(limit = 24) {
    if (this.shared === true) return [];
    const globalTiered = this.compiledModules?.tiered ?? null;
    const list = [];
    for (const g of this.moduleGroups) {
      const mod = g.mod;
      if (!mod || this.tieredMods.has(mod) || globalTiered?.has(mod)) continue;
      let bytes = 0, liveCount = 0, hasReached = false, hasLate = false;
      for (const r of g.regions) {
        if (!r.alive || !r.fn || r.fnIndex === undefined) continue;
        if (r.spec === true && r.late !== true) continue;
        if (r.spec !== true) hasReached = true;
        if (r.late === true) hasLate = true;
        liveCount++;
        bytes += r.codeLen ?? 0;
      }
      if (!liveCount) continue;
      const count = g.count || g.regions.length;
      list.push({ mod, count, indices: null, full: true, score: (hasReached ? 10000000 : hasLate ? 8000000 : 0) + liveCount * 1024 + bytes });
    }
    list.sort((a, b) => b.score - a.score);
    return list.slice(0, limit);
  }
  /** Dispatches a single highest-value untiered module to a prewarm Worker for TurboFan tier-up (cached queue: zero O(N) re-scan per dispatch). */
  tierUpOneHotModule(onDone = null) {
    if (this.shared === true) return false;
    const pw = this.prewarmPool ?? (this.compilerPool?.tierUp ? this.compilerPool : null);
    if (!pw || typeof pw.tierUp !== 'function') return false;
    const nMods = this.moduleGroups.size;
    if (!this._tierUpQueue || (this._tierUpQueue.length === 0 && this._tierUpBuiltAt !== nMods) || nMods >= (this._tierUpBuiltAt ?? 0) + 8) {
      this._tierUpQueue = this.collectHotTierUpCandidates(160);
      this._tierUpBuiltAt = nMods;
    }
    const globalTiered = this.compiledModules?.tiered ?? null;
    let top = null;
    while (this._tierUpQueue.length > 0) {
      const c = this._tierUpQueue.shift();
      if (!c?.mod || this.tieredMods.has(c.mod) || globalTiered?.has(c.mod)) continue;
      top = c; break;
    }
    if (!top) return false;
    this.tieredMods.add(top.mod);
    return pw.tierUp({ mod: top.mod, count: top.count, indices: top.indices, shared: false, tierIters: 115000 }, (res) => {
      if (res?.cancelled) {
        this.tieredMods.delete(top.mod);
        this._tierUpQueue?.unshift(top);
      } else if (res?.tiered > 0) {
        if (top.full) this.compiledModules?.tiered?.add(top.mod);
      }
      onDone?.(res);
    });
  }
  /** Enqueues background TurboFan tier-up on prewarm Workers for already-loaded hot modules (called after first frame / idle, zero main-thread cost). */
  tierUpHotModules(limit = 16) {
    if (this.shared === true) return 0;
    const pw = this.prewarmPool ?? (this.compilerPool?.tierUp ? this.compilerPool : null);
    if (!pw || typeof pw.tierUp !== 'function') return 0;
    let sent = 0;
    for (const c of this.collectHotTierUpCandidates(limit)) {
      this.tieredMods.add(c.mod);
      if (pw.tierUp({ mod: c.mod, count: c.count, indices: c.indices, shared: false, tierIters: 115000 }, (res) => {
        if (res?.cancelled) this.tieredMods.delete(c.mod);
        else if (res?.tiered > 0) this.compiledModules?.tiered?.add(c.mod);
      })) sent++;
    }
    return sent;
  }
  /** Checks whether live compiled Wasm regions/bytes have exceeded the soft cap and compacts at a safe slice boundary: the modules that did not run since the
   *  sweep was armed go (tierTuning.sweepEvict); the whole code cache only when that is off, cannot be done, or frees too little. */
  maybeCompact() {
    if ((this.activeCalls ?? 0) !== 0 || this.recordRelocs) return false;
    const scale = 2 ** (this.capDoublings ?? 0), maxR = (tierTuning.maxRegions ?? 0) * scale, maxB = (tierTuning.maxCompiledBytes ?? 0) * scale;
    const fill = () => Math.max(maxR > 0 ? (this.liveRegions ?? 0) / maxR : 0, maxB > 0 ? (this.liveBytes ?? 0) / maxB : 0);
    const sweeping = tierTuning.sweepEvict !== false && this.shared !== true && tierTuning.keepAcrossReset !== true && (this.parallelActive ?? 0) === 0;
    let full = fill();
    if (sweeping && full >= SWEEP_ARM_AT) {
      const now = performance.now();
      // armed once the live code passes SWEEP_ARM_AT of the caps, and again while it stays under them (so "ran since" means the last seconds, not the whole run)
      if (this.sweepEpoch === 0 || (full < 1 && now - this.sweepArmedAt >= SWEEP_REARM_MS)) { this.armSweep(now); return false; }
      if (full < 1) return false;
      if (now - this.sweepArmedAt < SWEEP_MIN_MS) { if (full < SWEEP_OVERSHOOT) return false; }   // armed a moment ago: nothing has had the time to run; a little over the caps is let through
      else {
        const soon = this.lastSweepAt !== undefined && now - this.lastSweepAt < 2000;
        if (soon && (this.capDoublings ?? 0) < (tierTuning.resetBackoff ?? 0)) { this.capDoublings = (this.capDoublings ?? 0) + 1; this.counters.capDoublings = this.capDoublings; return false; }   // resetBackoff: the working set is larger than the caps
        this.sweep(); this.lastSweepAt = now; full = fill();
        if (full < SWEEP_ENOUGH) return true;
      }
    }
    if (!(full >= 1)) return false;
    const now = performance.now(), soon = this.lastResetAt !== undefined && now - this.lastResetAt < 2000;
    if (soon && (this.capDoublings ?? 0) < (tierTuning.resetBackoff ?? 0)) { this.capDoublings = (this.capDoublings ?? 0) + 1; this.counters.capDoublings = this.capDoublings; return false; }   // resetBackoff: the caps double instead
    const atRegions = this.liveRegions ?? 0, atBytes = this.liveBytes ?? 0;
    const done = this.resetCodeCache(); if (done) { this.lastResetAt = now; this.counters.resetAtRegions = atRegions; this.counters.resetAtBytes = atBytes; }   // what the last reset dropped (the run's report)
    return done;
  }
  /** tierTuning.sweepEvict: from now on every region that runs is marked (markSeen). The chain cache is emptied, so a transfer from translated code to a region
   *  not marked yet returns to run() once (a miss, as for code not translated yet), where it is marked and its chain-cache entries are published again. */
  armSweep(now = performance.now()) {
    this.sweepEpoch = ++this.sweepSeq; this.sweepArmedAt = now;
    if (this.chain) this.bytes.fill(0, this.hashAt, this.hashAt + this.hashSets * this.hashWays * (this.shared ? 16 : 8));
    this.counters.sweepArms = (this.counters.sweepArms ?? 0) + 1;
  }
  /** A region entered from run() for the first time since the sweep was armed: it and its module stay; its chain-cache entries are published again (armSweep
   *  emptied the cache), for the blocks that are still its own entries, as reached() does for a speculative region. */
  markSeen(region) {
    const epoch = this.sweepEpoch; region.seen = epoch; if (region.group) region.group.seen = epoch;
    if (this.chain && region.alive && region.fn && region.spec !== true) region.starts.forEach((pc, index) => { const key = pc - this.baseN; if (this.entries.get(key)?.region === region) this.hashSet(key, region.tableIndex, index); });
  }
  /** Drops every module none of whose regions ran since the sweep was armed (a module's code is freed only when all its functions are unreachable, so a module
   *  goes whole or stays whole). A dropped region of the shipped system cache has its record offered again (evict), reached or not (compiled ahead of need:
   *  sysSpecLazy), as a reset offers them all. Returns the number of regions dropped. Called at a top-level boundary (maybeCompact): no translated code is running. */
  sweep() {
    const epoch = this.sweepEpoch; let regions = 0, modules = 0, bytes = 0;
    for (const group of [...this.moduleGroups]) {
      const live = group.regions.filter(r => r.alive && r.fn);
      if (!live.length) { this.moduleGroups.delete(group); group.regions.length = 0; continue; }   // all killed already (code pages written): nothing holds the module
      if (group.seen === epoch) continue;
      for (const r of live) { bytes += r.codeLen ?? 0; this.evict(r); regions++; }
      this.moduleGroups.delete(group); group.regions.length = 0; modules++;
    }
    this.sweepEpoch = 0;   // armed again by maybeCompact while the live code is above SWEEP_ARM_AT
    const c = this.counters; c.sweeps = (c.sweeps ?? 0) + 1; c.sweptRegions = (c.sweptRegions ?? 0) + regions; c.sweptModules = (c.sweptModules ?? 0) + modules; c.sweptBytes = (c.sweptBytes ?? 0) + bytes;
    return regions;
  }
  /** sweep's drop of one region: as kill() (entries, pages, the chain cache), and its table slot is emptied so that nothing reaches the module's function. The
   *  guest's code did not change: nothing is invalidated (no epoch, no codeChanged), and the address is translated again from its instructions when it turns hot. */
  evict(region) {
    region.alive = false;
    this.liveRegions = Math.max(0, (this.liveRegions ?? 1) - 1); this.liveBytes = Math.max(0, (this.liveBytes ?? 0) - (region.codeLen ?? 0));
    if (this.chain) { for (const pc of region.starts) this.hashClear(pc - this.baseN, region.tableIndex); if (region.tableIndex !== undefined) this.table.set(region.tableIndex, null); }
    for (const pc of region.starts) if (this.entries.get(pc - this.baseN)?.region === region) this.entries.delete(pc - this.baseN);
    for (const page of region.pages) this.pages.get(page)?.delete(region);
    this.onRegionKilled?.(region);
    // a shipped system region: its record is on offer again (sysReoffer, as after a reset), so the address comes back from the shipped body when it is next
    // reached, not from a warm-up and a translation
    const rec = region.sysRec;
    if (rec && this.sysPersisted !== undefined && this.sysOrder && this.fpPrecise !== true && tierTuning.sysReoffer !== false && this.sysOrder[rec.order] == null) {
      this.sysOrder[rec.order] = rec; const ib = rec.imageBase, baseN = this.baseN;
      if (rec.spanData) {
        for (let p = rec.spanOff, e = p + rec.spanLen * 2; p < e; p += 2) { const k = ib + rec.spanData[p] - baseN; if (!this.sysPersisted.has(k)) this.sysPersisted.set(k, rec); }
      } else {
        const rel = rec.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (!this.sysPersisted.has(k)) this.sysPersisted.set(k, rec); }
      }
      this.counters.sweptReoffered = (this.counters.sweptReoffered ?? 0) + 1;
    }
    region.fn = null; region.bytes = null; region.group = null; region.sysRec = null;
  }
  hashSet(key, table, block) {
    if (this.shared === true) return this.hashSetShared(key, table, block);
    if (key < 0 || key >= 0x3fffffffc || (key & 3) !== 0 || block >= 256 || table >= 0x1000000) return;
    const key32 = Math.floor(key / 4), tag = (key32 + 1) >>> 0, val = ((table << 8) | (block & 0xff)) >>> 0;
    const set = this.hashAt + ((key32 & (this.hashSets - 1)) * 8 * this.hashWays), i32 = this.i32, s0 = set >> 2;
    if (this.hashWays === 2 && (i32[s0] >>> 0) !== tag) {   // two ways: the newer entry first, the older one moves to the second way (unless it is this target's)
      if (i32[s0] !== 0) { i32[s0 + 2] = i32[s0]; i32[s0 + 3] = i32[s0 + 1]; }
      else if ((i32[s0 + 2] >>> 0) === tag) i32[s0 + 2] = 0;
    }
    i32[s0] = tag; i32[s0 + 1] = val;
  }
  /** hashSet on a shared tier: each entry is written as its two words, the table and block word first and then the tag that checks it (chainTag), each atomically;
   *  a region on a parallel Worker that reads them while they change sees a tag without its check (a miss), never a call into the wrong block. */
  hashSetShared(key, table, block) {
    if (key + 1 >= 2 ** CHAIN_KEY_BITS) return;   // outside the tag's key bits (never, in a 16 GiB window): not chained
    const set = this.hashAt + ((Math.floor(key / 4) & (this.hashSets - 1)) * 16 * this.hashWays), big = this.big, k = BigInt(key + 1);
    const put = (at, tag, word) => { Atomics.store(big, at >> 3, 0n); Atomics.store(big, (at + 8) >> 3, word); Atomics.store(big, at >> 3, tag); };
    if (this.hashWays === 2 && (Atomics.load(big, set >> 3) & CHAIN_KEY_MASK) !== k) {   // two ways: the newer entry first, the older one moves to the second way (unless it is this target's)
      const old = Atomics.load(big, set >> 3);
      if (old !== 0n) put(set + 16, old, Atomics.load(big, (set + 8) >> 3));
      else if ((Atomics.load(big, (set + 16) >> 3) & CHAIN_KEY_MASK) === k) Atomics.store(big, (set + 16) >> 3, 0n);
    }
    put(set, chainTag(key, table, block), BigInt(table >>> 0) | (BigInt(block >>> 0) << 32n));
  }
  hashClear(key, table) {
    if (this.shared === true) {
      const set = this.hashAt + ((Math.floor(key / 4) & (this.hashSets - 1)) * 16 * this.hashWays), k = BigInt(key + 1), big = this.big;
      for (let w = 0; w < this.hashWays; w++) { const at = set + 16 * w; if ((Atomics.load(big, at >> 3) & CHAIN_KEY_MASK) === k && this.i32[(at + 8) >> 2] === table) Atomics.store(big, at >> 3, 0n); }
      return;
    }
    if (key < 0 || key >= 0x3fffffffc || (key & 3) !== 0) return;
    const key32 = Math.floor(key / 4), tag = (key32 + 1) >>> 0, set = this.hashAt + ((key32 & (this.hashSets - 1)) * 8 * this.hashWays), i32 = this.i32;
    for (let w = 0; w < this.hashWays; w++) { const at = (set + 8 * w) >> 2; if ((i32[at] >>> 0) === tag && (i32[at + 1] >>> 8) === table) i32[at] = 0; }
  }
  setHostKind(index, kind) { if (index >= 0 && index < 65536) this.bytes[this.hostKindAt + index] = kind; }
  setGuestFallback(kind, addr) {
    if (this.guestFallbackAt && kind >= WASM_GUEST_FALLBACK_BASE && kind < WASM_GUEST_FALLBACK_BASE + 32) {
      this.big[(this.guestFallbackAt >> 3) + (kind - WASM_GUEST_FALLBACK_BASE)] = BigInt(addr);
    }
  }
  setLockWaiters(count) { this.i32[this.lockWaitersAt >> 2] = count | 0; }
  setMutexWaiters(count) { this.i32[(this.heapStateAt + HS.MUTEX_WAITERS) >> 2] = count | 0; }
  setDefaultZone(addr, heapAddr = 0) {
    this.big[this.defaultZoneAt >> 3] = BigInt(addr);
    this.big[(this.heapStateAt + HS.DEFAULT_ZONE) >> 3] = BigInt(addr);
    if (heapAddr) this.big[(this.heapStateAt + HS.HEAP_ZONE) >> 3] = BigInt(heapAddr);
  }
  setHeapHistory(on) { this.i32[(this.heapStateAt + HS.HISTORY) >> 2] = on ? 1 : 0; }
  /** The interpreter's call of lab function `index` on the thread of slot S, answered by the Wasm host (engine/wasm-host.js) when it can: true when done
   *  (X0 / X1 are in the slot, the thread's own registers), false when the Wasm handed it back (nothing changed: the caller dispatches it in JavaScript). */
  callWasmHost(S, index) {
    const h = this.wasmHost; if (!h) return false;
    this.directCall = true; let r; try { r = h(S, index); } finally { this.directCall = false; }
    return r === 0;
  }
  /** The Wasm host's call counters of slot S (WASM_COUNTED_KINDS), added to the totals of the threads that ended: before the slot is zeroed for another. */
  harvestHostCounts(S, zero = false) { if (!this.hostCountsDone) return; const at = (S + WASM_COUNT_AT) >> 2; for (let i = 0; i < WASM_COUNTED_KINDS.length; i++) { this.hostCountsDone[i] += this.i32[at + i] >>> 0; if (zero) this.i32[at + i] = 0; } }
  /** The Wasm host's calls by kind (WASM_COUNTED_KINDS order) of the thread on slot S (counted since it was attached), or of the threads that ended (S undefined). */
  hostCounts(S) { if (!this.hostCountsDone) return null; if (S === undefined) return [...this.hostCountsDone]; const at = (S + WASM_COUNT_AT) >> 2; return WASM_COUNTED_KINDS.map((k, i) => this.i32[at + i] >>> 0); }
  fastHost(S, index) {
    const h = this.host; if (!h.safe(index)) return 1;
    let cpu = S === this.lastSlot ? this.lastCpu : null;
    if (cpu === null) { cpu = this.slotCpu.get(S)?.deref() ?? null; if (!cpu) return 1; this.lastSlot = S; this.lastCpu = cpu; }
    const x = cpu.x, zeroCopy = x.buffer === this.big.buffer && x.byteOffset === S + SX;
    const big = this.big, b = S >> 3;
    if (!zeroCopy) { for (let r = 0; r < 8; r++) x[r] = big[b + r]; x[30] = big[b + 30]; x[31] = big[b + 31]; }
    const pc = cpu.pc; cpu.pc = h.hostBase + 16 * index; this.codeChanged = false; this.counters.fastHost = (this.counters.fastHost ?? 0) + 1;
    cpu.inFlight = this.i32[(S + SCNT) >> 2] + this.i32[(S + SINFL) >> 2];   // the instructions run in translated code and not yet in cpu.steps (enter adds them when it returns)
    const precise = this.fpPrecise === true;   // the flags translated code raised are the CPU's before the function runs (fetestexcept), and FPCR is read again after it (fesetround)
    if (precise) { const flags = this.i32[(S + SFPFLAGS) >> 2]; if (flags) { cpu.fpsr |= BigInt(flags); this.i32[(S + SFPFLAGS) >> 2] = 0; } }
    let result; try { result = h.dispatch(cpu, index); } finally { cpu.inFlight = 0; } cpu.pc = pc;
    if (precise) this.i32[(S + SFPCRX) >> 2] = (cpu.fpcr & 0x3c00000n) !== 0n ? 1 : 0;
    if (result === h.BLOCKED) return 1;   // not done (dispatchHost put the arguments back): the interpreter retries the call
    if (!zeroCopy) { big[b] = x[0]; big[b + 1] = x[1]; }
    return this.codeChanged ? 2 : 0;
  }
  stats() { return { ...this.counters, live: this.entries.size }; }
  /** tierTuning.countTransitions: the counters of every slot in use, summed (TRANSITION_KINDS order). */
  transitionCounts() { const out = new Array(TRANSITION_KINDS.length).fill(0); for (let i = 0; i < this.nextSlot; i++) { const S = this.slotsAt + i * SLOT; for (let k = 0; k < out.length; k++) out[k] += this.i32[(S + SCOUNT + 4 * k) >> 2] >>> 0; } return out; }
  /** The hotness count of the branch target at offset `key` from the base (the table's counter, which aliases; or the Map's). */
  heatOf(key) { return this.heatCounts !== null ? this.heatCounts[(key >>> 2) & (HEAT_ENTRIES - 1)] : this.heat.get(key) ?? 0; }
  /** Where translated code handed over to the interpreter (an instruction not translated, a fault, a store to a code page, the budget), by instruction word: the
   *  tier's coverage report (`top` most frequent). */
  noteBail(pc) { this.counters.bails = (this.counters.bails ?? 0) + 1; if (this.memory.contains(pc, 4)) { const word = this.memory.fetch32(pc); this.bailWords.set(word, (this.bailWords.get(word) ?? 0) + 1); if (this.bailWords.size > 4096) this.bailWords.clear(); } }
  bailReport(top = 10) { return [...this.bailWords].sort((a, b) => b[1] - a[1]).slice(0, top).map(([word, count]) => ({ word: '0x' + (word >>> 0).toString(16).padStart(8, '0'), count })); }

  /** Attaches a pool of compiler Workers (no COOP/COEP needed; lab-ui engines/binary/compiler-pool.mjs; the page's ?engine-query=tcompile=worker): this thread
   *  still finds a hot region's blocks (discover, with what the interpreter ran), and a Worker makes their bodies and module (compileBlocksBatch), the same bytes
   *  as on this thread. Without a pool (the default, and every Node run) translate() makes them here. */
  setCompilerPool(pool) {
    this.compilerPool = pool ?? null;
  }
  setPrewarmPool(pool) {
    this.prewarmPool = pool ?? null;
  }
  moduleOptions() {
    const cfg = this.helperConfig();
    return { table: this.chain, host: !!this.host, fma: true, shared: this.shared, maxGuestPages: this.maxGuestPages, maxStatePages: this.maxStatePages, helpers: helpersOf(cfg) };
  }
  /** The layout the exit helper reads (exitHelper). */
  helperConfig() { return { chain: this.chain, shared: this.shared, hashAt: this.hashAt, hashSets: this.hashSets, hashWays: this.hashWays, baseN: this.baseN, host: this.host ? { hostBase: this.host.hostBase, stubsBase: this.host.stubsBase ?? 0 } : null }; }
  /** Enables background multi-threaded WebAssembly.compile() prefetch for async sliced runs (launchSliced); ignored when recording relocations. */
  enableAsyncCompile() {
    if (this.recordRelocs || tierTuning.asyncCompile === false) return;
    this.asyncCompile = true;
    // Immediately instantiate all persisted app/system modules already compiled in compiledModules.byPc (0ms compile, instant TurboFan) before launching initializers.
    if (this.persistedOrder?.length) {
      this.activateCachedAppModules();
      this.prefetchCache(0);
    }
    if (this.sysOrder?.length) {
      const nBoot = this.sysOrder.length >= 512 ? Math.max(0, tierTuning.bootPrefetchBatches ?? 0) : Math.max(1, tierTuning.prefetchBatches ?? 1);
      if (nBoot > 0) this.prefetchSystemCache(0, nBoot);
    }
  }
  prefetchEarlySystem(startOrder, maxBatches = 4) {
    if (this.recordRelocs || tierTuning.asyncCompile === false || this.shared === true) return;
    this.bootPrefetchActive = true;
    this.asyncCompile = true;
    const first = this.sysOrder?.[startOrder];
    if (first?.imgRecs) this.prefetchImageSystemCache(first.imgRecs, 0, maxBatches, Math.max(1, tierTuning.batch ?? 64));
    else if (this.sysOrder?.length) this.prefetchSystemCache(startOrder, maxBatches);
  }
  /** The layout and tuning compileRegion reads, for compileBlocksBatch in a compiler Worker (structured-cloneable). */
  workerConfig() {
    return { baseN: this.baseN, fpPrecise: this.fpPrecise === true, chain: this.chain, hashWays: this.hashWays, hashSets: this.hashSets, hashAt: this.hashAt,
      host: this.host ? { hostBase: this.host.hostBase, stubsBase: this.host.stubsBase ?? 0 } : null, shared: this.shared, pairLocksAt: this.pairLocksAt, tuning: { ...tierTuning }, module: this.moduleOptions() };
  }
  /** A queued region whose body a compiler Worker was to make, made on this thread instead (a sync flush, a loop that cannot wait, a Worker that failed). */
  materialize(u) {
    if (u.body !== null) return;
    const { body, writeMask } = compileRegion(this, u.blocks); u.body = body; u.region.writeMask = writeMask; u.blocks = null;
    this.counters.bytes += u.body.length; this.counters.workerLocal = (this.counters.workerLocal ?? 0) + 1;
  }
  /** Sends a batch of queued regions (blocks found here) to a compiler Worker; false when the pool takes no job now. Their entries stay pending (the
   *  interpreter runs them) until drainReady installs the module, or a loop that cannot wait makes them here (activateSyncGroup). */
  submitToWorkers(units) {
    const pool = this.compilerPool; if (!pool || !pool.canAccept()) return false;
    const group = { units, wasmBytes: null, done: false, worker: true }, epoch = this.invalidationEpoch;
    const accepted = pool.submit({ list: units.map(u => u.blocks), config: this.workerConfig() }, [], (res) => {
      this.inFlightCompiles--;
      if (group.done) { group.units = null; return; }
      // code changed while the Worker made this batch (a dropped page, the precise floating-point mode, a reset of the code cache): its bodies are not used, and
      // its regions still alive are made again here from their blocks, as after a Worker's failure (drainReady). Dropping the batch whole (as before) left
      // those regions pending for good, in flight to a batch that would never come: the interpreter ran them for the rest of the run.
      if (epoch !== this.invalidationEpoch) { this.counters.workerStale = (this.counters.workerStale ?? 0) + 1; this.readyModules.push({ group, failed: true, stale: true }); return; }
      if (!res || res.error || !Array.isArray(res.bodies) || res.bodies.length !== units.length) { this.counters.workerErrors = (this.counters.workerErrors ?? 0) + 1; this.readyModules.push({ group, failed: true }); return; }
      if (res.prewarmed) { const c = this.counters; c.workerPrewarmed = (c.workerPrewarmed ?? 0) + res.prewarmed; c.workerPrewarmMs = (c.workerPrewarmMs ?? 0) + (res.prewarmMs ?? 0); }   // compiler-worker.mjs tprewarm=1
      this.readyModules.push({ group, mod: res.mod ?? null, wasmBytes: res.wasmBytes ?? null, bodies: res.bodies, writeMasks: res.writeMasks });
    });
    if (!accepted) return false;
    for (const u of units) { u.region.inFlight = true; u.region.inFlightGroup = group; }
    this.inFlightCompiles++;
    const c = this.counters; c.workerJobs = (c.workerJobs ?? 0) + 1; c.workerRegions = (c.workerRegions ?? 0) + units.length;
    return true;
  }
  /** The entry at `pc`: a translation (fn set), a failed one (fn null), or undefined while the address is not hot yet. */
  entryAt(cpu, pc, weight = 1) {
    if (this.readyModules.length) this.drainReady();
    const key = pc - this.baseN, slot = (key >>> 2) & (HEAT_ENTRIES - 1);
    if (this.known[slot] !== 0) {
      const e = this.entries.get(key);
      if (e !== undefined && e.region.spec !== true && e.pending !== true) return e;
      const baseT = (this.explicitThreshold || this.threshold !== 64) ? this.threshold : (tierTuning.warmThreshold ?? this.threshold);
      const effThreshold = (!this.explicitThreshold && !this.recordRelocs && tierTuning.adaptiveLargeThreshold !== false && baseT === 64 && this.memory.size >= 80 * 1048576) ? 96 : baseT;
      return this.entryKnown(cpu, pc, key, slot, effThreshold, weight, e);
    }
    if (!this.memory.contains(pc, 4)) return undefined;   // a lab function, the call sentinel, an unmapped address: the interpreter's
    const baseT = (this.explicitThreshold || this.threshold !== 64) ? this.threshold : (tierTuning.warmThreshold ?? this.threshold);
    const effThreshold = (!this.explicitThreshold && !this.recordRelocs && tierTuning.adaptiveLargeThreshold !== false && baseT === 64 && this.memory.size >= 80 * 1048576) ? 96 : baseT;
    this.fastWarmLimit = !(tierTuning.idleWarm > 0) ? effThreshold : 0;
    return this.warm(pc, key, slot, effThreshold, weight);
  }
  /** entryAt for a key the filter marks: the entry, or a cache's region, or its hotness. */
  entryKnown(cpu, pc, key, slot, effThreshold, weight, e = this.entries.get(key)) {
    if (e !== undefined) {
      if (e.region.spec === true) {   // a shipped region compiled ahead of need, reached now (sysSpecLazy)
        if (e.region.late === true && !this.lateHot(slot, weight, tierTuning.sysLateWarmAhead ?? tierTuning.sysLateWarm, key)) return undefined;   // a later part's region: interpreted until hot (tierTuning.sysLateWarmAhead, else sysLateWarm)
        this.reached(e.region);
      }
      if (e.pending === true) {
        const ep = this.sliceEpoch ?? 0;
        if (e.hitEpoch !== ep) { e.hitEpoch = ep; e.sliceHits = 0; }
        e.sliceHits++;
        if (e.region.inFlight) {
          // Give background compiler Workers time across slices; only activate synchronously if a tight loop hammers an in-flight region heavily.
          if (e.sliceHits >= 80 || ++e.hits >= 96) {
            const group = e.region.inFlightGroup, u = group?.worker ? group.units?.find(x => x.region === e.region) : null;
            if (u) { this.materialize(u); this.activate([u]); this.counters.workerSync = (this.counters.workerSync ?? 0) + 1; }   // a compiler Worker's batch: only this region is made here, the rest still comes from the Worker
            else this.activateSyncGroup(group);
            return this.entries.get(key);
          }
          return e;
        }
        if (this.asyncCompile) {
          const h = ++e.hits, qlen = this.queue?.length ?? 0;
          const large = this.memory.size >= 80 * 1048576 || (this.liveRegions ?? 0) >= 256 || (this.sysOrder?.length ?? 0) >= 512;
          if (large ? ((qlen >= 48 && h >= 12) || (qlen >= 24 && e.sliceHits >= 32) || e.sliceHits >= 64 || h >= 96) : (e.sliceHits >= 40 || h >= Math.max(effThreshold * 2, 56) || (qlen >= 12 && h >= effThreshold))) {
            this.flushAsync();
            return this.entries.get(key);
          }
        } else if (++e.hits >= effThreshold) {
          this.flush();
          return this.entries.get(key);
        }
      }
      return e;
    }   // keys are offsets from the memory's base (small integers: faster Map hashing; macho adaptation)
    if (this.persisted !== undefined && this.memory.contains(pc, 4)) { const hit = this.fromCache(key); if (hit !== undefined) return hit; }   // the persistent cache: translated at first execution
    if (this.again !== undefined) { const hit = this.fromRetired(key); if (hit !== undefined) return hit; }   // a body a reset of the code cache dropped (keepAcrossReset)
    if (this.sysPersisted !== undefined) { const hit = this.fromSystemCache(key, slot, weight); if (hit !== undefined) return hit ?? undefined; }   // the shipped cache of the system libraries (null: a later part's region, interpreted until hot)
    if (!this.memory.contains(pc, 4)) return undefined;   // a lab function, the call sentinel, an unmapped address: the interpreter's
    return this.warm(pc, key, slot, effThreshold, weight);
  }
  /** One more arrival at the entry of a later part's shipped region (importSystemCache `late`): true once it is hot (tierTuning.sysLateWarm arrivals,
   *  counted in the hotness table as for code not translated yet), false while the interpreter is to run it. */
  lateHot(slot, weight, need = tierTuning.sysLateWarm ?? 0, key = -1) {
    const counts = this.heatCounts; if (!(need > 0) || counts === null) return true;
    const h = counts[slot] + weight; if (h < need) { counts[slot] = h; this.counters.sysLateCold = (this.counters.sysLateCold ?? 0) + 1; if (key >= 0 && h >= tierTuning.idleWarm) { if (this.idleWarmOn === true) this.idleNote(key, slot); else if (this.recordLaunchIdle === true && !this.recordRelocs && (tierTuning.idleWarm ?? 0) > 0) this.launchIdleNote(key, slot); } return false; }
    counts[slot] = 0; this.counters.sysLateHot = (this.counters.sysLateHot ?? 0) + 1; return true;
  }
  /** tierTuning.idleWarm: the address of `key` is queued for the idle warm-up (once). */
  idleArm() {
    if (this.idleWarmOn === false && (tierTuning.idleWarm ?? 0) > 0 && this.heatCounts !== null && !this.recordRelocs) {
      this.idleWarmOn = true; this.recordLaunchIdle = false; this.counters.idleWarm = tierTuning.idleWarm;
      if (this.launchIdleQueue.length) {
        const lq = this.launchIdleQueue, iq = this.idleQueue, counts = this.heatCounts, mask = HEAT_ENTRIES - 1;
        // Sort ascending by heat count so idleWork's pop() compiles the hottest launch regions first.
        lq.sort((a, b) => counts[(a >>> 2) & mask] - counts[(b >>> 2) & mask]);
        for (let i = 0; i < lq.length && iq.length < 65536; i++) iq.push(lq[i]);
        lq.length = 0;
      }
    }
    return this.idleWarmOn;
  }
  launchIdleNote(key, slot) {
    const mark = this.idleMark ??= new Uint8Array(HEAT_ENTRIES); if (mark[slot] !== 0) return;
    mark[slot] = 1; if (this.launchIdleQueue.length < 65536) this.launchIdleQueue.push(key);
  }
  idleNote(key, slot) {
    const mark = this.idleMark ??= new Uint8Array(HEAT_ENTRIES); if (mark[slot] !== 0) return;
    mark[slot] = 1; if (this.idleQueue.length < 65536) this.idleQueue.push(key);
  }
  /**
   * The idle warm-up (tierTuning.idleWarm): for at most `budgetMs`, the queued addresses are made ready to run translated the next time they are reached. A
   * shipped region of a later part compiled ahead of need is marked reached (its entry runs translated from now on); one not compiled yet is compiled (alone,
   * as when it turns hot); any other code is translated as when it turns hot, its module compiled in the background (asyncCompile) or at the end of the
   * turn. Called by the sliced launcher only while no guest code runs (every thread waits). Returns the addresses handled.
   */
  idleWork(budgetMs) {
    if (this.readyModules.length) this.drainReady();
    const q = this.idleQueue; if (q.length === 0 || (this.activeCalls ?? 0) !== 0 || (this.parallelActive ?? 0) !== 0) return 0;
    const t0 = performance.now(), c = this.counters; let n = 0;
    while (q.length > 0) {
      const key = q.pop(), pc = key + this.baseN, slot = (key >>> 2) & (HEAT_ENTRIES - 1); n++;
      try {
        const e = this.entries.get(key);
        if (e !== undefined) { if (e.region.spec === true && e.region.alive) { this.reached(e.region); if (this.heatCounts !== null) this.heatCounts[slot] = 0; c.idleReached = (c.idleReached ?? 0) + 1; } }
        else if (this.sysPersisted !== undefined && this.sysPersisted.has(key)) { if (this.fromSystemCache(key) !== undefined) { if (this.heatCounts !== null) this.heatCounts[slot] = 0; c.idleShipped = (c.idleShipped ?? 0) + 1; } }
        else if ((this.persisted === undefined || !this.persisted.has?.(key)) && this.memory.contains(pc, 4)) { if (this.heatCounts !== null) this.heatCounts[slot] = 0; this.translate(pc); c.idleTranslated = (c.idleTranslated ?? 0) + 1; }
      } catch { /* an address that cannot be translated now: the interpreter runs it, as before */ }
      if ((n & 7) === 0 && performance.now() - t0 >= budgetMs) break;
    }
    if (this.queue?.length) { if (this.asyncCompile) this.flushAsync(); else this.flush(); }
    c.idleWarmMs = (c.idleWarmMs ?? 0) + performance.now() - t0; c.idleTurns = (c.idleTurns ?? 0) + 1;
    return n;
  }
  /** Immediately instantiates a previously compiled WebAssembly.Module from compiledModules.byPc on first execution of a cold PC (warm relaunch / cross-app reuse). */
  tryActivateCompiledByPc(key) {
    const byPc = this.compiledModules?.byPc;
    if (!byPc || byPc.size === 0 || this.shared === true) return undefined;
    const cachedRec = byPc.get(key);
    if (!cachedRec || cachedRec.envSig !== this.envSignature() || this._byPcRejected?.has(cachedRec)) return undefined;
    if ((this.liveRegions ?? 0) >= (tierTuning.maxRegions ?? 24000) * 0.75) return undefined;
    const baseN = this.baseN;
    const m0 = cachedRec.regions.find(m => m.spans[0][0] - baseN === key);
    if (!m0 || this.overlapsLive(m0.spans)) return undefined;
    if (!cachedRec.regions.every(m => this.verifyRegionMeta(m))) {
      (this._byPcRejected ??= new WeakSet()).add(cachedRec);
      return undefined;
    }
    let units = [];
    const cachedBodies = this.keepBytes ? this.compiledModules?.bodies?.get(cachedRec.mod) : null;
    try {
      units = cachedRec.regions.map((m, idx) => {
        if (m !== m0 && this.overlapsLive(m.spans)) {
          return { region: { alive: false, starts: [], pages: new Set(), fn: null, writeMask: 0 }, body: { length: 0 } };
        }
        const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: m !== m0, spanSum: m.sum };
        this.prepare(region, m.writeMask, m.spans);
        this.register(region);
        return { region, body: cachedBodies?.[idx] ?? { length: m.codeLen ?? 0 } };
      });
      this.activateWithModule(units, cachedRec.mod);
      return this.entries.get(key);
    } catch {
      for (const u of units) this.kill?.(u.region);
      for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - baseN)?.region === u.region) this.entries.delete(pc - baseN);
      (this._byPcRejected ??= new WeakSet()).add(cachedRec);
      return undefined;
    }
  }
  /** One more arrival at `pc`, not translated yet: counted toward the threshold, translated when it reaches it. */
  warm(pc, key, slot, effThreshold, weight) {
    const counts = this.heatCounts;
    if (counts !== null) {   // a fixed table of counters (macho adaptation, tierTuning.heatTable): no clearing, so a large app keeps its counts
      const prev = counts[slot];
      if (prev === 1 && this.compiledModules?.byPc?.size > 0 && this.shared !== true) {
        const hit = this.tryActivateCompiledByPc(key);
        if (hit !== undefined) { counts[slot] = 0; return hit; }
      }
      const h = prev + weight;
      if (h < effThreshold) { counts[slot] = h; if (h >= tierTuning.idleWarm) { if (this.idleWarmOn === true) this.idleNote(key, slot); else if (this.recordLaunchIdle === true && !this.recordRelocs && (tierTuning.idleWarm ?? 0) > 0) this.launchIdleNote(key, slot); } return undefined; }
      counts[slot] = 0;
      if (prev !== 1 && this.compiledModules?.byPc?.size > 0 && this.shared !== true) {
        const hit = this.tryActivateCompiledByPc(key);
        if (hit !== undefined) return hit;
      }
      return this.translate(pc);
    }
    const prev = this.heat.get(key) ?? 0;
    if (prev === 1 && this.compiledModules?.byPc?.size > 0 && this.shared !== true) {
      const hit = this.tryActivateCompiledByPc(key);
      if (hit !== undefined) { this.heat.delete(key); return hit; }
    }
    const h = prev + 1;
    if (h < effThreshold) { if (this.heat.size > 200000) { this.heat.clear(); this.counters.heatClears = (this.counters.heatClears ?? 0) + 1; } this.heat.set(key, h); return undefined; }
    this.heat.delete(key);
    return this.translate(pc);
  }
  translate(entry) {
    const started = performance.now(), compiled0 = this.counters.compileMs, mem = this.memory, cache = mem.decodeCache ??= new DecodeCache(mem);
    let blocks = [];
    try { blocks = discover(this, entry); } catch { blocks = []; }   // an instruction fetch that faults: no region (the interpreter faults there)
    const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0 };
    if (!blocks.some(block => block.start === entry)) {   // the hot address does not start with an instruction the tier translates
      region.starts.push(entry); region.pages.add(Math.floor((entry - mem.base) / PAGE)); cache.track(entry - mem.base);
      this.register(region); this.counters.failed++; return this.entries.get(entry - this.baseN);
    }
    const c = this.counters; c.regions++; c.blocks += blocks.length; c.instructions += blocks.reduce((s, b) => s + b.insns.length, 0);
    if (this.compilerPool && this.asyncCompile && !this.recordRelocs) {   // a compiler Worker makes the body and the module (flushAsync, submitToWorkers): the same bytes, off this thread
      this.prepare(region, 0, blocks.map(b => [b.start, b.insns.length]));   // the write mask comes with the body
      (this.queue ??= []).push({ region, body: null, blocks });
    } else {
      const { body: bytes, writeMask, relocs } = compileRegion(this, blocks);
      if (relocs) { region.relocs = relocs; region.blocks = blocks; region.precise = this.fpPrecise === true; }   // a run that builds the system translation cache (recordRelocs)
      this.prepare(region, writeMask, blocks.map(b => [b.start, b.insns.length]));
      c.bytes += bytes.length;
      // batching (macho adaptation): a wasm module has a fixed cost in the engine (a code page and its metadata, about 16-20 KiB each), so regions wait in a queue
      // and are compiled several to a module: when the queue is full, or when a queued region's entry is reached enough times.
      (this.queue ??= []).push({ region, body: bytes });
    }
    this.register(region);
    if (this.queue.length >= Math.max(1, tierTuning.batch ?? 1)) {
      if (this.asyncCompile) this.flushAsync();
      else this.flush();
    }
    c.compileMs = compiled0 + performance.now() - started;   // the whole translation once: a flush() inside it (activate) already added its own part
    return this.entries.get(entry - this.baseN);
  }
  /** The region's instructions tracked for invalidation (a write to them kills it, queued or compiled). */
  prepare(region, writeMask, spans) {
    const mem = this.memory, cache = mem.decodeCache ??= new DecodeCache(mem), base = mem.base;
    region.writeMask = writeMask; region.spans = spans;
    const starts = region.starts, pages = region.pages;
    for (let s = 0; s < spans.length; s++) {
      const sp = spans[s], start = sp[0], byteLen = sp[1] * 4, off = start - base;
      starts.push(start);
      const p0 = Math.floor(off / PAGE), p1 = Math.floor((off + byteLen - 1) / PAGE);
      for (let p = p0; p <= p1; p++) pages.add(p);
      cache.trackRange(off, byteLen);
    }
  }
  allocTableSlot() {
    if (this.shared === true) return this.table.grow(1);
    if (this.tableLen >= this.tableCap) {
      const add = this.tableCap === 0 ? 4096 : 2048;
      this.table.grow(add);
      this.tableCap += add;
    }
    return this.tableLen++;
  }
  installRegion(region, body, fn, group = null) {
    region.fn = fn;
    if (group !== null) { region.group = group; if (group.regions.push(region) === 1) this.moduleGroups.add(group); }   // the regions of one module (sweep drops a module whole: only then is its code freed)
    region.codeLen = body.length;
    this.liveRegions = (this.liveRegions ?? 0) + 1;
    this.liveBytes = (this.liveBytes ?? 0) + body.length;
    const maxKept = this.recordRelocs ? Infinity : tierTuning.maxKeptBytes ?? (24 * 1048576);   // a build run of the shipped system cache keeps every body (the cap left a large app's later regions out of it)
    const hasBytes = body instanceof Uint8Array;
    if (region.kept === true) region.bytes = hasBytes ? body : null;   // a body kept across a reset of the code cache (fromRetired): already counted in keptBytes
    else if (region.spec === true) {   // speculative: held under a cap of its own (as large as maxKeptBytes), counted in keptBytes when reached (reached)
      const ok = hasBytes && this.keepBytes && (this.specKeptBytes ?? 0) + body.length <= maxKept; region.bytes = ok ? body : null; region.specBytes = ok; if (ok) this.specKeptBytes = (this.specKeptBytes ?? 0) + body.length;
    }
    else if (region.sysRec && !this.recordRelocs) region.bytes = null;   // shipped system region: regionBytes() relocates lazily from sysRec at exportCache/retire time (saves ~5 MiB duplicate JS heap)
    else if (hasBytes && this.keepBytes && (this.keptBytes ?? 0) + body.length <= maxKept) { region.bytes = body; this.keptBytes = (this.keptBytes ?? 0) + body.length; }
    else region.bytes = null;   // the body is kept only for a persistent cache (exportCache), capped at maxKeptBytes
    if (this.chain) { region.tableIndex = this.allocTableSlot(); this.table.set(region.tableIndex, region.fn); }
    const starts = region.starts, baseN = this.baseN, dcSteps = this.memory.decodeCache?.steps ?? null;
    for (let i = 0; i < starts.length; i++) {
      const pc = starts[i], key = pc - baseN, e = this.entries.get(key);
      if (e?.region === region) { this.entries.set(key, { region, fn: region.fn, index: i, pc }); if (dcSteps !== null) dcSteps.delete(key); }
    }
    if (!this.keepBytes && !this.recordRelocs && !this.compiledModules && !region.sysRec) region.spans = null;
    if (this.chain && region.spec !== true) { for (let i = 0; i < starts.length; i++) { const key = starts[i] - baseN; if (this.entries.get(key)?.region === region) this.hashSet(key, region.tableIndex, i); } }   // a speculative region's: when first reached
  }
  /** A speculative region's entry (sysSpecLazy) is reached for the first time, from the interpreter or from translated code (no chain-cache entry led to it, so
   *  every way in passes entryKnown): it is used. Its body now counts toward maxKeptBytes (kept for the app's cache, exportCache, while under the cap), and its
   *  chain-cache entries are published (for the blocks still its own entries). Translated code runs the same either way: a chain-cache miss returns to run(). */
  reached(region) {
    region.spec = false; const c = this.counters; c.specReached = (c.specReached ?? 0) + 1;
    if (region.specBytes === true) {
      region.specBytes = false; if (region.bytes) this.specKeptBytes = Math.max(0, (this.specKeptBytes ?? 0) - region.bytes.length);
      const maxKept = this.recordRelocs ? Infinity : tierTuning.maxKeptBytes ?? (24 * 1048576);
      if (region.bytes && (this.keptBytes ?? 0) + region.bytes.length <= maxKept) this.keptBytes = (this.keptBytes ?? 0) + region.bytes.length; else region.bytes = null;
    }
    if (this.chain && region.alive && region.fn) { const starts = region.starts, baseN = this.baseN; for (let i = 0; i < starts.length; i++) { const key = starts[i] - baseN; if (this.entries.get(key)?.region === region) this.hashSet(key, region.tableIndex, i); } }
  }
  /** Compiles the queued regions that are still alive into one module and makes them live (entries, the chaining table and hash). */
  flush() {
    const units = (this.queue ?? []).filter(u => u.region.alive); this.queue = [];
    for (const u of units) this.materialize(u);
    if (units.length) this.activate(units);
  }
  registerImmutableSpan(start, end, sig) {
    (this.immutableRanges ??= []).push({ start, end, sig });
    (this.immutableBySig ??= new Set()).add(sig);
    this._lastImmRange = null;
  }
  dropImmutableAt(at, len) {
    const ranges = this.immutableRanges;
    if (!ranges?.length) return;
    const s0 = at + this.baseN, e0 = s0 + len;
    for (let i = ranges.length - 1; i >= 0; i--) {
      const r = ranges[i];
      if (r.start < e0 && r.end > s0) {
        this.immutableBySig?.delete(r.sig);
        ranges.splice(i, 1);
        this._lastImmRange = null;
      }
    }
  }
  findImmutableSig(spans) {
    const ranges = this.immutableRanges;
    if (!ranges?.length || !spans?.length) return null;
    const p0 = spans[0][0], e0 = p0 + spans[0][1] * 4;
    const last = this._lastImmRange;
    if (last && p0 >= last.start && e0 <= last.end) {
      let ok = true;
      for (let s = 1; s < spans.length; s++) {
        const ps = spans[s][0], es = ps + spans[s][1] * 4;
        if (ps < last.start || es > last.end) { ok = false; break; }
      }
      if (ok) return last.sig;
    }
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (p0 >= r.start && e0 <= r.end) {
        for (let s = 1; s < spans.length; s++) {
          const ps = spans[s][0], es = ps + spans[s][1] * 4;
          if (ps < r.start || es > r.end) return null;
        }
        this._lastImmRange = r;
        return r.sig;
      }
    }
    return null;
  }
  spansMatch(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
    return true;
  }
  verifyRegionMeta(m) {
    if (m.immSig && this.immutableBySig?.has(m.immSig)) return true;
    return m.sum !== null && this.spanSum(m.spans) === m.sum;
  }
  regionMetaMatchesRec(m, rec) {
    if (m.spans[0][0] !== rec.spans[0][0]) return false;
    if (m.immSig && this.immutableBySig?.has(m.immSig)) return this.spansMatch(m.spans, rec.spans);
    return m.sum !== null && m.sum === rec.sum;
  }
  envSignature() {
    return this._envSig ??= `${this.baseN}:${this.hashAt}:${this.host?.stubsBase ?? 0}:${this.host?.hostBase ?? 0}:${this.shared ? 1 : 0}:${this.fpPrecise ? 1 : 0}:${this.chain ? 1 : 0}:${this.hashWays}:${this.hashSets}`;
  }
  buildSystemRegionsMeta(group) {
    if (!this.compiledModules?.byPc || !group?.length) return null;
    const out = new Array(group.length);
    for (let i = 0; i < group.length; i++) {
      const r = group[i], sp = this.recSpans(r);
      const immSig = this.findImmutableSig(sp);
      const sum = immSig ? null : this.spanSum(sp);
      if (!immSig && !sum) return null;
      out[i] = { spans: sp, sum, immSig, writeMask: r.writeMask ?? 0, codeLen: r.code ?? 0 };
    }
    return out;
  }
  buildRegionsMeta(units) {
    if (!this.compiledModules?.byPc || !units?.length) return null;
    const out = new Array(units.length);
    for (let i = 0; i < units.length; i++) {
      const u = units[i], r = u.region;
      if (!r?.alive || !r.spans?.length) return null;
      const immSig = this.findImmutableSig(r.spans);
      const sum = immSig ? (r.spanSum ?? null) : (r.spanSum ??= this.spanSum(r.spans));
      if (!immSig && !sum) return null;
      out[i] = { spans: r.spans, sum, immSig, writeMask: r.writeMask ?? 0, codeLen: u.body?.length ?? r.codeLen ?? 0 };
    }
    return out;
  }
  putCompiledModule(mod, regionsMeta, batchKey = null, bodies = null) {
    const store = this.compiledModules;
    if (!store || !mod) return;
    if (bodies && store.bodies) store.bodies.set(mod, bodies);
    if (batchKey && store.byBatch) {
      if (store.byBatch.has(batchKey)) store.byBatch.delete(batchKey);
      store.byBatch.set(batchKey, mod);
      while (store.byBatch.size > 512) store.byBatch.delete(store.byBatch.keys().next().value);
    }
    if (regionsMeta?.length && store.byPc) {
      const envSig = this.envSignature();
      const rec = { envSig, mod, regions: regionsMeta };
      for (const m of regionsMeta) {
        const k = m.spans[0][0] - this.baseN;
        if (store.byPc.has(k)) store.byPc.delete(k);
        store.byPc.set(k, rec);
      }
      while (store.byPc.size > 24576) store.byPc.delete(store.byPc.keys().next().value);
    }
  }
  /** Releases reconstructible JS-side Wasm byte caches and trims cross-run compiled module stores on idle/background. */
  trimMemory({ aggressive = false } = {}) {
    let freedBytes = 0;
    this._tierUpQueue = null;
    this.idleQueue.length = 0;
    this.launchIdleQueue.length = 0;
    this.bailWords.clear();
    if (relocScratch.length > 65536) relocScratch = new Uint8Array(65536);
    if (!_compileBusy) { _scratchE.reset(8192); _scratchPro.reset(4096); _scratchEpi.reset(4096); }
    if (!this.recordRelocs && this.sysAll) this.sysAll = undefined;
    const seen = new Set();
    for (const e of this.entries.values()) {
      const r = e.region;
      if (!r || seen.has(r)) continue;
      seen.add(r);
      if (aggressive) {
        if (r.bytes) { freedBytes += r.bytes.length; r.bytes = null; }
        r.sysRec = null;
      } else if (r.spec === true) {
        // Speculative never-reached regions are excluded from exportCache anyway; release retained byte/sysRec buffers immediately.
        if (r.bytes) { freedBytes += r.bytes.length; r.bytes = null; if (r.specBytes) { r.specBytes = false; this.specKeptBytes = Math.max(0, (this.specKeptBytes ?? 0) - freedBytes); } }
        r.sysRec = null;
      } else if (!this.recordRelocs && r.bytes !== null && r.sysRec) {
        // Live region already keeps its relocated body bytes for exportCache; drop its reference into the raw .tcache buffer.
        r.sysRec = null;
      }
    }
    if (this.sysOrder) {
      for (let i = 0; i < this.sysOrder.length; i++) { const r = this.sysOrder[i]; if (r && r.spans !== null) r.spans = null; }
    }
    if (aggressive) {
      this.keptBytes = 0;
      this.specKeptBytes = 0;
      if (this.retired) { this.retired.clear(); this.retired = null; }
      if (this.again) { this.again.clear(); this.again = undefined; this.againOrder = undefined; }
    }
    if (this.compiledModules) {
      const batchCap = aggressive ? 96 : 192;
      const pcCap = aggressive ? 4096 : 8192;
      if (this.compiledModules.byBatch) {
        while (this.compiledModules.byBatch.size > batchCap) this.compiledModules.byBatch.delete(this.compiledModules.byBatch.keys().next().value);
      }
      if (this.compiledModules.byPc) {
        while (this.compiledModules.byPc.size > pcCap) this.compiledModules.byPc.delete(this.compiledModules.byPc.keys().next().value);
      }
    }
    return freedBytes;
  }
  activateWithModule(units, mod, batchKey = null, regionsMeta = null) {
    const started = performance.now();
    const exports = new WebAssembly.Instance(mod, this.imports).exports;
    this.counters.modules = (this.counters.modules ?? 0) + 1;
    this.counters.compiledModHits = (this.counters.compiledModHits ?? 0) + 1;
    const installedMeta = [], moduleGroup = { regions: [], seen: this.sweepEpoch, mod, count: units.length };
    for (let i = 0; i < units.length; i++) {
      const { region, body } = units[i];
      region.inFlight = false; region.inFlightGroup = null;
      if (!region.alive || region.fn) continue;
      region.fnIndex = i;
      this.installRegion(region, body, exports[`f${i}`], moduleGroup);
      if (this.onModuleCompiled) installedMeta.push({ fnIndex: i, tableIndex: region.tableIndex, starts: region.starts, writeMask: region.writeMask });
    }
    if (this.onModuleCompiled && installedMeta.length) this.onModuleCompiled(mod, installedMeta);
    this.counters.compileMs += performance.now() - started;
    if (this.compiledModules && (batchKey || regionsMeta)) this.putCompiledModule(mod, regionsMeta, batchKey);
  }
  activate(units, batchKey = null, regionsMeta = null) {
    const started = performance.now();
    const mod = new WebAssembly.Module(moduleBytesMany(null, units.map(u => u.body), this.moduleOptions()));
    const exports = new WebAssembly.Instance(mod, this.imports).exports;
    this.counters.modules = (this.counters.modules ?? 0) + 1;
    const installedMeta = [], moduleGroup = { regions: [], seen: this.sweepEpoch, mod, count: units.length };
    for (let i = 0; i < units.length; i++) {
      const { region, body } = units[i];
      region.inFlight = false; region.inFlightGroup = null;
      if (!region.alive || region.fn) continue;
      region.fnIndex = i;
      this.installRegion(region, body, exports[`f${i}`], moduleGroup);
      if (this.onModuleCompiled) installedMeta.push({ fnIndex: i, tableIndex: region.tableIndex, starts: region.starts, writeMask: region.writeMask });
    }
    if (this.onModuleCompiled && installedMeta.length) this.onModuleCompiled(mod, installedMeta);
    this.counters.compileMs += performance.now() - started;
    if (this.compiledModules) this.putCompiledModule(mod, regionsMeta ?? this.buildRegionsMeta(units), batchKey);
  }
  /** Starts compiling a batch on background prewarm Workers (with off-thread Liftoff) or V8's background thread pool. */
  startAsyncCompile(units, { isPrefetch = false, batchKey = null, regionsMeta = null, onError = null } = {}) {
    const pw = !this.shared ? (this.prewarmPool ?? (this.compilerPool?.submitBytes ? this.compilerPool : null)) : null;
    const usePrewarm = !!(pw && pw.canAcceptBytes?.());
    const hasCachedMod = !!(batchKey && this.moduleCache && (typeof this.moduleCache.has === 'function' ? this.moduleCache.has(batchKey) : true));
    const meta = this.compiledModules ? (regionsMeta ?? this.buildRegionsMeta(units)) : null;
    const group = { units, wasmBytes: hasCachedMod ? null : moduleBytesMany(null, units.map(u => u.body), this.moduleOptions()), done: false, batchKey, regionsMeta: meta };
    for (const u of units) { u.region.inFlight = true; u.region.inFlightGroup = group; }
    this.inFlightCompiles++;
    if (isPrefetch) this.prefetchInFlight++;
    this.counters.asyncCompiles = (this.counters.asyncCompiles ?? 0) + 1;
    const finishMod = mod => {
      this.inFlightCompiles--;
      if (isPrefetch) this.prefetchInFlight--;
      group.wasmBytes = null;
      if (this.compiledModules) this.putCompiledModule(mod, meta, batchKey);
      if (!group.done) this.readyModules.push({ group, mod });
      else group.units = null;
    };
    const finishErr = error => {
      this.inFlightCompiles--;
      if (isPrefetch) this.prefetchInFlight--;
      group.wasmBytes = null;
      if (!group.done) {
        group.done = true;
        for (const u of units) { u.region.inFlight = false; u.region.inFlightGroup = null; }
        group.units = null;
        onError?.(error);
      }
    };
    const dispatchPrewarmOrCompile = (bytes, putCache = !hasCachedMod) => {
      if (group.done) { this.inFlightCompiles--; if (isPrefetch) this.prefetchInFlight--; group.wasmBytes = null; group.units = null; return; }
      group.wasmBytes = bytes;
      if (batchKey && this.moduleCache && putCache) this.moduleCache.put(batchKey, bytes);
      if (usePrewarm) {
        const accepted = pw.submitBytes({ wasmBytes: bytes, count: units.length, shared: false, tierUp: false }, [], (res) => {
          if (group.done) {
            this.inFlightCompiles--;
            if (isPrefetch) this.prefetchInFlight--;
            group.wasmBytes = null;
            group.units = null;
            return;
          }
          if (res?.mod) {
            if (res.prewarmed) { const c = this.counters; c.workerPrewarmed = (c.workerPrewarmed ?? 0) + res.prewarmed; c.workerPrewarmMs = (c.workerPrewarmMs ?? 0) + (res.prewarmMs ?? 0); }
            finishMod(res.mod);
          } else if (group.wasmBytes) {
            WebAssembly.compile(group.wasmBytes).then(finishMod, finishErr);
          } else {
            finishErr(res?.error ?? new Error('prewarm compile failed'));
          }
        });
        if (accepted) return;
      }
      WebAssembly.compile(bytes).then(finishMod, finishErr);
    };
    if (hasCachedMod) {
      Promise.resolve(this.moduleCache.match(batchKey)).then(hit => {
        if (group.done) { this.inFlightCompiles--; if (isPrefetch) this.prefetchInFlight--; group.units = null; return; }
        if (hit) {
          this.counters.streamingHits = (this.counters.streamingHits ?? 0) + 1;
          WebAssembly.compileStreaming(hit).then(finishMod, () => {
            if (group.done) { this.inFlightCompiles--; if (isPrefetch) this.prefetchInFlight--; group.units = null; return; }
            const bytes = moduleBytesMany(null, units.map(u => u.body), this.moduleOptions());
            dispatchPrewarmOrCompile(bytes, true);
          });
          return;
        }
        const bytes = moduleBytesMany(null, units.map(u => u.body), this.moduleOptions());
        dispatchPrewarmOrCompile(bytes, true);
      }, () => {
        if (group.done) { this.inFlightCompiles--; if (isPrefetch) this.prefetchInFlight--; group.units = null; return; }
        dispatchPrewarmOrCompile(moduleBytesMany(null, units.map(u => u.body), this.moduleOptions()), true);
      });
      return;
    }
    dispatchPrewarmOrCompile(group.wasmBytes);
  }
  /** Offloads system-cache relocation, Wasm module assembly, compilation, and Liftoff prewarming onto a background compiler Worker. */
  startAsyncSystemCompile(sysRecs, units, { batchKey = null, stubsBase = 0, hashAt = 0, onError = null } = {}) {
    const pw = !this.shared ? (this.prewarmPool ?? (this.compilerPool?.submitSystemBatch ? this.compilerPool : null)) : null;
    if (!pw || !pw.submitSystemBatch || !pw.canAcceptBytes?.()) return false;
    let totalBytes = 0;
    for (let i = 0; i < sysRecs.length; i++) totalBytes += sysRecs[i].record.length;
    const packed = new Uint8Array(totalBytes), meta = new Array(sysRecs.length);
    for (let i = 0, off = 0; i < sysRecs.length; i++) {
      const r = sysRecs[i], recBytes = r.record;
      packed.set(recBytes, off);
      meta[i] = [off, recBytes.length, r.code, r.spans[0][0] - r.imageBase, r.imageBase];
      off += recBytes.length;
    }
    const group = { units, sysRecs, stubsBase, hashAt, wasmBytes: null, done: false, batchKey, regionsMeta: null };
    for (let i = 0; i < units.length; i++) { units[i].region.inFlight = true; units[i].region.inFlightGroup = group; }
    this.inFlightCompiles++;
    this.prefetchInFlight++;
    this.counters.asyncCompiles = (this.counters.asyncCompiles ?? 0) + 1;
    const accepted = pw.submitSystemBatch(
      { packed, meta, shared: false, config: { stubsBase, hashAt, moduleOptions: this.moduleOptions(), keepBodies: false } },
      [packed.buffer],
      (res) => {
        this.inFlightCompiles--;
        this.prefetchInFlight--;
        group.sysRecs = null;
        if (group.done) { group.units = null; return; }
        if (res?.mod) {
          if (res.prewarmed) { const c = this.counters; c.workerPrewarmed = (c.workerPrewarmed ?? 0) + res.prewarmed; c.workerPrewarmMs = (c.workerPrewarmMs ?? 0) + (res.prewarmMs ?? 0); }
          if (this.compiledModules) this.putCompiledModule(res.mod, null, batchKey, res.bodies ?? null);
          this.readyModules.push({ group, mod: res.mod, bodies: res.bodies ?? null });
        } else {
          group.done = true;
          for (let i = 0; i < units.length; i++) { units[i].region.inFlight = false; units[i].region.inFlightGroup = null; }
          group.units = null;
          onError?.(res?.error ?? new Error('system batch compile failed'));
        }
      },
    );
    if (!accepted) {
      this.inFlightCompiles--;
      this.prefetchInFlight--;
      for (let i = 0; i < units.length; i++) { units[i].region.inFlight = false; units[i].region.inFlightGroup = null; }
      return false;
    }
    return true;
  }
  flushAsync() {
    const units = (this.queue ?? []).filter(u => u.region.alive); this.queue = [];
    if (!units.length) return;
    if (units.some(u => u.body === null)) { if (this.submitToWorkers(units)) return; for (const u of units) this.materialize(u); }   // no Worker free: made here, as without a pool
    this.startAsyncCompile(units);
  }
  /** Synchronously activates an in-flight async batch if a tight loop hits it before the microtask drains. */
  activateSyncGroup(group) {
    if (!group || group.done) return;
    group.done = true;
    const started = performance.now(), units = group.units ?? [];
    if (group.worker) for (const u of units) this.materialize(u);
    else if (group.sysRecs) {
      const recs = group.sysRecs, stubsBase = group.stubsBase, hashAt = group.hashAt;
      for (let i = 0; i < units.length; i++) {
        if (!(units[i].body instanceof Uint8Array)) {
          const r = recs[i];
          units[i].body = relocateSystemBody(r.record, r.code, r.spans[0][0] - r.imageBase, r.imageBase, stubsBase, hashAt);
        }
      }
      group.sysRecs = null;
    }
    const wasmBytes = group.wasmBytes ?? (units.length ? moduleBytesMany(null, units.map(u => u.body), this.moduleOptions()) : null);
    group.wasmBytes = null; group.units = null;
    if (wasmBytes && units.some(u => u.region.alive && !u.region.fn)) {
      const mod = new WebAssembly.Module(wasmBytes);
      const exports = new WebAssembly.Instance(mod, this.imports).exports;
      this.counters.modules = (this.counters.modules ?? 0) + 1;
      const installedMeta = [], moduleGroup = { regions: [], seen: this.sweepEpoch, mod, count: units.length };
      for (let i = 0; i < units.length; i++) {
        const { region, body } = units[i];
        region.inFlight = false; region.inFlightGroup = null;
        if (!region.alive || region.fn) continue;
        region.fnIndex = i;
        this.installRegion(region, body, exports[`f${i}`], moduleGroup);
        if (this.onModuleCompiled) installedMeta.push({ fnIndex: i, tableIndex: region.tableIndex, starts: region.starts, writeMask: region.writeMask });
      }
      if (this.onModuleCompiled && installedMeta.length) this.onModuleCompiled(mod, installedMeta);
      if (this.compiledModules) this.putCompiledModule(mod, group.regionsMeta ?? this.buildRegionsMeta(units), group.batchKey);
    } else {
      for (const u of units) { u.region.inFlight = false; u.region.inFlightGroup = null; }
    }
    this.counters.compileMs += performance.now() - started;
  }
  /** Advances the slice epoch after an event-loop yield so in-flight async compiles get fresh patience across slices. */
  bumpSliceEpoch() { this.sliceEpoch = (this.sliceEpoch ?? 0) + 1; }
  /** Instantiates and installs any background-compiled Wasm modules (both V8 async and compiler Worker pool). O(1) when empty. */
  drainReady() {
    if (!this.readyModules.length) return 0;
    this.sliceEpoch = (this.sliceEpoch ?? 0) + 1;
    const started = performance.now();
    let installed = 0;
    while (this.readyModules.length) {
      const item = this.readyModules.shift(), group = item.group;
      if (group.done) { group.wasmBytes = null; group.units = null; continue; }
      group.done = true;
      const units = group.units ?? [];
      group.wasmBytes = null; group.units = null;
      if (item.failed) {   // a compiler Worker failed: the bodies are made here and compiled as without a pool
        for (const u of units) { u.region.inFlight = false; u.region.inFlightGroup = null; }
        const live = units.filter(u => u.region.alive && !u.region.fn); for (const u of live) this.materialize(u);
        if (live.length) this.startAsyncCompile(live);
        continue;
      }
      if (item.bodies) {
        if (item.writeMasks) {
          for (let i = 0; i < units.length; i++) { const u = units[i]; if (u.body === null) { u.body = item.bodies[i]; u.region.writeMask = item.writeMasks[i]; u.blocks = null; this.counters.bytes += u.body.length; } }
        } else {
          for (let i = 0; i < units.length; i++) { if (item.bodies[i]) units[i].body = item.bodies[i]; }
        }
      }
      if (!units.some(u => u.region.alive && !u.region.fn)) {
        for (let i = 0; i < units.length; i++) { units[i].region.inFlight = false; units[i].region.inFlightGroup = null; }
        continue;
      }
      const mod = item.mod ?? new WebAssembly.Module(item.wasmBytes);   // wasmBytes: a browser that cannot pass a compiled module between Workers
      if (this.compiledModules) this.putCompiledModule(mod, group.regionsMeta ?? this.buildRegionsMeta(units), group.batchKey, item.bodies ?? null);
      const exports = new WebAssembly.Instance(mod, this.imports).exports;
      this.counters.modules = (this.counters.modules ?? 0) + 1;
      this.counters.asyncInstalls = (this.counters.asyncInstalls ?? 0) + 1;
      const installedMeta = [], moduleGroup = { regions: [], seen: this.sweepEpoch, mod, count: units.length };
      for (let i = 0; i < units.length; i++) {
        const { region, body } = units[i];
        region.inFlight = false; region.inFlightGroup = null;
        if (!region.alive || region.fn) continue;
        region.fnIndex = i;
        this.installRegion(region, body, exports[`f${i}`], moduleGroup);
        if (this.onModuleCompiled) installedMeta.push({ fnIndex: i, tableIndex: region.tableIndex, starts: region.starts, writeMask: region.writeMask });
        installed++;
      }
      if (this.onModuleCompiled && installedMeta.length) this.onModuleCompiled(mod, installedMeta);
    }
    this.counters.compileMs += performance.now() - started;
    if (installed > 0 && this.bootPrefetchActive && this.asyncCompile && this.persistedOrder?.length && (this._appPrefetchCursor ?? 0) < this.persistedOrder.length && this.prefetchInFlight < 4) {
      this.prefetchCache(this._appPrefetchCursor ?? 0);
    }
    return installed;
  }
  async waitReady(maxMs = 12) {
    if (!this.asyncCompile) return;
    if (this.readyModules.length) { this.drainReady(); return; }
    if ((this.inFlightCompiles ?? 0) === 0) return;
    const end = performance.now() + maxMs;
    while (this.readyModules.length === 0 && (this.inFlightCompiles ?? 0) > 0 && performance.now() < end) {
      await new Promise(r => setTimeout(r, 1));
    }
    if (this.readyModules.length) this.drainReady();
  }
  // ---- the persistent translation cache (macho adaptation): the regions of a run, as their function bodies plus the instruction spans they were made from, stamped
  // with a checksum of those instruction words. A later run of the same program finds a region when its entry is first reached (no warm-up, no emitting), after
  // checking that the guest memory holds the same instructions at the same addresses; a mismatch (other code, another layout) is ignored. The region is compiled
  // with the records that follow it in the blob (the order the earlier run translated them in), `batch` to a module. The key the embedder files it under names
  // the engine version, the tuning, the memory base and the lab-function stubs' base, so a blob is only ever offered to a tier that compiles the same way.
  // cacheBuild (macho/launch.js, from the embedder's translationCache.build): the lab build that made the app's cache. A blob or a stored module of another
  // build is not this run's (as one of another tuning or layout): what the translated code depends on beyond the instructions and this key (the code
  // generation, the lab functions' table) may change between builds without a TIER_VERSION bump.
  cacheKey() { const { batch, syncBatch, budgetHold, wasmLibc, asyncCompile, warmThreshold, adaptiveLargeThreshold, prefetchBatches, bootPrefetchBatches, maxRegions, maxCompiledBytes, maxKeptBytes, cacheStubShare, sysReoffer, sysPrefetchBound, sysSpecLazy, keepAcrossReset, resetBackoff, sysWarm, sysLateWarm, sysLateWarmAhead, monoEnter, casp, simdShiftV, simdFma, sweepEvict, idleWarm, exitHist, ...tuning } = tierTuning; void syncBatch; void idleWarm; void exitHist; void sweepEvict; void monoEnter; void casp; void simdShiftV; void simdFma; void sysSpecLazy; void keepAcrossReset; void resetBackoff; void sysWarm; void sysLateWarm; void sysLateWarmAhead; void batch; void budgetHold; void wasmLibc; void asyncCompile; void warmThreshold; void adaptiveLargeThreshold; void prefetchBatches; void bootPrefetchBatches; void maxRegions; void maxCompiledBytes; void maxKeptBytes; void cacheStubShare; void sysReoffer; void sysPrefetchBound; return JSON.stringify({ v: TIER_VERSION, set: APP_CACHE_SET, ...(this.cacheBuild ? { build: this.cacheBuild } : {}), tuning, base: this.baseN, stubs: this.host?.stubsBase ?? 0, hashAt: this.hashAt, chain: this.chain, host: !!this.host, ...(this.shared ? { shared: 4, pairLocks: this.pairLocksAt - this.hashAt } : {}) }); }
  spanSum(spans) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    const mem = this.memory, u32 = LITTLE_ENDIAN ? mem.u32 : null, dv = mem.dv, base = this.baseN, size = mem.size;
    for (let s = 0; s < spans.length; s++) {
      const start = spans[s][0], len = spans[s][1], at0 = start - base, end = at0 + len * 4;
      if (!(at0 >= 4096 && end <= size)) return null;
      if (u32 && (at0 & 3) === 0 && end <= 0x100000000) {
        for (let idx = at0 >>> 2, endIdx = end >>> 2, at = at0; idx < endIdx; idx++, at += 4) {
          const w = (u32[idx] ^ at) >>> 0;
          a = Math.imul(a ^ w, 0x01000193) >>> 0;
          b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
        }
      } else {
        for (let at = at0; at < end; at += 4) {
          const w = dv.getUint32(at, true) ^ at;
          a = Math.imul(a ^ w, 0x01000193) >>> 0;
          b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
        }
      }
    }
    return a.toString(16) + b.toString(16);
  }
  /** Loads a blob made by exportCache (ArrayBuffer or Uint8Array) for this run. */
  // A blob this run cannot use (truncated, not JSON, another version's layout, a region record that is not one) is rejected whole: nothing of it is kept,
  // the run translates as without a cache, and cacheRejected names why (macho/launch.js reports it). Never an exception into the launch.
  importCache(blob) {
    this.persisted = undefined; this.persistedOrder = []; this.cacheRejected = null;
    const reject = why => { this.persisted = undefined; this.persistedOrder = []; this.cacheRejected = why; this.counters.cacheRejected = (this.counters.cacheRejected ?? 0) + 1; return 0; };
    try {
      const u8 = blob instanceof Uint8Array ? blob : ArrayBuffer.isView(blob) ? new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength) : blob instanceof ArrayBuffer ? new Uint8Array(blob) : null;
      if (!u8 || u8.length < 4) return reject(`not a cache blob (${u8 ? `${u8.length} bytes` : typeof blob})`);
      const parsed = parsedAppCacheMemo.get(u8);
      if (parsed && parsed.key === this.cacheKey()) {
        const order = new Array(parsed.records.length), index = new Map(), baseN = this.baseN;
        for (let i = 0; i < parsed.records.length; i++) {
          const src = parsed.records[i];
          const rec = { spans: src.spans, sum: src.sum, writeMask: src.writeMask, length: src.length, bytes: src.bytes, order: i };
          order[i] = rec;
          for (let s = 0; s < src.spans.length; s++) index.set(src.spans[s][0] - baseN, rec);
        }
        this.persisted = index; this.persistedOrder = order; this._appPrefetchCursor = 0; return order.length;
      }
      const jl = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true); if (4 + jl > u8.length) return reject(`its header (${jl} bytes) runs past the blob (${u8.length} bytes)`);
      let head; try { head = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + jl))); } catch (e) { return reject(`its header is not JSON (${e.message})`); }
      if (!head || typeof head !== 'object') return reject('its header is not an object');
      if (head.key !== this.cacheKey()) {   // another engine version or tuning: never read as this one's. A blob of another tier version is named (rejected); another tuning or layout is simply not this run's cache
        let v = null; try { v = JSON.parse(head.key)?.v ?? null; } catch { v = null; }
        if (v !== TIER_VERSION) return reject(`it was made by translation tier ${typeof v === 'string' ? v : 'of an unknown version'}, and this engine is ${TIER_VERSION}`);
        return 0;
      }
      if (!Array.isArray(head.regions)) return reject('its header has no region list');
      const int = v => Number.isInteger(v) && v >= 0;
      let at = 4 + jl; const order = [], index = new Map(), memoRecs = [];
      for (const [i, r] of head.regions.entries()) {
        if (!r || typeof r !== 'object' || !int(r.length) || typeof r.sum !== 'string' || !Number.isInteger(r.writeMask) || !Array.isArray(r.spans) || !r.spans.length
          || !r.spans.every(sp => Array.isArray(sp) && sp.length === 2 && int(sp[0]) && int(sp[1]) && sp[1] > 0)) return reject(`region ${i} of ${head.regions.length} is not a region record`);
        if (at + r.length > u8.length) return reject(`region ${i} of ${head.regions.length} runs past the blob`);
        const bytes = u8.subarray(at, at + r.length); at += r.length;
        const rec = { spans: r.spans, sum: r.sum, writeMask: r.writeMask, length: r.length, bytes, order: order.length }; order.push(rec);
        memoRecs.push({ spans: r.spans, sum: r.sum, writeMask: r.writeMask, length: r.length, bytes });
        for (const [start] of r.spans) index.set(start - this.baseN, rec);
      }
      parsedAppCacheMemo.set(u8, { key: head.key, records: memoRecs });
      this.persisted = index; this.persistedOrder = order; this._appPrefetchCursor = 0; return order.length;
    } catch (error) { return reject(`it could not be read (${error.message})`); }
  }
  /** The blob of every live region (compiled now or loaded): [u32 JSON length][JSON { key, regions: [{ spans, sum, writeMask, length }] }][the function bodies]. */
  exportCache() {
    this.drainReady();
    const seen = new Set(), regions = [], parts = [], allLive = [];
    const maxKept = this.recordRelocs ? Infinity : tierTuning.maxKeptBytes ?? (48 * 1048576);
    let totalBytes = 0;
    for (const e of this.entries.values()) {
      const r = e.region; if (!r.alive || !r.fn || seen.has(r)) continue; seen.add(r);
      if (r.spec === true) { this.counters.exportSkippedSpec = (this.counters.exportSkippedSpec ?? 0) + 1; continue; }
      const bytes = this.regionBytes(r); if (!bytes) continue;
      const sum = this.spanSum(r.spans); if (!sum) continue;
      totalBytes += bytes.length;
      allLive.push({ spans: r.spans, sum, writeMask: r.writeMask, length: bytes.length, bytes, isSys: !!r.sysRec });
    }
    // Preserve exact boot execution order (crucial for prefetchCache batching and compiledModHits across runs);
    // only drop shipped system regions ahead of app regions when totalBytes actually exceeds maxKept.
    let live;
    if (totalBytes <= maxKept) {
      live = allLive;
    } else {
      let appBytes = 0;
      for (const r of allLive) if (!r.isSys) appBytes += r.length;
      let sysBudget = Math.max(0, maxKept - appBytes), appBudget = maxKept;
      live = [];
      for (const r of allLive) {
        if (!r.isSys) {
          if (r.length <= appBudget) { appBudget -= r.length; live.push(r); }
        } else if (r.length <= sysBudget) {
          sysBudget -= r.length; live.push(r);
        }
      }
    }
    // keepAcrossReset: the bodies kept across resets of the code cache first (the run's first regions, its launch path), then the live ones not among them
    const kept = new Set();
    for (const [k, rec] of this.retired ?? []) if (this.spanSum(rec.spans) === rec.sum) { kept.add(k); regions.push({ spans: rec.spans, sum: rec.sum, writeMask: rec.writeMask, length: rec.bytes.length }); parts.push(rec.bytes); }
    for (const r of live) if (!kept.has(r.spans[0][0] - this.baseN)) { regions.push({ spans: r.spans, sum: r.sum, writeMask: r.writeMask, length: r.length }); parts.push(r.bytes); }
    const key = this.cacheKey(), head = new TextEncoder().encode(JSON.stringify({ key, regions })), total = 4 + head.length + parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(total);
    new DataView(out.buffer).setUint32(0, head.length, true); out.set(head, 4);
    const memoRecs = new Array(regions.length);
    let at = 4 + head.length;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i], r = regions[i];
      out.set(p, at);
      memoRecs[i] = { spans: r.spans, sum: r.sum, writeMask: r.writeMask, length: r.length, bytes: out.subarray(at, at + p.length) };
      at += p.length;
    }
    parsedAppCacheMemo.set(out, { key, records: memoRecs });
    return out;
  }
  /** Does a cached region record overlap this run's regions: is one of its blocks already an entry? A block that is only a linker stub (tierTuning.stubInline: the
   *  three instructions of a call's stub, taken into every region that calls it) does not count when tierTuning.cacheStubShare is on: nearly every region
   *  shares one, so counting them refused most of the cache (measured: 1865 of 9164 app records and 8596 shipped ones refused on a warm run, each one
   *  translated again). Sharing a stub block is what fresh translation does too (register: the newest region's entry wins). */
  overlapsLive(spans) {
    const mem = this.memory, share = tierTuning.cacheStubShare !== false && tierTuning.stubInline;
    if (!share) { for (const [start] of spans) if (this.entries.has(start - this.baseN)) return true; return false; }
    for (const [start, len] of spans) {
      if (!this.entries.has(start - this.baseN) && (spans.length === 1 || !(len === 3 && isStub(mem, start)))) return false;
    }
    return true;
  }
  fromCache(key) {
    const rec = this.persisted.get(key); if (!rec) return undefined;
    const started = performance.now(), take = r => { for (const [start] of r.spans) if (this.persisted?.get(start - this.baseN) === r) this.persisted.delete(start - this.baseN); this.persistedOrder[r.order] = null; };
    const cachedRec = this.compiledModules?.byPc?.get(rec.spans[0][0] - this.baseN);
    if (cachedRec && cachedRec.envSig === this.envSignature() && !this.overlapsLive(rec.spans)) {
      const m0 = cachedRec.regions.find(m => this.regionMetaMatchesRec(m, rec));
      if (m0 && cachedRec.regions.every(m => this.verifyRegionMeta(m))) {
        let units = [], hits = 0;
        const cachedBodies = this.keepBytes ? this.compiledModules?.bodies?.get(cachedRec.mod) : null;
        try {
          units = cachedRec.regions.map((m, idx) => {
            const pr = this.persisted.get(m.spans[0][0] - this.baseN);
            const matched = pr && this.regionMetaMatchesRec(m, pr) ? pr : (m === m0 ? rec : null);
            if (matched) take(matched);
            if (m !== m0 && this.overlapsLive(m.spans)) {
              return { region: { alive: false, starts: [], pages: new Set(), fn: null, writeMask: 0 }, body: { length: 0 } };
            }
            if (matched) hits++;
            const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: !matched, spanSum: matched?.sum ?? m.sum };
            this.prepare(region, m.writeMask, m.spans);
            this.register(region);
            return { region, body: matched ? matched.bytes : (cachedBodies?.[idx] ?? { length: m.codeLen ?? 0 }) };
          });
          this.activateWithModule(units, cachedRec.mod);
          const c = this.counters; c.cacheHits = (c.cacheHits ?? 0) + (hits || cachedRec.regions.length); c.cacheMs = (c.cacheMs ?? 0) + performance.now() - started;
          if (this.asyncCompile) this.prefetchCache(rec.order + 1);
          return this.entries.get(key);
        } catch {
          for (const u of units) this.kill?.(u.region);
          for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN);
        }
      }
    }
    take(rec);
    if (this.spanSum(rec.spans) !== rec.sum) { this.counters.cacheMisses = (this.counters.cacheMisses ?? 0) + 1; return undefined; }
    const group = [rec], batch = Math.max(1, tierTuning.batch ?? 1);
    let lastOrder = rec.order;
    for (let i = rec.order + 1; i < this.persistedOrder.length && group.length < batch; i++) {
      const r = this.persistedOrder[i]; if (!r) continue; take(r); lastOrder = i;
      if (this.spanSum(r.spans) === r.sum && !this.overlapsLive(r.spans)) group.push(r); else this.counters.cacheMisses = (this.counters.cacheMisses ?? 0) + 1;
    }
    let units = [];
    const wantBatchKey = !!(this.moduleCache || (this.compiledModules?.byBatch?.size > 0));
    const batchKey = wantBatchKey ? this.appBatchKey(group) : null;
    const regionsMeta = this.compiledModules ? group.map(r => ({ spans: r.spans, sum: r.sum, immSig: this.findImmutableSig(r.spans), writeMask: r.writeMask, codeLen: r.length })) : null;
    try {
      units = group.map(r => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spanSum: r.sum }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: r.bytes }; });
      const cachedMod = batchKey ? this.compiledModules?.byBatch?.get(batchKey) : null;
      if (cachedMod) this.activateWithModule(units, cachedMod, batchKey);
      else this.activate(units, batchKey, regionsMeta);
    }
    catch (error) {   // a stored body this engine cannot compile: the rest of the cache goes too, and these regions are translated again when hot
      for (const u of units) this.kill?.(u.region);
      for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN);
      this.persisted = undefined; this.persistedOrder = []; this.cacheRejected = `a stored region could not be used (${error.message})`; this.counters.cacheRejected = (this.counters.cacheRejected ?? 0) + 1;
      return undefined;
    }
    const c = this.counters; c.cacheHits = (c.cacheHits ?? 0) + group.length; c.cacheMs = (c.cacheMs ?? 0) + performance.now() - started;
    if (this.asyncCompile) this.prefetchCache(lastOrder + 1);
    return this.entries.get(key);
  }
  /** Instantiates every persisted region whose compiled WebAssembly.Module is already cached in compiledModules.byPc (not capped by async prefetchInFlight). */
  activateCachedAppModules() {
    const byPc = this.compiledModules?.byPc;
    if (!byPc || byPc.size === 0 || !this.persistedOrder?.length || this.shared === true) return 0;
    const c = this.counters, baseN = this.baseN, envSig = this.envSignature();
    const cap = (tierTuning.maxRegions ?? 24000) * 0.75;
    const take = r => { for (const [start] of r.spans) if (this.persisted?.get(start - baseN) === r) this.persisted.delete(start - baseN); this.persistedOrder[r.order] = null; };
    let activated = 0;
    for (let i = 0; i < this.persistedOrder.length; i++) {
      if ((this.liveRegions ?? 0) >= cap) break;
      const r0 = this.persistedOrder[i];
      if (!r0) continue;
      if (this.overlapsLive(r0.spans)) { take(r0); c.cacheMisses = (c.cacheMisses ?? 0) + 1; continue; }
      const cachedRec = byPc.get(r0.spans[0][0] - baseN);
      if (!cachedRec || cachedRec.envSig !== envSig || this._byPcRejected?.has(cachedRec)) continue;
      if (!cachedRec.regions.some(m => this.regionMetaMatchesRec(m, r0))) continue;
      if (!cachedRec.regions.every(m => this.verifyRegionMeta(m))) { (this._byPcRejected ??= new WeakSet()).add(cachedRec); continue; }
      let units = [], hits = 0;
      const cachedBodies = this.keepBytes ? this.compiledModules?.bodies?.get(cachedRec.mod) : null;
      try {
        units = cachedRec.regions.map((m, idx) => {
          const pr = this.persisted.get(m.spans[0][0] - baseN);
          const matched = pr && this.regionMetaMatchesRec(m, pr) ? pr : (this.regionMetaMatchesRec(m, r0) ? r0 : null);
          if (matched) take(matched);
          if (this.overlapsLive(m.spans)) {
            return { region: { alive: false, starts: [], pages: new Set(), fn: null, writeMask: 0 }, body: { length: 0 } };
          }
          if (matched) hits++;
          const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: !matched, spanSum: matched?.sum ?? m.sum };
          this.prepare(region, m.writeMask, m.spans);
          this.register(region);
          return { region, body: matched ? matched.bytes : (cachedBodies?.[idx] ?? { length: m.codeLen ?? 0 }) };
        });
        this.activateWithModule(units, cachedRec.mod);
        c.cacheHits = (c.cacheHits ?? 0) + (hits || cachedRec.regions.length);
        c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
        activated++;
      } catch {
        for (const u of units) this.kill(u.region);
        for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - baseN)?.region === u.region) this.entries.delete(pc - baseN);
        (this._byPcRejected ??= new WeakSet()).add(cachedRec);
      }
    }
    return activated;
  }
  prefetchCache(startOrder) {
    const maxPrefetch = Math.max(4, tierTuning.prefetchBatches ?? 4);
    if (!this.asyncCompile || !this.persistedOrder || this.prefetchInFlight >= maxPrefetch) return;
    const batch = Math.max(1, tierTuning.batch ?? 1), c = this.counters;
    const ck = (this.compiledModules || this.moduleCache) ? this.cacheKey() : null;
    const take = r => { for (const [start] of r.spans) if (this.persisted?.get(start - this.baseN) === r) this.persisted.delete(start - this.baseN); this.persistedOrder[r.order] = null; };
    let i = startOrder;
    while (this.prefetchInFlight < maxPrefetch && i < this.persistedOrder.length) {
      while (i < this.persistedOrder.length && !this.persistedOrder[i]) i++;
      if (i >= this.persistedOrder.length) break;
      const r0 = this.persistedOrder[i];
      if (this.overlapsLive(r0.spans)) {
        take(r0);
        c.cacheMisses = (c.cacheMisses ?? 0) + 1;
        i++;
        continue;
      }
      const cachedRec = this.compiledModules?.byPc?.get(r0.spans[0][0] - this.baseN);
      if (cachedRec && cachedRec.envSig === this.envSignature() && (this.liveRegions ?? 0) < (tierTuning.maxRegions ?? 24000) * 0.75
        && cachedRec.regions.some(m => this.regionMetaMatchesRec(m, r0))
        && cachedRec.regions.every(m => this.verifyRegionMeta(m))) {
        let units = [], hits = 0;
        const cachedBodies = this.keepBytes ? this.compiledModules?.bodies?.get(cachedRec.mod) : null;
        try {
          units = cachedRec.regions.map((m, idx) => {
            const pr = this.persisted.get(m.spans[0][0] - this.baseN);
            const matched = pr && this.regionMetaMatchesRec(m, pr) ? pr : (this.regionMetaMatchesRec(m, r0) ? r0 : null);
            if (matched) take(matched);
            if (this.overlapsLive(m.spans)) {
              return { region: { alive: false, starts: [], pages: new Set(), fn: null, writeMask: 0 }, body: { length: 0 } };
            }
            if (matched) hits++;
            const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: !matched, spanSum: matched?.sum ?? m.sum };
            this.prepare(region, m.writeMask, m.spans);
            this.register(region);
            return { region, body: matched ? matched.bytes : (cachedBodies?.[idx] ?? { length: m.codeLen ?? 0 }) };
          });
          this.activateWithModule(units, cachedRec.mod);
          c.cacheHits = (c.cacheHits ?? 0) + (hits || cachedRec.regions.length);
          c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
          i++;
          continue;
        } catch {
          for (const u of units) this.kill(u.region);
          for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN);
        }
      }
      take(r0);
      if (this.spanSum(r0.spans) !== r0.sum || this.overlapsLive(r0.spans)) {
        c.cacheMisses = (c.cacheMisses ?? 0) + 1;
        i++;
        continue;
      }
      const group = [r0];
      i++;
      while (i < this.persistedOrder.length && group.length < batch) {
        const r = this.persistedOrder[i++]; if (!r) continue; take(r);
        if (this.spanSum(r.spans) === r.sum && !this.overlapsLive(r.spans)) group.push(r);
        else c.cacheMisses = (c.cacheMisses ?? 0) + 1;
      }
      if (!group.length) break;
      let units = [];
      try {
        units = group.map(r => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spanSum: r.sum }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: r.bytes }; });
        c.cacheHits = (c.cacheHits ?? 0) + group.length;
        c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
        const batchKey = ck !== null && (this.moduleCache || (this.compiledModules?.byBatch?.size > 0)) ? this.appBatchKey(group) : null;
        const cachedMod = batchKey ? this.compiledModules?.byBatch?.get(batchKey) : null;
        if (cachedMod) {
          this.activateWithModule(units, cachedMod, batchKey);
          continue;
        }
        const regionsMeta = this.compiledModules ? group.map(r => ({ spans: r.spans, sum: r.sum, immSig: this.findImmutableSig(r.spans), writeMask: r.writeMask, codeLen: r.length })) : null;
        this.startAsyncCompile(units, {
          isPrefetch: true,
          batchKey,
          regionsMeta,
          onError: () => { for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); } },
        });
      } catch {
        for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); }
        break;
      }
    }
    if (i > (this._appPrefetchCursor ?? 0)) this._appPrefetchCursor = i;
  }
  // ---- the system translation cache (macho adaptation; PERFORMANCE-STUDY.md 4.4; off by default: launch's systemTranslationCache): regions of the system
  // libraries, built when the site is built by running the lab's own apps (tools/build-system-tcache.mjs) and shipped beside each image. Position-independent:
  // a region is filed under its image's LC_UUID and its instructions' offsets from the image's base; every constant that depends on the load address or on
  // this process's layout is a relocation (RELOC) written again at import (relocateBody); the rest of what the code depends on (tier version, tuning, the memory
  // base, the lab functions' base, chaining, the chain cache's shape) is the key, which must be this tier's. Each region's instructions are checked against
  // the mapped bytes (a checksum of words and offsets, sysSum) when its entry is first reached: a region of another build is never used. Before a region is
  // written out, its relocation is checked by compiling it again at another address and another layout and comparing the bytes with the relocated ones
  // (exportSystemCache): a region whose code depends on something the relocations do not name is left out, by reason.
  fnv(str) { return fnv36(str); }
  /** The content-addressed key of an app batch (appBatchKey): this tier's cache key and module options, then the regions' addresses, checksums and bodies. */
  appBatchKey(group) { return appBatchKey(`${this.cacheKey()}|${JSON.stringify(this.moduleOptions())}`, group); }
  systemKey() { return systemKeyOf({ baseN: this.baseN, hostBase: this.host?.hostBase ?? 0, host: !!this.host, chain: this.chain, hashWays: this.hashWays, hashSets: this.hashSets, shared: this.shared, pairLocksDelta: this.shared ? this.pairLocksAt - this.hashAt : 0 }); }
  /** A position-independent checksum of the instructions of `spans` (absolute) as offsets from `imageBase` (null when one is not mapped). */
  sysSum(spans, imageBase) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    const mem = this.memory, u32 = LITTLE_ENDIAN ? mem.u32 : null, dv = mem.dv, base = this.baseN, size = mem.size, delta = base - imageBase;
    for (let s = 0; s < spans.length; s++) {
      const start = spans[s][0], len = spans[s][1], at0 = start - base, end = at0 + len * 4;
      if (!(at0 >= 4096 && end <= size)) return null;
      if (u32 && (at0 & 3) === 0 && end <= 0x100000000) {
        for (let idx = at0 >>> 2, endIdx = end >>> 2, off = at0 + delta; idx < endIdx; idx++, off += 4) {
          const w = (u32[idx] ^ off) >>> 0;
          a = Math.imul(a ^ w, 0x01000193) >>> 0;
          b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
        }
      } else {
        for (let at = at0; at < end; at += 4) {
          const w = dv.getUint32(at, true) ^ (at + delta);
          a = Math.imul(a ^ w, 0x01000193) >>> 0;
          b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
        }
      }
    }
    return a.toString(16) + b.toString(16);
  }
  /**
   * The regions of this run that lie in the system images `images` ([{ uuid, path, base, textStart, textEnd }], absolute addresses), per image: Map uuid ->
   * { path, blob, regions, excluded: { reason: count } }. Only with recordRelocs set before the regions were made (a build run). Every region is checked: relocated to
   * two other load addresses and layouts, its bytes must equal what compileRegion makes there.
   */
  exportSystemCache(images) {
    const out = new Map(), key = this.systemKey(), seen = new Set();
    const per = img => { let o = out.get(img.uuid); if (!o) out.set(img.uuid, o = { path: img.path, image: img, regions: [], bodies: [], excluded: {} }); return o; };
    const exclude = (o, why) => { o.excluded[why] = (o.excluded[why] ?? 0) + 1; };
    const shiftEnd = (end, d) => ({ ...end, ...(end.target !== undefined ? { target: end.target + d } : {}), ...(end.pc !== undefined ? { pc: end.pc + d } : {}) });
    for (const e of this.entries.values()) {
      const r = e.region; if (seen.has(r)) continue; seen.add(r);
      if (!r.alive || !r.fn || !r.spans?.length) continue;
      const img = images.find(i => r.spans.every(([start, len]) => start >= i.textStart && start + 4 * len <= i.textEnd)); if (!img) continue;
      const o = per(img);
      if (!r.relocs || !r.blocks) { exclude(o, 'made without relocations (not a build run, or loaded from a cache)'); continue; }
      if (!r.bytes) { exclude(o, 'its body was not kept'); continue; }
      if (r.precise) { exclude(o, 'made in the precise floating-point mode'); continue; }
      if (img.base % 4096 !== 0) { exclude(o, 'the image is not page aligned'); continue; }
      const sum = this.sysSum(r.spans, img.base); if (!sum) { exclude(o, 'an instruction is not mapped'); continue; }
      let ok = true;
      try {
        const same = relocateBody(r.bytes, r.relocs, (kind, v) => v);
        if (same.length !== r.bytes.length || same.some((b, i) => b !== r.bytes[i])) ok = false;
        for (const [d, ds, dh] of [[0x40000, 0x20000, 0x10000], [-0x10000 * 3, 0x400000, 0x30000]]) {
          if (!ok) break;
          const stubs = this.host?.stubsBase ? this.host.stubsBase + ds : 0;
          const other = { base: this.base, baseN: this.baseN, fpPrecise: false, chain: this.chain, hashWays: this.hashWays, hashSets: this.hashSets, hashAt: this.hashAt + dh, host: this.host ? { hostBase: this.host.hostBase, stubsBase: stubs } : null,
            ...(this.shared ? { shared: true, pairLocksAt: this.pairLocksAt + dh } : {}) };   // shared memory: its atomics and pair locks (the locks' place is relative to the chain cache's, RELOC.HASH_AT, and in the key)
          const blocks = r.blocks.map(b => ({ start: b.start + d, insns: b.insns.map(i => ({ pc: i.pc + d, word: i.word })), end: shiftEnd(b.end, d) }));
          const fresh = compileRegion(other, blocks);
          const moved = relocateBody(r.bytes, r.relocs, (kind, v) => kind === RELOC.I64 || kind === RELOC.F64 ? v + d : kind === RELOC.STUBS ? stubs : other.hashAt);
          if (fresh.writeMask !== r.writeMask || fresh.body.length !== moved.length || fresh.body.some((b, i) => b !== moved[i])) ok = false;
        }
      } catch { ok = false; }
      if (!ok) { exclude(o, 'its code depends on something the relocations do not name (the relocation check failed)'); continue; }
      const origin = r.spans[0][0] - img.base, table = encodeRelocs(r.relocs.map(([pos, kind, v]) => [pos, kind, kind === RELOC.I64 || kind === RELOC.F64 ? v - img.base : 0]), origin), record = new Uint8Array(r.bytes.length + table.length);
      record.set(r.bytes); record.set(table, r.bytes.length);   // the body, then its relocation table (encodeRelocs)
      o.regions.push({ spans: r.spans.map(([start, len]) => [start - img.base, len]), sum, writeMask: r.writeMask, length: record.length, code: r.bytes.length }); o.bodies.push(record);
    }
    for (const [uuid, o] of out) o.blob = writeTierBlob({ format: 'lab-system-tcache-1', key, uuid, path: o.path, regions: o.regions }, o.bodies);
    return out;
  }
  /**
   * Offers the shipped cache of the system images mapped in this process: `images` [{ uuid, path, base, textStart, textEnd, blob }] (blob null: nothing shipped).
   * Returns { images, regions, rejected: [{ path, reason }] }; nothing is compiled here (a region is compiled when its entry is first reached).
   * `late`: a part offered after the launch (the interaction part): its regions run translated only once hot (tierTuning.sysLateWarm, entryKnown).
   */
  importSystemCache(images, { late = false } = {}) {
    const report = { images: 0, regions: 0, rejected: [] }, key = this.systemKey(), int = v => Number.isInteger(v);
    if (this.fpPrecise === true) { for (const i of images) if (i.blob) report.rejected.push({ path: i.path, reason: 'the precise floating-point mode is armed' }); return report; }
    const index = this.sysPersisted ?? new Map(), order = this.sysOrder ?? [], all = this.sysAll ?? [], perImage = [];
    for (const img of images) {
      if (!img.blob) continue;
      const reject = reason => { report.rejected.push({ path: img.path, reason }); };
      const read = readTierBlob(img.blob); if (read.error) { reject(read.error); continue; }
      const { head, bodies } = read;
      if (head.format !== 'lab-system-tcache-1') { reject(`not a system translation cache (${typeof head.format === 'string' ? head.format : 'no format'})`); continue; }
      if (head.key !== key) { let k = null; try { k = JSON.parse(head.key); } catch { k = null; } const v = k?.v ?? null, sh = k?.shared !== undefined;
        reject(v !== TIER_VERSION ? `made by translation tier ${typeof v === 'string' ? v : 'of an unknown version'}, and this engine is ${TIER_VERSION}` : sh !== this.shared ? `made for a memory ${sh ? '' : 'not '}shared with parallel guest Workers, and this run's memory is ${this.shared ? '' : 'not '}shared (the shared-memory code has its own atomics and pair locks: the other variant, <path>${this.shared ? '.shared' : ''}.tcache, is the one for this run)` : 'made for another tier configuration (tuning, memory base, lab functions or chaining)'); continue; }
      if (head.uuid !== img.uuid) { reject(`made for another build of the image (LC_UUID ${head.uuid}, mapped ${img.uuid})`); continue; }
      if (img.base % 4096 !== 0) { reject('the image is not page aligned'); continue; }
      const recs = []; let bad = null, totalSpans = 0;
      const ib = img.base, tStart = img.textStart, tEnd = img.textEnd;
      for (const [i, r] of head.regions.entries()) {
        if (!r || typeof r.sum !== 'string' || !int(r.writeMask) || !Array.isArray(r.spans) || !r.spans.length
          || !int(r.code) || r.code < 0 || r.code > r.length) { bad = `region ${i} of ${head.regions.length} is not a region record`; break; }
        let spanOk = true, inText = true;
        for (let s = 0; s < r.spans.length; s++) {
          const sp = r.spans[s];
          if (!Array.isArray(sp) || sp.length !== 2 || !int(sp[0]) || sp[0] < 0 || !int(sp[1]) || sp[1] <= 0) { spanOk = false; break; }
          const start = ib + sp[0];
          if (start < tStart || start + 4 * sp[1] > tEnd) { inText = false; break; }
        }
        if (!spanOk) { bad = `region ${i} of ${head.regions.length} is not a region record`; break; }
        if (!inText) { bad = `region ${i} lies outside the image's text`; break; }
        totalSpans += r.spans.length;
      }
      if (bad) { reject(bad); continue; }
      // Pack all relative spans of this image into one flat Uint32Array (eliminates ~85k nested JS Array allocations in V8 old_space).
      const spanData = new Uint32Array(totalSpans * 2);
      for (let i = 0, so = 0; i < head.regions.length; i++) {
        const r = head.regions[i], spans = r.spans, slen = spans.length;
        const spanOff = so;
        for (let s = 0; s < slen; s++) { spanData[so++] = spans[s][0]; spanData[so++] = spans[s][1]; }
        recs.push({ spanData, spanOff, spanLen: slen, spans: null, sum: r.sum, writeMask: r.writeMask, record: bodies[i], code: r.code, imageBase: ib, imgRecs: recs, imgIdx: i, order: 0, late });
      }
      perImage.push(recs);
      report.images++; report.regions += recs.length;
    }
    // Interleave in proportional hot-first chunks across mapped system images (largest hot libraries first) so boot prefetch prewarms the hottest code of all libraries in parallel.
    perImage.sort((a, b) => b.length - a.length);
    const cursors = new Int32Array(perImage.length), baseN = this.baseN;
    const chunks = perImage.map(recs => Math.max(8, Math.min(24, Math.ceil(recs.length / 40))));
    for (let active = perImage.length; active > 0; ) {
      active = 0;
      for (let m = 0; m < perImage.length; m++) {
        const recs = perImage[m], c = cursors[m];
        if (c >= recs.length) continue;
        const end = Math.min(recs.length, c + chunks[m]);
        for (let i = c; i < end; i++) {
          const rec = recs[i];
          rec.order = order.length; order.push(rec); all.push(rec);
          const sd = rec.spanData, ib = rec.imageBase;
          for (let p = rec.spanOff, pe = p + rec.spanLen * 2; p < pe; p += 2) { const k = ib + sd[p] - baseN; if (!index.has(k)) index.set(k, rec); }
        }
        cursors[m] = end;
        if (end < recs.length) active++;
      }
    }
    if (order.length) { this.sysPersisted = index; this.sysOrder = order; this.sysAll = all; this._sysPrefetchCursor = 0; }   // sysAll: every record, offered again after a code-cache reset (resetCodeCache)
    return report;
  }
  recSpans(r) {
    if (r.spans === null) {
      const ib = r.imageBase;
      if (r.spanData) {
        const sd = r.spanData, len = r.spanLen, out = new Array(len);
        for (let i = 0, p = r.spanOff; i < len; i++, p += 2) out[i] = [ib + sd[p], sd[p + 1]];
        r.spans = out;
      } else {
        const rel = r.relSpans, out = new Array(rel.length);
        for (let i = 0; i < rel.length; i++) out[i] = [ib + rel[i][0], rel[i][1]];
        r.spans = out;
      }
    }
    return r.spans;
  }
  /** Computes and memoizes the batchKey for an aligned canonical system chunk [baseIdx, min(len, baseIdx + B)). */
  chunkBatchKey(imgRecs, baseIdx, B, hashAt, stubsBase, lazy) {
    const ci = (baseIdx / B) | 0;
    const env = `${B}:${hashAt}:${stubsBase}:${lazy ? 1 : 0}`;
    let cache = imgRecs._chunkKeys;
    if (!cache || cache.env !== env) { cache = { env, arr: new Array(Math.ceil(imgRecs.length / B)) }; imgRecs._chunkKeys = cache; }
    let key = cache.arr[ci];
    if (key !== undefined) return key;
    const endIdx = Math.min(imgRecs.length, baseIdx + B);
    const group = new Array(endIdx - baseIdx);
    for (let i = baseIdx, j = 0; i < endIdx; i++, j++) group[j] = imgRecs[i];
    key = computeSystemBatchKey(this._sysKey ??= this.systemKey(), hashAt, stubsBase, lazy, group);
    cache.arr[ci] = key;
    return key;
  }
  /** Immediately instantiates an aligned canonical batch from `compiledModules.byBatch` (skipping any individual slots already live or taken). */
  activateCachedSystemChunk(imgRecs, baseIdx, B) {
    if (!this.compiledModules?.byBatch || !this.sysOrder) return false;
    const endIdx = Math.min(imgRecs.length, baseIdx + B);
    if (endIdx <= baseIdx) return false;
    const len = endIdx - baseIdx;
    const group = new Array(len);
    const skip = new Uint8Array(len);
    let untaken = 0;
    for (let i = baseIdx, j = 0; i < endIdx; i++, j++) {
      const r = imgRecs[i];
      if (!r) return false;
      group[j] = r;
      if (this.sysOrder[r.order] !== r) skip[j] = 2;
      else untaken++;
    }
    if (untaken === 0) return false;
    const stubsBase = this.host?.stubsBase ?? 0, hashAt = this.hashAt, lazy = tierTuning.sysSpecLazy !== false;
    const batchKey = this.chunkBatchKey(imgRecs, baseIdx, B, hashAt, stubsBase, lazy);
    const cachedMod = this.compiledModules.byBatch.get(batchKey);
    if (!cachedMod) return false;
    const c = this.counters, baseN = this.baseN;
    const vSet = this.compiledModules.verifiedBatches;
    const imgSig = vSet ? this.findImmutableSig(this.recSpans(group[0])) : null;
    const vKey = imgSig ? `${batchKey}|${imgSig}` : null;
    const alreadyVerified = vKey !== null && vSet.has(vKey);
    let liveCount = 0, allVerified = true;
    for (let i = 0; i < len; i++) {
      const r = group[i], sp = this.recSpans(r);
      if (skip[i] === 0 && this.overlapsLive(sp)) skip[i] = 1;
      if (alreadyVerified) {
        if (skip[i] === 0 && this.findImmutableSig(sp) !== imgSig) {
          if (this.sysSum(sp, r.imageBase) !== r.sum) { c.sysCacheMisses = (c.sysCacheMisses ?? 0) + 1; return false; }
        }
      } else {
        if (this.sysSum(sp, r.imageBase) !== r.sum) { c.sysCacheMisses = (c.sysCacheMisses ?? 0) + 1; return false; }
      }
      if (skip[i] === 0) liveCount++;
      else if (alreadyVerified) allVerified = false;
    }
    if (vKey !== null && !alreadyVerified && allVerified) {
      if (vSet.size > 4096) vSet.clear();
      vSet.add(vKey);
    }
    for (let i = 0; i < len; i++) {
      if (skip[i] === 2) continue;
      const r = group[i], ib = r.imageBase;
      if (r.spanData) {
        for (let p = r.spanOff, pe = p + r.spanLen * 2; p < pe; p += 2) { const k = ib + r.spanData[p] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); }
      } else {
        const rel = r.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); }
      }
      this.sysOrder[r.order] = null;
    }
    if (liveCount === 0) {
      for (let i = 0; i < len; i++) if (skip[i] === 1) c.sysCacheOverlaps = (c.sysCacheOverlaps ?? 0) + 1;
      return false;
    }
    const units = new Array(len);
    for (let j = 0; j < len; j++) {
      if (skip[j] !== 0) {
        if (skip[j] === 1) c.sysCacheOverlaps = (c.sysCacheOverlaps ?? 0) + 1;
        units[j] = { region: { alive: false, starts: [], pages: new Set(), fn: null, writeMask: 0 }, body: { length: 0 } };
        continue;
      }
      const r = group[j];
      const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy, late: r.late === true, sysRec: r };
      this.prepare(region, r.writeMask, r.spans);
      this.register(region);
      units[j] = { region, body: { length: r.code } };
    }
    c.sysCacheHits = (c.sysCacheHits ?? 0) + liveCount;
    c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
    const modMeta = this.compiledModules?.byModMeta?.get(cachedMod);
    const needMeta = !(modMeta && modMeta.envSig === this.envSignature());
    const meta = needMeta ? this.buildSystemRegionsMeta(group) : null;
    this.activateWithModule(units, cachedMod, needMeta ? batchKey : null, meta);
    if (needMeta && meta && this.compiledModules) (this.compiledModules.byModMeta ??= new WeakMap()).set(cachedMod, { envSig: this.envSignature() });
    return true;
  }
  /** Activates every pre-compiled canonical batch for a single freshly imported system image (0ms compile, instant TurboFan). */
  activateCachedSystemImage(startOrder, count) {
    if (!this.compiledModules?.byBatch || !this.sysOrder || !(count > 0) || this.shared === true) return 0;
    const first = this.sysOrder[startOrder], imgRecs = first?.imgRecs;
    if (!imgRecs?.length) return 0;
    const scale = 2 ** (this.capDoublings ?? 0), maxR = (tierTuning.maxRegions ?? 0) * scale, maxB = (tierTuning.maxCompiledBytes ?? 0) * scale;
    const B = Math.max(1, tierTuning.batch ?? 64);
    let hits = 0;
    for (let baseIdx = 0; baseIdx < imgRecs.length; baseIdx += B) {
      if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) break;
      if (this.activateCachedSystemChunk(imgRecs, baseIdx, B)) hits++;
    }
    return hits;
  }
  /** Activates every pre-compiled canonical batch across all remaining imported system images. */
  activateCachedSystemImages() {
    if (!this.compiledModules?.byBatch || !this.sysOrder || this.shared === true) return 0;
    const seen = new Set();
    const scale = 2 ** (this.capDoublings ?? 0), maxR = (tierTuning.maxRegions ?? 0) * scale, maxB = (tierTuning.maxCompiledBytes ?? 0) * scale;
    const B = Math.max(1, tierTuning.batch ?? 64);
    let hits = 0;
    for (let i = 0; i < this.sysOrder.length; i++) {
      const r = this.sysOrder[i];
      if (!r || !r.imgRecs || seen.has(r.imgRecs)) continue;
      seen.add(r.imgRecs);
      const imgRecs = r.imgRecs;
      for (let baseIdx = 0; baseIdx < imgRecs.length; baseIdx += B) {
        if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) return hits;
        if (this.activateCachedSystemChunk(imgRecs, baseIdx, B)) hits++;
      }
    }
    return hits;
  }
  fromSystemCache(key, slot = -1, weight = 1) {
    const rec = this.sysPersisted.get(key); if (!rec) return undefined;
    // a later part's record (the interaction part): interpreted until hot, then compiled alone (the records after it are compiled ahead, in the background)
    const late = rec.late === true && (tierTuning.sysLateWarm ?? 0) > 0;
    if (late && slot >= 0 && !this.lateHot(slot, weight, tierTuning.sysLateWarm ?? 0, key)) return null;
    // On large UI system images (>=512 imported regions), skip compiling one-shot boot/initializer functions on their first executions (count visits +1, not weighted instructions).
    const largeSys = (this.sysOrder?.length ?? 0) >= 512;
    const sysNeed = !late && largeSys ? (tierTuning.sysWarm ?? 0) : 0;
    if (sysNeed > 1 && slot >= 0 && this.heatCounts !== null) {
      const h = this.heatCounts[slot] + 1;
      if (h < sysNeed) { this.heatCounts[slot] = h; return null; }
      this.heatCounts[slot] = 0;
    }
    const started = performance.now(), baseN = this.baseN;
    if (!late && rec.imgRecs && this.compiledModules?.byBatch) {
      const B = Math.max(1, tierTuning.batch ?? 64);
      if (this.activateCachedSystemChunk(rec.imgRecs, Math.floor(rec.imgIdx / B) * B, B)) {
        const hit = this.entries.get(key);
        if (hit?.region?.spec === true) this.reached(hit.region);
        this.counters.sysCacheMs = (this.counters.sysCacheMs ?? 0) + performance.now() - started;
        return hit;
      }
    }
    const take = r => {
      const ib = r.imageBase;
      if (r.spanData) {
        for (let p = r.spanOff, pe = p + r.spanLen * 2; p < pe; p += 2) { const k = ib + r.spanData[p] - baseN; if (this.sysPersisted.get(k) === r) this.sysPersisted.delete(k); }
      } else {
        const rel = r.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (this.sysPersisted.get(k) === r) this.sysPersisted.delete(k); }
      }
      this.sysOrder[r.order] = null;
    };
    take(rec);
    // a record is used when none of its blocks is an entry already (a region of this run, or an overlapping shipped one) and its instructions are the mapped
    // ones (sysCacheMisses counts the records refused by the checksum: another build of the image, or code changed in memory)
    const c = this.counters, valid = r => { const sp = this.recSpans(r); if (this.overlapsLive(sp)) { c.sysCacheOverlaps = (c.sysCacheOverlaps ?? 0) + 1; return false; } if (this.sysSum(sp, r.imageBase) !== r.sum) { c.sysCacheMisses = (c.sysCacheMisses ?? 0) + 1; return false; } return true; };
    if (!valid(rec)) return undefined;
    // In async mode on large UI images, batch genuinely hot reached shipped regions (including late interaction-part regions) cleanly into this.queue instead of compiling 80+ one-region sync Wasm modules.
    if (this.asyncCompile && largeSys) {
      try {
        const stubsBase = this.host?.stubsBase ?? 0, hashAt = this.hashAt;
        const body = relocateSystemBody(rec.record, rec.code, rec.spans[0][0] - rec.imageBase, rec.imageBase, stubsBase, hashAt);
        const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: false, late: rec.late === true, sysRec: rec };
        this.prepare(region, rec.writeMask, rec.spans);
        this.register(region);
        (this.queue ??= []).push({ region, body });
        c.sysCacheHits = (c.sysCacheHits ?? 0) + 1;
        c.sysCacheMs = (c.sysCacheMs ?? 0) + performance.now() - started;
        if (this.queue.length >= Math.max(1, tierTuning.batch ?? 64)) this.flushAsync();
        return this.entries.get(key);
      } catch (error) {
        this.sysPersisted = undefined; this.sysOrder = []; this.sysAll = undefined; this.sysCacheRejected = `a shipped region could not be used (${error.message})`; c.sysCacheRejected = (c.sysCacheRejected ?? 0) + 1;
        return undefined;
      }
    }
    const group = [rec], batch = late ? 1 : (this.asyncCompile ? Math.max(1, tierTuning.syncBatch ?? 2) : Math.max(1, tierTuning.batch ?? 64));
    const imgRecs = rec.imgRecs;
    let lastImgIdx = rec.imgIdx;
    if (batch > 1) {
      if (this.asyncCompile && imgRecs) {
        for (let i = rec.imgIdx + 1; i < imgRecs.length && group.length < batch; i++) {
          const r = imgRecs[i]; if (!r || this.sysOrder[r.order] !== r) continue; take(r); lastImgIdx = i;
          if (valid(r)) group.push(r);
        }
      } else {
        for (let i = rec.order + 1; i < this.sysOrder.length && group.length < batch; i++) {
          const r = this.sysOrder[i]; if (!r) continue; take(r);
          if (valid(r)) group.push(r);
        }
      }
    }
    let units = [];
    try {
      const stubsBase = this.host?.stubsBase ?? 0, hashAt = this.hashAt;
      const lazy = tierTuning.sysSpecLazy !== false;   // the records after the one reached are compiled ahead of need: speculative until reached
      const batchKey = this.compiledModules || this.moduleCache ? computeSystemBatchKey(this._sysKey ??= this.systemKey(), hashAt, stubsBase, lazy, group) : null;
      const cachedMod = batchKey ? this.compiledModules?.byBatch?.get(batchKey) : null;
      const bodies = cachedMod ? null : group.map(r => relocateSystemBody(r.record, r.code, r.spans[0][0] - r.imageBase, r.imageBase, stubsBase, hashAt));
      units = group.map((r, i) => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy && i > 0, late: r.late === true, sysRec: r }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: bodies ? bodies[i] : { length: r.code } }; });
      if (cachedMod) this.activateWithModule(units, cachedMod, batchKey, this.buildRegionsMeta(units));
      else this.activate(units, batchKey);
    } catch (error) {   // a stored body this engine cannot compile or relocate: the whole system cache goes, and these regions are translated again when hot
      for (const u of units) this.kill(u.region);
      for (const u of units) for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN);
      this.sysPersisted = undefined; this.sysOrder = []; this.sysAll = undefined; this.sysCacheRejected = `a shipped region could not be used (${error.message})`; c.sysCacheRejected = (c.sysCacheRejected ?? 0) + 1;
      return undefined;
    }
    c.sysCacheHits = (c.sysCacheHits ?? 0) + group.length; c.sysCacheMs = (c.sysCacheMs ?? 0) + performance.now() - started;
    if (this.asyncCompile && !late) {
      const B = Math.max(1, tierTuning.batch ?? 64);
      if (imgRecs && lastImgIdx + 1 < imgRecs.length) this.prefetchImageSystemCache(imgRecs, Math.ceil((lastImgIdx + 1) / B) * B, 2, B);
      else if (this.sysOrder?.length) this.prefetchSystemCache(rec.order + 1, 1);
    }
    return this.entries.get(key);
  }
  prefetchImageSystemCache(imgRecs, startIdx, maxBatches = 1, batchSize = Math.max(1, tierTuning.batch ?? 64)) {
    const maxPrefetch = Math.max(0, (this.bootPrefetchActive ? tierTuning.bootPrefetchBatches : null) ?? tierTuning.prefetchBatches ?? 4);
    if (!this.asyncCompile || !this.sysOrder || this.prefetchInFlight >= maxPrefetch) return;
    const scale = 2 ** (this.capDoublings ?? 0), maxR = (tierTuning.maxRegions ?? 0) * scale, maxB = (tierTuning.maxCompiledBytes ?? 0) * scale;
    if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) { this.counters.sysPrefetchHeld = (this.counters.sysPrefetchHeld ?? 0) + 1; return; }
    const c = this.counters, baseN = this.baseN, stubsBase = this.host?.stubsBase ?? 0, hashAt = this.hashAt;
    const take = r => { const ib = r.imageBase; if (r.spanData) { for (let p = r.spanOff, pe = p + r.spanLen * 2; p < pe; p += 2) { const k = ib + r.spanData[p] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); } } else { const rel = r.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); } } this.sysOrder[r.order] = null; };
    const valid = r => { const sp = this.recSpans(r); if (this.overlapsLive(sp)) { c.sysCacheOverlaps = (c.sysCacheOverlaps ?? 0) + 1; return false; } if (this.sysSum(sp, r.imageBase) !== r.sum) { c.sysCacheMisses = (c.sysCacheMisses ?? 0) + 1; return false; } return true; };
    let i = startIdx, dispatched = 0, queued = 0;
    while (this.prefetchInFlight < maxPrefetch && dispatched < maxBatches && i < imgRecs.length) {
      if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) + queued >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) { c.sysPrefetchHeld = (c.sysPrefetchHeld ?? 0) + 1; break; }
      const limit = tierTuning.sysPrefetchBound !== false && maxR > 0 ? Math.min(batchSize, Math.max(1, Math.floor(maxR / 2) - ((this.liveRegions ?? 0) + queued))) : batchSize;
      const chunkEnd = Math.min(imgRecs.length, Math.floor(i / batchSize) * batchSize + batchSize);
      const lazy = tierTuning.sysSpecLazy !== false;
      // Skip aligned chunks that are ALREADY pre-compiled in compiledModules.byBatch: leave them in sysPersisted so fromSystemCache activates them lazily in ~0.1ms ONLY if reached.
      if (i % batchSize === 0 && limit >= chunkEnd - i && this.compiledModules?.byBatch) {
        let intact = true;
        for (let p = i; p < chunkEnd; p++) {
          const r = imgRecs[p];
          if (!r || this.sysOrder[r.order] !== r) { intact = false; break; }
        }
        if (intact && chunkEnd > i && this.compiledModules.byBatch.has(this.chunkBatchKey(imgRecs, i, batchSize, hashAt, stubsBase, lazy))) {
          i = chunkEnd; continue;
        }
      }
      const group = [];
      if (i % batchSize === 0 && limit >= chunkEnd - i) {
        for (; i < chunkEnd; i++) {
          const r = imgRecs[i]; if (!r || this.sysOrder[r.order] !== r) continue; take(r);
          if (valid(r)) group.push(r);
        }
      } else {
        while (i < imgRecs.length && group.length < limit) {
          const r = imgRecs[i++]; if (!r || this.sysOrder[r.order] !== r) continue; take(r);
          if (valid(r)) group.push(r);
        }
      }
      if (!group.length) continue;
      dispatched++; queued += group.length;
      let units = [];
      try {
        const batchKey = this.compiledModules || this.moduleCache ? computeSystemBatchKey(this._sysKey ??= this.systemKey(), hashAt, stubsBase, lazy, group) : null;
        const cachedMod = batchKey ? this.compiledModules?.byBatch?.get(batchKey) : null;
        if (cachedMod) {
          units = group.map((r) => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy, late: r.late === true, sysRec: r }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: { length: r.code } }; });
          c.sysCacheHits = (c.sysCacheHits ?? 0) + group.length;
          c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
          this.activateWithModule(units, cachedMod, batchKey, this.buildRegionsMeta(units));
          continue;
        }
        const onErr = () => { for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); } };
        units = group.map(r => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy, late: r.late === true, sysRec: r }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: { length: r.code } }; });
        c.sysCacheHits = (c.sysCacheHits ?? 0) + group.length;
        c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
        if (!this.startAsyncSystemCompile(group, units, { batchKey, stubsBase, hashAt, onError: onErr })) {
          for (let j = 0; j < group.length; j++) { const r = group[j]; units[j].body = relocateSystemBody(r.record, r.code, r.spans[0][0] - r.imageBase, r.imageBase, stubsBase, hashAt); }
          this.startAsyncCompile(units, { isPrefetch: true, batchKey, onError: onErr });
        }
      } catch {
        for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); }
        break;
      }
    }
  }
  prefetchSystemCache(startOrder, maxBatches = null) {
    const maxPrefetch = Math.max(0, (this.bootPrefetchActive ? tierTuning.bootPrefetchBatches : null) ?? tierTuning.prefetchBatches ?? 4);
    if (!this.asyncCompile || !this.sysOrder || this.prefetchInFlight >= maxPrefetch) return;
    // compiled ahead only while the live code is under half the code cache's caps (maybeCompact): ahead of need, the shipped regions alone filled a large
    // app's cache and reset it (every translation of the run dropped); past that, a shipped region is compiled when its entry is first reached
    const scale = 2 ** (this.capDoublings ?? 0), maxR = (tierTuning.maxRegions ?? 0) * scale, maxB = (tierTuning.maxCompiledBytes ?? 0) * scale;   // the caps as resetBackoff left them
    if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) { this.counters.sysPrefetchHeld = (this.counters.sysPrefetchHeld ?? 0) + 1; return; }
    const batch = Math.max(1, tierTuning.batch ?? 1), c = this.counters, baseN = this.baseN;
    const take = r => { const ib = r.imageBase; if (r.spanData) { for (let p = r.spanOff, pe = p + r.spanLen * 2; p < pe; p += 2) { const k = ib + r.spanData[p] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); } } else { const rel = r.relSpans; for (let s = 0; s < rel.length; s++) { const k = ib + rel[s][0] - baseN; if (this.sysPersisted?.get(k) === r) this.sysPersisted.delete(k); } } this.sysOrder[r.order] = null; };
    const valid = r => { const sp = this.recSpans(r); if (this.overlapsLive(sp)) { c.sysCacheOverlaps = (c.sysCacheOverlaps ?? 0) + 1; return false; } if (this.sysSum(sp, r.imageBase) !== r.sum) { c.sysCacheMisses = (c.sysCacheMisses ?? 0) + 1; return false; } return true; };
    const stubsBase = this.host?.stubsBase ?? 0, hashAt = this.hashAt;
    let i = startOrder, dispatched = 0, queued = 0;
    while (this.prefetchInFlight < maxPrefetch && (maxBatches === null || dispatched < maxBatches) && i < this.sysOrder.length) {
      if (tierTuning.sysPrefetchBound !== false && ((maxR > 0 && (this.liveRegions ?? 0) + queued >= maxR / 2) || (maxB > 0 && (this.liveBytes ?? 0) >= maxB / 2))) { c.sysPrefetchHeld = (c.sysPrefetchHeld ?? 0) + 1; break; }
      const limit = tierTuning.sysPrefetchBound !== false && maxR > 0 ? Math.min(batch, Math.max(1, Math.floor(maxR / 2) - ((this.liveRegions ?? 0) + queued))) : batch;
      const group = [];
      const B = Math.max(1, tierTuning.batch ?? 64), lazy = tierTuning.sysSpecLazy !== false;
      while (i < this.sysOrder.length && group.length < limit) {
        const r = this.sysOrder[i++]; if (!r) continue;
        // If this non-late record belongs to an aligned canonical chunk ALREADY pre-compiled in compiledModules.byBatch, leave it for lazy on-reach activation (O(1) memoized chunk key check).
        if (!r.late && r.imgRecs && this.compiledModules?.byBatch) {
          const b0 = Math.floor(r.imgIdx / B) * B;
          if (this.compiledModules.byBatch.has(this.chunkBatchKey(r.imgRecs, b0, B, hashAt, stubsBase, lazy))) continue;
        }
        take(r);
        if (valid(r)) group.push(r);
      }
      if (!group.length) break;
      dispatched++; queued += group.length;
      let units = [];
      try {
        const batchKey = this.compiledModules || this.moduleCache ? computeSystemBatchKey(this._sysKey ??= this.systemKey(), hashAt, stubsBase, lazy, group) : null;
        const cachedMod = batchKey ? this.compiledModules?.byBatch?.get(batchKey) : null;
        if (cachedMod) {
          units = group.map((r) => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy, late: r.late === true, sysRec: r }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: { length: r.code } }; });
          c.sysCacheHits = (c.sysCacheHits ?? 0) + group.length;
          c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
          this.activateWithModule(units, cachedMod, batchKey, this.buildRegionsMeta(units));
          continue;
        }
        const onErr = () => { for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); } };
        units = group.map(r => { const region = { alive: true, starts: [], pages: new Set(), fn: null, writeMask: 0, spec: lazy, late: r.late === true, sysRec: r }; this.prepare(region, r.writeMask, r.spans); this.register(region); return { region, body: { length: r.code } }; });
        c.sysCacheHits = (c.sysCacheHits ?? 0) + group.length;
        c.prefetchBatches = (c.prefetchBatches ?? 0) + 1;
        if (!this.startAsyncSystemCompile(group, units, { batchKey, stubsBase, hashAt, onError: onErr })) {
          for (let j = 0; j < group.length; j++) { const r = group[j]; units[j].body = relocateSystemBody(r.record, r.code, r.spans[0][0] - r.imageBase, r.imageBase, stubsBase, hashAt); }
          this.startAsyncCompile(units, { isPrefetch: true, batchKey, onError: onErr });
        }
      } catch {
        for (const u of units) { this.kill(u.region); for (const pc of u.region.starts) if (this.entries.get(pc - this.baseN)?.region === u.region) this.entries.delete(pc - this.baseN); }
        break;
      }
    }
    if (i > (this._sysPrefetchCursor ?? 0)) this._sysPrefetchCursor = i;
  }
  /** The region's entries (queued: fn null and `pending`, run by the interpreter until it is compiled; failed: fn null) and its pages. */
  register(region) {
    const pending = region.bytes === undefined && region.spans !== undefined && region.fn === null;
    const starts = region.starts, baseN = this.baseN, known = this.known, entries = this.entries, mask = HEAT_ENTRIES - 1;
    for (let index = 0; index < starts.length; index++) {
      const pc = starts[index], key = pc - baseN;
      known[(key >>> 2) & mask] = 1;
      const prev = entries.get(key);
      if (prev && prev.region !== region && prev.region.alive && (prev.fn !== null || prev.pending)) {
        if (region.spec === true && prev.region.spec !== true) continue;
        if (prev.region.spec !== true && prev.region.starts.length < starts.length) continue;
      }
      entries.set(key, pending ? { region, fn: null, index, pc, pending: true, hits: 0 } : { region, fn: region.fn, index, pc });
    }
    for (const page of region.pages) { let set = this.pages.get(page); if (!set) this.pages.set(page, set = new Set()); set.add(region); }
  }

  /**
   * Runs translated code from cpu.pc while it can: returns the number of instructions executed (0 when there is no translation there yet). cpu.pc, the registers,
   * flags, TPIDR_EL0, the exclusive monitor and cpu.steps are the interpreter's again when it returns. `left`: the instructions the caller's budget still allows.
   */
  enter(cpu, stopAt, left) {   // small, so that the interpreter's loop (cpu.js run) gets it inlined: about half of the calls return 0 here (code not translated, not hot yet)
    const pc = cpu.pc, key = pc - this.baseN, slot = (key >>> 2) & (HEAT_ENTRIES - 1);
    if (this.known[slot] === 0 && this.readyModules.length === 0 && this.heatCounts !== null) {
      const prev = this.heatCounts[slot];
      if (prev > 1 && prev + 1 < this.fastWarmLimit && key >= 4096 && key + 4 <= this.memory.size) { this.heatCounts[slot] = prev + 1; return 0; }
    }
    const e = this.entryAt(cpu, pc);
    if (e === undefined || e.fn === null || pc === stopAt || left <= 0 || (cpu.steps & 0xfffff) === 0xfffff || cpu.steps < cpu.tierHold) return 0;
    return this.run(cpu, e, stopAt, left);
  }
  /** enter's run of translated code from entry `e` at cpu.pc. */
  run(cpu, e, stopAt, left) {
    const S = cpu.tierSlot, i32 = this.i32, f64 = this.f64, enterTable = this.enterTable, counters = this.counters;
    const cntAt = (S + SCNT) >> 2, allow0At = (S + SALLOW0) >> 2, reasonAt = (S + SREASON) >> 2, dirtyAt = (S + SDIRTY) >> 2, nextAt = (S + SNEXT) >> 3;
    const bound = cpu.x.buffer === this.big.buffer && cpu.x.byteOffset === S + SX;
    const budgetHold = tierTuning.budgetHold, resume = tierTuning.resume, exitHeat = tierTuning.exitHeat ?? 1;
    const baseN = this.baseN, known = this.known, entries = this.entries, readyModules = this.readyModules, heatMask = HEAT_ENTRIES - 1;
    const heatCounts = this.heatCounts, mem = this.memory, idleOff = !(tierTuning.idleWarm > 0);
    const byPcOn = this.shared !== true && (this.compiledModules?.byPc?.size > 0);
    const baseT = (this.explicitThreshold || this.threshold !== 64) ? this.threshold : (tierTuning.warmThreshold ?? this.threshold);
    const adaptLarge = !this.explicitThreshold && !this.recordRelocs && tierTuning.adaptiveLargeThreshold !== false && baseT === 64;
    let total = 0, mask = 0;
    this.syncIn(cpu, S, bound); counters.entries++; this.activeCalls = (this.activeCalls ?? 0) + 1;
    try {
      for (;;) {
        if (cpu.inputFlag !== undefined && (cpu.nested ?? 0) === 0 && Atomics.load(cpu.inputFlag, 1) !== 0) break;
        let allowed = left - total; const hb = 0xfffff - (cpu.steps & 0xfffff); if (hb < allowed) allowed = hb; if (allowed > 0x3fffffff) allowed = 0x3fffffff;   // never past the instruction where the heartbeat falls
        if (allowed <= 0) break;
        const reg = e.region;
        if (this.sweepEpoch !== 0 && reg.seen !== this.sweepEpoch) this.markSeen(reg);   // tierTuning.sweepEvict: this region ran since the sweep was armed
        i32[cntAt] = 0; i32[allow0At] = allowed; f64[nextAt] = cpu.pc;
        const ti = reg.tableIndex;
        const npc = enterTable !== null && ti !== undefined ? enterTable(S, e.index, allowed, ti) : e.fn(S, e.index, allowed);
        const n = i32[cntAt];
        total += n; cpu.steps += n; if (!bound) mask |= reg.writeMask; cpu.pc = npc;
        const reason = i32[reasonAt];
        if (reason !== 0) {
          if (reason === 2 && budgetHold) { cpu.tierHold = cpu.steps + allowed - n; counters.budgetStops = (counters.budgetStops ?? 0) + 1; break; }   // budgetEdges: what is left of the allowance is less than the code there can run without a check: the interpreter runs it
          const r = allowed - n, be = budgetHold ? entries.get(npc - baseN) : undefined, span = be?.region?.spans?.[be.index];
          if (span !== undefined && span[0] === npc && r < span[1]) { cpu.tierHold = cpu.steps + r; counters.budgetStops = (counters.budgetStops ?? 0) + 1; break; }
          counters.exitBail = (counters.exitBail ?? 0) + 1; this.noteBail(npc); if (resume) cpu.tierResume = npc; break;   // the interpreter runs that instruction, then enters again after it (cpu.js run)
        }
        if (npc === stopAt) { counters.exitStop = (counters.exitStop ?? 0) + 1; break; }
        if (npc >= 0x7f0000000000) { counters.exitHost = (counters.exitHost ?? 0) + 1; break; }
        const key = npc - baseN, slot = (key >>> 2) & heatMask;
        let nextE;
        if (readyModules.length === 0) {
          if (known[slot] !== 0) {
            const hit = entries.get(key);
            if (hit !== undefined && hit.region.spec !== true && hit.pending !== true) {
              nextE = hit;
              // Self-repair chain-table conflict evictions: Wasm returned with reason=0 to an already-live region, so re-inserting it avoids repeated js-to-wasm bounces.
              if (this.chain && this.sweepEpoch === 0 && hit.fn !== null && hit.region.tableIndex !== undefined) this.hashSet(key, hit.region.tableIndex, hit.index);
            } else {
              nextE = this.entryAt(cpu, npc, exitHeat);
            }
          } else {
            if (heatCounts !== null && idleOff && key >= 4096 && key + 4 <= mem.size) {
              const prev = heatCounts[slot], h = prev + exitHeat;
              const effThreshold = adaptLarge && mem.size >= 80 * 1048576 ? 96 : baseT;
              if (h < effThreshold && (prev !== 1 || !byPcOn)) {
                heatCounts[slot] = h;
                counters.exitCold = (counters.exitCold ?? 0) + 1;
                if (tierTuning.exitHist === true) { const hist = this.exitHist ??= new Map(); hist.set(npc, (hist.get(npc) ?? 0) + 1); }
                break;
              }
            }
            nextE = this.entryAt(cpu, npc, exitHeat);
          }
        } else {
          nextE = this.entryAt(cpu, npc, exitHeat);
        }
        e = nextE;
        if (e === undefined || e.fn === null) { if (e === undefined) { counters.exitCold = (counters.exitCold ?? 0) + 1; if (tierTuning.exitHist === true) { const h = this.exitHist ??= new Map(); h.set(npc, (h.get(npc) ?? 0) + 1); } } else counters.exitQueued = (counters.exitQueued ?? 0) + 1; break; }   // why translated code returned to the interpreter (the run's report): a lab function not on the fast path, code not translated (not hot yet, refused), a region whose compile is in flight
      }
    } finally { this.activeCalls--; this.syncOut(cpu, S, bound ? 0 : (mask | i32[dirtyAt]), bound); }
    counters.executed += total;
    return total;
  }
  syncIn(cpu, S, bound = false) {
    const i32 = this.i32, w = S >> 2;
    if (bound && !this.shared && !this.fpPrecise && tierTuning.leanExit === true) {
      i32[w + (SN >> 2)] = cpu.n ? 1 : 0; i32[w + (SZ >> 2)] = cpu.z ? 1 : 0; i32[w + (SC >> 2)] = cpu.c ? 1 : 0; i32[w + (SVF >> 2)] = cpu.v ? 1 : 0; i32[w + (SFK >> 2)] = 0;
      const tpro = cpu.tpidrro ?? cpu.tpidr;
      if (cpu._tierTpSlot !== S || cpu._tierTpSynced !== cpu.tpidr || cpu._tierTpRoSynced !== tpro) {
        const big = this.big, b = S >> 3;
        big[b + (STPIDR >> 3)] = cpu.tpidr; big[b + (STPIDRRO >> 3)] = tpro;
        cpu.tierTpLo = i32[w + (STPIDR >> 2)]; cpu.tierTpHi = i32[w + (STPIDR >> 2) + 1];
        cpu._tierTpSlot = S; cpu._tierTpSynced = cpu.tpidr; cpu._tierTpRoSynced = tpro;
      }
      if (cpu.exclusive === null || cpu.exclusive === undefined) { if (i32[w + (SEXCLV >> 2)] !== 0) i32[w + (SEXCLV >> 2)] = 0; }
      else { i32[w + (SEXCLV >> 2)] = 1; this.big[(S >> 3) + (SEXCL >> 3)] = BigInt(cpu.exclusive); }
      if (!cpu._tierLastClear) { i32[w + (SLAST >> 2)] = -1; i32[w + (SLAST >> 2) + 1] = -1; cpu._tierLastClear = true; }
      return;
    }
    if (!bound) {
      const big = this.big, x = cpu.x;
      if (x.buffer !== big.buffer || x.byteOffset !== S + SX) { const b = S >> 3; for (let i = 0; i < 32; i++) big[b + i] = x[i]; }
    }
    i32[w + (SN >> 2)] = cpu.n ? 1 : 0; i32[w + (SZ >> 2)] = cpu.z ? 1 : 0; i32[w + (SC >> 2)] = cpu.c ? 1 : 0; i32[w + (SVF >> 2)] = cpu.v ? 1 : 0; i32[w + (SFK >> 2)] = 0;
    const tpro = cpu.tpidrro ?? cpu.tpidr;
    if (cpu._tierTpSlot !== S || cpu._tierTpSynced !== cpu.tpidr || cpu._tierTpRoSynced !== tpro) {
      const big = this.big, b = S >> 3;
      big[b + (STPIDR >> 3)] = cpu.tpidr; big[b + (STPIDRRO >> 3)] = tpro;
      cpu.tierTpLo = i32[w + (STPIDR >> 2)]; cpu.tierTpHi = i32[w + (STPIDR >> 2) + 1];
      cpu._tierTpSlot = S; cpu._tierTpSynced = cpu.tpidr; cpu._tierTpRoSynced = tpro;
    }
    if (this.shared || cpu.exclusive === null || cpu.exclusive === undefined) { if (i32[w + (SEXCLV >> 2)] !== 0) i32[w + (SEXCLV >> 2)] = 0; } else { i32[w + (SEXCLV >> 2)] = 1; this.big[(S >> 3) + (SEXCL >> 3)] = BigInt(cpu.exclusive); }
    if (!cpu._tierLastClear) { i32[w + (SLAST >> 2)] = -1; i32[w + (SLAST >> 2) + 1] = -1; cpu._tierLastClear = true; }
    if (tierTuning.leanExit !== true) i32[w + (SDIRTY >> 2)] = 0;
    if (this.fpPrecise === true) { i32[w + (SFPCRX >> 2)] = (cpu.fpcr & 0x3c00000n) !== 0n ? 1 : 0; i32[w + (SFPFLAGS >> 2)] = 0; }
  }
  syncOut(cpu, S, mask, bound = false) {
    const i32 = this.i32, w = S >> 2;
    if (!bound) {
      const big = this.big, x = cpu.x;
      if (x.buffer !== big.buffer || x.byteOffset !== S + SX) {
        const b = S >> 3;
        if (tierTuning.leanExit === true) for (let i = 0; i < 32; i++) x[i] = big[b + i];
        else for (let m = mask | 0; m !== 0; ) { const lsb = m & -m, i = 31 - Math.clz32(lsb); x[i] = big[b + i]; m ^= lsb; }
      }
    }
    const kind = i32[w + (SFK >> 2)];
    if (kind !== 0) { const a = w + (SFA >> 2), q = w + (SFB >> 2), f = lazyNzcvWords(kind, i32[a] >>> 0, i32[a + 1] >>> 0, i32[q] >>> 0, i32[q + 1] >>> 0); cpu.n = (f & 8) !== 0; cpu.z = (f & 4) !== 0; cpu.c = (f & 2) !== 0; cpu.v = (f & 1) !== 0; }
    else { cpu.n = i32[w + (SN >> 2)] !== 0; cpu.z = i32[w + (SZ >> 2)] !== 0; cpu.c = i32[w + (SC >> 2)] !== 0; cpu.v = i32[w + (SVF >> 2)] !== 0; }
    if (i32[w + (STPIDR >> 2)] !== cpu.tierTpLo || i32[w + (STPIDR >> 2) + 1] !== cpu.tierTpHi) {
      cpu.tpidr = this.big[(S >> 3) + (STPIDR >> 3)];
      cpu.tierTpLo = i32[w + (STPIDR >> 2)]; cpu.tierTpHi = i32[w + (STPIDR >> 2) + 1];
      cpu._tierTpSynced = cpu.tpidr;
    }
    const exclV = i32[w + (SEXCLV >> 2)];
    if (exclV !== 0) {
      const big = this.big, b = S >> 3;
      cpu.exclusive = Number(big[b + (SEXCL >> 3)]);
      cpu.exclusiveValue = this.shared ? big[b + (SEXCLVAL >> 3)] : null;
      cpu.exclusiveValue2 = this.shared ? big[b + (SEXCLVAL2 >> 3)] : null;
    } else if (cpu.exclusive !== null) {
      cpu.exclusive = null; cpu.exclusiveValue = null;
    }
    if (i32[w + (SLAST >> 2)] !== -1) { cpu.lastIndirect = Number(this.big[(S >> 3) + (SLAST >> 3)]); i32[w + (SLAST >> 2)] = -1; i32[w + (SLAST >> 2) + 1] = -1; }
    if (this.fpPrecise === true) { const flags = i32[w + (SFPFLAGS >> 2)]; if (flags) { cpu.fpsr |= BigInt(flags); i32[w + (SFPFLAGS >> 2)] = 0; } }
  }
}
