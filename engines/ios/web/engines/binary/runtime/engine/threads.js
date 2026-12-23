// Native threads of the ARM64 process (docs/ARM64-NATIVE.md "Threads"). pthread_create gives the start routine its own interpreter state (registers), stack and
// TLS block over the shared memory; threads run in slices of instructions, interleaved by a pump on the VM's event loop and by any thread that waits.
// Waiting is real: a mutex held by another thread, a condition variable, a futex word, pthread_join and sleeping park the thread until the condition holds.
// A thread at the top of its own run is suspended (its pc stays on the waiting call, retried later); code called synchronously from Java (a native method, a
// JNI_OnLoad) cannot suspend the Java thread, so its wait runs the other native threads itself until the condition holds. When every thread waits and nothing
// can wake one, the run fails naming the wait (a deadlock or a missing waker), never silently.
import { APKError } from './apk-error.js';
import { Arm64Cpu, BLOCKED, RETURN_SENTINEL } from './cpu.js';
const ART_BLOCKED = 0;   // macho adaptation: Darwin threads start with no signal blocked (the Android lab's ART mask does not apply); a 32-bit mask (libsystem/signals.js)

// macho adaptation: a synchronous wait with nothing else to run sleeps until its time (Atomics.wait where the engine allows it, a Node main thread or a Worker; a clock
// loop otherwise), the same wake time on every path
const SLEEP_CELL = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
// tick (macho adaptation): called about every 250 ms of a long sleep (the embedder's heartbeat: a Worker that sleeps here does not return to its message loop)
function sleepUntil(now, until, tick = null) {
  for (let left = until - now(); left > 0; left = until - now()) {
    if (tick !== null) tick();
    if (SLEEP_CELL) { try { Atomics.wait(SLEEP_CELL, 0, 0, Math.min(left, tick !== null ? 250 : 1000)); continue; } catch { /* the main thread of a page refuses Atomics.wait: fall back to the clock loop */ } }
    const stop = tick !== null ? Math.min(until, now() + 250) : until;
    while (now() < stop) { /* clock loop */ }
  }
}

const SLICE = 20000;  // instructions a thread runs before the next one is given a turn
// tests and investigations: LAB_THREAD_SLICE_SEED=<n> makes each slice a pseudo-random length (1000..40000 instructions, from that seed), so that repeated
// runs of the same program try other interleavings of its threads
const sliceSeed = Number(globalThis.process?.env?.LAB_THREAD_SLICE_SEED);
let sliceState = Number.isFinite(sliceSeed) && sliceSeed > 0 ? sliceSeed >>> 0 : 0;
const nextSlice = () => { if (!sliceState) return SLICE; sliceState ^= sliceState << 13; sliceState >>>= 0; sliceState ^= sliceState >>> 17; sliceState ^= sliceState << 5; sliceState >>>= 0; return 1000 + (sliceState % 39000); };
// macho adaptation: the sliced launcher with a host-timed clock (hybrid or real; launch.js sets adaptiveSlices) gives each thread a slice of about BG_SLICE_MS of
// host time instead of SLICE instructions: 20000 translated instructions take ~20 us, and the scheduler's pass around them (dispatch to a parallel Worker,
// the waiting threads' checks) cost as much again. A virtual clock and LAB_THREAD_SLICE_SEED keep the instruction counts (the interleaving does not depend on the host).
const BG_SLICE_MS = 2, BG_SLICE_MAX = 1 << 22, HOP_SLICE = 2000;
const PUMP_MS = 4;   // the delay of the next background pump while native threads can run
const NEEDS_JAVA_THREAD = /^(?:jni:|egl[A-Z]|gl[A-Z]|A[A-Z])/;   // JNI functions, EGL / GL (bound to the Java thread's EGL thread) and the NDK's Android functions (ALooper, AAsset, ANativeWindow, ...)
export const JAVA_NATIVE_QUANTUM = 1 << 18;   // instructions a Java thread's parkable native call runs before the thread is preempted (continueFromJava)
// bionic's pthread_internal_t (android-13.0.0_r1 bionic/libc/bionic/pthread_internal.h, arm64): pthread_t is the address of this record, and TLS_SLOT_THREAD_ID (tp + 8) holds it.
// The fields the lab fills: tid, the cached pid, pthread_attr_t (flags, stack_base, stack_size, guard_size, sched_policy, sched_priority), start_routine and its argument, and
// alternate_signal_stack (the mapping bionic gives every thread for its signal handlers: SIGNAL_STACK_SIZE with a guard page at its bottom, installed with sigaltstack).
// The record has a page to itself, as in bionic (it sits in the thread's own mapping), so code that reads past the fields it knows stays in readable memory.
export const PTHREAD_INTERNAL = Object.freeze({ tid: 0x10, cachedPid: 0x14, attrFlags: 0x18, stackBase: 0x20, stackSize: 0x28, guardSize: 0x30, schedPolicy: 0x38, schedPriority: 0x3c, joinState: 0x50, startRoutine: 0x60, startArg: 0x68, alternateSignalStack: 0x80, stackTop: 0x90 });
export const SIGNAL_STACK_SIZE = 0x4000 + 0x1000, GUARD_SIZE = 0x1000;   // SIGNAL_STACK_SIZE_WITHOUT_GUARD (16 KiB) + PTHREAD_GUARD_SIZE

// The scheduler's own ledger, per thread, for the run's report (macho/profile.js; host time, never seen by the guest): blockedMs, the time in waits the thread was
// suspended in (from the wait to the turn it was found ready); readyMs, the time it was runnable without running (waiting for its turn on the engine between the
// other threads' slices, or for a free parallel Worker); waitCount. The parallel pool (lab-ui guest-thread-pool.mjs) calls the same two at dispatch and reap.
export function schedWoken(thread, now = performance.now()) { if (thread.waitSince !== undefined) thread.blockedMs = (thread.blockedMs ?? 0) + Math.max(0, now - thread.waitSince); thread.waitSince = undefined; thread.readySince = now; }
export function schedRuns(thread, now = performance.now()) { if (thread.readySince !== undefined) { thread.readyMs = (thread.readyMs ?? 0) + Math.max(0, now - thread.readySince); thread.readySince = undefined; } }

export class NativeThreads {
  constructor(process, { queueTask = null, now = () => performance.now(), log = () => {} } = {}) {
    this.process = process; this.queueTask = queueTask; this.now = now; this.log = log;
    const main = { tid: process.pid, cpu: process.cpu, state: 'running', tp: process.tp, errno: process.errnoAddressMain, keys: new Map(), main: true };
    this.threads = new Map([[main.tid, main]]); this.current = main; this.nextTid = process.pid + 1; this.pumpQueued = false;
    this.parallelPool = null;
    process.setThreadSelf?.(process.tp, main.tid);   // macho adaptation: __TSD_MACH_THREAD_SELF of the main thread (macho/process.js)
    this.exitEntry = process.hostEntry('pthread:exit', (p, cpu) => { const t = this.current, v = cpu.x[0]; p.ctx?.threadExit?.(p, t); this.finish(t, v); cpu.exited = true; });   // macho adaptation: the thread's exit destructors first (libsystem/pthread.js)
  }
  get running() { return this.current; }
  /** The thread's pthread_t: the address of its pthread_internal_t (made on first use for the main and the Java threads), with its alternate signal stack. */
  selfOf(record = this.current) {
    if (record.self) return record.self;
    const p = this.process, mem = p.memory, self = p.mapRegion(0x1000, 0x1000, `[anon:stack_and_tls:${record.tid}]`), alt = p.mapRegion(SIGNAL_STACK_SIZE, 0x1000, '[anon:thread signal stack]'), F = PTHREAD_INTERNAL;
    const stack = record.stack ?? { base: p.mainStack?.base ?? 0, size: p.mainStack?.size ?? 0 };
    mem.writeU32(self + F.tid, record.tid); mem.writeU32(self + F.cachedPid, p.pid);
    mem.writeU32(self + F.attrFlags, 0); mem.writePtr(self + F.stackBase, stack.base); mem.write64(self + F.stackSize, BigInt(stack.size)); mem.write64(self + F.guardSize, BigInt(GUARD_SIZE));
    if (record.start !== undefined) { mem.writePtr(self + F.startRoutine, record.start); mem.writePtr(self + F.startArg, record.arg ?? 0); }
    mem.writePtr(self + F.alternateSignalStack, alt); mem.writePtr(self + F.stackTop, stack.base + stack.size);
    record.self = self; record.altStack = { sp: alt + GUARD_SIZE, size: SIGNAL_STACK_SIZE - GUARD_SIZE, flags: 0 };
    if (record.tp) mem.writePtr(record.tp + 8, self);   // TLS_SLOT_THREAD_ID
    (this.bySelf ??= new Map()).set(self, record);
    return self;
  }
  /** The thread a pthread_t names (the address pthread_create / pthread_self gave), or undefined. */
  byPthread(value) { const key = Number(value); return this.bySelf?.get(key) ?? this.threads.get(key); }
  /** The native thread with kernel thread id `tid` (a created thread, the main thread or a Java thread that called native code). */
  byTid(tid) { return this.threads.get(tid) ?? this.javaByTid?.get(tid); }
  /**
   * The native identity of a Java thread that calls into native code (a JNI native method, JNI_OnLoad): on a device each Java thread is its own native thread, with its
   * own tid, TLS block (pthread keys, errno, the thread-local storage of every library) and stack. Here the call runs on the calling CPU's stack, synchronously, but as
   * that thread: `javaThread` is the VM's thread record (null or the scheduler's main thread: the process's main thread).
   */
  asJavaThread(javaThread, fn) {
    const p = this.process, isMain = !javaThread || javaThread === this.javaMain?.();
    let record = isMain ? this.threads.get(p.pid) : (this.javaRecords ??= new WeakMap()).get(javaThread);
    if (!record) {
      // its own interpreter state and stack (as a created thread): a native call of this Java thread can park it in a wait (callFromJava) while other Java threads call native code
      const stackSize = 512 * 1024, region = p.mapRegion(stackSize + 0x10000, 0x10000, `[anon:stack_and_tls:${this.nextTid}]`), tp = region + stackSize + 0x100; p.initThreadTls(tp);
      const cpu = new Arm64Cpu(p.memory, { host: (c, index) => p.dispatchHost(c, index), maxSteps: p.cpu.maxSteps });
      cpu.describe = p.cpu.describe; cpu.clockMs = p.cpu.clockMs; cpu.cntfrq = p.cpu.cntfrq; cpu.progress = p.cpu.progress; cpu.watched = p.cpu.watched; cpu.threadLabel = p.cpu.threadLabel; cpu.sp = region + stackSize; cpu.tpidr = BigInt(tp); cpu.nested = 0;
      record = { tid: this.nextTid++, cpu, ownCpu: true, state: 'running', tp, errno: tp - 0xf0, keys: new Map(), java: true, name: javaThread.name ?? null, stack: { base: region, size: stackSize } };
      record.sigmask = ART_BLOCKED; (this.javaByTid ??= new Map()).set(record.tid, record);
      this.javaRecords.set(javaThread, record); this.log(`ARM64 native thread ${record.tid} is Java thread "${record.name ?? '?'}"`);
    }
    if (record === this.current) { p.signals?.deliver(p, record); return fn(); }
    const previous = this.current, previousTp = p.cpu.tpidr, previousCpu = p.activeCpu;
    this.current = record; if (record.ownCpu) p.activeCpu = record.cpu; else { p.activeCpu = p.cpu; p.cpu.tpidr = BigInt(record.tp); }
    try { p.signals?.deliver(p, record); return fn(); } finally { this.current = previous; p.activeCpu = previousCpu; if (!record.ownCpu) p.cpu.tpidr = previousTp; }
  }
  /**
   * A native method called by a Java thread other than the main thread. At the top of that thread's native calls it runs on the thread's own interpreter state, and a wait that
   * cannot be satisfied yet parks the Java thread instead of holding the whole VM: `park({ ready, delayMs, what, resume })` makes the VM's Blocked (src/arm64/jni.js), and
   * resume() continues the native code where it waited (another park, or the raw result). A call nested in a JNI callback, and the main thread's calls, run synchronously.
   */
  callFromJava(javaThread, address, args, options, park) {
    return this.asJavaThread(javaThread, () => {
      const record = this.current, cpu = record.cpu;
      if (!park || !record.ownCpu || (cpu.nested ?? 0) > 0 || record.inCall) return this.process.call(address, args, options);
      const saved = cpu.beginCall(address, args, options);
      return this.continueFromJava(javaThread, record, saved, options, park);
    });
  }
  // The call runs in quanta of JAVA_NATIVE_QUANTUM instructions: at the end of one the Java thread parks, ready at once, so the scheduler gives the other threads, the events
  // and the page their turn and resumes it, as a device's scheduler preempts a thread that computes; a long native computation on a background Java thread never holds the VM.
  continueFromJava(javaThread, record, saved, options, park) {
    const cpu = record.cpu; let outcome;
    record.inCall = true; record.parkable = true; record.state = 'running'; cpu.parked = false;
    try { outcome = record.returned ? 'done' : cpu.run(RETURN_SENTINEL, JAVA_NATIVE_QUANTUM); } catch (error) { record.inCall = false; throw error; } finally { record.parkable = false; }   // returned: driveJava ran it to its end meanwhile
    record.returned = false;
    if (outcome === 'done') { record.inCall = false; record.state = 'running'; return cpu.endCall(saved, options.returns); }
    cpu.parked = true;   // preempted or waiting: a call made on this CPU before it resumes keeps its context (src/arm64/cpu.js call)
    if (outcome === 'yield') {
      record.preemptions = (record.preemptions ?? 0) + 1;
      return park({ ready: () => true, delayMs: 0, what: 'a native call preempted at the end of its quantum', preempted: true,
        resume: () => this.asJavaThread(javaThread, () => this.continueFromJava(javaThread, record, saved, options, park)) });
    }
    if (outcome !== 'blocked') { record.inCall = false; throw new APKError(`ARM64 interpreter: a native call of Java thread "${record.name ?? '?'}" ended as '${outcome}' (pc 0x${cpu.pc.toString(16)})`, { kind: 'arm64-threads' }); }
    const until = Math.min(record.deadline ?? Infinity, record.wakeAt?.() ?? Infinity);
    // driveJava may have carried the call past this wait meanwhile: it then runs, returned, or waits for something else
    const ready = () => record.returned === true || record.state !== 'waiting' || record.ready?.() === true || this.now() >= Math.min(record.deadline ?? Infinity, record.wakeAt?.() ?? Infinity);
    return park({ ready, delayMs: until - this.now(), what: record.what ?? 'a native wait',
      resume: () => this.asJavaThread(javaThread, () => this.continueFromJava(javaThread, record, saved, options, park)) });
  }
  create(start, arg, stackSize = 512 * 1024) {   // macho adaptation: the stack size pthread_attr_setstacksize asked for
    const p = this.process, region = p.mapRegion(stackSize + 0x10000, 0x10000, `[anon:stack_and_tls:${this.nextTid}]`), tp = region + stackSize + 0x100;
    p.initThreadTls(tp);
    const cpu = new Arm64Cpu(p.memory, { host: (c, index) => p.dispatchHost(c, index), maxSteps: p.cpu.maxSteps });
    cpu.describe = p.cpu.describe; cpu.clockMs = p.cpu.clockMs; cpu.cntfrq = p.cpu.cntfrq; cpu.progress = p.cpu.progress; cpu.watched = p.cpu.watched; cpu.threadLabel = p.cpu.threadLabel; cpu.sp = region + stackSize; cpu.tpidr = BigInt(tp); cpu.x[0] = BigInt(arg); cpu.x[30] = BigInt(this.exitEntry); cpu.pc = Number(start); cpu.nested = 0;
    const thread = { tid: this.nextTid++, cpu, state: 'runnable', readySince: performance.now(), createdMs: p.now?.() ?? 0, tp, errno: tp - 0xf0, keys: new Map(), waiters: [], result: 0n, stack: { base: region, size: stackSize }, start: Number(start), arg: Number(arg), sigmask: this.current.sigmask ?? ART_BLOCKED, parent: this.current };   // a new thread inherits its creator's signal mask
    p.setThreadSelf?.(tp, thread.tid);   // macho adaptation: __TSD_MACH_THREAD_SELF (macho/process.js)
    this.threads.set(thread.tid, thread); this.order = null; this.log(`ARM64 native thread ${thread.tid} started at 0x${Number(start).toString(16)}`);
    const self = this.selfOf(thread);
    this.schedulePump();
    return self;
  }
  finish(thread, value) { thread.state = 'done'; thread.result = value; this.order = null; this.log(`ARM64 native thread ${thread.tid} ended`); this.wake(); }
  /** Can the thread that is running now be suspended at this call (true), or must its wait be driven synchronously (false)? */
  canSuspend(cpu) { const t = this.current; return (!t.main || this.mainSuspendable === true) && (!t.java || t.parkable === true) && t.cpu === cpu && (cpu.nested ?? 0) === 0; }   // mainSuspendable: macho adaptation (launchSliced runs main in slices)
  /** The waiting primitive for host functions: returns BLOCKED (the call is retried when the thread runs again) or, for a synchronous caller, runs the other threads until `ready()`. */
  // `wakeAt()`: the earliest time the condition may turn true by time alone (a timer), when it does not wait for another thread
  // `external` (macho adaptation): a wait something outside the guest can end (a Mach message, a dispatch work item or embedder event, a semaphore an
  // embedder-driven thread signals): when every thread waits and one of them waits this way, the sliced launcher idles instead of stopping (macho/launch.js)
  // `on()` (macho adaptation): who holds what the thread waits for, for a stall report ({ holders: [tid], note }; macho/stall.js); called only when a report is made
  wait(cpu, ready, { what, deadline = Infinity, wakeAt = null, external = false, on = null } = {}) {
    if (ready()) return true;
    // a thread that waits is not a runaway: a long-lived thread (an event loop, a garbage collector's worker) gets the whole instruction budget again for its next stretch of
    // work, as an outermost native call does (src/arm64/cpu.js beginCall); the budget still ends a thread that computes without ever waiting
    if (this.canSuspend(cpu)) { Object.assign(this.current, { state: 'waiting', ready, deadline, what, wakeAt, external, waitOn: on, waitSince: performance.now() }); this.current.waitCount = (this.current.waitCount ?? 0) + 1; if (this.current.dispatchWorker && !this.current.workerIdle) this.onWorkerBlocked?.(); return BLOCKED; }   // macho adaptation: a blocked dispatch worker may need another (libsystem/dispatch.js ensureWorkers)   // a suspended thread is preemptible: no instruction budget counts it (src/arm64/cpu.js runaway)
    const caller = this.current;
    // a bound on waits that drive the other threads from inside a call the lab made into guest code: each one holds part of the JavaScript stack, so
    // a chain of them would end in a JavaScript stack overflow; it stops by name instead (macho adaptation)
    if ((this.syncWaits ?? 0) >= 64) throw new APKError(`ARM64 native code waits on ${typeof what === 'function' ? what() : what} inside ${this.syncWaits} other waits that run inside calls the lab made into guest code (nested waits the lab cannot suspend)`, { kind: 'arm64-threads', wait: typeof what === 'function' ? what() : what });
    this.syncWaits = (this.syncWaits ?? 0) + 1;   // how many waits are driving the other threads now
    // the embedder's heartbeat (macho adaptation, macho/heartbeat.js): this loop does not return to the embedder until the wait ends, so it beats from here
    const beat = this.process.heartbeat ?? null, tick = beat !== null ? () => beat(null, 'wait') : null;
    const outer = this.syncWait ?? null; this.syncWait = { what, since: performance.now(), thread: caller, outer };   // the innermost synchronous wait (the snapshot names it)
    const wasBlocked = caller.syncBlocked ?? false; caller.syncBlocked = true; caller.syncWhat = what; caller.syncWaitOn = on; caller.syncWaitSince = this.syncWait.since;   // macho adaptation: a worker blocked here is not active (libsystem/dispatch.js), and the deadlock report names the wait
    if (caller.dispatchWorker && !caller.workerIdle) this.onWorkerBlocked?.();
    try { for (;;) {
      if (tick !== null) tick();
      if (ready()) return true;
      if (this.now() >= deadline) return false;
      if (this.signalFor(caller)) { this.process.signals.deliver(this.process, caller); if (ready()) return true; }   // a timer or a signal for the waiting thread: its handler runs inside the wait, as a signal interrupts a blocking call
      const native = this.runOthers(caller), progressed = this.driveJava(caller) || native;
      if (ready()) return true;
      if (progressed && !this.ranHere && this.parallelPool?.waitCompletion) {
        this.parallelPool.waitCompletion(1);
        if (ready()) return true;
      }
      if (!progressed) {
        // nothing else can run: the caller (which cannot be suspended) sleeps until the first time-based wake, its own deadline included, then looks again; a timed wait
        // alone on its thread therefore lasts its full time and ends with its timeout result, as on a device
        const until = Math.min(wakeAt?.() ?? Infinity, this.nextTimer(caller), deadline);
        if (until !== Infinity) {
          if (deadline === Infinity && (wakeAt?.() ?? Infinity) === Infinity && until - this.now() > 5000 && this.embedderWaiting()) {
            throw new APKError(`ARM64 native code waits on ${typeof what === 'function' ? what() : what} while ${this.embedderWaiting().main ? 'the main thread' : `thread ${this.embedderWaiting().tid}`} waits for the embedder, which a nested synchronous call cannot pump`, { kind: 'arm64-threads', wait: typeof what === 'function' ? what() : what });
          }
          const k = this.process.clock; if (k?.hybrid) { const t0 = performance.now(), ms = until - this.now(); sleepUntil(() => performance.now(), t0 + ms, tick); k.advanceTo(until); } else if (k) k.advanceTo(until); else sleepUntil(this.now, until, tick); continue;
        }   // a virtual clock jumps there; a hybrid one waits that long in host time
            if (this.embedderWaiting()) throw new APKError(`ARM64 native code waits on ${typeof what === 'function' ? what() : what} while ${this.embedderWaiting().main ? 'the main thread' : `thread ${this.embedderWaiting().tid}`} waits for the embedder, which a synchronous launch() cannot hand events to between slices (launchSliced can)`, { kind: 'arm64-threads', wait: typeof what === 'function' ? what() : what });
            throw new APKError(`ARM64 native code waits on ${typeof what === 'function' ? what() : what} and no other native thread can make progress (deadlock, or a waker the lab does not run)`, { kind: 'arm64-threads', wait: typeof what === 'function' ? what() : what });
      }
    } } finally { this.syncWaits--; this.syncWait = outer; caller.syncBlocked = wasBlocked; if (!wasBlocked) caller.syncWhat = caller.syncWaitOn = caller.syncWaitSince = undefined; }
  }
  /**
   * macho adaptation: sched_yield and its kin (libsystem/pthread.js yieldThread). A secondary thread that yields ends its slice: true means "return BLOCKED" (the thread stays
   * runnable, the call is retried at its next turn and then returns); false means carry on (the retry, the main thread, or a call that cannot be suspended). A thread that only
   * spins on a yield (a background worker polling for work) therefore costs a few instructions per round, not a whole slice.
   */
  yieldSlice(cpu) {
    const t = this.current;
    if (t.yielded === true) { t.yielded = false; return false; }
    if (t.main || !this.canSuspend(cpu)) return false;
    t.yielded = true; t.yields = (t.yields ?? 0) + 1; t.state = 'runnable';
    return true;
  }
  /** macho adaptation: a thread (main or another) parked in process.waitForEmbedder, or undefined. */
  embedderWaiting() { for (const t of this.threads.values()) if (t.state === 'waiting' && t.embedderWait) return t; return undefined; }
  /** The earliest time a waiting thread other than `caller` is woken by time alone (its deadline or timer). */
  nextTimer(caller) { let at = Math.min(this.process.kernelNextTimer?.() ?? Infinity, this.process.timerDeadline?.() ?? Infinity); for (const t of this.threads.values()) if (t !== caller && !t.main && t.state === 'waiting') at = Math.min(at, t.deadline, t.wakeAt?.() ?? Infinity); return at; }
  setParallelPool(pool) { this.parallelPool = pool ?? null; }
  /**
   * Runs one slice of every other thread that can run; true when any of them ran (or is actively running on a parallel Worker). `ranHere` says afterwards
   * whether any of them woke or ran on this engine (false: the only progress was on parallel Workers, which the caller may wait for: the pool's waitCompletion).
   * With a pool of parallel Workers (lab-ui guest-thread-pool.mjs) a thread goes to a free Worker when its pc is code the Workers have and its trips there
   * are worth it (pool.worth); otherwise it gets a slice here.
   * macho adaptation, for the sliced launcher (macho/launch.js), with options:
   *   until()    the caller's own wait is over: the pass stops after the slice that ended it, so the waiting thread (the main thread) runs next instead of
   *              waiting for every other thread's slice; the next pass starts where this one stopped (`cursor`), so every thread still gets its turn
   *   engineMs   the engine time the slices of this pass may take (the main thread is runnable between its own slices: the others get a share of the
   *              engine, not all of it); the threads past it keep their turn for the next pass, and a parallel Worker can still take them in this one
   * Without options (a synchronous wait, a virtual clock) every runnable thread gets one slice, in thread order, as before.
   */
  /** Finds the runnable (or ready-to-wake) thread at the end of `caller`'s lock-holder chain (priority inheritance, up to 8 hops, cycle-guarded). */
  priorityHolderOf(caller) {
    if (!caller) return null;
    let cur = caller;
    const seen = new Set([caller.tid]);
    for (let depth = 0; depth < 8; depth++) {
      const on = cur.state === 'waiting' ? cur.waitOn : cur.syncBlocked ? cur.syncWaitOn : null;
      if (typeof on !== 'function') return null;
      let holders;
      try { holders = on()?.holders; } catch { return null; }
      if (!Array.isArray(holders) || !holders.length) return null;
      let next = null;
      for (let h = 0; h < holders.length; h++) {
        const tid = holders[h];
        if (!tid || seen.has(tid)) continue;
        const t = this.threads.get(tid);
        if (!t || t === caller || t.main || t.state === 'done' || t.suspendCount) continue;
        next = t;
        break;
      }
      if (!next) return null;
      seen.add(next.tid);
      if (next.state === 'runnable') return next;
      if (next.state === 'waiting') {
        const now = this.now();
        if (next.ready() || now >= next.deadline || now >= (next.wakeAt?.() ?? Infinity) || this.signalFor(next)) return next;
        cur = next;
        continue;
      }
      return null;
    }
    return null;
  }
  runOthers(caller, { until = null, engineMs = Infinity, rotate = null } = {}) {
    let progressed = this.process.kernelPump?.() === true;   // the other processes (src/process-kernel.js): a child this thread waits for, or that writes the pipe it reads
    const pool = this.parallelPool, dbg = this.process.memory.debugger;
    if (pool?.pollCompleted?.()) progressed = true;
    const list = this.order ??= [...this.threads.values()].filter(t => !t.main && t.state !== 'done'), n = list.length;
    const rotating = rotate ?? (until !== null || engineMs !== Infinity);
    const start = rotating && this.cursor < n ? this.cursor : 0, t0 = engineMs !== Infinity ? performance.now() : 0;
    let capped = false; this.ranHere = false;
    // Lock-holder priority inheritance: if caller is blocked waiting on a lock held by another runnable thread (transitively up to 8 hops), run that holder first.
    const boosted = this.priorityHolderOf(caller);
    if (boosted) {
      if (boosted.state === 'waiting') { boosted.state = 'runnable'; boosted.embedderWait = false; schedWoken(boosted); this.ranHere = true; }
      const parallel = pool !== null && !this.signalFor(boosted) && !dbg?.breakpoints?.size && (pool.worth?.(boosted) ?? true);
      if (parallel && pool.dispatch(boosted)) {
        progressed = true;
      } else {
        const hop = parallel && pool.idle > 0;
        const r = this.slice(boosted, hop); this.ranHere = true;
        if (r === 'debug') return 'debug';
        progressed = r || progressed;
        if (hop && boosted.state === 'runnable' && !this.signalFor(boosted) && !pool.dispatch(boosted)) pool.missed?.(boosted);
        else if (pool !== null) pool.pollCompleted();
        if (until !== null && until()) return true;
        if (engineMs !== Infinity && performance.now() - t0 >= engineMs) capped = true;
      }
    }
    for (let k = 0; k < n; k++) {
      const i = start + k < n ? start + k : start + k - n, thread = list[i];
      if (thread === caller || thread === boosted || thread.state === 'done' || thread.suspendCount) continue;   // thread_suspend (libsystem/mach-host.js): no slice until thread_resume
      if (thread.state === 'running') continue;   // already running further up the JS stack (its wait drives this one): slicing it again would re-enter its interpreter in the middle of a call
      if (thread.state === 'parallel') { progressed = true; continue; }   // actively executing in Wasm on a background Worker core over SharedArrayBuffer
      if (thread.state === 'waiting') {
        const now = this.now();
        if (thread.ready() || now >= thread.deadline || now >= (thread.wakeAt?.() ?? Infinity) || this.signalFor(thread)) { thread.state = 'runnable'; thread.embedderWait = false; schedWoken(thread); this.ranHere = true; } else continue;
      }
      const parallel = pool !== null && !this.signalFor(thread) && !dbg?.breakpoints?.size && (pool.worth?.(thread) ?? true);
      if (parallel && pool.dispatch(thread)) { progressed = true; continue; }
      if (capped) continue;   // its turn on the engine comes in the next pass (the cursor is on the first one skipped)
      // a Worker is free but the thread cannot go there yet (its pc is on a lab function, or code the Workers do not have): a short slice on the engine (a hop:
      // the lab function and the code up to the next translated entry), then a Worker at once; a long slice on the engine only while every Worker is busy
      const hop = parallel && pool.idle > 0;
      const r = this.slice(thread, hop); this.ranHere = true;
      if (r === 'debug') { if (rotating) this.cursor = i + 1; return 'debug'; }
      progressed = r || progressed;
      if (hop && thread.state === 'runnable' && !this.signalFor(thread) && !pool.dispatch(thread)) pool.missed?.(thread);   // the hop did not reach code a Worker runs: a trip of no instructions (worth)
      else if (pool !== null) pool.pollCompleted();   // a Worker that finished during this slice is free for the next threads of this pass, not only the next pass
      if (until !== null && until()) { this.cursor = i + 1; return true; }
      if (engineMs !== Infinity && performance.now() - t0 >= engineMs) { capped = true; this.cursor = i + 1; }
    }
    if (rotating && !capped) this.cursor = n > 0 ? (start + 1) % n : 0;
    return progressed;
  }
  /**
   * A thread whose native call cannot be suspended waits, and what it waits for may be held by a Java thread whose own native call was parked (preempted at the end of its quantum,
   * or in a wait that is over now): the Java scheduler cannot resume that call before this one returns, so its native code gets a quantum here, on its own CPU and as its own thread.
   * It stops at a call that needs the Java thread itself (JNI, EGL and GL, the NDK's Android functions): dispatchHost leaves that call for the scheduler (`driving`).
   */
  driveJava(caller) {
    if (!this.javaByTid || this.driving) return false;
    let progressed = false;
    for (const record of [...this.javaByTid.values()]) {
      const cpu = record.cpu; if (record === caller || !record.inCall || !cpu.parked || record.returned) continue;
      if (record.state === 'waiting' && !(record.ready?.() === true || this.now() >= Math.min(record.deadline ?? Infinity, record.wakeAt?.() ?? Infinity))) continue;
      const previous = this.current, p = this.process, previousCpu = p.activeCpu; let outcome;
      this.current = record; p.activeCpu = cpu; this.driving = record; record.parkable = true; record.state = 'running'; cpu.parked = false;
      try { outcome = cpu.run(RETURN_SENTINEL, JAVA_NATIVE_QUANTUM); }
      catch (error) { record.inCall = false; throw error; }
      finally { this.current = previous; p.activeCpu = previousCpu; this.driving = null; record.parkable = false; cpu.parked = true; }
      if (outcome === 'done') record.returned = true;
      if (outcome !== 'blocked' || record.needsJava !== true) progressed = true;
      record.needsJava = false;
    }
    return progressed;
  }
  /** The host call `name` of a driven Java thread needs that Java thread: it waits until the Java scheduler resumes the call. */
  leaveToJava(name) {
    const record = this.driving; if (!record || this.current !== record || !NEEDS_JAVA_THREAD.test(name)) return false;
    Object.assign(record, { state: 'waiting', ready: () => this.driving === null && !this.syncWaits, deadline: Infinity, wakeAt: null, what: `${name} on its Java thread`, needsJava: true }); return true;
  }
  /** A timer of the process is due, or a signal waits that this thread takes (src/arm64/timers.js, src/arm64/signals.js): it runs for the handler. */
  signalFor(thread) { const p = this.process; return this.now() >= (p.timerDeadline?.() ?? Infinity) || p.signals?.deliverable?.(p, thread) === true; }
  slice(thread, hop = false) {
    const previous = this.current, p = this.process; this.current = thread; p.activeCpu = thread.cpu; thread.state = 'running'; schedRuns(thread);
    // macho adaptation: a switch between threads clears the exclusive monitors, as the exception return of a context switch does on the device: a
    // load-exclusive before the switch can no longer make a store-exclusive after it succeed (another thread may have taken the lock word in between)
    if (thread !== previous) { thread.cpu.exclusive = null; if (previous?.cpu) previous.cpu.exclusive = null; }
    try {
      p.signals?.deliver(p, thread);   // a signal sent to this thread while it was not running: its handler runs first (src/arm64/signals.js)
      const adaptive = this.adaptiveSlices === true && sliceState === 0 && !hop;
      const qos = thread.dispatchQueue?.qos || thread.qos || 0x15;
      const baseBudget = adaptive ? (thread.sliceBudget ?? SLICE) : hop ? HOP_SLICE : nextSlice();
      const budget = adaptive ? (qos >= 0x19 ? Math.min(BG_SLICE_MAX, Math.floor(baseBudget * 1.5)) : qos <= 0x11 ? Math.max(SLICE, baseBudget >> 1) : baseBudget) : baseBudget;
      const t0 = adaptive ? performance.now() : 0;
      // a hop stops where a parallel Worker can take the thread (engine/cpu.js runInner hopAt): its pc on the entry of code the Workers have
      if (hop) thread.cpu.hopAt = this.parallelPool.canTake;
      let outcome; try { outcome = thread.cpu.run(-1, budget); } finally { if (hop) thread.cpu.hopAt = undefined; }
      if (adaptive && outcome === 'yield') { const dt = performance.now() - t0; thread.sliceBudget = dt < BG_SLICE_MS * 0.6 ? Math.min(budget * 2, BG_SLICE_MAX) : dt > BG_SLICE_MS * 1.6 ? Math.max(Math.floor(budget / 2), SLICE) : budget; }
      if (outcome === 'breakpoint' || outcome === 'step' || outcome === 'pause') {
        thread.state = 'runnable'; this.debugStop = { reason: outcome, thread }; return 'debug';
      }
      if (outcome === 'exited' || thread.state === 'done') { thread.state = 'done'; thread.cpu.tier?.detach(thread.cpu); return true; }   // its translation slot goes to the next thread (engine/translate.js detach)
      if (outcome === 'blocked') return true;   // state set to 'waiting' by wait()
      thread.state = 'runnable'; thread.readySince = performance.now(); return true;
    } catch (error) {
      if (error?.details?.kind === 'arm64-brk' && !thread.main) {
        if (p.fatalTrapMode === 'park') {
          thread.state = 'done'; thread.cpu.tier?.detach(thread.cpu);
          const info = { tid: thread.tid, threadName: thread.name ?? null, pc: error.details.pc, imm: error.details.imm, where: p.describe(error.details.pc), caller: error.details.lr ? p.describe(error.details.lr - 4) : null, message: error.message };
          (p.parkedTraps ??= []).push(info);
          p.onTrapParked?.(info, error);
          this.log(`ARM64 native thread ${thread.tid} parked after fatal trap BRK #${error.details.imm} at ${info.where}`);
          return true;
        }
        if (p.fatalTrapMode === 'pause' && p.memory?.debugger?.onPause) {
          thread.cpu.pc = error.details.pc; thread.state = 'runnable';
          this.debugStop = { reason: 'fatal-trap', thread, error }; return 'debug';
        }
      }
      if (error instanceof APKError) p.stopOnThread?.(error, thread);   // macho adaptation: the stop names this thread (and the lab function's call site)
      thread.state = 'done'; this.log(`ARM64 native thread ${thread.tid} stopped: ${error.message}`);
      throw error;   // a fault in any thread ends the process, as SIGSEGV / abort do on a device
    } finally { this.current = previous; p.activeCpu = previous.cpu; }
  }
  /**
   * Background progress: while native threads can run, the VM's event loop gives them slices between its own events (a host task every PUMP_MS). While every thread waits,
   * the next pump is due when the earliest of their deadlines and timers is (a thread waiting with neither runs again when a waker asks: wake()), so a native thread that
   * sleeps or waits with a timeout is not polled every PUMP_MS until then. Polling while the main thread was parked made the Java scheduler skip the VM clock PUMP_MS at a
   * time and run the poll again, millions of times in one wait.
   * `delay` is the delay of the pump asked for: a sooner request replaces a later queued one.
   */
  schedulePump(delay = PUMP_MS) {
    if (!this.queueTask) return;
    if (this.pumpQueued && (this.pumpShort || (delay > PUMP_MS && this.now() + delay >= this.pumpAt))) return;
    this.pumpQueued = true; this.pumpShort = delay <= PUMP_MS; this.pumpAt = this.now() + delay;
    const token = this.pumpToken = (this.pumpToken ?? 0) + 1;
    this.queueTask(() => {
      if (token !== this.pumpToken) return;   // replaced by a sooner pump
      this.pumpQueued = false;
      const caller = this.current; let active = false;
      for (let round = 0; round < 8; round++) { if (!this.runOthers(caller)) break; active = true; }
      const next = this.pumpDelay(active);
      if (next !== null) this.schedulePump(next);
    }, delay);
  }
  /** The delay of the next pump: PUMP_MS while a thread can run (or ran in this pump), the time to the earliest deadline or timer while all wait, null when none of them has one. */
  pumpDelay(active) {
    let earliest = Infinity, waiting = false;
    for (const t of this.threads.values()) {
      if (t.main || t.state === 'done') continue;
      if (active || t.state !== 'waiting' || this.signalFor(t)) return PUMP_MS;
      waiting = true; earliest = Math.min(earliest, t.deadline ?? Infinity, t.wakeAt?.() ?? Infinity, this.process.timerDeadline?.() ?? Infinity);
    }
    if (!waiting || earliest === Infinity) return null;
    return Math.max(PUMP_MS, Math.ceil(earliest - this.now()));
  }
  /** A thread may have been made ready by what the running code did (a signal, an unlock, a futex wake, a thread that ended): its next turn comes within PUMP_MS. */
  wake() { if (this.threads.size > 1) this.schedulePump(); }
  // ---- primitives used by libc
  mutexLock(cpu, m) {
    const mem = this.process.memory, type = (mem.readU32(m) >> 14) & 3, me = this.current.tid, owner = () => mem.readU32(m + 4);
    if (owner() === me) { if (type === 1) { mem.writeU32(m + 8, mem.readU32(m + 8) + 1); return 0; } if (type === 2) return 35; }   // recursive / EDEADLK
    const javaThread = this.javaThreadName?.() ?? null, lr = Number(cpu.x[30]);
    // the description is made only when it is shown (a deadlock, an idle report): naming an address builds that image's symbol table, which on every lock
    // cost about 60 ms of a large app's start-up in Chrome (tools/chrome-startup.mjs)
    const what = () => { const held = this.lockSites?.get(m); return `a pthread mutex at 0x${m.toString(16)} held by thread ${owner()}${held ? ` (locked from ${cpu.where(held.lr)}${held.java ? ` on Java thread "${held.java}"` : ''})` : ''}${owner() === me ? `; this thread already holds it (non-recursive), now from ${cpu.where(lr)}${javaThread ? ` on Java thread "${javaThread}"` : ''}` : ''}`; };
    const got = this.wait(cpu, () => owner() === 0, { what, on: () => ({ holders: [owner()] }) });
    if (got === BLOCKED) return BLOCKED;
    mem.writeU32(m + 4, me); mem.writeU32(m + 8, 1); (this.lockSites ??= new Map()).set(m, { lr, java: javaThread }); return 0;
  }
  mutexTrylock(m) { const mem = this.process.memory, me = this.current.tid, owner = mem.readU32(m + 4); if (owner === 0) { mem.writeU32(m + 4, me); mem.writeU32(m + 8, 1); return 0; } if (owner === me && ((mem.readU32(m) >> 14) & 3) === 1) { mem.writeU32(m + 8, mem.readU32(m + 8) + 1); return 0; } return 16; }   // EBUSY
  mutexUnlock(m) { const mem = this.process.memory; if (mem.readU32(m + 4) !== this.current.tid) return 1; const count = mem.readU32(m + 8) - 1; if (count > 0) { mem.writeU32(m + 8, count); return 0; } mem.writeU32(m + 4, 0); mem.writeU32(m + 8, 0); this.wake(); return 0; }   // EPERM when not the owner
  condWait(cpu, cond, m, deadline = Infinity) {
    const mem = this.process.memory, t = this.current;
    if (t.condWait?.cond !== cond) { t.condWait = { cond, seq: mem.readU32(cond), mutex: m, deadline }; this.mutexUnlock(m); }   // first entry: remember the sequence and the deadline, release the mutex
    deadline = t.condWait.deadline ?? Infinity;   // a retried call (the thread was suspended in it) keeps the deadline of its first entry: a relative timeout does not start again
    const signalled = () => mem.readU32(cond) !== t.condWait.seq;
    const got = this.wait(cpu, () => signalled() || this.now() >= deadline, { what: `a condition variable at 0x${cond.toString(16)}`, deadline, on: () => ({ holders: [], note: 'a condition variable: any thread may signal it, none holds it' }) });
    if (got === BLOCKED) return BLOCKED;
    const timedOut = !signalled(); t.condWait = null;
    const relock = this.mutexLock(cpu, m); if (relock === BLOCKED) { t.condWait = { cond, seq: -1, mutex: m, relocking: true }; return BLOCKED; }
    return timedOut ? 110 : 0;   // ETIMEDOUT
  }
  condSignal(cond) { const mem = this.process.memory; mem.writeU32(cond, (mem.readU32(cond) + 1) >>> 0); this.wake(); return 0; }
  join(cpu, pthread, out) {
    const thread = this.byPthread(pthread); if (!thread || thread.main) return 3;   // ESRCH
    const tid = thread.tid;
    const got = this.wait(cpu, () => thread.state === 'done', { what: `pthread_join of thread ${tid}`, on: () => ({ holders: [tid] }) });
    if (got === BLOCKED) return BLOCKED;
    if (out) this.process.memory.write64(out, thread.result);
    return 0;
  }
  futex(cpu, address, op, value, timeoutPtr) {
    const mem = this.process.memory, cmd = op & 0x7f;
    if (cmd === 0 || cmd === 9) {   // FUTEX_WAIT / FUTEX_WAIT_BITSET
      const t = this.current;
      // the deadline is fixed at the first entry (a suspended wait is retried when the thread runs again: a relative timeout computed again would never expire). FUTEX_WAIT's
      // timeout is relative; FUTEX_WAIT_BITSET's is absolute, on CLOCK_MONOTONIC (the native threads' clock) or with FUTEX_CLOCK_REALTIME (256) on the wall clock
      if (!t.futex || t.futex.address !== address) {
        if (mem.readU32(address) !== (value >>> 0)) { mem.writeU32(this.process.errnoAddress, 11); return -1; }
        const span = timeoutPtr ? Number(mem.read64(timeoutPtr)) * 1000 + Number(mem.read64(timeoutPtr + 8)) / 1e6 : null, wall = this.process.hostLibrary?.__wallMs;
        const deadline = span === null ? Infinity : cmd === 0 ? this.now() + span : op & 256 ? this.now() + (span - (wall ? wall() : Date.now())) : span;
        t.futex = { address, woken: false, deadline }; (this.futexWaiters ??= []).push(t);
      }
      const deadline = t.futex.deadline;
      const changed = () => t.futex.woken || mem.readU32(address) !== (value >>> 0);
      const got = this.wait(cpu, () => changed() || this.now() >= deadline, { what: `a futex at 0x${address.toString(16)}`, deadline });
      if (got === BLOCKED) return BLOCKED;
      const woken = changed(); this.futexWaiters = this.futexWaiters.filter(w => w !== t); t.futex = null;
      if (!woken) { mem.writeU32(this.process.errnoAddress, 110); return -1; }   // ETIMEDOUT
      return 0;
    }
    if (cmd === 1 || cmd === 10) {   // FUTEX_WAKE / FUTEX_WAKE_BITSET
      let woken = 0; for (const t of this.futexWaiters ?? []) if (woken < value && t.futex?.address === address && !t.futex.woken) { t.futex.woken = true; woken++; }
      if (woken) this.wake();
      return woken;
    }
    throw new APKError(`ARM64 native code: futex operation ${cmd} is not supported`, { kind: 'arm64-syscall' });
  }
}
