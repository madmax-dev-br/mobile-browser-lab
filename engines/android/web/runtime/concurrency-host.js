import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { createHostRegistry } from './host-contract.js?v=c69b9d5d6e0e';
import { Blocked, VMThread, defineWaitKind, waitFromData, deadlineData, javaId, javaRef } from './scheduler.js?v=c69b9d5d6e0e';
import { Invoke } from './interpreter.js?v=c69b9d5d6e0e';
import { GC_ROOTS } from './heap-gc.js?v=c69b9d5d6e0e';

// Cooperative threads for the single-threaded VM.
//
// Model (documented limits, not hidden): a Thread or a pool worker is a *task on the VM event loop*. start()/execute() never run user code
// synchronously: the body is queued (platform.queueTask) and runs to completion after the current event, with Thread.currentThread() set to
// the Thread object that owns it (distinct object, id and name; named by the ThreadFactory). There is no preemption: a task that must wait
// for another one (Thread.join, Future.get, CountDownLatch.await, awaitTermination, sleep) runs the queued tasks inline until its condition
// holds ("help scheduling"); if nothing can make progress it fails with an explicit deadlock error instead of hanging. Pool workers never
// block on their queue: an idle worker is a parked Thread that the pool re-schedules when work arrives.
// Contract references: java.util.concurrent.ThreadPoolExecutor / FutureTask / Executors / BlockingQueue, java.lang.Thread (android-13.0.0_r1 libcore).

const THREAD = 'Ljava/lang/Thread;', RUNNABLE = 'Ljava/lang/Runnable;', CALLABLE = 'Ljava/util/concurrent/Callable;', OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;', THROWABLE = 'Ljava/lang/Throwable;';
const TPE = 'Ljava/util/concurrent/ThreadPoolExecutor;', AES = 'Ljava/util/concurrent/AbstractExecutorService;', STPE = 'Ljava/util/concurrent/ScheduledThreadPoolExecutor;', FUTURE_TASK = 'Ljava/util/concurrent/FutureTask;', SCHEDULED_TASK = 'Ljava/util/concurrent/ScheduledThreadPoolExecutor$ScheduledFutureTask;';
const FACTORY = 'Ljava/util/concurrent/ThreadFactory;', UNIT = 'Ljava/util/concurrent/TimeUnit;', QUEUE = 'Ljava/util/concurrent/BlockingQueue;', HANDLER = 'Ljava/util/concurrent/RejectedExecutionHandler;';
const UEH = 'Ljava/lang/Thread$UncaughtExceptionHandler;', EXECUTORS = 'Ljava/util/concurrent/Executors;', DEFAULT_FACTORY = 'Ljava/util/concurrent/Executors$DefaultThreadFactory;', WORKER = 'Ljava/util/concurrent/ThreadPoolExecutor$Worker;';
const COLLECTION = 'Ljava/util/Collection;', LIST = 'Ljava/util/List;';

// The waits of this host as data (src/scheduler.js defineWaitKind; docs/SNAPSHOT-RESTORE.md stage 3): each park below builds its Blocked from a descriptor through
// waitFromData, and the same descriptor makes the same closures again. Threads and the pool are named by their Java objects' ids, deadlines are values of the VM clock.
const threadOf = (r, id) => r.object(javaRef(r, id)).thread;
const interruptedWait = (r, st) => () => { if (st.interrupted) { st.interrupted = false; r.throwJava('Ljava/lang/InterruptedException;', null); } };
// LockSupport.park/parkNanos/parkUntil: until the thread's permit (unpark), an interrupt or the deadline; the permit is consumed on return
defineWaitKind('LockSupport.park', (r, _thread, data) => { const st = threadOf(r, data.thread); return { ready: () => st.permit, interruptible: true, finish: () => { st.permit = false; } }; });
// Thread.sleep: only the deadline or an interrupt ends it; an interrupt throws InterruptedException and clears the flag
defineWaitKind('Thread.sleep', (r, _thread, data) => { const st = threadOf(r, data.thread); return { ready: () => false, interruptible: true, finish: interruptedWait(r, st) }; });
// Thread.join: until the target thread ends (or the deadline); an interrupt of the waiter throws InterruptedException
defineWaitKind('Thread.join', (r, _thread, data) => { const target = threadOf(r, data.target), me = threadOf(r, data.thread); return { ready: () => target.finished, interruptible: true, finish: interruptedWait(r, me) }; });
// A ThreadPoolExecutor's idle worker: until a task is queued or handed to it, or the pool shuts down; a surplus worker whose keep-alive (`keep`, ms; null: none) elapsed retires
defineWaitKind('ThreadPoolExecutor idle worker', (r, _thread, data) => {
  const p = r.object(javaRef(r, data.pool)).pool, worker = p?.workers.find(w => w.thread?.ref === data.worker);
  if (worker === undefined) throw new APKError(`A ThreadPoolExecutor idle worker's wait names worker thread ${data.worker}, which pool ${data.pool} does not have`, { kind: 'wait-kind' });
  return { ready: () => p.queue.length > 0 || p.shutdown || worker.first !== null, interruptible: false,
    finish: () => { if (worker.first === null && !p.queue.length && !p.shutdown && data.keep !== null) worker.expired = true; } };   // keep-alive elapsed: a surplus worker retires; a hand-off (execute) wakes it with its task
});

export function createConcurrencyHost(platform) {
  const registry = createHostRegistry(), { def, type } = registry;
  const vcall = (r, receiver, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, r.argumentWords(parameters, args, { receiver }), 'virtual');
  const scall = (r, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, r.argumentWords(parameters, args), 'static');
  const newObject = (r, owner, parameters, args) => { const ref = r.allocate(owner); r.dispatch({ owner, name: '<init>', parameters, result: 'V', signature: `(${parameters.join('')})V` }, r.argumentWords(parameters, args, { receiver: ref }), 'direct'); return ref; };
  const jtype = (r, ref) => r.object(ref).type;
  const throwNew = (r, owner, message = null) => r.throwJava(owner, message);
  const isThrowable = (r, error, owner) => error?.value && r.isSubtype(r.typeOf(error.value), owner);

  // ---- waiting ------------------------------------------------------------------------------------------------------------------------------
  // Blocking natives that an interpreter call site can park return a Blocked (see scheduler.js). The host-side helpers below are for code that waits from inside a
  // JavaScript call: they let the other threads and the event queue run until the condition holds (or the timeout passes), and report a deadlock when nothing can.
  let nextThreadNumber = 0, nextId = 2n, poolNumber = 0;
  /** Waits (bounded by `timeoutMs`) for done(); false = timeout. A wait that nothing can ever end raises the scheduler's deadlock error. */
  function helpUntil(r, done, timeoutMs = Infinity, reason = 'host wait') {
    if (done()) return true;
    const deadline = timeoutMs === Infinity ? Infinity : platform.clock.now() + timeoutMs;
    r.scheduler.resolveNested(new Blocked({ ready: done, deadline, reason }));
    return done();
  }
  const waitFor = (r, what, done, timeoutMs = Infinity) => {
    if (helpUntil(r, done, timeoutMs, what)) return true;
    if (timeoutMs !== Infinity) return false;
    throw new APKError(`Deadlock: ${what} can never complete -- no runnable task remains in the scheduler`, { kind: 'cooperative-deadlock' });
  };
  const block = (r, { reason, ready, timeoutMs = Infinity, interruptible = true, finish }) => new Blocked({ reason, ready, deadline: timeoutMs === Infinity ? Infinity : platform.clock.now() + timeoutMs, interruptible, finish });

  // ---- java.lang.Thread ---------------------------------------------------------------------------------------------------------------------
  type(THREAD, OBJECT, [RUNNABLE], { allocatable: true });
  type('Ljava/lang/ThreadGroup;', OBJECT, [UEH], { allocatable: true }); type('Ljava/lang/IllegalThreadStateException;', 'Ljava/lang/IllegalArgumentException;'); type(UEH, OBJECT); registry.interfaces.set(UEH, []);
  let current = null;
  // The default uncaught-exception handler of a process: RuntimeInit installs KillApplicationHandler before app code runs. Libraries chain to it (Thread.getDefaultUncaughtExceptionHandler() at install time).
  const KILL = 'Lcom/android/internal/os/RuntimeInit$KillApplicationHandler;';
  const defaultOf = r => r.defaultUncaughtHandler === undefined ? (r.defaultUncaughtHandler = r.allocate(KILL)) : r.defaultUncaughtHandler;
  const nullish = v => v === null || v === undefined || v === 0;
  const mainThread = r => {
    r.mainThread ??= r.makeObject(THREAD); const o = r.object(r.mainThread);
    if (!o.thread) { const t = r.scheduler.mainThread(); t.javaObject = r.mainThread; o.thread = t; }
    return r.mainThread;
  };
  const state = (r, ref) => {
    const o = r.object(ref);
    if (!o.thread) {
      if (ref.ref === mainThread(r).ref) return o.thread;
      o.thread = new VMThread(`Thread-${nextThreadNumber++}`, ref, nextId++);
    }
    return o.thread;
  };
  // Thread.currentThread(): the green thread being run, or the pool thread a host executor task is running on behalf of.
  const currentThread = r => {
    const running = r.thread;
    if (running && running !== r.scheduler.main && running.javaObject) return running.javaObject;
    return current ?? mainThread(r);
  };
  // A new Thread inherits the creating thread's InheritableThreadLocal values, each through childValue() (Thread.init -> ThreadLocal.createInheritedMap).
  const inheritLocals = (r, child) => {
    if (!r.inheritableLocals?.size) return;
    const parent = currentThread(r);
    for (const local of [...r.inheritableLocals]) {
      let values; try { values = r.object(local).threadLocalValues; } catch { r.inheritableLocals.delete(local); continue; }
      if (!values?.has(parent.ref)) continue;
      values.set(child.ref, r.dispatch({ owner: r.typeOf(local), name: 'childValue', parameters: [OBJECT], result: OBJECT, signature: `(${OBJECT})${OBJECT}` }, [local, values.get(parent.ref)], 'virtual'));
    }
  };
  // ---- java.lang.ThreadGroup: "system" > "main"; a thread belongs to the group it was created in (its creator's), and its default uncaught-exception handler is that group ----------------
  const GROUP = 'Ljava/lang/ThreadGroup;';
  const groupState = (r, g) => r.object(g).group;
  const registerGroup = (r, g) => { (r.threadGroups ??= []).push(g); return g; };   // every ThreadGroup object, for activeGroupCount / enumerate(ThreadGroup[])
  const systemGroup = r => (r.systemThreadGroup ??= registerGroup(r, (() => { const g = r.allocate(GROUP); r.object(g).group = { name: 'system', parent: null, maxPriority: 10, daemon: false }; return g; })()));
  const mainGroup = r => (r.mainThreadGroup ??= registerGroup(r, (() => { const g = r.allocate(GROUP); r.object(g).group = { name: 'main', parent: systemGroup(r), maxPriority: 10, daemon: false }; return g; })()));
  const init = (r, self, target, name, group = null) => {
    const st = state(r, self); st.target = target ?? null; if (name !== undefined && name !== null) st.name = r.stringCharacters(name);
    st.group = group ?? (current ? state(r, current).group : null) ?? mainGroup(r); inheritLocals(r, self);
    st.contextLoader = contextLoaderOf(r, r.thread ?? r.scheduler.mainThread());   // Thread.init: contextClassLoader = parent.getContextClassLoader() (the creating thread's)
  };
  def(THREAD, '<init>', '()V', (r, _m, [self]) => init(r, self, null));
  def(THREAD, '<init>', `(${RUNNABLE})V`, (r, _m, [self, t]) => init(r, self, t));
  def(THREAD, '<init>', `(${RUNNABLE}${STRING})V`, (r, _m, [self, t, n]) => init(r, self, t, n ?? r.throwJava('Ljava/lang/NullPointerException;', 'name == null')));
  def(THREAD, '<init>', `(${STRING})V`, (r, _m, [self, n]) => init(r, self, null, n ?? r.throwJava('Ljava/lang/NullPointerException;', 'name == null')));
  def(THREAD, '<init>', `(Ljava/lang/ThreadGroup;${RUNNABLE}${STRING})V`, (r, _m, [self, g, t, n]) => init(r, self, t, n, nullish(g) ? null : g));
  def(THREAD, '<init>', `(Ljava/lang/ThreadGroup;${RUNNABLE}${STRING}J)V`, (r, _m, [self, g, t, n]) => init(r, self, t, n, nullish(g) ? null : g));
  def(THREAD, '<init>', `(Ljava/lang/ThreadGroup;${STRING})V`, (r, _m, [self, g, n]) => init(r, self, null, n, nullish(g) ? null : g));
  def(THREAD, '<init>', `(Ljava/lang/ThreadGroup;${RUNNABLE})V`, (r, _m, [self, g, t]) => init(r, self, t, undefined, nullish(g) ? null : g));
  def(THREAD, 'run', '()V', (r, _m, [self]) => { const t = state(r, self).target; if (t !== null) return new Invoke(RUNNABLE_RUN, [t], 'virtual'); });   // a continuation: a target that blocks parks only this thread
  function runThread(r, ref) {
    const st = state(r, ref), previous = current; current = ref; r.threadIdentityChanged();
    try { vcall(r, ref, THREAD, 'run', [], 'V'); }
    catch (error) { if (!(error instanceof Object) || !error.value) throw error; uncaught(r, ref, error.value); }
    finally { current = previous; r.threadIdentityChanged(); if (!st.keepAlive) { st.finished = true; } }
  }
  /** Thread.dispatchUncaughtException: the thread's own handler, else its ThreadGroup. */
  function uncaughtInvoke(r, ref, throwable) {
    const st = state(r, ref), handler = st.handler ?? st.group ?? mainGroup(r);
    try { r.noteUncaught(st.name, throwable); } catch { /* diagnostics only */ }
    r.record(`RUNTIME uncaught exception in thread "${st.name}": ${r.typeOf(throwable)}: ${r.object(throwable).message ?? ''}`);
    return new Invoke({ owner: UEH, name: 'uncaughtException', parameters: [THREAD, THROWABLE], result: 'V', signature: `(${THREAD}${THROWABLE})V` }, [handler, ref, throwable], 'virtual', null, error => { try { if (error?.value) r.noteHandlerFailure(st.name, error.value); } catch { /* diagnostics only */ } return undefined; });   // an exception the handler throws is ignored, as in Java -- but recorded
  }
  // Logcat shows a fatal/uncaught exception as a header line plus the full stack trace (the trace ring keeps its one-line form); never fails the exception path.
  const logThrowable = (r, level, tag, header, throwable) => { if (!r.logEntry) return; let lines; try { lines = r.platform.throwableTraceLines(r, throwable); } catch { lines = [`${r.typeOf(throwable)}: ${r.object(throwable).message ?? ''}`]; } r.logEntry(level, tag, `${header}\n${lines.join('\n')}`); };
  const uncaught = (r, ref, throwable) => r.finishHostStep(uncaughtInvoke(r, ref, throwable));
  function fatal(r, ref, throwable) {
    try { r.noteUncaught(state(r, ref).name, throwable); if (r.strictCrash) r.appCrash = { thread: state(r, ref).name, ...r.describeThrowable(throwable), phase: r.monitor?.op?.name ?? null, atMs: Math.round(platform.clock.now()) }; } catch { /* diagnostics only */ }
    r.record(`LOG E AndroidRuntime: FATAL EXCEPTION: ${state(r, ref).name}: ${r.typeOf(throwable)}: ${r.object(throwable).message ?? ''}`, true);
    logThrowable(r, 'E', 'AndroidRuntime', `FATAL EXCEPTION: ${state(r, ref).name}\nProcess: ${r.platform?.packageName ?? ''}, PID: ${r.platform?.virtualProcess?.pid ?? 0}`, throwable);
    if (!r.strictCrash) { try { r.noteTolerated(state(r, ref).name, throwable); } catch { /* diagnostics only */ } return undefined; }   // tolerant mode: never silent (see the Resumo), but the app and the other threads keep running
    const crash = new APKError(`Uncaught exception in thread "${state(r, ref).name}": ${r.typeOf(throwable)}${r.object(throwable).message ? ': ' + r.object(throwable).message : ''}`, { kind: 'uncaught-thread-exception' }); crash.vmFatal = true; throw crash;
  }
  // Thread.start(): a real green thread. Its first frame is the DEX run() (a Thread subclass override, or the Runnable target) so the body can park and resume.
  const THREAD_RUN = { owner: THREAD, name: 'run', parameters: [], result: 'V', signature: '()V' }, RUNNABLE_RUN = { owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' };
  def(THREAD, 'start', '()V', (r, _m, [self]) => {
    const st = state(r, self); if (st.started) throwNew(r, 'Ljava/lang/IllegalThreadStateException;');
    st.javaObject = self;
    r.uncaughtHook ??= (thread, error) => { if (!error?.value) throw error; return uncaughtInvoke(r, thread.javaObject, error.value); };
    r.scheduler.start(st, (rt, thread) => {
      if (thread.began) { if (thread.lastOutcome?.error) throw thread.lastOutcome.error; return undefined; }   // run() ended: an exception reaches the uncaught handler
      thread.began = true;
      const override = rt.resolveInvoke(THREAD_RUN, [self], 'virtual', null);
      if (override.kind === 'definition' && override.definition.code) return rt.dispatch(THREAD_RUN, [self], 'virtual', null, true);
      return st.target === null ? undefined : rt.dispatch(RUNNABLE_RUN, [st.target], 'virtual', null, true);
    });
  });
  def(THREAD, 'currentThread', `()${THREAD}`, r => currentThread(r), { static: true });
  def(THREAD, 'getName', `()${STRING}`, (r, _m, [self]) => state(r, self).name);
  def(THREAD, 'setName', `(${STRING})V`, (r, _m, [self, n]) => { state(r, self).name = n === null ? throwNew(r, 'Ljava/lang/NullPointerException;', 'name == null') : r.stringCharacters(n); });
  def(THREAD, 'getId', '()J', (r, _m, [self]) => state(r, self).id); def(THREAD, 'threadId', '()J', (r, _m, [self]) => state(r, self).id);
  // Thread.getStackTrace / getAllStackTraces (libcore): the Java frames of a live thread, innermost first; a thread that is not started or has terminated has an empty trace. The calling thread's own
  // trace starts with the two frames ART reports for the call itself (VMStack.getThreadStackTrace, Thread.getStackTrace).
  const STE = 'Ljava/lang/StackTraceElement;';
  const element = (r, cls, method) => { const e = r.makeObject(STE); r.object(e).ste = { cls, method, file: null, line: -1 }; return e; };
  const traceOf = (r, thread, own) => {
    const list = [];
    if (own) list.push(element(r, 'dalvik.system.VMStack', 'getThreadStackTrace'), element(r, 'java.lang.Thread', 'getStackTrace'));
    if (thread.started && !thread.finished) for (let i = thread.frames.length - 1; i >= 0 && list.length < 1024; i--) { const method = thread.frames[i].method; if (method) list.push(element(r, method.owner.slice(1, -1).replace(/\//g, '.'), method.name)); }
    const array = r.newArray(`[${STE}`, list.length); r.array(array).elements = list; return array;
  };
  def(THREAD, 'getStackTrace', `()[${STE}`, (r, _m, [self]) => traceOf(r, state(r, self), state(r, self) === state(r, currentThread(r))));
  def(THREAD, 'getAllStackTraces', '()Ljava/util/Map;', r => {
    const map = r.allocate('Ljava/util/HashMap;'); r.dispatch({ owner: 'Ljava/util/HashMap;', name: '<init>', parameters: [], result: 'V', signature: '()V' }, [map], 'direct');
    const me = state(r, currentThread(r)); mainThread(r);
    for (const thread of [...r.scheduler.threads]) {
      if (!thread.javaObject || !thread.started || thread.finished) continue;
      r.dispatch({ owner: 'Ljava/util/HashMap;', name: 'put', parameters: [OBJECT, OBJECT], result: OBJECT, signature: `(${OBJECT}${OBJECT})${OBJECT}` }, [map, thread.javaObject, traceOf(r, thread, thread === me)], 'virtual');
    }
    return map;
  }, { static: true });
  def(THREAD, 'isAlive', '()Z', (r, _m, [self]) => { const st = state(r, self); return st.started && !st.finished ? 1 : 0; });
  // Runtime.addShutdownHook/removeShutdownHook (libcore ApplicationShutdownHooks): same argument checks; hooks are held (GC-rooted) but never
  // started, because this VM has no process exit. Android itself does not promise to run them when an app process is killed.
  const RUNTIME = 'Ljava/lang/Runtime;', shutdownHooks = new Map();
  def(RUNTIME, 'addShutdownHook', `(${THREAD})V`, (r, _m, [, hook]) => {
    if (hook === null) throwNew(r, 'Ljava/lang/NullPointerException;', 'hook');
    const st = state(r, hook);
    if (st.started) throwNew(r, 'Ljava/lang/IllegalArgumentException;', 'Hook already running');
    if (shutdownHooks.has(hook.ref)) throwNew(r, 'Ljava/lang/IllegalArgumentException;', 'Hook previously registered');
    shutdownHooks.set(hook.ref, hook); r.record(`RUNTIME shutdown hook registered: ${st.name} (held; this VM has no process exit to run it)`);
  });
  def(RUNTIME, 'removeShutdownHook', `(${THREAD})Z`, (r, _m, [, hook]) => {
    if (hook === null) throwNew(r, 'Ljava/lang/NullPointerException;', 'hook');
    return shutdownHooks.delete(hook.ref) ? 1 : 0;
  });
  def(THREAD, 'isDaemon', '()Z', (r, _m, [self]) => state(r, self).daemon ? 1 : 0);
  def(THREAD, 'setDaemon', '(Z)V', (r, _m, [self, d]) => { const st = state(r, self); if (st.started && !st.finished) throwNew(r, 'Ljava/lang/IllegalThreadStateException;'); st.daemon = !!d; });
  def(THREAD, 'getPriority', '()I', (r, _m, [self]) => state(r, self).priority);
  def(THREAD, 'setPriority', '(I)V', (r, _m, [self, p]) => { if (p < 1 || p > 10) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); state(r, self).priority = p; }); // recorded, never enforced: there is no preemptive scheduler
  // Thread.interrupt() (libcore Thread.java): when a java.nio channel operation is in progress its Interruptible blocker is told, which closes the channel
  // (ClosedByInterruptException) -- AbstractInterruptibleChannel.begin()/end() register it through the hidden Thread.blockedOn.
  def(THREAD, 'interrupt', '()V', (r, _m, [self]) => {
    const st = state(r, self), blocker = st.blocker ?? null; if (st.finished) return;   // interrupt0 of a thread that has exited finds no native Thread (ART): nothing to set
    st.interrupted = true;
    if (blocker !== null && blocker !== 0) r.dispatch({ owner: 'Lsun/nio/ch/Interruptible;', name: 'interrupt', parameters: [THREAD], result: 'V', signature: `(${THREAD})V` }, [blocker, self], 'virtual');
  });
  def(THREAD, 'blockedOn', '(Lsun/nio/ch/Interruptible;)V', (r, _m, [self, blocker]) => { state(r, self).blocker = blocker; });
  def(THREAD, 'isInterrupted', '()Z', (r, _m, [self]) => state(r, self).interrupted ? 1 : 0);
  def(THREAD, 'interrupted', '()Z', r => { const st = state(r, currentThread(r)), was = st.interrupted; st.interrupted = false; return was ? 1 : 0; }, { static: true });
  def(THREAD, 'setUncaughtExceptionHandler', `(${UEH})V`, (r, _m, [self, h]) => { state(r, self).handler = h; });
  // A live thread always has a handler on Android: its own, else its ThreadGroup, which forwards to the default handler (apps call it: `thread.getUncaughtExceptionHandler().uncaughtException(t, e)`).
  def(THREAD, 'getUncaughtExceptionHandler', `()${UEH}`, (r, _m, [self]) => { const st = state(r, self); return st.finished ? null : st.handler ?? st.group ?? mainGroup(r); });   // Thread.exit() clears the handler and the group of a terminated thread
  def(THREAD, 'setDefaultUncaughtExceptionHandler', `(${UEH})V`, (r, _m, [h]) => { r.defaultUncaughtHandler = nullish(h) ? null : h; }, { static: true });
  def(THREAD, 'getDefaultUncaughtExceptionHandler', `()${UEH}`, r => defaultOf(r), { static: true });
  // ---- java.util.concurrent.locks.LockSupport over the cooperative scheduler: park() runs the other queued tasks until unpark()/interrupt (or, with a timeout, the
  // deadline); a park that no task can ever end raises the cooperative-deadlock error instead of hanging.
  const LOCK_SUPPORT = 'Ljava/util/concurrent/locks/LockSupport;';
  // park returns a Blocked: the thread leaves the processor until unpark(), an interrupt or the deadline (the permit is consumed on return, like LockSupport.park).
  const PARK_GRID_MS = 2;
  const parkUntil = (r, ms) => {
    if (ms < (r.stormMitigation ? 5 : 1)) ms = r.stormMitigation ? 5 : 1;   // a park shorter than a millisecond of virtual time would wake every thread of a pool in lockstep, once per host microsecond
    const self = currentThread(r), st = state(r, self);     if (st.permit || st.interrupted) { st.permit = false; return undefined; }
    if (ms < 50) { const now = platform.clock.now(); ms = Math.ceil((now + ms) / PARK_GRID_MS) * PARK_GRID_MS - now; }   // short parks end on a shared grid: a pool of idle workers wakes in one scheduler round instead of one round each
    return waitFromData(r, r.thread, { kind: 'LockSupport.park', reason: 'LockSupport.park', thread: javaId(self), deadline: ms === Infinity ? null : platform.clock.now() + ms });
  };
  def(LOCK_SUPPORT, 'park', '()V', r => parkUntil(r, Infinity), { static: true });
  def(LOCK_SUPPORT, 'park', `(${OBJECT})V`, r => parkUntil(r, Infinity), { static: true });
  def(LOCK_SUPPORT, 'parkNanos', '(J)V', (r, _m, [n]) => n > 0n ? parkUntil(r, Number(n) / 1e6) : undefined, { static: true });
  def(LOCK_SUPPORT, 'parkNanos', `(${OBJECT}J)V`, (r, _m, [, n]) => n > 0n ? parkUntil(r, Number(n) / 1e6) : undefined, { static: true });
  def(LOCK_SUPPORT, 'parkUntil', '(J)V', (r, _m, [t]) => parkUntil(r, Math.max(0, Number(t) - platform.clock.wall())), { static: true });
  def(LOCK_SUPPORT, 'parkUntil', `(${OBJECT}J)V`, (r, _m, [, t]) => parkUntil(r, Math.max(0, Number(t) - platform.clock.wall())), { static: true });
  def(LOCK_SUPPORT, 'unpark', `(${THREAD})V`, (r, _m, [thread]) => { if (thread !== null) { const st = state(r, thread); st.permit = true; r.monitor.noteUnpark(st, r.thread); } }, { static: true });

  // Thread.getContextClassLoader/setContextClassLoader: a thread starts with its creator's context loader, which for the VM's first thread is the system (app) class loader.
  const CLASS_LOADER = 'Ljava/lang/ClassLoader;';
  // A thread whose context loader was never set: the app's class loader (LoadedApk.makeApplication -> initializeJavaContextClassLoader sets it on the main thread before Application.onCreate,
  // and every thread created afterwards inherits its creator's, see init above). `undefined` is "not set" (VMThread starts with it); a loader set to null stays null, as on Android.
  const appContextLoader = r => r.applicationClassLoader ??= platform.classLoaders.createApplicationLoader(r);   // the app's PathClassLoader (not ClassLoader.getSystemClassLoader, which sees the boot layer only)
  const contextLoaderOf = (r, thread) => { if (!thread) return appContextLoader(r); if (thread.contextLoader === undefined) thread.contextLoader = appContextLoader(r); return thread.contextLoader; };
  def(THREAD, 'getContextClassLoader', `()${CLASS_LOADER}`, (r, _m, [self]) => contextLoaderOf(r, state(r, self) ?? r.scheduler.mainThread()));
  def(THREAD, 'setContextClassLoader', `(${CLASS_LOADER})V`, (r, _m, [self, loader]) => { state(r, self).contextLoader = loader; });
  def(THREAD, 'holdsLock', `(${OBJECT})Z`, (r, _m, [object]) => { if (object === null) throwNew(r, 'Ljava/lang/NullPointerException;'); return r.ownsMonitor(object) ? 1 : 0; }, { static: true });
  def(THREAD, 'yield', '()V', r => { if (r.multiThreaded) return new Blocked({ ready: () => true, reason: 'Thread.yield' }); platform.drainEvents(r, { maxEvents: 1 }); }, { static: true });
  // Thread.getState(): derived from the scheduler state (NEW, RUNNABLE, BLOCKED on a monitor, WAITING / TIMED_WAITING, TERMINATED).
  const STATE = 'Ljava/lang/Thread$State;', STATE_NAMES = ['NEW', 'RUNNABLE', 'BLOCKED', 'WAITING', 'TIMED_WAITING', 'TERMINATED'];
  type(STATE, 'Ljava/lang/Enum;', [], { allocatable: true });
  const stateConstant = (r, name) => { r.threadStates ??= new Map(); if (!r.threadStates.has(name)) { const value = r.allocate(STATE), o = r.object(value); o.enumName = name; o.enumOrdinal = STATE_NAMES.indexOf(name); r.threadStates.set(name, value); } return r.threadStates.get(name); };
  for (const name of STATE_NAMES) registry.staticField(STATE, name, STATE, r => stateConstant(r, name));
  def(STATE, 'values', `()[${STATE}`, r => { const array = r.newArray(`[${STATE}`, STATE_NAMES.length); r.array(array).elements = STATE_NAMES.map(name => stateConstant(r, name)); return array; }, { static: true });
  def(STATE, 'valueOf', `(${STRING})${STATE}`, (r, _m, [name]) => { const text = r.stringCharacters(name); if (!STATE_NAMES.includes(text)) throwNew(r, 'Ljava/lang/IllegalArgumentException;', `No enum constant java.lang.Thread.State.${text}`); return stateConstant(r, text); }, { static: true });
  def(THREAD, 'getState', `()${STATE}`, (r, _m, [self]) => {
    const st = state(r, self);
    if (st.finished) return stateConstant(r, 'TERMINATED');
    if (!st.started) return stateConstant(r, 'NEW');
    if (st.state === 'blocked' && st.blocked) return stateConstant(r, st.blocked.reason === 'monitor' ? 'BLOCKED' : st.blocked.deadline === Infinity ? 'WAITING' : 'TIMED_WAITING');
    if (st.state === 'remote' && r.wasm?.threads?.remoteState) return stateConstant(r, r.wasm.threads.remoteState(st));
    return stateConstant(r, 'RUNNABLE');
  });
  def(THREAD, 'getThreadGroup', '()Ljava/lang/ThreadGroup;', (r, _m, [self]) => { const st = state(r, self); return st.finished ? null : st.group ?? mainGroup(r); });
  // ThreadGroup.uncaughtException: the parent group first; the root group hands it to the default handler, and with none installed the process dies the way Android's does (FATAL EXCEPTION).
  def(GROUP, 'uncaughtException', `(${THREAD}${THROWABLE})V`, (r, _m, [self, thread, throwable]) => {
    const g = groupState(r, self);
    try { r.noteUncaught(state(r, thread).name, throwable); } catch { /* diagnostics only */ }   // the root of every uncaught-exception path, also when an app (a coroutine exception handler) calls it directly
    if (g.parent) return new Invoke({ owner: GROUP, name: 'uncaughtException', parameters: [THREAD, THROWABLE], result: 'V', signature: `(${THREAD}${THROWABLE})V` }, [g.parent, thread, throwable], 'virtual');
    if (defaultOf(r)) return new Invoke({ owner: UEH, name: 'uncaughtException', parameters: [THREAD, THROWABLE], result: 'V', signature: `(${THREAD}${THROWABLE})V` }, [defaultOf(r), thread, throwable], 'virtual', null, error => { try { if (error?.value) r.noteHandlerFailure(state(r, thread).name, error.value); } catch { /* diagnostics only */ } throw error; });
    // ThreadGroup.uncaughtException with no default handler: Android prints `Exception in thread "name"` and the stack to System.err and carries on
    r.record(`LOG E System.err: Exception in thread "${state(r, thread).name}" ${r.typeOf(throwable)}: ${r.object(throwable).message ?? ''}`, true);
    logThrowable(r, 'W', 'System.err', `Exception in thread "${state(r, thread).name}"`, throwable);
  });
  type(KILL, OBJECT, [UEH], { allocatable: true });
  // RuntimeInit.KillApplicationHandler: logs `FATAL EXCEPTION: <thread>` with the stack, records the app crash for the reports and ends the app run (the process dies on Android).
  def(KILL, 'uncaughtException', `(${THREAD}${THROWABLE})V`, (r, _m, [, thread, throwable]) => fatal(r, thread, throwable));   // strict: the run ends; tolerant (the default): the crash is recorded, loudly, and only the failing thread ends
  def(GROUP, '<init>', `(${STRING})V`, (r, _m, [self, n]) => { r.object(self).group = { name: nullish(n) ? null : r.stringCharacters(n), parent: current ? state(r, current).group : mainGroup(r), maxPriority: 10, daemon: false }; registerGroup(r, self); });
  def(GROUP, '<init>', `(${GROUP}${STRING})V`, (r, _m, [self, parent, n]) => {
    if (nullish(parent)) r.throwJava('Ljava/lang/NullPointerException;', 'parent == null');
    r.object(self).group = { name: nullish(n) ? null : r.stringCharacters(n), parent, maxPriority: groupState(r, parent).maxPriority, daemon: false }; registerGroup(r, self);
  });
  def(GROUP, 'getName', `()${STRING}`, (r, _m, [self]) => groupState(r, self).name);
  def(GROUP, 'getParent', `()${GROUP}`, (r, _m, [self]) => groupState(r, self).parent);
  def(GROUP, 'getMaxPriority', '()I', (r, _m, [self]) => groupState(r, self).maxPriority);
  def(GROUP, 'setMaxPriority', '(I)V', (r, _m, [self, p]) => { if (p >= 1 && p <= 10) groupState(r, self).maxPriority = Math.min(p, groupState(r, self).parent ? groupState(r, groupState(r, self).parent).maxPriority : 10); });
  def(GROUP, 'isDaemon', '()Z', (r, _m, [self]) => (groupState(r, self).daemon ? 1 : 0));
  def(GROUP, 'setDaemon', '(Z)V', (r, _m, [self, d]) => { groupState(r, self).daemon = !!d; });
  // ThreadGroup.activeCount / activeGroupCount / enumerate (libcore): the live started threads whose group is this one or, recursively, a subgroup. The threads are the
  // scheduler's (a thread belongs to the group its Thread object was created with, see Thread.<init> above); groups come from the registry of every constructed ThreadGroup.
  // activeCount counts recursively like libcore; enumerate(list) is enumerate(list, true); enumerate fills at most list.length entries and returns how many it wrote, so a caller
  // that grows its array while the count equals its size terminates as on Android.
  const inGroup = (r, group, candidate, recurse) => { for (let g = candidate, depth = 0; !nullish(g) && depth < 1024; g = groupState(r, g).parent, depth++) { if (g.ref === group.ref) return true; if (!recurse) return false; } return false; };
  const liveThreads = (r, group, recurse) => { const out = []; for (const thread of r.scheduler.threads) { if (!thread.javaObject || !thread.started || thread.finished) continue; const st = state(r, thread.javaObject); if (inGroup(r, group, st.group ?? mainGroup(r), recurse)) out.push(thread.javaObject); } return out; };
  const subGroups = (r, group, recurse) => (r.threadGroups ?? []).filter(g => g.ref !== group.ref && !nullish(groupState(r, g).parent) && inGroup(r, group, groupState(r, g).parent, recurse));
  const fill = (r, array, items) => { if (nullish(array)) r.throwJava('Ljava/lang/NullPointerException;', 'list == null'); const target = r.array(array), n = Math.min(target.elements.length, items.length); for (let i = 0; i < n; i++) target.elements[i] = items[i]; return n; };
  def(GROUP, 'activeCount', '()I', (r, _m, [self]) => liveThreads(r, self, true).length);
  // Thread.activeCount(): currentThread().getThreadGroup().activeCount(), as libcore; a thread that has finished has no group (0, as ThreadGroup is null there and the app would get an NPE)
  def(THREAD, 'activeCount', '()I', r => { const group = r.dispatch({ owner: THREAD, name: 'getThreadGroup', parameters: [], result: GROUP, signature: `()${GROUP}` }, [currentThread(r)], 'virtual'); if (group === null) throwNew(r, 'Ljava/lang/NullPointerException;'); return liveThreads(r, group, true).length; }, { static: true });
  def(GROUP, 'activeGroupCount', '()I', (r, _m, [self]) => subGroups(r, self, true).length);
  def(GROUP, 'enumerate', `([${THREAD})I`, (r, _m, [self, array]) => fill(r, array, liveThreads(r, self, true)));
  def(GROUP, 'enumerate', `([${THREAD}Z)I`, (r, _m, [self, array, recurse]) => fill(r, array, liveThreads(r, self, !!recurse)));
  def(GROUP, 'enumerate', `([${GROUP})I`, (r, _m, [self, array]) => fill(r, array, subGroups(r, self, true)));
  def(GROUP, 'enumerate', `([${GROUP}Z)I`, (r, _m, [self, array, recurse]) => fill(r, array, subGroups(r, self, !!recurse)));
  def(GROUP, 'parentOf', `(${GROUP})Z`, (r, _m, [self, other]) => { for (let g = other; !nullish(g); g = groupState(r, g).parent) if (g.ref === self.ref) return 1; return 0; });
  def(GROUP, 'toString', `()${STRING}`, (r, _m, [self]) => { const g = groupState(r, self); return `java.lang.ThreadGroup[name=${g.name},maxpri=${g.maxPriority}]`; });
  const checkInterrupt = r => { const st = state(r, currentThread(r)); if (st.interrupted) { st.interrupted = false; throwNew(r, 'Ljava/lang/InterruptedException;'); } };
  const sleep = (r, ms) => {
    checkInterrupt(r);
    const self = currentThread(r); state(r, self);
    return waitFromData(r, r.thread, { kind: 'Thread.sleep', reason: 'Thread.sleep', thread: javaId(self), deadline: platform.clock.now() + Math.max(0, ms) });
  };
  def(THREAD, 'sleep', '(J)V', (r, _m, [ms]) => { if (ms < 0n) throwNew(r, 'Ljava/lang/IllegalArgumentException;', 'millis < 0: ' + ms); return sleep(r, Number(ms)); }, { static: true });
  def(THREAD, 'sleep', '(JI)V', (r, _m, [ms]) => sleep(r, Number(ms)), { static: true });
  const join = (r, self, ms) => {
    const st = state(r, self); if (!st.started || st.finished) return;
    if (self.ref === currentThread(r).ref) throw new APKError('Thread.join() on the running thread can never complete', { kind: 'cooperative-deadlock' });
    checkInterrupt(r);
    const me = currentThread(r); state(r, me);
    return waitFromData(r, r.thread, { kind: 'Thread.join', reason: `Thread.join(${st.name})`, target: javaId(self), thread: javaId(me), deadline: ms === 0 ? null : platform.clock.now() + ms });
  };
  def(THREAD, 'join', '()V', (r, _m, [self]) => join(r, self, 0)); def(THREAD, 'join', '(J)V', (r, _m, [self, ms]) => join(r, self, Number(ms)));
  // Thread.dumpStack(): new Exception("Stack trace").printStackTrace()
  def(THREAD, 'dumpStack', '()V', r => { const e = newObject(r, 'Ljava/lang/Exception;', [STRING], ['Stack trace']); vcall(r, e, THROWABLE, 'printStackTrace', [], 'V'); }, { static: true });
  // TimeUnit.sleep / timedWait / timedJoin (java.util.concurrent.TimeUnit): nothing for a timeout that is not positive, else Thread.sleep / Object.wait / Thread.join with the
  // milliseconds and the excess nanoseconds of the timeout in this unit.
  const unitTimeout = (r, unit, timeout) => { const ms = vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [timeout]), nanos = vcall(r, unit, UNIT, 'toNanos', ['J'], 'J', [timeout]); return { ms, nanos: Number(nanos - ms * 1000000n > 0n && nanos - ms * 1000000n < 1000000n ? nanos - ms * 1000000n : 0n) }; };
  def(UNIT, 'sleep', '(J)V', (r, _m, [self, timeout]) => { if (timeout <= 0n) return undefined; const { ms } = unitTimeout(r, self, timeout); return sleep(r, Number(ms)); });
  def(UNIT, 'timedWait', `(${OBJECT}J)V`, (r, _m, [self, target, timeout]) => { if (timeout <= 0n) return undefined; const { ms, nanos } = unitTimeout(r, self, timeout); return vcall(r, target, OBJECT, 'wait', ['J', 'I'], 'V', [ms, nanos]); });
  def(UNIT, 'timedJoin', `(${THREAD}J)V`, (r, _m, [self, thread, timeout]) => { if (timeout <= 0n) return undefined; if (thread === null) throwNew(r, 'Ljava/lang/NullPointerException;'); const { ms, nanos } = unitTimeout(r, self, timeout); return join(r, thread, Number(ms) + (nanos ? 1 : 0)); });
  // Runtime.exit / halt: as System.exit, the app ends its own virtual process (status 0 is an ordinary exit, not a crash)
  for (const name of ['exit', 'halt']) def(RUNTIME, name, '(I)V', (r, _m, [, status]) => { r.record(`RUNTIME Runtime.${name}(${status}): the app ended its own process`); throw new APKError(`Runtime.${name}(${status}): the app terminated its own virtual process`, { kind: 'process-exit', status }); });

  // ---- futures -------------------------------------------------------------------------------------------------------------------------------
  const FUTURE = 'Ljava/util/concurrent/Future;';
  for (const name of ['ExecutionException', 'TimeoutException']) type(`Ljava/util/concurrent/${name};`, 'Ljava/lang/Exception;');
  type('Ljava/util/concurrent/CancellationException;', 'Ljava/lang/IllegalStateException;'); type('Ljava/util/concurrent/RejectedExecutionException;', 'Ljava/lang/RuntimeException;');
  type(FUTURE, OBJECT); registry.interfaces.set(FUTURE, []);
  // Future's own methods (java.util.concurrent.Future): declared for JNI GetMethodID and reflection; every call dispatches on the receiver's class (FutureTask below, or the app's own)
  for (const [name, signature] of [['cancel', '(Z)Z'], ['isCancelled', '()Z'], ['isDone', '()Z'], ['get', `()${OBJECT}`], ['get', `(JLjava/util/concurrent/TimeUnit;)${OBJECT}`]]) registry.abstractMethod(FUTURE, name, signature);
  type(FUTURE_TASK, OBJECT, ['Ljava/util/concurrent/RunnableFuture;', 'Ljava/util/concurrent/Future;', RUNNABLE], { allocatable: true });
  const ft = (r, ref) => r.object(ref).future ?? throwNew(r, 'Ljava/lang/IllegalStateException;', 'FutureTask used before construction');
  def(FUTURE_TASK, '<init>', `(${CALLABLE})V`, (r, _m, [self, c]) => { if (c === null) throwNew(r, 'Ljava/lang/NullPointerException;'); r.object(self).future = { callable: c, runnable: null, result: null, state: 'new' }; });
  def(FUTURE_TASK, '<init>', `(${RUNNABLE}${OBJECT})V`, (r, _m, [self, run, result]) => { if (run === null) throwNew(r, 'Ljava/lang/NullPointerException;'); r.object(self).future = { callable: null, runnable: run, result, value: result, state: 'new' }; });
  const finish = (r, self, f, state, extra) => { Object.assign(f, extra, { state }); vcall(r, self, FUTURE_TASK, 'done', [], 'V'); };
  def(FUTURE_TASK, 'done', '()V', () => {});
  // FutureTask.set / setException (protected; a subclass or an AbstractFuture-style wrapper completes the task itself): only a task that is still new takes the outcome, then done() runs
  def(FUTURE_TASK, 'set', `(${OBJECT})V`, (r, _m, [self, value]) => { const f = ft(r, self); if (f.state === 'new') finish(r, self, f, 'normal', { value }); });
  def(FUTURE_TASK, 'setException', `(${THROWABLE})V`, (r, _m, [self, failure]) => { const f = ft(r, self); if (f.state === 'new') finish(r, self, f, 'failed', { failure }); });
  // FutureTask.run(): the callable/runnable executes as Java frames (an Invoke), so a task that blocks parks its worker thread instead of the whole run loop.
  def(FUTURE_TASK, 'run', '()V', (r, _m, [self]) => {
    const f = ft(r, self); if (f.state !== 'new') return; f.runner = currentThread(r);
    const complete = value => { if (f.state === 'new') finish(r, self, f, 'normal', { value }); return undefined; };
    const failed = error => { if (!error?.value) throw error; if (f.state === 'new') finish(r, self, f, 'failed', { failure: error.value }); return undefined; };
    if (f.callable !== null) return new Invoke({ owner: CALLABLE, name: 'call', parameters: [], result: OBJECT, signature: `()${OBJECT}` }, [f.callable], 'virtual', complete, failed);
    return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [f.runnable], 'virtual', () => complete(f.result), failed);
  });
  const isDone = f => f.state !== 'new';
  def(FUTURE_TASK, 'isDone', '()Z', (r, _m, [self]) => isDone(ft(r, self)) ? 1 : 0);
  def(FUTURE_TASK, 'isCancelled', '()Z', (r, _m, [self]) => ft(r, self).state === 'cancelled' ? 1 : 0);
  def(FUTURE_TASK, 'cancel', '(Z)Z', (r, _m, [self, interrupt]) => {
    const f = ft(r, self); if (f.state !== 'new') return 0;
    if (interrupt && f.runner) state(r, f.runner).interrupted = true;
    finish(r, self, f, 'cancelled', {}); return 1;
  });
  const report = (r, f) => {
    if (f.state === 'normal') return f.value;
    if (f.state === 'cancelled') throwNew(r, 'Ljava/util/concurrent/CancellationException;');
    const e = newObject(r, 'Ljava/util/concurrent/ExecutionException;', [THROWABLE], [f.failure]); r.throwJavaReference(e, r.object(e).message ?? null);
  };
  // Future.get parks the calling green thread (a Blocked) until the task is done; a thread that is interrupted while waiting gets InterruptedException.
  const waitInterrupted = r => { const st = state(r, currentThread(r)); if (st.interrupted) { st.interrupted = false; throwNew(r, 'Ljava/lang/InterruptedException;'); } };
  def(FUTURE_TASK, 'get', `()${OBJECT}`, (r, _m, [self]) => {
    const f = ft(r, self); if (isDone(f)) return report(r, f);
    checkInterrupt(r);
    return block(r, { reason: 'Future.get()', ready: () => isDone(f), finish: () => { waitInterrupted(r); return report(r, f); } });
  });
  def(FUTURE_TASK, 'get', `(J${UNIT})${OBJECT}`, (r, _m, [self, t, unit]) => {
    const f = ft(r, self); if (isDone(f)) return report(r, f);
    checkInterrupt(r);
    const millis = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
    return block(r, { reason: 'Future.get(timeout)', ready: () => isDone(f), timeoutMs: Math.max(0, millis), finish: () => { waitInterrupted(r); if (!isDone(f)) throwNew(r, 'Ljava/util/concurrent/TimeoutException;'); return report(r, f); } });
  });
  def(FUTURE_TASK, 'toString', `()${STRING}`, (r, _m, [self]) => `java.util.concurrent.FutureTask@${self.ref.toString(16)}[${({ new: 'Not completed', normal: 'Completed normally', failed: 'Completed exceptionally', cancelled: 'Cancelled' })[ft(r, self).state]}]`);

  // ---- BlockingQueue family (capacity + FIFO/priority; blocking ops that cannot complete fail explicitly) ----------------------------------------
  const queueTypes = { 'Ljava/util/concurrent/LinkedBlockingQueue;': Infinity, 'Ljava/util/concurrent/ArrayBlockingQueue;': null, 'Ljava/util/concurrent/LinkedBlockingDeque;': Infinity, 'Ljava/util/concurrent/PriorityBlockingQueue;': Infinity, 'Ljava/util/concurrent/SynchronousQueue;': 0, 'Ljava/util/concurrent/ConcurrentLinkedQueue;': Infinity, 'Ljava/util/concurrent/ConcurrentLinkedDeque;': Infinity };
  type(QUEUE, OBJECT); registry.interfaces.set(QUEUE, []);
  const q = (r, ref) => r.object(ref).bqueue ?? throwNew(r, 'Ljava/lang/IllegalStateException;', 'queue used before construction');
  const sameRef = (a, b) => a === b || (a && b && typeof a === 'object' && typeof b === 'object' && a.ref === b.ref);
  const insert = (r, queue, item) => {
    if (queue.comparator !== undefined) { // PriorityBlockingQueue: stable insertion by comparator / natural order
      let i = queue.items.length;
      const compare = (a, b) => queue.comparator ? vcall(r, queue.comparator, 'Ljava/util/Comparator;', 'compare', [OBJECT, OBJECT], 'I', [a, b]) : vcall(r, a, 'Ljava/lang/Comparable;', 'compareTo', [OBJECT], 'I', [b]);
      while (i > 0 && compare(queue.items[i - 1], item) > 0) i--; queue.items.splice(i, 0, item);
    } else queue.items.push(item);
  };
  for (const [owner, capacity] of Object.entries(queueTypes)) {
    const priority = owner.endsWith('PriorityBlockingQueue;');
    type(owner, 'Ljava/util/AbstractQueue;', [QUEUE, 'Ljava/util/Queue;', COLLECTION, 'Ljava/lang/Iterable;', ...(owner.endsWith('Deque;') ? ['Ljava/util/Deque;'] : []), ...(owner.endsWith('LinkedBlockingDeque;') ? ['Ljava/util/concurrent/BlockingDeque;'] : [])], { allocatable: true });   // addAll/removeAll/retainAll/containsAll/toArray(T[])/toString come from the original AbstractQueue / AbstractCollection over iterator() and size()
    const make = (comparator) => ({ items: [], capacity, ...(priority ? { comparator } : {}) });
    def(owner, '<init>', '()V', (r, _m, [self]) => { r.object(self).bqueue = make(null); });
    if (capacity === null) { def(owner, '<init>', '(I)V', (r, _m, [self, n]) => { if (n <= 0) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); r.object(self).bqueue = { items: [], capacity: n }; }); def(owner, '<init>', '(IZ)V', (r, _m, [self, n]) => { if (n <= 0) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); r.object(self).bqueue = { items: [], capacity: n }; }); }
    else if (owner.endsWith('SynchronousQueue;')) def(owner, '<init>', '(Z)V', (r, _m, [self]) => { r.object(self).bqueue = make(null); });
    else if (priority) { def(owner, '<init>', '(I)V', (r, _m, [self]) => { r.object(self).bqueue = make(null); }); def(owner, '<init>', '(ILjava/util/Comparator;)V', (r, _m, [self, , c]) => { r.object(self).bqueue = make(c); }); }
    else if (!owner.includes('Concurrent')) def(owner, '<init>', '(I)V', (r, _m, [self, n]) => { if (n <= 0) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); r.object(self).bqueue = { items: [], capacity: n }; });
    if (capacity === Infinity || owner.includes('ConcurrentLinkedQueue') || priority) {   // X(Collection): the elements in iteration order, null elements refused
      def(owner, '<init>', `(${COLLECTION})V`, (r, _m, [self, source]) => {
        if (source === null) throwNew(r, 'Ljava/lang/NullPointerException;');
        const queue = r.object(self).bqueue = make(null);
        for (const item of r.array(vcall(r, source, COLLECTION, 'toArray', [], '[Ljava/lang/Object;', [])).elements) { if (item === null) throwNew(r, 'Ljava/lang/NullPointerException;'); insert(r, queue, item); }
      });
    }
  }
  for (const owner of Object.keys(queueTypes)) {
    const offer = (r, _m, [self, item]) => { if (item === null) throwNew(r, 'Ljava/lang/NullPointerException;'); const queue = q(r, self); if (queue.items.length >= queue.capacity) return 0; insert(r, queue, item); return 1; };
    def(owner, 'offer', `(${OBJECT})Z`, offer);
    def(owner, 'add', `(${OBJECT})Z`, (r, m, a) => offer(r, m, a) ? 1 : throwNew(r, 'Ljava/lang/IllegalStateException;', 'Queue full'));
    def(owner, 'put', `(${OBJECT})V`, (r, m, a) => {
      if (a[1] === null) throwNew(r, 'Ljava/lang/NullPointerException;'); const queue = q(r, a[0]);
      if (queue.items.length < queue.capacity) { insert(r, queue, a[1]); return undefined; }
      const again = () => block(r, { reason: 'BlockingQueue.put()', ready: () => queue.items.length < queue.capacity, finish: () => { waitInterrupted(r); if (queue.items.length < queue.capacity) { insert(r, queue, a[1]); return undefined; } return again(); } });
      return again();
    });
    def(owner, 'poll', `()${OBJECT}`, (r, _m, [self]) => q(r, self).items.shift() ?? null);
    def(owner, 'poll', `(J${UNIT})${OBJECT}`, (r, _m, [self, t, unit]) => {
      const queue = q(r, self); if (queue.items.length) return queue.items.shift();
      checkInterrupt(r);
      const millis = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
      return block(r, { reason: 'BlockingQueue.poll(timeout)', ready: () => queue.items.length > 0, timeoutMs: Math.max(0, millis), finish: () => { waitInterrupted(r); return queue.items.shift() ?? null; } });
    });
    def(owner, 'take', `()${OBJECT}`, (r, _m, [self]) => {
      const queue = q(r, self); if (queue.items.length) return queue.items.shift();
      checkInterrupt(r);
      const again = () => block(r, { reason: 'BlockingQueue.take()', ready: () => queue.items.length > 0, finish: () => { waitInterrupted(r); return queue.items.length ? queue.items.shift() : again(); } });
      return again();
    });
    def(owner, 'remove', `()${OBJECT}`, (r, _m, [self]) => q(r, self).items.length ? q(r, self).items.shift() : throwNew(r, 'Ljava/util/NoSuchElementException;'));
    def(owner, 'remove', `(${OBJECT})Z`, (r, _m, [self, item]) => { if (item === null) return 0; const queue = q(r, self), i = queue.items.findIndex(x => sameRef(x, item) || r.javaEquals(item, x)); if (i < 0) return 0; queue.items.splice(i, 1); return 1; });
    def(owner, 'peek', `()${OBJECT}`, (r, _m, [self]) => q(r, self).items[0] ?? null);
    def(owner, 'element', `()${OBJECT}`, (r, _m, [self]) => q(r, self).items[0] ?? throwNew(r, 'Ljava/util/NoSuchElementException;'));
    def(owner, 'size', '()I', (r, _m, [self]) => q(r, self).items.length);
    def(owner, 'isEmpty', '()Z', (r, _m, [self]) => q(r, self).items.length ? 0 : 1);
    def(owner, 'clear', '()V', (r, _m, [self]) => { q(r, self).items.length = 0; });
    def(owner, 'contains', `(${OBJECT})Z`, (r, _m, [self, item]) => item !== null && q(r, self).items.some(x => sameRef(x, item) || r.javaEquals(item, x)) ? 1 : 0);
    def(owner, 'remainingCapacity', '()I', (r, _m, [self]) => { const queue = q(r, self); return queue.capacity === Infinity ? 2147483647 : queue.capacity - queue.items.length; });
    // drainTo(c[, max]): up to max elements in queue order into c (NPE for null, IAE for the queue itself, 0 for max <= 0); an element c refuses to add stays in the queue.
    const drain = (r, self, target, max) => {
      if (target === null || target === 0 || target === undefined) throwNew(r, 'Ljava/lang/NullPointerException;'); if (target.ref === self.ref) throwNew(r, 'Ljava/lang/IllegalArgumentException;');
      const queue = q(r, self); let n = 0;
      while (n < max && queue.items.length) { const item = queue.items[0]; vcall(r, target, COLLECTION, 'add', [OBJECT], 'Z', [item]); queue.items.shift(); n++; }
      return n;
    };
    def(owner, 'drainTo', `(${COLLECTION})I`, (r, _m, [self, target]) => drain(r, self, target, Infinity));
    def(owner, 'drainTo', `(${COLLECTION}I)I`, (r, _m, [self, target, max]) => drain(r, self, target, max));
    def(owner, 'offer', `(${OBJECT}J${UNIT})Z`, (r, _m, [self, item, t, unit]) => {
      if (item === null || item === 0 || item === undefined) throwNew(r, 'Ljava/lang/NullPointerException;'); const queue = q(r, self);
      checkInterrupt(r);
      if (queue.items.length < queue.capacity) { insert(r, queue, item); return 1; }
      const millis = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
      return block(r, { reason: 'BlockingQueue.offer(timeout)', ready: () => queue.items.length < queue.capacity, timeoutMs: Math.max(0, millis), finish: () => { waitInterrupted(r); if (queue.items.length < queue.capacity) { insert(r, queue, item); return 1; } return 0; } });
    });
    def(owner, 'toArray', '()[Ljava/lang/Object;', (r, _m, [self]) => { const items = q(r, self).items, array = r.newArray('[Ljava/lang/Object;', items.length); r.array(array).elements = items.slice(); return array; });
    def(owner, 'iterator', '()Ljava/util/Iterator;', (r, _m, [self]) => { const ref = r.allocate('Ljava/util/concurrent/QueueIterator;'); r.object(ref).iteration = { items: q(r, self).items.slice(), index: 0, queue: q(r, self), last: -1 }; return ref; });
  }
  // ---- Deque operations of LinkedBlockingDeque / ConcurrentLinkedDeque (java.util.Deque and BlockingDeque): the queue's items are ordered head (index 0) to tail --------------------------------
  for (const owner of Object.keys(queueTypes).filter(name => name.endsWith('Deque;'))) {
    const noNull = (r, item) => { if (item === null || item === 0 || item === undefined) throwNew(r, 'Ljava/lang/NullPointerException;'); };
    const put = (r, self, item, first) => { noNull(r, item); const queue = q(r, self); if (queue.items.length >= queue.capacity) return 0; if (first) queue.items.unshift(item); else queue.items.push(item); return 1; };
    const add = (r, self, item, first) => put(r, self, item, first) ? undefined : throwNew(r, 'Ljava/lang/IllegalStateException;', 'Deque full');
    for (const [suffix, first] of [['First', true], ['Last', false]]) {
      def(owner, `add${suffix}`, `(${OBJECT})V`, (r, _m, [self, item]) => add(r, self, item, first));
      def(owner, `offer${suffix}`, `(${OBJECT})Z`, (r, _m, [self, item]) => put(r, self, item, first));
      def(owner, `put${suffix}`, `(${OBJECT})V`, (r, _m, [self, item]) => {
        noNull(r, item); const queue = q(r, self); checkInterrupt(r);
        const again = () => block(r, { reason: 'BlockingDeque.put()', ready: () => queue.items.length < queue.capacity, finish: () => { waitInterrupted(r); return put(r, self, item, first) ? undefined : again(); } });
        return put(r, self, item, first) ? undefined : again();
      });
      def(owner, `offer${suffix}`, `(${OBJECT}J${UNIT})Z`, (r, _m, [self, item, t, unit]) => {
        noNull(r, item); const queue = q(r, self); checkInterrupt(r); if (put(r, self, item, first)) return 1;
        const millis = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
        return block(r, { reason: 'BlockingDeque.offer(timeout)', ready: () => queue.items.length < queue.capacity, timeoutMs: Math.max(0, millis), finish: () => { waitInterrupted(r); return put(r, self, item, first); } });
      });
      const take = queue => first ? queue.items.shift() : queue.items.pop();
      def(owner, `poll${suffix}`, `()${OBJECT}`, (r, _m, [self]) => { const queue = q(r, self); return queue.items.length ? take(queue) : null; });
      def(owner, `peek${suffix}`, `()${OBJECT}`, (r, _m, [self]) => { const items = q(r, self).items; return items.length ? items[first ? 0 : items.length - 1] : null; });
      def(owner, `get${suffix}`, `()${OBJECT}`, (r, _m, [self]) => { const items = q(r, self).items; return items.length ? items[first ? 0 : items.length - 1] : throwNew(r, 'Ljava/util/NoSuchElementException;'); });
      def(owner, `remove${suffix}`, `()${OBJECT}`, (r, _m, [self]) => { const queue = q(r, self); return queue.items.length ? take(queue) : throwNew(r, 'Ljava/util/NoSuchElementException;'); });
      def(owner, `poll${suffix}`, `(J${UNIT})${OBJECT}`, (r, _m, [self, t, unit]) => {
        const queue = q(r, self); if (queue.items.length) return take(queue); checkInterrupt(r);
        const millis = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
        return block(r, { reason: 'BlockingDeque.poll(timeout)', ready: () => queue.items.length > 0, timeoutMs: Math.max(0, millis), finish: () => { waitInterrupted(r); return queue.items.length ? take(queue) : null; } });
      });
      def(owner, `take${suffix}`, `()${OBJECT}`, (r, _m, [self]) => {
        const queue = q(r, self); if (queue.items.length) return take(queue); checkInterrupt(r);
        const again = () => block(r, { reason: 'BlockingDeque.take()', ready: () => queue.items.length > 0, finish: () => { waitInterrupted(r); return queue.items.length ? take(queue) : again(); } });
        return again();
      });
      def(owner, `remove${suffix}Occurrence`, `(${OBJECT})Z`, (r, _m, [self, item]) => {
        if (item === null) return 0; const items = q(r, self).items, match = x => sameRef(x, item) || r.javaEquals(item, x);
        const at = first ? items.findIndex(match) : items.findLastIndex(match); if (at < 0) return 0; items.splice(at, 1); return 1;
      });
    }
    def(owner, 'push', `(${OBJECT})V`, (r, _m, [self, item]) => add(r, self, item, true));
    def(owner, 'pop', `()${OBJECT}`, (r, _m, [self]) => { const queue = q(r, self); return queue.items.length ? queue.items.shift() : throwNew(r, 'Ljava/util/NoSuchElementException;'); });
    def(owner, 'descendingIterator', '()Ljava/util/Iterator;', (r, _m, [self]) => { const ref = r.allocate('Ljava/util/concurrent/QueueIterator;'); r.object(ref).iteration = { items: q(r, self).items.slice().reverse(), index: 0, queue: q(r, self), last: -1 }; return ref; });
  }
  type('Ljava/util/concurrent/QueueIterator;', OBJECT, ['Ljava/util/Iterator;'], { allocatable: true });
  def('Ljava/util/concurrent/QueueIterator;', 'hasNext', '()Z', (r, _m, [self]) => { const it = r.object(self).iteration; return it.index < it.items.length ? 1 : 0; });
  def('Ljava/util/concurrent/QueueIterator;', 'next', `()${OBJECT}`, (r, _m, [self]) => { const it = r.object(self).iteration; if (it.index >= it.items.length) throwNew(r, 'Ljava/util/NoSuchElementException;'); it.last = it.index; return it.items[it.index++]; });
  // Iterator.remove: the element last returned leaves the live queue (a concurrent consumer may already have taken it, which is not an error).
  def('Ljava/util/concurrent/QueueIterator;', 'remove', '()V', (r, _m, [self]) => {
    const it = r.object(self).iteration; if (it.last < 0) throwNew(r, 'Ljava/lang/IllegalStateException;');
    const item = it.items[it.last]; it.last = -1; const at = it.queue.items.findIndex(x => sameRef(x, item)); if (at >= 0) it.queue.items.splice(at, 1);
  });

  // ---- ThreadFactory / ThreadPoolExecutor ------------------------------------------------------------------------------------------------------
  type(FACTORY, OBJECT); registry.interfaces.set(FACTORY, []); type(HANDLER, OBJECT); registry.interfaces.set(HANDLER, []);
  type(DEFAULT_FACTORY, OBJECT, [FACTORY], { allocatable: true });
  def(DEFAULT_FACTORY, 'newThread', `(${RUNNABLE})${THREAD}`, (r, _m, [self, runnable]) => {
    const o = r.object(self); o.factory ??= { prefix: `pool-${++poolNumber}-thread-`, count: 0 };
    const thread = newObject(r, THREAD, [RUNNABLE, STRING], [runnable, `${o.factory.prefix}${++o.factory.count}`]); // non-daemon, NORM_PRIORITY, like DefaultThreadFactory
    return thread;
  });
  const defaultFactory = r => { const f = r.allocate(DEFAULT_FACTORY); r.object(f).factory = { prefix: `pool-${++poolNumber}-thread-`, count: 0 }; return f; };
  for (const [name, abort] of [['AbortPolicy', true], ['CallerRunsPolicy', false], ['DiscardPolicy', false], ['DiscardOldestPolicy', false]]) {
    const owner = `Ljava/util/concurrent/ThreadPoolExecutor$${name};`;
    type(owner, OBJECT, [HANDLER], { allocatable: true }); def(owner, '<init>', '()V', () => {});
    def(owner, 'rejectedExecution', `(${RUNNABLE}${TPE})V`, (r, _m, [, task, executor]) => {
      if (name === 'AbortPolicy') throwNew(r, 'Ljava/util/concurrent/RejectedExecutionException;', `Task ${describe(r, task)} rejected from ${describe(r, executor)}`);
      if (name === 'CallerRunsPolicy') { if (!pool(r, executor).shutdown) return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [task], 'virtual'); }
      if (name === 'DiscardOldestPolicy' && !pool(r, executor).shutdown) { pool(r, executor).queue.shift(); vcall(r, executor, TPE, 'execute', [RUNNABLE], 'V', [task]); }
    });
    void abort;
  }
  const describe = (r, ref) => { try { return r.stringCharacters(vcall(r, ref, OBJECT, 'toString', [], STRING)); } catch { return jtype(r, ref); } };
  // ThreadPoolExecutor extends AbstractExecutorService (libcore), a class with DEX code in the framework: what the host does not implement (invokeAny, newTaskFor) is its code, and a
  // call site naming AbstractExecutorService (instance-of, check-cast, invoke-virtual of submit) finds a ThreadPoolExecutor below it, as on Android.
  type(TPE, AES, ['Ljava/util/concurrent/ExecutorService;', 'Ljava/util/concurrent/Executor;'], { allocatable: true });
  type(STPE, TPE, ['Ljava/util/concurrent/ScheduledExecutorService;'], { allocatable: true });
  const pool = (r, ref) => r.object(ref).pool ?? throwNew(r, 'Ljava/lang/IllegalStateException;', 'executor used before construction');
  // The pool's view of an app-defined BlockingQueue: length -> size(), push -> offer() (false when it is full), shift -> poll(), splice(0) -> poll() until empty, remove -> remove(Object)
  const foreignQueue = (r, ref) => ({
    get length() { return vcall(r, ref, COLLECTION, 'size', [], 'I'); },
    push(task) { return vcall(r, ref, QUEUE, 'offer', [OBJECT], 'Z', [task]) !== 0; },
    shift() { const task = vcall(r, ref, 'Ljava/util/Queue;', 'poll', [], OBJECT); return task === null ? undefined : task; },
    splice(start) { if (start !== 0) throw new APKError('foreign queue: only splice(0) is used', { kind: 'internal' }); const out = []; for (let task; (task = vcall(r, ref, 'Ljava/util/Queue;', 'poll', [], OBJECT)) !== null;) out.push(task); return out; },
    removeTask(task) { return vcall(r, ref, COLLECTION, 'remove', [OBJECT], 'Z', [task]) !== 0; },
  });
  const configure = (r, self, core, max, keepAlive, unit, queue, factory, handler) => {
    if (core < 0 || max <= 0 || max < core || keepAlive < 0n) throwNew(r, 'Ljava/lang/IllegalArgumentException;');
    if (queue === null) throwNew(r, 'Ljava/lang/NullPointerException;');
    // A queue the app implements itself (any BlockingQueue that is not one of the lab's): the pool calls its own offer / poll / size / remove, as ThreadPoolExecutor does.
    const own = r.object(queue).bqueue, items = own ? own.items : foreignQueue(r, queue);
    r.object(self).pool = { core, max, queue: items, queueRef: queue, capacity: own ? own.capacity : Infinity, foreign: !own, factory: factory ?? defaultFactory(r), handler: handler ?? newObject(r, 'Ljava/util/concurrent/ThreadPoolExecutor$AbortPolicy;', [], []), workers: [], shutdown: false, completed: 0, allowCoreTimeout: false, keepAlive: Number(keepAlive), keepAliveMs: unit === null ? Number(keepAlive) : Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [keepAlive])), submitted: 0 };
  };
  const ctor = (extra) => (r, _m, args) => { const [self, core, max, keep, unit, queue] = args; configure(r, self, core, max, keep, unit, queue, extra.includes('F') ? args[6] : null, extra.includes('H') ? args[extra.startsWith('F') ? 7 : 6] : null); };
  def(TPE, '<init>', `(IIJ${UNIT}${QUEUE})V`, ctor('')); def(TPE, '<init>', `(IIJ${UNIT}${QUEUE}${FACTORY})V`, ctor('F')); def(TPE, '<init>', `(IIJ${UNIT}${QUEUE}${HANDLER})V`, ctor('H')); def(TPE, '<init>', `(IIJ${UNIT}${QUEUE}${FACTORY}${HANDLER})V`, ctor('FH'));

  const live = p => p.workers.length;
  function reject(r, self, task) { const p = pool(r, self); vcall(r, p.handler, HANDLER, 'rejectedExecution', [RUNNABLE, TPE], 'V', [task, self]); }
  function addWorker(r, self, firstTask) {
    const p = pool(r, self), worker = { thread: null, first: firstTask, idle: false, runnable: null };
    const runnable = r.allocate(WORKER); r.object(runnable).worker = { pool: self, worker }; worker.runnable = runnable;
    const thread = vcall(r, p.factory, FACTORY, 'newThread', [RUNNABLE], THREAD, [runnable]);
    if (thread === null) return false; // factory refused: execute() then falls through to the queue / rejection like the JDK
    worker.thread = thread; p.workers.push(worker); if (p.workers.length > (p.largest ?? 0)) p.largest = p.workers.length; startWorker(r, self, worker); return true;
  }
  // A pool worker is a green thread whose driver runs one step at a time: take a task, run it as Java frames (an Invoke), and come back for the next. An idle worker blocks
  // until work arrives, the pool shuts down, or a non-core worker's keep-alive time passes.
  function startWorker(r, self, worker) {
    const p = pool(r, self), st = state(r, worker.thread); st.javaObject = worker.thread; st.keepAlive = true;
    r.uncaughtHook ??= (thread, error) => { if (!error?.value) throw error; return uncaughtInvoke(r, thread.javaObject, error.value); };
    // A ThreadFactory may hand back a Thread that does more than run the worker (its Runnable wraps the worker, or a Thread subclass overrides run()): the JDK worker thread runs that
    // run(), which reaches Worker.run. That code runs here first, on the worker's thread (what it sets up, a ThreadLocal for instance, belongs to that thread); its call to
    // Worker.run returns at once and the green thread then drives the worker loop. Code the wrapper runs after Worker.run therefore runs before the first task, not at thread exit.
    const override = r.resolveInvoke(THREAD_RUN, [worker.thread], 'virtual', null);
    worker.entering = (override.kind === 'definition' && !!override.definition.code) || !(st.target && typeof st.target === 'object' && st.target.ref === worker.runnable.ref);
    r.scheduler.start(st, (rt, thread) => {
      if (worker.entering) {
        worker.entering = false; worker.inEntry = true;
        return new Invoke(THREAD_RUN, [worker.thread], 'virtual', () => { worker.inEntry = false; return undefined; }, error => { worker.inEntry = false; throw error; });
      }
      if (thread.lastOutcome?.error) throw thread.lastOutcome.error;     // the previous task's exception already ran afterExecute; the worker dies and the handler sees it
      if (worker.expired) { retire(r, self, worker); return undefined; }
      let task = worker.first; worker.first = null;
      if (task === null) task = p.queue.shift() ?? null;
      if (task === null) {
        if (p.shutdown) { retire(r, self, worker); return undefined; }
        worker.idle = true;
        const nonCore = live(p) > p.core || p.allowCoreTimeout, keep = nonCore && p.keepAliveMs > 0 ? p.keepAliveMs : Infinity;
        return waitFromData(r, thread, { kind: 'ThreadPoolExecutor idle worker', reason: 'ThreadPoolExecutor idle worker', pool: javaId(self), worker: javaId(worker.thread), keep: deadlineData(keep), deadline: keep === Infinity ? null : platform.clock.now() + keep });
      }
      worker.idle = false;
      // ThreadPoolExecutor.runWorker: unless the pool is stopping (shutdownNow), the worker's interrupt status is cleared before each task, so an interrupt aimed at an earlier task
      // (FutureTask.cancel(true) of the task this thread ran) never reaches the next one.
      if (!p.stopped) { const st = state(r, worker.thread); if (st.interrupted) st.interrupted = false; }
      vcall(r, self, TPE, 'beforeExecute', [THREAD, RUNNABLE], 'V', [worker.thread, task]);
      return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [task], 'virtual',
        () => { vcall(r, self, TPE, 'afterExecute', [RUNNABLE, THROWABLE], 'V', [task, null]); p.completed++; return undefined; },
        error => { if (!error?.value) throw error; vcall(r, self, TPE, 'afterExecute', [RUNNABLE, THROWABLE], 'V', [task, error.value]); p.completed++; retire(r, self, worker); throw error; });
    });
  }
  type(WORKER, OBJECT, [RUNNABLE], { allocatable: true });
  def(WORKER, 'run', '()V', (r, _m, [self]) => {
    const o = r.object(self); if (o.periodic) return o.periodic();
    if (o.worker?.worker.inEntry) return;   // reached from the factory's Thread.run on the worker's own thread (startWorker): the green thread drives the loop next
    throw new APKError('A ThreadPoolExecutor worker is driven by its green thread, not run directly', { kind: 'worker-run' });
  });
  function retire(r, self, worker) {
    const p = pool(r, self), i = p.workers.indexOf(worker); if (i >= 0) p.workers.splice(i, 1);
    state(r, worker.thread).keepAlive = false; state(r, worker.thread).finished = true;
    // ThreadPoolExecutor.processWorkerExit: a replacement is started only when fewer than `min` workers remain, min = allowCoreThreadTimeOut ? 0 : corePoolSize, raised to 1 while tasks are
    // queued. (Replacing an expired core worker unconditionally spun an endless create/expire cycle on the virtual clock for pools with allowCoreThreadTimeOut(true).)
    let min = p.allowCoreTimeout ? 0 : p.core; if (min === 0 && p.queue.length > 0) min = 1;
    if (!p.shutdown && live(p) < min) addWorker(r, self, null);
    if (p.shutdown && !live(p)) vcall(r, self, TPE, 'terminated', [], 'V');
  }
  def(TPE, 'beforeExecute', `(${THREAD}${RUNNABLE})V`, () => {}); def(TPE, 'afterExecute', `(${RUNNABLE}${THROWABLE})V`, () => {}); def(TPE, 'terminated', '()V', () => {});
  def(TPE, 'execute', `(${RUNNABLE})V`, (r, _m, [self, task]) => {
    if (task === null) throwNew(r, 'Ljava/lang/NullPointerException;');
        const p = pool(r, self);
    if (p.shutdown) return reject(r, self, task);
    if (live(p) < p.core && addWorker(r, self, task)) return;
    // SynchronousQueue (capacity 0: Executors.newCachedThreadPool, and every pool built as ThreadPoolExecutor(0, MAX, keepAlive, new SynchronousQueue())): workQueue.offer succeeds
    // when a worker waits in poll(keepAlive) for its next task, and that worker takes it. Only when no worker is idle does execute start a new one (ThreadPoolExecutor.execute, step 3).
    if (p.capacity === 0) { const idle = p.workers.find(w => w.idle && !w.expired && w.first === null); if (idle) {
      idle.first = task; idle.idle = false;
      // The woken worker takes the processor where a newly started one would (Scheduler.start appends): the end of the round robin, so a hand-off is served no later than a new thread.
      const st = state(r, idle.thread), list = r.scheduler.threads, at = list.indexOf(st); if (at >= 0 && at !== list.length - 1) { list.splice(at, 1); list.push(st); if (r.scheduler.cursor > at) r.scheduler.cursor--; }
      return;
    } }
    if (p.foreign ? p.queue.push(task) : p.queue.length < p.capacity && (p.queue.push(task), true)) {
      if (live(p) === 0) addWorker(r, self, null);   // idle workers see the new task through their wait condition
      return;
    }
    if (live(p) < p.max && addWorker(r, self, task)) return;
    reject(r, self, task);
  });
  const submitTask = (r, self, futureTask) => { vcall(r, self, TPE, 'execute', [RUNNABLE], 'V', [futureTask]); return futureTask; };
  def(TPE, 'submit', `(${RUNNABLE})${FUTURE}`, (r, _m, [self, t]) => { if (t === null) throwNew(r, 'Ljava/lang/NullPointerException;'); return submitTask(r, self, newObject(r, FUTURE_TASK, [RUNNABLE, OBJECT], [t, null])); });
  def(TPE, 'submit', `(${RUNNABLE}${OBJECT})${FUTURE}`, (r, _m, [self, t, v]) => { if (t === null) throwNew(r, 'Ljava/lang/NullPointerException;'); return submitTask(r, self, newObject(r, FUTURE_TASK, [RUNNABLE, OBJECT], [t, v])); });
  def(TPE, 'submit', `(${CALLABLE})${FUTURE}`, (r, _m, [self, t]) => { if (t === null) throwNew(r, 'Ljava/lang/NullPointerException;'); return submitTask(r, self, newObject(r, FUTURE_TASK, [CALLABLE], [t])); });
  const elements = (r, collection) => { const it = vcall(r, collection, COLLECTION, 'iterator', [], 'Ljava/util/Iterator;'), out = []; while (vcall(r, it, 'Ljava/util/Iterator;', 'hasNext', [], 'Z')) out.push(vcall(r, it, 'Ljava/util/Iterator;', 'next', [], OBJECT)); return out; };
  const listOf = (r, items) => { const list = newObject(r, 'Ljava/util/ArrayList;', [], []); for (const i of items) vcall(r, list, 'Ljava/util/ArrayList;', 'add', [OBJECT], 'Z', [i]); return list; };
  def(TPE, 'invokeAll', `(${COLLECTION})${LIST}`, (r, _m, [self, tasks]) => {
    const futures = elements(r, tasks).map(t => submitTask(r, self, newObject(r, FUTURE_TASK, [CALLABLE], [t])));
    for (const f of futures) { const st = ft(r, f); waitFor(r, 'invokeAll', () => isDone(st)); }
    return listOf(r, futures);
  });
  // AbstractExecutorService.invokeAll(tasks, timeout, unit): every task is submitted, the caller waits for all of them until the deadline, and the tasks that have not
  // completed by then are cancelled (with interruption). The list always holds one Future per task, in the collection's order.
  def(TPE, 'invokeAll', `(${COLLECTION}J${UNIT})${LIST}`, (r, _m, [self, tasks, timeout, unit]) => {
    if (tasks === null || unit === null) throwNew(r, 'Ljava/lang/NullPointerException;');
    const callables = elements(r, tasks); if (callables.includes(null)) throwNew(r, 'Ljava/lang/NullPointerException;');
    const deadline = platform.clock.now() + Number(vcall(r, unit, UNIT, 'toNanos', ['J'], 'J', [timeout])) / 1e6;
    const futures = callables.map(t => newObject(r, FUTURE_TASK, [CALLABLE], [t])); let expired = false;
    for (const [i, f] of futures.entries()) { if (i > 0 && platform.clock.now() >= deadline) { expired = true; break; } submitTask(r, self, f); }
    for (const f of futures) { if (expired) break; const st = ft(r, f), left = deadline - platform.clock.now(); if (!isDone(st) && (left <= 0 || !waitFor(r, 'invokeAll', () => isDone(st), left))) expired = true; }
    if (expired) for (const f of futures) vcall(r, f, FUTURE_TASK, 'cancel', ['Z'], 'Z', [1]);
    return listOf(r, futures);
  });
  def(TPE, 'shutdown', '()V', (r, _m, [self]) => {
    const p = pool(r, self); p.shutdown = true;
    for (const w of [...p.workers]) if (w.idle) retire(r, self, w);
    if (!live(p)) vcall(r, self, TPE, 'terminated', [], 'V');
  });
  def(TPE, 'shutdownNow', `()${LIST}`, (r, _m, [self]) => {
    const p = pool(r, self); p.shutdown = true; p.stopped = true; const pending = p.queue.splice(0);
    for (const w of [...p.workers]) { state(r, w.thread).interrupted = true; if (w.idle) retire(r, self, w); }
    return listOf(r, pending);
  });
  const terminated = p => p.shutdown && p.workers.every(w => w.idle) && p.queue.length === 0;
  def(TPE, 'isShutdown', '()Z', (r, _m, [self]) => pool(r, self).shutdown ? 1 : 0);
  def(TPE, 'isTerminated', '()Z', (r, _m, [self]) => terminated(pool(r, self)) ? 1 : 0);
  def(TPE, 'isTerminating', '()Z', (r, _m, [self]) => { const p = pool(r, self); return p.shutdown && !terminated(p) ? 1 : 0; });
  def(TPE, 'awaitTermination', `(J${UNIT})Z`, (r, _m, [self, t, unit]) => { const p = pool(r, self); checkInterrupt(r); return helpUntil(r, () => terminated(p), Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]))) ? 1 : 0; });
  def(TPE, 'getPoolSize', '()I', (r, _m, [self]) => live(pool(r, self))); def(TPE, 'getLargestPoolSize', '()I', (r, _m, [self]) => pool(r, self).largest ?? 0); def(TPE, 'getActiveCount', '()I', (r, _m, [self]) => pool(r, self).workers.filter(w => !w.idle).length);
  def(TPE, 'getCorePoolSize', '()I', (r, _m, [self]) => pool(r, self).core); def(TPE, 'getMaximumPoolSize', '()I', (r, _m, [self]) => pool(r, self).max);
  def(TPE, 'setCorePoolSize', '(I)V', (r, _m, [self, n]) => { if (n < 0) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); pool(r, self).core = n; });
  def(TPE, 'setMaximumPoolSize', '(I)V', (r, _m, [self, n]) => { if (n <= 0 || n < pool(r, self).core) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); pool(r, self).max = n; });
  def(TPE, 'getCompletedTaskCount', '()J', (r, _m, [self]) => BigInt(pool(r, self).completed)); def(TPE, 'getTaskCount', '()J', (r, _m, [self]) => { const p = pool(r, self); return BigInt(p.completed + p.workers.filter(w => !w.idle).length + p.queue.length); });
  def(TPE, 'getQueue', `()${QUEUE}`, (r, _m, [self]) => pool(r, self).queueRef);
  def(TPE, 'getThreadFactory', `()${FACTORY}`, (r, _m, [self]) => pool(r, self).factory); def(TPE, 'setThreadFactory', `(${FACTORY})V`, (r, _m, [self, f]) => { if (f === null) throwNew(r, 'Ljava/lang/NullPointerException;'); pool(r, self).factory = f; });
  def(TPE, 'getRejectedExecutionHandler', `()${HANDLER}`, (r, _m, [self]) => pool(r, self).handler); def(TPE, 'setRejectedExecutionHandler', `(${HANDLER})V`, (r, _m, [self, h]) => { if (h === null) throwNew(r, 'Ljava/lang/NullPointerException;'); pool(r, self).handler = h; });
  def(TPE, 'allowCoreThreadTimeOut', '(Z)V', (r, _m, [self, v]) => { pool(r, self).allowCoreTimeout = !!v; }); def(TPE, 'allowsCoreThreadTimeOut', '()Z', (r, _m, [self]) => pool(r, self).allowCoreTimeout ? 1 : 0);
  def(TPE, 'setKeepAliveTime', `(J${UNIT})V`, (r, _m, [self, t, unit]) => { const p = pool(r, self); p.keepAlive = Number(t); p.keepAliveMs = Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t])); });
  def(TPE, 'prestartAllCoreThreads', '()I', (r, _m, [self]) => { const p = pool(r, self); let n = 0; while (live(p) < p.core && addWorker(r, self, null)) n++; return n; });
  def(TPE, 'remove', `(${RUNNABLE})Z`, (r, _m, [self, t]) => { const p = pool(r, self); if (p.foreign) return p.queue.removeTask(t) ? 1 : 0; const i = p.queue.findIndex(x => sameRef(x, t)); if (i < 0) return 0; p.queue.splice(i, 1); return 1; });
  def(TPE, 'purge', '()V', () => {});
  def(TPE, 'toString', `()${STRING}`, (r, _m, [self]) => { const p = pool(r, self); return `${jtype(r, self).slice(1, -1).replaceAll('/', '.')}@${self.ref.toString(16)}[${p.shutdown ? (terminated(p) ? 'Terminated' : 'Shutting down') : 'Running'}, pool size = ${live(p)}, active threads = ${p.workers.filter(w => !w.idle).length}, queued tasks = ${p.queue.length}, completed tasks = ${p.completed}]`; });

  // ---- ScheduledThreadPoolExecutor (schedule/scheduleAtFixedRate/scheduleWithFixedDelay on the event loop's timers) ---------------------------------
  type(SCHEDULED_TASK, FUTURE_TASK, ['Ljava/util/concurrent/ScheduledFuture;', 'Ljava/util/concurrent/Delayed;'], { allocatable: true });
  def(STPE, '<init>', '(I)V', (r, _m, [self, core]) => configure(r, self, core, 2147483647, 10n, null, newObject(r, 'Ljava/util/concurrent/LinkedBlockingQueue;', [], []), null, null));
  def(STPE, '<init>', `(I${FACTORY})V`, (r, _m, [self, core, f]) => configure(r, self, core, 2147483647, 10n, null, newObject(r, 'Ljava/util/concurrent/LinkedBlockingQueue;', [], []), f, null));
  // (int, RejectedExecutionHandler) and (int, ThreadFactory, RejectedExecutionHandler): ThreadPoolExecutor's constructor throws NullPointerException for a null factory or handler
  const nonNull = (r, ...refs) => { if (refs.some(ref => ref === null)) throwNew(r, 'Ljava/lang/NullPointerException;'); };
  def(STPE, '<init>', `(I${HANDLER})V`, (r, _m, [self, core, h]) => { nonNull(r, h); configure(r, self, core, 2147483647, 10n, null, newObject(r, 'Ljava/util/concurrent/LinkedBlockingQueue;', [], []), null, h); });
  def(STPE, '<init>', `(I${FACTORY}${HANDLER})V`, (r, _m, [self, core, f, h]) => { nonNull(r, f, h); configure(r, self, core, 2147483647, 10n, null, newObject(r, 'Ljava/util/concurrent/LinkedBlockingQueue;', [], []), f, h); });
  // ScheduledThreadPoolExecutor policies (API 21; kotlinx.coroutines sets removeOnCancel by reflection). The values are kept and
  // readable with Java's defaults; the timer queue here never runs a cancelled task, and shutdown keeps its existing behaviour.
  for (const [policy, slot, initial] of [['RemoveOnCancelPolicy', 'removeOnCancel', false], ['ContinueExistingPeriodicTasksAfterShutdownPolicy', 'continuePeriodicAfterShutdown', false], ['ExecuteExistingDelayedTasksAfterShutdownPolicy', 'executeDelayedAfterShutdown', true]]) {
    def(STPE, 'set' + policy, '(Z)V', (r, _m, [self, value]) => { pool(r, self)[slot] = !!value; });
    def(STPE, 'get' + policy, '()Z', (r, _m, [self]) => (pool(r, self)[slot] ?? initial) ? 1 : 0);
  }
  const scheduled = (r, self, task, delayMs, periodMs, wrap) => {
    if (task === null) throwNew(r, 'Ljava/lang/NullPointerException;');
    const p = pool(r, self); if (p.shutdown) { reject(r, self, task); return null; }
    const futureTask = r.allocate(SCHEDULED_TASK); r.object(futureTask).future = wrap(futureTask); r.object(futureTask).schedule = { due: platform.clock.now() + delayMs, period: periodMs };
    const fire = () => {
      const f = ft(r, futureTask); if (isDone(f) || p.shutdown) return;
      vcall(r, self, TPE, 'execute', [RUNNABLE], 'V', [runnableFor(r, futureTask, f, self, fire)]);
    };
    platform.queueTask(fire, delayMs, [futureTask, self]); return futureTask;
  };
  // A recurring task runs its body, then re-arms itself; a one-shot is the FutureTask itself.
  const runnableFor = (r, futureTask, f, self, fire) => { const s = r.object(futureTask).schedule; if (s.period === 0) return futureTask; const task = r.allocate(WORKER); r.object(task).held = [futureTask, self, f.runnable]; r.object(task).periodic = () => {
    if (f.state !== 'new') return undefined;
    // the body runs as a Java call of this worker's run() (an Invoke continuation), not nested in host code: a body that waits (a network exchange, a lock) parks the worker
    // like any other Java wait; nested, its wait sat on the JavaScript stack and a network wait there ended the app ("cannot suspend")
    return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [f.runnable], 'virtual',
      () => { if (f.state === 'new' && !pool(r, self).shutdown) platform.queueTask(fire, s.period > 0 ? s.period : -s.period, [futureTask, self, f.runnable]); return undefined; },
      error => { if (!error?.value) throw error; f.state = 'failed'; f.failure = error.value; return undefined; });
  }; return task; };
  const ms = (r, t, unit) => Number(vcall(r, unit, UNIT, 'toMillis', ['J'], 'J', [t]));
  def(STPE, 'schedule', `(${RUNNABLE}J${UNIT})Ljava/util/concurrent/ScheduledFuture;`, (r, _m, [self, c, t, u]) => scheduled(r, self, c, ms(r, t, u), 0, () => ({ callable: null, runnable: c, result: null, value: null, state: 'new' })));
  def(STPE, 'schedule', `(${CALLABLE}J${UNIT})Ljava/util/concurrent/ScheduledFuture;`, (r, _m, [self, c, t, u]) => scheduled(r, self, c, ms(r, t, u), 0, () => ({ callable: c, runnable: null, state: 'new' })));
  def(STPE, 'scheduleAtFixedRate', `(${RUNNABLE}JJ${UNIT})Ljava/util/concurrent/ScheduledFuture;`, (r, _m, [self, c, init, period, u]) => { if (period <= 0n) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); return scheduled(r, self, c, ms(r, init, u), ms(r, period, u), () => ({ callable: null, runnable: c, state: 'new' })); });
  def(STPE, 'scheduleWithFixedDelay', `(${RUNNABLE}JJ${UNIT})Ljava/util/concurrent/ScheduledFuture;`, (r, _m, [self, c, init, delay, u]) => { if (delay <= 0n) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); return scheduled(r, self, c, ms(r, init, u), -ms(r, delay, u), () => ({ callable: null, runnable: c, state: 'new' })); });
  def(SCHEDULED_TASK, 'getDelay', `(${UNIT})J`, (r, _m, [self, unit]) => BigInt(Math.max(0, Math.round(r.object(self).schedule.due - platform.clock.now()))));

  // ---- Executors -------------------------------------------------------------------------------------------------------------------------------
  const build = (r, core, max, keepMs, queue, factory) => {
    const executor = r.allocate(TPE); configure(r, executor, core, max, BigInt(keepMs), null, queue, factory, null); return executor;
  };
  const linked = r => newObject(r, 'Ljava/util/concurrent/LinkedBlockingQueue;', [], []), synchronous = r => newObject(r, 'Ljava/util/concurrent/SynchronousQueue;', [], []);
  const poolSize = (r, n) => { if (n <= 0) throwNew(r, 'Ljava/lang/IllegalArgumentException;'); return n; };
  def(EXECUTORS, 'newFixedThreadPool', `(I)Ljava/util/concurrent/ExecutorService;`, (r, _m, [n]) => build(r, poolSize(r, n), n, 0, linked(r), null), { static: true });
  def(EXECUTORS, 'newFixedThreadPool', `(I${FACTORY})Ljava/util/concurrent/ExecutorService;`, (r, _m, [n, f]) => build(r, poolSize(r, n), n, 0, linked(r), f), { static: true });
  def(EXECUTORS, 'newSingleThreadExecutor', '()Ljava/util/concurrent/ExecutorService;', r => build(r, 1, 1, 0, linked(r), null), { static: true });
  def(EXECUTORS, 'newSingleThreadExecutor', `(${FACTORY})Ljava/util/concurrent/ExecutorService;`, (r, _m, [f]) => build(r, 1, 1, 0, linked(r), f), { static: true });
  def(EXECUTORS, 'newCachedThreadPool', '()Ljava/util/concurrent/ExecutorService;', r => build(r, 0, 2147483647, 60000, synchronous(r), null), { static: true });
  def(EXECUTORS, 'newCachedThreadPool', `(${FACTORY})Ljava/util/concurrent/ExecutorService;`, (r, _m, [f]) => build(r, 0, 2147483647, 60000, synchronous(r), f), { static: true });
  def(EXECUTORS, 'newScheduledThreadPool', '(I)Ljava/util/concurrent/ScheduledExecutorService;', (r, _m, [n]) => newObject(r, STPE, ['I'], [n]), { static: true });
  def(EXECUTORS, 'newScheduledThreadPool', `(I${FACTORY})Ljava/util/concurrent/ScheduledExecutorService;`, (r, _m, [n, f]) => newObject(r, STPE, ['I', FACTORY], [n, f]), { static: true });
  def(EXECUTORS, 'newSingleThreadScheduledExecutor', '()Ljava/util/concurrent/ScheduledExecutorService;', r => newObject(r, STPE, ['I'], [1]), { static: true });
  def(EXECUTORS, 'newSingleThreadScheduledExecutor', `(${FACTORY})Ljava/util/concurrent/ScheduledExecutorService;`, (r, _m, [f]) => newObject(r, STPE, ['I', FACTORY], [1, f]), { static: true });
  // unconfigurable*: the JDK wraps the executor to hide its configuration methods; here the same pool object is returned (a documented difference: a cast to ThreadPoolExecutor would succeed).
  def(EXECUTORS, 'unconfigurableExecutorService', '(Ljava/util/concurrent/ExecutorService;)Ljava/util/concurrent/ExecutorService;', (r, _m, [e]) => e ?? throwNew(r, 'Ljava/lang/NullPointerException;'), { static: true });
  def(EXECUTORS, 'unconfigurableScheduledExecutorService', '(Ljava/util/concurrent/ScheduledExecutorService;)Ljava/util/concurrent/ScheduledExecutorService;', (r, _m, [e]) => e ?? throwNew(r, 'Ljava/lang/NullPointerException;'), { static: true });
  def(EXECUTORS, 'defaultThreadFactory', `()${FACTORY}`, r => defaultFactory(r), { static: true });
  def(EXECUTORS, 'callable', `(${RUNNABLE})${CALLABLE}`, (r, _m, [task]) => { if (task === null) throwNew(r, 'Ljava/lang/NullPointerException;'); const c = r.allocate('Ljava/util/concurrent/Executors$RunnableAdapter;'); r.object(c).adapter = { task, result: null }; return c; }, { static: true });   // Executors.callable(task): the result is null
  def(EXECUTORS, 'callable', `(${RUNNABLE}${OBJECT})${CALLABLE}`, (r, _m, [task, result]) => { const c = r.allocate('Ljava/util/concurrent/Executors$RunnableAdapter;'); r.object(c).adapter = { task, result }; return c; }, { static: true });
  type('Ljava/util/concurrent/Executors$RunnableAdapter;', OBJECT, [CALLABLE], { allocatable: true });
  def('Ljava/util/concurrent/Executors$RunnableAdapter;', 'call', `()${OBJECT}`, (r, _m, [self]) => { const a = r.object(self).adapter; return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [a.task], 'virtual', () => a.result); });

  // CountDownLatch, Semaphore, CyclicBarrier, Phaser, Exchanger, ReentrantLock, ReentrantReadWriteLock and their Conditions are the original libcore classes over AbstractQueuedSynchronizer + LockSupport.

  // ForkJoinPool.managedBlock(ManagedBlocker): outside a ForkJoinPool worker (this VM has none) it is the documented loop `while (!blocker.isReleasable() && !blocker.block());`, run as chained
  // continuations of the calling green thread so that a blocker that parks (Phaser's QNode over LockSupport) suspends only this thread.
  const FORK_JOIN = 'Ljava/util/concurrent/ForkJoinPool;', MANAGED_BLOCKER = 'Ljava/util/concurrent/ForkJoinPool$ManagedBlocker;';
  type(FORK_JOIN, OBJECT, [], { allocatable: false }); type(MANAGED_BLOCKER, OBJECT); registry.interfaces.set(MANAGED_BLOCKER, []);
  const blockerCall = (name, blocker, then) => new Invoke({ owner: MANAGED_BLOCKER, name, parameters: [], result: 'Z', signature: '()Z' }, [blocker], 'virtual', then);
  def(FORK_JOIN, 'commonPool', `()${FORK_JOIN}`, r => (r.commonPoolStandIn ??= r.makeObject(FORK_JOIN)), { static: true });   // only ever compared with an executor (CompletableFuture.screenExecutor): there is no pool behind it
  def(FORK_JOIN, 'getCommonPoolParallelism', '()I', () => 1, { static: true });   // no work-stealing pool: CompletableFuture's default executor is its thread-per-task fallback
  def(FORK_JOIN, 'managedBlock', `(${MANAGED_BLOCKER})V`, (r, _m, [blocker]) => {
    if (blocker === null || blocker === 0 || blocker === undefined) throwNew(r, 'Ljava/lang/NullPointerException;');
    const loop = () => blockerCall('isReleasable', blocker, releasable => releasable ? undefined : blockerCall('block', blocker, done => done ? undefined : loop()));
    return loop();
  }, { static: true });

  // ---- AtomicMarkableReference / AtomicStampedReference (a single thread runs at a time, so compare-and-set is a plain compare + assign) ------------------------
  for (const [owner, code, getter] of [['Ljava/util/concurrent/atomic/AtomicMarkableReference;', 'Z', 'isMarked'], ['Ljava/util/concurrent/atomic/AtomicStampedReference;', 'I', 'getStamp']]) {
    type(owner, OBJECT, [], { allocatable: true });
    const a = (r, ref) => r.object(ref).atomic ?? throwNew(r, 'Ljava/lang/IllegalStateException;', 'atomic used before construction');
    const field = code === 'Z' ? 'mark' : 'stamp', norm = v => code === 'Z' ? (v ? 1 : 0) : v | 0;
    def(owner, '<init>', `(${OBJECT}${code})V`, (r, _m, [self, ref, v]) => { r.object(self).atomic = { ref, [field]: norm(v) }; });
    def(owner, 'getReference', `()${OBJECT}`, (r, _m, [self]) => a(r, self).ref); def(owner, getter, `()${code}`, (r, _m, [self]) => a(r, self)[field]);
    def(owner, 'get', `([${code})${OBJECT}`, (r, _m, [self, holder]) => { r.array(holder).elements[0] = a(r, self)[field]; return a(r, self).ref; });
    const same = (x, y) => x === y || (x && y && typeof x === 'object' && typeof y === 'object' && x.ref === y.ref);
    const cas = (r, _m, [self, expected, next, expectedV, nextV]) => { const st = a(r, self); if (same(st.ref, expected) && st[field] === norm(expectedV)) { st.ref = next; st[field] = norm(nextV); return 1; } return 0; };
    def(owner, 'compareAndSet', `(${OBJECT}${OBJECT}${code}${code})Z`, cas); def(owner, 'weakCompareAndSet', `(${OBJECT}${OBJECT}${code}${code})Z`, cas);
    def(owner, 'set', `(${OBJECT}${code})V`, (r, _m, [self, ref, v]) => { const st = a(r, self); st.ref = ref; st[field] = norm(v); });
    def(owner, code === 'Z' ? 'attemptMark' : 'attemptStamp', `(${OBJECT}${code})Z`, (r, _m, [self, expected, v]) => { const st = a(r, self); if (!same(st.ref, expected)) return 0; st[field] = norm(v); return 1; });
  }

  // ---- type bookkeeping for interfaces implemented by host types ----------------------------------------------------------------------------------
  const hierarchy = { 'Ljava/util/concurrent/Executor;': [], 'Ljava/util/concurrent/ExecutorService;': ['Ljava/util/concurrent/Executor;'], 'Ljava/util/concurrent/ScheduledExecutorService;': ['Ljava/util/concurrent/ExecutorService;'],
    'Ljava/util/concurrent/RunnableFuture;': [RUNNABLE, FUTURE], 'Ljava/util/concurrent/Delayed;': ['Ljava/lang/Comparable;'], 'Ljava/util/concurrent/ScheduledFuture;': ['Ljava/util/concurrent/Delayed;', FUTURE], 'Ljava/util/concurrent/RunnableScheduledFuture;': ['Ljava/util/concurrent/RunnableFuture;', 'Ljava/util/concurrent/ScheduledFuture;'],
    'Ljava/util/concurrent/AbstractExecutorService;': ['Ljava/util/concurrent/ExecutorService;'], 'Ljava/util/Queue;': [COLLECTION], [QUEUE]: ['Ljava/util/Queue;'], 'Ljava/util/concurrent/BlockingDeque;': [QUEUE] };
  for (const [iface, parents] of Object.entries(hierarchy)) { if (!registry.parents.has(iface)) registry.parents.set(iface, OBJECT); registry.interfaces.set(iface, parents); }
  registry.interfaces.set(TPE, ['Ljava/util/concurrent/ExecutorService;', 'Ljava/util/concurrent/Executor;']);
  // ---- Activity.runOnUiThread (android-13.0.0_r1 Activity.java): run now when already on the UI thread, otherwise post to the main Looper's Handler. Looper, MessageQueue, Handler and Message are the
  // original framework classes (see looper-host.js); Looper.prepare()/loop() and HandlerThread run as ordinary green threads parked in MessageQueue.nativePollOnce. ----------------------
  const LOOPER = 'Landroid/os/Looper;', HANDLER_CLASS = 'Landroid/os/Handler;';
  def('Landroid/app/Activity;', 'runOnUiThread', `(${RUNNABLE})V`, (r, _m, [, action]) => {
    if (action === null) throwNew(r, 'Ljava/lang/NullPointerException;');
    if ((r.thread ?? r.scheduler.mainThread()) === r.scheduler.main) return new Invoke({ owner: RUNNABLE, name: 'run', parameters: [], result: 'V', signature: '()V' }, [action], 'virtual');
    const handler = r.allocate(HANDLER_CLASS), looper = scall(r, LOOPER, 'getMainLooper', [], LOOPER);
    r.dispatch({ owner: HANDLER_CLASS, name: '<init>', parameters: [LOOPER], result: 'V', signature: `(${LOOPER})V` }, [handler, looper], 'direct');
    vcall(r, handler, HANDLER_CLASS, 'post', [RUNNABLE], 'Z', [action]);
  });
  return { ...registry, interfaces: registry.interfacesOf, helpUntil, currentThread, mainThread, [GC_ROOTS](visit) { for (const hook of shutdownHooks.values()) visit(hook); } };
}
