// The Mach calls a CPU-usage or memory sampler makes about its own task, its threads and the host: task_threads, thread_info, the host port and its
// information (host_info, host_statistics, host_statistics64, host_processor_info, processor_set_default, host_page_size). Layouts are the SDK's
// (mach/thread_info.h, mach/host_info.h, mach/vm_statistics.h; sizes and offsets measured on macOS 27.2 for the iPhoneOS27.2 SDK, which has the same ones),
// codes and counts as macOS answers them (tests/src/task-threads.c against macOS). Values about the machine come from the device identity (device.js);
// CPU times follow the rule of task_info (the monotonic clock, recorded as 'cpu clock': the lab does not measure CPU time per thread). Other flavors stop
// the run by name.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno } from './libc.js';
import { tolerate } from './tolerant.js';

const KERN_SUCCESS = 0, KERN_INVALID_ARGUMENT = 4, KERN_FAILURE = 5, MACH_SEND_INVALID_DEST = 0x10000003;
const TASK_SELF = 0x103, HOST_SELF = 0x107, PSET_DEFAULT = 0x10b;   // names below the ones mach-ports.js hands out (from 0x203)
const TH_STATE_RUNNING = 1, TH_STATE_WAITING = 3, TH_FLAGS_SWAPPED = 1, POLICY_TIMESHARE = 1, CPU_TYPE_ARM64 = 0x0100000c, CPU_SUBTYPE_ARM64_ALL = 0;
const HOST_VM_INFO64_COUNT = 104, HOST_VM_INFO64_REV0_COUNT = 38;   // measured (sizeof vm_statistics64 / 4; offsetof decompressions / 4 is REV0)

export function addMachHost(lib, data, ctx) {
  ctx.hostCpu = { type: CPU_TYPE_ARM64, subtype: CPU_SUBTYPE_ARM64_ALL };   // what HOST_BASIC_INFO answers; NXGetLocalArchInfo (libsystem/libmacho.js) looks the same pair up
  const dev = () => ctx.device;
  const threadOfPort = (p, port) => { const tid = p.tidOfThreadPort(port); const t = p.threads?.threads.get(tid); return t && t.state !== 'done' ? t : null; };
  const live = p => [...p.threads.threads.values()].filter(t => t.state !== 'done').sort((a, b) => a.tid - b.tid);
  const timeValue = (mem, at, ms) => { const us = Math.max(0, Math.floor(ms * 1000)); mem.writeU32(at, Math.floor(us / 1e6)); mem.writeU32(at + 4, us % 1e6); };
  const runState = (p, t) => t === p.threads.current || t.state === 'running' || t.state === 'runnable' ? TH_STATE_RUNNING : TH_STATE_WAITING;
  const cpuMs = (p, t) => { tolerate(p, 'cpu clock'); return p.now() - (t.main ? 0 : t.createdMs ?? 0); };

  // task_threads(task, thread_act_array_t *list, count*): every live thread of the task as a send right, in a vm_allocate'd array the caller frees
  lib.task_threads = (p, c) => {
    if (u32(c, 0) !== TASK_SELF) return MACH_SEND_INVALID_DEST;
    const ts = live(p), a = p.malloc(Math.max(1, ts.length) * 4);   // the list's memory: vm_deallocate of it succeeds (the lab does not unmap; tolerant.js 'munmap')
    ts.forEach((t, i) => p.memory.writeU32(a + 4 * i, p.threadSelfPort(t.tid)));
    p.memory.writePtr(n(c, 1), a); p.memory.writeU32(n(c, 2), ts.length); return KERN_SUCCESS;
  };
  // thread_info(thread, flavor, info, count*): THREAD_BASIC_INFO (3: 40 bytes, count 10), THREAD_IDENTIFIER_INFO (4: 24 bytes, count 6), THREAD_EXTENDED_INFO (5: 112 bytes, count 28)
  lib.thread_info = (p, c) => {
    const t = threadOfPort(p, u32(c, 0)), flavor = s32(c, 1), info = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (!t) return MACH_SEND_INVALID_DEST;
    const want = { 3: 10, 4: 6, 5: 28 }[flavor];
    if (want === undefined) throw new APKError(`thread_info flavor ${flavor} is not answered by the lab (THREAD_BASIC_INFO, THREAD_IDENTIFIER_INFO and THREAD_EXTENDED_INFO are)`, { kind: 'libsystem-mach' });
    if (!countPtr || mem.readU32(countPtr) < want) return KERN_INVALID_ARGUMENT;
    mem.fill(info, 0, want * 4);
    const state = runState(p, t), flags = state === TH_STATE_WAITING ? TH_FLAGS_SWAPPED : 0;   // macOS reports a waiting thread's stack as swapped
    if (flavor === 3) { timeValue(mem, info, cpuMs(p, t)); mem.writeU32(info + 20, POLICY_TIMESHARE); mem.writeU32(info + 24, state); mem.writeU32(info + 28, flags); }
    else if (flavor === 4) { mem.write64(info, BigInt(t.tid)); mem.write64(info + 8, BigInt(t.tp)); mem.write64(info + 16, BigInt(t.tp + 8 * 20)); }   // thread_id (pthread_threadid_np), thread_handle (the TSD base), dispatch_qaddr (TSD slot 20, libdispatch's queue key)
    else {
      timeValue(mem, info, cpuMs(p, t)); mem.writeU32(info + 20, POLICY_TIMESHARE); mem.writeU32(info + 24, state); mem.writeU32(info + 28, flags);
      mem.writeU32(info + 36, 31); mem.writeU32(info + 40, 31); mem.writeU32(info + 44, 63);   // pth_curpri, pth_priority (the default priority), pth_maxpriority, as macOS answers a default thread
      const name = new TextEncoder().encode(t.name ?? '').subarray(0, 63); mem.copyIn(info + 48, name);
    }
    mem.writeU32(countPtr, want); return KERN_SUCCESS;
  };
  // the host
  lib.mach_host_self = () => HOST_SELF;
  const isHost = c => u32(c, 0) === HOST_SELF;
  lib.host_page_size = (p, c) => { if (!isHost(c)) return MACH_SEND_INVALID_DEST; p.memory.write64(n(c, 1), BigInt(dev().pageSize)); return KERN_SUCCESS; };
  // host_info HOST_BASIC_INFO (1: 48 bytes, count 12)
  lib.host_info = (p, c) => {
    if (!isHost(c)) return MACH_SEND_INVALID_DEST;
    const flavor = s32(c, 1), info = n(c, 2), countPtr = n(c, 3), mem = p.memory, d = dev(), cpus = d.cpuCount, bytes = BigInt(d.memoryBytes);
    if (flavor !== 1) throw new APKError(`host_info flavor ${flavor} is not answered by the lab (HOST_BASIC_INFO is)`, { kind: 'libsystem-mach' });
    if (!countPtr || mem.readU32(countPtr) < 12) return KERN_FAILURE;
    mem.fill(info, 0, 48);
    for (const [off, v] of [[0, cpus], [4, cpus], [8, Number(bytes > 0x80000000n ? 0x80000000n : bytes)], [12, CPU_TYPE_ARM64], [16, CPU_SUBTYPE_ARM64_ALL], [20, 0], [24, cpus], [28, cpus], [32, cpus], [36, cpus]]) mem.writeU32(info + off, v);
    mem.write64(info + 40, bytes); mem.writeU32(countPtr, 12); return KERN_SUCCESS;
  };
  // CPU ticks (CLK_TCK 100): user ticks from the process's time on the monotonic clock, the rest of every processor's time idle
  const ticks = p => { tolerate(p, 'cpu clock'); const total = Math.floor(p.now() / 10), cpus = dev().cpuCount; return { user: total, system: 0, idle: Math.max(0, total * cpus - total), nice: 0 }; };
  lib.host_statistics = (p, c) => {
    if (!isHost(c)) return MACH_SEND_INVALID_DEST;
    const flavor = s32(c, 1), info = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (flavor !== 3) throw new APKError(`host_statistics flavor ${flavor} is not answered by the lab (HOST_CPU_LOAD_INFO is)`, { kind: 'libsystem-mach' });
    if (!countPtr || mem.readU32(countPtr) < 4) return KERN_FAILURE;
    const t = ticks(p); mem.writeU32(info, t.user); mem.writeU32(info + 4, t.system); mem.writeU32(info + 8, t.idle); mem.writeU32(info + 12, t.nice); mem.writeU32(countPtr, 4); return KERN_SUCCESS;
  };
  // host_statistics64 HOST_VM_INFO64 (4): page counts of the device's memory; the process's own mapped bytes are active, the rest free, every lifetime counter 0
  lib.host_statistics64 = (p, c) => {
    if (!isHost(c)) return MACH_SEND_INVALID_DEST;
    const flavor = s32(c, 1), info = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (flavor !== 4) throw new APKError(`host_statistics64 flavor ${flavor} is not answered by the lab (HOST_VM_INFO64 is)`, { kind: 'libsystem-mach' });
    const asked = countPtr ? mem.readU32(countPtr) : 0;
    if (asked < HOST_VM_INFO64_REV0_COUNT) return KERN_FAILURE;
    const count = Math.min(asked, HOST_VM_INFO64_COUNT), page = dev().pageSize, all = Number(BigInt(dev().memoryBytes) / BigInt(page));
    let used = 0; for (const i of p.dyld?.images ?? []) used += i.end - i.start; for (const r of p.regions) used += r.end - r.start;
    const active = Math.min(all, Math.ceil(used / page));
    mem.fill(info, 0, count * 4); mem.writeU32(info, all - active); mem.writeU32(info + 4, active);   // free_count, active_count (inactive, wire 0)
    mem.writeU32(countPtr, count); return KERN_SUCCESS;
  };
  // host_processor_info PROCESSOR_CPU_LOAD_INFO (2): per processor { user, system, idle, nice } ticks, in a vm_allocate'd array the caller frees
  lib.host_processor_info = (p, c) => {
    if (!isHost(c)) return MACH_SEND_INVALID_DEST;
    const flavor = s32(c, 1), mem = p.memory, cpus = dev().cpuCount;
    if (flavor !== 2) throw new APKError(`host_processor_info flavor ${flavor} is not answered by the lab (PROCESSOR_CPU_LOAD_INFO is)`, { kind: 'libsystem-mach' });
    const t = ticks(p), a = p.malloc(cpus * 16);
    for (let i = 0; i < cpus; i++) { const at = a + 16 * i, user = i === 0 ? t.user : 0; mem.writeU32(at, user); mem.writeU32(at + 4, 0); mem.writeU32(at + 8, Math.floor(p.now() / 10) - user); mem.writeU32(at + 12, 0); }
    mem.writeU32(n(c, 2), cpus); mem.writePtr(n(c, 3), a); mem.writeU32(n(c, 4), cpus * 4); return KERN_SUCCESS;
  };
  lib.processor_set_default = (p, c) => { if (!isHost(c)) return MACH_SEND_INVALID_DEST; p.memory.writeU32(n(c, 1), PSET_DEFAULT); return KERN_SUCCESS; };
  // ---- the process looking at itself (crash reporters, performance monitors)
  const exePath = p => p.dyld?.main?.path ?? '';
  const putString = (p, at, size, text) => { const b = new TextEncoder().encode(text); const k = Math.min(b.length, Math.max(0, size - 1)); p.memory.copyIn(at, b.subarray(0, k)); if (size > 0) p.memory.setByte(at + k, 0); return k; };
  // proc_pidpath(pid, buffer, size): the executable's path for the process's own pid; another pid has no process (0, ESRCH), as macOS answers a pid that does not exist
  lib.proc_pidpath = (p, c) => { if (s32(c, 0) !== p.pid) { setErrno(p, 3); return 0; } const path = exePath(p); return putString(p, n(c, 1), u32(c, 2), path); };
  // proc_name(pid, buffer, size): the process's name (the executable's file name, up to 2 * MAXCOMLEN = 32 bytes)
  lib.proc_name = (p, c) => { if (s32(c, 0) !== p.pid) { setErrno(p, 3); return 0; } const name = exePath(p).split('/').pop().slice(0, 32); return putString(p, n(c, 1), u32(c, 2), name); };
  // os_proc_available_memory: the bytes the app may still allocate before the OS ends it (iOS's per-app limit, device.js appMemoryLimitBytes, minus what it maps)
  const mappedBytes = p => { let used = 0; for (const i of p.dyld?.images ?? []) used += i.end - i.start; for (const r of p.regions) used += r.end - r.start; return used; };
  lib.os_proc_available_memory = p => BigInt(Math.max(0, Number(dev().appMemoryLimitBytes ?? 0) - mappedBytes(p)));
  // the address space as regions: each image's segments with their protections, and every other mapping of the process (heap, stacks, anonymous memory)
  const PROT = s => (s.includes('r') ? 1 : 0) | (s.includes('w') ? 2 : 0) | (s.includes('x') ? 4 : 0);
  const regionList = p => {
    const out = [], images = p.dyld?.images ?? [];
    for (const img of images) for (const seg of img.segments ?? []) if (seg.address !== undefined && seg.vmsize > 0) out.push({ start: seg.address, end: seg.address + seg.vmsize, prot: PROT(seg.protection ?? 'r--'), max: seg.maxprot ?? PROT(seg.protection ?? 'r--'), file: true });
    for (const r of p.regions) if (!images.some(i => i.start === r.start)) out.push({ start: r.start, end: r.end, prot: r.prot ?? 3, max: 7, file: false });
    return out.sort((a, b) => a.start - b.start);
  };
  const mapped = (p, at, size) => { if (size <= 0) return true; const rs = regionList(p); let pos = at; for (const r of rs) { if (r.end <= pos) continue; if (r.start > pos) return false; pos = r.end; if (pos >= at + size) return true; } return false; };
  // vm_region_recurse_64 / mach_vm_region_recurse(task, address*, size*, depth*, info, count*): the first region at or above *address. The info is
  // vm_region_submap_info_64 (count 21; 19, 17 and 16 for its earlier revisions) or, for a count of 12 to 15, vm_region_submap_short_info_64 (count 12)
  const regionRecurse = (p, c, wide) => {
    if (u32(c, 0) !== TASK_SELF) return MACH_SEND_INVALID_DEST;
    const mem = p.memory, addrPtr = n(c, 1), sizePtr = n(c, 2), depthPtr = n(c, 3), info = n(c, 4), countPtr = n(c, 5), asked = mem.readU32(countPtr), from = Number(mem.read64(addrPtr));
    if (asked < 12) return KERN_INVALID_ARGUMENT;
    const r = regionList(p).find(x => x.end > from); if (!r) return 1;   // KERN_INVALID_ADDRESS: past the last region
    const count = asked >= 21 ? 21 : asked >= 19 ? 19 : asked >= 17 ? 17 : asked >= 16 ? 16 : 12;
    mem.write64(addrPtr, BigInt(r.start)); mem.write64(sizePtr, BigInt(r.end - r.start)); mem.writeU32(depthPtr, 0);
    mem.fill(info, 0, count * 4);
    mem.writeU32(info, r.prot); mem.writeU32(info + 4, r.max); mem.writeU32(info + 8, 1);   // protection, max_protection, inheritance VM_INHERIT_COPY
    const share = r.file ? 1 : 3;   // SM_COW for a file's pages, SM_PRIVATE for anonymous memory
    if (count === 12) { mem.writeU32(info + 24, 1); mem.setByte(info + 31, share); }   // the short form: ref_count, share_mode
    else { mem.writeU32(info + 40, 1); mem.setByte(info + 47, share); }   // ref_count, share_mode; resident and dirty page counts NOT MEASURED (0)
    mem.writeU32(countPtr, count); return KERN_SUCCESS;
  };
  lib.vm_region_recurse_64 = (p, c) => regionRecurse(p, c, false);
  lib.mach_vm_region_recurse = (p, c) => regionRecurse(p, c, true);
  // reading the process's own memory: the range must be mapped (else KERN_INVALID_ADDRESS, as macOS answers)
  const readSelf = (p, c) => { if (u32(c, 0) !== TASK_SELF) return MACH_SEND_INVALID_DEST; const at = n(c, 1), size = n(c, 2); if (!mapped(p, at, size)) return 1; return null; };
  lib.mach_vm_read_overwrite = lib.vm_read_overwrite = (p, c) => { const bad = readSelf(p, c); if (bad !== null) return bad; const at = n(c, 1), size = n(c, 2), to = n(c, 3); if (!mapped(p, to, size)) return 1; p.memory.copyIn(to, p.memory.bytes(at, size).slice()); if (n(c, 4)) p.memory.write64(n(c, 4), BigInt(size)); return KERN_SUCCESS; };
  lib.mach_vm_read = lib.vm_read = (p, c) => { const bad = readSelf(p, c); if (bad !== null) return bad; const at = n(c, 1), size = n(c, 2), a = p.malloc(Math.max(1, size)); p.memory.copyIn(a, p.memory.bytes(at, size).slice()); p.memory.writePtr(n(c, 3), a); p.memory.writeU32(n(c, 4), size); return KERN_SUCCESS; };
  // another thread of the process: its pthread, suspension (it gets no slice while suspended: engine/threads.js), its registers
  lib.pthread_from_mach_thread_np = (p, c) => { const t = threadOfPort(p, u32(c, 0)); return t ? p.threads.selfOf(t) : 0; };
  lib.thread_suspend = (p, c) => {
    const t = threadOfPort(p, u32(c, 0)); if (!t) return MACH_SEND_INVALID_DEST;
    if (t === p.threads.current) throw new APKError('thread_suspend of the calling thread: the lab cannot stop the thread that is running the call (it would never be resumed)', { kind: 'libsystem-mach' });
    if (t.main) throw new APKError('thread_suspend of the main thread from another thread is not provided by the lab (the main thread is driven by the launcher)', { kind: 'libsystem-mach' });
    t.suspendCount = (t.suspendCount ?? 0) + 1; return KERN_SUCCESS;
  };
  lib.thread_resume = (p, c) => { const t = threadOfPort(p, u32(c, 0)); if (!t) return MACH_SEND_INVALID_DEST; if (!t.suspendCount) return KERN_FAILURE; t.suspendCount--; p.threads.wake?.(); return KERN_SUCCESS; };
  // thread_get_state ARM_THREAD_STATE64 (6: x0-x28, fp, lr, sp, pc, cpsr, flags; 272 bytes, count 68) of a thread that is not running the call
  lib.thread_get_state = (p, c) => {
    const t = threadOfPort(p, u32(c, 0)), flavor = s32(c, 1), out = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (!t) return MACH_SEND_INVALID_DEST;
    if (flavor !== 6) throw new APKError(`thread_get_state flavor ${flavor} is not answered by the lab (ARM_THREAD_STATE64 is)`, { kind: 'libsystem-mach' });
    if (mem.readU32(countPtr) < 68) return KERN_INVALID_ARGUMENT;
    const cpu = t.cpu; mem.fill(out, 0, 272);
    for (let i = 0; i < 29; i++) mem.write64(out + 8 * i, BigInt.asUintN(64, cpu.x[i]));
    mem.write64(out + 232, BigInt.asUintN(64, cpu.x[29])); mem.write64(out + 240, BigInt.asUintN(64, cpu.x[30])); mem.write64(out + 248, BigInt(cpu.sp)); mem.write64(out + 256, BigInt(cpu.pc));
    mem.writeU32(out + 264, ((cpu.nzcv?.() ?? 0) << 28) >>> 0);   // cpsr: NZCV in bits 31-28
    mem.writeU32(countPtr, 68); return KERN_SUCCESS;
  };
  // thread_policy_get / thread_policy_set: THREAD_EXTENDED_POLICY (1: timeshare) and THREAD_PRECEDENCE_POLICY (3: importance) read as a default
  // thread's, as macOS answers; setting them (and THREAD_TIME_CONSTRAINT_POLICY, 2) is accepted and not applied (tolerant.js 'thread scheduling')
  lib.thread_policy_get = (p, c) => {
    const t = threadOfPort(p, u32(c, 0)), flavor = s32(c, 1), out = n(c, 2), countPtr = n(c, 3), mem = p.memory;
    if (!t) return MACH_SEND_INVALID_DEST;
    if (flavor !== 1 && flavor !== 3) throw new APKError(`thread_policy_get flavor ${flavor} is not answered by the lab (THREAD_EXTENDED_POLICY and THREAD_PRECEDENCE_POLICY are)`, { kind: 'libsystem-mach' });
    if (mem.readU32(countPtr) < 1) return KERN_INVALID_ARGUMENT;
    mem.writeU32(out, flavor === 1 ? (t.policyTimeshare ?? 1) : (t.policyImportance ?? 0)); mem.writeU32(countPtr, 1); if (n(c, 4)) mem.writeU32(n(c, 4), 0); return KERN_SUCCESS;
  };
  lib.thread_policy_set = (p, c) => {
    const t = threadOfPort(p, u32(c, 0)), flavor = s32(c, 1); if (!t) return MACH_SEND_INVALID_DEST;
    if (flavor !== 1 && flavor !== 2 && flavor !== 3) throw new APKError(`thread_policy_set flavor ${flavor} is not answered by the lab`, { kind: 'libsystem-mach' });
    tolerate(p, 'thread scheduling');
    if (flavor === 1) t.policyTimeshare = p.memory.readU32(n(c, 2)) ? 1 : 0; else if (flavor === 3) t.policyImportance = p.memory.readU32(n(c, 2)) | 0;
    return KERN_SUCCESS;
  };
  lib.thread_switch = (p, c) => { const r = ctx.yieldThread?.(p, c); return r === BLOCKED ? r : KERN_SUCCESS; };   // a hint to run another thread: the caller's slice ends (libsystem/pthread.js yieldThread)
  // ---- exception ports (xnu ipc_tt.c semantics; return codes measured on macOS 27.2 and the iOS 27 Simulator: tests/src/mach-exc.c). The task and each
  // thread keep one action { port, behavior, flavor } per exception type; set, get and swap read and write them as xnu does. The lab never sends an
  // exception message to a handler (a fault stops the run by name: tolerant.js 'exception ports'). A thread has no actions until one is set: its get
  // answers no entries, as xnu's does for a thread whose exc_actions were never allocated.
  const EXC_TYPES = 14, EXC_MASK_VALID = 0x3ffe, MACH_EXCEPTION_MASK = 0xe0000000, MACH_SEND_INVALID_RIGHT = 0x1000000a;
  const FLAVORS = new Set([0, 1, 2, 3, 4, 5, 6, 7, 9, 14, 15, 16, 17, 27]);   // 0, then xnu's VALID_THREAD_STATE_FLAVOR for arm64 (ARM_THREAD_STATE .. ARM_PAGEIN_STATE)
  const taskActions = new Map();   // exception type -> { port, behavior, flavor }
  const NONE = { port: 0, behavior: 0, flavor: 0 };
  const actionsOf = (p, who, create) => { if (who === TASK_SELF) return taskActions; const t = threadOfPort(p, who); if (!t) return null; if (!t.excActions && create) t.excActions = new Map(); return t.excActions ?? false; };
  // a handler must be a send right of the task (or MACH_PORT_NULL); anything else fails as the MIG copyin of the right does
  const sendRight = (p, name) => { if (!name || name === TASK_SELF || name === HOST_SELF || threadOfPort(p, name)) return true; const e = ctx.machPorts.entry(name); return e?.kind === 'port' && e.sends > 0; };
  const checkSet = (p, mask, port, behavior, flavor) => {
    if (!sendRight(p, port)) return MACH_SEND_INVALID_RIGHT;
    if (mask & ~EXC_MASK_VALID) return KERN_INVALID_ARGUMENT;
    const b = (behavior & ~MACH_EXCEPTION_MASK) >>> 0; if (b < 1 || b > 5) return KERN_INVALID_ARGUMENT;
    if (!FLAVORS.has(flavor)) return KERN_INVALID_ARGUMENT;
    return KERN_SUCCESS;
  };
  // the entries of a get or swap: one per distinct { port, behavior, flavor } among the asked types, all of them written (xnu does not stop at the
  // caller's count: measured with a count of 1 and of 0), at most EXC_TYPES_COUNT
  const entriesOf = (actions, mask) => {
    const out = []; if (!actions) return out;
    for (let e = 1; e < EXC_TYPES; e++) if (mask & (1 << e)) { const h = actions.get(e) ?? NONE; const same = out.find(x => x.port === h.port && x.behavior === h.behavior && x.flavor === h.flavor); if (same) same.mask |= 1 << e; else out.push({ ...h, mask: 1 << e }); }
    return out;
  };
  // each handler written out is a send right copied into the task's name space (one more user reference on its name, as measured)
  const writeEntries = (p, entries, masks, countPtr, handlers, behaviors, flavors) => {
    const mem = p.memory;
    for (const x of entries) { const e = x.port ? ctx.machPorts.entry(x.port) : null; if (e?.kind === 'port') e.sends = (e.sends ?? 0) + 1; }
    entries.forEach((x, i) => { mem.writeU32(masks + 4 * i, x.mask >>> 0); mem.writeU32(handlers + 4 * i, x.port); mem.writeU32(behaviors + 4 * i, x.behavior >>> 0); mem.writeU32(flavors + 4 * i, x.flavor >>> 0); });
    mem.writeU32(countPtr, entries.length);
  };
  const setActions = (actions, mask, port, behavior, flavor) => { for (let e = 1; e < EXC_TYPES; e++) if (mask & (1 << e)) actions.set(e, { port, behavior: behavior >>> 0, flavor }); };
  const exceptionSet = (p, c) => {
    const who = u32(c, 0), mask = u32(c, 1), port = u32(c, 2), behavior = u32(c, 3), flavor = s32(c, 4), actions = actionsOf(p, who, true);
    if (actions === null) return MACH_SEND_INVALID_DEST;
    const bad = checkSet(p, mask, port, behavior, flavor); if (bad) return bad;
    tolerate(p, 'exception ports'); setActions(actions, mask, port, behavior, flavor); return KERN_SUCCESS;
  };
  // task_get_exception_ports / thread_get_exception_ports(who, mask, masks[], count*, handlers[], behaviors[], flavors[])
  const exceptionGet = (p, c) => {
    const who = u32(c, 0), mask = u32(c, 1), actions = actionsOf(p, who, false);
    if (actions === null) return MACH_SEND_INVALID_DEST;
    if (mask & ~EXC_MASK_VALID) return KERN_INVALID_ARGUMENT;
    writeEntries(p, entriesOf(actions, mask), n(c, 2), n(c, 3), n(c, 4), n(c, 5), n(c, 6)); return KERN_SUCCESS;
  };
  // task_swap_exception_ports / thread_swap_exception_ports(who, mask, new_port, new_behavior, new_flavor, masks[], count*, old_handlers[],
  // old_behaviors[], old_flavors[]): the old actions of the asked types, then the new ones set (arguments 9 and 10 are on the stack)
  const exceptionSwap = (p, c) => {
    const who = u32(c, 0), mask = u32(c, 1), port = u32(c, 2), behavior = u32(c, 3), flavor = s32(c, 4), actions = actionsOf(p, who, true), mem = p.memory, sp = Number(c.x[31]);
    if (actions === null) return MACH_SEND_INVALID_DEST;
    const bad = checkSet(p, mask, port, behavior, flavor); if (bad) return bad;
    tolerate(p, 'exception ports');
    writeEntries(p, entriesOf(actions, mask), n(c, 5), n(c, 6), n(c, 7), mem.readPtr(sp), mem.readPtr(sp + 8));
    setActions(actions, mask, port, behavior, flavor); return KERN_SUCCESS;
  };
  lib.task_set_exception_ports = lib.thread_set_exception_ports = exceptionSet;
  lib.task_get_exception_ports = lib.thread_get_exception_ports = exceptionGet;
  lib.task_swap_exception_ports = lib.thread_swap_exception_ports = exceptionSwap;
  // exception_raise / exception_raise_state / exception_raise_state_identity (MIG client calls, mach/exc.h): a request to an exception port, waiting for
  // its reply. To a name that is not a send right of the task (MACH_PORT_NULL, a dead name, a receive right only, an unknown name) the send fails with
  // MACH_SEND_INVALID_DEST, as measured. To a live port the request would carry the thread and task as port descriptors and wait for a handler's reply:
  // complex messages are not provided (libsystem/mach-ports.js), so that call stops the run by name.
  const raise = what => (p, c) => {
    const port = u32(c, 0); if (!port || !sendRight(p, port)) return MACH_SEND_INVALID_DEST;
    throw new APKError(`${what} to port 0x${port.toString(16)}: the request (with the thread and task as port descriptors) and the wait for an exception handler's reply are not provided by the lab (complex Mach messages)`, { kind: 'libsystem-mach-port' });
  };
  lib.exception_raise = raise('exception_raise'); lib.exception_raise_state = raise('exception_raise_state'); lib.exception_raise_state_identity = raise('exception_raise_state_identity');
  // task identity tokens (mach/task.h): a token names the task; its control port is mach_task_self. The read, inspect and name ports are kernel objects
  // of their own that the lab does not have (the calls that take them check for the control port), so asking for them stops the run by name.
  lib.task_create_identity_token = (p, c) => { if (u32(c, 0) !== TASK_SELF) return MACH_SEND_INVALID_DEST; p.memory.writeU32(n(c, 1), ctx.machPorts.named({ kind: 'token', task: TASK_SELF })); return KERN_SUCCESS; };
  lib.task_identity_token_get_task_port = (p, c) => {
    const tok = u32(c, 0), flavor = u32(c, 1), out = n(c, 2), e = tok ? ctx.machPorts.entry(tok) : null;
    if (e?.kind !== 'token') return MACH_SEND_INVALID_DEST;
    if (flavor > 3) return KERN_INVALID_ARGUMENT;
    if (flavor === 0) { p.memory.writeU32(out, TASK_SELF); return KERN_SUCCESS; }   // TASK_FLAVOR_CONTROL
    throw new APKError(`task_identity_token_get_task_port(${['', 'TASK_FLAVOR_READ', 'TASK_FLAVOR_INSPECT', 'TASK_FLAVOR_NAME'][flavor]}): the task's read, inspect and name ports are not provided by the lab (only its control port, mach_task_self)`, { kind: 'libsystem-mach' });
  };
  // mstats(): struct mstats { bytes_total, chunks_used, bytes_used, chunks_free, bytes_free } returned in memory (x8), from the lab's heap accounting
  lib.mstats = (p, c) => { const at = n(c, 8), h = p.heap ?? { live: 0, blocks: 0 }, live = h.live ?? 0, total = Math.max(live, h.peak ?? live); for (const [o, v] of [[0, total], [8, h.blocks ?? 0], [16, live], [24, 0], [32, total - live]]) p.memory.write64(at + o, BigInt(v)); };
  // proc_pid_rusage(pid, flavor, buffer) of the process itself: struct rusage_info_v0 .. v6 (96, 144, 160, 232, 296, 304, 464 bytes; measured), with the main
  // image's UUID, user time (mach_absolute_time units, the monotonic clock: tolerant.js 'cpu clock'), resident and footprint sizes (the process's mapped
  // bytes, as task_info) and its start time (0: the clock starts with the process); every counter the lab does not keep is 0
  const RUSAGE = [96, 144, 160, 232, 296, 304, 464];
  lib.proc_pid_rusage = (p, c) => {
    const pid = s32(c, 0), flavor = s32(c, 1), out = n(c, 2), mem = p.memory;
    if (pid !== p.pid) return setErrno(p, 3);
    if (flavor < 0 || flavor >= RUSAGE.length) return setErrno(p, 22);
    tolerate(p, 'cpu clock'); mem.fill(out, 0, RUSAGE[flavor]);
    const uuid = p.dyld?.main?.m?.uuid; if (uuid) mem.copyIn(out, Uint8Array.from(uuid.match(/../g).map(h => parseInt(h, 16))));   // macho.js keeps LC_UUID as hex
    const size = BigInt(mappedBytes(p)), ticks = BigInt(Math.floor(p.now() * 1e6)) * 3n / 125n;
    mem.write64(out + 16, ticks); mem.write64(out + 64, size); mem.write64(out + 72, size); mem.write64(out + 80, 0n);
    if (flavor >= 3) { ctx.footprintMax = Math.max(ctx.footprintMax ?? 0, Number(size)); mem.write64(out + 240, BigInt(ctx.footprintMax)); }   // ri_lifetime_max_phys_footprint (v3+)
    if (flavor >= 4) mem.write64(out + 280, BigInt(ctx.footprintMax));   // ri_interval_max_phys_footprint
    return 0;
  };
  // the Mach clock services: host_get_clock_service(SYSTEM_CLOCK 0 | CALENDAR_CLOCK 1), clock_get_time (the monotonic clock / the wall clock)
  const CLOCK_PORTS = { 0: 0x10f, 1: 0x113 };
  lib.host_get_clock_service = (p, c) => { if (!isHost(c)) return MACH_SEND_INVALID_DEST; const port = CLOCK_PORTS[s32(c, 1)]; if (!port) return KERN_INVALID_ARGUMENT; p.memory.writeU32(n(c, 2), port); return KERN_SUCCESS; };
  lib.clock_get_time = (p, c) => {
    const port = u32(c, 0), out = n(c, 1); if (port !== CLOCK_PORTS[0] && port !== CLOCK_PORTS[1]) return MACH_SEND_INVALID_DEST;
    const ms = port === CLOCK_PORTS[1] ? p.readWall() : p.readClock(), ns = BigInt(Math.floor(ms * 1e6));
    p.memory.writeU32(out, Number(ns / 1000000000n)); p.memory.writeU32(out + 4, Number(ns % 1000000000n)); return KERN_SUCCESS;
  };
  // proc_listpids: other processes, as an app's sandbox shows them, are NOT MEASURED; refused by name in both modes (tolerant.js 'process list')
  lib.proc_listpids = lib.proc_listallpids = () => { throw new APKError('proc_listpids: the list of processes an iOS app\'s sandbox shows is not measured; the lab refuses it by name rather than answer only itself', { kind: 'libsystem-refused' }); };
  // the thread, host and processor-set names are rights the task holds: deallocating one is KERN_SUCCESS, as on macOS (mach-ports.js has the ports it made)
  const deallocate = lib.mach_port_deallocate;
  lib.mach_port_deallocate = (p, c) => { const name = u32(c, 1); if (ctx.machPorts.entry(name)?.kind === 'token') { ctx.machPorts.drop(name); return KERN_SUCCESS; } if (name === HOST_SELF || name === PSET_DEFAULT || name === CLOCK_PORTS[0] || name === CLOCK_PORTS[1] || threadOfPort(p, name)) return KERN_SUCCESS; return deallocate(p, c); };
}
