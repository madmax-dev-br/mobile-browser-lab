// BSD kqueue / kevent / kevent64 / kevent_qos of the lab's libSystem (<sys/event.h>).
// Real kernel-event-queue descriptors registered in ctx.fds, supporting EVFILT_READ and EVFILT_WRITE
// over pipes, sockets and files, EVFILT_TIMER (ms/s/us/ns/machtime, repeating and EV_ONESHOT),
// and EVFILT_USER (NOTE_TRIGGER, NOTE_FFAND/OR/COPY, EV_CLEAR, EV_DISPATCH, EV_ONESHOT),
// plus EV_RECEIPT, EV_ERROR, and cross-thread / timer / embedder-socket blocking waits.
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';

export const EVFILT = {
  READ: -1,
  WRITE: -2,
  VNODE: -4,
  PROC: -5,
  SIGNAL: -6,
  TIMER: -7,
  MACHPORT: -8,
  FS: -9,
  USER: -10,
  EXCEPT: -15,
};

export const EV = {
  ADD: 0x0001,
  DELETE: 0x0002,
  ENABLE: 0x0004,
  DISABLE: 0x0008,
  ONESHOT: 0x0010,
  CLEAR: 0x0020,
  RECEIPT: 0x0040,
  DISPATCH: 0x0080,
  UDATA_SPECIFIC: 0x0100,
  ERROR: 0x4000,
  EOF: 0x8000,
};

export const NOTE = {
  SECONDS: 0x00000001,
  USECONDS: 0x00000002,
  NSECONDS: 0x00000004,
  ABSOLUTE: 0x00000008,
  MACHTIME: 0x00000100,
  FFNOP: 0x00000000,
  FFAND: 0x40000000,
  FFOR: 0x80000000,
  FFCOPY: 0xc0000000,
  FFCTRLMASK: 0xc0000000,
  FFLAGSMASK: 0x00ffffff,
  TRIGGER: 0x01000000,
};

export const KEVENT_FLAG_IMMEDIATE = 0x000001;

// Darwin arm64 struct readers/writers:
//   kevent      (32 B): ident@0(u64), filter@8(i16), flags@10(u16), fflags@12(u32), data@16(i64), udata@24(u64)
//   kevent64_s  (48 B): same + ext[0]@32(u64), ext[1]@40(u64)
//   kevent_qos_s(64 B): ident@0(u64), filter@8(i16), flags@10(u16), qos@12(u32), udata@16(u64), fflags@24(u32), xflags@28(u32), data@32(i64), ext[0..2]@40..56(u64)
function readChange(mem, ptr, kind) {
  const ident = mem.read64(ptr);
  const fw = mem.readU32(ptr + 8);
  const filter = (fw << 16) >> 16;
  const flags = (fw >>> 16) & 0xffff;
  if (kind === 'qos') {
    const qos = mem.readU32(ptr + 12);
    const udata = mem.read64(ptr + 16);
    const fflags = mem.readU32(ptr + 24);
    const xflags = mem.readU32(ptr + 28);
    const data = BigInt.asIntN(64, mem.read64(ptr + 32));
    const ext0 = mem.read64(ptr + 40), ext1 = mem.read64(ptr + 48), ext2 = mem.read64(ptr + 56);
    return { ident, filter, flags, fflags, data, udata, qos, xflags, ext0, ext1, ext2 };
  }
  const fflags = mem.readU32(ptr + 12);
  const data = BigInt.asIntN(64, mem.read64(ptr + 16));
  const udata = mem.read64(ptr + 24);
  if (kind === '64') {
    const ext0 = mem.read64(ptr + 32), ext1 = mem.read64(ptr + 40);
    return { ident, filter, flags, fflags, data, udata, ext0, ext1 };
  }
  return { ident, filter, flags, fflags, data, udata };
}

function writeEvent(mem, ptr, kind, ev) {
  mem.write64(ptr, BigInt.asUintN(64, ev.ident));
  mem.writeU32(ptr + 8, ((ev.filter & 0xffff) | ((ev.flags & 0xffff) << 16)) >>> 0);
  if (kind === 'qos') {
    mem.writeU32(ptr + 12, (ev.qos ?? 0) >>> 0);
    mem.write64(ptr + 16, BigInt.asUintN(64, ev.udata ?? 0n));
    mem.writeU32(ptr + 24, (ev.fflags ?? 0) >>> 0);
    mem.writeU32(ptr + 28, (ev.xflags ?? 0) >>> 0);
    mem.write64(ptr + 32, BigInt.asUintN(64, BigInt(ev.data ?? 0n)));
    mem.write64(ptr + 40, BigInt.asUintN(64, ev.ext0 ?? 0n));
    mem.write64(ptr + 48, BigInt.asUintN(64, ev.ext1 ?? 0n));
    mem.write64(ptr + 56, BigInt.asUintN(64, ev.ext2 ?? 0n));
    return;
  }
  mem.writeU32(ptr + 12, (ev.fflags ?? 0) >>> 0);
  mem.write64(ptr + 16, BigInt.asUintN(64, BigInt(ev.data ?? 0n)));
  mem.write64(ptr + 24, BigInt.asUintN(64, ev.udata ?? 0n));
  if (kind === '64') {
    mem.write64(ptr + 32, BigInt.asUintN(64, ev.ext0 ?? 0n));
    mem.write64(ptr + 40, BigInt.asUintN(64, ev.ext1 ?? 0n));
  }
}

const STRIDE = { 32: 32, 64: 48, qos: 64 };

export function addKqueue(lib, data, ctx) {
  const fds = ctx.fds;
  const openKqueues = new Set();

  const keyOf = (filter, ident, flags, udata) => (
    (flags & EV.UDATA_SPECIFIC) ? `${filter}:${ident}:${udata}` : `${filter}:${ident}`
  );

  const openPipeEnds = (pipe, end) => {
    let k = 0;
    for (const d of fds.values()) if (d.kind === 'pipe' && d.pipe === pipe && d.end === end) k++;
    return k;
  };

  const timerMs = (valBig, fflags) => {
    const val = Number(valBig);
    if (!Number.isFinite(val) || val <= 0) return 0;
    if (fflags & NOTE.SECONDS) return val * 1000;
    if (fflags & NOTE.USECONDS) return val / 1000;
    if (fflags & NOTE.NSECONDS) return val / 1e6;
    if (fflags & NOTE.MACHTIME) return (val / (ctx.device?.timebaseHz ?? 24000000)) * 1000;
    return val;   // default: milliseconds
  };

  /** Probes whether an individual registered knote is ready right now. Returns null or event payload. */
  const probeEntry = (p, entry, commit) => {
    if (!entry.enabled) return null;
    const { filter, ident } = entry;
    if (filter === EVFILT.READ) {
      const fd = Number(ident), d = fds.get(fd);
      if (!d) return null;
      let avail = 0, eof = false, ready = false;
      if (d.kind === 'pipe') {
        if (d.end !== 'r') return null;
        avail = d.pipe.bytes.length;
        eof = openPipeEnds(d.pipe, 'w') === 0;
        ready = avail > 0 || eof;
      } else if (d.kind === 'socket') {
        const s = d.sock;
        if (s.state === 'listening') {
          avail = s.backlog?.length ?? 0;
          ready = avail > 0;
        } else {
          avail = s.type === 2 ? (s.dgrams?.length ? s.dgrams[0].bytes.length : 0) : (s.rx?.length ?? 0);
          eof = ctx.socketReady.hangup(s);
          ready = ctx.socketReady.readable(s) || eof;
        }
      } else {
        avail = ctx.fdReady.available(fd);
        ready = avail > 0;
      }
      if (!ready) { entry.clearArmed = true; return null; }
      if ((entry.flags & EV.CLEAR) && entry.clearDelivered && entry.lastData === avail && entry.lastEof === eof && !entry.clearArmed) return null;
      if (commit) {
        entry.clearDelivered = true;
        entry.clearArmed = false;
        entry.lastData = avail;
        entry.lastEof = eof;
      }
      return {
        ident, filter,
        flags: (entry.flags & (EV.ONESHOT | EV.CLEAR | EV.DISPATCH)) | (eof ? EV.EOF : 0),
        fflags: 0,
        data: BigInt(avail),
        udata: entry.udata,
        qos: entry.qos, xflags: 0, ext0: entry.ext0, ext1: entry.ext1, ext2: entry.ext2,
      };
    }

    if (filter === EVFILT.WRITE) {
      const fd = Number(ident), d = fds.get(fd);
      if (!d) return null;
      let space = 0, eof = false, ready = false;
      if (d.kind === 'pipe') {
        if (d.end !== 'w') return null;
        eof = openPipeEnds(d.pipe, 'r') === 0;
        space = eof ? 0 : 16384;
        ready = true;
      } else if (d.kind === 'socket') {
        const s = d.sock;
        eof = !!(s.shutWr || s.peer?.closed);
        ready = ctx.socketReady.writable(s) || eof;
        space = eof ? 0 : 65536;
      } else {
        ready = ctx.fdReady.writable(fd);
        space = ready ? 65536 : 0;
      }
      if (!ready) { entry.clearArmed = true; return null; }
      if ((entry.flags & EV.CLEAR) && entry.clearDelivered && entry.lastEof === eof && !entry.clearArmed) return null;
      if (commit) {
        entry.clearDelivered = true;
        entry.clearArmed = false;
        entry.lastEof = eof;
      }
      return {
        ident, filter,
        flags: (entry.flags & (EV.ONESHOT | EV.CLEAR | EV.DISPATCH)) | (eof ? EV.EOF : 0),
        fflags: 0,
        data: BigInt(space),
        udata: entry.udata,
        qos: entry.qos, xflags: 0, ext0: entry.ext0, ext1: entry.ext1, ext2: entry.ext2,
      };
    }

    if (filter === EVFILT.TIMER) {
      const now = p.now();
      if (now < entry.nextFireMs) return null;
      const period = entry.intervalMs;
      const count = period > 0 ? Math.max(1, Math.floor((now - entry.nextFireMs) / period) + 1) : 1;
      if (commit) {
        if (period > 0) entry.nextFireMs += count * period;
        else entry.nextFireMs = Infinity;
      }
      return {
        ident, filter,
        flags: entry.flags & (EV.ONESHOT | EV.CLEAR | EV.DISPATCH),
        fflags: 0,
        data: BigInt(count),
        udata: entry.udata,
        qos: entry.qos, xflags: 0, ext0: entry.ext0, ext1: entry.ext1, ext2: entry.ext2,
      };
    }

    if (filter === EVFILT.USER) {
      if (!entry.triggered) return null;
      const outFflags = entry.userFflags & NOTE.FFLAGSMASK;
      if (commit) {
        if (entry.flags & (EV.CLEAR | EV.ONESHOT)) entry.triggered = false;
      }
      return {
        ident, filter,
        flags: entry.flags & (EV.ONESHOT | EV.CLEAR | EV.DISPATCH),
        fflags: outFflags,
        data: 0n,
        udata: entry.udata,
        qos: entry.qos, xflags: 0, ext0: entry.ext0, ext1: entry.ext1, ext2: entry.ext2,
      };
    }

    return null;
  };

  /** Applies changelist once and returns { receipts, fatalErrno }. */
  const applyChanges = (p, kq, chPtr, nchanges, nevents, kind) => {
    const mem = p.memory, stride = STRIDE[kind], receipts = [];
    for (let i = 0; i < nchanges; i++) {
      const ch = readChange(mem, chPtr + i * stride, kind);
      const { ident, filter, flags, fflags, data: chData, udata } = ch;
      const k = keyOf(filter, ident, flags, udata);
      let err = 0;

      const supported = filter === EVFILT.READ || filter === EVFILT.WRITE || filter === EVFILT.TIMER || filter === EVFILT.USER;
      if (!supported) {
        err = E.INVAL;
      } else if (flags & EV.DELETE) {
        if (!kq.entries.delete(k)) err = E.NOENT;
      } else {
        let entry = kq.entries.get(k);
        if (flags & EV.ADD) {
          if (filter === EVFILT.READ || filter === EVFILT.WRITE) {
            const fd = Number(ident);
            if (!Number.isSafeInteger(fd) || !fds.has(fd)) err = E.BADF;
          }
          if (!err) {
            const isTimer = filter === EVFILT.TIMER;
            const intervalMs = isTimer ? timerMs(chData, fflags) : 0;
            const now = p.now();
            const nextFireMs = isTimer
              ? ((fflags & NOTE.ABSOLUTE)
                ? ((fflags & NOTE.MACHTIME) ? intervalMs : (intervalMs - (p.clock?.epoch ?? Date.now()) + now))
                : now + intervalMs)
              : 0;
            entry = {
              key: k,
              ident,
              filter,
              flags: flags | (isTimer ? EV.CLEAR : 0),
              fflags,
              data: chData,
              udata,
              qos: ch.qos ?? 0,
              ext0: ch.ext0 ?? 0n,
              ext1: ch.ext1 ?? 0n,
              ext2: ch.ext2 ?? 0n,
              enabled: !(flags & EV.DISABLE),
              triggered: false,
              userFflags: entry?.userFflags ?? 0,
              intervalMs,
              nextFireMs,
              clearDelivered: false,
              clearArmed: true,
              lastData: -1,
              lastEof: false,
            };
            kq.entries.set(k, entry);
          }
        } else if (!entry) {
          err = E.NOENT;
        }

        if (!err && entry) {
          if (!(flags & EV.UDATA_SPECIFIC)) entry.udata = udata;
          if (flags & EV.ENABLE) entry.enabled = true;
          if (flags & EV.DISABLE) entry.enabled = false;
          if (flags & EV.ONESHOT) entry.flags |= EV.ONESHOT;
          if (flags & EV.CLEAR) entry.flags |= EV.CLEAR;
          if (flags & EV.DISPATCH) entry.flags |= EV.DISPATCH;
          if (filter === EVFILT.USER) {
            const ctrl = (fflags & NOTE.FFCTRLMASK) >>> 0;
            const inFlags = fflags & NOTE.FFLAGSMASK;
            if (ctrl === NOTE.FFAND) entry.userFflags = (entry.userFflags & inFlags) & NOTE.FFLAGSMASK;
            else if (ctrl === NOTE.FFOR) entry.userFflags = (entry.userFflags | inFlags) & NOTE.FFLAGSMASK;
            else if (ctrl === NOTE.FFCOPY) entry.userFflags = inFlags;
            if (fflags & NOTE.TRIGGER) {
              entry.triggered = true;
              p.threads.wake?.();
            }
          }
        }
      }

      if (err || (flags & EV.RECEIPT)) {
        if (receipts.length < nevents) {
          receipts.push({
            ident, filter,
            flags: EV.ERROR | (flags & EV.RECEIPT),
            fflags: 0,
            data: BigInt(err),
            udata,
            qos: ch.qos ?? 0, xflags: 0, ext0: ch.ext0 ?? 0n, ext1: ch.ext1 ?? 0n, ext2: ch.ext2 ?? 0n,
          });
        } else if (err) {
          return { receipts: [], fatalErrno: err };
        }
      }
    }
    return { receipts, fatalErrno: 0 };
  };

  /** Collects ready events into `out` (up to `limit`). When `commit` is true, applies EV_ONESHOT/EV_DISPATCH/timer updates. */
  const collectReady = (p, kq, limit, commit) => {
    const out = [];
    const toDelete = [];
    for (const entry of kq.entries.values()) {
      if (out.length >= limit) break;
      const ev = probeEntry(p, entry, commit);
      if (!ev) continue;
      out.push(ev);
      if (commit) {
        if (entry.flags & EV.ONESHOT) toDelete.push(entry.key);
        else if (entry.flags & EV.DISPATCH) entry.enabled = false;
      }
    }
    if (commit) for (const k of toDelete) kq.entries.delete(k);
    return out;
  };

  const hasExternalSocket = (kq) => {
    for (const entry of kq.entries.values()) {
      if (!entry.enabled || (entry.filter !== EVFILT.READ && entry.filter !== EVFILT.WRITE)) continue;
      const d = fds.get(Number(entry.ident));
      if (d?.kind === 'socket' && ctx.socketReady.external(d.sock)) return true;
    }
    return false;
  };

  const earliestWake = (kq, deadline) => {
    let wake = deadline;
    for (const entry of kq.entries.values()) {
      if (entry.enabled && entry.filter === EVFILT.TIMER && entry.nextFireMs < wake) {
        wake = entry.nextFireMs;
      }
    }
    return wake;
  };

  const doKevent = (p, c, kind) => {
    const kqFd = s32(c, 0);
    const d = fds.get(kqFd);
    if (!d || d.kind !== 'kqueue') return setErrno(p, E.BADF);
    const kq = d.kq;
    // Darwin XNU types each kqueue on first use (KQ_KEV32 vs KQ_KEV64 vs KQ_KEV_QOS); mixing modes returns EINVAL.
    if (kq.mode && kq.mode !== kind) return setErrno(p, E.INVAL);
    kq.mode = kind;

    const chPtr = n(c, 1), nchanges = s32(c, 2), evPtr = n(c, 3), nevents = s32(c, 4);
    let flags = 0, tsPtr = 0;
    if (kind === '32') { tsPtr = n(c, 5); }
    else if (kind === '64') { flags = u32(c, 5); tsPtr = n(c, 6); }
    else if (kind === 'qos') { flags = u32(c, 7); }

    if (nchanges < 0 || nevents < 0) return setErrno(p, E.INVAL);

    const t = p.threads.current;
    let st = t.kqState;
    if (!st) {
      let timeoutMs = (flags & KEVENT_FLAG_IMMEDIATE) ? 0 : null;
      if (tsPtr) {
        const sec = Number(BigInt.asIntN(64, p.memory.read64(tsPtr)));
        const nsec = Number(BigInt.asIntN(64, p.memory.read64(tsPtr + 8)));
        if (sec < 0 || nsec < 0 || nsec >= 1e9) return setErrno(p, E.INVAL);
        timeoutMs = sec * 1000 + nsec / 1e6;
      }
      const { receipts, fatalErrno } = nchanges > 0
        ? applyChanges(p, kq, chPtr, nchanges, nevents, kind)
        : { receipts: [], fatalErrno: 0 };
      if (fatalErrno) return setErrno(p, fatalErrno);
      if (nevents === 0) return 0;
      const deadline = timeoutMs === null ? Infinity : p.now() + timeoutMs;
      st = { deadline, receipts };
    }

    const emitAll = (events) => {
      const mem = p.memory, stride = STRIDE[kind];
      for (let i = 0; i < events.length; i++) writeEvent(mem, evPtr + i * stride, kind, events[i]);
      t.kqState = undefined;
      return events.length;
    };

    if (st.receipts.length > 0) {
      const rem = nevents - st.receipts.length;
      const ready = rem > 0 ? collectReady(p, kq, rem, true) : [];
      return emitAll([...st.receipts, ...ready]);
    }

    const immediate = collectReady(p, kq, nevents, true);
    if (immediate.length > 0 || p.now() >= st.deadline) {
      return emitAll(immediate);
    }

    t.kqState = st;
    const done = () => collectReady(p, kq, 1, false).length > 0 || p.now() >= st.deadline;
    const wakeAt = () => earliestWake(kq, st.deadline);
    const what = () => `kevent on kqueue fd ${kqFd} (${kq.entries.size} registered)`;
    const got = hasExternalSocket(kq)
      ? p.waitForEmbedder(c, done, { what: what(), deadline: wakeAt() })
      : p.threads.wait(c, done, { what, deadline: st.deadline, wakeAt });
    if (got === BLOCKED) return BLOCKED;
    return emitAll(collectReady(p, kq, nevents, true));
  };

  lib.kqueue = () => {
    const fd = ctx.nextFd();
    const kq = { entries: new Map() };
    fds.set(fd, { kind: 'kqueue', kq });
    openKqueues.add(kq);
    return fd;
  };
  lib.kevent = (p, c) => doKevent(p, c, '32');
  lib.kevent64 = (p, c) => doKevent(p, c, '64');
  lib.kevent_qos = (p, c) => doKevent(p, c, 'qos');

  // Hook close(): clean up kqueue fds and automatically drop EVFILT_READ/WRITE registrations of closed fds (BSD kqueue semantics).
  const prevClose = lib.close;
  lib.close = (p, c) => {
    const fd = s32(c, 0), d = fds.get(fd);
    if (d?.kind === 'kqueue') {
      fds.delete(fd);
      if (![...fds.values()].some((x) => x.kind === 'kqueue' && x.kq === d.kq)) {
        openKqueues.delete(d.kq);
        d.kq.entries.clear();
      }
      return 0;
    }
    const r = prevClose(p, c);
    if (r === 0 && openKqueues.size > 0) {
      const fdBig = BigInt(fd);
      for (const kq of openKqueues) {
        for (const [k, entry] of kq.entries) {
          if ((entry.filter === EVFILT.READ || entry.filter === EVFILT.WRITE) && entry.ident === fdBig) {
            kq.entries.delete(k);
          }
        }
      }
      p.threads.wake?.();
    }
    return r;
  };
}
