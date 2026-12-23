// Parallel guest-thread Worker (requires crossOriginIsolated + SharedArrayBuffer).
// Executes translated ARM64 Wasm regions + pure-Wasm libSystem fast paths (malloc/free/memcpy/locks/mutexes)
// for background guest threads (pthread_create / libdispatch) truly in parallel on separate CPU cores over
// the process's shared WebAssembly.Memory (guestMemory + stateMemory).
// Any non-Wasm JS host call, cold untranslated address, or bail exits cleanly back to the owning engine Worker.
import { buildWasmHost } from './runtime/engine/wasm-host.js';
import { fma as fmaJs, fmaf as fmafJs } from './runtime/engine/fma.js';

const SCNT = 784, SREASON = 788, SDIRTY = 840, SALLOW0 = 852, SNEXT = 1008;   // SNEXT: the pc a region is entered at (engine/translate.js budgetEdges: a refused entry returns it)
// Mailbox layout (SharedArrayBuffer of MAILBOX_BYTES, guest-thread-pool.mjs):
//   i32[0] = status (0 = idle, 1 = running, 2 = done)
//   i32[1] = steps executed
//   i32[2] = writeMask
//   i32[3] = reason (REASON_TRAP: the WebAssembly trapped; the message is at TRAP_TEXT_AT, its length in i32[7])
//   f64[2] (byte 16..23) = final pc
//   i32[6] = the pool's code epoch: it changes when the engine drops translations (a region killed after its code changed, a code-cache reset); a Worker
//            whose copy is older (seenEpoch, set by the 'drop' / 'clear' message that follows) runs no region of its own map until that message comes
//   i32[8] = CMD: 1 when the engine handed over a run (its arguments: i32[12] tid, i32[13] register-file slot, i32[14] budget, f64[8] (byte 64) pc, f64[9] the
//            guest memory's size); the Worker takes it (0) and runs it
//   i32[9] = SENT: messages the engine sent after 'init' (install, drop, clear); the Worker counts those it took (seen) and runs nothing while one waits
//   i32[11] = EVT: one more at every run handed over and every message sent; between slices the Worker waits on it (Atomics.wait), not on its event loop
//   byte 80.. = the text of a trap
// Between slices the Worker waits in park() and returns to its event loop only for a message: no message per run in either direction.
const REASON_TRAP = -1, EPOCH = 6, TRAP_LEN = 7, CMD = 8, SENT = 9, EVT = 11, RUN_TID = 12, RUN_SLOT = 13, RUN_BUDGET = 14, RUN_PC_F64 = 8, RUN_MEMSIZE_F64 = 9, TRAP_TEXT_AT = 80;
let guestMemory = null, stateMemory = null, stateI32 = null, stateF64 = null;
let sizeGlobal = null, table = null, imports = null, baseN = 0;
let mailboxI32 = null, mailboxF64 = null, mailboxU8 = null, seenEpoch = 0, doorbell = null, seen = 0;
const entries = new Map();   // (pc - baseN) -> { fn, index, writeMask }

// Between slices: runs what the engine hands over, until a message waits (the event loop takes it; its handler parks again)
function park() {
  for (;;) {
    const e = Atomics.load(mailboxI32, EVT);
    if (Atomics.load(mailboxI32, SENT) !== seen) return;
    if (Atomics.load(mailboxI32, CMD) === 1) { Atomics.store(mailboxI32, CMD, 0); run(mailboxI32[RUN_SLOT], mailboxF64[RUN_PC_F64], mailboxI32[RUN_BUDGET], mailboxF64[RUN_MEMSIZE_F64]); continue; }
    Atomics.wait(mailboxI32, EVT, e);
  }
}

self.onmessage = ({ data }) => {
  const op = data?.op;
  if (op !== 'init' && op !== undefined) seen++;
  try { handle(op, data); } finally { if (mailboxI32 !== null) park(); }
};

function handle(op, data) {
  if (op === 'init') {
    guestMemory = data.guestMemory;
    stateMemory = data.stateMemory;
    stateI32 = new Int32Array(stateMemory.buffer); stateF64 = new Float64Array(stateMemory.buffer);
    mailboxI32 = new Int32Array(data.mailbox);
    mailboxF64 = new Float64Array(data.mailbox);
    mailboxU8 = new Uint8Array(data.mailbox);
    doorbell = data.doorbell ? new Int32Array(data.doorbell) : null;   // the pool's: one more per finished slice (guest-thread-pool.mjs waitCompletion)
    const cfg = data.config;
    baseN = cfg.baseN;
    sizeGlobal = new WebAssembly.Global({ value: 'i64', mutable: true }, BigInt(cfg.memSize));
    imports = { m: { g: guestMemory, s: stateMemory, z: sizeGlobal, fm: fmaJs, ff: fmafJs } };
    if (cfg.chain) {
      table = new WebAssembly.Table({ element: 'anyfunc', initial: 0 });
      imports.m.t = table;
    }
    if (cfg.host) {
      // Pure-Wasm libSystem runs directly inside this Worker; any non-Wasm JS host call returns 1 (exit Wasm back to engine Worker).
      const exitToEngine = () => 1;
      const wasmHost = buildWasmHost({
        guestMemory, stateMemory, sizeGlobal, jsFallback: exitToEngine,
        baseN: cfg.baseN, bitmapLimit: cfg.bitmapLimit, hostKindAt: cfg.hostKindAt,
        lockWaitersAt: cfg.lockWaitersAt, defaultZoneAt: cfg.defaultZoneAt,
        heapStateAt: cfg.heapStateAt, guestFallbackAt: cfg.guestFallbackAt ?? 0, mainThreadPort: cfg.mainThreadPort ?? 0,
        shared: true, maxGuestPages: cfg.maxGuestPages, maxStatePages: cfg.maxStatePages,
      });
      imports.m.h = wasmHost ?? exitToEngine;
    }
    postMessage({ op: 'ready' });
    return;
  }

  if (op === 'install') {
    if (!imports || !data.mod) return;
    try {
      const exports = new WebAssembly.Instance(data.mod, imports).exports;
      for (const m of data.meta) {
        const fn = exports[`f${m.fnIndex}`];
        if (!fn) continue;
        if (table && Number.isInteger(m.tableIndex)) {
          if (table.length <= m.tableIndex) table.grow(m.tableIndex + 1 - table.length);
          table.set(m.tableIndex, fn);
        }
        for (let idx = 0; idx < m.starts.length; idx++) {
          entries.set(m.starts[idx] - baseN, { fn, index: idx, writeMask: m.writeMask });
        }
      }
    } catch { /* ignore stale or incompatible module */ }
    return;
  }

  if (op === 'drop') {   // regions the engine killed: never run again from this Worker's map (chained calls to them already miss: the engine cleared the cache)
    for (const key of data.keys) entries.delete(key);
    seenEpoch = data.epoch;
    return;
  }

  if (op === 'clear') {
    entries.clear();
    if (data.epoch !== undefined) seenEpoch = data.epoch;
    if (table) { table = new WebAssembly.Table({ element: 'anyfunc', initial: 0 }); imports.m.t = table; }
    return;
  }
}

function run(slot, startPc, budget, memSize) {
  sizeGlobal.value = BigInt(memSize);
  const cntAt = (slot + SCNT) >> 2, allow0At = (slot + SALLOW0) >> 2, reasonAt = (slot + SREASON) >> 2, dirtyAt = (slot + SDIRTY) >> 2;
  let pc = startPc, total = 0, mask = 0, reason = 0;
  try {
    let e = entries.get(pc - baseN);
    while (e && total < budget && Atomics.load(mailboxI32, EPOCH) === seenEpoch) {
      const allowed = budget - total;
      stateI32[cntAt] = 0; stateI32[allow0At] = allowed; stateF64[(slot + SNEXT) >> 3] = pc;
      const npc = e.fn(slot, e.index, allowed);
      const n = stateI32[cntAt];
      total += n;
      mask |= e.writeMask;
      pc = npc;
      reason = stateI32[reasonAt];
      if (reason !== 0) break;
      e = entries.get(npc - baseN);
    }
    mask |= stateI32[dirtyAt];
  } catch (err) {
    // A trap inside a region (the registers may already be stored for a later instruction and memory already changed): the run cannot go on from any
    // pc, so the engine stops it by name with this message (guest-thread-pool.mjs reapSlot), instead of running the region again from its entry.
    reason = REASON_TRAP;
    const text = new TextEncoder().encode(String(err?.message ?? err).slice(0, 400)), n = Math.min(text.length, mailboxU8.length - TRAP_TEXT_AT);
    mailboxU8.set(text.subarray(0, n), TRAP_TEXT_AT);
    Atomics.store(mailboxI32, TRAP_LEN, n);
  }
  // Publish completion atomically in the mailbox: the engine reaps it when it polls (pollCompleted), or when the doorbell wakes it (waitCompletion)
  mailboxF64[2] = pc;
  Atomics.store(mailboxI32, 1, total | 0);
  Atomics.store(mailboxI32, 2, mask | 0);
  Atomics.store(mailboxI32, 3, reason | 0);
  Atomics.store(mailboxI32, 0, 2);
  Atomics.notify(mailboxI32, 0);
  if (doorbell) { Atomics.add(doorbell, 0, 1); Atomics.notify(doorbell, 0); }
}
