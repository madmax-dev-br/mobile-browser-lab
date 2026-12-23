// Parallel worker of the WebAssembly core (vmcore/js/real-threads.js): runs Java background threads on their own OS thread over the shared WebAssembly.Memory (SharedArrayBuffer).
// Works identically as a browser DedicatedWorker (requires COOP/COEP cross-origin isolation) and as a Node worker_thread. Pure DOM-free, no direct process.* globals.
import { coreImports } from './boundary-imports.js?v=c69b9d5d6e0e';

const nodeThreads = globalThis.process?.versions?.node ? await import('node:worker_threads') : null;
const channel = nodeThreads?.parentPort
  ? { listen: handler => nodeThreads.parentPort.on('message', handler), post: message => nodeThreads.parentPort.postMessage(message) }
  : { listen: handler => { globalThis.onmessage = event => handler(event.data); }, post: message => globalThis.postMessage(message) };

// Shared control buffer layout (Int32Array words; matches vmcore/js/real-threads.js)
const CTRL_WAKE = 0, CTRL_SHUTDOWN = 1, CTRL_DONE_SEQ = 14, CTRL_OWNER_NOTIFY = 15;
const SLOT_HEADER = 32, SLOT_STRIDE = 20;
const SLOT_STATE = 0, SLOT_CMD = 1, SLOT_THREAD = 2, SLOT_METHOD = 3, SLOT_INIT = 4, SLOT_STATUS = 5;
// Each Worker's own request to the Owner (state 0 none, 1 asked, 2 answered; op; result; eight argument words): one per Worker, so that the Owner can serve one Worker's
// request while it is serving another's (a host call that waits for a class another Worker is initializing, whose <clinit> needs the Owner too).
const SLOT_RPC_STATE = 6, SLOT_RPC_OP = 7, SLOT_RPC_RESULT = 8, SLOT_RPC_A0 = 9;
const SLOT_IDLE = 0, SLOT_WORK = 1, SLOT_RUNNING = 2, SLOT_DONE = 3;
const CMD_RUN_NESTED = 1, CMD_RESUME = 2, CMD_RESUME_HOST = 3;
const OP_RESOLVE = 1, OP_BRIDGE = 2, OP_FIELD = 3, OP_EXCEPTION = 4, OP_COLLECT = 5;

// vmcore Thread / ThreadsState offsets and statuses (vmcore/abi.h, vmcore/threads.h)
const STATUS_OOM = 5, STATUS_INTERRUPTED = 7, STATUS_BLOCKED = 80;
const T_INTERRUPT = 20, T_STEPS = 32, T_FRAME = 2132, T_BLOCK_WORD = 2164, T_BLOCK_VALUE = 2168, T_WAIT_PHASE = 2192, T_WAIT_MILLIS = 2204;
const WAIT_LISTED = 1;
const CONTENTION_WAIT_MS = 5, OBJECT_WAIT_SLICE_MS = 2;

let started = false;

channel.listen(async message => {
  if (!message || message.type !== 'init' || started) return;
  started = true;
  try {
    const { workerId, slotIndex, module, memory, controlBuffer, stackPointer, ts, ownerRecord, argsOffset, ownerTimeOrigin } = message;
    const clockDelta = typeof ownerTimeOrigin === 'number' ? performance.timeOrigin - ownerTimeOrigin : 0;
    const ctrl = new Int32Array(controlBuffer);
    const i32 = new Int32Array(memory.buffer), u32 = new Uint32Array(memory.buffer), view = new DataView(memory.buffer);
    const stopIdx = ts >> 2, ownerInterruptIdx = (ownerRecord + T_INTERRUPT) >> 2;
    const base = SLOT_HEADER + slotIndex * SLOT_STRIDE;
    let exports = null;

    const wakeOwner = ringDoorbell => {
      Atomics.add(ctrl, CTRL_WAKE, 1);
      Atomics.notify(ctrl, CTRL_WAKE);
      if (ringDoorbell) Atomics.store(i32, ownerInterruptIdx, 1);
      if (Atomics.load(ctrl, CTRL_OWNER_NOTIFY) !== 0) channel.post({ type: 'wake' });
    };

    /** Sends a synchronous RPC to the Owner Worker while this thread is at a safepoint (THREAD_SAFE or THREAD_OUTSIDE). */
    const rpc = (op, thread, a0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0, a7 = 0) => {
      const leaveHost = op !== OP_COLLECT;
      if (leaveHost) exports.thr_host_enter(thread);
      if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) {
        if (leaveHost) while (exports.thr_host_leave(thread) !== 0 && Atomics.load(ctrl, CTRL_SHUTDOWN) === 0) { const s = Atomics.load(i32, stopIdx); if (s) Atomics.wait(i32, stopIdx, s, 20); }
        return STATUS_INTERRUPTED;
      }
      const asked = base + SLOT_RPC_STATE;
      ctrl[base + SLOT_RPC_OP] = op;
      ctrl[base + SLOT_RPC_A0] = a0 | 0; ctrl[base + SLOT_RPC_A0 + 1] = a1 | 0; ctrl[base + SLOT_RPC_A0 + 2] = a2 | 0; ctrl[base + SLOT_RPC_A0 + 3] = a3 | 0;
      ctrl[base + SLOT_RPC_A0 + 4] = a4 | 0; ctrl[base + SLOT_RPC_A0 + 5] = a5 | 0; ctrl[base + SLOT_RPC_A0 + 6] = a6 | 0; ctrl[base + SLOT_RPC_A0 + 7] = a7 | 0;
      Atomics.store(ctrl, asked, 1);
      wakeOwner(true);
      while (Atomics.load(ctrl, asked) === 1) {
        if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) break;
        Atomics.wait(ctrl, asked, 1, 20);
      }
      const result = Atomics.load(ctrl, base + SLOT_RPC_RESULT) >>> 0;
      Atomics.store(ctrl, asked, 0);
      if (leaveHost) {
        while (exports.thr_host_leave(thread) !== 0) {
          if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) break;
          const s = Atomics.load(i32, stopIdx);
          if (s) Atomics.wait(i32, stopIdx, s, 20);
        }
      }
      return result;
    };

    const imports = coreImports(memory, {
      resolve: (t, method, what) => rpc(OP_RESOLVE, t >>> 0, t >>> 0, method >>> 0, what >>> 0),
      bridge: (methodId, call, t) => rpc(OP_BRIDGE, t >>> 0, methodId >>> 0, call >>> 0, t >>> 0),
      field: (t, object, caller, constant, op, reg) => rpc(OP_FIELD, t >>> 0, t >>> 0, object >>> 0, caller >>> 0, constant >>> 0, op >>> 0, reg >>> 0),
      exception: (t, event, object, a, b, c, stack, count) => { rpc(OP_EXCEPTION, t >>> 0, t >>> 0, event >>> 0, object >>> 0, a >>> 0, b >>> 0, c >>> 0, stack >>> 0, count >>> 0); },
      clock_now_ms: () => performance.now() + clockDelta,
    });

    const instance = await WebAssembly.instantiate(module, imports);
    exports = instance.exports;
    exports.__stack_pointer.value = stackPointer >>> 0;
    channel.post({ type: 'ready', workerId });

    // Worker dispatch loop: sleeps in Atomics.wait until the Owner assigns a Thread record, runs it in parallel over shared memory.
    for (;;) {
      while (Atomics.load(ctrl, base + SLOT_STATE) !== SLOT_WORK) {
        if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) return;
        const cur = Atomics.load(ctrl, base + SLOT_STATE);
        if (cur === SLOT_WORK) break;
        Atomics.wait(ctrl, base + SLOT_STATE, cur, 50);
      }
      if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) return;
      Atomics.store(ctrl, base + SLOT_STATE, SLOT_RUNNING);
      const cmd = ctrl[base + SLOT_CMD] | 0;
      const t = ctrl[base + SLOT_THREAD] >>> 0;
      const method = ctrl[base + SLOT_METHOD] >>> 0;
      const init = ctrl[base + SLOT_INIT] >>> 0;
      let status = (cmd === CMD_RUN_NESTED ? exports.run_nested(t, method, t + argsOffset, init) : cmd === CMD_RESUME_HOST ? exports.resume_host(t, method) : exports.resume(t)) >>> 0;
      let lastSteps = -1n;

      for (;;) {
        if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) { status = STATUS_INTERRUPTED; break; }
        if (status === STATUS_OOM) {
          const frame = u32[(t + T_FRAME) >> 2];
          if (!frame) break;
          const steps = view.getBigUint64(t + T_STEPS, true);
          const stuck = steps === lastSteps ? 1 : 0;
          lastSteps = steps;
          const action = rpc(OP_COLLECT, t, t, stuck);
          if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) { status = STATUS_INTERRUPTED; break; }
          if (action === 1) { lastSteps = -1n; status = exports.throw_oom(t) >>> 0; }
          else status = exports.resume(t) >>> 0;
          continue;
        }
        if (status === STATUS_BLOCKED) {
          const blockWord = u32[(t + T_BLOCK_WORD) >> 2], blockValue = i32[(t + T_BLOCK_VALUE) >> 2];
          const frame = u32[(t + T_FRAME) >> 2];
          // Stop-the-world GC: wait until the Owner releases ts->stop, then resume right here on this Worker.
          if (blockWord === ts) {
            while (Atomics.load(i32, stopIdx) === blockValue && Atomics.load(ctrl, CTRL_SHUTDOWN) === 0) {
              Atomics.wait(i32, stopIdx, blockValue, 50);
            }
            if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) { status = STATUS_INTERRUPTED; break; }
            status = frame ? (exports.resume(t) >>> 0) : (cmd === CMD_RUN_NESTED ? exports.run_nested(t, method, t + argsOffset, init) >>> 0 : exports.resume(t) >>> 0);
            continue;
          }
          // Contended monitor / Object.wait / class init: wait briefly so fast contention wakes in nanoseconds without leaving the Worker;
          // if still blocked, hand back to the Owner so this Worker stays free for other runnable threads (no pool starvation).
          if (blockWord !== 0) {
            const wordIdx = blockWord >> 2;
            const waitPhase = u32[(t + T_WAIT_PHASE) >> 2], waitMillis = u32[(t + T_WAIT_MILLIS) >> 2];
            const waitMs = waitPhase === WAIT_LISTED ? (waitMillis > 0 ? Math.min(OBJECT_WAIT_SLICE_MS, waitMillis) : OBJECT_WAIT_SLICE_MS) : CONTENTION_WAIT_MS;
            if (Atomics.load(i32, wordIdx) === blockValue) Atomics.wait(i32, wordIdx, blockValue, waitMs);
            if (Atomics.load(ctrl, CTRL_SHUTDOWN) !== 0) { status = STATUS_INTERRUPTED; break; }
            if (Atomics.load(i32, wordIdx) !== blockValue) {
              status = frame ? (exports.resume(t) >>> 0) : (cmd === CMD_RUN_NESTED ? exports.run_nested(t, method, t + argsOffset, init) >>> 0 : exports.resume(t) >>> 0);
              continue;
            }
          }
          break;
        }
        break;
      }

      Atomics.store(ctrl, base + SLOT_STATUS, status | 0);
      Atomics.store(ctrl, base + SLOT_STATE, SLOT_DONE);
      Atomics.add(ctrl, CTRL_DONE_SEQ, 1);
      wakeOwner(false);
    }
  } catch (error) {
    channel.post({ type: 'error', error: String(error?.stack ?? error?.message ?? error) });
  }
});
