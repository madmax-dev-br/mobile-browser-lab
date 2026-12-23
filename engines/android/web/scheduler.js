import { APKError } from './apk-error.js?v=c69b9d5d6e0e';

// Green-thread scheduler for the VM.
//
// Every Java thread is a VMThread: an explicit frame stack (see interpreter.js) plus scheduling state. The interpreter's run loop executes one thread at a time and
// switches threads at safepoints: a thread blocks (a native returned a Blocked), ends, or exhausts its instruction quantum while another thread is runnable. Blocking
// natives (Object.wait, LockSupport.park, Thread.sleep/join, contended monitors, ...) do not wait in JavaScript; they return a Blocked describing the wake-up condition and
// the interpreter parks the thread. Host code that cannot be suspended (a native that called back into Java, a class initializer) waits through runUntil(), which lets
// the *other* threads run on top of the waiting JavaScript stack and reports a deadlock when the thread that would wake it is itself stuck below that stack.
//
// Time is the VM clock (vm-clock.js): when every thread waits, the clock jumps to the earliest deadline instead of sleeping in real time.

/** What a blocking native returns (`roots`: the Java values its closures keep alive while the thread is parked, so a collector can see them): park the calling thread until ready() or the deadline; finish(timedOut) then produces the call's result (or throws, or blocks again).
 *  `io`: the wait is for the network (a socket read, an HTTP exchange's head or body), whose wake-up may give the thread an I/O boost (Scheduler.ioBoostMs); a function gives
 *  the size in bytes of the answer the thread wakes up to (the boost serves the smallest first). */
export class Blocked {
  constructor({ ready, deadline = Infinity, finish = () => undefined, reason = 'blocked', retry = false, interruptible = false, roots = [], blocker = null, io = false, wait = null }) { this.roots = roots; this.blocker = blocker; this.ready = ready; this.deadline = deadline; this.finish = finish; this.reason = reason; this.retry = retry; this.interruptible = interruptible; this.io = io; this.wait = wait; }
}

// Waits as data (docs/SNAPSHOT-RESTORE.md, stage 3). A wait of a declared kind is made from a descriptor of plain data -- its kind, its reason, the Java objects it watches by
// id, the object or word it watches by address in the core's memory, its deadline as a value of the VM clock (null: none) -- by that kind's maker, which gives the Blocked's
// ready and finish closures. The host that parks a thread builds its Blocked through waitFromData too, so a wait made at park time and one re-made later from the same
// descriptor are made by one code path. The descriptor stays on the Blocked (`wait`): describeWait reads it, a Blocked without one is a wait of no declared kind.
const WAIT_KINDS = new Map();
/** Declares wait kind `kind`: `make(runtime, thread, data)` returns the Blocked's options (ready, finish, interruptible, roots, blocker...) from descriptor `data`, reading no clock. */
export function defineWaitKind(kind, make) { WAIT_KINDS.set(kind, make); }
export const waitKindDefined = kind => WAIT_KINDS.has(kind);
/** The Blocked of wait descriptor `data`, parking `thread` (the descriptor is kept on it). Throws, by name, for a kind no host declared. */
export function waitFromData(runtime, thread, data) {
  const make = WAIT_KINDS.get(data?.kind);
  if (make === undefined) throw new APKError(`A wait of kind ${data?.kind ?? '(none)'} cannot be made from data: no host declared that kind`, { kind: 'wait-kind' });
  const options = make(runtime, thread, data), blocked = new Blocked({ ...options, deadline: data.deadline === null || data.deadline === undefined ? Infinity : data.deadline, reason: data.reason, wait: data });
  if (options.holder) blocked.holder = options.holder;   // the thread that can end the wait, and what it waits for (Scheduler.checkNestedDeadlock)
  if (options.what) blocked.what = options.what;
  return blocked;
}
/** The descriptor of `blocked` (plain data), or null when its wait is of no declared kind. */
export const describeWait = blocked => (blocked?.wait && WAIT_KINDS.has(blocked.wait.kind) ? blocked.wait : null);
/** A deadline of the VM clock as descriptor data (Infinity, no deadline, is null: a descriptor is JSON). */
export const deadlineData = deadline => (deadline === Infinity ? null : deadline);
/** A Java object of a descriptor: the id it names (null stays null), and back to the runtime's reference (the core's handle for that id, the same object every time). */
export const javaId = ref => (ref === null || ref === undefined ? null : ref.ref);
export function javaRef(runtime, id) {
  if (id === null || id === undefined) return null;
  const handles = runtime.wasm?.handles;
  if (handles) { const address = handles.addressOf(id); if (!address) throw new APKError(`A wait names Java object ${id}, which is no longer alive`, { kind: 'wait-kind' }); return handles.handleOf(address); }
  return { ref: id };
}

let nextThreadId = 2;
export class VMThread {
  constructor(name = `Thread-${nextThreadId}`, javaObject = null, id = BigInt(nextThreadId++)) {
    this.id = id; this.name = name; this.javaObject = javaObject; this.frames = []; this.state = 'new';   // new | runnable | blocked | terminated
    this.blocked = null; this.blockKind = 'site'; this.nestedDepth = 0; this.nestedBlock = false; this.driver = null; this.lastOutcome = null; this.began = false; this.daemon = false; this.priority = 5;
    this.coreQuantum = 0; this.coreQuantumSize = 0; this.coreQuantumAt = 0;   // the core's quantum for this thread in a slice (vmcore/js/core-threads.js quantumFor / sizeQuantum)
    this.interrupted = false; this.permit = false; this.waitingOn = null; this.finished = false; this.started = false; this.handler = null; this.target = null;
    this.contextLoader = undefined; this.idleParks = 0; this.blocker = null; this.uncaught = null;
    this.boostAt = 0; this.boostUsed = 0; this.boostSize = 0;   // the I/O boost (Scheduler.ioBoostMs): declared here so a thread keeps one shape when it is on
  }
}

export const QUANTUM = 20000;   // instructions a thread runs before another runnable thread gets the processor

// I/O boost (off unless ioBoostMs > 0; docs/INTERACTION-PERFORMANCE.md section 25): on a phone the threads that just got a network answer decode it in parallel, each on a core of
// its own; here they share one Worker, and round robin between them made every one of them finish as late as the last (five 150 ms decodes: each result after ~750 ms). A thread
// whose network wait ended (a Blocked with io) is served before the threads that stayed runnable, until it parks again or has run ioBoostMs of background slices since that
// wake-up; then it is an ordinary thread again. Among boosted threads the one whose answer is the smallest goes first (it will be done soonest: small answers that arrive
// while a large one is decoded are not held behind it), and of equal answers the one woken first (each decode runs to its end in turn instead of all of them ending last).
// Main-thread events keep their priority (they run between slices whatever the order of the background threads), a thread that never waits for the network never gets a
// boost, and nothing is reordered within a thread. The boost orders only the event pump's background slices (a slice with a deadline and no owner): a run some thread waits
// for on the JavaScript stack (the main thread in a nested wait, host code that called Java) keeps the plain round robin, so the thread that would wake it is never held
// behind a boosted decode. One slice in IO_BOOST_SHARE goes to the round robin while a boost is on, so a thread the boosted one spins on (a CAS loop, onSpinWait) moves on.
const IO_BOOST_WALL_FACTOR = 8;   // a boost also ends this many times ioBoostMs of wall time after its wake-up
const IO_BOOST_SHARE = 4;
const EVENT_GRACE_MS = 50;   // host time a due host event may wait for a run that cannot return to the event pump before that run yields to it (hostEventsStarved)
const QUIET_IDLE_LIMIT = 50000;
const MAIN_NESTED_SKIP_LIMIT_MS = 10 * 60 * 1000;   // virtual time a deadline-less nested wait of the main thread may skip (checkEndlessMainWait)  // consecutive clock skips with no host event in between
export class Scheduler {
  constructor(rt) { this.rt = rt; this.threads = []; this.main = null; this.cursor = 0; this.parkedServing = 0; this.waitingNested = new Set(); this.stats = { idles: 0, skippedMs: 0, events: 0, wakeups: 0, rounds: 0, boosts: 0 }; this.quietIdles = 0; this.fairTick = 0; this.eventTotal = 0; this.lastSteps = 0; this.starved = false; this.dueSince = 0; this.ioBoostMs = 0; this.boosted = []; this.boostTurn = 0; this.suspendedMain = null; this.held = null; }   // held: the threads the debugger suspends (src/debugger.js), null when none   // suspendedMain: the main thread's event suspended in its wait (vmcore/js/host-bridge.js suspendable)
  get clock() { return this.rt.platform.clock; }

  /** The thread that runs host events (Looper/main). */
  mainThread() {
    if (!this.main) { this.main = new VMThread('main', null, 1n); this.main.state = 'runnable'; this.main.started = true; this.threads.push(this.main); this.rt.thread = this.main; }
    return this.main;
  }
  /**
   * Instruction budget accounting. `rt.steps` is the budget of the thread that is running: the instructions it has executed since it last blocked (waiting for a lock, a future, a timer or
   * an event is progress, and resets it; preemption by the scheduler is not). A runaway thread therefore trips the per-thread fuse (maxInstructionsPerEvent) wherever it is preempted, while
   * a startup that runs many threads, none of them spinning, does not pool their work into one thread's budget. The sum over all threads for one host event is capped separately
   * (maxEventInstructions) so threads that keep waking each other cannot run forever.
   */
  beginEvent(rt) { if (rt.steps === 0 && !this._batchDepth) { rt.profile.reset(); rt.eventWallStart = performance.now(); this.eventTotal = 0; this.lastSteps = 0; for (let i = 0; i < this.threads.length; i++) this.threads[i].budget = 0; } }
  switching(rt, previous, next) {
    rt.tb?.thread(next?.name ?? 'main');
    const steps = rt.steps; if (steps > (rt.peakThreadSteps ?? 0)) rt.peakThreadSteps = steps;
    this.eventTotal += steps >= this.lastSteps ? steps - this.lastSteps : steps;
    if (previous) previous.budget = previous.state === 'runnable' ? steps : 0;
    this.stats.rounds++;
    if (this.eventTotal > (rt.peakEventTotal ?? 0)) rt.peakEventTotal = this.eventTotal;
    if (this.eventTotal > rt.maxEventInstructions) rt.budgetExceeded(`Instruction budget (${rt.maxEventInstructions} across all threads of one event) exceeded; threads: ${this.describe()}`, { kind: 'event-instruction-budget' });
    rt.steps = this.lastSteps = next.budget ?? 0;
  }
  add(thread) { if (!this.threads.includes(thread)) this.threads.push(thread); }
  /** Makes a started thread runnable. `driver(rt, thread)` supplies its work: a PendingCall (run this Java method), an Invoke, a Blocked, or undefined when the thread is done. */
  start(thread, driver) { thread.driver = driver; thread.started = true; thread.state = 'runnable'; this.add(thread); this.rt.multiThreaded = true; }
  terminate(thread) {
    thread.state = 'terminated'; thread.finished = true; thread.blocked = null;
    thread.interrupted = false;   // ART keeps the flag in the native Thread, which exits with it: Thread.isInterrupted of a dead thread is false and Thread.interrupt of one does nothing
    this.threads = this.threads.filter(candidate => candidate !== thread);
    if (this.lastPicked === thread) this.lastPicked = null;   // a dead thread's record is no root: its Java objects are collected (lastPickedName keeps the name for the slice log)
    if (this.cursor >= this.threads.length) this.cursor = 0;
    if (this.rt.monitors) for (const [id, monitor] of this.rt.monitors) if (monitor.owner === thread) this.rt.monitors.delete(id);
    // ART's Thread exit does notifyAll() on the Thread object: whoever waits on it (HandlerThread.getLooper's `while (isAlive() && mLooper == null) wait()`, an Object.wait-based join) re-checks isAlive().
    const ref = thread.javaObject;
    if (ref !== undefined && ref !== null) { const waiters = this.rt.heap.get(ref.ref ?? ref)?.waiters; if (waiters) for (const waiter of waiters) waiter.notified = true; }
  }

  /**
   * A run that host code started on `thread` (APKRuntime.execute: interpreter.js runNested, vmcore/js/host-bridge.js runNested) ended while the thread waited inside it: a lab
   * error (a network wait in a frame that cannot suspend, a budget, a watchdog) left the run in the middle of a Java wait, and the run's frames are gone. The thread was not
   * waiting when the run began, so that wait is over with them; left in place it outlived its frames: the thread stayed parked between events (main-Looper messages were held
   * back as for a waiting main thread, every later run of it was treated as a run on top of a wait and, on the WebAssembly core, could no longer suspend). Recorded, never silent.
   */
  dropAbandonedWait(thread, failure) {
    if (thread.blocked === null && !thread.coreWait) return false;
    const reason = thread.blocked?.reason ?? 'a wait of the core', why = ` (${failure?.details?.kind ?? failure?.name ?? 'error'})`;
    this.rt.record(`SCHEDULER ${thread.name}: its wait (${reason}) ended with the run it was in, which stopped${why}; the thread no longer waits`);
    thread.blocked = null; thread.state = 'runnable'; thread.timedOut = false; thread.blockKind = 'site'; if (thread.coreWait) thread.coreWait = null;
    return true;
  }
  /** Marks blocked threads whose condition holds (or whose deadline passed) runnable again; returns the earliest pending deadline. */
  wake() {
    const now = this.clock.now(); let earliest = Infinity;
    for (const thread of this.threads) {
      if (thread.state !== 'blocked') continue;
      const blocked = thread.blocked;
      const monitor = this.rt.monitor, stats = this.stats;
      if (thread.interrupted && blocked.interruptible) { thread.timedOut = false; thread.state = 'runnable'; stats.wakeups++; monitor?.noteWake(thread, blocked, 0); this.noteWake(thread, false); continue; }
      if (blocked.ready()) { thread.timedOut = false; thread.state = 'runnable'; stats.wakeups++; monitor?.noteWake(thread, blocked, 1); this.noteWake(thread, blocked.io); }
      else if (blocked.deadline <= now) { thread.timedOut = true; thread.state = 'runnable'; stats.wakeups++; monitor?.noteWake(thread, blocked, 2); this.noteWake(thread, false); }
      else if (blocked.deadline < earliest) earliest = blocked.deadline;
    }
    return earliest;
  }
  /** A parked thread became runnable: a network wait that ended (`io`: true, or the size of its answer) gives it an I/O boost (ioBoostMs), any other wake-up ends the one it had. */
  noteWake(thread, io) {
    if (this.ioBoostMs <= 0) { if (thread.boostAt) thread.boostAt = 0; return; }
    if (!io) { if (thread.boostAt) { thread.boostAt = 0; this.boosted = this.boosted.filter(other => other !== thread); } return; }
    if (!thread.boostAt) this.boosted.push(thread);   // a boosted thread woken again keeps its place, with a fresh budget
    let size = 0; if (typeof io === 'function') { try { size = Number(io()) || 0; } catch { size = 0; } }
    thread.boostAt = performance.now(); thread.boostUsed = 0; thread.boostSize = size; this.stats.boosts++;
  }
  /** `ms` of a background slice ran `thread` (drainEvents): charged to its boost. */
  charge(thread, ms) { if (thread?.boostAt && ms > 0) thread.boostUsed = (thread.boostUsed ?? 0) + ms; }
  /** The boosted thread to run now (of those that may run under `owner`, the one with the smallest answer, then the earliest woken), or null; boosts that are over are dropped. */
  boostHead(owner) {
    if (!this.boosted.length) return null;
    const now = performance.now(), budget = this.ioBoostMs; let head = null;
    for (let i = 0; i < this.boosted.length; i++) {
      const thread = this.boosted[i];
      const over = !thread.boostAt || thread.state === 'terminated' || thread.state === 'blocked' || (thread.boostUsed ?? 0) >= budget || now - thread.boostAt > budget * IO_BOOST_WALL_FACTOR || !this.threads.includes(thread);
      if (over) { thread.boostAt = 0; this.boosted.splice(i--, 1); continue; }
      if (thread.state === 'runnable' && (head === null || (thread.boostSize ?? 0) < (head.boostSize ?? 0)) && this.eligible(thread, owner)) head = thread;
    }
    return head;
  }
  /** A background slice of the event pump (drainEvents: no owner, a deadline): the only runs the I/O boost orders. */
  pumpSlice(owner) { return owner === null && this.rt.sliceDeadline > 0; }
  /** May `thread` run in a run owned by `owner` (pick's rules)? */
  eligible(thread, owner) {
    if (thread !== owner && thread.nestedDepth > 0) return false;
    if (thread !== owner && this.waitingNested.has(thread)) return false;
    if (thread === this.main && thread !== owner && thread.frames.length === 0) return false;
    return true;
  }
  /** True when `thread` (blocked inside a nested host wait) can continue. */
  nestedReady() { for (const thread of this.waitingNested) if (thread.state === 'runnable') return true; return false; }

  /**
   * The next thread for `loop` to run, round robin after `current`: a runnable guest that is not stuck in a nested host call, or the loop owner. Returns null when nothing
   * can run, and `earliest` is the next timed wake-up.
   */
  pick(current, owner) {
    const earliest = this.wake(), n = this.threads.length;
    if (this.main?.state === 'blocked' && typeof this.main.blocked?.holder === 'function') {
      const seen = new Set([this.main]);
      let target = this.main;
      for (let depth = 0; depth < 8 && target?.state === 'blocked' && typeof target.blocked?.holder === 'function'; depth++) {
        const next = target.blocked.holder();
        if (!next || seen.has(next)) break;
        seen.add(next);
        target = next;
        if (target.state === 'runnable') {
          if ((this.held === null || !this.held.has(target)) && this.eligible(target, owner)) {
            this.lastPicked = target; this.lastPickedName = target.name;
            return { thread: target, earliest };
          }
          break;
        }
      }
    }
    // A scheduling slice without an owner (runThreads from a nested host wait or the event pump) runs one thread and ends, and the next slice picks again: starting the round robin at the
    // head of the list every time let the first runnable threads monopolize the processor while a thread created later (a HandlerThread whose getLooper() the main thread waits for) never
    // ran. The cursor remembers where the last pick left off, so consecutive slices go around the whole list.
    const from = current !== null && current !== undefined ? this.threads.indexOf(current) : this.cursor;
    if (this.boosted.length && this.pumpSlice(owner)) {   // a thread that just got its network answer goes first (ioBoostMs), but for one slice in IO_BOOST_SHARE
      const boosted = this.boostHead(owner);
      if (boosted !== null && (this.held === null || !this.held.has(boosted)) && ++this.boostTurn % IO_BOOST_SHARE !== 0) { this.lastPicked = boosted; this.lastPickedName = boosted.name; return { thread: boosted, earliest }; }
    }
    for (let i = 1; i <= n; i++) {
      const at = (from + i + n) % n, thread = this.threads[at];
      if (!thread || thread.state !== 'runnable') continue;
      if (this.held !== null && this.held.has(thread)) continue;   // suspended by the debugger (src/debugger.js)
      if (thread !== owner && thread.nestedDepth > 0) continue;   // suspended under the JavaScript stack of an outer run: only that run can resume it
      if (thread !== owner && this.waitingNested.has(thread)) continue;   // parked in a nested host wait (resolveNested) on the JavaScript stack: its own wait loop resumes it when wake() made it runnable, never a slice as a guest (that ran its frames twice and ended in a false deadlock)
      if (thread === this.main && thread !== owner && thread.frames.length === 0) continue;   // the main thread between events has no frames and no driver: it is the host event loop, not a guest to resume (running it ends it)
      this.cursor = at; this.lastPicked = thread; this.lastPickedName = thread.name;   // the thread a slice ran last (measurement: the Worker's task log names it; the name outlives the thread)
      return { thread, earliest };
    }
    return { thread: null, earliest };
  }
  /** True when some free thread can run now (after waking those whose wait is over). */
  hasRunnable() { this.wake(); return this.threads.some(thread => thread.state === 'runnable' && (this.held === null || !this.held.has(thread)) && thread.nestedDepth === 0 && thread !== this.rt.thread && !this.idleMain(thread)); }
  /** The main thread while the host event loop runs: runnable on paper, but with no frames and no driver there is nothing to resume. */
  idleMain(thread) { return thread === this.main && thread.frames.length === 0 && thread.driver === null; }
  /** Milliseconds until a thread needs the processor again: 0 if one is runnable, the earliest timed wait otherwise, null if none. */
  threadDelay() {
    if (!this.rt.multiThreaded) return null;
    const real = this.rt.wasm?.realThreads;
    if (real) real.drain();
    const earliest = this.wake();
    if (this.threads.some(thread => thread.state === 'runnable' && (this.held === null || !this.held.has(thread)) && thread.nestedDepth === 0 && thread !== this.main)) return 0;
    const timed = earliest === Infinity ? null : Math.max(0, earliest - this.clock.now());
    if (real && real.activeCount > 0) return timed === null ? 2 : Math.min(2, timed);
    return timed;
  }
  hasOtherRunnable(current, owner) {
    // The main thread runs host events (UI, Looper callbacks) that assume they are not interleaved with other Java threads mid-event: it yields only by blocking or finishing.
    if (current === this.main) return false;
    // Asked once per scheduling quantum (20000 loop iterations or calls: microseconds to milliseconds), so the O(threads) scan is cheap. It used to be sampled every 4th call, which
    // multiplied the time a thread woken at its deadline waited for the processor by four; a woken thread must get it within one quantum.
    this.wake();                                   // timers and conditions that came due while `current` ran
    if (owner && owner.state === 'blocked' && this.servableEventDelay() === 0) return true;   // host events are due while the run owner waits: switch so that they run
    // A slice with no owner (runThreads, called from a nested host wait or the event pump) is not a thread of its own: the thread whose host wait this slice serves is parked on the JavaScript stack
    // below it. When its wait is over (woken by its deadline, notify or unpark) the slice must end so that it can continue, however many other threads are runnable -- or whether `current` is the only one.
    if (owner === null && this.waitingNested.size && this.innermostNestedReady()) return true;
    if (this.hostEventsStarved(owner)) return true;
    if (this.boosted.length && this.pumpSlice(owner)) { const head = this.boostHead(owner); if (head !== null) return head !== current; }   // boosted threads first, the smallest answer (then the earliest woken) until its boost is over
    for (const thread of this.threads) if (thread !== current && thread.state === 'runnable' && (this.held === null || !this.held.has(thread)) && (thread === owner || thread.nestedDepth === 0)) return true;
    return false;
  }
  /**
   * Host events (main-Looper messages, posted tasks) that stay due while the running code cannot return to the event pump. The pump normally runs between scheduling slices, but two runs sit on the
   * JavaScript stack above it and end only when their own work does: a slice that serves a nested host wait (`owner === null` with waiters on the stack), and a nested run owned by a background
   * thread (host code called back into Java: toString() from String.valueOf, ...). Neither is preempted by an idle main thread, which is not a thread with frames to resume. Android's main thread
   * runs a due message at once, so after EVENT_GRACE_MS of host time the run yields (sets `starved`) and the caller serves the events (serviceEvents). The grace keeps short callbacks from being
   * interleaved with main-thread work that might contend for a monitor the buried thread holds. The main thread's own runs never yield (host events assume they are not interleaved mid-event).
   */
  hostEventsStarved(owner) {
    if (owner === null ? this.waitingNested.size === 0 : (owner === this.main || owner.state === 'blocked')) return false;
    const delay = this.servableEventDelay();
    if (delay !== 0) { this.dueSince = 0; return false; }
    const now = performance.now();
    if (!this.dueSince) { this.dueSince = now; return false; }
    return (this.starved = now - this.dueSince >= EVENT_GRACE_MS);
  }
  /** True when the innermost nested host wait (the only one whose JavaScript stack is on top) can continue. */
  innermostNestedReady() { let innermost = null; for (const thread of this.waitingNested) innermost = thread; return innermost !== null && innermost.state === 'runnable'; }

  /**
   * Fairness for the host event queue. A run whose owner is blocked (a wait inside an event, a nested host call) keeps switching between the threads that can run; the queued host events
   * (main-looper messages, posted tasks) used to be served only when NO thread was runnable, so one thread that never stops running starved them for good. At each thread switch the events that
   * are already due run, the same way the idle path runs them (a runnable thread is preempted for them: see hasOtherRunnable).
   */
  serviceEvents() {
    this.starved = false; this.dueSince = 0;
    const platform = this.rt.platform, delay = this.servableEventDelay();
    if (delay === null || delay === undefined || delay > 0) return;
    if (!this.mayServeEvents()) return;
    const previous = this.rt.thread; this.rt.thread = this.mainThread();
    try { const processed = this.serveEvents(platform); if (processed) { this.stats.events += processed; this.quietIdles = 0; } } finally { this.rt.thread = previous; }
  }
  /**
   * Main is parked in a wait: a contended monitor, a class another thread initializes, Object.wait, park, sleep, join, a latch, Future.get, runBlocking. On Android a waiting main
   * thread runs nothing; its Handler messages, coroutine continuations on Dispatchers.Main, View.post Runnables, frames and traversals wait until it is back in its Looper. The
   * lab serves only its own host tasks on top of it (looper-host.js hostOnly: what other processes and threads do on a device, such as a network result or a service answer).
   * It used to serve every main-Looper message during an explicit wait, and frames during any wait: a Handler message or a frame then composed again in the middle of a
   * composition that waited (Compose: ComposeRuntimeError from CompositionImpl.drainPendingModificationsForCompositionLocked in composeInitial, "pending composition has not
   * been applied"), drew during a measure ("performMeasureAndLayout called during measure layout") and re-entered a View's draw (RenderNode "Recording currently in progress").
   * One level only: a host task served that way that blocks parks main again, and the queue waits until main is back in its Looper (serving the next one on top of it nested one
   * JavaScript run per queued task until the stack overflowed: "RangeError: Maximum call stack size exceeded" in the event pump).
   */
  mainParked() { const main = this.main; return main !== null && (main.state === 'blocked' || this.waitingNested.has(main) || this.suspendedMain !== null); }   // a suspended event is main's until it resumes, even once its wait is over
  /** The delay until an event that may be served now: while main is parked only the lab's host tasks count. */
  servableEventDelay() { const platform = this.rt.platform; return this.mainParked() && platform.nextParkedEventDelay ? platform.nextParkedEventDelay() : platform.nextEventDelay?.(); }
  mayServeEvents() { return !(this.parkedServing > 0 && this.mainParked()); }
  serveEvents(platform) {
    const parked = this.mainParked(); if (parked) this.parkedServing = (this.parkedServing ?? 0) + 1;
    try { return platform.drainEvents?.(this.rt)?.processed ?? 0; } finally { if (parked) this.parkedServing--; }
  }
  /**
   * A wait of `thread` that only one thread can end (Blocked.holder: the thread running the <clinit> it needs, the owner of the monitor it enters) while that thread is suspended
   * under a run on the JavaScript stack (nestedDepth > 0): only the run of `thread`, which is on top, can be continued now, and it waits for the other one. A device runs both
   * threads in parallel; here neither can go on, so the wait ends with an explicit error naming both instead of serving events and threads on top of it without end.
   */
  checkNestedDeadlock(thread) {
    const blocked = thread.blocked, holder = blocked?.holder?.() ?? null;
    if (holder === null || holder === thread || !(holder.nestedDepth > 0)) return;
    const what = blocked.what?.() ?? null, name = text => String(text).replace(/^L/, '').replace(/;->/, '.');
    const siteOf = t => { const site = t.nestedSites?.at(-1); return site ? name(site) : 'a host call that ran Java'; };
    throw new APKError(`Deadlock in nested host calls: ${thread.name} waits (${blocked.reason}${what ? ` of ${String(what).replace(/^L|;$/g, '').replaceAll('/', '.')}` : ''}) inside ${siteOf(thread)} for ${holder.name}, whose run is suspended beneath it on the JavaScript stack inside ${siteOf(holder)}: ${holder.name} goes on only once the run of ${thread.name} returns, and that run returns only once ${holder.name} goes on (threads: ${this.describe()})`, { kind: 'cooperative-deadlock', waiter: thread.name, holder: holder.name, reason: blocked.reason });
  }
  /**
   * The main thread waiting without a deadline in a nested host call (it cannot return to the event loop: a native frame or host code is beneath it) while the only work left
   * is threads that sleep and wake on timers: the clock is skipped from one timer to the next, the other threads run their periodic loops, and the wait never ends -- a
   * hang of the page and of the event pump. Once MAIN_NESTED_SKIP_LIMIT_MS of virtual time has been skipped in such a wait (an Android device declares an ANR after 5 s
   * of a blocked main thread and ends a process whose Application.onCreate does not finish), the run ends with an explicit report naming the wait and the threads.
   */
  checkEndlessMainWait(thread, blocked, skipStart, started) {
    if (thread !== this.main || Number.isFinite(blocked.deadline) || this.stats.skippedMs - skipStart <= MAIN_NESTED_SKIP_LIMIT_MS) return;
    let what = ''; try { const target = blocked.blocker ?? thread.blocker; if (target) what = ` on a ${String(this.rt.typeOf(target)).replace(/^L|;$/g, '').replaceAll('/', '.')}`; } catch { /* not inspectable */ }
    const active = this.threads.filter(t => t !== thread && (t.state === 'runnable' || (t.state === 'blocked' && Number.isFinite(t.blocked?.deadline)))).slice(0, 6).map(t => `${t.name} (${t.state === 'runnable' ? 'runnable' : t.blocked.reason})`);
    throw new APKError(`Main thread wait that cannot end: main waits (${blocked.reason}${what}, no deadline) inside a nested host call, and in ${Math.round((this.stats.skippedMs - skipStart) / 1000)} s of virtual time (${Math.round(performance.now() - started)} ms of host time) only timer-driven threads ran (${active.join(', ') || 'none'}); nothing else can wake it. On a device the main thread would be reported as not responding (ANR)`, { kind: 'cooperative-deadlock', wait: blocked.reason });
  }
  /** What to do when nothing is runnable: run due platform events, skip the clock to the earliest deadline, or report the deadlock. `owner` is the blocked loop owner. */
  idle(earliest, why) {
    const platform = this.rt.platform;
    if (this.rt.monitor?.active) this.rt.monitor.tick();   // a nested wait that keeps skipping the virtual clock and running events still ends with the operation budget
    const real = this.rt.wasm?.realThreads;
    if (real && real.activeCount > 0) {
      real.waitSync(10);
      this.wake();
      return;
    }
    // Readiness can change asynchronously now (a network worker thread writes shared memory while this run loop is deciding): look once more before concluding that nothing can run.
    // A wake-up seen here returns to the caller's loop, whoever it woke: the loop's own owner (parked in a run loop with an owner, nestedDepth > 0 and not a nested wait) is not
    // in the checks below, and a network read whose response ended during this wake() (its ready() refreshes the exchange) left network.pending at 0 -- concluding "deadlock"
    // then was a race the response's timing decided (seen with the synchronous bridge under load).
    let woken = this.stats.wakeups;
    this.wake(); if (this.stats.wakeups !== woken || this.threads.some(thread => thread.state === 'runnable' && (this.held === null || !this.held.has(thread)) && !this.idleMain(thread) && (thread.nestedDepth === 0 || this.waitingNested.has(thread)))) return;
    const serve = this.mayServeEvents();
    const processed = serve ? this.serveEvents(platform) : 0;
    if (processed) { this.stats.events += processed; this.quietIdles = 0; return; }
    const network = this.rt.network;
    if (network && network.pending > 0) {
      // Exchanges are in flight but this run loop sits on the JavaScript stack of host code (a class initializer, a native that called back into Java): it cannot return to the
      // event loop to let the response arrive. A synchronous network worker can wait here; without one the situation is reported instead of skipping time.
      if (network.syncWait?.(this)) return;
      throw new APKError(`Network wait in a frame that cannot suspend: ${why}. ${network.pending} exchange(s) are in flight and the VM is inside a nested host call, so it cannot yield to the browser event loop (threads: ${this.describe()})`, { kind: 'network-would-block' });
    }
    woken = this.stats.wakeups;
    this.wake(); if (this.stats.wakeups !== woken || this.threads.some(thread => thread.state === 'runnable' && (this.held === null || !this.held.has(thread)) && thread.nestedDepth === 0 && !this.idleMain(thread))) return;   // same race, after the platform events ran
    const delay = serve ? (this.servableEventDelay() ?? null) : null, now = this.clock.now();   // queued messages that may not run now (see mayServeEvents) are no wake-up for this wait
    const next = Math.min(earliest === Infinity ? Infinity : Math.max(0, earliest - now), delay === null ? Infinity : delay);
    if (next === Infinity) throw new APKError(`Deadlock: ${why}; no thread is runnable and no timer or event is pending${serve ? '' : ' (main-Looper messages are queued, but the main thread is blocked inside a message that ran during its own wait: they run only when main is back in its Looper)'} (threads: ${this.describe()})`, { kind: 'cooperative-deadlock' });
    // Time may only be skipped to a wake-up that can lead somewhere. Threads that merely re-park on a timer (an idle pool worker's keep-alive) wake, find nothing and sleep again
    // forever; when that is all that happens, virtual time advances without end while the waiter never gets what it needs. That is a deadlock, reported as one.
    if (++this.quietIdles > QUIET_IDLE_LIMIT) throw new APKError(`Deadlock: ${why}; ${this.quietIdles} consecutive idle rounds advanced the clock by ${Math.round(this.stats.skippedMs - (this.quietSkipStart ?? 0))} ms without an event, a network response or a thread completing a wait (threads: ${this.describe()})`, { kind: 'cooperative-deadlock' });
    if (this.quietIdles === 1) this.quietSkipStart = this.stats.skippedMs;
    this.stats.idles++; this.stats.skippedMs += next; this.clock.skip(next);
  }
  /**
   * Garbage-collector roots held by the scheduler: calls visit(value) for every Java value a thread keeps alive that is not in the heap's own tables -- thread objects,
   * handler/target/uncaught-handler/context-loader references, every frame's registers, return value, result and pending exception, the `args` of host continuations
   * (Invoke), and the `roots` a parked Blocked declares. Monitors (rt.monitors: id -> {owner}) and Object.wait waiter lists live on heap objects and are not repeated here.
   * Host closures (Invoke.then/onError, Blocked.finish) cannot be inspected: a native that captures a Java value in one must list it in `roots` / the Invoke args.
   */
  enumerateRoots(visit) {
    const each = values => { for (const value of values) if (value !== undefined && value !== null && typeof value === 'object') visit(value); };
    for (const thread of this.threads) {
      each([thread.javaObject, thread.target, thread.handler, thread.uncaught, thread.contextLoader, thread.blocker, thread.looper, thread.guardPolicy, thread.lastOutcome, thread.waitingOn, thread.driver]);
      if (thread.blocked) each(thread.blocked.roots ?? []);
      for (const frame of thread.frames) {
        if (frame.cont) { each(frame.cont.args ?? []); each(frame.cont.roots ?? []); continue; }
        each(frame.regs); each([frame.rv, frame.result, frame.pendingException]);
      }
    }
  }
  describe() { return JSON.stringify(this.stats) + ' ' + this.threads.map(thread => `${thread.name}:${thread.state}${thread.blocked ? '(' + thread.blocked.reason + (Number.isFinite(thread.blocked.deadline) ? ', prazo em ' + Math.round(thread.blocked.deadline - this.clock.now()) + ' ms' : ', sem prazo') + (thread.blocker ? ', espera ' + String(this.rt.typeOf(thread.blocker)).replace(/^L|;$/g, '') : '') + ')' : ''}${thread.nestedDepth ? '@host' : ''}`).join(', '); }

  /**
   * A native returned Blocked to a caller that cannot suspend (host code on the JavaScript stack). Waits by running other threads and events until it is ready; a wait
   * whose waker is stuck beneath this stack raises the deadlock error instead of hanging.
   */
  resolveNested(blocked) {
    // The thread may already be parked in a wait of its own (host code running as the main thread while main waits: a host task of the event pump, a callback while main
    // is suspended): this wait is the host code's, on top of it. The parked one is kept aside and put back when this one is over, as a nested run keeps it (WasmEngine.runNested);
    // replacing it and then clearing it lost it: the thread resumed as if its own wait had ended (on the core a host-step wait then had no Blocked to finish).
    const parkedThread = this.rt.thread, parked = parkedThread.blocked !== null || parkedThread.coreWait ? { blocked: parkedThread.blocked, state: parkedThread.state, timedOut: parkedThread.timedOut, coreWait: parkedThread.coreWait } : null;
    if (parked !== null) parkedThread.coreWait = null;
    try { return this.#resolveNested(blocked); }
    finally { if (parked !== null) { parkedThread.blocked = parked.blocked; parkedThread.state = parked.state; parkedThread.timedOut = parked.timedOut; parkedThread.coreWait = parked.coreWait; } }
  }
  #resolveNested(blocked) {
    for (;;) {
      const thread = this.rt.thread;
      thread.blocked = blocked; thread.state = 'blocked'; thread.nestedBlock = true; this.waitingNested.add(thread);
      let timedOut = false;
      try {
        let idleRounds = 0; const skipStart = this.stats.skippedMs, started = performance.now();
        const pins = this.rt.wasm?.pins, mark = pins?.length ?? 0;
        for (;;) {
          if (pins && pins.length > mark) pins.length = mark;   // a finished turn's handles (CoreThreads.waitFor: the pins of a host call that waits do not grow with every turn)
          const real = this.rt.wasm?.realThreads; if (real) real.drain();
          const earliest = this.wake();
          if (thread.state === 'runnable') { timedOut = thread.timedOut; break; }
          this.checkNestedDeadlock(thread);
          const { thread: next } = this.pick(thread, null);
          if (next) { this.rt.runThreads(); this.serviceEvents(); idleRounds = 0; continue; }
          this.idle(earliest, `${thread.name} is waiting (${blocked.reason}) and cannot be woken: the threads that could do it are suspended below this host call`);
          if (real && real.activeCount > 0) { idleRounds = 0; continue; }
          if (++idleRounds > 100000) throw new APKError(`Deadlock: ${thread.name} waited ${idleRounds} idle rounds (${blocked.reason})`, { kind: 'cooperative-deadlock' });
          this.checkEndlessMainWait(thread, blocked, skipStart, started);
        }
      } finally { this.waitingNested.delete(thread); thread.nestedBlock = false; this.rt.thread = thread; }
      thread.state = 'runnable'; thread.blocked = null;
      const result = blocked.finish(timedOut);
      if (!(result instanceof Blocked)) return result;
      blocked = result;
    }
  }
}
