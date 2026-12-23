// libSystem's C library at the symbol boundary (libsystem_c, libsystem_malloc, libsystem_platform, libsystem_kernel's file calls): lab functions the guest
// calls through real-code stubs. Layouts are Darwin arm64's (FILE, jmp_buf, _RuneLocale, struct stat, struct timespec). Anything not here is an unresolved
// import that stops by name when called.
import { APKError } from '../engine/apk-error.js';
import { formatC, slots, varargs, latinToBytes } from './format.js';
import { parseCFloat, roundBinary, bitsToNumber, BINARY32, BINARY64 } from '../engine/strtod.js';

export class ProcessExit extends Error { constructor(status) { super(`exit(${status})`); this.status = status; } }

export const E = { PERM: 1, NOENT: 2, SRCH: 3, INTR: 4, IO: 5, BADF: 9, DEADLK: 11, NOMEM: 12, ACCES: 13, FAULT: 14, BUSY: 16, EXIST: 17, NOTDIR: 20, ISDIR: 21, INVAL: 22, MFILE: 24, NOTTY: 25, SPIPE: 29, PIPE: 32, RANGE: 34, AGAIN: 35, NOTSUP: 45, TIMEDOUT: 60, NOSYS: 78, OVERFLOW: 84 };
// strerror(3) text for 0..107 (ELAST), as macOS 27.2 prints it (tests/src/strerror.c, tests/expected/strerror.stdout); any other value is "Unknown error: N"
export const ERRNO_TEXT = ["Undefined error: 0", "Operation not permitted", "No such file or directory", "No such process", "Interrupted system call", "Input/output error", "Device not configured", "Argument list too long", "Exec format error", "Bad file descriptor", "No child processes", "Resource deadlock avoided", "Cannot allocate memory", "Permission denied", "Bad address", "Block device required", "Resource busy", "File exists", "Cross-device link", "Operation not supported by device", "Not a directory", "Is a directory", "Invalid argument", "Too many open files in system", "Too many open files", "Inappropriate ioctl for device", "Text file busy", "File too large", "No space left on device", "Illegal seek", "Read-only file system", "Too many links", "Broken pipe", "Numerical argument out of domain", "Result too large", "Resource temporarily unavailable", "Operation now in progress", "Operation already in progress", "Socket operation on non-socket", "Destination address required", "Message too long", "Protocol wrong type for socket", "Protocol not available", "Protocol not supported", "Socket type not supported", "Operation not supported", "Protocol family not supported", "Address family not supported by protocol family", "Address already in use", "Can't assign requested address", "Network is down", "Network is unreachable", "Network dropped connection on reset", "Software caused connection abort", "Connection reset by peer", "No buffer space available", "Socket is already connected", "Socket is not connected", "Can't send after socket shutdown", "Too many references: can't splice", "Operation timed out", "Connection refused", "Too many levels of symbolic links", "File name too long", "Host is down", "No route to host", "Directory not empty", "Too many processes", "Too many users", "Disc quota exceeded", "Stale NFS file handle", "Too many levels of remote in path", "RPC struct is bad", "RPC version wrong", "RPC prog. not avail", "Program version wrong", "Bad procedure for program", "No locks available", "Function not implemented", "Inappropriate file type or format", "Authentication error", "Need authenticator", "Device power is off", "Device error", "Value too large to be stored in data type", "Bad executable (or shared library)", "Bad CPU type in executable", "Shared library version mismatch", "Malformed Mach-o file", "Operation canceled", "Identifier removed", "No message of desired type", "Illegal byte sequence", "Attribute not found", "Bad message", "EMULTIHOP (Reserved)", "No message available on STREAM", "ENOLINK (Reserved)", "No STREAM resources", "Not a STREAM", "Protocol error", "STREAM ioctl timeout", "Operation not supported on socket", "Policy not found", "State not recoverable", "Previous owner died", "Interface output queue is full", "Capabilities insufficient"];

// an argument as a Number. Pointers lose their top byte (Top Byte Ignore, engine/cpu.js TBI): the userspace libc the lab stands in for reads through tagged
// pointers like any load. (xnu's system calls would refuse a tagged buffer with EFAULT; the lab's file and mach calls accept it: a known difference.)
import { fpHostCall } from './fp-host.js';
import { C as CTYPE_C, UTF8 as CTYPE_UTF8 } from './ctype-tables.js';
export const n = (c, i) => Number(c.x[i] & 0x00ffffffffffffffn);
export const s32 = (c, i) => Number(BigInt.asIntN(32, c.x[i]));
export const u32 = (c, i) => Number(c.x[i] & 0xffffffffn);
export const setErrno = (p, value) => { p.memory.writeU32(p.errnoAddress, value); return -1; };

export function addLibc(lib, data, ctx) {
  const enc = new TextEncoder();
  const bytesOf = (p, ptr, max = Infinity) => { const all = p.memory.cString(ptr, Infinity); return max < all.length ? all.subarray(0, max) : all; };
  const strOf = (p, ptr) => p.readString(ptr);
  const fmtOpts = p => ({ readString: (ptr, max) => bytesOf(p, ptr, max ?? Infinity), readWide: (ptr, max) => { const out = []; for (let a = ptr; out.length < (max ?? Infinity); a += 4) { const cp = p.memory.readU32(a); if (!cp) break; out.push(cp); } return out; }, storeCount: (at, count, size) => p.memory.write(at, BigInt(count), size) , wide: ctx.ctypeUtf8?.(p) ? 'utf8' : 'c' });
  const format = (p, fmtPtr, args) => latinToBytes(formatC(p.memory.cString(fmtPtr, Infinity), args, fmtOpts(p)));

  // ---- memory and strings (the guest's own bytes; nothing is decoded)
  lib.memcpy = lib.memmove = (p, c) => { const d = n(c, 0), s = n(c, 1), len = n(c, 2); if (len) p.memory.move(d, s, len); return d; };
  lib.__memcpy_chk = lib.__memmove_chk = (p, c) => { const d = n(c, 0), s = n(c, 1), len = n(c, 2), room = c.x[3]; if (BigInt(len) > room) throw new APKError(`__memcpy_chk: ${len} bytes into a ${room}-byte object (buffer overflow detected)`, { kind: 'libsystem-chk' }); if (len) p.memory.move(d, s, len); return d; };
  lib.bcopy = (p, c) => { const len = n(c, 2); if (len) p.memory.move(n(c, 1), n(c, 0), len); };
  lib.memset = lib.__memset_chk = (p, c) => { const len = n(c, 2); if (len) p.memory.fill(n(c, 0), u32(c, 1) & 0xff, len); return c.x[0]; };
  lib.memset_s = (p, c) => { const room = n(c, 1), len = n(c, 3); if (len > room) { if (room) p.memory.fill(n(c, 0), u32(c, 2) & 0xff, room); return E.OVERFLOW; } if (len) p.memory.fill(n(c, 0), u32(c, 2) & 0xff, len); return 0; };
  lib.bzero = lib.__bzero = (p, c) => { const len = n(c, 1); if (len) p.memory.fill(n(c, 0), 0, len); };
  lib.memset_pattern4 = lib.memset_pattern8 = lib.memset_pattern16 = (p, c, k) => { };
  for (const [name, w] of [['memset_pattern4', 4], ['memset_pattern8', 8], ['memset_pattern16', 16]]) lib[name] = (p, c) => { const pat = p.memory.bytes(n(c, 1), w).slice(), d = n(c, 0), len = n(c, 2), buf = new Uint8Array(len); for (let i = 0; i < len; i++) buf[i] = pat[i % w]; if (len) p.memory.copyIn(d, buf); };
  lib.memcmp = lib.bcmp = (p, c) => { const len = n(c, 2); if (!len) return 0; const a = p.memory.bytes(n(c, 0), len), b = p.memory.bytes(n(c, 1), len); for (let i = 0; i < len; i++) if (a[i] !== b[i]) return BigInt.asUintN(64, BigInt(a[i] - b[i])); return 0; };
  lib.memchr = (p, c) => { const len = n(c, 2), at = n(c, 0), ch = u32(c, 1) & 0xff; if (!len) return 0; const b = p.memory.bytes(at, len); const i = b.indexOf(ch); return i < 0 ? 0 : at + i; };
  // C strings are read whole (cString(at, Infinity)), as libc reads them: the engine's default 1 MiB bound (engine/memory.js, for the lab's own name lookups)
  // made strdup of a long string (a big screen's frame text) fault.
  // strlen and strcmp read the bytes in place (no view per string): objc's string-keyed tables call strcmp millions of times while an app with thousands of
  // classes starts (tools/startup-profile.mjs). The same answers and the same faults as through memory.cString: a bad start address, or no NUL before the end
  const unterminated = (mem, address, at) => mem.fault(address, mem.size - at, 'unterminated string read');
  lib.strlen = (p, c) => { const mem = p.memory, u8 = mem.u8, size = mem.size, address = n(c, 0), at = mem.check(address, 1, 'read'); let i = at; while (i < size && u8[i] !== 0) i++; if (i >= size) unterminated(mem, address, at); return i - at; };
  lib.strnlen = (p, c) => { const at = n(c, 0), max = n(c, 1); let i = 0; while (i < max && p.memory.byte(at + i)) i++; return i; };
  const cmp = (a, b, len = Infinity) => { for (let i = 0; i < len; i++) { const x = a[i] ?? 0, y = b[i] ?? 0; if (x !== y) return x - y; if (!x) return 0; } return 0; };
  const ret = v => BigInt.asUintN(64, BigInt(v));
  lib.strcmp = (p, c) => {
    const mem = p.memory, u8 = mem.u8, size = mem.size, pa = n(c, 0), pb = n(c, 1), a0 = mem.check(pa, 1, 'read'), b0 = mem.check(pb, 1, 'read');
    for (let a = a0, b = b0; ; a++, b++) {
      if (a >= size) unterminated(mem, pa, a0); if (b >= size) unterminated(mem, pb, b0);
      const x = u8[a], y = u8[b]; if (x !== y) return ret(x - y); if (x === 0) return 0n;
    }
  };
  lib.strncmp = (p, c) => { const len = n(c, 2); if (!len) return 0; return ret(cmp(bytesOf(p, n(c, 0), len), bytesOf(p, n(c, 1), len), len)); };
  const lower = b => b >= 65 && b <= 90 ? b + 32 : b;
  lib.strcasecmp = (p, c) => ret(cmp(p.memory.cString(n(c, 0), Infinity).map(lower), p.memory.cString(n(c, 1), Infinity).map(lower)));
  lib.strncasecmp = (p, c) => { const len = n(c, 2); if (!len) return 0; return ret(cmp(bytesOf(p, n(c, 0), len).map(lower), bytesOf(p, n(c, 1), len).map(lower), len)); };
  lib.strcpy = lib.__strcpy_chk = lib.stpcpy = (p, c) => { const s = p.memory.cString(n(c, 1), Infinity).slice(), d = n(c, 0); p.memory.copyIn(d, s); p.memory.setByte(d + s.length, 0); return d; };
  lib.stpcpy = (p, c) => { const s = p.memory.cString(n(c, 1), Infinity).slice(), d = n(c, 0); p.memory.copyIn(d, s); p.memory.setByte(d + s.length, 0); return d + s.length; };
  lib.strncpy = lib.__strncpy_chk = (p, c) => { const d = n(c, 0), len = n(c, 2), s = bytesOf(p, n(c, 1), len).slice(), buf = new Uint8Array(len); buf.set(s); if (len) p.memory.copyIn(d, buf); return d; };
  lib.strlcpy = lib.__strlcpy_chk = (p, c) => { const d = n(c, 0), size = n(c, 2), s = p.memory.cString(n(c, 1), Infinity).slice(); if (size) { const k = Math.min(s.length, size - 1); p.memory.copyIn(d, s.subarray(0, k)); p.memory.setByte(d + k, 0); } return s.length; };
  lib.strlcat = lib.__strlcat_chk = (p, c) => { const d = n(c, 0), size = n(c, 2), s = p.memory.cString(n(c, 1), Infinity).slice(); let dl = 0; while (dl < size && p.memory.byte(d + dl)) dl++; if (dl === size) return size + s.length; const k = Math.min(s.length, size - dl - 1); p.memory.copyIn(d + dl, s.subarray(0, k)); p.memory.setByte(d + dl + k, 0); return dl + s.length; };
  lib.strcat = lib.__strcat_chk = (p, c) => { const d = n(c, 0), dl = p.memory.cString(d, Infinity).length, s = p.memory.cString(n(c, 1), Infinity).slice(); p.memory.copyIn(d + dl, s); p.memory.setByte(d + dl + s.length, 0); return d; };
  lib.strncat = lib.__strncat_chk = (p, c) => { const d = n(c, 0), dl = p.memory.cString(d, Infinity).length, s = bytesOf(p, n(c, 1), n(c, 2)).slice(); p.memory.copyIn(d + dl, s); p.memory.setByte(d + dl + s.length, 0); return d; };
  // stpncpy: copies at most len bytes, pads with NULs, returns the end of the copied string (or dst + len when it was cut)
  lib.stpncpy = lib.__stpncpy_chk = (p, c) => { const d = n(c, 0), len = n(c, 2), s = bytesOf(p, n(c, 1), len).slice(), buf = new Uint8Array(len); buf.set(s); if (len) p.memory.copyIn(d, buf); return d + Math.min(s.length, len); };
  lib.strchrnul = (p, c) => { const at = n(c, 0), ch = u32(c, 1) & 0xff, s = p.memory.cString(at, Infinity); if (ch === 0) return at + s.length; const i = s.indexOf(ch); return at + (i < 0 ? s.length : i); };
  lib.strchr = (p, c) => { const at = n(c, 0), ch = u32(c, 1) & 0xff, s = p.memory.cString(at, Infinity); if (ch === 0) return at + s.length; const i = s.indexOf(ch); return i < 0 ? 0 : at + i; };
  lib.strrchr = (p, c) => { const at = n(c, 0), ch = u32(c, 1) & 0xff, s = p.memory.cString(at, Infinity); if (ch === 0) return at + s.length; const i = s.lastIndexOf(ch); return i < 0 ? 0 : at + i; };
  const find = (hay, needle) => { outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; } return -1; };
  lib.strstr = (p, c) => { const at = n(c, 0), i = find(p.memory.cString(at, Infinity), p.memory.cString(n(c, 1), Infinity)); return i < 0 ? 0 : at + i; };
  lib.strnstr = (p, c) => { const at = n(c, 0), i = find(bytesOf(p, at, n(c, 2)), p.memory.cString(n(c, 1), Infinity)); return i < 0 ? 0 : at + i; };
  lib.strcasestr = (p, c) => { const at = n(c, 0), i = find(p.memory.cString(at, Infinity).map(lower), p.memory.cString(n(c, 1), Infinity).map(lower)); return i < 0 ? 0 : at + i; };
  lib.strspn = (p, c) => { const s = p.memory.cString(n(c, 0), Infinity), set = new Set(p.memory.cString(n(c, 1), Infinity)); let i = 0; while (i < s.length && set.has(s[i])) i++; return i; };
  lib.strcspn = (p, c) => { const s = p.memory.cString(n(c, 0), Infinity), set = new Set(p.memory.cString(n(c, 1), Infinity)); let i = 0; while (i < s.length && !set.has(s[i])) i++; return i; };
  lib.strpbrk = (p, c) => { const at = n(c, 0), s = p.memory.cString(at, Infinity), set = new Set(p.memory.cString(n(c, 1), Infinity)); for (let i = 0; i < s.length; i++) if (set.has(s[i])) return at + i; return 0; };
  lib.strdup = (p, c) => { const s = p.memory.cString(n(c, 0), Infinity).slice(), d = p.malloc(s.length + 1); p.memory.copyIn(d, s); p.memory.setByte(d + s.length, 0); return d; };
  lib.strndup = (p, c) => { const s = bytesOf(p, n(c, 0), n(c, 1)).slice(), d = p.malloc(s.length + 1); p.memory.copyIn(d, s); p.memory.setByte(d + s.length, 0); return d; };
  const tok = (p, start, delimAt, savePtr) => {
    const mem = p.memory, delims = new Set(mem.cString(delimAt, Infinity)); let at = start || mem.readPtr(savePtr); if (!at) return 0;
    while (mem.byte(at) && delims.has(mem.byte(at))) at++;
    if (!mem.byte(at)) { mem.writePtr(savePtr, 0); return 0; }
    let end = at; while (mem.byte(end) && !delims.has(mem.byte(end))) end++;
    if (mem.byte(end)) { mem.setByte(end, 0); mem.writePtr(savePtr, end + 1); } else mem.writePtr(savePtr, 0);
    return at;
  };
  lib.strtok_r = (p, c) => tok(p, n(c, 0), n(c, 1), n(c, 2));
  lib.strtok = (p, c) => { ctx.strtokSave ??= p.malloc(8); return tok(p, n(c, 0), n(c, 1), ctx.strtokSave); };
  lib.strsep = (p, c) => { const mem = p.memory, sp = n(c, 0), s = mem.readPtr(sp); if (!s) return 0; const delims = new Set(mem.cString(n(c, 1), Infinity)); let e = s; while (mem.byte(e) && !delims.has(mem.byte(e))) e++; if (mem.byte(e)) { mem.setByte(e, 0); mem.writePtr(sp, e + 1); } else mem.writePtr(sp, 0); return s; };
  const errText = e => (e >= 0 && e < ERRNO_TEXT.length ? ERRNO_TEXT[e] : undefined) ?? `Unknown error: ${e}`;
  lib.strerror = (p, c) => { const e = s32(c, 0); ctx.strerror ??= new Map(); if (!ctx.strerror.has(e)) ctx.strerror.set(e, p.allocString(errText(e))); return ctx.strerror.get(e); };
  lib.strerror_r = (p, c) => {   // as macOS: an unknown value writes "Unknown error: N" and returns EINVAL; a short buffer gets the text cut to fit (NUL-terminated) and ERANGE
    const e = s32(c, 0), t = enc.encode(errText(e)), d = n(c, 1), size = n(c, 2), known = e >= 0 && e < ERRNO_TEXT.length;
    if (size === 0) return E.RANGE;
    const k = Math.min(t.length, size - 1); p.memory.copyIn(d, t.subarray(0, k)); p.memory.setByte(d + k, 0);
    return k < t.length ? E.RANGE : known ? 0 : E.INVAL;
  };
  lib.__error = (p) => p.errnoAddress;
  // wcscmp / wcsncmp: wide characters compared as unsigned 32-bit values (FreeBSD's, which Darwin's libc is), the sign of the first difference
  const wcmp = (p, a, b, max) => { for (let i = 0; i < max; i++) { const x = p.memory.readU32(a + 4 * i), y = p.memory.readU32(b + 4 * i); if (x !== y) return x < y ? -1 : 1; if (!x) return 0; } return 0; };
  lib.wcscmp = (p, c) => wcmp(p, n(c, 0), n(c, 1), Infinity);
  lib.wcsncmp = (p, c) => wcmp(p, n(c, 0), n(c, 1), n(c, 2));
  lib.wcslen = (p, c) => { let i = 0; while (p.memory.readU32(n(c, 0) + 4 * i)) i++; return i; };

  // ---- malloc (libsystem_malloc)
  lib.malloc = (p, c) => p.malloc(n(c, 0));
  lib.calloc = (p, c) => { const size = n(c, 0) * n(c, 1), at = p.malloc(size); if (size) p.memory.fill(at, 0, size); return at; };
  lib.free = (p, c) => { p.free(n(c, 0)); };
  const realloc = (p, ptr, size) => { if (!ptr) return p.malloc(size); if (!size) { p.free(ptr); return p.malloc(0); } const old = p.usableSize(ptr); if (size <= old) return ptr; const at = p.malloc(size); p.memory.move(at, ptr, old); p.free(ptr); return at; };
  lib.realloc = lib.reallocf = (p, c) => realloc(p, n(c, 0), n(c, 1));
  lib.valloc = (p, c) => p.malloc(n(c, 0), 0x4000);
  lib.aligned_alloc = (p, c) => p.malloc(n(c, 1), Math.max(16, n(c, 0)));
  lib.posix_memalign = (p, c) => { const align = n(c, 1); if (align < 8 || (align & (align - 1))) return E.INVAL; p.memory.writePtr(n(c, 0), p.malloc(n(c, 2), Math.max(16, align))); return 0; };
  lib.malloc_size = lib.malloc_usable_size = (p, c) => p.usableSize(n(c, 0));
  // the zone API (malloc_default_zone, malloc_zone_*, the malloc_zone_t struct): libsystem/malloc-zones.js

  // ---- process control
  const atexit = ctx.atexit = [];
  lib.atexit = (p, c) => { atexit.push({ fn: n(c, 0), args: [] }); return 0; };
  lib.__cxa_atexit = (p, c) => { atexit.push({ fn: n(c, 0), args: [n(c, 1)], dso: n(c, 2) }); return 0; };
  lib.__cxa_finalize = (p, c) => { const dso = n(c, 0); for (let i = atexit.length - 1; i >= 0; i--) if (!dso || atexit[i].dso === dso) { const e = atexit.splice(i, 1)[0]; p.call(e.fn, e.args); } };
  ctx.runExitHandlers = p => { ctx.runTlvDestructors?.(p); while (atexit.length) { const e = atexit.pop(); p.call(e.fn, e.args); } p.dyld?.runTerminators(); };
  lib.exit = (p, c) => { const status = s32(c, 0); ctx.runExitHandlers(p); throw new ProcessExit(status); };
  lib._exit = lib._Exit = (p, c) => { throw new ProcessExit(s32(c, 0)); };
  lib.abort = (p, c) => { const last = (ctx.logRecords ?? []).slice(-3).map(r => r.message.trim()).filter(m => m && m !== ctx.crashMessage?.trim());   /* the crash message is named once */ throw new APKError(`abort() called from ${p.describe(Number(c.x[30]) - 4)} (SIGABRT)${ctx.crashMessage ? `; crash message: ${ctx.crashMessage}` : ''}${last.length ? `; last log messages: ${last.join(' | ')}` : ''}`, { kind: 'process-abort', signal: 6 }); };
  lib.__stack_chk_fail = (p, c) => { throw new APKError(`__stack_chk_fail: stack buffer overflow detected in ${p.describe(Number(c.x[30]) - 4)} (SIGABRT)`, { kind: 'process-abort', signal: 6 }); };
  lib.__assert_rtn = (p, c) => { throw new APKError(`Assertion failed: (${strOf(p, n(c, 3))}), function ${strOf(p, n(c, 0))}, file ${strOf(p, n(c, 1))}, line ${s32(c, 2)}. (SIGABRT)`, { kind: 'process-abort', signal: 6 }); };
  lib.abort_report_np = (p, c) => { throw new APKError(`abort_report_np: ${formatC(p.memory.cString(n(c, 0), Infinity), varargs(c), fmtOpts(p))} (SIGABRT)`, { kind: 'process-abort', signal: 6 }); };
  lib._tlv_bootstrap = (p, c) => { throw new APKError(`_tlv_bootstrap called from ${p.describe(Number(c.x[30]) - 4)}: a thread-local variable descriptor the loader did not set up`, { kind: 'macho-tlv' }); };
  lib.abort_with_reason = (p, c) => { throw new APKError(`abort_with_reason(namespace ${u32(c, 0)}, code 0x${c.x[1].toString(16)}): ${n(c, 2) ? strOf(p, n(c, 2)) : ''} (called from ${p.describe(Number(c.x[30]) - 4)}; SIGABRT)`, { kind: 'process-abort', signal: 6 }); };
  lib.abort_with_payload = (p, c) => { throw new APKError(`abort_with_payload(namespace ${u32(c, 0)}, code 0x${c.x[1].toString(16)}): ${n(c, 4) ? strOf(p, n(c, 4)) : ''} (SIGABRT)`, { kind: 'process-abort', signal: 6 }); };
  lib.issetugid = () => 0;   // the app is not set-uid
  lib.getpid = p => p.pid; lib.getppid = () => 1; lib.getuid = lib.geteuid = () => ctx.device.uid; lib.getgid = lib.getegid = () => ctx.device.gid;   // libsystem/device.js
  data.__stack_chk_guard = p => { const a = p.malloc(8); p.memory.write64(a, 0x2b992ddfa23249d6n); return a; };

  // ---- environment (the runner's, never the host's)
  const env = ctx.env;
  const environ = p => {
    if (ctx.environArray) return ctx.environArray;
    const entries = Object.entries(env), arr = p.malloc(8 * (entries.length + 1));
    entries.forEach(([k, v], i) => p.memory.writePtr(arr + 8 * i, putenvAt.get(k) ?? p.allocString(`${k}=${v}`))); p.memory.writePtr(arr + 8 * entries.length, 0);
    return (ctx.environArray = arr);
  };
  ctx.environ = environ;
  lib.getenv = (p, c) => { const name = strOf(p, n(c, 0)), arr = environ(p), mem = p.memory; for (let a = arr; mem.readPtr(a); a += 8) { const e = mem.readPtr(a), s = strOf(p, e); if (s.startsWith(name + '=')) return e + enc.encode(name).length + 1; } return 0; };
  lib.secure_getenv = lib.getenv;
  // putenv: the caller's own "name=value" string becomes the entry of environ (a later change to it is seen by getenv, as POSIX says); setenv and unsetenv
  // replace it. The JavaScript copy in env is what the lab itself reads (the time zone, the locale).
  const putenvAt = new Map();
  lib.putenv = (p, c) => { const at = n(c, 0), s = strOf(p, at), eq = s.indexOf('='); if (eq <= 0) return setErrno(p, E.INVAL); const k = s.slice(0, eq); env[k] = s.slice(eq + 1); putenvAt.set(k, at); ctx.environArray = null; if (ctx.environVar) p.memory.writePtr(ctx.environVar, environ(p)); return 0; };
  lib.setenv = (p, c) => { putenvAt.delete(strOf(p, n(c, 0))); env[strOf(p, n(c, 0))] = strOf(p, n(c, 1)); ctx.environArray = null; if (ctx.environVar) p.memory.writePtr(ctx.environVar, environ(p)); return 0; };
  lib.unsetenv = (p, c) => { putenvAt.delete(strOf(p, n(c, 0))); delete env[strOf(p, n(c, 0))]; ctx.environArray = null; if (ctx.environVar) p.memory.writePtr(ctx.environVar, environ(p)); return 0; };
  data.environ = p => { const v = p.malloc(8); p.memory.writePtr(v, environ(p)); return (ctx.environVar = v); };

  // ---- numbers from text
  const parseInt64 = (p, c, signed) => {
    const mem = p.memory, at = n(c, 0), end = n(c, 1); let base = s32(c, 2), i = at;
    if (base < 0 || base === 1 || base > 36) { if (end) mem.writePtr(end, at); setErrno(p, E.INVAL); return 0n; }   // an invalid base: EINVAL, nothing parsed (Apple's)
    while ([32, 9, 10, 11, 12, 13].includes(mem.byte(i))) i++;
    let neg = false; if (mem.byte(i) === 45) { neg = true; i++; } else if (mem.byte(i) === 43) i++;
    if ((base === 0 || base === 16) && mem.byte(i) === 48 && (mem.byte(i + 1) | 32) === 120 && /[0-9a-f]/i.test(String.fromCharCode(mem.byte(i + 2)))) { i += 2; base = 16; }
    else if (base === 0) base = mem.byte(i) === 48 ? 8 : 10;
    let v = 0n, any = false;
    for (;; i++) { const ch = mem.byte(i), d = ch >= 48 && ch <= 57 ? ch - 48 : (ch | 32) >= 97 && (ch | 32) <= 122 ? (ch | 32) - 87 : 99; if (d >= base) break; v = v * BigInt(base) + BigInt(d); any = true; }
    if (end) mem.writePtr(end, any ? i : at);
    if (!any) { setErrno(p, E.INVAL); return 0n; }   // no digits: 0 with EINVAL, as Apple's (FreeBSD's) strtol family sets
    if (signed) { const max = (1n << 63n) - 1n; if (!neg && v > max) { setErrno(p, E.RANGE); return max; } if (neg && v > max + 1n) { setErrno(p, E.RANGE); return 1n << 63n; } return BigInt.asUintN(64, neg ? -v : v); }
    if (v > (1n << 64n) - 1n) { setErrno(p, E.RANGE); return (1n << 64n) - 1n; } return BigInt.asUintN(64, neg ? -v : v);
  };
  lib.strtol = lib.strtoll = lib.strtoq = lib.strtoimax = (p, c) => parseInt64(p, c, true);
  lib.strtoul = lib.strtoull = lib.strtouq = lib.strtoumax = (p, c) => parseInt64(p, c, false);
  lib.atoi = (p, c) => { c.x[1] = 0n; c.x[2] = 10n; return BigInt.asUintN(64, BigInt(BigInt.asIntN(32, parseInt64(p, c, true)))); };
  lib.atol = lib.atoll = (p, c) => { c.x[1] = 0n; c.x[2] = 10n; return parseInt64(p, c, true); };
  const EXACT_POW10 = Array.from({ length: 23 }, (_, k) => Number(`1e${k}`));   // 1e0 .. 1e22: each exactly a double
  const strtod = (p, c, format) => {
    const mem = p.memory, at = n(c, 0), end = n(c, 1); let i = at; while ([32, 9, 10, 11, 12, 13].includes(mem.byte(i))) i++;
    // only the bytes a number can be made of (sign, digits, '.', letters of hex digits, exponents, inf / nan, and nan's "(chars)") are read: the longest prefix
    // parseCFloat matches is made of them, so stopping at the first other byte gives the same result without reading the text after the number (a number in a
    // JSON document was followed by up to 4096 bytes read one by one, about 90 us a call)
    let s = ''; for (let k = i, b; k < i + 4096 && (b = mem.byte(k)) && ((b >= 48 && b <= 57) || ((b | 32) >= 97 && (b | 32) <= 122) || b === 43 || b === 45 || b === 46 || b === 40 || b === 41 || b === 95); k++) s += String.fromCharCode(b);
    // the common decimal (a JSON number): at most 15 significant digits and a power of ten up to 22 are exact doubles, so one multiplication or division by
    // it is the correctly rounded result (Clinger's fast path); everything else (more digits, larger exponents, hex, inf, nan, binary32) takes the exact path
    if (format === BINARY64) {
      const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?/.exec(s), int = m[2], frac = m[3] ?? '';
      if ((int.length || frac.length) && !/^[+-]?0[xX]/.test(s)) {
        const digits = (int + frac).replace(/^0+/, ''), e = Number(m[4] ?? 0) - frac.length;
        if (digits.length <= 15 && (digits.length === 0 || Math.abs(e) <= 22)) {
          if (end) mem.writePtr(end, i + m[0].length);
          const v = digits.length === 0 ? 0 : e < 0 ? Number(digits) / EXACT_POW10[-e] : Number(digits) * EXACT_POW10[e];
          return m[1] === '-' ? -v : v;
        }
      }
    }
    const parsed = parseCFloat(s);
    if (!parsed.length) { if (end) mem.writePtr(end, at); return 0; }
    if (end) mem.writePtr(end, i + parsed.length);
    const { bits, erange } = roundBinary(parsed, format); if (erange) setErrno(p, E.RANGE);
    return bitsToNumber(bits, format);
  };
  lib.strtod = lib.strtold = (p, c) => { fpHostCall(c, 'strtod'); return { double: strtod(p, c, BINARY64) }; };
  lib.strtof = (p, c) => { fpHostCall(c, 'strtof'); return { float: strtod(p, c, BINARY32) }; };
  lib.atof = (p, c) => { fpHostCall(c, 'atof'); c.x[1] = 0n; return { double: strtod(p, c, BINARY64) }; };
  lib.abs = (p, c) => BigInt.asUintN(64, BigInt(Math.abs(s32(c, 0)) | 0));
  lib.labs = lib.llabs = lib.imaxabs = (p, c) => { const v = BigInt.asIntN(64, c.x[0]); return BigInt.asUintN(64, v < 0n ? -v : v); };

  // ---- sorting and searching: the guest's comparator decides, the lab only moves the bytes
  const sortWith = (p, base, count, width, compare) => {
    if (count < 2 || !width) return;
    const mem = p.memory, copy = mem.bytes(base, count * width).slice(), tmp = p.malloc(count * width); mem.copyIn(tmp, copy);
    const order = [...Array(count).keys()].sort((a, b) => compare(tmp + a * width, tmp + b * width));
    const out = new Uint8Array(count * width); order.forEach((k, i) => out.set(copy.subarray(k * width, k * width + width), i * width)); mem.copyIn(base, out); p.free(tmp);
  };
  const intResult = v => Number(BigInt.asIntN(32, v));
  // The guest's comparator is called as a TOP-LEVEL call, never nested in JavaScript: the sort is a generator that yields each comparison; the lab jumps to
  // the comparator with X30 set to a continuation (libc:flat-step) that feeds its result back and makes the next call, or returns to qsort's caller when
  // the sort is done. A comparator that waits (a lock, a condition) is then at the top of its thread's run and can be suspended like any other wait.
  const flat = (p, c, gen) => { const t = p.threads.current, frame = { gen, lr: Number(c.x[30]) }; (t.flatCalls ??= []).push(frame); return flatStep(p, c, frame, gen.next()); };
  const flatStep = (p, c, frame, r) => {
    if (r.done) { p.threads.current.flatCalls.pop(); c.jumpTo = frame.lr; return r.value; }
    const { fn, args } = r.value; args.forEach((v, i) => { c.x[i] = BigInt.asUintN(64, BigInt(v)); });
    c.x[30] = BigInt(p.hostEntry('libc:flat-step', (pp, cc) => { const fr = pp.threads.current.flatCalls.at(-1); return flatStep(pp, cc, fr, fr.gen.next(cc.x[0])); })); c.jumpTo = fn;
    return undefined;
  };
  // a stable bottom-up merge sort of the element indices, then the bytes moved once (the lab only moves the bytes; the comparator decides)
  function* sortGen(p, base, count, width, call) {
    if (count < 2 || !width) return;
    const mem = p.memory, copy = mem.bytes(base, count * width).slice(), tmp = p.malloc(count * width); mem.copyIn(tmp, copy);
    let order = [...Array(count).keys()], next = new Array(count);
    for (let size = 1; size < count; size *= 2) {
      for (let lo = 0; lo < count; lo += 2 * size) {
        const mid = Math.min(lo + size, count), hi = Math.min(lo + 2 * size, count); let i = lo, j = mid, k = lo;
        while (i < mid && j < hi) { const r = intResult(yield call(tmp + order[i] * width, tmp + order[j] * width)); next[k++] = r <= 0 ? order[i++] : order[j++]; }
        while (i < mid) next[k++] = order[i++]; while (j < hi) next[k++] = order[j++];
      }
      [order, next] = [next, order];
    }
    const out = new Uint8Array(count * width); order.forEach((k, i) => out.set(copy.subarray(k * width, k * width + width), i * width)); mem.copyIn(base, out); p.free(tmp);
  }
  ctx.flatCall = flat; ctx.sortGen = sortGen;   // for other modules' callbacks (scandir, the _b sorts)
  lib.qsort = (p, c) => { const fn = n(c, 3); return flat(p, c, sortGen(p, n(c, 0), n(c, 1), n(c, 2), (a, b) => ({ fn, args: [a, b] }))); };
  lib.qsort_r = (p, c) => { const thunk = n(c, 3), fn = n(c, 4); return flat(p, c, sortGen(p, n(c, 0), n(c, 1), n(c, 2), (a, b) => ({ fn, args: [thunk, a, b] }))); };
  lib.qsort_b = (p, c) => { const block = n(c, 3), invoke = p.memory.readPtr(block + 16); return flat(p, c, sortGen(p, n(c, 0), n(c, 1), n(c, 2), (a, b) => ({ fn: invoke, args: [block, a, b] }))); };
  lib.mergesort = lib.heapsort = (p, c) => flat(p, c, (function* () { yield* sortGen(p, n(c, 0), n(c, 1), n(c, 2), (a, b) => ({ fn: n(c, 3), args: [a, b] })); return 0; })());
  function* searchGen(key, base, count, width, fn) { let lo = 0, hi = count - 1; while (lo <= hi) { const mid = (lo + hi) >> 1, r = intResult(yield { fn, args: [key, base + mid * width] }); if (r === 0) return base + mid * width; if (r < 0) hi = mid - 1; else lo = mid + 1; } return 0; }
  lib.bsearch = (p, c) => flat(p, c, searchGen(n(c, 0), n(c, 1), n(c, 2), n(c, 3), n(c, 4)));

  // ---- setjmp / longjmp (Darwin arm64 jmp_buf: the lab's layout inside the 192 bytes: x19-x30 at 0, sp at 96, d8-d15 at 112)
  const save = (p, c, buf) => { const mem = p.memory; for (let r = 19; r <= 30; r++) mem.write64(buf + 8 * (r - 19), c.x[r]); mem.write64(buf + 96, c.x[31]); for (let d = 8; d <= 15; d++) mem.write64(buf + 112 + 8 * (d - 8), c.vReadBig(d, 8)); return 0; };
  const restore = (p, c, buf, value) => { const mem = p.memory; for (let r = 19; r <= 30; r++) c.x[r] = mem.read64(buf + 8 * (r - 19)); c.x[31] = mem.read64(buf + 96); for (let d = 8; d <= 15; d++) c.vWriteBig(d, mem.read64(buf + 112 + 8 * (d - 8)), 8); c.jumpTo = Number(c.x[30]); return value || 1; };
  lib.setjmp = lib._setjmp = lib.sigsetjmp = (p, c) => save(p, c, n(c, 0));
  lib.longjmp = lib._longjmp = lib.siglongjmp = (p, c) => restore(p, c, n(c, 0), s32(c, 1));

  // ---- ctype: the C locale (_DefaultRuneLocale: __runetype at +60, __maplower at +1084, __mapupper at +2108)
  const CT = { A: 0x100, C: 0x200, D: 0x400, G: 0x800, L: 0x1000, P: 0x2000, S: 0x4000, U: 0x8000, X: 0x10000, B: 0x20000, R: 0x40000, SW1: 0x40000000 };
  // the C locale's classes and case mappings as measured on macOS (libsystem/ctype-tables.js; the exported functions are in posix-gaps.js)
  const runetype = ch => { const s = CTYPE_C.STARTS; let i = s.length - 1; while (s[i] > ch) i--; return CTYPE_C.KINDS[CTYPE_C.INDEX[i]][0] >>> 0; };
  data._DefaultRuneLocale = p => {
    const a = p.malloc(3200), mem = p.memory; mem.fill(a, 0, 3200); mem.copyIn(a, enc.encode('RuneMagA')); mem.copyIn(a + 8, enc.encode('NONE'));   // _RUNE_MAGIC_A, as Darwin's _DefaultRuneLocale
    mem.setInt32(a + 56, 0xfffd);
    for (let ch = 0; ch < 256; ch++) { mem.writeU32(a + 60 + 4 * ch, runetype(ch)); mem.writeU32(a + 1084 + 4 * ch, ch >= 65 && ch <= 90 ? ch + 32 : ch); mem.writeU32(a + 2108 + 4 * ch, ch >= 97 && ch <= 122 ? ch - 32 : ch); }
    return a;
  };
  lib.__maskrune = lib.__maskrune_l = (p, c) => { const ch = s32(c, 0); return ch >= 0 && ch < 256 ? runetype(ch) & Number(c.x[1] & 0xffffffffn) : 0; };
  // _CurrentRuneLocale (<runetype.h>: a pointer variable): the global locale's LC_CTYPE as a _RuneLocale, which setlocale changes (uselocale does not). C:
  // _DefaultRuneLocale itself; UTF-8: one made from the classes and case mappings measured on macOS for every code point (libsystem/ctype-tables.js):
  // encoding "UTF-8", __invalid_rune 0, the first 256 code points in the tables, and above them the extension ranges (a maximal run of one class; of one
  // lower or upper case delta, mapped from its first code point), the same 2822 / 660 / 679 ranges macOS 27.2's en_US.UTF-8 has (tests/src/rune-locale.c).
  // The legacy __sgetrune / __sputrune entries stop by name if called.
  const defaultRune = p => p.dyld.hle.get('/usr/lib/libSystem.B.dylib').lookup('__DefaultRuneLocale');
  const utf8Rune = (p, name) => {   // one structure per locale name, as macOS (setlocale to the same name again keeps it; another UTF-8 name makes its own)
    const runes = ctx.utf8Runes ??= new Map(); if (runes.has(name)) return runes.get(name);
    const t = CTYPE_UTF8, segs = []; for (let i = 0; i < t.STARTS.length; i++) segs.push([t.STARTS[i], i + 1 < t.STARTS.length ? t.STARTS[i + 1] - 1 : 0x10ffff, t.KINDS[t.INDEX[i]]]);
    const kindAt = ch => { for (let i = segs.length - 1; i >= 0; i--) if (segs[i][0] <= ch) return segs[i][2]; return [0, 0, 0]; };
    const ranges = which => { const out = []; for (const [a0, b, k] of segs) { if (b < 256 || !k[which]) continue; const a = Math.max(a0, 256), last = out.at(-1);
      if (last && last.max === a - 1 && last.key === k[which]) last.max = b; else out.push({ min: a, max: b, key: k[which], map: which === 0 ? k[0] >>> 0 : a + k[which] }); } return out; };
    const mem = p.memory, a = p.malloc(3208); mem.fill(a, 0, 3208); mem.copyIn(a, enc.encode('RuneMagA')); mem.copyIn(a + 8, enc.encode('UTF-8'));
    const legacy = name => p.hostEntry(`_RuneLocale.${name}`, () => { throw new APKError(`the UTF-8 _RuneLocale's legacy ${name} entry was called: the lab does not provide it (use mbrtowc / wcrtomb)`, { kind: 'libsystem-locale' }); });
    mem.writePtr(a + 40, legacy('__sgetrune')); mem.writePtr(a + 48, legacy('__sputrune')); mem.setInt32(a + 56, 0);
    for (let ch = 0; ch < 256; ch++) { const k = kindAt(ch); mem.writeU32(a + 60 + 4 * ch, k[0] >>> 0); mem.writeU32(a + 1084 + 4 * ch, ch + k[1]); mem.writeU32(a + 2108 + 4 * ch, ch + k[2]); }
    [0, 1, 2].forEach((which, i) => { const list = ranges(which), e = p.malloc(24 * list.length); mem.fill(e, 0, 24 * list.length);
      list.forEach((r, j) => { mem.setInt32(e + 24 * j, r.min); mem.setInt32(e + 24 * j + 4, r.max); mem.writeU32(e + 24 * j + 8, r.map >>> 0); });
      mem.setInt32(a + 3136 + 16 * i, list.length); mem.writePtr(a + 3144 + 16 * i, e); });
    runes.set(name, a); return a;
  };
  const runeOf = p => (ctx.globalCtype && ctx.globalCtype !== 'C' ? utf8Rune(p, ctx.globalCtype) : defaultRune(p));
  data._CurrentRuneLocale = p => { const v = p.malloc(8); ctx.currentRuneVar = v; p.memory.writePtr(v, runeOf(p)); return v; };
  ctx.ctypeChanged = (p, name) => { ctx.globalCtype = name; if (ctx.currentRuneVar) p.memory.writePtr(ctx.currentRuneVar, runeOf(p)); };
  lib.__istype = (p, c) => (lib.__maskrune(p, c) ? 1 : 0);   // Apple's: 0 or 1, where __maskrune answers the masked bits
  lib.__tolower = lib.tolower = (p, c) => { const ch = s32(c, 0); return BigInt.asUintN(64, BigInt(ch >= 65 && ch <= 90 ? ch + 32 : ch)); };
  lib.__toupper = lib.toupper = (p, c) => { const ch = s32(c, 0); return BigInt.asUintN(64, BigInt(ch >= 97 && ch <= 122 ? ch - 32 : ch)); };
  for (const [name, mask] of [['isalpha', CT.A], ['isdigit', CT.D], ['isalnum', CT.A | CT.D], ['isspace', CT.S], ['isupper', CT.U], ['islower', CT.L], ['ispunct', CT.P], ['isxdigit', CT.X], ['isprint', CT.R], ['isgraph', CT.G], ['iscntrl', CT.C], ['isblank', CT.B]])
    lib[name] = (p, c) => { const ch = s32(c, 0); return ch >= 0 && ch < 128 && (runetype(ch) & mask) ? 1 : 0; };
  lib.isascii = (p, c) => (s32(c, 0) & ~0x7f) === 0 ? 1 : 0;
  lib.___mb_cur_max = () => 1;
  // setlocale: libsystem/locale.js

  // ---- random numbers: arc4random from the host's cryptographic generator; rand as Apple's libc (random() is not implemented)
  const rnd = () => { const b = new Uint32Array(1); globalThis.crypto.getRandomValues(b); return b[0]; };
  lib.arc4random = () => rnd();
  lib.arc4random_uniform = (p, c) => { const bound = u32(c, 0); if (bound < 2) return 0; const min = (2 ** 32 - bound) % bound; let r; do r = rnd(); while (r < min); return r % bound; };
  lib.arc4random_buf = (p, c) => { const len = n(c, 1), b = new Uint8Array(len); for (let i = 0; i < len; i += 65536) globalThis.crypto.getRandomValues(b.subarray(i, Math.min(len, i + 65536))); if (len) p.memory.copyIn(n(c, 0), b); };
  lib.getentropy = (p, c) => { if (n(c, 1) > 256) return setErrno(p, E.INVAL); lib.arc4random_buf(p, c); return 0; };   // above 256 bytes (GETENTROPY_MAX): EINVAL, measured on macOS 27.2 (tests/src/cc-sha1.c), not the EIO its manual names
  let seed = 1;
  lib.srand = (p, c) => { seed = u32(c, 0); };
  lib.rand = () => {   // Apple's rand(): Park-Miller minimal standard (Schrage), state = the last value (measured against macOS: srand(1) gives 16807, 282475249, ...)
    let x = seed || 123459876; const hi = Math.floor(x / 127773), lo = x % 127773; x = 16807 * lo - 2836 * hi; if (x < 0) x += 0x7fffffff; seed = x; return x % 0x80000000; };
}
