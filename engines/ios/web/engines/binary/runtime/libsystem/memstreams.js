// stdio streams over memory and over callbacks, as macOS's libc (FreeBSD's open_memstream.c, open_wmemstream.c, fmemopen.c, funopen) behaves (measured:
// tests/src/memstreams.c). Each is a FILE of the lab's stdio (libsystem/stdio.js) whose descriptor entry is of kind 'mem', on a key below zero that no
// program can name (fileno answers -1, as macOS's). The lab's streams are unbuffered: a write reaches the memory or the callback at once, so
// open_memstream's *bufp and *sizep are current after every write, not only after fflush (named: 'unbuffered memory streams'), and a funopen callback sees each
// stdio call's bytes instead of 1024-byte blocks.
//  - open_memstream / open_wmemstream: write-only; the buffer (malloc'd, always NUL-terminated) grows; a seek past the end leaves zeros, filled in at the
//    next write; *sizep is the smaller of the position and the length; the wide form decodes the bytes stdio writes with the current LC_CTYPE (mbrtowc).
//  - fmemopen: size 0 or a NULL buffer without '+' are EINVAL; 'w' truncates (a NUL at 0), 'a' starts at the first NUL, 'r' reads up to size; writes stop
//    at size (a short count); without 'b' a NUL follows the data when there is room; seeks stay within [0, size].
//  - funopen / fropen / fwopen: the callbacks are called with (cookie, buffer, count) and (cookie, offset, whence); without read and write, EINVAL.
import { tolerate } from './tolerant.js';
import { n } from './libc.js';

const EINVAL = 22, EBADF = 9, ENOMEM = 12;
export function addMemStreams(lib, data, ctx) {
  let nextKey = -1000;
  // one byte of what stdio writes into a wide memory stream, through the current LC_CTYPE: a code point, null while a UTF-8 sequence is incomplete, -1 when invalid
  const decodeByte = (p, st, b) => {
    if (!ctx.ctypeUtf8?.(p)) return b;   // the C locale: each byte is the wide character of the same value (Darwin's "NONE" encoding)
    if (!st.length) { if (b < 0x80) return b; const need = b >= 0xf0 && b <= 0xf4 ? 3 : b >= 0xe0 ? 2 : b >= 0xc2 && b < 0xe0 ? 1 : -1; if (need < 0) return -1; st.push(b & (0x3f >> need), need); return null; }
    if ((b & 0xc0) !== 0x80) return -1; st[0] = (st[0] << 6) | (b & 0x3f); if (--st[1] > 0) return null;
    const cp = st[0]; st.length = 0; return cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? -1 : cp; };
  const setErrno = (p, e) => { p.memory.writeU32(p.errnoAddress, e); return -1; };
  const open = (p, d) => { const key = nextKey--; ctx.fds.set(key, { kind: 'mem', pos: 0, ...d }); return ctx.makeFile(p, key); };
  const access = mode => { const plus = mode.includes('+'); return { read: mode[0] === 'r' || plus, write: mode[0] !== 'r' || plus }; };
  // ---- open_memstream, open_wmemstream
  const memstream = (p, c, wide) => {
    const bufp = n(c, 0), sizep = n(c, 1); if (!bufp || !sizep) { setErrno(p, EINVAL); return 0; }
    tolerate(p, 'unbuffered memory streams');
    const unit = wide ? 4 : 1, mem = p.memory; let cap = 1, buf = p.malloc(unit), len = 0, pos = 0, mbstate = [];
    mem.fill(buf, 0, unit);
    const update = () => { mem.writePtr(bufp, buf); mem.write64(sizep, BigInt(Math.min(pos, len))); };
    const grow = need => { if (need + 1 <= cap) return true; let k = Math.max(need + 1, cap * 2); const nb = p.malloc(k * unit); if (!nb) return false; mem.fill(nb, 0, k * unit); if (len) mem.copyIn(nb, mem.bytes(buf, len * unit).slice()); p.free(buf); buf = nb; cap = k; return true; };
    const put = units => { if (!grow(pos + units.length)) { setErrno(p, ENOMEM); return false; } for (let i = 0; i < units.length; i++) mem.write(buf + (pos + i) * unit, BigInt(units[i]), unit); pos += units.length; if (pos > len) len = pos; mem.write(buf + len * unit, 0n, unit); update(); return true; };
    update();
    return open(p, {
      write: (p, bytes) => {
        if (!wide) return put(bytes) ? bytes.length : -1;
        const units = []; for (const b of bytes) { const w = decodeByte(p, mbstate, b); if (w === -1) { mbstate = []; return setErrno(p, 92); } if (w !== null) units.push(w); }   // EILSEQ
        return put(units) ? bytes.length : -1;
      },
      seek: (p, off, whence) => { const base = whence === 0 ? 0 : whence === 1 ? pos : len, at = base + off; if (at < 0) return setErrno(p, EINVAL); if (!grow(at)) return setErrno(p, ENOMEM); pos = at; mbstate = []; update(); return pos; },
      tell: () => pos,
    });
  };
  lib.open_memstream = (p, c) => memstream(p, c, false);
  lib.open_wmemstream = (p, c) => memstream(p, c, true);
  // ---- fmemopen
  lib.fmemopen = (p, c) => {
    let buf = n(c, 0); const size = n(c, 1), mode = n(c, 2) ? p.readString(n(c, 2)) : '', mem = p.memory;
    if (!/^[rwa]/.test(mode) || size === 0) { setErrno(p, EINVAL); return 0; }
    const acc = access(mode), bin = mode.includes('b'); let own = false;
    if (!buf) { if (!mode.includes('+')) { setErrno(p, EINVAL); return 0; } buf = p.malloc(size); if (!buf) { setErrno(p, ENOMEM); return 0; } mem.setByte(buf, 0); own = true; }
    let len = 0, pos = 0;
    if (mode[0] === 'a') { let k = 0; while (k < size && mem.byte(buf + k) !== 0) k++; len = pos = k; }
    else if (mode[0] === 'r') len = size;
    else mem.setByte(buf, 0);
    return open(p, {
      append: mode[0] === 'a',
      read: acc.read ? (p, want) => { const k = Math.max(0, Math.min(want, len - pos)); const out = mem.bytes(buf + pos, k).slice(); pos += k; return out; } : undefined,
      write: acc.write ? (p, bytes) => {
        if (mode[0] === 'a') pos = len;
        const k = Math.max(0, Math.min(bytes.length, size - pos)); if (k) mem.copyIn(buf + pos, bytes.subarray(0, k)); pos += k; if (pos > len) len = pos;
        if (!bin && pos > 0 && pos < size && mem.byte(buf + pos - 1) !== 0) mem.setByte(buf + pos, 0);
        return k < bytes.length ? (k === 0 ? setErrno(p, 28) : k) : k;   // a full buffer: a short count (ENOSPC at none), the stream's error flag set
      } : undefined,
      seek: (p, off, whence) => { const base = whence === 0 ? 0 : whence === 1 ? pos : len, at = base + off; if (at < 0 || at > size) return setErrno(p, EINVAL); pos = at; return pos; },
      tell: () => pos,
      close: () => { if (own) p.free(buf); },
    });
  };
  // ---- funopen and its read-only and write-only forms (<stdio.h> macros on macOS call funopen)
  const scratch = (p, k) => { if (!ctx.funopenBuf || ctx.funopenBuf.size < k) { if (ctx.funopenBuf) p.free(ctx.funopenBuf.at); ctx.funopenBuf = { at: p.malloc(Math.max(k, 1024)), size: Math.max(k, 1024) }; } return ctx.funopenBuf.at; };
  lib.funopen = (p, c) => {
    const cookie = n(c, 0), rd = n(c, 1), wr = n(c, 2), sk = n(c, 3), cl = n(c, 4);
    if (!rd && !wr) { setErrno(p, EINVAL); return 0; }
    tolerate(p, 'unbuffered memory streams');
    let pos = 0;
    return open(p, {
      read: rd ? (p, want) => { const at = scratch(p, want), r = Number(BigInt.asIntN(32, p.call(rd, [cookie, at, want]))); if (r < 0) return null; pos += r; return p.memory.bytes(at, r).slice(); } : undefined,
      write: wr ? (p, bytes) => { const at = scratch(p, bytes.length); p.memory.copyIn(at, bytes); const r = Number(BigInt.asIntN(32, p.call(wr, [cookie, at, bytes.length]))); if (r >= 0) pos += r; return r < 0 ? -1 : r; } : undefined,
      seek: sk ? (p, off, whence) => { const r = Number(BigInt.asIntN(64, p.call(sk, [cookie, BigInt.asUintN(64, BigInt(off)), whence]))); if (r >= 0) pos = r; return r; } : (p => setErrno(p, 29)),   // ESPIPE without a seek function
      tell: () => pos,
      close: cl ? (p => Number(BigInt.asIntN(32, p.call(cl, [cookie])))) : undefined,
    });
  };
  lib.fropen = (p, c) => lib.funopen(p, { x: [c.x[0], c.x[1], 0n, 0n, 0n] });
  lib.fwopen = (p, c) => lib.funopen(p, { x: [c.x[0], 0n, c.x[1], 0n, 0n] });
  void EBADF;
  return lib;
}
