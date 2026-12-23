// libpthread, os_unfair_lock and the once primitives of the lab's libSystem, over the engine's green threads (engine/threads.js).
// Darwin layouts: pthread_mutex_t / pthread_cond_t / pthread_rwlock_t / pthread_once_t start with a 64-bit signature (the static initializers' values);
// the lab keeps its state in the opaque bytes after it. pthread keys are TSD slots (TPIDRRO_EL0 + 8 * key), so inline TSD reads see the same values.
import { tolerate } from './tolerant.js';
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, E } from './libc.js';

const SIG = { MUTEX_INIT: 0x32AAABA7, RMUTEX_INIT: 0x32AAABA1, EMUTEX_INIT: 0x32AAABA2, FFMUTEX_INIT: 0x32AAABA3, MUTEX: 0x4D555458, COND_INIT: 0x3CB0B1BB, COND: 0x434F4E44, ONCE_INIT: 0x30B1BCBA, ONCE: 0x4F4E4345, RWLOCK_INIT: 0x2DA8B3B4, RWLOCK: 0x52574C4B };
const TYPE = { NORMAL: 0, ERRORCHECK: 1, RECURSIVE: 2 };
export const KEY_FIRST = 0x100, KEY_LAST = 0x1ff;   // keys pthread_key_create hands out (TSD slots); 0x200.. are the images' thread-local variables (macho/dyld.js)

export function addPthread(lib, data, ctx) {
  const T = p => p.threads;
  // ---- threads
  lib.pthread_create = (p, c) => {
    const out = n(c, 0), attr = attrOf(p, n(c, 1)), start = n(c, 2), arg = n(c, 3), self = (n(c, 1) && p.memory.readU32(n(c, 1)) === ATTR_SIG && p.memory.read64(n(c, 1) + 56) ? tolerate(p, 'thread stack') : 0, T(p).create(start, arg, attr.stack)), rec = T(p).byPthread(self); if (attr.detached) rec.detached = true; if (attr.qos) { rec.qos = attr.qos; rec.qosRel = attr.qosRel; }
    p.memory.writePtr(rec.tp, self); rec.cpu.tpidrro = BigInt(rec.tp);   // tsd[0] = pthread_self
    p.memory.writePtr(out, self);
    if (ctx.introspectionHook) {   // CREATE on the creating thread; START on the new thread, before its start routine (a host entry runs first)
      introspect(p, 1, rec);
      rec.introspectionStart = { start, arg }; rec.cpu.pc = startEntry(p);   // one host entry for every thread: it reads the thread's own start routine and argument
    }
    return 0;
  };
  // pthread_introspection_hook_install(hook) (pthread/introspection.h): the hook is called for each thread created after it is installed: CREATE (1) on
  // the creating thread with the pthread and its size, START (2) on the new thread before its start routine and TERMINATE (3) on it after its exit
  // destructors, both with the thread's stack allocation, and DESTROY (4) when the pthread is released (at pthread_join on the joining thread; for a detached
  // thread, as it ends). Returns the previous hook, which the new one chains to itself. The main thread reports nothing. Measured on macOS (tests/src/pthread-introspection.c).
  const startEntry = p => p.hostEntry('pthread:introspection-start', (pp, c2) => { const t = T(pp).current, { start, arg } = t.introspectionStart; introspect(pp, 2, t); c2.x[0] = BigInt(arg); c2.x[30] = BigInt(T(pp).exitEntry); c2.jumpTo = start; });
  const PTHREAD_SIZE = 0x1000;   // the lab's pthread structure (engine/threads.js selfOf)
  const introspect = (p, event, t) => {
    const hook = ctx.introspectionHook; if (!hook || t.main) return;
    const self = T(p).selfOf(t), stack = t.stack ?? { base: 0, size: 0 };
    const [addr, size] = event === 1 || event === 4 ? [self, PTHREAD_SIZE] : [stack.base, stack.size + 0x10000];   // the stack's region: the stack and its TLS area above it
    p.call(hook, [event, self, addr, size]);
  };
  lib.pthread_introspection_hook_install = (p, c) => { const previous = ctx.introspectionHook ?? 0; ctx.introspectionHook = n(c, 0) || null; return previous; };
  ctx.introspectDestroy = (p, t) => { if (!t.destroyed) { t.destroyed = true; introspect(p, 4, t); } };
  lib.pthread_self = p => T(p).selfOf(T(p).current);
  lib.pthread_equal = (p, c) => c.x[0] === c.x[1] ? 1 : 0;
  lib.pthread_join = (p, c) => { const r = T(p).join(c, c.x[0], n(c, 1)); if (r === 0) { const t = T(p).byPthread(c.x[0]); if (t) ctx.introspectDestroy(p, t); } return r; };
  lib.pthread_detach = (p, c) => { const t = T(p).byPthread(c.x[0]); if (!t || t.main) return t ? 0 : 3; t.detached = true; if (t.state === 'done') ctx.introspectDestroy(p, t); return 0; };
  lib.pthread_exit = (p, c) => { const t = T(p).current; if (t.main) throw new APKError('pthread_exit on the main thread is not supported', { kind: 'libsystem-pthread' }); const v = c.x[0]; ctx.threadExit(p, t); T(p).finish(t, v); c.exited = true; };
  // ---- what a thread runs as it ends (Darwin's _pthread_exit): the C++ thread_local destructors registered with _tlv_atexit, newest first, again while
  // they register more; then the pthread key destructors of the keys whose value is not NULL, the value cleared before the call, up to
  // PTHREAD_DESTRUCTOR_ITERATIONS (4) rounds. The main thread runs its thread_local destructors at exit(), before the atexit handlers (libc.js).
  lib._tlv_atexit = (p, c) => { (T(p).current.tlvDtors ??= []).push([n(c, 0), n(c, 1)]); };
  ctx.runTlvDestructors = (p, t = T(p).current) => { for (let list = t.tlvDtors; list?.length;) { const [fn, obj] = list.pop(); p.call(fn, [obj]); } };
  ctx.threadExit = (p, t) => {
    ctx.runTlvDestructors(p, t);
    for (let round = 0; round < 4; round++) {
      let ran = false;
      for (const [k, dtor] of [...keys]) { if (!dtor) continue; const at = t.tp + 8 * k, v = p.memory.read64(at); if (!v) continue; p.memory.write64(at, 0n); p.call(dtor, [v]); ran = true; }
      if (!ran) break;
    }
    introspect(p, 3, t); if (t.detached) ctx.introspectDestroy(p, t);   // TERMINATE after the destructors; a detached thread's pthread is released as it ends
  };
  lib.pthread_mach_thread_np = (p, c) => { const t = T(p).byPthread(c.x[0]); return t ? p.threadSelfPort(t.tid) : 0; };
  lib.mach_thread_self = p => p.threadSelfPort(T(p).current.tid);
  lib.pthread_threadid_np = (p, c) => { const t = c.x[0] ? T(p).byPthread(c.x[0]) : T(p).current; if (!t) return E.SRCH; if (n(c, 1)) p.memory.write64(n(c, 1), BigInt(t.tid)); return 0; };
  lib.pthread_main_np = p => T(p).current.main ? 1 : 0;
  lib.pthread_get_stackaddr_np = (p, c) => { const t = T(p).byPthread(c.x[0]) ?? T(p).current, s = t.stack ?? p.mainStack; return s.base + s.size; };
  lib.pthread_get_stacksize_np = (p, c) => { const t = T(p).byPthread(c.x[0]) ?? T(p).current, s = t.stack ?? p.mainStack; return s.size; };
  lib.pthread_setname_np = (p, c) => { T(p).current.name = p.readString(n(c, 0)); return 0; };
  lib.pthread_getname_np = (p, c) => { const t = T(p).byPthread(c.x[0]) ?? T(p).current, name = new TextEncoder().encode(t.name ?? ''), size = n(c, 2); if (size) { const k = Math.min(name.length, size - 1); p.memory.copyIn(n(c, 1), name.subarray(0, k)); p.memory.setByte(n(c, 1) + k, 0); } return 0; };
  // a yield: the main thread gives the others a turn at once (and returns at once when none can run); a secondary thread ends its slice (engine/threads.js yieldSlice), so
  // that a thread that only spins on sched_yield (a background worker polling for work) does not use up a whole slice each round and the main thread keeps the CPU. In the
  // parallel-Worker mode the call is not one the Workers run: the thread returns to the engine, the call ends its slice there, and the thread goes back to a Worker for its
  // next hot stretch (no busy loop in JavaScript).
  ctx.yieldThread = (p, c) => { const th = T(p); if (th.current.main) { th.runOthers(th.current); return 0; } return th.yieldSlice(c) ? BLOCKED : 0; };
  lib.sched_yield = lib.pthread_yield_np = ctx.yieldThread;
  lib.swtch_pri = lib.swtch = (p, c) => { const r = ctx.yieldThread(p, c); return r === BLOCKED ? r : 1; };   // boolean_t: another thread may have run
  // pthread_attr_t (64 bytes, opaque to the program): the lab keeps its own fields in it: a signature at 0, detach state at 8, stack size at 16, guard size at 24.
  // The stack size and the detach state are applied by pthread_create; the scheduling attributes (scope, policy, priority, inheritance, QoS) are accepted
  // and not applied (libsystem/tolerant.js: they only change timing). Defaults as iOS: a 512 KiB stack for a secondary thread, a 16 KiB guard.
  const ATTR_SIG = 0x54484441, DEFAULT_STACK = 512 * 1024;
  const attrOf = (p, a) => { const mem = p.memory; if (!a || mem.readU32(a) !== ATTR_SIG) return { detached: false, stack: DEFAULT_STACK, guard: 0x4000, qos: 0, qosRel: 0 }; return { detached: mem.readU32(a + 8) === 2, stack: Number(mem.read64(a + 16)), guard: Number(mem.read64(a + 24)), qos: mem.readU32(a + 32), qosRel: mem.readU32(a + 36) | 0 }; };
  lib.pthread_attr_init = (p, c) => { const a = n(c, 0), mem = p.memory; mem.fill(a, 0, 64); mem.writeU32(a, ATTR_SIG); mem.writeU32(a + 8, 1); mem.write64(a + 16, BigInt(DEFAULT_STACK)); mem.write64(a + 24, 0x4000n);
    mem.writeU32(a + 40, 1); mem.writeU32(a + 44, 1); mem.writeU32(a + 48, 1); mem.writeU32(a + 52, 31); return 0; };   // scope SYSTEM, policy SCHED_OTHER, INHERIT_SCHED, priority 31 (Darwin's defaults)
  lib.pthread_attr_destroy = (p, c) => { p.memory.writeU32(n(c, 0), 0); return 0; };
  lib.pthread_attr_setdetachstate = (p, c) => { const v = s32(c, 1); if (v !== 1 && v !== 2) return E.INVAL; p.memory.writeU32(n(c, 0) + 8, v); return 0; };   // PTHREAD_CREATE_JOINABLE 1, DETACHED 2
  lib.pthread_attr_getdetachstate = (p, c) => { p.memory.writeU32(n(c, 1), attrOf(p, n(c, 0)).detached ? 2 : 1); return 0; };
  lib.pthread_attr_setstacksize = (p, c) => { const v = n(c, 1); if (v < 0x4000 || v % 0x4000) return E.INVAL; p.memory.write64(n(c, 0) + 16, BigInt(v)); return 0; };   // PTHREAD_STACK_MIN, page multiples (Darwin's check)
  lib.pthread_attr_getstacksize = (p, c) => { p.memory.write64(n(c, 1), BigInt(attrOf(p, n(c, 0)).stack)); return 0; };
  lib.pthread_attr_setguardsize = (p, c) => { p.memory.write64(n(c, 0) + 24, BigInt(n(c, 1))); return 0; };
  lib.pthread_attr_getguardsize = (p, c) => { p.memory.write64(n(c, 1), BigInt(attrOf(p, n(c, 0)).guard)); return 0; };
  // the scheduling attributes are kept (scope at 40, policy at 44, inheritance at 48, priority at 52) and read back as Darwin's; the lab's scheduler does not
  // use them, which the run's report names (thread scheduling). A stack the program supplies (setstack / setstackaddr: its top at 56) is recorded and read
  // back; pthread_create runs the thread on a stack of the lab's of that size, named in the report.
  const attrField = (p, c, off, ok, name) => { const a = n(c, 0), v = s32(c, 1); if (p.memory.readU32(a) !== ATTR_SIG) return E.INVAL; const r = ok(v); if (r) return r; tolerate(p, 'thread scheduling', name); p.memory.writeU32(a + off, v); return 0; };
  lib.pthread_attr_setscope = (p, c) => attrField(p, c, 40, v => (v === 1 ? 0 : v === 2 ? E.NOTSUP : E.INVAL), 'pthread_attr_setscope');   // PTHREAD_SCOPE_SYSTEM 1; PROCESS 2: ENOTSUP
  lib.pthread_attr_setschedpolicy = (p, c) => attrField(p, c, 44, v => ([1, 2, 4].includes(v) ? 0 : E.INVAL), 'pthread_attr_setschedpolicy');   // SCHED_OTHER 1, SCHED_RR 2, SCHED_FIFO 4
  lib.pthread_attr_setinheritsched = (p, c) => attrField(p, c, 48, v => (v === 1 || v === 2 ? 0 : E.INVAL), 'pthread_attr_setinheritsched');   // INHERIT 1, EXPLICIT 2
  lib.pthread_attr_setschedparam = (p, c) => { const a = n(c, 0); if (p.memory.readU32(a) !== ATTR_SIG) return E.INVAL; tolerate(p, 'thread scheduling', 'pthread_attr_setschedparam'); p.memory.writeU32(a + 52, p.memory.readU32(n(c, 1))); return 0; };
  const attrGet = (off, width = 4) => (p, c) => { const a = n(c, 0); if (p.memory.readU32(a) !== ATTR_SIG) return E.INVAL; if (width === 8) p.memory.write64(n(c, 1), p.memory.read64(a + off)); else p.memory.writeU32(n(c, 1), p.memory.readU32(a + off)); return 0; };
  lib.pthread_attr_getscope = attrGet(40); lib.pthread_attr_getschedpolicy = attrGet(44); lib.pthread_attr_getinheritsched = attrGet(48);
  lib.pthread_attr_getschedparam = (p, c) => { const a = n(c, 0); if (p.memory.readU32(a) !== ATTR_SIG) return E.INVAL; p.memory.fill(n(c, 1), 0, 8); p.memory.writeU32(n(c, 1), p.memory.readU32(a + 52)); return 0; };   // struct sched_param: priority, then 4 opaque bytes
  const PAGE = 0x4000;
  lib.pthread_attr_setstack = (p, c) => { const a = n(c, 0), addr = n(c, 1), size = n(c, 2); if (p.memory.readU32(a) !== ATTR_SIG || addr % PAGE || size < PAGE || size % PAGE) return E.INVAL; p.memory.write64(a + 56, BigInt(addr + size)); p.memory.write64(a + 16, BigInt(size)); return 0; };
  lib.pthread_attr_setstackaddr = (p, c) => { const a = n(c, 0), top = n(c, 1); if (p.memory.readU32(a) !== ATTR_SIG || top % PAGE) return E.INVAL; p.memory.write64(a + 56, BigInt(top)); return 0; };
  lib.pthread_attr_getstackaddr = attrGet(56, 8);
  lib.pthread_attr_getstack = (p, c) => { const a = n(c, 0), mem = p.memory; if (mem.readU32(a) !== ATTR_SIG) return E.INVAL; const top = mem.read64(a + 56), size = mem.read64(a + 16); mem.write64(n(c, 1), top ? top - size : 0n); mem.write64(n(c, 2), size); return 0; };
  // QoS classes: recorded and answered as Darwin's (attributes at offset 32/36 of the lab's pthread_attr_t, threads, the main thread user-interactive, a dispatch
  // block its queue's class); the lab's scheduler does not order threads by them (the tolerated note "thread scheduling", once per process)
  const QOS = new Set([0x21, 0x19, 0x15, 0x11, 0x09, 0x00]), qosOk = (q, r) => QOS.has(q) && r <= 0 && r >= -15;
  lib.pthread_attr_set_qos_class_np = (p, c) => { const a = n(c, 0), q = u32(c, 1), r = s32(c, 2); if (!qosOk(q, r) || p.memory.readU32(a) !== ATTR_SIG) return E.INVAL; tolerate(p, 'thread scheduling', 'pthread_attr_set_qos_class_np'); p.memory.writeU32(a + 32, q); p.memory.writeU32(a + 36, r >>> 0); return 0; };
  lib.pthread_attr_get_qos_class_np = (p, c) => { const a = attrOf(p, n(c, 0)); if (n(c, 1)) p.memory.writeU32(n(c, 1), a.qos); if (n(c, 2)) p.memory.writeU32(n(c, 2), a.qosRel >>> 0); return 0; };
  const threadQos = (p, rec) => { const Q = rec.dispatchQueue; if (Q && !Q.main) return [Q.qos || 0x15, Q.qos ? Q.rel : 0]; return rec.qos !== undefined ? [rec.qos, rec.qosRel ?? 0] : rec.main ? [0x21, 0] : [0x15, 0]; };
  lib.pthread_set_qos_class_self_np = (p, c) => { const q = u32(c, 0), r = s32(c, 1); if (!qosOk(q, r)) return E.INVAL; tolerate(p, 'thread scheduling', 'pthread_set_qos_class_self_np'); const t = T(p).current; t.qos = q; t.qosRel = r; return 0; };
  lib.pthread_get_qos_class_np = (p, c) => { const rec = T(p).byPthread(c.x[0]) ?? T(p).current, [q, r] = threadQos(p, rec); if (n(c, 1)) p.memory.writeU32(n(c, 1), q); if (n(c, 2)) p.memory.writeU32(n(c, 2), r >>> 0); return 0; };
  lib.qos_class_self = p => threadQos(p, T(p).current)[0];
  lib.qos_class_main = () => 0x21;   // QOS_CLASS_USER_INTERACTIVE

  // ---- keys: TSD slots
  const keys = ctx.pthreadKeys = new Map();
  lib.pthread_key_create = (p, c) => { let k = KEY_FIRST; while (keys.has(k)) k++; if (k > KEY_LAST) return E.AGAIN; keys.set(k, n(c, 1)); p.memory.writePtr(n(c, 0), k); return 0; };
  lib.pthread_key_delete = (p, c) => { keys.delete(n(c, 0)); return 0; };
  const tsd = p => T(p).current.tp;
  lib.pthread_getspecific = lib._pthread_getspecific_direct = (p, c) => p.memory.read64(tsd(p) + 8 * n(c, 0));
  lib.pthread_setspecific = (p, c) => { p.memory.write64(tsd(p) + 8 * n(c, 0), c.x[1]); return 0; };
  // the reserved keys (swift and other frameworks use __PTK_FRAMEWORK_* slots directly): pthread_key_init_np marks one in use
  lib.pthread_key_init_np = (p, c) => { keys.set(n(c, 0), n(c, 1)); return 0; };

  // ---- mutexes (state at +8: owner tid; +12: count; +16: type)
  const mutexType = (p, m) => { const sig = Number(p.memory.read64(m) & 0xffffffffn); return sig === SIG.RMUTEX_INIT ? TYPE.RECURSIVE : sig === SIG.EMUTEX_INIT ? TYPE.ERRORCHECK : sig === SIG.MUTEX ? p.memory.readU32(m + 16) : TYPE.NORMAL; };
  // pthread_mutexattr_t (16 bytes): signature at 0, type at 8 (u32, read by pthread_mutex_init), at 12 one byte of fields (protocol in bits 0-1,
  // process-shared in bits 2-3, policy in bits 4-5), the priority ceiling at 14 (int16). Darwin's defaults: PTHREAD_PRIO_NONE, PTHREAD_PROCESS_PRIVATE (2),
  // PTHREAD_MUTEX_POLICY_FIRSTFIT_NP (3), ceiling 0
  const MATTR_SIG = 0x4D545841n, mattr = (p, c) => (p.memory.read64(n(c, 0)) === MATTR_SIG ? n(c, 0) : 0);
  lib.pthread_mutexattr_init = (p, c) => { const a = n(c, 0), mem = p.memory; mem.write64(a, MATTR_SIG); mem.writeU32(a + 8, 0); mem.writeU32(a + 12, (2 << 2) | (3 << 4)); return 0; };
  lib.pthread_mutexattr_destroy = (p, c) => { if (!mattr(p, c)) return E.INVAL; p.memory.write64(n(c, 0), 0n); return 0; };
  const mattrBits = (shift, ok) => [(p, c) => { const a = mattr(p, c), v = s32(c, 1); if (!a || !ok(v)) return E.INVAL; p.memory.setByte(a + 12, (p.memory.byte(a + 12) & ~(3 << shift)) | (v << shift)); return 0; },
    (p, c) => { const a = mattr(p, c); if (!a) return E.INVAL; p.memory.writeU32(n(c, 1), (p.memory.byte(a + 12) >> shift) & 3); return 0; }];
  lib.pthread_mutexattr_settype = (p, c) => { const a = mattr(p, c), v = s32(c, 1); if (!a || v < 0 || v > 2) return E.INVAL; p.memory.writeU32(a + 8, v); return 0; };   // NORMAL 0, ERRORCHECK 1, RECURSIVE 2
  lib.pthread_mutexattr_gettype = (p, c) => { const a = mattr(p, c); if (!a) return E.INVAL; p.memory.writeU32(n(c, 1), p.memory.readU32(a + 8)); return 0; };
  [lib.pthread_mutexattr_setprotocol, lib.pthread_mutexattr_getprotocol] = mattrBits(0, v => v >= 0 && v <= 2);   // PRIO_NONE 0, INHERIT 1, PROTECT 2
  [lib.pthread_mutexattr_setpshared, lib.pthread_mutexattr_getpshared] = mattrBits(2, v => v === 1 || v === 2);
  [lib.pthread_mutexattr_setpolicy_np, lib.pthread_mutexattr_getpolicy_np] = mattrBits(4, v => v === 1 || v === 3);   // FAIRSHARE 1, FIRSTFIT 3
  lib.pthread_mutexattr_setprioceiling = (p, c) => { const a = mattr(p, c), v = s32(c, 1); if (!a || v < -999 || v > 999) return E.INVAL; p.memory.setInt16(a + 14, v); return 0; };
  lib.pthread_mutexattr_getprioceiling = (p, c) => { const a = mattr(p, c); if (!a) return E.INVAL; p.memory.writeU32(n(c, 1), p.memory.int16(a + 14) >>> 0); return 0; };
  lib.pthread_mutex_init = (p, c) => { const m = n(c, 0), attr = n(c, 1); p.memory.fill(m, 0, 64); p.memory.write64(m, BigInt(SIG.MUTEX)); p.memory.writeU32(m + 16, attr ? p.memory.readU32(attr + 8) : TYPE.NORMAL); return 0; };
  lib.pthread_mutex_destroy = () => 0;
  const MUTEX_WAITERS = 0x80000000 >>> 0, mutexOwner = (word) => (word & ~MUTEX_WAITERS) >>> 0;
  const mutexWaiters = new Map();   // tid -> mutex address
  const othersWaitMutex = (m, tid) => { for (const [t, at] of mutexWaiters) if (t !== tid && at === m) return true; return false; };
  const lock = (p, c, m) => {
    const mem = p.memory, me = T(p).current.tid, type = mutexType(p, m);
    if (mutexOwner(mem.load32(m + 8)) === me) { if (type === TYPE.RECURSIVE) { mem.writeU32(m + 12, mem.readU32(m + 12) + 1); return 0; } if (type === TYPE.ERRORCHECK) return E.DEADLK; }
    // the owner word is taken with compare-and-exchange (memory.cas32): parallel guest Workers take it in Wasm (engine/wasm-host.js) while this runs, and a
    // waiter sets MUTEX_WAITERS (bit 31) in the owner word before parking so Wasm unlock cannot miss it (same protocol as os_unfair_lock)
    for (;;) {
      const got = T(p).wait(c, () => mem.load32(m + 8) === 0, { what: () => `a pthread mutex at ${p.describe(m)} held by thread ${mutexOwner(mem.load32(m + 8))}`, on: () => ({ holders: [mutexOwner(mem.load32(m + 8))] }) });
      if (got === BLOCKED) {
        if (!mutexWaiters.has(me)) { mutexWaiters.set(me, m); mem.tier?.setMutexWaiters?.(mutexWaiters.size); }
        let freed = false;
        for (let v = mem.load32(m + 8); ;) {
          if (v === 0) { freed = true; break; }
          if ((v & MUTEX_WAITERS) !== 0) break;
          const o = mem.cas32(m + 8, v, (v | MUTEX_WAITERS) >>> 0);
          if (o === v) break;
          v = o;
        }
        if (freed) { T(p).current.state = 'running'; continue; }
        return BLOCKED;
      }
      if (mem.cas32(m + 8, 0, othersWaitMutex(m, me) ? (me | MUTEX_WAITERS) >>> 0 : me) === 0) break;
    }
    if (mutexWaiters.delete(me)) mem.tier?.setMutexWaiters?.(mutexWaiters.size);
    mem.writeU32(m + 12, 1); return 0;
  };
  const unlock = (p, m) => {
    const mem = p.memory, tid = T(p).current.tid;
    if (mutexOwner(mem.load32(m + 8)) !== tid) return E.PERM;
    const k = mem.readU32(m + 12) - 1;
    if (k > 0) { mem.writeU32(m + 12, k); return 0; }
    mem.writeU32(m + 12, 0);   // the count before the owner word: a thread that takes the word next sets its own count
    for (let v = mem.load32(m + 8); ;) {
      if (mutexOwner(v) !== tid) return E.PERM;
      const o = mem.cas32(m + 8, v, 0);
      if (o === v) break;
      v = o;   // a waiter set MUTEX_WAITERS meanwhile
    }
    T(p).wake(); return 0;
  };
  lib.pthread_mutex_lock = (p, c) => lock(p, c, n(c, 0));
  lib.pthread_mutex_trylock = (p, c) => { const m = n(c, 0), mem = p.memory, me = T(p).current.tid, owner = mem.cas32(m + 8, 0, othersWaitMutex(m, me) ? (me | MUTEX_WAITERS) >>> 0 : me); if (!owner) { mem.writeU32(m + 12, 1); return 0; } if (mutexOwner(owner) === me && mutexType(p, m) === TYPE.RECURSIVE) { mem.writeU32(m + 12, mem.readU32(m + 12) + 1); return 0; } return E.BUSY; };
  lib.pthread_mutex_unlock = (p, c) => unlock(p, n(c, 0));
  // ---- condition variables (+8: sequence)
  // pthread_condattr_t / pthread_rwlockattr_t: the process-shared setting at 8 (PRIVATE 2 by default, SHARED 1)
  const psharedSet = (p, c) => { const v = s32(c, 1); if (v !== 1 && v !== 2) return E.INVAL; p.memory.writeU32(n(c, 0) + 8, v); return 0; };
  const psharedGet = (p, c) => { p.memory.writeU32(n(c, 1), p.memory.readU32(n(c, 0) + 8) || 2); return 0; };
  lib.pthread_condattr_init = lib.pthread_rwlockattr_init = (p, c) => { p.memory.write64(n(c, 0), 0x434E4441n); p.memory.writeU32(n(c, 0) + 8, 2); return 0; };
  lib.pthread_condattr_destroy = () => 0;
  lib.pthread_condattr_setpshared = lib.pthread_rwlockattr_setpshared = psharedSet; lib.pthread_condattr_getpshared = lib.pthread_rwlockattr_getpshared = psharedGet;
  lib.pthread_cond_init = (p, c) => { p.memory.fill(n(c, 0), 0, 48); p.memory.write64(n(c, 0), BigInt(SIG.COND)); return 0; };
  lib.pthread_cond_destroy = () => 0;
  const condWait = (p, c, cond, m, deadline) => {
    const mem = p.memory, t = T(p).current;
    if (t.condWait?.cond !== cond) { t.condWait = { cond, seq: mem.readU32(cond + 8), deadline }; const r = unlock(p, m); if (r) { t.condWait = null; return r; } }
    if (!t.condWait.relocking) {
      const signalled = () => mem.readU32(cond + 8) !== t.condWait.seq, dl = t.condWait.deadline;
      const got = T(p).wait(c, () => signalled() || T(p).now() >= dl, { what: () => `a condition variable at ${p.describe(cond)}`, deadline: dl, on: () => ({ holders: [], note: 'a condition variable: any thread may signal it, none holds it' }) });
      if (got === BLOCKED) return BLOCKED;
      t.condWait.timedOut = !signalled(); t.condWait.relocking = true;
    }
    const r = lock(p, c, m); if (r === BLOCKED) return BLOCKED;
    const timedOut = t.condWait.timedOut; t.condWait = null; return timedOut ? E.TIMEDOUT : 0;
  };
  lib.pthread_cond_wait = (p, c) => condWait(p, c, n(c, 0), n(c, 1), Infinity);
  lib.pthread_cond_timedwait = (p, c) => { const ts = n(c, 2), at = Number(p.memory.read64(ts)) * 1000 + Number(p.memory.read64(ts + 8)) / 1e6; return condWait(p, c, n(c, 0), n(c, 1), T(p).now() + (at - p.wallMs())); };
  lib.pthread_cond_timedwait_relative_np = (p, c) => { const ts = n(c, 2), span = Number(p.memory.read64(ts)) * 1000 + Number(p.memory.read64(ts + 8)) / 1e6; const t = T(p).current; return condWait(p, c, n(c, 0), n(c, 1), t.condWait?.deadline ?? T(p).now() + span); };
  lib.pthread_cond_signal = lib.pthread_cond_broadcast = (p, c) => { const mem = p.memory, cond = n(c, 0); mem.writeU32(cond + 8, (mem.readU32(cond + 8) + 1) >>> 0); T(p).wake(); return 0; };
  // ---- read-write locks (+8: readers; +12: writer tid)
  lib.pthread_rwlock_init = (p, c) => { p.memory.fill(n(c, 0), 0, 200); p.memory.write64(n(c, 0), BigInt(SIG.RWLOCK)); return 0; };
  lib.pthread_rwlock_destroy = lib.pthread_rwlockattr_destroy = () => 0;
  lib.pthread_rwlock_rdlock = (p, c) => { const l = n(c, 0), mem = p.memory; const got = T(p).wait(c, () => mem.readU32(l + 12) === 0, { what: () => `a rwlock at ${p.describe(l)} (read)`, on: () => ({ holders: [mem.readU32(l + 12)] }) }); if (got === BLOCKED) return BLOCKED; mem.writeU32(l + 8, mem.readU32(l + 8) + 1); return 0; };
  lib.pthread_rwlock_wrlock = (p, c) => { const l = n(c, 0), mem = p.memory; const got = T(p).wait(c, () => mem.readU32(l + 12) === 0 && mem.readU32(l + 8) === 0, { what: () => `a rwlock at ${p.describe(l)} (write)`, on: () => ({ holders: mem.readU32(l + 12) ? [mem.readU32(l + 12)] : [], note: mem.readU32(l + 8) ? `${mem.readU32(l + 8)} readers hold it` : undefined }) }); if (got === BLOCKED) return BLOCKED; mem.writeU32(l + 12, T(p).current.tid); return 0; };
  lib.pthread_rwlock_tryrdlock = (p, c) => { const l = n(c, 0), mem = p.memory; if (mem.readU32(l + 12)) return E.BUSY; mem.writeU32(l + 8, mem.readU32(l + 8) + 1); return 0; };
  lib.pthread_rwlock_trywrlock = (p, c) => { const l = n(c, 0), mem = p.memory; if (mem.readU32(l + 12) || mem.readU32(l + 8)) return E.BUSY; mem.writeU32(l + 12, T(p).current.tid); return 0; };
  lib.pthread_rwlock_unlock = (p, c) => { const l = n(c, 0), mem = p.memory; if (mem.readU32(l + 12) === T(p).current.tid) mem.writeU32(l + 12, 0); else if (mem.readU32(l + 8)) mem.writeU32(l + 8, mem.readU32(l + 8) - 1); else return E.PERM; T(p).wake(); return 0; };
  // ---- os_unfair_lock (one 32-bit word: 0, or the owner's thread port; bit 0, UNFAIR_WAITERS, set while a thread waits for it)
  // The waiters bit is in the lock word itself, as Apple's (libplatform's OS_ULOCK_NOWAITERS_BIT, inverted: the lab's thread ports have bit 0 clear)
  //: a waiter sets it with compare-and-exchange on the word, so the Wasm unlock fast path (engine/wasm-host.js, a compare-and-exchange from the bare
  // owner port to 0) fails while anyone waits and leaves the unlock to this function, which wakes them. A process-wide waiter count checked before the
  // release left a window: a thread that began to wait after the check and before the release was not woken (a lost wakeup on a parallel guest Worker).
  // A woken thread that takes the lock keeps the bit while other threads still wait, so the next unlock wakes them too.
  const UNFAIR_WAITERS = 1, owner = (word) => (word & ~UNFAIR_WAITERS) >>> 0;
  const unfairWaiters = new Map();   // tid -> lock address it waits for
  const othersWaitFor = (l, tid) => { for (const [t, at] of unfairWaiters) if (t !== tid && at === l) return true; return false; };
  const unfairLock = (p, c, l) => {
    const mem = p.memory, tid = T(p).current.tid, me = p.threadSelfPort(tid);
    if (owner(mem.load32(l)) === me) throw new APKError(`os_unfair_lock_lock: thread ${me} already owns the lock at ${p.describe(l)} (BUG IN CLIENT OF LIBPLATFORM: Trying to recursively lock an os_unfair_lock)`, { kind: 'process-abort' });
    for (;;) {   // compare-and-exchange, as the mutex above: a parallel guest Worker may take the word between the wait and the write
      const got = T(p).wait(c, () => mem.load32(l) === 0, { what: () => `an os_unfair_lock at ${p.describe(l)} held by thread ${owner(mem.readU32(l))}`, on: () => ({ holders: [(owner(mem.readU32(l)) - p.threadSelfPort(0)) / 4] }) });
      if (got === BLOCKED) {
        if (!unfairWaiters.has(tid)) { unfairWaiters.set(tid, l); mem.tier?.setLockWaiters?.(unfairWaiters.size); }
        let freed = false;
        for (let v = mem.load32(l); ;) {
          if (v === 0) { freed = true; break; }
          if ((v & UNFAIR_WAITERS) !== 0) break;
          const o = mem.cas32(l, v, v | UNFAIR_WAITERS);
          if (o === v) break;
          v = o;
        }   // the owner's unlock must wake this thread
        if (freed) { T(p).current.state = 'running'; continue; }
        return BLOCKED;
      }
      if (mem.cas32(l, 0, othersWaitFor(l, tid) ? me | UNFAIR_WAITERS : me) === 0) break;
    }
    if (unfairWaiters.delete(tid)) mem.tier?.setLockWaiters?.(unfairWaiters.size);
  };
  /** Releases the unfair lock at `l` owned by the current thread (the waiters bit may be set: then the waiting threads run again). */
  const unfairUnlock = (p, l, what) => {
    const mem = p.memory, me = p.threadSelfPort(T(p).current.tid);
    for (let v = mem.load32(l); ;) {
      if (owner(v) !== me) throw new APKError(`${what} of a lock at ${p.describe(l)} this thread does not own (BUG IN CLIENT OF LIBPLATFORM: Unlock of an os_unfair_lock not owned by current thread)`, { kind: 'process-abort' });
      const o = mem.cas32(l, v, 0); if (o === v) break; v = o;   // a waiter set the bit meanwhile
    }
    T(p).wake();
  };
  lib.os_unfair_lock_lock = lib.os_unfair_lock_lock_with_options = lib.os_unfair_lock_lock_with_flags = (p, c) => unfairLock(p, c, n(c, 0));   // the options/flags (data synchronization, adaptive spin) only change how a device waits
  lib.os_unfair_lock_trylock = (p, c) => p.memory.cas32(n(c, 0), 0, p.threadSelfPort(T(p).current.tid)) === 0 ? 1 : 0;
  lib.os_unfair_lock_unlock = (p, c) => unfairUnlock(p, n(c, 0), 'os_unfair_lock_unlock');
  lib.os_unfair_lock_assert_owner = (p, c) => { if (owner(p.memory.load32(n(c, 0))) !== p.threadSelfPort(T(p).current.tid)) throw new APKError('os_unfair_lock_assert_owner failed', { kind: 'process-abort' }); };
  lib.os_unfair_lock_assert_not_owner = (p, c) => { if (owner(p.memory.load32(n(c, 0))) === p.threadSelfPort(T(p).current.tid)) throw new APKError('os_unfair_lock_assert_not_owner failed', { kind: 'process-abort' }); };
  lib.os_unfair_recursive_lock_lock_with_options = (p, c) => { const l = n(c, 0), mem = p.memory, me = p.threadSelfPort(T(p).current.tid); if (owner(mem.load32(l)) === me) { mem.writeU32(l + 4, mem.readU32(l + 4) + 1); return; } const r = unfairLock(p, c, l); if (r === BLOCKED) return r; mem.writeU32(l + 4, 0); };
  lib.os_unfair_recursive_lock_unlock = (p, c) => { const l = n(c, 0), mem = p.memory; const k = mem.readU32(l + 4); if (k) { mem.writeU32(l + 4, k - 1); return; } unfairUnlock(p, l, 'os_unfair_recursive_lock_unlock'); };

  lib.os_unfair_recursive_lock_trylock = (p, c) => { const l = n(c, 0), mem = p.memory, me = p.threadSelfPort(T(p).current.tid), o = mem.cas32(l, 0, me); if (owner(o) === me) { mem.writeU32(l + 4, mem.readU32(l + 4) + 1); return 1; } if (o) return 0; mem.writeU32(l + 4, 0); return 1; };   // the owner word holds the thread's port, as the lock and the Wasm path write it; taken by compare-and-exchange (parallel guest Workers)
  lib.os_unfair_recursive_lock_tryunlock4objc = (p, c) => { const l = n(c, 0), mem = p.memory; if (owner(mem.load32(l)) !== p.threadSelfPort(T(p).current.tid)) return 0; const k = mem.readU32(l + 4); if (k) mem.writeU32(l + 4, k - 1); else unfairUnlock(p, l, 'os_unfair_recursive_lock_tryunlock4objc'); return 1; };
  lib.os_unfair_recursive_lock_unlock_forked_child = (p, c) => { p.memory.writeU32(n(c, 0), 0); p.memory.writeU32(n(c, 0) + 4, 0); };
  lib.os_unfair_recursive_lock_owned = (p, c) => owner(p.memory.load32(n(c, 0))) === p.threadSelfPort(T(p).current.tid) ? 1 : 0;   // the owner word holds the thread's port
  lib.pthread_is_threaded_np = p => p.threads.threads.size > 1 ? 1 : 0;
  // ---- once: pthread_once (+8: 0 none, 1 running, 2 done) and dispatch_once (the predicate becomes ~0 when done)
  // The block runs as a TOP-LEVEL guest call of the thread (macho adaptation), as dispatch's work items do (libsystem/dispatch.js startItem): the argument registers
  // and X30 are set to a continuation (a lab function) and the thread jumps to the block; its return lands in the continuation, which marks the once done and returns
  // to the caller of dispatch_once. A wait inside the block (a Swift global's lazy initializer that calls dispatch_sync, a semaphore, a mutex) is then at the top
  // of the thread's own run and can return to the embedder (launchSliced) instead of being driven synchronously inside a call the lab made, which kept a browser
  // Worker from its message loop for as long as the work it waited for took (tests/heartbeat.test.mjs, NestedKdfProbe). `result`: the caller's return value.
  const onceContinue = (p, c) => {
    const t = T(p).current, tops = t.onceTops ?? [], sp = Number(c.sp);
    let top = tops.pop(); while (top && top.sp !== sp && tops.length) top = tops.pop();   // an entry whose block left by longjmp or an exception never reached here: dropped (its once stays running, as on a device)
    if (!top) throw new APKError(`a once block returned into the lab's once continuation with no once running on this thread (sp 0x${sp.toString(16)})`, { kind: 'libsystem-once' });
    top.finish(); c.jumpTo = top.ret; return top.result;
  };
  const once = (p, c, fn, args, state, setState, what, result = undefined) => {
    const t = T(p).current;
    for (;;) {
      const s = state();
      if (s === 'done') return result;
      if (s === 'running') {
        if (t.onceRunning?.has(what.key)) throw new APKError(`${what.text()}: the once block calls itself recursively (deadlock on a device)`, { kind: 'process-abort' });
        const got = T(p).wait(c, () => state() === 'done', { what: what.text }); if (got === BLOCKED) return BLOCKED; return result;
      }
      setState('running'); (t.onceRunning ??= new Set()).add(what.key); (t.onceStack ??= []).push(what.text);   // onceStack: a fault report says it ran inside the block (macho/provenance.js)
      const finish = () => { t.onceRunning.delete(what.key); const i = t.onceStack.lastIndexOf(what.text); if (i >= 0) t.onceStack.splice(i, 1); setState('done'); T(p).wake(); };
      (t.onceTops ??= []).push({ ret: Number(c.x[30]), sp: Number(c.sp), finish, result });
      args.forEach((v, i) => { c.x[i] = BigInt.asUintN(64, BigInt(v)); });
      c.x[30] = BigInt(p.hostEntry('once:continue', onceContinue)); c.jumpTo = fn; return undefined;
    }
  };
  lib.pthread_once = (p, c) => { const o = n(c, 0), fn = n(c, 1), mem = p.memory; return once(p, c, fn, [], () => ['none', 'running', 'done'][mem.readU32(o + 8)] ?? 'none', s => mem.store32(o + 8, { none: 0, running: 1, done: 2 }[s]), { key: o, text: () => `pthread_once at ${p.describe(o)}` }, 0); };
  // the 'done' state is a release store (memory.store64 / store32: atomic on a memory shared with parallel guest Workers), as libdispatch's: a thread on another
  // Worker that reads the predicate done (the inline fast path of dispatch_once) also sees what the once block wrote
  const dispatchOnce = (p, c, pred, fn, args) => { const mem = p.memory; return once(p, c, fn, args, () => { const v = mem.read64(pred); return v === 0xffffffffffffffffn ? 'done' : v === 0n ? 'none' : 'running'; }, s => mem.store64(pred, s === 'done' ? 0xffffffffffffffffn : s === 'running' ? 1n : 0n), { key: pred, text: () => `dispatch_once at ${p.describe(pred)}` }); };
  lib.dispatch_once = (p, c) => { const pred = n(c, 0), block = n(c, 1); return dispatchOnce(p, c, pred, p.memory.readPtr(block + 16), [block]); };
  lib.dispatch_once_f = (p, c) => { const pred = n(c, 0), context = n(c, 1), fn = n(c, 2); return dispatchOnce(p, c, pred, fn, [context]); };
  lib._dispatch_once = lib.dispatch_once; lib._dispatch_once_f = lib.dispatch_once_f;
}
