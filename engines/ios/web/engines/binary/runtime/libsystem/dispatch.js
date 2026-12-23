// libdispatch at the symbol boundary, on the engine's green threads. Queues are objects of the lab (a guest allocation names each one); work items run on
// a pool of worker threads (non-main queues; a serial queue runs one item at a time, in order) or on the main thread inside dispatch_main (the main queue).
// Timers (dispatch_after, timer sources) use the process clocks. What the lab does not run fails by name; vouchers do not exist (voucher_copy is NULL).
// Objects are reference counted and freed as libdispatch frees them ("lifetimes" below); work run off the main thread drains autorelease pools as
// libdispatch's workers do ("autorelease pools" below).
// Swift jobs (dispatch_async_swift_job) run as libdispatch runs them: the job's metadata is a DispatchClassMetadata whose VTableInvoke (metadata + 48 with
// ObjC interop: Kind, Opaque, OpaqueObjC[3], VTableType, VTableInvoke) is called with (job, NULL, 0).
import { tolerate } from './tolerant.js';
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32 } from './libc.js';

const NOW = 0n, FOREVER = 0xffffffffffffffffn, MONO = 1n << 63n, WALL = 1n << 62n;

const KERN_OPERATION_TIMED_OUT = 49;   // what libdispatch's waits answer on a timeout (_DSEMA4_TIMEOUT), measured on macOS
export function addDispatch(lib, data, ctx) {
  const before = new Set(Object.keys(lib));   // the functions this module adds are wrapped at the end (`entry`: which one runs, for the stop messages)
  const queues = new Map();   // guest address -> { label, serial, main, items: [], busy, context, specific }
  const timers = [];          // { at (ms on p.now), queue, run }
  let workers = 0;
  // ---- lifetimes. Each object the lab makes (queues, workloops, sources, groups, semaphores, data, I/O channels) is counted as libdispatch counts it:
  // `xref`, the references the program holds (dispatch_retain / dispatch_release, os_retain / os_release, -retain / -release from Objective-C and Swift),
  // and `iref`, the uses inside libdispatch: one for all of the program's references, plus one per work item queued or running on a queue, per queue
  // that targets it, per source on it, per armed timer of a source, per pending dispatch_after, group notification or group entry, per semaphore wait.
  // The program's last reference runs the checks libdispatch traps on (releasing a suspended or an inactive queue or source, a semaphore still in use)
  // and stops a source (no more events, no cancel handler unless it was cancelled); the last use frees the object: its finalizer (when it has a
  // context) is submitted to its target queue, its buffer and handler blocks released, its memory freed. The root queues, the main queue, queue
  // attributes and dispatch_data_empty are global objects that are never freed. A freed object's address is remembered (the last GRAVES_MAX), so a
  // later release (an over-release) or use of it stops by name.
  const lives = new Map(), graves = new Map(), GRAVES_MAX = 4096;
  const kindName = R => `a dispatch ${R.kind}${R.label !== undefined ? ` [${R.label}]` : ''}`;
  const born = (R, kind, addr) => { Object.assign(R, { addr, kind, xref: 1, iref: 1, finalizer: 0 }); R.context ??= 0; lives.set(addr, R); graves.delete(addr); return R; };
  const freedAt = a => { const g = graves.get(a); return g ? `${g}, already freed (its last reference was released)` : null; };
  const useAfterFree = (p, a, what = callSite(p)) => { const g = freedAt(a); if (g) throw new APKError(`${what} on 0x${a.toString(16)}, ${g}: a use after free (a crash or worse on a device)`, { kind: 'libsystem-dispatch', useAfterFree: true, function: entry?.name ?? null }); };
  // the program's references: false for an address that is not a counted object (a global object, an os_log object, ...), which keeps no count
  const xretain = (p, a) => {
    const R = lives.get(a); if (!R) { useAfterFree(p, a, 'retain'); return false; }
    if (R.xref <= 0) throw new APKError(`${callSite(p)}: retain of ${kindName(R)} at 0x${a.toString(16)} after its last release (BUG IN CLIENT OF LIBDISPATCH: Resurrection of an object)`, { kind: 'process-abort' });
    R.xref++; return true;
  };
  const xrelease = (p, a) => {
    const R = lives.get(a);
    if (!R) { if (graves.has(a)) throw new APKError(`${callSite(p)} on 0x${a.toString(16)}, ${freedAt(a)}: an over-release (BUG IN CLIENT OF LIBDISPATCH: Over-release of an object)`, { kind: 'process-abort' }); return false; }
    if (R.xref <= 0) throw new APKError(`${callSite(p)}: release of ${kindName(R)} at 0x${a.toString(16)} after its last release (BUG IN CLIENT OF LIBDISPATCH: Over-release of an object)`, { kind: 'process-abort' });
    if (--R.xref === 0) { R.lastRelease?.(p); irelease(p, R); }
    return true;
  };
  const iretain = R => { if (R && lives.get(R.addr) === R) R.iref++; return R; };
  const irelease = (p, R) => { if (!R || lives.get(R.addr) !== R) return; if (--R.iref === 0) dispose(p, R); };
  const dispose = (p, R) => {
    lives.delete(R.addr); graves.set(R.addr, kindName(R)); if (graves.size > GRAVES_MAX) graves.delete(graves.keys().next().value);
    R.free(p);   // the kind's own state: its map entry, buffers, handler blocks, the uses it holds of other objects
    if (R.finalizer && R.context) enqueueOn(p, queueOf(p, R.finalizerQueue?.(p) ?? globalQueue(p, 0)), { fn: R.finalizer, args: [R.context] });
    R.release?.(p);   // what it holds that must stay until the finalizer is queued (its target queue)
    // its memory; an object Objective-C formed a weak reference to is first cleared from objc's tables (objc_destructInstance), as objc's dealloc does
    if (R.weak && objc.destruct) deferred.push({ fn: objc.destruct, args: [R.addr], then: pp => pp.free(R.addr) }); else p.free(R.addr);
  };
  // the guest calls a release leads to (a handler block's _Block_release, objc_destructInstance) run as top-level guest calls at the next point that can
  // chain them (the release function's return, a work item's end, a worker looking for work), never nested in JavaScript: they can run code that waits
  const deferred = [];
  const objc = { push: 0, pop: 0, destruct: 0, autorelease: 0 };
  (ctx.objcReady ??= []).push(p => {
    const img = p.dyld.images.find(i => i.installName === '/usr/lib/libobjc.A.dylib'); if (!img) return;
    const f = name => p.dyld.lookupIn(img, name) ?? 0;
    Object.assign(objc, { push: f('_objc_autoreleasePoolPush'), pop: f('_objc_autoreleasePoolPop'), destruct: f('_objc_destructInstance'), autorelease: f('__objc_rootAutorelease') });
  });
  const blockReleaseFn = p => p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__Block_release');
  const releaseBlockLater = (p, copy) => { if (copy) deferred.push({ fn: blockReleaseFn(p), args: [copy] }); };
  // a block the lab keeps (a handler) with a count of the work items that use it: released when it is dropped and no item uses it any more
  const kept = (p, b) => { const copy = blockCopy(p, b); return { copy, fn: p.memory.readPtr(copy + 16), uses: 0, dropped: false }; };
  const useKept = k => { k.uses++; return p => { if (--k.uses === 0 && k.dropped) releaseBlockLater(p, k.copy); }; };
  const dropKept = (p, k) => { if (!k || k.dropped) return; k.dropped = true; if (!k.uses) releaseBlockLater(p, k.copy); };
  // ---- running guest code at the top level: `calls` ({ fn, args, then? } each, `then(p)` after it returns), then `done(p)` (which may queue more),
  // then the calls released objects queued (deferred), then `next` (an address, or a function that sets the registers and the jump)
  const chainAll = (p, c, calls, next, done = null) => { const t = p.threads.current; (t.chains ??= []).push({ calls: calls.filter(Boolean), next, done, cur: null }); chainStep(p, c); };
  const chainStep = (p, c) => {
    const t = p.threads.current, st = t.chains[t.chains.length - 1];
    if (st.cur) { const th = st.cur.then; st.cur = null; th?.(p); }
    let call = st.calls.shift();
    if (!call && st.done) { const d = st.done; st.done = null; d(p); call = st.calls.shift(); }
    if (!call && deferred.length) { st.calls.push(...deferred.splice(0)); call = st.calls.shift(); }
    if (!call) { t.chains.pop(); if (typeof st.next === 'function') st.next(p, c); else c.jumpTo = st.next; return; }
    st.cur = call; call.args.forEach((v, i) => { c.x[i] = BigInt.asUintN(64, BigInt(v)); });
    c.x[30] = BigInt(p.hostEntry('dispatch:chain', chainStep)); c.jumpTo = call.fn;
  };
  // a lab function that returns `r` after the deferred calls: chained here when there are any (the function had not jumped elsewhere)
  const returnAfterDeferred = (p, c, r) => {
    if (!deferred.length || r === BLOCKED || c.jumpTo !== undefined || c.x?.[30] === undefined) return r;   // (not for a lab-made argument list)
    const lr = Number(c.x[30]); chainAll(p, c, deferred.splice(0), (pp, cc) => { if (r !== undefined) cc.x[0] = BigInt.asUintN(64, BigInt(r)); cc.jumpTo = lr; }); return undefined;
  };
  // a queue: serial (one item at a time, in order) or concurrent (items run on several workers; a barrier item waits for the running ones and holds back the
  // later ones); `running` counts its items executing now. qos/rel are what dispatch_queue_get_qos_class reports; inactive and suspended hold its items back.
  // `freq` is the autorelease frequency (DISPATCH_AUTORELEASE_FREQUENCY_INHERIT 0, WORK_ITEM 1, NEVER 2); `root` the global queue a queue was targeted
  // at (its target is then null: the root), where its finalizer runs
  const newQueue = (p, label, { serial = true, main = false, size = 128, at = 0, qos = 0, rel = 0, inactive = false, global = false, workloop = false, target = null, ownQos = false, freq = 0, root = 0, cls = main ? 'OS_dispatch_queue_main' : workloop ? 'OS_dispatch_workloop' : global ? 'OS_dispatch_queue_global' : serial ? 'OS_dispatch_queue_serial' : 'OS_dispatch_queue_concurrent' } = {}) => { const a = at || p.malloc(size); if (!at) p.memory.fill(a, 0, size); ctx.osObject(p, a, cls);   // dispatch objects are Objective-C objects (libsystem/os-objects.js)
    const Q = { addr: a, label, serial, main, global, workloop, freq, root, items: [], busy: false, running: 0, barrierActive: false, inactive, suspended: 0, qos, rel, ownQos, target, inner: 0, context: 0, specific: new Map() };
    queues.set(a, Q);
    if (!main && !global) {   // the main queue and the root queues are global objects
      born(Q, workloop ? 'workloop' : 'queue', a); iretain(target);
      Q.lastRelease = () => { if (Q.inactive || Q.suspended) throw new APKError(`the last release of [${Q.label}] while it is ${Q.inactive ? 'inactive (never activated)' : `suspended (count ${Q.suspended})`} (BUG IN CLIENT OF LIBDISPATCH: Release of ${Q.inactive ? 'an inactive' : 'a suspended'} object)`, { kind: 'process-abort' }); };
      Q.free = pp => { queues.delete(a); for (const v of Q.specific.values()) if (v.destructor) enqueueOn(pp, queueOf(pp, globalQueue(pp, 0)), { fn: v.destructor, args: [v.ctx] }); if (Q.labelPtr) pp.free(Q.labelPtr); };
      Q.finalizerQueue = pp => Q.target?.addr ?? (Q.root || globalQueue(pp, 0, Q.serial ? OVERCOMMIT : 0));
      Q.release = pp => irelease(pp, Q.target);
    }
    return a; };
  // the target hierarchy (dispatch_set_target_queue, dispatch_queue_create_with_target): a queue's items run under each queue up its chain. A serial queue in
  // the chain lets one item of its whole subtree run at a time (`inner` counts its subqueues' items running); a suspended, inactive or barrier-holding one
  // holds the subtree back; a chain that ends at the main queue runs on the main thread. A global target is the root (null), as libdispatch's default.
  const ancestors = Q => { const out = []; for (let T = Q.target; T; T = T.target) out.push(T); return out; };
  const mainBound = Q => { for (let T = Q; T; T = T.target) if (T.main) return true; return false; };
  const chainHeld = Q => { for (let T = Q.target; T; T = T.target) { if (T.inactive || T.suspended || T.barrierActive) return true; if (T.serial && !T.global && (T.running > 0 || T.inner > 0)) return true; } return false; };
  // the libdispatch function running now and its caller (set by the wrapper at the end of this module), so a bad argument's stop names both
  let entry = null;
  const callSite = (p, e = entry) => e ? `${e.name} called at ${p.describe(e.caller)}` : 'a libdispatch function';
  // Retain queue and tolerant NULL returns on the calling thread even when other threads make many host calls.
  const zeroHint = p => {
    const history = p.threads.current.dispatchZeroReturns ?? [];
    const candidates = history.slice(-4).reverse().map(r => {
      const name = r.tolerant ? `${r.tolerant.name} (missing, tolerant answer)` : p.hostNames[r.index];
      const args = r.priority === undefined ? '' : ` [priority ${r.priority}, flags ${r.flags}]`;
      return `${name} from ${p.describe(r.caller)} (${p.hostSeq - r.seq} lab calls ago)${args}`;
    });
    return candidates.length ? `; answered NULL on this thread shortly before: ${candidates.join('; ')}` : '';
  };
  const queueOf = (p, q, e = entry) => {
    const a = Number(q), Q = queues.get(a); if (Q) return Q;
    const details = {
      kind: 'libsystem-dispatch', function: e?.name ?? null,
      caller: e ? p.describe(e.caller) : null, threadId: p.threads.current.tid,
    };
    if (!a) throw new APKError(`${callSite(p, e)} with a NULL queue: libdispatch dereferences it (EXC_BAD_ACCESS on a device)${zeroHint(p)}`, { ...details, nullQueue: true });
    throw new APKError(`${callSite(p, e)} with 0x${a.toString(16)}, which is not a dispatch queue the lab made (${p.describe(a)})`, details);
  };
  data._dispatch_main_q = p => { const a = p.malloc(256); p.memory.fill(a, 0, 256); newQueue(p, 'com.apple.main-thread', { main: true, at: a }); ctx.mainQueue = a; return a; };
  data._dispatch_queue_attr_concurrent = p => { const a = p.malloc(64); p.memory.fill(a, 0, 64); ctx.osObject(p, a, 'OS_dispatch_queue_attr'); ctx.concurrentAttr = a; return a; };   // queue attributes are immortal OS objects of class OS_dispatch_queue_attr, as libdispatch's (measured on macOS)
  const mainQueue = p => ctx.mainQueue ?? p.dyld.hle.get('/usr/lib/libSystem.B.dylib').lookup('__dispatch_main_q');
  // the global (root) queues, one per QoS class; the old priorities name the same queues. The default one reports QOS_CLASS_UNSPECIFIED, as libdispatch's does.
  // Each class has three root queues: the plain one, the overcommit one (DISPATCH_QUEUE_OVERCOMMIT 0x2: a thread whenever it has work, the default target of
  // serial queues and sources) and the cooperative one (DISPATCH_QUEUE_COOPERATIVE 0x4, Swift concurrency's); any other flag, both together, or an unknown
  // priority answer NULL, as libdispatch's DISPATCH_BAD_INPUT (measured on macOS: tests/src/dispatch-null.c)
  const ROOTS = { 0x21: 'user-interactive', 0x19: 'user-initiated', 0x15: 'default', 0x11: 'utility', 0x09: 'background', 0x05: 'maintenance' }, PRIORITIES = { 2: 0x19, 0: 0x15, [-2]: 0x11, [-32768]: 0x09 };
  const OVERCOMMIT = 2, COOPERATIVE = 4;
  const globals = new Map();
  const globalQueue = (p, id, flags = 0) => { const qos = Object.prototype.hasOwnProperty.call(ROOTS, id) ? id : PRIORITIES[id]; if (qos === undefined) return 0;
    if ((flags & ~(OVERCOMMIT | COOPERATIVE)) || flags === (OVERCOMMIT | COOPERATIVE)) return 0;
    const key = `${qos}/${flags}`, suffix = flags === OVERCOMMIT ? '.overcommit' : flags === COOPERATIVE ? '.cooperative' : '';
    if (!globals.has(key)) { const a = newQueue(p, `com.apple.root.${ROOTS[qos]}-qos${suffix}`, { serial: false, global: true, qos: qos === 0x15 ? 0 : qos }); queues.get(a).overcommitRoot = flags === OVERCOMMIT; globals.set(key, a); }
    return globals.get(key); };
  const defaultTarget = p => globalQueue(p, 0, OVERCOMMIT);   // what a source made with a NULL queue, or retargeted to NULL, runs on (_dispatch_get_default_queue(true))
  lib.dispatch_get_global_queue = (p, c) => { const flags = c.x[1]; return flags > 0xffn ? 0 : globalQueue(p, Number(BigInt.asIntN(64, c.x[0])), Number(flags)); };
  // queue attributes: NULL (serial), DISPATCH_QUEUE_CONCURRENT and the derived ones (QoS class, initially inactive, autorelease frequency), interned as libdispatch's are
  const attrs = new Map(), attrKeys = new Map();
  const attrOf = (p, a) => { if (!a) return { concurrent: false, qos: 0, rel: 0, inactive: false, freq: 0 }; if (a === ctx.concurrentAttr) return { concurrent: true, qos: 0, rel: 0, inactive: false, freq: 0 };
    const r = attrs.get(a); if (!r) throw new APKError(`dispatch: 0x${a.toString(16)} is not a queue attribute (${p.describe(a)})`, { kind: 'libsystem-dispatch' }); return r; };
  const internAttr = (p, info) => { const key = `${info.concurrent}/${info.qos}/${info.rel}/${info.inactive}/${info.freq}`; if (key === 'false/0/0/false/0') return 0; if (key === 'true/0/0/false/0' && ctx.concurrentAttr) return ctx.concurrentAttr;
    if (!attrKeys.has(key)) { const a = p.malloc(64); p.memory.fill(a, 0, 64); ctx.osObject(p, a, 'OS_dispatch_queue_attr'); attrs.set(a, info); attrKeys.set(key, a); } return attrKeys.get(key); };
  const QOS_CLASSES = new Set([0, 0x21, 0x19, 0x15, 0x11, 0x09, 0x05]);   // QOS_CLASS_MAINTENANCE included, as libdispatch's _dispatch_qos_class_valid
  lib.dispatch_queue_attr_make_with_qos_class = (p, c) => { const qos = u32(c, 1), rel = s32(c, 2); if (!QOS_CLASSES.has(qos) || rel > 0 || rel < -15) return 0; return internAttr(p, { ...attrOf(p, n(c, 0)), qos, rel }); };
  lib.dispatch_queue_attr_make_initially_inactive = (p, c) => internAttr(p, { ...attrOf(p, n(c, 0)), inactive: true });
  lib.dispatch_queue_attr_make_with_autorelease_frequency = (p, c) => internAttr(p, { ...attrOf(p, n(c, 0)), freq: u32(c, 1) });
  const createQueue = (p, labelPtr, attr, target = 0) => { const info = attrOf(p, attr), T = target ? queueOf(p, target) : null;
    return newQueue(p, labelPtr ? p.readString(labelPtr) : '', { serial: !info.concurrent, qos: info.qos || (T?.global ? T.qos : 0), rel: info.qos ? info.rel : T?.global ? T.rel : 0, ownQos: !!info.qos, inactive: info.inactive, freq: info.freq, root: T?.global ? T.addr : 0, target: T && !T.global ? T : null }); };   // dispatch_queue_get_qos_class: the queue's own attribute, else a global target's class; a custom target's is not reported (measured on macOS: tests/src/dispatch-more.c, launch-sink.mm)
  lib.dispatch_queue_create = (p, c) => createQueue(p, n(c, 0), n(c, 1));
  lib['dispatch_queue_create_with_target$V2'] = lib.dispatch_queue_create_with_target = (p, c) => createQueue(p, n(c, 0), n(c, 1), n(c, 2));
  // dispatch_set_target_queue(object, queue): a queue's or a source's target (NULL: the default root queue). Retargeted onto a global queue, a queue without a
  // QoS attribute of its own reports that queue's class (measured on macOS: tests/src/dispatch-targets.c); onto a custom queue, none.
  lib.dispatch_set_target_queue = (p, c) => {
    const obj = n(c, 0), tq = n(c, 1), s = sources.get(obj);
    if (s) { if (tq) queueOf(p, tq); const was = s.queue; s.queue = tq || defaultTarget(p); iretain(queues.get(s.queue)); irelease(p, queues.get(was)); return; }   // a source holds its target queue
    if (!queues.has(obj)) throw new APKError(`dispatch_set_target_queue of ${obj ? p.describe(obj) : 'NULL'}, which is not a queue or a source the lab made (the lab has no target for other dispatch objects), called at ${p.describe(entry.caller)}`, { kind: 'libsystem-dispatch' });
    const Q = queueOf(p, obj);
    if (Q.main || Q.global) return;   // a root queue or the main queue keeps its target: libdispatch returns without a change (global objects; measured on macOS)
    const T = tq ? queueOf(p, tq) : null;
    if (T?.runloop) throw new APKError(`dispatch_set_target_queue of [${Q.label}] onto a run loop queue [${T.label}]: the lab does not drain subqueues through a run loop queue`, { kind: 'libsystem-dispatch' });
    for (let X = T; X; X = X.target) if (X === Q) throw new APKError(`dispatch_set_target_queue of [${Q.label}] onto [${T.label}]: a cycle in the target hierarchy (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    const was = Q.target; Q.target = T && !T.global ? T : null; Q.root = T?.global ? T.addr : 0; iretain(Q.target); irelease(p, was);   // a queue holds its target queue
    if (!Q.ownQos) { Q.qos = T?.global ? T.qos : 0; Q.rel = T?.global ? T.rel : 0; }
    if (Q.items.length) announce(p, Q); p.threads.wake();
  };
  lib.dispatch_queue_get_qos_class = (p, c) => { const Q = queueOf(p, c.x[0]); if (n(c, 1)) p.memory.writeU32(n(c, 1), Q.main ? 0 : Q.rel); return Q.main ? 0x21 : Q.qos; };
  // workloops: serial queues of their own class; their attributes are set while inactive, and work submitted before activation is a client bug, as on a device
  lib.dispatch_workloop_create = (p, c) => newQueue(p, n(c, 0) ? p.readString(n(c, 0)) : '', { workloop: true });
  lib.dispatch_workloop_create_inactive = (p, c) => newQueue(p, n(c, 0) ? p.readString(n(c, 0)) : '', { workloop: true, inactive: true });
  const workloopAttr = what => (p, c) => { const Q = queueOf(p, c.x[0]); if (!Q.workloop) throw new APKError(`${what} on [${Q.label}], which is not a workloop (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    if (!Q.inactive) throw new APKError(`${what} on the workloop [${Q.label}] after it was activated (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' }); Q[what] = c.x[1];
    if (what === 'dispatch_workloop_set_autorelease_frequency') Q.freq = Number(c.x[1] & 0xffffffffn); };
  lib.dispatch_workloop_set_autorelease_frequency = workloopAttr('dispatch_workloop_set_autorelease_frequency');
  lib.dispatch_workloop_set_os_workgroup = workloopAttr('dispatch_workloop_set_os_workgroup');
  // never NULL (the header: a queue made without a label answers ""). The NULL argument (DISPATCH_CURRENT_QUEUE_LABEL) is the current queue's label; outside any queue
  // the main thread answers the main queue's and any other thread the default overcommit root queue's, as libdispatch (measured on macOS: tests/src/queue-labels.c).
  lib.dispatch_queue_get_label = (p, c) => {
    const Q = queueOf(p, c.x[0] || currentOrDefault(p));
    Q.labelPtr ??= p.allocString(Q.label);
    return Q.labelPtr;
  };
  const current = p => p.threads.current.dispatchQueue ?? (p.threads.current.main && p.threads.current.inMainQueue ? queues.get(mainQueue(p)) : null);
  const currentOrDefault = p => current(p)?.addr ?? (p.threads.current.main ? mainQueue(p) : defaultTarget(p));
  ctx.currentQueueLabel = p => current(p)?.label ?? null;   // a fault report names the queue a dispatch block ran on (macho/provenance.js)
  lib.dispatch_get_current_queue = currentOrDefault;
  const onQueue = (p, want) => { const cur = current(p); return (!!cur && (cur === want || ancestors(cur).includes(want))) || (want.main && p.threads.current.main); };   // the current item runs on `want` or on a queue under it
  lib['dispatch_assert_queue$V2'] = lib.dispatch_assert_queue = (p, c) => { const want = queueOf(p, c.x[0]), cur = current(p); if (!onQueue(p, want)) throw new APKError(`dispatch_assert_queue: BUG IN CLIENT OF LIBDISPATCH: Block was expected to execute on queue [${want.label}] (it runs on ${cur ? `[${cur.label}]` : 'no queue'}), from ${p.describe(Number(c.x[30]) - 4)}`, { kind: 'process-abort' }); };
  lib['dispatch_assert_queue_not$V2'] = lib.dispatch_assert_queue_not = (p, c) => { const want = queueOf(p, c.x[0]), cur = current(p); if (cur && (cur === want || ancestors(cur).includes(want))) throw new APKError('dispatch_assert_queue_not: BUG IN CLIENT OF LIBDISPATCH: Block was expected not to execute on this queue', { kind: 'process-abort' }); };
  // every dispatch object has a context (queues, sources, groups, semaphores, data, I/O channels: measured on macOS); NULL or another address is a crash on a device
  const contextOf = (p, a) => { const Q = queues.get(a) ?? sources.get(a) ?? groups.get(a) ?? sems.get(a) ?? datas.get(a) ?? channels.get(a);
    if (!Q) { useAfterFree(p, a); throw new APKError(`${callSite(p)} on ${a ? `0x${a.toString(16)}, which is not a dispatch object the lab made (${p.describe(a)})` : 'NULL: libdispatch dereferences it (EXC_BAD_ACCESS on a device)'}${a ? '' : zeroHint(p)}`, { kind: 'libsystem-dispatch', function: entry?.name ?? null }); } return Q; };
  lib.dispatch_set_context = (p, c) => { contextOf(p, n(c, 0)).context = n(c, 1); };
  lib.dispatch_get_context = (p, c) => contextOf(p, n(c, 0)).context;
  // dispatch_set_finalizer_f: called with the object's context (when it has one) on its target queue once the object is freed; a global object is never freed
  lib.dispatch_set_finalizer_f = (p, c) => { contextOf(p, n(c, 0)).finalizer = n(c, 1); };
  // a queue-specific value's destructor runs on the default root queue when the value is replaced (or set to NULL) and when the queue is freed
  lib.dispatch_queue_set_specific = (p, c) => { const Q = queueOf(p, c.x[0]), key = n(c, 1), ctxv = n(c, 2), old = Q.specific.get(key);
    if (old?.destructor) enqueueOn(p, queueOf(p, globalQueue(p, 0)), { fn: old.destructor, args: [old.ctx] });
    if (ctxv) Q.specific.set(key, { ctx: ctxv, destructor: n(c, 3) }); else Q.specific.delete(key); };
  lib.dispatch_queue_get_specific = (p, c) => queueOf(p, c.x[0]).specific.get(n(c, 1))?.ctx ?? 0;
  lib.dispatch_get_specific = (p, c) => { const k = n(c, 0); for (let Q = current(p); Q; Q = Q.target) if (Q.specific.has(k)) return Q.specific.get(k).ctx; return 0; };   // the current queue, then up its target hierarchy
  // reference counting (lifetimes, above): os_retain / os_release also take the lab's other OS objects (os_log, workgroups), which are never freed
  lib.dispatch_retain = lib.os_retain = (p, c) => { const a = n(c, 0); if (!a && entry?.name === 'dispatch_retain') throw new APKError(`dispatch_retain of NULL called at ${p.describe(entry.caller)}: libdispatch dereferences it (EXC_BAD_ACCESS on a device)`, { kind: 'libsystem-dispatch' }); xretain(p, a); return c.x[0]; };
  lib.dispatch_release = lib.os_release = (p, c) => { const a = n(c, 0); if (!a && entry?.name === 'dispatch_release') throw new APKError(`dispatch_release of NULL called at ${p.describe(entry.caller)}: libdispatch dereferences it (EXC_BAD_ACCESS on a device)`, { kind: 'libsystem-dispatch' }); xrelease(p, a); return c.x[0]; };
  // the Objective-C side (libsystem/os-objects.js: OS_object's -retain, -release, -autorelease, -retainCount, weak references) for the counted objects;
  // null for another address, which keeps the immortal answers. -autorelease puts the object in the thread's pool (objc's _objc_rootAutorelease, tail-called).
  ctx.dispatchObjects = {
    counted: a => lives.has(a) || graves.has(a),
    reused: a => { graves.delete(a); },   // an address the lab makes a new OS object at is no longer a freed one
    retain: (p, a) => xretain(p, a),
    release: (p, c, a) => { const prev = entry; entry = { name: '-[OS_object release]', caller: Number(c.x[30]) - 4 }; try { xrelease(p, a); } finally { entry = prev; } return returnAfterDeferred(p, c, undefined); },
    autorelease: (p, c, a) => { if (!objc.autorelease) return false; c.x[0] = BigInt(a); c.jumpTo = objc.autorelease; return true; },
    retainCount: a => lives.get(a)?.xref,
    tryRetain: (p, a) => { const R = lives.get(a); if (!R || R.xref <= 0) return 0; R.xref++; return 1; },
    deallocating: a => { const R = lives.get(a); return !R || R.xref <= 0; },
    allowsWeak: a => { const R = lives.get(a); if (!R) return !graves.has(a); R.weak = true; return R.xref > 0; },
  };
  // activation and suspension (queues, workloops, sources): dispatch_resume of an inactive object activates it; a resume without a suspension is a client bug
  const activateQueue = (p, Q) => { if (!Q.inactive) return; Q.inactive = false; if (Q.items.length) announce(p, Q); for (const R of queues.values()) if (R !== Q && R.items.length && R.target && ancestors(R).includes(Q)) announce(p, R); p.threads.wake(); };   // its subqueues' work may go on too
  lib.dispatch_activate = (p, c) => { const s = sources.get(n(c, 0)); if (s) return activateSource(p, s); activateQueue(p, queueOf(p, c.x[0])); };
  lib.dispatch_resume = (p, c) => { const s = sources.get(n(c, 0));
    if (s) { if (!s.active) return activateSource(p, s); if (!s.suspended) throw new APKError('dispatch_resume of a source that is not suspended: over-resume (BUG IN CLIENT OF LIBDISPATCH)', { kind: 'process-abort' }); if (--s.suspended === 0) resumeSource(p, s); return; }
    const Q = queueOf(p, c.x[0]); if (Q.inactive) return activateQueue(p, Q);
    if (!Q.suspended) throw new APKError(`dispatch_resume of [${Q.label}], which is not suspended: over-resume (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    if (--Q.suspended === 0) { Q.inactive = true; activateQueue(p, Q); } };
  lib.dispatch_suspend = (p, c) => { const s = sources.get(n(c, 0)); if (s) { s.suspended++; return; } queueOf(p, c.x[0]).suspended++; };
  lib.voucher_copy = lib.voucher_copy_without_importance = () => 0;   // no vouchers exist in this process
  lib.voucher_adopt = () => 0;
  // ---- time (dispatch_time_t: 0 now, ~0 forever, uptime in mach ticks (24 MHz), bit 63 continuous, bits 63|62 wall clock in ns)
  const ticksNow = p => (BigInt(Math.floor(p.readClock() * 1e6)) * 3n) / 125n;   // dispatch_time(DISPATCH_TIME_NOW, ...): a guest clock read
  lib.dispatch_time = (p, c) => { const when = c.x[0], delta = BigInt.asIntN(64, c.x[1]); if (when === FOREVER) return FOREVER; const d = (delta * 3n) / 125n;
    if ((when & (MONO | WALL)) === (MONO | WALL)) return (when + delta) | MONO | WALL; const base = when === NOW ? ticksNow(p) : when & ~MONO; return BigInt.asUintN(64, base + d) | (when & MONO); };
  lib.dispatch_walltime = (p, c) => { const ts = n(c, 0), ns = ts ? p.memory.read64(ts) * 1000000000n + p.memory.read64(ts + 8) : BigInt(Math.floor(p.readWall() * 1e6)); return BigInt.asUintN(62, ns + BigInt.asIntN(64, c.x[1])) | MONO | WALL; };
  const deadlineMs = (p, when) => { if (when === FOREVER) return Infinity; if (when === NOW) return p.now(); if ((when & (MONO | WALL)) === (MONO | WALL)) return p.now() + (Number(when & ((1n << 62n) - 1n)) / 1e6 - p.wallMs()); return Number(((when & ~MONO) * 125n) / 3n) / 1e6; };
  // ---- running work
  const enqueue = (p, q, item) => enqueueOn(p, queueOf(p, q), item);
  const enqueueOn = (p, Q, item) => {
    if (Q.workloop && Q.inactive) throw new APKError(`work submitted to the workloop [${Q.label}] before dispatch_activate (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    if (item.barrier && (Q.serial || Q.global)) item = { ...item, barrier: false };   // a barrier on a serial queue is plain work; on a global queue it is plain async (libdispatch's documented behavior)
    Q.items.push({ ...item, heldQ: true }); iretain(Q);   // a queued item holds its queue (until it has run: finishItem)
    if (Q.inactive || Q.suspended) return; announce(p, Q); p.threads.wake(); };
  // work is waiting on Q: the run loop that drains it (its port; for a queue under the main queue, the main queue's port), or the worker pool
  const announce = (p, Q) => { if (Q.port) ctx.machPorts.poke(Q.port); else if (mainBound(Q)) { const M = queues.get(mainQueue(p)); if (M?.port) ctx.machPorts.poke(M.port); } else ensureWorkers(p); };
  const ready = Q => { if (!Q.items.length || Q.inactive || Q.suspended || (Q.target && chainHeld(Q))) return false; if (Q.serial) return !Q.running && !Q.inner; if (Q.barrierActive) return false; return !Q.items[0].barrier || (Q.running === 0 && Q.inner === 0); };
  const began = (Q, item) => { Q.running++; Q.busy = true; if (item.barrier) Q.barrierActive = true; if (Q.target) { item.under = ancestors(Q); for (const T of item.under) T.inner++; } };   // the chain as it is now: a retarget while it runs does not move it
  const ended = (Q, item) => { Q.running--; Q.busy = Q.running > 0; if (item.barrier) Q.barrierActive = false; if (item.under) { for (const T of item.under) T.inner--; item.under = undefined; } };
  // ---- autorelease pools, as libdispatch's: a worker thread pushes a pool when it starts running work and pops it when it runs out of work (the "last
  // resort" pool: what a block autoreleases goes when its worker is idle, not when the block ends) or after DRAIN_MAX items in a row (the lab's bound, so a
  // worker kept busy without end does not keep everything); a queue whose autorelease frequency is DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM, its own or
  // inherited from a queue up its target chain, pops a pool around each block submitted to it asynchronously, on a worker and on the main thread (inside
  // the run loop's own pool, CFRunLoop.c); NEVER and the root queues push none per block. dispatch_sync, dispatch_apply and dispatch_once run on the
  // calling thread under its pools. A push is a short nested guest call (it allocates at most a pool page and never waits); a pop runs deallocs, so it is
  // a top-level guest call chained like the block's release. Without libobjc in the process there are no pools.
  const WORK_ITEM = 1, DRAIN_MAX = 1000;
  const perItemPool = Q => { for (let T = Q; T; T = T.target) if (T.freq) return T.freq === WORK_ITEM; return false; };
  const poolPush = p => objc.push && objc.pop ? Number(p.call(objc.push, [])) : 0;
  const poolPop = token => token ? { fn: objc.pop, args: [token] } : null;
  // A work item is { fn, args, before?, after?, release? } (before() false: skip it). Items run as TOP-LEVEL guest calls, never nested in JavaScript: the
  // lab function that starts one sets the argument registers and X30 to a continuation (a lab function of its own) and jumps to fn; the item returns into
  // the continuation, which finishes it and starts the next or returns to whoever called the draining function. A wait inside an item (a host event, a
  // mutex, mach_msg) is therefore at the top of the thread's own run and can return to the embedder (launchSliced) instead of holding the JavaScript stack.
  // `async`: the item was submitted asynchronously (not dispatch_sync), so its queue's autorelease frequency applies.
  const startItem = (p, c, Q, item, t, continuation, async = true) => {
    (t.dq ??= []).push({ Q, item, prev: t.dispatchQueue }); t.dispatchQueue = Q; began(Q, item);
    if (item.before && item.before() === false) { c.jumpTo = continuation; return; }   // skipped: straight to the continuation, which finishes it
    if (async && perItemPool(Q)) item.pool = poolPush(p);
    item.args.forEach((v, i) => { c.x[i] = BigInt.asUintN(64, BigInt(v)); });
    c.x[30] = BigInt(continuation); c.jumpTo = item.fn;
  };
  // finishing an item, from its continuation: its lab-side effects (after: a group left, a waiting dispatch_sync told), then, as top-level guest calls
  // (chainAll: a release nested in JavaScript could wait, a dealloc taking a lock, with the thread unable to suspend), the block's _Block_release and the
  // pop of its pool, still on its queue as libdispatch runs them; then the queue lets its next item run, the item's use of the queue ends, and `next`
  const finishItem = (p, c, next) => {
    const t = p.threads.current, cur = t.dq[t.dq.length - 1]; cur.item.after?.(p);
    chainAll(p, c, [cur.item.release, poolPop(cur.item.pool)], next, pp => { t.dq.pop(); ended(cur.Q, cur.item); t.dispatchQueue = cur.prev; pp.threads.wake(); if (cur.item.heldQ) irelease(pp, cur.Q); });
  };
  // the timers due now, in deadline order (equal deadlines in the order they were set): two dispatch_after items onto one queue run as their deadlines fall,
  // also when both fell due before this look (a slow slice), as libdispatch's timer heap gives them
  const dueTimers = p => { const now = p.now(), due = []; for (let i = 0; i < timers.length;) { if (timers[i].at <= now) due.push(timers.splice(i, 1)[0]); else i++; }
    due.sort((x, y) => x.at - y.at); for (const t of due) { const Q = queueOf(p, t.queue, t.from); Q.items.push({ ...t.item, heldQ: true }); iretain(Q); announce(p, Q); dropTimer(p, t); } };
  // a timer holds its queue (dispatch_after) or its source (a timer source) until it fires or is removed
  const dropTimer = (p, t) => { if (t.hold) { const h = t.hold; t.hold = null; irelease(p, h); } };
  const nextTimer = () => timers.reduce((m, t) => Math.min(m, t.at), Infinity);
  // `prefer`: the queue the worker has just run an item of, which it keeps draining while it has work, as a libdispatch worker drains a queue (up to
  // KEEP_MAX items in a row here, so the others get their turn); work made ready meanwhile on other queues waits for that, or for another worker
  const KEEP_MAX = 64;
  const pick = (p, main, prefer = null) => { dueTimers(p); dueLevel(p); if (prefer && lives.get(prefer.addr) === prefer && !prefer.runloop && !main && !(prefer.target ? mainBound(prefer) : prefer.main) && ready(prefer)) return prefer; for (const Q of queues.values()) if (!Q.runloop && (Q.target ? mainBound(Q) : Q.main) === main && ready(Q)) return Q; return null; };
  // The worker pool, as libdispatch's on the kernel's workqueue: up to cpuCount workers are made as work arrives (the lab's first ones, as before). Past that, a
  // thread is added only when work is ready, no worker is idle and the workers there are cannot take it: a private serial queue targets the OVERCOMMIT root
  // queue, so its work gets a thread whatever the others do (up to the workqueue's 512 threads); the global queues and private concurrent queues are
  // constrained: a thread is added while fewer than cpuCount workers are active (a worker blocked in a wait does not count) and the constrained ones are
  // fewer than 64 (xnu's wq_max_constrained_threads). Without it, cpuCount workers blocked (on a semaphore, a lock, a dispatch_sync onto the main queue)
  // left a serial queue's work unrun, and a dispatch_sync onto that queue waited forever where a device runs it (tests/src/dispatch-pool.c).
  const OVERCOMMIT_MAX = 512, CONSTRAINED_MAX = 64;
  const overcommit = Q => (Q.serial && !Q.global) || !!Q.overcommitRoot;   // a private serial queue, or an overcommit root queue (DISPATCH_QUEUE_OVERCOMMIT)
  const ensureWorkers = p => {
    const all = [...p.threads.threads.values()].filter(t => t.dispatchWorker && t.state !== 'done');
    if (workers < ctx.device.cpuCount && all.length < ctx.device.cpuCount) return addWorker(p, false);
    if (all.some(t => t.workerIdle)) return;   // an idle worker takes the work when it looks
    let over = false, any = false; dueTimers(p); for (const Q of queues.values()) if (!Q.runloop && !(Q.target ? mainBound(Q) : Q.main) && ready(Q)) { any = true; if (overcommit(Q)) { over = true; break; } }
    if (!any) return;
    if (over) { if (all.length < OVERCOMMIT_MAX) addWorker(p, true); return; }
    const active = all.filter(t => t.state !== 'waiting' && !t.syncBlocked).length, constrained = all.filter(t => !t.overcommitWorker).length;
    if (active < ctx.device.cpuCount && constrained < CONSTRAINED_MAX) addWorker(p, false);
  };
  const addWorker = (p, over) => {
    workers++;
    const entry = p.hostEntry('dispatch:worker', workerBody);
    const self = p.threads.create(entry, 0), rec = p.threads.byPthread(self); rec.dispatchWorker = true; rec.overcommitWorker = over; rec.workerIdle = true; p.memory.writePtr(rec.tp, self);
    p.threads.onWorkerBlocked ??= () => ensureWorkers(p);   // a worker began a wait (engine/threads.js wait): the work it leaves may need another thread
  };
  // the drain pool of a thread that serves queues (a worker; the main thread in dispatch_main): pushed before its first item, popped (then `again`) when
  // it has no work or has run DRAIN_MAX items; true when it chained a pop or the deferred releases
  const drainPool = (p, c, t, Q, again) => {
    if (deferred.length) { chainAll(p, c, deferred.splice(0), again); return true; }
    if (t.drainPool && (!Q || t.drainItems >= DRAIN_MAX)) { if (Q) tolerate(p, 'dispatch worker pools'); const token = t.drainPool; t.drainPool = 0; t.drainItems = 0; chainAll(p, c, [poolPop(token)], again); return true; }
    if (Q) { if (!t.drainPool) t.drainPool = poolPush(p); t.drainItems = (t.drainItems ?? 0) + 1; }
    return false;
  };
  const workerBody = (p, c) => {   // a worker thread's whole life: run work while there is any, wait for more (suspended), never return
    const t = p.threads.current, keep = t.lastQ && (t.kept ?? 0) < KEEP_MAX ? t.lastQ : null, Q = pick(p, false, keep), again = p.hostEntry('dispatch:worker', workerBody);
    t.kept = Q && Q === t.lastQ ? (t.kept ?? 0) + 1 : 0; t.lastQ = null;
    t.workerIdle = !Q;
    if (drainPool(p, c, t, Q, again)) { t.workerIdle = false; return; }
    if (!Q) { if (p.threads.wait(c, () => pick(p, false) !== null, { what: 'a dispatch worker waiting for work', wakeAt: nextTimer, external: true }) === BLOCKED) return BLOCKED; c.jumpTo = again; return; }
    startItem(p, c, Q, Q.items.shift(), t, p.hostEntry('dispatch:worker-continue', workerContinue));
  };
  const workerContinue = (p, c) => { const t = p.threads.current; t.lastQ = t.dq[t.dq.length - 1].Q; finishItem(p, c, p.hostEntry('dispatch:worker', workerBody)); };
  const mainLoop = (p, c) => {   // the main thread serves the main queue forever (dispatch_main never returns; exit() from a work item ends the process)
    const t = p.threads.current; if (!t.main) throw new APKError('dispatch_main called off the main thread', { kind: 'process-abort' });
    t.inMainQueue = true;
    const Q = pick(p, true);
    if (drainPool(p, c, t, Q, p.hostEntry('dispatch:main-loop', mainLoop))) return;   // the main queue after dispatch_main is drained as a worker drains (a worker thread does on a device)
    if (Q) { startItem(p, c, Q, Q.items.shift(), t, p.hostEntry('dispatch:main-continue', mainContinue)); return; }
    if (p.threads.wait(c, () => pick(p, true) !== null, { what: 'dispatch_main (the main queue has no work and nothing else can add any)', wakeAt: nextTimer, external: true }) === BLOCKED) return BLOCKED;   // launchSliced: back to the embedder; retried
    c.jumpTo = p.hostEntry('dispatch:main-loop', mainLoop);
  };
  const mainContinue = (p, c) => { finishItem(p, c, p.hostEntry('dispatch:main-loop', mainLoop)); };
  lib.dispatch_main = mainLoop;
  ctx.dispatchNextTimer = nextTimer;
  // ---- CoreFoundation's run loop integration (libdispatch's _4CF SPI): the main queue and run-loop queues announce work with a message on a port the run loop
  // waits on (mach_msg); the run loop then drains them. The port's queue limit is 1, as libdispatch's: one pending wake-up is enough.
  const mainWaiting = p => { let k = 0; for (const Q of queues.values()) if (!Q.runloop && (Q.main || (Q.target && mainBound(Q)))) k += Q.items.length; return k; };
  const portFor = (p, Q) => { if (!Q.port) { Q.port = ctx.machPorts.allocate(); const e = null; void e; ctx.machPorts.setQlimit?.(Q.port, 1); } if (Q.items.length || (Q.main && mainWaiting(p))) ctx.machPorts.poke(Q.port); return Q.port; };   // (the main queue's port: also for work on the queues under it, announced before the port was made)
  lib._dispatch_get_main_queue_port_4CF = p => portFor(p, queues.get(mainQueue(p)));
  lib._dispatch_main_queue_callback_4CF = (p, c) => {   // drains what the main queue holds now (items enqueued meanwhile wait for the next wake-up, which they poke)
    const t = p.threads.current; dueTimers(p); dueLevel(p);
    const Q = pick(p, true), waiting = mainWaiting(p); if (!Q) return;   // the main queue's items and those of the queues under it
    (t.cf ??= []).push({ remaining: waiting, savedLR: Number(c.x[30]), prevInMain: t.inMainQueue }); t.inMainQueue = true;
    startItem(p, c, Q, Q.items.shift(), t, p.hostEntry('dispatch:4cf-continue', cfContinue));
  };
  const cfContinue = (p, c) => { finishItem(p, c, p.hostEntry('dispatch:4cf-next', cfNext)); };
  const cfNext = (p, c) => {
    const t = p.threads.current, M = queues.get(mainQueue(p));
    const st = t.cf[t.cf.length - 1], Q = --st.remaining > 0 ? pick(p, true) : null;
    if (Q) { startItem(p, c, Q, Q.items.shift(), t, p.hostEntry('dispatch:4cf-continue', cfContinue)); return; }
    t.cf.pop(); t.inMainQueue = st.prevInMain; if (mainWaiting(p) && M.port) ctx.machPorts.poke(M.port);
    c.jumpTo = st.savedLR;   // back to the run loop that called the callback
  };
  lib._dispatch_runloop_root_queue_create_4CF = (p, c) => { const a = newQueue(p, n(c, 0) ? p.readString(n(c, 0)) : 'runloop-queue'); const Q = queues.get(a); Q.runloop = true; portFor(p, Q); return a; };
  lib._dispatch_runloop_root_queue_get_port_4CF = (p, c) => portFor(p, queueOf(p, c.x[0]));
  lib._dispatch_runloop_root_queue_wakeup_4CF = (p, c) => { ctx.machPorts.poke(portFor(p, queueOf(p, c.x[0]))); };
  lib._dispatch_runloop_root_queue_perform_4CF = (p, c) => {
    const Q = queueOf(p, c.x[0]), t = p.threads.current; dueTimers(p); if (!Q.items.length) return 0;
    (t.performs ??= []).push({ Q, savedLR: Number(c.x[30]) }); startItem(p, c, Q, Q.items.shift(), t, p.hostEntry('dispatch:perform-continue', performContinue));
  };
  const performContinue = (p, c) => { finishItem(p, c, p.hostEntry('dispatch:perform-done', performDone)); };
  const performDone = (p, c) => { const t = p.threads.current, st = t.performs.pop(); c.x[0] = st.Q.items.length ? 1n : 0n; c.jumpTo = st.savedLR; };
  const callFn = (p, fn, arg) => ({ fn, args: [arg] });
  const blockCopy = (p, b) => Number(p.call(p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__Block_copy'), [b]));
  const blockRun = (p, b) => { const copy = blockCopy(p, b), release = p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__Block_release'); return { fn: p.memory.readPtr(copy + 16), args: [copy], release: { fn: release, args: [copy] } }; };
  lib.dispatch_async_f = (p, c) => enqueue(p, c.x[0], callFn(p, n(c, 2), n(c, 1)));
  lib.dispatch_async = (p, c) => enqueueOn(p, queueOf(p, c.x[0]), blockRun(p, n(c, 1)));
  lib.dispatch_async_swift_job = (p, c) => { const job = n(c, 1), meta = p.memory.readPtr(job); enqueue(p, c.x[0], { fn: p.memory.readPtr(meta + 48), args: [job, 0, 0] }); };
  // dispatch_after: DISPATCH_TIME_FOREVER returns at once and never runs the work (whatever the queue, NULL included); otherwise the queue is used at the call
  // (a NULL queue crashes there on a device, measured on macOS), so it is checked there, not when the deadline passes on another thread
  const after = (p, c, item) => { if (c.x[0] === FOREVER) return; const q = n(c, 1), Q = queueOf(p, q), at = deadlineMs(p, c.x[0]);
    timers.push({ at, queue: q, from: entry, item: item(), hold: iretain(Q), ...(embedderPoll(p, Q, at) ? { embedderPoll: true } : {}) }); p.threads.wake(); ensureWorkers(p); };   // the timer holds its queue
  // The embedder's poll timer. A host event loop (the SwiftUI and UIKit hosts' pump: swiftui_host_next_event / uikit_host_next_event) that is told "nothing yet,
  // ask again in N ms" (the host's `wait` answer, ctx.dispatchEmbedderWait) queues its next pump with dispatch_after onto the main queue, and the main thread then
  // sleeps in its run loop until that timer. That one timer, and no other, may be brought forward by the embedder when it posts an event (a touch, a wheel step,
  // a key, a resized screen: ctx.dispatchEmbedderWake), so the event is handled at once instead of when the poll's time is up, as a device's run loop wakes on
  // its event port. It is the first dispatch_after onto the main queue the same thread makes within a few lab calls of the answer, with the deadline the
  // answer named; any other timer keeps its time. No time is invented for the app: the pump runs earlier, never anything the app scheduled.
  let pollArm = null;
  const embedderPoll = (p, Q, at) => {
    const a = pollArm; if (!a) return false; pollArm = null;
    const is = Q.main && a.tid === p.threads.current.tid && p.hostSeq - a.seq <= 32 && at >= a.at - 1 && at <= a.at + 5; if (is) polls++;
    return is;
  };
  let polls = 0; ctx.dispatchEmbedderPolls = () => polls;   // how many poll timers were recognized (0: the host's event loop does not poll this way; its waits run their time)
  ctx.dispatchEmbedderWait = (p, ms) => { pollArm = { tid: p.threads.current.tid, at: p.now() + ms, seq: p.hostSeq }; };
  ctx.dispatchEmbedderPollArmed = () => timers.some(t => t.embedderPoll);
  ctx.dispatchEmbedderWake = p => {   // returns how many poll timers it brought forward (0 or 1)
    let k = 0; const now = p.now(); for (const t of timers) if (t.embedderPoll) { t.embedderPoll = false; if (t.at > now) { t.at = now; k++; } }
    if (k) { dueTimers(p); p.threads.wake(); }
    return k;
  };
  lib.dispatch_after_f = (p, c) => after(p, c, () => callFn(p, n(c, 3), n(c, 2)));
  lib.dispatch_after = (p, c) => after(p, c, () => blockRun(p, n(c, 2)));
  // what a dispatch_sync waits for, for a stall report (macho/stall.js): the threads running a block on the queue or on a serial queue up its target chain,
  // and the queue's own state (kind, items queued, suspension, activation, target, the worker pool when its items wait for a thread)
  const queueWait = (p, Q, t) => {
    const serialUp = [Q, ...ancestors(Q)].filter(X => X === Q || (X.serial && !X.global)), holders = [];
    for (const u of p.threads.threads.values()) { if (u === t || u.state === 'done') continue; const mine = [...(u.dq ?? []).map(d => d.Q)]; if (mine.some(X => serialUp.some(S => X === S || ancestors(X).includes(S)))) holders.push(u.tid); }
    const pool = [...p.threads.threads.values()].filter(u => u.dispatchWorker && u.state !== 'done');
    const parts = [Q.serial ? 'serial' : 'concurrent', holders.length ? `running a block on ${holders.map(h => `thread ${h}`).join(', ')}` : Q.running ? `${Q.running} running` : 'nothing running', `${Q.items.length} items queued`];
    if (Q.suspended) parts.push(`suspended (count ${Q.suspended})`); if (Q.inactive) parts.push('inactive (never activated)'); if (Q.barrierActive) parts.push('a barrier runs');
    parts.push(Q.target ? `target [${Q.target.label}]${chainHeld(Q) ? ' (holds it back)' : ''}` : 'target: a root queue');
    if (Q.items.length && !holders.length && !Q.suspended && !Q.inactive) parts.push(`its items wait for a worker thread (pool ${pool.length}: ${pool.filter(u => u.workerIdle).length} idle, ${pool.filter(u => !u.workerIdle && (u.state === 'waiting' || u.syncBlocked)).length} blocked)`);
    return { holders, note: `[${Q.label}] ${parts.join('; ')}` };
  };
  ctx.queueWait = queueWait;
  // runs on the calling thread once the queue lets it, as libdispatch's sync does: on a serial queue (or as a barrier on a concurrent one) when nothing runs
  // or waits ahead of it; as plain work on a concurrent queue when no barrier runs or waits ahead of it
  const sync = (p, c, q, item, barrier = false) => {
    const Q = queueOf(p, q), t = p.threads.current, exclusive = Q.serial || (barrier && !Q.global);
    if (Q.target) {   // a serial queue up Q's chain that this thread is running an item under: the sync could never start (libdispatch crashes the same way)
      const mine = new Set(); for (const e of [...(t.dq ?? []).map(d => d.Q), t.dispatchQueue]) for (let X = e; X; X = X.target) mine.add(X);
      const T = ancestors(Q).find(X => X.serial && !X.global && mine.has(X));
      if (T) throw new APKError(`dispatch_${barrier ? 'barrier_' : ''}sync onto [${Q.label}], whose target [${T.label}] this thread already runs: deadlock (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    }
    if (exclusive && current(p) === Q) throw new APKError(`dispatch_${barrier ? 'barrier_' : ''}sync onto the queue it runs on [${Q.label}]: deadlock (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' });
    // a queue bound to the main thread (the main queue, or one under it) from another thread: the block runs on the main thread, as libdispatch hands a
    // thread-bound queue's sync to its thread, and this thread waits for it (a main thread that waits for this one is a deadlock, as on a device)
    if (!t.main && mainBound(Q)) {
      if (!t.syncToMain) { const box = t.syncToMain = { done: false }, it = item(); if (barrier && !Q.serial && !Q.global) it.barrier = true; enqueue(p, q, { ...it, after: () => { box.done = true; it.after?.(); } }); }
      const box = t.syncToMain, got = p.threads.wait(c, () => box.done, { what: () => `dispatch_${barrier ? 'barrier_' : ''}sync onto [${Q.label}] (it runs on the main thread)`, external: true, on: () => ({ holders: [...p.threads.threads.values()].filter(u => u.main).map(u => u.tid), note: `the main thread runs it when it serves the main queue (${queues.get(mainQueue(p))?.items.length ?? 0} items queued there)` }) });
      if (got === BLOCKED) return BLOCKED; t.syncToMain = undefined; return;
    }
    const canRun = () => !Q.inactive && !Q.suspended && !(Q.target && chainHeld(Q)) && (exclusive ? !Q.running && !Q.inner && !Q.items.length : !Q.barrierActive && !Q.items.some(i => i.barrier));
    const got = p.threads.wait(c, canRun, { what: () => `dispatch_${barrier ? 'barrier_' : ''}sync onto [${Q.label}]`, on: () => queueWait(p, Q, t) }); if (got === BLOCKED) return BLOCKED;
    const it = item(); if (barrier && !Q.serial && !Q.global) it.barrier = true;
    (t.syncs ??= []).push(Number(c.x[30])); startItem(p, c, Q, it, t, p.hostEntry('dispatch:sync-continue', syncContinue), false);
  };
  const syncReturn = (p, c) => { c.jumpTo = p.threads.current.syncs.pop(); };
  const syncContinue = (p, c) => { finishItem(p, c, syncReturn); };
  lib.dispatch_sync_f = (p, c) => { const fn = n(c, 2), arg = n(c, 1); return sync(p, c, c.x[0], () => callFn(p, fn, arg)); };
  // ---- dispatch blocks (dispatch_block_create ...: DispatchWorkItem): a block object of the lab whose invoke runs the caller's block (unless it was
  // cancelled first), then marks it done the first time, wakes dispatch_block_wait and submits the dispatch_block_notify blocks. It is a heap block
  // (__NSMallocBlock__, as Apple's) with libclosure's reference count: Block_copy and Block_release count it, and the last release calls its dispose helper
  // (the lab's: it forgets the block, lets the notifications it still holds go and tail-calls _Block_release of the caller's block), then frees it.
  const dblocks = new Map();   // wrapper -> { inner, done, started, canceled, notify: [[queue, item]] }
  const BLOCK_IS_GLOBAL = 1 << 28, BLOCK_NEEDS_FREE = 1 << 24, BLOCK_HAS_COPY_DISPOSE = 1 << 25;
  const dblockFinish = (p, b) => {
    const first = !b.done; b.done = true; if (!first) return; p.threads.wake();
    for (const [q, item] of b.notify.splice(0)) { enqueue(p, q, item); irelease(p, queues.get(q)); }
  };
  let dblockDesc = 0;   // the descriptor every such block shares: { reserved, size 40, copy helper (never called for a heap block), dispose helper }
  const dblockDispose = (p, c) => {
    const w = n(c, 0), b = dblocks.get(w); if (!b) throw new APKError(`dispatch block dispose of an unknown block 0x${w.toString(16)}`, { kind: 'libsystem-dispatch' });
    dblocks.delete(w); graves.set(w, 'a dispatch block (dispatch_block_create)'); if (graves.size > GRAVES_MAX) graves.delete(graves.keys().next().value);
    for (const [q, item] of b.notify.splice(0)) { irelease(p, queues.get(q)); if (item.release) deferred.push(item.release); }
    c.x[0] = BigInt(b.inner); c.jumpTo = blockReleaseFn(p);   // a tail call: _Block_release returns to libclosure, which frees the wrapper
  };
  const dblockContinue = (p, c) => {
    const st = p.threads.current.dblocks.pop();
    dblockFinish(p, st.b);
    c.jumpTo = st.savedLR;
  };
  const dblockInvoke = (p, c) => {
    const b = dblocks.get(n(c, 0)); if (!b) { useAfterFree(p, n(c, 0), 'dispatch block invoke'); throw new APKError(`dispatch block invoke of an unknown block 0x${n(c, 0).toString(16)}`, { kind: 'libsystem-dispatch' }); }
    if (b.canceled) { dblockFinish(p, b); return; }
    (p.threads.current.dblocks ??= []).push({ b, savedLR: Number(c.x[30]) });
    c.x[0] = BigInt.asUintN(64, BigInt(b.inner));
    c.x[30] = BigInt(p.hostEntry('dispatch_block.continue', dblockContinue));
    c.jumpTo = p.memory.readPtr(b.inner + 16);
  };
  const dblockCreate = (p, inner) => {
    const mem = p.memory, w = p.malloc(40); mem.fill(w, 0, 40);
    if (!dblockDesc) { dblockDesc = p.malloc(32); mem.write64(dblockDesc, 0n); mem.write64(dblockDesc + 8, 40n); mem.writePtr(dblockDesc + 16, p.hostEntry('dispatch_block.copy', () => {})); mem.writePtr(dblockDesc + 24, p.hostEntry('dispatch_block.dispose', dblockDispose)); }
    mem.writePtr(w, p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__NSConcreteMallocBlock')); mem.writeU32(w + 8, BLOCK_NEEDS_FREE | BLOCK_HAS_COPY_DISPOSE | 2);   // one reference (libclosure counts in steps of 2)
    mem.writePtr(w + 16, p.hostEntry('dispatch_block.invoke', dblockInvoke)); mem.writePtr(w + 24, dblockDesc); mem.writePtr(w + 32, inner);
    const inner2 = blockCopy(p, inner); dblocks.set(w, { inner: inner2, done: false, canceled: false, notify: [] }); graves.delete(w); return w;
  };
  const dblock = (p, b) => { const r = dblocks.get(b); if (!r) { useAfterFree(p, b); throw new APKError(`dispatch block function on 0x${b.toString(16)}, which dispatch_block_create did not make (an undefined behavior on a device)`, { kind: 'libsystem-dispatch' }); } return r; };
  lib.dispatch_block_create = (p, c) => dblockCreate(p, n(c, 1));   // (flags, block): the flags only change QoS and voucher propagation, which the lab does not have
  lib.dispatch_block_create_with_qos_class = (p, c) => dblockCreate(p, n(c, 3));   // (flags, qos, relative priority, block)
  lib.dispatch_block_perform = (p, c) => { const b = n(c, 1); c.x[0] = BigInt.asUintN(64, BigInt(b)); c.jumpTo = p.memory.readPtr(b + 16); };
  lib.dispatch_block_cancel = (p, c) => { dblock(p, n(c, 0)).canceled = true; };
  lib.dispatch_block_testcancel = (p, c) => dblock(p, n(c, 0)).canceled ? 1 : 0;
  lib.dispatch_block_notify = (p, c) => { const q = n(c, 1), Q = queueOf(p, q), b = dblock(p, n(c, 0)), item = blockRun(p, n(c, 2)); if (b.done) enqueue(p, q, item); else { iretain(Q); b.notify.push([q, item]); } };   // the block is copied now, its queue held until it is submitted
  // dispatch_block_wait(block, timeout): 0 once it has run (or was cancelled and its turn came), non-zero at the deadline
  lib.dispatch_block_wait = (p, c) => {
    const b = dblock(p, n(c, 0)), t = p.threads.current, dl = t.blockDeadline ??= deadlineMs(p, c.x[1]);
    const got = p.threads.wait(c, () => b.done || p.now() >= dl, { what: () => `dispatch_block_wait at ${p.describe(n(c, 0))}`, deadline: dl, wakeAt: nextTimer, external: true });
    if (got === BLOCKED) return BLOCKED; t.blockDeadline = undefined; return b.done ? 0 : KERN_OPERATION_TIMED_OUT;
  };
  lib.dispatch_async_and_wait = (p, c) => lib.dispatch_sync(p, c);   // runs the block on the queue's behalf and returns when it has run, as dispatch_sync does here
  lib.dispatch_sync = (p, c) => { const b = n(c, 1); return sync(p, c, c.x[0], () => ({ fn: p.memory.readPtr(b + 16), args: [b] })); };
  // ---- barriers
  lib.dispatch_barrier_async = (p, c) => enqueue(p, c.x[0], { ...blockRun(p, n(c, 1)), barrier: true });
  lib.dispatch_barrier_async_f = (p, c) => enqueue(p, c.x[0], { ...callFn(p, n(c, 2), n(c, 1)), barrier: true });
  lib.dispatch_barrier_sync = lib.dispatch_barrier_async_and_wait = (p, c) => { const b = n(c, 1); return sync(p, c, c.x[0], () => ({ fn: p.memory.readPtr(b + 16), args: [b] }), true); };
  lib.dispatch_barrier_sync_f = lib.dispatch_barrier_async_and_wait_f = (p, c) => { const fn = n(c, 2), arg = n(c, 1); return sync(p, c, c.x[0], () => callFn(p, fn, arg), true); };
  lib.dispatch_assert_queue_barrier = (p, c) => { lib.dispatch_assert_queue(p, c); const Q = queueOf(p, c.x[0]);
    if (!Q.serial && !Q.global && !Q.barrierActive) throw new APKError(`dispatch_assert_queue_barrier: BUG IN CLIENT OF LIBDISPATCH: Block was expected to act as a barrier on queue [${Q.label}], from ${p.describe(Number(c.x[30]) - 4)}`, { kind: 'process-abort' }); };
  // ---- sources. Every type exists (its type object is a data symbol code binds at load). Events the lab delivers: timers; data add / or / replace
  // (dispatch_source_merge_data, coalesced until the handler runs); read and write readiness of a descriptor (pipes, files; level-triggered: it fires again
  // while the descriptor stays ready); a receive right with messages (mach_recv). Signal, process and memory-pressure sources are made and never fire: the lab
  // delivers no signal to the process, has no other process to watch, and is never under memory pressure. vnode and mach_send sources fail by name at creation
  // (the lab does not report file-system changes or dead names). A source is inactive until dispatch_activate / dispatch_resume, as on a device.
  const sources = new Map(), typeKind = new Map();
  const SOURCE_KINDS = ['timer', 'data_add', 'data_or', 'data_replace', 'read', 'write', 'signal', 'proc', 'memorypressure', 'mach_recv', 'mach_send', 'vnode'];
  for (const kind of SOURCE_KINDS) data[`_dispatch_source_type_${kind}`] = p => { const a = p.malloc(32); p.memory.fill(a, 0, 32); typeKind.set(a, kind); if (kind === 'timer') ctx.timerType = a; return a; };
  const sourceOf = (p, a) => { const s = sources.get(a); if (!s) { useAfterFree(p, a); throw new APKError(`dispatch: 0x${a.toString(16)} is not a dispatch source the lab made (${p.describe(a)})`, { kind: 'libsystem-dispatch' }); } return s; };
  // A source holds its target queue. Its last release (with the program's references gone) is a client bug libdispatch traps on while it is inactive or
  // suspended; otherwise the source stops: no more events, its timers disarmed, its cancel handler run only if it was cancelled (measured on macOS). It is
  // freed once its queued events and cancel handler have run; its handler blocks are released then.
  lib.dispatch_source_create = (p, c) => {
    const kind = typeKind.get(n(c, 0)); if (!kind) throw new APKError(`dispatch_source_create of type ${p.describe(n(c, 0))}, which is not a DISPATCH_SOURCE_TYPE_* object`, { kind: 'libsystem-dispatch' });
    if (kind === 'vnode' || kind === 'mach_send') throw new APKError(`dispatch_source_create(DISPATCH_SOURCE_TYPE_${kind.toUpperCase()}): the lab does not deliver ${kind === 'vnode' ? 'file-system change' : 'dead-name (send right)'} events`, { kind: 'libsystem-dispatch' });
    const q = n(c, 3) ? queueOf(p, n(c, 3)) && n(c, 3) : defaultTarget(p);
    const a = p.malloc(64); p.memory.fill(a, 0, 64); ctx.osObject(p, a, 'OS_dispatch_source');
    const S = born({ kind, handle: c.x[1], mask: c.x[2], queue: q, context: 0, data: 0n, pending: 0n, scheduled: false, active: false, suspended: 0, start: FOREVER, interval: FOREVER, handler: null, regHandler: null, cancelHandler: null, cancelled: false, released: false }, 'source', a);
    S.sourceKind = kind; S.kind = 'source'; sources.set(a, S); iretain(queues.get(q));
    S.lastRelease = pp => {
      if (!S.active || S.suspended) throw new APKError(`the last release of a dispatch source (${kind}) while it is ${!S.active ? 'inactive (never activated)' : `suspended (count ${S.suspended})`} (BUG IN CLIENT OF LIBDISPATCH: Release of ${!S.active ? 'an inactive' : 'a suspended'} object)`, { kind: 'process-abort' });
      S.released = true; for (let i = timers.length - 1; i >= 0; i--) if (timers[i].source === S) dropTimer(pp, timers.splice(i, 1)[0]);
    };
    S.free = pp => { sources.delete(a); for (const slot of ['handler', 'cancelHandler', 'regHandler']) { dropKept(pp, S[slot]?.k); S[slot] = null; } };
    S.finalizerQueue = () => S.queue;
    S.release = pp => irelease(pp, queues.get(S.queue));
    return a; };
  lib.dispatch_source_get_data = (p, c) => sourceOf(p, n(c, 0)).data;
  lib.dispatch_source_get_handle = (p, c) => sourceOf(p, n(c, 0)).handle;
  lib.dispatch_source_get_mask = (p, c) => sourceOf(p, n(c, 0)).mask;
  lib.dispatch_source_set_timer = (p, c) => { const s = sourceOf(p, n(c, 0)); s.start = c.x[1]; s.interval = c.x[2]; if (s.armed) arm(p, s); };
  // a handler: a function called with the source's context, or a block the source keeps (released when it is replaced or the source freed, once no
  // queued event uses it)
  const fnHandler = (s, fn) => ({ item: () => ({ fn, args: [s.context] }) });
  const blockHandler = (p, b) => { const k = kept(p, b); return { k, item: () => ({ fn: k.fn, args: [k.copy], after: useKept(k) }) }; };
  const setHandler = (p, s, slot, h) => { dropKept(p, s[slot]?.k); s[slot] = h; };
  // a work item of the source's: it holds the source until it has run
  const srcItem = (p, s, h, before) => { const it = h.item(), done = it.after; iretain(s); return { ...it, ...(before ? { before } : {}), after: pp => { done?.(pp); irelease(pp, s); } }; };
  lib.dispatch_source_set_event_handler_f = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'handler', n(c, 1) ? fnHandler(s, n(c, 1)) : null); };
  lib.dispatch_source_set_event_handler = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'handler', n(c, 1) ? blockHandler(p, n(c, 1)) : null); };
  lib.dispatch_source_set_cancel_handler_f = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'cancelHandler', n(c, 1) ? fnHandler(s, n(c, 1)) : null); };
  lib.dispatch_source_set_cancel_handler = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'cancelHandler', n(c, 1) ? blockHandler(p, n(c, 1)) : null); };
  lib.dispatch_source_set_registration_handler_f = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'regHandler', n(c, 1) ? fnHandler(s, n(c, 1)) : null); if (s.active && s.regHandler) enqueue(p, s.queue, srcItem(p, s, s.regHandler)); };
  lib.dispatch_source_set_registration_handler = (p, c) => { const s = sourceOf(p, n(c, 0)); setHandler(p, s, 'regHandler', n(c, 1) ? blockHandler(p, n(c, 1)) : null); if (s.active && s.regHandler) enqueue(p, s.queue, srcItem(p, s, s.regHandler)); };
  lib.dispatch_source_cancel = (p, c) => { const s = sourceOf(p, n(c, 0)); if (s.cancelled) return; s.cancelled = true; for (let i = timers.length - 1; i >= 0; i--) if (timers[i].source === s) dropTimer(p, timers.splice(i, 1)[0]); if (s.cancelHandler && s.active) enqueue(p, s.queue, srcItem(p, s, s.cancelHandler)); };
  lib.dispatch_source_testcancel = (p, c) => sourceOf(p, n(c, 0)).cancelled ? 1 : 0;
  // data sources: merges accumulate in `pending`; one event is queued at a time and takes what has accumulated when it runs
  lib.dispatch_source_merge_data = (p, c) => { const s = sourceOf(p, n(c, 0)), v = c.x[1];
    if (s.sourceKind === 'data_add') s.pending = BigInt.asUintN(64, s.pending + v); else if (s.sourceKind === 'data_or') s.pending |= v; else if (s.sourceKind === 'data_replace') s.pending = v; else return;
    schedule(p, s); };
  const pipeRoom = 16384;   // a Darwin pipe's buffer (PIPE_SIZE): what a write source reports as the room left in a pipe
  const levelReady = s => s.sourceKind === 'read' ? ctx.fdReady?.readable(Number(s.handle)) : s.sourceKind === 'write' ? ctx.fdReady?.writable(Number(s.handle)) : s.sourceKind === 'mach_recv' ? ctx.machPorts.pending(Number(s.handle)) : false;
  const levelData = s => s.sourceKind === 'read' ? BigInt(ctx.fdReady.available(Number(s.handle))) : s.sourceKind === 'write' ? BigInt(Math.max(0, pipeRoom - ctx.fdReady.buffered(Number(s.handle)))) : 0n;
  const isLevel = s => s.sourceKind === 'read' || s.sourceKind === 'write' || s.sourceKind === 'mach_recv';
  const schedule = (p, s) => {
    if (!s.active || s.cancelled || s.released || s.suspended || s.scheduled || !s.handler) return;
    if (s.sourceKind.startsWith('data_') && s.pending === 0n) return;
    s.scheduled = true;
    enqueue(p, s.queue, srcItem(p, s, s.handler, () => { s.scheduled = false; if (s.cancelled || s.released || s.suspended) return false;
      if (s.sourceKind.startsWith('data_')) { s.data = s.pending; s.pending = 0n; return true; }
      if (isLevel(s)) { if (!levelReady(s)) return false; s.data = levelData(s); } return true; }));
  };
  const dueLevel = p => { for (const s of sources.values()) if (isLevel(s) && s.active && !s.scheduled && !s.cancelled && !s.released && !s.suspended && s.handler && levelReady(s)) schedule(p, s); };
  const activateSource = (p, s) => {
    if (s.active) return; s.active = true;
    if (s.regHandler && !s.cancelled) enqueue(p, s.queue, srcItem(p, s, s.regHandler));
    if (s.cancelled) { if (s.cancelHandler) enqueue(p, s.queue, srcItem(p, s, s.cancelHandler)); return; }
    resumeSource(p, s);
  };
  const resumeSource = (p, s) => { if (s.sourceKind === 'timer') arm(p, s); else if (isLevel(s)) { ensureWorkers(p); dueLevel(p); p.threads.wake(); } else schedule(p, s); };
  const arm = (p, s) => {
    s.armed = true; for (let i = timers.length - 1; i >= 0; i--) if (timers[i].source === s) dropTimer(p, timers.splice(i, 1)[0]);
    if (s.start === FOREVER || s.cancelled || s.released) return;
    const fire = at => timers.push({ at, queue: s.queue, source: s, hold: iretain(s), get item() {
      const before = () => { if (s.cancelled || s.released || s.suspended) return false; s.data = 1n; if (s.interval !== FOREVER) fire(p.now() + Number(s.interval) / 1e6); return true; };
      return s.handler ? srcItem(p, s, s.handler, before) : { fn: 0, args: [], before: () => false }; } });
    fire(deadlineMs(p, s.start)); ensureWorkers(p); p.threads.wake();
  };
  // ---- semaphores and groups (state in the lab; the guest object is a handle)
  const sems = new Map();
  // freeing a semaphore whose value is below its initial value (a wait not matched by a signal) is a client bug libdispatch traps on
  lib.dispatch_semaphore_create = (p, c) => { const v = Number(BigInt.asIntN(64, c.x[0])); const a = p.malloc(32); p.memory.fill(a, 0, 32); ctx.osObject(p, a, 'OS_dispatch_semaphore');
    const S = born({ value: v, orig: v }, 'semaphore', a); sems.set(a, S);
    S.free = () => { if (S.value < S.orig) throw new APKError(`a dispatch semaphore freed while in use: its value ${S.value} is below the ${S.orig} it was created with (BUG IN CLIENT OF LIBDISPATCH: Semaphore object deallocated while in use)`, { kind: 'process-abort' }); sems.delete(a); };
    return a; };
  lib.dispatch_semaphore_signal = (p, c) => { const s = semOf(p, n(c, 0)); s.value++; p.threads.wake(); return 0; };
  lib.dispatch_semaphore_wait = (p, c) => { const s = semOf(p, n(c, 0)), t = p.threads.current; if (t.semDeadline === undefined) iretain(s);   // a semaphore stays while a thread waits on it
    const dl = t.semDeadline ??= deadlineMs(p, c.x[1]); const got = p.threads.wait(c, () => s.value > 0 || p.now() >= dl, { what: () => `dispatch_semaphore_wait at ${p.describe(n(c, 0))}`, deadline: dl, wakeAt: nextTimer, external: true, on: () => ({ holders: [], note: `a semaphore (value ${s.value}): any thread may signal it, none holds it` }) }); if (got === BLOCKED) return BLOCKED; t.semDeadline = undefined;
    const r = s.value > 0 ? (s.value--, 0) : KERN_OPERATION_TIMED_OUT; irelease(p, s); return r; };
  const groups = new Map();
  // a semaphore or group argument that is not one: NULL or another address crashes in libdispatch on a device; the lab stops at the call by name
  const objOf = (map, what) => (p, a) => { const o = map.get(a); if (o) return o; useAfterFree(p, a); throw new APKError(`${callSite(p)} on ${a ? `0x${a.toString(16)}, which is not a dispatch ${what} the lab made (${p.describe(a)})` : `a NULL ${what}: libdispatch dereferences it (EXC_BAD_ACCESS on a device)`}`, { kind: 'libsystem-dispatch', function: entry?.name ?? null }); };
  const semOf = objOf(sems, 'semaphore'), groupOf = objOf(groups, 'group');
  // a group with entries not left (dispatch_group_enter, pending dispatch_group_async work) stays; its notifications hold their queues until they are submitted
  lib.dispatch_group_create = p => { const a = p.malloc(32); p.memory.fill(a, 0, 32); ctx.osObject(p, a, 'OS_dispatch_group'); const G = born({ count: 0, notify: [] }, 'group', a); groups.set(a, G); G.free = () => { groups.delete(a); }; return a; };
  const enter = g => { if (g.count++ === 0) iretain(g); };
  const leave = (p, g) => {
    if (g.count <= 0) throw new APKError(`dispatch_group_leave of a group with no entry left (BUG IN CLIENT OF LIBDISPATCH: Unbalanced call to dispatch_group_leave())`, { kind: 'process-abort' });
    if (--g.count) return; for (const nfy of g.notify.splice(0)) { const Q = queues.get(nfy.queue); enqueue(p, nfy.queue, nfy.item); irelease(p, Q); } p.threads.wake(); irelease(p, g); };
  lib.dispatch_group_enter = (p, c) => { enter(groupOf(p, n(c, 0))); };
  lib.dispatch_group_leave = (p, c) => leave(p, groupOf(p, n(c, 0)));
  lib.dispatch_group_async_f = (p, c) => { queueOf(p, n(c, 1)); const g = groupOf(p, n(c, 0)), item = callFn(p, n(c, 3), n(c, 2)); enter(g); enqueue(p, c.x[1], { ...item, after: () => leave(p, g) }); };
  lib.dispatch_group_async = (p, c) => { queueOf(p, n(c, 1)); const g = groupOf(p, n(c, 0)), q = c.x[1], item = blockRun(p, n(c, 2)); enter(g); enqueue(p, q, { ...item, after: () => leave(p, g) }); };
  const groupNotify = (p, g, q, item) => { if (!g.count) return enqueue(p, q, item); iretain(queues.get(q)); g.notify.push({ queue: q, item }); };
  lib.dispatch_group_notify_f = (p, c) => { queueOf(p, n(c, 1)); groupNotify(p, groupOf(p, n(c, 0)), n(c, 1), callFn(p, n(c, 3), n(c, 2))); };
  lib.dispatch_group_notify = (p, c) => { queueOf(p, n(c, 1)); const g = groupOf(p, n(c, 0)); groupNotify(p, g, n(c, 1), blockRun(p, n(c, 2))); };
  // the deadline is fixed at the first entry: a retried wait keeps it
  lib.dispatch_group_wait = (p, c) => { const g = groupOf(p, n(c, 0)), t = p.threads.current, dl = t.groupDeadline ??= deadlineMs(p, c.x[1]); const got = p.threads.wait(c, () => g.count === 0 || p.now() >= dl, { what: 'dispatch_group_wait', deadline: dl, wakeAt: nextTimer, external: true, on: () => ({ holders: [], note: `a group with ${g.count} entries not left` }) }); if (got === BLOCKED) return BLOCKED; t.groupDeadline = undefined; return g.count === 0 ? 0 : KERN_OPERATION_TIMED_OUT; };
  const applyStep = (p, c) => {
    const t = p.threads.current, st = t.applies[t.applies.length - 1];
    if (st.i >= st.count) { t.applies.pop(); c.jumpTo = st.savedLR; return; }
    const idx = st.i++;
    c.x[0] = BigInt.asUintN(64, BigInt(st.arg));
    c.x[1] = BigInt(idx);
    c.x[30] = BigInt(p.hostEntry('dispatch:apply-step', applyStep));
    c.jumpTo = st.fn;
  };
  const startApply = (p, c, count, fn, arg) => {
    if (count <= 0) return;
    (p.threads.current.applies ??= []).push({ i: 0, count, fn, arg, savedLR: Number(c.x[30]) });
    applyStep(p, c);
  };
  ctx.dispatchApply = startApply;
  lib.dispatch_apply_f = (p, c) => { startApply(p, c, n(c, 0), n(c, 3), n(c, 2)); };   // suspendable top-level iterations (no cpu.nested > 0)

  // ---- dispatch data: an immutable list of leaves, each a contiguous region of guest memory (a leaf is itself a data object, the "region" apply hands out).
  // DISPATCH_DATA_DESTRUCTOR_DEFAULT copies the bytes; FREE, MUNMAP, VM_DEALLOCATE, NONE and a block take the buffer as it is. Objects are counted (lifetimes,
  // above): an object made of others (a concatenation, a subrange spanning leaves) holds a reference to each of its leaves, a leaf made of part of another
  // leaf's bytes holds that leaf; when a leaf that owns its buffer is freed the buffer goes as its destructor says: free(), munmap(), vm_deallocate(), or the
  // destructor block submitted to the queue given at creation (the default root queue for NULL), which the data holds until then. The empty object is one
  // global object; a destructor block given for an empty buffer runs at once (on its queue), as libdispatch's does.
  const datas = new Map();   // address -> { leaves: [leaf address], size, ptr (leaves), own (leaves: what frees the buffer), destructor, parent }
  const libCall = (p, name, args) => lib[name](p, { x: args.map(v => BigInt.asUintN(64, BigInt(v))) });
  const destroyBuffer = (p, D) => {
    if (D.own === 'copy' || D.own === 'free') p.free(D.ptr);
    else if (D.own === 'munmap') libCall(p, 'munmap', [D.ptr, D.size]);
    else if (D.own === 'vm_deallocate') libCall(p, 'vm_deallocate', [0x103, D.ptr, D.size]);
    else if (D.own === 'block') destructorRun(p, D.destructor);
  };
  const destructorRun = (p, d) => enqueueOn(p, queueOf(p, d.queue || globalQueue(p, 0)), { fn: p.memory.readPtr(d.copy + 16), args: [d.copy], release: { fn: blockReleaseFn(p), args: [d.copy] } });
  const newData = (p, info) => { const a = p.malloc(64); p.memory.fill(a, 0, 64); ctx.osObject(p, a, 'OS_dispatch_data'); const D = born(info, 'data', a); datas.set(a, D);
    D.free = pp => { datas.delete(a); destroyBuffer(pp, D); for (const l of D.leaves) if (l !== a) xrelease(pp, l); if (D.parent) xrelease(pp, D.parent); };
    D.finalizerQueue = pp => D.destructor?.queue || globalQueue(pp, 0);
    D.release = pp => { if (D.destructor?.queue) irelease(pp, queues.get(D.destructor.queue)); };
    return a; };
  // a leaf: `own` frees its buffer ('copy': a buffer of the lab's, freed with it); `parent`: the leaf whose bytes it shows (held)
  const leaf = (p, ptr, size, own = 'copy', extra = {}) => { const a = newData(p, { leaves: [], size, ptr, own, ...extra }); datas.get(a).leaves.push(a); return a; };
  // an object made of leaves: it takes over one reference to each (the caller's)
  const composite = (p, leaves, size) => newData(p, { leaves, size });
  let empty = 0; const emptyData = p => { if (!empty) { empty = p.malloc(64); p.memory.fill(empty, 0, 64); ctx.osObject(p, empty, 'OS_dispatch_data_empty'); datas.set(empty, { leaves: [], size: 0, context: 0 }); } return empty; };
  data._dispatch_data_empty = p => emptyData(p);
  const markers = new Map();   // the DISPATCH_DATA_DESTRUCTOR_* values: global blocks that only mark the kind (libdispatch's crash if called)
  for (const kind of ['free', 'munmap', 'none', 'vm_deallocate', 'inline']) data[`_dispatch_data_destructor_${kind}`] = p => {
    const slot = p.malloc(16), blk = p.malloc(32), desc = p.malloc(16); p.memory.fill(blk, 0, 32); p.memory.fill(desc, 0, 16); p.memory.write64(desc + 8, 32n);
    p.memory.writePtr(blk, p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__NSConcreteGlobalBlock')); p.memory.writeU32(blk + 8, BLOCK_IS_GLOBAL);
    p.memory.writePtr(blk + 16, p.hostEntry(`dispatch_data_destructor_${kind}`, () => { throw new APKError(`DISPATCH_DATA_DESTRUCTOR_${kind.toUpperCase()} was called as a block: it only names a destructor (libdispatch crashes the same way)`, { kind: 'process-abort' }); }));
    p.memory.writePtr(blk + 24, desc); p.memory.writePtr(slot, blk); markers.set(blk, kind); return slot; };
  const dataOf = (p, a) => { if (a === empty && empty) return datas.get(empty); const d = datas.get(a); if (!d) { useAfterFree(p, a); throw new APKError(`dispatch: 0x${a.toString(16)} is not a dispatch_data_t the lab made (${p.describe(a)})`, { kind: 'libsystem-dispatch' }); } return d; };
  ctx.dispatchData = { make: (p, bytes) => { if (!bytes.length) return emptyData(p); const buf = p.malloc(bytes.length); p.memory.copyIn(buf, bytes); return leaf(p, buf, bytes.length); },   // a new object (+1)
    bytes: (p, a) => { const d = dataOf(p, a), out = new Uint8Array(d.size); let o = 0; for (const l of d.leaves) { const L = datas.get(l); out.set(p.memory.bytes(L.ptr, L.size), o); o += L.size; } return out; } };
  lib.dispatch_data_create = (p, c) => {
    const buf = n(c, 0), size = n(c, 1), q = n(c, 2), destructor = n(c, 3), kind = destructor ? markers.get(destructor) ?? 'block' : 'default';
    if (q && kind === 'block') queueOf(p, q);
    if (size === 0) {
      if (kind === 'free' && buf) p.free?.(buf);
      else if (kind === 'block') destructorRun(p, { copy: blockCopy(p, destructor), queue: q });
      return emptyData(p);
    }
    if (kind === 'default') { const copy = p.malloc(size); p.memory.copyIn(copy, p.memory.bytes(buf, size).slice()); return leaf(p, copy, size); }
    if (kind === 'block') { const a = leaf(p, buf, size, 'block', { destructor: { copy: blockCopy(p, destructor), queue: q } }); iretain(queues.get(q)); return a; }
    return leaf(p, buf, size, kind === 'inline' ? 'none' : kind); };
  lib.dispatch_data_get_size = (p, c) => dataOf(p, n(c, 0)).size;
  // what returns one of its arguments returns a new reference to it, as libdispatch's does
  lib.dispatch_data_create_concat = (p, c) => { const a = dataOf(p, n(c, 0)), b = dataOf(p, n(c, 1)); if (!b.size) { xretain(p, n(c, 0)); return n(c, 0); } if (!a.size) { xretain(p, n(c, 1)); return n(c, 1); }
    const leaves = [...a.leaves, ...b.leaves]; for (const l of leaves) xretain(p, l); return composite(p, leaves, a.size + b.size); };
  lib.dispatch_data_create_subrange = (p, c) => {
    const at = n(c, 0), d = dataOf(p, at), off = Number(c.x[1] > BigInt(d.size) ? BigInt(d.size) : c.x[1]), len = Math.min(Number(c.x[2] > BigInt(d.size) ? BigInt(d.size) : c.x[2]), d.size - off);
    if (len <= 0) return emptyData(p); if (off === 0 && len === d.size) { xretain(p, at); return at; }
    const out = []; let o = 0;   // a reference to each leaf of the result: a whole leaf retained, or a new leaf on part of one (which holds that leaf)
    for (const l of d.leaves) { const L = datas.get(l), lo = Math.max(off, o), hi = Math.min(off + len, o + L.size); if (lo < hi) { if (lo === o && hi === o + L.size) { xretain(p, l); out.push(l); } else { xretain(p, l); out.push(leaf(p, L.ptr + (lo - o), hi - lo, 'none', { parent: l })); } } o += L.size; }
    return out.length === 1 ? out[0] : composite(p, out, len); };
  lib.dispatch_data_create_map = (p, c) => {
    const at = n(c, 0), d = dataOf(p, at); let result = at, ptr = 0;
    if (d.leaves.length === 1) { ptr = datas.get(d.leaves[0]).ptr; result = d.leaves[0]; xretain(p, result); }
    else if (d.size) { ptr = p.malloc(d.size); p.memory.copyIn(ptr, ctx.dispatchData.bytes(p, at)); result = leaf(p, ptr, d.size); }
    if (n(c, 1)) p.memory.writePtr(n(c, 1), ptr); if (n(c, 2)) p.memory.write64(n(c, 2), BigInt(d.size)); return result; };
  lib.dispatch_data_copy_region = (p, c) => {
    const d = dataOf(p, n(c, 0)), loc = Number(c.x[1]); let o = 0;
    for (const l of d.leaves) { const L = datas.get(l); if (loc < o + L.size) { if (n(c, 2)) p.memory.write64(n(c, 2), BigInt(o)); xretain(p, l); return l; } o += L.size; }
    throw new APKError(`dispatch_data_copy_region at ${loc}, past the end of a ${d.size}-byte object (BUG IN CLIENT OF LIBDISPATCH)`, { kind: 'process-abort' }); };
  // apply: the block runs for each region in order on the caller, (region, offset, buffer, size) -> bool; false stops it and apply returns false
  lib.dispatch_data_apply = (p, c) => {
    const d = dataOf(p, n(c, 0)), b = n(c, 1), invoke = p.memory.readPtr(b + 16); let o = 0;
    for (const l of d.leaves) { const L = datas.get(l); if (!(Number(p.call(invoke, [b, l, o, L.ptr, L.size]) & 0xffn))) return 0; o += L.size; }
    return 1; };
  lib.dispatch_data_apply_f = (p, c) => {
    const d = dataOf(p, n(c, 0)), ctxArg = n(c, 1), fn = n(c, 2); let o = 0;
    for (const l of d.leaves) { const L = datas.get(l); if (!(Number(p.call(fn, [ctxArg, l, o, L.ptr, L.size]) & 0xffn))) return 0; o += L.size; }
    return 1; };

  // ---- dispatch I/O: dispatch_read / dispatch_write and channels (stream or random access, on a descriptor or a path). The I/O itself runs as a work item
  // on a global queue: it reads or writes through the lab's descriptors (what read/pread/write/pwrite do), waiting while a pipe is empty, then submits the
  // handler to the caller's queue. A channel's cleanup handler runs once its operations are done and it is closed (or at once, with errno, when the path
  // could not be opened). A channel made from a descriptor leaves it open (its cleanup handler closes it, as on a device); one made from a path closes its own.
  // Lifetimes: an operation holds the queue its handler runs on and its handler block until its last handler has been submitted; the data a handler
  // gets is released when the handler returns (it retains what it keeps, as on a device). A channel holds its cleanup queue; its pending operations hold
  // the channel; its last release closes it (its cleanup handler then runs once the operations are done).
  const ioOps = new Map(); let ioSeq = 1;
  const keepBlock = (p, b) => kept(p, b);
  // for the lab's other libraries (libsystem/reachability.js, notify.js): submitting work to a queue, keeping a block, holding a queue they will submit to,
  // the main and global queues
  ctx.dispatchHooks = { async: (p, q, fn, args) => enqueue(p, q, { fn, args }), keepBlock: (p, b) => keepBlock(p, b), mainQueue: p => mainQueue(p), globalQueue: (p, id) => globalQueue(p, id),
    holdQueue: (p, q) => { if (q) iretain(queueOf(p, q)); }, unholdQueue: (p, q) => { if (q) irelease(p, queues.get(q)); } };
  // a handler call: it uses the block (kept until its last use) and releases `dataArg` when it returns
  const callBlock = (p, q, blk, args, dataArg = 0) => { const unuse = useKept(blk); enqueue(p, q, { fn: blk.fn, args: [blk.copy, ...args], after: pp => { unuse(pp); if (dataArg) xrelease(pp, dataArg); } }); };
  const holdOp = (p, q) => { iretain(queues.get(q)); return pp => irelease(pp, queues.get(q)); };
  const guestErrno = p => p.memory.readU32(p.errnoAddress);
  // one call of a lab descriptor function (lib.read and friends) with the given arguments; never blocks (the caller waited for readiness); errno is restored
  const fdCall = (p, name, args) => { const saved = guestErrno(p), fake = { x: args.map(v => BigInt.asUintN(64, BigInt(v))) }; const r = Number(BigInt.asIntN(64, BigInt(lib[name](p, fake) ?? 0))); const err = r < 0 ? guestErrno(p) : 0; p.memory.writeU32(p.errnoAddress, saved); return { r, err }; };
  const CHUNK = 65536;
  // a read of up to `length` bytes (Infinity: to the end) at `offset` (null: the descriptor's position); `partial(bytes)` gets each chunk as it arrives
  const ioRead = (op, p, c) => {
    for (;;) {
      if (op.left <= 0) return { done: true };
      const fd = op.fd, pipe = ctx.fdReady?.isPipe(fd);
      if (pipe) { const got = p.threads.wait(c, () => ctx.fdReady.readable(fd), { what: () => `dispatch I/O reading descriptor ${fd} (an empty pipe)` }); if (got === BLOCKED) return BLOCKED; }
      const want = Math.min(op.left, CHUNK), buf = p.malloc(want);
      const { r, err } = op.offset === null ? fdCall(p, 'read', [fd, buf, want]) : fdCall(p, 'pread', [fd, buf, want, op.offset]);
      if (r <= 0) { p.free(buf); return r < 0 ? { done: true, error: err } : { done: true }; }
      if (op.offset !== null) op.offset += r; op.left -= r; op.chunks.push(leaf(p, buf, r));
      if (pipe && op.partial) op.partial();
    }
  };
  const ioWrite = (op, p) => {
    while (op.pos < op.bytes.length) {
      const k = Math.min(CHUNK, op.bytes.length - op.pos), buf = p.malloc(k); p.memory.copyIn(buf, op.bytes.subarray(op.pos, op.pos + k));
      const { r, err } = op.offset === null ? fdCall(p, 'write', [op.fd, buf, k]) : fdCall(p, 'pwrite', [op.fd, buf, k, op.offset]);
      p.free(buf);
      if (r < 0) return { error: err };
      op.pos += r; if (op.offset !== null) op.offset += r;
    }
    return { error: 0 };
  };
  // the chunks read (new objects) as one object (a new reference)
  const joined = (p, chunks) => chunks.length === 0 ? emptyData(p) : chunks.length === 1 ? chunks[0] : composite(p, chunks, chunks.reduce((a, l) => a + datas.get(l).size, 0));
  const ioBody = (p, c) => { const op = ioOps.get(n(c, 0)); const r = op.run(p, c); if (r === BLOCKED) return BLOCKED; ioOps.delete(n(c, 0)); };
  const submitIo = (p, run, after, q = globalQueue(p, 0)) => { const id = ioSeq++; ioOps.set(id, { run }); enqueue(p, q, { fn: p.hostEntry('dispatch:io', ioBody), args: [id], after }); };
  const remaining = (p, op) => op.pos >= op.bytes.length ? 0 : ctx.dispatchData.make(p, op.bytes.subarray(op.pos));
  // the last handler of an operation: submitted, then the operation lets its block and queue go
  const finalCall = (p, q, blk, args, dataArg, unhold) => { callBlock(p, q, blk, args, dataArg); dropKept(p, blk); unhold?.(p); };
  lib.dispatch_read = (p, c) => {
    const fd = s32(c, 0), length = Number(c.x[1]), q = n(c, 2); queueOf(p, q); const blk = keepBlock(p, n(c, 3)), unhold = holdOp(p, q);
    const op = { fd, left: c.x[1] === 0xffffffffffffffffn ? Infinity : length, offset: null, chunks: [] };
    submitIo(p, (pp, cc) => { const r = ioRead(op, pp, cc); if (r === BLOCKED) return BLOCKED; const d = joined(pp, op.chunks); finalCall(pp, q, blk, [d, r.error ?? 0], d, unhold); });
  };
  lib.dispatch_write = (p, c) => {
    const fd = s32(c, 0), bytes = ctx.dispatchData.bytes(p, n(c, 1)), q = n(c, 2); queueOf(p, q); const blk = keepBlock(p, n(c, 3)), op = { fd, bytes, pos: 0, offset: null }, unhold = holdOp(p, q);
    submitIo(p, pp => { const r = ioWrite(op, pp), d = r.error ? remaining(pp, op) : 0; finalCall(pp, q, blk, [d, r.error], d, unhold); });
  };
  const channels = new Map();   // address -> { type, fd, ownFd, error, base, pending, closed, cleanup, queue, cleaned }
  const STREAM = 0, RANDOM = 1;
  const channelOf = (p, a) => { const ch = channels.get(a); if (!ch) { useAfterFree(p, a); throw new APKError(`dispatch: 0x${a.toString(16)} is not a dispatch I/O channel the lab made (${p.describe(a)})`, { kind: 'libsystem-dispatch' }); } return ch; };
  const newChannel = (p, info) => { const a = p.malloc(64); p.memory.fill(a, 0, 64); ctx.osObject(p, a, 'OS_dispatch_io');   // a channel's operations run in order on its own serial queue
    const ch = born({ pending: 0, closed: false, cleaned: false, error: 0, ioq: newQueue(p, 'com.apple.libdispatch-io.channelq'), ...info }, 'I/O channel', a); channels.set(a, ch); iretain(queues.get(ch.queue));
    ch.lastRelease = pp => { if (!ch.closed) { ch.closed = true; cleanupIfDone(pp, ch); } };
    ch.free = pp => { channels.delete(a); dropKept(pp, ch.cleanup); xrelease(pp, ch.ioq); };
    ch.release = pp => irelease(pp, queues.get(ch.queue));
    return a; };
  const cleanupIfDone = (p, ch) => { if (ch.cleaned || !ch.closed || ch.pending) return; ch.cleaned = true; if (ch.ownFd) fdCall(p, 'close', [ch.fd]); if (ch.cleanup) { callBlock(p, ch.queue, ch.cleanup, [ch.error]); dropKept(p, ch.cleanup); } };
  const opBegin = ch => { ch.pending++; iretain(ch); };
  const opEnd = (p, ch) => { ch.pending--; cleanupIfDone(p, ch); irelease(p, ch); };
  const posOf = (p, fd) => { const r = fdCall(p, 'lseek', [fd, 0, 1]).r; return r < 0 ? 0 : r; };   // SEEK_CUR
  lib.dispatch_io_create = (p, c) => { const type = Number(c.x[0]), fd = s32(c, 1); return newChannel(p, { type, fd, ownFd: false, base: type === RANDOM ? posOf(p, fd) : 0, queue: n(c, 2), cleanup: n(c, 3) ? keepBlock(p, n(c, 3)) : null }); };
  lib.dispatch_io_create_with_path = (p, c) => {
    const type = Number(c.x[0]), path = p.readString(n(c, 1)), oflag = s32(c, 2), mode = u32(c, 3), queue = n(c, 4), cleanup = n(c, 5) ? keepBlock(p, n(c, 5)) : null;
    const saved = guestErrno(p), fd = ctx.openPathImpl(p, path, oflag, mode), err = fd < 0 ? guestErrno(p) : 0; p.memory.writeU32(p.errnoAddress, saved);
    const a = newChannel(p, { type, fd, ownFd: fd >= 0, base: 0, queue, cleanup, error: err });
    if (err) { const ch = channels.get(a); ch.cleaned = true; if (cleanup) { callBlock(p, queue, cleanup, [err]); dropKept(p, cleanup); } }
    return a; };
  lib.dispatch_io_create_with_io = (p, c) => { const type = Number(c.x[0]), from = channelOf(p, n(c, 1)); return newChannel(p, { type, fd: from.fd, ownFd: false, base: type === RANDOM ? from.base : 0, queue: n(c, 2), cleanup: n(c, 3) ? keepBlock(p, n(c, 3)) : null, error: from.error }); };
  lib.dispatch_io_get_descriptor = (p, c) => { const ch = channelOf(p, n(c, 0)); return ch.error || ch.closed ? -1 : ch.fd; };
  lib.dispatch_io_set_interval = lib.dispatch_io_set_high_water = lib.dispatch_io_set_low_water = (p, c) => { channelOf(p, n(c, 0)); };   // delivery pacing: the lab delivers what it has read as it reads it
  lib.dispatch_io_read = (p, c) => {
    const ch = channelOf(p, n(c, 0)), offset = Number(c.x[1]), length = c.x[2], q = n(c, 3), blk = keepBlock(p, n(c, 4));   // (Block_copy runs guest code: the registers are read first)
    if (ch.error || ch.closed) return finalCall(p, q, blk, [1, 0, ch.error || 89], 0);   // ECANCELED for a closed channel
    const op = { fd: ch.fd, left: length === 0xffffffffffffffffn ? Infinity : Number(length), offset: ch.type === RANDOM ? ch.base + offset : null, chunks: [] }, unhold = holdOp(p, q);
    op.partial = () => { const d = joined(p, op.chunks.splice(0)); callBlock(p, q, blk, [0, d, 0], d); };
    opBegin(ch);
    submitIo(p, (pp, cc) => { const r = ioRead(op, pp, cc); if (r === BLOCKED) return BLOCKED; const d = joined(pp, op.chunks); finalCall(pp, q, blk, [1, d, r.error ?? 0], d, unhold); }, pp => opEnd(pp, ch), ch.ioq);
  };
  lib.dispatch_io_write = (p, c) => {
    const ch = channelOf(p, n(c, 0)), offset = Number(c.x[1]), dataArg = n(c, 2), q = n(c, 3), blk = keepBlock(p, n(c, 4));
    if (ch.error || ch.closed) { xretain(p, dataArg); return finalCall(p, q, blk, [1, dataArg, ch.error || 89], dataArg); }
    const op = { fd: ch.fd, bytes: ctx.dispatchData.bytes(p, dataArg), pos: 0, offset: ch.type === RANDOM ? ch.base + offset : null }, unhold = holdOp(p, q);
    opBegin(ch);
    submitIo(p, pp => { const r = ioWrite(op, pp), d = r.error ? remaining(pp, op) : 0; finalCall(pp, q, blk, [1, d, r.error], d, unhold); }, pp => opEnd(pp, ch), ch.ioq);
  };
  lib.dispatch_io_close = (p, c) => { const ch = channelOf(p, n(c, 0)); if (ch.closed) return; ch.closed = true; cleanupIfDone(p, ch); };   // DISPATCH_IO_STOP: the lab's operations finish quickly; they are not interrupted
  lib.dispatch_io_barrier = (p, c) => { const ch = channelOf(p, n(c, 0)), blk = keepBlock(p, n(c, 1)); opBegin(ch); const unuse = useKept(blk); dropKept(p, blk); enqueue(p, ch.ioq, { fn: blk.fn, args: [blk.copy], after: pp => { unuse(pp); opEnd(pp, ch); } }); };
  // every function of this module records which one runs and its caller (the guest's x30 at entry), so a stop on a bad argument names the libdispatch
  // function and the code that called it, not only the module (the work it runs is started as top-level guest calls, after the function returned)
  for (const name of Object.keys(lib)) {
    if (before.has(name) || typeof lib[name] !== 'function' || !name.includes('dispatch')) continue;
    const fn = lib[name], label = name.replace(/\$V2$/, '');
    lib[name] = (p, c) => { const prev = entry; entry = { name: label, caller: Number(c?.x?.[30] ?? 0) - 4 }; try { const r = fn(p, c); return c?.x ? returnAfterDeferred(p, c, r) : r; } finally { entry = prev; } };   // the guest calls its releases led to run before it returns
  }
}
