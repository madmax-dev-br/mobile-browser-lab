// Public libSystem functions the SDK declares in usr/include that the lab lacked (LIBSYSTEM-COVERAGE.md, "not implemented yet"), written after Apple's Libc
// (FreeBSD-derived) behavior: the exported ctype internals, the remaining OSAtomic operations and the atomic LIFO queue, pthread odds and ends, time
// conversions, err.h, the wide string functions, stdlib extras, signal tables and pending set, stdio positions and lines, fmtcheck, scandir. Checked against
// macOS by tests/src/posix-gaps.c. Also Mach semaphores, the floating-point environment, search.h, getopt and the BSD signal-mask calls.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, E, setErrno, ERRNO_TEXT, ProcessExit } from './libc.js';
import { slots, varargs } from './format.js';
import { tolerate } from './tolerant.js';
import { C as CTYPE_C, UTF8 as CTYPE_UTF8 } from './ctype-tables.js';

const enc = new TextEncoder();
const SIGNAME = ['Signal 0', 'hup', 'int', 'quit', 'ill', 'trap', 'abrt', 'emt', 'fpe', 'kill', 'bus', 'segv', 'sys', 'pipe', 'alrm', 'term', 'urg', 'stop', 'tstp', 'cont', 'chld', 'ttin', 'ttou', 'io', 'xcpu', 'xfsz', 'vtalrm', 'prof', 'winch', 'info', 'usr1', 'usr2'];
const SIGLIST = ['Signal 0', 'Hangup', 'Interrupt', 'Quit', 'Illegal instruction', 'Trace/BPT trap', 'Abort trap', 'EMT trap', 'Floating point exception', 'Killed', 'Bus error', 'Segmentation fault', 'Bad system call', 'Broken pipe', 'Alarm clock', 'Terminated', 'Urgent I/O condition', 'Suspended (signal)', 'Suspended', 'Continued', 'Child exited', 'Stopped (tty input)', 'Stopped (tty output)', 'I/O possible', 'Cputime limit exceeded', 'Filesize limit exceeded', 'Virtual timer expired', 'Profiling timer expired', 'Window size changes', 'Information request', 'User defined signal 1', 'User defined signal 2'];
const B64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function addPosixGaps(lib, data, ctx) {
  const call = (p, fn, ...x) => fn(p, { x: x.map(v => BigInt.asUintN(64, BigInt(v))) });

  // ---- ctype: the exported forms of the header's inline functions, for the C and the UTF-8 LC_CTYPE, from the classes and case mappings measured on macOS
  // for every code point (libsystem/ctype-tables.js, tools/gen-ctype.py). The _l forms take the locale argument (NULL is the C locale); the others the
  // thread's current locale. ___runetype answers only above the first 256 characters (0 below, as macOS), sign-extended as macOS's unsigned long.
  const tableOf = (p, loc) => (ctx.isUtf8?.(p, loc) ? CTYPE_UTF8 : CTYPE_C);
  const NONE = [0, 0, 0];
  const kind = (t, ch) => { if (!(ch >= 0 && ch <= 0x10ffff)) return NONE; const s = t.STARTS; let lo = 0, hi = s.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s[m] <= ch) lo = m; else hi = m - 1; } return t.KINDS[t.INDEX[lo]]; };
  const typeOf = (p, ch, loc) => kind(tableOf(p, loc), ch)[0] >>> 0;
  const lowerOf = (p, ch, loc) => ch + kind(tableOf(p, loc), ch)[1], upperOf = (p, ch, loc) => ch + kind(tableOf(p, loc), ch)[2];
  const asInt = v => BigInt.asUintN(64, BigInt(v | 0));   // an int result (sign-extended, as the caller reads w0)
  const cur = undefined;
  lib.__maskrune = (p, c) => asInt(typeOf(p, s32(c, 0), cur) & u32(c, 1)); lib.__maskrune_l = (p, c) => asInt(typeOf(p, s32(c, 0), c.x[2]) & u32(c, 1));
  lib.__istype = (p, c) => (typeOf(p, s32(c, 0), cur) & u32(c, 1) ? 1 : 0); lib.___istype_l = lib.__istype_l = (p, c) => (typeOf(p, s32(c, 0), c.x[2]) & u32(c, 1) ? 1 : 0);
  lib.___isctype = lib.__isctype = lib.__istype;
  const runetype = (p, ch, loc) => (ch < 256 ? 0n : asInt(typeOf(p, ch, loc)));
  lib.___runetype = (p, c) => runetype(p, s32(c, 0), cur); lib.___runetype_l = (p, c) => runetype(p, s32(c, 0), c.x[1]);
  lib.___tolower = lib.__tolower = lib.tolower = lib.towlower = (p, c) => asInt(lowerOf(p, s32(c, 0), cur));
  lib.___toupper = lib.__toupper = lib.toupper = lib.towupper = (p, c) => asInt(upperOf(p, s32(c, 0), cur));
  lib.___tolower_l = lib.__tolower_l = lib.tolower_l = lib.towlower_l = (p, c) => asInt(lowerOf(p, s32(c, 0), c.x[1]));
  lib.___toupper_l = lib.__toupper_l = lib.toupper_l = lib.towupper_l = (p, c) => asInt(upperOf(p, s32(c, 0), c.x[1]));
  lib.___wcwidth = (p, c) => lib.wcwidth(p, c); lib.___wcwidth_l = (p, c) => lib.wcwidth_l(p, c);
  for (const [name, mask] of [['ishexnumber', 0x10000], ['isideogram', 0x80000], ['isnumber', 0x400], ['isphonogram', 0x200000], ['isrune', 0xfffffff0], ['isspecial', 0x100000],
    ['isalpha', 0x100], ['isdigit', 0x400], ['isalnum', 0x500], ['isspace', 0x4000], ['isupper', 0x8000], ['islower', 0x1000], ['ispunct', 0x2000], ['isprint', 0x40000],
    ['isgraph', 0x800], ['iscntrl', 0x200], ['isxdigit', 0x10000], ['isblank', 0x20000],
    ['iswhexnumber', 0x10000], ['iswideogram', 0x80000], ['iswnumber', 0x400], ['iswphonogram', 0x200000], ['iswrune', 0xfffffff0], ['iswspecial', 0x100000],
    ['iswalpha', 0x100], ['iswdigit', 0x400], ['iswalnum', 0x500], ['iswspace', 0x4000], ['iswupper', 0x8000], ['iswlower', 0x1000], ['iswpunct', 0x2000], ['iswprint', 0x40000],
    ['iswgraph', 0x800], ['iswcntrl', 0x200], ['iswxdigit', 0x10000], ['iswblank', 0x20000]]) {
    lib[name] = (p, c) => (typeOf(p, s32(c, 0), cur) & mask ? 1 : 0); lib[name + '_l'] = (p, c) => (typeOf(p, s32(c, 0), c.x[1]) & mask ? 1 : 0);
  }
  lib.digittoint = (p, c) => typeOf(p, s32(c, 0), cur) & 0x0f; lib.digittoint_l = (p, c) => typeOf(p, s32(c, 0), c.x[1]) & 0x0f;
  lib.toascii = (p, c) => s32(c, 0) & 0x7f;
  lib.iswascii = (p, c) => (u32(c, 0) < 0x80 ? 1 : 0);
  // wctype / wctrans: the class's mask (iswctype is the header's __istype with it) and a mapping number (1 tolower, 2 toupper; 0 for an unknown name)
  const CLASSES = { alnum: 0x500, alpha: 0x100, blank: 0x20000, cntrl: 0x200, digit: 0x400, graph: 0x800, lower: 0x1000, print: 0x40000, punct: 0x2000, space: 0x4000, upper: 0x8000, xdigit: 0x10000, ideogram: 0x80000, special: 0x100000, phonogram: 0x200000, number: 0x400, rune: 0xffffff00 };
  lib.wctype = lib.wctype_l = (p, c) => CLASSES[p.readString(n(c, 0))] ?? 0;
  lib.iswctype = (p, c) => (typeOf(p, s32(c, 0), cur) & u32(c, 1) ? 1 : 0); lib.iswctype_l = (p, c) => (typeOf(p, s32(c, 0), c.x[2]) & u32(c, 1) ? 1 : 0);
  // nextwctype: the next character after wc in the class (-1 when there is none): the first run past wc whose classes meet the mask
  const nextwctype = (p, wc, mask, loc) => {
    const t = tableOf(p, loc), s = t.STARTS; let ch = Math.max(wc + 1, 0);
    while (ch <= 0x10ffff) { if (kind(t, ch)[0] & mask) return ch; let lo = 0, hi = s.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s[m] <= ch) lo = m; else hi = m - 1; } if (lo + 1 >= s.length) break; ch = s[lo + 1]; }
    return 0xffffffffn;
  };
  lib.nextwctype = (p, c) => nextwctype(p, s32(c, 0), u32(c, 1), cur); lib.nextwctype_l = (p, c) => nextwctype(p, s32(c, 0), u32(c, 1), c.x[2]);
  lib.wctrans = lib.wctrans_l = (p, c) => ({ tolower: 1, toupper: 2 })[p.readString(n(c, 0))] ?? setErrno(p, E.INVAL) + 1;
  const towctrans = (p, c, loc) => { const d = n(c, 1), ch = s32(c, 0); if (d === 1) return asInt(lowerOf(p, ch, loc)); if (d === 2) return asInt(upperOf(p, ch, loc)); setErrno(p, E.INVAL); return c.x[0] & 0xffffffffn; };
  lib.towctrans = (p, c) => towctrans(p, c, cur); lib.towctrans_l = (p, c) => towctrans(p, c, c.x[2]);

  // ---- libkern OSAtomic: the rest of the 32-bit operations (a lab function is never interrupted by the green threads, so each is atomic as on a device)
  const rd = (p, a) => p.memory.readU32(a) | 0, wr = (p, a, v) => p.memory.writeU32(a, v >>> 0), ret = v => BigInt.asUintN(64, BigInt(v | 0));
  const op = (f, orig) => (p, c) => { const a = n(c, 1), old = rd(p, a), v = f(old, s32(c, 0)) | 0; wr(p, a, v); return ret(orig ? old : v); };
  lib.OSAtomicXor32 = lib.OSAtomicXor32Barrier = op((a, b) => a ^ b, false);
  lib.OSAtomicXor32Orig = lib.OSAtomicXor32OrigBarrier = op((a, b) => a ^ b, true);
  lib.OSAtomicOr32Orig = lib.OSAtomicOr32OrigBarrier = op((a, b) => a | b, true);
  lib.OSAtomicAnd32Orig = lib.OSAtomicAnd32OrigBarrier = op((a, b) => a & b, true);
  // bit n of the byte array at the address: byte n >> 3, mask 0x80 >> (n & 7) (the most significant bit first); the old value of the bit
  const bit = set => (p, c) => { const at = n(c, 1) + (u32(c, 0) >>> 3), mask = 0x80 >> (u32(c, 0) & 7), old = p.memory.byte(at); p.memory.setByte(at, set ? old | mask : old & ~mask); return old & mask ? 1 : 0; };
  lib.OSAtomicTestAndSet = lib.OSAtomicTestAndSetBarrier = bit(true);
  lib.OSAtomicTestAndClear = lib.OSAtomicTestAndClearBarrier = bit(false);
  // OSAtomicEnqueue / Dequeue: a LIFO list whose link lives at the given offset of each element; the head is the first pointer of the OSQueueHead
  lib.OSAtomicEnqueue = (p, c) => { const head = n(c, 0), item = n(c, 1), off = n(c, 2); p.memory.writePtr(item + off, p.memory.readPtr(head)); p.memory.writePtr(head, item); };
  lib.OSAtomicDequeue = (p, c) => { const head = n(c, 0), off = n(c, 1), item = p.memory.readPtr(head); if (item) p.memory.writePtr(head, p.memory.readPtr(item + off)); return item; };

  // ---- pthread odds and ends. Cancellation: no thread is ever cancelled in the lab (pthread_cancel is not provided), so the state and type are kept per
  // thread and read back, and pthread_testcancel has nothing to act on. (pthread_kill and the other signal calls: libsystem/signals.js)
  let concurrency = 0;
  lib.pthread_getconcurrency = () => concurrency;
  lib.pthread_setconcurrency = (p, c) => { const v = s32(c, 0); if (v < 0) return E.INVAL; concurrency = v; return 0; };
  const self = p => p.threads?.current ?? (ctx.mainThreadState ??= {});
  lib.pthread_setcancelstate = (p, c) => { const v = s32(c, 0), t = self(p); if (v !== 0 && v !== 1) return E.INVAL; if (n(c, 1)) p.memory.writeU32(n(c, 1), t.cancelState ?? 1); t.cancelState = v; return 0; };   // ENABLE 1, DISABLE 0
  lib.pthread_setcanceltype = (p, c) => { const v = s32(c, 0), t = self(p); if (v !== 0 && v !== 2) return E.INVAL; if (n(c, 1)) p.memory.writeU32(n(c, 1), t.cancelType ?? 2); t.cancelType = v; return 0; };   // DEFERRED 2, ASYNCHRONOUS 0
  lib.pthread_testcancel = () => {};
  lib.pthread_setschedparam = (p, c) => { const policy = s32(c, 1); if (![1, 2, 4].includes(policy)) return E.INVAL; if (p.threads && !p.threads.byPthread(c.x[0])) return E.SRCH; tolerate(p, 'thread scheduling', 'pthread_setschedparam'); return 0; };

  // ---- time
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // asctime as Apple's (tzcode's): "%.3s %.3s%3d %.2d:%.2d:%.2d %d\n"; EOVERFLOW and NULL when the year does not fit the 26 bytes
  const asctime = (p, tm, buf) => {
    const mem = p.memory, f = i => mem.int32(tm + 4 * i), year = f(5) + 1900, two = v => String(v).padStart(2, '0');
    const s = `${DAYS[f(6)] ?? '???'} ${MONTHS[f(4)] ?? '???'}${String(f(3)).padStart(3)} ${two(f(2))}:${two(f(1))}:${two(f(0))} ${year}\n`;
    if (s.length + 1 > 26) { setErrno(p, E.OVERFLOW); return 0; }
    mem.copyIn(buf, enc.encode(s + '\0')); return buf;
  };
  lib.asctime = (p, c) => asctime(p, n(c, 0), ctx.ascBuf ??= p.malloc(26));
  lib.asctime_r = (p, c) => asctime(p, n(c, 0), n(c, 1));
  lib.ctime = (p, c) => { const tm = ctx.ctimeTm ??= p.malloc(64); return call(p, lib.localtime_r, n(c, 0), tm) ? asctime(p, tm, ctx.ascBuf ??= p.malloc(26)) : 0; };
  lib.ctime_r = (p, c) => { const tm = p.malloc(64); try { return call(p, lib.localtime_r, n(c, 0), tm) ? asctime(p, tm, n(c, 1)) : 0; } finally { p.free(tm); } };
  lib.difftime = (p, c) => ({ double: Number(BigInt.asIntN(64, c.x[0]) - BigInt.asIntN(64, c.x[1])) });
  lib.timelocal = (p, c) => lib.mktime(p, c);
  // the device's time zones carry no leap seconds (tzdata without the "right/" zones), so POSIX time and the system's time are the same number
  lib.posix2time = lib.time2posix = (p, c) => c.x[0];
  lib.timespec_get = (p, c) => { if (s32(c, 1) !== 1) return 0; return call(p, lib.clock_gettime, 0, n(c, 0)) === 0 ? 1 : 0; };   // TIME_UTC 1: CLOCK_REALTIME

  // ---- err.h: "<progname>: <message>[: <strerror>]\n" on the error file (stderr unless err_set_file chose one); err* then call the err_set_exit
  // function, if any, and exit
  let errFile = 0, errExit = null;
  const report = (p, fmt, args, code) => {
    const parts = [enc.encode(`${ctx.prognameStr ? p.readString(ctx.prognameStr) : ''}: `)];
    if (fmt) { const b = ctx.formatBytes(p, fmt, args); if (b) parts.push(b); if (code !== null) parts.push(enc.encode(': ')); }
    parts.push(enc.encode(code !== null ? `${ERRNO_TEXT[code] ?? `Unknown error: ${code}`}\n` : '\n'));
    const f = errFile || ctx.stdFiles(p)[2]; for (const b of parts) ctx.fileWrite(p, f, b);
  };
  const leave = (p, status) => { if (errExit) p.call(errExit.fn, [...errExit.pre, status]); ctx.runExitHandlers(p); throw new ProcessExit(status); };
  const errno = p => p.memory.readU32(p.errnoAddress);
  const stackArgs = c => varargs(c), listArgs = (p, c, i) => slots(p.memory, c.x[i]);
  lib.warn = (p, c) => report(p, n(c, 0), stackArgs(c), errno(p));
  lib.vwarn = (p, c) => report(p, n(c, 0), listArgs(p, c, 1), errno(p));
  lib.warnc = (p, c) => report(p, n(c, 1), stackArgs(c), s32(c, 0));
  lib.vwarnc = (p, c) => report(p, n(c, 1), listArgs(p, c, 2), s32(c, 0));
  lib.warnx = (p, c) => report(p, n(c, 0), stackArgs(c), null);
  lib.vwarnx = (p, c) => report(p, n(c, 0), listArgs(p, c, 1), null);
  lib.err = (p, c) => { report(p, n(c, 1), stackArgs(c), errno(p)); leave(p, s32(c, 0)); };
  lib.verr = (p, c) => { report(p, n(c, 1), listArgs(p, c, 2), errno(p)); leave(p, s32(c, 0)); };
  lib.errc = (p, c) => { report(p, n(c, 2), stackArgs(c), s32(c, 1)); leave(p, s32(c, 0)); };
  lib.verrc = (p, c) => { report(p, n(c, 2), listArgs(p, c, 3), s32(c, 1)); leave(p, s32(c, 0)); };
  lib.errx = (p, c) => { report(p, n(c, 1), stackArgs(c), null); leave(p, s32(c, 0)); };
  lib.verrx = (p, c) => { report(p, n(c, 1), listArgs(p, c, 2), null); leave(p, s32(c, 0)); };
  lib.err_set_file = (p, c) => { errFile = n(c, 0); };
  lib.err_set_exit = (p, c) => { errExit = n(c, 0) ? { fn: n(c, 0), pre: [] } : null; };
  lib.err_set_exit_b = (p, c) => { const b = n(c, 0); errExit = b ? { fn: p.memory.readPtr(b + 16), pre: [b] } : null; };

  // ---- wide strings (wchar_t is 4 bytes)
  const W = (p, a) => p.memory.readU32(a), setW = (p, a, v) => p.memory.writeU32(a, v >>> 0);
  const wlen = (p, a, max = Infinity) => { let i = 0; while (i < max && W(p, a + 4 * i)) i++; return i; };
  const wcopy = (p, d, s, k) => { for (let i = 0; i < k; i++) setW(p, d + 4 * i, W(p, s + 4 * i)); };
  const inSet = (p, set, w) => { for (let a = set; ; a += 4) { const x = W(p, a); if (!x) return false; if (x === w) return true; } };
  const lower = (p, w) => Number(lib.__tolower(p, { x: [BigInt(w)] }) & 0xffffffffn);
  lib.wcscpy = (p, c) => { const d = n(c, 0), s = n(c, 1), k = wlen(p, s); wcopy(p, d, s, k + 1); return d; };
  lib.wcpcpy = (p, c) => { const d = n(c, 0), s = n(c, 1), k = wlen(p, s); wcopy(p, d, s, k + 1); return d + 4 * k; };
  lib.wcsncpy = (p, c) => { const d = n(c, 0), s = n(c, 1), max = n(c, 2), k = wlen(p, s, max); wcopy(p, d, s, k); for (let i = k; i < max; i++) setW(p, d + 4 * i, 0); return d; };
  lib.wcpncpy = (p, c) => { const d = n(c, 0), s = n(c, 1), max = n(c, 2), k = wlen(p, s, max); wcopy(p, d, s, k); for (let i = k; i < max; i++) setW(p, d + 4 * i, 0); return d + 4 * k; };
  lib.wcscat = (p, c) => { const d = n(c, 0), s = n(c, 1); wcopy(p, d + 4 * wlen(p, d), s, wlen(p, s) + 1); return d; };
  lib.wcsncat = (p, c) => { const d = n(c, 0), s = n(c, 1), k = wlen(p, s, n(c, 2)), at = d + 4 * wlen(p, d); wcopy(p, at, s, k); setW(p, at + 4 * k, 0); return d; };
  lib.wcslcpy = (p, c) => { const d = n(c, 0), s = n(c, 1), size = n(c, 2), k = wlen(p, s); if (size) { const m = Math.min(k, size - 1); wcopy(p, d, s, m); setW(p, d + 4 * m, 0); } return k; };
  lib.wcslcat = (p, c) => { const d = n(c, 0), s = n(c, 1), size = n(c, 2), dl = wlen(p, d, size), sl = wlen(p, s); if (dl === size) return size + sl; const m = Math.min(sl, size - dl - 1); wcopy(p, d + 4 * dl, s, m); setW(p, d + 4 * (dl + m), 0); return dl + sl; };
  lib.wcsnlen = (p, c) => wlen(p, n(c, 0), n(c, 1));
  lib.wcsdup = (p, c) => { const s = n(c, 0), k = wlen(p, s), d = p.malloc(4 * (k + 1)); if (!d) return setErrno(p, E.NOMEM) + 1; wcopy(p, d, s, k + 1); return d; };
  lib.wcschr = (p, c) => { const w = u32(c, 1); for (let a = n(c, 0); ; a += 4) { const x = W(p, a); if (x === w) return a; if (!x) return 0; } };
  lib.wcsrchr = (p, c) => { const w = u32(c, 1); let hit = 0; for (let a = n(c, 0); ; a += 4) { const x = W(p, a); if (x === w) hit = a; if (!x) return hit; } };
  lib.wcsstr = (p, c) => { const s = n(c, 0), f = n(c, 1), fl = wlen(p, f), sl = wlen(p, s); if (!fl) return s; for (let i = 0; i + fl <= sl; i++) { let j = 0; while (j < fl && W(p, s + 4 * (i + j)) === W(p, f + 4 * j)) j++; if (j === fl) return s + 4 * i; } return 0; };
  lib.wcsspn = (p, c) => { let i = 0; const s = n(c, 0); while (W(p, s + 4 * i) && inSet(p, n(c, 1), W(p, s + 4 * i))) i++; return i; };
  lib.wcscspn = (p, c) => { let i = 0; const s = n(c, 0); while (W(p, s + 4 * i) && !inSet(p, n(c, 1), W(p, s + 4 * i))) i++; return i; };
  lib.wcspbrk = (p, c) => { for (let a = n(c, 0); W(p, a); a += 4) if (inSet(p, n(c, 1), W(p, a))) return a; return 0; };
  const casecmp = (p, a, b, max) => { for (let i = 0; i < max; i++) { const x = lower(p, W(p, a + 4 * i)), y = lower(p, W(p, b + 4 * i)); if (x !== y) return BigInt.asUintN(64, BigInt((x | 0) - (y | 0))); if (!x) return 0; } return 0; };
  lib.wcscasecmp = lib.wcscasecmp_l = (p, c) => casecmp(p, n(c, 0), n(c, 1), Infinity);
  lib.wcsncasecmp = lib.wcsncasecmp_l = (p, c) => casecmp(p, n(c, 0), n(c, 1), n(c, 2));
  lib.wcstok = (p, c) => {   // FreeBSD's: skip leading delimiters, cut at the next one, keep the rest in *last
    const delim = n(c, 1), last = n(c, 2); let s = n(c, 0) || p.memory.readPtr(last); if (!s) return 0;
    while (W(p, s) && inSet(p, delim, W(p, s))) s += 4;
    if (!W(p, s)) { p.memory.writePtr(last, 0); return 0; }
    let e = s; while (W(p, e) && !inSet(p, delim, W(p, e))) e += 4;
    if (W(p, e)) { setW(p, e, 0); p.memory.writePtr(last, e + 4); } else p.memory.writePtr(last, 0);
    return s;
  };

  // ---- stdlib
  const divide = (p, c) => { const a = BigInt.asIntN(64, c.x[0]), b = BigInt.asIntN(64, c.x[1]); c.x[1] = BigInt.asUintN(64, a % b); return BigInt.asUintN(64, a / b); };   // { quot, rem } in x0, x1
  lib.ldiv = lib.lldiv = divide;
  lib.l64a = (p, c) => { const buf = ctx.l64aBuf ??= p.malloc(8); let v = u32(c, 0), s = ''; while (v && s.length < 6) { s += B64[v & 63]; v >>>= 6; } p.memory.copyIn(buf, enc.encode(s + '\0')); return buf; };
  lib.l64a_r = (p, c) => { const buf = n(c, 1), size = s32(c, 2); let v = u32(c, 0), s = ''; while (v && s.length < 6) { s += B64[v & 63]; v >>>= 6; } if (size < s.length + 1) return setErrno(p, E.INVAL); p.memory.copyIn(buf, enc.encode(s + '\0')); return 0; };
  lib.a64l = (p, c) => { let v = 0; const s = p.readString(n(c, 0)); for (let i = 0; i < Math.min(6, s.length); i++) { const d = B64.indexOf(s[i]); if (d < 0) break; v |= d << (6 * i); } return BigInt.asUintN(64, BigInt(v | 0)); };
  // strtonum: base 10 in [min, max]; on error 0, errno EINVAL ("invalid") or ERANGE ("too small" / "too large") and *errstr set, else *errstr NULL
  const errText = (p, t) => (ctx.strtonumText ??= {})[t] ??= p.allocString(t);
  lib.strtonum = (p, c) => {
    const s = p.readString(n(c, 0)), min = BigInt.asIntN(64, c.x[1]), max = BigInt.asIntN(64, c.x[2]), out = n(c, 3);
    const fail = (t, e) => { setErrno(p, e); if (out) p.memory.writePtr(out, errText(p, t)); return 0; };
    if (min > max) return fail('invalid', E.INVAL);
    const m = /^[ \t\n\v\f\r]*([+-]?\d+)$/.exec(s); if (!m) return fail('invalid', E.INVAL);
    const v = BigInt(m[1]); if (v < min || v < -(2n ** 63n)) return fail('too small', E.RANGE); if (v > max || v >= 2n ** 63n) return fail('too large', E.RANGE);
    if (out) p.memory.writePtr(out, 0); return BigInt.asUintN(64, v);
  };
  // getsubopt (FreeBSD's): the next "name[=value]" of a comma (or blank) separated list, matched against the token list; also sets the global suboptarg
  data.suboptarg = p => (ctx.suboptarg ??= (() => { const v = p.malloc(8); p.memory.writePtr(v, 0); return v; })());
  lib.getsubopt = (p, c) => {
    const mem = p.memory, optp = n(c, 0), tokens = n(c, 1), valp = n(c, 2), sep = b => b === 44 || b === 32 || b === 9, argCell = data.suboptarg(p);
    mem.writePtr(argCell, 0); mem.writePtr(valp, 0); if (!optp || !mem.readPtr(optp)) return -1;
    let q = mem.readPtr(optp); while (mem.byte(q) && sep(mem.byte(q))) q++;
    if (!mem.byte(q)) { mem.writePtr(optp, q); return -1; }
    const arg = q; mem.writePtr(argCell, arg); q++; while (mem.byte(q) && !sep(mem.byte(q)) && mem.byte(q) !== 61) q++;
    if (mem.byte(q)) {
      if (mem.byte(q) === 61) { mem.setByte(q, 0); mem.writePtr(valp, ++q); while (mem.byte(q) && !sep(mem.byte(q))) q++; if (mem.byte(q)) mem.setByte(q++, 0); }
      else mem.setByte(q++, 0);
      while (mem.byte(q) && sep(mem.byte(q))) q++;
    }
    mem.writePtr(optp, q);
    const name = p.readString(arg); for (let i = 0, t; (t = mem.readPtr(tokens + 8 * i)); i++) if (p.readString(t) === name) return i;
    return -1;
  };
  lib.rpmatch = (p, c) => { const s = p.readString(n(c, 0)); return /^[yY]/.test(s) ? 1 : /^[nN]/.test(s) ? 0 : -1; };   // the C locale's YESEXPR / NOEXPR
  // dtoa's digits: w significant digits of |x| correctly rounded, ties to even (as David Gay's dtoa, which Libc uses): { digits (w long), exp }
  const sig = (x, w) => {
    const [m, e] = x.toExponential(w - 1).split('e'); let digits = m.replace('.', ''), exp = Number(e);
    const [lm, le] = x.toExponential(Math.min(100, w + 25)).split('e'), long = lm.replace('.', '');
    if (Number(le) === exp && long[w] === '5' && /^0*$/.test(long.slice(w + 1)) && digits !== long.slice(0, w) && Number(long[w - 1]) % 2 === 0) digits = long.slice(0, w);   // an exact tie: to even
    return { digits, exp };
  };
  const strip = d => d.replace(/0+$/, '');
  // dtoa mode 2 (nd significant digits) and mode 3 (nd digits after the point, nd may be negative), trailing zeros removed: { digits, decpt }
  const dtoa = (ax, mode, nd) => {
    if (mode === 2) { const { digits, exp } = sig(ax, Math.max(1, nd)); return { digits: strip(digits), decpt: exp + 1 }; }
    const e = Number(ax.toExponential().split('e')[1]), w = e + 1 + nd;
    if (w <= 0) { if (w === 0 && ax > 5 * 10 ** (-nd - 1)) return { digits: '1', decpt: -nd + 1 }; return { digits: '', decpt: -nd }; }   // rounds to 1 unit or to nothing
    const { digits, exp } = sig(ax, Math.min(w, 101)); return { digits: strip(digits), decpt: exp + 1 };
  };
  // ecvt / fcvt (FreeBSD's __cvt): ndigit 0 gives "" with *decpt 0; zero gives "0" (*decpt 1 for ecvt, 0 for fcvt); else dtoa's digits padded with zeros to
  // ndigit (fcvt: ndigit + *decpt) characters; one static buffer
  const cvt = (p, c, fmode) => {
    const x = c.getD(0), nd = s32(c, 0), decptAt = n(c, 1), signAt = n(c, 2), mem = p.memory, buf = ctx.cvtBuf ??= p.malloc(1200);
    const put = (s, decpt, sign) => { mem.writeU32(decptAt, decpt >>> 0); mem.writeU32(signAt, sign); mem.copyIn(buf, enc.encode(s.slice(0, 1100) + '\0')); return buf; };
    const sign = x < 0 || Object.is(x, -0) ? 1 : 0;
    if (nd === 0) return put('', 0, x < 0 ? 1 : 0);
    let siz = Math.abs(nd) + 1, digits, decpt;
    if (x === 0) { digits = '0'; decpt = 1 - fmode; mem.writeU32(signAt, 0); return put(digits.padEnd(siz - 1, '0'), decpt, 0); }
    if (!Number.isFinite(x)) return put(Number.isNaN(x) ? 'nan' : 'inf', 0, sign);
    ({ digits, decpt } = dtoa(Math.abs(x), fmode ? 3 : 2, nd));
    if (fmode) siz += decpt;
    const len = Math.max(0, siz - 1); return put(digits.slice(0, len).padEnd(len, '0'), decpt, sign);
  };
  lib.ecvt = (p, c) => cvt(p, c, 0); lib.fcvt = (p, c) => cvt(p, c, 1);
  // gcvt (Apple's Libc): dtoa mode 2 with ndigit; the exponent form ("1.23e-04", "1.e+05") when the point falls before the first digit (*decpt < 0) or
  // after ndigit digits, else plain ("0.123", "1234"); the exponent has at least two digits
  lib.gcvt = (p, c) => {
    const x = c.getD(0), nd = s32(c, 0), buf = n(c, 1); let s;
    if (!Number.isFinite(x)) s = Number.isNaN(x) ? 'nan' : x < 0 ? '-inf' : 'inf';
    else if (x === 0) s = Object.is(x, -0) ? '-0' : '0';
    else {
      const { digits: dig, decpt } = dtoa(Math.abs(x), 2, Math.max(1, nd)), sg = x < 0 ? '-' : '';
      if (decpt < 0 || decpt > nd) { const e = decpt - 1; s = `${sg}${dig[0]}.${dig.slice(1)}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`; }
      else if (decpt === 0) s = `${sg}0.${dig}`;
      else s = `${sg}${dig.slice(0, decpt).padEnd(decpt, '0')}${dig.length > decpt ? '.' + dig.slice(decpt) : ''}`;
    }
    p.memory.copyIn(buf, enc.encode(s + '\0')); return buf;
  };
  // the block forms of the sorts and bsearch: the block's invoke (at +16) called with the block first, as top-level calls (libc's flat continuations)
  const invoke = (p, b) => p.memory.readPtr(b + 16);
  lib.heapsort_b = lib.mergesort_b = (p, c) => { const b = n(c, 3), fn = invoke(p, b); return ctx.flatCall(p, c, (function* () { yield* ctx.sortGen(p, n(c, 0), n(c, 1), n(c, 2), (x, y) => ({ fn, args: [b, x, y] })); return 0; })()); };
  lib.bsearch_b = (p, c) => {
    const key = n(c, 0), base = n(c, 1), count = n(c, 2), width = n(c, 3), b = n(c, 4), fn = invoke(p, b);
    return ctx.flatCall(p, c, (function* () { let lo = 0, hi = count - 1; while (lo <= hi) { const mid = (lo + hi) >> 1, r = Number(BigInt.asIntN(32, yield { fn, args: [b, key, base + mid * width] })); if (r === 0) return base + mid * width; if (r < 0) hi = mid - 1; else lo = mid + 1; } return 0; })());
  };
  // quick_exit: the at_quick_exit functions, last registered first, then _Exit (no atexit functions, no stream flush)
  const quick = [];
  lib.at_quick_exit = (p, c) => { quick.push(n(c, 0)); return 0; };
  lib.quick_exit = (p, c) => { while (quick.length) p.call(quick.pop(), []); throw new ProcessExit(s32(c, 0)); };

  // ---- signals: the name tables
  const table = texts => p => { const a = p.malloc(8 * texts.length); texts.forEach((t, i) => p.memory.writePtr(a + 8 * i, p.allocString(t))); return a; };
  data.sys_signame = table(SIGNAME); data.sys_siglist = table(SIGLIST);
  data.sys_errlist = table(ERRNO_TEXT); data.sys_nerr = p => { const a = p.malloc(4); p.memory.writeU32(a, ERRNO_TEXT.length); return a; };

  // ---- stdio: positions as offsets (fpos_t is an off_t), fgetln over a per-stream buffer, getw / putw (a native int), fmtcheck
  lib.fgetpos = (p, c) => { const at = call(p, lib.ftell, n(c, 0)); const v = typeof at === 'bigint' ? at : BigInt(at); if (BigInt.asIntN(64, v) < 0n) return -1; p.memory.write64(n(c, 1), v); return 0; };
  lib.fsetpos = (p, c) => call(p, lib.fseek, n(c, 0), p.memory.read64(n(c, 1)), 0);
  const lineBufs = new Map();
  lib.fgetln = (p, c) => {
    const f = n(c, 0), bytes = []; for (;;) { const ch = ctx.fileGetc(p, f); if (ch < 0) break; bytes.push(ch); if (ch === 10) break; }
    if (!bytes.length) { p.memory.writePtr(n(c, 1), 0); return 0; }
    let b = lineBufs.get(f); if (!b || b.size < bytes.length) { if (b) p.free(b.at); b = { at: p.malloc(Math.max(64, bytes.length)), size: Math.max(64, bytes.length) }; lineBufs.set(f, b); }
    p.memory.copyIn(b.at, Uint8Array.from(bytes)); p.memory.writePtr(n(c, 1), bytes.length); return b.at;
  };
  lib.getw = (p, c) => { const out = []; for (let i = 0; i < 4; i++) { const ch = ctx.fileGetc(p, n(c, 0)); if (ch < 0) return 0xffffffffn; out.push(ch); } return BigInt.asUintN(64, BigInt(new DataView(Uint8Array.from(out).buffer).getInt32(0, true))); };
  lib.putw = (p, c) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, s32(c, 0), true); return ctx.fileWrite(p, n(c, 1), b) < 0 ? -1 : 0; };
  // fmtcheck: fmt_suggested when it takes the same argument types, in order, as fmt_default; else fmt_default
  const argTypes = s => {
    const out = []; let i = 0;
    while (i < s.length) {
      if (s[i++] !== '%') continue; if (s[i] === '%') { i++; continue; }
      while ('#0- +\''.includes(s[i] ?? 'x')) i++;
      if (s[i] === '*') { out.push('int'); i++; } else while (/\d/.test(s[i] ?? '')) i++;
      if (s[i] === '.') { i++; if (s[i] === '*') { out.push('int'); i++; } else while (/\d/.test(s[i] ?? '')) i++; }
      let len = ''; while ('hlLqjzt'.includes(s[i] ?? 'x')) len += s[i++];
      const conv = s[i++]; if (conv === undefined) return null;
      if ('diouxXc'.includes(conv)) out.push((len === 'h' || len === 'hh' || len === '' ? 'int' : len === 'll' || len === 'q' ? 'quad' : len) + (conv === 'c' && len === 'l' ? 'wint' : ''));
      else if ('eEfFgGaA'.includes(conv)) out.push(len === 'L' ? 'ldouble' : 'double');
      else if (conv === 's') out.push(len === 'l' ? 'wstring' : 'string');
      else if (conv === 'p') out.push('pointer');
      else if (conv === 'n') out.push(`count${len}`);
      else if (conv === 'C') out.push('lwint'); else if (conv === 'S') out.push('wstring');
      else return null;
    }
    return out;
  };
  lib.fmtcheck = (p, c) => { const s = argTypes(p.readString(n(c, 0))), d = argTypes(p.readString(n(c, 1))); return s && d && s.length === d.length && s.every((t, i) => t === d[i]) ? n(c, 0) : n(c, 1); };

  // ---- string.h extras
  lib.memccpy = (p, c) => { const d = n(c, 0), src = n(c, 1), ch = u32(c, 2) & 0xff, len = n(c, 3), mem = p.memory; for (let i = 0; i < len; i++) { const b = mem.byte(src + i); mem.setByte(d + i, b); if (b === ch) return d + i + 1; } return 0; };
  lib.memmem = (p, c) => { const big = n(c, 0), bl = n(c, 1), lit = n(c, 2), ll = n(c, 3); if (!ll || ll > bl) return 0;   /* an empty needle: NULL, as Apple's */ const hay = p.memory.bytes(big, bl), ndl = p.memory.bytes(lit, ll);
    outer: for (let i = 0; i + ll <= bl; i++) { for (let j = 0; j < ll; j++) if (hay[i + j] !== ndl[j]) continue outer; return big + i; } return 0; };
  lib.timingsafe_bcmp = (p, c) => { const a = p.memory.bytes(n(c, 0), n(c, 2)), b = p.memory.bytes(n(c, 1), n(c, 2)); let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d ? 1 : 0; };
  lib.swab = (p, c) => { const src = n(c, 0), d = n(c, 1), len = n(c, 2) & ~1, b = p.memory.bytes(src, Math.max(0, len)).slice(); for (let i = 0; i + 1 < len; i += 2) { p.memory.setByte(d + i, b[i + 1]); p.memory.setByte(d + i + 1, b[i]); } };
  // strmode: the 11 characters ls prints ("drwxr-xr-x "), NUL-terminated
  lib.strmode = (p, c) => {
    const m = u32(c, 0), t = { 0o040000: 'd', 0o020000: 'c', 0o060000: 'b', 0o100000: '-', 0o120000: 'l', 0o140000: 's', 0o010000: 'p', 0o160000: 'w' }[m & 0o170000] ?? '?';
    const x = (on, special, lower, upper) => (special ? (on ? lower : upper) : on ? 'x' : '-');
    const s = t + (m & 0o400 ? 'r' : '-') + (m & 0o200 ? 'w' : '-') + x(m & 0o100, m & 0o4000, 's', 'S') + (m & 0o40 ? 'r' : '-') + (m & 0o20 ? 'w' : '-') + x(m & 0o10, m & 0o2000, 's', 'S')
      + (m & 0o4 ? 'r' : '-') + (m & 0o2 ? 'w' : '-') + x(m & 0o1, m & 0o1000, 't', 'T') + ' ';
    p.memory.copyIn(n(c, 1), enc.encode(s + '\0'));
  };
  const sigText = sig => (sig > 0 && sig < 32 ? `${SIGLIST[sig]}: ${sig}` : `Unknown signal: ${sig}`);   // Apple's: the description and the number
  lib.strsignal = (p, c) => { const t = sigText(s32(c, 0)); (ctx.sigText ??= new Map()); if (!ctx.sigText.has(t)) ctx.sigText.set(t, p.allocString(t)); return ctx.sigText.get(t); };
  lib.strsignal_r = (p, c) => { const sig = s32(c, 0), b = enc.encode(sigText(sig)), buf = n(c, 1), size = n(c, 2); if (size) { const k = Math.min(b.length, size - 1); p.memory.copyIn(buf, b.subarray(0, k)); p.memory.setByte(buf + k, 0); } return !(sig > 0 && sig < 32) ? E.INVAL : b.length >= size ? E.RANGE : 0; };

  // ---- Mach semaphores: a count and a FIFO of waiting threads. signal wakes the first waiter or adds one to the count; signal_all wakes every current
  // waiter; timedwait gives up with KERN_OPERATION_TIMED_OUT (49) at its deadline (the virtual clock); a waiter of a destroyed semaphore gets
  // KERN_TERMINATED; KERN_INVALID_NAME (15) for a name that is not a semaphore.
  const KERN = { SUCCESS: 0, INVALID_ARGUMENT: 4, INVALID_NAME: 15, TERMINATED: 37, NOT_WAITING: 48, TIMED_OUT: 49 };
  const semOf = name => { const e = ctx.machPorts?.entry(name); return e?.kind === 'semaphore' ? e : null; };
  lib.semaphore_create = (p, c) => { const policy = s32(c, 2), value = s32(c, 3); if (value < 0 || policy < 0 || policy > 1) return KERN.INVALID_ARGUMENT; p.memory.writeU32(n(c, 1), ctx.machPorts.named({ kind: 'semaphore', count: value, queue: [] })); return 0; };
  lib.semaphore_destroy = (p, c) => { const name = u32(c, 1), s = semOf(name); if (!s) return KERN.INVALID_NAME; for (const w of s.queue) w.destroyed = true; s.queue.length = 0; ctx.machPorts.drop(name); p.threads?.wake(); return 0; };
  const semWait = (p, c, name, deadline) => {
    const t = self(p);
    if (!t.semWait) { const s = semOf(name); if (!s) return KERN.INVALID_NAME; if (s.count > 0) { s.count--; return 0; } if (deadline <= p.threads.now()) return KERN.TIMED_OUT; t.semWait = { s, released: false, destroyed: false, deadline }; s.queue.push(t.semWait); }
    const w = t.semWait, got = p.threads.wait(c, () => w.released || w.destroyed || p.threads.now() >= w.deadline, { what: () => `a Mach semaphore (0x${name.toString(16)})`, deadline: w.deadline });
    if (got === BLOCKED) return BLOCKED;
    t.semWait = null; if (w.released) return 0; if (w.destroyed) return KERN.TERMINATED;
    w.s.queue.splice(w.s.queue.indexOf(w), 1); return KERN.TIMED_OUT;
  };
  const release = s => { const w = s.queue.shift(); if (w) w.released = true; else s.count++; };
  lib.semaphore_wait = (p, c) => semWait(p, c, u32(c, 0), Infinity);
  // mach_timespec_t { unsigned int tv_sec; clock_res_t tv_nsec; } by value in x1: a relative wait
  lib.semaphore_timedwait = (p, c) => { const t = self(p); if (!t.semWait && !semOf(u32(c, 0))) return KERN.INVALID_NAME; const at = t.semWait ? t.semWait.deadline : p.threads.now() + Number(c.x[1] & 0xffffffffn) * 1000 + Number(BigInt.asIntN(32, c.x[1] >> 32n)) / 1e6; return semWait(p, c, u32(c, 0), at); };
  lib.semaphore_signal = (p, c) => { const s = semOf(u32(c, 0)); if (!s) return KERN.INVALID_NAME; release(s); p.threads?.wake(); return 0; };
  lib.semaphore_signal_all = (p, c) => { const s = semOf(u32(c, 0)); if (!s) return KERN.INVALID_NAME; for (const w of s.queue.splice(0)) w.released = true; p.threads?.wake(); return 0; };
  lib.semaphore_signal_thread = (p, c) => {   // wake that thread if it waits on the semaphore (THREAD_NULL: any one waiter); KERN_NOT_WAITING otherwise
    const s = semOf(u32(c, 0)), th = u32(c, 1); if (!s) return KERN.INVALID_NAME; if (!th) { if (!s.queue.length) return KERN.NOT_WAITING; release(s); p.threads?.wake(); return 0; }
    const w = s.queue.find(x => [...p.threads.threads.values()].some(t => t.semWait === x && p.threadSelfPort?.(t.tid) === th)); if (!w) return KERN.NOT_WAITING; s.queue.splice(s.queue.indexOf(w), 1); w.released = true; p.threads.wake(); return 0;
  };
  lib.semaphore_wait_signal = (p, c) => { if (!self(p).semWait) { const r = lib.semaphore_signal(p, { x: [c.x[1]] }); if (r) return r; } return semWait(p, c, u32(c, 0), Infinity); };
  lib.semaphore_timedwait_signal = (p, c) => { if (!self(p).semWait) { const r = lib.semaphore_signal(p, { x: [c.x[1]] }); if (r) return r; } return lib.semaphore_timedwait(p, { ...c, x: [c.x[0], c.x[2]], jumpTo: undefined }); };

  // ---- the floating-point environment: the calling thread's FPCR and FPSR. Setting or clearing the flags, or a rounding mode, flush-to-zero or default-NaN,
  // arms the interpreter's precise floating-point mode (engine/fp-precise.js), which computes the flags and honours the modes from then on. A test of flags
  // the lab did not count (raised before that, or by a lab library function that computes in floating point: libm, strtod, the float conversions of printf and
  // scanf) stops by name (cpu.fpUnknown).
  const EXC = 0x9f, RMODE = 0xc00000n;
  const known = (c, mask) => { c.fpUnknown &= ~mask; };
  lib.fegetround = (p, c) => Number(c.fpcr & RMODE);
  lib.fesetround = (p, c) => { const r = BigInt(u32(c, 0)); if (r & ~RMODE) return 1; c.fpcr = (c.fpcr & ~RMODE) | r; if (r) c.armFpPrecise('fesetround'); return 0; };
  lib.feclearexcept = (p, c) => { const e = u32(c, 0) & EXC; c.fpsr &= ~BigInt(e); known(c, e); c.armFpPrecise('feclearexcept'); return 0; };
  lib.feraiseexcept = (p, c) => { const e = u32(c, 0) & EXC; c.fpsr |= BigInt(e); known(c, e); c.armFpPrecise('feraiseexcept'); return 0; };
  lib.fetestexcept = (p, c) => { const e = u32(c, 0) & EXC; c.fpFlagsKnown(e, `fetestexcept(0x${e.toString(16)})`); return Number(c.fpsr) & e; };
  lib.fegetexceptflag = (p, c) => { const e = u32(c, 1) & EXC; c.fpFlagsKnown(e, `fegetexceptflag(0x${e.toString(16)})`); p.memory.setUint16(n(c, 0), Number(c.fpsr) & e); return 0; };   // fexcept_t: unsigned short
  lib.fesetexceptflag = (p, c) => { const e = u32(c, 1) & EXC; c.fpsr = (c.fpsr & ~BigInt(e)) | (BigInt(p.memory.byte(n(c, 0)) | (p.memory.byte(n(c, 0) + 1) << 8)) & BigInt(e)); known(c, e); c.armFpPrecise('fesetexceptflag'); return 0; };
  // fenv_t { unsigned long long __fpsr; unsigned long long __fpcr; }; FE_DFL_ENV and FE_DFL_DISABLE_DENORMS_ENV (flush-to-zero) are data. Which saved flags
  // were not counted travels with the fenv_t's address.
  const envUnknown = new Map();
  const envAt = (p, a) => ({ fpsr: p.memory.read64(a), fpcr: p.memory.read64(a + 8), unknown: envUnknown.get(a) ?? 0 });
  data._FE_DFL_ENV = p => { const a = p.malloc(16); p.memory.fill(a, 0, 16); return a; };
  data._FE_DFL_DISABLE_DENORMS_ENV = p => { const a = p.malloc(16); p.memory.write64(a, 0n); p.memory.write64(a + 8, 0x1000000n); return a; };
  const install = (c, e, by) => { c.fpcr = e.fpcr & 0xffffffffn; c.fpsr = e.fpsr & 0xffffffffn; c.fpUnknown = e.unknown; c.armFpPrecise(by); };
  lib.fegetenv = (p, c) => { const a = n(c, 0); p.memory.write64(a, c.fpsr); p.memory.write64(a + 8, c.fpcr); if (c.fpUnknown) envUnknown.set(a, c.fpUnknown); else envUnknown.delete(a); return 0; };
  lib.fesetenv = (p, c) => { install(c, envAt(p, n(c, 0)), 'fesetenv'); return 0; };
  lib.feholdexcept = (p, c) => { lib.fegetenv(p, c); c.fpsr &= ~BigInt(EXC); known(c, EXC); c.armFpPrecise('feholdexcept'); return 0; };
  lib.feupdateenv = (p, c) => { const raised = c.fpsr & BigInt(EXC), unknownRaised = c.fpUnknown, why = c.fpUnknownWhy; install(c, envAt(p, n(c, 0)), 'feupdateenv'); c.fpsr |= raised; c.fpUnknown |= unknownRaised; if (unknownRaised) c.fpUnknownWhy = why; return 0; };

  // ---- search.h. The binary search tree (NetBSD's tsearch, unbalanced): node { key, left, right }; tsearch / tfind return the node (whose first field is
  // the key); tdelete returns the parent of the removed node (the old root's address when the root goes, as macOS). Comparisons and twalk's action run as top-level guest calls.
  const mem = p => p.memory;
  function* treeFind(p, key, rootp, compar, insert) {
    let at = rootp; if (!at) return 0;
    for (let node; (node = mem(p).readPtr(at)); ) {
      const r = Number(BigInt.asIntN(32, yield { fn: compar, args: [key, mem(p).readPtr(node)] })); if (r === 0) return node;
      at = node + (r < 0 ? 8 : 16);
    }
    if (!insert) return 0;
    const node = p.malloc(24); if (!node) return 0; mem(p).writePtr(node, key); mem(p).writePtr(node + 8, 0); mem(p).writePtr(node + 16, 0); mem(p).writePtr(at, node); return node;
  }
  lib.tsearch = (p, c) => ctx.flatCall(p, c, treeFind(p, n(c, 0), n(c, 1), n(c, 2), true));
  lib.tfind = (p, c) => ctx.flatCall(p, c, treeFind(p, n(c, 0), n(c, 1), n(c, 2), false));
  lib.tdelete = (p, c) => ctx.flatCall(p, c, (function* () {   // NetBSD's (Knuth's algorithm D): the parent is the root itself when the root goes
    const key = n(c, 0), compar = n(c, 2), m = mem(p); let rootp = n(c, 1);
    if (!rootp || !m.readPtr(rootp)) return 0;
    let parent = m.readPtr(rootp);
    for (;;) { const node = m.readPtr(rootp), r = Number(BigInt.asIntN(32, yield { fn: compar, args: [key, m.readPtr(node)] })); if (r === 0) break; parent = node; rootp = node + (r < 0 ? 8 : 16); if (!m.readPtr(rootp)) return 0; }
    const node = m.readPtr(rootp); let r = m.readPtr(node + 16), q = m.readPtr(node + 8);
    if (!q) q = r;
    else if (r) {
      if (!m.readPtr(r + 8)) { m.writePtr(r + 8, q); q = r; }
      else { for (q = m.readPtr(r + 8); m.readPtr(q + 8); q = m.readPtr(r + 8)) r = q; m.writePtr(r + 8, m.readPtr(q + 16)); m.writePtr(q + 8, m.readPtr(node + 8)); m.writePtr(q + 16, m.readPtr(node + 16)); }
    }
    p.free(node); m.writePtr(rootp, q); return parent;
  })());
  lib.twalk = (p, c) => ctx.flatCall(p, c, (function* () {   // preorder 0, postorder 1, endorder 2, leaf 3
    const action = n(c, 1), m = mem(p);
    function* walk(node, level) {
      const l = m.readPtr(node + 8), r = m.readPtr(node + 16);
      if (!l && !r) { yield { fn: action, args: [node, 3, level] }; return; }
      yield { fn: action, args: [node, 0, level] }; if (l) yield* walk(l, level + 1);
      yield { fn: action, args: [node, 1, level] }; if (r) yield* walk(r, level + 1);
      yield { fn: action, args: [node, 2, level] };
    }
    if (n(c, 0) && action) yield* walk(n(c, 0), 0);
  })());
  function* linear(p, c, add) {
    const key = n(c, 0), base = n(c, 1), nelp = n(c, 2), width = n(c, 3), compar = n(c, 4), count = Number(mem(p).read64(nelp));
    for (let i = 0; i < count; i++) if (Number(BigInt.asIntN(32, yield { fn: compar, args: [key, base + i * width] })) === 0) return base + i * width;
    if (!add) return 0;
    mem(p).copyIn(base + count * width, mem(p).bytes(key, width).slice()); mem(p).write64(nelp, BigInt(count + 1)); return base + count * width;
  }
  lib.lfind = (p, c) => ctx.flatCall(p, c, linear(p, c, false));
  lib.lsearch = (p, c) => ctx.flatCall(p, c, linear(p, c, true));
  lib.insque = (p, c) => { const e = n(c, 0), pred = n(c, 1), m = mem(p); if (!pred) { m.writePtr(e, 0); m.writePtr(e + 8, 0); return; } const next = m.readPtr(pred); m.writePtr(e, next); m.writePtr(e + 8, pred); m.writePtr(pred, e); if (next) m.writePtr(next + 8, e); };
  lib.remque = (p, c) => { const e = n(c, 0), m = mem(p), next = m.readPtr(e), prev = m.readPtr(e + 8); if (prev) m.writePtr(prev, next); if (next) m.writePtr(next + 8, prev); };
  // hsearch: the one table, keyed by the key strings' contents (hdestroy frees the keys, so they must come from malloc); ENTRY { char *key; void *data; } kept in the lab's memory (FIND 0, ENTER 1)
  let htab = null;
  lib.hcreate = (p, c) => { if (htab) return 0; htab = { cap: Math.max(1, n(c, 0)), map: new Map() }; return 1; };
  lib.hdestroy = p => { if (!htab) return; for (const a of htab.map.values()) { p.free(p.memory.readPtr(a)); p.free(a); } htab = null; };   // frees each key, as Apple's
  lib.hsearch = (p, c) => {
    if (!htab) { setErrno(p, E.INVAL); return 0; }
    const key = n(c, 0), action = s32(c, 2), k = p.readString(key), hit = htab.map.get(k); if (hit) return hit;
    if (action !== 1) { setErrno(p, 3); return 0; }   // ESRCH
    const a = p.malloc(16); mem(p).write64(a, c.x[0]); mem(p).write64(a + 8, c.x[1]); htab.map.set(k, a); return a;
  };

  // ---- getopt (FreeBSD's, with Apple's messages on stderr); optarg, optind, opterr, optopt and optreset are the lab's data, which the program's
  // references bind to
  const cell = (p, v, size = 4) => { const a = p.malloc(8); p.memory.write64(a, BigInt(v)); return a; };
  // <time.h>: getdate's error code, 0 until getdate fails (getdate itself is not provided: a call stops by name)
  data.getdate_err = p => cell(p, 0);
  // ONC RPC's globals (<rpc/auth.h>, <rpc/clnt.h>, <rpc/svc.h>): the null credential, the last client-creation error and the service descriptor set,
  // all zero as in a process that has not used RPC (sizes 24, 16 and 128 bytes, as the SDK's headers; the RPC functions are not provided)
  const zeros = size => p => { const a = p.malloc(size); p.memory.fill(a, 0, size); return a; };
  data._null_auth = zeros(24); data.rpc_createerr = zeros(16); data.svc_fdset = zeros(128);
  data.optind = p => (ctx.optind ??= cell(p, 1)); data.opterr = p => (ctx.opterr ??= cell(p, 1)); data.optopt = p => (ctx.optopt ??= cell(p, 0)); data.optreset = p => (ctx.optreset ??= cell(p, 0)); data.optarg = p => (ctx.optarg ??= cell(p, 0, 8));
  let place = 0;
  lib.getopt = (p, c) => {
    const m = p.memory, argc = s32(c, 0), argv = n(c, 1), ostr = n(c, 2), ind = data.optind(p), err = data.opterr(p), opt = data.optopt(p), rst = data.optreset(p), arg = data.optarg(p);
    const optind = () => m.int32(ind), setInd = v => m.writeU32(ind, v >>> 0), byte = a => (a ? m.byte(a) : 0), chr = ch => { for (let a = ostr; m.byte(a); a++) if (m.byte(a) === ch) return a; return 0; };
    const complain = text => { if (m.int32(err) && m.byte(ostr) !== 58) ctx.fileWrite(p, errFile || ctx.stdFiles(p)[2], enc.encode(`${ctx.prognameStr ? p.readString(ctx.prognameStr) : ''}: ${text} -- ${String.fromCharCode(m.byte(opt))}\n`)); };
    let o;
    if (m.int32(rst) || !byte(place)) {
      m.writeU32(rst, 0);
      if (optind() >= argc) { place = 0; return -1; }
      place = m.readPtr(argv + 8 * optind()); if (byte(place++) !== 45) { place = 0; return -1; }
      o = byte(place++); m.writeU32(opt, o);
      if (o === 45 && !byte(place)) { setInd(optind() + 1); place = 0; return -1; }
      if (o === 0) { place = 0; if (!chr(45)) return -1; o = 45; m.writeU32(opt, o); }
    } else { o = byte(place++); m.writeU32(opt, o); }
    const oli = o === 58 ? 0 : chr(o);
    if (!oli) { if (!byte(place)) setInd(optind() + 1); complain('illegal option'); return 63; }
    if (m.byte(oli + 1) !== 58) { m.writePtr(arg, 0); if (!byte(place)) setInd(optind() + 1); }
    else {
      if (byte(place)) m.writePtr(arg, place);
      else if (m.byte(oli + 2) === 58) m.writePtr(arg, 0);
      else if (argc > optind() + 1) { setInd(optind() + 1); m.writePtr(arg, m.readPtr(argv + 8 * optind())); }
      else { setInd(optind() + 2); place = 0; if (m.byte(ostr) === 58) return 58;   /* the argument is missing: optind passes argc, as macOS's */ if (m.int32(err)) ctx.fileWrite(p, errFile || ctx.stdFiles(p)[2], enc.encode(`${ctx.prognameStr ? p.readString(ctx.prognameStr) : ''}: option requires an argument -- ${String.fromCharCode(o)}\n`)); return 63; }
      place = 0; setInd(optind() + 1);
    }
    return o;
  };

  // ---- signals: libsystem/signals.js has the masks, the waits and the delivery; here the names
  const maskOf = p => p.threads?.current ?? (ctx.mainThreadState ??= {}), bitOf = sig => 1 << (sig - 1), validSig = sig => sig >= 1 && sig <= 31;
  lib.sigismember = (p, c) => { const sig = s32(c, 1); if (!validSig(sig)) return setErrno(p, E.INVAL); return (p.memory.readU32(n(c, 0)) >>> (sig - 1)) & 1; };
  lib.psignal = (p, c) => { const sig = u32(c, 0), s = n(c, 1) ? p.readString(n(c, 1)) : ''; ctx.write?.(2, enc.encode(`${s ? s + ': ' : ''}${sig < 32 ? SIGLIST[sig] : 'Unknown signal'}\n`)); };

  // ---- odds and ends: the 64-bit stat names (struct stat64 is the arm64 struct stat), the descriptor table size (RLIMIT_NOFILE's soft limit, below the device's kern.maxfilesperproc), the
  // locale forms whose locale argument comes first (C-locale functions, as libsystem/locale.js's), atof_l and friends (the locale last)
  for (const [a, b] of [['stat64', 'stat'], ['lstat64', 'lstat'], ['fstat64', 'fstat'], ['statfs64', 'statfs'], ['fstatfs64', 'fstatfs']]) if (lib[b]) lib[a] = lib[b];
  lib.getdtablesize = p => { const at = p.malloc(16); try { call(p, lib.getrlimit, 8, at); return Number(p.memory.read64(at)); } finally { p.free(at); } };
  const dropArg = (fn, index) => (p, c) => { for (let i = index; i < 7; i++) c.x[i] = c.x[i + 1]; return lib[fn](p, c); };
  for (const [name, fn, index] of [['vprintf_l', 'vprintf', 0], ['vfprintf_l', 'vfprintf', 1], ['vsprintf_l', 'vsprintf', 1], ['dprintf_l', 'dprintf', 1], ['vdprintf_l', 'vdprintf', 1], ['vfscanf_l', 'vfscanf', 1], ['vscanf_l', 'vscanf', 0]]) if (lib[fn]) lib[name] = dropArg(fn, index);
  for (const [name, fn] of [['atof_l', 'atof'], ['atoi_l', 'atoi'], ['atol_l', 'atol'], ['atoll_l', 'atoll'], ['strtoq_l', 'strtoll'], ['strtouq_l', 'strtoull']]) if (lib[fn]) lib[name] = lib[fn];

  // ---- scandir: the directory's entries, chosen by select (if any), copied into malloc'ed dirents, sorted by compar (if any); alphasort compares names
  const DIRENT_NAME = 21;
  function* scan(p, pathPtr, listOut, select, compar) {
    const d = call(p, lib.opendir, pathPtr); if (!d) return -1;
    const kept = [];
    for (;;) {
      const e = call(p, lib.readdir, d); if (!e) break;
      if (select) { const r = Number(BigInt.asIntN(32, yield { fn: select.fn, args: [...select.pre, e] })); if (!r) continue; }
      const len = p.memory.cString(e + DIRENT_NAME).length, size = (DIRENT_NAME + len + 1 + 3) & ~3, copy = p.malloc(size);
      p.memory.copyIn(copy, p.memory.bytes(e, DIRENT_NAME + len + 1).slice()); p.memory.setUint16(copy + 16, size); p.memory.setUint16(copy + 18, len); kept.push(copy);
    }
    call(p, lib.closedir, d);
    const arr = p.malloc(8 * Math.max(1, kept.length)); kept.forEach((a, i) => p.memory.writePtr(arr + 8 * i, a));
    if (compar && kept.length > 1) yield* ctx.sortGen(p, arr, kept.length, 8, (x, y) => ({ fn: compar.fn, args: [...compar.pre, x, y] }));
    p.memory.writePtr(listOut, arr); return kept.length;
  }
  const fnArg = v => (v ? { fn: v, pre: [] } : null), blockArg = (p, b) => (b ? { fn: invoke(p, b), pre: [b] } : null);
  lib.scandir = lib['scandir$INODE64'] = (p, c) => ctx.flatCall(p, c, scan(p, n(c, 0), n(c, 1), fnArg(n(c, 2)), fnArg(n(c, 3))));
  lib.scandir_b = lib['scandir_b$INODE64'] = (p, c) => ctx.flatCall(p, c, scan(p, n(c, 0), n(c, 1), blockArg(p, n(c, 2)), blockArg(p, n(c, 3))));
  lib.alphasort = lib['alphasort$INODE64'] = (p, c) => { const a = p.memory.cString(p.memory.readPtr(n(c, 0)) + DIRENT_NAME), b = p.memory.cString(p.memory.readPtr(n(c, 1)) + DIRENT_NAME); for (let i = 0; ; i++) { const x = a[i] ?? 0, y = b[i] ?? 0; if (x !== y || !x) return BigInt.asUintN(64, BigInt(x - y)); } };

  // ---- stdio's unlocked forms (the lab's streams take no lock: the same calls), fpurge (the lab's streams are unbuffered, so only bytes pushed back with
  // ungetc are pending: what a buffered stream had read ahead stays readable, named as 'stdio buffering'), setbuffer (setvbuf with a buffer or none: tolerated as 'stdio buffering', as setvbuf), ctermid_r (the controlling terminal's path)
  for (const name of ['feof', 'ferror', 'clearerr', 'fileno']) lib[`${name}_unlocked`] = (p, c) => lib[name](p, c);
  lib.getchar_unlocked = (p, c) => lib.getchar(p, c);
  lib.fpurge = (p, c) => { const f = n(c, 0); if (!f) return setErrno(p, E.BADF); const s = ctx.fileOf?.(p, f); if (s) s.ungot = []; tolerate(p, 'stdio buffering'); return 0; };   // a buffered stream would also drop what it had read ahead
  lib.setbuffer = p => { tolerate(p, 'stdio buffering'); };
  lib.ctermid_r = (p, c) => { const buf = n(c, 0); if (!buf) return 0; p.memory.copyIn(buf, enc.encode('/dev/tty\0')); return buf; };

  // ---- byte order (the exported forms of the arpa/inet.h macros) and the IPv6 address constants of netinet6/in6.h
  const swap32 = v => (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0, swap16 = v => ((v & 0xff) << 8) | ((v >>> 8) & 0xff);
  lib.htonl = lib.ntohl = (p, c) => swap32(u32(c, 0)); lib.htons = lib.ntohs = (p, c) => swap16(u32(c, 0) & 0xffff);
  for (const [name, bytes] of [['in6addr_any', []], ['in6addr_loopback', [[15, 1]]], ['in6addr_nodelocal_allnodes', [[0, 0xff], [1, 0x01], [15, 1]]], ['in6addr_linklocal_allnodes', [[0, 0xff], [1, 0x02], [15, 1]]],
    ['in6addr_linklocal_allrouters', [[0, 0xff], [1, 0x02], [15, 2]]], ['in6addr_linklocal_allv2routers', [[0, 0xff], [1, 0x02], [15, 0x16]]]]) {
    data[name] = p => { const a = p.malloc(16); p.memory.fill(a, 0, 16); for (const [i, v] of bytes) p.memory.setByte(a + i, v); return a; };
  }
  // ---- the classful network helpers of arpa/inet.h (BSD's inet_network.c, inet_makeaddr.c, inet_lnaof.c, inet_netof.c): host byte order in and out,
  // inet_makeaddr answering a struct in_addr in network order
  lib.inet_network = (p, c) => {
    const t = p.memory.cString(n(c, 0)), parts = []; let i = 0;
    for (;;) {
      let val = 0, base = 10, digit = false;
      if (t[i] === 0x30) { digit = true; base = 8; i++; }
      if (t[i] === 0x78 || t[i] === 0x58) { base = 16; i++; }
      for (; i < t.length; i++) {
        const ch = t[i], dec = ch >= 0x30 && ch <= 0x39, hex = (ch | 0x20) >= 0x61 && (ch | 0x20) <= 0x66;
        if (dec) { if (base === 8 && ch >= 0x38) return 0xffffffff; val = val * base + ch - 0x30; digit = true; continue; }
        if (base === 16 && hex) { val = val * 16 + (ch | 0x20) - 0x61 + 10; digit = true; continue; }
        break;
      }
      if (!digit || parts.length >= 4 || val > 0xff) return 0xffffffff;
      parts.push(val);
      if (t[i] === 0x2e) { i++; continue; }
      if (i < t.length && ![0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d].includes(t[i])) return 0xffffffff;
      break;
    }
    return parts.reduce((v, x) => ((v << 8) | x) >>> 0, 0);
  };
  lib.inet_makeaddr = (p, c) => { const net = u32(c, 0), host = u32(c, 1), addr = net < 128 ? (net << 24) | (host & 0xffffff) : net < 65536 ? (net << 16) | (host & 0xffff) : net < 16777216 ? (net << 8) | (host & 0xff) : net | host; return swap32(addr >>> 0); };
  const classOf = i => (i & 0x80000000) === 0 ? 'A' : (i & 0xc0000000) >>> 0 === 0x80000000 ? 'B' : 'C';
  lib.inet_lnaof = (p, c) => { const i = swap32(u32(c, 0)), k = classOf(i); return (k === 'A' ? i & 0xffffff : k === 'B' ? i & 0xffff : i & 0xff) >>> 0; };
  lib.inet_netof = (p, c) => { const i = swap32(u32(c, 0)), k = classOf(i); return k === 'A' ? i >>> 24 : k === 'B' ? i >>> 16 : i >>> 8; };

  // ---- the process's group, session and supplementary groups, as the kernel answers sysctl KERN_PROC_PID (libsystem/mach.js kinfoProc): a launched app leads
  // its own process group and session (e_pgid = its pid, assumed, NOT YET MEASURED on a device), its one group the device's gid (cr_ngroups = 1, libsystem/device.js)
  const ownPid = (p, pid) => pid === 0 || pid === p.pid;
  lib.getpgrp = p => p.pid;
  lib.getpgid = lib.getsid = (p, c) => (ownPid(p, s32(c, 0)) ? p.pid : setErrno(p, E.SRCH));
  lib.getgroups = (p, c) => { const size = s32(c, 0); if (size === 0) return 1; if (size < 1) return setErrno(p, E.INVAL); p.memory.writeU32(n(c, 1), ctx.device.gid); return 1; };
}
