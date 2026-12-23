// One emulated arm64 Darwin user process: the address space (engine/memory.js), the interpreter (engine/cpu.js) with its translation tier, native threads
// (engine/threads.js), lab functions ("host entries") reached through real code stubs, the heap, and the dynamic loader (macho/dyld.js).
// Layout: the window starts 1 MiB below 0x100000000 (so everything below 4 GiB, __PAGEZERO, faults as on a device), images and regions are placed upward from
// 0x100000000 (the main executable lands at its preferred address), the per-thread TSD block (what TPIDRRO_EL0 points at) sits above each thread's stack.
// No process.* (Node) here: the module runs in a browser Worker too.
import { missingLibSystemSymbol } from '../libsystem/unavailable.js';
import { APKError } from '../engine/apk-error.js';
import { Arm64Cpu, HOST_BASE, BLOCKED } from '../engine/cpu.js';
import { Arm64Memory } from '../engine/memory.js';
import { NativeThreads } from '../engine/threads.js';
import { WASM_HOST_KIND, WASM_HEAP_MAX, HS, FREE_TAG_SHIFT, FREE_ADDR_MASK, wasmHostOn, createSwiftFastHostFn } from '../engine/wasm-host.js';

const ENC = new TextEncoder(), DEC = new TextDecoder();
export const WINDOW_BASE = 0x100000000 - 0x100000;
export const IMAGE_BASE = 0x100000000;
export const PAGE = 0x4000;   // arm64 iOS pages are 16 KiB
const HOST_STUBS = 65536, STUB_BYTES = 32;
// the Wasm host's kinds (engine/wasm-host.js) the interpreter may hand to it (process.dispatchHost): they read only X0-X3 and memory (not the thread's TSD
// or a lock owner), never block and never call guest code
const DIRECT_KINDS = new Uint8Array(64); for (const k of [2, 3, 4, 5, 6, 7, 12, 15, 16, 18, 19, 20, 21, 22, 23, 24, 25, 29, 30, 37, 38, 39, 40, 41, 43, 44, 45, 46]) DIRECT_KINDS[k] = 1;
export const HEAP_LARGE = 256 * 1024, HEAP_USED = 0x4d42414c, HEAP_FREE = 0x4642414c;   // 'LABM' / 'LABF' marks in a block's header
const LARGE_CACHE_MAX = 8 * 1048576;   // freed large blocks (>= HEAP_LARGE) kept mapped for instant reuse: at most one per size bucket and this many bytes in all
/** The size class of a medium block (above the Wasm host's small classes, below HEAP_LARGE): geometric, 8 classes per doubling (multiples of an eighth of the power of two below the size),
 *  so a freed block serves every request of its class and the slack of a block stays under 1/8. `down`: the largest class that fits in `size` instead of the smallest that holds it. */
const mediumClass = (size, down = false) => { const step = 1 << (28 - Math.clz32(size - 1)); return (down ? Math.floor(size / step) : Math.ceil(size / step)) * step; };
export const TSD_SLOTS = 768, TSD_BYTES = TSD_SLOTS * 8;
export const ADDRESS_LIMIT = 0xFC0000000;   // objc4's isa masks keep 36 address bits: every guest address stays below 63 GiB (asserted)
const MISSING_HITS = 64, TOLERANT_STUBS = 2000;   // the report's bounds: hits kept in order, distinct tolerant stubs (counts go on past it)
export const UNRESOLVED_BASE = HOST_BASE + 16 * 0x40000000;   // unresolved imports: addresses with no memory, so a call or a data access stops by name

export class MachProcess {
  constructor({ translate = true, log = () => {}, maxSteps = 5e10, stdout = () => {}, stderr = () => {}, now = () => performance.now(), wallMs = () => Date.now(), clock = null, mainReserve = 0x10000000, shared = false, recycledMemory = null } = {}) {
    if (clock) { now = () => clock.peek(); wallMs = () => clock.wall(); }   // a virtual clock (engine/clock.js): guest time independent of the host's speed
    this.memory = new Arm64Memory(32 * 1024 * 1024, { base: WINDOW_BASE, translate, shared, recycled: recycledMemory });
    // lab functions the translated code may call directly (engine/translate.js emitHostCall): they never call back into guest code, jump, end a thread or exit
    this.fastHost = new Set(['malloc', 'calloc', 'realloc', 'reallocf', 'free', 'malloc_size', 'malloc_usable_size', 'malloc_good_size', 'posix_memalign', 'aligned_alloc', 'malloc_zone_malloc', 'malloc_zone_calloc', 'malloc_zone_free', 'malloc_zone_realloc', 'malloc_zone_malloc_with_options', 'malloc_zone_from_ptr', 'malloc_zone_valloc', 'malloc_zone_memalign', 'malloc_type_malloc', 'malloc_type_calloc', 'malloc_type_free', 'malloc_type_realloc', 'malloc_type_posix_memalign', 'malloc_type_aligned_alloc', 'malloc_zone.size', 'malloc_zone.malloc', 'malloc_zone.calloc', 'malloc_zone.free', 'malloc_zone.realloc', 'malloc_zone.free_definite_size', 'malloc_introspection.good_size',
      'memcpy', 'memmove', '__memcpy_chk', '__memmove_chk', 'bcopy', 'memset', '__memset_chk', 'bzero', '__bzero', 'memcmp', 'bcmp', 'memchr', 'strlen', 'strnlen', 'strcmp', 'strncmp', 'strcasecmp', 'strncasecmp', 'strchr', 'strrchr', 'strchrnul', 'strstr', 'strnstr', 'strcpy', '__strcpy_chk', 'stpcpy', 'strncpy', '__strncpy_chk', 'stpncpy', '__stpncpy_chk', 'strlcpy', '__strlcpy_chk', 'strcat', '__strcat_chk', 'strlcat', '__strlcat_chk', 'strdup', 'strndup', 'wcscmp', 'wcsncmp', 'wcslen',
      'snprintf', 'vsnprintf', 'sscanf', 'strtod', 'strtof', 'strtol', 'strtoll', 'strtoul', 'strtoull', 'atoi', 'atol', 'atoll',
      'pthread_getspecific', '_pthread_getspecific_direct', 'pthread_setspecific', 'pthread_self', 'os_unfair_lock_lock', 'os_unfair_lock_unlock', 'os_unfair_lock_lock_with_options', 'os_unfair_lock_lock_with_flags', 'os_unfair_lock_trylock', 'pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_mutex_trylock',
      'os_unfair_recursive_lock_lock_with_options', 'os_unfair_recursive_lock_unlock', 'os_unfair_recursive_lock_tryunlock4objc', 'mach_absolute_time', '__error', 'arc4random', 'arc4random_buf', 'clock_gettime', 'clock_gettime_nsec_np', 'mach_continuous_time', 'tlv_get_addr', 'pthread_main_np',
      '_dyld_get_objc_selector', '_dyld_lab_register_selector', '_dyld_lab_selrefs_uniqued',
      '_dyld_find_protocol_conformance_on_disk', '_dyld_find_foreign_type_protocol_conformance_on_disk', '_dyld_find_protocol_conformance', '_dyld_find_foreign_type_protocol_conformance', '_dyld_swift_optimizations_version', '_dyld_has_preoptimized_swift_protocol_conformances',
      'swiftui-host _swiftui_host_measure_text', 'swiftui-host _swiftui_host_font_metrics', 'swiftui-host _swiftui_host_color_info', 'swiftui-host _swiftui_host_surface', 'uikit-host _uikit_host_measure_text', 'uikit-host _uikit_host_screen', 'uikit-host _uikit_host_car_color',
      '__chkstk_darwin', 'malloc_default_zone', 'wmemchr', 'os_signpost_enabled', 'os_signpost_id_generate', 'os_log_type_enabled', 'flsl', 'flsll',
      'dyld_program_sdk_at_least', 'dyld_program_minos_at_least', 'dyld_sdk_at_least', 'dyld_minos_at_least', 'dyld_get_program_sdk_version', 'dyld_get_program_min_os_version', 'dyld_get_active_platform', 'dyld_get_base_platform', 'dyld_is_simulator_platform', '_dyld_image_count', '_dyld_get_image_header', '_dyld_get_image_vmaddr_slide', '_dyld_get_image_slide', '_dyld_get_prog_image_header', 'dyld_image_header_containing_address', '_dyld_is_memory_immutable', '_dyld_find_unwind_sections',
      'pow', 'powf', 'sin', 'sinf', 'cos', 'cosf', 'tan', 'tanf', 'asin', 'asinf', 'acos', 'acosf', 'atan', 'atanf', 'atan2', 'atan2f', 'exp', 'expf', 'exp2', 'exp2f', 'expm1', 'expm1f', 'log', 'logf', 'log2', 'log2f', 'log10', 'log10f', 'log1p', 'log1pf', 'fmod', 'fmodf', 'hypot', 'hypotf', 'cbrt', 'cbrtf', 'round', 'roundf', 'lround', 'lroundf', 'llround', 'llroundf', 'lrint', 'lrintf', 'llrint', 'llrintf', 'rint', 'rintf', 'nearbyint', 'nearbyintf', 'trunc', 'truncf', 'floor', 'floorf', 'ceil', 'ceilf', 'fabs', 'fabsf', 'fma', 'fmaf', 'ldexp', 'ldexpf', 'scalbn', 'scalbnf', 'frexp', 'frexpf', 'modf', 'modff', '__sincos_stret', '__sincosf_stret', '__exp10', '__exp10f']);   // __chkstk_darwin: every function with a frame over a page probes through it (64k calls in a push transition, tools/push-profile.mjs)
    this.fastIndex = [];
    this.wasmKinds = [];
    this.memory.hostFast = { hostBase: HOST_BASE, stubsBase: 0, BLOCKED, mainThreadPort: this.threadSelfPort(this.pid), safe: index => this.fastIndex[index] === true, wasmKinds: this.wasmKinds, dispatch: (cpu, index) => this.dispatchHost(cpu, index, true) };
    this.cpu = new Arm64Cpu(this.memory, { host: (cpu, index) => this.dispatchHost(cpu, index), maxSteps });
    this._ensureHeap();
    this.translate = translate; this.log = log; this.stdout = stdout; this.stderr = stderr; this.now = now; this.wallMs = wallMs; this.clock = clock;
    // the guest's explicit clock reads (mach_absolute_time, clock_gettime, ...): with a virtual clock each read costs its readNs; otherwise the same clocks
    this.readClock = clock ? () => clock.read() : now; this.readWall = clock ? () => clock.wallRead() : wallMs; this.readWallNs = clock?.wallReadNs ? () => clock.wallReadNs() : () => BigInt(Math.floor(this.readWall() * 1e6)); this.cpu.clockMs = this.readClock;
    this.cpu.describe = address => this.describe(address);
    this.memory.cpu = this.cpu; this.memory.activeCpu = () => this.activeCpu; this.memory.onCrash = (error, cpu) => this.captureCrash(error, cpu);
    this.memory.recentCalls = () => { const out = []; for (let i = 1; i <= 8; i++) { const index = this.recentHost[(this.recentAt - i) & 7]; if (index !== null && index !== undefined) out.push(index === 'svc' ? 'svc' : this.hostNames[index]); } return out.reverse(); };
    this.memory.explainAddress = address => this.explainAddress(address);
    this.memory.faultOverride = address => this.missingClassFault(address);
    this.hostFns = []; this.hostIndex = new Map(); this.hostNames = []; this.recentHost = new Array(8).fill(null); this.recentAt = 0;
    this.unresolved = []; this.unresolvedIndex = new Map();
    // missing symbols: strict (the default) stops at the first call by name; tolerant (launch option `tolerant`) answers zero and names it in the report.
    // missingHits: the first MISSING_HITS calls to missing functions in order (both modes); tolerantStubs: per symbol { symbol, library, count, firstCaller }
    this.hostSeq = 0; this.zeroReturns = new Array(32).fill(null); this.zeroAt = 0;   // the last 32 lab calls that returned 0 (provenance of a NULL)
    this.tolerant = false; this.missingHits = []; this.tolerantStubs = new Map(); this.tolerantDropped = 0; this.tolerantClasses = new Map();   // tolerantClasses: missing classes bound nil at load (tolerant mode)
    const reserve = Math.max(0x1000000, Math.min(0x80000000, Math.ceil((Number(mainReserve) || 0x10000000) / PAGE) * PAGE));
    this.regions = []; this.freeRegions = []; this.nextMap = IMAGE_BASE + reserve; this.reservedHigh = 0; this.lastReservationFresh = false;   // reservedHigh: the end of the highest range ever reserved (reused regions have lastReservationFresh = false and are zeroed)
    this.hostLibrary = { __wallMs: wallMs };
    this.pid = 501; this.activeCpu = this.cpu; this.faultReportOn = globalThis.process?.env?.LAB_FAULT_REPORT === '1'; this._heapHistoryOn = this.faultReportOn || globalThis.process?.env?.LAB_HEAP_HISTORY === '1';
    if (this._heapHistoryOn) { this.memory.hostFast.heapHistoryOn = true; this.memory.tier?.setHeapHistory?.(true); }
    this.tolerated = [];   // tolerant stubs that ran: listed in the report (libsystem/tolerant.js)
    this.refused = [];   // calls refused by name at the call (libsystem/tolerant.js): listed in the report
    // the main thread: 2 MiB stack, its TSD block above
    const stackSize = 2 * 1024 * 1024, stack = this.mapRegion(stackSize + 0x10000, 0x10000, 'stack (main thread)');
    this.mainStack = { base: stack, size: stackSize };
    this.cpu.sp = stack + stackSize; this.tp = stack + stackSize + 0x100; this.errnoAddressMain = this.tp - 0xf0;
    this.initThreadTls(this.tp); this.cpu.tpidr = BigInt(this.tp); this.cpu.tpidrro = BigInt(this.tp);
    this.threads = new NativeThreads(this, { log, now });
    const main = this.threads.threads.get(this.pid); this.memory.writePtr(this.tp, this.threads.selfOf(main));   // tsd[0]: pthread_self
  }
  get errnoAddress() { return this.threads?.current.errno ?? this.errnoAddressMain; }
  /** A thread's TSD block at `tp` (engine/threads.js calls it for every new thread): zeroed; slot 0 (pthread_self) is written once the pthread_t exists. */
  initThreadTls(tp) { this.memory.fill(tp - 0x100, 0, 0x100 + TSD_BYTES); }
  /** A thread's own name as the kernel gives it (mach_thread_self), also in its TSD slot __TSD_MACH_THREAD_SELF (3, tp + 0x18): libplatform's inline
   *  os_unfair_lock (libobjc's runtimeLock, ...) compare-and-swaps the lock word from 0 to this value, so it must be non-zero and the thread's own. */
  // a thread's port name: 0x100000 + 4 * tid, a multiple of 4, so it never meets a name libsystem/mach-ports.js hands out (0x207 upward in steps of 4: 3 mod 4)
  // nor the fixed names of the task, host, processor set and clocks (0x103 .. 0x113, also 3 mod 4)
  threadSelfPort(tid) { return 0x100000 + 4 * tid; }
  tidOfThreadPort(name) { return name >= 0x100000 && (name & 3) === 0 ? (name - 0x100000) / 4 : -1; }
  setThreadSelf(tp, tid) { this.memory.write64(tp + 0x18, BigInt(this.threadSelfPort(tid))); }
  // ---- address space
  mapRegion(size, align = PAGE, name = '', prot = 3, { reusable = false, zero = true, preservePending = false } = {}) {   // zero: false for a caller that writes every byte it reads, or zeroes what it hands out (malloc's blocks); a mapping is zeroed otherwise
    const rounded = Math.ceil(size / PAGE) * PAGE;
    align = Math.max(PAGE, align);
    // Reuse a previously unmapped (munmap / vm_deallocate) range when one fits: avoids monotonic WebAssembly.Memory growth on large apps with heavy mmap/munmap churn.
    let bestIdx = -1, bestSlack = Infinity, bestAt = 0;
    for (let i = 0; i < this.freeRegions.length; i++) {
      const f = this.freeRegions[i], at = Math.ceil(f.start / align) * align, end = at + rounded;
      if (end <= f.end) {
        const slack = (f.end - f.start) - rounded;
        if (slack < bestSlack) { bestIdx = i; bestSlack = slack; bestAt = at; if (slack === 0) break; }
      }
    }
    if (bestIdx >= 0) {
      const f = this.freeRegions[bestIdx], at = bestAt, end = at + rounded;
      const before = at > f.start ? { start: f.start, end: at } : null;
      const after = end < f.end ? { start: end, end: f.end } : null;
      if (before && after) this.freeRegions.splice(bestIdx, 1, before, after);
      else if (before) this.freeRegions[bestIdx] = before;
      else if (after) this.freeRegions[bestIdx] = after;
      else this.freeRegions.splice(bestIdx, 1);
      if (zero) this.memory.zero(at, rounded);
      this.lastReservationFresh = false;
      this.regions.push({ start: at, end, name, prot, reusable });
      return at;
    }
    let at = Math.ceil(this.nextMap / align) * align, end = at + rounded;
    if (this.sysLayoutSlots) {
      for (let i = 0; i < this.sysLayoutSlots.length; i++) {
        const s = this.sysLayoutSlots[i];
        if (end <= s[0]) break;
        if (at < s[1]) { at = Math.ceil(s[1] / align) * align; end = at + rounded; }
      }
    }
    if (end > ADDRESS_LIMIT) throw new APKError(`the process address space is full: a ${size}-byte mapping would end at 0x${end.toString(16)}, above 0x${ADDRESS_LIMIT.toString(16)} (the 36-bit range objc4's isa masks allow)`, { kind: 'macho-out-of-memory' });
    this.memory.ensure(end + 0x10000); this.nextMap = end;
    if (!preservePending && this.memory.pendingPreserved !== null) this.memory.clearPendingPreserved(at, rounded);
    this.lastReservationFresh = at >= this.reservedHigh; this.reservedHigh = Math.max(this.reservedHigh, end);   // above every earlier reservation: never written, reads as zero
    this.regions.push({ start: at, end, name, prot, reusable });
    return at;
  }
  /** Reclaims any `reusable` VM mapping overlapping [address, address+size) into `freeRegions` (coalescing adjacent intervals). Never touches images, stacks, or malloc arenas. */
  unmapRegion(address, size) {
    if (!(size > 0) || address < IMAGE_BASE) return 0;
    const uStart = Math.floor(address / PAGE) * PAGE, uEnd = Math.ceil((address + size) / PAGE) * PAGE;
    let freed = 0;
    for (let i = this.regions.length - 1; i >= 0; i--) {
      const r = this.regions[i];
      if (!r.reusable || r.end <= uStart || r.start >= uEnd) continue;
      const cutStart = Math.max(r.start, uStart), cutEnd = Math.min(r.end, uEnd);
      if (cutEnd <= cutStart) continue;
      const left = cutStart > r.start ? { ...r, end: cutStart } : null;
      const right = cutEnd < r.end ? { ...r, start: cutEnd } : null;
      if (left && right) this.regions.splice(i, 1, left, right);
      else if (left) this.regions[i] = left;
      else if (right) this.regions[i] = right;
      else this.regions.splice(i, 1);
      this._insertFreeRegion(cutStart, cutEnd);
      freed += cutEnd - cutStart;
    }
    return freed;
  }
  _insertFreeRegion(start, end) {
    const list = this.freeRegions;
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].start < start) lo = mid + 1; else hi = mid; }
    list.splice(lo, 0, { start, end });
    // Coalesce with next and previous adjacent free intervals.
    if (lo + 1 < list.length && list[lo].end >= list[lo + 1].start) {
      list[lo].end = Math.max(list[lo].end, list[lo + 1].end);
      list.splice(lo + 1, 1);
    }
    if (lo > 0 && list[lo - 1].end >= list[lo].start) {
      list[lo - 1].end = Math.max(list[lo - 1].end, list[lo].end);
      list.splice(lo, 1);
    }
  }
  /** Reserve [address, address+size) exactly (an image at its preferred address); false when it is not free. */
  mapFixed(address, size, name, prot = 3, { preservePending = false } = {}) {
    const rounded = Math.ceil(size / PAGE) * PAGE, end = address + rounded;
    if (address < IMAGE_BASE || end > ADDRESS_LIMIT || this.regions.some(r => r.start < end && r.end > address)) return false;
    this.memory.ensure(end + 0x10000); if (!preservePending && this.memory.pendingPreserved !== null) this.memory.clearPendingPreserved(address, rounded); if (end > this.nextMap) this.nextMap = end; this.lastReservationFresh = address >= this.reservedHigh; this.reservedHigh = Math.max(this.reservedHigh, end); this.regions.push({ start: address, end, name, prot }); return true;
  }
  regionAt(address) { return this.regions.find(r => address >= r.start && address < r.end) ?? null; }
  // ---- heap: 16-byte size classes carved from 1 MiB arenas, large blocks in their own regions; 16-byte alignment as Darwin's malloc. Each block has a 16-byte
  // header below it in guest memory (its size and an allocated/free mark), so malloc, free and malloc_size touch no JavaScript map.
  // LAB_HEAP_HISTORY=1 (a debug setting, off by default): the last 8 malloc/free events of every address (thread, instruction count, caller, two frames),
  // printed with a bad free; without it a bad free still names every guest thread's backtrace
  heapEvent(op, ptr, size) {
    if (!this.heapHistoryOn) return; const cpu = this.activeCpu, t = this.threads?.current, h = (this.heapHistory ??= new Map());
    const e = { op, size, thread: t ? (t.main ? 'main' : `thread ${t.tid}`) : 'main', steps: cpu.steps, caller: Number(cpu.x[30]) ? this.describe(Number(cpu.x[30]) - 4) : 'the lab', frames: this.frames(cpu, 2) };
    const list = h.get(ptr) ?? h.set(ptr, []).get(ptr); list.push(e); if (list.length > 8) list.shift();
  }
  /** pc, lr and up to `limit` frames of the frame-pointer chain of a guest CPU, named. */
  frames(cpu, limit = 12) {
    const out = [], mem = this.memory; let fp = Number(cpu.x[29]);
    for (let i = 0; i < limit && fp > 0x1000; i++) { let next, lr; try { next = mem.readPtr(fp); lr = mem.readPtr(fp + 8); } catch { break; } if (!lr) break; out.push(this.describe(lr - 4)); if (next <= fp) break; fp = next; }
    return out;
  }
  allThreadsBacktrace() {
    const lines = [];
    for (const t of this.threads?.threads.values() ?? []) { if (t.state === 'done') continue; const cpu = t.cpu, name = t.main ? 'main thread' : `thread ${t.tid}`, cur = t === this.threads.current ? ' (the caller)' : '';
      lines.push(`  ${name}${cur} [${t.state}]: pc ${this.describe(cpu.pc)}; lr ${this.describe(Number(cpu.x[30]) - 4)}${this.frames(cpu).map(f => `\n      ${f}`).join('')}`); }
    return lines.join('\n');
  }
  // ---- the full fault report (a debug setting, off by default: launch option `faultReport: true`, LAB_FAULT_REPORT=1 in Node, `run.mjs --fault-report`).
  // It turns the heap history on too. At a crash (CRASH_KINDS) the stopping thread's registers are taken as they were at the stop (captureCrash, from
  // cpu.run), and the report holds them, the memory around every register that points into the process (with the heap block it is in and that block's
  // malloc/free history), every guest thread's backtrace and the instruction count. It is in the error's details and the diagnostics' stop
  // (stop.faultReport: { text, ... }), so one copy of the diagnostics carries it. It holds guest memory (words near the registers): the app's own data.
  captureCrash(error, cpu) {
    if (!this.faultReportOn || !(error instanceof APKError) || this.crashSnapshot?.error === error) return;
    const t = this.threads?.current;
    this.crashSnapshot = { error, cpu, context: cpu.saveContext(), steps: cpu.steps, thread: t ? (t.main ? 'main thread' : `thread ${t.tid}`) : 'main thread' };
  }
  faultReport(error) {
    const snap = this.crashSnapshot?.error === error ? this.crashSnapshot : null, cpu = snap?.cpu ?? this.activeCpu, ctx = snap?.context ?? cpu.saveContext(), mem = this.memory;
    const hex = v => '0x' + BigInt.asUintN(64, BigInt(v)).toString(16), num = v => Number(BigInt.asUintN(64, BigInt(v)));
    const names = [...Array(29).keys()].map(i => `x${i}`).concat(['fp', 'lr', 'sp']);
    const registers = {}; names.forEach((r, i) => { registers[r] = hex(ctx.x[i]); });
    // the stopping instruction: pc has moved past an instruction that faulted or trapped; it is the target itself for a branch to an unmapped address, and the
    // lab function's entry for a stop in a lab function
    const at = ctx.pc >= HOST_BASE || error?.details?.address === ctx.pc ? ctx.pc : ctx.pc - 4;
    registers.pc = hex(ctx.pc); registers.nzcv = '0b' + ctx.nzcv.toString(2).padStart(4, '0'); registers.fpcr = hex(ctx.fpcr); registers.fpsr = hex(ctx.fpsr); registers.tpidr = hex(ctx.tpidr);
    const vectors = {}; for (let i = 0; i < 8; i++) vectors[`q${i}`] = '0x' + [...ctx.v.slice(i * 16, i * 16 + 16)].reverse().map(b => b.toString(16).padStart(2, '0')).join('');
    // a pointer's heap block: the block that starts at it or holds it (by the heap history when it is on, else by the block header just below it)
    const history = this.heapHistory, blockOf = v => {
      if (v % 16 === 0 && mem.contains(v - 16, 16)) { const mark = mem.readU32(v - 8); if (mark === HEAP_USED || mark === HEAP_FREE) return { start: v, size: mem.readU32(v - 16) + mem.readU32(v - 12) * 4294967296, state: mark === HEAP_USED ? 'in use' : 'freed' }; }
      if (!history) return null; let best = null;
      for (const [start, events] of history) { const last = events.at(-1); if (v > start && v < start + (last.size ?? 0) && (!best || start > best.start)) best = { start, size: last.size, state: last.op === 'free' ? 'freed' : 'in use' }; }
      return best;
    };
    const eventText = e => `${e.op}${e.size ? ` ${e.size}` : ''} by ${e.thread} at instruction ${e.steps} from ${e.caller}${e.frames?.length ? ` < ${e.frames.join(' < ')}` : ''}`;
    const pointers = [], seen = new Map();
    names.forEach((r, i) => {
      const v = num(ctx.x[i]) % 2 ** 56; if (v < 0x1000 || !mem.contains(v, 8)) return; if (seen.has(v)) { seen.get(v).register += ` = ${r}`; return; }   // the top byte is not part of an address (TBI)
      const words = []; for (let k = -2; k < 6; k++) { const a = v + 8 * k; words.push(mem.contains(a, 8) ? hex(mem.read64(a)) : '?'); }
      const block = blockOf(v), entry = { register: r, value: hex(v), where: this.describe(v), words };
      if (block) { entry.heapBlock = { start: hex(block.start), size: block.size, state: block.state, offset: v - block.start }; const h = history?.get(block.start); if (h) entry.heapBlock.history = h.map(eventText); }
      pointers.push(entry); seen.set(v, entry);
    });
    const threads = [];
    for (const t of this.threads?.threads.values() ?? []) { if (t.state === 'done') continue; const c = t.cpu === cpu ? null : t.cpu, pc = c ? c.pc : ctx.pc, lr = num(c ? c.x[30] : ctx.x[30]);
      threads.push({ thread: t.main ? 'main thread' : `thread ${t.tid}`, state: t.state, stopped: t.cpu === cpu, pc: this.describe(c ? pc : at), lr: this.describe(lr - 4), frames: this.frames({ x: c ? c.x : ctx.x }) }); }
    const report = { thread: snap?.thread ?? null, stoppedAt: this.describe(at), captured: snap ? 'at the stop' : 'after the stop (the registers may have been restored by a caller)', instructions: snap?.steps ?? cpu.steps, registers, vectors, pointers, threads, heapHistory: this.heapHistoryOn };
    if (error?.details?.kind === 'macho-heap' && history) { const ptr = num(ctx.x[0]), h = history.get(ptr); if (h) report.freedAddressHistory = h.map(eventText); }
    const lines = [`fault report (${report.thread ?? 'the current thread'} stopped at ${report.stoppedAt}, registers ${report.captured}, instruction ${report.instructions}):`,
      'registers: ' + Object.entries(registers).map(([k, v]) => `${k} ${v}`).join(' '),
      'vectors: ' + Object.entries(vectors).map(([k, v]) => `${k} ${v}`).join(' '),
      'memory at the registers that point into the process ([-16..+48], 8-byte words):'];
    for (const p of pointers) { lines.push(`  ${p.register} ${p.value} (${p.where}): ${p.words.join(' ')}`); if (p.heapBlock) lines.push(`    heap block ${p.heapBlock.start} of ${p.heapBlock.size} bytes, ${p.heapBlock.state}, at +${p.heapBlock.offset}${p.heapBlock.history ? `; history: ${p.heapBlock.history.join(' | ')}` : ''}`); }
    if (report.freedAddressHistory) lines.push(`history of the freed address: ${report.freedAddressHistory.join(' | ')}`);
    lines.push('threads:'); for (const t of threads) lines.push(`  ${t.thread}${t.stopped ? ' (stopped here)' : ''} [${t.state}]: pc ${t.pc}; lr ${t.lr}${t.frames.map(f => `\n      ${f}`).join('')}`);
    if (!this.heapHistoryOn) lines.push('heap history: off');
    report.text = lines.join('\n');
    return report;
  }
  get heapHistoryOn() { return this._heapHistoryOn; }
  set heapHistoryOn(v) { this._heapHistoryOn = !!v; if (this.memory?.hostFast) this.memory.hostFast.heapHistoryOn = this._heapHistoryOn; this.memory?.tier?.setHeapHistory?.(this._heapHistoryOn); }
  _ensureHeap() {
    if (this.heap) return this.heap;
    const tier = this.memory.tier, hs = tier?.heapStateAt;
    if (hs) {
      const big = tier.big, iLive = (hs + HS.LIVE) >> 3, iPeak = (hs + HS.PEAK) >> 3, iBlocks = (hs + HS.BLOCKS) >> 3, iArena = (hs + HS.ARENA) >> 3, iEnd = (hs + HS.ARENA_END) >> 3;
      this.heap = {
        classes: [], large: new Map(), largeCached: 0, largeRegions: new Map(), aligned: new Map(), alignedOf: new Map(),
        get arena() { return Number(big[iArena]); }, set arena(v) { big[iArena] = BigInt(v); },
        get arenaEnd() { return Number(big[iEnd]); }, set arenaEnd(v) { big[iEnd] = BigInt(v); },
        get live() { return Number(big[iLive]); }, set live(v) { big[iLive] = BigInt(Math.max(0, v)); },
        get peak() { return Number(big[iPeak]); }, set peak(v) { big[iPeak] = BigInt(Math.max(0, v)); },
        get blocks() { return Number(big[iBlocks]); }, set blocks(v) { big[iBlocks] = BigInt(Math.max(0, v)); },
      };
    } else {
      this.heap = { classes: [], large: new Map(), largeCached: 0, largeRegions: new Map(), aligned: new Map(), alignedOf: new Map(), arena: 0, arenaEnd: 0, live: 0, peak: 0, blocks: 0 };
    }
    return this.heap;
  }
  /** The heap's numbers after a block of `size` bytes is allocated (count 1) or freed (size negative, count -1): atomic in a shared memory, where the Wasm
   *  host's free-list operations (engine/wasm-host.js FREE_TAG_SHIFT) change them outside the heap lock. */
  _heapCount(size, count) {
    const heap = this.heap, tier = this.memory.tier, hs = tier?.heapStateAt;
    if (!hs || !this.memory.shared) { heap.live += size; heap.blocks = (heap.blocks ?? 0) + count; if (size > 0 && heap.live > heap.peak) heap.peak = heap.live; return; }
    const big = tier.big, iLive = (hs + HS.LIVE) >> 3, iPeak = (hs + HS.PEAK) >> 3, iBlocks = (hs + HS.BLOCKS) >> 3;
    if (count > 0) Atomics.add(big, iBlocks, 1n); else if (count < 0) Atomics.sub(big, iBlocks, 1n);
    if (size < 0) { Atomics.sub(big, iLive, BigInt(-size)); return; }
    const live = Atomics.add(big, iLive, BigInt(size)) + BigInt(size);
    for (let peak = Atomics.load(big, iPeak); live > peak;) { const old = Atomics.compareExchange(big, iPeak, peak, live); if (old === peak) break; peak = old; }
  }
  /** Shared memory: the free list of a small class (state word `slot`) is a tagged lock-free stack (engine/wasm-host.js FREE_TAG_SHIFT): pop and push with
   *  compare-and-exchange, as the Wasm host does without the heap lock. */
  _popShared(slot) {
    const big = this.memory.tier.big, mem = this.memory;
    for (;;) { const h = Atomics.load(big, slot), ptr = Number(h & FREE_ADDR_MASK); if (!ptr) return 0; const nh = BigInt.asUintN(64, (((h >> FREE_TAG_SHIFT) + 1n) << FREE_TAG_SHIFT) | BigInt(mem.readPtr(ptr))); if (Atomics.compareExchange(big, slot, h, nh) === h) return ptr; }
  }
  _pushShared(slot, ptr) {
    const big = this.memory.tier.big, mem = this.memory;
    for (;;) { const h = Atomics.load(big, slot); mem.writePtr(ptr, Number(h & FREE_ADDR_MASK)); const nh = BigInt.asUintN(64, (((h >> FREE_TAG_SHIFT) + 1n) << FREE_TAG_SHIFT) | BigInt(ptr)); if (Atomics.compareExchange(big, slot, h, nh) === h) return; }
  }
  malloc(size, align = 16) {
    const tier = this.memory.tier, hs = tier?.heapStateAt;
    if (!this.memory.shared || !hs) return this._mallocUnlocked(size, align);
    const lockIdx = (hs + HS.HEAP_LOCK) >> 2, i32 = tier.i32;
    while (Atomics.compareExchange(i32, lockIdx, 0, 1) !== 0) { /* a parallel guest Worker's Wasm holds it for a few dozen instructions */ }
    try { return this._mallocUnlocked(size, align); } finally { Atomics.store(i32, lockIdx, 0); }
  }
  _mallocUnlocked(size, align = 16) {
    size = Math.max(16, Math.ceil(Number(size) / 16) * 16);
    align = Math.max(16, Number(align) || 16);
    // Medium blocks are allocated in geometric size classes (mediumClass): the header's size is the class's, malloc_size reports it, and a freed block serves any request of its class.
    if (size > WASM_HEAP_MAX && size < HEAP_LARGE) size = mediumClass(size);
    // Bucket large allocations (>= 256 KiB) to a 1/4-power-of-two step (at least PAGE) so varying large buffers reuse freed regions instead of growing WebAssembly.Memory forever.
    const isLarge = size >= HEAP_LARGE;
    if (isLarge) {
      const step = Math.max(PAGE, 1 << Math.max(14, 31 - Math.clz32(Math.min(size, 0x7fffffff)) - 2));
      size = Math.ceil(size / step) * step;
    }
    const heap = this._ensureHeap(), mem = this.memory, tier = mem.tier, hs = tier?.heapStateAt;
    let block, specialFlag = 0;
    if (isLarge) {
      // Every large block placed with align <= PAGE is PAGE-aligned, so any align <= PAGE request reuses the same bucket.
      if (align <= PAGE) { block = heap.large.get(size)?.pop(); if (block !== undefined) heap.largeCached -= size; }
      else { block = heap.aligned.get(`${align}:${size}`)?.pop(); specialFlag = 1; }
    } else if (align <= 16) {
      if (hs && size <= WASM_HEAP_MAX) {
        const slot = ((hs + HS.FREELISTS) >> 3) + ((size >> 4) - 1);
        if (mem.shared) { const head = this._popShared(slot); if (head) block = head; }
        else { const head = Number(tier.big[slot]); if (head) { tier.big[slot] = BigInt(mem.readPtr(head)); block = head; } }
      } else {
        block = heap.classes[size >> 4]?.pop();
      }
    } else {
      block = heap.aligned.get(`${align}:${size}`)?.pop();
      specialFlag = 1;
    }
    if (block === undefined) {
      if (isLarge || align > 16) {
        const effAlign = isLarge ? Math.max(PAGE, align) : align;
        const rawSize = size + effAlign + 32, reclaimable = isLarge && align <= PAGE;   // every large block is returned to freeRegions when it is not cached (_pushFree)
        const region = this.mapRegion(rawSize, Math.max(PAGE, effAlign), 'malloc (large)', 3, { reusable: reclaimable, zero: false });   // malloc promises no zeroed memory (a cached or listed block is dirty too); calloc, malloc_type_calloc and the zone calloc clear what they return
        block = Math.ceil((region + 16) / effAlign) * effAlign;
        if (reclaimable) heap.largeRegions.set(block, [region, Math.ceil(rawSize / PAGE) * PAGE]);
        if (!isLarge || align > PAGE) { heap.alignedOf.set(block, `${align}:${size}`); specialFlag = 1; }
      } else {
        if (heap.arena + size + 16 > heap.arenaEnd) { this._carveArenaTail(heap); heap.arena = this.mapRegion(1 << 20, PAGE, 'malloc (arena)'); heap.arenaEnd = heap.arena + (1 << 20); }
        block = heap.arena + 16; heap.arena += size + 16;
      }
    }
    mem.writeU32(block - 16, size % 4294967296); mem.writeU32(block - 12, Math.floor(size / 4294967296)); mem.writeU32(block - 8, HEAP_USED); mem.writeU32(block - 4, specialFlag);
    this._heapCount(size, 1);
    if (this._heapHistoryOn) this.heapEvent('malloc', block, size);
    return block;
  }
  free(ptr) {
    const tier = this.memory.tier, hs = tier?.heapStateAt;
    if (!this.memory.shared || !hs) return this._freeUnlocked(ptr);
    const lockIdx = (hs + HS.HEAP_LOCK) >> 2, i32 = tier.i32;
    while (Atomics.compareExchange(i32, lockIdx, 0, 1) !== 0) { /* as malloc */ }
    try { return this._freeUnlocked(ptr); } finally { Atomics.store(i32, lockIdx, 0); }
  }
  _freeUnlocked(ptr) {
    ptr = Number(ptr); if (!ptr) return; const heap = this._ensureHeap(), mem = this.memory, tier = mem.tier, hs = tier?.heapStateAt;
    if (!heap || !mem.contains(ptr - 16, 16) || mem.readU32(ptr - 8) !== HEAP_USED) { const hist = this.heapHistory?.get(ptr); throw new APKError(`free() of 0x${ptr.toString(16)}, which malloc did not return (or freed twice), called from ${this.describe(Number(this.activeCpu.x[30]) - 4)}\nguest threads at the bad free:\n${this.allThreadsBacktrace()}\n${hist ? `the history of 0x${ptr.toString(16)} (LAB_HEAP_HISTORY):\n${hist.map(e => `  ${e.op}${e.size ? ` (${e.size} bytes)` : ''} by ${e.thread} at instruction ${e.steps}, from ${e.caller}${e.frames.map(f => ` < ${f}`).join('')}`).join('\n')}` : this._heapHistoryOn ? `no malloc or free of 0x${ptr.toString(16)} was recorded` : 'run with LAB_HEAP_HISTORY=1 to record the history of every address'}`, { kind: 'macho-heap' }) }
    const size = mem.readU32(ptr - 16) + mem.readU32(ptr - 12) * 4294967296; mem.writeU32(ptr - 8, HEAP_FREE); this._heapCount(-size, -1);
    if (this._heapHistoryOn) this.heapEvent('free', ptr, size);
    const alignKey = heap.alignedOf?.get(ptr);
    if (alignKey !== undefined) { (heap.aligned.get(alignKey) ?? heap.aligned.set(alignKey, []).get(alignKey)).push(ptr); return; }
    this._pushFree(ptr, size);
  }
  /** Puts a free block (header already marked HEAP_FREE) on the list of its size: the Wasm host's free list of a small class (lock-free in a shared memory), the list of its medium class,
   *  or the large cache, which keeps at most one block per size bucket and LARGE_CACHE_MAX bytes in all and returns the rest to freeRegions (mmap and other large blocks reuse the pages). */
  _pushFree(ptr, size) {
    const heap = this.heap, mem = this.memory, tier = mem.tier, hs = tier?.heapStateAt;
    if (hs && size <= WASM_HEAP_MAX) {
      const slot = ((hs + HS.FREELISTS) >> 3) + ((size >> 4) - 1);
      if (mem.shared) { this._pushShared(slot, ptr); return; }
      mem.writePtr(ptr, Number(tier.big[slot]));
      tier.big[slot] = BigInt(ptr);
      return;
    }
    if (size < HEAP_LARGE) { (heap.classes[size >> 4] ??= []).push(ptr); return; }
    const bucket = heap.large.get(size), reg = heap.largeRegions.get(ptr);
    if (reg && (bucket?.length > 0 || heap.largeCached + size > LARGE_CACHE_MAX)) { heap.largeRegions.delete(ptr); this.unmapRegion(reg[0], reg[1]); return; }
    (bucket ?? heap.large.set(size, []).get(size)).push(ptr); heap.largeCached += size;
  }
  /** The unused end of an arena that is given up (the next block does not fit) becomes free blocks, each of the largest size class that fits (headers as malloc writes them, marked free;
   *  not counted in live or blocks), instead of being lost. Under the heap lock, like malloc. Blocks above the small classes are medium classes, below HEAP_LARGE. */
  _carveArenaTail(heap) {
    const mem = this.memory; let at = heap.arena; const end = heap.arenaEnd;
    for (let c; at && end - at >= 32; at += c + 16) {
      c = end - at - 16; c = c > WASM_HEAP_MAX ? Math.min(mediumClass(c, true), HEAP_LARGE - (HEAP_LARGE >> 4)) : Math.floor(c / 16) * 16;
      mem.writeU32(at, c); mem.writeU32(at + 4, 0); mem.writeU32(at + 8, HEAP_FREE); mem.writeU32(at + 12, 0);
      heap.arena = at + c + 16; this._pushFree(at + 16, c);
    }
  }
  usableSize(ptr) { ptr = Number(ptr); const mem = this.memory; if (!this.heap || !mem.contains(ptr - 16, 16) || mem.readU32(ptr - 8) !== HEAP_USED) return 0; return mem.readU32(ptr - 16) + mem.readU32(ptr - 12) * 4294967296; }
  allocString(text) { const bytes = ENC.encode(text), ptr = this.malloc(bytes.length + 1); this.memory.copyIn(ptr, bytes); this.memory.setByte(ptr + bytes.length, 0); return ptr; }
  readString(address) {
    const raw = this.memory.cString(Number(address)), len = raw.length;
    if (len === 0) return '';
    if (len <= 256) {
      let s = '';
      for (let i = 0; i < len; i++) { const b = raw[i]; if (b >= 0x80) return DEC.decode(raw.slice()); s += String.fromCharCode(b); }
      return s;
    }
    return DEC.decode(raw.slice());
  }
  // ---- host entries: a lab function's address is a 32-byte stub of real code, MOVZ/MOVK X16 (the address of the host entry); BR X16; NOPs
  hostEntry(name, fn) {
    if (this.hostIndex.has(name)) return this.hostStub(this.hostIndex.get(name));
    const index = this.hostFns.length; this.hostFns.push(fn); this.hostIndex.set(name, index); this.hostNames.push(name);
    if (this.fastHost.has(name)) this.fastIndex[index] = true;
    const wk = wasmHostOn(name) ? WASM_HOST_KIND[name] ?? 0 : 0;   // the Wasm tier, unless switched off for this name (its JavaScript twin then answers)
    if (wk) { this.wasmKinds[index] = wk; this.memory.tier?.setHostKind?.(index, wk); }
    return this.hostStub(index);
  }
  /** Host fast-path trampoline for a hot guest dylib function (e.g. libswiftCore ARC / Hasher): Wasm handles the common path directly (with exact JS twin for interpreter/heap-refill), chaining to guestAddr on slow/edge cases. */
  guestFastHostEntry(name, guestAddr) {
    const wk = WASM_HOST_KIND[name] ?? 0;
    if (!wk) return guestAddr;
    const tier = this.memory.tier;
    const key = `guest:${name}`;
    if (this.hostIndex.has(key)) {
      const idx = this.hostIndex.get(key);
      if (tier?.wasmHostReady && tier.guestFallbackAt) tier.setGuestFallback(wk, guestAddr);
      return HOST_BASE + 16 * idx;
    }
    const index = this.hostFns.length;
    this.hostFns.push(createSwiftFastHostFn(wk, guestAddr));
    this.hostIndex.set(key, index);
    this.hostNames.push(name);
    this.wasmKinds[index] = wk;
    if (tier?.wasmHostReady && tier.guestFallbackAt) {
      tier.setHostKind(index, wk);
      tier.setGuestFallback(wk, guestAddr);
    }
    return HOST_BASE + 16 * index;
  }
  ensureStubs() {
    if (!this.stubs) { this.stubs = { base: this.mapRegion(STUB_BYTES * HOST_STUBS, PAGE, 'libSystem (lab functions)', 5), written: new Set() }; this.memory.hostFast.stubsBase = this.stubs.base; }
    return this.stubs.base;
  }
  hostStub(index) {
    if (index >= HOST_STUBS) return HOST_BASE + 16 * index;
    this.ensureStubs();
    const at = this.stubs.base + STUB_BYTES * index, target = HOST_BASE + 16 * index, half = k => Math.floor(target / 2 ** (16 * k)) & 0xffff;
    if (!this.stubs.written.has(index)) {
      this.stubs.written.add(index);
      [0xd2800010 | (half(0) << 5), 0xf2a00010 | (half(1) << 5), 0xf2c00010 | (half(2) << 5), 0xd61f0200, 0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f].forEach((word, i) => this.memory.writeU32(at + 4 * i, word >>> 0));
    }
    return at;
  }
  stubIndex(address) { const s = this.stubs; if (!s || address < s.base || address >= s.base + STUB_BYTES * HOST_STUBS) return -1; const index = Math.floor((address - s.base) / STUB_BYTES); return s.written.has(index) ? index : -1; }
  /** An import nobody provides: an address with no memory behind it. Calling it stops naming the symbol, the library and the caller; reading through it faults naming the same. */
  unresolvedAddress(name, library, requester, { derived = false, how = null } = {}) {   // derived: a guard the loader made for a class whose superclass is missing (not an import); how(): how the loader looked it up (text, made when asked)
    const key = `${library}\0${name}`; let index = this.unresolvedIndex.get(key);
    if (index === undefined) { index = this.unresolved.length; this.unresolved.push({ name, library, requesters: new Set(), derived }); this.unresolvedIndex.set(key, index); }
    this.unresolved[index].requesters.add(requester);
    if (how) (this.unresolved[index].lookups ??= new Map()).set(requester, how);
    return UNRESOLVED_BASE + 16 * index;
  }
  /** The unresolved record an address stands for (an unresolved import's guarded address), or null. */
  unresolvedOf(address) { if (!(address >= UNRESOLVED_BASE)) return null; const i = Math.floor((address - UNRESOLVED_BASE) / 16); return i < this.unresolved.length ? this.unresolved[i] : null; }   // bounded: a huge index (a word of all ones) would be a slow dictionary lookup
  /**
   * Records a tolerant answer that ran (the run report's "tolerant stubs that ran"): an embedder's host (e.g. a system framework's) calls it for each API it
   * answered with the neutral zero / nil in tolerant mode. The record is { symbol, library, count, firstCaller, ...extra } under the key library\0symbol;
   * `caller` is a guest address (named here) or a string. Kept stable for the fronts that record their own answers.
   */
  recordTolerantAnswer({ symbol, library, caller = null, ...extra }) {
    const key = `${library}\0${symbol}`, t = this.tolerantStubs.get(key);
    if (t) { t.count++; return; }
    if (this.tolerantStubs.size >= TOLERANT_STUBS) { this.tolerantDropped++; return; }
    this.tolerantStubs.set(key, { symbol, library, count: 1, firstCaller: typeof caller === 'number' ? this.describe(caller) : caller ?? 'unknown', ...extra });
  }
  recordZeroReturn(record, relevantToDispatch = false) {
    const thread = this.threads?.current;
    record.seq = this.hostSeq;
    record.thread = thread?.tid ?? 0;
    this.zeroReturns[this.zeroAt++ & 31] = record;
    if (thread && relevantToDispatch) {
      const history = (thread.dispatchZeroReturns ??= []);
      history.push(record);
      if (history.length > 8) history.shift();
    }
  }
  /** The interpreter's call of a lab function the Wasm host answers (DIRECT_KINDS): the Wasm host runs it on the thread's slot, as for translated code,
   *  without the JavaScript allocator; false when it is not one, the thread has no slot, or the Wasm hands it back (then dispatchHost runs it). */
  hostDirect(cpu, index) {
    const k = this.wasmKinds[index]; if (k === undefined || DIRECT_KINDS[k] === 0) return false;
    const tier = this.memory.tier; return cpu.tier === tier && tier !== undefined && cpu.tierSlot !== undefined && tier.callWasmHost(cpu.tierSlot, index);
  }
  /** A lab function's call (`index`; 'svc' a system call) on `cpu`. viaTier: from translated code's fast path (engine/translate.js fastHost), which tried the
   *  Wasm host already; the interpreter's calls try it first (hostDirect). */
  dispatchHost(cpu, index, viaTier = false) {
    if (viaTier === false && this.hostDirect(cpu, index)) return;
    const familyOf = u => u.library === '/usr/lib/libSystem.B.dylib' ? missingLibSystemSymbol(u.name) : null;   // a family libSystem does not provide by design (libsystem/unavailable.js)
    if (index >= (UNRESOLVED_BASE - HOST_BASE) / 16) {
      const u = this.unresolved[index - (UNRESOLVED_BASE - HOST_BASE) / 16], caller = Number(cpu.x[30]) - 4;
      if (this.missingHits.length < MISSING_HITS) this.missingHits.push({ symbol: u.name, library: u.library, caller: this.describe(caller), mode: this.tolerant ? 'tolerant' : 'strict' });
      if (this.tolerant) {   // the neutral answer: X0/X1 and the first vector registers zero (an integer, pointer, nil, false or 0.0 result); never a chosen value
        this.recordTolerantAnswer({ symbol: u.name, library: u.library, caller, ...(familyOf(u) ? { unavailable: familyOf(u).id, reason: familyOf(u).reason } : {}) });
        cpu.x[0] = 0n; cpu.x[1] = 0n; for (let v = 0; v < 4; v++) cpu.setD(v, 0);
        this.hostSeq++; this.recordZeroReturn({ tolerant: u, caller }, true);
        return;
      }
      const fam = familyOf(u);
      throw new APKError(`unresolved symbol ${u.name} from ${u.library}${fam ? ` (${fam.library}, not provided by the lab: ${fam.reason})` : ''} called at ${this.describe(caller)}${cpu.lastIndirect !== undefined ? ` (through the branch at ${this.describe(cpu.lastIndirect)})` : ''}${this.dyld?.running ? `, during ${this.dyld.running} (before main)` : ''}`, { kind: 'macho-unresolved', symbol: u.name, library: u.library, caller, ...(fam ? { unavailable: fam.id } : {}) });
    }
    this.recentHost[this.recentAt++ & 7] = index;
    const fn = this.hostFns[index]; if (!fn) throw new APKError(`native code branched to an unknown host entry ${index}`, { kind: 'macho-host' });
    const x = cpu.x, a0 = x[0], a1 = x[1], a2 = x[2], a3 = x[3], a4 = x[4], a5 = x[5], a6 = x[6], a7 = x[7];
    const result = fn(this, cpu);
    this.hostSeq++;
    if (result === 0 || result === 0n) {
      const caller = Number(x[30]) - 4;
      const globalQueue = this.hostNames[index] === 'dispatch_get_global_queue';
      this.recordZeroReturn(globalQueue ? {
        index, caller, priority: BigInt.asIntN(64, a0).toString(), flags: `0x${a1.toString(16)}`,
      } : { index, caller }, globalQueue);
    }
    if (result === BLOCKED) { x[0] = a0; x[1] = a1; x[2] = a2; x[3] = a3; x[4] = a4; x[5] = a5; x[6] = a6; x[7] = a7; return BLOCKED; }
    if (result === undefined) return;
    // a NaN a lab function answers is the default NaN, as Apple's libm answers an invalid operation (JavaScript's NaN bits vary); { nanBits } keeps a payload
    if (typeof result === 'object' && result !== null && 'double' in result) { if (Number.isNaN(result.double)) cpu.vWriteBig(0, result.nanBits ?? 0x7ff8000000000000n, 8); else cpu.setD(0, result.double); return; }
    if (typeof result === 'object' && result !== null && 'float' in result) { if (Number.isNaN(result.float)) cpu.vWriteBig(0, result.nanBits ?? 0x7fc00000n, 4); else cpu.setS(0, result.float); return; }
    if (typeof result === 'object' && result !== null && 'pair' in result) { cpu.x[0] = BigInt.asUintN(64, BigInt(result.pair[0])); cpu.x[1] = BigInt.asUintN(64, BigInt(result.pair[1])); return; }
    cpu.x[0] = BigInt.asUintN(64, BigInt(result));
  }
  /** Whether a guest address is a lab function (its stub or its host entry): a thread stopped there stopped inside that lab function's call. */
  isLabFunction(address) { return (address >= HOST_BASE && address < UNRESOLVED_BASE) || this.stubIndex(address) >= 0; }
  /** A named stop (APKError) on `thread`: the stop records that thread and, when the thread stopped inside a lab function (a framework's "not implemented", a
   *  refusal raised by its host function), the call site of that lab function, unless the stop named them itself. The report's WHERE is then that thread and
   *  that call, not whichever thread was the main or the only busy one. Done when the stop leaves the thread (engine/threads.js slice, macho/launch.js), not
   *  on each lab call. */
  stopOnThread(error, thread) {
    const d = error?.details ?? (error ? (error.details = {}) : null); if (!d || d.threadId !== undefined || !thread) return;
    d.threadId = thread.tid;
    const cpu = thread.cpu, pc = cpu ? Number(cpu.pc) : 0;
    if ((d.caller === undefined || d.caller === null) && pc && this.isLabFunction(pc)) d.caller = this.describe(Number(cpu.x[30]) - 4);
  }
  call(address, args = [], options) { return this.activeCpu.call(address, args, options); }
  /**
   * The one host-side wait for embedder events (docs: NOTES-FOR-LAB-UI.md, NOTES-FOR-BRINGUP.md): blocks the calling guest thread until `ready()` holds or
   * `deadline` (ms on process.now()) passes. A lab function returns its answer: true (ready: go on), false (the deadline passed) or BLOCKED (return BLOCKED: the
   * call is made again when the thread runs; under launchSliced the main thread's wait returns to the embedder, which posts events and resumes the same guest
   * stack). Under launch() (one synchronous call) only events already queued, or another guest thread, can satisfy it.
   */
  waitForEmbedder(cpu, ready, { what = 'an embedder event', deadline = Infinity } = {}) {
    const r = this.threads.wait(cpu, ready, { what, deadline, wakeAt: () => deadline, external: true });
    if (r === BLOCKED) this.threads.current.embedderWait = true;   // any guest thread: launchSliced hands the turn to the embedder when every thread waits (macho/launch.js)
    return r;
  }
  futex(cpu, address, op, value, timeoutPtr = 0) { return this.threads.futex(cpu, address, op, value, timeoutPtr); }
  // ---- naming addresses (fault reports)
  // `found`: the symbol at or before the address when the caller already looked it up (dyld.symbolsAtScan: one pass for many addresses of an image), else undefined
  describe(address, found = undefined) {
    if (address >= UNRESOLVED_BASE) { const u = this.unresolved[(address - UNRESOLVED_BASE) / 16 | 0]; return u ? `unresolved ${u.name} (${u.library})` : `0x${address.toString(16)}`; }
    if (address >= HOST_BASE) { const name = this.hostNames[Math.floor((address - HOST_BASE) / 16)]; return name ? `libSystem (lab) ${name}` : `0x${address.toString(16)}`; }
    const stub = this.stubIndex(address); if (stub >= 0) return `libSystem (lab) ${this.hostNames[stub]}`;
    const image = this.dyld?.imageAt(address);
    if (image) { const sect = image.m.sections.find(x => address >= x.addr + image.slide && address < x.addr + image.slide + x.size); if (sect && /stubs$/.test(sect.name)) return `${image.shortName}+0x${(address - image.base).toString(16)} (a stub in ${sect.segname},${sect.name})`;
      const sym = found !== undefined ? found : this.dyld.symbolAt(image, address); return `${image.shortName}+0x${(address - image.base).toString(16)}${sym ? ` (${sym.name}+0x${(address - sym.address).toString(16)})` : ''}`; }
    return `0x${address.toString(16)}`;
  }
  /**
   * A fault inside libobjc on the guarded address of a missing class or metaclass is objc realizing a class whose superclass is missing (a Swift class's
   * metadata initialization, or an Objective-C class reached without its class references): the run stops with that, by name, instead of a segmentation
   * fault inside libobjc. The class is the deferred class (macho/dyld.js deferMissingSuperclasses) whose class or metaclass a register holds.
   */
  missingClassFault(address) {
    // where the thread was when it faulted, before an unwinding finally (a once block's, an initializer's) changes it: macho/provenance.js reads it
    const t = this.threads?.current; this.faultContext = { onceBlock: t?.onceStack?.length ? t.onceStack.at(-1)() : null, initializer: this.dyld?.running != null ? String(this.dyld.running) : null, queue: this.ctx?.currentQueueLabel?.(this) ?? null, thread: t ? (t.main ? 'main thread' : `thread ${t.tid}`) : 'main thread' };
    const u = this.unresolvedOf(address); if (!u || u.derived || !/^_OBJC_(META)?CLASS_\$_/.test(u.name)) return null;
    const cpu = this.activeCpu, image = this.dyld?.imageAt(cpu.pc); if (!image || image.installName !== '/usr/lib/libobjc.A.dylib') return null;
    const deferred = this.dyld.deferredClasses ?? new Map(), superName = u.name.replace('_OBJC_METACLASS_$_', '_OBJC_CLASS_$_');
    let found = null;
    for (let r = 0; r < 31 && !found; r++) { const v = Number(cpu.x[r]); const d = deferred.get(v) ?? [...deferred].find(([cls]) => { try { return this.memory.readPtr(cls) === v; } catch { return false; } })?.[1]; if (d && d.missing.symbol === superName) found = d; }
    found ??= [...deferred.values()].find(d => d.missing.symbol === superName || (this.tolerant && d.missing.library === 'a missing library')) ?? null;
    // a class objc realizes from Swift metadata (generic or resilient classes) is not in the class lists: its name is read from a register that holds it
    let named = found ? `class ${found.name} of ${found.image}` : null;
    for (let r = 0; r < 31 && !named; r++) { const v = Number(cpu.x[r]), img = this.dyld.imageAt(v); if (!img || img === image) continue; try { const bits = this.memory.readPtr(v + 32), ro = Math.floor(bits / 8) * 8 % 2 ** 47, np = this.memory.readPtr(ro + 24); const n = np ? this.readString(np) : ''; if (/^[\w.$]{1,200}$/.test(n)) named = `class ${n} of ${img.shortName}`; } catch { /* not a class */ } }
    const who = named ?? 'a class';
    return new APKError(`${who} cannot be realized: its superclass ${found?.via ? `(through ${found.via}) ` : ''}${superName} from ${u.library} is missing (objc was realizing it at ${this.describe(cpu.pc)}, called from ${this.describe(Number(cpu.x[30]))})${this.tolerant ? '; tolerant mode has no neutral answer here: the class itself is being made, and nil is not a class' : ''}`, { kind: 'objc-missing-superclass', symbol: superName, library: u.library, class: found?.name ?? null });
  }
  explainAddress(address) {
    if (address >= UNRESOLVED_BASE) { const u = this.unresolved[Math.floor((address - UNRESOLVED_BASE) / 16)]; if (u) { const during = this.dyld?.running ? `; this happened during ${this.dyld.running}, before main` : ''; return u.derived ? `the address stands for ${u.name} from ${u.library}: objc ignores that class, so its first use stops here${during}` : `the address is the unresolved symbol ${u.name} from ${u.library} (a data import nobody provides: a data symbol cannot be bound lazily, so its first read stops the run in both modes)${during}${u.lookups?.size ? `; how the loader looked it up for ${[...u.lookups.keys()][0]}: ${[...u.lookups.values()][0]()}` : ''}`; } }
    if (address < IMAGE_BASE && address >= 0) return 'the address is in __PAGEZERO (below 4 GiB): a NULL or truncated pointer';
    return null;
  }
}
