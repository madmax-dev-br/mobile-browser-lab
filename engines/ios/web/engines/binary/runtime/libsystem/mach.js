// The kernel-facing part of the lab's libSystem: clocks, virtual memory (mmap / vm_allocate / mach_vm_*), sysctl for the keys runtimes read, sysconf, sleeps.
// The device it answers for: an arm64 iPhone-class machine with 16 KiB pages and the CPU features the interpreter executes (FP, AdvSIMD, LSE atomics);
// optional extensions it does not execute (crypto, CRC32, FP16, dot product, PAC) are reported absent so code takes its portable paths.
import * as MACH_ERRORS from './mach-errors.js';
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';
import { tolerate, refuse } from './tolerant.js';

const KERN_SUCCESS = 0, KERN_INVALID_ARGUMENT = 4, KERN_NO_SPACE = 3;
const MAP_ANON = 0x1000, MAP_FIXED = 0x10, MAP_SHARED = 1, PROT_NONE = 0, PROT_WRITE = 2;

export function addMach(lib, data, ctx) {
  // ---- clocks: the monotonic clock is the process's (performance.now based); mach_absolute_time ticks at 24 MHz as on arm64 Apple devices (timebase 125/3)
  const monoNs = p => BigInt(Math.floor(p.readClock() * 1e6));   // the guest's reads: p.readClock (engine/clock.js: a virtual read costs its time)
  lib.mach_absolute_time = lib.mach_approximate_time = lib.mach_continuous_time = lib.mach_continuous_approximate_time = p => (monoNs(p) * 3n) / 125n;
  lib.mach_timebase_info = (p, c) => { p.memory.writeU32(n(c, 0), 125); p.memory.writeU32(n(c, 0) + 4, 3); return KERN_SUCCESS; };
  const wallNs = p => p.readWallNs ? p.readWallNs() : BigInt(Math.floor(p.readWall() * 1e6));   // engine/clock.js wallReadNs: exact on the virtual clock
  const clockNs = (p, id) => id === 0 ? wallNs(p) : monoNs(p);   // CLOCK_REALTIME 0; MONOTONIC 6, MONOTONIC_RAW 4, UPTIME_RAW 8, PROCESS_CPUTIME 12, THREAD_CPUTIME 16 (the monotonic clock: the lab does not measure CPU time per thread; recorded)
  const noteCpuClock = (p, id) => { if (id === 12 || id === 16) tolerate(p, 'cpu clock'); };
  lib.clock_gettime = (p, c) => { const id = s32(c, 0); noteCpuClock(p, id); const ns = clockNs(p, id), ts = n(c, 1); p.memory.write64(ts, ns / 1000000000n); p.memory.write64(ts + 8, ns % 1000000000n); return 0; };
  lib.clock_gettime_nsec_np = (p, c) => { noteCpuClock(p, s32(c, 0)); return clockNs(p, s32(c, 0)); };
  lib.clock_getres = (p, c) => { if (n(c, 1)) { p.memory.write64(n(c, 1), 0n); p.memory.write64(n(c, 1) + 8, 1000n); } return 0; };
  lib.gettimeofday = (p, c) => { const ns = wallNs(p), tv = n(c, 0); if (tv) { p.memory.write64(tv, ns / 1000000000n); p.memory.writeU32(tv + 8, Number((ns % 1000000000n) / 1000n)); } if (n(c, 1)) p.memory.fill(n(c, 1), 0, 8); return 0; };
  lib.time = (p, c) => { const t = BigInt(Math.floor(p.readWall() / 1000)); if (n(c, 0)) p.memory.write64(n(c, 0), t); return t; };
  lib.clock = p => BigInt(Math.floor(p.readClock() * 1000));   // CLOCKS_PER_SEC 1000000, from the process clock
  const sleepMs = (p, c, ms) => { const t = p.threads.current, until = t.sleepUntil ??= p.now() + ms; const got = p.threads.wait(c, () => p.now() >= until, { what: 'a sleep', deadline: until, wakeAt: () => until }); if (got === BLOCKED) return BLOCKED; t.sleepUntil = undefined; return 0; };
  lib.usleep = (p, c) => sleepMs(p, c, u32(c, 0) / 1000);
  lib.sleep = (p, c) => sleepMs(p, c, u32(c, 0) * 1000);
  lib.nanosleep = (p, c) => { const ts = n(c, 0); const r = sleepMs(p, c, Number(p.memory.read64(ts)) * 1000 + Number(p.memory.read64(ts + 8)) / 1e6); if (r === BLOCKED) return r; if (n(c, 1)) p.memory.fill(n(c, 1), 0, 16); return 0; };

  // ---- virtual memory
  const pageRound = v => Math.ceil(v / 0x4000) * 0x4000;
  lib.mmap = (p, c) => {
    const addr = n(c, 0), len = n(c, 1), prot = s32(c, 2), flags = s32(c, 3), fd = s32(c, 4), off = Number(c.x[5]);
    if (!len) return setErrno(p, E.INVAL) && BigInt.asUintN(64, -1n);
    if (!(flags & MAP_ANON) && (flags & MAP_SHARED)) {   // a shared mapping of a file the app can write must stay coherent with the file: refused (libsystem/tolerant.js)
      const d = ctx.fds.get(fd); if (d?.node) { refuse(p, 'mmap shared writable file', `${d.path}`); setErrno(p, 45); return BigInt.asUintN(64, -1n); }   // ENOTSUP
    }
    if (flags & MAP_FIXED) {
      if (addr % 0x4000) { setErrno(p, E.INVAL); return BigInt.asUintN(64, -1n); }
      const r = p.regionAt(addr); if (!r || addr + len > r.end) throw new APKError(`mmap(MAP_FIXED) at 0x${addr.toString(16)} outside a range the process reserved`, { kind: 'libsystem-vm' });
      p.memory.zero(addr, pageRound(len)); if (!(flags & MAP_ANON)) copyFile(p, fd, off, addr, len); return addr;
    }
    const at = p.mapRegion(pageRound(len), 0x4000, flags & MAP_ANON ? 'mmap (anonymous)' : `mmap (fd ${fd})`, prot, { reusable: true });
    if (!(flags & MAP_ANON)) copyFile(p, fd, off, at, len);
    return at;
  };
  const copyFile = (p, fd, off, at, len) => { const d = ctx.fds.get(fd); if (!d || d.kind !== 'file') throw new APKError(`mmap of descriptor ${fd}, which is not a file`, { kind: 'libsystem-vm' }); const bytes = d.data.subarray(off, Math.min(d.data.length, off + len)); if (bytes.length) p.memory.copyIn(at, bytes); };
  lib.munmap = (p, c) => { const addr = n(c, 0), len = n(c, 1); p.memory.invalidateCode(addr, len); p.unmapRegion?.(addr, len); tolerate(p, 'munmap'); return 0; };
  // protections: recorded on the range (vm_remap reads them), not enforced (libsystem/tolerant.js); a change on an alias-tracked range is checked against its alias
  const protect = (p, at, len, prot) => { const r = p.regionAt(at); if (r) r.prot = prot; (ctx.protections ??= []).push({ start: at, end: at + len, prot }); p.memory.invalidateCode(at, len); if (prot !== 7 && prot !== 3) tolerate(p, 'mprotect'); };
  lib.mprotect = (p, c) => { protect(p, n(c, 0), n(c, 1), s32(c, 2)); return 0; };
  // madvise: MADV_ZERO (11) zero-fills; the other advice keeps the contents (libsystem/tolerant.js)
  lib.madvise = lib.posix_madvise = (p, c) => { if (s32(c, 2) === 11) p.memory.zero(n(c, 0), n(c, 1)); return 0; };
  lib.mlock = lib.munlock = () => 0;
  const vmAllocate = (p, c, addrPtr, size, flags) => {
    const mem = p.memory;
    if (!(flags & 1)) { const want = mem.readPtr(addrPtr); if (want) { const r = p.regionAt(want); if (!r) return KERN_NO_SPACE; mem.zero(want, pageRound(size)); return KERN_SUCCESS; } }   // VM_FLAGS_FIXED inside a reservation
    mem.writePtr(addrPtr, p.mapRegion(pageRound(size), 0x4000, 'vm_allocate', 3, { reusable: true })); return KERN_SUCCESS;
  };
  lib.vm_allocate = lib.mach_vm_allocate = (p, c) => vmAllocate(p, c, n(c, 1), n(c, 2), s32(c, 3));
  lib.vm_deallocate = lib.mach_vm_deallocate = (p, c) => { const addr = n(c, 1), len = n(c, 2); p.memory.invalidateCode(addr, len); p.unmapRegion?.(addr, len); tolerate(p, 'munmap'); return KERN_SUCCESS; };
  lib.vm_protect = lib.mach_vm_protect = (p, c) => { if (!s32(c, 3)) protect(p, n(c, 1), n(c, 2), s32(c, 4)); return KERN_SUCCESS; };   // (task, address, size, set_maximum, new_protection)
  lib.mach_vm_map = lib.vm_map = (p, c) => { const addrPtr = n(c, 1), size = n(c, 2), mask = n(c, 3), flags = s32(c, 4); if (n(c, 5)) { refuse(p, 'mach_vm_map object', `object port 0x${n(c, 5).toString(16)}`); throw new APKError('mach_vm_map of a memory object is not supported (it needs two mappings that share pages)', { kind: 'libsystem-vm' }); } const align = Math.max(0x4000, mask + 1); if (!(flags & 1)) return vmAllocate(p, c, addrPtr, size, flags); p.memory.writePtr(addrPtr, p.mapRegion(pageRound(size), align, 'mach_vm_map', 3, { reusable: true })); return KERN_SUCCESS; };
  lib.mach_task_self = () => 0x103;
  data.mach_task_self_ = p => { const v = p.malloc(8); p.memory.writeU32(v, 0x103); return v; };
  data.vm_page_size = p => { const v = p.malloc(8); p.memory.write64(v, 0x4000n); return v; };
  data.vm_page_mask = p => { const v = p.malloc(8); p.memory.write64(v, 0x3fffn); return v; };
  data.vm_page_shift = p => { const v = p.malloc(8); p.memory.writeU32(v, 14); return v; };
  // <mach/ndr.h>: the NDR record MIG messages carry, this machine's data representation (little-endian integers, IEEE floats, ASCII): bytes 0 0 0 0 1 0 0 0
  data.NDR_record = p => { const a = p.malloc(8); p.memory.fill(a, 0, 8); p.memory.setByte(a + 4, 1); return a; };
  // <mach/port_obj.h>: no port-object table until port_obj_init makes one (not provided: a call stops by name); its size is the default 65536 (measured)
  data.port_obj_table = p => { const a = p.malloc(8); p.memory.writePtr(a, 0); return a; };
  data.port_obj_table_size = p => { const a = p.malloc(4); p.memory.writeU32(a, 65536); return a; };
  // <mach/mach_init.h>: the hook mach's own printf goes through, NULL (stderr) unless the app sets one
  data.vprintf_stderr_func = p => { const a = p.malloc(8); p.memory.writePtr(a, 0); return a; };
  data.vm_kernel_page_size = data.vm_page_size; data.vm_kernel_page_mask = data.vm_page_mask; data.vm_kernel_page_shift = data.vm_page_shift;
  lib.getpagesize = () => ctx.device.pageSize;
  lib.sysconf = (p, c) => { const name = s32(c, 0); switch (name) { case 29: return ctx.device.pageSize; case 57: case 58: return ctx.device.cpuCount; case 5: return 256; case 2: return 100; case 200: return ctx.device.memoryBytes / BigInt(ctx.device.pageSize); default: throw new APKError(`sysconf(${name}) is not answered by the lab`, { kind: 'libsystem-sysconf' }); } };   // _SC_PAGESIZE 29, _SC_NPROCESSORS_CONF 57 / ONLN 58, _SC_OPEN_MAX 5, _SC_CLK_TCK 2, _SC_PHYS_PAGES 200

  // ---- sysctl: the keys runtimes read; any other key fails with ENOENT naming it in the report
  const NCPU = ctx.device.cpuCount, intKeys = { 'hw.pagesize': ctx.device.pageSize, 'hw.ncpu': NCPU, 'hw.activecpu': NCPU, 'hw.physicalcpu': NCPU, 'hw.logicalcpu': NCPU, 'hw.physicalcpu_max': NCPU, 'hw.logicalcpu_max': NCPU, 'hw.cachelinesize': 64, 'hw.l1dcachesize': 65536, 'hw.l2cachesize': 4194304, 'hw.cputype': 0x0100000c, 'hw.cpusubtype': 0, 'hw.byteorder': 1234,
    'hw.optional.floatingpoint': 1, 'hw.optional.neon': 1, 'hw.optional.AdvSIMD': 1, 'hw.optional.arm64': 1, 'hw.optional.armv8_1_atomics': 1, 'hw.optional.arm.FEAT_LSE': 1, 'hw.optional.arm.FEAT_FP16': 0, 'hw.optional.neon_fp16': 0, 'hw.optional.neon_hpfp': 0, 'hw.optional.armv8_crc32': 0, 'hw.optional.arm.FEAT_CRC32': 0, 'hw.optional.arm.FEAT_AES': 0, 'hw.optional.arm.FEAT_SHA1': 0, 'hw.optional.arm.FEAT_SHA256': 0, 'hw.optional.arm.FEAT_SHA512': 0, 'hw.optional.arm.FEAT_SHA3': 0, 'hw.optional.arm.FEAT_DotProd': 0, 'hw.optional.arm.FEAT_PAuth': 0, 'hw.optional.arm.FEAT_BF16': 0, 'hw.optional.arm.FEAT_I8MM': 0, 'hw.optional.arm.FEAT_JSCVT': 0, 'hw.optional.arm.FEAT_FCMA': 0, 'hw.optional.arm.FEAT_LRCPC': 0, 'hw.optional.arm.FEAT_LRCPC2': 0, 'hw.optional.arm.FEAT_FHM': 0, 'hw.optional.arm.FEAT_SME': 0, 'hw.optional.arm.FEAT_SME2': 0, 'hw.optional.armv8_2_sha512': 0, 'hw.optional.armv8_2_sha3': 0, 'hw.optional.armv8_2_fhm': 0, 'hw.optional.armv8_3_compnum': 0,
    'kern.osrevision': 199506, 'kern.maxproc': 2000, 'kern.argmax': 1048576, 'kern.hz': 100, 'vm.overcommit': 0, 'kern.secure_kernel': 0, 'sysctl.proc_translated': 0 };
  const int64Keys = { 'hw.memsize': ctx.device.memoryBytes, 'hw.memsize_usable': ctx.device.memoryUsableBytes ?? ctx.device.memoryBytes, 'hw.cpufrequency': ctx.device.cpuFrequencyHz, 'hw.tbfrequency': BigInt(ctx.device.timebaseHz) };
  // hw.physmem: a 32-bit sysctl holding the low 32 bits of the usable memory (hw.memsize_usable), 4 bytes whatever the buffer (measured on macOS 27.2.1:
  // 64 GiB, usable 67,903,193,088, physmem 3,478,683,648, length 4 with an 8-byte buffer). NSRealMemoryAvailable reads it.
  const u32Keys = { 'hw.physmem': Number(BigInt.asUintN(32, ctx.device.memoryUsableBytes ?? ctx.device.memoryBytes)) };
  const D = ctx.device, stringKeys = { 'hw.machine': D.machine, 'hw.model': D.machine, 'kern.ostype': 'Darwin', 'kern.osrelease': D.kernelRelease, 'kern.version': D.kernelVersion, 'kern.osversion': D.osBuild, 'kern.osproductversion': D.osVersion.replace(/\.0$/, ''), 'kern.hostname': D.hostname, 'hw.targettype': 'virtual' };   // libsystem/device.js
  const MIB = { '6.7': 'hw.pagesize', '6.3': 'hw.ncpu', '6.25': 'hw.activecpu', '6.24': 'hw.memsize', '6.5': 'hw.physmem', '6.1': 'hw.machine', '6.2': 'hw.model', '1.1': 'kern.ostype', '1.2': 'kern.osrelease', '1.4': 'kern.version', '1.10': 'kern.hostname', '1.21': 'kern.boottime', '1.65': 'kern.osversion' };
  const answer = (p, name, oldp, oldlenp, newp) => {
    const mem = p.memory;
    if (newp) throw new APKError(`sysctl: setting ${name} is not supported`, { kind: 'libsystem-sysctl' });
    let bytes;
    if (name in intKeys) { bytes = new Uint8Array(4); new DataView(bytes.buffer).setInt32(0, intKeys[name], true); }
    else if (name in u32Keys) { bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, u32Keys[name], true); }
    else if (name in int64Keys) { bytes = new Uint8Array(8); new DataView(bytes.buffer).setBigInt64(0, int64Keys[name], true); }
    else if (name in stringKeys) { const t = new TextEncoder().encode(stringKeys[name]); bytes = new Uint8Array(t.length + 1); bytes.set(t); }
    // kern.boottime (CTL_KERN 21, KERN_BOOTTIME): struct timeval { tv_sec (8 bytes), tv_usec (4), padding (4) }, 16 bytes, the wall-clock time the device's
    // uptime started, with its microseconds; the same value on every read of a run (measured on macOS 27.2: by name and by MIB 1.21, length 16 whatever the room)
    else if (name === 'kern.boottime') { const us = ctx.bootTimeUs ??= BigInt(Math.floor((p.wallMs() - p.now()) * 1000)); bytes = new Uint8Array(16); const v = new DataView(bytes.buffer); v.setBigInt64(0, us / 1000000n, true); v.setInt32(8, Number(us % 1000000n), true); }
    else { (ctx.sysctlMisses ??= new Set()).add(name); return setErrno(p, E.NOENT); }
    if (oldlenp) {
      const room = mem.readPtr(oldlenp);
      if (oldp) { if (room < bytes.length && !(name in intKeys && room === 8)) { mem.writePtr(oldlenp, 0); return setErrno(p, E.NOMEM); }   /* too small: ENOMEM, a length of 0 and the buffer untouched, for every kind of key (measured on macOS 27.2) */ if (name in intKeys && room === 8) { const b8 = new Uint8Array(8); new DataView(b8.buffer).setBigInt64(0, BigInt(intKeys[name]), true); bytes = b8; } mem.copyIn(oldp, bytes); }
      mem.writePtr(oldlenp, bytes.length);
    }
    return 0;
  };
  lib.sysctlbyname = (p, c) => answer(p, p.readString(n(c, 0)), n(c, 1), n(c, 2), n(c, 3));
  // {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid}: the process's own struct kinfo_proc (648 bytes) as a running process that is not being debugged answers
  // (measured on macOS 27.2 without a debugger: p_flag P_LP64 | P_EXEC, no P_TRACED; p_stat SRUN; no controlling terminal), with the device identity's user
  // and group (libsystem/device.js); any other pid has no entry (0 bytes, as for a pid that does not exist). A size query answers (entries + 5) * 648, xnu's
  // KERN_PROCSLOP. The parent is launchd (1) and the process its own group leader: NOT YET MEASURED on a device.
  const KINFO = 648;
  const kinfoProc = (p, pid, oldp, oldlenp) => {
    const mem = p.memory, mine = pid === p.pid, size = mine ? KINFO : 0;
    if (!oldlenp) return 0;
    if (!oldp) { mem.writePtr(oldlenp, ((mine ? 1 : 0) + 5) * KINFO); return 0; }
    if (mem.readPtr(oldlenp) < size) { mem.writePtr(oldlenp, 0); return setErrno(p, E.NOMEM); }   // too small: ENOMEM and a length of 0 (measured on macOS)
    if (mine) {
      const b = new Uint8Array(KINFO), v = new DataView(b.buffer), D = ctx.device, comm = new TextEncoder().encode(ctx.prognameStr ? p.readString(ctx.prognameStr) : '').subarray(0, 16);
      v.setInt32(32, 0x4004, true); b[36] = 2; v.setInt32(40, p.pid, true); b.set(comm, 243);
      v.setUint32(392, D.uid, true); v.setUint32(396, D.uid, true); v.setUint32(400, D.gid, true); v.setUint32(404, D.gid, true);   // e_pcred: p_ruid, p_svuid, p_rgid, p_svgid
      v.setInt32(416, 1, true); v.setUint32(420, D.uid, true); v.setInt16(424, 1, true); v.setUint32(428, D.gid, true);           // e_ucred: cr_ref, cr_uid, cr_ngroups, cr_groups[0]
      v.setInt32(560, 1, true); v.setInt32(564, p.pid, true); v.setInt32(572, -1, true);                                          // e_ppid, e_pgid, e_tdev (NODEV)
      mem.copyIn(oldp, b);
    }
    mem.writePtr(oldlenp, size); return 0;
  };
  lib.sysctl = (p, c) => { const mib = n(c, 0), len = u32(c, 1), parts = []; for (let i = 0; i < len; i++) parts.push(p.memory.int32(mib + 4 * i));
    if (len === 4 && parts[0] === 1 && parts[1] === 14 && parts[2] === 1) { if (n(c, 4)) return setErrno(p, E.PERM); return kinfoProc(p, parts[3], n(c, 2), n(c, 3)); }
    const key = parts.join('.'), name = MIB[key]; if (!name) { (ctx.sysctlMisses ??= new Set()).add(`mib ${key}`); return setErrno(p, E.NOENT); } return answer(p, name, n(c, 2), n(c, 3), n(c, 4)); };
  lib.sysctlnametomib = (p, c) => { const name = p.readString(n(c, 0)), key = Object.entries(MIB).find(([, v]) => v === name)?.[0]; if (!key) return setErrno(p, E.NOENT); const parts = key.split('.').map(Number); parts.forEach((v, i) => p.memory.setInt32(n(c, 1) + 4 * i, v)); p.memory.writePtr(n(c, 2), parts.length); return 0; };
  lib.getrlimit = (p, c) => { const r = s32(c, 0), at = n(c, 1); const cur = r === 3 ? 8n * 1024n * 1024n : r === 8 ? 256n : 0x7fffffffffffffffn; p.memory.write64(at, cur); p.memory.write64(at + 8, 0x7fffffffffffffffn); return 0; };   // RLIMIT_STACK 3, RLIMIT_NOFILE 8
  lib.setrlimit = p => { tolerate(p, 'setrlimit'); return 0; };
  lib.getrusage = (p, c) => { p.memory.fill(n(c, 1), 0, 144); tolerate(p, 'getrusage'); return 0; };
  // restartable ranges (objc_msgSend's cache probe, task_restartable_range_t { u64 location; u16 length; u16 recovery_offs; u32 flags }): synchronize sends
  // every other thread whose pc is inside a range to its recovery address, as the kernel does on the next return to user space (the objc front's algorithm)
  lib.task_restartable_ranges_register = (p, c) => { const at = n(c, 1), count = u32(c, 2); for (let i = 0; i < count; i++) (ctx.restartable ??= []).push({ location: Number(p.memory.read64(at + 16 * i)), length: p.memory.uint16(at + 16 * i + 8), recovery: p.memory.uint16(at + 16 * i + 10) }); return KERN_SUCCESS; };
  lib.task_restartable_ranges_synchronize = (p) => { const self = p.threads.current; for (const t of p.threads.threads.values()) { if (t === self || t.state === 'done') continue; const pc = t.cpu.pc, r = (ctx.restartable ?? []).find(r => pc >= r.location && pc < r.location + r.length); if (r) t.cpu.pc = r.location + r.recovery; } return KERN_SUCCESS; };
  // vm_remap(target, *address, size, mask, flags, src_task, src_address, copy, *cur, *max, inherit). copy = TRUE is a copy, which the lab makes exactly
  // (libobjc's block trampolines remap their code page this way). copy = FALSE asks for two ranges that share their pages: the lab has one flat memory, so
  // it refuses that by name for memory that is writable in either range (KERN_INVALID_ARGUMENT), and for read-only or executable memory it copies and tracks
  // both ranges as aliases, so the first write to either (the moment a copy and a shared mapping would differ) stops the run by name. libsystem/tolerant.js.
  const protAt = (p, at) => {
    const img = p.dyld?.images.find(i => at >= i.start && at < i.end), seg = img?.segments.find(s => at >= s.address && at < s.address + s.vmsize);
    let prot = seg ? seg.initprot : p.regionAt(at)?.prot ?? 3;
    for (const r of ctx.protections ?? []) if (at >= r.start && at < r.end) prot = r.prot;   // the latest mprotect / vm_protect wins
    return prot;
  };
  const watchAliases = p => {
    if (ctx.aliasWatch) return; ctx.aliasWatch = true;
    const prev = p.memory.onWrite;
    p.memory.onWrite = (address, length) => {
      prev?.(address, length);
      for (const al of ctx.aliases ?? []) for (const [start, other] of [[al.a, al.b], [al.b, al.a]]) if (address < start + al.size && address + length > start)
        throw new APKError(`a write to 0x${address.toString(16)}, inside a range vm_remap(copy = FALSE) made an alias of 0x${(other + (address - start)).toString(16)}: the lab copied the read-only pages and cannot share them, so this write would not be seen through the other range (libsystem/tolerant.js)`, { kind: 'libsystem-vm-alias' });
    };
  };
  lib.vm_remap = lib.mach_vm_remap = (p, c) => {
    // arguments 9-11 (cur_protection*, max_protection*, inheritance) are on the stack: Apple arm64 places stack arguments at their natural alignment (8, 8, then a 4-byte int)
    const mem = p.memory, addrPtr = n(c, 1), size = n(c, 2), mask = n(c, 3), flags = s32(c, 4), src = n(c, 6), copy = (Number(c.x[7]) & 0xff) !== 0, sp = Number(c.x[31]), curP = mem.readPtr(sp), maxP = mem.readPtr(sp + 8);
    let srcProt = 0; for (let at = src; at < src + Math.max(size, 1); at += 0x4000) srcProt |= protAt(p, at);
    if (!copy) {
      const dstWant = flags & 1 ? null : mem.readPtr(addrPtr), dstProt = dstWant === null ? 0 : protAt(p, dstWant);
      if ((srcProt | dstProt) & PROT_WRITE) { refuse(p, 'vm_remap share writable', `${size} bytes at 0x${src.toString(16)}`); return KERN_INVALID_ARGUMENT; }
    }
    let at;
    if (flags & 1) at = p.mapRegion(pageRound(size), Math.max(0x4000, mask + 1), 'vm_remap', 3, { reusable: copy });   // VM_FLAGS_ANYWHERE (only copies are reusable; read-only aliases keep watch tracking)
    else { at = mem.readPtr(addrPtr); if (!p.regionAt(at)) throw new APKError(`vm_remap to 0x${at.toString(16)}, which is not mapped`, { kind: 'libsystem-vm' }); }
    if (size) mem.copyIn(at, mem.bytes(src, size).slice());
    if (!copy && size) { (ctx.aliases ??= []).push({ a: src, b: at, size }); watchAliases(p); mem.watch(src, size); mem.watch(at, size); tolerate(p, 'vm_remap share read-only', `${size} bytes at 0x${src.toString(16)}`); }
    (ctx.protections ??= []).push({ start: at, end: at + size, prot: srcProt });
    mem.writePtr(addrPtr, at); if (curP) mem.writeU32(curP, srcProt); if (maxP) mem.writeU32(maxP, 7); return KERN_SUCCESS;
  };
  // mach_error_string: macOS's texts for every system, subsystem and code (libsystem/mach-errors.js, generated from the macOS oracle); NULL where macOS answers NULL
  const errorTexts = new Map();
  lib.mach_error_string = (p, c) => {
    const e = u32(c, 0), sys = (e >>> 26) & 0x3f, sub = (e >>> 14) & 0xfff;
    let text = MACH_ERRORS.CODES[e];
    if (text === undefined) { const r = MACH_ERRORS.SUBSYSTEMS[sys]?.find(([a, b]) => sub >= a && sub <= b); text = r ? r[2] : MACH_ERRORS.SYSTEMS[sys] ?? null; }
    if (text === null) return 0;
    if (!errorTexts.has(text)) errorTexts.set(text, p.allocString(text)); return errorTexts.get(text);
  };
  lib.os_variant_allows_internal_security_policies = lib.os_variant_has_internal_diagnostics = lib.os_variant_has_internal_content = lib.os_variant_is_darwinos = () => 0;   // a customer (non-internal) device
  lib.os_fault_with_payload = (p, c) => { p.log(`os_fault_with_payload: ${n(c, 4) ? p.readString(n(c, 4)) : ''}`); return 0; };
  // backtrace(buffer, size): the return addresses of the frame-pointer chain, starting with the caller's (Darwin's thread_stack_pcs: [fp] = the caller's fp,
  // [fp + 8] = its return address), stopping at a null or non-increasing frame pointer or one outside the guest memory
  lib.backtrace = (p, c) => {
    const mem = p.memory, buf = n(c, 0), max = s32(c, 1); let count = 0;
    if (max > 0) { mem.writePtr(buf, Number(c.x[30])); count = 1; }
    for (let fp = Number(c.x[29]), prev = 0; count < max && fp > prev && fp % 8 === 0 && mem.contains(fp, 16); prev = fp, fp = mem.readPtr(fp)) {
      const ret = mem.readPtr(fp + 8); if (!ret) break;
      if (count === 1 && ret === Number(c.x[30])) continue;   // a leaf caller that did not save lr: its frame record holds its own return address
      mem.writePtr(buf + 8 * count++, ret);
    }
    return count;
  };
  // task_info(task, flavor, info, count*) for the task's own basic information, laid out as the SDK's mach/task_info.h (pack 4; sizes and offsets measured on macOS):
  //   TASK_BASIC_INFO_64 (18 on arm64, task_basic_info_64_2: 40 bytes, count 10), MACH_TASK_BASIC_INFO (20: 48 bytes, count 12), TASK_THREAD_TIMES_INFO (3: 16 bytes, count 4).
  // The sizes are the process's own: virtual = every image and mapped region, resident = the same (the lab keeps all of its memory resident; it never pages out),
  // resident_size_max = the largest resident size answered so far. CPU time is the monotonic clock, as CLOCK_PROCESS_CPUTIME_ID (recorded: 'cpu clock'); system time 0.
  // suspend_count 0, policy POLICY_TIMESHARE (1), as macOS answers. A count below the flavor's is KERN_INVALID_ARGUMENT (macOS); a larger one is set to the flavor's.
  // Another flavor (TASK_VM_INFO, TASK_DYLD_INFO, ...) stops the run by name.
  const taskBytes = p => { let total = 0; for (const i of p.dyld?.images ?? []) total += i.end - i.start; for (const r of p.regions) total += r.end - r.start; return total; };
  const timeValue = (mem, at, ns) => { mem.writeU32(at, Number(ns / 1000000000n)); mem.writeU32(at + 4, Number((ns % 1000000000n) / 1000n)); };
  // TASK_VM_INFO (22): task_vm_info (372 bytes, count 93; revisions 36, 38, 42, 84, 86, 87, 89, 93, measured): a count below 36 is KERN_INVALID_ARGUMENT, a
  // larger one is answered with the largest revision it holds. virtual, resident, internal and phys_footprint are the process's mapped bytes (as above), the
  // peaks the largest answered, min and max the lowest and highest mapped addresses, limit_bytes_remaining what iOS's per-app limit leaves (device.js)
  const VM_REVS = [36, 38, 42, 84, 86, 87, 89, 93];
  const taskVmInfo = (p, info, countPtr) => {
    const mem = p.memory, asked = countPtr ? mem.readU32(countPtr) : 0; if (asked < 36) return KERN_INVALID_ARGUMENT;
    const count = VM_REVS.filter(r => r <= asked).at(-1), size = taskBytes(p); ctx.residentMax = Math.max(ctx.residentMax ?? 0, size);
    const spans = [...(p.dyld?.images ?? []).map(i => [i.start, i.end]), ...p.regions.map(r => [r.start, r.end])];
    mem.fill(info, 0, count * 4);
    mem.write64(info, BigInt(size)); mem.writeU32(info + 8, p.regions.length); mem.writeU32(info + 12, ctx.device.pageSize);
    mem.write64(info + 16, BigInt(size)); mem.write64(info + 24, BigInt(ctx.residentMax)); mem.write64(info + 48, BigInt(size)); mem.write64(info + 56, BigInt(ctx.residentMax));
    if (count >= 38) mem.write64(info + 144, BigInt(size));   // phys_footprint
    if (count >= 42) { mem.write64(info + 152, BigInt(Math.min(...spans.map(x => x[0])))); mem.write64(info + 160, BigInt(Math.max(...spans.map(x => x[1])))); }
    if (count >= 84) mem.write64(info + 168, BigInt(ctx.residentMax));   // ledger_phys_footprint_peak
    if (count >= 86) mem.write64(info + 336, BigInt(Math.max(0, Number(ctx.device.appMemoryLimitBytes ?? 0) - size)));   // limit_bytes_remaining
    mem.writeU32(countPtr, count); return KERN_SUCCESS;
  };
  lib.task_info = (p, c) => {
    const flavor = s32(c, 1), info = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (flavor === 22) return taskVmInfo(p, info, countPtr);
    if (flavor === 17) {   // TASK_DYLD_INFO: struct task_dyld_info { all_image_info_addr, all_image_info_size, all_image_info_format } (20 bytes, count 5)
      if (!countPtr || mem.readU32(countPtr) < 5) return KERN_INVALID_ARGUMENT;
      ctx.allImageInfosProcess = p; const at = ctx.dyldAllImageInfos(p); mem.write64(info, BigInt(at)); mem.write64(info + 8, 368n); mem.writeU32(info + 16, 1); mem.writeU32(countPtr, 5); return KERN_SUCCESS;
    }
    const want = { 18: 10, 20: 12, 3: 4 }[flavor];
    if (want === undefined) throw new APKError(`task_info flavor ${flavor} is not answered by the lab`, { kind: 'libsystem-mach' });
    if (!countPtr || mem.readU32(countPtr) < want) return KERN_INVALID_ARGUMENT;
    tolerate(p, 'cpu clock');
    const size = taskBytes(p), cpu = monoNs(p); ctx.residentMax = Math.max(ctx.residentMax ?? 0, size);
    mem.fill(info, 0, want * 4);
    if (flavor === 18) { mem.writeU32(info, 0); mem.write64(info + 4, BigInt(size)); mem.write64(info + 12, BigInt(size)); timeValue(mem, info + 20, cpu); timeValue(mem, info + 28, 0n); mem.writeU32(info + 36, 1); }
    else if (flavor === 20) { mem.write64(info, BigInt(size)); mem.write64(info + 8, BigInt(size)); mem.write64(info + 16, BigInt(ctx.residentMax)); timeValue(mem, info + 24, cpu); timeValue(mem, info + 32, 0n); mem.writeU32(info + 40, 1); mem.writeU32(info + 44, 0); }
    else { timeValue(mem, info, cpu); timeValue(mem, info + 8, 0n); }   // TASK_THREAD_TIMES_INFO: the live threads' times
    mem.writeU32(countPtr, want); return KERN_SUCCESS;
  };
}
