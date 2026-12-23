// Starting a program the way dyld does on a device: map the executable and its dependency graph, apply fixups, run initializers bottom-up (with argc, argv, envp,
// apple, ProgramVars), call the LC_MAIN entry, then exit(status) through the atexit handlers and terminators. Runs in Node and in a browser Worker alike:
// files come from `vfs(path)`, output goes to `write(fd, bytes)`.
//   launch(options)          one synchronous call into main (Node runner, tests): a wait of the main thread drives the other threads itself.
//   launchSliced(options)    async: main runs in slices of instructions with the embedder's turn between them (a browser Worker handles messages there); the
//                            main thread is suspendable, so its waits (dispatch_main, a mutex, a join) return to the embedder, which runs the other threads
//                            and sleeps (a timer, not a spin) until the wait can end. Same start-up code, same result record.
import { scanInstructions, formatInstructionScan } from './insn-scan.js';
export { formatInstructionScan };
import { SYSTEM_CONFIGURATION, NETWORK, createSystemConfiguration, createNetwork } from '../libsystem/reachability.js';
import { APKError } from '../engine/apk-error.js';
import { RETURN_SENTINEL } from '../engine/cpu.js';
import { tierTuning } from '../engine/translate.js';
import { schedRuns, schedWoken } from '../engine/threads.js';
import { MachProcess } from './process.js';
import { VirtualClock } from '../engine/clock.js';
import { Dyld, asBytes, prewarmMacho, prewarmSystemFixups, clearDyldCaches } from './dyld.js';
export { prewarmMacho, prewarmSystemFixups, clearDyldCaches };
import { parseMachO } from './macho.js';
import { createLibSystem, LIBSYSTEM } from '../libsystem/index.js';
import { ProcessExit } from '../libsystem/libc.js';
import { provenance, decode, threadsReport, threadsLines, weakSymbolicReference } from './provenance.js';
import { sampleProgress, recentRate, stallReport } from './stall.js';
import { Profiler, profileReport, profileLines } from './profile.js';
import { ApiAccounts, apiAccountsReport, apiAccountsLines } from './api-accounts.js';
import { memoryCensus } from './memory-census.js';
import { cgRasterOption, cgRasterReport, cgRasterLines } from '../libsystem/cg-raster.js';
import { ThrownErrors } from './thrown-errors.js';
export { threadsLines, profileLines };

/** The persistent translation cache provider for runs that do not pass one: { load(executable) -> Uint8Array | null, save(executable, Uint8Array) }. */
let defaultTranslationCache = null, defaultClock = null;
/** The clock of runs that do not name one ('virtual', or VirtualClock options; null: the host's clocks): a harness that cannot pass launch options (an embedder's own launch wrapper) sets it for its scripted runs. */
export function setDefaultClock(clock) { defaultClock = clock; }
export function setDefaultTranslationCache(provider) { defaultTranslationCache = provider; }

export class StopRequested extends Error { constructor(how) { super('stopped by the embedder'); this.name = 'StopRequested'; this.how = how; } }

/** Everything up to (not including) the call into main: the process, dyld, libSystem, the loaded images, initializers run. */
function start(options, result) { const s = prepare(options, result); result.phase = null; return finishStart(s, s.dyld.loadMain(options.executable), result); }
/** The first half of start(): the process, libSystem, dyld and the program's arguments, before any image is loaded. */
/** The embedder's vfs, remembering the size and the first four bytes (the Mach-O magic, for the mode) of every file it answered. The bundle and the
 *  system image are read-only, so these never change: stat, access and exists of a file the loader mapped and released (its bytes dropped by the
 *  embedder) answer from them instead of reading the whole file again (in the page a released system image file is fetched again synchronously,
 *  15 MiB for Foundation: tools/chrome-startup.mjs). `vfs.meta(path)` -> { size, magic } or null; an embedder's own `vfs.meta` answers files not yet read. */
export function metadataVfs(vfs) {
  if (vfs.meta?.labRecorder) return vfs;
  const seen = new Map(), own = typeof vfs.meta === 'function' ? vfs.meta.bind(vfs) : null;
  const rec = path => {
    const v = vfs(path);
    if (v !== null && v !== undefined && !seen.has(path) && (ArrayBuffer.isView(v) || v instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && v instanceof SharedArrayBuffer))) {
      const b = v instanceof Uint8Array ? v : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
      seen.set(path, { size: b.length, magic: b.length >= 4 ? (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0 : 0 });
    }
    return v;
  };
  Object.assign(rec, vfs);
  for (const k of ['exists', 'list', 'release', 'identity', 'sizeOf']) if (typeof vfs[k] === 'function') rec[k] = vfs[k].bind(vfs);
  rec.meta = path => seen.get(path) ?? own?.(path) ?? null; rec.meta.labRecorder = true;
  return rec;
}
function prepare({ executable, args = [], env = {}, vfs, exists = null, release = () => {}, identity = null, isDir = () => false, write = () => {}, osLog = () => {}, osSignpost = null, log = () => {}, translate = true, extraHle = [], home = null, stopFlag = null, onLoaded = null, onObjcReady = null, translationCache = defaultTranslationCache, systemTranslationCache = null, compiledModules = null, recycledMemory = null, sharedDecode = null, sysImageLayout = null, verbose = false, container = null, tolerant = false, network = null, clock = defaultClock, device = null, faultReport = false, apiAccounts = true, hostCrypto = true, cgRasterWasm = undefined, heartbeat = null, fatalTrapMode = 'stop', debugger: dbg = null, onTrapParked = null, sharedMemory = false, compilerPool = null, prewarmPool = null, timeProfile = true, onImageMapped = null, thrownErrors = true, onThrow = null }, result) {
  // clock: 'virtual' (or { nsPerInstruction, readNs, startEpochMs }): guest time from the instructions run and the waits, not the host's (engine/clock.js);
  // a scripted run (tests, an embedder replaying events) is then the same at any host speed. Default: the host's clocks.
  // clock: 'hybrid': the same while a thread can run, host time 1:1 while every thread waits (engine/clock.js): proposed for a live app, not the default
  // clock: 'paced': hybrid, with the ns per instruction measured from the run's own pace while code runs (engine/clock.js calibrate; the owner's switch, off by default)
  if (typeof executable !== 'string' || !executable.startsWith('/')) throw new APKError(`launch: the executable's path is ${executable === undefined ? 'undefined' : JSON.stringify(executable)}: the embedder must give the main executable's absolute path in the device (its install record or Info.plist CFBundleExecutable)`, { kind: 'embedder', phase: 'prepare' });
  if (typeof vfs !== 'function') throw new APKError(`launch: no file system (options.vfs is ${typeof vfs})`, { kind: 'embedder', phase: 'prepare' });
  vfs = metadataVfs(vfs);   // stat and exists of a file already read answer from what was seen, without reading it again (the loader releases images)
  const vclock = clock === 'virtual' ? new VirtualClock() : clock === 'hybrid' ? new VirtualClock({ hybrid: true }) : clock === 'paced' ? new VirtualClock({ paced: true }) : clock && typeof clock === 'object' ? new VirtualClock(clock) : null;
  // Size the preferred-address reservation below the main stack to the executable; when a canonical system layout is active, keep the 32 MiB canonical reserve so stubsBase (0x102210000) and system image slots match pre-compiled modules for any PIE executable size.
  const exeBytes = (typeof vfs.sizeOf === 'function' ? vfs.sizeOf(executable) : vfs.meta?.(executable)?.size) ?? 0;
  const mainReserve = (sysImageLayout && !sharedMemory)
    ? 0x02000000
    : (exeBytes > 0 ? Math.max(4 * 1024 * 1024, Math.min(2 * 1024 * 1024 * 1024, Math.ceil((exeBytes * 1.35 + 2 * 1024 * 1024) / (4 * 1024 * 1024)) * 4 * 1024 * 1024)) : 0x04000000);
  const process = new MachProcess({ translate, log, clock: vclock, mainReserve, shared: sharedMemory === true, recycledMemory: sharedMemory ? null : recycledMemory }); vclock?.attach(process);
  if (sharedDecode && !process.memory.shared) process.memory.sharedDecode = sharedDecode;
  if (translate) process.ensureStubs();
  if (translate && compilerPool) process.memory.translationTier?.()?.setCompilerPool?.(compilerPool);
  if (translate && prewarmPool) process.memory.translationTier?.()?.setPrewarmPool?.(prewarmPool);
  // a run that builds the shipped system translation cache (tools/build-system-tcache.mjs: systemTranslationCache { record: true }): every region records its
  // relocations and keeps its body from the first one on (engine/translate.js exportSystemCache); nothing the guest sees changes
  if (translate && systemTranslationCache?.record === true) { const tier = process.memory.translationTier?.(); if (tier) { tier.recordRelocs = true; tier.keepBytes = true; } }
  // the errors the app throws, caught or not (macho/thrown-errors.js; on unless thrownErrors: false): objc_exception_throw is bound to a lab function from the first bind on
  if (thrownErrors !== false) process.thrown = new ThrownErrors(process, { onThrow: typeof onThrow === 'function' ? onThrow : null });
  if (faultReport === true) { process.faultReportOn = true; process.heapHistoryOn = true; }   // the full fault report at a crash, and the heap history it shows (a debug setting, off by default: macho/process.js faultReport)
  process.hostCrypto = hostCrypto !== false;   // PBKDF2's iterations and SecKey's big numbers computed by the host (libsystem/host-crypto.js, host-bignum.js); false: the guest's own code (the page's ?disable=hostcrypto)
  process.cgRasterWasmOption = cgRasterOption(cgRasterWasm);   // CoreGraphics' fills and clip masks as native WebAssembly (libsystem/cg-raster.js): the module's bytes, true (Node: the build's file), or off (the default; the page's ?engine-query=cgwasm=1)
  process.tolerant = tolerant === true;   // missing functions answer zero and missing classes are nil, each named in the report (off by default: strict)
  process.fatalTrapMode = fatalTrapMode === 'park' || fatalTrapMode === 'pause' ? fatalTrapMode : 'stop';
  process.onTrapParked = typeof onTrapParked === 'function' ? onTrapParked : null;
  if (dbg) process.memory.debugger = dbg;
  // the heartbeat (every 2^20 instructions of a thread, engine/cpu.js; created threads copy it): one CPU profile sample (macho/profile.js), then the embedder's stop flag
  if (apiAccounts !== false) process.apiAccounts = new ApiAccounts(process);   // expensive library calls counted by the lab's own libraries (macho/api-accounts.js); off: apiAccounts: false
  const profiler = process.profiler = new Profiler(process, { time: timeProfile !== false }).attach();   // timeProfile: false keeps the instruction samples only (no clock reads at guest/lab-function boundaries)
  // heartbeat(cpu, via): the embedder's own beat (a browser Worker posts a snapshot of what the process does, macho/heartbeat.js, so a Worker that stops answering
  // still says where it was); called at the interpreter's heartbeat ('guest') and from a wait the lab drives synchronously (engine/threads.js, 'wait'); the embedder throttles it
  const beat = typeof heartbeat === 'function' ? heartbeat : null; process.heartbeat = beat;
  process.cpu.progress = stopFlag ? (cpu) => { profiler.sample(cpu); if (beat !== null) beat(cpu, 'guest'); if (Atomics.load(stopFlag, 0) !== 0) throw new StopRequested('atomics'); } : beat !== null ? (cpu) => { profiler.sample(cpu); beat(cpu, 'guest'); } : (cpu) => profiler.sample(cpu);
  const ctx = { env: { ...env }, vfs, isDir, write, osLog, osSignpost, home, container, network, wallMs: () => process.wallMs(), ...(device ? { device } : {}) }; process.ctx = ctx;   // device: fields over libsystem/device.js (an embedder's, the same for every app)   // network: { transport, settings(), report(entry), onChange(fn) } (libsystem/sockets.js, NOTES-FOR-LAB-UI.md)   // container: { load(), save(snapshot) } persists the app's data container (libsystem/container.js)
  const libSystem = createLibSystem(process, ctx);
  if (typeof onObjcReady === 'function') (ctx.objcReady ??= []).push(onObjcReady);
  const hle = new Map([[LIBSYSTEM, libSystem]]);
  extraHle.forEach((h, i) => {   // the embedder's host libraries: each { name, create(process, ctx, libSystem) }; a malformed entry is refused by name
    if (!h || typeof h.name !== 'string' || typeof h.create !== 'function') throw new APKError(`launch: extraHle[${i}] of ${extraHle.length} is not a host library ({ name, create }): ${h === undefined ? 'undefined' : h === null ? 'null' : `an object with keys ${Object.keys(h).join(', ') || 'none'}`}`, { kind: 'embedder', phase: 'prepare' });
    result.phase = `prepare (host library ${h.name})`; hle.set(h.name, h.create(process, ctx, libSystem));
  });
  result.phase = 'prepare';
  // the device's network state for apps (libsystem/reachability.js): SystemConfiguration's reachability and Network's C path API, unless an image has the framework
  // One instance of each per process. With the services front's SystemConfiguration and Network images in the system image (../services), those images
  // call the same functions as services_engine_<name> (bound from libSystem, which flat lookup finds first), so the network state has one implementation.
  const services = [[SYSTEM_CONFIGURATION, createSystemConfiguration], [NETWORK, createNetwork]].map(([name, make]) => { const image = hle.get(name) ?? make(process, ctx); if (!hle.has(name) && !(exists ?? vfs.exists)?.(name)) hle.set(name, image); return image; });
  for (const image of services) for (const [k, f] of Object.entries(image.lib)) libSystem.lib[`services_engine_${k}`] ??= f;
  let pathMonitor = 0;   // the device's current path, for objects that carry one (a connection's): one monitor of the engine's, never started
  libSystem.lib.services_engine_current_path ??= p => { const nw = services[1].lib; if (!pathMonitor) pathMonitor = nw.nw_path_monitor_create(p); return nw.nw_path_monitor_copy_current_path(p, { x: [BigInt(pathMonitor)] }); };
  const dyld = new Dyld(process, { vfs, hle, log, verbose, exists: exists ?? vfs.exists ?? null, release: vfs.release ?? release, identity: identity ?? vfs.identity ?? null, sysImageLayout });
  if (typeof onImageMapped === 'function') dyld.onMapped = onImageMapped;   // the embedder hears each image once it is in guest memory (before its fixups and any code), e.g. to scan its code meanwhile
  Object.assign(result, { process, dyld, ctx });
  const t0 = result.t0;
  // argv, envp, apple[], ProgramVars
  const mem = process.memory, argv = [executable, ...args], argvArr = process.malloc(8 * (argv.length + 1));
  argv.forEach((a, i) => mem.writePtr(argvArr + 8 * i, process.allocString(a))); mem.writePtr(argvArr + 8 * argv.length, 0);
  const envp = ctx.environ(process), apple = process.malloc(16); mem.writePtr(apple, process.allocString(`executable_path=${executable}`)); mem.writePtr(apple + 8, 0);
  ctx.argcPtr = process.malloc(8); mem.writeU32(ctx.argcPtr, argv.length); ctx.argvPtr = process.malloc(8); mem.writePtr(ctx.argvPtr, argvArr);
  ctx.prognameStr = process.allocString(executable.slice(executable.lastIndexOf('/') + 1)); ctx.prognamePtr = process.malloc(8); mem.writePtr(ctx.prognamePtr, ctx.prognameStr);
  return { process, dyld, ctx, libSystem, mem, argv, argvArr, envp, apple, executable, translationCache, systemTranslationCache, compiledModules, onLoaded, log, t0 };
}
/** The second half of start(): with the main image and its dependencies loaded (dyld.loadMain, or loadMainStreaming under launchSliced), the rest up to main. */
/** The app's own persistent translation cache (engine/translate.js importCache), offered once the images and the lab-function stubs are in place; once per launch. */
function importAppCache(s, result) {
  if (s.appCacheDone) return; s.appCacheDone = true;
  const { process, translationCache, executable, log } = s, tier = process.memory.tier;
  if (tier && translationCache) { tier.keepBytes = true; tier.cacheBuild = typeof translationCache.build === 'string' && translationCache.build ? translationCache.build : null; const t1 = performance.now(); let blob = null; try { blob = translationCache.load(executable); } catch (error) { tier.cacheRejected = `the embedder's cache could not be read (${error.message})`; } if (blob) result.translationCacheRegions = tier.importCache(blob); if (tier.cacheRejected) { result.translationCacheRejected = tier.cacheRejected; log(`translation cache rejected: ${tier.cacheRejected}; this run translates without it`); } result.translationCacheLoadMs = performance.now() - t1; result.saveTranslationCache = () => translationCache.save(executable, tier.exportCache()); }
}
function finishStart(s, main, result) {
  const { process, dyld, ctx, libSystem, mem, argv, argvArr, envp, apple, executable, systemTranslationCache, onLoaded, log, t0 } = s;
  dyld.at('start', main);   // after the loader: the translation cache, onLoaded, then the initializers
  result.loadMs = performance.now() - t0;
  const envPtr = Number(process.call(libSystem.lookup('__NSGetEnviron'), [])), programVars = process.malloc(40);
  mem.writePtr(programVars, main.base); mem.writePtr(programVars + 8, ctx.argcPtr); mem.writePtr(programVars + 16, ctx.argvPtr); mem.writePtr(programVars + 24, envPtr); mem.writePtr(programVars + 32, ctx.prognamePtr);
  dyld.initArgs = [argv.length, argvArr, envp, apple, programVars];
  if (main.m.entryoff === undefined) throw new APKError(`${executable} has no LC_MAIN (LC_UNIXTHREAD executables are not supported)`, { kind: 'macho-format' });
  const tier = process.memory.tier;
  importAppCache(s, result);   // the app's own persistent cache, unless launchSlicedInner imported it already (before it asked the system cache to be ready)
  if (systemTranslationCache?.load && s.systemSkipped) {   // the embedder left the shipped cache out (its ready() answered { skipped }): said by name, nothing imported
    const mapped = systemImagesOf(dyld).length;
    result.systemTranslationCache = { mapped, offered: 0, images: 0, regions: 0, rejected: [], skipped: s.systemSkipped, loadMs: 0, text: `system translation cache: not imported (${s.systemSkipped}); ${mapped} mapped system images` };
    log(result.systemTranslationCache.text);
  } else if (systemTranslationCache?.load) {   // the shipped translation cache of the system libraries (engine/translate.js importSystemCache)
    const t1 = performance.now(), early = s.earlySysCache ?? null, allSys = systemImagesOf(dyld);
    const remaining = allSys.filter(i => !early?.paths.has(i.path)).map(i => { let blob = null; try { blob = systemTranslationCache.load(i) ?? null; } catch { blob = null; } return { ...i, blob }; });
    const offeredNow = remaining.filter(i => i.blob).length;
    const rep = tier ? tier.importSystemCache(remaining) : { images: 0, regions: 0, rejected: offeredNow ? [{ path: 'all', reason: 'translation is off' }] : [] };
    const offered = (early?.offered ?? 0) + offeredNow;
    const images = (early?.images ?? 0) + rep.images;
    const regions = (early?.regions ?? 0) + rep.regions;
    const rejected = [...(early?.rejected ?? []), ...rep.rejected];
    const loadMs = (early?.loadMs ?? 0) + (performance.now() - t1);
    const short = p => p.slice(p.lastIndexOf('/') + 1);
    result.systemTranslationCache = { mapped: allSys.length, offered, images, regions, rejected, loadMs,
      text: `system translation cache: ${regions} regions imported for ${images} images${rejected.length ? ` (${rejected.length} rejected: ${rejected.map(r => `${short(r.path)}: ${r.reason}`).join('; ')})` : ''}; ${offered} of ${allSys.length} mapped system images had one` };
    log(result.systemTranslationCache.text);
  }
  if (tier && systemTranslationCache?.record === true) result.exportSystemTranslationCache = () => tier.exportSystemCache(systemImagesOf(dyld));
  mem.finalizeRecycled?.();
  process.thrown?.attachSwift(dyld);   // libswiftCore's will-throw hooks (macho/thrown-errors.js), before any initializer can throw
  if (tier && s.sliced && !process.memory.shared) {
    tier.bootPrefetchActive = true;
    tier.enableAsyncCompile?.();
  }
  onLoaded?.({ process, dyld, loadMs: result.loadMs });
  if (tier && s.sliced && process.memory.shared) {
    tier.bootPrefetchActive = true;
    tier.enableAsyncCompile?.();
  }
  if (s.deferInitializers) return { main, objc: dyld.images.find(i => i.installName === '/usr/lib/libobjc.A.dylib') ?? null, argv, argvArr, envp, apple };
  for (const img of dyld.libSystemImages) dyld.runInitializers(img);
  // libSystem's initializer runs before every other image's (dyld forces it); on a device its libdispatch_init calls _objc_init (_os_object_init), which
  // registers libobjc with dyld. The lab's libSystem does the same when libobjc is in the process.
  const objc = dyld.images.find(i => i.installName === '/usr/lib/libobjc.A.dylib');
  dyld.at('initializers', objc ?? main);
  if (objc) { const init = dyld.lookupIn(objc, '__objc_init'); if (init === null) throw new APKError('libobjc.A.dylib does not export _objc_init', { kind: 'dyld-objc' }); if (dyld.verbose) log(`libSystem initializer: _objc_init at ${process.describe(init)}`); process.call(init, []); for (const ready of ctx.objcReady ?? []) ready(process); }   // OS objects get their classes (libsystem/os-objects.js)
  tier?.drainReady?.();
  dyld.runInitializers(main);
  tier?.drainReady?.();
  const entry = main.base + main.m.entryoff;
  log(dyld.verbose ? `dyld: calling main at ${process.describe(entry)}` : `dyld: calling main at 0x${entry.toString(16)}`);
  process.profiler?.setBase('engine');   // the time outside guest code from here on is the launcher's and scheduler's (macho/profile.js), no longer the loader's
  return { entry, mainArgs: [argv.length, argvArr, envp, apple] };
}
/** The system images mapped in the process (not the app's own): { uuid, path, base, textStart, textEnd } with the span of their executable segments. */
export function systemImagesOf(dyld) {
  const main = dyld.main, bundleDir = main ? main.path.slice(0, main.path.lastIndexOf('/')) : null;
  return dyld.images.filter(i => !i.main && i.m?.uuid && Array.isArray(i.segments) && !(bundleDir && i.path.startsWith(bundleDir + '/'))).map(i => {
    const ex = i.segments.filter(s => (s.initprot & 4) !== 0 && s.address !== undefined); if (!ex.length) return null;
    return { uuid: i.m.uuid, path: i.path, base: i.base, textStart: Math.min(...ex.map(s => s.address)), textEnd: Math.max(...ex.map(s => s.address + s.vmsize)) };
  }).filter(Boolean);
}
/**
 * A later part of the shipped translation cache of the system libraries (the interaction part of an interaction-trained build, which the page fetches after
 * the first frame): `load(image)` gives the blob of each mapped system image or null. Imported into the running process between two slices, as the launch's
 * part was (engine/translate.js importSystemCache: the records join those not reached yet; each is still checked against the mapped instructions when its entry
 * is first reached, and a region translated meanwhile stays as it is; a region of this part runs translated only once hot, tierTuning.sysLateWarm). Returns { mapped, offered, images, regions, rejected, loadMs, prefetch }: prefetch()
 * starts compiling the next records of this part ahead of need, as the records after a reached one are (engine/translate.js prefetchSystemCache: a few batches
 * in flight, speculative until reached, held while the live code is over half the code cache's caps; the batches compiled since the last call are installed
 * first; an embedder calls it between slices, while the app is idle) and returns
 * how many of the part's records are neither compiled nor reached yet (0 also when translation runs without background compiles).
 */
export function importSystemCachePart(process, dyld, load) {
  const t1 = performance.now(), tier = process.memory.tier, images = systemImagesOf(dyld).map(i => { let blob = null; try { blob = load(i) ?? null; } catch { blob = null; } return { ...i, blob }; });
  const offered = images.filter(i => i.blob).length, start = tier?.sysOrder?.length ?? 0;
  const rep = tier ? tier.importSystemCache(images, { late: true }) : { images: 0, regions: 0, rejected: offered ? [{ path: 'all', reason: 'translation is off' }] : [] };
  const prefetch = () => {
    if (!tier?.asyncCompile || !tier.sysOrder || tier.sysPersisted === undefined) return 0;
    tier.drainReady?.();   // the batches compiled since the last call installed now (the run loop installs them only when it turns, and an idle app's does not)
    tier.prefetchSystemCache(start); let left = 0; for (let i = start; i < tier.sysOrder.length; i++) if (tier.sysOrder[i]) left++;
    return left;
  };
  return { mapped: images.length, offered, images: rep.images, regions: rep.regions, rejected: rep.rejected, loadMs: performance.now() - t1, prefetch };
}
/** The diagnostics summary of a run, for a failed or partial run as much as a finished one (the page prints it; NOTES-FOR-LAB-UI.md): the mode, the main
 *  image's platform, minimum OS and SDK, every library by state, the unresolved count per library, the first calls to missing functions in order, the
 *  tolerant stubs that ran, and where the run stopped. Install names and bundle-relative paths only. */
/** The stops that are crashes (a segmentation fault, a bad free, a trap, an abort or a signal): the ones the full fault report is made for. */
export const CRASH_KINDS = new Set(['arm64-segfault', 'macho-heap', 'arm64-brk', 'process-abort', 'process-signal', 'libsystem-signal']);
export function diagnostics(result, process, dyld, error) {
  const b = dyld?.main?.m.build, tolerantStubs = process ? [...process.tolerantStubs.values()].sort((x, y) => y.count - x.count) : [];
  const libraries = dyld?.main ? dyld.libraryStates() : [];
  const by = state => libraries.filter(l => l.state.startsWith(state)).length;
  const stop = error && !(error instanceof ProcessExit) && !(error instanceof StopRequested) ? { kind: error.details?.kind ?? error.name ?? 'error', symbol: error.details?.symbol ?? null, library: error.details?.library ?? null, message: String(error.message).slice(0, 600), ...(error.details?.kind === 'internal' ? { phase: error.details.phase, image: error.details.image, at: error.details.at, stack: error.details.stack } : {}), ...(error.details?.faultReport ? { faultReport: error.details.faultReport } : {}) } : null;
  // a named stop that left the main thread inside a lab function (another thread's is named when it leaves that thread: engine/threads.js slice)
  if (stop && error instanceof APKError && error.details?.threadId === undefined && process) {
    const main = [...(process.threads?.threads?.values() ?? [])].find(t => t.main), pc = main?.cpu ? Number(main.cpu.pc) : 0;
    if (main && pc && process.isLabFunction(pc)) process.stopOnThread(error, main);
  }
  if (stop && error.details?.threadId !== undefined) {
    stop.threadId = error.details.threadId;
    const c = error.details.caller; stop.caller = typeof c === 'number' && process ? process.describe(c) : c ?? null;   // a guest address some stops carry: named
  }
  // Swift's runtime stops with "failed to demangle superclass of X from mangled name 'So<n>NameC'" when an Objective-C superclass cannot be found by
  // name (a generic or resilient class made at run time): when that class is a missing import, say so
  if (stop && process) for (const m of stop.message.matchAll(/'So(\d+)(\w+?)C'/g)) {
    const name = m[2].slice(0, Number(m[1])), u = process.unresolved.find(x => x.name === `_OBJC_CLASS_$_${name}` && !x.derived) ?? [...process.tolerantClasses.values()].find(x => x.symbol === `_OBJC_CLASS_$_${name}`);
    if (u) { stop.cause = `the Objective-C class ${name} is missing: _OBJC_CLASS_$_${name} from ${u.library}`; stop.symbol ??= u.name; stop.library ??= u.library; break; }
  }
  return {
    mode: process ? (process.tolerant ? 'tolerant' : 'strict') : result?.mode ?? 'strict',   // recorded before loading (beforeLoading) when the run failed before the process existed
    platform: b ? { platform: b.platform, name: b.platformName, minos: b.minos, sdk: b.sdk } : result?.platform ?? null,
    libraries,
    libraryCounts: { lab: by('lab'), system: by('present'), alias: by('served by'), bundleLoaded: by('in bundle, loaded'), missingSystem: by('missing system'), bundleMissing: by('in bundle, missing'), failed: libraries.filter(l => / failed: /.test(l.state)).length, weakMissing: by('missing (weak') },
    unresolved: (result.unresolved ?? []).map(u => ({ library: u.library, count: u.count })),
    unresolvedTotal: (result.unresolved ?? []).reduce((a, u) => a + u.count, 0),
    unresolvedByKind: dyld?.main ? dyld.unresolvedByKind() : [],   // per library: { library, data, function, class, dataSymbols (first 50) }
    missingHits: process?.missingHits ?? [],
    ignoredClasses: dyld?.deferredClasses ? [...dyld.deferredClasses.values()].map(v => ({ class: v.name, image: v.image, missingSuperclass: v.missing.symbol, library: v.missing.library, via: v.via ?? null })) : [],   // objc ignores them (lookups by name answer nil)
    ignoredCategories: dyld?.deferredCategories ?? [],
    tolerantClasses: process ? [...process.tolerantClasses.values()] : [], tolerantStubs, tolerantStubCalls: tolerantStubs.reduce((a, t) => a + t.count, 0), tolerantStubsNotListed: process?.tolerantDropped ?? 0,
    parkedTraps: process?.parkedTraps ?? [],
    thrown: process?.thrown ? process.thrown.snapshot() : null,   // the errors the app threw, caught or not (macho/thrown-errors.js)
    stop, exitStatus: result.status ?? null, stoppedByEmbedder: !!result.stopped,
  };
}
/** The run's mode and the main executable's platform, recorded before anything is loaded, so a run that fails at once still reports them; and the
 *  launcher's own phase ('prepare': the process, libSystem and the embedder's host libraries), for an internal error before the loader starts. */
function beforeLoading(options, result) {
  result.phase = 'launch arguments';
  if (!options || typeof options !== 'object') throw new APKError(`launch: no options (${options === null ? 'null' : typeof options}): the embedder must pass { executable, vfs, ... }`, { kind: 'embedder', phase: 'launch arguments' });
  try { options.log?.(`engine: ${ENGINE_REPORT} (launch.js)`); } catch { /* the embedder's log */ }
  result.mode = options.tolerant === true ? 'tolerant' : 'strict'; result.phase = 'prepare';
  try {
    const bytes = options.fetchImage || typeof options.executable !== 'string' ? null : asBytes(options.vfs?.(options.executable), options.executable);
    const b = bytes ? parseMachO(bytes, options.executable).build : null;
    result.platform = b ? { platform: b.platform, name: b.platformName, minos: b.minos, sdk: b.sdk } : null;
  } catch (error) { result.platform = null; result.platformError = error.message; }   // the loader reports a bad header by name when it reads it
}
/** An exception that is not one of the engine's named stops (APKError and its kinds, exit, stop): an internal error of the engine. It reaches the report
 *  as one, with the phase, the image being processed and the engine's source location, never as a bare TypeError. */
function internalError(error, result) {
  const dyld = result.dyld, phase = result.phase ?? (result.entered ? 'main' : dyld?.phase ?? 'load'), image = result.phase || result.entered ? null : dyld?.currentImage ?? null;
  const stack = String(error?.stack ?? ''), frames = stack.split('\n').slice(1).map(l => l.trim());
  const where = frames.map(l => /(?:[\\/])((?:macho|engine|libsystem|host|runtime|abi|uikit|services|security|foundation|lab-ui)[\\/][^()\s]*?:\d+):\d+\)?$/.exec(l)?.[1]).find(Boolean) ?? null;
  const e = new APKError(`internal engine error in ${phase}${image ? ` (image ${image})` : ''}: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}${where ? ` at ${where}` : ''}`,
    { kind: 'internal', phase, image, at: where, stack: frames.slice(0, 12).join('\n'), original: error?.name ?? null });
  return e;
}
/** finish(), which must never throw: an exception inside it (a report field the engine could not build) is reported with the run's own error, never instead of it. */
function finishSafe(result, error) {
  try { return finish(result, error); }
  catch (inner) {
    const first = result.error ?? error, e = internalError(inner, { ...result, phase: 'report' });
    e.message += first ? `; the run's own error: ${first.message ?? String(first)}` : '';
    if (first?.details) e.details.runError = { kind: first.details.kind ?? null, message: String(first.message ?? first).slice(0, 600), phase: first.details.phase ?? null, at: first.details.at ?? null, stack: first.details.stack ?? null };
    return { ...result, process: undefined, dyld: undefined, ctx: undefined, t0: undefined, error: e, status: null, steps: 0, wallMs: performance.now() - (result.t0 ?? performance.now()),
      unresolved: [], notes: { flat: [], weak: [] }, events: [], tolerated: [], refused: [], sysctlMisses: [], signposts: [],
      diagnostics: { mode: result.mode ?? 'strict', platform: result.platform ?? null, libraries: [], libraryCounts: {}, unresolved: [], unresolvedTotal: 0, unresolvedByKind: [], missingHits: [], ignoredClasses: [], ignoredCategories: [], tolerantClasses: [], tolerantStubs: [], tolerantStubCalls: 0, tolerantStubsNotListed: 0,
        stop: { kind: 'internal', symbol: null, library: null, message: e.message.slice(0, 600), phase: 'report', image: null, at: e.details.at, stack: e.details.stack }, exitStatus: null, stoppedByEmbedder: false } };
  }
}
/** The last resort of launch()/launchSliced(): an exception before the run's record existed (bad options). Still a report, never a throw. */
function lastResort(error, options) {
  const result = { process: null, dyld: null, status: null, error: null, steps: 0, wallMs: 0, loadMs: 0, t0: performance.now(), engineReport: ENGINE_REPORT, phase: 'launch arguments', mode: options?.tolerant === true ? 'tolerant' : 'strict', platform: null };
  return finishSafe(result, error);
}
function finish(result, error) {
  if (error && !(error instanceof ProcessExit) && !(error instanceof StopRequested) && !(error instanceof APKError)) error = internalError(error, result);
  if (error instanceof ProcessExit) result.status = error.status;
  else if (error instanceof StopRequested) { result.stopped = true; result.stopHow = error.how; }
  else if (error) result.error = error;
  const { process, dyld, ctx } = result;
  result.wallMs = performance.now() - result.t0;
  if (process) result.steps = stepsOf(process);
  if (dyld) { result.unresolved = dyld.unresolvedSummary(); result.notes = dyld.notes ?? { flat: [], weak: [] }; result.events = dyld.events; }
  else { result.unresolved = []; result.notes = { flat: [], weak: [] }; result.events = []; }
  result.signposts = ctx?.signposts ?? [];
  result.tolerated = process?.tolerated ?? []; result.refused = process?.refused ?? []; result.sysctlMisses = [...(ctx?.sysctlMisses ?? [])];
  // a fault at a NULL (or near it): where the zero most likely came from; when it is certain, the stop message names it (macho/provenance.js)
  let prov = null; try { prov = provenance(process, dyld, result.error, ctx); } catch (e) { prov = { error: `provenance: ${e.message}` }; }
  if (prov?.named && result.error && !result.error.message.includes(prov.named)) result.error.message += `; ${prov.named}`;
  // the Swift runtime's failed symbolic reference through a NULL slot: the weak import it was, by name, ahead of the log messages (the stop message is cut at 600)
  if (result.error && dyld) { let w = null; try { w = weakSymbolicReference(dyld, [result.error.message, ctx?.crashMessage, ...(ctx?.logRecords ?? []).slice(-8).map(r => r.message)]); } catch { w = null; }
    if (w && !result.error.message.includes(w)) { const m = result.error.message, i = m.indexOf('; last log messages:'); result.error.message = i < 0 ? `${m}; ${w}` : `${m.slice(0, i)}; ${w}${m.slice(i)}`; } }
  if (process?.faultReportOn && result.error instanceof APKError && CRASH_KINDS.has(result.error.details?.kind)) {
    try { (result.error.details ??= {}).faultReport = process.faultReport(result.error); } catch (e) { result.error.details.faultReport = { text: `fault report failed: ${e.message}`, error: e.message }; }
  }
  result.diagnostics = diagnostics(result, process, dyld, error);
  result.diagnostics.provenance = prov;
  try { result.diagnostics.profile = profileReport(process); result.diagnostics.profileLines = profileLines(result.diagnostics.profile); } catch (e) { result.diagnostics.profile = null; result.diagnostics.profileLines = [`CPU profile: not read (${e.message})`]; }   // where the instructions went, at any end (macho/profile.js)
  try { result.diagnostics.apiCalls = apiAccountsReport(process); result.diagnostics.apiLines = apiAccountsLines(result.diagnostics.apiCalls); } catch (e) { result.diagnostics.apiCalls = null; result.diagnostics.apiLines = [`expensive calls: not read (${e.message})`]; }
  try { result.diagnostics.cgRaster = cgRasterReport(process); const l = cgRasterLines(result.diagnostics.cgRaster); if (l.length) result.diagnostics.apiLines = [...(result.diagnostics.apiLines.length ? result.diagnostics.apiLines : ['expensive calls (instructions include the calls a call made; each call is reported by the lab\'s own library, no guest code differs):']), ...l]; } catch (e) { result.diagnostics.cgRaster = null; }   // which path CoreGraphics' rasterizer ran (libsystem/cg-raster.js)   // how much work the expensive APIs did (macho/api-accounts.js)
  if (process) { try { result.diagnostics.memory = memoryCensus(process, { dyld }); } catch (e) { result.diagnostics.memory = { error: e.message }; } }   // where the guest memory went: read once here, never during the run (macho/memory-census.js)
  if (process && (result.stopped || result.error)) { try { result.diagnostics.threads = threadsReport(process, dyld); result.diagnostics.threadLines = threadsLines(result.diagnostics.threads);
    // the main thread waits and nothing progresses: the chain of waits and whether it is a deadlock or stall (macho/stall.js); the recent rate for the summary's busy line
    const recent = recentRate(process, stepsOf(process)); result.diagnostics.recent = recent; result.diagnostics.stall = stallReport(result.diagnostics.threads, { idle: result.idle ?? null, recent, minWaitMs: result.stallAfterMs ?? 5000 }); } catch (e) { result.diagnostics.threads = []; result.diagnostics.threadLines = [`threads at the stop: not read (${e.message})`]; } }   // every thread when the run ended without the app choosing to (macho/provenance.js)
  try { ctx?.saveContainer?.(); } catch (error) { result.containerError = error.message; }
  if (result.saveTranslationCache) { try { result.saveTranslationCache(); } catch (error) { result.translationCacheError = error.message; } delete result.saveTranslationCache; }
  delete result.ctx; delete result.t0;
  return result;
}
export const stepsOf = process => [...process.threads.threads.values()].reduce((sum, t) => sum + t.cpu.steps, 0);

/** Which launcher produced a report (the page prints it): a trace without it came from an older launch.js. */
export const ENGINE_REPORT = 'macho-report-3';
/**
 * What an app imports that the lab does not provide, found WITHOUT running it: the loader maps the app and its dependencies and binds every import (as a
 * launch does), then stops before any guest code. For the main executable and each image of the app's bundle (embedded frameworks, app extensions'
 * libraries), every unresolved import grouped by the library it names, split into functions, data and Objective-C classes, with counts; the system
 * images' own unresolved imports are listed apart. Strict mode stops at the first one used; this shows all of them at once (the page's "before Run" list).
 * Options as launch(): { executable, vfs, isDir, exists, identity, release, ... }. Returns { images: [{ image, inBundle, total, libraries: [{ library,
 * functions, data, classes }] }], total, unavailable } (unavailable: the libSystem families the lab does not provide by design, libsystem/unavailable.js).
 */
/**
 * Computes the pre-run import analysis directly from an already-loaded `process` and `dyld` (before initializers or guest code run), avoiding a second full
 * process and gigabyte-scale Arm64Memory allocation on large apps. Works identically in strict and tolerant modes.
 */
export function analyzeLoadedImports(p, dyld, { executable = dyld.main?.path, scanInstructions: doScan = false } = {}) {
  const wantBundle = img => img === dyld.main || img.path.startsWith(dyld.main.path.slice(0, dyld.main.path.lastIndexOf('/')) + '/');
  const weakMap = dyld.weakNullImports(wantBundle, { explain: false });
  const weakFirst = [];
  for (const libs of weakMap.values()) for (const e of libs.values()) if (e.first) weakFirst.push(e.first.symbol);
  if (p.unresolved.length || weakFirst.length) dyld.primeSymtabIndex(weakFirst);
  const kinds = dyld.unresolvedKinds(), main = dyld.main, bundle = main.path.slice(0, main.path.lastIndexOf('/'));
  const inBundle = short => { const img = dyld.images.find(i => i.shortName === short); return img ? img === main || img.path.startsWith(bundle + '/') : false; };
  const per = new Map();   // requester -> library -> { functions, data, classes }
  p.unresolved.forEach((u, i) => {
    if (u.derived) return;
    const kind = kinds.get(i) ?? 'data', name = kind === 'class' ? u.name.replace(/^_OBJC_(META)?CLASS_\$_/, '') : u.name;
    for (const r of u.requesters) {
      const libs = per.get(r) ?? per.set(r, new Map()).get(r), e = libs.get(u.library) ?? libs.set(u.library, { library: u.library, functions: [], data: [], classes: [], lookups: {} }).get(u.library);
      const list = kind === 'function' ? e.functions : kind === 'class' ? e.classes : e.data; if (!list.includes(name)) list.push(name);
      const how = u.lookups?.get(r); if (how) e.lookups[u.name] = how();   // how the loader looked it up: ordinal kind, library and file chosen, slice, export source, re-exports, symbol tables
    }
  });
  // In tolerant mode, directly imported missing ObjC classes (references > 0) are bound nil in tolerantClasses instead of unresolved; include them so the analysis matches strict mode.
  for (const t of p.tolerantClasses?.values() ?? []) {
    if (!(t.references > 0)) continue;
    const name = t.symbol.replace(/^_OBJC_(META)?CLASS_\$_/, '');
    for (const r of t.importers ?? []) {
      const libs = per.get(r) ?? per.set(r, new Map()).get(r), e = libs.get(t.library) ?? libs.set(t.library, { library: t.library, functions: [], data: [], classes: [], lookups: {} }).get(t.library);
      if (!e.classes.includes(name)) e.classes.push(name);
    }
  }
  const images = [...per].map(([image, libs]) => { const libraries = [...libs.values()].map(l => ({ ...l, functions: l.functions.sort(), data: l.data.sort(), classes: l.classes.sort() })).sort((a, b) => (b.functions.length + b.data.length + b.classes.length) - (a.functions.length + a.data.length + a.classes.length));
    return { image, inBundle: inBundle(image), total: libraries.reduce((a, l) => a + l.functions.length + l.data.length + l.classes.length, 0), libraries }; })
    .sort((a, b) => (b.inBundle - a.inBundle) || (a.image === main.shortName ? -1 : b.image === main.shortName ? 1 : b.total - a.total));
  // the weak imports nobody provides (dyld binds them to NULL; the virtual device's OS version makes the app's availability checks pass, so a call to one crashes): apart from the strong ones
  dyld.weakLookups(weakMap);
  const weakNull = [...weakMap].map(([image, libs]) => { const libraries = [...libs.values()].map(l => ({ library: l.library, functions: [...l.functions].sort(), data: [...l.data].sort(), classes: [...l.classes].sort(), ...(l.how ? { example: l.example, how: l.how } : {}) })).sort((a, b) => (b.functions.length + b.data.length + b.classes.length) - (a.functions.length + a.data.length + a.classes.length));
    return { image, inBundle: true, total: libraries.reduce((a, l) => a + l.functions.length + l.data.length + l.classes.length, 0), libraries }; }).sort((a, b) => (a.image === main.shortName ? -1 : b.image === main.shortName ? 1 : b.total - a.total));
  // options.scanInstructions: also decode every word of the app's own code sections (macho/insn-scan.js): the instructions the engine does not execute
  const instructions = doScan ? scanInstructions(p, dyld.images.filter(i => i === main || i.path.startsWith(bundle + '/'))) : null;
  // the Objective-C selectors the app's own images send that no loaded image implements (each one an unrecognized selector where it is sent)
  const selT0 = performance.now(), selectors = dyld.missingSelectors ? { list: dyld.missingSelectors(wantBundle), ms: 0 } : null; if (selectors) selectors.ms = performance.now() - selT0;
  dyld.symtabIndex = null;   // drop the transient symbol-table scan index once the analysis has been built
  return { executable, images, total: images.filter(i => i.inBundle).reduce((a, i) => a + i.total, 0), weakNull, weakNullTotal: weakNull.reduce((a, i) => a + i.total, 0), libraries: dyld.libraryStates?.() ?? [], instructions, selectors };
}
export function analyzeImports(options) {
  const result = { mode: 'analysis', steps: 0 };
  const s = prepare({ ...options, translate: false, thrownErrors: false }, result), dyld = s.dyld; dyld.loadMain(options.executable);
  const p = s.process;
  const out = analyzeLoadedImports(p, dyld, { executable: options.executable, scanInstructions: options.scanInstructions });
  return { ...out, ...(options.keepLoader ? { dyld, process: p } : {}) };   // keepLoader: the loaded process too (tools/exports-diff.mjs --binds reads the bound slots)
}
/** The analysis as text lines for the diagnostics summary. */
export function formatImportAnalysis(a, { limit = 12 } = {}) {
  const L = [`what the app imports that the lab does not provide (before running; strict mode stops at the first one used): ${a.total} in the app's own images`];
  for (const img of a.images) {
    L.push(`  ${img.image}${img.inBundle ? '' : ' (a system image)'}: ${img.total}`);
    for (const l of img.libraries) {
      const parts = [['functions', l.functions], ['data', l.data], ['classes', l.classes]].filter(([, v]) => v.length).map(([k, v]) => `${v.length} ${k} (${v.slice(0, limit).join(' ')}${v.length > limit ? ' ...' : ''})`);
      L.push(`    ${l.library}: ${parts.join('; ')}`);
      // how each data symbol (the ones whose first access faults) was looked up, then the others up to the limit
      const named = Object.entries(l.lookups ?? {}).sort(([a], [b]) => l.data.includes(b) - l.data.includes(a)).slice(0, limit);
      for (const [sym, how] of named) L.push(`      ${sym}: ${how}`);
    }
  }
  if (a.weakNull?.length) {   // weak imports nobody provides: bound NULL, listed apart from the strong ones above
    L.push(...formatWeakNull(a.weakNull, a.weakNullTotal ?? a.weakNull.reduce((n, i) => n + i.total, 0), { limit }));
  }
  return L;
}
/** The weak imports bound NULL as text lines (the page formats its own copy, lab-ui/page/diagnostics-summary.mjs importAnalysisLines). */
function formatWeakNull(weakNull, total, { limit = 12 } = {}) {
  const L = [`weak imports bound NULL (nobody provides them; dyld leaves a missing weak import NULL, and the device reports iOS 27.2, so the app's availability checks pass: a function is a crash when called, data reads NULL): ${total} in the app's own images`];
  for (const img of weakNull) {
    L.push(`  ${img.image}: ${img.total}`);
    for (const l of img.libraries) {
      const parts = [['functions (crash if called)', l.functions], ['data (read as NULL)', l.data], ['classes (nil)', l.classes]].filter(([, v]) => v.length).map(([k, v]) => `${v.length} ${k} (${v.slice(0, limit).join(' ')}${v.length > limit ? ' ...' : ''})`);
      L.push(`    ${l.library}: ${parts.join('; ')}`);
      if (l.how) L.push(`      ${l.example}: ${l.how}`);   // how the first one was looked up (as an unresolved import's report)
    }
  }
  return L;
}
export function launch(options) {
  try { return launchInner(options); } catch (error) { return lastResort(error, options); }
}
function launchInner(options) {
  const result = { process: null, dyld: null, status: null, error: null, steps: 0, wallMs: 0, loadMs: 0, t0: performance.now(), engineReport: ENGINE_REPORT };
  try {
    beforeLoading(options, result);
    const { entry, mainArgs } = start(options, result);
    result.entered = true; const status = Number(BigInt.asIntN(32, result.process.call(entry, mainArgs)));
    result.ctx.runExitHandlers(result.process);
    result.status = status;
    return finishSafe(result, null);
  } catch (error) { return finishSafe(result, error); }
}

/** A macrotask turn that lets a Worker's message queue run (MessageChannel: no 4 ms clamp as nested timers have). */
export function makeYield() {
  const { port1, port2 } = new MessageChannel(); let resolve = null;
  port1.onmessage = () => { const r = resolve; resolve = null; r?.(); };
  return () => new Promise(r => { resolve = r; port2.postMessage(0); });
}

/** Snapshot of a paused ARM64 thread for an interactive debugger (breakpoints, single-stepping, fatal traps). */
export function debugSnapshot(process, dyld, thread, reason, error = null) {
  const cpu = thread.cpu, mem = process.memory, pc = Number(cpu.pc), lr = Number(cpu.x[30]), fp = Number(cpu.x[29]);
  const readCString = (addr) => {
    if (!Number.isSafeInteger(addr) || addr < 0x10000 || addr >= 0x7f0000000000) return null;
    try {
      let s = '';
      for (let i = 0; i < 64; i++) {
        const b = mem.u8[addr + i];
        if (b === undefined) return null;
        if (b === 0) return s.length >= 2 ? s : null;
        if (b < 0x20 || b > 0x7e) return null;
        s += String.fromCharCode(b);
      }
      return s.length >= 2 ? `${s}…` : null;
    } catch { return null; }
  };
  const annotate = (val) => {
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num < 0x1000) return '';
    if (dyld?.imageAt(num)) return process.describe(num);
    const str = readCString(num);
    return str ? JSON.stringify(str) : '';
  };
  const registers = [];
  for (let i = 0; i <= 30; i++) {
    const v = BigInt.asUintN(64, cpu.x[i]);
    registers.push({ name: i === 29 ? 'x29 (fp)' : i === 30 ? 'x30 (lr)' : `x${i}`, hex: `0x${v.toString(16).padStart(16, '0')}`, note: annotate(v) });
  }
  const sp = BigInt.asUintN(64, BigInt(cpu.sp));
  registers.push({ name: 'sp', hex: `0x${sp.toString(16).padStart(16, '0')}`, note: '' });
  registers.push({ name: 'pc', hex: `0x${BigInt(pc).toString(16).padStart(16, '0')}`, note: process.describe(pc) });
  const backtrace = [{ index: 0, addr: `0x${pc.toString(16)}`, where: process.describe(pc) }];
  if (lr > 0x1000 && lr !== pc && dyld?.imageAt(lr)) backtrace.push({ index: 1, addr: `0x${(lr - 4).toString(16)}`, where: process.describe(lr - 4) });
  let curFp = fp;
  for (let i = 0; i < 16 && curFp > 0x1000; i++) {
    let next, ret;
    try { next = mem.readPtr(curFp); ret = mem.readPtr(curFp + 8); } catch { break; }
    if (!ret || !dyld?.imageAt(ret)) break;
    backtrace.push({ index: backtrace.length, addr: `0x${(ret - 4).toString(16)}`, where: process.describe(ret - 4) });
    if (next <= curFp) break;
    curFp = next;
  }
  const bps = mem.debugger?.breakpoints;
  const disasm = [];
  for (let at = pc - 16; at <= pc + 40; at += 4) {
    if (at < 0) continue;
    let w;
    try { w = mem.readU32(at); } catch { continue; }
    const isBrk = ((w & 0xffe0001f) >>> 0) === 0xd4200000;
    const text = isBrk ? `brk #${(w >>> 5) & 0xffff}` : decode(w, at).text;
    disasm.push({ addr: `0x${at.toString(16)}`, num: at, where: process.describe(at), text, current: at === pc, hasBreakpoint: !!bps?.has(at) });
  }
  return {
    reason,
    tid: thread.tid,
    main: !!thread.main,
    threadName: thread.name ?? null,
    pc: `0x${pc.toString(16)}`,
    pcNum: pc,
    where: process.describe(pc),
    error: error?.message ?? null,
    canParkThread: !thread.main,
    registers,
    backtrace,
    disasm,
  };
}

/**
 * launch() with main running in slices: options as launch() plus yieldNow() (default makeYield(); in Node a setImmediate turn), shouldStop() -> boolean checked
 * between slices, onLoaded({ process, dyld, loadMs }) before any guest code runs, onProgress({ steps, wallMs }) at most every progressMs, stopFlag (Int32Array on a
 * SharedArrayBuffer; non-zero stops the guest at the next 2^20-instruction heartbeat), sliceMs (target slice length, default 25; activeSliceMs, default 10, while process.inputActive?.() is true), waitForEmbedder() -> Promise
 * (called when the main thread waits only for the embedder, process.waitForEmbedder: resolve it once an event was posted; without it the loop re-checks every sliceMs).
 * Returns launch()'s record plus { stopped, slices, maxSliceMs, waits, idleMs }. Initializers and the guest's calls into the lab and back run inside one slice.
 */
export async function launchSliced(options) {
  try { return await launchSlicedInner(options); } catch (error) { return lastResort(error, options); }
}
async function launchSlicedInner(options) {
  const result = { process: null, dyld: null, status: null, error: null, stopped: false, steps: 0, wallMs: 0, loadMs: 0, slices: 0, maxSliceMs: 0, waits: 0, idleMs: 0, t0: performance.now(), engineReport: ENGINE_REPORT };
  try {
  beforeLoading(options, result); if (options.stallAfterMs !== undefined) result.stallAfterMs = options.stallAfterMs;   // macho/stall.js (tests shorten it)
  const { yieldNow = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r)) : makeYield(),
    shouldStop = () => false, onProgress = () => {}, progressMs = 400, sliceMs = 25 } = options;
    // fetchImage(path) -> Promise: the embedder brings one file's bytes when the loader reaches it (and fetchImage.prefetch?.(paths) hears which files come
    // next), so it need not hold every library before the launch; the loader maps each one and releases its bytes (NOTES-FOR-LAB-UI.md)
    const s = prepare(options, result); result.phase = null; s.sliced = true;
    const earlyTier = s.process.memory.tier;
    if (earlyTier) {
      earlyTier.moduleCache = options.translationCache?.moduleCache ?? null;
      earlyTier.cacheBuild = typeof options.translationCache?.build === 'string' && options.translationCache.build ? options.translationCache.build : null;   // the lab build in the app cache's key (engine/translate.js cacheKey)
      earlyTier.compiledModules = options.compiledModules ?? options.translationCache?.compiledModules ?? null;
      if (options.compilerPool) earlyTier.setCompilerPool?.(options.compilerPool);
      if (options.prewarmPool) earlyTier.setPrewarmPool?.(options.prewarmPool);
    }
    if (typeof options.systemTranslationCache?.ready === 'function') importAppCache(s, result);
    if (options.systemTranslationCache?.loadNow && earlyTier && !s.process.memory.shared && !(result.translationCacheRegions > 0 && !options.systemTranslationCache.warm)) {
      const bundleDir = options.executable.slice(0, options.executable.lastIndexOf('/'));
      const early = s.earlySysCache = { paths: new Set(), mapped: new Map(), offered: 0, images: 0, regions: 0, rejected: [], loadMs: 0, active: true, batches: 0 };
      const tryEarly = (img, blob) => {
        if (!early.active || !blob || !img?.m?.uuid || img.main || early.paths.has(img.path)) return;
        const ex = (img.segments ?? []).filter(sg => (sg.initprot & 4) !== 0 && (sg.initprot & 2) === 0 && sg.address !== undefined);
        if (!ex.length) return;
        early.paths.add(img.path); early.offered++;
        const t1 = performance.now(), startOrder = earlyTier.sysOrder?.length ?? 0;
        const rep = earlyTier.importSystemCache([{ uuid: img.m.uuid, path: img.path, base: img.base, textStart: Math.min(...ex.map(sg => sg.address)), textEnd: Math.max(...ex.map(sg => sg.address + sg.vmsize)), blob }]);
        early.loadMs += performance.now() - t1;
        early.images += rep.images; early.regions += rep.regions;
        if (rep.rejected.length) early.rejected.push(...rep.rejected);
        const maxEarly = Math.max(0, tierTuning.bootPrefetchBatches ?? 0);
        if (rep.regions > 0 && early.batches < maxEarly) {
          const want = rep.regions >= 2000 ? 3 : rep.regions >= 1000 ? 2 : 1;
          const b = Math.min(want, maxEarly - early.batches);
          early.batches += b;
          earlyTier.prefetchEarlySystem?.(startOrder, b);
        }
      };
      const prevOnMapped = s.dyld.onMapped;
      s.dyld.onMapped = (img, dyld) => {
        prevOnMapped?.(img, dyld);
        if (!early.active || img.main || !img.m?.uuid || (bundleDir && img.path.startsWith(bundleDir + '/'))) return;
        const canon = options.systemTranslationCache.canon ? options.systemTranslationCache.canon(img.path) : img.path;
        early.mapped.set(canon, img);
        let blob = null; try { blob = options.systemTranslationCache.loadNow(img) ?? null; } catch { blob = null; }
        if (blob) tryEarly(img, blob);
      };
      options.systemTranslationCache.onBlob?.((canonPath, blob) => {
        const img = early.mapped.get(canonPath);
        if (img) tryEarly(img, blob);
      });
    }
    const main = options.fetchImage ? await s.dyld.loadMainStreaming(options.executable, options.fetchImage) : s.dyld.loadMain(options.executable);
    if (s.earlySysCache) { s.earlySysCache.active = false; options.systemTranslationCache?.onBlob?.(null); }
    // fetchImage.settled?.(): the embedder's reads started beside the images that the loader reads synchronously once guest code runs (the page: each image's
    // symbol sidecar, which dladdr and the traced initializer names read), awaited here so none of them becomes a synchronous read
    if (typeof options.fetchImage?.settled === 'function') await options.fetchImage.settled();
    if (typeof options.translationCache?.ready === 'function') await options.translationCache.ready();
    // the system translation cache's ready() hears how many regions the app's own cache brought (imported here first): a warm app cache already holds the regions
    // its last run used, the shipped ones among them, so the embedder may leave the shipped cache out ({ skipped: reason }) instead of fetching and importing it
    if (typeof options.systemTranslationCache?.ready === 'function') {
      importAppCache(s, result);
      const answer = await options.systemTranslationCache.ready({ appCacheRegions: result.translationCacheRegions ?? 0 });
      if (typeof answer?.skipped === 'string') s.systemSkipped = answer.skipped;
    }
    s.deferInitializers = true;
    const initCtx = finishStart(s, main, result);
    const process = result.process, dyld = result.dyld, cpu = process.cpu, threads = process.threads, mainRecord = threads.current;
    const tier = process.memory.tier;
    // Kick off initial cache prefetch and drain any already-ready Wasm modules before _objc_init & initializers run (non-blocking).
    if (tier?.asyncCompile) {
      if (tier.persistedOrder?.length) {
        tier.activateCachedAppModules?.();
        tier.prefetchCache?.(0);
      } else if (tier.sysOrder?.length) {
        const nBoot = tier.sysOrder.length >= 512 ? Math.max(0, tierTuning.bootPrefetchBatches ?? 0) : Math.max(1, tierTuning.prefetchBatches ?? 1);
        if (nBoot > 0) tier.prefetchSystemCache?.(0, nBoot);
      }
      if (tier.readyModules?.length) tier.drainReady?.();
    }
    for (const img of dyld.libSystemImages) dyld.runInitializers(img);
    dyld.at('initializers', initCtx.objc ?? main);
    if (initCtx.objc) {
      const init = dyld.lookupIn(initCtx.objc, '__objc_init');
      if (init === null) throw new APKError('libobjc.A.dylib does not export _objc_init', { kind: 'dyld-objc' });
      if (dyld.verbose) s.log(`libSystem initializer: _objc_init at ${process.describe(init)}`);
      process.call(init, []);
      for (const ready of s.ctx.objcReady ?? []) ready(process);
    }
    if (tier?.asyncCompile && ((tier.inFlightCompiles ?? 0) > 0 || (tier.readyModules?.length ?? 0) > 0)) {
      await yieldNow();
      tier.drainReady?.();
    } else {
      tier?.drainReady?.();
    }
    dyld.runInitializers(main);
    tier?.drainReady?.();
    const entry = main.base + main.m.entryoff, mainArgs = [initCtx.argv.length, initCtx.argvArr, initCtx.envp, initCtx.apple];
    s.log(dyld.verbose ? `dyld: calling main at ${process.describe(entry)}` : `dyld: calling main at 0x${entry.toString(16)}`);
    process.profiler?.setBase('engine');
    // shorter slices while the embedder reports input in flight (process.inputActive(), set by the host bridge): input posted from the page is seen only between slices, so a short slice is the
    // delivery latency; back to sliceMs when idle. With cross-origin isolation, an 8-byte stopFlag also carries an immediate inputSignal in slot 1.
    const activeSliceMs = Math.min(sliceMs, options.activeSliceMs ?? 10);
    const inputFlag = options.stopFlag && options.stopFlag.length >= 2 ? options.stopFlag : undefined;
    cpu.inputFlag = inputFlag;
    const headlessFast = options.headlessRender === true;
    const HEADLESS_FAST_VIRTUAL_MS = 6500, HEADLESS_FAST_CPU_MS = 600;
    let fastVirtualMs = 0, fastCpuStart = 0;
    const sliceNow = () => (process.inputActive?.() ? activeSliceMs : sliceMs);
    if (!tier?.asyncCompile) tier?.enableAsyncCompile?.();
    threads.mainSuspendable = true;   // engine/threads.js: a wait of the main thread at the top of its own run returns BLOCKED (retried) instead of driving the others itself
    // a host-timed clock (hybrid, or none): the other threads get slices of host time, the main thread's wait ends a pass as soon as it is over, and between the
    // main thread's own slices the others get a quarter of the engine (OTHERS_SHARE); a virtual clock keeps fixed slices and full passes (engine/threads.js runOthers)
    const adaptive = threads.adaptiveSlices = !process.clock || process.clock.hybrid === true, OTHERS_SHARE = 0.25;
    result.entered = true; const saved = cpu.beginCall(entry, mainArgs, {});
    const dbg = process.memory.debugger ?? null;
    const tempBreakpoints = new Set();
    const clearTempBreakpoints = () => { if (!dbg?.breakpoints || !tempBreakpoints.size) return; for (const a of tempBreakpoints) dbg.breakpoints.delete(a); tempBreakpoints.clear(); };
    const handleDebugStop = async (thread, reason, error = null) => {
      clearTempBreakpoints();
      if (!dbg?.onPause) {
        if (error) throw error;
        return 'continue';
      }
      const action = await dbg.onPause(debugSnapshot(process, dyld, thread, reason, error));
      if (shouldStop() || action?.cmd === 'stop') throw new StopRequested('debugger');
      const tcpu = thread.cpu;
      if (action?.cmd === 'park-thread' && !thread.main) {
        thread.state = 'done'; tcpu.tier?.detach(tcpu);
        const info = { tid: thread.tid, threadName: thread.name ?? null, pc: Number(tcpu.pc), imm: error?.details?.imm ?? null, where: process.describe(Number(tcpu.pc)), caller: Number(tcpu.x[30]) ? process.describe(Number(tcpu.x[30]) - 4) : null, message: error?.message ?? 'parked by debugger' };
        (process.parkedTraps ??= []).push(info);
        process.onTrapParked?.(info, error);
        return 'parked';
      }
      if (action?.cmd === 'skip') {
        tcpu.pc = Number(tcpu.pc) + 4;
        tcpu.skipBreakpointAt = tcpu.pc;
        return 'continue';
      }
      if (action?.cmd === 'step-over') {
        let word = 0;
        try { word = process.memory.readU32(Number(tcpu.pc)); } catch {}
        const isCall = ((word & 0xfc000000) >>> 0) === 0x94000000 || ((word & 0xfffffc1f) >>> 0) === 0xd63f0000;
        if (isCall && dbg.breakpoints) {
          const nextPc = Number(tcpu.pc) + 4;
          if (!dbg.breakpoints.has(nextPc)) { dbg.breakpoints.add(nextPc); tempBreakpoints.add(nextPc); }
          tcpu.skipBreakpointAt = Number(tcpu.pc);
          return 'continue';
        }
        tcpu.singleStep = true;
        tcpu.skipBreakpointAt = Number(tcpu.pc);
        return 'step';
      }
      if (action?.cmd === 'step-out') {
        const retPc = Number(tcpu.x[30] & 0x00ffffffffffffffn);
        if (retPc >= 0x100000000 && dbg.breakpoints && !dbg.breakpoints.has(retPc)) {
          dbg.breakpoints.add(retPc);
          tempBreakpoints.add(retPc);
        }
        tcpu.skipBreakpointAt = Number(tcpu.pc);
        return 'continue';
      }
      if (action?.cmd === 'run-to') {
        const targetPc = Number(action.pc);
        if (Number.isFinite(targetPc) && targetPc >= 0x100000000 && dbg.breakpoints && !dbg.breakpoints.has(targetPc)) {
          dbg.breakpoints.add(targetPc);
          tempBreakpoints.add(targetPc);
        }
        tcpu.skipBreakpointAt = Number(tcpu.pc);
        return 'continue';
      }
      if (action?.cmd === 'step') {
        tcpu.singleStep = true;
        tcpu.skipBreakpointAt = Number(tcpu.pc);
        return 'step';
      }
      tcpu.skipBreakpointAt = Number(tcpu.pc);
      return 'continue';
    };
    const drainBgDebug = async () => {
      while (threads.debugStop) {
        const stop = threads.debugStop; threads.debugStop = null;
        const act = await handleDebugStop(stop.thread, stop.reason, stop.error ?? null);
        if (act === 'step') {
          const r = threads.slice(stop.thread);
          if (r !== 'debug') break;
        }
      }
    };
    let budget = 100000, lastProgress = performance.now(), lastYield = performance.now();
    // where the wall time of the run goes, between any two readings (the embedder's frame timeline reads process.sched at each frame): the main thread's
    // slices, the other threads' turns, the host time slept while every thread waited, the turns given to the embedder's message loop, the tier's work between slices
    const acct = process.sched = { runMs: 0, othersMs: 0, idleMs: 0, yieldMs: 0, tierMs: 0, warmMs: 0, slices: 0, idles: 0, yields: 0 };
    // the idle warm-up (engine/translate.js tierTuning.idleWarm): while every thread waits and the app is in its event loop, a short turn of translating the code the
    // interaction keeps reaching, in place of that much of the sleep. The host time it takes passes for the guest as the sleep would (hybrid clock: idle), and the
    // embedder's messages are served after each turn (an input waits at most one turn longer).
    const idleWarm = (ms) => { const w0 = performance.now(); tier.idleWork(ms); const dt = performance.now() - w0; acct.warmMs += dt; result.idleMs += dt; if (process.clock?.hybrid) process.clock.idle(dt); };
    const runOthers = (...a) => { const t = performance.now(); try { return threads.runOthers(...a); } finally { acct.othersMs += performance.now() - t; } };
    const prof = process.profiler?.time ? process.profiler : null, idle = async (promise) => { const t = performance.now(); prof?.setBase('idle'); try { return await promise; } finally { prof?.setBase('engine'); acct.idleMs += performance.now() - t; acct.idles++; } };   // the time profile's outside buckets (macho/profile.js)
    const mainSafeForJobs = () => mainRecord.state === 'waiting' && (mainRecord.external === true || mainRecord.embedderWait === true || mainRecord.what === 'a sleep');
    const drainMainThreadJobs = () => {
      const q = process.mainThreadJobs;
      // Never inject guest calls on the main thread while it was preempted mid-slice or blocked on a user-space lock
      // (could recursively re-enter libobjc _runtimeLock, malloc, NSUserDefaults or sqlite3 locks).
      if (!q?.length || !mainSafeForJobs()) return false;
      let ranAny = false;
      const savedCurrent = threads.current;
      const savedActive = process.activeCpu;
      threads.current = mainRecord;
      process.activeCpu = cpu;
      try {
        while (q.length) {
          const job = q.shift();
          ranAny = true;
          try { job.resolve(job.fn(process)); } catch (err) { job.reject(err); }
        }
      } finally {
        threads.current = savedCurrent;
        process.activeCpu = savedActive;
      }
      return ranAny;
    };
    const turn = async (mustYield = true) => {
      const ty0 = performance.now(); tier?.flushBgQueue?.(); const ty1 = performance.now();
      if (mustYield) {
        if (inputFlag !== undefined) Atomics.store(inputFlag, 1, 0);
        prof?.setBase('events'); try { await yieldNow(); } finally { prof?.setBase('engine'); }
        tier?.bumpSliceEpoch?.();
        fastVirtualMs = 0; fastCpuStart = 0;
      }
      const ty2 = performance.now(); tier?.drainReady?.(); tier?.maybeCompact?.();
      const nowT = performance.now();
      if (mustYield) { lastYield = nowT; acct.yieldMs += ty2 - ty1; acct.yields++; }
      acct.tierMs += ty1 - ty0 + (nowT - ty2);
      if (shouldStop()) throw new StopRequested('message');
      drainMainThreadJobs();
      if (nowT - lastProgress >= progressMs) { lastProgress = nowT; onProgress({ steps: stepsOf(process), wallMs: nowT - result.t0 }); }
    };
    const pace = process.clock?.paced === true ? () => process.clock.calibrate(performance.now()) : () => {};   // clock 'paced' (engine/clock.js calibrate)
    for (;;) {
      tier?.drainReady?.(); pace();
      sampleProgress(process, stepsOf(process));   // the recent instruction rate (macho/stall.js)
      process.signals?.deliver(process, mainRecord);   // a signal another thread sent to the main thread: its handler runs before the slice (libsystem/signals.js)
      let outcome, dt = 0;
      const s0 = performance.now(); schedRuns(mainRecord, s0);   // the run's report: how long main was runnable before this slice (engine/threads.js)
      const sliceBudget = process.inputActive?.() ? Math.min(budget, 500000) : budget;
      try {
        outcome = cpu.run(RETURN_SENTINEL, sliceBudget);
        dt = performance.now() - s0; acct.runMs += dt; acct.slices++;
        if (process.schedTrace && dt > 3) process.schedTrace(`main slice ${dt.toFixed(1)} ms, ${outcome}, ${stepsOf(process)} steps so far`);
      } catch (err) {
        if (err?.details?.kind === 'arm64-brk' && (process.fatalTrapMode === 'pause' || process.fatalTrapMode === 'park') && dbg?.onPause) {
          cpu.pc = err.details.pc;
          await handleDebugStop(mainRecord, 'fatal-trap', err);
          continue;
        }
        throw err;
      }
      result.slices++; result.maxSliceMs = Math.max(result.maxSliceMs, dt);
      if (outcome === 'done') break;
      if (outcome === 'breakpoint' || outcome === 'step' || outcome === 'pause') {
        await handleDebugStop(mainRecord, outcome, null);
        continue;
      }
      if (outcome === 'blocked') {   // the main thread waits: the other threads run until its wait can end
        result.waits++;
        const due = () => threads.now() >= Math.min(mainRecord.deadline ?? Infinity, mainRecord.wakeAt?.() ?? Infinity) || mainRecord.ready?.() === true || threads.signalFor(mainRecord);
        for (let first = true; first || !due(); first = false) {   // the others get a turn at least once: a timer already due (wakeAt in the past) is served by another thread
          sampleProgress(process, stepsOf(process)); pace();
          const ran = adaptive ? runOthers(mainRecord, first ? { rotate: true } : { until: due }) : runOthers(mainRecord);   // the first pass is whole and rotates cursor (see above)
          if (ran === 'debug') { await drainBgDebug(); continue; }
          if (due()) break;
          // the only progress was on parallel Workers (every thread that can run is on one, the rest wait): the engine waits for a Worker to finish, at most
          // until the embedder's next turn, instead of passing over the threads again and again (guest-thread-pool.mjs waitCompletion)
          if (ran && adaptive && !threads.ranHere && threads.parallelPool?.waitCompletion) {
            const left = sliceNow() - (performance.now() - lastYield);
            if (left > 0) { prof?.setBase('parallel'); try { threads.parallelPool.waitCompletion(Math.min(left, 5)); } finally { prof?.setBase('engine'); } }
          }
          if (!ran) {
            if (dbg?.pauseRequested) { dbg.pauseRequested = false; await handleDebugStop(mainRecord, 'pause', null); continue; }
            if (drainMainThreadJobs()) break;
            const timer = Math.min(mainRecord.deadline ?? Infinity, mainRecord.wakeAt?.() ?? Infinity, threads.nextTimer(mainRecord));
            // a thread waits for the embedder (process.waitForEmbedder: the main thread or any other, e.g. a dispatch worker in a host transport's next()): the
            // embedder gets the turn until it posts something, or until the next timer when one is due sooner; nothing is a deadlock while the embedder can wake a thread
            const embedder = threads.embedderWaiting();
            // the main thread sleeps until the embedder's poll timer (libsystem/dispatch.js dispatchEmbedderWait: a host event loop told "nothing yet"): an event the
            // embedder posts meanwhile brings that timer forward (dispatchEmbedderWake), so the sleep below also ends when the embedder posts something
            const wakeable = embedder || process.ctx?.dispatchEmbedderPollArmed?.() === true;
            if (wakeable && tier?.bootPrefetchActive) tier.bootPrefetchActive = false;
            if (wakeable && tier?.idleArm !== undefined && tier.idleWarmOn === false) tier.idleArm();
            if (timer === Infinity && embedder) {
              if (!process.userInteracting?.() && !process.inputActive?.() && tier?.idleQueue?.length > 0 && tier.idleWarmOn === true) { idleWarm(8); await turn(); continue; }
              const t2 = performance.now(); await idle(options.waitForEmbedder ? options.waitForEmbedder() : new Promise(r => setTimeout(r, sliceMs))); result.idleMs += performance.now() - t2;
              if (process.clock?.hybrid) process.clock.idle(performance.now() - t2);   // idle: host time passes for the guest too
              if (shouldStop()) throw new StopRequested('message'); continue;
            }
            if (timer === Infinity) {
              // nothing can run and no timer is due. If some wait can be ended from outside the guest (a Mach message, dispatch work, a semaphore, an embedder
              // event), the process is idle, as a device process idles until it is killed: the launcher hands the turn to the embedder and stays alive until it
              // posts something or stops the run. If every wait is one only another guest thread could end (a mutex, a condition, a join), it is a deadlock.
              const waits = [...threads.threads.values()].filter(t => t.state === 'waiting').map(t => ({ t, what: typeof t.what === 'function' ? t.what() : t.what }));
              if (waits.some(w => w.t.external || w.t.embedderWait)) {
                result.idle = { since: performance.now() - result.t0, waits: waits.map(w => `${w.t.main ? 'main' : `thread ${w.t.tid}`}: ${w.what}`) };
                const t2 = performance.now(); await idle(options.waitForEmbedder ? Promise.race([options.waitForEmbedder(), new Promise(r => setTimeout(r, 250))]) : new Promise(r => setTimeout(r, sliceMs))); result.idleMs += performance.now() - t2;
                if (process.clock?.hybrid) process.clock.idle(performance.now() - t2);
                if (shouldStop()) throw new StopRequested('message'); continue;
              }
              const what = waits.map(w => `${w.t.main ? 'main' : `thread ${w.t.tid}`} on ${w.what}`).join('; ');
              throw new APKError(`ARM64 native code waits (${what}) and no other native thread can make progress (deadlock: every wait is one only another guest thread could end)`, { kind: 'arm64-threads', wait: what });
            }
            if (process.clock?.hybrid) {   // hybrid: every thread waits for a time, so the host's time passes for the guest until the timer (or an embedder event)
              const rem = timer - process.clock.peek(), ms = Math.max(0, Math.min(rem, sliceMs));
              // Headless virtual-clock fast-forward: skip pure guest timer sleeps (non-wakeable waits, no debugger/parallel threads) up to bounded virtual/wall budgets.
              if (headlessFast && !wakeable && rem > 0 && !dbg?.pauseRequested && !(dbg?.breakpoints?.size > 0) && !(threads.parallelPool?.active > 0) && !process.inputActive?.()) {
                const nowFast = performance.now();
                if (fastCpuStart === 0) fastCpuStart = nowFast;
                if (fastVirtualMs + rem <= HEADLESS_FAST_VIRTUAL_MS && nowFast - fastCpuStart < HEADLESS_FAST_CPU_MS) {
                  process.clock.advanceTo(timer);
                  fastVirtualMs += rem;
                  if (nowFast - lastYield >= sliceNow()) await turn();
                  if (shouldStop()) throw new StopRequested('message');
                  continue;
                }
              }
              if (rem >= 60 && !process.userInteracting?.() && !process.inputActive?.() && tier?.idleQueue?.length > 0 && tier.idleWarmOn === true) { const tw = performance.now(); idleWarm(Math.min(6, ms / 2)); process.clock.idle(performance.now() - tw); await turn(); continue; }
              const t2 = performance.now();
              let tid = null;
              const sleep = new Promise(r => { tid = setTimeout(() => { tid = null; r(); }, ms); });
              if (process.schedTrace) process.schedTrace(`idle ${ms.toFixed(1)} ms: ${[...threads.threads.values()].filter(t => t.state === 'waiting').map(t => `${t.main ? 'main' : `thread ${t.tid}`}: ${typeof t.what === 'function' ? t.what() : t.what}`).join('; ').slice(0, 300)} (wakeable ${wakeable})`);   // a debugging embedder's timeline (lab-ui bridge.mjs ?engine-query=frametl=1)
              await idle(wakeable && options.waitForEmbedder ? Promise.race([sleep, options.waitForEmbedder()]).finally(() => { if (tid !== null) { clearTimeout(tid); tid = null; } }) : sleep); const dt = performance.now() - t2; result.idleMs += dt;
              // the whole host time slept passes for the guest, also past the timer: a browser's timer comes late (4 ms at least once nested, more in a busy page),
              // and cutting the idle time at the timer lost that lateness at every wait. With threads that wait a millisecond or two at a time (a runtime's
              // timer and helper threads) the guest's clock then ran several times slower than the host's: a 16 ms frame timer took 120 ms, and every
              // timer, animation and timeout of an interaction stretched the same way. The timer is late as on a loaded device, never early.
              process.clock.idle(dt); if (shouldStop()) throw new StopRequested('message'); continue;
            }
            if (process.clock) { process.clock.advanceTo(timer); if (performance.now() - lastYield >= sliceNow()) await turn(); continue; }   // a virtual clock jumps to the timer (the host does not sleep)
            const ms = Math.max(0, Math.min(timer - threads.now(), sliceMs)), t3 = performance.now();
            let tid = null;
            const sleep = new Promise(r => { tid = setTimeout(() => { tid = null; r(); }, ms); });
            await idle(wakeable && options.waitForEmbedder ? Promise.race([sleep, options.waitForEmbedder()]).finally(() => { if (tid !== null) { clearTimeout(tid); tid = null; } }) : sleep); result.idleMs += Math.min(ms, performance.now() - t3); if (shouldStop()) throw new StopRequested('message');
          } else if (performance.now() - lastYield >= sliceNow()) await turn();
        }
        drainMainThreadJobs();
        mainRecord.state = 'running'; mainRecord.embedderWait = false; result.idle = null; schedWoken(mainRecord);
        if (performance.now() - lastYield >= sliceNow()) await turn();
        continue;
      }
      if (outcome !== 'yield') throw new APKError(`ARM64 interpreter: the main thread's call ended as '${outcome}' (pc 0x${cpu.pc.toString(16)})`, { kind: 'arm64-threads' });
      if (!process.clock || process.clock.hybrid) { const boot = tier?.bootPrefetchActive === true, sl = boot ? Math.max(sliceNow(), 60) : sliceNow(), cap = boot ? 16e6 : 4e6, growFast = boot ? 4 : 2.5; budget = dt < sl * 0.25 ? Math.min(Math.floor(budget * growFast), cap) : dt < sl * 0.6 ? Math.min(Math.floor(budget * 1.5), cap) : dt > sl * 1.4 ? Math.max(Math.floor(budget * 0.65), 20000) : budget; }   // a virtual clock keeps the slice fixed: how the threads interleave then does not depend on the host's speed
      mainRecord.readySince = performance.now();   // preempted at the end of its slice: runnable until its next one
      const bootGap = tier?.bootPrefetchActive === true && (tier.inFlightCompiles ?? 0) === 0 && (tier.readyModules?.length ?? 0) === 0 ? 35 : 0;
      const inputPending = inputFlag !== undefined && Atomics.load(inputFlag, 1) !== 0;
      await turn(inputPending || !bootGap || performance.now() - lastYield >= bootGap);
      if ((adaptive ? runOthers(mainRecord, { engineMs: sliceNow() * OTHERS_SHARE }) : runOthers(mainRecord)) === 'debug') await drainBgDebug();   // the other threads get a turn between the main thread's slices too (a worker an embedder event just woke runs while main computes)
    }
    const status = Number(BigInt.asIntN(32, cpu.endCall(saved)));
    result.ctx.runExitHandlers(process);
    result.status = status;
    return finishSafe(result, null);
  } catch (error) { return finishSafe(result, error); }
}
