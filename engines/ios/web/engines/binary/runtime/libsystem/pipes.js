// Pipes and descriptor readiness of the lab's libSystem: pipe(), read/write/close on pipe ends, select() and poll() with their timeouts. A pipe is an in-memory
// byte queue shared by its two descriptors; a read of an empty pipe whose write end is open waits (as on a device), a read with the write end closed returns 0,
// a write with the read end closed fails with EPIPE (the lab raises no SIGPIPE: it is reported by name if a program relies on it). select and poll wait until a
// descriptor is ready or their timeout passes, as timed waits of the thread (engine/threads.js), so a timeout alone on its thread lasts its full time.
// Descriptors other than pipes are always ready: files and stdin read without blocking, stdout/stderr write without blocking.
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';

const POLL = { IN: 0x1, PRI: 0x2, OUT: 0x4, RDNORM: 0x40, WRNORM: 0x4, RDBAND: 0x80, WRBAND: 0x100, ERR: 0x8, HUP: 0x10, NVAL: 0x20 };

export function addPipes(lib, data, ctx) {
  const fds = ctx.fds;
  const pipeOf = d => d?.kind === 'pipe' ? d.pipe : null;
  const openEnds = (pipe, end) => { let k = 0; for (const d of fds.values()) if (d.kind === 'pipe' && d.pipe === pipe && d.end === end) k++; return k; };
  // a socket's readiness is libsystem/sockets.js's (ctx.socketReady)
  const readable = d => { if (d?.kind === 'socket') return ctx.socketReady.readable(d.sock); const pipe = pipeOf(d); return !pipe || pipe.bytes.length > 0 || openEnds(pipe, 'w') === 0; };
  const hangup = d => { if (d?.kind === 'socket') return ctx.socketReady.hangup(d.sock); const pipe = pipeOf(d); return !!pipe && (d.end === 'r' ? openEnds(pipe, 'w') === 0 : openEnds(pipe, 'r') === 0); };
  const writable = d => d?.kind === 'socket' ? ctx.socketReady.writable(d.sock) : !(d?.kind === 'pipe' && d.end === 'r') && !hangup(d);
  // readiness for the lab's other waiters (dispatch read/write sources and I/O): an unknown descriptor is never ready
  ctx.fdReady = {
    isPipe: fd => !!pipeOf(fds.get(fd)),
    readable: fd => { const d = fds.get(fd); return !!d && !(d.kind === 'pipe' && d.end === 'w') && readable(d); },
    writable: fd => { const d = fds.get(fd); return !!d && writable(d); },
    available: fd => { const d = fds.get(fd); if (!d) return 0; const pipe = pipeOf(d); if (pipe) return pipe.bytes.length; return d.data ? Math.max(0, d.data.length - (d.pos ?? 0)) : 0; },   // bytes a read would return now
    buffered: fd => pipeOf(fds.get(fd))?.bytes.length ?? 0,
  };

  lib.pipe = (p, c) => {
    const pipe = { bytes: new Uint8Array(0) }, at = n(c, 0);
    const r = ctx.nextFd(); fds.set(r, { kind: 'pipe', pipe, end: 'r' }); const w = ctx.nextFd(); fds.set(w, { kind: 'pipe', pipe, end: 'w' });
    p.memory.writeU32(at, r); p.memory.writeU32(at + 4, w); return 0;
  };
  const read = lib.read, write = lib.write;
  lib.read = (p, c) => {
    const d = fds.get(s32(c, 0)), pipe = pipeOf(d); if (!pipe) return read(p, c);
    if (d.end !== 'r') return setErrno(p, E.BADF);
    if (!d.nonblock) { const got = p.threads.wait(c, () => readable(d), { what: () => `a read of an empty pipe (descriptor ${s32(c, 0)}) whose write end is open` }); if (got === BLOCKED) return BLOCKED; }
    else if (!readable(d)) return setErrno(p, E.AGAIN);
    const len = Math.min(n(c, 2), pipe.bytes.length), out = pipe.bytes.subarray(0, len);
    if (len) p.memory.copyIn(n(c, 1), out); pipe.bytes = pipe.bytes.slice(len); return len;
  };
  lib.write = (p, c) => {
    const d = fds.get(s32(c, 0)), pipe = pipeOf(d); if (!pipe) return write(p, c);
    if (d.end !== 'w') return setErrno(p, E.BADF);
    if (openEnds(pipe, 'r') === 0) { ctx.sigpipe?.(p, 'a write on a pipe with no reader'); return setErrno(p, E.PIPE); }
    const len = n(c, 2), add = len ? p.memory.bytes(n(c, 1), len) : new Uint8Array(0), out = new Uint8Array(pipe.bytes.length + len);
    out.set(pipe.bytes); out.set(add, pipe.bytes.length); pipe.bytes = out; p.threads.wake?.(); return len;
  };
  const close = lib.close;
  lib.close = (p, c) => { const d = fds.get(s32(c, 0)), r = close(p, c); if (pipeOf(d)) p.threads.wake?.(); return r; };

  // one timed wait shared by select and poll: `check()` returns the count of ready descriptors (0: none yet); a retried call keeps the deadline of its first entry
  // a wait that includes a socket whose answer the embedder's transport carries (libsystem/sockets.js) is the embedder's: an event from outside the guest ends it
  const external = list => list.some(fd => { const d = fds.get(fd); return d?.kind === 'socket' && ctx.socketReady.external(d.sock); });
  const timedReady = (p, c, ms, check, what, waitsOn = []) => {
    const t = p.threads.current, deadline = ms === null ? Infinity : (t.readyDeadline ??= p.now() + ms), done = () => check(false) > 0 || p.now() >= deadline;
    const got = external(waitsOn) ? p.waitForEmbedder(c, done, { what: what(), deadline }) : p.threads.wait(c, done, { what, deadline, wakeAt: () => deadline });
    if (got === BLOCKED) return BLOCKED; t.readyDeadline = undefined; return check(true);
  };

  // select(nfds, readfds, writefds, errorfds, timeout): fd_set is an array of 32-bit words (bit fd % 32 of word fd / 32); struct timeval is { tv_sec (64), tv_usec (32) }
  lib.select = lib['select$1050'] = lib['select$DARWIN_EXTSN'] = (p, c) => {
    const nfds = s32(c, 0), sets = [n(c, 1), n(c, 2), n(c, 3)], tv = n(c, 4), mem = p.memory;
    if (nfds < 0 || nfds > 1024) return setErrno(p, E.INVAL);
    const words = Math.ceil(nfds / 32), asked = sets.map(s => { const out = []; if (!s) return out; for (let fd = 0; fd < nfds; fd++) if (mem.readU32(s + 4 * (fd >> 5)) >>> (fd & 31) & 1) out.push(fd); return out; });
    for (const list of asked) for (const fd of list) if (!fds.has(fd)) return setErrno(p, E.BADF);
    let ms = null; if (tv) { const sec = Number(BigInt.asIntN(64, mem.read64(tv))), usec = mem.readU32(tv + 8) | 0; if (sec < 0 || usec < 0 || usec >= 1e6) return setErrno(p, E.INVAL); ms = sec * 1000 + usec / 1000; }
    const ready = [fd => readable(fds.get(fd)), fd => { const d = fds.get(fd); return d?.kind === 'socket' ? ctx.socketReady.selectWritable(d.sock) : writable(d); }, () => false];
    const check = write => {
      let count = 0; const hits = asked.map((list, i) => list.filter(fd => ready[i](fd)));
      for (const h of hits) count += h.length;
      if (write) sets.forEach((s, i) => { if (!s) return; for (let w = 0; w < words; w++) mem.writeU32(s + 4 * w, 0); for (const fd of hits[i]) mem.writeU32(s + 4 * (fd >> 5), mem.readU32(s + 4 * (fd >> 5)) | 1 << (fd & 31)); });
      return count;
    };
    return timedReady(p, c, ms, check, () => `select on ${nfds} descriptors`, asked.flat());
  };

  // the FD_SET / FD_ISSET bounds check of <sys/_types/_fd_def.h>: 1 when the descriptor fits an fd_set of FD_SETSIZE (1024) bits, or select is unlimited
  lib.__darwin_check_fd_set_overflow = (p, c) => (s32(c, 0) >= 0 && s32(c, 0) < 1024) || s32(c, 2) !== 0 ? 1 : 0;

  // poll(fds, nfds, timeout ms; negative waits forever): struct pollfd { int fd; short events; short revents; }
  lib.poll = (p, c) => {
    const at = n(c, 0), count = u32(c, 1), timeout = s32(c, 2), mem = p.memory;
    const check = write => {
      let k = 0;
      for (let i = 0; i < count; i++) {
        const e = at + 8 * i, fd = mem.readU32(e) | 0, events = mem.readU32(e + 4) & 0xffff, d = fds.get(fd);
        let rev = 0;
        if (fd >= 0) {
          if (!d) rev = POLL.NVAL;
          else {
            if (events & (POLL.IN | POLL.RDNORM) && readable(d) && !(d.kind === 'pipe' && d.end === 'w')) rev |= events & (POLL.IN | POLL.RDNORM);
            if (events & (POLL.OUT | POLL.WRNORM) && writable(d)) rev |= events & (POLL.OUT | POLL.WRNORM);
            if (hangup(d)) rev |= POLL.HUP;
          }
        }
        if (write) mem.setInt16(e + 6, rev); if (rev) k++;
      }
      return k;
    };
    const polled = []; for (let i = 0; i < count; i++) polled.push(mem.readU32(at + 8 * i) | 0);
    return timedReady(p, c, timeout < 0 ? null : timeout, check, () => `poll on ${count} descriptors`, polled);
  };
}
