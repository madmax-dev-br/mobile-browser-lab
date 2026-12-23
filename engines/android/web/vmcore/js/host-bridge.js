// The host side of core.wasm (docs/WASM-CORE-PLANO.md, phase 3: decisions 1, 2, 3, 5 and 7): a real APKRuntime keeps its class model, bridges, native bindings, contract hosts and
// platform, while the Java heap, the frames and the interpreter are the core's. `attachWasmEngine(runtime, options)` turns a freshly loaded runtime (engine 'wasm', nothing run yet)
// into that: the runtime's entry points below are replaced on the instance, so the 134 host files keep calling runtime.object(ref), makeObject, dispatch... unchanged.
//
// ---- Values at the boundary (vmcore/js/record-facade.js has the full model). Inside the core a reference is an address; a host sees `{ ref: id }` (the handle table: an id per
// record that crossed, never reused), a JavaScript string for a String record (decision 4: copied, cached per record), numbers for int/float bits, BigInt for long/double bits.
// runtime.object(ref) answers the record facade: `type`, `fields` (the Map interface over the class layout in memory), `cells` (typed views or a reference array-like over the
// array's memory) and every property a host hangs on it, kept on the facade itself -- the record's JavaScript companion (cached per id, dropped when the record dies).
//
// ---- The call path (vmcore/host.h). invoke-* of a host method calls env.bridge(methodId, call, thread) = bridge() below: it decodes the argument words by the call site's own
// DEX method reference into the values the JavaScript interpreter would hold in its registers, and calls runtime.dispatch(reference, words, mode, callerOwner, true) -- the
// JavaScript interpreter's own slow path, so the oracle's routing (resolveInvoke: SHIM bridges, DIRECT_BRIDGES, nativeBindings, contract hosts, lab helpers, interface
// defaults, tolerant stubs) decides who serves the call. Its outcome:
//   a value             encoded by the reference's result type into Thread.result: OK.
//   a JavaException     the exception record's address into Thread.result: HOST_THROW, thrown by the invoke in the core (catchable there, the invoke counted once).
//   a PendingCall       a DEX body (a lab helper; a DEX method a host-dispatch record selected): HOST_FRAME with its Method, pushed as an ordinary frame with the invoke's own
//                       argument words (the JavaScript interpreter pushes a frame too). If dispatch changed the arguments, the body is a host step (below).
//   an Invoke           a host step that calls Java and continues (Thread.run of a target, Method.invoke, an executor's task), a Blocked (a wait), or a PendingCall with
//   a Blocked           arguments of its own: the run stops with HOST_BLOCKED, its frames kept, and the thread takes the step on its own record (vmcore/js/core-threads.js
//                       pump: the callee's frames above the stopped ones, its value or exception to then()/onError(), a wait parking the thread for the JavaScript VM's
//                       scheduler) until the step answers a value or an exception, which completes the invoke (resume_host). Nothing nests a run on the JavaScript stack, as
//                       in the JavaScript interpreter (its continuation frames): the thread can wait, yield and be resumed anywhere in the step, whatever the other threads do.
//   any other error     (an APKError: an unsupported API, a VM limit) the run stops with HOST_FAILED naming the method; the error is rethrown to whoever started the run, as the
//                       JavaScript VM lets it escape.
// Natives bound by the oracle's routing (bindNative; natives.js BRIDGE_NATIVES): when dispatch selects a bridge whose body has a C native with its semantics (the box natives
// over the payload a box record carries, AtomicInteger.get/compareAndSet, Object.getClass), the host record the call went through becomes that native, where no later call
// through the record can be routed elsewhere. A native that cannot answer from memory defers to this trampoline (natives.h NATIVE_DEFER). Those calls are no longer host calls:
// the time breakdown, the trace ring and the operation monitor do not see them, as they do not see the natives bound by key.
// One exception: while a main-thread event runs, the java.util.concurrent.atomic natives send one call in 16384 through this trampoline as a sample for the operation monitor
// (natives.h SPIN; OperationMonitor.spinSampled: the watchdog, the heartbeat and the busy-wait check), which the trace and the host-call counts then show as the host call it is.
// A host that calls back into Java -- runtime.execute(method, code, args), which dispatch() calls for a DEX body -- runs the method in the core with run_nested: a base frame
// above the caller's frames on the same Java stack, the same Thread and counters; an exception that leaves it becomes a JavaException in the host (and, if the host lets it
// go, a HOST_THROW back into the core). The caller's Thread state (frame, pc, depth, stackTop, throwing, status, detail, result) is saved here and put back afterwards.
//
// ---- The collector (gc.h; decision 5). A collection runs (a) when a run stops with OUT_OF_MEMORY (the core's allocation found a collection due) -- also inside a nested run, with
// host calls in flight below it -- and (b) when a host allocation finds no room (or before every host allocation with `stressHost`): the core is then suspended inside env.bridge
// or env.resolve with its stack published, which is a safepoint (the collector never moves a record; no C code holds a heap address that is not also in a register).
// Roots: the thread's Java stack (the core scans it), the linker's metaspace ranges (reference statics, the intern table), and from JavaScript: (1) every id the runtime's own
// root walk finds (src/heap-gc.js scanHostRoots: static tables, the scheduler's threads and continuations, Handler queues, platform and host tables, gcRoot containers -- the
// JavaScript VM's roots, reused), (2) the pins: every record whose handle was produced while host code holds it in JavaScript locals the walk cannot see. A handle made while a
// bridge call is in flight is pinned until that call returns (the call's pins are dropped at its return: what the host kept by then is in a rooted table, a field of a live
// record, or its result, which the core holds); a handle made by top-level host code (tests, a host driving the runtime outside any run) stays pinned until unpinTopLevel().
// Companions are ephemerons: every record with an id is exported (gc_export); marking reports the exported records it reached, their companions (the facade's own
// properties and out-of-layout fields) are scanned with the same walker and what they hold is marked, to a fixed point; records that die are reported by the sweep and their
// id, handle, facade and cached string are dropped. The companions of primitives only are read in place (heap-gc.js scanCompanion) and the native linker is declared free
// of Java references. Audit mode (`auditHostScan`, APKWEB_GC_AUDIT=1, or globalThis.__apkwebGcAudit in a page's Worker: page-nav-check.mjs --audit) checks every
// collection against the generic, unpruned walk of the same roots and of every marked record's companion: an id that walk reaches and the collection did not mark is a
// missed reference, reported as an error after the sweep.
//
// ---- Redirected runtime entry points (instance properties over APKRuntime.prototype; everything else the hosts call is the prototype's and reaches these):
//   object, vmObject           a handle -> the record facade (null -> NullPointerException, a stale or unknown id -> APKError, as the JavaScript VM's vmObject)
//   heap                       { get(id), has(id), size } over the handle table (`size`: records with a live id)
//   nextId                     the handle table's next id (the collector's id-likeness limit; never assigned here)
//   makeObject, newArray       records allocated on the core's heap (a class laid out by the linker on first use), pinned; newArray copies `cells` when given
//   initialize                 class initialization in the core (a nested run that only runs the <clinit> chain); classes without DEX code need none
//   execute                    a DEX method from host code: a nested run in the core
//   readStatic, writeStatic    statics a DEX class declares live in the core's metaspace; host-modelled statics stay in runtime.staticFields (JavaScript)
//   captureStack               the core's frames (stack_walk) as the method objects the JavaScript VM records, for Throwable constructors and throwJava
// The prototype's allocate, typeOf, array, vmArray, elementsOf, arrayOf, bytesOf, storeField, throwJava, stringCharacters, javaString, javaHash, javaEquals, classObject,
// dispatch, bridge, argumentWords, hostArguments and every host reach the heap only through those.
//
//   classObject                the core's java.lang.Class object of a type (classes.h: the one const-class and Object.getClass give); its facade carries `classType`
//
// ---- Threads (vmcore/js/core-threads.js): every Java thread a core Thread record of its own, green, driven by the JavaScript VM's Scheduler; this.t is the current thread's.
// Not done here: real threads (Workers); JNI natives in the same memory; a stack trace of an exception created in a nested run stops at the nested run's base frame.

import { Linker, CLASS, METHOD, STATUS } from './linker.js?v=c69b9d5d6e0e';
import { CORE_NATIVES, NATIVE_COUNT, BRIDGE_NATIVES, BOX_CLASSES, BOX_LETTERS, CURRENT_THREAD_KEY, THREAD_GET_ID_KEY, NATIVE_TRACE_GET_ENABLED_TAGS, NATIVE_VMRUNTIME_NEW_UNPADDED_ARRAY } from './natives.js?v=c69b9d5d6e0e';
import { RecordSpace, ObjectFacade, ArrayFacade } from './record-facade.js?v=c69b9d5d6e0e';
import { HandleTable } from './handles.js?v=c69b9d5d6e0e';
import { Exceptions, EVENT_ERRONEOUS, EVENT_WAITED, ERRONEOUS_STORED, ERRONEOUS_PENDING, ERRONEOUS_STOPPED } from './exceptions.js?v=c69b9d5d6e0e';
import { coreImports } from './boundary-imports.js?v=c69b9d5d6e0e';
import { installHostLinking, methodReference, HOST_STATE_THREAD, HOST_STATE_ACCESSIBILITY_MGR, HOST_STATE_ACCESSIBILITY_ENABLED, HOST_STATE_BINDER_TX, HOST_STATE_CLOCK_FAST, HOST_STATE_CLOCK_SKEW, HOST_STATE_CLOCK_READS, HOST_STATE_CLOCK_ORIGIN, HOST_STATE_CLOCK_FROZEN_AT, HOST_STATE_UNSAFE_FIELDS, HOST_STATE_UNSAFE_FIELD_COUNT, HOST_STATE_INTERN_TABLE, INTERN_TABLE_SLOTS, HOST_STATE_SAFE_LOCALES } from './host-linking.js?v=c69b9d5d6e0e';
import { setFastSha256, clearFastSha256 } from '../../runtime/crypto-host.js?v=c69b9d5d6e0e';
import { hookedMethodKeys } from '../../runtime/method-overrides.js?v=c69b9d5d6e0e';
import { scanHostRoots } from '../../runtime/heap-gc.js?v=c69b9d5d6e0e';
import { APKError, JavaException, LOOPER_PLUMBING, FRAMEWORK_NATIVE_GONE } from '../../runtime/apk-runtime.js?v=c69b9d5d6e0e';
import { BUCKET } from '../../runtime/time-breakdown.js?v=c69b9d5d6e0e';
import { timedExports, timedBridge } from './core-timing.js?v=c69b9d5d6e0e';
import { HostFreeStretches } from './host-free-stretches.js?v=c69b9d5d6e0e';
import { PendingCall, Invoke } from '../../runtime/interpreter.js?v=c69b9d5d6e0e';
import { Blocked } from '../../runtime/scheduler.js?v=c69b9d5d6e0e';
import { CoreThreads, CORE_STATUS, MAIN_SUSPEND } from './core-threads.js?v=c69b9d5d6e0e';
import { RealThreadPool } from './real-threads.js?v=c69b9d5d6e0e';
import { CoreDebugAdapter } from './core-debug.js?v=c69b9d5d6e0e';
import { coreLayout, CORE_MEMORY_DEFAULT } from '../../runtime/core-memory.js?v=c69b9d5d6e0e';
import { PaintRecords } from './paint-record.js?v=c69b9d5d6e0e';
import { CanvasRecords } from './canvas-record.js?v=c69b9d5d6e0e';

const MiB = 1 << 20;
/** Ids handed to hosts between two collections, at least (host-bridge.js requestCollection): about 30-60 MiB of facades and table entries in the Worker. */
export const HANDLE_PACE_MIN = 32768;
/** Memory map (bytes): low memory is the module's data; metaspace; the Thread records with their Java and native stacks; the collected heap. */
// THREADS: the main thread's record (its Java stack, and the one native stack of the module at the top of its span); GUESTS: the records of the other Java threads (a Java stack each).
// Sized for a large app (hundreds of thousands of methods, hundreds of threads), not for the lab's examples: the memory is address space until it is written, so a region nobody uses costs nothing.
// Metaspace 511 MiB (the tables of LINKER_LIMITS and every linked method's code and constants), the main thread's record, a record for each of the other threads the core has
// ids for (core-threads.js MAX_LIVE_THREADS: none is taken from metaspace, which an app with hundreds of live threads would exhaust a MiB at a time), then the collected heap.
// The sizes are the caller's (attachWasmEngine `memory`: { mode, heapMiB, metaMiB, threads }, src/core-memory.js; the lab's Controles › Execução). LAYOUT is the map of the
// default sizes in the FIXED mode (what the tests' harness and a caller that passes `pages` get). The default mode is 'dynamic': the heap starts small and grows
// (WasmEngine.extend) and the other threads' records are taken as threads start, both from the area above LAYOUT.HEAP (gc.h GcGrow: a block of thread records is a hole of the
// heap's address range). The WebAssembly memory has its full size from the start in both modes (src/core-memory.js says why it is never grown).
export const LAYOUT = coreLayout({ ...CORE_MEMORY_DEFAULT, mode: 'fixed' });
export const DEFAULT_PAGES = LAYOUT.pages;   // 2 GiB of memory (the most this module's memory may have): a collected heap of 512 MiB above LAYOUT.HEAP
export const LINKER_LIMITS = Object.freeze({ maxMethods: 1 << 19, maxClasses: 1 << 17, maxStrings: 1 << 18 });
export const THREAD = Object.freeze({ vm: 0, stackBase: 4, stackEnd: 8, status: 12, detail: 16, interrupt: 20, ringIndex: 24, quantumCut: 28, steps: 32, maxSteps: 40, result: 48, calls: 56, peakDepth: 64,
  tlabTop: 68, tlabEnd: 72, stackTop: 2128, frame: 2132, pc: 2136, depth: 2140, throwing: 2144, maxDepth: 2148, spinWatch: 2228, spinDue: 2232, javaThread: 2236, javaThreadIdValid: 2240, javaThreadId: 2248, args: 2304, javaStack: 4096, javaStackBytes: 2 * MiB });
const GC = Object.freeze({ base: 4, end: 8, startBits: 12, threadCap: 44, rootCap: 56, roots: 52, rootCount: 60, reports: 76, reportCap: 80, reportCount: 84, reportOverflow: 88, freed: 92, freedCap: 96, freedCount: 100,
  allocated: 112, trigger: 116, collectRequested: 120, collections: 124, liveObjects: 128, liveBytes: 132, freedObjects: 136, freedBytes: 140, marked: 152, badRefs: 168, largestFree: 188, grow: 196, stress: 436, threadsState: 440, slowPaths: 444,
  youngBits: 448, youngAllocated: 452, minorCollections: 456, minorActive: 460, SIZE: 472 });
const GROW = Object.freeze({ limit: 0, holeBytes: 4, holeCount: 8, wanted: 16 });   // gc.h GcGrow
/** Dynamic memory: the heap grows by at least this much at a time, and the other threads' records are taken from the area this many at a time. */
const ARENA_STEP = 16 * MiB, GUEST_BLOCK = 8;
/** Dynamic memory: what the app may allocate past twice what survived before the next collection. An eighth of the fixed mode's default heap (gc.c pace), so both modes collect at the same points. */
const ARENA_SLACK = 64 * MiB;
const HOST_CALL = Object.freeze({ op: 0, caller: 4, constant: 8, count: 12, args: 16 });
export const Status = Object.freeze({ OK: 0, BUDGET: 1, OUT_OF_MEMORY: 5, UNSUPPORTED: 6, UNRESOLVED: 34, UNBOUND_NATIVE: 35, UNCAUGHT: 48, HOST_STOPPED: 64, HOST_FAILED: 65, HOST_BLOCKED: 66, THREAD_BLOCKED: 80, YIELDED: 81,
  HOST_THROW: 0x7fff0110, HOST_FRAME: 0x7fff0111 });
export const STATUS_NAMES = Object.freeze({ ...STATUS, 64: 'host step not supported', 65: 'host failed', 66: 'host wait', 80: 'thread blocked', 81: 'yielded' });
const METHOD_KIND_UNBOUND = 0x7fff0003, METHOD_KIND_UNLINKED = 0x7fff0001;
const wordCount = parameters => parameters.reduce((n, type) => n + (type === 'J' || type === 'D' ? 2 : 1), 0);
const OWN_STEP = Object.freeze({ kind: 'own', parked: null });   // CoreThreads' base step of a nested run with nothing parked (runOn)
const VM_GC = 24, STRING = 'Ljava/lang/String;', CLASS_TYPE = 'Ljava/lang/Class;', CLASS_OBJECT_CLASS = 8, INITIALIZED = 2, CLASS_INITIALIZING = 1;   // vmcore/abi.h CLASS_INITIALIZED / CLASS_INITIALIZING
const MODE = op => op === 0x71 || op === 0x77 ? 'static' : op === 0x6f || op === 0x75 ? 'super' : op === 0x70 || op === 0x76 ? 'direct' : op === 0xfa || op === 0xfb ? 'polymorphic' : 'virtual';
const isNull = value => value === null || value === undefined || value === 0;
const kindOf = type => type === 'J' || type === 'D' ? 'W' : type[0] === 'L' || type[0] === '[' ? 'L' : type;

/** A run of the core stopped for a reason that is not a Java exception: what the engine throws to the code that started the run (and what a host up the stack sees). */
export class CoreStop extends APKError {
  constructor(status, detail, message, cause = null) { super(message, { kind: 'vmcore-stop', status, detail }); this.name = 'CoreStop'; this.status = status; this.detail = detail; this.cause = cause; }
}

/**
 * Attaches core.wasm to `runtime` (an APKRuntime created with engine 'wasm' that has run nothing yet). `module`: the compiled core.wasm (WebAssembly.Module). `pages`: memory
 * in 64 KiB pages (the heap is everything above the layout's HEAP; default: what `memory` asks). `memory`: { heapMiB, metaMiB, threads } (src/core-memory.js), the defaults when absent. `stress`: a collection before every allocation of the core; `stressHost`: one before every host allocation too.
 * `shared`: false for an unshared memory (one Worker, green threads: the page; `module` is then compiled from unsharedCore's bytes).
 * `trigger`: a fixed pacing threshold in bytes. `maxDepth`: Thread.maxDepth. Returns the engine (also runtime.wasm, not enumerable).
 */
export async function attachWasmEngine(runtime, { module, shared = true, memory = null, pages = null, preallocatedMemory = null, stress = false, stressHost = false, trigger, maxDepth = (runtime.maxCallDepth ?? 2048) - 1, natives = CORE_NATIVES, hostFreeStretches = globalThis.__apkwebHostFreeStretches === true, realThreads = false, realThreadWorkers = null, onRealThreadActivity = null } = {}) {   // maxDepth: the JavaScript VM's maxCallDepth counts the frames below the call it refuses
  if (runtime.engine !== 'wasm') throw new Error(`vmcore: attachWasmEngine needs a runtime created with engine 'wasm' (this one has '${runtime.engine}')`);
  if (runtime.wasm) throw new Error('vmcore: a core is attached to this runtime already');
  if (runtime.heap.size !== 0) throw new Error(`vmcore: the runtime already has ${runtime.heap.size} objects on the JavaScript heap; attach the core before anything runs`);
  if (realThreads && !shared) throw new Error('vmcore: realThreads requires shared WebAssembly memory (SharedArrayBuffer)');
  const engine = new WasmEngine(runtime, { shared, memory, pages, preallocatedMemory, stress, stressHost, trigger, maxDepth, natives, hostFreeStretches, realThreads, realThreadWorkers, onRealThreadActivity });
  await engine.instantiate(module);
  return engine;
}

export class WasmEngine {
  constructor(runtime, { shared = true, memory = null, pages = null, preallocatedMemory = null, stress, stressHost, trigger, maxDepth, natives, hostFreeStretches = false, realThreads = false, realThreadWorkers = null, onRealThreadActivity = null }) {
    this.runtime = runtime; this.stressHost = stressHost; this.fixedTrigger = trigger; this.shared = shared === true;
    this.realThreadsRequested = realThreads === true; this.realThreadWorkers = realThreadWorkers; this.onRealThreadActivity = onRealThreadActivity; this.realThreads = null; this.contextThread = null;
    this.stretches = hostFreeStretches ? new HostFreeStretches(this) : null;   // the host-free stretch measurement (host-free-stretches.js): off unless asked for; instantiate() wraps the imports and the runs only then
    // `pages` given: a memory of exactly that size, laid out in the fixed mode (the default sizes unless `memory` says otherwise). Else the caller's mode, 'dynamic' by default.
    const layout = this.layout = coreLayout(pages != null ? { ...(memory ?? CORE_MEMORY_DEFAULT), mode: 'fixed' } : memory ?? CORE_MEMORY_DEFAULT), LAYOUT = layout; pages ??= layout.pages;
    this.dynamic = layout.dynamic && pages === layout.pages;
    if (preallocatedMemory && preallocatedMemory.shared === this.shared && preallocatedMemory.pages === pages && preallocatedMemory.memory?.buffer?.byteLength === pages * 65536) {
      this.memory = preallocatedMemory.memory;
    } else {
      try { this.memory = new WebAssembly.Memory({ initial: Math.min(pages, 2048), maximum: 32768, shared }); if (pages > 2048) this.memory.grow(pages - 2048); }
      catch (error) { throw new APKError(`vmcore: the browser refused ${Math.round(pages / 16)} MiB of memory for the Wasm core (${String(error?.message ?? error).slice(0, 120)}); ${layout.dynamic ? 'use fixed mode with smaller sizes' : 'reduce heap, metaspace or threads'} in Controls › Execution`, { kind: 'vmcore-memory' }); }   // `shared: false` needs the module of vmcore/js/unshared.js; the memory only grows here, before any view of it exists
    }
    this.pages = pages; this.maxDepth = maxDepth; this.stress = stress; this.guestNext = this.guestBlockEnd = 0;
    if (pages * 65536 <= LAYOUT.HEAP + 16 * MiB) throw new Error(`vmcore: ${pages} pages leave no heap above the ${LAYOUT.HEAP / MiB} MiB of metaspace and thread records`);
    this.linker = new Linker(runtime, { memory: this.memory, metaStart: LAYOUT.META, metaEnd: LAYOUT.META_END, natives, ...LINKER_LIMITS });
    this.exceptions = new Exceptions(this.linker);
    this.initWaits = new Map(); this.pendingErroneous = new Map();   // per Thread record: the classes it waited for (EVENT_WAITED); the classes that keep its next NoClassDefFoundError
    this.WIDE_HIGH = runtime.argumentWords(['J'], [0n])[1];   // the JavaScript VM's marker of a long/double's second register
    this.pins = []; this.patched = []; this.patchEpoch = 0; this.usedBridge = null; this.hostDepth = 0; this.sites = new Map(); this.methodInfos = new WeakMap(); this.lastError = null; this.stopReason = null; this.fieldSites = new Map(); this.parked = null;
    this.suspendToken = null; this.suspendableRun = null; this.suspended = null;   // the main thread's event that may suspend, the one in progress, the one suspended (suspendable)
    this.stats = { bridged: 0, frames: 0, steps: 0, nested: 0, nativeSites: 0, collections: 0, minorCollections: 0, hostCollections: 0, markMs: 0, sweepMs: 0, companionScans: 0, pinsAtCollection: 0, rootIds: 0, grows: 0, grownBytes: 0, freedObjects: 0, freedBytes: 0 };   // freedObjects/freedBytes: summed over every collection (the core keeps the last one's)
    this._minorStreak = 0; this._forceFullNext = false;
    this.tier = null; this._tierCounts = new Map(); this._tierLastRings = new Map(); this._tierUncompiledSamples = 0; this._tierSampleBudget = 24000; this._tierModulePromise = null;
    installHostLinking(this.linker, runtime, { staticValue: (reference, slot) => this.writeValue(slot, reference.type, runtime.readStatic(reference)) });
    this.installRouting();
  }

  // ---- methods routed to the host (src/method-overrides.js: return overrides and method interceptors)
  // A DEX method the core calls directly never reaches APKRuntime.dispatchCore, where the overrides and interceptors are honoured. While a method's key is hooked, its Method
  // record is the host's: its kind is METHOD_UNBOUND, so every invoke of it (by vtable, itable cache, direct, super or static) crosses to env.bridge, whose dispatch answers the
  // hook's value or hands back the body (HOST_FRAME). The body runs from a twin record with the same DEX code, made when first needed (bodyInfo); the original record keeps its id,
  // address and vtable slots. Unhooked again, the record gets its kind back. Nothing is routed while no hook exists: the cost is one size test per laid-out class.
  installRouting() {
    const engine = this, linker = this.linker, rt = this.runtime;
    this.routedKeys = new Set(); this.routedRecords = new Map(); this.routedByOwner = new Map();
    const checkRouted = info => {
      const subs = engine.routedByOwner.get(info.type);
      if (subs !== undefined) for (const sub of subs) { const mi = linker.getDeclaredMethod(info, sub); if (mi !== undefined) engine.route(mi); }
    };
    const checkCreated = mi => {
      const subs = engine.routedByOwner.get(mi.owner.type);
      if (subs !== undefined && subs.has(mi.nameSig)) engine.route(mi);
    };
    this._checkRouted = checkRouted;
    this._checkCreated = checkCreated;
    rt.onMethodHooksChanged = () => engine.syncRouting();
    this.syncRouting();   // hooks installed before the core attached (an interceptor the runtime set while loading the APK: src/direct-buffers.js) are routed too
  }
  /** Routes every hooked key's laid-out record (a class not laid out yet is routed when it is: installRouting) and gives the unhooked ones their kind back. */
  syncRouting() {
    this.tier?.invalidate();
    const wanted = hookedMethodKeys(this.runtime);
    for (const [key, mi] of this.routedRecords) if (!wanted.has(key)) this.unroute(mi);
    this.routedKeys = wanted;
    const byOwner = new Map();
    for (const key of wanted) {
      const arrow = key.indexOf('->');
      if (arrow >= 0) {
        const owner = key.slice(0, arrow), sub = key.slice(arrow + 2);
        let subs = byOwner.get(owner); if (subs === undefined) byOwner.set(owner, subs = new Set());
        subs.add(sub);
        if (!this.routedRecords.has(key)) {
          const info = this.linker.classes.get(owner), mi = info ? this.linker.getDeclaredMethod(info, sub) : undefined;
          if (mi !== undefined) this.route(mi);
        }
      }
    }
    this.routedByOwner = byOwner;
    this.linker.onRoutedDexClass = byOwner.size > 0 ? this._checkRouted : null;
    this.linker.onMethodCreated = wanted.size > 0 ? this._checkCreated : null;
    this.linker.clearDexCaches?.();
  }
  route(mi) {
    if (mi.routed === true || !(mi.hasCode || (mi.dex === undefined && mi.def?.code))) return;   // only a method with DEX code has a body to hand back (a native or abstract one keeps its own path)
    mi.routed = true; mi.routedKind = this.r32(mi.address + METHOD.kind); this.routedRecords.set(mi.key, mi);
    Atomics.store(this.u32, (mi.address + METHOD.kind) >>> 2, METHOD_KIND_UNBOUND);
  }
  unroute(mi) {
    if (mi.routed !== true) return;
    mi.routed = false; this.routedRecords.delete(mi.key);
    Atomics.store(this.u32, (mi.address + METHOD.kind) >>> 2, mi.routedKind === 0 ? 0 : METHOD_KIND_UNLINKED);   // linked before: its code is still in place; otherwise it links on its next call
  }
  /** The debugger's view of the core (src/debugger.js): breakpoints in the linked code, the debugger's statuses, the frames in memory. */
  debugAdapter(dbg) { this.tier?.invalidate(); this.realThreads?.recallAll(); return new CoreDebugAdapter(this, dbg); }
  /** The record whose body runs for `method`: its own, or the twin of a routed one (same DEX code, its own copy linked on first call; not in its class's method table). */
  bodyInfo(method) {
    const hookBody = method.dex?.hookBody;   // a smali body a plugin wrote (src/method-hooks.js): a record of its own over the hook's DEX
    if (hookBody !== undefined) return this.hookBodyInfo(method, hookBody);
    const mi = this.methodInfo(method);
    if (mi === null || mi.routed !== true) return mi;
    if (mi.routedBody !== undefined) return mi.routedBody;
    this.bodyRecords = (this.bodyRecords ?? 0) + 1;   // a record no class table names (vmcore/js/linker-index.js refuses to index the tables while one exists)
    return mi.routedBody = this.linker.newMethod(mi.owner, mi.name, mi.nameSig.slice(mi.name.length), { def: mi.def, accessFlags: mi.accessFlags, kind: METHOD_KIND_UNLINKED, flags: mi.flags, registers: mi.registers, ins: mi.ins, vtableIndex: this.r32(mi.address + METHOD.vtableIndex) });
  }
  /**
   * The record of a smali body (lab.hook { smali }): a twin of the hooked method's record whose definition is the hook's (`body.def`: the hook DEX's method id and code item), linked
   * on its first call like any DEX method (the linker reads the code and resolves its constants through that DEX). The hooked method's own record stays routed to the host, whose
   * dispatch hands this body back (HOST_FRAME); removing the hook unroutes it, and the original code runs again. One twin per hook body.
   */
  hookBodyInfo(method, body) {
    const known = (this.hookBodies ??= new WeakMap()).get(body); if (known !== undefined) return known;
    const original = this.methodInfo(method); if (original === null) return null;
    const code = body.def.code;
    const mi = this.linker.newMethod(original.owner, original.name, original.nameSig.slice(original.name.length), { def: body.def, accessFlags: original.accessFlags, kind: METHOD_KIND_UNLINKED, flags: original.flags,
      registers: code.registers, ins: code.incoming, vtableIndex: this.r32(original.address + METHOD.vtableIndex) });
    this.hookBodies.set(body, mi); this.bodyRecords = (this.bodyRecords ?? 0) + 1; return mi;
  }

  async instantiate(module) {
    const { linker, exceptions, memory } = this;
    // the linker's work (a method's code copied and its constants resolved the first time they are used) is first-time work: sampled 1-in-8 (every call in precise mode) like host crossings
    const tbLink = this.runtime.tb, DECODE = BUCKET.DECODE, tbCounts = tbLink.counts;
    const resolve = (t, method, what) => {
      if (tbLink.precise !== true && (++tbLink.resolveCount & 127) !== 0) {
        tbCounts[DECODE]++;
        tbLink.resolveUntimed++;
        return linker.resolve(t >>> 0, method >>> 0, what >>> 0);
      }
      const previous = tbLink.enter(DECODE), at = tbLink.depth & 63;
      tbLink.exclAt[at] = tbLink.excl[at];
      try { return linker.resolve(t >>> 0, method >>> 0, what >>> 0); } finally { tbLink.resolveLeave(previous); }
    };
    this.resolveImport = resolve;
    this.runtime.tb.setBase(BUCKET.OTHER);   // outside the core's runs the Worker runs host code and scheduler JavaScript (src/time-breakdown.js)
    const hostImports = { resolve, exception: (...a) => this.exceptionEvent(...a), bridge: timedBridge(this.runtime.tb, (m, c, t) => this.bridge(m >>> 0, c >>> 0, t >>> 0)),
      field: (t, object, caller, constant, op, reg) => this.hostField(t >>> 0, object >>> 0, caller >>> 0, constant >>> 0, op >>> 0, reg >>> 0) };
    const stretches = this.stretches, imports = coreImports(memory, stretches === null ? hostImports : stretches.wrapImports(hostImports));   // measuring host-free stretches: the same functions with the accounting around them, chosen here once
    const { exports: rawExports } = await WebAssembly.instantiate(module, imports), timed = timedExports(rawExports, this.runtime.tb), exports = stretches === null ? timed : stretches.wrapExports(timed);   // the core's runs own the clock (vmcore/js/core-timing.js)
    this.rawExports = rawExports;
    this.x = exports;
    if (exports.vm_native_count() !== NATIVE_COUNT) throw new Error(`vmcore: core.wasm has ${exports.vm_native_count()} natives, vmcore/js/natives.js lists ${NATIVE_COUNT}`);
    const LAYOUT = this.layout; this.mainRecord = LAYOUT.THREADS;
    exports.__stack_pointer.value = this.mainRecord + LAYOUT.THREAD_SPAN;
    linker.bindCore(exports, this.mainRecord);
    // the collected heap
    const h = this.h = linker.alloc(GC.SIZE);
    this.w32(h + GC.threadCap, 1024); this.w32(h + GC.rootCap, 1 << 19); this.w32(h + GC.reportCap, 1 << 16); this.w32(h + GC.freedCap, 1 << 14);
    if (!(this.dynamic ? exports.gc_init_growable(h, LAYOUT.HEAP, this.pages * 65536, LAYOUT.firstPages * 65536) : exports.gc_init(h, LAYOUT.HEAP, this.pages * 65536))) throw new Error('vmcore: gc_init refused the region');
    this.grow = this.r32(h + GC.grow);   // the GcGrow record (0: a heap of fixed size)
    this.w32(h + GC.stress, this.stress ? 1 : 0); if (this.fixedTrigger !== undefined) this.w32(h + GC.trigger, this.fixedTrigger);
    else if (this.dynamic) this.paceDynamic();
    else this.w32(h + GC.trigger, Math.min(this.r32(h + GC.trigger), 64 * MiB));   // the first collection after 64 MiB allocated, not after half of a large heap: the hosts' handle and native tables are only trimmed by collections (gc.c paces the later ones by what survived)
    this.w32(linker.vm + VM_GC, h);
    this.initRecord(this.mainRecord, this.mainRecord + THREAD.javaStack, this.mainRecord + THREAD.javaStack + THREAD.javaStackBytes);
    // threads (vmcore/js/core-threads.js): ThreadsState, the main thread's record attached, the scheduler driving the core's threads
    this.threads = new CoreThreads(this, { main: this.mainRecord, guestBase: LAYOUT.GUESTS, guestSpan: LAYOUT.GUEST_SPAN, guestCount: LAYOUT.GUEST_COUNT, javaStack: THREAD.javaStack, take: this.dynamic ? () => this.takeGuestRecord() : null });
    this.threads.setup();
    // the busy-wait check of the atomic natives (natives.h SPIN; OperationMonitor.spinSampled): they hand the host a sample only while a main-thread event runs
    { const watch = (this.mainRecord + THREAD.spinWatch) >>> 2; this.runtime.monitor.nativeSpinWatch = on => { this.u32[watch] = on ? 1 : 0; }; }
    this.stackScratch = linker.alloc(8 * 1024);
    const shaBlocks = rawExports.vm_sha256_blocks;
    if (typeof shaBlocks === 'function') {
      const scratch = this.stackScratch, stateWord = scratch >>> 2, dataPtr = scratch + 64, maxChunk = 127 * 64;
      const tailBuf = new Uint8Array(128);
      const fastSha = (data, is224) => {
        if (!(data instanceof Uint8Array) || this.memory === null || this.linker === null || this.linker.memory === null) return null;
        const u32 = this.u32, u8 = this.linker.u8;
        if (is224) {
          u32[stateWord] = 0xc1059ed8; u32[stateWord + 1] = 0x367cd507; u32[stateWord + 2] = 0x3070dd17; u32[stateWord + 3] = 0xf70e5939;
          u32[stateWord + 4] = 0xffc00b31; u32[stateWord + 5] = 0x68581511; u32[stateWord + 6] = 0x64f98fa7; u32[stateWord + 7] = 0xbefa4fa4;
        } else {
          u32[stateWord] = 0x6a09e667; u32[stateWord + 1] = 0xbb67ae85; u32[stateWord + 2] = 0x3c6ef372; u32[stateWord + 3] = 0xa54ff53a;
          u32[stateWord + 4] = 0x510e527f; u32[stateWord + 5] = 0x9b05688c; u32[stateWord + 6] = 0x1f83d9ab; u32[stateWord + 7] = 0x5be0cd19;
        }
        const len = data.length, fullEnd = len & ~63;
        for (let off = 0; off < fullEnd; off += maxChunk) {
          const n = Math.min(maxChunk, fullEnd - off);
          u8.set(data.subarray(off, off + n), dataPtr);
          shaBlocks(scratch, dataPtr, n >>> 6);
        }
        const rem = len - fullEnd, tailLen = rem + 9 <= 64 ? 64 : 128;
        tailBuf.fill(0, 0, tailLen);
        if (rem > 0) tailBuf.set(data.subarray(fullEnd, len), 0);
        tailBuf[rem] = 0x80;
        const bitHi = Math.floor(len / 0x20000000), bitLo = (len << 3) >>> 0;
        tailBuf[tailLen - 8] = (bitHi >>> 24) & 255; tailBuf[tailLen - 7] = (bitHi >>> 16) & 255; tailBuf[tailLen - 6] = (bitHi >>> 8) & 255; tailBuf[tailLen - 5] = bitHi & 255;
        tailBuf[tailLen - 4] = (bitLo >>> 24) & 255; tailBuf[tailLen - 3] = (bitLo >>> 16) & 255; tailBuf[tailLen - 2] = (bitLo >>> 8) & 255; tailBuf[tailLen - 1] = bitLo & 255;
        u8.set(tailBuf.subarray(0, tailLen), dataPtr);
        shaBlocks(scratch, dataPtr, tailLen >>> 6);
        const out = new Uint8Array(is224 ? 28 : 32);
        const words = is224 ? 7 : 8;
        for (let i = 0; i < words; i++) {
          const h = u32[stateWord + i];
          out[i * 4] = (h >>> 24) & 255; out[i * 4 + 1] = (h >>> 16) & 255; out[i * 4 + 2] = (h >>> 8) & 255; out[i * 4 + 3] = h & 255;
        }
        return out;
      };
      this._fastSha256 = fastSha;
      setFastSha256(fastSha);
    }
    // handles: every record that gets an id is exported (the sweep reports its death); every handle made while host code runs is pinned (see the header)
    const engine = this, handles = this.handles = new HandleTable();
    handles.collectAfter = HANDLE_PACE_MIN; handles.onCollectDue = () => this.requestCollection('handles');
    const idOf = handles.idOf.bind(handles), handleOf = handles.handleOf.bind(handles);
    handles.idOf = address => { const known = handles.idByAddress.get(address); if (known !== undefined || address === 0) return known ?? 0; const id = idOf(address); exports.gc_export(h, address); return id; };
    handles.handleOf = address => { if (address !== 0) engine.pins.push(address); return handleOf(address); };
    const space = this.space = new RecordSpace(memory, { handles, autoRebind: false, onReferenceStore: (owner, target) => { if (target !== 0) this.dirty(owner, 4); } });
    space.markCard = address => this.dirty(address, 4);   // a reference payload's store (referenceFacade)
    space.layouts = new LazyLayouts(this);
    space.strings.bind({ classAddress: () => linker.stringClassAddress, allocate: length => this.allocString(length), exportRecord: address => exports.gc_export(h, address) });
    exceptions.decodeString = address => address === 0 ? null : space.strings.get(address);
    this.paints = new PaintRecords(this);   // android.graphics.Paint's native fields (vmcore/paint.h) for src/paint-host.js
    this.canvases = new CanvasRecords(this);   // android.graphics.Canvas's matrix and save stack (vmcore/canvas.h) for the canvas hosts (src/vector-native.js)
    this.redirect();
    Object.defineProperty(this.runtime, 'wasm', { value: this, enumerable: false, configurable: true });
    if (this.realThreadsRequested) {
      this.realThreads = await new RealThreadPool(this, { module, workerCount: this.realThreadWorkers, onActivity: this.onRealThreadActivity }).start();
      this.runtime.realThreadsStatus = { requested: true, ...this.realThreads.status() };
      this.runtime.record?.(`REAL-THREADS active (SharedArrayBuffer + COOP): ${this.realThreads.workerCount} parallel Worker(s) + main Worker (${this.realThreads.cpuCount} CPUs)`);
    }
    return this;
  }

  /** Serves a Core Worker's env.resolve RPC on the Owner: skips work already published by another thread racing on the same method/constant. */
  resolveFromWorker(t, method, what) {
    if (what === 0xffffffff) {
      if ((Atomics.load(this.i32, (method + METHOD.kind) >> 2) >>> 0) !== METHOD_KIND_UNLINKED) return 0;
    } else if (what < 0xffffff00) {
      const mi = this.linker.methodsAt.get(method);
      if (mi?.poolAddress && Atomics.load(this.i32, (mi.poolAddress + 16 * what) >> 2) !== 0) return 0;
    }
    return this.resolveImport(t, method, what) >>> 0;
  }

  /** Releases all native and JS references held by this engine (called when closing or reopening an APK). */
  dispose() {
    if (this._fastSha256) { clearFastSha256(this._fastSha256); this._fastSha256 = null; }
    if (this.realThreads !== null) { this.realThreads.close(); this.realThreads = null; }
    this.pins.length = 0; this.patched.length = 0;
    this.sites?.clear(); this.fieldSites?.clear();
    this.initWaits?.clear(); this.pendingErroneous?.clear();
    this.routedRecords?.clear(); this.routedKeys?.clear();
    this.handles?.clear?.();
    this.space?.dispose?.();
    this.linker?.dispose?.();
    this.paints = null; this.canvases = null;
    if (this.runtime?.clock) { this.runtime.clock.onChange = null; this.runtime.clock.onRead = null; this.runtime.clock.onPeek = null; }
    this.u32view = this.i32view = this.dv = undefined;
    this.memory = null; this.x = null;
    if (this.runtime?.wasm === this) { try { delete this.runtime.wasm; } catch { /* non-configurable */ } }
  }

  /** The current Java thread's core Thread record (the scheduler's running thread; the main thread's before any runs). */
  get t() { const thread = this.runtime.thread; return thread !== null && thread !== undefined && thread.core !== undefined ? thread.core.t : this.mainRecord; }
  get argsOffset() { return THREAD.args; }
  /** A Thread record at `t` with its Java stack [stackBase, stackEnd), registered with the collector. */
  initRecord(t, stackBase, stackEnd) {
    new Uint8Array(this.memory.buffer, t, THREAD.args).fill(0);
    this.w32(t + THREAD.vm, this.linker.vm); this.w32(t + THREAD.stackBase, stackBase); this.w32(t + THREAD.stackEnd, stackEnd);
    this.w32(t + THREAD.stackTop, 0); this.w32(t + THREAD.maxDepth, this.maxDepth); this.view.setBigUint64(t + THREAD.maxSteps, 1n << 60n, true);
    if (!this.x.gc_register_thread(this.h, t)) throw new Error('vmcore: the collector\'s thread table is full');
  }
  /** A record whose thread ended goes back to its empty state (registered, its tid kept). */
  resetRecord(t) {
    for (const field of ['frame', 'pc', 'depth', 'throwing', 'status', 'detail', 'javaThread', 'javaThreadIdValid']) this.w32(t + THREAD[field], 0);
    for (let at = 2208; at < 2224; at += 4) this.w32(t + at, 0);   // abi.h debugFlags, debugPc, debugWord, debugThrown
    this.view.setBigUint64(t + THREAD.javaThreadId, 0n, true);
    this.view.setBigUint64(t + THREAD.maxSteps, 1n << 60n, true);
    this.w32(t + THREAD.stackTop, 0); this.view.setBigUint64(t + THREAD.result, 0n, true);
    this.view.setBigUint64(t + THREAD.steps, 0n, true); this.view.setBigUint64(t + THREAD.calls, 0n, true);
  }

  // ---- memory
  // The memory never grows after the constructor (its pages are fixed in both modes: a dynamic heap grows inside it, WasmEngine.extend), so the views are made once: reading a
  // shared memory's `buffer` costs more than the access (about 10 % of a bridged call when it was checked on every access).
  get u32() { if (this.u32view === undefined) { this.u32view = new Uint32Array(this.memory.buffer); this.i32view = new Int32Array(this.memory.buffer); this.dv = new DataView(this.memory.buffer); } return this.u32view; }
  get i32() { void this.u32; return this.i32view; }
  get view() { void this.u32; return this.dv; }
  w32(at, value) { this.u32[at >>> 2] = value >>> 0; }
  r32(at) { return this.u32[at >>> 2]; }
  get steps() { return Number(this.view.getBigUint64(this.t + THREAD.steps, true)); }
  /** Instructions and calls of every thread's record. */
  get totals() { return this.threads.totals(); }
  get calls() { return Number(this.view.getBigUint64(this.t + THREAD.calls, true)); }

  // ---- values
  /** A reference word as hosts see it (null, a JavaScript string, a pinned `{ ref }`). */
  refValue(address) { return this.space.refValue(address); }
  /** The reference word of a host value (a JavaScript string becomes a String record). */
  refWord(value) {
    if (isNull(value)) return 0;
    if (typeof value === 'string') return this.space.strings.encode(value);
    if (typeof value === 'object' && typeof value.ref === 'number') { const address = this.handles.addressById.get(value.ref); if (address !== undefined) return address; }
    return this.handles.resolve(value);   // throws the handle table's own message for a freed or unknown id
  }
  /** Writes `value` (the JavaScript VM's form for `type`) into memory at `at`. */
  writeValue(at, type, value) {
    const kind = kindOf(type);
    if (kind === 'W') { this.view.setBigUint64(at, BigInt.asUintN(64, BigInt(value ?? 0n)), true); return; }
    this.w32(at, kind === 'L' ? this.refWord(value) : value === true ? 1 : value === false || value === undefined || value === null ? 0 : Number(value) | 0);
  }
  /** The JavaScript VM's form of the register value of `type` held at `at` (valueOf without the 64-bit word). */
  valueAt(type, at) {
    const kind = kindOf(type);
    if (kind === 'W') return this.view.getBigInt64(at, true);
    const low = this.u32[at >>> 2];
    return kind === 'L' ? this.refValue(low) : low | 0;
  }
  /** The JavaScript VM's form of a register value of `type` from the 64-bit word `raw` (a BigInt). */
  valueOf(type, raw) {
    if (type === 'V') return undefined;
    const kind = kindOf(type);
    if (kind === 'W') return BigInt.asIntN(64, raw);
    const low = Number(raw & 0xffffffffn);
    return kind === 'L' ? this.refValue(low) : low | 0;
  }

  // ---- dynamic memory (src/core-memory.js mode 'dynamic'; gc.h GcGrow)
  /**
   * Moves the end of what the heap's area uses up by `bytes` (rounded up to 64 KiB) and gives the new span to the heap, or keeps it out of the heap as a hole (`hole`: thread
   * records). The pages are already in the memory (never written: zero, and no RAM until now). Returns where the span starts, 0 when the memory is fixed, the area is used up,
   * or the hole table is full (the caller fails by name: OutOfMemoryError, or the thread that cannot start).
   */
  extend(bytes, hole = false) {
    if (!this.grow || !(bytes > 0)) return 0;
    const run = () => {
      const h = this.h, end = this.r32(h + GC.end), to = end + Math.ceil(bytes / 65536) * 65536;
      if (to > this.r32(this.grow + GROW.limit)) return 0;
      const at = this.x.gc_extend(h, to, hole ? 1 : 0) >>> 0; if (!at) return 0;
      this.stats.grows++; this.stats.grownBytes += to - end;
      return at;
    };
    return this.realThreads !== null ? this.realThreads.withWorldStopped(run) : run();
  }
  /** The most `extend` can still add, in bytes (whole 64 KiB under the area's limit). */
  get room() { if (!this.grow) return 0; const end = this.r32(this.h + GC.end), limit = this.r32(this.grow + GROW.limit); return Math.max(0, Math.floor((limit - end) / 65536) * 65536); }
  /** Bytes of collected heap the memory holds now (the holes of a dynamic memory are not heap). */
  get heapBytes() { const h = this.h; return this.r32(h + GC.end) - this.r32(h + GC.base) - (this.grow ? this.r32(this.grow + GROW.holeBytes) : 0); }
  /**
   * After a collection of a dynamic memory. The next collection is due where the default fixed heap would have it: after twice what survived plus ARENA_SLACK. The heap is
   * grown (in steps of ARENA_STEP) to hold that with an eighth to spare, so the two modes collect equally often and the dynamic one is not a small heap collected every few MiB.
   */
  paceArena() {
    if (!this.grow || this.fixedTrigger !== undefined) return;
    const due = 2 * this.r32(this.h + GC.liveBytes) + ARENA_SLACK, want = Math.ceil(due * 8 / 7 / ARENA_STEP) * ARENA_STEP, heap = this.heapBytes;
    if (want > heap) this.extend(Math.min(want - heap, this.room));
    this.paceDynamic();
  }
  /** The trigger of a dynamic heap (see paceArena), never past 7/8 of the heap there is (when the area is used up the heap collects more often, as a full fixed heap does). */
  paceDynamic() { const heap = this.heapBytes, live = this.stats.collections || this.r32(this.h + GC.collections) ? this.r32(this.h + GC.liveBytes) : 0; this.w32(this.h + GC.trigger, Math.min(2 * live + ARENA_SLACK, heap - heap / 8) >>> 0); }
  /**
   * An allocation of `bytes` found no room after a collection: grows a dynamic heap by at least that (one free range that holds it). False when it cannot (fixed memory, no
   * room left in the area): the caller throws OutOfMemoryError.
   */
  makeRoom(bytes) {
    if (!this.grow) return false;
    this.w32(this.grow + GROW.wanted, 0);
    const need = Math.ceil((bytes + 65536) / 65536) * 65536, room = this.room;
    if (need > room || !this.extend(Math.min(Math.max(need, ARENA_STEP), room))) return false;
    if (this.fixedTrigger === undefined) this.paceDynamic();
    return true;
  }
  /** A run stopped twice at the same allocation with a collection in between (core-threads.js): room for what it asked for (gc.c records the size), false when there is none. */
  makeRoomForRun() { if (!this.grow) return false; const wanted = this.r32(this.grow + GROW.wanted); return wanted > 0 && this.makeRoom(wanted); }
  /** Dynamic memory: the record of another Java thread, from a block of GUEST_BLOCK records taken from the area as a hole; 0 when the area has no room for another block. */
  takeGuestRecord() {
    const span = this.layout.GUEST_SPAN;
    if (this.guestNext === this.guestBlockEnd) { const at = this.extend(GUEST_BLOCK * span, true); if (!at) return 0; this.guestNext = at; this.guestBlockEnd = at + GUEST_BLOCK * span; }
    const t = this.guestNext; this.guestNext += span; return t;
  }

  // ---- allocation (host side)
  alloc(bytes) {
    if (this.stressHost) this.collect('host-stress');
    let at = this.x.gc_alloc(this.h, this.t, bytes) >>> 0;
    if (!at) { this.collect('host-allocation'); at = this.x.gc_alloc(this.h, this.t, bytes) >>> 0; }
    if (!at && this.makeRoom(bytes)) at = this.x.gc_alloc(this.h, this.t, bytes) >>> 0;
    if (!at) this.runtime.throwJava('Ljava/lang/OutOfMemoryError;', `Failed to allocate ${bytes} bytes: the core's heap is full after a collection`);
    return at;
  }
  /** APKRuntime.boxPrimitive of a box kind other than Boolean (natives.h BOX_*), through vm_box: the cached box in the cache's range, a new one otherwise. */
  box(kind, value) {
    this.linker.classOf(BOX_CLASSES[kind]);   // its Class record is in the host state once laid out
    let lo, hi = 0;
    if (kind === 5 || kind === 7) { const bits = BigInt.asUintN(64, BigInt(value)); lo = Number(bits & 0xffffffffn); hi = Number(bits >> 32n); } else lo = Number(value) | 0;
    if (this.stressHost) this.collect('host-stress');
    let at = this.x.vm_box(this.t, kind, lo >>> 0, hi >>> 0) >>> 0;
    if (!at) { this.collect('host-allocation'); at = this.x.vm_box(this.t, kind, lo >>> 0, hi >>> 0) >>> 0; }
    if (!at && this.makeRoom(64)) at = this.x.vm_box(this.t, kind, lo >>> 0, hi >>> 0) >>> 0;
    if (!at) this.runtime.throwJava('Ljava/lang/OutOfMemoryError;', `Failed to allocate a ${BOX_CLASSES[kind]}: the core's heap is full after a collection`);
    return this.handles.handleOf(at);
  }
  allocString(length) {
    if (this.stressHost) this.collect('host-stress');
    let at = this.x.vm_string_new(this.t, length) >>> 0;
    if (!at) { this.collect('host-allocation'); at = this.x.vm_string_new(this.t, length) >>> 0; }
    if (!at && this.makeRoom(64 + 2 * length)) at = this.x.vm_string_new(this.t, length) >>> 0;
    return at;
  }
  allocCharArray(length) {
    if (this.stressHost) this.collect('host-stress');
    let at = this.x.vm_char_array(this.t, length) >>> 0;
    if (!at) { this.collect('host-allocation'); at = this.x.vm_char_array(this.t, length) >>> 0; }
    if (!at && this.makeRoom(64 + 2 * length)) at = this.x.vm_char_array(this.t, length) >>> 0;
    return at;
  }
  syncAccessibility(manager, enabled) {
    const base = this.linker?.hostState; if (!base) return;
    if (manager) { const addr = this.refWord(manager); if (addr) this.w32(base + HOST_STATE_ACCESSIBILITY_MGR, addr); }
    this.w32(base + HOST_STATE_ACCESSIBILITY_ENABLED, enabled ? 1 : 0);
  }
  syncClockState() {
    const base = this.linker?.hostState, clock = this.runtime.clock; if (!base || !clock) return;
    const custom = Object.hasOwn(clock, 'now') || Object.hasOwn(clock, 'nanos') || Object.hasOwn(clock, 'wall');
    const fast = custom || clock.base !== undefined ? 0 : (clock.frozenAt === null ? 1 : 2);
    Atomics.store(this.i32, (base + HOST_STATE_CLOCK_FAST) >> 2, 0);
    this.view.setFloat64(base + HOST_STATE_CLOCK_SKEW, clock.skew, true);
    this.view.setFloat64(base + HOST_STATE_CLOCK_ORIGIN, performance.timeOrigin, true);
    if (fast === 2) {
      this.view.setFloat64(base + HOST_STATE_CLOCK_FROZEN_AT, clock.frozenAt, true);
      Atomics.store(this.i32, (base + HOST_STATE_CLOCK_READS) >> 2, clock.reads | 0);
    }
    if (fast) Atomics.store(this.i32, (base + HOST_STATE_CLOCK_FAST) >> 2, fast);
  }
  syncBinderTxState() {
    const base = this.linker?.hostState; if (!base) return;
    const active = this.runtime.platform?.packages?.hasActiveTransactions?.() ? 1 : 0;
    Atomics.store(this.i32, (base + HOST_STATE_BINDER_TX) >> 2, active);
  }
  registerUnsafeField(offset, key) {
    const base = this.linker?.hostState; if (!base) return;
    const slot = (offset - 16) >> 3;
    if (slot < 0 || slot >= 256 || ((offset - 16) & 7) !== 0) return;
    const arrow = key.indexOf('->'); if (arrow < 0) return;
    const ownerType = key.slice(0, arrow), nameType = key.slice(arrow + 2);
    let owner;
    try { owner = this.linker.classes.get(ownerType) ?? (this.runtime.classes.has(ownerType) ? this.linker.classOf(ownerType) : null); } catch { return; }
    const entry = owner?.cls ? owner.fields.get(nameType) : undefined;
    if (entry === undefined || entry.static) return;
    const kind = entry.type === 'I' ? 1 : entry.type === 'J' ? 2 : (entry.type[0] === 'L' || entry.type[0] === '[') ? 3 : 0;
    if (kind === 0) return;
    let table = this.r32(base + HOST_STATE_UNSAFE_FIELDS);
    if (!table) { table = this.linker.alloc(256 * 16); this.w32(base + HOST_STATE_UNSAFE_FIELDS, table); }
    const at = (table + slot * 16) >>> 2;
    this.u32[at] = owner.address >>> 0;
    this.u32[at + 1] = entry.offset >>> 0;
    this.u32[at + 2] = kind;
    this.u32[at + 3] = 0;
    const prev = this.r32(base + HOST_STATE_UNSAFE_FIELD_COUNT);
    if (slot + 1 > prev) Atomics.store(this.i32, (base + HOST_STATE_UNSAFE_FIELD_COUNT) >> 2, slot + 1);
  }

  // ---- the runtime's entry points (see the header)
  redirect() {
    const engine = this, rt = this.runtime, space = this.space, handles = this.handles, linker = this.linker, proto = Object.getPrototypeOf(rt);
    const facade = value => {
      if (value !== null && typeof value === 'object') { const f = space.objectById(value.ref); if (f !== undefined) return f; }
      if (isNull(value)) rt.throwJava('Ljava/lang/NullPointerException;', 'null object reference');
      const id = typeof value === 'object' ? value.ref : value;
      throw new APKError(typeof id === 'number' && id > 0 && id < handles.nextId ? `Use of a collected object: #${id} was freed by the core's collector (a root the collector did not see)` : `Null or invalid object reference: ${JSON.stringify(value)}`, { kind: 'invalid-object-reference', ref: id });
    };
    rt.object = facade; rt.vmObject = facade;
    rt.heap = { get: id => space.objectById(id), has: id => handles.addressById.has(id), get size() { return handles.size; },
      set() { throw new APKError('vmcore: the heap of the WebAssembly core is not written by id'); }, chunks: [], usedChunks: () => [] };
    Object.defineProperty(rt, 'nextId', { get: () => handles.nextId, set: () => { throw new APKError('vmcore: ids are the handle table\'s'); }, enumerable: false, configurable: true });
    rt.maxHeapObjects = rt.maxFieldSlots = rt.maxArrayCells = rt.maxCollectionCells = Number.MAX_SAFE_INTEGER;   // the JavaScript VM's budgets count its own records; the core's limit is its memory in bytes (an allocation that still fails after a collection is the OutOfMemoryError)
    rt.gcOldBound = 0; rt.gcEnabled = false;   // the JavaScript collector (heap-gc.js) has no heap to collect: the core's collector runs (collect below)
    rt.makeObject = type => {
      if (type.charCodeAt(0) === 91) return rt.newArray(type, 0);
      let info = linker.classOf(type);
      if (type === STRING) throw new APKError('vmcore: a java.lang.String record is made from its text (the string boundary), not by makeObject');
      if (info.isInterface) info = linker.interfaceRecordClass(type);   // an annotation instance: a record typed as its interface (linker.js interfaceRecordClass)
      if (!info.vtableBuilt) linker.ensureVtable(info);
      const at = engine.alloc(engine.r32(info.address + CLASS.instanceSize)); engine.w32(at, info.address);
      return handles.handleOf(at);
    };
    rt.newArray = (type, length, cells = null) => {
      length = Number(length) | 0;
      if (length < 0) rt.throwJava('Ljava/lang/NegativeArraySizeException;', `negative array length ${length}`);
      if (!type.startsWith('[')) throw new APKError('Invalid/excessive array allocation');
      if (length > 16777216) rt.outOfMemory(`Array of ${length} elements exceeds the array size limit`);
      const info = linker.classOf(type), width = (engine.r32(info.address + CLASS.flags) >>> 8) & 255;
      const at = engine.alloc(16 + length * width); engine.w32(at, info.address); engine.w32(at + 8, length);
      const handle = handles.handleOf(at);
      if (cells !== null) space.objectAt(at).elements = cells;   // copied: the record's elements are its memory
      return handle;
    };
    // java.lang.Class objects are the core's (classes.h: one per class, const-class and Object.getClass give it), so a host's classObject(type) answers the same record; its facade
    // carries `classType` (what the JavaScript VM's Class objects carry), set from the record's Class word when the facade is made (LazyLayouts).
    rt.classObject = type => {
      const info = linker.classOf(type), slot = linker.classObjectTable + 4 * info.id;
      let at = engine.r32(slot);
      if (!at) {
        if (engine.stressHost) engine.collect('host-stress');
        at = engine.x.vm_class_object(engine.t, info.address) >>> 0;
        if (!at) { engine.collect('host-allocation'); at = engine.x.vm_class_object(engine.t, info.address) >>> 0; }
        if (!at && engine.makeRoom(4096)) at = engine.x.vm_class_object(engine.t, info.address) >>> 0;
        if (!at) rt.throwJava('Ljava/lang/OutOfMemoryError;', `Failed to allocate the Class object of ${type}: the core's heap is full after a collection`);
      }
      return handles.handleOf(at);
    };
    const tb = rt.tb;
    // Boxes are records with a payload (natives.h): boxPrimitive goes through the core's own (vm_box), with the cache the box natives use. Boolean keeps the JavaScript VM's
    // path (its two constants are host-modelled statics).
    const boxPrimitive = proto.boxPrimitive;
    const booleans = linker.hostStateBooleans >>> 2;   // HostState.booleanBox: the records of Boolean.FALSE and Boolean.TRUE once boxPrimitive answered them (Boolean.valueOf(boolean) in C)
    rt.boxPrimitive = (type, value) => {
      const kind = type.length === 1 ? BOX_LETTERS.indexOf(type) : -1;
      if (kind > 0) return engine.box(kind, value);
      const boxed = boxPrimitive.call(rt, type, value);
      if (kind === 0 && boxed !== null && typeof boxed === 'object') { const at = booleans + (value ? 1 : 0); if (engine.u32[at] === 0) engine.u32[at] = engine.refWord(boxed); }
      return boxed;
    };
    // The thread identity of natives.h HostState (Thread.currentThread / getId in C): cleared whenever the runtime's running thread, or the thread a host executor runs a task
    // for, changes; filled by the bridges' own answers (noteIdentity).
    const identity = linker.hostState + HOST_STATE_THREAD.valid;
    rt.onThreadIdentity = (clearRecord = false) => {
      engine.u32[identity >>> 2] = 0;
      if (clearRecord) {
        const cur = rt.thread?.core?.t ?? engine.mainRecord;
        if (cur) { Atomics.store(engine.i32, (cur + THREAD.javaThread) >> 2, 0); Atomics.store(engine.i32, (cur + THREAD.javaThreadIdValid) >> 2, 0); }
      }
    };
    rt.onThreadIdentity(false);
    if (rt.clock) {
      const readsIdx = (this.linker.hostState + HOST_STATE_CLOCK_READS) >> 2;
      rt.clock.onChange = () => engine.syncClockState();
      rt.clock.onRead = () => (rt.clock.reads = (Atomics.add(engine.i32, readsIdx, 1) + 1) >>> 0);
      rt.clock.onPeek = () => (rt.clock.reads = Atomics.load(engine.i32, readsIdx) >>> 0);
    }
    engine.syncClockState();
    if (rt.platform?.packages) rt.platform.packages.onIdentityStateChange = () => engine.syncBinderTxState();
    engine.syncBinderTxState();
    // the time breakdown's buckets: Java run from host code is a core run (timedExports), class initialization its own
    // (an initialized class returns before the clock is read, as APKRuntime.initialize does)
    rt.initialize = type => { if (engine.initialized(type)) return; const previous = tb.enter(BUCKET.INIT); try { return engine.initialize(type); } finally { tb.leave(previous); } };
    rt.initPendingElsewhere = type => engine.initPendingElsewhere(type);
    rt.execute = (method, code, args) => engine.execute(method, args);   // the core's run owns the clock (timedExports)
    rt.readStatic = reference => engine.readStatic(reference, proto.readStatic);
    rt.writeStatic = (reference, value) => engine.writeStatic(reference, value, proto.writeStatic);
    rt.captureStack = () => engine.captureStack();
    // A bridge host code reaches through APKRuntime.dispatch (its resolution in hand) keeps the time accounting of the core's own bridged calls (bridgeBody: every call counted,
    // one in TIME_SAMPLE timed, every call of a bridge that runs Java timed) instead of two clock reads per call.
    const bridge = proto.bridge;
    rt.bridge = function (method, words, mode, knownKey, resolution) {
      return resolution !== undefined && knownKey != null && resolution.key === knownKey && resolution.selected === method ? engine.bridgeBody(this, resolution, words, mode) : bridge.call(this, method, words, mode, knownKey, resolution);
    };
    // Object.clone (the JavaScript VM's bridge copies the record object; here the record is memory): a copy of the record's memory and of its companion
    const bridgeCore = proto.bridgeCore;
    rt.bridgeCore = function (method, words, mode, knownKey, resolution) {
      if (method.name === 'clone' && method.owner === 'Ljava/lang/Object;' && words.length === 1 && mode !== 'static') return engine.cloneObject(words[0]);
      return bridgeCore.call(this, method, words, mode, knownKey, resolution);
    };
  }
  /**
   * Object.clone of a record (APKRuntime's bridge): an array gets a new array with the same elements; a Cloneable object a new record of its class with every field of its memory
   * copied (the header's lock word is the new record's own) and its companion -- the properties hosts hang on it, its out-of-layout fields, its `children` -- copied as the
   * JavaScript VM's Object.assign copies them. Not Cloneable: CloneNotSupportedException.
   */
  cloneObject(value) {
    const rt = this.runtime, original = rt.object(value), from = original.address, u8 = new Uint8Array(this.memory.buffer);
    let copy;
    if (original instanceof ArrayFacade) {
      const n = original.length, width = (this.r32(this.r32(from) + CLASS.flags) >>> 8) & 255;
      copy = rt.newArray(original.type, n); const to = this.handles.addressById.get(copy.ref);
      u8.copyWithin(to + 16, from + 16, from + 16 + n * width); this.dirty(to, 16 + n * width);
      return copy;
    }
    if (!rt.isSubtype(original.type, 'Ljava/lang/Cloneable;')) rt.throwJava('Ljava/lang/CloneNotSupportedException;', original.type);
    copy = rt.makeObject(original.type);
    const to = this.handles.addressById.get(copy.ref), size = this.r32(this.r32(from) + CLASS.instanceSize);
    u8.copyWithin(to + 8, from + 8, from + size); this.dirty(to, size);
    const target = rt.object(copy);
    for (const key of Object.keys(original)) if (key !== 'id' && key !== 'type') target[key] = original[key];
    if (original.fieldExtra) target.fieldExtra = new Map(original.fieldExtra);
    if (Object.hasOwn(original, 'children')) target.children = [...original.children];
    return copy;
  }
  /** The card-table bytes of [address, address + bytes) (gc.h: what a reference store into a record marks). */
  dirty(address, bytes) {
    const base = this.r32(this.h + GC.base), span = this.r32(this.h + GC.end) - base;
    const off = (address - base) >>> 0;
    if (off >= span) return;
    const cards = this.r32(this.h + 432), u8 = this.space.fresh().u8;
    const endOff = Math.min(span - 1, off + bytes - 1);
    for (let c = off >>> 9, last = endOff >>> 9; c <= last; c++) u8[cards + c] = 1;
  }

  /** The laid-out method of a DEX method object (a definition's `method`, or a method reference), or null. */
  methodInfo(method) {
    let mi = this.methodInfos.get(method);
    if (mi === undefined) {
      const info = this.linker.classOf(method.owner);
      mi = this.linker.getDeclaredMethod(info, method.name + method.signature, method.name) ?? null;
      this.methodInfos.set(method, mi);
    }
    return mi;
  }

  /** Nothing to initialize: a class without DEX code, or one already initialized. */
  initialized(type) { return !this.runtime.classes.has(type) || this.r32(this.linker.classOf(type).address + CLASS.initState) === INITIALIZED; }
  /** True while another thread than the current one runs the <clinit> of `type` (the core's CLASS_INITIALIZING with an initThread of its own). */
  initPendingElsewhere(type) {
    const info = this.runtime.classes.has(type) ? this.linker.classes.get(type) : undefined, own = this.runtime.thread?.core?.t;
    if (!info?.address || own === undefined) return false;
    return this.r32(info.address + CLASS.initState) === CLASS_INITIALIZING && this.r32(info.address + CLASS.initThread) !== own;
  }
  /** APKRuntime.initialize in the core: a class with DEX code is initialized by a nested run whose entry is a static `return-void` of its own (the <clinit> chain runs above it). */
  initialize(type) {
    if (!this.runtime.classes.has(type)) return;
    const info = this.linker.classOf(type);
    if (this.r32(info.address + CLASS.initState) === INITIALIZED) return;
    if (info.hasClinitInOrder === false && this.r32(info.address + CLASS.initList) === 0) {
      if (this.linker.unsharedMemory) this.u32[(info.address + CLASS.initState) >>> 2] = INITIALIZED;
      else Atomics.store(this.u32, (info.address + CLASS.initState) >>> 2, INITIALIZED);
      return;
    }
    // Another thread runs its <clinit> (Method.invoke of a static method, a host read of a static): this thread waits for it on the JavaScript stack of the host call, as a
    // thread at an invoke-static waits in the core (INIT_BLOCKED); the nested run below would stop with the thread blocked instead. A failed initializer is the nested run's
    // NoClassDefFoundError, as before.
    if (this.initPendingElsewhere(type) && this.runtime.scheduler?.resolveNested) this.runtime.scheduler.resolveNested(Object.assign(new Blocked({ ready: () => !this.initPendingElsewhere(type), reason: `class initialization of ${type}` }), { holder: () => this.threads.initializer(info.address) }));
    if (this.r32(info.address + CLASS.initState) === INITIALIZED) return;
    if (info.hasClinitInOrder === false && this.r32(info.address + CLASS.initList) === 0) {
      if (this.linker.unsharedMemory) this.u32[(info.address + CLASS.initState) >>> 2] = INITIALIZED;
      else Atomics.store(this.u32, (info.address + CLASS.initState) >>> 2, INITIALIZED);
      return;
    }
    this.initMethod ??= this.linker.rawMethod(Uint16Array.of(0x000e), { registers: 0 });
    this.runNested(this.initMethod, [], 'V', info.address, 1);
  }

  /** APKRuntime.execute in the core: `args` are the JavaScript VM's argument words (WIDE_HIGH after each long/double). */
  execute(method, args) {
    const mi = this.bodyInfo(method);
    if (!mi) throw new APKError(`vmcore: ${method.owner}->${method.name}${method.signature} is not a method the core's linker knows`);
    const rt = this.runtime;
    // Fast inline leaf execution for already-linked Method.fast getters/constants/voids (mirrors vmcore/interp.c start()): skips wordsIntoU32, runNested, runOn, and the Wasm boundary crossing while keeping Thread.steps exact.
    if (this.suspendToken === null && this.stretches === null && this.contextThread === null && rt.debugger === null && !rt.profile?.active && (mi.flags & 1) === 0) {
      const owner = rt.thread;
      if (owner !== null && owner.blocked === null && !owner.coreWait && owner.core !== undefined && owner.core.t === this.t) {
        const u32 = this.u32, mBase = mi.address >>> 2;
        if (u32[mBase + (METHOD.kind >> 2)] === 0) {
          const fast = u32[mBase + (METHOD.fast >> 2)];
          if (fast !== 0) {
            const t = this.t, stepIdx = (t + THREAD.steps) >>> 2, maxIdx = (t + THREAD.maxSteps) >>> 2;
            const maxLo = u32[maxIdx], maxHi = u32[maxIdx + 1], curLo = u32[stepIdx], curHi = u32[stepIdx + 1];
            const underBudget = maxHi > curHi || (maxHi === curHi && curLo + 2 <= maxLo);
            if (underBudget) {
              const fk = fast & 31;
              let done = false, nsteps = 0, out = undefined;
              const resType = method.result ?? method.signature.slice(method.signature.indexOf(')') + 1);
              const rc = resType.charCodeAt(0);
              const isRef = rc === 76 || rc === 91;
              if (fk === 1) { done = true; nsteps = 1; }
              else if (fk === 4) { const v = fast >> 16; out = isRef ? (v === 0 ? null : this.refValue(v >>> 0)) : v; done = true; nsteps = 2; }
              else if (fk === 16) { out = ((fast >>> 16) << 16) | 0; done = true; nsteps = 2; }
              else if (fk >= 5 && fk <= 10 && fk !== 6 && ((fast >>> 8) & 15) === 0) {
                const recv = args[0];
                if (recv !== null && recv !== undefined && recv !== 0 && (typeof recv === 'object' || typeof recv === 'string')) {
                  const objAddr = this.refWord(recv);
                  const off = u32[(mi.poolAddress + 16 * (fast >>> 16)) >>> 2];
                  if (objAddr !== 0 && off !== 0 && off < 0x7fff0000) {
                    const at = objAddr + off;
                    if (fk === 5) { const raw = u32[at >>> 2]; out = isRef ? (raw === 0 ? null : this.refValue(raw)) : (raw | 0); }
                    else if (fk === 7) out = (u32[at >>> 2] >>> ((at & 3) << 3)) & 1;
                    else if (fk === 8) out = ((u32[at >>> 2] >>> ((at & 3) << 3)) << 24) >> 24;
                    else if (fk === 9) out = (u32[at >>> 2] >>> ((at & 2) << 3)) & 0xffff;
                    else out = ((u32[at >>> 2] >>> ((at & 2) << 3)) << 16) >> 16;
                    done = true; nsteps = 2;
                  }
                }
              } else if (fk === 14) {
                const slotBase = (mi.poolAddress + 16 * (fast >>> 16)) >>> 2;
                const slot = u32[slotBase];
                if (slot !== 0 && u32[slotBase + 1] === 0) {
                  const raw = u32[slot >>> 2];
                  out = isRef ? (raw === 0 ? null : this.refValue(raw)) : (raw | 0);
                  done = true; nsteps = 2;
                }
              }
              if (done) {
                const nextLo = (curLo + nsteps) >>> 0;
                u32[stepIdx] = nextLo;
                if (nextLo < curLo) u32[stepIdx + 1] = (curHi + 1) >>> 0;
                this.stats.nested++;
                if (rt.nestedRuns === 0 && owner === rt.scheduler.main) rt.platform?.looperHost?.hostEventRan(rt);
                return out;
              }
            }
          }
        }
      }
    }
    const token = this.suspendToken !== null && this.suspendToken.key === method.key ? this.suspendToken : null;   // the call a suspendable host call named (suspendable)
    const pool = this._u32Pool ??= [];
    const buf = pool.length ? pool.pop() : new Uint32Array(32);
    const argc = this.wordsIntoU32(args, buf);
    const words = argc >= 0 ? buf : this.wordsOf(args), n = argc >= 0 ? argc : words.length;
    try {
      return this.runNested(mi.id, words, method.result ?? method.signature.slice(method.signature.indexOf(')') + 1), 0, 0, token, n);
    } finally {
      if (pool.length < 32) pool.push(buf);
    }
  }
  /** Writes the argument words of `args` into a preallocated Uint32Array `out`, returning word count (or -1 if overflow). */
  wordsIntoU32(args, out) {
    const wideHigh = this.WIDE_HIGH, n = args.length, cap = out.length;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const value = args[i];
      if (value === wideHigh) continue;
      if (typeof value === 'bigint') {
        if (k + 2 > cap) return -1;
        const bits = BigInt.asUintN(64, value);
        out[k++] = Number(bits & 0xffffffffn);
        out[k++] = Number(bits >> 32n);
      } else {
        if (k >= cap) return -1;
        if (value === null || value === undefined) out[k++] = 0;
        else if (typeof value === 'object' || typeof value === 'string') out[k++] = this.refWord(value);
        else out[k++] = value === true ? 1 : value === false ? 0 : Number(value) >>> 0;
      }
    }
    return k;
  }
  /** Appends the argument words of `args` into `words` without allocating a temporary array. */
  wordsInto(args, words) {
    const wideHigh = this.WIDE_HIGH, n = args.length;
    for (let i = 0; i < n; i++) {
      const value = args[i];
      if (value === wideHigh) continue;
      if (typeof value === 'bigint') { const bits = BigInt.asUintN(64, value); words.push(Number(bits & 0xffffffffn), Number(bits >> 32n)); }
      else if (value === null || value === undefined) words.push(0);
      else if (typeof value === 'object' || typeof value === 'string') words.push(this.refWord(value));
      else words.push(value === true ? 1 : value === false ? 0 : Number(value) >>> 0);
    }
    return words;
  }
  /** The argument words of the JavaScript VM's argument registers (WIDE_HIGH after each long/double). */
  wordsOf(args) { return this.wordsInto(args, []); }

  /**
   * Runs method `id` (VM.methods) with argument words `words` in a nested run (or a first run, when no frame is live), collecting and resuming while it stops with OUT_OF_MEMORY,
   * and gives the JavaScript VM's value of `result`. A Java exception that leaves it is thrown as a JavaException; any other stop as a CoreStop (or the host's own error).
   */
  runNested(id, words, result, initClass = 0, uncount = 0, token = null, argc = words.length) {
    // the JavaScript VM's runNested (interpreter.js): the main thread runs host events; the process's main Looper exists before the first Java code; the running thread's own
    // wait, if it is parked below this run (main-Looper messages served while it waits), is kept aside, and the run gets a record of its own meanwhile (CoreThreads.borrow)
    const rt = this.runtime, sched = rt.scheduler;
    // (a Core Worker's host call served here, RealThreadPool.withThreadContext, runs as that thread: a <clinit> it runs is its own, so its recursive initialization returns at once)
    if (rt.nestedRuns === 0) { if (this.contextThread === null || rt.thread !== this.contextThread) rt.thread = sched.mainThread(); rt.platform?.looperHost?.autoStart(rt); }
    if (rt.nestedRuns >= rt.maxNestedRuns) rt.throwJava('Ljava/lang/StackOverflowError;', 'native re-entry depth exceeded');
    const owner = rt.thread ?? sched.mainThread();
    const parked = owner.blocked !== null || owner.coreWait ? { blocked: owner.blocked, state: owner.state, timedOut: owner.timedOut, coreWait: owner.coreWait } : null;
    // the run of the method a suspendable host call named, at the top of a main-thread event (suspendable): it may suspend while it waits (MAIN_SUSPEND)
    const suspendable = token !== null && token.run === null && rt.nestedRuns === 0 && initClass === 0 && parked === null && owner === sched.main && this.suspended === null;
    const giveBack = parked !== null ? this.threads.borrow(owner) : null;
    if (parked !== null) { owner.blocked = null; owner.state = 'runnable'; owner.coreWait = null; }
    if (++rt.nestedRuns === 1) sched.beginEvent(rt);
    owner.nestedDepth++;
    // the host call this run is nested in (a deadlock between nested runs names both: Scheduler.checkNestedDeadlock); a <clinit> run says which class it initializes
    // (the class's name is looked up only when a deadlock report reads the site: CoreThreads.className walks every class of the linker)
    const sites = owner.nestedSites ??= [], host = rt.lastHostCall;
    sites.push(initClass !== 0 ? { toString: () => `class initialization (${this.threads.className(initClass)}) in ${host ?? 'host code'}` } : host ?? null);
    const cut = rt.coreCut; rt.coreCut = false;   // a nested run has an owner: it never yields to the slice deadline (CoreThreads.mustYield), so its quantum is not cut for it either
    let suspended = false, failure = null;
    try { return suspendable ? this.runSuspendable(owner, id, words, result, uncount, token, argc) : this.runOn(owner, id, words, result, initClass, uncount, parked, argc); }
    catch (error) { if (error === MAIN_SUSPEND && suspendable && this.suspended === token.run) suspended = true; else if (error !== MAIN_SUSPEND) failure = error; throw error; }
    finally {
      rt.coreCut = cut; owner.nestedDepth--; sites.pop(); rt.nestedRuns--; rt.thread = owner;
      if (giveBack !== null) giveBack();
      if (parked !== null) { owner.blocked = parked.blocked; owner.state = parked.state; owner.timedOut = parked.timedOut; owner.coreWait = parked.coreWait; }
      else if (failure !== null) sched.dropAbandonedWait(owner, failure);   // a wait this run's frames were in, left by an error that ended the run: it ends with them (a suspended run keeps its own)
      if (!suspended && rt.nestedRuns === 0 && owner === sched.main) rt.platform?.looperHost?.hostEventRan(rt);
    }
  }
  /**
   * runOn for the suspendable run of a main-thread event: the same run, with what its end needs kept in an object (the record's state to put back, the result type), since
   * the JavaScript frames that started it are gone when it ends after a suspension (resumeSuspended).
   */
  runSuspendable(owner, id, words, result, uncount, token, argc = words.length) {
    const x = this.x, t = this.t, u32 = this.u32, n = argc, at = t >> 2;
    if (n > 440) throw new APKError(`vmcore: ${n} argument words`);
    const saved = [THREAD.frame, THREAD.pc, THREAD.depth, THREAD.stackTop, THREAD.throwing, THREAD.status, THREAD.detail, THREAD.result, THREAD.result + 4].map(offset => u32[at + (offset >> 2)]);
    for (let i = 0, args = at + (THREAD.args >> 2); i < n; i++) u32[args + i] = words[i] >>> 0;
    this.stats.nested++;
    const steps = owner.core.steps, base = steps.length; steps.push(OWN_STEP);
    const run = { owner, t, base, result, uncount, token, saved, since: 0, suspensions: 0, waitedMs: 0 }, outer = this.suspendableRun;
    token.run = run; this.suspendableRun = run;
    let status;
    try { status = this.threads.finish(owner, this.threads.runEntry(owner, id, words, 0, saved[3], saved[2], false, n)); }   // saved: [frame, pc, depth, stackTop, ...]
    catch (error) { if (error !== MAIN_SUSPEND || this.suspended !== run) this.restoreRecord(run); throw error; }   // suspended: the frames and the base step stay for resumeSuspended
    finally { this.suspendableRun = outer; }
    return this.endRun(run, status);
  }
  /** The record's state when the suspendable `run` started, put back once it is over (its outcome read first: endRun); its host steps above its base are dropped. */
  restoreRecord(run) {
    run.owner.core.steps.length = run.base;
    const w = this.u32, at = run.t >> 2, saved = run.saved;
    [THREAD.frame, THREAD.pc, THREAD.depth, THREAD.stackTop, THREAD.throwing, THREAD.status, THREAD.detail, THREAD.result, THREAD.result + 4].forEach((offset, i) => { w[at + (offset >> 2)] = saved[i]; });
  }
  /** The outcome of the suspendable `run` that ended with `status`, as runOn gives it (a value, a JavaException, the stop error); the record's state is put back. */
  endRun(run, status) {
    const t = run.t, detail = this.r32(t + THREAD.detail);
    let value, thrown = 0;
    if (status === Status.OK) value = run.result === 'V' ? undefined : this.valueAt(run.result, t + THREAD.result);
    else if (status === Status.UNCAUGHT) thrown = this.r32(t + THREAD.result);
    this.restoreRecord(run);
    if (status === Status.OK) { if (run.uncount) this.view.setBigUint64(t + THREAD.steps, BigInt(this.steps - run.uncount), true); return value; }
    if (status === Status.UNCAUGHT) throw new JavaException(this.refValue(thrown), this.messageOf(thrown));
    throw this.stopError(status, detail);
  }

  // ---- the main thread's event that waits for the browser's event loop (docs/THREADS.md section 3)
  // A main-thread event runs on the JavaScript stack of the event pump, which cannot return to the browser's event loop while the event waits: a main thread parked there for
  // what only that loop brings (a network exchange in flight, an asynchronous host job such as a certificate the lab signs with WebCrypto) ended the app with
  // network-would-block, where a device's main thread just blocks until the answer comes. The pump's own call into Java at the top of an event (looper-host.js loopOnce: a
  // Handler message, a coroutine continuation on Dispatchers.Main) says it may suspend (suspendable): when the main thread waits for that in such a run, the run is suspended
  // instead -- its frames and host steps stay in the main thread's record, parked like any other thread's, and the JavaScript frames down to the pump unwind. The pump then
  // serves what may run while the main thread is blocked (the lab's host tasks, the other threads), returns to the browser's event loop, and resumes the run once its wait is
  // over (resumeSuspended); the host call's continuation (`then`) gets the run's outcome. A run nested in host code (a host native that called Java and needs its value before it
  // returns) cannot suspend: its wait still ends with network-would-block.
  /**
   * Calls fn(), host code at the top of a main-thread event whose run of method `key` (the call fn makes, and only its value is fn's) may suspend. Returns
   * { suspended: false, value } when it ended, or { suspended: true }; then `then(outcome)` ({ value } or { error }) is called when the run ends (from resumeSuspended, which
   * returns what it returns).
   */
  suspendable(key, fn, then) {
    const token = { key, then, run: null }, outer = this.suspendToken; this.suspendToken = token;
    try { return { suspended: false, value: fn() }; }
    catch (error) { if (error === MAIN_SUSPEND && token.run !== null && this.suspended === token.run) return { suspended: true }; throw error; }
    finally { this.suspendToken = outer; }
  }
  /** May `owner`, in CoreThreads.waitFor, suspend its run: the main thread in the suspendable run itself (no other run nested on the JavaScript stack, no nested host wait). */
  maySuspend(owner) {
    const run = this.suspendableRun, rt = this.runtime, sched = rt.scheduler;
    return run !== null && run.owner === owner && owner === sched.main && this.suspended === null && rt.nestedRuns === 1 && owner.nestedDepth === 1 && sched.waitingNested.size === 0 && owner.core.steps[run.base] === OWN_STEP;
  }
  /** CoreThreads.waitFor suspends the run (it throws MAIN_SUSPEND next): recorded in the trace, never silent. */
  // `waitedMs`: the wait is suspended because it lasted that long nested in the pump (CoreThreads.waitFor LONG_WAIT_MS), not because only the event loop can end it
  noteSuspend(owner, error, waitedMs = null, because = null) {
    const run = this.suspendableRun, rt = this.runtime, sched = rt.scheduler, blocked = owner.blocked;
    this.suspended = run; sched.suspendedMain = run; run.since = performance.now(); run.suspensions++; this.stats.suspensions = (this.stats.suspensions ?? 0) + 1;
    if (waitedMs !== null) this.stats.longWaitSuspensions = (this.stats.longWaitSuspensions ?? 0) + 1;
    const what = blocked?.blocker ? `, ${String(rt.typeOf(blocked.blocker)).replace(/^L|;$/g, '').replaceAll('/', '.')}` : '';
    const why = because !== null ? because : waitedMs !== null ? `it has waited ${waitedMs} ms of host time (${blocked?.reason ?? 'unknown'}${what}) while the lab ran other threads and host tasks on top of it`
      : `it waits (${blocked?.reason ?? 'unknown'}${what}) and only the browser's event loop can end that wait (${rt.network?.pending ?? 0} network exchange(s) or host job(s) in flight)`;
    rt.record(`SCHEDULER main thread suspended in its event: ${why}; its frames stay parked, the event pump returns and resumes the event when the wait ends, as a blocked main thread on a device`);
  }
  /** The main thread's event is suspended (its record parked in its wait). */
  get mainSuspended() { return this.suspended !== null; }
  /** The suspended event's wait is over (the scheduler's wake() made the main thread runnable): the pump resumes it now. */
  suspendedReady() { const run = this.suspended; if (run === null) return false; this.runtime.scheduler.wake(); return run.owner.state === 'runnable'; }
  /**
   * Resumes the suspended event (the pump calls it once suspendedReady): the run goes on from its wait on a fresh JavaScript stack until it ends, then the continuation of the host
   * call that started it gets its outcome, and what the continuation returns (or throws) is this call's. If it waits for the event loop again it is suspended again (undefined).
   */
  resumeSuspended() {
    const run = this.suspended; if (run === null) return undefined;
    const rt = this.runtime, sched = rt.scheduler, owner = run.owner, threads = this.threads;
    if (owner.state !== 'runnable') return undefined;
    const waited = performance.now() - run.since; run.waitedMs += waited;
    this.suspended = null; sched.suspendedMain = null;
    rt.thread = owner;
    if (++rt.nestedRuns === 1) sched.beginEvent(rt);
    owner.nestedDepth++;
    const cut = rt.coreCut, outer = this.suspendableRun; rt.coreCut = false; this.suspendableRun = run;
    if (threads.last !== owner) { sched.switching(rt, threads.last, owner); threads.last = owner; }
    rt.record(`SCHEDULER main thread resumes its suspended event after ${Math.round(waited)} ms`);
    let outcome;
    try {
      const status = threads.finish(owner, threads.resume(owner));
      try { outcome = { value: this.endRun(run, status) }; } catch (error) { outcome = { error }; }
    } catch (error) {
      if (error === MAIN_SUSPEND && this.suspended === run) return undefined;   // it waits for the event loop again: still suspended, its continuation still pending
      this.restoreRecord(run); outcome = { error };
      sched.dropAbandonedWait(owner, error);   // the run's frames are gone: so is a wait the error left it in (Scheduler.dropAbandonedWait)
    } finally {
      this.suspendableRun = outer; rt.coreCut = cut; owner.nestedDepth--; rt.nestedRuns--; rt.thread = owner;
      if (this.suspended !== run && rt.nestedRuns === 0) rt.platform?.looperHost?.hostEventRan(rt);
    }
    return run.token.then(outcome);
  }
  runOn(owner, id, words, result, initClass, uncount, parked, argc = words.length) {
    // a few thousand nested runs a frame on a large Compose screen: the thread's state is kept in locals (no record, no BigInt) and the base step is shared when nothing is parked
    const t = this.t, u32 = this.u32, n = argc;
    if (n > 440) throw new APKError(`vmcore: ${n} argument words`);
    const at = t >> 2;
    const sFrame = u32[at + (THREAD.frame >> 2)], sPc = u32[at + (THREAD.pc >> 2)], sDepth = u32[at + (THREAD.depth >> 2)], sStackTop = u32[at + (THREAD.stackTop >> 2)];
    const sThrowing = u32[at + (THREAD.throwing >> 2)], sStatus = u32[at + (THREAD.status >> 2)], sDetail = u32[at + (THREAD.detail >> 2)];
    const sResultLo = u32[at + (THREAD.result >> 2)], sResultHi = u32[at + (THREAD.result >> 2) + 1];
    this.stats.nested++;
    let status, detail, value, thrown = 0;
    const steps = owner.core.steps, base = steps.length; steps.push(parked === null ? OWN_STEP : { kind: 'own', parked });   // the base of this run among the thread's host steps (CoreThreads.pump)
    const outer = this.runtime.debugger !== null ? (owner.debugOuter ??= []) : null; if (outer !== null) outer.push(sFrame, sPc, sDepth);   // the frames this run is nested above (src/debugger.js shows them)
    try {
      status = this.threads.finish(owner, this.threads.runEntry(owner, id, words, initClass, sStackTop, sDepth, false, n));   // collections, waits and other threads until the run is over
      detail = this.r32(t + THREAD.detail);
      if (status === Status.OK) value = result === 'V' ? undefined : this.valueAt(result, t + THREAD.result);
      else if (status === Status.UNCAUGHT) thrown = this.r32(t + THREAD.result);
    } finally {
      steps.length = base; if (outer !== null) outer.length = Math.max(0, outer.length - 3);
      const w = this.u32;
      w[at + (THREAD.frame >> 2)] = sFrame; w[at + (THREAD.pc >> 2)] = sPc; w[at + (THREAD.depth >> 2)] = sDepth; w[at + (THREAD.stackTop >> 2)] = sStackTop;
      w[at + (THREAD.throwing >> 2)] = sThrowing; w[at + (THREAD.status >> 2)] = sStatus; w[at + (THREAD.detail >> 2)] = sDetail;
      w[at + (THREAD.result >> 2)] = sResultLo; w[at + (THREAD.result >> 2) + 1] = sResultHi;
    }
    if (status === Status.OK) { if (uncount) this.view.setBigUint64(t + THREAD.steps, BigInt(this.steps - uncount), true); return value; }
    if (status === Status.UNCAUGHT) {
      const address = thrown, handle = this.refValue(address);
      throw new JavaException(handle, this.messageOf(address));
    }
    throw this.stopError(status, detail);
  }

  /** The error a run that stopped with `status` throws to whoever started it: the host's own error for HOST_FAILED, a CoreStop otherwise. */
  stopError(status, detail) {
    const error = this.stopErrorOf(status, detail);
    // class initializers this stop abandoned (EVENT_ERRONEOUS, ERRONEOUS_STOPPED): the stop is why they failed
    for (const entry of this.runtime.classInitFailures?.values() ?? []) if (entry.labPending) { entry.labPending = false; entry.lab = String(error?.message ?? error); }
    return error;
  }
  stopErrorOf(status, detail) {
    const key = status === Status.UNSUPPORTED ? `opcode 0x${detail.toString(16)}` : status === Status.UNRESOLVED ? `constant ${detail}` : this.linker.methodList[detail]?.key ?? String(detail);
    if (status === Status.HOST_FAILED && this.lastError) { const error = this.lastError; this.lastError = null; return error; }
    if (status === Status.HOST_STOPPED) return new CoreStop(status, detail, `vmcore: a host step the core does not take yet, at ${key}: ${this.stopReason ?? '?'}`);
    return new CoreStop(status, detail, `vmcore: the run stopped with ${STATUS_NAMES[status] ?? status} (${key})${this.linker.error ? `: ${this.linker.error}` : ''}; last calls: ${this.lastCalls(8).join(' <- ')}`);
  }
  /** The last `n` methods the thread called (its trace ring, Thread.ring), newest first. */
  lastCalls(n) {
    const t = this.t, index = this.r32(t + THREAD.ringIndex), out = [];
    for (let i = 1; i <= n && i <= index; i++) out.push(this.linker.methodList[this.r32(t + 80 + 4 * ((index - i) & 511))]?.key ?? '?');
    return out;
  }

  // ---- env.bridge (vmcore/host.h)
  /** The call site: the caller's resolved constant names the DEX method reference the JavaScript interpreter's site.target is. */
  siteOf(caller, constant, op) {
    let table = this.sites.get(caller), site = table !== undefined ? table[constant] : undefined;
    if (site === undefined) {
      if (caller !== 0 && caller === this.linker.sbAppendObjHelper) {
        const reference = constant === 0
          ? { owner: 'Ljava/lang/Object;', name: 'toString', parameters: [], result: STRING, signature: `()${STRING}`, key: `Ljava/lang/Object;->toString()${STRING}` }
          : { owner: 'Ljava/lang/StringBuilder;', name: 'append', parameters: [STRING], result: 'Ljava/lang/StringBuilder;', signature: `(${STRING})Ljava/lang/StringBuilder;`, key: `Ljava/lang/StringBuilder;->append(${STRING})Ljava/lang/StringBuilder;` };
        site = { reference, mode: 'virtual', callerOwner: 'Ljava/lang/StringBuilder;', kinds: reference.parameters.map(kindOf), result: reference.result, resultKind: kindOf(reference.result), isStatic: false, key: reference.key,
          bridge: null, bridgeEpoch: -1, bridgeType: null, bridgePoly: null, native: null, nativeEpoch: -1, nativeType: null, stringInit: false, plumbing: false, identity: false };
        if (table === undefined) this.sites.set(caller, table = []);
        table[constant] = site;
        return site;
      }
      const mi = this.linker.methodsAt.get(caller), entry = mi?.pool?.[constant];
      if (entry === undefined) throw new APKError(`vmcore: no call site at method ${mi?.key ?? caller} constant ${constant}`);
      const isNum = typeof entry === 'number';
      const dex = mi.dex ?? mi.def.method.dex, declared = dex.method(isNum ? Math.trunc(entry / 16) : entry.index), mode = MODE(op);
      // invoke-polymorphic: the call site's proto is the signature of the call (the JavaScript interpreter's site.target, src/interpreter.js)
      const proto = isNum || entry.proto === undefined ? null : dex.proto(entry.proto);
      const reference = proto === null ? declared : { owner: declared.owner, name: declared.name, parameters: proto.parameters, result: proto.result, signature: proto.signature, key: `${declared.owner}->${declared.name}${proto.signature}`, declared };
      const kinds = reference.parameters.map(kindOf), isStatic = mode === 'static', klen = kinds.length;
      let fastDecode = 0;
      if (klen === 0) fastDecode = isStatic ? 1 : 2;
      else if (klen === 1) {
        const k0 = kinds[0];
        if (!isStatic) fastDecode = k0 === 'L' ? 3 : k0 === 'W' ? 5 : 4;
        else fastDecode = k0 === 'L' ? 8 : k0 === 'W' ? 0 : 9;
      } else if (klen === 2) {
        const k0 = kinds[0], k1 = kinds[1];
        if (!isStatic) fastDecode = k0 === 'L' && k1 === 'L' ? 6 : k0 !== 'W' && k1 !== 'W' && k0 !== 'L' && k1 !== 'L' ? 7 : 0;
        else if (k0 === 'L' && k1 === 'L') fastDecode = 10;
      }
      site = { reference, mode, callerOwner: mi.owner.type, kinds, fastDecode, result: reference.result, resultKind: kindOf(reference.result), isStatic, key: `${reference.owner}->${reference.name}${reference.signature}`,
        bridge: null, bridgeEpoch: -1, bridgeType: null, bridgePoly: null, native: null, nativeEpoch: -1, nativeType: null, stringInit: reference.owner === STRING && reference.name === '<init>',
        plumbing: LOOPER_PLUMBING.test(mi.owner.type),   // the caller is Looper/MessageQueue/Handler plumbing: its bridged calls leave no trace entry (APKRuntime.record)
        identity: reference.owner === 'Ljava/lang/Thread;' && (reference.name === 'currentThread' || reference.name === 'getId') };   // its bridge's answer fills the thread identity
      if (table === undefined) { table = []; this.sites.set(caller, table); }
      table[constant] = site;
    }
    return site;
  }
  /** The JavaScript interpreter's argument registers of a call: the receiver, then each parameter (a long or double followed by WIDE_HIGH). */
  decodeArguments(site, at, count) {
    const u32 = this.u32, fd = site.fastDecode;
    let w = at >>> 2;
    if (fd !== 0) {
      switch (fd) {
        case 1: if (count === 0) return []; break;
        case 2: if (count === 1) return [this.refValue(u32[w])]; break;
        case 3: if (count === 2) return [this.refValue(u32[w]), this.refValue(u32[w + 1])]; break;
        case 4: if (count === 2) return [this.refValue(u32[w]), u32[w + 1] | 0]; break;
        case 5: if (count === 3) return [this.refValue(u32[w]), BigInt.asIntN(64, (BigInt(u32[w + 2]) << 32n) | BigInt(u32[w + 1])), this.WIDE_HIGH]; break;
        case 6: if (count === 3) return [this.refValue(u32[w]), this.refValue(u32[w + 1]), this.refValue(u32[w + 2])]; break;
        case 7: if (count === 3) return [this.refValue(u32[w]), u32[w + 1] | 0, u32[w + 2] | 0]; break;
        case 8: if (count === 1) return [this.refValue(u32[w])]; break;
        case 9: if (count === 1) return [u32[w] | 0]; break;
        case 10: if (count === 2) return [this.refValue(u32[w]), this.refValue(u32[w + 1])]; break;
      }
    }
    const kinds = site.kinds, klen = kinds.length, out = [];
    if (!site.isStatic) out.push(this.refValue(u32[w++]));
    for (let i = 0; i < klen; i++) {
      const kind = kinds[i];
      if (kind === 'W') { out.push(BigInt.asIntN(64, (BigInt(u32[w + 1]) << 32n) | BigInt(u32[w]))); out.push(this.WIDE_HIGH); w += 2; }
      else if (kind === 'L') out.push(this.refValue(u32[w++]));
      else out.push(u32[w++] | 0);
    }
    if (w - (at >>> 2) !== count) throw new APKError(`vmcore: the call of ${site.key} has ${count} argument words, its reference ${w - (at >>> 2)}`);
    return out;
  }
  bridge(methodId, call, t) {
    const u32 = this.u32, op = u32[(call + HOST_CALL.op) >> 2], caller = u32[(call + HOST_CALL.caller) >> 2], constant = u32[(call + HOST_CALL.constant) >> 2];
    const count = u32[(call + HOST_CALL.count) >> 2], at = u32[(call + HOST_CALL.args) >> 2];
    const mark = this.pins.length; this.hostDepth++; this.stats.bridged++;
    // an atomic native deferred this call as a sample (natives.h SPIN): the monitor's next host call is that sample (OperationMonitor.spinSampled)
    const spin = u32[(t + THREAD.spinDue) >>> 2] !== 0; if (spin) { u32[(t + THREAD.spinDue) >>> 2] = 0; this.runtime.monitor.nativeSpin = true; }
    try {
      const site = this.siteOf(caller, constant, op), args = this.decodeArguments(site, at, count);
      if (site.stringInit) return this.constructString(site, args, t);
      this.usedBridge = null;
      let outcome = this.call(site, args);
      if (spin) this.runtime.monitor.nativeSpin = false;   // a call that reached no bridge
      if (this.usedBridge !== null) {
        const used = this.usedBridge; this.usedBridge = null;
        if (used.vmNative !== 0) this.bindNative(methodId, site, args, used);
        let post = used.vmPost;
        if (post === undefined) post = used.vmPost = (used.key === CURRENT_THREAD_KEY || used.key === THREAD_GET_ID_KEY) ? 1 : used.key === 'Ljava/lang/Class;->getName()Ljava/lang/String;' ? 2 : (used.key === 'Ljava/lang/ThreadLocal;->get()Ljava/lang/Object;' || used.key === 'Ljava/lang/ThreadLocal;->set(Ljava/lang/Object;)V' || used.key === 'Ljava/lang/ThreadLocal;->remove()V') ? 3 : used.key === 'Ljava/lang/String;->intern()Ljava/lang/String;' ? 4 : (used.key === 'Ljava/lang/String;->toUpperCase(Ljava/util/Locale;)Ljava/lang/String;' || used.key === 'Ljava/lang/String;->toLowerCase(Ljava/util/Locale;)Ljava/lang/String;') ? 5 : 0;
        if (post !== 0 && !(outcome instanceof PendingCall || outcome instanceof Invoke || outcome instanceof Blocked)) this.noteIdentity(used, args, outcome, t, post);
      }
      else if (site.native !== null && this.runtime.methodOverrides === null) {
        const nativeKey = site.native.definition?.method?.key;
        if (nativeKey === 'Landroid/os/Trace;->nativeGetEnabledTags()J') {
          const binding = this.runtime.nativeBindings.get(nativeKey);
          if (binding?.isDefaultTraceEnabledTags === true) {
            const mi = this.linker.methodList[methodId];
            if (mi !== undefined && mi.kind === METHOD_KIND_UNBOUND && (mi.dex !== null || mi._def !== null) && mi.key === nativeKey && !mi.hostDispatch && (mi.flags & 1)) {
              mi.kind = NATIVE_TRACE_GET_ENABLED_TAGS; this.w32(mi.address + METHOD.kind, NATIVE_TRACE_GET_ENABLED_TAGS);
              this.patched.push(mi); this.patchEpoch = this.runtime.dex.dynamicFiles?.length ?? 0;
            }
          }
        } else if (nativeKey === 'Ldalvik/system/VMRuntime;->newUnpaddedArray(Ljava/lang/Class;I)Ljava/lang/Object;') {
          const binding = this.runtime.nativeBindings.get(nativeKey);
          if (binding?.isDefaultNewUnpaddedArray === true) {
            const mi = this.linker.methodList[methodId];
            if (mi !== undefined && mi.kind === METHOD_KIND_UNBOUND && (mi.dex !== null || mi._def !== null) && mi.key === nativeKey && !mi.hostDispatch && !(mi.flags & 1)) {
              mi.kind = NATIVE_VMRUNTIME_NEW_UNPADDED_ARRAY; this.w32(mi.address + METHOD.kind, NATIVE_VMRUNTIME_NEW_UNPADDED_ARRAY);
              this.patched.push(mi); this.patchEpoch = this.runtime.dex.dynamicFiles?.length ?? 0;
            }
          }
        }
      }
      if (outcome instanceof PendingCall) {
        const mi = this.bodyInfo(outcome.method);
        if (mi && (outcome.args === args || sameWords(outcome.args, args))) { this.stats.frames++; this.w32(t + THREAD.detail, mi.address); return Status.HOST_FRAME; }
      }
      // a host step (a wait, a call into Java with a continuation): the run stops here and the thread takes the step where it can park and resume (CoreThreads.pump)
      // A wait that asks for the call again (Blocked.retry: a read with nothing to read yet, an accept, a certificate chain still being made) has no value of its own: once it is
      // ready the host method runs again with the same arguments, as the JavaScript interpreter runs the invoke again (interpreter.js: f.pc = outcome.retry ? start : ...).
      if (outcome instanceof Blocked && outcome.retry) { const again = () => { const next = this.call(site, args); if (next instanceof Blocked && next.retry) next.coreRetry = again; return next; }; outcome.coreRetry = again; }
      if (outcome instanceof PendingCall || outcome instanceof Invoke || outcome instanceof Blocked) { this.parked = { step: outcome, result: site.result }; return Status.HOST_BLOCKED; }
      const kind = site.resultKind, slot = (t + THREAD.result) >>> 2;
      if (kind === 'W') this.view.setBigUint64(t + THREAD.result, BigInt.asUintN(64, BigInt(outcome ?? 0n)), true);
      else { const word = kind === 'L' ? this.refWord(outcome) : outcome === true ? 1 : outcome === false || outcome === undefined || outcome === null ? 0 : Number(outcome) | 0, u32 = this.u32; u32[slot] = word; u32[slot + 1] = 0; }   // writeValue's forms
      return Status.OK;
    } catch (error) {
      return this.failed(error, t);
    } finally {
      if (this.pins.length !== mark) this.pins.length = mark;
      this.hostDepth--;
      if (this.patched.length !== 0 && (this.runtime.dex.dynamicFiles?.length ?? 0) !== this.patchEpoch) this.unbindNatives();
    }
  }
  /**
   * A String constructor the core has no C native for (INVOKE_STRING_INIT with a host method, classes.h): the JavaScript VM's constructor bridge runs on a scratch record standing
   * for the uninitialized String (it keeps the text it builds on the record, `stringValue`), and the answer is a NEW String record of that text in Thread.result, which the
   * interpreter stores over every register that held the uninitialized one. The call is the one bridged call the JavaScript VM makes; its exceptions are the bridge's.
   */
  constructString(site, args, t) {
    const scratch = this.runtime.makeObject('Ljava/lang/Object;');
    args[0] = scratch;
    const outcome = this.call(site, args);
    if (outcome instanceof PendingCall || outcome instanceof Invoke || outcome instanceof Blocked) throw new APKError(`vmcore: the String constructor ${site.key} answered a host step (a wait or a call into Java), which a String constructor cannot take`);
    const text = this.runtime.object(scratch).stringValue;
    if (typeof text !== 'string') throw new APKError(`vmcore: the String constructor ${site.key} built no text`);
    const address = this.space.strings.encodeNew(text);
    this.view.setBigUint64(t + THREAD.result, BigInt(address), true);
    return Status.OK;
  }
  /**
   * What the JavaScript interpreter's call site does with a call that is not a DEX callee it cached (interpreter.js, the invoke slow path): a site whose resolution was a bridge
   * remembers it (per receiver class for a virtual site; annotation and reflection proxies always dispatch) and calls APKRuntime.bridge directly the next times, with the same
   * bookkeeping (profile, monitor, trace, the host-allocation scope); otherwise APKRuntime.dispatch decides and the site learns the bridge it chose (runtime.lastBridge).
   */
  call(site, args) {
    const rt = this.runtime;
    let bridge = site.bridge, bridged = false;
    if (bridge !== null && site.bridgeEpoch === rt.resolveEpoch) {
      if (site.isStatic || site.mode === 'direct' || site.mode === 'super') bridged = true;
      else {
        const receiver = args[0];
        if (typeof receiver === 'string') bridged = site.bridgeType === STRING;
        else if (receiver !== null) {
          const record = this.space.objectById(receiver.ref);
          if (record !== undefined && record.annotationValues === undefined && record.proxyHandler === undefined) {
            if (record.type === site.bridgeType) bridged = true;
            else { const poly = site.bridgePoly; if (poly !== null) { const entry = poly.get(record.type); if (entry !== undefined) { bridge = entry; bridged = true; } } }
          }
        }
      }
    }
    if (bridged) {
      if (rt.profile.active) rt.profile.host(bridge.key);
      rt.monitor.hostEnter(bridge.key, bridge);   // OperationMonitor.hostEnter: the marker, heartbeats with a sink, the main-thread watchdog and spin check every 256th call   // OperationMonitor.hostEnter without a sink
      if (!site.plumbing) {   // APKRuntime.record(bridge.text), as the interpreter's bridged path inlines it past the ring's fixed head
        const ring = rt.traceRing;
        if (ring == null || ring.head.length < 128 || rt.traceMuted) rt.record(bridge.text);
        else if (ring.length === 384) { ring.tail[ring.start] = bridge.text; ring.start = ring.start === 383 ? 0 : ring.start + 1; rt.traceDropped = (rt.traceDropped ?? 0) + 1; }
        else ring.tail[(ring.start + ring.length++) % 384] = bridge.text;
      }
      this.usedBridge = bridge;
      const hostMark = rt.hostAllocs.length, outcome = this.bridgeBody(rt, bridge, args, site.mode); rt.hostCall = null;
      // A background thread in a slice with a deadline: its quantum is counted in polls, so one holding several long host calls (image decodes) ran them all before the deadline
      // was seen and held the next frame back by their sum. A host call that returns past the deadline ends the quantum at the next poll (Thread.quantumCut, abi.h).
      if (rt.coreCut === true && rt.sliceDeadline !== 0 && performance.now() > rt.sliceDeadline) this.u32[(this.t + THREAD.quantumCut) >>> 2] = 1;
      if (rt.hostAllocs.length > hostMark && !(outcome instanceof Blocked || outcome instanceof Invoke)) rt.releaseHostAllocs(hostMark);
      return outcome;
    }
    // A framework native with a curated host binding (APKRuntime.frameworkNative) that this site reached before, for a receiver of the same class: dispatchCore's resolution walk
    // is not repeated, its bookkeeping is (APKRuntime.frameworkNativeAgain), with the host-allocation scope of APKRuntime.dispatch.
    const native = site.native;
    if (native !== null && site.nativeEpoch === rt.resolveEpoch && rt.methodOverrides === null) {
      let same = site.isStatic || site.mode === 'direct' || site.mode === 'super';
      if (!same) { const receiver = args[0]; if (receiver !== null && typeof receiver === 'object') { const record = this.space.objectById(receiver.ref); same = record !== undefined && record.type === site.nativeType && record.annotationValues === undefined && record.proxyHandler === undefined; } }
      if (same) {
        const hostMark = rt.hostAllocs.length, outcome = rt.frameworkNativeAgain(native, args, site.mode);
        if (outcome !== FRAMEWORK_NATIVE_GONE) { this.stats.nativeSites++; if (rt.hostAllocs.length > hostMark && !(outcome instanceof Blocked || outcome instanceof Invoke)) rt.releaseHostAllocs(hostMark); return outcome; }
        site.native = null;
      }
    }
    rt.lastBridge = null; rt.lastNative = null; const depthBefore = rt.depth;
    const outcome = rt.dispatch(site.reference, args, site.mode, site.callerOwner, true);
    if (rt.lastNative !== null) {
      const resolution = rt.lastNative; rt.lastNative = null;
      if (rt.lastNativeDepth === depthBefore + 1 && resolution.kind === 'definition' && resolution.fast === undefined) {
        const receiver = args[0], record = !site.isStatic && site.mode === 'virtual' && receiver !== null && typeof receiver === 'object' ? this.space.objectById(receiver.ref) : null;
        if (site.isStatic || site.mode !== 'virtual' || (record !== null && record !== undefined && record.annotationValues === undefined && record.proxyHandler === undefined)) {
          site.native = resolution; site.nativeEpoch = rt.resolveEpoch; site.nativeType = record?.type ?? null;
        }
      }
    }
    if (rt.lastBridge !== null && rt.lastBridgeDepth === depthBefore + 1) {
      const receiver = args[0], record = !site.isStatic && site.mode === 'virtual' && typeof receiver !== 'string' ? rt.vmObject(receiver) : null;
      if (record === null || (record.annotationValues === undefined && record.proxyHandler === undefined)) {
        const type = site.mode === 'virtual' ? (record === null ? STRING : record.type) : null;
        this.usedBridge = rt.lastBridge;
        if (site.bridge === null || site.bridgeEpoch !== rt.resolveEpoch) { site.bridge = rt.lastBridge; site.bridgeEpoch = rt.resolveEpoch; site.bridgeType = type; site.bridgePoly = null; }
        else if (site.mode === 'virtual' && type !== site.bridgeType) { const poly = site.bridgePoly ??= new Map(); if (poly.size < 64) poly.set(type, rt.lastBridge); }
      }
    }
    rt.lastBridge = null;
    return outcome;
  }
  /**
   * APKRuntime.bridge(bridge.selected, args, mode, bridge.key, bridge) -- the direct body of a pure java.lang bridge (DIRECT_BRIDGES) or bridgeCore -- with its time accounting
   * (TimeBreakdown.callBegin / callEnd): every call is counted, and the clock is read only for the calls that stand for the others (the first ones, the one the core's import wrapper
   * sampled, a bridge that runs Java inside or is slow, every call in precise mode).
   */
  bridgeBody(rt, bridge, args, mode) {
    const tb = rt.tb, previous = tb.callBegin(bridge, bridge.key), startedAt = tb.last, runs = tb.runs;
    try { return this.runBridge(rt, bridge, args, mode); } finally { tb.callEnd(bridge, previous, startedAt, runs); }
  }
  runBridge(rt, bridge, args, mode) {
    if (rt.fastCallPaths !== false) {
      let direct = bridge.direct; if (direct === undefined) direct = bridge.direct = rt.directBridge(bridge.key, bridge.selected, mode);
      if (direct !== null && args.length === (bridge.wordCount ??= wordCount(bridge.selected.parameters) + (mode === 'static' ? 0 : 1))) return direct(rt, args);
    }
    return rt.bridgeCore(bridge.selected, args, mode, bridge.key, bridge);
  }
  /**
   * Binds the C native of the bridge the JavaScript VM just selected for host record `methodId` (natives.js BRIDGE_NATIVES): the record's kind becomes the native, so the next
   * calls through it run in C. Only where the routing cannot select another bridge for a later call through the same record: a static call (its resolution does not depend on
   * a receiver), or a virtual call through a host-dispatch record of a vtable slot or of a final class's method whose receiver is of that record's class, and only for receivers
   * that are not annotation or reflection proxies. Loading DEX code (a new resolution epoch) unbinds them all.
   */
  bindNative(methodId, site, args, bridge) {
    let entry = bridge.vmNative; if (entry === undefined) entry = bridge.vmNative = BRIDGE_NATIVES.get(bridge.key) ?? 0;
    if (entry === 0) return;
    if (entry.clock === true) {
      const clock = this.runtime.clock;
      if (clock && (Object.hasOwn(clock, 'now') || Object.hasOwn(clock, 'nanos') || Object.hasOwn(clock, 'wall'))) { this.syncClockState(); return; }
    }
    if (this.runtime.atomicNatives === false && bridge.key.includes('java/util/concurrent/atomic/')) return;   // "Scheduling of 25/11" (src/apk-worker.js): the atomics stay host calls
    const mi = this.linker.methodList[methodId]; if (mi === undefined || mi.kind !== METHOD_KIND_UNBOUND || mi.dex || mi._def || (mi._def === undefined && mi.def)) return;
    if (site.isStatic) { if (mi.hostDispatch || !(mi.flags & 1)) return; }
    else {
      // a super or direct call (entry.superCalls / entry.directCalls) through a host-method record: no dispatch record, no static; for directCalls (constructors of final classes like
      // AtomicInteger or StringBuilder), its target is that constructor whatever the receiver
      const superCall = site.mode === 'super' && entry.superCalls === true && !mi.hostDispatch && !(mi.flags & 1);
      const directCall = site.mode === 'direct' && entry.directCalls === true && !mi.hostDispatch && !(mi.flags & 1);
      const stringCall = site.mode === 'virtual' && entry.stringReceiver === true && typeof args[0] === 'string' && mi.owner.type === 'Ljava/lang/String;' && !(mi.flags & 1);
      if (!superCall && !directCall && !stringCall && (site.mode !== 'virtual' || !mi.hostDispatch || mi.flags & 32)) return;   // no interface record: its receivers are of any class
      if (entry.vtableOnly === true && !superCall && (mi.vtableIndex === 0xffffffff || mi.owner.isInterface || mi.owner.type === 'Ljava/lang/Object;')) return;
      const receiver = args[0]; if (receiver === null) return;
      if (!stringCall) {
        if (typeof receiver !== 'object') return;
        const address = this.handles.addressById.get(receiver.ref), record = this.space.objectById(receiver.ref);
        if (address === undefined || record === undefined || record.annotationValues !== undefined || record.proxyHandler !== undefined) return;
        if (!entry.anyReceiver && !(this.r32(address) === mi.owner.address && mi.owner.boxKind !== undefined)) return;   // a final box class's own record
      }
    }
    mi.kind = entry.id; this.w32(mi.address + METHOD.kind, entry.id); this.patched.push(mi);
    this.patchEpoch = this.runtime.dex.dynamicFiles?.length ?? 0;
  }
  /**
   * The thread identity (natives.h HostState) from what a Thread bridge just answered: Thread.currentThread()'s Thread record, valid until the runtime clears it
   * (APKRuntime.onThreadIdentity); then getId() of that same record. Only the bridges the natives stand for fill it (a subclass's own getId, a DEX body, is not one of them).
   */
  noteIdentity(used, args, outcome, t, post = 1) {
    const base = this.linker.hostState;
    if (post === 5) {
      const loc = args[1];
      if (loc !== null && typeof loc === 'object') {
        const rec = this.space.objectById(loc.ref);
        const lang = rec?.localeData?.language;
        if (rec?.localeData && lang !== 'tr' && lang !== 'az' && lang !== 'lt') {
          const addr = this.handles.addressById.get(loc.ref);
          if (addr) {
            const w = (base + HOST_STATE_SAFE_LOCALES) >>> 2, u32 = this.u32;
            if (u32[w] !== addr && u32[w + 1] !== addr && u32[w + 2] !== addr && u32[w + 3] !== addr) {
              const slot = u32[w] === 0 ? 0 : u32[w + 1] === 0 ? 1 : u32[w + 2] === 0 ? 2 : u32[w + 3] === 0 ? 3 : (this._safeLocaleRr = ((this._safeLocaleRr ?? 0) + 1) & 3);
              if (this.linker.unsharedMemory) u32[w + slot] = addr >>> 0;
              else Atomics.store(this.i32, w + slot, addr | 0);
            }
          }
        }
      }
      return;
    }
    if (post === 4) {
      if (typeof outcome === 'string') {
        const internTab = this.r32(base + HOST_STATE_INTERN_TABLE);
        if (internTab) {
          const strAddr = this.space.strings.byText.get(outcome);
          if (strAddr) {
            const h = this.x.vm_string_hash(strAddr) >>> 0;
            const slot0 = (internTab >>> 2) + ((h & 511) << 1), slot1 = slot0 + 1;
            const u32 = this.u32, cur0 = u32[slot0], cur1 = u32[slot1];
            const dst = (cur0 === 0 || cur0 === strAddr) ? slot0 : (cur1 === 0 || cur1 === strAddr) ? slot1 : (slot0 + ((h >>> 9) & 1));
            if (this.linker.unsharedMemory) u32[dst] = strAddr >>> 0;
            else Atomics.store(this.i32, dst, strAddr | 0);
          }
        }
      }
      return;
    }
    if (post === 2) {
      if (typeof outcome === 'string' && args[0] !== null && typeof args[0] === 'object') {
        const clsAddr = this.handles.addressById.get(args[0].ref);
        if (clsAddr) {
          const nameAddr = this.refWord(outcome);
          if (nameAddr) { Atomics.store(this.i32, (clsAddr + 12) >> 2, nameAddr | 0); this.dirty(clsAddr, 16); }
        }
      }
      return;
    }
    if (post === 3) {
      const conc = this.runtime.platform?.concurrency; if (!conc) return;
      const needT = t && Atomics.load(this.i32, (t + THREAD.javaThread) >> 2) === 0;
      const needH = this.realThreads === null && this.r32(base + HOST_STATE_THREAD.valid) === 0;
      if (!needT && !needH) return;
      const th = conc.currentThread(this.runtime);
      const address = th !== null && typeof th === 'object' ? this.refWord(th) : 0; if (!address) return;
      if (needT) { Atomics.store(this.i32, (t + THREAD.javaThreadIdValid) >> 2, 0); Atomics.store(this.i32, (t + THREAD.javaThread) >> 2, address | 0); }
      if (needH) { this.w32(base + HOST_STATE_THREAD.object, address); this.w32(base + HOST_STATE_THREAD.idValid, 0); this.w32(base + HOST_STATE_THREAD.valid, 1); }
      return;
    }
    if (used.key === CURRENT_THREAD_KEY) {
      const address = outcome !== null && typeof outcome === 'object' ? this.refWord(outcome) : 0; if (!address) return;
      if (t) { Atomics.store(this.i32, (t + THREAD.javaThreadIdValid) >> 2, 0); Atomics.store(this.i32, (t + THREAD.javaThread) >> 2, address | 0); }
      if (this.realThreads === null) { this.w32(base + HOST_STATE_THREAD.object, address); this.w32(base + HOST_STATE_THREAD.idValid, 0); this.w32(base + HOST_STATE_THREAD.valid, 1); }
    } else if (used.key === THREAD_GET_ID_KEY && args.length === 1 && (typeof outcome === 'bigint' || typeof outcome === 'number')) {
      if (args[0] === null || typeof args[0] !== 'object') return;
      const argAddr = this.refWord(args[0]);
      if (t && (Atomics.load(this.i32, (t + THREAD.javaThread) >> 2) >>> 0) === argAddr) {
        this.view.setBigUint64(t + THREAD.javaThreadId, BigInt.asUintN(64, BigInt(outcome)), true);
        Atomics.store(this.i32, (t + THREAD.javaThreadIdValid) >> 2, 1);
      }
      if (this.realThreads === null && this.r32(base + HOST_STATE_THREAD.valid) === 1 && argAddr === this.r32(base + HOST_STATE_THREAD.object)) {
        this.view.setBigUint64(base + HOST_STATE_THREAD.id, BigInt.asUintN(64, BigInt(outcome)), true); this.w32(base + HOST_STATE_THREAD.idValid, 1);
      }
    }
  }
  /** The bound natives go back to the trampoline (the routing may answer differently now). */
  unbindNatives() { this.tier?.invalidate(); for (const mi of this.patched) { mi.kind = METHOD_KIND_UNBOUND; this.w32(mi.address + METHOD.kind, METHOD_KIND_UNBOUND); } this.patched.length = 0; }
  /** Cheaply samples up to 512 recently invoked methods from active thread ring buffers (zero interpreter overhead). */
  sampleHotRing() {
    if (!this.mainRecord || this.realThreads !== null || this.runtime.methodOverrides !== null || this.runtime.debugger?.attached) return 0;
    const u32 = this.u32, counts = this._tierCounts, list = this.linker.methodList, lastRings = this._tierLastRings;
    let added = 0;
    const sampleOne = t => {
      if (!t) return;
      const at = t >>> 2, idx = u32[at + (24 >> 2)] >>> 0;
      const prev = lastRings.get(t) ?? 0;
      const delta = Math.min(512, (idx - prev) >>> 0);
      if (delta === 0) return;
      const start = (idx - delta) >>> 0, ringBase = at + (80 >> 2);
      for (let i = 0; i < delta; i++) {
        const mid = u32[ringBase + ((start + i) & 511)] >>> 0;
        if (!mid) continue;
        counts.set(mid, (counts.get(mid) ?? 0) + 1);
        const mi = list[mid];
        if (mi !== undefined && mi.hasCode && !mi.routed && u32[(mi.address + METHOD.kind) >>> 2] === 0 && u32[(mi.address + METHOD.fast) >>> 2] === 0) {
          this._tierUncompiledSamples++;
          added++;
        }
      }
      lastRings.set(t, idx);
    };
    sampleOne(this.mainRecord);
    const threads = this.runtime.scheduler?.threads;
    if (threads) for (let i = 0; i < threads.length; i++) { const ct = threads[i]?.core?.t; if (ct && ct !== this.mainRecord) sampleOne(ct); }
    if (this._tierSampleBudget > 0) this._tierSampleBudget = Math.max(0, this._tierSampleBudget - added);
    return added;
  }
  /** Lazily loads vmcore/js/dex2wasm/linear.js and compiles the hottest sampled methods (or explicit `seedMethods`). */
  async compileHotTier(options = {}) {
    if (this.realThreads !== null || this.runtime.methodOverrides !== null || this.runtime.debugger?.attached) return null;
    if (this.tier === null) {
      const { Dex2WasmTier } = await (this._tierModulePromise ??= import('./dex2wasm/linear.js?v=c69b9d5d6e0e'));
      if (this.tier === null) {
        this.tier = new Dex2WasmTier(this, options);
        this.tier.counts = this._tierCounts;
      }
    }
    this.sampleHotRing();
    this._tierUncompiledSamples = 0;
    return this.tier.compileMethods(options.seedMethods ?? null, options);
  }
  /** A host's error as env.bridge's status: a Java exception is thrown in the core; a stop of an inner run keeps its status; anything else stops the run (HOST_FAILED). */
  failed(error, t) {
    if (error instanceof JavaException || error?.name === 'JavaException') {
      const address = this.refWord(error.value);
      if (address) { this.view.setBigUint64(t + THREAD.result, BigInt(address), true); return Status.HOST_THROW; }
    }
    if (error instanceof CoreStop && error.status === Status.HOST_STOPPED) return Status.HOST_STOPPED;
    this.lastError = error; return Status.HOST_FAILED;
  }
  /** The host step the last env.bridge stopped its run with (HOST_BLOCKED), and the call site's result type. */
  takeParked() { const parked = this.parked; this.parked = null; if (!parked) throw new APKError('vmcore: a run stopped with HOST_BLOCKED and no wait was recorded'); return parked; }
  /**
   * env.field (vmcore/host.h HOST_FIELD): iget/iput of a field the JavaScript VM keeps in the record's `fields` map (a field of a class its hosts model), by the key its
   * resolveField gives, with the default value of the field's type when it was never written, and the instruction's own conversions (interpreter.js, the iget and iput families).
   */
  hostField(t, object, caller, constant, op, reg) {
    try {
      const key = caller * 65536 + constant; let site = this.fieldSites.get(key);
      if (site === undefined) {
        const mi = this.linker.methodsAt.get(caller), entry = mi?.pool?.[constant]; if (entry === undefined) throw new APKError(`vmcore: no field site at method ${mi?.key ?? caller} constant ${constant}`);
        const reference = (mi.dex ?? mi.def.method.dex).field(typeof entry === 'number' ? Math.trunc(entry / 16) : entry.index), field = this.runtime.resolveField(reference);
        site = { key: field.key, type: reference.type };
        this.fieldSites.set(key, site);
      }
      const fields = this.space.objectAt(object).fields, kind = kindOf(site.type), u32 = this.u32, at = reg >>> 2;
      if (op <= 0x58) {
        let v = fields.get(site.key);
        const variant = op - 0x52;
        if (variant === 1) { this.view.setBigUint64(reg, BigInt.asUintN(64, BigInt(v ?? 0n)), true); return Status.OK; }
        if (variant === 2 || kind === 'L') { u32[at] = this.refWord(v ?? null); return Status.OK; }
        const n = v === true ? 1 : v === false || v === undefined || v === null ? 0 : Number(v) | 0;
        u32[at] = (variant === 3 ? n & 1 : variant === 4 ? (n << 24) >> 24 : variant === 5 ? n & 65535 : variant === 6 ? (n << 16) >> 16 : n) >>> 0;
        return Status.OK;
      }
      const variant = op - 0x59;
      let value;
      if (variant === 1) value = BigInt.asIntN(64, (BigInt(u32[at + 1]) << 32n) | BigInt(u32[at]));
      else if (variant === 2) value = this.refValue(u32[at]);
      else { const v = u32[at] | 0; value = variant === 3 ? v & 1 : variant === 4 ? (v << 24) >> 24 : variant === 5 ? v & 65535 : variant === 6 ? (v << 16) >> 16 : v; }
      fields.set(site.key, value);
      return Status.OK;
    } catch (error) { return this.failed(error, t); }
  }

  // ---- statics
  readStatic(reference, fallback) {
    const field = this.dexStatic(reference);
    if (!field) return fallback.call(this.runtime, reference);
    this.initialize(field.owner.type);
    const kind = kindOf(field.type), view = this.view;
    if (kind === 'W') return view.getBigInt64(field.address, true);
    const word = view.getInt32(field.address, true);
    return kind === 'L' ? this.refValue(word >>> 0) : word;
  }
  writeStatic(reference, value, fallback) {
    const field = this.dexStatic(reference);
    if (!field) return fallback.call(this.runtime, reference, value);
    this.initialize(field.owner.type);
    this.writeValue(field.address, field.type, value);
  }
  dexStatic(reference) {
    if (!this.runtime.classes.has(reference.owner)) return null;
    try { const field = this.linker.resolveField(reference); return field.static && field.owner.cls ? field : null; } catch { return null; }
  }

  // ---- exceptions
  /** env.exception: the core's own exceptions get the JavaScript VM's message and stack on their companion, where Throwable's host methods read them. */
  exceptionEvent(t, event, object, a, b, c, stack, count) {
    t >>>= 0; event >>>= 0;
    if (event === EVENT_ERRONEOUS) { this.classErroneous(t, a >>> 0, object >>> 0, b >>> 0); return; }
    if (event === EVENT_WAITED) { const waits = this.initWaits.get(t) ?? this.initWaits.set(t, new Set()).get(t); waits.add(a >>> 0); return; }
    this.exceptions.imports.exception(t, event, object, a, b, c, stack, count);
    const record = this.exceptions.records.get(object >>> 0); if (!record) return;
    const f = this.space.objectAt(object >>> 0);
    if (f.message === undefined) f.message = record.message;
    f.stack = record.stack.map(entry => this.linker.methodList[entry.method]?.def?.method ?? { owner: this.linker.methodList[entry.method]?.owner.type, name: this.linker.methodList[entry.method]?.name });
    if (record.cause) f.cause = this.refValue(record.cause);
    if (event === 1 && a >>> 0 === 8 && c >>> 0 !== 1) this.erroneousUse(t, object >>> 0, b >>> 0, f);   // the NoClassDefFoundError of an erroneous class
  }
  /** EVENT_ERRONEOUS: class `address` became erroneous (APKRuntime.noteClassInitFailure keeps why, and the error it keeps, a host root). */
  classErroneous(t, address, error, how) {
    const type = this.linker.describe(address); if (!type) return;
    if (how === ERRONEOUS_PENDING) { const list = this.pendingErroneous.get(t) ?? this.pendingErroneous.set(t, []).get(t); list.push(type); return; }
    if (how === ERRONEOUS_STOPPED) { this.runtime.noteClassInitFailure(type, { stopped: true }); return; }
    if (how === ERRONEOUS_STORED && error) this.runtime.noteClassInitFailure(type, { value: this.refValue(error) });
  }
  /**
   * A use of erroneous class `address` created NoClassDefFoundError `object` (its message: the class's PrettyDescriptor, vmcore/js/exceptions.js). As ART's ThrowEarlierClassFailure, its
   * cause is the error the class keeps; a thread that waited for another thread's initializer gets "<clinit> failed for class X; see exception in other thread" without one
   * (WaitForInitializeClass). The classes waiting for this thread's next NoClassDefFoundError (ERRONEOUS_PENDING) keep it.
   */
  erroneousUse(t, object, address, f) {
    const rt = this.runtime, type = this.linker.describe(address), waited = this.initWaits.get(t)?.delete(address) === true, entry = type ? rt.classInitFailures?.get(type) : undefined;
    if (waited) { f.message = `<clinit> failed for class ${String(type).slice(1, -1).replaceAll('/', '.')}; see exception in other thread`; f.cause = null; }
    else if (entry?.stored) { f.cause = entry.stored; entry.laterUses++; }
    const pending = this.pendingErroneous.get(t);
    if (pending !== undefined) { this.pendingErroneous.delete(t); const value = this.refValue(object); for (const k of pending) rt.noteClassInitFailure(k, { value, via: type }); }
  }
  /** A class initializer's thread waits for another thread's initializer (CoreThreads.parkCore, a no-block thread): what EVENT_WAITED records when the core itself waits. */
  noteInitWait(t, address) { const waits = this.initWaits.get(t) ?? this.initWaits.set(t, new Set()).get(t); waits.add(address >>> 0); }
  messageOf(address) { const f = this.space.objectAt(address); return typeof f.message === 'string' ? f.message : this.exceptions.records.get(address)?.message ?? null; }
  /** What is known of exception record `address`: its class and message. */
  describe(address) { return address ? { type: this.linker.describe(this.r32(address)), message: this.messageOf(address) } : null; }
  captureStack() {
    const n = this.x.stack_walk(this.t, this.stackScratch, 1024) >>> 0, out = [], u32 = this.u32; let leading = true;
    for (let i = 0; i < n; i++) {
      const mi = this.linker.methodList[u32[(this.stackScratch >> 2) + 2 * i]]; if (!mi) continue;
      const method = mi.def?.method ?? { owner: mi.owner.type, name: mi.name, signature: mi.nameSig.slice(mi.name.length) };
      if (leading && method.name === '<init>' && this.runtime.isSubtype(method.owner, 'Ljava/lang/Throwable;')) continue;
      leading = false; out.push(method);
    }
    return out;
  }

  // ---- the collector (see the header)
  /**
   * Asks for a collection at the core's next allocation safepoint (the interpreter's slow path sees `collectRequested`, the run returns OUT_OF_MEMORY and core-threads.js collects
   * and resumes), as gc.c does when the allocation trigger is reached. Used for memory the core's trigger does not see: ids handed to hosts (each with a facade in JavaScript) and
   * native bytes registered by hosts (APKRuntime.registerNativeAllocation, as ART's VMRuntime.registerNativeAllocation paces collections by native growth).
   */
  requestCollection(reason) { this.stats.requested ??= {}; this.stats.requested[reason] = (this.stats.requested[reason] ?? 0) + 1; this.w32(this.h + GC.collectRequested, 1); }
  collect(reason = 'manual') {
    const tb = this.runtime.tb, previous = tb.enter(BUCKET.GC);
    try { return this.realThreads !== null ? this.realThreads.withWorldStopped(() => this.collectNow(reason)) : this.collectNow(reason); } finally { tb.leave(previous); }
  }
  collectNow(reason) {
    const x = this.x, h = this.h, linker = this.linker, handles = this.handles, space = this.space, t0 = performance.now();
    const youngAlloc = this.r32(h + GC.youngAllocated);
    const useMinor = reason === 'run' && !this.stress && !this.stressHost && this.fixedTrigger === undefined && !this._forceFullNext
      && this._minorStreak < 5 && this.r32(h + GC.liveObjects) >= 2048 && youngAlloc > 0 && typeof x.gc_begin_minor === 'function';
    const addresses = new Set(), visit = id => { const address = handles.addressById.get(id); if (address !== undefined) addresses.add(address); };
    let phase = 'roots';
    // the scan of JavaScript host state is its own bucket of the time breakdown, apart from the core's collector: entered once for the root walk, once per round of companions and of
    // ephemeron values (a clock read pair per round, not per companion: the per-address lookups between two companions are in it too)
    const tb = this.runtime.tb; let scanner, scanFrom = tb.enter(BUCKET.SCAN);
    try {
      scanner = scanHostRoots(this.runtime, id => { if (phase === 'roots') visit(id); else { const address = handles.addressById.get(id); if (address !== undefined) x.gc_mark_root(h, address); } });
      if (useMinor) {
        // Old exported objects are implicitly live during a minor collection and do not enter `reports`, so scan their JS companions & ephemeron values for old->young refs.
        for (const f of space.facades.values()) {
          scanner.scanCompanion(f);
          if (f.fieldExtra) scanner.scan(f.fieldExtra);
        }
        const epMaps = this.runtime.ephemeronMaps;
        if (epMaps) {
          for (const map of epMaps) for (const [key, value] of map) {
            if (typeof key === 'number' && value !== null && typeof value === 'object' && handles.addressById.has(key)) scanner.scan(value);
          }
        }
      }
    } finally { tb.leave(scanFrom); }
    const rootsMs = performance.now() - t0, rootNodes = scanner.nodes(); let companions = 0;
    for (const address of this.pins) addresses.add(address);
    this.stats.pinsAtCollection = Math.max(this.stats.pinsAtCollection, this.pins.length); this.stats.rootIds = addresses.size;
    const ranges = linker.rootRanges(), cap = this.r32(h + GC.rootCap), at = this.r32(h + GC.roots) >>> 2, u32 = this.u32;
    if (ranges.length > cap) throw new APKError(`vmcore: ${ranges.length} metaspace root ranges, the root buffer holds ${cap}`);
    let n = 0; for (const [address, words] of ranges) { u32[at + 2 * n] = address; u32[at + 2 * n + 1] = words; n++; }
    const singles = [...addresses]; let next = 0;
    while (n < cap && next < singles.length) { u32[at + 2 * n] = singles[next++]; u32[at + 2 * n + 1] = 0; n++; }
    this.w32(h + GC.rootCount, n);
    if (useMinor) x.gc_begin_minor(h); else x.gc_begin(h);
    for (; next < singles.length; next++) x.gc_mark_root(h, singles[next]);
    x.gc_drain(h);
    // ephemerons: the companions of the exported records marked so far, and the values of the runtime's ephemeron maps (heap-gc.js ephemeronMap: an entry lives while the
    // record its key names is live through something else), to a fixed point
    phase = 'companions';
    const ephemeronMaps = this.runtime.ephemeronMaps ?? new Set(), scannedValues = new Set();
    const ephemerons = () => {
      if (useMinor) return false;   // all live ephemeron values were already scanned in the minor root pass above
      let progress = false; scanFrom = tb.enter(BUCKET.SCAN);
      try {
        for (const map of ephemeronMaps) for (const [key, value] of map) {
          if (typeof key !== 'number' || value === null || typeof value !== 'object' || scannedValues.has(value)) continue;
          const address = handles.addressById.get(key); if (address === undefined || !x.gc_is_marked(h, address)) continue;
          scannedValues.add(value); scanner.scan(value); progress = true;
        }
      } finally { tb.leave(scanFrom); }
      if (progress) x.gc_drain(h);
      return progress;
    };
    for (;;) {
      const count = this.r32(h + GC.reportCount), overflow = this.r32(h + GC.reportOverflow);
      if (!count && !overflow) { if (ephemerons()) continue; break; }
      const reports = this.r32(h + GC.reports) >>> 2, marked = [];
      if (overflow) { for (const address of handles.idByAddress.keys()) if (x.gc_is_marked(h, address)) marked.push(address); }
      else for (let i = 0; i < count; i++) marked.push(this.u32[reports + i]);
      x.gc_reports_clear(h);
      if (!useMinor) {
        scanFrom = tb.enter(BUCKET.SCAN);
        try {
          for (const address of marked) {
            const id = handles.idByAddress.get(address), f = id === undefined ? undefined : space.facades.get(id);
            if (f === undefined) continue;
            this.stats.companionScans++; companions++; scanner.scanCompanion(f); if (f.fieldExtra) scanner.scan(f.fieldExtra);   // a companion of primitives only is read in place (heap-gc.js scanCompanion)
          }
        } finally { tb.leave(scanFrom); }
        x.gc_drain(h);
      }
    }
    const t1 = performance.now();
    const missed = (this.auditHostScan ?? (globalThis.__apkwebGcAudit === true || globalThis.process?.env?.APKWEB_GC_AUDIT === '1')) ? this.auditMarks(ephemeronMaps) : null;
    const tw = performance.now();   // the audit's walk is in neither the mark nor the sweep time
    x.gc_weak(h);
    const release = () => { const freed = this.r32(h + GC.freed) >>> 2, count = this.r32(h + GC.freedCount); for (let i = 0; i < count; i++) { const address = this.u32[freed + i]; space.release(address); this.exceptions.records.delete(address); } };
    if (useMinor) {
      while (x.gc_sweep_minor(h)) { release(); x.gc_freed_clear(h); }
    } else {
      while (x.gc_sweep(h)) { release(); x.gc_freed_clear(h); }
    }
    release(); x.gc_freed_clear(h);
    const internTab = this.r32(this.linker.hostState + HOST_STATE_INTERN_TABLE);
    if (internTab) this.u32.fill(0, internTab >>> 2, (internTab >>> 2) + INTERN_TABLE_SLOTS);
    const safeLoc = (this.linker.hostState + HOST_STATE_SAFE_LOCALES) >>> 2;
    this.u32[safeLoc] = this.u32[safeLoc + 1] = this.u32[safeLoc + 2] = this.u32[safeLoc + 3] = 0;
    const freedBytes = this.r32(h + GC.freedBytes);
    this.stats.freedObjects += this.r32(h + GC.freedObjects); this.stats.freedBytes += freedBytes;   // the sweep's results (gc.c sweep), for VMDebug's runtime stats (src/vm-debug-host.js)
    if (useMinor) {
      this._minorStreak++;
      this._forceFullNext = freedBytes * 7 < youngAlloc;   // if minor freed < ~14% of young bytes, escalate next collection to full GC
      this.stats.minorCollections++;
    } else {
      this._minorStreak = 0;
      this._forceFullNext = false;
    }
    for (const map of ephemeronMaps) for (const key of [...map.keys()]) if (typeof key === 'number' && !handles.addressById.has(key)) map.delete(key);   // the key died: so does the entry
    const rt = this.runtime;   // an array's native address is valid only while the array is alive (as src/heap-gc.js pruneAfterMark does on the JavaScript VM)
    if (rt.nativeArrays?.size) { for (const [address, value] of [...rt.nativeArrays]) if (!value || !handles.addressById.has(value.ref)) rt.nativeArrays.delete(address); rt.nativeRanges = rt.nativeRanges.filter(range => range.value && handles.addressById.has(range.value.ref)); }
    if (this.fixedTrigger !== undefined) this.w32(h + GC.trigger, this.fixedTrigger);
    if (!useMinor) this.paceArena();
    const t2 = performance.now();
    if (!useMinor) { handles.issuedSinceCollection = 0; handles.collectAfter = Math.max(HANDLE_PACE_MIN, handles.size); }
    this.runtime.nativeCollected?.();
    this.stats.collections++; if (reason !== 'run' && reason !== 'run-full') this.stats.hostCollections++; this.stats.markMs += t1 - t0; this.stats.sweepMs += t2 - tw;
    this.lastCollection = { reason, minor: useMinor, live: this.r32(h + GC.liveObjects), freed: this.r32(h + GC.freedObjects), badRefs: this.r32(h + GC.badRefs), roots: addresses.size, markMs: t1 - t0, sweepMs: t2 - tw,
      rootsMs, rootNodes, companions, companionsFlat: scanner.companionsFlat(), companionNodes: scanner.nodes() - rootNodes, ...(missed !== null ? { audited: true, auditMs: tw - t1 } : {}) };   // the host scan: the root walk, and the companions of the marked records (flat: read in place)
    { const ring = globalThis.__apkwebCollections ??= []; ring.push({ at: Math.round(t0), handles: handles.size, ...this.lastCollection }); if (ring.length > 256) ring.shift(); }   // measurement aid (scripts/validation/giant-flow.mjs, profile-launch.mjs): the last collections of this Worker
    if (missed?.length) {
      const text = `GC audit: the core's collection did not mark ${missed.length} object(s) the full host walk reaches: ${missed.slice(0, 12).map(([id, type]) => `#${id} ${type}`).join(', ')} (freed by this collection)`;
      globalThis.__gcAuditViolations?.push(text);
      throw new APKError(text);
    }
    return this.lastCollection;
  }
  /**
   * Audit (see the header): after marking, before the sweep, walk the JavaScript side as the unoptimized collector would -- every root source with no pruning and no
   * reference-free declarations, the companion of every marked record and its out-of-layout fields, the values of the ephemeron maps whose key is marked -- and return the
   * [id, type] of every record it reaches that the collection left unmarked. The marked set must be closed under that walk; nothing is marked here.
   */
  auditMarks(ephemeronMaps) {
    const x = this.x, h = this.h, handles = this.handles, space = this.space, missed = [], seen = new Set();
    const check = id => { const address = handles.addressById.get(id); if (address !== undefined && !seen.has(id) && !x.gc_is_marked(h, address)) { seen.add(id); missed.push(id); } };
    const walker = scanHostRoots(this.runtime, check, { full: true });
    for (const [address, id] of handles.idByAddress) {
      if (!x.gc_is_marked(h, address)) continue;
      const f = space.facades.get(id); if (f === undefined) continue;
      walker.scan(f); if (f.fieldExtra) walker.scan(f.fieldExtra);
    }
    for (const map of ephemeronMaps) for (const [key, value] of map) { if (typeof key !== 'number') continue; const address = handles.addressById.get(key); if (address !== undefined && x.gc_is_marked(h, address)) walker.scan(value); }
    return missed.map(id => { let type = '?'; try { type = space.objectById(id).type; } catch { /* named by id only */ } return [id, type]; });   // after the walk: a facade made here is not one the walk could meet
  }
  // ---- inspection (src/plugin-queries.js): what the JavaScript VM's tables answer for a read-only query -- the state of a class, a static without running <clinit>, every reference
  //      static, and a walk of the heap -- read from the core's memory. Nothing here runs bytecode or initializes a class.
  /** 'initialized' | 'initializing' | 'not-initialized': a class the core has not laid out yet was never used, so it is not initialized. */
  classStatus(type) {
    const info = this.linker.classes.get(type); if (info === undefined || !info.address) return 'not-initialized';
    const state = this.r32(info.address + CLASS.initState); return state === INITIALIZED ? 'initialized' : state === 0 ? 'not-initialized' : 'initializing';
  }
  /** The value of a static a DEX class declares, as hosts see values ({ ref }, number, BigInt), without initializing anything; undefined when the class has no storage yet or the field is host-modelled. */
  peekStatic(reference) {
    const info = this.linker.classes.get(reference.owner), field = info?.statics?.get(reference.name + ':' + reference.type); if (!field) return undefined;
    const kind = kindOf(field.type), view = this.view; if (kind === 'W') return view.getBigInt64(field.address, true);
    const word = view.getInt32(field.address, true); return kind === 'L' ? this.refValue(word >>> 0) : word;
  }
  /** [key, { ref }] of every reference static of the laid-out DEX classes that holds an object. */
  *referenceStatics() {
    for (const info of this.linker.classList) {
      if (!info.statics || !info.cls) continue;
      for (const field of info.statics.values()) { if (kindOf(field.type) !== 'L') continue; const word = this.view.getUint32(field.address, true); if (word !== 0) yield [field.key, this.refValue(word)]; }
    }
  }
  /**
   * Walks the objects of the heap in address order from `after` (exclusive; 0 = the start): visit(address, type) -> false to stop. Returns the address it stopped at, or null at
   * the end. Like a scan of the JavaScript VM's heap it also meets objects that are unreachable and not collected yet. The start bitmap (gc.h: one bit per 8 bytes) says where
   * objects begin; a word whose class record is not one the linker laid out is not an object a host can see (a filler of a retired allocation buffer).
   */
  walkHeap(after, visit) {
    const run = () => {
      const x = this.x, h = this.h, u32 = this.u32; x.gc_retire_buffers(h);
      const base = this.r32(h + GC.base), end = this.r32(h + GC.end), bits = this.r32(h + GC.startBits) >>> 2, granules = (end - base) >>> 3;
      let types = this.classTypes; if (types === undefined || this.classTypesFor !== this.linker.classList.length) { types = this.classTypes = new Map(); for (const info of this.linker.classList) types.set(info.address, info.type); this.classTypesFor = this.linker.classList.length; }
      const first = after >= base && after < end ? ((after - base) >>> 3) + 1 : 0;
      for (let w = first >>> 5, words = (granules + 31) >>> 5; w < words; w++) {
        let word = u32[bits + w]; if (word === 0) continue;
        if (w === first >>> 5) word &= (0xffffffff << (first & 31)) >>> 0;
        while (word !== 0) {
          const low = word & -word, bit = 31 - Math.clz32(low); word = (word & ~low) >>> 0;
          const address = base + (((w << 5) + bit) << 3), type = types.get(u32[address >>> 2]); if (type === undefined) continue;
          if (visit(address, type) === false) return address;
        }
      }
      return null;
    };
    return this.realThreads !== null ? this.realThreads.withWorldStopped(run) : run();
  }
  /** The record (facade) of the object at `address`, as runtime.object() gives it. */
  recordAt(address) { return this.space.objectAt(address); }
  /** The core's heap for reports: its size in bytes, what the last collection left alive, how many collections ran, and how many objects the hosts hold a handle of. */
  /**
   * The heap's counters as ART's Heap keeps them, for VMDebug's runtime stats (src/vm-debug-host.js): collections and their time, the bytes freed by every collection, the bytes in
   * records now (GcHeap.allocated: the live set of the last collection plus what was allocated since, a thread's live buffer counted whole as ART counts a TLAB), and the records on
   * the heap now (start bits: every allocation sets one, the sweep clears the dead ones; the threads' holes have none).
   */
  heapCounters() {
    const h = this.h, engine = this;
    return { collections: this.stats.collections, gcMs: this.stats.markMs + this.stats.sweepMs, bytesNow: this.r32(h + GC.allocated), bytesFreed: this.stats.freedBytes, objectsFreed: this.stats.freedObjects,
      get objectsNow() { return engine.recordsNow(); } };   // a walk of the start bitmap: only when asked for
  }
  recordsNow() {
    const h = this.h, base = this.r32(h + GC.base), end = this.r32(h + GC.end), bitsAt = this.r32(h + GC.startBits) >>> 2, words = (end - base) >>> 8, u32 = this.u32;
    let records = 0;
    for (let i = 0; i < words; i++) { let v = u32[bitsAt + i]; if (v === 0) continue; v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); records += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; }
    return records;
  }
  memoryInfo() { const h = this.h, LAYOUT = this.layout; return { threadCapacity: LAYOUT.GUEST_COUNT, metaBytes: this.linker.top - LAYOUT.META, metaCapacity: LAYOUT.META_END - LAYOUT.META, classes: this.linker.classList.length, methods: this.linker.methodList.length, threadRecords: this.threads?.nextGuest ?? 0, threadRecordsFree: this.threads?.free.length ?? 0, heapBytes: this.heapBytes, dynamic: this.dynamic, areaBytes: this.dynamic ? this.r32(h + GC.end) - LAYOUT.HEAP : 0, areaLimit: this.dynamic ? this.pages * 65536 - LAYOUT.HEAP : 0, heapRoom: this.room, grows: this.stats.grows, liveBytes: this.stats.collections ? this.r32(h + GC.liveBytes) : null, liveObjects: this.stats.collections ? this.r32(h + GC.liveObjects) : null, collections: this.stats.collections, handles: Number(this.runtime.heap?.size ?? 0) }; }
  /** Drops the pins of top-level host code (between top-level calls of a test or a driver that keeps nothing in JavaScript locals). */
  unpinTopLevel() { if (this.hostDepth === 0) this.pins.length = 0; }
  /** 0, or the number of the first broken heap invariant (gc_verify). */
  verify() { const run = () => { this.x.gc_retire_buffers(this.h); return this.x.gc_verify(this.h); }; return this.realThreads !== null ? this.realThreads.withWorldStopped(run) : run(); }
}

const sameWords = (a, b) => a.length === b.length && a.every((v, i) => v === b[i] || (v !== null && b[i] !== null && typeof v === 'object' && typeof b[i] === 'object' && v.ref === b[i].ref));

/**
 * The facade of a box record (natives.h: the value at +8 and a state word): `boxed` reads and writes the payload, so what a host stores the box natives read and what a native
 * made a host reads. A value the payload cannot hold as the JavaScript VM holds it (not an int for a narrow kind, not a 64-bit BigInt for long and double) stays on the facade
 * (state 2: the natives defer to the bridge). `primitiveType` is the box's kind letter once it has a value, unless a host set it.
 */
const boxFacades = new Map();
function boxFacade(letter, property = 'boxed') {
  const key = letter + property; let facade = boxFacades.get(key); if (facade !== undefined) return facade;
  const wide = letter === 'J' || letter === 'D', stateAt = wide ? 16 : 12;
  facade = class BoxFacade extends ObjectFacade {
    #fallback = undefined; #primitiveType = undefined;
    #read() {
      const space = this.space, at = this.address, state = space.u32[(at + stateAt) >> 2];
      return state === 1 ? (wide ? space.i64[(at + 8) >> 3] : space.i32[(at + 8) >> 2]) : state === 2 ? this.#fallback : undefined;
    }
    #write(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + stateAt) >> 2] = 0; this.#fallback = undefined; return; }
      if (wide ? typeof value === 'bigint' && BigInt.asIntN(64, value) === value : typeof value === 'number' && (value | 0) === value && !Object.is(value, -0)) {
        if (wide) space.i64[(at + 8) >> 3] = value; else space.i32[(at + 8) >> 2] = value;
        space.u32[(at + stateAt) >> 2] = 1; this.#fallback = undefined;
      } else { this.#fallback = value; space.u32[(at + stateAt) >> 2] = 2; }
    }
    static {   // the payload under the host's own name (`boxed`, `atomicValue`); a box's `primitiveType` is its kind letter once it has a value, unless a host set it
      Object.defineProperty(this.prototype, property, { get() { return this.#read(); }, set(value) { this.#write(value); }, configurable: true });
      if (property === 'boxed') Object.defineProperty(this.prototype, 'primitiveType', {
        get() { return this.#primitiveType !== undefined ? this.#primitiveType : this.space.u32[(this.address + stateAt) >> 2] !== 0 ? letter : undefined; },
        set(value) { this.#primitiveType = value; }, configurable: true });
    }
  };
  boxFacades.set(key, facade); return facade;
}

/**
 * The facade of a record with a reference payload (AtomicReference's `atomicValue`: the reference at +8, traced by the collector, and a state word at +12): a host's value is
 * stored in memory when it is an object reference (its card marked, as a reference store of the interpreter marks it) or null; anything else (a JavaScript string, a number)
 * stays on the facade (state 2: the native defers to the bridge), with the slot cleared. Never written: undefined (state 0).
 */
const referenceFacades = new Map();
function referenceFacade(property) {
  let facade = referenceFacades.get(property); if (facade !== undefined) return facade;
  facade = class ReferenceFacade extends ObjectFacade {
    #fallback = undefined;
    #read() { const space = this.space, at = this.address, state = space.u32[(at + 12) >> 2]; return state === 1 ? space.refValue(space.u32[(at + 8) >> 2]) : state === 2 ? this.#fallback : undefined; }
    #write(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + 8) >> 2] = 0; space.u32[(at + 12) >> 2] = 0; this.#fallback = undefined; return; }
      if (value === null || (typeof value === 'object' && typeof value.ref === 'number')) {
        const target = value === null ? 0 : space.refWord(value);
        space.u32[(at + 8) >> 2] = target; space.u32[(at + 12) >> 2] = 1; this.#fallback = undefined;
        if (target !== 0) { space.markCard?.(at + 8); if (space.onReferenceStore !== null) space.onReferenceStore(at, target); }   // the card of the slot, as aput-object / iput-object mark it (gc.h)
        return;
      }
      space.u32[(at + 8) >> 2] = 0; space.u32[(at + 12) >> 2] = 2; this.#fallback = value;
    }
    static { Object.defineProperty(this.prototype, property, { get() { return this.#read(); }, set(value) { this.#write(value); }, configurable: true }); }
  };
  referenceFacades.set(property, facade); return facade;
}

/**
 * The facade of a field updater record (atomics.c): `updaterField` -- the DEX field newUpdater resolved, which the JavaScript bridges read -- is also written to the record's
 * payload as the field's byte offset in its owner's instances and the owner's Class record, so the updater natives answer from memory. An owner the linker has no layout for
 * (not a class with DEX code, a type the linker cannot find, no such field) leaves the payload 0: the natives defer to the bridges, which have the field either way.
 */
function updaterFacade(engine) {
  return class UpdaterFacade extends ObjectFacade {
    #field = undefined;
    static {
      Object.defineProperty(this.prototype, 'updaterField', {
        get() { return this.#field; },
        set(field) {
          this.#field = field;
          const space = this.space, at = this.address >> 2; space.u32[at + 2] = 0; space.u32[at + 3] = 0;
          if (field === undefined || field === null) return;
          let owner; try { owner = engine.linker.classOf(field.owner); } catch { return; }
          const entry = owner?.cls ? owner.fields.get(`${field.name}:${field.type}`) : undefined;
          if (entry === undefined || entry.static) return;
          space.u32[at + 2] = entry.offset; space.u32[at + 3] = owner.address;
        },
        configurable: true });
    }
  };
}

function stringBuilderFacade(engine) {
  return class StringBuilderFacade extends ObjectFacade {
    #fallback = undefined;
    #read() {
      const space = this.space, at = this.address, state = space.fresh().u32[(at + 16) >> 2];
      if (state === 0) return undefined;
      if (state === 2) return this.#fallback;
      const count = space.u32[(at + 12) >> 2];
      if (count === 0) return '';
      const buf = space.u32[(at + 8) >> 2], u16 = space.u16, start = (buf + 16) >> 1;
      let out = '';
      for (let i = 0; i < count; i += 8192) out += String.fromCharCode.apply(null, u16.subarray(start + i, start + Math.min(count, i + 8192)));
      return out;
    }
    #write(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + 8) >> 2] = 0; space.u32[(at + 12) >> 2] = 0; space.u32[(at + 16) >> 2] = 0; this.#fallback = undefined; return; }
      if (typeof value !== 'string' || value.length > 4000000) {
        space.u32[(at + 8) >> 2] = 0; space.u32[(at + 12) >> 2] = 0; space.u32[(at + 16) >> 2] = 2; this.#fallback = value; return;
      }
      const len = value.length;
      if (len === 0) {
        if (space.u32[(at + 16) >> 2] !== 1) space.u32[(at + 8) >> 2] = 0;
        space.u32[(at + 12) >> 2] = 0; space.u32[(at + 16) >> 2] = 1; this.#fallback = undefined; return;
      }
      let buf = space.fresh().u32[(at + 16) >> 2] === 1 ? space.u32[(at + 8) >> 2] : 0;
      const cap = buf ? space.u32[(buf + 8) >> 2] : 0;
      if (len > cap) {
        buf = engine.allocCharArray(Math.max(16, len));
        if (!buf) throw new Error('vmcore StringBuilder boundary: no room on the heap');
        space.fresh();
        space.u32[(at + 8) >> 2] = buf;
        space.markCard?.(at + 8);
        if (space.onReferenceStore !== null) space.onReferenceStore(at, buf);
      }
      const u16 = space.u16, start = (buf + 16) >> 1;
      for (let i = 0; i < len; i++) u16[start + i] = value.charCodeAt(i);
      space.u32[(at + 12) >> 2] = len; space.u32[(at + 16) >> 2] = 1; this.#fallback = undefined;
    }
    static {
      Object.defineProperty(this.prototype, 'builder', { get() { return this.#read(); }, set(value) { this.#write(value); }, configurable: true });
    }
  };
}

let enumFacadeClass = null;
function enumFacade() {
  if (enumFacadeClass !== null) return enumFacadeClass;
  enumFacadeClass = class EnumFacade extends ObjectFacade {};
  Object.defineProperty(enumFacadeClass.prototype, 'enumOrdinal', {
    get() {
      const space = this.space, at = this.address, state = space.u32[(at + 12) >> 2];
      return state === 1 ? space.i32[(at + 8) >> 2] : state === 2 ? this._enumOrdFallback : undefined;
    },
    set(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + 12) >> 2] = 0; delete this._enumOrdFallback; return; }
      if (typeof value === 'number' && (value | 0) === value && !Object.is(value, -0)) {
        space.i32[(at + 8) >> 2] = value; space.u32[(at + 12) >> 2] = 1; delete this._enumOrdFallback;
      } else { this._enumOrdFallback = value; space.u32[(at + 12) >> 2] = 2; }
    },
    configurable: true,
  });
  Object.defineProperty(enumFacadeClass.prototype, 'enumName', {
    get() {
      const space = this.space, at = this.address, state = space.u32[(at + 20) >> 2];
      return state === 1 ? space.refValue(space.u32[(at + 16) >> 2]) : state === 2 ? this._enumNameFallback : undefined;
    },
    set(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + 16) >> 2] = 0; space.u32[(at + 20) >> 2] = 0; delete this._enumNameFallback; return; }
      if (value === null || typeof value === 'string') {
        const target = value === null ? 0 : space.refWord(value);
        space.u32[(at + 16) >> 2] = target; space.u32[(at + 20) >> 2] = 1; delete this._enumNameFallback;
        if (target !== 0) { space.markCard?.(at); space.markCard?.(at + 16); if (space.onReferenceStore !== null) space.onReferenceStore(at, target); }
      } else { space.u32[(at + 16) >> 2] = 0; space.u32[(at + 20) >> 2] = 2; this._enumNameFallback = value; }
    },
    configurable: true,
  });
  return enumFacadeClass;
}

let threadLocalFacadeClass = null;
function threadLocalFacade() {
  if (threadLocalFacadeClass !== null) return threadLocalFacadeClass;
  const TL_SLOTS = 4, TL_BASE = 8, TL_STATE = 40, TL_DIRTY = 44;
  const isStorable = val => val === null || typeof val === 'string' || (typeof val === 'object' && typeof val.ref === 'number');
  const writeSlot = (space, at, slotIdx, curAddr, val) => {
    const off = at + TL_BASE + (slotIdx << 3);
    const vAddr = val === null ? 0 : space.refWord(val);
    space.u32[off >> 2] = curAddr;
    space.u32[(off + 4) >> 2] = vAddr;
    space.markCard?.(at); space.markCard?.(off); if (vAddr !== 0) space.markCard?.(off + 4);
    if (space.onReferenceStore !== null) { space.onReferenceStore(at, curAddr); if (vAddr !== 0) space.onReferenceStore(at, vAddr); }
  };
  const clearSlots = (space, at) => {
    const base = (at + TL_BASE) >> 2;
    for (let i = 0; i < TL_SLOTS * 2; i++) space.u32[base + i] = 0;
    space.u32[(at + TL_DIRTY) >> 2] = 0;
  };
  const cacheInSlots = (space, at, curAddr, val) => {
    if (curAddr === 0 || !isStorable(val)) return false;
    let free = -1;
    for (let i = 0; i < TL_SLOTS; i++) {
      const th = space.u32[(at + TL_BASE + (i << 3)) >> 2];
      if (th === curAddr) { writeSlot(space, at, i, curAddr, val); return true; }
      if (th === 0 && free < 0) free = i;
    }
    writeSlot(space, at, free >= 0 ? free : 0, curAddr, val);
    return true;
  };
  const flushMru = (self, space, at, state) => {
    if (state !== 4) return state;
    const dirty = space.u32[(at + TL_DIRTY) >> 2];
    if (self._tlMap) {
      for (let i = 0; i < TL_SLOTS; i++) {
        if (dirty !== 0 && (dirty & (1 << i)) === 0) continue;
        const off = (at + TL_BASE + (i << 3)) >> 2;
        const tAddr = space.u32[off], vAddr = space.u32[off + 1];
        if (tAddr !== 0) {
          const th = space.refValue(tAddr);
          self._tlMap.set(th?.ref ?? th, vAddr === 0 ? null : space.refValue(vAddr));
        }
      }
    }
    space.u32[(at + TL_DIRTY) >> 2] = 0;
    Atomics.store(space.i32, (at + TL_STATE) >> 2, 2);
    return 2;
  };
  threadLocalFacadeClass = class ThreadLocalFacade extends ObjectFacade {
    tlGet(thread) {
      const space = this.space, at = this.address;
      const state = flushMru(this, space, at, Atomics.load(space.i32, (at + TL_STATE) >> 2));
      if (state === 0) return undefined;
      const curAddr = thread !== null && typeof thread === 'object' ? space.refWord(thread) : 0;
      if (state === 1) {
        if (curAddr !== 0) {
          for (let i = 0; i < TL_SLOTS; i++) {
            const off = (at + TL_BASE + (i << 3)) >> 2;
            if (space.u32[off] === curAddr) {
              const vAddr = space.u32[off + 1];
              return vAddr === 0 ? null : space.refValue(vAddr);
            }
          }
        }
        return undefined;
      }
      const map = this._tlMap; if (!map) return undefined;
      const key = thread?.ref ?? thread;
      if (!map.has(key)) return undefined;
      const val = map.get(key) ?? null;
      if (state === 2 && curAddr !== 0) cacheInSlots(space, at, curAddr, val);
      return val;
    }
    tlSet(thread, value) {
      const space = this.space, at = this.address;
      const state = flushMru(this, space, at, Atomics.load(space.i32, (at + TL_STATE) >> 2));
      const val = value === 0 || value == null ? null : value;
      const curAddr = thread !== null && typeof thread === 'object' ? space.refWord(thread) : 0;
      if ((state === 0 || state === 1) && curAddr !== 0 && isStorable(val)) {
        let free = -1;
        for (let i = 0; i < TL_SLOTS; i++) {
          const th = space.u32[(at + TL_BASE + (i << 3)) >> 2];
          if (th === curAddr) { writeSlot(space, at, i, curAddr, val); Atomics.store(space.i32, (at + TL_STATE) >> 2, 1); return; }
          if (th === 0 && free < 0) free = i;
        }
        if (free >= 0) { writeSlot(space, at, free, curAddr, val); Atomics.store(space.i32, (at + TL_STATE) >> 2, 1); return; }
      }
      let map = this._tlMap;
      if (map === undefined) {
        map = new Map();
        if (state === 1) {
          for (let i = 0; i < TL_SLOTS; i++) {
            const off = (at + TL_BASE + (i << 3)) >> 2;
            const tAddr = space.u32[off], vAddr = space.u32[off + 1];
            if (tAddr !== 0) { const th = space.refValue(tAddr); map.set(th?.ref ?? th, vAddr === 0 ? null : space.refValue(vAddr)); }
          }
        }
        this._tlMap = map;
      }
      map.set(thread?.ref ?? thread, val);
      if (state !== 3) {
        if (!cacheInSlots(space, at, curAddr, val)) {
          // uncacheable JS value for curAddr: evict any stale cached entry for curAddr so C won't serve stale value
          if (curAddr !== 0) for (let i = 0; i < TL_SLOTS; i++) {
            const off = (at + TL_BASE + (i << 3)) >> 2;
            if (space.u32[off] === curAddr) { space.u32[off] = 0; space.u32[off + 1] = 0; }
          }
        }
        Atomics.store(space.i32, (at + TL_STATE) >> 2, 2);
      }
    }
    tlRemove(thread) {
      const space = this.space, at = this.address;
      const state = flushMru(this, space, at, Atomics.load(space.i32, (at + TL_STATE) >> 2));
      if (state === 0) return;
      const curAddr = thread !== null && typeof thread === 'object' ? space.refWord(thread) : 0;
      if (state === 1) {
        if (curAddr !== 0) {
          let live = false;
          for (let i = 0; i < TL_SLOTS; i++) {
            const off = (at + TL_BASE + (i << 3)) >> 2;
            const th = space.u32[off];
            if (th === curAddr) { space.u32[off] = 0; space.u32[off + 1] = 0; }
            else if (th !== 0) live = true;
          }
          if (!live) Atomics.store(space.i32, (at + TL_STATE) >> 2, 0);
        }
        return;
      }
      if (state === 2 && curAddr !== 0) {
        for (let i = 0; i < TL_SLOTS; i++) {
          const off = (at + TL_BASE + (i << 3)) >> 2;
          if (space.u32[off] === curAddr) { space.u32[off] = 0; space.u32[off + 1] = 0; }
        }
      }
      this._tlMap?.delete(thread?.ref ?? thread);
    }
  };
  Object.defineProperty(threadLocalFacadeClass.prototype, 'threadLocalValues', {
    get() {
      const space = this.space, at = this.address;
      const state = flushMru(this, space, at, Atomics.load(space.i32, (at + TL_STATE) >> 2));
      if (state === 3) return this._tlMap;
      if (state === 0) return undefined;
      let map = this._tlMap;
      if (map === undefined) {
        map = new Map();
        for (let i = 0; i < TL_SLOTS; i++) {
          const off = (at + TL_BASE + (i << 3)) >> 2;
          const tAddr = space.u32[off], vAddr = space.u32[off + 1];
          if (tAddr !== 0) { const th = space.refValue(tAddr); map.set(th?.ref ?? th, vAddr === 0 ? null : space.refValue(vAddr)); }
        }
        this._tlMap = map;
      }
      Atomics.store(space.i32, (at + TL_STATE) >> 2, 3);
      clearSlots(space, at);
      return map;
    },
    set(map) {
      const space = this.space, at = this.address;
      if (map === undefined) {
        Atomics.store(space.i32, (at + TL_STATE) >> 2, 0);
        clearSlots(space, at);
        delete this._tlMap;
        return;
      }
      Atomics.store(space.i32, (at + TL_STATE) >> 2, 3);
      clearSlots(space, at);
      this._tlMap = map;
    },
    configurable: true,
  });
  return threadLocalFacadeClass;
}

let randomFacadeClass = null;
function randomFacade() {
  if (randomFacadeClass !== null) return randomFacadeClass;
  randomFacadeClass = class RandomFacade extends ObjectFacade {};
  Object.defineProperty(randomFacadeClass.prototype, 'seed', {
    get() {
      const space = this.space, at = this.address, state = space.u32[(at + 16) >> 2];
      if (state === 0) return undefined;
      return BigInt(space.u32[(at + 8) >> 2]) | (BigInt(space.u32[(at + 12) >> 2]) << 32n);
    },
    set(value) {
      const space = this.space, at = this.address;
      if (value === undefined) { space.u32[(at + 16) >> 2] = 0; return; }
      const v = BigInt.asUintN(64, BigInt(value));
      space.u32[(at + 8) >> 2] = Number(v & 0xffffffffn);
      space.u32[(at + 12) >> 2] = Number((v >> 32n) & 0xffffffffn);
      space.u32[(at + 16) >> 2] = this._haveNextNextGaussian ? 2 : 1;
    },
    configurable: true,
  });
  Object.defineProperty(randomFacadeClass.prototype, 'haveNextNextGaussian', {
    get() { return this._haveNextNextGaussian; },
    set(value) {
      this._haveNextNextGaussian = value;
      const space = this.space, at = this.address, state = space.u32[(at + 16) >> 2];
      if (state !== 0) space.u32[(at + 16) >> 2] = value ? 2 : 1;
    },
    configurable: true,
  });
  return randomFacadeClass;
}

const VALUE_PAYLOADS = new Set(['atomicValue', 'atomicLong', 'atomicBoolean', 'atomicReference', 'enumOrdinal', 'threadLocal']);

/** Class layouts for the record facades, made from the linker's records on first use (a Map whose get() lays the layout out). */
export class LazyLayouts extends Map {
  constructor(engine) { super(); this.engine = engine; this.byAddress = new Map(); }
  get(address) {
    const known = super.get(address); if (known !== undefined) return known;
    const info = this.infoAt(address); if (info === undefined) return undefined;
    const fields = [];
    for (let c = info; c; c = c.superInfo) if (!c.isInterface) for (const field of c.fields.values()) fields.push({ key: field.key, offset: field.offset, type: field.type });
    const layout = this.engine.space.registerClass(address, { type: info.facadeType ?? info.type, fields });
    if (info.type === CLASS_TYPE) layout.onCreate = facade => { facade.classType = this.typeAt(this.engine.r32(facade.address + CLASS_OBJECT_CLASS)); };
    // the atomics with a value payload (AtomicInteger, AtomicLong, AtomicBoolean, AtomicReference): a class with DEX code below one inherits the payload and its facade, so that the
    // value of a subclass's instance is in memory too, where the natives answer for it (atomics.c instance_of)
    let payload; for (let c = info; c && payload === undefined; c = c.superInfo) if (VALUE_PAYLOADS.has(c.memoryProperty)) payload = c.memoryProperty;
    if (info.boxKind !== undefined) layout.facadeClass = boxFacade(BOX_LETTERS[info.boxKind]);
    else if (payload === 'atomicValue') layout.facadeClass = boxFacade('I', 'atomicValue');
    else if (payload === 'atomicLong') layout.facadeClass = boxFacade('J', 'atomicValue');
    else if (payload === 'atomicBoolean') layout.facadeClass = boxFacade('I', 'atomicValue');
    else if (payload === 'atomicReference') layout.facadeClass = referenceFacade('atomicValue');
    else if (payload === 'enumOrdinal') layout.facadeClass = enumFacade();   // every enum class: ordinal (+8/+12) and name (+16/+20) live in memory
    else if (payload === 'threadLocal') layout.facadeClass = threadLocalFacade();   // ThreadLocal and subclasses: single-thread (thread, value) cache in memory
    else if (info.memoryProperty === 'atomicArray') layout.facadeClass = referenceFacade('atomicArray');
    else if (info.memoryProperty === 'updater') layout.facadeClass = updaterFacade(this.engine);
    else if (info.memoryProperty === 'stringBuilder') layout.facadeClass = stringBuilderFacade(this.engine);
    else if (info.memoryProperty === 'random') layout.facadeClass = randomFacade();
    return layout;
  }
  /** The descriptor of the class whose Class record is at `address`. */
  typeAt(address) { return this.infoAt(address)?.type; }
  /** The linker's record of the class at `address`. The linker's class list only grows (one record per address), so only the classes laid out since the last call are added:
   *  walking the whole list again whenever it had grown was quadratic over a launch (a Class object's facade asks for its type; ~45 ms of a large app's launch). */
  infoAt(address) {
    const list = this.engine.linker.classList, byAddress = this.byAddress;
    for (let i = byAddress.size; i < list.length; i++) { const info = list[i]; byAddress.set(info.address, info); }
    return byAddress.get(address);
  }
}
