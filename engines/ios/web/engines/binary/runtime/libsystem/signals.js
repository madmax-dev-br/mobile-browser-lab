// Signals the process sends itself, delivered as Darwin delivers them (measured on macOS: tests/src/signals.c): dispositions (signal, sigaction), each
// thread's mask (sigprocmask, pthread_sigmask and the BSD forms), raise / pthread_kill (to a thread) and kill of the own pid (to the process), pending signals
// per thread and per process, sigpending, sigsuspend, pause, sigwait, sigaltstack, and SIGPIPE from a write on a broken pipe or connection.
//  - a signal to the running thread runs its handler before the call returns; to another thread, at the start of that thread's next slice (or inside the wait
//    it is in); blocked, it stays pending (once per signal) until the thread unblocks it. A process-directed signal goes to the calling thread unless it blocks
//    it, else to a thread that does not, else stays pending for the process. A thread starts with its creator's mask.
//  - the handler gets (signo, siginfo_t *, ucontext_t *) on the thread's stack (below a 128-byte red zone) or on its alternate stack (SA_ONSTACK). The
//    ucontext's mcontext (816 bytes: exception state, x0-x28, fp, lr, sp, pc, cpsr, q0-q31, fpsr, fpcr) holds the interrupted context; when the handler
//    returns the thread resumes from it (sigreturn) with the mask it had, so a handler that changes the mcontext changes where the thread resumes.
//  - while it runs, its signal is blocked (unless SA_NODEFER) with its sa_mask; SA_RESETHAND puts SIG_DFL back as it is taken.
//  - SIG_IGN drops a signal; SIG_DFL ignores SIGURG, SIGCONT, SIGCHLD, SIGIO, SIGWINCH and SIGINFO, and ends the process for the others (named).
//  - a call that waits when a handler runs on its thread is resumed after it, as with SA_RESTART (named in the report when the action lacks SA_RESTART).
// Darwin's layouts: sigset_t is 32 bits (bit n-1 is signal n); struct sigaction { handler @0; sa_mask @8 (u32); sa_flags @12 }; siginfo_t 104 bytes
// { si_signo @0, si_errno @4, si_code @8, si_pid @12, si_uid @16, si_status @20, si_addr @24, si_value @32 }; si_code is 0 for raise, pthread_kill and kill.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { tolerate } from './tolerant.js';
import { n, s32, u32 } from './libc.js';

const SIG_DFL = 0, SIG_IGN = 1, SA_ONSTACK = 1, SA_RESTART = 2, SA_RESETHAND = 4, SA_NODEFER = 0x10, SA_SIGINFO = 0x40, SS_ONSTACK = 1, SS_DISABLE = 4, MINSIGSTKSZ = 32768;
const EINVAL = 22, ESRCH = 3, EINTR = 4, EPERM = 1, ENOMEM = 12, SIGKILL = 9, SIGSTOP = 17, SIGPIPE = 13;
const DEFAULT_IGNORED = new Set([16, 19, 20, 23, 28, 29]);   // SIGURG, SIGCONT, SIGCHLD, SIGIO, SIGWINCH, SIGINFO
const NAMES = ['', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGEMT', 'SIGFPE', 'SIGKILL', 'SIGBUS', 'SIGSEGV', 'SIGSYS', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGURG', 'SIGSTOP', 'SIGTSTP', 'SIGCONT', 'SIGCHLD', 'SIGTTIN', 'SIGTTOU', 'SIGIO', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGINFO', 'SIGUSR1', 'SIGUSR2'];
const bit = sig => (1 << (sig - 1)) >>> 0;
const UNBLOCKABLE = bit(SIGKILL) | bit(SIGSTOP);
const valid = sig => Number.isInteger(sig) && sig >= 1 && sig <= 31;
// the frame below the stack pointer: siginfo (104), ucontext (56), mcontext (816), 16-byte aligned
const SI = 0, UC = 112, MC = 176, FRAME = MC + 816, MC_SS = MC + 16, MC_NS = MC + 288, RED_ZONE = 128;

export function addSignals(lib, data, ctx, process) {
  const actions = new Map(), pending = [];   // the process's pending signals: [{ sig }]
  const actionOf = sig => actions.get(sig) ?? { handler: SIG_DFL, mask: 0, flags: 0 };
  const self = p => p.threads?.current ?? (ctx.mainThreadState ??= {});
  const maskOf = t => (typeof t.sigmask === 'number' ? t.sigmask : (t.sigmask = Number(t.sigmask ?? 0) >>> 0));
  const setErrno = (p, e) => { p.memory.writeU32(p.errnoAddress, e); return -1; };
  const ownPending = t => (t.sigpending ??= 0);
  // ---- delivery
  const run = (p, t, sig) => {
    const a = actionOf(sig);
    if (a.handler === SIG_IGN) return;
    if (a.handler === SIG_DFL) {
      if (DEFAULT_IGNORED.has(sig)) return;
      throw new APKError(`${NAMES[sig]} (signal ${sig}) delivered with its default action: the process ends with that signal, as on a device`, { kind: 'process-signal', signal: sig });
    }
    const cpu = p.activeCpu, mem = p.memory, saved = maskOf(t), alt = t.altstack;
    const onAlt = !!(a.flags & SA_ONSTACK) && alt && !(alt.flags & SS_DISABLE) && !t.onAltStack;
    const top = onAlt ? alt.sp + alt.size : Number(cpu.sp) - RED_ZONE, at = Math.floor((top - FRAME) / 16) * 16;
    mem.fill(at, 0, FRAME);
    mem.writeU32(at + SI, sig); mem.writeU32(at + SI + 8, 0); mem.writeU32(at + SI + 12, p.pid); mem.writeU32(at + SI + 16, ctx.device?.uid ?? 501);
    mem.writeU32(at + UC, onAlt || t.onAltStack ? 1 : 0); mem.writeU32(at + UC + 4, saved);
    if (alt) { mem.writePtr(at + UC + 8, alt.sp); mem.write64(at + UC + 16, BigInt(alt.size)); mem.writeU32(at + UC + 24, alt.flags | (t.onAltStack ? SS_ONSTACK : 0)); }
    mem.write64(at + UC + 40, 816n); mem.writePtr(at + UC + 48, at + MC);
    for (let i = 0; i < 31; i++) mem.write64(at + MC_SS + 8 * i, cpu.x[i]);   // x0-x28, fp (x29), lr (x30)
    mem.write64(at + MC_SS + 248, BigInt(cpu.sp)); mem.write64(at + MC_SS + 256, BigInt(cpu.pc)); mem.writeU32(at + MC_SS + 264, (cpu.nzcv() << 28) >>> 0);
    mem.copyIn(at + MC_NS, cpu.vbuf); mem.writeU32(at + MC_NS + 512, Number(cpu.fpsr) >>> 0); mem.writeU32(at + MC_NS + 516, Number(cpu.fpcr) >>> 0);
    const kept = { tpidr: cpu.tpidr, fpUnknown: cpu.fpUnknown };
    t.sigmask = ((saved | a.mask | (a.flags & SA_NODEFER ? 0 : bit(sig))) & ~UNBLOCKABLE) >>> 0;
    if (a.flags & SA_RESETHAND) actions.set(sig, { handler: SIG_DFL, mask: 0, flags: 0 });
    t.handlerRuns = (t.handlerRuns ?? 0) + 1;   // sigsuspend and pause return EINTR once one ran
    const wasAlt = t.onAltStack; if (onAlt) t.onAltStack = true;
    cpu.sp = at;
    try { p.call(a.handler, [sig, at + SI, at + UC]); }
    finally {   // sigreturn: the context and the mask from the frame
      t.onAltStack = wasAlt;
      for (let i = 0; i < 31; i++) cpu.x[i] = mem.read64(at + MC_SS + 8 * i);
      cpu.sp = Number(mem.read64(at + MC_SS + 248)); cpu.pc = Number(mem.read64(at + MC_SS + 256)); cpu.setNzcv(mem.readU32(at + MC_SS + 264) >>> 28);
      cpu.vbuf.set(mem.bytes(at + MC_NS, 512)); cpu.fpsr = BigInt(mem.readU32(at + MC_NS + 512)); cpu.fpcr = BigInt(mem.readU32(at + MC_NS + 516)); cpu.tpidr = kept.tpidr; cpu.fpUnknown = kept.fpUnknown; cpu.exclusive = null;
      t.sigmask = (mem.readU32(at + UC + 4) & ~UNBLOCKABLE) >>> 0;
    }
  };
  // a thread's own pending signals and the process's, those it does not block, lowest number first (as the kernel picks them)
  const deliverPending = (p, t) => {
    for (;;) {
      const free = ~maskOf(t), own = ownPending(t) & free; let sig = 0;
      if (own) { sig = 31 - Math.clz32(own & -own) + 1; t.sigpending = (t.sigpending & ~bit(sig)) >>> 0; }
      else { const i = pending.findIndex(e => free & bit(e.sig)); if (i < 0) return; sig = pending.splice(i, 1)[0].sig; }
      if (t.waitingWhenSignalled && t.pauseFrom === undefined && !(actionOf(sig).flags & SA_RESTART) && actionOf(sig).handler > SIG_IGN) tolerate(p, 'signal restart');
      run(p, t, sig);
    }
  };
  const deliverable = (p, t) => !!((ownPending(t) | pending.reduce((m, e) => m | bit(e.sig), 0)) & ~maskOf(t));
  process.signals = { deliver: (p, t) => { if (t === p.threads.current && deliverable(p, t)) deliverPending(p, t); }, deliverable };
  const toThread = (p, t, sig) => {
    if (maskOf(t) & bit(sig) || t !== p.threads.current) { t.sigpending = (ownPending(t) | bit(sig)) >>> 0; if (t !== p.threads.current) { t.waitingWhenSignalled = t.state === 'waiting'; p.threads.wake(); } return; }
    run(p, t, sig);
  };
  const toProcess = (p, sig) => {
    const cur = p.threads.current;
    if (!(maskOf(cur) & bit(sig))) return run(p, cur, sig);
    for (const t of p.threads.threads.values()) if (t !== cur && t.state !== 'done' && !(maskOf(t) & bit(sig))) return toThread(p, t, sig);
    if (!pending.some(e => e.sig === sig)) pending.push({ sig });
  };
  ctx.signalProcess = toProcess; ctx.signalThread = toThread;
  // ---- dispositions
  lib.signal = lib.bsd_signal = (p, c) => { const sig = s32(c, 0), h = n(c, 1); if (!valid(sig) || sig === SIGKILL || sig === SIGSTOP) { setErrno(p, EINVAL); return -1; } const old = actionOf(sig).handler; actions.set(sig, { handler: h, mask: 0, flags: SA_RESTART }); return old; };   // BSD semantics: the handler stays, calls restart
  lib.sigaction = (p, c) => {
    const sig = s32(c, 0), act = n(c, 1), old = n(c, 2), mem = p.memory; if (!valid(sig)) return setErrno(p, EINVAL);
    if (act && (sig === SIGKILL || sig === SIGSTOP)) return setErrno(p, EINVAL);
    if (old) { const a = actionOf(sig); mem.writePtr(old, a.handler); mem.writeU32(old + 8, a.mask); mem.writeU32(old + 12, a.flags); }
    if (act) actions.set(sig, { handler: mem.readPtr(act), mask: (mem.readU32(act + 8) & ~UNBLOCKABLE) >>> 0, flags: mem.readU32(act + 12) });
    return 0;
  };
  lib.sigignore = (p, c) => { const sig = s32(c, 0); if (!valid(sig) || sig === SIGKILL || sig === SIGSTOP) return setErrno(p, EINVAL); actions.set(sig, { handler: SIG_IGN, mask: 0, flags: 0 }); return 0; };
  lib.siginterrupt = (p, c) => { const sig = s32(c, 0); if (!valid(sig)) return setErrno(p, EINVAL); const a = actionOf(sig); actions.set(sig, { ...a, flags: s32(c, 1) ? a.flags & ~SA_RESTART : a.flags | SA_RESTART }); return 0; };
  // ---- masks
  const setMask = (p, how, set, old) => {
    const t = self(p), cur = maskOf(t); if (old) p.memory.writeU32(old, cur);
    if (set) { const bits = p.memory.readU32(set); if (how !== 1 && how !== 2 && how !== 3) return EINVAL; t.sigmask = ((how === 1 ? cur | bits : how === 2 ? cur & ~bits : bits) & ~UNBLOCKABLE) >>> 0; }   // SIG_BLOCK 1, SIG_UNBLOCK 2, SIG_SETMASK 3
    if (p.threads?.current === t && deliverable(p, t)) deliverPending(p, t);
    return 0;
  };
  lib.pthread_sigmask = (p, c) => setMask(p, s32(c, 0), n(c, 1), n(c, 2));   // returns the error number
  lib.sigprocmask = (p, c) => { const r = setMask(p, s32(c, 0), n(c, 1), n(c, 2)); return r ? setErrno(p, r) : 0; };
  const bsdMask = (p, f) => { const t = self(p), old = maskOf(t); t.sigmask = (f(old) & ~UNBLOCKABLE) >>> 0; if (deliverable(p, t)) deliverPending(p, t); return old; };
  lib.sigblock = (p, c) => bsdMask(p, m => m | u32(c, 0));
  lib.sigsetmask = (p, c) => bsdMask(p, () => u32(c, 0));
  lib.sighold = (p, c) => { const sig = s32(c, 0); if (!valid(sig)) return setErrno(p, EINVAL); bsdMask(p, m => m | bit(sig)); return 0; };
  lib.sigrelse = (p, c) => { const sig = s32(c, 0); if (!valid(sig)) return setErrno(p, EINVAL); bsdMask(p, m => m & ~bit(sig)); return 0; };
  lib.sigpending = (p, c) => { p.memory.writeU32(n(c, 0), (ownPending(self(p)) | pending.reduce((m, e) => m | bit(e.sig), 0)) >>> 0); return 0; };
  // ---- sending
  lib.raise = (p, c) => { const sig = s32(c, 0); if (!valid(sig)) return setErrno(p, EINVAL); toThread(p, self(p), sig); return 0; };
  lib.pthread_kill = (p, c) => { const t = p.threads.byPthread(c.x[0]), sig = s32(c, 1); if (!t || t.state === 'done') return ESRCH; if (sig !== 0 && !valid(sig)) return EINVAL; if (sig) toThread(p, t, sig); return 0; };
  ctx.killSelf = (p, sig) => { if (sig) toProcess(p, sig); return 0; };   // kill(getpid() or 0, sig): libsystem/posix-more.js
  // ---- waiting for a signal
  const suspendUntilHandler = (p, c, mask, what) => {
    const t = self(p);
    if (t.pauseFrom === undefined) { t.pauseFrom = t.handlerRuns ?? 0; if (mask !== null) { t.pauseMask = maskOf(t); t.sigmask = (mask & ~UNBLOCKABLE) >>> 0; } if (deliverable(p, t)) deliverPending(p, t); }
    const got = p.threads.wait(c, () => (t.handlerRuns ?? 0) > t.pauseFrom, { what, external: true }); if (got === BLOCKED) return BLOCKED;
    t.pauseFrom = undefined; if (t.pauseMask !== undefined) { t.sigmask = t.pauseMask; t.pauseMask = undefined; }
    return setErrno(p, EINTR);
  };
  lib.sigsuspend = (p, c) => suspendUntilHandler(p, c, p.memory.readU32(n(c, 0)), 'sigsuspend (a signal handler to run)');
  lib.pause = (p, c) => suspendUntilHandler(p, c, null, 'pause (a signal handler to run)');
  lib.sigpause = (p, c) => { const sig = s32(c, 0); if (!valid(sig)) return setErrno(p, EINVAL); return suspendUntilHandler(p, c, maskOf(self(p)) & ~bit(sig), 'sigpause (a signal handler to run)'); };
  lib.sigwait = (p, c) => {   // takes a pending signal of the set (normally blocked) without running its handler; returns the error number
    const set = p.memory.readU32(n(c, 0)), t = self(p);
    const take = () => { const own = ownPending(t) & set; if (own) { const sig = 31 - Math.clz32(own & -own) + 1; t.sigpending = (t.sigpending & ~bit(sig)) >>> 0; return sig; } const i = pending.findIndex(e => set & bit(e.sig)); return i < 0 ? 0 : pending.splice(i, 1)[0].sig; };
    const has = () => !!(ownPending(t) & set) || pending.some(e => set & bit(e.sig));
    const got = p.threads.wait(c, has, { what: 'sigwait (a signal of its set)', external: true }); if (got === BLOCKED) return BLOCKED;
    const sig = take(); if (n(c, 1)) p.memory.writeU32(n(c, 1), sig); return 0;
  };
  // ---- the alternate stack (per thread)
  lib.sigaltstack = (p, c) => {
    const t = self(p), ss = n(c, 0), oss = n(c, 1), mem = p.memory;
    if (oss) { const a = t.altstack; mem.fill(oss, 0, 24); if (a) { mem.writePtr(oss, a.sp); mem.write64(oss + 8, BigInt(a.size)); } mem.writeU32(oss + 16, t.onAltStack ? SS_ONSTACK : a && !(a.flags & SS_DISABLE) ? 0 : SS_DISABLE); }
    if (ss) {
      if (t.onAltStack) return setErrno(p, EPERM);
      const flags = mem.readU32(ss + 16); if (flags & ~SS_DISABLE) return setErrno(p, EINVAL);
      if (flags & SS_DISABLE) { t.altstack = t.altstack ? { ...t.altstack, flags: SS_DISABLE } : null; return 0; }
      const size = Number(mem.read64(ss + 8)); if (size < MINSIGSTKSZ) return setErrno(p, ENOMEM);
      t.altstack = { sp: mem.readPtr(ss), size, flags: 0 };
    }
    return 0;
  };
  // ---- SIGPIPE: a write on a broken pipe or connection sends it to the writing thread; ignored, blocked (pending) or handled, the write then fails with EPIPE
  ctx.sigpipe = (p, what) => {
    const a = actionOf(SIGPIPE), t = self(p);
    if (a.handler === SIG_DFL && !(maskOf(t) & bit(SIGPIPE))) throw new APKError(`SIGPIPE: ${what} from ${p.describe(Number(p.activeCpu?.x?.[30] ?? 0n) - 4)}; the process ends with that signal (its default action), as on a device`, { kind: 'process-signal', signal: SIGPIPE });
    toThread(p, t, SIGPIPE);
  };
  return lib;
}
