// The binary engine's Worker: runs the dropped app's own arm64 code on the lab's AArch64 engine (runtime/engine), through the Mach-O loader (runtime/macho) and the lab's libSystem
// (runtime/libsystem), over the system image fetched on demand (sysimage.mjs). It speaks the page's engine protocol (page/engine-api.mjs):
//   page -> worker  { id, op, args }  op: available loadApp start setDevice setEnvironment pointer wheel key vsync stop
//   worker -> page  { event, data }   log (an entry or an array of entries) diagnostics exit state images trace report heartbeat (a snapshot, at most every second); `frame` is never sent: nothing here draws yet (see README.md)
// Honest by construction: what the engine cannot do stops the run by name (an unresolved symbol, an unsupported instruction) and that stop is the 'exit' event's message.
// trace and log lines are batched for 30 ms; a message that tells the page what the app did (a frame, the exit, the report) must not overtake the lines written before it (the first frame arrived before
// "app lifecycle: ..." and a test or a reader of the trace at the first frame missed it), so those events flush the batch first (`flushPending` is set below, where the batch lives)
const ORDERED_AFTER_TRACE = new Set(['frame', 'exit', 'report', 'diagnostics', 'debug-paused', 'debug-event']); let flushPending = null;
// Every post is bounded (post-bounded.mjs): the end-of-run messages are copied through boundedForPost before they are posted (a stray engine object in the
// report once made its structured clone run the Worker out of memory and the run's exit was lost); any other message that cannot be cloned is posted
// again bounded, then with its essential fields. What is left out is named in the message (omitted, postError) and in a trace line posted just before it.
const BOUNDED_EVENTS = new Set(['report', 'diagnostics', 'exit', 'importAnalysis']);
const noteOmitted = (event, omitted, error) => { try { postMessage({ event: 'trace', data: `worker: the '${event}' message ${error ? `could not be posted as it was (${error}); posted again with` : 'was posted with'} ${omitted.length} part(s) left out: ${omittedText(omitted)}` }); } catch { /* the message itself says it */ } };
const send = (event, data, transfer) => { if (event === 'frame' && run) run.lastFrameAt = performance.now(); if (flushPending && ORDERED_AFTER_TRACE.has(event)) flushPending(); return postBounded((m, t) => postMessage(m, t), event, data, transfer, { bounded: BOUNDED_EVENTS.has(event), onOmit: noteOmitted }); };
const options = new URLSearchParams(self.location.search), disabled = (options.get('disable') ?? '').split(',').filter(Boolean);   // dev switches: disable=memory64,resizable,wasm (tests of the fallbacks)
if (disabled.includes('memory64')) { const Memory = WebAssembly.Memory; WebAssembly.Memory = new Proxy(Memory, { construct(target, args) { if (args[0]?.address === 'i64' || args[0]?.index === 'i64') throw new TypeError('memory64 disabled by ?disable=memory64'); return Reflect.construct(target, args); } }); }
if (disabled.includes('resizable')) delete WebAssembly.Memory.prototype.toResizableBuffer;
if (options.get('idb') === 'off') Object.defineProperty(self, 'indexedDB', { value: { open() { throw new DOMException('IndexedDB is denied (test hook ?engine-query=idb=off)', 'SecurityError'); } }, configurable: true });   // storage denied, as in a private window
if (disabled.includes('caches')) Object.defineProperty(self, 'caches', { value: undefined, configurable: true });   // the Cache API missing (the system image and the translation cache are then fetched each run)
if (disabled.includes('indexeddb')) Object.defineProperty(self, 'indexedDB', { value: undefined, configurable: true });   // IndexedDB missing (the container is then not kept)
if (disabled.includes('wasm')) { WebAssembly.Module = new Proxy(WebAssembly.Module, { construct() { throw new TypeError('WebAssembly.Module disabled by ?disable=wasm'); } }); }

const BUNDLE_ROOT = '/private/var/containers/Bundle/Application/00000000-0000-4000-8000-000000000000';
const HOME = '/private/var/mobile/Containers/Data/Application/00000000-0000-4000-8000-000000000001';
const safeOf = (c) => [c.safeArea.top, c.safeArea.leading, c.safeArea.bottom, c.safeArea.trailing];
// the interface orientation the app is told (UIInterfaceOrientation raw value): portrait 1; landscape is landscapeRight (3, the side the reference
// rotates to: uikit/tests/expected/apps/uikit-rotate-rotate.log) unless the app's last geometry request (an 'orientationRequest' report) asked for
// landscapeLeft (4); portrait upside down (2) likewise when the app asked for it
const ORIENTATION_NAMES = { 1: 'portrait', 2: 'portraitUpsideDown', 3: 'landscapeRight', 4: 'landscapeLeft' };
const orientationOf = (c, bridge) => {
  const asked = bridge?.uikitEvents?.findLast?.((e) => e.kind === 'orientationRequest')?.detail?.raw;
  if (c?.orientation === 'landscape') return asked === 4 ? 4 : 3;
  return asked === 2 ? 2 : 1;
};
const clockOf = (timeStamp, origin) => (origin + timeStamp) - performance.timeOrigin;   // the page's event time on this Worker's clock
import { loadContainer, saveContainer, persistable, treeOf, loadKV, saveKV, kvNode, loadAllForLaunch, preloadContainerDB } from './container-store.mjs';
import { createFetchTransport } from './net-transport.mjs';
import { createWebSocketTransport } from './ws-transport.mjs';
import { webAuthenticationHle } from './web-auth-host.mjs';
import { groupByReason } from './import-reasons.mjs';
import { loadSystemChecked, saveSystem, emptySystem, loadContainerChecked, FORMAT, storageStatus } from './container-store.mjs';
import { ArchiveFiles, BlobFiles } from './archive-files.mjs';
import { postBounded, omittedText } from './post-bounded.mjs';
import { createCompilerPool } from './compiler-pool.mjs';
import { createGuestThreadPool } from './guest-thread-pool.mjs';
import { createStreamingScan, appImages } from './scan-client.mjs';
import { createInflatePool } from './inflate-pool.mjs';
import { sanitizePower, powerParams, planPluginServe, withScanDefaults } from '../../plugins/plugin-power.mjs';
import { createNetworkRoutes } from '../../network-routes.mjs';
import { applyHarReplay, describeHarReplay } from '../../lib/har-replay.js';
let lastStderr = '', ignoredKeys = 0, phase = 'loading images';
let step = 'idle';   // the last step the Worker reached: every failure report names it
const at = (name) => { step = name; };
if (options.get('inject') === 'reject') setTimeout(() => { Promise.reject(new Error('injected unhandled rejection (?engine-query=inject=reject)')); }, 2500);
const PROTOCOL = 6;   // bump with a change of the page <-> Worker messages
let ignoredTouches = 0;
let workerNetRouteRules = [];
const workerHarRuntime = { platform: { harReplay: null }, record: (line) => trace(line) };
const workerVfsOverrides = new Map();
let hookFlushTimer = null;
let debugAttached = false;
let lastDebugSnap = null;
// what the page told the app about the device (lifecycle, memory warnings, Dynamic Type): counted for the report; an app that is not UIKit-lifecycle has no such events in the engine yet: named, not delivered
const pageEvents = { background: 0, foreground: 0, memoryWarning: 0, contentSizeCategory: 0, scenePhase: 0, openURL: 0, screen: 0, notDelivered: [], last: null };   // last: the last lifecycle phase the page sent { phase, source ('home' | 'visibility' | null), delivered, atMs } (the report says whether the app was in the background at the end, and why)
const SIZE_CATEGORY = { xSmall: 'XS', small: 'S', medium: 'M', large: 'L', xLarge: 'XL', xxLarge: 'XXL', xxxLarge: 'XXXL', accessibility1: 'AX1', accessibility2: 'AX2', accessibility3: 'AX3', accessibility4: 'AX4', accessibility5: 'AX5' };
let sentEnv = { appearance: null, dynamicType: 'large' };
function pushEnvIfChanged(appearance, dynamicType, scale) {
  const b = run?.bridge;
  if (!b) return;
  const nextAppearance = appearance ?? sentEnv.appearance ?? device?.appearance ?? 'light';
  const nextDynamicType = dynamicType ?? sentEnv.dynamicType ?? 'large';
  if (sentEnv.appearance === nextAppearance && sentEnv.dynamicType === nextDynamicType) return;
  const category = SIZE_CATEGORY[nextDynamicType];
  if (!category) throw new Error(`the page has no Dynamic Type category for ${nextDynamicType}`);
  const dtChanged = sentEnv.dynamicType !== nextDynamicType;
  sentEnv = { appearance: nextAppearance, dynamicType: nextDynamicType };
  b.push({ kind: 'environment', scheme: nextAppearance, scale: scale ?? device?.scale ?? 3, dynamicTypeSize: nextDynamicType, contentSizeCategory: category });   // SwiftUI reads dynamicTypeSize, UIKit contentSizeCategory
  if (dtChanged) { pageEvents.contentSizeCategory++; trace(`device: Dynamic Type ${nextDynamicType} (UIKit contentSizeCategory ${category}) sent to the app`); }
}
const uikitRun = () => !!run?.bridge?.stats.lifecycle?.startsWith('UIKit');
/** A SwiftUI-lifecycle app: the SwiftUI host loop is the one that asked for events (its scenePhase and openURL host events, abi/host-additions/swiftui-host.mjs). */
const swiftuiRun = () => { const l = run?.bridge?.stats.lifecycle; return !!l && !l.startsWith('UIKit'); };
// what the device keeps for the app outside its container (services/security HOST-CONTRACT.md): loaded before the launch, written back at each change
let sys = emptySystem(), sysBundle = null, sysKeep = false, runOnly = {}, promptSeq = 0;
const prompts = new Map(), notifications = new Map(), webAuths = new Map();
// writes of the stored permissions and keychain still in flight: a kept Worker (keepworker) waits for them before the next run reads them (reset)
const pendingWrites = new Set();
const persistSystem = () => { if (sysKeep && sysBundle) { const p = saveSystem(sysBundle, sys).catch(() => {}); pendingWrites.add(p); p.finally(() => pendingWrites.delete(p)); } };
const sendPermissions = () => send('permissions', { stored: sys.permissions, runOnly });
let app = null, appPreload = null, run = null, device = null, environment = null, ignoredInput = 0, runtime = null, starting = false, abortStart = false, runNumber = 0;
let debugSpecs = [], debugPauseResolve = null;
const debugState = { breakpoints: new Set(), pauseRequested: false, onPause: null };
function resolveDebugBreakpoints(dyld, appDir) {
  debugState.breakpoints.clear();
  const appPrefix = appDir ? `${appDir}/` : '';
  const resolved = debugSpecs.map((spec) => {
    let addr = null;
    if (spec.enabled !== false && dyld) {
      const findImg = () => {
        if (!spec.imagePath) return null;
        return dyld.images.find((i) => i.path === spec.imagePath || (appPrefix && i.path === `${appPrefix}${spec.imagePath}`) || i.shortName === spec.imagePath || i.path.endsWith(`/${spec.imagePath}`)) ?? null;
      };
      const img = findImg();
      if (img && Number.isFinite(spec.vmaddr)) addr = img.slide + spec.vmaddr;
      else if (img && Number.isFinite(spec.offset)) addr = img.base + spec.offset;
      else if (img && spec.symbol) addr = dyld.lookupIn(img, spec.symbol) ?? dyld.lookupIn(img, `_${spec.symbol}`) ?? null;
      else if (Number.isFinite(spec.addr)) addr = spec.addr;
      else if (!spec.imagePath && spec.symbol) addr = dyld.flatLookup(spec.symbol)?.value ?? dyld.flatLookup(`_${spec.symbol}`)?.value ?? null;
      else if (spec.className && spec.method && run?.loaded?.process && runtime?.codeService?.runCodeService) {
        try {
          const d = runtime.codeService.runCodeService(run.loaded.process, 'disassemble', { className: spec.className, method: spec.method, signature: spec.signature, maxInstructions: 1 });
          if (d?.entry) addr = Number(d.entry);
        } catch { /* unresolved */ }
      }
      if (Number.isFinite(addr) && addr > 0) debugState.breakpoints.add(addr);
      else addr = null;
    }
    return { ...spec, resolvedAddr: addr !== null ? `0x${addr.toString(16)}` : null };
  });
  send('debug-breakpoints', resolved);
}
// the sliced launcher waits on this promise when every guest thread waits for the embedder (a network answer, an input event): any event resolves it
let wakeResolve = null, notifyNetworkChange = null, uncaught = null;   // uncaught: an error outside every handler since the Worker started (a kept Worker is then not reused)   // notifyNetworkChange: the engine's callback for a connectivity change (sockets, reachability, path monitors)
const wake = () => { const r = wakeResolve; wakeResolve = null; r?.(); };
const waitForEmbedder = () => new Promise((resolve) => { wakeResolve = resolve; });
/** The network settings the transport reads at each request: the device's (Run) updated by setEnvironment. */
const networkSettings = () => ({ ...(device?.network ?? {}), ...(environment?.network ?? {}) });

// ---------------------------------------------------------------------------------------------------------------- features
/** What this browser offers the translation tier (engine/translate.js: memory64, multi-memory, SIMD and resizable views of a WebAssembly memory), each probed on its own. */
export function detectFeatures() {
  const probe = (fn) => { try { return !!fn(); } catch { return false; } };
  const wasm = (bytes) => probe(() => WebAssembly.validate(new Uint8Array(bytes)));
  return {
    memory64: probe(() => { const m = new WebAssembly.Memory({ address: 'i64', initial: 1n, maximum: 2n }); return m instanceof WebAssembly.Memory; }),
    resizableWasmMemory: probe(() => typeof WebAssembly.Memory.prototype.toResizableBuffer === 'function'),
    resizableArrayBuffer: probe(() => new ArrayBuffer(8, { maxByteLength: 16 }).resizable === true),
    simd: wasm([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 22, 1, 20, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11]),
    multiMemory: wasm([0, 97, 115, 109, 1, 0, 0, 0, 5, 5, 2, 0, 1, 0, 1]),
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function', crossOriginIsolated: self.crossOriginIsolated === true,
    sharedMemory64: probe(() => {
      if (typeof SharedArrayBuffer !== 'function' || self.crossOriginIsolated !== true) return false;
      const m = new WebAssembly.Memory({ address: 'i64', initial: 1n, maximum: 2n, shared: true });
      const b = m.toResizableBuffer?.();
      return !!(b instanceof SharedArrayBuffer && b.growable === true);
    }),
    nestedWorkers: typeof Worker === 'function',
    cacheApi: typeof caches === 'object', cryptoSubtle: typeof crypto?.subtle?.digest === 'function', syncXhr: typeof XMLHttpRequest === 'function',
    performanceMemory: typeof performance.memory === 'object',
  };
}

// The system image's manifest read while the Worker is prewarmed (preload), so a Run does not wait for its round trip: only in a Worker of a versioned build (its
// URL's ?b=, tools/version-modules.mjs). The page checks before the Run that the site still serves that build (app.mjs verifyBuild: build-info.json, asked
// fresh), and the manifest was fetched (revalidated, no-cache) after this Worker of that build started, so it is that build's; every file is still checked
// against it by size and sha256. An unversioned Worker (a local page, whose files may change between two Runs) reads it at each Run as before; off with
// ?engine-query=manifestahead=0.
// `core`: the manifest's core part the site serves (engines/manifest.json binary.systemImageManifest, tools/split-sysimage-manifest.mjs), or null (manifest.json).
let manifestAheadJob = null, manifestAheadCore = null, manifestAheadAt = 0;
function manifestAhead(core = null) {
  if (options.get('manifestahead') === '0') return null;
  if (manifestAheadJob && manifestAheadCore === (core ?? null)) {
    if (options.get('b') || performance.now() - manifestAheadAt < 30000) return manifestAheadJob;
  }
  manifestAheadCore = core ?? null; manifestAheadAt = performance.now();
  manifestAheadJob = import('./sysimage.mjs').then((m) => m.fetchManifest(new URL('./runtime/system-image/', import.meta.url).href, core)).catch(() => null);
  return manifestAheadJob;
}
// Kept-Worker bounded caches (survive reset(); zero guest-process or heap references retained):
const workerCompiledModules = { byBatch: new Map(), byPc: new Map(), bodies: new WeakMap(), tiered: new WeakSet(), byModMeta: new WeakMap(), verifiedBatches: new Set() };
const workerSharedDecode = { mode: '', blocks: new Map() };
const workerTcacheBlobs = new Map();
const workerSystemBytes = new Map();
const workerAppTcache = new Map();
const workerImportsMemo = new Map();
const workerHotModules = [];
let workerIdleTierTimer = null;
let workerIdleTierInFlight = 0;
let workerRecycledMemory = null;
let workerSysLayout = null;
let warmAbort = false;
let warmRunning = false;
let warmLibSystemDone = false;
let workerIdleEvictTimer = null;
let workerCgRasterBytes = null;
let workerCompilerPool = null;
let workerPrewarmPool = null;
let workerTextMetrics = null;
let workerPreopenedCache = null;
function stopIdleTierUp() {
  if (workerIdleTierTimer !== null) { clearTimeout(workerIdleTierTimer); workerIdleTierTimer = null; }
  workerPrewarmPool?.cancelTierUp?.();
}
function pumpIdleTierUp() {
  workerIdleTierTimer = null;
  if (warmAbort || run || starting || self.crossOriginIsolated || !workerPrewarmPool?.tierUp) return;
  const maxPar = Math.min(2, Math.max(1, (self.navigator?.hardwareConcurrency || 4) - 1));
  while (workerIdleTierInFlight < maxPar && workerHotModules.length > 0) {
    const item = workerHotModules.shift();
    if (!item?.mod || workerCompiledModules.tiered.has(item.mod)) continue;
    workerIdleTierInFlight++;
    const ok = workerPrewarmPool.tierUp(
      { mod: item.mod, count: item.count, indices: item.indices, shared: false, tierIters: 115000 },
      (res) => {
        workerIdleTierInFlight = Math.max(0, workerIdleTierInFlight - 1);
        if (res?.cancelled) {
          if (!workerCompiledModules.tiered.has(item.mod)) workerHotModules.unshift(item);
        } else if (res?.tiered > 0) {
          workerCompiledModules.tiered.add(item.mod);
        }
        if (!warmAbort && !run && !starting && workerHotModules.length > 0 && workerIdleTierTimer === null) {
          workerIdleTierTimer = setTimeout(pumpIdleTierUp, 0);
        }
      },
    );
    if (!ok) {
      workerIdleTierInFlight = Math.max(0, workerIdleTierInFlight - 1);
      workerHotModules.unshift(item);
      break;
    }
  }
}
function scheduleIdleTierUp(delay = 15) {
  if (warmAbort || run || starting || self.crossOriginIsolated || !workerHotModules.length || !workerPrewarmPool?.tierUp) return;
  if (workerIdleTierTimer !== null) clearTimeout(workerIdleTierTimer);
  workerIdleTierTimer = setTimeout(pumpIdleTierUp, delay);
}
const CANON_SYS_BASE = 0x102800000;
function buildSysImageLayoutFromFiles(files, commonRoots, config, rt) {
  if (!files || !Array.isArray(commonRoots) || !commonRoots.length || !rt?.closureOf) return null;
  const closure = rt.closureOf(files, commonRoots);
  const items = [];
  for (const p of closure) {
    const e = files[p];
    if (!e || e.link || e.notPublished || e.onDemand || !(e.size > 0)) continue;
    items.push({ path: p, size: e.size, vmsize: e.vmsize ?? 0 });
  }
  const small = items.filter((x) => x.size < 24 * 1048576).sort((a, b) => a.path.localeCompare(b.path));
  const large = items.filter((x) => x.size >= 24 * 1048576).sort((a, b) => a.size - b.size || a.path.localeCompare(b.path));
  const ordered = [...small, ...large];
  const byPath = new Map(), slots = [];
  let cur = CANON_SYS_BASE;
  for (const x of ordered) {
    const span = x.vmsize > 0
      ? x.vmsize
      : (x.size < 16 * 1048576 ? Math.max(Math.ceil(x.size * 1.15), x.size + 65536) : x.size + 1048576);
    const slot = Math.ceil(span / 0x10000) * 0x10000;
    byPath.set(x.path, cur);
    slots.push([cur, cur + slot]);
    cur += slot;
  }
  return { config, byPath, slots, end: cur };
}
function ensurePrewarmedMemory() {
  if (workerRecycledMemory || self.crossOriginIsolated || disabled.includes('memory64') || disabled.includes('wasm') || disabled.includes('resizable')) return workerRecycledMemory;
  try {
    const maxBytes = 4 * 1024 * 1024 * 1024;
    const wasmMemory = new WebAssembly.Memory({ address: 'i64', initial: 1024n, maximum: BigInt(maxBytes / 65536) });
    if (typeof wasmMemory.toResizableBuffer !== 'function') return null;
    wasmMemory.toResizableBuffer();
    workerRecycledMemory = { wasmMemory, maxBytes, usedEnd: 0, dirtyRanges: [], preservedRO: [] };
  } catch { workerRecycledMemory = null; }
  return workerRecycledMemory;
}
function preCopyRoText(rec, info, bytes, canonBase) {
  if (!rec?.wasmMemory || rec.usedEnd !== 0 || !info?.roText?.length || !(canonBase >= 0x100000000)) return;
  const slide = canonBase - info.low;
  const buf = rec.wasmMemory.toResizableBuffer();
  let need = 0;
  for (const seg of info.roText) {
    const end = (seg.vmaddr + slide - 0xfff00000) + seg.vmsize;
    if (end > need) need = end;
  }
  if (need <= 0 || need > rec.maxBytes) return;
  if (need > buf.byteLength) {
    try { rec.wasmMemory.grow(BigInt(Math.ceil((need - buf.byteLength) / 65536))); } catch { return; }
  }
  const u8 = new Uint8Array(buf), fatOff = info.fatOffset ?? 0;
  for (const seg of info.roText) {
    const at = seg.vmaddr + slide - 0xfff00000;
    if (at < 0 || at + seg.vmsize > u8.length) continue;
    if (rec.preservedRO.some((r) => r.at === at && r.len === seg.vmsize && r.sig === seg.sig)) continue;
    const srcOff = fatOff + seg.fileoff, copyLen = Math.min(seg.filesize, seg.vmsize);
    if (copyLen > 0 && srcOff + copyLen <= bytes.length) u8.set(bytes.subarray(srcOff, srcOff + copyLen), at);
    rec.preservedRO.push({ at, len: seg.vmsize, sig: seg.sig });
  }
}
const cancelIdleEvict = () => { if (workerIdleEvictTimer !== null) { clearTimeout(workerIdleEvictTimer); workerIdleEvictTimer = null; } };
function evictWorkerMemory({ aggressive = false } = {}) {
  workerSystemBytes.clear(); workerSystemBytes._bytes = 0;
  workerTcacheBlobs.clear(); workerTcacheBlobs._bytes = 0;
  workerHotModules.length = 0;
  stopIdleTierUp();
  workerPrewarmPool?.reclaimNow?.();
  workerCompilerPool?.reclaimNow?.();
  if (run?.loaded?.process?.memory?.decodeCache?.trim) {
    try { run.loaded.process.memory.decodeCache.trim({ aggressive: true }); } catch {}
  }
  if (run?.loaded?.process?.memory?.tier?.trimMemory) {
    try { run.loaded.process.memory.tier.trimMemory({ aggressive }); } catch {}
  }
  if (aggressive) {
    workerAppTcache.clear();
    workerSharedDecode.blocks.clear();
    workerImportsMemo.clear();
    while (workerCompiledModules.byBatch.size > 128) workerCompiledModules.byBatch.delete(workerCompiledModules.byBatch.keys().next().value);
    while (workerCompiledModules.byPc.size > 8192) workerCompiledModules.byPc.delete(workerCompiledModules.byPc.keys().next().value);
    if (!run && !starting) {
      workerRecycledMemory = null;
      workerCompiledModules.byBatch.clear();
      workerCompiledModules.byPc.clear();
      workerCompiledModules.verifiedBatches.clear();
      workerSysLayout = null;
    }
    try { runtime?.clearDyldCaches?.({ aggressive: !run && !starting }); } catch {}
  } else {
    workerCompiledModules.verifiedBatches.clear();
    while (workerCompiledModules.byBatch.size > 192) workerCompiledModules.byBatch.delete(workerCompiledModules.byBatch.keys().next().value);
    while (workerCompiledModules.byPc.size > 8192) workerCompiledModules.byPc.delete(workerCompiledModules.byPc.keys().next().value);
  }
}
const scheduleIdleEvict = () => {
  cancelIdleEvict();
  workerIdleEvictTimer = setTimeout(() => {
    workerIdleEvictTimer = null;
    if (!run && !starting) evictWorkerMemory({ aggressive: true });
  }, 5000);
};
async function loadRuntime() {
  if (runtime) return runtime;
  try {
    const [launch, sysimage, translate, bridge, metrics, tcache, libsys, heartbeat, pluginQueries, appInvoke, methodHooks, googleAds, appStorage, codeService, unavailable, hostServices, servicesMod, securityMod, sysfwMod] = await Promise.all([
      import('./runtime/macho/launch.js'),
      import('./sysimage.mjs'),
      import('./runtime/engine/translate.js'),
      import('./bridge.mjs'),
      import('../source-dev/host/text-metrics.mjs'),
      import('./runtime/macho/tcache-browser.js'),
      import('./runtime/libsystem/index.js'),
      import('./runtime/macho/heartbeat.js').catch(() => null),
      import('./runtime/macho/plugin-queries.js').catch(() => null),
      import('./runtime/macho/app-invoke.js').catch(() => null),
      import('./runtime/macho/method-hooks.js').catch(() => null),
      import('./runtime/macho/google-ads-host.js').catch(() => null),
      import('./runtime/macho/app-storage-host.js').catch(() => null),
      import('./runtime/macho/code-service.js').catch(() => null),
      import('./runtime/libsystem/unavailable.js').catch(() => null),
      import('./runtime/host/host-services.mjs'),
      import('./runtime/host/services-host.mjs'),
      import('./runtime/host/security-host.mjs'),
      import('./runtime/host/sysframeworks-host.mjs').catch(() => null),
    ]);
    const rt0 = { launchSliced: launch.launchSliced, createBridge: bridge.createBridge, openBrowserTranslationCache: tcache.openBrowserTranslationCache, tierSupported: translate.tierSupported, fetchDependencies: sysimage.fetchDependencies, SystemImage: sysimage.SystemImage };
    for (const [name, v] of Object.entries(rt0)) if (typeof v !== 'function') throw Object.assign(new Error(`the engine modules disagree: ${name} is not exported by the copy of its module this Worker loaded (a module from another build of the lab, probably an older cached copy): reload the page`), { kind: 'skew', phase: 'start' });
    const reqExport = (mod, path, name) => { const f = mod?.[name]; if (typeof f !== 'function') throw Object.assign(new Error(`the engine modules disagree: ${path} does not export ${name} (a module from another build of the lab, probably an older cached copy): reload the page`), { kind: 'skew', phase: 'start' }); return f; };
    return (runtime = {
      heartbeat, pluginQueries, appInvoke, methodHooks, googleAds, appStorage, codeService, missingLibSystemSymbol: unavailable?.missingLibSystemSymbol ?? null,
      launchSliced: launch.launchSliced, importSystemCachePart: launch.importSystemCachePart ?? null, prewarmMacho: launch.prewarmMacho ?? null, prewarmSystemFixups: launch.prewarmSystemFixups ?? null, clearDyldCaches: launch.clearDyldCaches ?? null,
      analyzeImports: launch.analyzeImports, analyzeLoadedImports: launch.analyzeLoadedImports ?? null,
      formatImportAnalysis: launch.formatImportAnalysis, formatInstructionScan: launch.formatInstructionScan,
      ...sysimage, createBridge: bridge.createBridge, tierTuning: translate.tierTuning ?? null, metrics,
      readTierBlob: translate.readTierBlob ?? null, defaultSystemTierLayout: translate.defaultSystemTierLayout ?? null, computeSystemBatchKey: translate.computeSystemBatchKey ?? null,
      openBrowserTranslationCache: tcache.openBrowserTranslationCache, preloadBrowserTranslationCache: tcache.preloadBrowserTranslationCache ?? null, memoryStorage: hostServices.memoryStorage,
      servicesHle: reqExport(servicesMod, './runtime/host/services-host.mjs', 'servicesHle'),
      securityHle: reqExport(securityMod, './runtime/host/security-host.mjs', 'securityHle'),
      sysframeworksHle: typeof sysfwMod?.sysframeworksHle === 'function' ? sysfwMod.sysframeworksHle : null,
      tierSupported: translate.tierSupported, LIBSYSTEM: libsys.LIBSYSTEM, createLibSystem: libsys.createLibSystem ?? null,
    });
  } catch (error) {
    throw Object.assign(new Error(`the engine modules are not in the page (${error.message}): run lab-ui/tools/sync-binary-engine.sh`), { missing: ['page/engines/binary/runtime (tools/sync-binary-engine.sh)'] });
  }
}

// ------------------------------------------------------------------------------------------------------------------ output
const decoders = { 1: new TextDecoder('utf-8'), 2: new TextDecoder('utf-8') }, partial = { 1: '', 2: '' };
let pendingLogs = [], pendingTrace = [], flushTimer = null, firstOutputAt = null, runStartedAt = 0;
const flush = () => { flushTimer = null; if (pendingLogs.length) { send('log', pendingLogs); pendingLogs = []; } for (const line of pendingTrace) send('trace', line); pendingTrace = []; };
const schedule = () => { flushTimer ??= setTimeout(flush, 30); };
flushPending = () => { if (flushTimer !== null) { clearTimeout(flushTimer); flush(); } };
const trace = (line) => { pendingTrace.push(line); schedule(); };
// thrown errors (macho/thrown-errors.js): the page gets the recorder's snapshot at most every 500 ms while the app throws ('thrown'), and the trace a line per
// throw, rate-limited per group (its 1st-3rd, 10th, 100th, ... throw)
let thrownLatest = null, thrownTimer = null;
const sendThrown = () => { thrownTimer = null; if (thrownLatest) { flushPending?.(); send('thrown', thrownLatest.snapshot()); } };
const thrownSink = (record, group, recorder) => {
  thrownLatest = recorder; thrownTimer ??= setTimeout(sendThrown, 500);
  const n = group.count;
  if (record && n <= 3) trace(`thrown ${record.kind === 'objc' ? 'exception' : 'error'} #${n} on ${record.thread}: ${record.text}${record.frames.find(f => f.app) ? ` — at ${record.frames.find(f => f.app).text}` : ''}`);
  else if (n >= 10 && /^10*$/.test(String(n))) trace(`thrown ${group.kind === 'objc' ? 'exception' : 'error'} ${group.type}${group.case ? `.${group.case}` : ''} at ${group.site ?? '?'}: ${n} times so far`);
};
const logLine = (entry) => { pendingLogs.push({ ...entry, epoch: Date.now(), time: performance.now() }); schedule(); };
function writeFd(fd, bytes) {
  const stream = fd === 2 ? 'stderr' : 'stdout'; if (fd !== 1 && fd !== 2) return;
  firstOutputAt ??= performance.now();
  const chunk = partial[fd] + decoders[fd].decode(bytes, { stream: true }), lines = chunk.split('\n'); partial[fd] = lines.pop();
  if (fd === 2) for (const m of lines) if (m.trim()) lastStderr = m;
  for (const message of lines) logLine({ stream, level: stream === 'stderr' ? 'error' : 'default', message });
}
function flushPartial() { for (const fd of [1, 2]) { const rest = partial[fd] + decoders[fd].decode(); partial[fd] = ''; if (rest) logLine({ stream: fd === 2 ? 'stderr' : 'stdout', level: fd === 2 ? 'error' : 'default', message: rest }); } }

// -------------------------------------------------------------------------------------------------------------------- report
const mib = (n) => `${(n / 1048576).toFixed(1)} MiB`;
function tierReport(process, translate, features, rt) {
  const memory = process.memory, tier = memory.tier ?? null, counters = tier?.counters ?? null;
  const reason = tier ? null : !translate ? 'Translate hot ARM64 code is off' : !rt.tierSupported() ? `this browser lacks ${['memory64', 'resizableWasmMemory', 'simd', 'multiMemory'].filter((k) => !features[k]).join(', ') || 'a feature the tier needs'} (or the tier's own probe failed)` : 'the tier could not be created';
  return { tier: tier ? 'translated' : 'interpreter', reason, counters: counters ? { ...counters } : null, memory: { kind: memory.wasmMemory ? (memory.shared ? 'WebAssembly memory64 (shared SharedArrayBuffer)' : 'WebAssembly memory64 (resizable view)') : memory.resizable ? 'resizable ArrayBuffer' : 'plain ArrayBuffer (copied on growth)', shared: memory.shared === true, sizeBytes: memory.size, reservedBytes: memory.maxBytes } };
}
/** Pages (4 KiB) of the guest memory that hold a non-zero byte: what the run touched, as far as a zeroed lazily backed buffer shows it. */
function touchedBytes(memory) {
  const u8 = memory.u8, words = Math.floor(u8.length / 4); let pages = 0;
  const view = new Uint32Array(u8.buffer, u8.byteOffset, words);
  for (let p = 0; p < words; p += 1024) { const end = Math.min(p + 1024, words); for (let i = p; i < end; i++) if (view[i] !== 0) { pages++; break; } }
  return pages * 4096;
}
function summary(result, extra) {
  const lines = [];
  lines.push(result.stopped ? 'stopped by the user' : result.error ? `ended with an error: ${result.error.message}` : `exit status ${result.status}`);
  lines.push(`instructions executed ${result.steps}; wall time ${result.wallMs.toFixed(1)} ms (load and fixups ${result.loadMs.toFixed(1)} ms); ${result.wallMs > 0 ? (result.steps / (result.wallMs / 1000) / 1e6).toFixed(2) : '?'} M instructions/s; ${result.slices} slices (longest ${result.maxSliceMs.toFixed(1)} ms), ${result.waits} waits of the main thread (${result.idleMs.toFixed(0)} ms idle)`);
  if (result.unresolved.length) { lines.push('unresolved imports (load succeeded; each traps by name if used):'); for (const u of result.unresolved) lines.push(`  ${u.library}: ${u.count} (${u.symbols.slice(0, 12).join(' ')}${u.count > 12 ? ' ...' : ''}) [imported by ${u.requesters.join(', ')}]`); } else lines.push('unresolved imports: none');
  for (const e of result.events) lines.push(`dyld: ${e}`);
  for (const f of result.notes.flat) lines.push(`flat lookup: ${f}`);
  if (result.notes.weak.length) lines.push(`weak imports left NULL: ${result.notes.weak.length} (${result.notes.weak.slice(0, 4).join('; ')}${result.notes.weak.length > 4 ? '; ...' : ''})`);
  if (result.tolerated.length) lines.push(`tolerant stubs that ran: ${result.tolerated.join('; ')}`);
  if (result.sysctlMisses.length) lines.push(`sysctl keys not answered (ENOENT): ${result.sysctlMisses.join(', ')}`);
  for (const line of extra) lines.push(line);
  return lines.join('\n');
}

// ------------------------------------------------------------------------------------------------------------------------ ops
const ops = {
  async available() { return { ok: true, missing: [] }; },

  /** The page's analysed bundle: { info, files: [{ path, bytes }] } or { info, archive: { bytes, prefix } } (an .ipa / zipped .app posted once, read per file on
   *  demand: archive-files.mjs); the files become the app directory of the virtual device. */
  async loadApp({ info, files, archive, blobs }) {
    warmAbort = true;
    stopIdleTierUp();
    const bundleDir = info?.bundleDir ?? 'App.app', appDir = `${BUNDLE_ROOT}/${bundleDir}`;
    let map;
    if (blobs) { map = new BlobFiles(blobs, appDir); files = { length: map.size }; }   // a folder: each File is read here, when asked for, off the page's thread
    else if (archive) {
      let keptBytes = 0; const keepMax = Number.isFinite(archive.keepMax) ? archive.keepMax : Infinity;
      const preloaded = (archive.preloaded ?? []).map((f) => (f.path ? f : { ...f, path: `${appDir}/${f.relPath}` }));
      map = new ArchiveFiles(archive.file ?? (archive.bytes instanceof Uint8Array ? archive.bytes : new Uint8Array(archive.bytes)), archive.prefix, appDir, { preloaded, onInflate: archive.keep === false ? null : (path, e, bytes) => { if (keptBytes + bytes.length > keepMax) return; keptBytes += bytes.length; const copy = bytes.slice(); send('inflated', { path, crc: e.crc, size: e.size, bytes: copy }, [copy.buffer]); } });
      files = { length: map.size };
    }   // the page keeps what a Run inflates (up to keepMax), for the next Run of the same app (the Worker is stopped between Runs)
    else { map = new Map(); for (const f of files) map.set(`${appDir}/${f.path}`, f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes)); }
    if (map instanceof ArchiveFiles) map.native = !disabled.includes('appinflate');   // the app's deflated binaries expanded by the browser's deflate (archive-files.mjs ensure); ?disable=appinflate keeps the CPU path
    const exe = info?.executableName; if (!exe || !map.has(`${appDir}/${exe}`)) throw Object.assign(new Error(`the app has no executable ${exe ?? '(CFBundleExecutable)'}`), { missing: [] });
    app = { info, appDir, files: map, executable: `${appDir}/${exe}`, name: info.displayName ?? exe };
    // Kick off independent async reads (runtime modules, IndexedDB container/kv, app translation cache, Assets.car) immediately so they overlap with the loadApp -> start handoff and image.init().
    const preBundleId = info?.bundleId ?? null, preExe = app.executable, preCarPath = `${appDir}/Assets.car`;
    const preLaunchData = preBundleId ? Promise.resolve().then(() => loadAllForLaunch(preBundleId)) : null;
    preLaunchData?.catch?.(() => {});
    const preTcache = Promise.resolve().then(async () => {
      const rt0 = await loadRuntime();
      const ram = workerAppTcache.get(preExe) ?? null;
      const disk = await rt0.openBrowserTranslationCache(preExe, { build: options.get('b') || null });
      return { ram, disk };
    });
    preTcache.catch(() => {});
    const preCar = map.has(preCarPath) ? Promise.resolve().then(() => (typeof map.ensure === 'function' ? map.ensure(preCarPath) : map.get(preCarPath))) : null;
    preCar?.catch?.(() => {});
    appPreload = { exe: preExe, bundleId: preBundleId, launchData: preLaunchData, tcache: preTcache, car: preCar };
    send('state', { state: 'loading', text: `Loaded ${app.name} (${files.length} files)` });
    return { name: app.name, files: files.length };
  },

  async start(deviceConfig) {
    if (!app) throw new Error('no app is loaded');
    if ((run && !run.finished) || starting) throw new Error('a program is already running');
    warmAbort = true;
    stopIdleTierUp();
    at('start: settings'); device = deviceConfig; environment = null; sentEnv = { appearance: deviceConfig?.appearance ?? 'light', dynamicType: 'large' }; starting = true; abortStart = false;
    const headlessRender = deviceConfig?.headlessRender === true;
    const t0 = performance.now(); firstOutputAt = null; runStartedAt = t0;
    send('state', { state: 'starting', text: 'Checking what this browser offers the engine…' });
    if (options.get('inject') === 'start') throw new Error('injected internal error (?engine-query=inject=start: a test hook that throws inside the Worker while it starts)');
    at('start: loading the engine modules'); const features = detectFeatures(), rt = await loadRuntime(), translate = options.get('translate') === '0' ? false : deviceConfig?.arm64Translate !== false;
    // A/B switches of the translation tier from the page URL (off by default; recorded in the trace and the report): ?engine-query=tier=6 runs the tier-6 tuning of the
    // same translator (engine/translate.js tierTuning: chain cache 64K direct-mapped, no fused FMADD, fewer SIMD/FP forms, the hotness Map, FP left to the interpreter in
    // precise mode); ?engine-query=translate=0 interprets everything, as Controls › Translate hot ARM64 code off. A Worker serves one run's settings (a kept Worker is
    // reused only with the same query), so the tuning is set once here.
    // ?engine-query=tier=7 emits the tier-7 code (the six tier-8 flags of engine/translate.js tierTuning off; tier=6 implies it too), and
    // ?engine-query=tieroff=<flag>,<flag> turns off single tier-8 flags (TIER8_FLAGS), cacheStubShare or wasmLibc (the pure-Wasm malloc / free / lock / string
    // fast paths: every such call goes to the lab's JavaScript functions), to bisect a fault on the owner's side. Emitting other
    // code changes the translation caches' keys: the shipped system cache and the app's cache are then not used (their keys name the tuning).
    const tierQuery = options.get('tier'), TIER8_FLAGS = ['leanExit', 'memCheck', 'lazyFlags', 'sharedBails', 'stubInline', 'returnPrune'], tierOff = [];
    if (tierQuery === '6' && rt.tierTuning) Object.assign(rt.tierTuning, { hashEntries: 1 << 16, hashWays: 1, fpFused: false, simdMore: false, heatTable: false, fpPreciseTier: false });
    if ((tierQuery === '6' || tierQuery === '7') && rt.tierTuning) for (const f of TIER8_FLAGS) { rt.tierTuning[f] = false; tierOff.push(f); }
    else if (tierQuery !== null && tierQuery !== '8') trace(`?engine-query=tier=${tierQuery}: unknown (6, 7 or 8); the default tuning runs`);
    for (const f of (options.get('tieroff') ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      if (rt.tierTuning && [...TIER8_FLAGS, 'cacheStubShare', 'wasmLibc', 'sysReoffer', 'sysPrefetchBound', 'sysSpecLazy'].includes(f)) { rt.tierTuning[f] = false; if (!tierOff.includes(f)) tierOff.push(f); }
      else trace(`?engine-query=tieroff=${f}: not a flag this switch turns off (${[...TIER8_FLAGS, 'cacheStubShare', 'wasmLibc', 'sysReoffer', 'sysPrefetchBound', 'sysSpecLazy'].join(', ')})`);
    }
    // ?engine-query=tune=<knob>:<n>,... sets a numeric knob of the tier that is NOT in the translation caches' keys (when code turns hot, how many regions go to a
    // module, the code-cache caps, how many cached batches are compiled ahead), to measure the time to the first frame on the owner's side; the emitted code is the
    // same, so both caches stay valid. Recorded in the trace. A Worker serves one query (a kept Worker is reused only with the same one).
    // keepAcrossReset and sweepEvict take 0 or 1 (off / on).
    if (rt.tierTuning) { rt.tierTuning.warmThreshold = 96; rt.tierTuning.adaptiveLargeThreshold = false; rt.tierTuning.batch = 128; rt.tierTuning.bootPrefetchBatches = 0; rt.tierTuning.sysWarm = 8; rt.tierTuning.sysLateWarm = 20; rt.tierTuning.sysLateWarmAhead = 2; rt.tierTuning.idleWarm = 0; }
    const userSetWarmThreshold = (options.get('tune') ?? '').split(',').some((kv) => kv.trim().startsWith('warmThreshold:'));
    const userSetIdleWarm = (options.get('tune') ?? '').split(',').some((kv) => kv.trim().startsWith('idleWarm:'));
    const TUNE_KNOBS = ['warmThreshold', 'batch', 'syncBatch', 'maxRegions', 'maxCompiledBytes', 'maxKeptBytes', 'prefetchBatches', 'bootPrefetchBatches', 'resetBackoff', 'sysWarm', 'sysLateWarm', 'sysLateWarmAhead', 'idleWarm'], TUNE_FLAGS = ['keepAcrossReset', 'sweepEvict', 'exitHist'], tuned = [];
    for (const kv of (options.get('tune') ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const [k, v] = kv.split(':'), n = Number(v);
      if (rt.tierTuning && TUNE_KNOBS.includes(k) && Number.isInteger(n) && n >= 0) { rt.tierTuning[k] = n; tuned.push(`${k} ${n}`); }
      else if (rt.tierTuning && TUNE_FLAGS.includes(k) && (n === 0 || n === 1)) { rt.tierTuning[k] = n === 1; tuned.push(`${k} ${n ? 'on' : 'off'}`); }
      else trace(`?engine-query=tune=${kv}: not a knob this switch sets (${TUNE_KNOBS.join(', ')}, each a whole number; ${TUNE_FLAGS.join(', ')}, 0 or 1)`);
    }
    if (rt.tierTuning && headlessRender && !options.get('tune')) {
      rt.tierTuning.warmThreshold = 20;
      rt.tierTuning.sysLateWarm = 2;
      rt.tierTuning.sysLateWarmAhead = 4;
    }
    if (tuned.length) trace(`translation tier knobs (?engine-query=tune=...): ${tuned.join(', ')}`);
    if (rt.tierTuning) trace(rt.tierTuning.idleWarm > 0 ? `translation tier idle warm-up: on (code reached ${rt.tierTuning.idleWarm} times is translated while every guest thread waits; ?engine-query=tune=idleWarm:0 turns it off)` : 'translation tier idle warm-up: off (?engine-query=tune=idleWarm:0): code is translated at the hot threshold only');
    // ?engine-query=regs=big runs the interpreter's hot forms on BigInt register values (the decode cache's BigInt closures) instead of on the registers' 32-bit
    // halves (engine/decode-num.js, the default: DESIGN-NUMBER-REGISTERS.md), for an A/B on the owner's side; the same registers either way. Recorded in the trace.
    const regsQuery = options.get('regs'), decode = await import('./runtime/engine/decode-cache.js');
    if (regsQuery === 'big' || regsQuery === 'num') decode.decodeTuning.numRegs = regsQuery === 'num';
    else if (regsQuery !== null) trace(`?engine-query=regs=${regsQuery}: unknown (big or num); the default runs`);
    trace(`interpreted instructions: registers as ${decode.decodeTuning.numRegs ? '32-bit halves (number closures)' : 'BigInt values'}${regsQuery === 'big' || regsQuery === 'num' ? ` (?engine-query=regs=${regsQuery})` : ' (default)'}`);
    // ?engine-query=disable=wasmlab-<name>,... (or wasmlab: every one) hands those lab functions to their JavaScript twins instead of the WebAssembly tier
    // (engine/wasm-host.js wasmHostOff), to compare the two on the owner's side; the names are listed in the trace
    const wasmLabOff = disabled.filter((d) => d === 'wasmlab' || d.startsWith('wasmlab-')).map((d) => (d === 'wasmlab' ? 'all' : d.slice(8)));
    if (wasmLabOff.length) {
      const wh = await import('./runtime/engine/wasm-host.js').catch(() => null);
      if (wh?.wasmHostOff) { wh.wasmHostOff.clear(); for (const n of wasmLabOff) wh.wasmHostOff.add(n); trace(`lab functions in WebAssembly: off for ${wasmLabOff.join(', ')} (?engine-query=disable=wasmlab...): their JavaScript twins answer`); }
      else trace('?engine-query=disable=wasmlab...: this engine build has no per-function switch; the default runs');
    }
    const tierTuningText = !translate ? `off${options.get('translate') === '0' ? ' (?engine-query=translate=0)' : ' (Translate hot ARM64 code is off)'}`
      : `${tierQuery === '6' && rt.tierTuning ? 'tier-6 tuning (?engine-query=tier=6)' : tierQuery === '7' && rt.tierTuning ? 'tier-7 code (?engine-query=tier=7)' : 'default (tier-8 tuning)'}${tierOff.length ? `; off: ${tierOff.join(', ')}` : ''}${tuned.length ? `; knobs: ${tuned.join(', ')}` : ''}`;
    trace(`translation tier: ${tierTuningText}`);
    trace(`engine features: ${Object.entries(features).map(([k, v]) => `${k} ${v ? 'yes' : 'NO'}`).join(', ')}${disabled.length ? `; disabled for this run by ?disable=${disabled.join(',')}` : ''}`);
    // the system image: the dependency walk of the app decides what is fetched
    const base = new URL('./runtime/system-image/', import.meta.url).href;
    const encodings = { br: !disabled.includes('br'), gz: !disabled.includes('gz') }, nativeDecompression = !disabled.includes('decompression');   // dev switches: the plain paths
    cancelIdleEvict();
    // Avoid spawning an extra background compiler Worker isolate (~35-40 MiB PartitionAlloc + V8 heap) unless explicitly requested (?engine-query=tprewarm=1): V8's native WebAssembly.compile() already compiles off-thread.
    const prewarmWorkersOn = translate && features.nestedWorkers && !disabled.includes('compilerworkers') && options.get('tprewarm') === '1';
    const prewarmCount = 1;
    if (prewarmWorkersOn) (workerPrewarmPool ??= createCompilerPool({ count: prewarmCount, query: self.location.search }))?.warm?.(1);
    const preopenedCache = workerPreopenedCache; workerPreopenedCache = null;
    const isBusy = () => !!(run?.bridge?.userInteracting?.() || run?.bridge?.isAnimating?.() || performance.now() - pluginServe.lastInputAt < 2500);
    const image = new rt.SystemImage(base, { encodings, nativeDecompression, sharedTcacheBlobs: null, sharedSystemBytes: null, deferCachePuts: true, preopenedCache, isBusy, onEvent: trace, onProgress: (p) => { send('download', p); send('state', { state: 'starting', text: `Downloading the system image · ${mib(p.received)} of ${mib(p.total)} (${p.done} of ${p.files} files)` }); } });
    at('start: system image manifest'); send('state', { state: 'starting', text: 'Reading the system image manifest…' }); const smCore = typeof deviceConfig?.systemImageManifest === 'string' && options.get('manifestsplit') !== '0' ? deviceConfig.systemImageManifest : null, ahead = await manifestAhead(smCore);
    await image.init(deviceConfig?.swiftuiConfig === 'debug' ? 'debug' : 'release', { manifest: ahead, core: smCore });
    trace(`system image manifest: ${image.manifestHow}${ahead ? ', read while the Worker was prewarmed (this build\'s: the site\'s build was checked before the Run)' : ''}`);
    // reads that do not depend on the app's dependencies start now (or reuse what loadApp already kicked off) and overlap with manifest/image loading
    const pre = appPreload && appPreload.exe === app.executable ? appPreload : null;
    appPreload = null;
    const early = (fn) => { const p = Promise.resolve().then(fn); p.catch(() => {}); return p; }, earlyId = app.info?.bundleId ?? null, earlyKeep = deviceConfig?.keepContainer !== false && !!earlyId;
    const launchDataEarly = earlyKeep ? (pre?.bundleId === earlyId && pre.launchData ? pre.launchData : early(() => loadAllForLaunch(earlyId))) : early(() => ({ kv: {}, sys: { system: emptySystem(), notes: [] }, container: { snapshot: null, notes: [] } }));
    const kvEarly = launchDataEarly.then((d) => d.kv), sysEarly = launchDataEarly.then((d) => d.sys), containerEarly = launchDataEarly.then((d) => d.container);
    const tcacheEarly = early(async () => {
      if (deviceConfig?.translationCache === false) return null;
      let ram, disk;
      if (pre?.tcache) { ({ ram, disk } = await pre.tcache); }
      else { ram = workerAppTcache.get(app.executable) ?? null; disk = await rt.openBrowserTranslationCache(app.executable, { build: options.get('b') || null }); }
      let usedRam = false;
      const effBytes = ram ? ram.length : (disk?.bytes ?? 0);
      return {
        bytes: effBytes,
        load: (exe) => {
          if (exe !== app.executable) return null;
          if (ram && !usedRam) { usedRam = true; workerAppTcache.delete(exe); return ram; }
          return disk?.load?.(exe) ?? null;
        },
        save: (exe, bytes) => {
          if (exe !== app.executable) return;
          if (bytes && bytes.length <= 32 * 1048576) { workerAppTcache.clear(); workerAppTcache.set(exe, bytes); }
          disk?.save?.(exe, bytes);
        },
        moduleCache: disk?.moduleCache ?? null,
        build: options.get('b') || null,   // this lab build: in the app cache's key, so a cache an earlier build saved is not used (engine/translate.js cacheKey)
        compiledModules: workerCompiledModules,
      };
    });
    // the shipped translation cache of the system libraries (off by default: ?engine-query=systcache=1 or Controls › Execution › Advanced): each mapped image's
    // <path>.tcache is fetched beside the image (sysimage.mjs ensureTcache) and offered to the launch, which checks it against the image (macho/launch.js)
    const systcacheOn = translate && (options.get('systcache') === '1' || (options.get('systcache') !== '0' && deviceConfig?.systemTranslationCache === true)), systcacheWhy = options.get('systcache') === '1' ? '?engine-query=systcache=1' : 'the setting';
    // parallel guest threads (cross-origin isolation): the guest memory is shared with their Workers, and the translated code is the shared-memory code (its own
    // atomics and pair locks); the shipped cache's variant for that memory (<path>.shared.tcache) is the one fetched (the other is refused by its key)
    const parallelThreadsOn = translate && features.crossOriginIsolated && features.sharedMemory64 && features.nestedWorkers && !disabled.includes('parallelthreads') && options.get('parallelthreads') !== '0' && (options.get('parallelthreads') === '1' || (!headlessRender && deviceConfig?.parallelThreads !== false));
    // A warm start (the app's own translation cache stored) leaves the shipped cache out: the app's cache holds every region its last run had live, the shipped ones
    // among them, so fetching (about 18 MiB from the Cache API), importing and compiling the shipped one again before the first frame duplicated it. Its files are
    // fetched beside the images only when no app cache is stored (or the stored one brought nothing); ?engine-query=systcachewarm=1 imports it on warm starts too.
    const systcacheWarm = options.get('systcachewarm') === '1';
    if (systcacheOn) { image.tcacheShared = parallelThreadsOn; if (systcacheWarm) image.startTcaches(); else tcacheEarly.then((c) => { if (!(c?.bytes > 0)) image.startTcaches(); }, () => image.startTcaches()); }
    // the system image's closure fetched at once (sysimage.mjs prefetch: the manifest's dependency records), a few requests in flight, each library decoded into the
    // Cache API and dropped until dyld maps it; on by default, off with ?engine-query=prefetch=0 or Controls (the page's setting); the page's own warm-up still in
    // flight is waited for, never fetched twice
    image.prefetchOff = options.get('prefetch') === '0' || deviceConfig?.systemImagePrefetch === false;
    const prefetchN = Number(options.get('prefetchn')); if (prefetchN >= 1 && prefetchN <= 32) image.prefetchConcurrency = prefetchN;
    // a served image's symbol sidecars (<path>.symbols: its local symbols) are read by the loader for every image while the app starts (dladdr of each image's
    // header, the traced initializer names): fetched beside each image (sysimage.mjs ensureSymbols) and awaited before the initializers run, instead of one
    // synchronous request each; ?engine-query=symbolsahead=0 goes back to reading them when the loader asks
    // With the hints of the manifest (symbols.low / symbols.at, macho/tools/symbol-hints.mjs) the loader names an image's header and initializers without
    // its sidecar (macho/dyld.js sidecarHint): no sidecar is awaited before the initializers, and they are fetched after the images ('late', the default
    // then), so they do not share the network with what the first frame needs; a sidecar named before it arrived is read synchronously as before.
    // ?engine-query=symbolhints=0 leaves the hints unused (every sidecar fetched beside its image and awaited, as before); symbolsahead=1 / late / 0 chooses.
    const hintsOn = options.get('symbolhints') !== '0', aheadQ = options.get('symbolsahead');
    image.symbolHintsOn = hintsOn && Object.values(image.files).some((e) => typeof e?.symbols?.low === 'string');
    image.prefetchSymbols = aheadQ === '0' ? false : aheadQ === 'beside' ? 'beside' : aheadQ === 'late' ? 'late' : aheadQ === '1' ? true : (image.symbolHintsOn ? false : 'late');
    trace(`symbol sidecars: ${image.symbolHintsOn ? 'the loader names headers and initializers from the manifest\'s hints, without them' : hintsOn ? 'this manifest has no hints: read where an address is named' : 'hints off (?engine-query=symbolhints=0)'}; ${image.prefetchSymbols === 'late' ? 'fetched after the images' : image.prefetchSymbols === 'beside' ? 'fetched beside each image, not awaited' : image.prefetchSymbols ? 'fetched beside each image and awaited before the initializers' : 'read when the loader asks'}${aheadQ !== null ? ` (?engine-query=symbolsahead=${aheadQ})` : ''}`);
    image.pageInFlight = new Set(Array.isArray(deviceConfig?.systemImageWarm?.inFlight) ? deviceConfig.systemImageWarm.inFlight : []);
    if (deviceConfig?.systemImageWarm?.text) trace(`system image warm-up by the page: ${deviceConfig.systemImageWarm.text}`);
    trace(`system image prefetch: ${image.prefetchOff ? `off (${options.get('prefetch') === '0' ? '?engine-query=prefetch=0' : 'the setting'})` : !image.hasGraph ? 'off (this manifest has no dependency records)' : `on (the closure of what the app links, ${image.prefetchConcurrency} requests in flight)`}`);
    if (!image.prefetchOff && image.hasGraph) {   // start immediately from app.info.executable.dylibs (already parsed by analyzeBundle) without waiting to inflate the executable
      const preDylibs = app.info?.executable?.dylibs;
      if (Array.isArray(preDylibs)) {
        const deps = preDylibs.map((d) => d.name).filter((n) => n.startsWith('/') && image.has(n));
        const n = image.prefetch(image.commonRoots.filter((p) => p.startsWith('/usr/lib/system/'))) + image.prefetch(deps);
        trace(`system image prefetch: ${n} files of the closure of the executable's ${deps.length} system dependents started`);
      } else {
        early(async () => {
          const exeBytes = typeof app.files.ensure === 'function' ? await app.files.ensure(app.executable) : app.files.get(app.executable); if (!exeBytes) return;
          const deps = rt.readDependencies(exeBytes).dylibs.map((d) => d.name).filter((n) => n.startsWith('/') && image.has(n));
          const n = image.prefetch(image.commonRoots.filter((p) => p.startsWith('/usr/lib/system/'))) + image.prefetch(deps);
          trace(`system image prefetch: ${n} files of the closure of the executable's ${deps.length} system dependents started`);
        });
      }
    }
    // Stream app binaries and system libraries as dyld reaches them (launchSliced fetchImage): each file is released right after mapping instead of holding hundreds of MiB inflated simultaneously.
    at('start: files read by earlier runs'); const warmed = image.warmOnDemand();   // the on-demand files (ICU items) earlier runs read, from the Cache API only: awaited before guest code runs (settled)
    // the interaction part of an interaction-trained shipped cache (<path>.interact.tcache: the system code of first scrolls, drags, taps and navigation pushes):
    // fetched, checked and imported after the first frame (interactPart below), never awaited by the launch; on by default, off with ?engine-query=systcacheinteract=0
    const systcacheInteract = options.get('systcacheinteract') !== '0';
    const fetched = [], fetchMs = 0, systemTcache = systcacheOn ? { on: true, why: systcacheWhy, blobs: null, warm: systcacheWarm, skipped: null, interact: systcacheInteract, interactPart: null } : null;
    if (!systcacheOn) trace(`system translation cache: off${!translate && options.get('systcache') === '1' ? ' (translation is off)' : ''}`);
    // CoreGraphics' rasterizer as native WebAssembly (runtime/libsystem/cg-raster.js, launch option cgRasterWasm): off by default; Controls › Execution › Advanced
    // (deviceConfig.cgRasterWasm) or ?engine-query=cgwasm=1 fetches the module the runtime ships; the query wins (cgwasm=0 keeps it off whatever the setting says)
    const cgWasmQuery = options.get('cgwasm'), cgWasmAsked = cgWasmQuery === '1' || (cgWasmQuery !== '0' && (headlessRender || deviceConfig?.cgRasterWasm === true));
    const cgWasmWhy = cgWasmQuery === '1' ? '?engine-query=cgwasm=1' : cgWasmQuery === '0' ? '?engine-query=cgwasm=0' : (headlessRender && deviceConfig?.cgRasterWasm !== true ? 'headless default' : 'the setting');
    let cgRasterBytes = false;
    if (cgWasmAsked) {
      if (workerCgRasterBytes instanceof Uint8Array) cgRasterBytes = workerCgRasterBytes;
      else { try { const r = await fetch(new URL('./runtime/cg-raster.wasm', import.meta.url)); if (!r.ok) throw new Error(`HTTP ${r.status}`); cgRasterBytes = workerCgRasterBytes = new Uint8Array(await r.arrayBuffer()); } catch (e) { cgRasterBytes = true; trace(`CoreGraphics rasterizer: native WebAssembly asked for (${cgWasmWhy}) but runtime/cg-raster.wasm was not read (${e.message}): the arm64 code runs`); } }
    }
    const cgRaster = { on: cgRasterBytes instanceof Uint8Array, asked: cgWasmAsked, why: cgWasmWhy };
    trace(`CoreGraphics rasterizer: ${cgRaster.on ? `native WebAssembly (${cgWasmWhy}, ${cgRasterBytes.length} bytes; the run's report says which path each fill took)` : `the guest's arm64 code${cgWasmAsked ? '' : ` (native WebAssembly off: ${cgWasmQuery === '0' ? '?engine-query=cgwasm=0' : 'the setting'})`}`}`);
    if (abortStart) { abortStart = false; starting = false; throw new Error('stopped before the program started'); }
    // the stop path: an 8-byte Int32 flag on a SharedArrayBuffer ([0]=stop, [1]=inputSignal) only where cross-origin isolation allows it; the slices path always runs
    let stopFlag = null;
    if (features.crossOriginIsolated && features.sharedArrayBuffer) { stopFlag = new Int32Array(new SharedArrayBuffer(8)); send('stopflag', stopFlag); }
    const stopPath = stopFlag ? 'Atomics flag (cross-origin isolated) plus messages between slices' : 'messages between slices (the page is not cross-origin isolated; the page terminates the Worker if a slice does not answer)';
    trace(`stop path: ${stopPath}`);
    // text metrics: the page's canvas metrics (OffscreenCanvas in this Worker); without OffscreenCanvas the deterministic estimate, said in the report
    let textMetrics, metricsKind;
    if (workerTextMetrics) { textMetrics = workerTextMetrics; metricsKind = 'OffscreenCanvas measureText'; }
    else { try { textMetrics = workerTextMetrics = rt.metrics.canvasTextMetrics(); metricsKind = 'OffscreenCanvas measureText'; } catch { textMetrics = rt.metrics.fakeTextMetrics; metricsKind = 'deterministic estimate (this Worker has no OffscreenCanvas)'; } }
    trace(`text metrics: ${metricsKind}`);
    const g = deviceConfig ?? { widthPt: 402, heightPt: 874, scale: 3, appearance: 'light', safeArea: { top: 62, leading: 0, bottom: 34, trailing: 0 } };
    trace(`input path: messages (an idle guest waits on a timer and returns to this message loop; ${stopFlag ? 'cross-origin isolated: the Atomics stop flag is also available' : 'no SharedArrayBuffer needed'})`);
    trace(`SwiftUI image: ${image.config}${image.config === 'release' ? ' (optimized build)' : ' (debug build)'}`);
    const carPath = `${app.appDir}/Assets.car`, carBytes = (pre?.car ? await pre.car : (typeof app.files.ensure === 'function' && app.files.has(carPath) ? await app.files.ensure(carPath) : app.files.get(carPath))) ?? null;
    at('start: key-value store'); const kv0 = await kvEarly, storage = rt.memoryStorage(kv0);   // @AppStorage's host key-value store, kept per bundle id

    // the device services' host (services/HOST-CONTRACT.md) and the keychain (security/HOST-CONTRACT.md): every permission prompt goes to the page, the choice is stored per app beside the container
    // and shown in the Device panel; nothing is pre-granted. Without a kept container (Controls) the choices live for this run only.
    at('start: stored permissions and keychain'); sysBundle = app.info?.bundleId ?? null; sysKeep = deviceConfig?.keepContainer !== false && !!sysBundle; const sysLoaded = await sysEarly; sys = sysLoaded.system; for (const n of sysLoaded.notes) trace(`stored data: ${n}`); runOnly = {}; prompts.clear(); notifications.clear();
    const servicesEvent = (kind, detail) => { const e = { kind, ...detail }; send('services', e); };
    const permissions = {
      status: (service) => runOnly[service] ?? sys.permissions[service] ?? null,
      record: (service, value) => { sys.permissions[service] = value; persistSystem(); sendPermissions(); },
      request: (service, detail) => new Promise((resolve) => { const id = ++promptSeq; prompts.set(id, { service, resolve }); send('permission-prompt', { id, service, detail, app: app.info?.displayName ?? app.info?.bundleId ?? 'The app' }); }),
    };
    const servicesHles = [...rt.servicesHle({ permissions, onEvent: servicesEvent, notifications: { present: (n, respond) => { notifications.set(n.id, respond); send('notification', n); } },
        state: { load: (key) => sys.state[key] ?? null, save: (key, text) => { sys.state[key] = text; persistSystem(); } } }),
      // the system frameworks front's host (reports of documented-unavailable APIs, what the system would terminate the app for) and the web sign-in sheet (ASWebAuthenticationSession): without the first, an unavailable API answers as in strict mode even when the person chose tolerant mode
      ...(rt.sysframeworksHle ? rt.sysframeworksHle({ onEvent: (kind, detail) => servicesEvent(`sysframeworks:${kind}`, detail) }) : []),
      ...webAuthenticationHle({ request: (url, scheme, ephemeral) => new Promise((resolve) => { const id = ++promptSeq; webAuths.set(id, resolve); send('webauth', { id, url, scheme, ephemeral, app: app.info?.displayName ?? app.info?.bundleId ?? 'The app' }); }), onEvent: (kind, detail) => servicesEvent(`sysframeworks:${kind}`, detail) }),
      ...rt.securityHle({ onEvent: (kind, detail) => servicesEvent(`keychain:${kind}`, detail), keychain: { load: () => (sys.keychain ? new Uint8Array(sys.keychain) : null), save: (bytes) => { sys.keychain = new Uint8Array(bytes); persistSystem(); } } })];
    sendPermissions();    const thisRun = ++runNumber;
    // what this run starts that outlives a call (timers, requests, sockets): released by `reset` when the Worker is kept for the next Run (keepworker); events of a released run reach nothing
    const scope = { live: true, timers: new Set(), fetchIds: new Set(), wsIds: new Set() }, live = (fn) => (...a) => { if (scope.live) return fn(...a); };
    const runWake = live(wake);
    // the SwiftUI host loop renders on `frame` events and does not yet say that work done off input (a request's completion handled on the main queue) needs a
    // frame (abi: NEEDED-FROM-ABI in lab-ui/NOTES.md); until it does, the end of a request asks for two frames, as a display link would after that work ran
    let refreshTimers = [];
    const refreshAfterNetwork = () => { for (const t of refreshTimers) { clearTimeout(t); scope.timers.delete(t); } refreshTimers = [60, 300].map((ms) => { const t = setTimeout(() => { scope.timers.delete(t); run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - t0 }); }, ms); scope.timers.add(t); return t; }); };
    const networkRoutes = createNetworkRoutes({ send: (ev, data) => send(ev, data) });
    networkRoutes.setRules(workerNetRouteRules);
    const fetchTransport = createFetchTransport({
      getSettings: networkSettings,
      routes: networkRoutes,
      getHarReplay: () => workerHarRuntime.platform.harReplay,
      onHarHit: live(() => send('harReplay', describeHarReplay(workerHarRuntime))),
      log: live((entry) => { send('network', { ...entry, run: thisRun }); if (entry.done) refreshAfterNetwork(); }),
      onClientIdentity: live((entries) => send('mtls', entries)),
      onTrace: live((line) => trace(line)),
    });
    const transport = { ...fetchTransport, start: (request, emit) => { scope.fetchIds.add(request?.id); return fetchTransport.start(request, live(emit)); } };
    const ns0 = networkSettings();
    trace(`network: URLSession through this Worker's fetch; connectivity ${ns0.connectivity ?? 'online'}${ns0.allowAll === false ? `, only the hosts ${ns0.hosts || '(none)'}` : ''}${ns0.redirects ? `, redirect hosts: ${ns0.redirects.replace(/\s*\n\s*/g, '; ')}` : ''}${ns0.clientCertHosts || ns0.clientCertAuto === true ? `, mTLS ${[ns0.clientCertAuto === true ? 'automatic' : null, ns0.clientCertHosts ? `hosts ${ns0.clientCertHosts}` : null].filter(Boolean).join(' + ')}` : ''}`);
    // BSD sockets over the SAME transport as URLSession (macho/NOTES-FOR-LAB-UI.md, "Sockets: the host contract"): its rules, mocks, redirects and log apply; every emit wakes the
    // pending waitForEmbedder (a thread blocked in read/poll/select on a socket waits for the embedder); cancel(id) aborts the in-flight fetch (the transport ignores what follows).
    // report entries (DNS, refused raw TLS / UDP / non-HTTP bytes, no network) go to the Network panel as socket traffic.
    const socketTransport = { start: (request, emit) => transport.start(request, (event) => { emit(event); runWake(); }), cancel: (id) => { transport.cancel(id); runWake(); } };
    const socketReport = (entry) => { const scheme = /^([a-z]+):/.exec(entry.url ?? '')?.[1] ?? 'tcp'; send('network', { ...entry, id: `socket-report-${++socketReports}`, socket: true, method: scheme.toUpperCase(), status: null, done: true, run: thisRun }); };
    let socketReports = 0;
    // WebSocket tasks (NSURLSessionWebSocketTask): the browser's WebSocket from this Worker under the same device rules, its sockets in the same Network panel (ws-transport.mjs, lab_ws_* in ws-host.mjs); every event wakes a waiting guest thread
    const wsTransport = createWebSocketTransport({ getSettings: networkSettings, log: live((entry) => { send('network', { ...entry, run: thisRun }); wake(); }) });
    const wsWake = { open: (request, emit) => { scope.wsIds.add(request?.id); return wsTransport.open(request, live((event) => { emit(event); wake(); })); }, send: (id, kind, data) => wsTransport.send(id, kind, data), close: (id, code, reason) => { wsTransport.close(id, code, reason); runWake(); } };
    scope.cancelNetwork = () => { for (const id of scope.fetchIds) { try { fetchTransport.cancel(id); } catch { /* already ended */ } } for (const id of scope.wsIds) { try { wsTransport.close(id, 0, ''); } catch { /* already closed */ } } try { fetchTransport.close?.(); } catch { /* ignored */ } };
    const network = { transport: socketTransport, settings: networkSettings, report: live(socketReport), onChange: (fn) => { notifyNetworkChange = fn; } };
    if (headlessRender) trace('rendering: headless on (on-demand): frames and bitmaps are deferred until requested');
    at('start: UI bridge and host modules'); const bridge = rt.createBridge({
      headlessRender,
      launchURL: deviceConfig?.launchURL,
      onSwiftUILaunchURL: (url) => { pageEvents.openURL++; trace(`device: ${url} queued at launch (onOpenURL)`); },
      transport, wsTransport: wsWake, onWake: runWake, carBytes, storage, surface: (({ widthPt, heightPt, scale, safeArea, orientation }) => ({ width: widthPt, height: heightPt, scale, scheme: g.appearance, safe: safeOf({ safeArea }), orientation: orientation === 'landscape' ? 3 : undefined }))(device?.widthPt ? device : g), textMetrics, send, trace: (l) => trace(l), languages: [g.language ?? 'en'],   // surface: the latest screen (a device change during the start is the screen the app starts with)
      steps: (p) => [...p.threads.threads.values()].reduce((a, t) => a + t.cpu.steps, 0), onPhase: (name, p) => {
        phase = name; const steps = [...p.threads.threads.values()].reduce((a, t) => a + t.cpu.steps, 0); trace(`boot: ${name} at ${steps} instructions, ${(performance.now() - t0).toFixed(0)} ms after Run`); send('state', { state: 'running', text: `${name} · ${(steps / 1e6).toFixed(1)} M instructions` });
        if (name === 'first frame') {
          try { p?.memory?.tier?.trimMemory?.({ aggressive: false }); } catch {}
          try { p?.memory?.decodeCache?.trim?.({ aggressive: false }); } catch {}
          run?.onFirstFrameForImports?.();
          run?.onFirstFrameForInteract?.();
          const st = run, tier = p?.memory?.tier;
          if (st && tier?.tierUpOneHotModule) {
            let sent = 0, inFlight = 0; const MAX_TIER = 24;
            const pump = () => {
              st.tierUpTimer = null;
              if (!scope.live || st.finished || st.stopRequested || sent >= MAX_TIER) return;
              const now = performance.now();
              if (bridge.userInteracting?.() || now - pluginServe.lastInputAt < 350 || (pluginServe.lastInputAt > 0 && now - pluginServe.lastInputAt < 2500 && now - (st.lastFrameAt ?? 0) < 250)) {
                st.tierUpTimer = setTimeout(pump, 150); return;
              }
              while (inFlight < 1 && sent < MAX_TIER) {
                const ok = tier.tierUpOneHotModule((res) => {
                  inFlight = Math.max(0, inFlight - 1);
                  if (res?.cancelled) sent = Math.max(0, sent - 1);
                  if (scope.live && !st.finished && !st.stopRequested && sent < MAX_TIER && st.tierUpTimer === null) {
                    st.tierUpTimer = setTimeout(pump, 0);
                  }
                });
                if (!ok) break;
                inFlight++; sent++;
              }
            };
            st.pauseTierUp = () => {
              if (st.tierUpTimer !== null) { clearTimeout(st.tierUpTimer); st.tierUpTimer = null; }
              st.prewarmPool?.cancelTierUp?.();
            };
            st.scheduleTierUp = (delay = 200) => {
              if (!scope.live || st.finished || st.stopRequested || sent >= MAX_TIER) return;
              if (st.tierUpTimer !== null) clearTimeout(st.tierUpTimer);
              st.tierUpTimer = setTimeout(pump, delay);
            };
            st.tierUpTimer = setTimeout(pump, 0);
          }
        }
      } });
    // the app's data container (IndexedDB, per bundle id) and the persistent translation cache (Cache API, per executable): both were pre-opened in preload() and started in loadApp(), so awaiting both in parallel finishes in ~1-2 ms and lets launchSliced know warmAppCache before loadMainStreaming() runs earlySysCache.
    const bundleId = app.info?.bundleId ?? null, keep = deviceConfig?.keepContainer !== false && bundleId;
    at('start: app data container'); const [containerLoaded, tcacheLoaded] = await Promise.all([containerEarly, tcacheEarly]), snapshot = containerLoaded.snapshot; for (const n of containerLoaded.notes) trace(`stored data: ${n}`);
    if (!storageStatus.ok) trace(`app data storage is unavailable in this browser context (${storageStatus.error}): the run goes on without restoring or keeping its container, permissions and keychain`);
    const translationCache = deviceConfig?.translationCache === false || !tcacheLoaded ? null : guardTranslationCache(tcacheLoaded, app.executable);
    const args = Array.isArray(deviceConfig?.launchArgs) ? deviceConfig.launchArgs : [];
    trace(`launch arguments: ${args.length ? JSON.stringify(args) : 'none'}; container: ${keep ? (snapshot ? `restored (${Object.keys(snapshot).length} entries)` : 'empty') : 'not kept'}; translation cache: ${translationCache ? 'enabled' : 'off'}`);
    const tolerant = deviceConfig?.tolerate === 'report';
    const clockMode = options.get('clock') ?? deviceConfig?.clock ?? 'hybrid';
    trace(`guest clock: ${clockMode}${options.get('clock') ? ' (set by ?engine-query=clock)' : ''}${clockMode === 'hybrid' ? ' (device time while the app works, real time while every thread waits)' : clockMode === 'host' ? ' (the browser\'s clock)' : ''}`);
    trace(`engine mode: ${tolerant ? 'tolerant (a missing function answers zero/nil, a missing class is nil; each is named and counted in the report)' : 'strict (a missing function or class stops the run by name where it is first used)'}`);
    const faultReport = deviceConfig?.faultReport === true;
    trace(`debug: detailed crash report ${faultReport ? 'on (a segmentation fault, bad free or trap stops the run with the registers, the memory at each pointer register, every thread\'s backtrace and the heap history; every allocation is recorded, so the run is slower)' : 'off'}`);
    // the errors the app throws, caught or not (macho/thrown-errors.js): on by default (Controls › Execution › Record thrown errors; ?engine-query=thrown=0|1)
    const thrownErrors = options.get('thrown') === '0' ? false : options.get('thrown') === '1' ? true : deviceConfig?.thrownErrors !== false;
    trace(`debug: thrown errors ${thrownErrors ? 'recorded (every Swift error and Objective-C exception the app throws, caught or not: Diagnostics summary › Thrown errors)' : 'not recorded'}${options.get('thrown') ? ' (set by ?engine-query=thrown)' : ''}`);
    const fatalTrapMode = ['stop', 'park', 'pause'].includes(deviceConfig?.fatalTrapMode) ? deviceConfig.fatalTrapMode : 'stop';
    if (Array.isArray(deviceConfig?.breakpoints)) debugSpecs = deviceConfig.breakpoints;
    debugState.pauseRequested = false; debugState.onPause = null;
    trace(`fatal traps (BRK): ${fatalTrapMode === 'park' ? 'park crashing background thread and pause main thread in debugger (every parked trap is reported)' : fatalTrapMode === 'pause' ? 'pause in debugger' : 'stop the app (default)'}`);
    // keepworker: the page says whether this Worker is fresh or kept from an earlier Run (engine-api.mjs beginRun); named in the trace and the run's report
    const engineWorker = deviceConfig?.engineWorker && typeof deviceConfig.engineWorker.text === 'string' ? { ...deviceConfig.engineWorker, workerRun: thisRun } : null;
    if (engineWorker) trace(`engine Worker: ${engineWorker.text}`);
    // compiler Workers (off by default until measured on the published site: Controls › Execution › Translate on compiler Workers, deviceConfig.translateOnWorkers,
    // or ?engine-query=tcompile=worker; the query wins: tcompile=<anything else> or compilerworkers=0 keeps them off): the tier still finds each hot region's blocks on
    // this thread, and a Worker makes the bodies and the module (the same bytes; engine/translate.js compileBlocksBatch). Off: everything is translated here.
    const warmAppCache = (tcacheLoaded?.bytes ?? 0) > 0;
    const tcompileQuery = options.get('tcompile'), tcompileWorker = tcompileQuery === 'worker' || (tcompileQuery === null && ((headlessRender && !warmAppCache) || deviceConfig?.translateOnWorkers === true));
    const tcompileWhy = tcompileQuery !== null ? `?engine-query=tcompile=${tcompileQuery}` : (headlessRender && deviceConfig?.translateOnWorkers !== true ? (warmAppCache ? 'headless warm cache' : 'headless default') : 'the setting');
    const compilerWorkersOn = translate && tcompileWorker && features.nestedWorkers && !disabled.includes('compilerworkers') && options.get('compilerworkers') !== '0';
    if (compilerWorkersOn) (workerCompilerPool ??= createCompilerPool({ query: self.location.search }))?.warm?.(2);
    trace(options.get('swiftuicull') === '0' ? 'SwiftUI paint: every leaf is painted, also off-screen ones (?engine-query=swiftuicull=0)' : 'SwiftUI paint: off-screen leaves are left out of the frames (on by default; ?engine-query=swiftuicull=0 paints them all)');
    trace(`multithreading: compiler Workers ${compilerWorkersOn ? `on (${tcompileWhy}: regions emitted and compiled in them)` : `off (${!tcompileWorker ? `translation on this thread (${tcompileWhy}; Translate on compiler Workers or ?engine-query=tcompile=worker moves emitting and compiling to them)` : !translate ? 'translation is off' : !features.nestedWorkers ? 'no nested Workers' : 'disabled'})`}; parallel guest threads ${parallelThreadsOn ? 'on (SharedArrayBuffer + crossOriginIsolated)' : `off (${!features.crossOriginIsolated ? 'no COOP/COEP' : !features.sharedMemory64 ? 'no shared memory64' : deviceConfig?.parallelThreads === false ? 'disabled in Controls' : 'disabled'})`}`);
    const state = { tierTuningText, engineWorker, scope, faultReport, thrownErrors, fatalTrapMode, servicesHles, clock: clockMode, network, networkRoutes, fetchTransport, tolerant, bundleId, keep, snapshot, storage, kv0, translationCache, systemTcache, warmed, cgRasterBytes, args, adsConfig: deviceConfig?.ads ?? null, stopRequested: false, finished: false, image, features, translate, fetched, fetchMs, startedAt: t0, stopFlag, bridge: bridge, metricsKind, textMetrics, compilerWorkersOn, compilerWorkersWhy: tcompileWhy, prewarmWorkersOn, cgRaster, parallelThreadsOn, headlessRender, userSetWarmThreshold, compilerPool: null, prewarmPool: null, guestPool: null };
    at('start: handing over to the run'); run = state; starting = false;
    state.done = execute(state, rt, features, translate, image, stopFlag, stopPath);
    return { fetched: fetched.length, networkBytes: image.stats.networkBytes, cacheBytes: image.stats.cacheBytes };
  },

  /** Test hook: blocks the Worker for `ms` (a host function that never returns to the message loop), to exercise the page's terminate fallback of Stop. */
  debugHang({ ms }) { const end = performance.now() + ms; while (performance.now() < end); },
  setDevice(config) {   // size/scale/safe-area/appearance/Dynamic Type changes reach the guest as the bridge's environment and screen events
    const before = device; device = config; if (before?.network?.connectivity !== config?.network?.connectivity) notifyNetworkChange?.(); const b = run?.bridge; if (!b || !before) return;
    pushEnvIfChanged(config.appearance, config.dynamicType, config.scale);
    // a new screen size, scale or safe area (another iPhone model, the orientation) reaches the running app as a resize ('screen' event): UIKit resizes the scene's windows with
    // viewWillTransitionToSize:, trait and safe-area changes and a layout pass; SwiftUI's App host lays the scene out at the new size. The app is not launched again.
    if (before.widthPt !== config.widthPt || before.heightPt !== config.heightPt || before.scale !== config.scale || JSON.stringify(before.safeArea) !== JSON.stringify(config.safeArea) || before.orientation !== config.orientation) {
      const orientation = orientationOf(config, b);
      b.push({ kind: 'screen', width: config.widthPt, height: config.heightPt, scale: config.scale, safe: safeOf(config), orientation }); pageEvents.screen++;
      trace(`device: ${config.model ?? 'screen'} ${config.widthPt} × ${config.heightPt} pt at ${config.scale}x (was ${before.widthPt} × ${before.heightPt} at ${before.scale}x) sent to the running app as a resize, ${ORIENTATION_NAMES[orientation]}${swiftuiRun() || uikitRun() ? '' : ' (queued: the app has not started a main loop that takes device events yet)'}`);
    }
  },
  setEnvironment(env) {   // appearance and Dynamic Type reach the guest as `environment` events (dynamicTypeSize: xSmall ... accessibility5)
    const wasConnectivity = networkSettings().connectivity; environment = env; if (networkSettings().connectivity !== wasConnectivity) notifyNetworkChange?.();
    pushEnvIfChanged(env.appearance, env.dynamicType, device?.scale ?? 3);
  },
  /** The page's Home gesture and the tab's visibility: { phase: 'background' | 'foreground', settleMs }. A UIKit-lifecycle app gets the scene and application notifications; `settleMs` lets it handle them before a stop. */
  async lifecycle({ phase, settleMs = 0, source = null }) {
    const b = run?.bridge; if (!b || run.finished) return { delivered: false };
    if (phase !== 'background' && phase !== 'foreground') throw new Error(`unknown lifecycle phase ${phase}`);
    pageEvents.last = { phase, source: source === 'home' || source === 'visibility' ? source : null, delivered: !!(swiftuiRun() || uikitRun()), atMs: performance.now() };   // source: the page's Home action (sends background, then stops the run) or the tab's visibility
    if (swiftuiRun()) {   // SwiftUI: the scene phase walks active <-> inactive <-> background (the host runs the graph between steps), the views' scenePhase and the Scene's onChange see each step
      const scenePhase = phase === 'background' ? 'background' : 'active'; b.push({ kind: 'scenePhase', phase: scenePhase }); pageEvents[phase]++; pageEvents.scenePhase++; trace(`device: ${phase} sent to the app as scenePhase ${scenePhase}`);
      if (settleMs) await new Promise((r) => setTimeout(r, settleMs)); return { delivered: true };
    }
    if (!uikitRun()) { pageEvents.notDelivered.push(phase); trace(`device: ${phase} not delivered: the app has not started a main loop that takes device events`); return { delivered: false }; }
    b.push({ kind: 'lifecycle', phase }); pageEvents[phase]++; trace(`device: ${phase} sent to the app (scene and application notifications)`);
    if (settleMs) await new Promise((r) => setTimeout(r, settleMs)); return { delivered: true };
  },
  /** Send an incoming URL to the active guest main loop. */
  openURL({ url }) {
    const b = run?.bridge; if (!b || run.finished) return { delivered: false, reason: 'no app is running' };
    let u; try { u = new URL(String(url)); } catch { return { delivered: false, reason: 'not a URL' }; }
    if (swiftuiRun() || uikitRun()) {
      b.push({ kind: 'openURL', url: u.href });
      pageEvents.openURL++;
      trace(swiftuiRun() ? `device: ${u.href} opened in the app (onOpenURL)` : `device: ${u.href} queued for the UIKit delegate`);
      return { delivered: true };
    }
    pageEvents.notDelivered.push('openURL');
    trace(`device: ${u.href} not delivered: the app has not started a main loop that takes it`);
    return { delivered: false, reason: 'no main loop' };
  },
  /** The device's memory warning (Controls: Memory warning). */
  memoryWarning() {
    const b = run?.bridge; if (!b || run.finished) return { delivered: false };
    if (!uikitRun()) { pageEvents.notDelivered.push('memoryWarning'); trace('device: memory warning not delivered: a SwiftUI-lifecycle app has no memory warning event in the SwiftUI host (UIKit apps get applicationDidReceiveMemoryWarning)'); return { delivered: false }; }
    b.push({ kind: 'memoryWarning' }); pageEvents.memoryWarning++; trace('device: memory warning sent to the app (applicationDidReceiveMemoryWarning, didReceiveMemoryWarning of every view controller)'); return { delivered: true };
  },
  /** `id` is the touch's index (0 the primary; 1 and up the further fingers of a multi-touch gesture). Only a UIKit-lifecycle app has a use for more than one touch: a further touch sent to a SwiftUI app (one pointer) is dropped and counted, never delivered as a second primary. */
  pointer({ kind, x, y, timeStamp, origin, id = 0, seq }) {
    pluginServe.lastInputAt = performance.now();
    if (kind === 'down') run?.pauseTierUp?.();
    else if (kind === 'up' || kind === 'cancel') run?.scheduleTierUp?.(400);
    const b = run?.bridge; if (!b) { ignoredInput++; return; }
    if (id > 0 && !b.stats.lifecycle?.startsWith('UIKit')) { ignoredTouches++; return; }
    b.push({ kind: 'pointer', phase: kind, x, y, timeMs: clockOf(timeStamp, origin), ...(id > 0 ? { id } : {}), ...(seq !== undefined ? { seq } : {}) });
  },
  /** Test hook: hands the page run-time pixels as the engine would (the generic `bitmap` message: { id, width, height, bytesPerRow, data: ArrayBuffer, premultiplied BGRA }, transferred, not copied). */
  debugBitmap({ id, width, height, bgra }) { const data = new Uint8Array(bgra).buffer; send('bitmap', { id, width, height, bytesPerRow: width * 4, data }, [data]); },
  // a display refresh of the page: its requestAnimationFrame time on the page's clock (origin: the page's timeOrigin), for the bridge's frame pacing (bridge.mjs vsync)
  vsync({ t, origin }) { run?.bridge?.vsync?.(origin + t - performance.timeOrigin); },
  setHeadless({ enabled }) {
    const on = enabled === true;
    const res = run?.bridge?.setHeadless?.(on) ?? { headlessRender: on, flushedBitmaps: 0 };
    trace(`rendering: headless ${on ? 'on (on-demand)' : 'off (continuous)'}`);
    return { headlessRender: on, loaded: !!run, flushedBitmaps: res.flushedBitmaps ?? 0 };
  },
  renderFrame() {
    if (!run) throw new Error('No app is running.');
    const flushedBitmaps = run.bridge?.flushBitmaps?.() ?? 0;
    return { flushedBitmaps, frameNumber: run.bridge?.stats?.frames ?? 0, headless: false };
  },
  wheel({ x, y, dx, dy, timeStamp, origin, seq }) { pluginServe.lastInputAt = performance.now(); run?.pauseTierUp?.(); run?.scheduleTierUp?.(400); const b = run?.bridge; if (b) b.push({ kind: 'wheel', x, y, dx, dy, timeMs: clockOf(timeStamp, origin), ...(seq !== undefined ? { seq } : {}) }); else ignoredInput++; },
  key() { ignoredKeys++; },
  /** The page's text input (the DOM element over the focused field) answering textinput focus: { id, input: 'text'|'submit'|'blur', text, selectionStart, selectionEnd }. */
  textInput(msg) { pluginServe.lastInputAt = performance.now(); run?.bridge?.push({ kind: 'textInput', ...msg }); },
  /** A web view's navigation report from the page's iframe layer: { id, code: 'start'|'commit'|'finish'|'fail'|'title', url, title, error }. */
  /** The start-up handshake: which build this Worker was loaded as (its URL's ?b=) and which stored formats it reads; the page compares and shows "this tab has an older copy of the lab" when they differ. */
  hello() { return { build: options.get('b'), formats: { container: FORMAT }, protocol: PROTOCOL }; },
  /** The page started this Worker ahead of the first Run (engine-api.mjs prewarm): the engine's runtime modules are loaded now; a failure is said by `start`, which loads them again. */
  preload({ systemImageManifest = null, headless = false } = {}) {
    preloadContainerDB();
    loadRuntime().then((rt) => {
      rt?.preloadBrowserTranslationCache?.();
      if (!warmLibSystemDone && rt?.createLibSystem) {
        warmLibSystemDone = true;
        try { rt.createLibSystem({ cpu: {} }, { env: {} }); } catch {}
      }
      if (typeof OffscreenCanvas !== 'undefined') try { workerTextMetrics ??= rt?.metrics?.canvasTextMetrics?.() ?? null; } catch {}
    }).catch(() => {});
    manifestAhead(systemImageManifest);
    if (!workerPreopenedCache && typeof caches === 'object' && !disabled.includes('caches')) {
      workerPreopenedCache = caches.open('ios-lab-system-image-v1').then(async (cache) => {
        try { const keys = await cache.keys(); return { cache, keys: new Set(keys.map((r) => r.url)) }; } catch { return { cache, keys: null }; }
      }).catch(() => null);
    }
    if (headless && !workerCgRasterBytes && !disabled.includes('cgwasm') && options.get('cgwasm') !== '0') {
      fetch(new URL('./runtime/cg-raster.wasm', import.meta.url))
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .then((buf) => { if (buf && !workerCgRasterBytes) workerCgRasterBytes = new Uint8Array(buf); })
        .catch(() => {});
    }
    // Keep idle preload lean: open caches, manifest, and runtime modules without eagerly spawning 6 compiler Workers or allocating 64+ MiB Wasm memory before an app is opened.
    const tq = options.get('tcompile');
    if (headless && typeof Worker === 'function' && (tq === 'worker' || tq === null) && !disabled.includes('compilerworkers') && options.get('compilerworkers') !== '0') {
      try { (workerCompilerPool ??= createCompilerPool({ count: 2, query: self.location.search }))?.warm?.(1); } catch {}
    }
  },
  memoryTrim({ aggressive = false } = {}) {
    evictWorkerMemory({ aggressive: aggressive === true });
    return { ok: true, aggressive: aggressive === true };
  },
  stopWarm() {
    warmAbort = true;
    stopIdleTierUp();
  },
  async warmSystem({ config = 'release', tcache = true, systemImageManifest = null } = {}) {
    if (warmRunning || run || starting) return;
    if (options.get('syswarm') === '0' || options.get('prewarm') === '0' || options.get('translate') === '0' || options.get('tier') || options.get('tieroff') || disabled.includes('wasm')) return;
    warmAbort = false;
    warmRunning = true;
    try {
      const [rt, ahead, cacheInfo] = await Promise.all([
        loadRuntime().catch(() => null),
        (manifestAhead(systemImageManifest) ?? Promise.resolve(null)).catch(() => null),
        (workerPreopenedCache ?? Promise.resolve(null)).catch(() => null),
      ]);
      if (warmAbort || run || starting || !rt || !ahead?.manifest) return;
      const manifest = ahead.manifest;
      const effConfig = rt.releaseOnly?.(manifest) ? 'release' : (config === 'debug' ? 'debug' : 'release');
      const files = rt.configFiles(manifest, effConfig);
      if (!Array.isArray(manifest.common) || !Object.values(manifest.files ?? {}).some((e) => Array.isArray(e?.deps))) return;
      const layout = buildSysImageLayoutFromFiles(files, manifest.common, effConfig, rt);
      if (!layout) return;
      workerSysLayout = layout;
      const base = new URL('./runtime/system-image/', import.meta.url).href;
      const releaseBase = new URL('../system-image-release/', base).href;
      const urlOf = (p, e) => new URL(p.slice(1), e?.variant === 'release' ? releaseBase : base).href;
      const cache = cacheInfo?.cache ?? null, cacheKeys = cacheInfo?.keys ?? null;
      const canDecomp = (fmt) => { try { new DecompressionStream(fmt); return true; } catch { return false; } };
      const nativeBr = !disabled.includes('br') && !disabled.includes('decompression') && canDecomp('brotli');
      const nativeGz = !disabled.includes('gz') && !disabled.includes('decompression') && canDecomp('gzip');
      const isLoopback = /^(?:https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/)|file:\/\/)/.test(base) && !/[?&]verify=1\b/.test(self.location?.search ?? '');
      const verifySha = !isLoopback && typeof crypto?.subtle?.digest === 'function';
      const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const fetchOne = async (p, e, url, priority = 'low') => {
        if (warmAbort || run || starting || !e?.sha256) return null;
        if (cache) {
          const key = rt.cacheKeyOf(base, e.sha256);
          if (!cacheKeys || cacheKeys.has(key.url)) {
            try {
              const hit = await cache.match(key);
              if (hit) return null;
            } catch {}
          }
        }
        if (warmAbort || run || starting) return null;
        const forms = [];
        if (e.brSize && nativeBr) forms.push({ suffix: '.br', fmt: 'brotli' });
        if (e.gzSize && nativeGz) forms.push({ suffix: '.gz', fmt: 'gzip' });
        forms.push({ suffix: '', fmt: null });
        for (const form of forms) {
          if (warmAbort || run || starting) return null;
          try {
            const resp = await fetch(url + form.suffix, { priority });
            if (!resp.ok) continue;
            let bytes;
            if (!form.fmt) {
              bytes = new Uint8Array(await resp.arrayBuffer());
            } else {
              const raw = new Uint8Array(await resp.arrayBuffer());
              const hostDecoded = form.fmt === 'gzip' && !(raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
              bytes = hostDecoded ? raw : new Uint8Array(await new Response(new ReadableStream({ start(c) { c.enqueue(raw); c.close(); } }).pipeThrough(new DecompressionStream(form.fmt))).arrayBuffer());
            }
            if (bytes.length !== e.size) continue;
            if (verifySha) { const d = hex(await crypto.subtle.digest('SHA-256', bytes)); if (d !== e.sha256) continue; }
            return bytes;
          } catch {}
        }
        return null;
      };
      // Disk-only Cache API warm-up (zero idle Wasm memory / zero idle compiler Worker isolates / zero 180 MiB RAM hoarding):
      // streams common system libraries and launch .tcache blobs into the Cache API and drops each buffer immediately so cold open reads from local Cache API while idle RAM stays minimal.
      const closure = rt.closureOf(files, manifest.common);
      if (!warmLibSystemDone && rt.createLibSystem) {
        warmLibSystemDone = true;
        try { rt.createLibSystem({ cpu: {} }, { env: {} }); } catch {}
      }
      const warmList = [];
      for (const p of closure) {
        const e = files[p];
        if (!e || e.link || e.notPublished || e.onDemand || !e.sha256) continue;
        if (tcache && e.tcache?.sha256) {
          const tkey = rt.cacheKeyOf(base, e.tcache.sha256);
          if (!cacheKeys || !cacheKeys.has(tkey.url)) warmList.push({ p: `${p}.tcache`, e: { ...e.tcache, variant: e.variant }, url: `${urlOf(p, e)}.tcache`, priority: 'low' });
        }
        const bkey = rt.cacheKeyOf(base, e.sha256);
        if (!cacheKeys || !cacheKeys.has(bkey.url)) warmList.push({ p, e, url: urlOf(p, e), priority: 'low' });
      }
      const warmQueue = warmList.slice();
      await Promise.all(Array.from({ length: Math.min(2, warmQueue.length) }, async () => {
        while (!warmAbort && !run && !starting && warmQueue.length) {
          const item = warmQueue.shift();
          const bytes = await fetchOne(item.p, item.e, item.url, item.priority);
          if (bytes && cache && !warmAbort) {
            const key = rt.cacheKeyOf(base, item.e.sha256);
            cacheKeys?.add(key.url);
            await cache.put(key, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
          }
        }
      }));
    } finally {
      warmRunning = false;
    }
  },
  /** The person's answer to a permission prompt the Worker sent (`permission-prompt`): { id, value (a code or { code, options }), once }. */
  permissionAnswer({ id, value, once }) { const p = prompts.get(id); if (!p) return; prompts.delete(id); if (once) runOnly[p.service] = value; else { sys.permissions[p.service] = value; delete runOnly[p.service]; persistSystem(); } sendPermissions(); p.resolve(value); },
  /** An edit of a stored choice from the Device panel while the app runs: { service, value | null }. */
  setPermission({ service, value }) { if (value === null || value === undefined) delete sys.permissions[service]; else sys.permissions[service] = value; delete runOnly[service]; persistSystem(); sendPermissions(); },
  /** The person's response to a presented notification: { id, action ('default' | 'dismiss' | an action identifier), text }. */
  notificationResponse({ id, action, text }) { const r = notifications.get(id); if (r) { notifications.delete(id); r(action, text); } },
  /** The user's answer to a share request: { id, completed }. */
  webAuthAnswer({ id, url }) { const r = webAuths.get(id); if (!r) return; webAuths.delete(id); r(typeof url === 'string' ? url : null); wake(); },
  shareAnswer(msg) { run?.bridge?.push({ kind: 'share', ...msg }); },
  webReport(msg) { run?.bridge?.push({ kind: 'web', ...msg }); },

  /**
   * keepworker (page engine-api.mjs stop({ keep })): after Stop answered, the ended run is released so the next Run of the same app in this Worker sees nothing of it: the guest
   * process (memory, threads, translation tier, decode cache), the bridge, its timers, requests and sockets (cancelled, their late events dropped), pending prompts, the
   * stored-data writes still in flight (awaited), and every per-run global of this module. What stays is what is the same for every run: the loaded engine modules (warm code).
   * Refused (the page then terminates the Worker as without the flag) while a run is starting or running, or after an uncaught error in this Worker.
   */
  async reset() {
    if (starting) return { ok: false, why: 'a run is still starting' };
    if (run && !run.finished) return { ok: false, why: 'the run has not ended' };
    if (uncaught) return { ok: false, why: `an uncaught error in the Worker (${uncaught})` };
    const ended = run, released = { run: runNumber, timers: 0, requests: 0, sockets: 0, prompts: prompts.size + notifications.size + webAuths.size, writes: pendingWrites.size };
    flushPartial(); flush();   // the ended run's last output goes out before the release
    if (ended) {
      const sc = ended.scope; if (sc) { sc.live = false; released.timers = sc.timers.size; for (const t of sc.timers) clearTimeout(t); sc.timers.clear(); released.requests = sc.fetchIds.size; released.sockets = sc.wsIds.size; sc.cancelNetwork?.(); sc.fetchIds.clear(); sc.wsIds.clear(); }
      clearInterval(ended.memSampler); clearTimeout(ended.memTimer); clearInterval(ended.beatTimer); clearTimeout(ended.tierUpTimer); clearTimeout(ended.importFallbackTimer); try { ended.bridge?.close(); } catch { /* already closed */ }
      try { ended.networkRoutes?.cancelAll?.(); } catch { /* already closed */ }
      if (ended.compilerPool && ended.compilerPool === workerCompilerPool) { try { workerCompilerPool.cancelPending?.(); workerCompilerPool.reclaimNow?.(); } catch {} }
      else { try { ended.compilerPool?.terminate(); } catch { /* already stopped */ } }
      if (ended.prewarmPool && ended.prewarmPool === workerPrewarmPool) { try { workerPrewarmPool.cancelPending?.(); workerPrewarmPool.reclaimNow?.(); } catch {} }
      try { ended.guestPool?.terminate(); } catch { /* already stopped */ }
      try { ended.textMetrics?.resetFonts?.(); } catch { /* no font set */ }   // the fonts the app registered (this Worker's font set and the measuring aliases) are gone for the next run
      // the ended process is cut from what it holds (guest memory, threads, tier, libSystem context, images): V8 may keep a closure of the ended run alive for a while (measured: the
      // accessors libsystem/stdio.js makeFile defines per FILE stay in an allocation site's object shape until the next run replaces it, and they reach the process), which kept
      // a whole previous run (~565 MiB on 10-realistic) alive; an empty process costs nothing
      const proc = ended.loaded?.process;
      if (proc) {
        // Capture untiered hot WebAssembly.Modules (plain Wasm modules only, zero guest/process refs) so idle background Workers can finish TurboFan tier-up between runs.
        try {
          const cands = proc.memory?.tier?.collectHotTierUpCandidates?.(160) ?? [];
          if (cands.length) {
            const seen = new Set(workerHotModules.map((x) => x.mod));
            const fresh = [];
            for (const c of cands) {
              if (!c?.mod || workerCompiledModules.tiered.has(c.mod) || seen.has(c.mod)) continue;
              seen.add(c.mod);
              fresh.push({ mod: c.mod, count: c.count, indices: c.indices });
            }
            if (fresh.length) {
              workerHotModules.unshift(...fresh);
              if (workerHotModules.length > 32) workerHotModules.length = 32;
            }
          }
        } catch {}
        if (!proc.memory?.shared && proc.memory?.wasmMemory && !ended.faultReport && proc.memory.size <= 384 * 1048576) {
          try { proc.memory.decodeCache?.exportToShared?.(); } catch {}
          const base = proc.memory.base, usedEnd = (proc.reservedHigh ?? base + proc.memory.size) - base;
          const raw = [];
          for (const r of proc.regions ?? []) raw.push([Math.max(0, r.start - base), Math.min(usedEnd, r.end - base + 0x10000)]);
          for (const r of proc.freeRegions ?? []) raw.push([Math.max(0, r.start - base), Math.min(usedEnd, r.end - base + 0x10000)]);
          raw.sort((a, b) => a[0] - b[0]);
          const merged = [];
          for (let i = 0; i < raw.length; i++) {
            const [s, e] = raw[i];
            if (e <= s) continue;
            if (merged.length && s <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
            else merged.push([s, e]);
          }
          // Exclude untouched deferred __LINKEDIT symtab pages so recycling never zeroes untouched OS zero pages.
          const skips = [];
          for (const img of ended.loaded?.dyld?.images ?? []) {
            if (!img?.untouchedRanges) continue;
            for (const [us, ue] of img.untouchedRanges) {
              const a = Math.max(0, us - base), b = Math.min(usedEnd, ue - base);
              if (b > a) skips.push([a, b]);
            }
          }
          skips.sort((a, b) => a[0] - b[0]);
          const dirtyRanges = [];
          let si = 0;
          for (const [ms, me] of merged) {
            let cur = ms;
            while (si < skips.length && skips[si][1] <= cur) si++;
            for (let j = si; j < skips.length && skips[j][0] < me; j++) {
              const [ss, se] = skips[j];
              if (ss > cur) dirtyRanges.push([cur, Math.min(ss, me)]);
              if (se > cur) cur = se;
              if (cur >= me) break;
            }
            if (cur < me) dirtyRanges.push([cur, me]);
          }
          workerRecycledMemory = proc.memory.detachForRecycle(usedEnd, dirtyRanges);
        } else {
          workerRecycledMemory = null;
        }
        sever(ended.loaded?.dyld); severProcess(proc, ended.libSystem); released.process = true;
      }
      scheduleIdleEvict();
      for (const k of ['libSystem', 'textMetrics', 'loaded', 'bridge', 'snapshot', 'saved', 'storage', 'kv0', 'translationCache', 'systemTcache', 'image', 'stopFlag', 'servicesHles', 'network', 'networkRoutes', 'fetched', 'done', 'compilerPool', 'prewarmPool', 'guestPool']) ended[k] = null;
    }
    if (pendingWrites.size) await Promise.race([Promise.allSettled([...pendingWrites]), new Promise((r) => setTimeout(r, 1000))]);
    run = null; app = null; device = null; environment = null; sentEnv = { appearance: null, dynamicType: 'large' }; wakeResolve = null; notifyNetworkChange = null;
    debugState.pauseRequested = false; debugState.onPause = null; debugState.breakpoints.clear(); debugPauseResolve = null; lastDebugSnap = null; debugAttached = false;
    if (hookFlushTimer !== null) { clearTimeout(hookFlushTimer); hookFlushTimer = null; }
    workerVfsOverrides.clear();
    if (pluginServe.timer !== null) { clearTimeout(pluginServe.timer); pluginServe.timer = null; }
    while (pluginServe.queue.length) pluginServe.queue.shift().reject(Object.assign(new Error('App stopped.'), { code: 'no-app' }));
    prompts.clear(); notifications.clear(); webAuths.clear();
    sys = emptySystem(); sysBundle = null; sysKeep = false; runOnly = {};
    lastStderr = ''; ignoredKeys = 0; ignoredTouches = 0; ignoredInput = 0; phase = 'loading images'; step = 'idle'; firstOutputAt = null; runStartedAt = 0;
    Object.assign(pageEvents, { background: 0, foreground: 0, memoryWarning: 0, contentSizeCategory: 0, scenePhase: 0, openURL: 0, screen: 0, notDelivered: [], last: null });
    decoders[1] = new TextDecoder('utf-8'); decoders[2] = new TextDecoder('utf-8'); partial[1] = ''; partial[2] = ''; pendingLogs = []; pendingTrace = []; if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    try { runtime?.metrics?.clearFontAliases?.(); } catch { /* an older text-metrics module */ }
    storageStatus.ok = true; storageStatus.error = null;   // read again by the next run (a context where storage failed fails again, by name)
    warmAbort = false;
    return { ok: true, released };
  },

  async stop() {
    if (starting) { abortStart = true; return { stopped: true }; }
    if (!run || run.finished) return { stopped: false };
    run.stopRequested = true; if (run.stopFlag) Atomics.store(run.stopFlag, 0, 1); run.image?.cancelPrefetch?.();
    if (debugPauseResolve) { const r = debugPauseResolve; debugPauseResolve = null; r({ cmd: 'stop' }); }
    wake();
    await run.done; return { stopped: true };
  },

  debugSetBreakpoints({ specs }) {
    debugSpecs = Array.isArray(specs) ? specs : [];
    resolveDebugBreakpoints(run?.loaded?.dyld ?? null, app?.appDir ?? null);
    return { count: debugState.breakpoints.size };
  },
  debugCommand({ cmd }) {
    if (cmd === 'pause') {
      if (!debugPauseResolve && run && !run.finished) { debugState.pauseRequested = true; wake(); }
      return { ok: true };
    }
    if (debugPauseResolve) {
      const r = debugPauseResolve; debugPauseResolve = null; r({ cmd });
      return { ok: true };
    }
    return { ok: false };
  },
  debugSetFatalTrapMode({ mode }) {
    const valid = ['stop', 'park', 'pause'].includes(mode) ? mode : 'stop';
    if (run) {
      run.fatalTrapMode = valid;
      if (run.loaded?.process) run.loaded.process.fatalTrapMode = valid;
      trace(`fatal traps (BRK) changed while running: ${valid}`);
    }
    return { mode: valid };
  },
  setPluginPower({ level }) {
    pluginServe.level = sanitizePower(level);
    return pluginPowerStatus();
  },
  pluginPowerStatus() {
    return pluginPowerStatus();
  },
  async pluginQuery({ query, args = {}, power = undefined }) {
    if (query === 'swiftuiTree') {
      const proc = requireRunningProcess();
      if (debugPauseResolve) return { value: { available: false, paused: true, recording: false, roots: [] }, powerStatus: pluginPowerStatus() };
      const fnAddr = proc.dyld?.flatLookup('_swiftui_lab_copy_view_tree_json')?.value ?? 0;
      if (!fnAddr) return { value: { available: false, recording: false, roots: [] }, powerStatus: pluginPowerStatus() };
      const freeAddr = proc.dyld?.flatLookup('_free')?.value ?? 0;
      const resolvePtr = runtime?.pluginQueries?.resolvePointerHandle;
      let hostingPtr = 0n;
      if (args?.hostingView) {
        if (resolvePtr) hostingPtr = resolvePtr(proc, args.hostingView);
        else {
          const hm = /^h([0-9a-f]{1,16})\./i.exec(String(args.hostingView));
          hostingPtr = hm ? BigInt(`0x${hm[1]}`) : BigInt(args.hostingView);
        }
      }
      const callGuestSafe = (p, addr, callArgs = []) => {
        let sentinel = p._layoutReturnSentinel || p._storageReturnSentinel || p._adsReturnSentinel;
        if (!sentinel) {
          sentinel = p.mapRegion(0x4000, 0x4000, 'layout-return-sentinel', 5);
          p.memory.write64(sentinel, 0xd503201fd503201fn);
          p._layoutReturnSentinel = sentinel;
        }
        const cpu = p.activeCpu;
        const context = cpu.parked === true ? cpu.saveContext() : null;
        const args0 = cpu.x.slice(0, 19);
        const vargs0 = cpu.vbuf.slice(0, 128);
        const saved = cpu.beginCall(addr, callArgs);
        cpu.x[30] = BigInt(sentinel);
        cpu.nested = (cpu.nested ?? 0) + 1;
        let ended = false, res = 0n;
        try {
          const outcome = cpu.run(sentinel);
          if (outcome !== 'done') throw new Error(`swiftuiTree call ended as ${outcome}`);
          res = cpu.endCall(saved);
          ended = true;
        } finally {
          cpu.nested--;
          if (!ended) cpu.endCall(saved);
          if (context !== null) cpu.restoreContext(context);
          else { for (let i = 0; i < 19; i++) cpu.x[i] = args0[i]; cpu.vbuf.set(vargs0, 0); }
        }
        return res;
      };
      const t0 = performance.now();
      const value = await runOnGuestMain(proc, (p) => {
        const ptr = Number(BigInt.asUintN(64, callGuestSafe(p, fnAddr, [hostingPtr])) & 0x00ffffffffffffffn);
        if (!ptr) return { available: true, recording: false, roots: [] };
        try {
          const mem = p.memory;
          const chunks = [];
          let off = ptr;
          const maxLen = 4 * 1024 * 1024;
          while (off - ptr < maxLen && mem.contains(off, 1)) {
            const chunkLen = Math.min(4096, maxLen - (off - ptr));
            let end = off;
            while (end - off < chunkLen && mem.contains(end, 1) && mem.byte(end) !== 0) end++;
            if (end > off) chunks.push(mem.bytes(off, end - off).slice());
            if (end - off < chunkLen) break;
            off = end;
          }
          const total = chunks.reduce((n, c) => n + c.length, 0);
          const all = new Uint8Array(total);
          let pos = 0;
          for (const c of chunks) { all.set(c, pos); pos += c.length; }
          const parsed = JSON.parse(new TextDecoder().decode(all));
          if (parsed?.roots?.length && runtime?.pluginQueries?.enrichSwiftUITree) {
            runtime.pluginQueries.enrichSwiftUITree(p, parsed.roots);
          }
          return { available: true, ms: Math.round(performance.now() - t0), ...parsed };
        } finally {
          if (freeAddr) { try { callGuestSafe(p, freeAddr, [BigInt(ptr)]); } catch { /* ignore */ } }
        }
      });
      return { value, powerStatus: pluginPowerStatus() };
    }
    if (power !== undefined) pluginServe.level = sanitizePower(power);
    const params = powerParams(pluginServe.level);
    if (pluginServe.queue.length >= params.queueMax) {
      pluginServe.stats.rejected++;
      throw Object.assign(new Error('Plugin query queue is full; try again shortly.'), { code: 'busy' });
    }
    return new Promise((resolve, reject) => {
      pluginServe.queue.push({ query: String(query ?? ''), args: args ?? {}, queuedAt: performance.now(), resolve, reject });
      pumpPluginQueries();
    });
  },
  async invokeMethod(args = {}) {
    const proc = requireRunningProcess();
    const inv = runtime?.appInvoke;
    if (!inv?.invokeAppMethod) throw Object.assign(new Error('App invoke is not in this runtime build (run lab-ui/tools/sync-binary-engine.sh).'), { code: 'unsupported' });
    const value = await runOnGuestMain(proc, (p) => inv.invokeAppMethod(p, args, { now: p.now }));
    flushHooksNow(proc);
    run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - runStartedAt });
    wake();
    return { value, powerStatus: pluginPowerStatus() };
  },
  async methodHook(args = {}) {
    const proc = requireRunningProcess();
    const mh = runtime?.methodHooks;
    if (!mh) throw Object.assign(new Error('Method hooks are not in this runtime build (run lab-ui/tools/sync-binary-engine.sh).'), { code: 'unsupported' });
    const op = String(args.op ?? 'add');
    if (op === 'list') return { hooks: mh.listMethodHooks(proc, args.owner) };
    if (op === 'setBudget') { mh.setHookCallBudget(proc, args.owner, args.callsPerSecond); return { ok: true }; }
    if (op === 'remove') return await runOnGuestMain(proc, (p) => mh.removeMethodHook(p, args.id, args.owner));
    if (op === 'clearOwner') return await runOnGuestMain(proc, (p) => ({ removed: mh.removeHooksByOwner(p, args.owner) }));
    const hook = await runOnGuestMain(proc, (p) => mh.applyMethodHook(p, args));
    flushHooksNow(proc);
    return hook;
  },
  setNetworkRoutes({ rules } = {}) {
    workerNetRouteRules = Array.isArray(rules) ? rules : [];
    run?.networkRoutes?.setRules(workerNetRouteRules);
    return { count: workerNetRouteRules.length };
  },
  setHarReplay(config = null) {
    const status = applyHarReplay(workerHarRuntime, config);
    send('harReplay', status);
    return status;
  },
  harReplayStatus() {
    return describeHarReplay(workerHarRuntime);
  },
  netRouteDecision({ routeReqId, decision } = {}) {
    return { delivered: !!run?.networkRoutes?.resolveDecision({ routeReqId, decision }) };
  },
  async codeService({ op, args = {} } = {}) {
    const proc = requireRunningProcess();
    const cs = runtime?.codeService;
    if (!cs?.runCodeService) throw Object.assign(new Error('Code service is not in this runtime build (run lab-ui/tools/sync-binary-engine.sh).'), { code: 'unsupported' });
    if (op === 'editMethod') {
      const value = await runOnGuestMain(proc, (p) => cs.runCodeService(p, op, args, buildVfsContext()));
      run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - runStartedAt });
      wake();
      return value;
    }
    return cs.runCodeService(proc, op, args, buildVfsContext());
  },
  async debugOp({ op, args = {} } = {}) {
    return await handleDebugOp(op, args);
  },
  async setAdsConfig({ config } = {}) {
    if (run) run.adsConfig = config ?? null;
    const proc = run?.loaded?.process ?? null;
    const ga = runtime?.googleAds;
    if (!proc || run?.finished || !ga?.applyAdsConfig) return null;
    const snap = await runOnGuestMain(proc, (p) => ga.applyAdsConfig(p, config));
    run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - runStartedAt });
    wake();
    return snap;
  },
  async triggerAdsAction(action = {}) {
    const proc = run?.loaded?.process ?? null;
    const ga = runtime?.googleAds;
    if (!proc || run?.finished || !ga?.triggerAdsAction) {
      return { ok: false, reason: 'No app is running.' };
    }
    const res = await runOnGuestMain(proc, (p) => ga.triggerAdsAction(p, action));
    run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - runStartedAt });
    wake();
    return res;
  },
  async appStorage(payload = {}) {
    const rt = await loadRuntime();
    const mod = rt?.appStorage;
    if (!mod?.handleAppStorageOp) {
      throw Object.assign(new Error('App storage engine is not in this runtime build (run lab-ui/tools/sync-binary-engine.sh).'), { code: 'unsupported' });
    }
    const op = String(payload?.op ?? 'overview');
    const proc = run && !run.finished ? (run.loaded?.process ?? null) : null;
    const bundleId = payload?.bundleId ?? run?.bundleId ?? app?.info?.bundleId ?? sysBundle ?? '';
    if (proc) {
      // Pre-ensure libsqlite3 / Security in the system image before entering synchronous guest main queue if needed
      const ensureLib = async (libPath) => {
        if (!run?.image?.has?.(libPath) || run.image.isLoaded(libPath)) return;
        const deps = rt.closureOf ? rt.closureOf(run.image.files, [libPath]) : [libPath];
        await Promise.all(deps.map((p) => (run.image.isLoaded(p) ? null : run.image.ensure(p).catch(() => null))));
      };
      if (['overview', 'rows', 'sql', 'edit-row'].includes(op)) {
        // Only fetch libsqlite3 if a SQLite file is actually present in the container
        const hasSqlite = [...(proc.ctx?.scratch?.values() ?? [])].some((node) => !node.dir && node.data?.length >= 16
          && node.data[0] === 0x53 && node.data[1] === 0x51 && node.data[2] === 0x4c && node.data[3] === 0x69);
        if (hasSqlite) await ensureLib('/usr/lib/libsqlite3.dylib');
      }
      if (op === 'edit-keychain') {
        await ensureLib('/System/Library/Frameworks/Security.framework/Security');
      }
      const persistLiveContainer = (snap) => {
        if (!run?.keep || !run.bundleId) return;
        const clean = persistable(snap, HOME);
        run.saved = clean;
        if (clean) {
          const p = saveContainer(run.bundleId, clean).catch(() => {});
          pendingWrites.add(p); p.finally(() => pendingWrites.delete(p));
        }
      };
      const persistLiveKv = (kv) => {
        if (!run?.keep || !run.bundleId) return;
        const p = saveKV(run.bundleId, kv).catch(() => {});
        pendingWrites.add(p); p.finally(() => pendingWrites.delete(p));
      };
      const appData = await runOnGuestMain(proc, (p) => mod.handleAppStorageOp({
        process: p,
        home: HOME,
        bundleId,
        kvStore: run.storage,
        keychain: {
          load: () => (sys.keychain ? new Uint8Array(sys.keychain) : null),
          save: (bytes) => { sys.keychain = new Uint8Array(bytes); persistSystem(); },
        },
        onContainerChanged: persistLiveContainer,
        onKvChanged: persistLiveKv,
        onRedraw: () => { run?.bridge?.push({ kind: 'frame', timeMs: performance.now() - runStartedAt }); wake(); },
      }, payload));
      return { appData };
    }
    // Offline path (app loaded or stopped): read & edit persisted IndexedDB container, KV, and keychain
    if (!bundleId) throw Object.assign(new Error('No app is open.'), { code: 'no-app' });
    const [snapLoaded, kvObj, sysLoaded] = await Promise.all([
      loadContainerChecked(bundleId),
      loadKV(bundleId),
      loadSystemChecked(bundleId),
    ]);
    const snap = snapLoaded.snapshot ? { ...snapLoaded.snapshot } : {};
    const kvMap = { ...kvObj };
    const sysObj = sysLoaded.system;
    const kvStore = {
      entries: () => ({ ...kvMap }),
      get: (k) => (Object.prototype.hasOwnProperty.call(kvMap, k) ? kvMap[k] : null),
      set: (k, v) => { kvMap[k] = String(v); },
      remove: (k) => { delete kvMap[k]; },
    };
    let dirtySnap = false, dirtyKv = false, dirtySys = false;
    const appData = mod.handleAppStorageOp({
      process: null,
      home: HOME,
      bundleId,
      snapshot: snap,
      kvStore,
      keychain: {
        load: () => (sysObj.keychain ? new Uint8Array(sysObj.keychain) : null),
        save: (bytes) => { sysObj.keychain = new Uint8Array(bytes); dirtySys = true; },
      },
      onContainerChanged: () => { dirtySnap = true; },
      onKvChanged: () => { dirtyKv = true; },
    }, payload);
    if (dirtySnap) await saveContainer(bundleId, persistable(snap, HOME) ?? {});
    if (dirtyKv) await saveKV(bundleId, kvMap);
    if (dirtySys) await saveSystem(bundleId, sysObj);
    return { appData };
  },
};

function requireRunningProcess() {
  const proc = run?.loaded?.process ?? null;
  if (!proc || run?.finished) throw Object.assign(new Error('No app is running.'), { code: 'no-app' });
  return proc;
}
function flushHooksNow(proc) {
  if (hookFlushTimer !== null) { clearTimeout(hookFlushTimer); hookFlushTimer = null; }
  const mh = runtime?.methodHooks;
  if (!mh || !proc) return;
  const { calls, dropped } = mh.drainHookCalls(proc);
  if (calls.length || dropped) send('hook-calls', { calls, dropped });
}
function scheduleHookFlush(proc) {
  if (hookFlushTimer !== null) return;
  hookFlushTimer = setTimeout(() => {
    hookFlushTimer = null;
    flushHooksNow(proc);
  }, 25);
}
function runOnGuestMain(proc, fn) {
  if (debugPauseResolve) {
    return Promise.resolve().then(() => fn(proc));
  }
  return new Promise((resolve, reject) => {
    (proc.mainThreadJobs ??= []).push({ fn, resolve, reject });
    wake();
  });
}
function buildVfsContext() {
  const appPrefix = app ? `${app.appDir}/` : '';
  return {
    listFiles({ match = '', limit = 500 } = {}) {
      if (!app) return [];
      const seen = new Set();
      const out = [];
      const needle = String(match || '').toLowerCase();
      const pushPath = (full, modified) => {
        const rel = appPrefix && full.startsWith(appPrefix) ? full.slice(appPrefix.length) : full;
        if (seen.has(rel)) return;
        if (needle && !rel.toLowerCase().includes(needle)) return;
        seen.add(rel);
        out.push({ path: rel, fullPath: full, size: workerVfsOverrides.get(full)?.bytes.length ?? app.files.sizeOf?.(full) ?? 0, modified });
      };
      for (const full of workerVfsOverrides.keys()) if (out.length < limit) pushPath(full, true);
      for (const full of app.files.keys()) if (out.length < limit) pushPath(full, workerVfsOverrides.has(full));
      return out;
    },
    readFile({ path: rawPath, encoding = 'utf8', maxBytes = 262144 } = {}) {
      if (!app) throw Object.assign(new Error('No app loaded.'), { code: 'no-app' });
      const rel = String(rawPath ?? '').replace(/^\/+/, '');
      const full = rel.startsWith('private/') ? `/${rel}` : `${appPrefix}${rel}`;
      const bytes = workerVfsOverrides.get(full)?.bytes ?? app.files.get(full);
      if (!bytes) throw Object.assign(new Error(`File not found: ${rawPath}`), { code: 'not-found' });
      const sliced = bytes.subarray(0, Math.min(bytes.length, maxBytes));
      if (encoding === 'base64') {
        let bin = '';
        for (let i = 0; i < sliced.length; i++) bin += String.fromCharCode(sliced[i]);
        return { path: rel, size: bytes.length, truncated: bytes.length > maxBytes, encoding: 'base64', content: btoa(bin), modified: workerVfsOverrides.has(full) };
      }
      return { path: rel, size: bytes.length, truncated: bytes.length > maxBytes, encoding: 'utf8', content: new TextDecoder('utf-8').decode(sliced), modified: workerVfsOverrides.has(full) };
    },
    editFile({ owner = 'extension', path: rawPath, content = '', encoding = 'utf8' } = {}) {
      if (!app) throw Object.assign(new Error('No app loaded.'), { code: 'no-app' });
      const rel = String(rawPath ?? '').replace(/^\/+/, '');
      const full = rel.startsWith('private/') ? `/${rel}` : `${appPrefix}${rel}`;
      if (full === app.executable) throw Object.assign(new Error('Cannot overwrite the main Mach-O executable via editFile; use editMethod / hook.'), { code: 'unsupported' });
      let bytes;
      if (encoding === 'base64') {
        const bin = atob(String(content));
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new TextEncoder().encode(String(content));
      }
      if (bytes.length > 2 * 1024 * 1024) throw Object.assign(new Error('Edited file exceeds 2 MiB limit.'), { code: 'limit' });
      workerVfsOverrides.set(full, { owner: String(owner), bytes });
      return { path: rel, size: bytes.length, modified: true };
    },
    revertFile({ owner = null, path: rawPath = null } = {}) {
      if (!rawPath) {
        let count = 0;
        for (const [k, v] of workerVfsOverrides.entries()) {
          if (owner && v.owner !== owner) continue;
          workerVfsOverrides.delete(k);
          count++;
        }
        return { reverted: count };
      }
      const rel = String(rawPath).replace(/^\/+/, '');
      const full = rel.startsWith('private/') ? `/${rel}` : `${appPrefix}${rel}`;
      const existing = workerVfsOverrides.get(full);
      if (!existing) return { reverted: 0 };
      if (owner && existing.owner !== owner) throw Object.assign(new Error('Cannot revert file edited by another extension.'), { code: 'forbidden' });
      workerVfsOverrides.delete(full);
      return { reverted: 1 };
    },
  };
}
async function handleDebugOp(op, args = {}) {
  const dyld = run?.loaded?.dyld ?? null;
  const appDir = app?.appDir ?? null;
  switch (op) {
    case 'attach':
      debugAttached = true;
      return { attached: true, paused: !!debugPauseResolve, ...(lastDebugSnap ? { state: lastDebugSnap } : {}) };
    case 'detach':
      debugAttached = false;
      if (debugPauseResolve) ops.debugCommand({ cmd: 'continue' });
      return { attached: false };
    case 'breakpoints':
      return { breakpoints: debugSpecs.map((s, i) => ({ ...s, id: s.id ?? `bp_${i + 1}` })) };
    case 'setBreakpoint': {
      const spec = { ...(args ?? {}), id: args.id ?? `bp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}` };
      if (!spec.symbol && !spec.address && spec.className && spec.method && run?.loaded?.process && runtime?.appInvoke) {
        try {
          const res = runtime.appInvoke.resolveInvokableMethod(run.loaded.process, { className: spec.className, method: spec.method, signature: spec.signature, forHook: true });
          spec.addr = res.method.address || res.method.imp || undefined;
        } catch { /* fallback to symbol if unresolved */ }
      }
      if (spec.address !== undefined && spec.addr === undefined) {
        const n = Number(spec.address);
        if (Number.isFinite(n)) spec.addr = n;
      }
      debugSpecs = [...debugSpecs.filter((x) => x.id !== spec.id), spec];
      resolveDebugBreakpoints(dyld, appDir);
      return { id: spec.id, count: debugState.breakpoints.size };
    }
    case 'removeBreakpoint': {
      const before = debugSpecs.length;
      if (args.id) debugSpecs = debugSpecs.filter((s) => s.id !== args.id);
      else if (args.address !== undefined) {
        const n = Number(args.address);
        debugSpecs = debugSpecs.filter((s) => Number(s.addr ?? s.address) !== n);
      } else if (args.className) {
        debugSpecs = debugSpecs.filter((s) => s.className !== args.className || (args.method && s.method !== args.method));
      } else {
        debugSpecs = [];
      }
      resolveDebugBreakpoints(dyld, appDir);
      return { removed: before - debugSpecs.length, count: debugState.breakpoints.size };
    }
    case 'pause':
      return ops.debugCommand({ cmd: 'pause' });
    case 'continue':
      return ops.debugCommand({ cmd: 'continue' });
    case 'step': {
      const mode = args.mode ?? 'into';
      const cmd = mode === 'over' ? 'step-over' : mode === 'out' ? 'step-out' : 'step';
      return ops.debugCommand({ cmd });
    }
    case 'runTo': {
      const pc = Number(args.address ?? args.pc);
      if (!Number.isFinite(pc)) throw Object.assign(new Error('Pass { address } for runTo.'), { code: 'bad-args' });
      if (!debugPauseResolve) throw Object.assign(new Error('Debugger is not paused.'), { code: 'not-paused' });
      const r = debugPauseResolve; debugPauseResolve = null; r({ cmd: 'run-to', pc });
      return { ok: true };
    }
    case 'threads': {
      const proc = requireRunningProcess();
      const threads = [];
      for (const t of proc.threads?.threads?.values?.() ?? []) {
        if (t.state === 'done') continue;
        threads.push({
          tid: t.tid,
          name: t.main ? 'main' : (t.name ?? `thread-${t.tid}`),
          main: !!t.main,
          state: t.state,
          pc: `0x${Number(t.cpu?.pc ?? 0).toString(16)}`,
          where: t.cpu?.pc ? proc.describe(Number(t.cpu.pc)) : null,
        });
      }
      return { threads, pausedTid: lastDebugSnap?.tid ?? null };
    }
    case 'stack': {
      if (lastDebugSnap?.backtrace) return { frames: lastDebugSnap.backtrace, tid: lastDebugSnap.tid };
      const proc = requireRunningProcess();
      const cpu = proc.activeCpu ?? proc.cpu;
      return { frames: [{ index: 0, addr: `0x${Number(cpu.pc).toString(16)}`, where: proc.describe(Number(cpu.pc)) }, ...proc.frames(cpu).map((w, i) => ({ index: i + 1, where: w }))] };
    }
    case 'locals': {
      const proc = requireRunningProcess();
      const tid = args.tid ?? lastDebugSnap?.tid;
      const t = tid !== undefined ? proc.threads?.threads?.get?.(tid) : proc.threads?.current;
      const cpu = t?.cpu ?? proc.activeCpu ?? proc.cpu;
      const regs = {};
      for (let i = 0; i <= 30; i++) regs[i === 29 ? 'fp' : i === 30 ? 'lr' : `x${i}`] = `0x${BigInt.asUintN(64, cpu.x[i]).toString(16)}`;
      regs.sp = `0x${BigInt.asUintN(64, BigInt(cpu.sp)).toString(16)}`;
      regs.pc = `0x${Number(cpu.pc).toString(16)}`;
      let selfObj = null;
      const pq = runtime?.pluginQueries;
      for (const cand of [cpu.x[20], cpu.x[0]]) {
        const ptr = Number(BigInt(cand) & 0x00ffffffffffffffn);
        if (ptr > 0x1000 && pq?.handleOf && pq?.createReader) {
          try {
            const reader = pq.createReader(proc);
            const r = reader.viewObject(ptr, { depth: 1 });
            if (r?.value !== null && r?.value !== undefined) {
              selfObj = { handle: pq.handleOf(proc, ptr), value: r.value };
              break;
            }
          } catch { /* ignore */ }
        }
      }
      return { registers: regs, self: selfObj, note: lastDebugSnap ? null : 'live register snapshot (not paused)' };
    }
    case 'evaluate': {
      const proc = requireRunningProcess();
      const expr = String(args.expr ?? args.expression ?? '').trim();
      if (!expr) throw Object.assign(new Error('Pass { expr } to evaluate.'), { code: 'bad-args' });
      const tid = args.tid ?? lastDebugSnap?.tid;
      const t = tid !== undefined ? proc.threads?.threads?.get?.(tid) : proc.threads?.current;
      const cpu = t?.cpu ?? proc.activeCpu ?? proc.cpu;
      const regMatch = /^(?:x([0-9]|[12][0-9]|30)|fp|lr|sp|pc)$/i.exec(expr);
      if (regMatch) {
        const k = expr.toLowerCase();
        const val = k === 'sp' ? BigInt(cpu.sp) : k === 'pc' ? BigInt(cpu.pc) : k === 'fp' ? cpu.x[29] : k === 'lr' ? cpu.x[30] : cpu.x[Number(regMatch[1])];
        return { expr, value: `0x${BigInt.asUintN(64, val).toString(16)}`, signed: BigInt.asIntN(64, val).toString() };
      }
      const dMatch = /^d([0-7])$/i.exec(expr);
      if (dMatch) return { expr, value: cpu.getD(Number(dMatch[1])) };
      if (/^self(?:\.|$)/i.test(expr) || /^x20\./i.test(expr)) {
        const pq = runtime?.pluginQueries;
        const ptr = Number(BigInt(cpu.x[20]) & 0x00ffffffffffffffn);
        if (pq && ptr > 0x1000) {
          const reader = pq.createReader(proc);
          const sub = expr.replace(/^(?:self|x20)\.?/i, '');
          const value = sub ? reader.readFieldPath(ptr, sub, {}) : reader.viewObject(ptr, { depth: 1 }).value;
          return { expr, value };
        }
      }
      throw Object.assign(new Error(`Cannot evaluate '${expr}' on iOS (supports registers x0..x30, fp, lr, sp, pc, d0..d7, and self.<field>).`), { code: 'bad-args' });
    }
    case 'setLocal': {
      if (!debugPauseResolve) throw Object.assign(new Error('Pause in the debugger before modifying registers.'), { code: 'not-paused' });
      const proc = requireRunningProcess();
      const name = String(args.name ?? '').trim().toLowerCase();
      const tid = args.tid ?? lastDebugSnap?.tid;
      const t = tid !== undefined ? proc.threads?.threads?.get?.(tid) : proc.threads?.current;
      const cpu = t?.cpu ?? proc.activeCpu ?? proc.cpu;
      const xm = /^x([0-9]|1[0-9]|2[0-8])$/.exec(name);
      if (xm) {
        cpu.x[Number(xm[1])] = BigInt.asUintN(64, BigInt(args.value));
        return { name, value: `0x${cpu.x[Number(xm[1])].toString(16)}` };
      }
      const dm = /^d([0-7])$/.exec(name);
      if (dm) {
        cpu.setD(Number(dm[1]), Number(args.value));
        return { name, value: Number(args.value) };
      }
      throw Object.assign(new Error(`Cannot set register '${name}' (supports x0..x28 and d0..d7 while paused).`), { code: 'bad-args' });
    }
    default:
      throw Object.assign(new Error(`Unknown debugOp: ${op}`), { code: 'bad-args' });
  }
}

// ---- Plugin read-only query server (paced via plugin-power.mjs between launchSliced turns) -------------------------
const pluginServe = {
  level: 'normal',
  queue: [],
  timer: null,
  windowAt: 0,
  windowMs: 0,
  lastInputAt: -Infinity,
  stats: { served: 0, deferred: 0, rejected: 0, ms: 0, maxMs: 0, batches: 0, batched: 0 },
};
function pluginPowerStatus() {
  return { level: pluginServe.level, stats: { ...pluginServe.stats, queued: pluginServe.queue.length } };
}
function pumpPluginQueries() {
  if (pluginServe.timer !== null || !pluginServe.queue.length) return;
  const params = powerParams(pluginServe.level);
  const job = pluginServe.queue[0];
  const now = performance.now();
  const plan = planPluginServe({ now, queuedAt: job.queuedAt, windowAt: pluginServe.windowAt, windowMs: pluginServe.windowMs, lastInputAt: pluginServe.lastInputAt, busy: starting }, params);
  pluginServe.windowAt = plan.windowAt;
  pluginServe.windowMs = plan.windowMs;
  if (plan.action === 'reject') {
    pluginServe.queue.shift();
    pluginServe.stats.rejected++;
    job.reject(Object.assign(new Error('Engine is busy; plugin query timed out waiting for a quiet window.'), { code: 'busy' }));
    pumpPluginQueries();
    return;
  }
  if (plan.action === 'defer') {
    pluginServe.stats.deferred++;
    pluginServe.timer = setTimeout(() => { pluginServe.timer = null; pumpPluginQueries(); }, Math.max(1, Math.round(plan.delay)));
    return;
  }
  pluginServe.queue.shift();
  const t0 = performance.now();
  try {
    const proc = run?.loaded?.process ?? null;
    if (!proc || run?.finished) throw Object.assign(new Error('No app is running.'), { code: 'no-app' });
    const pq = runtime?.pluginQueries;
    if (!pq?.runPluginQuery) throw Object.assign(new Error('Plugin queries are not in this runtime build (run lab-ui/tools/sync-binary-engine.sh).'), { code: 'unsupported' });
    const effArgs = withScanDefaults(job.query, job.args, params);
    const budgetMs = job.query === 'batch' ? params.batchBudgetMs : params.scanBudgetMs;
    const value = pq.runPluginQuery(proc, job.query, effArgs, { budgetMs });
    const dt = performance.now() - t0;
    pluginServe.windowMs += dt;
    pluginServe.stats.served++;
    pluginServe.stats.ms += dt;
    if (dt > pluginServe.stats.maxMs) pluginServe.stats.maxMs = dt;
    if (job.query === 'batch') { pluginServe.stats.batches++; pluginServe.stats.batched += Array.isArray(job.args?.queries) ? job.args.queries.length : 0; }
    job.resolve({ value, powerStatus: pluginPowerStatus() });
  } catch (error) {
    const dt = performance.now() - t0;
    pluginServe.windowMs += dt;
    job.reject(error);
  }
  if (pluginServe.queue.length) {
    pluginServe.timer = setTimeout(() => { pluginServe.timer = null; pumpPluginQueries(); }, 0);
  }
}

/** keepworker: an ended guest process cut from everything it holds (guest memory, libSystem context, threads, heap), so that a reference V8 keeps to it costs nothing. Measured on
 *  10-realistic: the accessors libsystem/stdio.js makeFile defines per FILE (closures over the process) stay in an allocation site's object shape, which kept the first process that
 *  opened a FILE (the import analysis's throw-away process) and all it maps alive for the Worker's life, ~565 MiB. Only for a process that has ended. */
const sever = (o) => { if (!o || typeof o !== 'object') return; for (const key of Reflect.ownKeys(o)) { try { o[key] = null; } catch { /* read-only */ } } };
function severProcess(proc, libSystem = null) { if (!proc || typeof proc !== 'object') return; for (const part of [proc.memory, proc.ctx, proc.threads, proc.heap, libSystem?.lib, libSystem?.ctx, libSystem]) sever(part); sever(proc); }
/** Why a stored translation-cache blob cannot be read (null when it can): its layout is u32 header length, a JSON header { key, regions: [{ length, spans }] }, then the regions' bytes (engine/translate.js exportCache). A damaged
 *  blob (a browser that cut a write, another build's bytes) is ignored and removed here, by name, so the run starts cold instead of stopping inside the engine. */
export function blobProblem(blob) {
  try {
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob); if (u8.length < 8) return `${u8.length} bytes`;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), jl = dv.getUint32(0, true); if (jl < 2 || 4 + jl > u8.length) return 'header length beyond the blob';
    const head = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + jl))); if (!head || typeof head !== 'object' || !Array.isArray(head.regions)) return 'no region list';
    let need = 0; for (const r of head.regions) { if (!r || !Number.isInteger(r.length) || r.length < 0 || !Array.isArray(r.spans) || !r.spans.every((sp) => Array.isArray(sp) && Number.isFinite(sp[0]))) return 'a region record is malformed'; need += r.length; }
    return 4 + jl + need > u8.length ? 'regions run past the end of the blob' : null;
  } catch (error) { return `header is not readable (${error.message})`; }
}
/** The key of an import analysis: this lab build (?b=), the executable and every app file's CRC-32 and size from the archive's directory (no hashing of the
 *  files). Null when it cannot be told the same: a local page without a build id, a folder import, no Cache API, or ?disable=importsmemo. */
async function importsMemoKey(files) {
  const build = options.get('b'); if (!build || !(files instanceof ArchiveFiles) || typeof caches === 'undefined' || disabled.includes('importsmemo')) return null;
  try {
    const parts = [build, app.executable]; for (const path of [...files.keys()].sort()) { const e = files.zip.entries.get(files.names.get(path)); parts.push(`${path}:${e.crc}:${e.size}`); }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\n'))));
    return `https://lab.invalid/imports/${[...digest].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  } catch { return null; }
}
const IMPORTS_CACHE = 'lab-import-analysis-v1';
async function importsMemoRead(key) { try { const r = await (await caches.open(IMPORTS_CACHE)).match(key); return r ? await r.json() : null; } catch { return null; } }
function importsMemoWrite(key, analysis) { caches.open(IMPORTS_CACHE).then((c) => c.put(key, new Response(JSON.stringify(analysis), { headers: { 'Content-Type': 'application/json' } }))).catch(() => {}); }

function guardTranslationCache(cache) {
  return cache;
}
/** The host entries handed to the engine: each must be { name, create }. An entry that is not (a host module that returned nothing, or a copy of a module from another build of the lab) stops the run by name here, not as a TypeError inside the engine's prepare(). */
export function checkedHles(list) {
  const labels = ['SwiftUI bridge', 'UIKit host', 'device services host', 'security host'];
  list.forEach((h, i) => { if (!h || typeof h !== 'object' || typeof h.name !== 'string' || typeof h.create !== 'function') throw Object.assign(new Error(`host entry ${i} (${labels[i] ?? 'a host module'}) is ${h === undefined ? 'undefined' : h === null ? 'null' : typeof h === 'object' ? `an object without ${typeof h.name !== 'string' ? 'a name' : 'create()'}` : typeof h}: a host module returned nothing usable, usually a copy of a module from another build of the lab (reload the page)`), { phase: 'start', kind: 'host-entry' }); });
  return list;
}
/**
 * The interaction part of the shipped system translation cache (an interaction-trained build: <path>.interact.tcache beside each image, the system code of first
 * scrolls, drags, taps and navigation pushes), off the launch path: once the first frame is presented (or 5 s after the launch part), every mapped image's part
 * is fetched like the launch part (Cache API by hash, size and sha256 checked; not shown as download progress), then imported into the running process between
 * two slices (macho/launch.js importSystemCachePart; each region still checked against the mapped instructions when first reached). A region of the part runs
 * translated only once hot (engine/translate.js tierTuning.sysLateWarm, ?engine-query=tune=sysLateWarm:N): until then the interpreter runs it, as without the
 * part, so a first tap that passes once through a thousand of them costs no more than it did. A region the app reaches before its part arrives is translated
 * as without it. Off with ?engine-query=systcacheinteract=0 (said in the trace and the report).
 */
function interactPart(state, image, rt) {
  const sys = state.systemTcache; if (!sys || sys.skipped || !image.hasTcacheInteract?.()) return;
  if (!sys.interact) { sys.interactPart = { off: '?engine-query=systcacheinteract=0' }; trace('system translation cache: interaction part not fetched (?engine-query=systcacheinteract=0)'); return; }
  if (typeof rt.importSystemCachePart !== 'function') { sys.interactPart = { off: 'this runtime cannot import it' }; return; }
  const t0 = performance.now();
  let startedImport = false;
  const runImport = async () => {
    if (startedImport || state.finished || state.stopRequested) return;
    startedImport = true;
    clearInterval(poll);
    state.onFirstFrameForInteract = null;
    const framed = state.bridge?.stats?.frames > 0;
    const started = performance.now(), blobs = await image.interactTcaches().catch(() => null), fetchMs = performance.now() - started;
    if (!blobs || state.finished || state.stopRequested || !state.loaded?.process) return;
    const rep = rt.importSystemCachePart(state.loaded.process, state.loaded.dyld, (i) => blobs.get(image.canon(i.path)) ?? null), bytes = [...blobs.values()].reduce((n, b) => n + b.length, 0);
    blobs.clear();
    const { prefetch, ...counts } = rep;
    sys.interactPart = { ...counts, files: rep.offered, bytes, fetchMs, after: framed ? 'the first frame' : '5 s without a frame', atMs: performance.now() - (state.startedAt ?? t0), compiledAhead: 0 };
    if (typeof prefetch === 'function' && options.get('systcacheahead') === '1') {
      let last = -1, still = 0, total = null; sys.interactPart.compiledAhead = 0;
      const stepPrefetch = () => {
        if (state.finished || state.stopRequested) return true;
        if (state.bridge?.userInteracting?.() || performance.now() - pluginServe.lastInputAt < 250 || (pluginServe.lastInputAt > 0 && performance.now() - pluginServe.lastInputAt < 2500 && performance.now() - (state.lastFrameAt ?? 0) < 250)) return false;
        const left = prefetch();
        if (total === null) total = left;
        sys.interactPart.compiledAhead = Math.max(0, total - left);
        if ((left === 0 && !(state.loaded?.process?.memory?.tier?.prefetchInFlight > 0)) || (left === last ? ++still : (still = 0)) >= 80) {
          prefetch();
          sys.interactPart.aheadMs = performance.now() - started - fetchMs;
          const tr = state.loaded?.process?.memory?.tier;
          if (tr) tr._tierUpQueue = null;
          state.scheduleTierUp?.(0);
          return true;
        }
        last = left;
        return false;
      };
      if (!stepPrefetch()) {
        const pump = setInterval(() => {
          if (stepPrefetch()) clearInterval(pump);
        }, 4);
      }
    }
    const short = (p) => p.slice(p.lastIndexOf('/') + 1);
    trace(`system translation cache: interaction part: ${rep.regions} regions imported for ${rep.images} images after ${sys.interactPart.after} (${rep.offered} files, ${mib(bytes)}, fetched in ${fetchMs.toFixed(0)} ms, imported in ${rep.loadMs.toFixed(0)} ms)${rep.rejected.length ? `; ${rep.rejected.length} rejected: ${rep.rejected.map((r) => `${short(r.path)}: ${r.reason}`).join('; ')}` : ''}`);
  };
  state.onFirstFrameForInteract = () => { setTimeout(runImport, 0); };
  const poll = setInterval(() => {
    if (state.finished || state.stopRequested) { clearInterval(poll); state.onFirstFrameForInteract = null; return; }
    if (state.bridge?.stats?.frames > 0 || performance.now() - t0 >= 5000) runImport();
  }, 50);
}
/** The dependency walk's inflate Workers are stopped once the images are mapped (a later read of an app file takes this thread's path); the trace says what they did. */
function endInflatePool(state, files) {
  if (files instanceof ArchiveFiles) files.poolFactory = null;
  const pool = state.inflatePool; if (!pool) return; state.inflatePool = null; files.pool = null; pool.terminate();
  const st = pool.stats; trace(`app files: ${st.jobs} expanded and checked on ${st.workers} inflate Worker(s) (${mib(st.bytes)}) during the dependency walk${files.stats?.poolFailures ? `; ${files.stats.poolFailures} expanded on this thread instead (${files.poolError})` : ''}`);
}
/** The import analysis as the page receives it (the 'importAnalysis' event): the lists capped for the message, the instruction scan's counts and lines. */
function importAnalysisMessage(rt, a, ms) {
  const missingLibSystemSymbol = rt.missingLibSystemSymbol;
  const cap = (l) => (l.length > 80 ? [...l.slice(0, 80), `… +${l.length - 80} more`] : l);
  return { ms, total: a.total, weakNullTotal: a.weakNullTotal ?? 0, weakNull: (a.weakNull ?? []).map((i) => ({ image: i.image, total: i.total, libraries: i.libraries.map((l) => ({ library: l.library, functions: cap(l.functions), data: cap(l.data), classes: cap(l.classes), counts: { functions: l.functions.length, data: l.data.length, classes: l.classes.length } })) })), selectors: a.selectors ? { total: a.selectors.list.length, ms: a.selectors.ms, list: a.selectors.list.slice(0, 600).map((x) => ({ name: x.name, images: x.images.slice(0, 3) })) } : null, instructions: a.instructions ? { total: a.instructions.total, distinct: a.instructions.distinct, ms: a.instructions.ms, found: a.instructions.found } : null, instructionLines: a.instructions && rt.formatInstructionScan ? rt.formatInstructionScan(a.instructions) : [], executable: app.executable.slice(app.executable.lastIndexOf('/') + 1), lines: rt.formatImportAnalysis(a, { limit: 12 }), images: a.images.map((i) => ({ image: i.image, inBundle: i.inBundle, total: i.total, libraries: i.libraries.map((l) => ({ library: l.library, ...(missingLibSystemSymbol && /\/libSystem\.B\.dylib$/.test(l.library) && (l.functions.length || l.data.length) ? { reasons: groupByReason([...l.functions, ...l.data], missingLibSystemSymbol) } : {}), functions: cap(l.functions), data: cap(l.data), classes: cap(l.classes), counts: { functions: l.functions.length, data: l.data.length, classes: l.classes.length } })) })) };
}
/** The run itself: mounts the virtual device, launches in slices, reports. Never throws: every outcome is an 'exit' event. */
/** The run, with a net under it: anything thrown outside the engine's own wrapper (the Worker's own set-up of the run, the vfs, the arguments) still ends as an 'exit' event with its stack and the step reached. */
async function execute(state, rt, features, translate, image, stopFlag, stopPath) {
  try { return await executeRun(state, rt, features, translate, image, stopFlag, stopPath); }
  catch (error) { clearInterval(state.beatTimer); reportWorkerFailure(error, 'execute'); state.finished = true; try { state.bridge.close(); } catch { /* already closed */ } }
}
let lastRunStats = null;   // { steps, wallMs, timings, instructions, ui } of the run being reported (executeRun sets it once the run ended)
function reportWorkerFailure(error, where) {
  // the run's numbers when the run itself had ended (a failure while reporting it): the page keeps its run time, frames and instructions
  send('exit', { ...(lastRunStats ?? {}), reason: 'error', phase, step, message: `${error?.name ?? 'Error'}: ${error?.message ?? error}`, jsStack: error?.stack ?? null, kind: 'worker', where: `engine Worker, ${where} (last step: ${step})` });
}
async function executeRun(state, rt, features, translate, image, stopFlag, stopPath) {
  lastRunStats = null;
  const files = app.files;
  const dirs = new Set(); for (const f of files.keys()) { let d = f; while ((d = d.slice(0, d.lastIndexOf('/')))) dirs.add(d); }
  dirs.add(app.appDir);
  // the app's own files: an image dyld has mapped is handed back through release(path) and its bytes are dropped (the entry stays: exists and list still answer); a later read of it is
  // reported (trace) and answers as an absent file, never with invented bytes
  const released = new Set(); let releasedBytes = 0, rereadTraced = 0; if (files.drop) files.onReread = (path, n) => { if (rereadTraced++ < 12) trace(`app file ${path.slice(path.lastIndexOf('/') + 1)} (${(n / 1048576).toFixed(2)} MiB) was released after its image was mapped and is read again from the app (something reads its own file: NSBundle, a code-signature or integrity read, dlopen)`); };   // (the main executable is never released: the running app may read its own file)
at('execute: virtual file system over the app files'); if (options.get('inject') === 'vfs') throw new TypeError("Cannot read properties of undefined (reading 'name') (injected: ?engine-query=inject=vfs, a throw in the Worker's own set-up of the run)");   const vfs = (path) => workerVfsOverrides.get(path)?.bytes ?? files.get(path) ?? image.bytes(path);   // a released file is read again (never null for a file that exists)
  vfs.identity = (path) => (files.has(path) ? path : image.identity(path));   // one image per file: the manifest's links (macho/NOTES-FOR-LAB-UI.md)
  // a directory's entries (opendir / readdir: CoreFoundation lists the bundle): the app's files and the system image's, as macho/run.mjs mountProgram's vfs.list does
  vfs.list = (p) => {
    const prefix = p.endsWith('/') ? p : `${p}/`, out = new Map(), isD = (d) => dirs.has(d) || image.isDir(d);
    for (const k of [...workerVfsOverrides.keys(), ...files.keys(), ...image.dirs, ...Object.keys(image.files), ...dirs]) if (k.startsWith(prefix) && k.length > prefix.length) { const rest = k.slice(prefix.length), name = rest.split('/')[0]; if (!out.has(name)) out.set(name, rest.includes('/') || isD(prefix + name) ? 'dir' : 'file'); }
    return isD(p) || p === '/' ? [...out].map(([name, kind]) => ({ name, kind })) : null;
  };
  vfs.exists = (path) => workerVfsOverrides.has(path) || files.has(path) || image.has(path);
  vfs.symbolHints = (path) => (image.symbolHintsOn ? image.symbolHints(path) : null);   // a sidecar's answers for the addresses named at start (macho/dyld.js sidecarHint)
  vfs.ready = (path) => files.has(path) || !image.has(path) || image.isLoaded(path);   // in memory: a read of it makes no request (macho/dyld.js namingReady)
  vfs.sizeOf = (path) => (workerVfsOverrides.has(path) ? workerVfsOverrides.get(path).bytes.length : (files.has(path) ? (typeof files.sizeOf === 'function' ? files.sizeOf(path) : (files.get(path)?.length ?? 0)) : (image.files?.[image.canon(path)]?.size ?? 0)));
  vfs.release = (path) => { if (files.has(path)) { if (path === app.executable) { if (files.cache && (files.sizeOf?.(path) ?? 0) > 2 * 1048576) files.cache.delete(path); } else if (files.drop && !released.has(path)) { const n = files.drop(path); if (n) { releasedBytes += n; released.add(path); } } } else image.release(path); };   // dyld asks without reading, and hands bytes back once an image is mapped
  const isDir = (path) => dirs.has(path) || image.isDir(path);
  let loaded = null, report = null;
  const bridge = state.bridge;
  // the app's own bundle files for web views (WKWebView loadFileURL: and HTML strings with an app directory as the base): only what the app shipped, never the system image; a directory or a missing file answers null
  bridge.setAppFiles?.({ read: (path) => { const p = files.has(path) ? path : path.startsWith('/var/') && files.has(`/private${path}`) ? `/private${path}` : null; return p === null ? null : files.get(p); } });   // /var is the device's link to /private/var, as the app's bundle URL spells it
  const exeName = app.executable.slice(app.executable.lastIndexOf('/') + 1);
  send('state', { state: 'running', text: `Running ${exeName}…` });
  // steady-state memory (macho/NOTES-FOR-LAB-UI.md, "Memory in Chrome"): what a Worker can read (it has no performance.memory): the guest's mapped bytes and live heap at the first frame and `memidle` ms
  // later (default 30 s). The browser's footprint (V8 garbage, wasm code, canvases) is larger, is not readable by a page, and is what `tools/chrome-memory.mjs --idle 30` measures from outside.
  const guestNow = () => { const p = state.loaded?.process; return p ? { mapped: p.regions.reduce((a, r) => a + (r.end - r.start), 0), heapLive: p.heap?.live ?? 0 } : null; };
  const sampler = setInterval(() => {
    if (!bridge.stats.frames || !guestNow()) return; clearInterval(sampler);
    const first = guestNow(), wait = Number(options.get('memidle') ?? 30000);
    state.memTimer = setTimeout(() => send('memory', { first, steady: guestNow(), afterMs: wait }), wait);
  }, 500);
  state.memSampler = sampler;
  // Import analysis: checked in memo cache before launch, or computed directly from the real mapped process inside onLoaded (before any initializers or guest code run).
  // This avoids allocating a second throw-away MachProcess + 1+ GiB Arm64Memory and double-mapping every framework on large apps.
  let importMemoKey = null, localImportSig = null, wantImportAnalysis = false;
  if ((rt.analyzeLoadedImports || rt.analyzeImports) && options.get('noimports') === null) {
    const t0i = performance.now(), exeSize = files.sizeOf?.(app.executable) ?? 0;
    const maxMib = Number(options.get('importsmax') ?? 1024);   // ?engine-query=importsmax=<MiB> raises the limit for a measurement
    const allowImportsMemo = !!(options.get('b') && !disabled.includes('importsmemo'));
    if (allowImportsMemo && files instanceof ArchiveFiles) {
      const parts = [options.get('b'), app.executable];
      for (const path of [...files.keys()].sort()) { const e = files.zip.entries.get(files.names.get(path)); if (e) parts.push(`${path}:${e.crc}:${e.size}`); }
      localImportSig = parts.join('\n');
    }
    const ramMemo = localImportSig ? workerImportsMemo.get(localImportSig) : null;
    if (ramMemo) {
      const ms = Math.round(performance.now() - t0i);
      send('importAnalysis', { ...ramMemo, readMs: ms, memo: true });
      trace(`imports: the analysis of an earlier run of this build over the same app files, read in ${ms} ms (it took ${ramMemo.ms} ms): ${ramMemo.total} the lab does not provide in the app's own images`);
    } else if (exeSize > maxMib * 1048576) { trace(`imports not analysed before the run: the executable is ${mib(exeSize)} (limit ${maxMib} MiB)`); send('importAnalysis', { skipped: `the executable is ${mib(exeSize)}`, ms: 0 }); }
    else if (state.headlessRender && options.get('imports') !== '1') {
      wantImportAnalysis = false;
    } else {
      try {
        importMemoKey = await importsMemoKey(files);
        const memo = importMemoKey ? await importsMemoRead(importMemoKey) : null;
        if (memo) { if (localImportSig) { workerImportsMemo.set(localImportSig, memo); } const ms = Math.round(performance.now() - t0i); send('importAnalysis', { ...memo, readMs: ms, memo: true }); trace(`imports: the analysis of an earlier run of this build over the same app files, read in ${ms} ms (it took ${memo.ms} ms): ${memo.total} the lab does not provide in the app's own images`); }
        else wantImportAnalysis = true;
      } catch (error) { trace(`imports not analysed before the run: ${error?.message ?? error}`); send('importAnalysis', { skipped: String(error?.message ?? error).split('\n')[0], ms: Math.round(performance.now() - t0i) }); }
    }
  }
  // Streaming image loader: fetches/inflates each library on demand as dyld reaches it, so dyld.compact() + vfs.release() frees each binary right after mapping.
  let streamFetchMs = 0, downloadReported = false;
  const fetchedSet = new Set();
  // the app's own binaries the walk announced and has not reached yet, expanded ahead in its order (each is held expanded until dyld maps it): at most 2 files of up to
  // 32 MiB; with the inflate pool (inflate-pool.mjs) twice as many files as it has Workers, up to 128 MiB each and 256 MiB held in all, so its Workers keep expanding
  // while the walk waits for a large one. Topped up each time the walk reaches one of them.
  const appAhead = { queue: [], started: new Map(), reached: new Set(), bytes: 0 }, ahead = () => (files.pool ? files.pool.size * 2 : 2), aheadMax = () => (files.pool ? 48 : 32) * 1048576, heldMax = () => (files.pool ? 64 : 24) * 1048576;
  const topUp = () => {
    if (typeof files.ensure !== 'function') return;
    while (appAhead.started.size < ahead() && appAhead.queue.length) {
      const p = appAhead.queue[0], size = files.sizeOf?.(p) ?? 0;
      if (appAhead.started.has(p) || appAhead.reached.has(p) || !files.has(p) || size > aheadMax()) { appAhead.queue.shift(); continue; }
      if (appAhead.started.size && appAhead.bytes + size > heldMax()) break;   // waits for the walk to reach one
      appAhead.queue.shift(); appAhead.started.set(p, size); appAhead.bytes += size; files.ensure(p).catch(() => {});
    }
  };
  const fetchOne = (p) => {
    if (state.stopRequested) return;
    if (files.has(p)) {
      appAhead.reached.add(p); if (appAhead.started.has(p)) { appAhead.bytes -= appAhead.started.get(p); appAhead.started.delete(p); }   // reached: no longer ahead of the walk
      topUp();
      if (files.cache?.has(p) || files.overrides?.has(p)) return;
      const t = performance.now();
      return (typeof files.ensure === 'function' ? files.ensure(p) : Promise.resolve(files.get(p))).finally(() => { streamFetchMs += performance.now() - t; });
    }
    if (image.has(p)) {
      fetchedSet.add(image.canon(p));
      if (image.isLoaded(p)) return;
      const t = performance.now();
      return image.ensure(p).finally(() => { streamFetchMs += performance.now() - t; });
    }
  };
  const fetchImage = Object.assign(fetchOne, {
    // the symbol sidecars started beside the images (sysimage.mjs ensureSymbols), awaited by the launch before the initializers (macho/launch.js)
    settled: async () => {
      // before guest code: the on-demand entries of a manifest in two parts, and the on-demand files earlier runs read (from the Cache API)
      await image.onDemandReady; state.warmed = await state.warmed;
      if (image.prefetchSymbols === 'late') {   // after the app settles past initial interactions (or 5 s), so sidecar fetches and 250k-symbol sorts never stall first frames or early taps
        const t0 = performance.now();
        let firstFrameAt = null;
        const poll = setInterval(() => {
          if (state.finished || state.stopRequested) { clearInterval(poll); return; }
          const now = performance.now();
          if (firstFrameAt === null && state.bridge?.stats?.frames > 0) firstFrameAt = now;
          const settled = firstFrameAt !== null ? (now - firstFrameAt >= 4000) : (now - t0 >= 5000);
          if (!settled || state.bridge?.userInteracting?.()) return;
          clearInterval(poll); if (state.finished) return; const n = image.startSymbols(); if (n) trace(`system image: ${n} symbol sidecars started ${firstFrameAt !== null ? 'after initial settle' : '5 s after the images'} (not awaited)`);
        }, 250);
        return;
      }
      if (image.prefetchSymbols !== true) return; const t = performance.now(), n = await image.symbolsReady(); if (n) trace(`system image: ${n} symbol sidecars read beside their images (${(performance.now() - t).toFixed(0)} ms waited for them after the last image)`);
    },
    prefetch: (paths) => {
      // the app's own binaries: queued ahead of the walk (topUp); the system image's: their closure through image.prefetch (decoded into the Cache API, not held here),
      // or 2 ahead like the app's when prefetch is off
      let n = 0; const sys = [];
      for (const p of paths) {
        if (files.has(p)) { if (!appAhead.started.has(p) && !appAhead.reached.has(p)) appAhead.queue.push(p); }
        else if (image.has(p)) {
          fetchedSet.add(image.canon(p));
          if (!image.prefetchOff && image.hasGraph) sys.push(p);
          else if (n < 2) { image.ensure(p).catch(() => {}); n++; }
        }
      }
      topUp();
      if (sys.length) image.prefetch(sys);
    },
  });
  const finishDownloadReport = () => {
    if (downloadReported) return;
    downloadReported = true;
    state.fetchMs = streamFetchMs;
    state.fetched = [...fetchedSet];
    send('download', { ...image.progress, finished: true, transferBytes: image.stats.transferBytes, cacheBytes: image.stats.cacheBytes });
    const sysBytes = state.fetched.reduce((a, p) => a + (image.files[image.canon(p)]?.size ?? 0), 0);
    trace(`system image: ${state.fetched.length} libraries needed (${mib(sysBytes)}): ${image.stats.networkFiles} from the network (${mib(image.stats.networkBytes)}, ${mib(image.stats.transferBytes)} transferred), ${image.stats.cacheFiles} from the Cache API (${mib(image.stats.cacheBytes)}${state.warmed ? `, ${state.warmed} on-demand files read by earlier runs` : ''}), ${streamFetchMs.toFixed(0)} ms; decompression: brotli ${image.stats.decompression.brotli}, gzip ${image.stats.decompression.gzip}${disabled.length ? ` (?disable=${disabled.join(',')})` : ''}`);
    if (state.systemTcache) {
      if (state.systemTcache.skipped) trace(`system translation cache: on (${state.systemTcache.why}), not fetched: ${state.systemTcache.skipped}`);
      else trace(`system translation cache: on (${state.systemTcache.why}${state.systemTcache.warm ? '; ?engine-query=systcachewarm=1' : ''}): ${state.systemTcache.files ?? 0} shipped files for ${state.fetched.length} libraries (${mib(state.systemTcache.bytes ?? 0)}); the ${image.tcacheShared ? 'shared-memory variant, <path>.shared.tcache, for parallel guest threads' : 'unshared-memory variant, <path>.tcache'}`);
    }
    if (!image.prefetchOff && image.hasGraph) { const ps = image.prefetchStats; trace(`system image prefetch: ${ps.started} files started (${ps.network} from the network, ${ps.cache} already in the Cache API, ${ps.failed} failed${ps.waitedForPage ? `, ${ps.waitedForPage} waited for the page's warm-up` : ''}; at most ${ps.peakInFlight} in flight${ps.bytesHeldPeak ? `, at most ${mib(ps.bytesHeldPeak)} held compressed (no Cache API)` : ''}); ${image.stats.fetched.filter((f) => f.prefetched).length} of the files dyld mapped came from it`); }
  };
  // the heartbeat (page engine-api.mjs): a snapshot of what the process does (macho/heartbeat.js), posted at most every BEAT_MS, from the guest's own heartbeat
  // (every 2^20 instructions of a thread, also while a synchronous path keeps this Worker from its message loop), from a wait the lab drives synchronously, and
  // from a timer of this message loop ('loop': the Worker answers). When the Worker stops answering, the page keeps the last one: the summary says where it was.
  const BEAT_MS = 1000, beatT0 = performance.now(), stallHook = /^stall(-silent)?$/.test(options.get('inject') ?? '') ? options.get('inject') : null;   // test hooks: inject=stall (the loop blocked, the guest beats), inject=stall-silent (nothing beats)
  let beatAt = 0, beatPrev = null, namer = null, stalled = false, inSnapshot = false;
  const snapshot = (cpu, via) => {
    const now = performance.now(), p = state.loaded?.process ?? null, base = { via, t: Math.round(now - beatT0), wall: Date.now(), phase, step, frames: bridge.stats.frames ?? 0 };
    if (!p || !rt.heartbeat || inSnapshot) return base;   // inSnapshot: naming an address read a symbol sidecar synchronously (its own fetch beat is the base only)
    namer ??= rt.heartbeat.heartbeatNamer(p);
    let snap; inSnapshot = true; try { snap = rt.heartbeat.heartbeatSnapshot(p, cpu, namer); } catch (error) { return { ...base, error: `snapshot not taken: ${error?.message ?? error}` }; } finally { inSnapshot = false; }
    const rate = beatPrev && now > beatPrev.at ? (snap.instructions - beatPrev.instructions) / ((now - beatPrev.at) / 1000) : null; beatPrev = { at: now, instructions: snap.instructions };
    return { ...base, ...snap, rate: rate === null ? null : Math.round(rate) };
  };
  const postBeat = (cpu, via) => { beatAt = performance.now(); try { send('heartbeat', snapshot(cpu, via)); } catch { /* a snapshot that cannot be cloned: the next one */ } };
  const beat = (cpu, via) => {
    const now = performance.now();
    if (now - beatAt < BEAT_MS) return;
    if (!stallHook && (bridge.userInteracting?.() || now - pluginServe.lastInputAt < 2500) && now - beatAt < 5000) return;
    postBeat(cpu, via);
    if (stallHook && via === 'guest' && !stalled && performance.now() - beatT0 > 1500) {   // test hook: this Worker never returns to its message loop from here (a synchronous path that does not end)
      stalled = true; trace(`test hook ?engine-query=inject=${stallHook}: the Worker now spins without returning to its message loop${stallHook === 'stall' ? ' (the heartbeat still posts)' : ' (nothing posts)'}`); flush();
      for (;;) { const end = performance.now() + BEAT_MS; while (performance.now() < end) { /* spin */ } if (stallHook === 'stall') postBeat(cpu, 'guest'); }
    }
  };
  image.onSyncFetch = (path, size, doneMs) => { beatAt = performance.now(); try { send('heartbeat', { ...snapshot(null, 'fetch'), ...(doneMs === undefined ? { fetching: { path, size } } : { fetched: { path, size, ms: Math.round(doneMs) } }) }); } catch { /* not cloneable */ } };   // a synchronous fetch blocks this Worker until it answers: the page knows what it waited for
  const loopBeat = setInterval(() => {
    const now = performance.now();
    if ((bridge.userInteracting?.() || now - pluginServe.lastInputAt < 2500) && now - beatAt < 5000) return;
    postBeat(null, 'loop');
  }, BEAT_MS); state.beatTimer = loopBeat;
  let result;
  at('execute: launch (launchSliced: mapping images, running)');
  debugState.onPause = (snap) => new Promise((resolve) => {
    flush();
    lastDebugSnap = snap;
    send('debug-paused', snap);
    if (debugAttached) send('debug-event', { type: 'paused', ...snap });
    send('state', { state: 'paused', text: `Paused (${snap.reason}) at ${snap.where}` });
    debugPauseResolve = (action) => {
      debugPauseResolve = null;
      lastDebugSnap = null;
      send('debug-resumed', { cmd: action?.cmd ?? 'continue' });
      if (debugAttached) send('debug-event', { type: 'resumed', cmd: action?.cmd ?? 'continue' });
      send('state', { state: 'running', text: `Running ${exeName}…` });
      resolve(action);
    };
  });
  try {
    if (options.get('inject') === 'run') throw new Error('injected internal error (?engine-query=inject=run: a test hook that throws inside the Worker while the app runs)');
    const prewarmCount = 1;
    state.compilerPool = state.compilerWorkersOn ? (workerCompilerPool ??= createCompilerPool({ query: self.location.search })) : null;
    state.prewarmPool = !state.parallelThreadsOn && state.prewarmWorkersOn ? (state.compilerPool ?? (workerPrewarmPool ??= createCompilerPool({ count: prewarmCount, query: self.location.search }))) : null;
    const recycledMemory = !state.parallelThreadsOn && !state.faultReport ? workerRecycledMemory : null;
    workerRecycledMemory = null;
    const exeFlags = app.info?.executable?.flags;
    const canSlideMain = exeFlags === undefined || (exeFlags & 0x200000) !== 0;
    const exeSizeForLayout = vfs.sizeOf(app.executable) ?? 0;
    const fitsCanonReserve = canSlideMain || (exeSizeForLayout > 0 && Math.ceil((exeSizeForLayout * 1.35 + 16 * 1048576) / (16 * 1048576)) === 2);
    const sysImageLayout = !state.parallelThreadsOn && fitsCanonReserve && image.hasGraph
      ? (workerSysLayout?.config === image.config ? workerSysLayout : (workerSysLayout = buildSysImageLayoutFromFiles(image.files, image.commonRoots, image.config, rt)))
      : null;
    // the dependency walk's inflate Workers (inflate-pool.mjs): spawned lazily only when a large (>512 KiB) deflated binary is expanded; ?disable=inflatepool keeps them on this thread
    if (files instanceof ArchiveFiles && files.native && !disabled.includes('inflatepool')) { files.poolFactory = () => (state.inflatePool ??= createInflatePool({ query: self.location.search })); }
    // the instruction scan's helper Worker, fed image by image during the walk (scan-client.mjs), when the import analysis will run and scan (not read from its memo)
    if (wantImportAnalysis && rt.analyzeLoadedImports && !disabled.includes('insnscan') && !disabled.includes('scanworker') && (files.sizeOf?.(app.executable) ?? 0) <= 32 * 1048576) state.scanStream = createStreamingScan({ query: self.location.search, isAppImage: (p) => p === app.executable || p.startsWith(`${app.appDir}/`) });
    if (state.compilerPool) trace(`compiler pool: up to ${state.compilerPool.maxWorkers ?? state.compilerPool.size} background compiler Worker(s) ready (lazy)`);
    result = await rt.launchSliced({
      clock: state.clock === 'host' ? undefined : state.clock,   // hybrid by default (decided 2026-11-28); Controls › Execution › Guest clock, or ?engine-query=clock=host to go back (macho/NOTES-FOR-LAB-UI.md)
      executable: app.executable, args: state.args, waitForEmbedder, headlessRender: state.headlessRender, tolerant: state.tolerant, faultReport: state.faultReport, fatalTrapMode: state.fatalTrapMode, debugger: debugState,
      thrownErrors: state.thrownErrors, onThrow: state.thrownErrors ? thrownSink : undefined,
      sharedMemory: state.parallelThreadsOn, recycledMemory, sysImageLayout, compilerPool: state.compilerPool, prewarmPool: state.prewarmPool, compiledModules: workerCompiledModules, sharedDecode: !state.parallelThreadsOn ? workerSharedDecode : null, onImageMapped: state.scanStream ? (image, dyld) => state.scanStream?.onMapped(image, dyld) : undefined,
      onTrapParked: (info) => {
        const msg = `fatal trap (BRK #${info.imm ?? '?'}) parked on thread ${info.tid}${info.threadName ? ` "${info.threadName}"` : ''} at ${info.where}${info.caller ? ` (called from ${info.caller})` : ''}${lastStderr ? ` — last stderr: ${lastStderr.slice(0, 200)}` : ''}`;
        trace(msg);
        logLine({ stream: 'stderr', level: 'fault', message: `[lab] ${msg}` });
        send('debug-trap-parked', info);
      },
      timeProfile: !disabled.includes('timeprofile') && (!state.headlessRender || options.get('timeprofile') === '1') /* ?disable=timeprofile: the run's time profile off, the instruction samples only (macho/profile.js; to measure its cost) */, cgRasterWasm: state.cgRasterBytes instanceof Uint8Array ? state.cgRasterBytes : false /* Controls or ?engine-query=cgwasm=1: CoreGraphics' fills as native WebAssembly (runtime/libsystem/cg-raster.js) */, hostCrypto: !disabled.includes('hostcrypto') /* ?disable=hostcrypto: PBKDF2 and SecKey's big numbers run in the guest's own code (libsystem/host-crypto.js, host-bignum.js) */, fetchImage, translationCache: state.translationCache, ...(state.systemTcache ? { systemTranslationCache: { warm: state.systemTcache.warm, canon: (p) => image.canon(p), loadNow: (i) => image.tcacheBlobNow(i.path), onBlob: (fn) => { image.onTcacheBlob = fn; }, ready: async ({ appCacheRegions = 0 } = {}) => {
        if (appCacheRegions > 0 && !state.systemTcache.warm) { state.systemTcache.skipped = `the app's own translation cache is warm (${appCacheRegions} regions), which holds what its last run translated, the shipped regions it used among them; ?engine-query=systcachewarm=1 imports it anyway`; return { skipped: state.systemTcache.skipped }; }
        image.startTcaches(); const blobs = state.systemTcache.blobs = await image.tcacheReady(); state.systemTcache.files = blobs.size; state.systemTcache.bytes = [...blobs.values()].reduce((n, b) => n + b.length, 0);   // a cold start (or a stored cache that brought nothing): the ones not started yet are fetched now
        interactPart(state, image, rt); return null;
      }, load: (i) => { const k = image.canon(i.path), b = state.systemTcache.blobs?.get(k); state.systemTcache.blobs?.delete(k); return b ?? null; } } } : {}), container: state.keep ? { load: () => state.snapshot, save: (snap) => { state.saved = persistable(snap, HOME); } } : null, env: { HOME, TMPDIR: `${HOME}/tmp/`, CFFIXED_USER_HOME: HOME, ...(options.get('swiftuitree') === '0' ? {} : { IAG_TREE: '1' }), ...(options.get('swiftuicull') === '0' ? {} : { LAB_SWIFTUI_CULL: '1' }) /* SwiftUI (an App and SwiftUI hosted in UIKit) leaves off-screen leaves out of its paint (on by default, measured: same pixels, about a third less paint work per scroll step; ?engine-query=swiftuicull=0 paints every leaf) */ }, vfs, isDir, translate, stopFlag, extraHle: checkedHles([...(bridge.hles ?? [bridge.hle]), ...state.servicesHles, ...(options.get('inject') === 'hle' ? [undefined] : [])]).map((h) => (state.engineWorker && h ? { name: h.name, create: (proc, ctx, lib) => { state.libSystem = lib; return h.create(proc, ctx, lib); } } : h)), network: state.network, /* inject=hle: a test hook that adds an undefined host entry */
      heartbeat: beat, write: writeFd, osLog: (e) => logLine({ stream: 'oslog', level: e.type, subsystem: e.subsystem, category: e.category, message: e.message }),
      log: (line) => { if (phase === 'initializers' && /^dyld: calling main at/.test(line)) { phase = 'run'; at('execute: the app\'s main is running'); } trace(line); }, shouldStop: () => state.stopRequested,
      onObjcReady: (proc) => {
        if (!rt.googleAds?.applyAdsConfig) return;
        proc.onAdsRedraw = () => {
          if (state.scope?.live && !state.finished && !state.stopRequested) {
            state.bridge?.push({ kind: 'frame', timeMs: performance.now() - state.startedAt });
            wake();
          }
        };
        proc.onAdsStateChange = (st) => {
          if (state.scope?.live && !state.finished) send('adsState', st);
        };
        const st = rt.googleAds.applyAdsConfig(proc, state.adsConfig ?? { enabled: false });
        if (st.sdkDetected) {
          trace(`Google Ads: GoogleMobileAds SDK detected (appId=${st.appId ?? 'none'}); test engine ${st.enabled ? `active (preset=${st.preset})` : 'off'}`);
        }
      },
      onLoaded: ({ process, dyld, loadMs }) => {
        finishDownloadReport(); image.clearPrefetchMemory?.(); endInflatePool(state, files);
        if (state.systemTcache) state.systemTcache.blobs = null;
        files?.clearCache?.();
        workerSystemBytes.clear(); workerSystemBytes._bytes = 0;
        workerTcacheBlobs.clear(); workerTcacheBlobs._bytes = 0;
        if (wantImportAnalysis && rt.analyzeLoadedImports) {
          const runDeferredImports = () => {
            if (!wantImportAnalysis) return;
            wantImportAnalysis = false;
            if (state.importFallbackTimer !== null && state.importFallbackTimer !== undefined) { clearTimeout(state.importFallbackTimer); state.importFallbackTimer = null; }
            state.onFirstFrameForImports = null;
            const t0i = performance.now();
            try {
              const exeSize = files.sizeOf?.(app.executable) ?? 0;
              const doInsnScan = !disabled.includes('insnscan') && exeSize <= 32 * 1048576;
              const aside = doInsnScan && state.scanStream ? state.scanStream.finish(process, appImages(dyld)) : null; state.scanStream = null;
              const a = rt.analyzeLoadedImports(process, dyld, { executable: app.executable, scanInstructions: doInsnScan && !aside });
              if (!doInsnScan && !disabled.includes('insnscan')) trace(`instruction scan skipped on boot for large executable (${mib(exeSize)} > 32 MiB) to keep startup fast`);
              const importMs = Math.round(performance.now() - t0i);
              const publish = (scanWhere) => {
                const analysis = importAnalysisMessage(rt, a, importMs + (scanWhere ? a.instructions?.ms ?? 0 : 0));
                send('importAnalysis', analysis);
                if (localImportSig) { if (workerImportsMemo.size >= 4) workerImportsMemo.delete(workerImportsMemo.keys().next().value); workerImportsMemo.set(localImportSig, analysis); }
                if (importMemoKey) importsMemoWrite(importMemoKey, analysis);
                trace(`imports analysed before the run in ${importMs} ms: ${a.total} the lab does not provide in the app's own images`);
                if (scanWhere) trace(`instruction scan: on ${scanWhere}; ${a.instructions?.ms ?? 0} ms of scanning there, finished while the app started (the code sections as mapped, before any app code ran, checked unchanged after the fixups)`);
                for (const line of analysis.instructionLines.slice(0, 1)) trace(line);
              };
              if (!aside) publish(null);
              else state.importScan = aside.then(({ scan, where }) => { a.instructions = scan; publish(where); }).catch((error) => { trace(`imports not analysed before the run: ${error?.message ?? error}`); send('importAnalysis', { skipped: String(error?.message ?? error).split('\n')[0], ms: Math.round(performance.now() - t0i) }); });
            } catch (error) {
              trace(`imports not analysed before the run: ${error?.message ?? error}`);
              send('importAnalysis', { skipped: String(error?.message ?? error).split('\n')[0], ms: Math.round(performance.now() - t0i) });
            }
          };
          state.runDeferredImports = runDeferredImports;
          state.onFirstFrameForImports = () => { setTimeout(() => { if (!state.finished && !state.stopRequested) runDeferredImports(); }, 0); };
          state.importFallbackTimer = setTimeout(() => { state.importFallbackTimer = null; if (!state.finished && !state.stopRequested) runDeferredImports(); }, 5000);
        }
        at('execute: images mapped, initializers running');
        loaded = { process, dyld }; state.loaded = loaded; phase = 'initializers'; send('state', { state: 'running', text: `Images mapped (${dyld.images.length}); running initializers` });
        process.notifyHookCall = () => scheduleHookFlush(process);
        const appPrefix = `${app.appDir}/`;
        send('images', dyld.images.map((img) => ({ path: img.path.startsWith(appPrefix) ? img.path.slice(appPrefix.length) : img.path, system: !img.path.startsWith(appPrefix), installName: img.installName, base: `0x${img.base.toString(16)}`, size: img.end - img.start, uuid: img.m.uuid ?? null, arch: 'arm64' })));
        resolveDebugBreakpoints(dyld, app.appDir);
        report = tierReport(process, translate, features, rt);
        if (state.parallelThreadsOn && process.memory.shared && process.memory.tier) {
          state.guestPool = createGuestThreadPool(process, { query: self.location.search, onWake: () => { if (state.scope?.live) wake(); } });
          if (state.guestPool) trace(`parallel guest threads: up to ${state.guestPool.maxWorkers ?? state.guestPool.size} lazy Worker(s) attached to shared guest memory`);
        }
        trace(`dyld: ${dyld.images.length} images mapped in ${loadMs.toFixed(0)} ms; tier: ${report.tier}${report.reason ? ` (${report.reason})` : ''}; guest memory: ${report.memory.kind}, ${mib(report.memory.sizeBytes)} grown of ${mib(report.memory.reservedBytes)} reserved`);
      },
      onProgress: ({ steps, wallMs }) => send('state', { state: 'running', text: `${bridge.stats.frames ? 'Running' : phase} ${exeName} · ${(steps / 1e6).toFixed(1)} M instructions · ${(wallMs / 1000).toFixed(1)} s` }),
    });
  } catch (error) { result = { error, status: null, steps: 0, wallMs: performance.now() - state.startedAt, loadMs: 0, slices: 0, maxSliceMs: 0, waits: 0, idleMs: 0, unresolved: [], notes: { flat: [], weak: [] }, events: [], tolerated: [], sysctlMisses: [] }; }
  if (state.importFallbackTimer !== null && state.importFallbackTimer !== undefined) { clearTimeout(state.importFallbackTimer); state.importFallbackTimer = null; }
  if (state.runDeferredImports && !result.stopped) { try { state.runDeferredImports(); } catch {} }
  if (state.scanStream) { state.scanStream.terminate(); state.scanStream = null; }   // the images were never all mapped
  if (state.importScan) { at('execute: the instruction scan finishing on its helper Worker'); await state.importScan; }   // the report carries it
  endInflatePool(state, files);
  finishDownloadReport();
  const compilerPoolStats = state.compilerPool?.stats?.() ?? null;
  const guestPoolStats = state.guestPool?.stats?.() ?? null;
  if (state.compilerPool && state.compilerPool !== workerCompilerPool) try { state.compilerPool.terminate(); } catch { /* already stopped */ }
  try { state.guestPool?.terminate(); } catch { /* already stopped */ }
  clearInterval(state.memSampler); clearTimeout(state.memTimer); clearInterval(loopBeat); clearTimeout(state.tierUpTimer);
  flushPartial(); flush();
  // memory and tier numbers at the end of the run
  let extra = [], memoryReport = null;
  if (loaded) {
    report = tierReport(loaded.process, translate, features, rt);
    // touched pages: a scan that READS the whole window, which on macOS makes the browser back every page it reads (measured: it adds the window's size to the resident set),
    // so it only runs when asked (?scan=1 on the Worker URL, i.e. page ?engine-query=scan=1) and never after Stop
    const touched = result.stopped || options.get('scan') !== '1' ? null : touchedBytes(loaded.process.memory);
    const p = loaded.process, mapped = p.regions.reduce((a, r) => a + (r.end - r.start), 0);
    memoryReport = { ...report.memory, touchedBytes: touched, mappedBytes: mapped, heapLiveBytes: p.heap?.live ?? 0, heapPeakBytes: p.heap?.peak ?? 0, jsHeapUsed: performance.memory?.usedJSHeapSize ?? null, jsHeapTotal: performance.memory?.totalJSHeapSize ?? null };
    extra.push(`translation tier setting: ${state.tierTuningText}`);
    if (compilerPoolStats || guestPoolStats) {
      extra.push(`multithreading: compiler Workers ${compilerPoolStats ? `${compilerPoolStats.workers} (${compilerPoolStats.completed} jobs, ${report.counters?.workerRegions ?? 0} regions sent, ${report.counters?.workerSync ?? 0} batches made on this thread for a loop that could not wait, ${report.counters?.workerErrors ?? 0} failed)` : 'off'}; parallel guest threads ${guestPoolStats ? `${guestPoolStats.workers} (${guestPoolStats.completed} slices, ${guestPoolStats.instructions} instructions)` : 'off'}`);
    }
    extra.push(`tier: ${report.tier}${report.reason ? ` (${report.reason})` : ''}${report.counters ? `; ${report.counters.regions} regions, ${report.counters.instructions} instructions translated, ${report.counters.executed} executed in translated code, ${report.counters.compileMs.toFixed(0)} ms compiling, ${report.counters.failed} failed` : ''}`);
    { const c = report.counters; if (c && ((c.sweeps ?? 0) || (c.codeCacheResets ?? 0))) extra.push(`code cache: the live translated code reached its caps; ${c.sweeps ?? 0} sweep${c.sweeps === 1 ? '' : 's'} dropped ${c.sweptRegions ?? 0} regions in ${c.sweptModules ?? 0} modules that had not run since the sweep was armed (${mib(c.sweptBytes ?? 0)}; what ran stayed), ${c.codeCacheResets ?? 0} reset${c.codeCacheResets === 1 ? '' : 's'} of the whole cache${c.codeCacheResets ? ` (the last at ${c.resetAtRegions ?? '?'} regions, ${mib(c.resetAtBytes ?? 0)})` : ''}${c.capDoublings ? `, caps doubled ${c.capDoublings} time${c.capDoublings === 1 ? '' : 's'}` : ''}`); }
    extra.push(`guest memory: ${memoryReport.kind}; ${mib(memoryReport.sizeBytes)} grown (address window), ${mib(mapped)} mapped by the guest (images, stacks, heap arenas), guest heap ${mib(memoryReport.heapLiveBytes)} live / ${mib(memoryReport.heapPeakBytes)} peak, ${touched === null ? 'touched pages not scanned' : `${mib(touched)} touched (non-zero 4 KiB pages)`}, ${mib(memoryReport.reservedBytes)} reserved${memoryReport.jsHeapUsed ? `; JS heap ${mib(memoryReport.jsHeapUsed)}` : ''}`);
  }
  // the container: written to IndexedDB once the run ended; the Container panel shows what is in it
  if (state.keep && state.saved !== undefined) { try { if (state.saved) await saveContainer(state.bundleId, state.saved); const kv = state.storage.entries(); if (JSON.stringify(kv) !== JSON.stringify(state.kv0)) await saveKV(state.bundleId, kv); send('container', [...treeOf(state.saved, HOME), ...kvNode(kv)]); extra.push(`container: ${state.saved ? Object.keys(state.saved).length : 0} entries saved for ${state.bundleId}`); } catch (e) { extra.push(`container not saved: ${e.message}`); } }
  if (result.stopped) image.flushCache?.().catch(() => {});
  else await image.flushCache?.();
  await image.recordOnDemand();
  const tcn = result.translationCacheRegions;
  if (result.translationCacheRejected && typeof caches !== 'undefined') {
    caches.open('lab-translation-cache-v1').then((c) => c.delete(`https://lab.invalid/tcache/${encodeURIComponent(app.executable)}`)).catch(() => {});
  }
  const sysTc = result.systemTranslationCache ?? null, sysStats = state.systemTcache ? loaded?.process?.memory?.tier?.stats?.() ?? null : null;
  extra.push(sysTc ? `${sysTc.text}; ${sysStats?.sysCacheHits ?? 0} regions used when first reached (${(sysStats?.sysCacheMs ?? 0).toFixed(0)} ms compiling them), ${sysStats?.sysCacheMisses ?? 0} refused by the instruction check, ${sysStats?.sysCacheOverlaps ?? 0} already translated${loaded?.process?.memory?.tier?.sysCacheRejected ? `; dropped: ${loaded.process.memory.tier.sysCacheRejected}` : ''}` : `system translation cache: ${state.systemTcache ? 'on, but the launch did not reach the images' : 'off'}`);
  { const ip = state.systemTcache?.interactPart; if (ip) extra.push(ip.off ? `system translation cache, interaction part: not fetched (${ip.off})` : `system translation cache, interaction part: ${ip.regions} regions imported for ${ip.images} images after ${ip.after} (${mib(ip.bytes)}, fetched in ${ip.fetchMs.toFixed(0)} ms; ${ip.compiledAhead ?? 0} compiled ahead of need or reached${options.get('systcacheahead') === '0' ? ', ?engine-query=systcacheahead=0' : ''})${ip.rejected.length ? `, ${ip.rejected.length} rejected` : ''}`); else if (state.systemTcache && !state.systemTcache.skipped && image.hasTcacheInteract?.()) extra.push('system translation cache, interaction part: not imported (the run ended before it arrived)'); }
  extra.push(`translation cache: ${state.translationCache ? (tcn ? `warm (${tcn} regions imported${result.translationCacheLoadMs ? ` in ${result.translationCacheLoadMs.toFixed(0)} ms` : ''})` : 'cold (nothing to import; written back after this run)') : 'off'}`);
  let deviceIdentity = null; try { const d = (await import('./runtime/libsystem/device.js')).DEFAULT_DEVICE; deviceIdentity = { osVersion: d.osVersion, osBuild: d.osBuild, machine: d.machine, cpuCount: d.cpuCount, memoryBytes: Number(d.memoryBytes), appMemoryLimitBytes: Number(d.appMemoryLimitBytes), pageSize: d.pageSize, diskBytes: Number(d.diskBytes), diskFreeBytes: Number(d.diskFreeBytes) }; } catch { /* a runtime without device.js */ }   // the ONE device identity (macho/libsystem/device.js), as the app sees it
  if (deviceIdentity) extra.push(`device identity: iOS ${deviceIdentity.osVersion} (${deviceIdentity.osBuild}), ${deviceIdentity.machine}, ${deviceIdentity.cpuCount} CPUs, memory ${(deviceIdentity.memoryBytes / 1073741824).toFixed(2)} GiB, app memory limit ${(deviceIdentity.appMemoryLimitBytes / 1073741824).toFixed(2)} GiB (appMemoryLimitBytes ${deviceIdentity.appMemoryLimitBytes})`);
  if (releasedBytes) extra.push(`app files released after mapping: ${mib(releasedBytes)} (${released.size} images)${files.stats?.rereads ? `; read again afterwards: ${files.stats.rereads} (${mib(files.stats.bytesReread)})` : ''}`);
  if (files.stats) extra.push(`app files read from the archive on demand: ${files.stats.stored} stored (views, no copy), ${files.stats.inflated} expanded (${mib(files.stats.bytesExpanded)}${files.stats.inflatedNative ? `; ${files.stats.inflatedNative} by the browser's deflate${files.stats.inflated > files.stats.inflatedNative ? `, ${files.stats.inflated - files.stats.inflatedNative} by the page's inflate` : ''}` : files.native === false ? '; by the page\'s inflate (?disable=appinflate)' : ''}) of ${files.size}`);
  const s = image.stats;
  extra.push(`system image: ${s.networkFiles} files / ${mib(s.networkBytes)} from the network (${mib(s.transferBytes)} transferred), ${s.cacheFiles} files / ${mib(s.cacheBytes)} from the Cache API${s.syncFetches.length ? `; fetched while running: ${s.syncFetches.length} (${s.syncFetches.slice(0, 6).map((f) => f.path.split('/').pop()).join(', ')}${s.syncFetches.length > 6 ? ', …' : ''})` : ''}${s.fallbacks.length ? `; fallbacks: ${s.fallbacks.slice(0, 4).join('; ')}` : ''}${s.cacheAvailable ? '' : ' (the Cache API is not available here)'}`);
  { const n = state.bridge.networkLog?.length ?? 0; if (n) extra.push(`network: ${n} requests (Network panel)`); }
  // ?engine-query=tune=exitHist:1 (a study aid): where translated code most often returned to the interpreter because the target was not translated
  { const h = state.loaded?.process?.memory?.tier?.exitHist; if (h?.size) { const p = state.loaded.process, name = rt.heartbeat.heartbeatNamer(p), tier = p.memory.tier, top = [...h].sort((a, b) => b[1] - a[1]); let total = 0; for (const [, n] of top) total += n;
    const why = (pc) => { try { const key = pc - tier.baseN, slot = (key >>> 2) & ((tier.known?.length ?? 1) - 1); return `known ${tier.known?.[slot]}, heat ${tier.heatCounts?.[slot] ?? "?"}, entry ${tier.entries.has(key)}`; } catch { return '?'; } };
    extra.push(`exits to code not translated: ${total} at ${h.size} addresses; top: ${top.slice(0, 60).map(([pc, n]) => { let s; try { for (let i = 0; i < 3; i++) s = name(pc); } catch { s = null; } return `${n} x ${s ?? '0x' + pc.toString(16)} [${why(pc)}]`; }).join(' | ')}`); } }
  const timings = { fetchMs: state.fetchMs, loadMs: result.loadMs, firstOutputMs: firstOutputAt === null ? null : firstOutputAt - state.startedAt, totalMs: performance.now() - state.startedAt, runMs: result.wallMs };
  lastRunStats = { steps: result.steps, wallMs: result.wallMs, timings, instructions: result.steps, ui: state.bridge.stats };
  extra.push(`timings: dependencies ${state.fetchMs.toFixed(0)} ms, load ${result.loadMs.toFixed(0)} ms, first output ${timings.firstOutputMs === null ? 'none' : `${timings.firstOutputMs.toFixed(0)} ms after start`}, run ${result.wallMs.toFixed(0)} ms`);
  { const u = state.bridge.stats; extra.push(`UI bridge: surface ${u.surfaceAsked ? 'asked' : 'not asked'}, ${u.frames} frames presented${u.firstFrameMs === null ? '' : ` (first after ${u.firstFrameMs.toFixed(0)} ms)`}, events queued ${JSON.stringify(u.events)}, input coalesced when pulled (${u.coalesced ?? 0} moves or wheel events dropped, ${u.coalescedFrames ?? 0} frame requests merged), ${u.measureCalls} text measurements, key-value store ${u.kvGets} gets / ${u.kvSets} sets / ${u.kvRemoves} removes (${state.metricsKind}); fonts registered by the app: ${u.fonts.loaded} loaded as web fonts, ${u.fonts.refused} refused by the browser, ${u.fonts.notLoaded} not loaded; input before the guest polled and key events are not delivered: ${ignoredInput + ignoredKeys}`); }
  { const dg = result.diagnostics; if (dg) {
    extra.unshift(`mode ${dg.mode}; platform ${dg.platform ? `${dg.platform.name}, minimum OS ${dg.platform.minos}, SDK ${dg.platform.sdk}` : 'unknown'}`);
    if (dg.missingHits?.length) extra.push(`missing functions called (first ${dg.missingHits.length}, in order): ${dg.missingHits.slice(0, 20).map((h) => `${h.symbol} (${h.library}) from ${h.caller}`).join('; ')}`);
    if (dg.tolerantStubs?.length) extra.push(`tolerant stubs that ran (${dg.tolerantStubCalls} answers, zero/nil): ${dg.tolerantStubs.slice(0, 40).map((t) => `${t.symbol} (${t.library}) x${t.count}`).join('; ')}`);
    if (dg.parkedTraps?.length) extra.push(`fatal traps (BRK) parked (${dg.parkedTraps.length}, fatalTrapMode=${state.fatalTrapMode}): ${dg.parkedTraps.slice(0, 12).map((t) => `thread ${t.tid} at ${t.where}${t.caller ? ` from ${t.caller}` : ''}`).join('; ')}`);
  } }
  if (state.engineWorker) extra.push(`engine Worker: ${state.engineWorker.text}`);
  // every UIImage/UIColor lookup by name that answered nil (UIKit's imageLookupNil reports): counted, the last ones kept with their reasons
  // the guest memory census (made by the engine when it built its diagnostics) learns the sizes of the lists this Worker keeps for the page: counts only, the ones that grew large (macho/memory-census.js addHostLists)
  try { const mc = result.diagnostics?.memory; if (mc && !mc.error) (await import('./runtime/macho/memory-census.js')).addHostLists(mc, { 'page event list (uikitEvents)': state.bridge.uikitEvents?.length ?? 0, 'network log': state.bridge.networkLog?.length ?? 0 }); } catch { /* an older runtime copy: the census keeps the engine's own lists */ }
  const nilLookups = (state.bridge.uikitEvents ?? []).filter((e) => e.kind === 'imageLookupNil').map((e) => e.detail ?? {});
  if (nilLookups.length) extra.push(`asset lookups that answered nil: ${nilLookups.length}; last: ${nilLookups.slice(-4).map((d) => `${d.api} "${d.name}" in ${d.bundle}: ${d.reason}`).join(' | ')}`);
  const hookLines = rt.methodHooks?.methodHookSummaryLines?.(loaded?.process) ?? [];
  const adsLines = rt.googleAds?.adsSummaryLines?.(loaded?.process) ?? [];
  const adsState = rt.googleAds?.describeAdsState?.(loaded?.process) ?? null;
  const routeLines = state.networkRoutes?.summaryLines?.() ?? [];
  const editedFilesList = [...workerVfsOverrides.keys()].map((p) => (p.startsWith(`${app.appDir}/`) ? p.slice(app.appDir.length + 1) : p));
  if (hookLines.length) extra.push(`method hooks (${hookLines.length}): ${hookLines.join('; ')}`);
  for (const line of adsLines) extra.push(line);
  if (routeLines.length) extra.push(`network routes (${routeLines.length}): ${routeLines.join('; ')}`);
  if (editedFilesList.length) extra.push(`edited files (${editedFilesList.length}): ${editedFilesList.join(', ')}`);
  flushHooksNow(loaded?.process);
  state.networkRoutes?.cancelAll?.();
  const clientIdentities = state.fetchTransport?.clientIdentitySummary?.() ?? [];
  if (clientIdentities.length) extra.push(`client certificates (mTLS): ${clientIdentities.map((c) => `${c.dest} [${c.state}${c.subject ? `, CN=${c.subject}` : ''}${c.uses ? `, ${c.uses} req` : ''}${c.detail && c.state !== 'presented' ? `: ${c.detail}` : ''}]`).join('; ')}`);
  const text = summary(result, extra);
  const appImageNames = loaded?.dyld.images.filter((img) => img.path.startsWith(`${app.appDir}/`)).map((img) => img.shortName) ?? [];
  if (thrownTimer !== null) { clearTimeout(thrownTimer); sendThrown(); }   // the last throws reach the page before the report
  send('report', { appImageNames, adsState, clientIdentities, fatalTrapMode: state.fatalTrapMode, parkedTraps: result.diagnostics?.parkedTraps ?? [], assetLookups: { nil: nilLookups.length, last: nilLookups.slice(-8) }, tierTuning: state.tierTuningText, cgRaster: state.cgRaster, multithreading: { translateOnWorkers: { on: !!state.compilerWorkersOn, why: state.compilerWorkersWhy }, compilerWorkers: compilerPoolStats, parallelThreads: guestPoolStats, sharedMemory: !!loaded?.process?.memory?.shared }, engineWorker: state.engineWorker, deviceIdentity, pageEvents: { ...pageEvents, notDelivered: [...pageEvents.notDelivered], last: pageEvents.last ? { ...pageEvents.last, msBeforeEnd: Math.round(performance.now() - pageEvents.last.atMs) } : null }, appFiles: { preloaded: files.stats?.preloaded ?? 0, bytesPreloaded: files.stats?.bytesPreloaded ?? 0, releasedBytes, releasedImages: released.size, rereads: files.stats?.rereads ?? 0, bytesReread: files.stats?.bytesReread ?? 0, expanded: files.stats?.inflated ?? 0, bytesExpanded: files.stats?.bytesExpanded ?? 0 }, refused: [...(result.refused ?? [])], sysctlMisses: [...(result.sysctlMisses ?? [])], clock: state.clock, toleratedNotes: [...(result.tolerated ?? [])], diagnostics: result.diagnostics ?? null, mode: state.tolerant ? 'tolerant' : 'strict', network: state.bridge.networkLog?.length ?? 0, inputPath: 'messages', swiftuiConfig: image.config, launchArgs: state.args, tcache: { enabled: !!state.translationCache, regionsImported: tcn ?? 0, warm: !!tcn, loadMs: result.translationCacheLoadMs ?? null, rejected: result.translationCacheRejected ?? null }, systcache: { enabled: !!state.systemTcache, skipped: state.systemTcache?.skipped ?? null, images: sysTc?.images ?? 0, regions: sysTc?.regions ?? 0, rejected: sysTc?.rejected ?? [], offered: sysTc?.offered ?? 0, mapped: sysTc?.mapped ?? 0, used: sysStats?.sysCacheHits ?? 0, refused: sysStats?.sysCacheMisses ?? 0, compileMs: sysStats?.sysCacheMs ?? 0, text: sysTc?.text ?? null, interactPart: state.systemTcache?.interactPart ? { ...state.systemTcache.interactPart } : null }, container: { kept: !!state.keep, restored: !!state.snapshot }, ui: { ...state.bridge.stats, metrics: state.metricsKind, keysIgnored: ignoredKeys }, tier: report?.tier ?? null, tierReason: report?.reason ?? null, counters: report?.counters ?? null, memory: memoryReport, features, stopPath, timings, stats: { ...s, fetched: s.fetched }, instructions: result.steps, slices: result.slices, maxSliceMs: result.maxSliceMs, waits: result.waits, text });
  // diagnostics: the unresolved imports by library, and the stop itself
  const unsupported = result.unresolved.map((u) => ({ kind: 'symbol', name: `${u.symbols.slice(0, 8).join(' ')}${u.count > 8 ? ' …' : ''}`, symbols: u.symbols.slice(0, 400), library: u.library, count: u.count, where: `imported by ${u.requesters.join(', ')}` }));
  const err = result.error;
  if (err && !result.stopped) {
    const named = /unresolved symbol (\S+) from (\S+)/.exec(err.message);   // a call to an import nobody provides, or a read of one (a data import): the symbol and its library, by name
    const where = err.caller !== undefined && loaded ? loaded.process.describe(err.caller) : /\(pc ([^)]*\))\)?/.exec(err.message)?.[1] ?? (err.pc !== undefined ? `pc 0x${err.pc.toString(16)}` : undefined);
    unsupported.push({ kind: named || err.kind === 'macho-unresolved' ? 'symbol' : /unsupported|not implemented/.test(err.message) || err.kind === 'arm64-unsupported' ? 'instruction' : 'engine', name: err.symbol ?? named?.[1] ?? err.message, library: err.library ?? named?.[2], where, stop: true });
  }
  for (const e of state.bridge.uikitEvents ?? []) if (e.kind === 'unsupported') unsupported.push({ kind: 'uikit', name: e.detail?.api ?? JSON.stringify(e.detail) });
  for (const e of state.bridge.uikitEvents ?? []) if (e.kind === 'fontNotLoaded') unsupported.push({ kind: 'font', name: `font ${e.detail?.postscript} (${e.detail?.origin}) not loaded: ${e.detail?.why}` });
  send('diagnostics', { unsupported, tolerated: [...result.tolerated.map((name) => ({ kind: 'stub', name })), ...(result.diagnostics?.tolerantStubs ?? []).map((t) => ({ kind: 'stub', name: t.symbol, library: t.library, count: t.count, where: `first from ${t.firstCaller}` }))], summary: text });
  state.finished = true; state.bridge.close();
  const base = { phase, step, steps: result.steps, wallMs: result.wallMs, text, timings };
  if (result.stopped) send('exit', { ...base, reason: 'stopped', message: `Stopped by the user after ${result.steps} instructions (${result.stopHow === 'atomics' ? 'Atomics flag' : 'between slices'})` });
  else if (err) send('exit', { ...base, jsStack: err.stack ?? null, reason: /segmentation fault|runaway/.test(err.message) ? 'crash' : 'error', message: err.message + ((/abort\(|SIGABRT/.test(err.message) || err.details?.kind === 'arm64-brk') && lastStderr ? ` (last stderr: ${lastStderr.slice(0, 300)})` : ''), where: err.caller !== undefined && loaded ? loaded.process.describe(err.caller) : undefined, kind: err.kind, symbol: err.symbol, library: err.library });
  else send('exit', { ...base, reason: 'exit', code: result.status, message: `exit status ${result.status} · ${result.steps} instructions · ${result.wallMs.toFixed(0)} ms` });
  app && (app.lastResult = { status: result.status });
  return result;
}

self.onmessage = async ({ data }) => {
  const { id, op, args } = data ?? {};
  try {
    const fn = ops[op]; if (!fn) throw new Error(`the binary engine has no operation ${op}`);
    const value = await fn(args);
    if (id !== undefined) postMessage({ id, ok: true, value });
  } catch (error) {
    if (op === 'start') starting = false;
    if (id !== undefined) postMessage({ id, ok: false, error: { name: error?.name ?? 'Error', code: error?.code, message: error?.message ?? String(error), missing: error?.missing, stack: error?.stack ?? null, step, kind: error?.kind, phase: error?.phase, ...(error?.exception ? { exception: error.exception } : {}), ...(error?.errors ? { errors: error.errors } : {}) } });
    else send('trace', `${op}: ${error?.message ?? error}`);
  }
};

// nothing the Worker does goes unreported: an exception or a rejected promise outside a handler ends the run as an 'exit' event with its stack and the last step reached
self.addEventListener('error', (event) => { uncaught ??= event.message || 'error'; reportWorkerFailure(event.error ?? new Error(event.message), `uncaught error at ${event.filename ?? '?'}:${event.lineno ?? '?'}`); });
self.addEventListener('unhandledrejection', (event) => { uncaught ??= String(event.reason?.message ?? event.reason); reportWorkerFailure(event.reason instanceof Error ? event.reason : new Error(String(event.reason)), 'unhandled promise rejection'); });
