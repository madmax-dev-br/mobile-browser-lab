// Functions the open CoreFoundation, Foundation and SwiftUI builds call, moved here from the abi and foundation fronts' host additions
// (../abi/host-additions/libsystem-additions.mjs, ../foundation/host-additions/foundation-host.mjs), with the semantics of the system they belong to:
// libpthread, libkern OSAtomic/OSSpinLock, libsystem_c, libmalloc zones, libsystem_kernel (proc_info, kdebug), libuuid, CommonCrypto's SHA-1.
// The virtual device: uid/gid 501, one heap, no fork, no kernel trace buffer, the C library's time zone is UTC (zone rules are ICU's business in CF).
import { tolerate } from './tolerant.js';
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';

import { packVersion } from './device.js';
import { VERSION_SETS } from './version-sets.js';

export function addExtra(lib, data, ctx) {
  const LAB_DEVICE = ctx.device;   // libsystem/device.js
  // ---- libpthread
  lib.pthread_main_thread_np = p => { const t = [...p.threads.threads.values()].find(r => r.main); return t ? p.threads.selfOf(t) : 0; };   // the main thread's pthread_t
  lib.pthread_getugid_np = () => 3;   // ESRCH: no per-thread credentials were assumed (pthread_setugid_np never ran), as xnu answers; callers use geteuid/getegid
  lib.pthread_cond_signal_thread_np = (p, c) => lib.pthread_cond_broadcast(p, c);   // waking every waiter is valid: a condition wait may wake spuriously
  lib.pthread_atfork = (p, c) => { (ctx.atfork ??= []).push([n(c, 0), n(c, 1), n(c, 2)]); return 0; };   // recorded; the process never forks
  // ---- libkern OSAtomic / OSSpinLock: a lab function is never interrupted by the green threads; with a memory shared with parallel guest Workers each
  // read-modify-write is a compare-and-exchange loop (memory.casN, atomic there), so a store another thread made in between is not lost
  const rmw = (p, a, bytes, f) => { for (;;) { const old = p.memory.read(a, bytes), next = BigInt.asUintN(bytes * 8, f(old)); if (p.memory.casN(a, old, next, bytes) === old) return next; } };
  const r32 = v => BigInt.asUintN(64, BigInt.asIntN(32, v)), s32b = (c, i) => BigInt(s32(c, i));
  lib.OSAtomicAdd32 = lib.OSAtomicAdd32Barrier = (p, c) => r32(rmw(p, n(c, 1), 4, o => o + s32b(c, 0)));
  lib.OSAtomicIncrement32 = lib.OSAtomicIncrement32Barrier = (p, c) => r32(rmw(p, n(c, 0), 4, o => o + 1n));
  lib.OSAtomicDecrement32 = lib.OSAtomicDecrement32Barrier = (p, c) => r32(rmw(p, n(c, 0), 4, o => o - 1n));
  lib.OSAtomicOr32 = lib.OSAtomicOr32Barrier = (p, c) => r32(rmw(p, n(c, 1), 4, o => o | BigInt.asUintN(32, s32b(c, 0))));
  lib.OSAtomicAnd32 = lib.OSAtomicAnd32Barrier = (p, c) => r32(rmw(p, n(c, 1), 4, o => o & BigInt.asUintN(32, s32b(c, 0))));
  lib.OSAtomicAdd64 = lib.OSAtomicAdd64Barrier = (p, c) => rmw(p, n(c, 1), 8, o => o + c.x[0]);
  lib.OSAtomicIncrement64 = lib.OSAtomicIncrement64Barrier = (p, c) => rmw(p, n(c, 0), 8, o => o + 1n);
  lib.OSAtomicDecrement64 = lib.OSAtomicDecrement64Barrier = (p, c) => rmw(p, n(c, 0), 8, o => o - 1n);
  lib.OSAtomicCompareAndSwap32 = lib.OSAtomicCompareAndSwap32Barrier = lib.OSAtomicCompareAndSwapInt = lib.OSAtomicCompareAndSwapIntBarrier = (p, c) => { const want = BigInt.asUintN(32, s32b(c, 0)); return p.memory.casN(n(c, 2), want, BigInt.asUintN(32, s32b(c, 1)), 4) === want ? 1 : 0; };
  lib.OSAtomicCompareAndSwapPtr = lib.OSAtomicCompareAndSwapPtrBarrier = lib.OSAtomicCompareAndSwap64 = lib.OSAtomicCompareAndSwap64Barrier = lib.OSAtomicCompareAndSwapLong = lib.OSAtomicCompareAndSwapLongBarrier =
    (p, c) => { const want = BigInt.asUintN(64, c.x[0]); return p.memory.casN(n(c, 2), want, BigInt.asUintN(64, c.x[1]), 8) === want ? 1 : 0; };
  lib.OSMemoryBarrier = () => {};
  lib.OSSpinLockTry = (p, c) => p.memory.cas32(n(c, 0), 0, 1) === 0 ? 1 : 0;
  lib.OSSpinLockLock = (p, c) => { const a = n(c, 0); for (;;) { const got = p.threads.wait(c, () => p.memory.load32(a) === 0, { what: () => `an OSSpinLock at ${p.describe(a)}` }); if (got === BLOCKED) return BLOCKED; if (p.memory.cas32(a, 0, 1) === 0) return; } };   // a held lock: the thread waits (a device spins)
  lib.OSSpinLockUnlock = (p, c) => { p.memory.store32(n(c, 0), 0); p.threads.wake(); };
  // ---- libsystem_c / libsystem_kernel pieces
  lib.flsl = lib.flsll = (p, c) => { const v = BigInt.asUintN(64, c.x[0]); return v === 0n ? 0 : v.toString(2).length; };
  lib.fls = (p, c) => { const v = u32(c, 0); return v === 0 ? 0 : 32 - Math.clz32(v); };
  lib.ffs = lib.ffsl = lib.ffsll = (p, c) => { const v = BigInt.asUintN(64, c.x[0]); if (v === 0n) return 0; let i = 1; for (let x = v; !(x & 1n); x >>= 1n) i++; return i; };
  lib.div = (p, c) => { const a = s32(c, 0), b = s32(c, 1), q = Math.trunc(a / b), r = a - q * b; return BigInt.asUintN(64, (BigInt(r >>> 0) << 32n) | BigInt(q >>> 0)); };   // div_t { quot, rem } in X0
  lib.getcwd = (p, c) => { const b = new TextEncoder().encode((ctx.cwd ?? '/') + '\0'); let buf = n(c, 0); const size = n(c, 1); if (!buf) buf = p.malloc(Math.max(size, b.length)); else if (size < b.length) { setErrno(p, E.RANGE); return 0; } p.memory.copyIn(buf, b); return buf; };
  lib.gethostname = (p, c) => { const b = new TextEncoder().encode(`${LAB_DEVICE.hostname}\0`); if (n(c, 1) < b.length) return setErrno(p, 63); p.memory.copyIn(n(c, 0), b); return 0; };   // ENAMETOOLONG
  lib.gethostuuid = (p, c) => { const hex = LAB_DEVICE.hostUUID.replace(/-/g, ''), b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16); p.memory.copyIn(n(c, 0), b); return 0; };
  lib.proc_pidinfo = (p, c) => {   // PROC_PIDT_SHORTBSDINFO (13) of this process only (struct proc_bsdshortinfo, 64 bytes); other flavors ENOTSUP
    const pid = s32(c, 0), flavor = s32(c, 1), buf = n(c, 3), size = s32(c, 4), mem = p.memory;
    if (flavor !== 13 || (pid !== p.pid && pid !== 0)) { setErrno(p, E.NOTSUP); return 0; }
    if (size < 64) { setErrno(p, E.NOMEM); return 0; }
    mem.fill(buf, 0, 64); mem.writeU32(buf, p.pid); mem.writeU32(buf + 4, 1); mem.writeU32(buf + 8, p.pid); mem.writeU32(buf + 12, 2);   // pid, ppid, pgid, status SRUN
    mem.copyIn(buf + 16, new TextEncoder().encode(ctx.prognameStr ? p.readString(ctx.prognameStr).slice(0, 15) : ''));
    for (let i = 0; i < 6; i++) mem.writeU32(buf + 36 + 4 * i, i % 2 ? LAB_DEVICE.gid : LAB_DEVICE.uid);   // pbsi_flags 0 (not traced); uid, gid, ruid, rgid, svuid, svgid
    return 64;
  };
  lib.kdebug_is_enabled = () => 0; lib.kdebug_trace = () => 0; lib.kdebug_signpost = lib.kdebug_signpost_start = lib.kdebug_signpost_end = () => 0;   // no kernel trace buffer
  // ---- typed allocation (zones: libsystem/malloc-zones.js)
  lib.malloc_type_malloc = (p, c) => p.malloc(n(c, 0));
  lib.malloc_type_calloc = (p, c) => { const s = n(c, 0) * n(c, 1), a = p.malloc(s); if (s) p.memory.fill(a, 0, s); return a; };
  lib.malloc_type_realloc = (p, c) => lib.realloc(p, c);
  lib.malloc_type_free = (p, c) => { p.free(n(c, 0)); };
  lib.malloc_type_aligned_alloc = (p, c) => p.malloc(n(c, 1), Math.max(16, n(c, 0)));
  lib.malloc_type_posix_memalign = (p, c) => lib.posix_memalign(p, c);
  // ---- libuuid (random UUIDs from the process's random source, RFC 4122 version 4)
  const randomUUID = (p, at) => { const b = new Uint8Array(16); globalThis.crypto.getRandomValues(b); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; p.memory.copyIn(at, b); };
  lib.uuid_generate_random = lib.uuid_generate = (p, c) => { randomUUID(p, n(c, 0)); };
  lib.uuid_generate_time = (p, c) => { randomUUID(p, n(c, 0)); tolerate(p, 'uuid_generate_time'); };
  // uuid_parse / uuid_unparse*: Darwin's libc (the foundation front's implementation, checked against Darwin): exactly 36 characters, '-' at 8, 13, 18, 23, hex of
  // either case elsewhere, else -1; uuid_unparse writes upper case as Darwin's does, uuid_unparse_lower lower case
  lib.uuid_parse = (p, c) => {
    const s = p.readString(n(c, 0)), out = n(c, 1); if (s.length !== 36) return BigInt.asUintN(64, -1n);
    const bytes = new Uint8Array(16); let k = 0;
    for (let i = 0; i < 36; i++) { if (i === 8 || i === 13 || i === 18 || i === 23) { if (s[i] !== '-') return BigInt.asUintN(64, -1n); continue; } if (!/[0-9a-fA-F]/.test(s[i]) || !/[0-9a-fA-F]/.test(s[i + 1] ?? '')) return BigInt.asUintN(64, -1n); bytes[k++] = parseInt(s.slice(i, i + 2), 16); i++; }
    p.memory.copyIn(out, bytes); return 0;
  };
  const unparse = upper => (p, c) => { const h = [...p.memory.bytes(n(c, 0), 16)].map(x => x.toString(16).padStart(2, '0')).join(''), s = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; p.memory.copyIn(n(c, 1), new TextEncoder().encode((upper ? s.toUpperCase() : s) + '\0')); };
  lib.uuid_unparse = lib.uuid_unparse_upper = unparse(true); lib.uuid_unparse_lower = unparse(false);
  // ---- the OS version (libsystem/device.js): `if #available` (_availability_version_check: { uint32 platform; uint32 version } entries; an entry for another platform
  // does not apply to this device; a version set (platform 0xffffffff) is mapped through the version-set table) and os_system_version_get_current_version
  const osVersion = packVersion(LAB_DEVICE.osVersion);
  lib._availability_version_check = (p, c) => {
    const count = n(c, 0), base = n(c, 1);
    for (let i = 0; i < count; i++) {
      const platform = p.memory.readU32(base + 8 * i), version = p.memory.readU32(base + 8 * i + 4);
      if (platform === 0xffffffff) { const v = VERSION_SETS.get(version); if (v === undefined) throw new APKError(`_availability_version_check: version set 0x${version.toString(16)} is not in the lab's table`, { kind: 'dyld-version' }); if (v > osVersion) return 0; }
      else if ((platform === LAB_DEVICE.platform || platform === 7) && version > osVersion) return 0;   // iOS, and iOS Simulator binaries asking for the iOS version
    }
    return 1;
  };
  lib.os_system_version_get_current_version = (p, c) => { const out = n(c, 0); p.memory.writeU32(out, osVersion >> 16); p.memory.writeU32(out + 4, (osVersion >> 8) & 0xff); p.memory.writeU32(out + 8, osVersion & 0xff); return 0; };   // struct os_system_version_s { unsigned major, minor, patch } (as libswiftCore declares it)
  lib.uuid_copy = (p, c) => { p.memory.copyIn(n(c, 0), p.memory.bytes(n(c, 1), 16).slice()); };
  lib.uuid_clear = (p, c) => { p.memory.fill(n(c, 0), 0, 16); };
  lib.uuid_is_null = (p, c) => p.memory.bytes(n(c, 0), 16).every(b => b === 0) ? 1 : 0;
  lib.uuid_compare = (p, c) => { const a = p.memory.bytes(n(c, 0), 16), b = p.memory.bytes(n(c, 1), 16); for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return a[i] < b[i] ? BigInt.asUintN(64, -1n) : 1; return 0; };
  // ---- the C library's time zone: UTC on the virtual device
  data.timezone = p => { const a = p.malloc(8); p.memory.write64(a, 0n); return a; };
  data.daylight = p => { const a = p.malloc(4); p.memory.writeU32(a, 0); return a; };
  // tzname: the device's zone (device.js, UTC) as tzcode names it: the standard abbreviation, and "   " (tzcode's wildabbr) for the daylight one it lacks
  data.tzname = p => { const a = p.malloc(16); p.memory.writePtr(a, p.allocString(ctx.device?.timeZone ?? 'UTC')); p.memory.writePtr(a + 8, p.allocString('   ')); return a; };
  lib.tzset = () => {};
  const tmOf = (p, t, out) => {
    const d = new Date(Number(BigInt.asIntN(64, t)) * 1000), mem = p.memory, yday = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000);
    [d.getUTCSeconds(), d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth(), d.getUTCFullYear() - 1900, d.getUTCDay(), yday, 0].forEach((v, i) => mem.writeU32(out + 4 * i, v >>> 0));
    mem.write64(out + 40, 0n); mem.writePtr(out + 48, ctx.tzNamePtr ??= p.allocString(ctx.device?.timeZone ?? 'UTC')); return out;
  };
  lib.gmtime_r = lib.localtime_r = (p, c) => tmOf(p, p.memory.read64(n(c, 0)), n(c, 1));
  lib.gmtime = lib.localtime = (p, c) => tmOf(p, p.memory.read64(n(c, 0)), ctx.tmBuf ??= p.malloc(64));
  lib.timegm = lib.mktime = (p, c) => { const at = n(c, 0), mem = p.memory, f = i => mem.int32(at + 4 * i); return BigInt.asUintN(64, BigInt(Math.floor(Date.UTC(f(5) + 1900, f(4), f(3), f(2), f(1), f(0)) / 1000))); };
  // CommonCrypto (CC_SHA1 and the rest) is the security front's libcommonCrypto.dylib, which libSystem re-exports (macho/dyld.js libSystemFiles); without
  // it a call stops by name as an unresolved symbol of libSystem
  // lab_device_value(key, buffer, capacity) -> length: a value of the one device identity (device.js), for the lab's own libraries (Foundation's proxy
  // settings, ...): a dotted key ("network.proxyScopedInterface"), the value as UTF-8 text (numbers in decimal, objects as JSON), NUL-terminated within
  // capacity; the length it needs, or -1 for a key the identity does not have. Never an app's API: the lab's open libraries read the identity through it.
  lib.lab_device_value = (p, c) => {
    const key = p.readString(n(c, 0)); let v = ctx.device; for (const k of key.split('.')) v = v?.[k];
    if (v === undefined) return BigInt.asUintN(64, -1n);
    const text = typeof v === 'object' ? JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x) : String(v), bytes = new TextEncoder().encode(text), cap = Number(c.x[2]), out = n(c, 1);
    if (out && cap > 0) { const k = Math.min(bytes.length, cap - 1); p.memory.copyIn(out, bytes.subarray(0, k)); p.memory.setByte(out + k, 0); }
    return bytes.length;
  };
}

