// Real multithreading coordinator for the WebAssembly core (vmcore/js/real-thread-worker.js, vmcore/threads.h):
// runs background Java threads in parallel across a pool of Web Workers (browser, under COOP/COEP) or worker_threads (Node) over the core's SharedArrayBuffer memory.
// Off by default; enabled only when attachCore / attachWasmEngine is called with { realThreads: true }.
// Pure and DOM-free; no direct process.* references (uses globalThis.process?.getBuiltinModule when in Node, as src/network-worker-executor.js does).

// Shared control buffer layout (Int32Array words; matches vmcore/js/real-thread-worker.js)
const CTRL_WAKE = 0, CTRL_SHUTDOWN = 1, CTRL_DONE_SEQ = 14, CTRL_OWNER_NOTIFY = 15;
const SLOT_HEADER = 32, SLOT_STRIDE = 20;
const SLOT_STATE = 0, SLOT_CMD = 1, SLOT_THREAD = 2, SLOT_METHOD = 3, SLOT_INIT = 4, SLOT_STATUS = 5;
// Each Worker has its own synchronous request channel in its slot, so the Owner can serve one Worker's
// request while it is still serving another's (a bridge call that waits on a class another Worker is
// initializing needs that Worker's own requests served meanwhile).
const SLOT_RPC_STATE = 6, SLOT_RPC_OP = 7, SLOT_RPC_RESULT = 8, SLOT_RPC_A0 = 9;
const SLOT_IDLE = 0, SLOT_WORK = 1, SLOT_RUNNING = 2, SLOT_DONE = 3;
export const REMOTE_CMD = Object.freeze({ RUN_NESTED: 1, RESUME: 2, RESUME_HOST: 3 });
const OP_RESOLVE = 1, OP_BRIDGE = 2, OP_FIELD = 3, OP_EXCEPTION = 4, OP_COLLECT = 5;

const FLAG_NO_BLOCK = 1;
const WORKER_STACK_BYTES = 64 * 1024;   // private C/Wasm stack per Worker in metaspace (core.wasm is flat freestanding C)
const DEFAULT_MAX_WORKERS = 2;
const TS_ACK_SEQ = 4, TS_MULTI_THREAD = 92;  // ThreadsState.ackSeq (+4), multiThread (+92, vmcore/threads.h)
const T_INTERRUPT = 20, T_FLAGS = 2160; // Thread.interrupt (+20), Thread.flags (+2160, vmcore/threads.h)
const STATUS_HOST_FAILED = 65, STATUS_HOST_BLOCKED = 66;

const nodeModule = name => globalThis.process?.getBuiltinModule?.(name) ?? null;

/** Safe Atomics.wait that falls back gracefully if invoked on a thread where blocking wait is disallowed (e.g. a browser Window). */
function safeWait(i32, index, value, timeoutMs) {
  try { return Atomics.wait(i32, index, value, timeoutMs); } catch { return 'not-allowed'; }
}

/** Availability check for real multithreading in this runtime environment (browser Worker under COOP/COEP, or Node worker_threads). */
export function realThreadsSupport() {
  if (typeof SharedArrayBuffer !== 'function') return { available: false, env: 'unknown', reason: 'SharedArrayBuffer is not available in this environment (COOP/COEP cross-origin isolation is required)' };
  if (typeof Atomics?.wait !== 'function') return { available: false, env: 'unknown', reason: 'Atomics.wait is not available in this environment' };
  const nodeWorkers = nodeModule('node:worker_threads');
  if (nodeWorkers) {
    const os = nodeModule('node:os');
    const cores = os?.availableParallelism?.() ?? os?.cpus?.()?.length ?? 4;
    return { available: true, env: 'node', cores: Math.max(2, cores) };
  }
  if (globalThis.crossOriginIsolated !== true) return { available: false, env: 'browser', reason: 'the page is not cross-origin isolated (Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp are required for SharedArrayBuffer)' };
  if (typeof Worker !== 'function') return { available: false, env: 'browser', reason: 'Web Workers are not available in this environment' };
  const cores = Math.max(2, Number(globalThis.navigator?.hardwareConcurrency) || 4);
  return { available: true, env: 'browser', cores };
}

/** Default parallel Worker count for `cores` hardware threads (leaves one core for the Owner/UI Worker, clamped to [1, DEFAULT_MAX_WORKERS]). */
export function defaultWorkerCount(cores = 4) {
  return Math.min(DEFAULT_MAX_WORKERS, Math.max(1, (Number(cores) || 4) - 1));
}

export class RealThreadPool {
  constructor(engine, { module, workerCount = null, onActivity = null } = {}) {
    const support = realThreadsSupport();
    if (!support.available) throw new Error(`vmcore real threads unavailable: ${support.reason}`);
    this.engine = engine;
    this.module = module;
    this.env = support.env;
    this.workerCount = Math.min(16, Math.max(1, Number(workerCount) || defaultWorkerCount(support.cores)));
    this.cpuCount = 1 + this.workerCount;
    this.onActivity = onActivity;
    this.controlBuffer = new SharedArrayBuffer((SLOT_HEADER + this.workerCount * SLOT_STRIDE) * 4);
    this.ctrl = new Int32Array(this.controlBuffer);
    this.i32 = new Int32Array(engine.memory.buffer);
    this.workers = [];
    this.activeCount = 0;
    this.activeDepth = 0;
    this.stopDepth = 0;
    this.harvesting = false;
    this.closed = false;
    this.crashed = null;
    this.stats = { dispatches: 0, completions: 0, rpcs: 0, resolves: 0, bridges: 0, fields: 0, exceptions: 0, collects: 0, worldStops: 0, fallbacks: 0 };
  }

  /** Spawns all Core Workers and waits until each instantiated core.wasm over the shared memory. */
  async start() {
    const engine = this.engine, ts = engine.threads.ts, ownerRecord = engine.mainRecord, argsOffset = engine.argsOffset;
    const url = new URL('./real-thread-worker.js?v=c69b9d5d6e0e', import.meta.url);   // BUILD_REAL_THREAD_WORKER_URL
    const nodeWorkers = this.env === 'node' ? nodeModule('node:worker_threads') : null;
    Atomics.store(this.ctrl, CTRL_OWNER_NOTIFY, 1);
    // Tell core.wasm (interp.c execute()) that parallel Workers are active so every thread uses atomic lock words, acquire/release loads, and stop-the-world checks.
    Atomics.store(this.i32, (ts + TS_MULTI_THREAD) >> 2, 1);

    const ready = [];
    for (let i = 0; i < this.workerCount; i++) {
      const workerId = i + 1;
      const base = SLOT_HEADER + i * SLOT_STRIDE;
      const stackBase = engine.linker.alloc(WORKER_STACK_BYTES);
      const stackPointer = (stackBase + WORKER_STACK_BYTES) & ~15;
      const slot = { workerId, index: i, base, worker: null, busy: false, thread: null, serving: false };
      this.workers.push(slot);

      ready.push(new Promise((resolve, reject) => {
        let settled = false;
        const onMessage = message => {
          if (!message) return;
          if (message.type === 'ready') { if (!settled) { settled = true; resolve(); } return; }
          if (message.type === 'wake') { this.onWorkerWake(); return; }
          if (message.type === 'error') {
            const error = new Error(`vmcore real-thread worker #${workerId}: ${message.error}`);
            this.crashed = error;
            if (!settled) { settled = true; reject(error); }
            else this.engine.runtime?.record?.(`REAL-THREADS worker #${workerId} failed: ${message.error}`);
          }
        };
        const onError = error => {
          const wrapped = error instanceof Error ? error : new Error(String(error?.message ?? error));
          this.crashed = wrapped;
          if (!settled) { settled = true; reject(wrapped); }
          else this.engine.runtime?.record?.(`REAL-THREADS worker #${workerId} error: ${wrapped.message}`);
        };
        if (nodeWorkers) {
          const worker = new nodeWorkers.Worker(url, { execArgv: [] });
          worker.on('message', onMessage);
          worker.on('error', onError);
          slot.worker = worker;
        } else {
          const worker = new Worker(url, { type: 'module' });
          worker.onmessage = event => onMessage(event.data);
          worker.onerror = event => onError(event.error ?? new Error(event.message || 'Worker error'));
          slot.worker = worker;
        }
        slot.worker.postMessage({ type: 'init', workerId, slotIndex: i, module: this.module, memory: engine.memory, controlBuffer: this.controlBuffer, stackPointer, ts, ownerRecord, argsOffset, ownerTimeOrigin: performance.timeOrigin });
      }));
    }
    try { await Promise.all(ready); }
    catch (error) { this.close(); throw error; }
    for (const slot of this.workers) slot.worker?.unref?.();
    return this;
  }

  /** Finds the VMThread currently running on a Core Worker for Thread record address `t`. */
  threadByRecord(t) {
    for (let i = 0; i < this.workers.length; i++) {
      const thread = this.workers[i].thread;
      if (thread !== null && thread.core?.t === t) return thread;
    }
    return this.engine.threads.threadOfRecord(t);
  }

  /** Whether any Core Worker has completed work waiting to be harvested. */
  hasDone() {
    const ctrl = this.ctrl;
    for (let i = 0; i < this.workers.length; i++) if (this.workers[i].busy && Atomics.load(ctrl, this.workers[i].base + SLOT_STATE) === SLOT_DONE) return true;
    return false;
  }

  /** Dispatches a background Java thread's core run to an idle Core Worker. Returns true if dispatched, false to fall back to an Owner green slice. */
  dispatch(thread, cmd, method = 0, init = 0) {
    const engine = this.engine, rt = engine.runtime;
    if (this.closed || this.crashed !== null) return false;
    if (thread === rt.scheduler.main || thread.core === undefined) return false;
    if (rt.debugger?.attached) return false;
    let slot = null;
    for (let i = 0; i < this.workers.length; i++) if (!this.workers[i].busy) { slot = this.workers[i]; break; }
    if (slot === null) { this.stats.fallbacks++; return false; }

    const t = thread.core.t, ctrl = this.ctrl, base = slot.base;
    // Clear FLAG_GREEN so the Core Worker runs uninterrupted at full speed on its own core; keep FLAG_NO_BLOCK so long waits yield the worker cleanly.
    this.i32[(t + T_FLAGS) >> 2] = FLAG_NO_BLOCK;
    Atomics.store(this.i32, (t + T_INTERRUPT) >> 2, 0);
    thread.state = 'remote';
    slot.busy = true;
    slot.thread = thread;
    this.activeCount++;
    this.stats.dispatches++;

    ctrl[base + SLOT_CMD] = cmd | 0;
    ctrl[base + SLOT_THREAD] = t | 0;
    ctrl[base + SLOT_METHOD] = method | 0;
    ctrl[base + SLOT_INIT] = init | 0;
    Atomics.store(ctrl, base + SLOT_STATE, SLOT_WORK);
    Atomics.notify(ctrl, base + SLOT_STATE, 1);
    return true;
  }

  /** Runs `fn` with Owner runtime/engine thread-local state saved and switched to `vmThread`. */
  withThreadContext(vmThread, fn) {
    const engine = this.engine, rt = engine.runtime;
    const prevThread = rt.thread, prevSteps = rt.steps, prevLastHost = rt.lastHostCall, prevHostCall = rt.hostCall;
    const prevLastBridge = rt.lastBridge, prevLastNative = rt.lastNative, prevLastBridgeDepth = rt.lastBridgeDepth, prevLastNativeDepth = rt.lastNativeDepth;
    const prevParked = engine.parked, prevLastError = engine.lastError, prevUsedBridge = engine.usedBridge, prevCoreCut = rt.coreCut, prevContext = engine.contextThread;
    // The thread runs on its Core Worker while the Owner serves its call: it stays 'remote' whatever the host code does to its state meanwhile. A host call that waits nested
    // (Scheduler.resolveNested) marks the thread 'blocked' and, when the wait is over, 'runnable': left so, the scheduler took the thread for a free one and drove it again on the
    // Owner while its run went on on the Core Worker (the harvest then found the run's outcome with a second driver step on top of it).
    const prevState = vmThread?.state;
    if (vmThread !== null) { rt.thread = vmThread; rt.steps = vmThread.budget ?? 0; }
    engine.contextThread = vmThread;   // a nested run of this host call is this thread's, also when no other run is on the stack (WasmEngine.runNested)
    rt.coreCut = false; engine.parked = null; engine.lastError = null; engine.usedBridge = null;
    try { return fn(); }
    finally {
      if (vmThread !== null) { vmThread.budget = rt.steps; if (prevState === 'remote' && vmThread.state !== 'terminated') vmThread.state = 'remote'; }
      rt.thread = prevThread; rt.steps = prevSteps; rt.lastHostCall = prevLastHost; rt.hostCall = prevHostCall;
      rt.lastBridge = prevLastBridge; rt.lastNative = prevLastNative; rt.lastBridgeDepth = prevLastBridgeDepth; rt.lastNativeDepth = prevLastNativeDepth;
      engine.parked = prevParked; engine.lastError = prevLastError; engine.usedBridge = prevUsedBridge; rt.coreCut = prevCoreCut; engine.contextThread = prevContext;
    }
  }

  /** True if a Core Worker has a synchronous request waiting that is not already being served. */
  hasRpc() {
    const ctrl = this.ctrl;
    for (const slot of this.workers) if (!slot.serving && Atomics.load(ctrl, slot.base + SLOT_RPC_STATE) === 1) return true;
    return false;
  }

  /** Serves any pending synchronous RPC from the Core Workers. Re-entrant across Workers: while one Worker's request
   *  is being served (and waits, for example, on a class another Worker initializes), the others' are still served.
   *  Returns true if at least one RPC was served. */
  serviceRpc() {
    if (this.closed) return false;
    const ctrl = this.ctrl;
    let served = false;
    for (let again = true; again && !this.closed;) {
      again = false;
      for (const slot of this.workers) {
        if (slot.serving || Atomics.load(ctrl, slot.base + SLOT_RPC_STATE) !== 1) continue;
        slot.serving = true;
        try { this.serveSlot(slot); } finally { slot.serving = false; }
        served = again = true;
      }
    }
    return served;
  }

  serveSlot(slot) {
    const ctrl = this.ctrl, at = slot.base + SLOT_RPC_A0;
    this.stats.rpcs++;
    const op = ctrl[slot.base + SLOT_RPC_OP] | 0;
    const a0 = ctrl[at] >>> 0, a1 = ctrl[at + 1] >>> 0, a2 = ctrl[at + 2] >>> 0, a3 = ctrl[at + 3] >>> 0;
    const a4 = ctrl[at + 4] >>> 0, a5 = ctrl[at + 5] >>> 0, a6 = ctrl[at + 6] >>> 0, a7 = ctrl[at + 7] >>> 0;
    let result = 0;
    try {
      if (op === OP_RESOLVE) {
        this.stats.resolves++;
        result = this.engine.resolveFromWorker(a0, a1, a2) >>> 0;
      } else if (op === OP_BRIDGE) {
        this.stats.bridges++;
        const vmThread = this.threadByRecord(a2);
        result = this.withThreadContext(vmThread, () => {
          const status = this.engine.bridge(a0, a1, a2) >>> 0;
          if (status === STATUS_HOST_BLOCKED && vmThread?.core) vmThread.core.remoteParked = this.engine.takeParked();
          else if (status === STATUS_HOST_FAILED && vmThread?.core) { vmThread.core.remoteError = this.engine.lastError; this.engine.lastError = null; }
          return status;
        });
      } else if (op === OP_FIELD) {
        this.stats.fields++;
        const vmThread = this.threadByRecord(a0);
        result = this.withThreadContext(vmThread, () => {
          const status = this.engine.hostField(a0, a1, a2, a3, a4, a5) >>> 0;
          if (status === STATUS_HOST_FAILED && vmThread?.core) { vmThread.core.remoteError = this.engine.lastError; this.engine.lastError = null; }
          return status;
        });
      } else if (op === OP_EXCEPTION) {
        this.stats.exceptions++;
        const vmThread = this.threadByRecord(a0);
        this.withThreadContext(vmThread, () => { this.engine.exceptionEvent(a0, a1, a2, a3, a4, a5, a6, a7); });
        result = 0;
      } else if (op === OP_COLLECT) {
        this.stats.collects++;
        if (a1 !== 0) {
          if (this.engine.lastCollection?.minor) { this.engine.collect('run-full'); result = 0; }
          else result = this.engine.makeRoomForRun() ? 0 : 1;
        } else { this.engine.collect('run'); result = 0; }
      }
    } catch (error) {
      const vmThread = op === OP_BRIDGE ? this.threadByRecord(a2) : this.threadByRecord(a0);
      if (vmThread?.core) vmThread.core.remoteError = error;
      result = op === OP_RESOLVE ? 34 : STATUS_HOST_FAILED;
    }
    Atomics.store(ctrl, slot.base + SLOT_RPC_RESULT, result | 0);
    Atomics.store(ctrl, slot.base + SLOT_RPC_STATE, 2);
    Atomics.notify(ctrl, slot.base + SLOT_RPC_STATE, 1);
  }

  /** Called when the Owner's own core run hits INTERRUPTED (doorbell): services pending RPCs without harvesting mid-event. */
  serviceDoorbell() { return this.serviceRpc(); }

  /** Harvests completed Core Workers and advances their threads on the Owner (parking, running host steps, or terminating). */
  harvest() {
    if (this.harvesting || this.closed || this.activeCount === 0) return 0;
    const ctrl = this.ctrl, completed = [];
    for (let i = 0; i < this.workers.length; i++) {
      const slot = this.workers[i];
      if (!slot.busy) continue;
      if (Atomics.load(ctrl, slot.base + SLOT_STATE) !== SLOT_DONE) continue;
      const status = Atomics.load(ctrl, slot.base + SLOT_STATUS) >>> 0;
      const thread = slot.thread;
      slot.thread = null; slot.busy = false; this.activeCount--; this.stats.completions++;
      Atomics.store(ctrl, slot.base + SLOT_STATE, SLOT_IDLE);
      Atomics.notify(ctrl, slot.base + SLOT_STATE, 1);
      completed.push([thread, status]);
    }
    if (completed.length === 0) return 0;
    this.harvesting = true;
    try {
      for (const [thread, status] of completed) {
        if (thread === null || thread.state === 'terminated') continue;
        thread.state = 'runnable';
        this.engine.threads.finishRemote(thread, status);
      }
    } finally {
      this.harvesting = false;
    }
    return completed.length;
  }

  /** Services all pending RPCs and harvests completed Core Workers until quiescent. */
  drain() {
    let total = 0;
    for (;;) {
      const r = this.serviceRpc();
      const h = this.harvest();
      total += h;
      if (!r && h === 0) break;
    }
    return total;
  }

  /** Event-loop callback fired when a Core Worker posts `{ type: 'wake' }` while the Owner is idle. */
  onWorkerWake() {
    if (this.closed) return;
    const r = this.serviceRpc();
    const h = this.harvest();
    if (r || h > 0) this.onActivity?.();
  }

  /**
   * Executes `fn` with every Core Worker stopped at a GC safepoint (re-entrant).
   * Used by WasmEngine.collectNow, extend, walkHeap and verify so no Core Worker touches the heap or TLABs concurrently.
   */
  withWorldStopped(fn) {
    if (this.stopDepth++ > 0) {
      try { return fn(); } finally { this.stopDepth--; }
    }
    if (this.activeCount === 0 || this.closed) {
      try { return fn(); } finally { this.stopDepth--; }
    }
    const engine = this.engine, x = engine.x, main = engine.mainRecord, ackIdx = (engine.threads.ts + TS_ACK_SEQ) >> 2;
    x.thr_stop_begin(main);
    this.stats.worldStops++;
    try {
      while (x.thr_stop_pending(main) > 0 && !this.closed) {
        const seq = Atomics.load(this.i32, ackIdx);
        if (x.thr_stop_pending(main) === 0) break;
        safeWait(this.i32, ackIdx, seq, 1);
      }
      return fn();
    } finally {
      x.thr_stop_end(main);
      this.stopDepth--;
    }
  }

  /** Suppresses redundant Worker wakeup messages while the Owner is actively pumping/waiting. */
  enterActive() {
    if (this.activeDepth++ === 0 && !this.closed) Atomics.store(this.ctrl, CTRL_OWNER_NOTIFY, 0);
  }

  /** Re-enables Worker wakeup messages when the Owner leaves an active pump and drains anything posted in the window. */
  leaveActive() {
    if (this.activeDepth === 0) return;
    if (--this.activeDepth === 0 && !this.closed) {
      Atomics.store(this.ctrl, CTRL_OWNER_NOTIFY, 1);
      this.drain();
    }
  }

  /**
   * Waits synchronously up to `maxMs` for progress from active Core Workers (serving any RPCs and harvesting completions immediately).
   * Called from Scheduler.idle() or drainEvents() when the Owner is waiting for background work running on Core Workers.
   */
  waitSync(maxMs = 10, shouldAbort = null) {
    if (this.closed || this.activeCount === 0) return false;
    const ctrl = this.ctrl, deadline = performance.now() + maxMs;
    let progressed = false;
    const ownNotify = this.activeDepth === 0;
    if (ownNotify) Atomics.store(ctrl, CTRL_OWNER_NOTIFY, 0);
    try {
      for (;;) {
        if (this.serviceRpc()) progressed = true;
        if (this.harvest() > 0) { progressed = true; break; }
        if (this.activeCount === 0 || this.closed || shouldAbort?.()) break;
        const now = performance.now(), left = deadline - now;
        if (left <= 0) break;
        const spinUntil = now + Math.min(0.15, left);
        let wokeEarly = false;
        while (performance.now() < spinUntil) {
          if (this.hasRpc() || this.hasDone() || shouldAbort?.()) { wokeEarly = true; break; }
        }
        if (wokeEarly) continue;
        if (shouldAbort?.()) break;
        const rem = deadline - performance.now();
        if (rem <= 0) break;
        const wake = Atomics.load(ctrl, CTRL_WAKE);
        if (this.hasRpc() || this.hasDone()) continue;
        safeWait(ctrl, CTRL_WAKE, wake, Math.max(1, Math.min(2, rem)));
      }
    } finally {
      if (ownNotify) Atomics.store(ctrl, CTRL_OWNER_NOTIFY, 1);
      if (this.serviceRpc()) progressed = true;
      if (this.harvest() > 0) progressed = true;
    }
    return progressed;
  }

  /** Interrupts all running Core Workers and waits briefly for them to return (used when attaching the debugger). */
  recallAll(maxMs = 200) {
    if (this.closed || this.activeCount === 0) return;
    for (const slot of this.workers) {
      if (slot.busy && slot.thread?.core?.t) Atomics.store(this.i32, (slot.thread.core.t + T_INTERRUPT) >> 2, 1);
    }
    const deadline = performance.now() + maxMs;
    while (this.activeCount > 0 && performance.now() < deadline) this.waitSync(10);
  }

  /** Status object for vmHealth, trace and diagnostics. */
  status() {
    return { active: !this.closed && this.crashed === null, env: this.env, workers: this.workerCount, cpuCount: this.cpuCount, busy: this.activeCount, stats: { ...this.stats }, ...(this.crashed ? { error: this.crashed.message } : {}) };
  }

  /** Terminates all Core Workers cleanly so no threads leak when closing or reopening an APK. */
  close() {
    if (this.closed) return;
    this.closed = true;
    const ctrl = this.ctrl;
    Atomics.store(ctrl, CTRL_SHUTDOWN, 1);
    Atomics.store(ctrl, CTRL_OWNER_NOTIFY, 0);
    for (const slot of this.workers) {
      if (slot.busy && slot.thread?.core?.t) Atomics.store(this.i32, (slot.thread.core.t + T_INTERRUPT) >> 2, 1);
      Atomics.notify(ctrl, slot.base + SLOT_STATE);
      Atomics.notify(ctrl, slot.base + SLOT_RPC_STATE);
    }
    if (this.engine?.threads?.ts) Atomics.notify(this.i32, this.engine.threads.ts >> 2);
    for (const slot of this.workers) {
      try { slot.worker?.terminate?.(); } catch { /* already gone */ }
      slot.worker = null; slot.busy = false; slot.thread = null;
    }
    this.activeCount = 0;
  }
}
