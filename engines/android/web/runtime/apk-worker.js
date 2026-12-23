import { installWasmMemoryMeter, wasmMemoryUsage } from './wasm-memory-meter.js?v=c69b9d5d6e0e';
import { CORE_MEMORY_DEFAULT, checkCoreMemory, sanitizeCoreMemory, coreLayout, coreStartMessage } from './core-memory.js?v=c69b9d5d6e0e';
import { createLogcat } from './logcat.js?v=c69b9d5d6e0e';
import { createNetlog } from './netlog.js?v=c69b9d5d6e0e';
import { nameSilentError } from './error-naming.js?v=c69b9d5d6e0e';
import { applyTimeLimits, timeLimitsFor } from './time-limits.js?v=c69b9d5d6e0e';
import { noteConfigImport } from './config-import-note.js?v=c69b9d5d6e0e';
import { describeRedirects } from './host-map.js?v=c69b9d5d6e0e';
import { TimeBreakdown, createLoadTiming, timeReport } from './time-breakdown.js?v=c69b9d5d6e0e';
import { InflatePool } from './zip-inflate-pool.js?v=c69b9d5d6e0e';
import { warmCrc32 } from './zip-entry.js?v=c69b9d5d6e0e';
import { createMessageSink } from './audio-native.js?v=c69b9d5d6e0e';
import { loadAPK } from './apk-loader.js?v=c69b9d5d6e0e';
import { AndroidPlatform } from './android-platform.js?v=c69b9d5d6e0e';
import { heapLimitFor, BYTES_PER_OBJECT } from './memory-budget.js?v=c69b9d5d6e0e';
import { FrameworkProvider } from './framework-provider.js?v=c69b9d5d6e0e';
import { createRasterSender } from './raster-cache.js?v=c69b9d5d6e0e';
import { isFreedId, collectGarbage, createMarker } from './heap-gc.js?v=c69b9d5d6e0e';
import { dispatchPointer, pressView } from './pointer-input-host.js?v=c69b9d5d6e0e';
import { resolveDevice } from './device-profile.js?v=c69b9d5d6e0e';
import { FrameworkResourceProvider } from './framework-resource-provider.js?v=c69b9d5d6e0e';
import { ResourceConfigProvider } from './resource-config-provider.js?v=c69b9d5d6e0e';
import { SkiaProvider } from './skia-provider.js?v=c69b9d5d6e0e';
import { trimSkiaMemory } from './skia-canvas-host.js?v=c69b9d5d6e0e';
import { trimDecodeCache } from './bitmap-codec-host.js?v=c69b9d5d6e0e';
import { DEFAULT_POWER, sanitizePower, powerParams, planPluginServe, withScanDefaults, BATCH_QUERIES, BATCH_MAX } from './plugin-power.js?v=c69b9d5d6e0e';
import { createComposeSemanticsDriver, STALE_NODE_KIND } from './compose-semantics.js?v=c69b9d5d6e0e';
import { SemanticsPacer } from './semantics-pacing.js?v=c69b9d5d6e0e';
import { MOTION_SCALE_STEPS, SETTLED_SCALE_STEPS, MotionRasterPolicy, GESTURE_STALE_MS } from './motion-raster.js?v=c69b9d5d6e0e';
import { GpuRasterController, createWebGLRasterEngine, sanitizeRenderer } from './gpu-raster.js?v=c69b9d5d6e0e';
import { freeWebGLContexts } from './webgl-contexts.js?v=c69b9d5d6e0e';
import { readinessProbe, waitingFor, ScreenReadyTracker, READY_QUIET_MS } from './screen-ready.js?v=c69b9d5d6e0e';
import { WarmupTracker, firstTimeWork } from './warmup.js?v=c69b9d5d6e0e';
import { WorkerTaskLog, rasterMs } from './worker-task-log.js?v=c69b9d5d6e0e';
import { holdDelay, MIN_SPACING_MS } from './frame-flow.js?v=c69b9d5d6e0e';
import { disposeTextLayout } from './text-layout-native.js?v=c69b9d5d6e0e';
import { IcuBreakProvider } from './icu-break-provider.js?v=c69b9d5d6e0e';
import { SqliteProvider } from './sqlite-native.js?v=c69b9d5d6e0e';
import { TzdataProvider } from './java-time-native.js?v=c69b9d5d6e0e';
import { ZlibProvider } from './zip-native.js?v=c69b9d5d6e0e';
import { SystemProgramsProvider } from './system-programs.js?v=c69b9d5d6e0e';
import { IcuConverterProvider } from './icu-converter-native.js?v=c69b9d5d6e0e';
import { LazyNativeLibraryProvider } from './native-library-fetch.js?v=c69b9d5d6e0e';
import { JavacryptoProvider } from './javacrypto-native.js?v=c69b9d5d6e0e';
import { JniBridge } from './jni-host.js?v=c69b9d5d6e0e';
import { disposeColorFilters } from './color-filter-native.js?v=c69b9d5d6e0e';
import { disposeRegex } from './regex-native.js?v=c69b9d5d6e0e';
import { disposeRenderNodes } from './rendernode-native.js?v=c69b9d5d6e0e';
import { attachAppData, prefetchAppData, attachDeviceData, clearDeviceData, defaultBackend, appKeyFor } from './app-data-store.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { FrameProbe } from './frame-meter.js?v=c69b9d5d6e0e';
import { ioYieldDue, ioYieldBudget, framePacedRequest } from './pump-yield.js?v=c69b9d5d6e0e';

let pluginQueriesModule = null, microgDeviceModule = null, launcherInfoModule = null, loadImageModule = null, prepareAheadModule = null, prepareMemoryModule = null, baselineProfileModule = null, mediaCodecBackendModule = null, diagnosticsModules = null;
const loadDiagnostics = async () => diagnosticsModules ??= await Promise.all([import('./report-summary.js?v=c69b9d5d6e0e'), import('./screen-state.js?v=c69b9d5d6e0e')]).then(([r, s]) => ({ reportSummary: r.reportSummary, buildScreenState: s.buildScreenState }));
const lazySqlcipherProvider = {
  prepare(program, opts) {
    if (!program.classes.has('Lnet/zetetic/database/sqlcipher/SQLiteConnection;') && !program.classes.has('Lnet/sqlcipher/database/SQLiteDatabase;')) return null;
    return import('./sqlcipher-native.js?v=c69b9d5d6e0e').then(({ SqlcipherProvider }) => (sharedSqlcipherProvider ??= new SqlcipherProvider()).prepare(program, opts));
  },
};
const loadPluginQueries = async () => pluginQueriesModule ??= await import('./plugin-queries.js?v=c69b9d5d6e0e');
const loadMicrogDevice = async () => microgDeviceModule ??= await import('./microg-device.js?v=c69b9d5d6e0e');
const loadLauncherInfo = async () => launcherInfoModule ??= await import('./launcher-info.js?v=c69b9d5d6e0e');
const loadLoadImage = async () => loadImageModule ??= await import('./load-image.js?v=c69b9d5d6e0e');
const loadPrepareAhead = async () => prepareAheadModule ??= await import('./prepare-ahead.js?v=c69b9d5d6e0e');
const loadPrepareMemory = async () => prepareMemoryModule ??= await import('./prepare-memory.js?v=c69b9d5d6e0e');
const loadBaselineProfile = async () => baselineProfileModule ??= await import('./baseline-profile.js?v=c69b9d5d6e0e');
const loadMediaCodecBackend = async () => mediaCodecBackendModule ??= await import('./media-codec-backend.js?v=c69b9d5d6e0e');

let apiGapScanModule = null, appStorageModule = null, appInvokeModule = null, composeInspectorModule = null, composeRecompositionsModule = null, renderVariantModule = null;
let methodOverridesModule = null, methodHooksModule = null, ignoredActivitiesModule = null, endpointMocksModule = null, harReplayModule = null, blockedCallsModule = null, networkRoutesModule = null, composeLayoutBoundsModule = null, deepLinkHostModule = null, scrollInfoModule = null, telephonySmsModule = null, webViewBackendModule = null, googleAdsModule = null;
const loadApiGapScan = async () => apiGapScanModule ??= await import('./api-gap-scan.js?v=c69b9d5d6e0e');
const loadAppStorage = async () => appStorageModule ??= await import('./app-storage.js?v=c69b9d5d6e0e');
const loadAppInvoke = async () => appInvokeModule ??= await import('./app-invoke.js?v=c69b9d5d6e0e');
const loadComposeInspector = async () => composeInspectorModule ??= await import('./compose-inspector.js?v=c69b9d5d6e0e');
const loadComposeRecompositions = async () => composeRecompositionsModule ??= await import('./compose-recompositions.js?v=c69b9d5d6e0e');
const loadRenderVariant = async () => renderVariantModule ??= await import('./render-variant.js?v=c69b9d5d6e0e');
const loadMethodOverrides = async () => methodOverridesModule ??= await import('./method-overrides.js?v=c69b9d5d6e0e');
const loadMethodHooks = async () => methodHooksModule ??= await import('./method-hooks.js?v=c69b9d5d6e0e');
const loadIgnoredActivities = async () => ignoredActivitiesModule ??= await import('./ignored-activities.js?v=c69b9d5d6e0e');
const loadEndpointMocks = async () => endpointMocksModule ??= await import('./endpoint-mocks.js?v=c69b9d5d6e0e');
const loadHarReplay = async () => harReplayModule ??= await import('./har-replay.js?v=c69b9d5d6e0e');
const loadBlockedCalls = async () => blockedCallsModule ??= await import('./blocked-calls.js?v=c69b9d5d6e0e');
const loadNetworkRoutes = async () => networkRoutesModule ??= await import('./network-routes.js?v=c69b9d5d6e0e');
const loadComposeLayoutBounds = async () => composeLayoutBoundsModule ??= await import('./compose-layout-bounds.js?v=c69b9d5d6e0e');
const loadDeepLinkHost = async () => deepLinkHostModule ??= await import('./deep-link-host.js?v=c69b9d5d6e0e');
const loadScrollInfo = async () => scrollInfoModule ??= await import('./scroll-info.js?v=c69b9d5d6e0e');
const loadTelephonySms = async () => telephonySmsModule ??= await import('./telephony-sms.js?v=c69b9d5d6e0e');
const loadWebViewBackend = async () => webViewBackendModule ??= await import('./webview-backend.js?v=c69b9d5d6e0e');
const loadGoogleAds = async () => googleAdsModule ??= await import('./google-ads-host.js?v=c69b9d5d6e0e');
installWasmMemoryMeter();   // before anything is instantiated: every WebAssembly memory of this Worker is counted for the page's memory line (src/wasm-memory-meter.js)
let hostCodecs = null;   // the device's video codecs are this Worker's WebCodecs (null: none); probed lazily when an APK needs video codecs or after launch/idle
const getHostCodecs = () => (hostCodecs ??= loadMediaCodecBackend().then(m => m.probeWebCodecs(self)).catch(() => null));
const CONFIGURATION_PROFILE_URL = '../framework-aosp/profiles/configuration/framework.dex?v=c69b9d5d6e0e';
const SPEECH_PROFILE_URL = '../framework-aosp/profiles/speech/framework.dex?v=c69b9d5d6e0e';
const TELEPHONY_PROFILE_URL = '../framework-aosp/profiles/telephony/framework.dex?v=c69b9d5d6e0e';
const SERVICES_PROFILE_URL = '../framework-aosp/profiles/services/framework.dex?v=c69b9d5d6e0e';
const APACHE_HTTP_PROFILE_URL = '../framework-aosp/profiles/apache-http/framework.dex?v=c69b9d5d6e0e';
const MEDIA_PROFILE_URL = '../framework-aosp/profiles/media/framework.dex?v=c69b9d5d6e0e';
const CONCURRENT_PROFILE_URL = '../framework-aosp/profiles/concurrent/framework.dex?v=c69b9d5d6e0e';
const INVOKE_PROFILE_URL = '../framework-aosp/profiles/invoke/framework.dex?v=c69b9d5d6e0e';
const NET_PROFILE_URL = '../framework-aosp/profiles/net/framework.dex?v=c69b9d5d6e0e';
const APACHE_BOOT_PROFILE_URL = '../framework-aosp/profiles/apache-boot/framework.dex?v=c69b9d5d6e0e';
const COLOR_PROFILE_URL = '../framework-aosp/profiles/color/framework.dex?v=c69b9d5d6e0e';
const ACCOUNTS_PROFILE_URL = '../framework-aosp/profiles/accounts/framework.dex?v=c69b9d5d6e0e';
const LAYOUT_PROFILE_URL = '../framework-aosp/profiles/layouts/framework.dex?v=c69b9d5d6e0e';
const SKIA_ASSET_URL = '../vendor/canvaskit/0.42.0/';
const RESOURCE_CONFIG_URL = '../framework-aosp/native-config/resource-config.wasm?v=c69b9d5d6e0e';
const FRAMEWORK_RESOURCE_URL = '../framework-resources/framework-resources.bin?v=c69b9d5d6e0e';
const FRAMEWORK_ASSET_URL = '../framework-aosp/framework.dex?v=c69b9d5d6e0e';
const NATIVE_LIBS_URL = '../vendor/native-libs/wasm32/', NATIVE_LIBS_REVISION = 'c69b9d5d6e0e';
const LAB_REVISION = 'c69b9d5d6e0e'; // BUILD_LAB_REVISION (the build's revision: a load image written by another build is refused, src/load-image.js)

let sharedSkiaProvider = null;
let sharedSqlcipherProvider = null, sharedICUBreakProvider = null, sharedSqliteProvider = null, sharedTzdataProvider = null, sharedZlibProvider = null, sharedSystemProgramsProvider = null, sharedIcuConverterProvider = null;
let sharedLayoutProvider = null, sharedNativeLibraryProvider = null, sharedJavacryptoProvider = null;
let sharedConfigurationProvider = null;
let sharedSpeechProvider = null; let sharedTelephonyProvider = null; let sharedServicesProvider = null; let sharedApacheHttpProvider = null; let sharedMediaProvider = null; let sharedConcurrentProvider = null; let sharedInvokeProvider = null; let sharedNetProvider = null; let sharedApacheBootProvider = null; let sharedColorProvider = null; let sharedAccountsProvider = null;
let lastLoadTiming = null;   // the phases of the last load (src/time-breakdown.js createLoadTiming)
const operationSpans = {};   // measurement aid (debug-exec, scripts/validation/profile-launch.mjs): wall-clock start/end (epoch ms) of the last load and launch requests, to cut a profile by operation
const epochNow = () => (self.performance?.timeOrigin ?? 0) + performance.now();
const netlog = createNetlog({ post: message => self.postMessage(message) });   // the app's network requests (src/netlog.js), batched to the page like the logcat
const logcat = createLogcat({ post: message => self.postMessage(message), streaming: false });   // the app's logcat (src/logcat.js): batches go to the page on a 100 ms timer and at the end of every event batch / request, but only while the page's Logcat panel is open (logcat-stream); closed, a counter once a second
let runtime = null, reportedCensus = 0;   // reportedCensus: the OutOfMemoryError whose heap census already reached the page
let appData = null, appDataInfo = null;   // per-app private data persistence (src/app-data-store.js): the live persistence object (null when disabled) and the last status
let deviceData = [];   // the device option's packages' data (microG's, src/app-data-store.js attachDeviceData): their live persistences (empty when off or not kept)
let composeSemantics = null;
let inspectNativeLibraries = null;
let inventory = null, archive = null;
// The load image of the running APK (src/load-image.js): opened by the load, released or written after the launch. One backend per Worker; null where the browser has no origin
// private file system (the status then says so).
let loadImage = null, imageBackend;
const sharedImageBackend = async () => imageBackend === undefined ? (imageBackend = await loadLoadImage().then(m => { try { return m.opfsImageBackend(); } catch { return null; } }, () => null)) : imageBackend;
/** After the launch request: an image this load used is dropped (its buffers), one it did not have is written in slices at quiet moments, off the launch's path. */
// "Prepare from the last run" (device setting, on by default; src/prepare-memory.js): after the launch, the list the last run of this APK kept is prepared in quiet moments
// (startPrepareAhead below), and this run's own list is kept at quiet moments once it has grown, at most every PREPARE_SAVE_EVERY_MS.
let prepareFromLastRun = true, prepareBackend;
const PREPARE_FIRST_SAVE_MS = 3000, PREPARE_SAVE_EVERY_MS = 10000, PREPARE_SAVE_GROWTH = 50;   // the first list soon after the launch (a short visit still leaves one), then only when it grew
function prepareListAfterLaunch() {
  const target = runtime, files = archive; if (!prepareFromLastRun || !target?.wasm || !files || target.prepareList) return;
  const state = target.prepareList = { key: null, savedClasses: 0, savedAt: 0 }, cancelled = () => runtime !== target;
  setTimeout(async () => {
    try {
      const [{ defaultPrepareBackend, prepareListKey, readPrepareList, writePrepareList }, { firstUseProfile }, { apkFingerprint }] = await Promise.all([loadPrepareMemory(), loadPrepareAhead(), loadLoadImage()]);
      if (cancelled()) return;
      const backend = prepareBackend ??= defaultPrepareBackend(); if (!backend) { target.record?.('PREPARE from the last run: the browser has no IndexedDB here, nothing is kept'); return; }
      state.key = prepareListKey(await apkFingerprint(files), LAB_REVISION); if (cancelled()) return;
      const kept = await readPrepareList(backend, state.key); if (cancelled()) return;
      if (kept) { state.savedClasses = kept.classes.length; target.record?.(`PREPARE from the last run (device setting): the list the last run of this APK kept, ${kept.classes.length} classes and ${kept.methods.length} methods, is prepared in quiet moments`); startPrepareAhead(kept); }
      else if (files.has?.('assets/dexopt/baseline.prof')) {
        try {
          const [{ parseBaselineProfile }, profBytes] = await Promise.all([loadBaselineProfile(), files.readEntry('assets/dexopt/baseline.prof')]);
          if (!cancelled() && profBytes?.length) {
            const baseline = parseBaselineProfile(profBytes, target);
            if (baseline) {
              target.record?.(`PREPARE from APK ART baseline profile (assets/dexopt/baseline.prof v${baseline.version}): ${baseline.classes.length} classes and ${baseline.methods.length} methods across ${baseline.dexMatched}/${baseline.dexTotal} DEX files, prepared in quiet moments`);
              startPrepareAhead(baseline);
            }
          }
        } catch { /* corrupt or unsupported baseline profile never breaks a run */ }
      }
      else target.record?.('PREPARE from the last run (device setting): no list kept for this APK yet; this run\'s is kept for the next one');
      while (!cancelled()) {
        await new Promise(resolve => setTimeout(resolve, state.savedAt || kept ? PREPARE_SAVE_EVERY_MS : PREPARE_FIRST_SAVE_MS)); if (cancelled()) return;
        if (target.prepareAhead && !target.prepareAhead.done) continue;   // the kept list is still being prepared: what the linker holds is mostly that list
        await waitTrulyQuiet(cancelled, 1000); if (cancelled()) return;
        const profile = firstUseProfile(target); if (!profile) return;
        if (profile.classes.length < state.savedClasses + PREPARE_SAVE_GROWTH) continue;   // nothing new worth a write
        if (await writePrepareList(backend, state.key, profile)) { state.savedClasses = profile.classes.length; state.savedAt = Date.now(); }
      }
    } catch { /* an optimization: without it the app's first use does the work */ }
  }, 0);
}
function memoryTrim({ aggressive = false } = {}) {
  if (aggressive && !runtime) { prewarmedNativeProcess = null; prewarmedCoreMemory = null; }
  if (busy || !runtime) return;
  if (runtime.wasm && (runtime.wasm.stats.collections === 0 || runtime.wasm.handles.size > 4096 || aggressive)) {
    runtime.wasm.unpinTopLevel?.();
    runtime.wasm.collect?.('memory-trim');
  } else if (!runtime.wasm && aggressive && runtime.gcEnabled) {
    collectGarbage(runtime, { reason: 'memory-trim' });
  }
  if (runtime.skia) { trimSkiaMemory(runtime, runtime.skia, { aggressive }); trimDecodeCache(runtime.skia.CanvasKit, aggressive); }
}
function schedulePostLaunchTrim() {
  sharedSkiaProvider?.clearPrefetch?.();
  archive?.clearPrefetch?.();
  const target = runtime; if (!target) return;
  let attempts = 0;
  const run = () => {
    if (runtime !== target) return;
    if (busy || !quietForScan(600)) {
      if (++attempts < 6) { const t = setTimeout(run, 1000); t?.unref?.(); }
      return;
    }
    if (target.wasm?.stats?.collections === 0 || (target.wasm?.handles?.size ?? 0) > 4096) memoryTrim({ aggressive: false });
    if (hostCodecs === null && target._appUsesCameraOrMedia) getHostCodecs().then(codecs => { if (runtime === target && codecs && !busy) target.platform.camera?.attachCodecs(codecs); });
  };
  const timer = setTimeout(run, 1500);
  timer?.unref?.();
}
// Profile-guided dex2wasm compiled tier (vmcore/js/dex2wasm/linear.js): activates only for compute/loop-heavy workloads (high steps/call density) and compiles exclusively when quiet so scrolling stays hitch-free.
let tierTimer = null, tierLastCompileAt = 0, tierLastSampleAt = 0, tierPrevSteps = 0, tierPrevCalls = 0;
function sampleAndMaybeTier(target) {
  const engine = target?.wasm;
  if (!engine || engine.realThreads !== null || target.methodOverrides !== null || target.debugger?.attached) return;
  const comps = engine.tier?.stats?.compilations ?? 0;
  if (comps >= 2 || engine.tier?.compiling || tierTimer !== null) return;
  const now = performance.now();
  if (now - tierLastSampleAt < 250) return;
  tierLastSampleAt = now;
  const totals = engine.threads?.totals?.();
  if (!totals) return;
  const dSteps = totals.steps - tierPrevSteps, dCalls = totals.calls - tierPrevCalls;
  tierPrevSteps = totals.steps; tierPrevCalls = totals.calls;
  // Only sample and compile when sustained loop density is high (>= 50 DEX instructions/call and >= 250k steps)
  if (dSteps < 250000 || dSteps < dCalls * 50) return;
  engine.sampleHotRing();
  if (engine._tierUncompiledSamples >= 120 && now - tierLastCompileAt >= (comps === 0 ? 500 : 4000)) {
    scheduleDex2WasmTier(target, 600);
  }
}
function scheduleDex2WasmTier(target, delayMs = 600) {
  const engine = target?.wasm;
  if (!engine || engine.realThreads !== null || target.methodOverrides !== null || target.debugger?.attached) return;
  if ((engine.tier?.stats?.compilations ?? 0) >= 2 || engine.tier?.compiling || tierTimer !== null) return;
  tierTimer = setTimeout(() => {
    tierTimer = null;
    if (runtime !== target || !target.wasm || target.wasm.realThreads !== null) return;
    if (busy || !quietForScan(500)) { scheduleDex2WasmTier(target, 400); return; }
    tierLastCompileAt = performance.now();
    target.wasm.compileHotTier({ maxMethods: 120, maxDexInstructions: 8000, chunkMs: 4 }).catch(() => {});
  }, delayMs);
  tierTimer?.unref?.();
}
function loadImageAfterLaunch() {
  const session = loadImage, target = runtime; if (!session || !target || session.afterLaunch) return;
  session.afterLaunch = true;
  if (session.active) { session.release(); return; }
  const cancelled = () => runtime !== target;
  setTimeout(() => { session.write({ waitQuiet: () => waitQuietForScan(cancelled), cancelled }).catch(() => {}); }, 0);
}
let activeRequestId = null;
let busy = false;
let eventTimer = null, lastEventMs = 0;
// The next scheduled pump is armed with setTimeout. (2026-11-16 a bounded 50 ms pump re-armed through a MessageChannel was tried and reverted on 2026-11-17: in a large app it
// made the page's input wait longer, up to a pointer request that was never read; see docs/INTERACTION-PERFORMANCE.md section 24.)
// A pump that ends with work due at once (a main-thread event, or a background thread that is runnable) has its successor armed with setTimeout(0) too, and nested timers wait 4 ms
// (the browsers' clamp; 5.2 ms median measured, 4-6 in Chrome) while the Worker idles: a tap that starts CPU-bound background work lost about 30 % of its wall time that way
// (docs/INTERACTION-PERFORMANCE.md section 31). Where the Prioritized Task Scheduling API exists (scheduler.postTask), that one pump is posted as a task instead (switch rearmNow, on):
// it runs after what is already queued (the network's answers, the page's input), with no clamp. The same for the pump after an I/O yield cut (ioYieldMs). Only for pumps with work
// due at once: a wake that merely owes the page a refresh (an owed semantics tree while the page is behind) keeps its timer, a task per turn would spin; a pump that finds the Worker
// busy, and every other one, is armed by setTimeout as before (a MessageChannel re-arm of every pump was reverted on 2026-11-17, docs/INTERACTION-PERFORMANCE.md section 24).
let yieldRearm = false, afterPump = false, pumpTask = null;
const postTask = typeof globalThis.scheduler?.postTask === 'function' ? (run, signal) => globalThis.scheduler.postTask(run, { priority: 'user-visible', signal }).catch(() => {}) : null;
function cancelPump() { clearTimeout(eventTimer); eventTimer = null; if (pumpTask) { pumpTask.abort(); pumpTask = null; } }
function armPump(delay, run, afterYield = false) {
  const fast = afterYield && delay <= 0 && postTask !== null && typeof AbortController === 'function';
  if (fast) { const controller = pumpTask = new AbortController(); postTask(() => { if (pumpTask === controller) { pumpTask = null; run(); } }, controller.signal); return; }
  eventTimer = setTimeout(run, Math.min(2147483647, Math.max(0, delay)));
}
function errorData(rawError) { const error = nameSilentError(rawError, runtime); const diag = diagnosticsModules; const summary = (() => { try { return runtime && diag ? diag.reportSummary(runtime, { tela: (() => { try { return runtime.runDiagnostic(() => diag.buildScreenState(runtime, { semantics: null }).tela, null); } catch { return null; } })(), error: { message: error.message, details: { jsStack: error.details?.jsStack ?? (!error.details && /^(TypeError|RangeError|ReferenceError|SyntaxError|EvalError)$/.test(error.name ?? '') ? String(error.stack ?? '') : null) } } }).join('\n') : null; } catch { return null; } })(); const uncaught = (() => { try { return runtime?.uncaughtText?.() || null; } catch { return null; } })(); const internal = !error.details && /^(TypeError|RangeError|ReferenceError|SyntaxError|EvalError)$/.test(error.name ?? ''); return { summary, uncaught, name: error.name || 'Error', message: error.message || String(error), stack: error.stack, details: internal ? { kind: 'internal-js-error', jsStack: String(error.stack ?? '').split('\n').slice(0, 13).join('\n'), vmContext: runtime?.monitor?.context?.() ?? null } : error.details, navigation: runtime?.platform?.navigationState?.(runtime), trace: Array.isArray(runtime?.trace) ? runtime.trace.slice(-512) : [], stubs: runtime ? [...[...(runtime.missingLibraries ?? [])].map(([key, count]) => [`lib${key}.so`, count]), ...(runtime.missingClasses ?? []), ...(runtime.missingReturns ?? []), ...(runtime.missingVoid ?? [])].map(([key, count]) => `${key} x${count}`) : [], stubLists: runtime ? { void: [...(runtime.missingVoid ?? [])].map(([key, count]) => `${key} x${count}`), returns: [...(runtime.missingReturns ?? [])].map(([key, count]) => `${key} x${count}`), classes: [...(runtime.missingClasses ?? [])].map(([key, count]) => `${key} x${count}`) } : null }; }
const rasterSender = createRasterSender();
const semanticsPacer = new SemanticsPacer();
const workerTiming = { snapshots: 0, snapshotMs: 0, viewsMs: 0, internMs: 0, postMs: 0, semanticsWalks: 0, semanticsReused: 0, semanticsMs: 0, scheduledBatches: 0, scheduledMs: 0, pacing: { edges: [2, 4, 8, 12, 17, 25, 34, 50], timerLate: new Array(9).fill(0), batch: new Array(9).fill(0), snapshot: new Array(9).fill(0), gap: new Array(9).fill(0) } };
// Histograms of the frame loop (ms, upper edges in pacing.edges, last bucket = the rest): how late a timer fired, how long a batch of events and a snapshot took, and the time between two batches that ran events.
const pace = (name, ms) => { const { edges } = workerTiming.pacing; let i = 0; while (i < edges.length && ms >= edges[i]) i++; workerTiming.pacing[name][i]++; }; let lastBatchAt = 0;   // cumulative host time of the Worker's own work per snapshot, reported in vmHealth for the page and the benchmarks
// "Show layout bounds" (src/layout-bounds.js): only while the page's overlay is on, each snapshot carries the rectangles Compose draws for debug.layout (src/compose-layout-bounds.js),
// read again only when the VM produced a new frame or the windows changed. Off (the default), nothing is read and the snapshot is unchanged.
let layoutExport = false, layoutExportKey = null, lastLayoutExport = null;
function attachLayoutExport(snapshot) {
  if (!layoutExport || snapshot.closed || !runtime) return;
  let key = null; try { key = `${runtime.platform.viewWindowHost?.frameState?.().framesRun ?? 0}:${runtime.activity?.ref ?? 0}:${runtime.platform.viewRoots?.(runtime)?.map(value => value.root?.ref).join(',') ?? ''}`; } catch { key = null; }
  if (key === null || key !== layoutExportKey) {
    if (!composeLayoutBoundsModule) return;
    const startedAt = performance.now(); let failure = null;
    lastLayoutExport = runtime.runDiagnostic(() => composeLayoutBoundsModule.composeLayoutBounds(runtime), null, error => { failure = error; }) ?? { owners: [], truncated: false, note: `Compose layout bounds unavailable: ${String(failure?.message ?? failure).slice(0, 200)}` };
    layoutExportKey = failure ? null : key; workerTiming.layoutBoundsWalks = (workerTiming.layoutBoundsWalks ?? 0) + 1; workerTiming.layoutBoundsMs = (workerTiming.layoutBoundsMs ?? 0) + performance.now() - startedAt; taskLog.note('layout-bounds', performance.now() - startedAt);
  }
  snapshot.composeLayout = lastLayoutExport;
}
let lastComposeSemantics = null, semanticsVersion = 0;   // the tree of the last walk, reused by scheduled events inside the pacing gap (src/semantics-pacing.js)
let lastMetaAt = 0, lastExecSnapshot = null, lastHeavyHealth = null, lastMetaLists = null, lastAdsSeq = -1;
// Progressive raster (src/motion-raster.js): display rasters are replayed at a reduced scale while the screen is moving and at full density once it is still. `load { motionRaster: false }` turns it off.
let motionRaster = new MotionRasterPolicy(), lastPointerAt = 0;
// What the Worker did task by task (src/worker-task-log.js): a measurement aid read over the DevTools protocol (scripts/validation/profile-smoothness.mjs --hitches) to attribute a gap between frames
const taskLog = new WorkerTaskLog(); Object.defineProperty(self, '__apkWorkerTasks', { value: taskLog, configurable: true });
Object.defineProperty(self, '__apkInteraction', { get: () => { try { return runtime?.platform?.interactionStats?.() ?? null; } catch { return null; } }, configurable: true });   // what the last interaction cost (the diagnostics' "Last interaction" numbers), read over the DevTools protocol (scripts/validation/tapbench-browser.mjs)
Object.defineProperty(self, '__apkNetTrace', { get: () => runtime?.network?.trace ?? null, configurable: true });   // the timelines of the app's HTTP exchanges (src/net-trace.js), read over the DevTools protocol
Object.defineProperty(self, '__apkThreads', { get: () => runtime?.scheduler ? `${runtime.scheduler.describe()} boosted=[${(runtime.scheduler.boosted ?? []).map(thread => `${thread.name}:${Math.round(thread.boostUsed ?? 0)}ms`).join(', ')}]` : null, configurable: true });   // the scheduler's threads, read over the DevTools protocol (scripts/validation/background-calls.mjs, when a batch does not finish)
let warmTracker = new WarmupTracker();   // "Aquecendo" (src/warmup.js): snapshot.warmup, and a wake while warming so the flip to warm is posted when the app is idle
let readyTracker = new ScreenReadyTracker();   // "Tela pronta" (src/screen-ready.js): snapshot.screenReady, and a wake when the quiet period ends
/** What the VM knows about motion when a snapshot is taken: a pending Choreographer frame, a live pointer gesture, the request being answered (`'pointer-motion'`, `'scrollby'`). */
// Renderer ("Renderização", src/gpu-raster.js): CPU unless the page asked for the experimental GPU replay. With CPU no controller exists and nothing below runs.
const CPU_RENDERER = Object.freeze({ requested: 'cpu', active: 'cpu', reason: null });
let rendererNote = null, prewarmedGpuEngine = null, prewarmedGpuLayerEngine = null, prewarmedNativeProcess = null, prewarmedCoreMemory = null;   // a GPU request that could not even create the controller (an app that never loaded Skia): reported like a fallback
function allocateCoreMemory(pages, shared = false) {
  const memory = new WebAssembly.Memory({ initial: Math.min(pages, 2048), maximum: 32768, shared });
  if (pages > 2048) memory.grow(pages - 2048);
  return { memory, pages, shared };
}
const rendererStatus = () => runtime?.gpuRaster ? runtime.gpuRaster.status() : rendererNote ?? CPU_RENDERER;
/** Applies a renderer choice to the loaded runtime (at load, or live between two VM events). A GPU that cannot start or fails later falls back to CPU, reported. */
function selectRenderer(mode) {
  const wanted = sanitizeRenderer(mode); rendererNote = null;
  if (!runtime || (wanted === 'cpu' && !runtime.gpuRaster)) return rendererStatus();
  const CanvasKit = runtime.skia?.CanvasKit;
  if (!runtime.gpuRaster) {
    if (!CanvasKit) { rendererNote = { requested: wanted, active: 'cpu', reason: 'Skia was not loaded for this app (nothing for the GPU to draw)' }; try { runtime.record(`LOG W ApkLabRender: GPU unavailable: ${rendererNote.reason} — using CPU`); } catch { /* logcat detached */ } return rendererNote; }
    const target = runtime;
    const createEngine = (ck, opts) => {
      const limit = opts?.resourceCacheLimitBytes ?? 16 * 1024 * 1024;
      if (limit === 16 * 1024 * 1024 && prewarmedGpuEngine && prewarmedGpuEngine.ck === ck && !prewarmedGpuEngine.engine.isLost()) {
        const adopted = prewarmedGpuEngine.engine; prewarmedGpuEngine = null; return adopted;
      }
      if (limit === 8 * 1024 * 1024 && prewarmedGpuLayerEngine && prewarmedGpuLayerEngine.ck === ck && !prewarmedGpuLayerEngine.engine.isLost()) {
        const adopted = prewarmedGpuLayerEngine.engine; prewarmedGpuLayerEngine = null; return adopted;
      }
      return createWebGLRasterEngine(ck, opts);
    };
    runtime.gpuRaster = new GpuRasterController({ CanvasKit, createEngine, onFallback: reason => { try { target.record(`LOG W ApkLabRender: GPU unavailable: ${reason} — using CPU`); } catch { /* logcat detached */ } },
      onRecover: text => { try { target.record(`LOG W ApkLabRender: GPU raster: ${text}`); } catch { /* logcat detached */ } } });
    runtime.displayRasterHeld = id => rasterSender.holds(id);   // a GPU raster whose ImageBitmap left the Worker is drawable while the page holds its id
  }
  if (wanted === 'cpu' && prewarmedGpuLayerEngine) { try { prewarmedGpuLayerEngine.engine.dispose(); } catch {} prewarmedGpuLayerEngine = null; }
  return runtime.gpuRaster.select(wanted, runtime);
}
let headlessRender = false, lastHeadlessEventAt = 0, lastHeadlessActivity = null;
const HEADLESS_EVENT_INTERVAL_MS = 150, HEADLESS_FAST_VIRTUAL_MS = 6500, HEADLESS_FAST_CPU_MS = 600, HEADLESS_FAST_SLICE_MS = 60, HEADLESS_FAST_FRAME_MAX_MS = 20, HEADLESS_QUIET_MS = 40;
let headlessFastVirtualLeftMs = 0, headlessFastCpuLeftMs = 0;
const resetHeadlessFastBudget = (on = true) => {
  headlessFastVirtualLeftMs = on ? HEADLESS_FAST_VIRTUAL_MS : 0;
  headlessFastCpuLeftMs = on ? HEADLESS_FAST_CPU_MS : 0;
};
const hasPendingExternal = () => {
  for (const source of runtime?.platform?.externalSources ?? []) { try { if ((source.pending?.() ?? 0) > 0) return true; } catch { /* best effort */ } }
  return false;
};
const canAutoAdvanceHeadless = () => {
  if (!headlessRender || headlessFastVirtualLeftMs <= 0 || headlessFastCpuLeftMs <= 0 || !runtime?.platform) return false;
  if (runtime.pointerGesture || hasPendingInput() || runtime.wasm?.mainSuspended) return false;
  if (debugSession !== null && debugSession.attached) return false;
  if ((runtime.wasm?.realThreads?.activeCount ?? 0) > 0) return false;
  return !hasPendingExternal();
};
const effectiveQuietMs = (probe = null) => {
  if (!headlessRender || !runtime?.platform) return READY_QUIET_MS;
  if (probe ? (probe.network ?? 0) > 0 : hasPendingExternal()) return READY_QUIET_MS;
  if ((runtime.wasm?.realThreads?.activeCount ?? 0) > 0) return READY_QUIET_MS;
  const eventDelay = runtime.platform.nextEventDelay?.() ?? null;
  if (eventDelay !== null && eventDelay <= READY_QUIET_MS) return READY_QUIET_MS;
  const threadDelay = runtime.multiThreaded ? runtime.scheduler.threadDelay() : null;
  if (threadDelay !== null && threadDelay <= READY_QUIET_MS) return READY_QUIET_MS;
  return HEADLESS_QUIET_MS;
};
const motionSignal = (request = null) => ({ navigation: motionRaster.navigating(), pendingFrames: runtime.platform.viewWindowHost?.frameState?.().pendingFrames ?? 0, gestureActive: !!runtime.pointerGesture && performance.now() - lastPointerAt < GESTURE_STALE_MS, inputMotion: request === 'pointer-motion' || request === 'scrollby' });
/** `paced`: a scheduled VM event may reuse the last semantics tree while the pacer says a fresh one is not due yet. Replies to page requests carry a fresh tree, except the
 * ones of input in flight (`pacedSemantics`: a pointer MOVE of a drag, a wheel step), which come at the rate of the pointer and are followed by the gesture's end or by the
 * refresh the pacer owes. `request`: the page request this snapshot answers, for the motion signal. `forceRaster`: on-demand full-density rasterization while headlessRender is on. */
function currentSnapshot({ paced = false, pacedSemantics = paced, request = null, forceRaster = false, forceSemantics = false } = {}) {
  lastSnapshotAt = performance.now();   // the page gets this one now (an event's or a reply's): src/frame-flow.js spaces the next event snapshot from it
  appData?.touch(); for (const persistence of deviceData) persistence.touch(); const snapshotStarted = performance.now();
  const headless = headlessRender && !forceRaster;
  const rasterAtStart = frameProbe.enabled ? rasterMs(runtime) : 0;   // "Show frame rate": the raster time of this snapshot is what the runtime adds while it is built
  if (!paced) snapshotOwed = false;   // a reply to a page request carries the newest state: nothing is owed to the page anymore
  runtime.steps = 0; // A bounded inspection event, separate from the APK callback that just finished.
  if (!headless) {
    try { motionRaster.noteScreen(`${runtime.activity?.ref ?? 0}:${runtime.platform.viewRoots?.(runtime)?.length ?? 0}`); } catch { /* no screen yet */ }   // "new screen": a new Activity instance or window
  }
  const signal = motionSignal(request);
  runtime.displayRasterScale = forceRaster ? 1 : headless ? 1 : motionRaster.scaleFor(signal);
  runtime.displayRasterSettledScale = forceRaster ? 1 : headless ? 1 : motionRaster.settledScale();
  runtime.displayRasterReducedServed = [];
  const rasterizedBefore = runtime.rasterStats?.rasterized ?? 0;
  const fullMeta = !paced || (snapshotStarted - lastMetaAt >= 500) || lastExecSnapshot === null;
  const viewsStarted = performance.now(); let snapshot;
  const prevRuntimeHeadless = runtime.headlessRender;
  if (forceRaster) runtime.headlessRender = false;
  try { snapshot = runtime.snapshot({ includeExecution: false, includeTrace: fullMeta, includeRasters: !headless }); }
  finally { runtime.displayRasterScale = 1; runtime.headlessRender = prevRuntimeHeadless; workerTiming.viewsMs += performance.now() - viewsStarted; }   // only the page's snapshot is ever replayed reduced
  if (!headless) motionRaster.noteContent((runtime.rasterStats?.rasterized ?? 0) > rasterizedBefore);   // new content (not a cache hit): the cadence of the motion signal
  const reducedIds = runtime.displayRasterReducedServed; runtime.displayRasterReducedServed = null;
  const rasterReduced = !headless && !forceRaster && reducedIds.length > 0;
  if (!headless) motionRaster.noteSnapshot(reducedIds);
  snapshot.rasterReduced = rasterReduced;   // the page's idle rule waits for the full-density refinement
  if (!snapshot.closed && composeSemantics) {
    const moving = signal.pendingFrames > 0 || signal.gestureActive || signal.inputMotion;
    // During active scroll/fling or continuous gesture motion, widen the semantics pacing gap to avoid periodic ~10 ms spikes mid-scroll; the instant motion settles, the owed refresh runs immediately.
    const motionGapMs = (signal.gestureActive || signal.inputMotion || (signal.pendingFrames > 0 && motionRaster.moving?.())) ? 600 : undefined;
    const reuse = (headless && !forceSemantics) || (pacedSemantics && lastComposeSemantics && !semanticsPacer.take(moving, runtime.platform.nextEventDelay?.() ?? Infinity, motionGapMs));   // room: a due walk does not run over the app's next main-thread event (its next frame); headless computes semantics on demand
    if (!reuse) { const startedAt = performance.now(); try { lastComposeSemantics = composeSemantics.snapshot(); lastComposeSemantics.version = ++semanticsVersion; } finally { semanticsPacer.taken(startedAt); workerTiming.semanticsWalks++; workerTiming.semanticsMs += performance.now() - startedAt; taskLog.note('semantics', performance.now() - startedAt); } } else workerTiming.semanticsReused++;
    snapshot.composeSemantics = lastComposeSemantics; if (reuse) snapshot.composeSemanticsStale = true;   // an earlier walk's tree (src/semantics-pacing.js): a reader that aims at a node asks for a fresh one ('semantics-refresh')
  }
  if (!headless) attachLayoutExport(snapshot);
  if (!snapshot.closed) try { snapshot.ime = runtime.platform.inputMethodService?.imeState?.(runtime) ?? null; } catch { snapshot.ime = null; }   // where the page's keyboard types: the served view and whether it has an InputConnection
  if (fullMeta) {
    lastMetaAt = snapshotStarted;
    lastExecSnapshot = runtime.executionSnapshot();
    const lists = {};
    if (runtime.methodOverridesAll?.size && methodOverridesModule) lists.methodOverrides = methodOverridesModule.describeMethodOverrides(runtime);
    if (runtime.methodHookRegistry?.hooks.size && methodHooksModule) lists.methodHooks = methodHooksModule.listMethodHooks(runtime);   // "App modified" on the page: every active method change with its live count (src/method-hooks.js)
    if (runtime.platform?.endpointMocksAll?.size && endpointMocksModule) lists.endpointMocks = endpointMocksModule.describeEndpointMocks(runtime);
    if (runtime.platform?.harReplay && harReplayModule) lists.harReplay = harReplayModule.describeHarReplay(runtime);
    if (runtime.platform?.netRoutesAll?.size && networkRoutesModule) lists.netRoutes = networkRoutesModule.describeNetworkRoutes(runtime);
    if (runtime.platform?.blockedCallsAll?.size && blockedCallsModule) lists.blockedCalls = blockedCallsModule.describeBlockedCalls(runtime);   // live counts for the "Blocked calls" rows (src/blocked-calls.js)
    if (runtime.network?.redirectTable?.size) lists.hostMap = describeRedirects(runtime.network.redirectTable);   // live counts for the "Redirect hosts" rows (src/host-map.js)   // live hit counts for the "Mock de endpoints" section (src/endpoint-mocks.js)
    if (runtime.platform?.ignoredActivitiesAll?.size && ignoredActivitiesModule) lists.ignoredActivities = ignoredActivitiesModule.describeIgnoredActivities(runtime);   // live counts for the "Ignored activities" section (src/ignored-activities.js)   // live hit counts for the "Method returns" section (src/method-overrides.js)
    if (runtime.platform?.googleAds && googleAdsModule) lists.adsState = googleAdsModule.describeAdsState(runtime);
    lastMetaLists = lists;
    lastHeavyHealth = {
      core: runtime.wasm ? (m => ({ metaBytes: m.metaBytes, metaCapacity: m.metaCapacity, threads: m.threadRecords - m.threadRecordsFree, threadCapacity: m.threadCapacity, heapBytes: m.heapBytes, liveBytes: m.liveBytes, dynamic: m.dynamic, areaBytes: m.areaBytes, areaLimit: m.areaLimit }))(runtime.wasm.memoryInfo()) : null,
      workerWasm: wasmMemoryUsage(),
      threads: threadCensus(runtime),
      clientIdentity: runtime.network?.clientIdentitySummary?.() ?? [],
    };
  }
  Object.assign(snapshot, lastExecSnapshot);
  Object.assign(snapshot, lastMetaLists);
  if (runtime.platform?.googleAds && googleAdsModule && runtime.platform.googleAds.seq !== lastAdsSeq) {
    lastAdsSeq = runtime.platform.googleAds.seq;
    const adsState = googleAdsModule.describeAdsState(runtime);
    snapshot.adsState = adsState;
    if (lastMetaLists) lastMetaLists.adsState = adsState;
  }
  try { const probe = readinessProbe(runtime, { skipFragments: true }); readyTracker.quietMs = effectiveQuietMs(probe); snapshot.screenReady = readyTracker.observe(probe, performance.now()); } catch { snapshot.screenReady = null; }
  try { snapshot.warmup = warmTracker.observe(firstTimeWork(runtime), performance.now()); } catch { snapshot.warmup = null; }   // read-only: field reads, no bytecode
  // VM health the page can show: live Java objects, collections, and any OutOfMemoryError the VM raised (even if the app caught it).
  snapshot.pendingEventDelay = runtime.platform.nextEventDelay?.() ?? null;   // ms until the VM's next scheduled event (frame, timer); null when nothing is scheduled
  if (rasterReduced) snapshot.pendingEventDelay = Math.min(snapshot.pendingEventDelay ?? Infinity, motionRaster.quietMs);   // the refinement is due within the quiet period
  snapshot.vmHealth = { engine: runtime.engine, realThreads: runtime.wasm?.realThreads?.status?.() ?? runtime.realThreadsStatus ?? null, core: lastHeavyHealth.core, framesSkipped: runtime.platform.framesSkipped ?? 0, framesConsecutive: runtime.platform.framesConsecutive ?? 0, workerHeapBytes: self.performance?.memory?.usedJSHeapSize ?? null, workerWasm: lastHeavyHealth.workerWasm, coreMemoryBytes: runtime.wasm?.memory?.buffer?.byteLength ?? null, skiaHeapBytes: runtime.skia?.CanvasKit?.HEAPU8?.buffer?.byteLength ?? null, raster: runtime.rasterStats ? { ...runtime.rasterStats, keyMs: Math.round(runtime.rasterStats.keyMs), replayMs: Math.round(runtime.rasterStats.replayMs), encodeMs: Math.round(runtime.rasterStats.encodeMs), reducedMs: Math.round(runtime.rasterStats.reducedMs ?? 0), refinedMs: Math.round(runtime.rasterStats.refinedMs ?? 0) } : null, motionRaster: { enabled: motionRaster.enabled, scale: motionRaster.scale, ...motionRaster.stats }, renderer: rendererStatus(), framesProduced: runtime.platform.viewWindowHost?.frameState?.().framesRun ?? 0, threads: lastHeavyHealth.threads, clientIdentity: lastHeavyHealth.clientIdentity, liveObjects: runtime.heap.size, limit: runtime.maxHeapObjects, bytesPerObject: BYTES_PER_OBJECT, lastEventMs, workerTiming: { ...workerTiming, snapshotMs: Math.round(workerTiming.snapshotMs), semanticsMs: Math.round(workerTiming.semanticsMs), scheduledMs: Math.round(workerTiming.scheduledMs) }, collections: runtime.gcStats?.collections ?? 0, freedObjects: runtime.gcStats?.freed ?? 0, gcMs: Math.round(runtime.gcStats?.totalMs ?? 0), oomCount: runtime.oomCount ?? 0, lastOom: runtime.lastOom ? { ...runtime.lastOom, census: undefined } : null, heapCensus: runtime.lastOom?.census && runtime.lastOom.count !== reportedCensus ? (reportedCensus = runtime.lastOom.count, runtime.lastOom.census) : undefined };
  workerTiming.snapshots++; workerTiming.snapshotMs += performance.now() - snapshotStarted; pace('snapshot', performance.now() - snapshotStarted);
  if (headless) { if (frameProbe.enabled) snapshot.frameTiming = frameProbe.take(performance.now() - snapshotStarted, 0); return snapshot; }
  const internStarted = performance.now(); try { const sent = rasterSender.intern(snapshot); if (frameProbe.enabled) sent.frameTiming = frameProbe.take(performance.now() - snapshotStarted, rasterMs(runtime) - rasterAtStart); return sent; } finally { workerTiming.internMs += performance.now() - internStarted; } // repeated PNGs travel once; the page resolves rasterId to a cached Blob URL
}
// Host-time limit of one VM event in the Worker. The instruction fuse (100M per thread: a React Native startup needs ~3.4M-85M in one dispatch, see the comment at
// APKRuntime.maxInstructionsPerEvent) bounds work, this bounds time: a hot loop that is cheap per instruction can never freeze the page for more than this.
// The Worker reports a runaway event itself (with the execution profile) before the page gives up on it: the page-side timeout is the backstop for a Worker that cannot answer (a long native call).
const EVENT_WALL_LIMIT_MS = 25000;
// Host time of one whole operation (launch, click, back, ...): the per-event limit restarts with every short event, so a pump that keeps scheduling work (a self-rescheduling Handler loop, a polling
// thread, a Timer) is only ended by this budget, with the profile and the list of what kept being scheduled. It must stay below the page's request timeout.
const OPERATION_WALL_LIMIT_MS = 20000;
// After the first frame of an operation is committed the Worker settles at most this long on work that is due right now; whatever is still scheduled (animations, polling, timers) continues as
// ordinary events in later pumps (scheduleEvents), exactly as on a device, where nothing ever "waits for idle".
const SETTLE_WINDOW_MS = 1500, FIRST_FRAME_SETTLE_MS = 8000;   // until the first frame is committed the settle window is longer: a launch returns with something drawn, not with the layout still queued
// `framePaced`: once the screen has frames, a pump that produced a new frame ends there, so the page is sent that frame before the next one is made. When frames cost more than a
// vsync (a large app's first seconds: new composables, first image decodes) the next Choreographer frame is always due at once, and draining "while something is due" ran four or five
// frames back to back in one 100-150 ms task with only the last one shown: the page saw a hitch while the VM produced frames at nearly full rate. The work still due runs in the
// next pump, scheduled at once (scheduleEvents), after the snapshot. The VM's own order of events is unchanged: only where the Worker stops to show a frame.
// Input first (on by default since 2026-11-18, owner's decision; `debug-input-first` with on:false turns it off for A/B; docs/FIRST-TAP-WARMUP.md section 10): a page input request (press, click, pointer...)
// drains only while the MAIN thread has an event due now. Without it the request also keeps draining while only background threads are runnable (their next run is always
// "due now"), so with a response being decoded on an IO thread a press request ran up to 32 rounds of frames and background slices (130 ms measured) before its reply, and the
// tap's click request waited behind it; on a device that decoding runs on another core and the input is not held by it. The background work continues in the scheduled pumps.
let inputFirst = true;
// Pump yield (the same request, `pumpYieldMs`; 0 = off; 50 by default since 2026-11-26, docs/INTERACTION-PERFORMANCE.md section 31): a scheduled pump in which only background
// threads have been due for that long returns to the Worker's event loop, so a page input waiting in its queue is read; the pump is re-armed at once (scheduleEvents, with
// scheduler.postTask: armPump). Close to the 50 ms bound reverted on 2026-11-17 (docs/THREADS.md section 5), with differences: it never cuts a pump while a main-thread event is due,
// it cuts only once the screen has a frame, it re-arms through postTask (no MessageChannel), and a pump that finds the Worker busy is still re-armed by setTimeout.
let inputDrainMs = 0;   // debug-scheduling { inputDrainMs }: an input request (click, press, key) stops draining after that long once the screen has frames; the rest of the due events runs in the scheduled pumps (0 = settle as before)
// Input frame (on by default since 2026-11-26, docs/INTERACTION-PERFORMANCE.md section 34; debug-scheduling { inputFrame: false } is the old behaviour, for A/B): the reply to an input
// (a click, a press, a text or check change, a focus, a semantics action: src/pump-yield.js framePacedRequest) is frame-paced as a pointer's always was: once the screen has frames, the request ends at the first frame
// committed after the input was delivered, and what is still due runs in the scheduled pumps, each of which ends at its own frame. Before, such a request drained for as long as the
// main thread had an event due at once, up to 32 rounds or the settle window (1.5 s): with frames that cost more than a vsync (the next one is always due), or with work the tap
// posted to the main thread message after message, one request produced tens of frames and sent none of them, and the next tap waited behind it (the page's "Working..." bar).
// On a device the tap's first frame is on the screen at the next vsync and the frames after it keep coming while the work goes on.
let inputFrame = true;
let pumpYieldMs = 50, pumpYieldMain = false;   // pumpYieldMain (debug-scheduling): the cut applies also while main-thread events are due (a chain of main/background hops)
// "Show frame rate" (src/frame-meter.js): only while the page's graph is on, the time of each drain of VM events is added up and travels with the next snapshot. Off: no clock is read.
const frameProbe = new FrameProbe();
// The main thread's event suspended in its wait (vmcore/js/host-bridge.js suspendable: main waits for a network answer, or for a thread that does): a page input reaches the app
// only once main is back in its Looper, as on a device, where input waits for a blocked main thread. Meanwhile this request keeps the VM going as the scheduled pumps do (the
// answers arrive between the pumps, the other threads run) for up to MAIN_BLOCKED_INPUT_MS of host time; past that the input is dropped and the reply and the trace say why.
const MAIN_BLOCKED_INPUT_MS = 10000;
let inputSignal = null;
const INPUT_SIGNAL_TYPES = new Set(['pointer', 'click', 'press', 'input', 'check', 'scroll', 'scrollby', 'compose-action', 'ime', 'focus', 'action-item', 'back']);
const hasPendingInput = () => inputSignal !== null && Atomics.load(inputSignal, 0) !== 0;
async function awaitSuspendedMain(type) {
  const engine = runtime?.wasm; if (!engine?.mainSuspended) return true;
  const started = performance.now();
  runtime.record(`EVENT ${type} waits: the main thread is blocked in its suspended event`);
  while (engine.mainSuspended && performance.now() - started < MAIN_BLOCKED_INPUT_MS) {
    const drained = drainReadyEvents(50, { framePaced: true }); logcat.flush(); netlog.flush();
    if (!engine.mainSuspended) break;
    await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(50, drained?.nextDelay ?? 50))));
  }
  return !engine.mainSuspended;
}
function drainReadyEvents(...args) {
  if (!frameProbe.enabled) return drainReadyEventsNow(...args);
  const started = performance.now(); try { return drainReadyEventsNow(...args); } finally { frameProbe.addEvents(performance.now() - started); }
}
// I/O yield (src/pump-yield.js; debug-scheduling { ioYieldMs }, 0 = off): while the app has HTTP exchanges in flight whose bytes reach the VM only through this Worker's event
// loop, a scheduled pump in which only background threads are due returns to the event loop after ioYieldMs and is re-armed at once, so an answer that arrived meanwhile
// reaches its parked thread. A pump cut this way that ran no main-thread event sends no snapshot (the screen cannot have changed); the next pump follows at once (armPump).
let ioYieldMs = 0;
let rearmNow = true;   // debug-scheduling { rearmNow }: a pump that ends with work due at once (delay 0) arms the next one with scheduler.postTask, not a setTimeout(0) the browsers clamp to 4 ms (the Worker idles meanwhile)
let ioRearm = true;   // debug-scheduling { ioRearm }: the pump after an I/O yield is posted as a task (scheduler.postTask) where it can be, instead of a clamped setTimeout
let quietPumpYield = true;   // debug-scheduling { quietPumpYield }: a pump the pump yield cut sends no snapshot either when only background slices ran (the screen cannot have changed)
// "Scheduling of 25/11" (device setting, off by default): the values of the build of 2026-11-25 for the switches changed on 2026-11-26, applied at each load (and the defaults again when off).
const SCHEDULING_DEFAULTS = { pumpYieldMs: 50, quietPumpYield: true, rearmNow: true, inputFrame: true }, SCHEDULING_OF_25 = { pumpYieldMs: 0, quietPumpYield: false, rearmNow: false, inputFrame: false };
let defaultIoBoostMs = 0;   // the I/O boost of every runtime this Worker loads (src/scheduler.js ioBoostMs; debug-scheduling { ioBoostMs })
function drainReadyEventsNow(maxMs = SETTLE_WINDOW_MS, { framePaced = false, launchWindow = true, input = false } = {}) {   // launchWindow: before the first frame, a page request settles up to FIRST_FRAME_SETTLE_MS; a scheduled pump never does (it keeps maxMs)
  const paceFrames = framePaced && !headlessRender;
  let processed = 0, mainProcessed = 0, result; const started = performance.now(), frames = () => { const s = runtime.platform.viewWindowHost?.frameState?.(); return s?.framesCommitted ?? s?.framesRun ?? 0; }, hasFrame = () => { const s = runtime.platform.viewWindowHost?.frameState?.(); return (s ? (s.framesCommitted ?? s.framesRun ?? 0) : 1) > 0; }, framesBefore = paceFrames ? frames() : 0;
  const ioState = () => ({ input, ioYieldMs, elapsedMs: performance.now() - started, pendingInRealm: ioYieldMs > 0 ? runtime.network?.pendingInRealm ?? 0 : 0, framesRun: hasFrame() ? 1 : 0 });
  const maxRounds = headlessRender ? 256 : 32;
  let fastSliceMs = 0, skippedInPrevRound = false;
  for (let round = 0; round < maxRounds; round++) {
    const roundAt = skippedInPrevRound ? performance.now() : 0;
    const hostBudgetMs = ioYieldBudget(ioState());   // drainEvents returns near the I/O yield's moment
    result = runtime.platform.drainEvents(runtime, { untilFrame: paceFrames && framesBefore > 0, scheduled: !input, ...(!input && inputSignal !== null ? { inputPending: hasPendingInput } : {}), ...(hostBudgetMs !== null ? { hostBudgetMs } : {}) });
    if (skippedInPrevRound) {
      const spent = performance.now() - roundAt;
      fastSliceMs += spent;
      headlessFastCpuLeftMs = Math.max(0, headlessFastCpuLeftMs - spent);
      skippedInPrevRound = false;
    }
    processed += result.processed; mainProcessed += result.mainProcessed ?? result.processed;
    if (!result.processed || result.nextDelay !== 0) {
      if (!hasPendingInput() && canAutoAdvanceHeadless() && fastSliceMs < HEADLESS_FAST_SLICE_MS && result.waitingIO === 0 && result.nextDelay !== null && result.nextDelay > 0 && result.nextDelay <= HEADLESS_FAST_FRAME_MAX_MS && result.nextDelay <= headlessFastVirtualLeftMs) {
        runtime.platform.clock.skip(result.nextDelay + 1e-6); headlessFastVirtualLeftMs -= result.nextDelay; skippedInPrevRound = true; continue;
      }
      break;
    }
    if (!input && hasPendingInput() && hasFrame()) return { ...result, processed, mainProcessed, cut: 'input' };
    if (input && inputFirst && result.eventDelay !== 0 && hasFrame()) break;   // only background threads are due: the input's reply goes first
    if (!input && pumpYieldMs > 0 && (result.eventDelay !== 0 || pumpYieldMain) && performance.now() - started > pumpYieldMs && hasFrame()) return { ...result, processed, mainProcessed, cut: 'yield' };   // only background due: let a queued input in
    if (paceFrames && framesBefore > 0 && frames() > framesBefore) break;   // a new frame to show: the page gets it first
    if (ioYieldDue({ ...ioState(), eventDelay: result.eventDelay })) return { ...result, processed, mainProcessed, cut: 'io' };   // only background due and answers may be waiting: the event loop gets a turn
    if (input && inputDrainMs > 0 && performance.now() - started > inputDrainMs && hasFrame()) return { ...result, processed, mainProcessed, cut: true };   // an input's reply must not wait for every due event (inputDrainMs)
    if (performance.now() - started > (!launchWindow || hasFrame() ? maxMs : Math.max(maxMs, FIRST_FRAME_SETTLE_MS))) return {...result, processed, mainProcessed, cut: true};   // the rest is left queued for the next pump
  }
  return {...result, processed, mainProcessed, cut: false};
}
/** The page's keyboard on a Compose text field (src/device-view.js): each key goes to the served view's InputConnection as a soft keyboard sends it (src/input-method-service-host.js
 * imeEdit), and the frame it schedules (recomposition, the field's new state reported back to the connection) runs before the next key, as it does between a person's keystrokes.
 * A view with no InputConnection (no input session, or a framework profile without EditorInfo) gets what the page did before, the semantics SetText of the text the browser control
 * would hold, and the reason is recorded: never silently. Returns that fallback (reason and how many keys used it) or null. */
const IME_MAX_OPS = 64, IME_FRAME_WAIT_MS = 20, IME_KEY_SETTLE_MS = 60;
async function typeWithIme(data) {
  const ops = data.ops;
  if (!Array.isArray(ops) || !ops.length || ops.length > IME_MAX_OPS) throw new TypeError(`Typing requires 1 to ${IME_MAX_OPS} keys per request.`);
  const ims = runtime.platform.inputMethodService, view = { ref: data.ownerViewId };
  let fallback = null;
  for (const op of ops) {
    runtime.steps = 0;
    const outcome = ims ? ims.imeEdit(runtime, view, op) : { handled: false, reason: 'the platform has no InputMethodManager' };
    if (!outcome.handled) {
      const via = typeof op.fallbackText === 'string' && Number.isInteger(data.nodeId) ? 'SetText' : 'none';
      runtime.record(`WEB InputMethod: no InputConnection for ${op.kind} (${outcome.reason}); ${via === 'SetText' ? 'semantics SetText of the browser control text instead' : 'key dropped'}`);
      if (via === 'SetText') {
        try { composeSemantics.performAction({ ownerViewId: data.ownerViewId, nodeId: data.nodeId, action: 'SetText', args: [op.fallbackText] }); }
        catch (error) { if (error?.details?.kind !== STALE_NODE_KIND) throw error; runtime.record(`COMPOSE-ACTION dropped (stale node ${data.ownerViewId}:${data.nodeId} SetText): ${error.message}`); }
      }
      fallback ??= { reason: outcome.reason, via, keys: 0 }; fallback.keys++;
    }
    // A person's next key comes after the frame this one scheduled: wait for it (real time; the VM clock is not moved) up to IME_KEY_SETTLE_MS.
    let result = drainReadyEvents(); const started = performance.now();
    while (Number.isFinite(result.nextDelay) && result.nextDelay > 0 && result.nextDelay <= IME_FRAME_WAIT_MS && performance.now() - started < IME_KEY_SETTLE_MS) {
      await new Promise(resolve => setTimeout(resolve, Math.ceil(result.nextDelay))); runtime.steps = 0; result = drainReadyEvents();
    }
  }
  return fallback;
}
/** The app's Java threads for the memory panel (src/worker-memory.js): how many are alive, by state, and the biggest families (a pool's threads share a name but for their number). */
function threadCensus(runtime) {
  const threads = runtime.scheduler?.threads; if (!Array.isArray(threads)) return null;
  let alive = 0, runnable = 0, waiting = 0, remote = 0; const families = new Map();
  for (const thread of threads) {
    if (thread.state === 'terminated' || thread.finished) continue;
    alive++; if (thread.state === 'blocked') waiting++; else if (thread.state === 'remote') { runnable++; remote++; } else if (thread.state === 'runnable') runnable++;
    const family = String(thread.name ?? 'thread').replace(/[-#_ ]?\d+$/, '').slice(0, 48) || 'thread'; families.set(family, (families.get(family) ?? 0) + 1);
  }
  return { alive, runnable, waiting, ...(remote > 0 ? { remote } : {}), families: [...families].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count })) };
}
/** Runs `body` as a named operation of the VM monitor (heartbeats, operation wall budget, pump accounting). */
function monitored(name, body) {
  const monitor = runtime?.monitor; if (!monitor) return body();
  monitor.begin(name);
  try { return body(); } finally { monitor.end(); }
}
// Page back-pressure (frame coalescing): every scheduled-event snapshot carries a sequence number and the page acknowledges the newest one it has drawn
// (src/device-view.js flushRuntimeSnapshot). While FRAMES_IN_FLIGHT snapshots are still unacknowledged (src/frame-flow.js) the Worker does not take the next one (that would replay and
// encode a frame the page would only replace before drawing it); the screen is owed one and it is sent when the ack arrives, or after FRAME_ACK_WAIT_MS
// (a hidden tab or a page that dropped it never blocks the screen). Replies to page requests are never held back.
const FRAME_ACK_WAIT_MS = 250;
let eventSeq = 0, ackedSeq = 0, lastEventPostAt = 0, lastSnapshotAt = -Infinity, snapshotOwed = false, owedTimer = null, pageRefreshMs = 1000 / 60;
const frameStats = { sent: 0, held: 0, acks: 0, ackSent: 0, ackBusy: 0 };
const frameSpacingMs = () => Math.max(4, Math.min(MIN_SPACING_MS, pageRefreshMs * 0.72));
const frameHold = () => { const now = performance.now(); return holdDelay(eventSeq, ackedSeq, now - lastEventPostAt, now - lastSnapshotAt, FRAME_ACK_WAIT_MS, frameSpacingMs()); };   // src/frame-flow.js
const pageBehind = () => (headlessRender ? false : frameHold() !== null);
let lastFramePostedAt = 0;   // when the page was last sent a frame (the API-gap scan waits for a quiet moment: startApiGapScan)
function postRuntimeEvent() {
  lastFramePostedAt = performance.now(); snapshotOwed = false; clearTimeout(owedTimer); owedTimer = null;
  // An APK that was opened but not started has no screen yet (no Activity called setContentView, none is queued, no task ended): a scheduled wake-up (warm-up or
  // screen-ready sampling, a timer of the Application) has nothing to show, and asking for a snapshot was reported to the page as an interrupted callback ("No content view").
  if (!runtime.root && !runtime.platform?.taskClosed && !runtime.platform?.launchPending?.()) { self.postMessage({ type: 'runtime-idle' }); return; }
  if (headlessRender) { lastHeadlessEventAt = lastFramePostedAt; lastHeadlessActivity = runtime.activity?.ref ?? null; }
  taskLog.begin('snapshot', runtime);
  try {
    sampleAndMaybeTier(runtime);
    const snapshot = currentSnapshot({ paced: true }); snapshot.vmHealth.frames = { ...frameStats };
    lastEventPostAt = performance.now(); frameStats.sent++;
    if (snapshot.frameTiming) snapshot.frameTiming.postedAt = performance.timeOrigin + performance.now();   // the page measures the transfer from here (both clocks are epoch based)
    const postStarted = performance.now(); self.postMessage({ type: 'runtime-event', snapshot, seq: ++eventSeq }, rasterSender.takeTransfers()); workerTiming.postMs += performance.now() - postStarted;
  } finally { taskLog.end(runtime); }
}
function holdSnapshot() {
  snapshotOwed = true; frameStats.held++; armOwedTimer();
}
/** The owed snapshot is sent once the hold is over (an acknowledgement may end it sooner: frameAcked); a Worker busy then leaves it to its next pump (snapshotOwed). */
function armOwedTimer() {
  const delay = frameHold(); clearTimeout(owedTimer); owedTimer = null; if (!snapshotOwed) return;
  owedTimer = setTimeout(() => {
    owedTimer = null; if (!snapshotOwed || busy || !runtime) return;
    if (pageBehind()) { armOwedTimer(); return; }
    busy = true; try { postRuntimeEvent(); } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); } finally { busy = false; scheduleEvents(); }
  }, Math.max(1, Math.ceil(delay ?? 0)));
}
function frameAcked(seq, vsync = null) {
  frameStats.acks++; if (snapshotOwed && busy) frameStats.ackBusy++;
  if (Number.isSafeInteger(seq) && seq > ackedSeq) ackedSeq = Math.min(seq, eventSeq);
  if (vsync && typeof vsync === 'object') {
    if (Number.isFinite(vsync.refreshMs) && vsync.refreshMs >= 6.5 && vsync.refreshMs <= 20) pageRefreshMs = vsync.refreshMs;
    runtime?.platform?.viewWindowHost?.syncVsync?.(vsync.at, vsync.refreshMs);
  }
  if (snapshotOwed && !busy && runtime && pageBehind()) { armOwedTimer(); return; }   // still within the spacing: the timer is re-armed to its end, not to the ack wait
  if (snapshotOwed && !busy && runtime) { frameStats.ackSent++; busy = true; try { postRuntimeEvent(); } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); } finally { busy = false; scheduleEvents(); } }
}
/** A lab error ended a background thread (runtime.noteThreadFailure): the page is told on its own message, whatever became of the JavaScript exception -- the reply to the page
 * request that happened to be pumping, a scheduled event, or a catch that dropped it. Posted after that reply, so the page shows one error, and keeps this one on screen. */
function surfaceThreadFailure() {
  const failure = runtime?.pendingThreadFailure; if (!failure) return;
  runtime.pendingThreadFailure = null; logcat.flush();
  self.postMessage({ type: 'thread-failure', failure: { thread: failure.thread, kind: failure.kind, atMs: failure.atMs, message: failure.full.length > 6000 ? failure.full.slice(0, 1500) + ' ... ' + failure.full.slice(-4000) : failure.full } });
}
// Why the Worker is about to sleep (the diagnostics' last interaction, android-platform.js noteIdle): what the VM waits for when no pump is due now. A thread's wait site is the host
// call that parked it (thread.waitSite) or its Blocked's reason; pool threads parked with no deadline and Loopers waiting for a message are the normal state of an idle app and
// are left out of the list of what is outside the VM.
const IO_SITE = /socket|recv|read|write|connect|poll|ssl|http|fetch|dns|getaddrinfo|inet|relay|transport/i;
const siteName = thread => { const raw = String(thread.waitSite ?? thread.blocked?.reason ?? 'blocked'); return raw.replace(/^L/, '').replace(/;->/, '.').replace(/\(.*$/, '').replace(/\//g, '.').slice(0, 80); };
function idleReason(eventDelay, threadDelay, delay) {
  const sched = runtime?.scheduler, blocked = sched?.threads?.filter(thread => thread.state === 'blocked') ?? [];
  if (delay !== null && eventDelay !== null && eventDelay <= delay + 1) return 'a main-thread message due later (a frame, Handler.postDelayed, a delay on Dispatchers.Main)';
  if (delay !== null && threadDelay !== null && threadDelay <= delay + 1) {
    const timed = blocked.filter(thread => Number.isFinite(thread.blocked?.deadline)).sort((a, b) => a.blocked.deadline - b.blocked.deadline)[0];
    return timed ? `a timed wait: ${timed.name} in ${siteName(timed)}` : 'a timed wait of a thread';
  }
  if (delay !== null) return 'the lab\'s own timers (screen ready, semantics refresh, a deferred collection)';
  const io = blocked.filter(thread => IO_SITE.test(siteName(thread)));
  const sites = io.length ? io : blocked.filter(thread => !/nativePollOnce|LockSupport\.park$|Unsafe\.park/.test(siteName(thread)) || Number.isFinite(thread.blocked?.deadline));
  const listed = sites.slice(0, 3).map(thread => `${thread.name} in ${siteName(thread)}`).join('; ');
  return `nothing scheduled in the VM: waiting for something outside${listed ? ` (${listed}${sites.length > 3 ? `; +${sites.length - 3}` : ''})` : ' (the network, the page)'}`;
}
let idleMark = null;   // { at, reason }: the Worker went to sleep during an interaction
function endIdle() { if (idleMark === null) return; const mark = idleMark; idleMark = null; try { runtime?.platform?.noteIdle?.(performance.now() - mark.at, mark.reason); } catch { /* diagnostics only */ } }
// ---- the Java debugger (src/debugger.js, docs/DEBUGGER.md): one session per loaded VM, driven by the page's "debug-*" requests; its events go out as { type: 'debug-event' }.
// While it holds the main thread no main-thread event runs (android-platform.js drainEvents asks it) and only the threads it lets run get pump slices; a page operation that
// runs the app (an input, a launch, lab.invoke) is refused meanwhile, so the screen stays as it was.
let debugSession = null;
// The Code browser's service (src/code-service.js) and the debugger (src/debugger.js, src/debug-channel.js) are imported on their first message: a page that never opens the
// Code tab nor attaches a debugger never loads them, and nothing of them runs per event, per load or per frame (the VM's own hooks test rt.debugger === null).
let codeServiceModule = null, debuggerModules = null;
const loadCodeService = async () => codeServiceModule ??= await import('./code-service.js?v=c69b9d5d6e0e');
async function loadDebugger() {   // with the code service: a stop held in place blocks this Worker's messages, so the Code browser's reads must be servable from the debugger's channel
  if (debuggerModules) return debuggerModules;
  const [debuggerModule, channelModule] = await Promise.all([import('./debugger.js?v=c69b9d5d6e0e'), import('./debug-channel.js?v=c69b9d5d6e0e'), loadCodeService()]);
  return (debuggerModules ??= { JavaDebugger: debuggerModule.JavaDebugger, SharedDebugChannel: channelModule.SharedDebugChannel });
}
const DEBUG_REQUESTS = new Set(['debug-attach', 'debug-detach', 'debug-state', 'debug-set-breakpoint', 'debug-remove-breakpoint', 'debug-enable-breakpoint', 'debug-breakpoints', 'debug-pause', 'debug-resume',
  'debug-step', 'debug-run-to', 'debug-threads', 'debug-frames', 'debug-locals', 'debug-evaluate', 'debug-set-local', 'debug-invoke', 'debug-inspect', 'debug-field', 'debug-return', 'debug-code']);
const PAUSE_REFUSED = new Set(['launch', 'intent', 'click', 'back', 'home', 'resume-task', 'reload-activity', 'input', 'check', 'focus', 'press', 'scroll', 'compose-action', 'ime', 'pointer', 'scrollby', 'action-item', 'invoke-method', 'device', 'semantics-refresh', 'render-variant']);
function debugEvent(event) { logcat.flush(); self.postMessage({ type: 'debug-event', event }); }
function dropDebugSession() { if (debugSession === null) return; const session = debugSession; debugSession = null; try { session.channel?.close?.(); if (session.attached) session.detach(); } catch { /* the VM is being replaced */ } }
function handleDebugRequest(data, send) {
  try {
    if (debugSession !== null && debugSession.rt !== runtime) dropDebugSession();
    const name = data.type.slice('debug-'.length);
    if (name === 'attach') {
      if (!runtime) throw Object.assign(new Error('No APK is running.'), { code: 'no-apk' });
      if (debugSession === null) {
        const { JavaDebugger, SharedDebugChannel } = debuggerModules, { runCodeService } = codeServiceModule;   // loaded before (handleMessage awaits loadDebugger for debug-attach)
        const channel = typeof SharedArrayBuffer === 'function' && data.channel instanceof SharedArrayBuffer ? new SharedDebugChannel(data.channel, message => self.postMessage(message)) : null;
        debugSession = new JavaDebugger(runtime, { onEvent: debugEvent, channel, suspend: data.suspend });
        debugSession.onResumed = () => { if (!busy) scheduleEvents(); };
        debugSession.codeService = (op, args) => runCodeService(runtime, op, args);   // the `code` command: the Code browser's reads while a thread is held in place
      }
      send({ type: 'result', debug: debugSession.attach() });
      return;
    }
    if (debugSession === null || !debugSession.attached) { if (name === 'detach' || name === 'state') { send({ type: 'result', debug: { attached: false } }); return; } throw Object.assign(new Error('The debugger is not attached: send debug-attach first.'), { code: 'not-attached' }); }
    if (name === 'invoke' && busy && debugSession.syncDepth === 0) throw Object.assign(new Error('The VM is running another operation.'), { code: 'busy' });
    const result = debugSession.execute(name, data);
    if (name === 'detach') debugSession = null;
    send({ type: 'result', debug: result });
    if ((name === 'resume' || name === 'step' || name === 'run-to' || name === 'detach') && !busy) scheduleEvents();
  } catch (error) { send({ type: 'error', error: { name: error?.name ?? 'Error', message: String(error?.message ?? error), code: error?.code ?? 'failed' } }); }
}
/** The pump while the debugger holds the main thread: only background slices of the threads it lets run, no snapshot (the screen stays as it was). */
function scheduleHeldPump() {
  const delay = runtime.multiThreaded ? runtime.scheduler.threadDelay() : null;
  if (delay === null) return;
  armPump(delay, () => {
    if (busy) { scheduleEvents(); return; }
    busy = true;
    try { runtime.platform.drainEvents(runtime); logcat.flush(); netlog.flush(); } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); }
    finally { busy = false; }
    scheduleEvents();
  });
}
/** Milliseconds until the semantics refresh the pacer owes is due, or null: with the gap and the room the snapshot itself will see (currentSnapshot), so a wake for it finds a
 *  walk to take, not a tree to reuse again. */
const semanticsRefreshDelay = eventDelay => { if (!semanticsPacer.stale) return null; const signal = motionSignal(); const moving = signal.pendingFrames > 0 || signal.gestureActive; const motionGapMs = (signal.gestureActive || (signal.pendingFrames > 0 && motionRaster.moving?.())) ? 600 : undefined; return semanticsPacer.refreshDelay(moving, eventDelay ?? Infinity, motionGapMs); };
function scheduleEvents() {
  if (debugSession !== null && debugSession.rt === runtime && debugSession.mainHeld) { cancelPump(); scheduleHeldPump(); return; }
  const afterPump0 = afterPump; afterPump = false; let afterYield = yieldRearm; yieldRearm = false;   // this call follows a pump the I/O yield cut (armPump)
  cancelPump(); surfaceThreadFailure();
  if (!runtime?.platform?.nextEventDelay) return;
  const eventDelay = runtime.platform.nextEventDelay(), threadDelay = runtime.multiThreaded ? runtime.scheduler.threadDelay() : null;   // parked and sleeping threads wake by timer too: an idle pool costs nothing between deadlines
  let delay = eventDelay === null ? threadDelay : threadDelay === null ? eventDelay : Math.min(eventDelay, threadDelay);
  if (delay !== null && delay > 0 && delay <= HEADLESS_FAST_FRAME_MAX_MS && canAutoAdvanceHeadless()) delay = 0;
  const owed = semanticsRefreshDelay(eventDelay);   // a scheduled event reused the last semantics tree: a fresh one is owed even if no VM event is due (src/semantics-pacing.js)
  if (owed !== null) delay = delay == null ? owed : Math.min(delay, owed);
  const gcWake = runtime.platform.gcIdleWakeDelay?.() ?? null;   // a collection deferred while input was arriving runs once the input window closes (heap-gc.js deferral)
  if (gcWake !== null) delay = delay == null ? gcWake : Math.min(delay, gcWake);
  readyTracker.quietMs = effectiveQuietMs();
  const readyWake = readyTracker.wakeDelay(performance.now());   // the screen is settled: post the flip to "Tela pronta" when the quiet period ends
  if (readyWake !== null) delay = delay == null ? readyWake : Math.min(delay, readyWake);
  const warmWake = warmTracker.wakeDelay();   // still warming: sample again soon, so "aquecido" is posted even when nothing else is due
  if (warmWake !== null) delay = delay == null ? warmWake : Math.min(delay, warmWake);
  const refine = motionRaster.refineDelay(motionSignal());   // the last snapshot carried a reduced raster: a full-density one is owed once the screen is still (src/motion-raster.js)
  if (refine !== null) delay = delay == null ? refine : Math.min(delay, refine);
  if ((delay == null || delay > 0) && runtime.platform.interactionWindow?.()) { try { idleMark = { at: performance.now(), reason: idleReason(eventDelay, threadDelay, delay ?? null) }; } catch { idleMark = null; } }
  if (delay == null) return;
  if (afterPump0 && (eventDelay === 0 || threadDelay === 0 || (headlessRender && delay === 0))) afterYield = true;   // the pump ended with a main-thread event or a background thread due at once: the next one is posted, not clamped (rearmNow). Not for a wake that only owes the page a refresh: that one waits for the page, and a task per turn would spin
  const dueAt = performance.now() + Math.max(0, delay), armedDelay = delay, parts = self.__apkPumpLog ? [eventDelay, threadDelay, owed, gcWake, readyWake, warmWake, refine] : null;
  armPump(delay, () => {
    if (busy) { scheduleEvents(); return; }
    endIdle();
    pace('timerLate', performance.now() - dueAt); const pumpLogged = self.__apkPumpLog ? { at: performance.now(), delay: armedDelay, late: performance.now() - dueAt, parts } : null;
    busy = true; let succeeded = false, cutForIo = false;
    self.postMessage({ type: 'runtime-busy' });   // the page must not treat the screen as settled while a scheduled VM event is being processed
    try {
      taskLog.begin('events', runtime);
      const framesBefore = runtime.platform.viewWindowHost?.frameState?.().framesCommitted ?? 0;
      const activityBefore = runtime.activity?.ref ?? null;
      const started = performance.now(), drained = monitored('scheduled event', () => drainReadyEvents(SETTLE_WINDOW_MS, { framePaced: true })); lastEventMs = Math.round(performance.now() - started); if (pumpLogged) { pumpLogged.ms = performance.now() - started; pumpLogged.end = drained.cut === false ? (drained.nextDelay === 0 ? 'frame' : 'drained') : String(drained.cut); pumpLogged.main = drained.mainProcessed; self.__apkPumpLog.push(pumpLogged); } if (drained.processed) { workerTiming.scheduledBatches++; workerTiming.scheduledMs += performance.now() - started; pace('batch', performance.now() - started); if (lastBatchAt) pace('gap', started - lastBatchAt); lastBatchAt = started; }
      const framesAfter = runtime.platform.viewWindowHost?.frameState?.().framesCommitted ?? 0;
      const activityAfter = runtime.activity?.ref ?? null;
      const uiChanged = drained.mainProcessed || framesAfter !== framesBefore || activityAfter !== activityBefore || !!runtime.platform?.taskClosed;
      logcat.flush(); netlog.flush();
      workerTiming.ioYields = (workerTiming.ioYields ?? 0) + (drained.cut === 'io' ? 1 : 0); cutForIo = drained.cut === 'io' || (drained.cut === 'yield' && quietPumpYield);
      const quietYield = (drained.cut === 'io' || (drained.cut === 'yield' && quietPumpYield)) && !drained.mainProcessed && !snapshotOwed;   // only background slices ran and the pump yields to the network: no frame to show, the next pump follows at once (ioYieldMs)
      const refining = !drained.processed && !snapshotOwed && motionRaster.refinementDue(motionSignal()); if (refining) motionRaster.noteRefinement();   // the quiet period passed with the screen still: replay the last frame at full density
      const readyNow = performance.now();
      readyTracker.quietMs = effectiveQuietMs();
      const readyFlip = !drained.processed && readyTracker.flipDue(readyNow);   // nothing ran and the quiet period passed: a fresh snapshot carries screenReady.ready = true
      if (readyFlip) runtime.platform.noteSettled?.();   // the last interaction's window can close (android-platform.js interactionWindow)
      const warmFlip = !drained.processed && warmTracker.flipDue(firstTimeWork(runtime), readyNow);   // the window passed with almost no first-time work: a fresh snapshot carries warmup.warming = false
      if (quietYield) { /* the page keeps the busy state of this pump until the next one ends */ }
      else if ((drained.processed && uiChanged) || snapshotOwed || refining || readyFlip || warmFlip || semanticsRefreshDelay(runtime.platform.nextEventDelay()) === 0) {
        let headlessSkip = false;
        if (headlessRender && !snapshotOwed && !readyFlip && !warmFlip && !runtime.platform?.taskClosed && (runtime.activity?.ref ?? null) === lastHeadlessActivity) {
          const nextDelay = runtime.platform.nextEventDelay?.() ?? null;
          if (nextDelay !== null && nextDelay < 32 && (readyNow - lastHeadlessEventAt) < HEADLESS_EVENT_INTERVAL_MS) {
            const probe = readinessProbe(runtime, { skipFragments: true });
            readyTracker.quietMs = effectiveQuietMs(probe);
            if (waitingFor(probe).length > 0) {
              headlessSkip = true;
              readyTracker.observe(probe, readyNow);
            }
          }
        }
        if (headlessSkip) { self.postMessage({ type: 'runtime-idle' }); }
        else if (pageBehind()) holdSnapshot(); else postRuntimeEvent();
      } else self.postMessage({ type: 'runtime-idle' });
      succeeded = true;
    } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); }
    finally { taskLog.end(runtime); busy = false; surfaceThreadFailure(); if (succeeded) { yieldRearm = ioRearm && cutForIo; afterPump = rearmNow; scheduleEvents(); } }
  }, afterYield);
}
// The static API-gap estimate (src/api-gap-scan.js) runs when the page asks for it (an error was shown: it is the last section of "Copy diagnostics"), not after every launch: nothing
// else reads it, and a scan nobody asked for took Worker time in the seconds after a launch (about 80 ms in the first 8 s of a large app, with forced slices every 250 ms for an app that
// never stops animating). It runs once per opened APK, in slices that yield to the event loop so VM events and page requests are served in between. Read-only on the VM. A failure here
// never reaches the run. Every slice waits for a quiet moment (no input and no frame for SCAN_QUIET_MS) so the scan fills the pauses instead of a scroll.
const SCAN_QUIET_MS = 400, SCAN_POLL_MS = 100, SCAN_MAX_WAIT_MS = 250;   // an app that never stops animating still gets its scan: one slice (about 8 ms) at most every SCAN_MAX_WAIT_MS, a few percent of the Worker
const quietForScan = (quietMs = SCAN_QUIET_MS) => { const now = performance.now(); return !runtime?.pointerGesture && now - lastOperationAt >= quietMs && now - lastFramePostedAt >= quietMs && now - lastPointerAt >= quietMs; };
const waitQuietForScan = cancelled => new Promise(resolve => { const since = performance.now(), check = () => (cancelled() || (!busy && (quietForScan() || (!runtime?.pointerGesture && performance.now() - lastPointerAt >= 600 && performance.now() - since >= SCAN_MAX_WAIT_MS))) ? resolve() : setTimeout(check, SCAN_POLL_MS)); setTimeout(check, 0); });
const waitTrulyQuiet = (cancelled, quietMs = 1000) => new Promise(resolve => { const check = () => (cancelled() || (!busy && quietForScan(quietMs)) ? resolve() : setTimeout(check, Math.max(SCAN_POLL_MS, 200))); setTimeout(check, 0); });
function startApiGapScan() {
  const target = runtime; if (!target || !inventory) { self.postMessage({ type: 'api-gaps', report: null }); return; }   // nothing to scan: the page stops waiting
  if (target.apiGapScanStarted) { if (target.apiGapReport) self.postMessage({ type: 'api-gaps', report: target.apiGapReport }); return; }   // running (its message follows) or done (again, for a page that missed it)
  target.apiGapScanStarted = true;
  const cancelled = () => runtime !== target;
  setTimeout(async () => {
    try {
      const { scanApiGaps, compactApiGapReport } = await loadApiGapScan();
      await waitQuietForScan(cancelled);
      taskLog.begin('api-gap-scan', target);   // each slice between two yields is one task of the log
      const report = await scanApiGaps(target, { archive, nativeLibraries: inventory.nativeByABI, yieldFn: async () => { if (taskLog.open?.kind === 'api-gap-scan') taskLog.end(target); await waitQuietForScan(cancelled); taskLog.begin('api-gap-scan', target); }, cancelled });
      if (taskLog.open?.kind === 'api-gap-scan') taskLog.end(target);
      if (runtime === target) self.postMessage({ type: 'api-gaps', report: report ? (target.apiGapReport = compactApiGapReport(report)) : null });
    } catch { if (runtime === target) self.postMessage({ type: 'api-gaps', report: null }); /* an estimate: nothing to report */ }
  }, 0);
}
// Prepare ahead (src/prepare-ahead.js, docs/FIRST-TAP-WARMUP.md): the classes and methods an earlier run of this APK used are laid out and linked in the Worker's quiet moments
// (the same test as the API-gap scan: no input, no frame and no operation for SCAN_QUIET_MS; an app that never stops animating gets a slice at most every SCAN_MAX_WAIT_MS), a few
// milliseconds at a time, each slice a task of the log ('prepare-ahead'). No Java code runs for it and no class is initialized. Started by "Prepare from the last run" (prepareListAfterLaunch above) and by the measurement request below.
const PREPARE_SLICE_MS = 4;
function startPrepareAhead(profile) {
  if (!prepareAheadModule) { loadPrepareAhead().then(() => { if (runtime) startPrepareAhead(profile); }).catch(() => {}); return null; }
  const target = runtime; if (!target?.wasm) return null;
  const job = target.prepareAhead = new prepareAheadModule.PrepareAhead(target, profile), cancelled = () => runtime !== target;
  setTimeout(async () => {
    try {
      while (!job.done && !cancelled()) {
        await waitQuietForScan(cancelled); if (cancelled()) return;
        taskLog.begin('prepare-ahead', target); try { job.step(performance.now() + PREPARE_SLICE_MS); } finally { if (taskLog.open?.kind === 'prepare-ahead') taskLog.end(target); }
        await new Promise(resolve => setTimeout(resolve, 0));   // VM events and page requests are served between two slices
      }
      if (job.done && !cancelled()) target.record?.(`PREPARE ahead: ${job.stats.classes} classes laid out and ${job.stats.methods} methods linked in ${Math.round(job.stats.ms)} ms of quiet time (${job.stats.slices} slices, ${Math.round(job.stats.metaBytes / 1024)} KiB of metaspace); no class initialized${job.stats.stopped ? `; stopped: ${job.stats.stopped}` : ''}`);
    } catch { /* preparation is an optimization: the app's own first use does the work */ }
  }, 0);
  return job;
}
// A Worker running VM code cannot answer a "screen-state" request until the operation ends. While an operation runs, a heartbeat at most every 4 s also carries a text snapshot of the screen
// state (no Java code is run for it: no Compose semantics), which the page keeps so that "Copy screen state" still has something when the VM is stuck.
let lastScreenSnapshotAt = 0;
function snapshotScreenDuringOperation(message) {
  if (message?.type !== 'heartbeat' || !runtime || !diagnosticsModules) return;
  const now = performance.now(); if (now - lastScreenSnapshotAt < 4000) return; lastScreenSnapshotAt = now;
  try { self.postMessage({ type: 'screen-snapshot', text: diagnosticsModules.buildScreenState(runtime, { semantics: null, heartbeat: null }).text, at: Date.now() }); } catch { /* best effort */ }
}
// Plugin queries (src/plugin-host.js -> src/plugin-queries.js). Nothing here runs unless a page plugin asks: no hook in the VM's paths. Each query waits in a FIFO and is served
// alone in its own task, never while an operation or a scheduled VM event runs, never within `inputQuietMs` of the page's last input or operation, and with at most `msPerSecond`
// ms of query time per second (a Compose tree costs tens of ms: the next query then waits for the next window). A query that cannot be served within `waitMs` answers 'busy'; the
// page retries later. The numbers come from the "Plugin power" level (src/plugin-power.js: normal = 40 ms/s, 120 ms quiet, 6 s wait; high; max): the page sends its level with every
// query and with `plugin-power`, so a change applies to the queries already waiting. `lab.batch` runs several read-only queries in this one task, in order, within `batchBudgetMs`.
let pluginLevel = DEFAULT_POWER, pluginParams = powerParams(DEFAULT_POWER);
const setPluginPower = level => { const next = sanitizePower(level); if (next !== pluginLevel) { pluginLevel = next; pluginParams = powerParams(next); if (runtime?.methodHookObserver && methodHooksModule) methodHooksModule.setHookCallBudget(runtime, pluginParams.callsPerSecond); } };
const pluginJobs = []; let pluginTimer = null, pluginWindowAt = 0, pluginWindowMs = 0, lastOperationAt = 0;
// Calls of observed methods (lab.hook { observe: true }): the observer of src/method-hooks.js keeps them; they reach the page in one message every HOOK_CALLS_MS (never one per call)
const HOOK_CALLS_MS = 250; let hookCallsTimer = null;
function scheduleHookCalls() { if (hookCallsTimer === null) { hookCallsTimer = setTimeout(flushHookCalls, HOOK_CALLS_MS); hookCallsTimer?.unref?.(); } }
function flushHookCalls() { hookCallsTimer = null; if (!runtime || !methodHooksModule) return; const drained = methodHooksModule.drainHookCalls(runtime); if (drained) self.postMessage({ type: 'method-hook-calls', ...drained }); }
// Recomposition counts (src/compose-recompositions.js), only while the Layout panel counts them: the first change of a batch arms one timer; it joins the batch to the elements on the
// screen between two VM events and posts it. The walk of the slot tables costs up to tens of ms on a large screen, so it takes at most a fifth of the Worker's time.
const RECOMPOSITIONS_MS = 40, RECOMPOSITIONS_GAP_MS = 100, RECOMPOSITIONS_SHARE = 4; let recompositionsTimer = null, recompositionsNextAt = 0, recompositionsWanted = false;
function scheduleRecompositions(delay = Math.max(RECOMPOSITIONS_MS, recompositionsNextAt - performance.now())) { if (recompositionsTimer === null) { recompositionsTimer = setTimeout(flushRecompositions, delay); recompositionsTimer?.unref?.(); } }
function flushRecompositions() {
  recompositionsTimer = null; if (!runtime || !recompositionsWanted || !composeRecompositionsModule) return;
  if (busy || (debugSession !== null && debugSession.rt === runtime && debugSession.mainHeld)) { scheduleRecompositions(RECOMPOSITIONS_GAP_MS); return; }   // between two VM events only
  const { recompositionUpdate, recompositionStatus } = composeRecompositionsModule;
  const startedAt = performance.now(); let failure = null;
  const update = runtime.runDiagnostic(() => recompositionUpdate(runtime), null, error => { failure = error; }) ?? (failure ? { ...recompositionStatus(runtime), changed: [], changedGroups: 0, note: `elements not updated: ${String(failure?.message ?? failure).slice(0, 200)}` } : null);
  const ms = performance.now() - startedAt; taskLog.note('recompositions', ms); recompositionsNextAt = performance.now() + Math.max(RECOMPOSITIONS_GAP_MS, RECOMPOSITIONS_SHARE * ms);
  if (update) self.postMessage({ type: 'recompositions', update: { ...update, ms: Math.round(ms) } });
}
/** The panel's counting state, applied to the loaded runtime (called again by each inspection: the Compose classes of a dynamically loaded DEX may have arrived since). */
function applyRecompositionCounting() {
  if (!runtime || !composeRecompositionsModule) return null;
  const { startRecompositionCounting, stopRecompositionCounting } = composeRecompositionsModule;
  if (!recompositionsWanted) return stopRecompositionCounting(runtime);
  return startRecompositionCounting(runtime, { onChange: () => scheduleRecompositions() });
}
const pluginStats = { served: 0, ms: 0, deferred: 0, rejected: 0, maxMs: 0, batches: 0, batched: 0 };
const pluginError = (requestId, code, message) => self.postMessage({ requestId, type: 'error', error: { name: 'PluginQueryError', code, message } });
const pluginErrorCode = error => error?.name === 'PluginQueryError' ? error.code : error?.details?.kind === 'invalid-object-reference' ? 'collected' : 'failed';
function queuePluginQuery(requestId, data) {
  if (data?.power !== undefined) setPluginPower(data.power);
  if (pluginJobs.length >= pluginParams.queueMax) { pluginStats.rejected++; pluginError(requestId, 'busy', 'The plugin query queue is full; try again.'); return; }
  pluginJobs.push({ requestId, data, at: performance.now() }); armPluginTimer(0);
}
function armPluginTimer(delay) { if (pluginTimer === null) pluginTimer = setTimeout(servePluginQuery, delay); }
/** One read-only query -> its JSON value; throws the query's error (PluginQueryError or what the VM threw). */
function runOnePluginQuery(query, rawArgs) {
  const { runPluginQuery, compactComposeTree, attachCompositionLocals, PluginQueryError, handleOf } = pluginQueriesModule;
  if (!runtime) throw new PluginQueryError('no-apk', 'No APK is running.');
  const args = withScanDefaults(query, rawArgs && typeof rawArgs === 'object' ? rawArgs : {}, pluginParams);
  let value, failure = null;
  if (query === 'composeTree') {
    const { inspectCompose } = composeInspectorModule;
    const notes = [], maxNodes = Math.min(4000, Math.max(1, Number(args.maxNodes) || 2000));
    const inspection = runtime.runDiagnostic(() => inspectCompose(runtime, { maxNodes }), null, error => notes.push(`Compose inspection unavailable: ${String(error?.message ?? error).slice(0, 240)}`));
    value = compactComposeTree(inspection, { maxNodes, handle: id => handleOf(runtime, id) }); value.notes = [...value.notes, ...notes];
    value.activityName = runtime.activityType ? runtime.activityType.slice(1, -1).replaceAll('/', '.') : null;
    const locals = Array.isArray(args.locals) ? args.locals.map(String).filter(Boolean).slice(0, 32) : [];
    if (locals.length) runtime.runDiagnostic(() => attachCompositionLocals(runtime, value, locals), null, error => value.notes.push(`CompositionLocals unavailable: ${String(error?.message ?? error).slice(0, 200)}`));
  } else if (query === 'scrollState') {   // where a scrollable is and how far it goes (src/scroll-info.js): what lab.scrollTo / scroll_to steer by
    value = runtime.runDiagnostic(() => scrollInfoModule.readScrollInfo(runtime, composeSemantics, args), null, error => { failure = error; });
    if (failure) throw failure;
  } else {
    value = runtime.runDiagnostic(() => query === 'methods' ? appInvokeModule.listMethods(runtime, args) : runPluginQuery(runtime, query, args), null, error => { failure = error; });   // 'methods': the DEX's method table (src/app-invoke.js), read-only like the rest
    if (failure) throw failure;
  }
  return value;
}
/** lab.batch: the queries of `args.queries` ([{ query, args }]) run in order inside this task until `batchBudgetMs` is spent; each answers { ok, value } or { ok: false, error: { code, message } },
 * and what the budget left over answers { skipped: true } (the plugin runtime sends those again). Only the queries of BATCH_QUERIES: nothing that writes, nothing that pages. */
function runPluginBatch(args) {
  const { PluginQueryError } = pluginQueriesModule;
  const list = Array.isArray(args?.queries) ? args.queries.slice(0, BATCH_MAX) : []; if (!list.length) throw new PluginQueryError('bad-args', 'A batch needs at least one query.');
  const deadline = performance.now() + pluginParams.batchBudgetMs, results = [];
  for (const item of list) {
    if (results.length && performance.now() > deadline) { results.push({ skipped: true }); continue; }
    try {
      if (!BATCH_QUERIES.includes(item?.query)) throw new PluginQueryError('bad-query', `Not allowed in a batch: ${String(item?.query).slice(0, 40)}`);
      results.push({ ok: true, value: runOnePluginQuery(item.query, item.args) });
    } catch (error) { results.push({ ok: false, error: { code: pluginErrorCode(error), message: String(error?.message ?? error).slice(0, 400) } }); }
  }
  pluginStats.batches++; pluginStats.batched += results.filter(result => !result.skipped).length;
  return { results };
}
async function servePluginQuery() {
  pluginTimer = null; if (!pluginJobs.length) return;
  const now = performance.now(), job = pluginJobs[0];
  const plan = planPluginServe({ now, queuedAt: job.at, windowAt: pluginWindowAt, windowMs: pluginWindowMs, lastInputAt: Math.max(lastOperationAt, lastPointerAt), busy }, pluginParams);
  pluginWindowAt = plan.windowAt; pluginWindowMs = plan.windowMs;
  if (plan.action === 'reject') { pluginJobs.shift(); pluginStats.rejected++; pluginError(job.requestId, 'busy', 'The VM was busy; the plugin query was not served in time.'); armPluginTimer(0); return; }
  if (plan.action === 'defer') { pluginStats.deferred++; armPluginTimer(plan.delay); return; }
  pluginJobs.shift();
  const { requestId, data } = job;
  try {
    if (!pluginQueriesModule) await loadPluginQueries();
    const queries = data.query === 'batch' && Array.isArray(data.args?.queries) ? data.args.queries.map(q => q?.query) : [data.query];
    if (queries.includes('composeTree') && !composeInspectorModule) await loadComposeInspector();
    if (queries.includes('methods') && !appInvokeModule) await loadAppInvoke();
    if (queries.includes('scrollState') && !scrollInfoModule) await loadScrollInfo();
  } catch (error) { pluginError(requestId, pluginErrorCode(error), String(error?.message ?? error).slice(0, 400)); if (pluginJobs.length) armPluginTimer(0); return; }
  const started = performance.now(); taskLog.begin('plugin-query', runtime);
  try {
    const value = data.query === 'batch' ? runPluginBatch(data.args) : runOnePluginQuery(data.query, data.args);
    self.postMessage({ requestId, type: 'result', value, ms: Math.round((performance.now() - started) * 100) / 100 });
  } catch (error) {
    pluginError(requestId, pluginErrorCode(error), String(error?.message ?? error).slice(0, 400));
  } finally {
    taskLog.end(runtime); const ms = performance.now() - started; pluginWindowMs += ms; pluginStats.served++; pluginStats.ms += ms; pluginStats.maxMs = Math.max(pluginStats.maxMs, ms);
    if (pluginJobs.length) armPluginTimer(0);
  }
}
/** The page is the device's camera hardware (src/camera-host.js): `attach` gives the VM its cameras, a frame or a capture result queues the app's callbacks for the next pump. */
function cameraMessage(message) {
  const camera = runtime?.platform?.camera; if (!camera || !message) return;
  try {
    if (message.op === 'attach') camera.attach({ captureUi: message.captureUi === true, captureVideo: message.captureVideo === true, post: (reply, transfer) => self.postMessage({ type: 'camera', message: reply }, transfer ?? []) });
    else if (message.op === 'detach') camera.detach(runtime);
    else camera.handle(runtime, message);
  } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); }
  scheduleEvents();
}
// The providers of the lab's own assets (framework DEX and resources, Skia, ICU, SQLite, tzdata, zlib, the platform's native libraries) for the next load. Their load() is memoized, so
// warming them (`warmAssets`) and the load that follows share one fetch, check and compile. The page starts a new Worker for every APK; should one Worker load twice, the second load
// gets new framework, framework-resource and resource-configuration providers (the load clears this), while Skia, ICU, SQLite, tzdata, zlib and the native libraries stay shared.
let inflatePool;   // helper Workers that expand the APK's DEX files in parallel (src/zip-inflate-pool.js), started with the warming; null where the browser has no nested Workers
const sharedInflatePool = () => inflatePool === undefined ? (inflatePool = (() => { try { return InflatePool.forBrowser()?.start() ?? null; } catch { return null; } })()) : inflatePool;
/**
 * The microG packages of the "com microG" device option, from vendor/microg/<version>/ next to the lab (dist ships them, and the public site publishes them). A missing
 * or altered file fails the load explicitly, naming it: the device never runs without the packages the option promises.
 */
let microgPackagesPromise = null;
function microgCompanions() {
  return microgPackagesPromise ??= (async () => {
    const { MICROG_VERSION, microgFiles } = await loadMicrogDevice();
    const files = microgFiles(), at = file => new URL(`../${file}`, import.meta.url), absent = file => new APKError(`The "With microG" option is on, but ${file} is not available on this site (a copy of the lab without the microG files). Turn the option off in Device or serve the lab from the complete dist.`, { kind: 'microg-files-missing', file });
    const get = async file => { let response; try { response = await fetch(at(file)); } catch (cause) { throw absent(file); } if (!response.ok) throw absent(`${file} (HTTP ${response.status})`); return response; };
    const provenance = await (await get(files.provenance)).json();
    const packages = [];
    for (const file of files.packages) {
      const bytes = await (await get(file)).arrayBuffer(), name = file.split('/').pop(), expected = provenance.outputs?.find(output => output.file === name)?.sha256;
      const actual = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
      if (!expected || actual !== expected) throw new APKError(`The microG package ${name} does not match ${files.provenance} (SHA-256 ${actual}); the device does not install it.`, { kind: 'microg-files-mismatch', file });
      packages.push(bytes);
    }
    return { version: MICROG_VERSION, packages };
  })().catch(error => { microgPackagesPromise = null; throw error; });
}
let assetProviders = null, coreAttachPromise = null;
const bootstrapFetch = typeof self.__apkBootstrapFetch === 'function' ? self.__apkBootstrapFetch : globalThis.fetch?.bind(globalThis);
function urlAssetProviders() { return assetProviders ??= createAssetProviders(); }
function createAssetProviders() {
  const at = url => new URL(url, import.meta.url);
  const nativeLibsReady = NATIVE_LIBS_URL ? Promise.all([   // the two provenance files, read together in parallel with the rest of warming
    sharedNativeLibraryProvider ??= LazyNativeLibraryProvider.fromURL(at(NATIVE_LIBS_URL), { revision: NATIVE_LIBS_REVISION, fetchImpl: bootstrapFetch }).catch(error => { sharedNativeLibraryProvider = null; throw error; }),
    sharedJavacryptoProvider ??= JavacryptoProvider.fromURL(at(NATIVE_LIBS_URL), { revision: NATIVE_LIBS_REVISION, fetchImpl: bootstrapFetch }).catch(error => { sharedJavacryptoProvider = null; throw error; }),
  ]).then(([nativeLibraries, javacrypto]) => ({ nativeLibraries, javacrypto })) : Promise.resolve({ nativeLibraries: undefined, javacrypto: undefined });
  nativeLibsReady.catch(() => {});
  const poolGetter = () => sharedInflatePool();
  return {
    framework: FRAMEWORK_ASSET_URL ? new FrameworkProvider({ url: at(FRAMEWORK_ASSET_URL), provenanceURL: at(FRAMEWORK_ASSET_URL.replace('framework.dex', 'runtime-provenance.json')), inflatePool: poolGetter, fetchImpl: bootstrapFetch }) : null,
    frameworkResources: FRAMEWORK_RESOURCE_URL ? new FrameworkResourceProvider({
      url: at(FRAMEWORK_RESOURCE_URL),
      provenanceURL: at(FRAMEWORK_RESOURCE_URL.replace(/framework-resources\.(?:bin|json\.gz)/, FRAMEWORK_RESOURCE_URL.includes('.bin') ? 'bin-provenance.json' : 'provenance.json')),
      xmlIndexURL: at(FRAMEWORK_RESOURCE_URL.replace(/framework-resources\.(?:bin|json\.gz)/, 'framework-xml-index.json')),
      xmlDataURL: at(FRAMEWORK_RESOURCE_URL.replace(/framework-resources\.(?:bin|json\.gz)/, 'framework-xml.bin.gz')),
      inflatePool: poolGetter,
      fetchImpl: bootstrapFetch,
    }) : null,
    resourceConfig: RESOURCE_CONFIG_URL ? new ResourceConfigProvider({ url: at(RESOURCE_CONFIG_URL), provenanceURL: at(RESOURCE_CONFIG_URL.replace('resource-config.wasm', 'provenance.json')), fetchImpl: bootstrapFetch }) : null,
    skia: SKIA_ASSET_URL ? (sharedSkiaProvider ??= new SkiaProvider({ baseURL: at(SKIA_ASSET_URL), inflatePool: poolGetter, fetchImpl: bootstrapFetch })) : null,
    layouts: LAYOUT_PROFILE_URL ? (sharedLayoutProvider ??= new FrameworkProvider({ url: at(LAYOUT_PROFILE_URL), filename: 'framework-aosp/profiles/layouts/framework.dex', provenanceURL: at(LAYOUT_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')), inflatePool: poolGetter, fetchImpl: bootstrapFetch })) : null,
    speech: SPEECH_PROFILE_URL ? (sharedSpeechProvider ??= new FrameworkProvider({ url: at(SPEECH_PROFILE_URL), filename: 'framework-aosp/profiles/speech/framework.dex', provenanceURL: at(SPEECH_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // fetched only by a load that selects it (not warmed)
    'apache-boot': APACHE_BOOT_PROFILE_URL ? (sharedApacheBootProvider ??= new FrameworkProvider({ url: at(APACHE_BOOT_PROFILE_URL), filename: 'framework-aosp/profiles/apache-boot/framework.dex', provenanceURL: at(APACHE_BOOT_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,
    net: NET_PROFILE_URL ? (sharedNetProvider ??= new FrameworkProvider({ url: at(NET_PROFILE_URL), filename: 'framework-aosp/profiles/net/framework.dex', provenanceURL: at(NET_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // android.net data classes (framework-aosp/profiles/net): fetched only by a load that selects it
    invoke: INVOKE_PROFILE_URL ? (sharedInvokeProvider ??= new FrameworkProvider({ url: at(INVOKE_PROFILE_URL), filename: 'framework-aosp/profiles/invoke/framework.dex', provenanceURL: at(INVOKE_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // libcore java.lang.invoke originals (framework-aosp/profiles/invoke): fetched only by a load that selects it
    concurrent: CONCURRENT_PROFILE_URL ? (sharedConcurrentProvider ??= new FrameworkProvider({ url: at(CONCURRENT_PROFILE_URL), filename: 'framework-aosp/profiles/concurrent/framework.dex', provenanceURL: at(CONCURRENT_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // libcore java.util.concurrent originals (framework-aosp/profiles/concurrent): fetched only by a load that selects it
    media: MEDIA_PROFILE_URL ? (sharedMediaProvider ??= new FrameworkProvider({ url: at(MEDIA_PROFILE_URL), filename: 'framework-aosp/profiles/media/framework.dex', provenanceURL: at(MEDIA_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,
    color: COLOR_PROFILE_URL ? (sharedColorProvider ??= new FrameworkProvider({ url: at(COLOR_PROFILE_URL), filename: 'framework-aosp/profiles/color/framework.dex', provenanceURL: at(COLOR_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // the color math originals (framework-aosp/profiles/color): fetched only by a load that selects it
    'apache-http': APACHE_HTTP_PROFILE_URL ? (sharedApacheHttpProvider ??= new FrameworkProvider({ url: at(APACHE_HTTP_PROFILE_URL), filename: 'framework-aosp/profiles/apache-http/framework.dex', provenanceURL: at(APACHE_HTTP_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // fetched only by a load that selects it
    services: SERVICES_PROFILE_URL ? (sharedServicesProvider ??= new FrameworkProvider({ url: at(SERVICES_PROFILE_URL), filename: 'framework-aosp/profiles/services/framework.dex', provenanceURL: at(SERVICES_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // android.app.IntentService (framework-aosp/profiles/services): fetched only by a load that selects it
    accounts: ACCOUNTS_PROFILE_URL ? (sharedAccountsProvider ??= new FrameworkProvider({ url: at(ACCOUNTS_PROFILE_URL), filename: 'framework-aosp/profiles/accounts/framework.dex', provenanceURL: at(ACCOUNTS_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // the account authenticator originals (framework-aosp/profiles/accounts): fetched only by a load that selects it
    telephony: TELEPHONY_PROFILE_URL ? (sharedTelephonyProvider ??= new FrameworkProvider({ url: at(TELEPHONY_PROFILE_URL), filename: 'framework-aosp/profiles/telephony/framework.dex', provenanceURL: at(TELEPHONY_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,   // fetched only by a load that selects it (not warmed)
    configuration: CONFIGURATION_PROFILE_URL ? (sharedConfigurationProvider ??= new FrameworkProvider({ url: at(CONFIGURATION_PROFILE_URL), filename: 'framework-aosp/profiles/configuration/framework.dex', provenanceURL: at(CONFIGURATION_PROFILE_URL.replace('framework.dex', 'runtime-provenance.json')) })) : null,
    icuBreak: sharedICUBreakProvider ??= new IcuBreakProvider({ fetchImpl: bootstrapFetch }), sqlite: sharedSqliteProvider ??= new SqliteProvider({ fetchImpl: bootstrapFetch }), tzdata: sharedTzdataProvider ??= new TzdataProvider({ fetchImpl: bootstrapFetch }),
    zlib: sharedZlibProvider ??= new ZlibProvider({ fetchImpl: bootstrapFetch }), systemPrograms: sharedSystemProgramsProvider ??= new SystemProgramsProvider(), icuConverter: sharedIcuConverterProvider ??= new IcuConverterProvider({ fetchImpl: bootstrapFetch }),
    nativeLibsReady,
  };
}
/** Starts every asset load at once (they download, verify and compile in parallel; loadAPK then awaits them one by one) and the WebAssembly core's modules. Called when the page
 *  opens ('prewarm'), before an APK is chosen, so the downloads overlap the choice, and again at the load (every load() is memoized). Failures are left to the load to report. */
function warmAssets(wanted = {}) {   // wanted: { framework: false, ... } skips an asset the load brings its own bytes for
  sharedInflatePool();   // start helper Workers immediately so DEX expansion and framework-resources gunzip can offload right away
  const providers = urlAssetProviders();
  // Critical-path assets first so they claim HTTP/1.1 slots ahead of background codec/font/javacrypto prefetches.
  for (const name of ['framework', 'skia', 'frameworkResources', 'resourceConfig', 'layouts', 'configuration']) if (wanted[name] !== false) providers[name]?.load?.()?.catch?.(() => {});
  let skiaPrefetched = null;
  try { skiaPrefetched = providers.skia?.prefetch?.() ?? null; } catch { /* the load reads them itself */ }
  if (wanted.skia !== false && providers.skia) {
    providers.skia.load().then(skia => {
      if (skia?.CanvasKit && typeof OffscreenCanvas !== 'undefined' && !prewarmedGpuEngine && runtime === null && !busy) {
        setTimeout(() => {
          if (prewarmedGpuEngine || runtime !== null || busy) return;
          try {
            const engine = createWebGLRasterEngine(skia.CanvasKit, { resourceCacheLimitBytes: 16 * 1024 * 1024 });
            engine.prewarm?.(skia.typeface);
            prewarmedGpuEngine = { ck: skia.CanvasKit, engine };
            if (!prewarmedGpuLayerEngine && freeWebGLContexts() >= 3) {
              setTimeout(() => {
                if (prewarmedGpuLayerEngine || runtime !== null || busy) return;
                try {
                  const layerEngine = createWebGLRasterEngine(skia.CanvasKit, { resourceCacheLimitBytes: 8 * 1024 * 1024 });
                  layerEngine.prewarm?.(skia.typeface, { layer: true });
                  prewarmedGpuLayerEngine = { ck: skia.CanvasKit, engine: layerEngine };
                } catch {}
              }, 80);
            }
          } catch {}
        }, 150);
      }
      if (runtime === null && !busy) {
        // Warm ICU break, SQLite, and zlib Wasm after critical Skia/framework assets finish so cold loads don't contend on HTTP/1.1 sockets or CPU cores.
        const icuJob = providers.icuBreak?.load?.()?.catch?.(() => {});
        providers.sqlite?.load?.()?.catch?.(() => {});
        providers.zlib?.load?.()?.catch?.(() => {});
        Promise.allSettled([skiaPrefetched?.textReady, icuJob]).then(() => {
          if (runtime === null && !busy) { try { skia.prewarmText?.(); } catch {} }
        });
      }
    }, () => {});
  }
  providers.nativeLibsReady.then(({ nativeLibraries, javacrypto }) => {
    if (!javacrypto) return;
    return javacrypto.prefetch(nativeLibraries).then(() => {
      if (prewarmedNativeProcess || runtime !== null || busy) return;
      setTimeout(() => {
        if (prewarmedNativeProcess || runtime !== null || busy) return;
        try { prewarmedNativeProcess = JniBridge.prewarmProcess(javacrypto.compose(nativeLibraries), ['libjavacrypto.so']); } catch {}
      }, 120);
    });
  }).catch(() => {});
  (coreAttachPromise ??= import('../vmcore/js/attach.js?v=c69b9d5d6e0e')).then(core => {
    if (self.__apkBootstrapCoreWasm) { core.primeCoreBytes?.(self.__apkBootstrapCoreWasm); self.__apkBootstrapCoreWasm = null; }
    if (self.__apkBootstrapCoreCompiled) { core.primeCoreCompiled?.(self.__apkBootstrapCoreCompiled, self.__apkBootstrapCoreVariant ?? null); self.__apkBootstrapCoreCompiled = null; }
    return core.prepareCore?.();
  }).then(ok => {
    if (!ok || prewarmedCoreMemory || runtime !== null || busy) return;
    setTimeout(() => {
      if (prewarmedCoreMemory || runtime !== null || busy) return;
      try { prewarmedCoreMemory = allocateCoreMemory(coreLayout(CORE_MEMORY_DEFAULT).pages, false); } catch {}
    }, 140);
  }).catch(() => {});   // the core's modules, and core.wasm fetched and compiled
  sharedAppDataBackend()?.warm?.();   // the app-data database opened (attachAppData reads it before the launch)
  warmLoadCode();
  return providers;
}
const appDataBackends = new Map();   // keyed by IndexedDB database name (default or per-device storageDb)
let activeStorageDb = 'apkweb-app-data';
const sharedAppDataBackend = (name = activeStorageDb) => {
  const key = typeof name === 'string' && name ? name : 'apkweb-app-data';
  if (!appDataBackends.has(key)) appDataBackends.set(key, defaultBackend(key));
  return appDataBackends.get(key);
};
// First-time work of the load path done while the Worker waits for an APK: the first AndroidPlatform constructed in a Worker cost ~25 ms (its ~130 host factories run, and are
// compiled, for the first time); later ones ~4 ms. A throwaway platform with no APK, before any APK arrives; it starts no timer and registers nothing (tests/load-warmup.test.mjs). And crc32 brought to optimized code.
let loadCodeWarmed = false;
function warmLoadCode() {
  if (loadCodeWarmed) return; loadCodeWarmed = true;
  setTimeout(() => {
    if (runtime || busy) return;
    try { const p = new AndroidPlatform({}); p._materializeAllLazy(); } catch { /* a warm-up only */ }
    try { new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format(0); } catch { /* a warm-up only */ }
  }, 150);
  setTimeout(() => { if (!runtime && !busy) { loadDiagnostics().catch(() => {}); } }, 350);
  setTimeout(() => { if (!runtime && !busy) { getHostCodecs(); } }, 1500);
  for (const at of [250, 450, 650]) setTimeout(() => { if (!runtime && !busy) warmCrc32(); }, at);   // the manifest, resources.arsc and stored entries are checked here (src/zip-inflate-worker.js warms the helpers the same way)
}

// Every page request is one task of the log (src/worker-task-log.js), including the ones answered before the busy check (screen-state, status, plugin queries queued, ...)
self.onmessage = async event => {
  const data = event.data, kind = data && Number.isSafeInteger(data.requestId) ? 'request:' + data.type : data?.type ? 'message:' + data.type : null;   // every message is a busy period of the Worker, so the time between tasks is idle
  if (kind) taskLog.begin(kind, runtime);
  try { await handleMessage(event); } finally { if (kind && taskLog.open?.kind === kind) taskLog.end(runtime); }
};
async function handleMessage({ data }) {
  if (data?.type === 'input-signal' && typeof SharedArrayBuffer === 'function' && data.buffer instanceof SharedArrayBuffer) { inputSignal = new Int32Array(data.buffer); return; }
  if (data?.type === 'frame-ack') { frameAcked(data.seq, data.vsync); return; }
  if (data?.type === 'api-gaps-request') { startApiGapScan(); return; }   // the page shows an error and wants the static API estimate for its diagnostics
  if (data?.type === 'camera') { cameraMessage(data.message); return; }   // the page's camera source (src/camera-lab.js): frames and the camera screen's answers only queue VM tasks
  if (data?.type === 'prewarm') { try { warmAssets(); } catch { /* left to load */ } return; }   // the page opened: fetch and compile the lab's assets while the user picks an APK
  if (data?.type === 'memory-trim') { memoryTrim({ aggressive: data.aggressive === true }); return; }
  if (data?.type === 'net-route-decision') {   // a plugin's answer for a request its route holds (src/network-routes.js; no reply: the outcome goes back as a 'net-route' message)
    try { runtime?.network?.routeDecision(Number(data.rid), data.decision ?? {}); } catch (error) { runtime?.record?.(`NET plugin route decision failed: ${error?.message ?? error}`); }
    if (runtime && !busy) scheduleEvents();
    return;
  }
  if (!data || !Number.isSafeInteger(data.requestId)) return;
  const { requestId, type } = data;
  const send = (message) => { logcat.flush(); netlog.flush(); self.postMessage({ requestId, ...message }, rasterSender.takeTransfers()); };   // log lines first, so the page has them when the reply arrives; raw pixel rasters first seen by the page travel as transferred buffers
  if (type === 'webview-event') { try { runtime?.platform?.webViewBackend?.handleEvent(runtime, data); } finally { scheduleEvents(); } return; }   // an iframe finished or failed: only queues VM tasks
  if (type === 'app-data-flush') { runtime?.fileMappings?.flushAll(); appData?.syncPoint('page-hide'); for (const persistence of deviceData) persistence.syncPoint('page-hide'); return; }   // shared native file mappings reach their files before the data is stored   // the page is being hidden/closed: store now, even while the VM is busy (no reply)
  if (type === 'screen-state') {   // read-only picture of the screen for "Copy screen state"; answered even while the VM is between operations, always with whatever could be read
    try {
      if (!runtime) { send({ type: 'result', screenState: { text: 'Screen state\nNo APK loaded.', blank: false, reasons: [] } }); return; }
      const { buildScreenState } = await loadDiagnostics();
      const notes = [];
      const semantics = runtime.runDiagnostic(() => composeSemantics?.snapshot?.() ?? null, null, error => notes.push(`Compose semantics unavailable: ${String(error?.message ?? error).slice(0, 200)}`));
      const state = runtime.runDiagnostic(() => buildScreenState(runtime, { semantics, heartbeat: runtime.monitor.snapshot(performance.now(), 'screen-state') }), null, error => notes.push(`part of the state unavailable: ${String(error?.message ?? error).slice(0, 200)}`));
      const result = state ?? { text: 'Screen state\nCould not build the screen state.', blank: false, reasons: [] };
      if (notes.length) result.text += '\nReport warnings: ' + notes.join('; ');
      send({ type: 'result', screenState: result });
    } catch (error) { send({ type: 'result', screenState: { text: `Screen state\nCould not build the screen state: ${String(error?.message ?? error).slice(0, 300)}`, blank: false, reasons: [] } }); }
    return;
  }
  if (type === 'logcat-stream') {   // the page's Logcat panel opened (the ring's recent lines are posted first, then the rows stream) or closed (only a counter): src/logcat.js setStreaming
    try { logcat.setStreaming(data.open === true); send({ type: 'result', streaming: logcat.streaming, total: logcat.snapshot().total }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'compose-recompositions') {   // the Layout panel's "Count recompositions" and "Reset recomposition counts", between two VM events
    try {
      const mod = await loadComposeRecompositions();
      if (data.on !== undefined) { recompositionsWanted = data.on === true; applyRecompositionCounting(); }
      if (data.reset === true && runtime) mod.resetRecompositionCounts(runtime);
      send({ type: 'result', loaded: !!runtime, recompositions: runtime ? mod.recompositionStatus(runtime) : null });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'compose-inspect') {   // the page's "Compose" panel asked for one inspection of the screen (src/compose-inspector.js): read-only, between two VM events, never paced or repeated
    try {
      if (!runtime) { send({ type: 'result', loaded: false, inspection: null }); return; }
      if (busy) { send({ type: 'error', error: { name: 'ProtocolError', message: 'The VM is processing an operation; try Capture again.' } }); return; }
      const { inspectCompose } = await loadComposeInspector();
      if (recompositionsWanted) applyRecompositionCounting();
      const notes = [], startedAt = performance.now();
      const inspection = runtime.runDiagnostic(() => inspectCompose(runtime, { maxNodes: Math.min(4000, Math.max(1, Number(data.maxNodes) || 2000)) }), null, error => notes.push(`Compose inspection unavailable: ${String(error?.message ?? error).slice(0, 240)}`));
      const result = inspection ?? { schemaVersion: 1, owners: [], totalNodes: 0, truncated: false, notes: [] };
      result.notes = [...(result.notes ?? []), ...notes]; result.ms = Math.round(performance.now() - startedAt); result.activityName = runtime.activityType ? runtime.activityType.slice(1, -1).replaceAll('/', '.') : null; result.uptimeMs = Math.round(runtime.clock?.now?.() ?? 0);
      send({ type: 'result', loaded: true, inspection: result });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'plugin-power') { if (data.level !== undefined) setPluginPower(data.level); send({ type: 'result', level: pluginLevel, stats: { ...pluginStats, queued: pluginJobs.length } }); return; }   // "Plugin power" (Controls): the level applies at once; the reply carries the serving stats
  if (type === 'plugin-query') { queuePluginQuery(requestId, data); return; }   // a page plugin's read-only query (src/plugin-queries.js): low priority, served between VM events within a time budget
  if (type === 'renderer') {   // "Rendering" (Controls) / player `renderer`: applied between two VM events; the next snapshot replays the screen with the new backend
    try {
      const status = selectRenderer(data.renderer); send({ type: 'result', renderer: status, loaded: !!runtime });
      if (runtime?.activity && !headlessRender) { if (busy) snapshotOwed = true; else { busy = true; try { postRuntimeEvent(); } catch { snapshotOwed = true; } finally { busy = false; scheduleEvents(); } } }
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'set-headless') {   // "Headless rendering (on demand)": skips raster replay, transport and DOM painting until Photo / Record / screenshot / screencap
    try {
      headlessRender = data.enabled === true;
      readyTracker.quietMs = effectiveQuietMs();
      if (runtime) {
        runtime.headlessRender = headlessRender;
        runtime.record(`RENDER headless ${headlessRender ? 'on (on-demand)' : 'off (continuous)'}`);
      }
      send({ type: 'result', headlessRender, loaded: !!runtime });
      if (!headlessRender && runtime?.activity) { if (busy) snapshotOwed = true; else { busy = true; try { postRuntimeEvent(); } catch { snapshotOwed = true; } finally { busy = false; scheduleEvents(); } } }
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'frame-timing') {   // "Show frame rate" on or off: from the next snapshot on each one carries what the Worker measured for its frame (src/frame-meter.js); nothing is measured while off
    frameProbe.setEnabled(data.on === true);
    send({ type: 'result', frameTiming: frameProbe.enabled, loaded: !!runtime });
    return;
  }
  if (type === 'layout-bounds') {   // "Show layout bounds" on or off: the next snapshots carry (or stop carrying) Compose's rectangles; a fresh snapshot is posted at once
    if (data.on === true && !composeLayoutBoundsModule) await loadComposeLayoutBounds();
    layoutExport = data.on === true; layoutExportKey = null; lastLayoutExport = null;
    send({ type: 'result', layoutBounds: layoutExport, loaded: !!runtime });
    if (runtime?.activity) { if (busy) snapshotOwed = true; else { busy = true; try { postRuntimeEvent(); } catch { snapshotOwed = true; } finally { busy = false; scheduleEvents(); } } }
    return;
  }
  if (type === 'raster-settings') {   // "Resolution in motion" / "New screen in low resolution" (Controls): the next snapshot uses them
    try { send({ type: 'result', raster: motionRaster.configure({ scale: Number(data.scale), navigation: data.navigation !== false, ...(SETTLED_SCALE_STEPS.includes(Number(data.settled)) ? { settled: Number(data.settled) } : {}) }) }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'time-limits') {   // "Maximum time per event": applied between two events, takes effect at the next budget check
    try { send({ type: 'result', limits: runtime ? applyTimeLimits(runtime, data.seconds) : timeLimitsFor(data.seconds), loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'ignored-activities') {   // debugging tool (src/ignored-activities.js): the Activities whose starts are dropped; takes effect on the next start
    try { const mod = runtime ? await loadIgnoredActivities() : null; send({ type: 'result', statuses: runtime ? mod.applyIgnoredActivities(runtime, data.entries) : [], loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'net-routes') {   // plugin network routes (lab.route, src/network-routes.js): replaces the list; requests held by a route that is gone go on unchanged
    try {
      if (!runtime) { send({ type: 'result', statuses: [], loaded: false }); return; }
      const { applyNetworkRoutes, describeNetworkRoutes } = await loadNetworkRoutes();
      runtime.platform.onNetRoute = message => self.postMessage({ type: 'net-route', ...message });
      const statuses = applyNetworkRoutes(runtime, data.routes), active = statuses.filter(status => status.state === 'active').length;
      if (active !== (runtime.netRoutesNoted ?? 0)) { runtime.netRoutesNoted = active; runtime.record?.(`NET plugin network routes: ${active} active${active ? ` (${describeNetworkRoutes(runtime).filter(r => r.active).map(r => r.label).join('; ').slice(0, 400)})` : ''}`); }
      send({ type: 'result', statuses, loaded: true });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    if (!busy) scheduleEvents();
    return;
  }
  if (type === 'endpoint-mocks') {   // debugging tool (src/endpoint-mocks.js): the mocked endpoints; takes effect on the next request
    try { const mod = runtime ? await loadEndpointMocks() : null; send({ type: 'result', statuses: runtime ? mod.applyEndpointMocks(runtime, data.mocks) : [], loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'har-replay') {   // offline HAR 1.2 replay (src/har-replay.js): takes effect on the next request
    try { const mod = runtime ? await loadHarReplay() : null; send({ type: 'result', status: runtime ? mod.applyHarReplay(runtime, data.config) : { active: false, name: '', count: 0, hits: 0, unmatched: 0, unmatchedEntries: [] }, loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'config-import-note') {   // an import of the Controls' configuration that carried plugins: kept for the trace and the Resumo (src/config-import-note.js)
    try { send({ type: 'result', count: runtime ? noteConfigImport(runtime, data.note) : 0, loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'blocked-calls') {   // debugging tool (src/blocked-calls.js): the calls the user stopped; takes effect on the next request
    try { const mod = runtime ? await loadBlockedCalls() : null; send({ type: 'result', statuses: runtime ? mod.applyBlockedCalls(runtime, data.rules) : [], loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'method-hooks') {   // a plugin's method change (lab.hook, src/method-hooks.js): add / remove / remove-owner / list, applied between two VM events; every reply carries the whole list
    try {
      if (data.power !== undefined) setPluginPower(data.power);
      if (!runtime) { send({ type: 'result', loaded: false, hooks: [] }); return; }
      const { installMethodHook, removeMethodHook, removeMethodHooksOf, listMethodHooks, setHookCallBudget } = await loadMethodHooks();
      runtime.methodHookNotify = scheduleHookCalls;
      let result = {};
      if (data.op === 'add') { result = { hook: installMethodHook(runtime, data.spec ?? {}, data.owner ?? {}, { packageName: inventory?.packageName ?? null, id: data.id ?? null }) }; setHookCallBudget(runtime, pluginParams.callsPerSecond); }
      else if (data.op === 'remove') result = { removed: removeMethodHook(runtime, String(data.id ?? ''), { owner: data.owner ?? null }) };
      else if (data.op === 'remove-owner') result = { removed: removeMethodHooksOf(runtime, String(data.owner ?? '')) };
      else if (data.op !== 'list') throw Object.assign(new Error(`Unknown method-hooks operation: ${String(data.op).slice(0, 40)}`), { code: 'bad-args' });
      send({ type: 'result', loaded: true, ...result, hooks: listMethodHooks(runtime) });
    } catch (error) { send({ type: 'error', error: { name: error?.name ?? 'Error', message: String(error?.message ?? error), code: error?.code ?? 'failed', ...(Array.isArray(error?.errors) ? { errors: error.errors.slice(0, 50) } : {}) } }); }
    return;
  }
  if (type === 'code-service') {   // the Code browser (src/code-service.js): reads of the loaded APK's code and files, served between two VM events, each search step within its time budget; file edits
    try {
      if (!runtime) { send({ type: 'result', loaded: false, value: null }); return; }
      const { runCodeService } = codeServiceModule ?? await loadCodeService();
      if (!runtime) { send({ type: 'result', loaded: false, value: null }); return; }
      if (!runtime.codeEntrySizes && archive?.entries) runtime.codeEntrySizes = new Map([...archive.entries].map(([name, entry]) => [name, entry.size]));
      if (archive?.entries) codeServiceModule?.setCodeArchive?.(runtime, archive);
      send({ type: 'result', loaded: true, value: await runCodeService(runtime, data.op, data.args) });   // 'decompile' awaits the decompiler's import the first time
    } catch (error) { send({ type: 'error', error: { name: error?.name ?? 'Error', message: String(error?.message ?? error), code: error?.code ?? 'failed' } }); }
    return;
  }
  if (type === 'method-overrides') {   // debugging tool (src/method-overrides.js): the set of overridden return values, applied between two VM events; takes effect on the next call
    try { const mod = runtime ? await loadMethodOverrides() : null; send({ type: 'result', statuses: runtime ? mod.applyMethodOverrides(runtime, data.overrides) : [], loaded: !!runtime }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'microg-mocks') {   // the "com microG" entry points (src/microg-entry-points.js): a constant-value mock per entry point from the page; the list (with live hits) comes back
    try { const mod = runtime ? await loadMicrogDevice() : null; send({ type: 'result', entryPoints: runtime ? mod.applyMicrogMocks(runtime, data.mocks ?? []) : [], loaded: !!(runtime?.platform?.microg) }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'microg-services') {   // "microG services" (src/microg-services.js): the user's switches; a running microG gets them between two VM events (platform.queueTask), as its own settings screen would set them
    try { const mod = runtime?.platform?.microg ? await loadMicrogDevice() : null; send({ type: 'result', services: runtime?.platform?.microg ? mod.applyMicrogServices(runtime, data.services) : null }); } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'ads-config') {   // "Google Ads" (src/google-ads-host.js): applies engine config live without reloading the APK
    try {
      const mod = runtime ? await loadGoogleAds() : null;
      send({ type: 'result', adsState: runtime ? mod.applyAdsConfig(runtime, data.config) : null });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'ads-action') {   // "Google Ads" manual trigger (click, impression, paid event, grant reward, dismiss, app-event)
    try {
      if (!runtime) { send({ type: 'result', ok: false, reason: 'No APK is loaded.' }); return; }
      const mod = await loadGoogleAds();
      if (busy) {
        runtime.platform.queueTask(() => { mod.triggerAdsAction(runtime, data.action ?? {}); }, 0);
        scheduleEvents();
        send({ type: 'result', ok: true, queued: true, state: mod.describeAdsState(runtime) });
        return;
      }
      busy = true;
      let outcome;
      try {
        runtime.steps = 0;
        outcome = monitored('ads-action', () => {
          const res = mod.triggerAdsAction(runtime, data.action ?? {});
          if (res.ok) drainReadyEvents();
          return res;
        });
        logcat.flush();
        if (outcome.ok) {
          outcome.state = mod.describeAdsState(runtime);
          postRuntimeEvent();
        }
      } finally { busy = false; scheduleEvents(); }
      send({ type: 'result', ...outcome });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'microg-add-account') {   // "Add Google account (microG)" (Device panel): Settings > Accounts > Add for a Google account, done by the device (src/account-sessions.js); microG's login screen opens on the device and the answer comes later as a 'microg-account' message
    try {
      const microg = runtime?.platform?.microg;
      if (!microg) { send({ type: 'result', started: false, reason: 'microg-off' }); return; }
      if (microg.services?.checkin !== true && microg.settings?.checkin_enable_service !== true) { send({ type: 'result', started: false, reason: 'checkin-off' }); return; }
      runtime.platform.queueTask(() => {
        runtime.record('DEVICE microG Add Google account (Device panel): Settings > Accounts > Add account for com.google; the user types their own credentials in Google\'s page, which reaches Google through the relay');
        const started = runtime.platform.addAccountFromSettings(runtime, 'com.google', outcome => self.postMessage({ type: 'microg-account', outcome }));
        if (!started) self.postMessage({ type: 'microg-account', outcome: { ok: false, error: 'no package of the device authenticates Google accounts' } });
      }, 0);
      send({ type: 'result', started: true }); scheduleEvents();
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'incoming-sms') {   // the "Incoming SMS" control (Controls › App): the device's radio receives an SMS (src/telephony-sms.js); delivered by the pump, never inside this message
    try {
      if (!runtime) { send({ type: 'result', loaded: false }); return; }
      const { encodeAddress } = await loadTelephonySms();
      const message = { from: String(data.from ?? ''), body: String(data.body ?? '') };
      encodeAddress(message.from); if (!message.body) throw new APKError('Incoming SMS: the message text is empty', { kind: 'sms-body' });   // a bad sender or an empty text is refused here, before anything is queued
      runtime.platform.queueTask(() => runtime.platform.telephony.receiveSms(runtime, message), 0);
      send({ type: 'result', loaded: true }); scheduleEvents();
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'permissions-config') {   // the "Permissions" section: the permission states and the simulated location (src/runtime-permissions.js, src/permission-host.js); takes effect on the next permission check
    try {
      const host = runtime?.platform?.runtimePermissions;
      if (host) { if (data.dialogs !== undefined) runtime.platform.permissionDialogs = data.dialogs === true; if (data.config) host.setConfig(data.config); if ('location' in data) host.setLocation(runtime, data.location); }
      send({ type: 'result', loaded: !!host, pending: host?.pendingIds() ?? [] }); scheduleEvents();
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'shared-files') {   // "Device files": the files of the virtual device's shared storage (src/shared-storage-host.js); the page keeps the originals, the VM gets copies
    try {
      const host = runtime?.platform?.sharedStorage;
      if (host && data.dialogs !== undefined) runtime.platform.systemPickerDialogs = data.dialogs === true;
      send({ type: 'result', loaded: !!host, files: host ? (data.files || data.remove || data.replace ? host.setFiles(runtime, data) : host.list()) : [], pending: host?.pendingIds() ?? [] }); scheduleEvents();
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'system-picker-response') {   // the page's answer to a `system-picker-request`: the chosen file ids (null = dismissed); delivers onActivityResult through the pump
    try { runtime?.platform?.sharedStorage?.respondPicker(runtime, data.id, data.selected ?? null); } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); }
    scheduleEvents(); return;
  }
  if (type === 'permission-response') {   // the page's answer to a `permission-request`: the new state after the dialog (null = dismissed); delivers onRequestPermissionsResult later through the pump
    try { runtime?.platform?.runtimePermissions?.respond(runtime, data.id, data.config ?? null); } catch (error) { self.postMessage({ type: 'runtime-error', error: errorData(error) }); }
    scheduleEvents(); return;
  }
  if (type === 'method-search') {   // methods of the loaded APK's DEX files matching a query, or the return types of a Java-form name
    try {
      if (!runtime) { send({ type: 'result', methods: [], returnTypes: [], loaded: false }); return; }
      const { searchMethods, returnTypesOf } = await loadMethodOverrides();
      send({ type: 'result', loaded: true, methods: data.query ? searchMethods(runtime, data.query, 40) : [], returnTypes: data.owner ? returnTypesOf(runtime, data.owner, data.name, data.parameters ?? []) : [] });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'debug-static') {   // measurement aid (scripts/validation/bench-worker.mjs): runs one static method of the loaded APK and reports wall time, instructions and the host's clock cost
    if (!runtime) { send({ type: 'error', error: { name: 'ProtocolError', message: 'No APK loaded.' } }); return; }
    try {
      const { owner, name, argument } = data, signature = '(Ljava/lang/String;)Ljava/lang/String;', counted = () => runtime.executionByOrigin.apk.instructions + runtime.executionByOrigin.framework.instructions;
      const before = counted(), start = performance.now();
      const value = runtime.dispatch({ owner, name, parameters: ['Ljava/lang/String;'], result: 'Ljava/lang/String;', signature }, runtime.argumentWords(['Ljava/lang/String;'], [runtime.javaString(argument)]), 'static');
      send({ type: 'result', ms: performance.now() - start, instructions: counted() - before, value: runtime.stringCharacters(value) });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (type === 'debug-exec') {   // measurement aid (scripts/validation/bench-launch.mjs): the time breakdown of the last operation and the execution counters
    const biggest = runtime?.monitor?.biggestBreakdown ?? null;
    send({ type: 'result', loadTiming: lastLoadTiming, loadImage: runtime?.loadImage ?? null, spans: operationSpans, breakdown: biggest, text: biggest ? TimeBreakdown.text(biggest) : null, execution: runtime?.executionByOrigin ?? null, callStats: runtime?.callStats ?? null, jitCompiled: runtime?.jitCompiled ?? null });
    return;
  }
  if (type === 'debug-input-first') {   // measurement switch (scripts/validation/first-tap.mjs --input-first): see inputFirst
    if (typeof data.on === 'boolean') inputFirst = data.on; if (Number.isFinite(data.pumpYieldMs) && data.pumpYieldMs >= 0) pumpYieldMs = data.pumpYieldMs; send({ type: 'result', inputFirst, pumpYieldMs }); return;
  }
  if (type === 'debug-scheduling') {   // measurement switches (scripts/validation/background-calls.mjs --set / --ab): the Worker's and the event pump's scheduling options, set and read back
    if (typeof data.inputFirst === 'boolean') inputFirst = data.inputFirst; if (Number.isFinite(data.pumpYieldMs) && data.pumpYieldMs >= 0) pumpYieldMs = data.pumpYieldMs;
    if (Number.isFinite(data.ioYieldMs) && data.ioYieldMs >= 0) ioYieldMs = data.ioYieldMs; if (typeof data.quietPumpYield === 'boolean') quietPumpYield = data.quietPumpYield; if (typeof data.ioRearm === 'boolean') ioRearm = data.ioRearm; if (typeof data.rearmNow === 'boolean') rearmNow = data.rearmNow; if (typeof data.pumpYieldMain === 'boolean') pumpYieldMain = data.pumpYieldMain; if (typeof data.inputFrame === 'boolean') inputFrame = data.inputFrame; if (Number.isFinite(data.inputDrainMs) && data.inputDrainMs >= 0) inputDrainMs = data.inputDrainMs;
    if (runtime?.platform) { if (typeof data.floorWhole === 'boolean') runtime.platform.floorWhole = data.floorWhole; if (Number.isFinite(data.floorShare) && data.floorShare >= 0 && data.floorShare <= 0.9 && runtime.platform.backgroundFloor) runtime.platform.backgroundFloor.share = data.floorShare; }   // the background floor of the loaded app (src/background-floor.js; these two do not outlive it)
    if (Number.isFinite(data.ioBoostMs) && data.ioBoostMs >= 0) { defaultIoBoostMs = data.ioBoostMs; if (runtime?.scheduler) runtime.scheduler.ioBoostMs = data.ioBoostMs; }
    send({ type: 'result', floorWhole: runtime?.platform ? runtime.platform.floorWhole !== false : null, floorShare: runtime?.platform?.backgroundFloor?.share ?? null, inputFirst, inputFrame, inputDrainMs, pumpYieldMain, pumpYieldMs, quietPumpYield, ioYieldMs, ioRearm: ioRearm && postTask !== null, rearmNow: rearmNow && postTask !== null, ioBoostMs: runtime?.scheduler?.ioBoostMs ?? defaultIoBoostMs, ioYields: workerTiming.ioYields ?? 0, boosts: runtime?.scheduler?.stats?.boosts ?? 0 }); return;
  }
  if (type === 'debug-first-use') {   // measurement aid (scripts/validation/first-tap.mjs --record-profile): what the core's linker has laid out and linked so far
    const mod = runtime ? await loadPrepareAhead() : null;
    send({ type: 'result', profile: runtime ? mod.firstUseProfile(runtime) : null }); return;
  }
  if (type === 'debug-prepare-ahead') {   // measurement aid (scripts/validation/first-tap.mjs --prepare-profile): `profile` starts the preparation; without it, its progress
    if (data.profile) { await loadPrepareAhead(); startPrepareAhead(data.profile); }
    send({ type: 'result', stats: runtime?.prepareAhead?.stats ?? null }); return;
  }
  if (type === 'debug-time') { send({ type: 'result', at: performance.timeOrigin + performance.now(), ...timeReport(runtime?.tb) }); return; }   // measurement aid (scripts/validation/cpu-breakdown.mjs): the cumulative ms of every bucket (src/time-breakdown.js)
  if (type === 'debug-counters') {   // measurement aid (scripts/validation/profile-scroll.mjs --counters): cumulative counters of the core's boundary, and per call site key the calls the core
    // handed to the host (env.bridge: bridged and dispatched) with their inclusive ms since `start`; counting wraps the engine's `call` until the Worker ends (it is a measurement run)
    if (!runtime) { send({ type: 'error', error: { name: 'ProtocolError', message: 'No APK loaded.' } }); return; }
    const engine = runtime.wasm, state = engine ? (engine.debugCounting ??= { counts: new Map() }) : null;
    if (data.start && engine) {
      state.counts = new Map();
      // per key: calls, inclusive ms, and how many went through APKRuntime.dispatch (the site had no bridge remembered for this resolution epoch) instead of the bridge directly
      if (!state.wrapped) { state.wrapped = true; const call = engine.call; engine.call = function (site, args) { const at = performance.now(), dispatched = site.bridge === null || site.bridgeEpoch !== runtime.resolveEpoch; try { return call.call(this, site, args); } finally { let entry = state.counts.get(site.key); if (entry === undefined) state.counts.set(site.key, entry = { n: 0, ms: 0, dispatched: 0 }); entry.n++; entry.ms += performance.now() - at; if (dispatched) entry.dispatched++; } }; }
    }
    const rows = [...(state?.counts ?? new Map())].sort((a, b) => b[1].n - a[1].n);
    send({ type: 'result', core: runtime.wasm?.stats ? { ...runtime.wasm.stats } : null, hostCalls: rows.reduce((sum, [, v]) => sum + v.n, 0), hostMs: Math.round(rows.reduce((sum, [, v]) => sum + v.ms, 0)), byCount: rows.slice(0, data.top ?? 40).map(([key, v]) => [key, v.n, Math.round(v.ms * 10) / 10, v.dispatched]), byTime: [...rows].sort((a, b) => b[1].ms - a[1].ms).slice(0, data.top ?? 40).map(([key, v]) => [key, v.n, Math.round(v.ms * 10) / 10, v.dispatched]), dispatched: rows.reduce((sum, [, v]) => sum + v.dispatched, 0) });
    return;
  }
  if (type === 'debug-gc') {   // measurement aid (scripts/validation/bench-gc.mjs): keeps `live` small objects of mixed shapes reachable, then collects and reports the phase timings
    if (!runtime) { send({ type: 'error', error: { name: 'ProtocolError', message: 'No APK loaded.' } }); return; }
    try {
      const { live = 100000, garbage = 100000, big = false } = data;
      if (big && !runtime.platform.fakeResourceTable) {   // the pure data a large app keeps on the platform (see scripts/validation/bench-gc-node.mjs)
        const table = new Map(); for (let i = 0; i < 2_000_000; i++) table.set(`res/${i}`, { id: 0x7f000000 + i, type: 'string', value: 'v' + i, config: 'default', flags: i & 7 });
        const classes = new Map(); for (let i = 0; i < 200_000; i++) classes.set(`Lfake/C${i};`, { name: `C${i}`, access: 1, methods: [{ name: 'a', sig: '()V', flags: 1 }, { name: 'b', sig: '(I)I', flags: 2 }], fields: [{ name: 'f', type: 'I' }] });
        const index = []; for (let i = 0; i < 500_000; i++) index.push({ key: 'k' + i, offset: i, length: 4 });
        runtime.platform.fakeResourceTable = { entries: table, classes, index, strings: Array.from({ length: 300_000 }, (_, i) => 's' + i) };
      }
      const holder = runtime.makeObject('Ljava/util/ArrayList;'), list = runtime.object(holder); list.list = [];
      for (let i = 0; i < live; i++) { const k = i % 4; list.list.push(k === 0 ? runtime.makeObject('Ljava/lang/StringBuilder;') : k === 1 ? runtime.newArray('[B', 24) : k === 2 ? runtime.javaString('value-' + i) : runtime.makeObject('Ljava/util/ArrayList;')); }
      for (let i = 0; i < garbage; i++) runtime.makeObject('Ljava/lang/StringBuilder;');
      (runtime.debugKeep ??= []).push(holder);
      let rootProbe = null;
      if (data.probeRoots) {   // cold timing of every property read and key listing while walking the platform root once: finds a lazily computed accessor
        const seen = new WeakSet(), slow = [], walk = (value, path, depth) => {
          if (value === null || typeof value !== 'object' || seen.has(value) || depth > 12) return; seen.add(value);
          if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof WeakMap || value instanceof WeakSet || value instanceof Promise) return;
          if (value instanceof Map || value instanceof Set) { for (const item of value) { if (value instanceof Map) { walk(item[0], path + '<k>', depth + 1); walk(item[1], path + '<v>', depth + 1); } else walk(item, path + '<e>', depth + 1); } return; }
          const t0 = performance.now(); const keys = Object.keys(value); const dKeys = performance.now() - t0;
          if (dKeys > 5) slow.push({ path, op: 'keys', ms: Math.round(dKeys), count: keys.length, kind: value?.constructor?.name });
          if (Array.isArray(value)) { for (let i = 0; i < Math.min(value.length, 2000); i++) walk(value[i], path + '[]', depth + 1); return; }
          for (const key of keys) { const t1 = performance.now(); const item = value[key]; const d = performance.now() - t1; if (d > 5) slow.push({ path: path + '.' + key, op: 'get', ms: Math.round(d), kind: item?.constructor?.name }); walk(item, path + '.' + key, depth + 1); }
        };
        walk(runtime.platform, 'platform', 0); rootProbe = slow.slice(0, 12);
      }
      const before = performance.now(); collectGarbage(runtime, { reason: 'debug-gc' }); const ms = performance.now() - before;
      // Then the same amount of fresh garbage and a minor collection over it (heap-gc.js, "Young generation"): the live set is old now, so it marks only the roots and the young objects.
      let minor = null;
      if (data.minor !== false) { for (let i = 0; i < garbage; i++) runtime.makeObject('Ljava/lang/StringBuilder;'); const at = performance.now(); collectGarbage(runtime, { reason: 'debug-gc', generation: 'minor' }); minor = { ms: performance.now() - at, entry: runtime.gcMinorStats?.recent.at(-1) ?? null }; }
      send({ type: 'result', ms, minor, phases: runtime.gcPhases?.[0] ?? null, heapSize: runtime.heap.size, rootProbe, memory: self.performance?.memory ? { used: self.performance.memory.usedJSHeapSize, total: self.performance.memory.totalJSHeapSize, limit: self.performance.memory.jsHeapSizeLimit } : null, maxHeapObjects: runtime.maxHeapObjects });
    } catch (error) { send({ type: 'error', error: errorData(error) }); }
    return;
  }
  if (DEBUG_REQUESTS.has(type)) {
    if (type === 'debug-attach' && debuggerModules === null && runtime) { try { await loadDebugger(); } catch (error) { send({ type: 'error', error: { name: error?.name ?? 'Error', message: `The debugger could not be loaded: ${error?.message ?? error}`, code: 'failed' } }); return; } }
    handleDebugRequest(data, send); return;
  }   // the Java debugger (src/debugger.js): answered between VM events, also while it holds threads
  if (debugSession !== null && debugSession.rt === runtime && debugSession.held.size && PAUSE_REFUSED.has(type)) { send({ type: 'error', error: { name: 'DebuggerPaused', code: 'debugger-paused', message: 'The VM is paused in the debugger: resume it first (the app\'s threads are suspended).' } }); return; }
  if (busy) { send({ type: 'error', error: { name: 'ProtocolError', message: 'The VM is already processing another operation.' } }); return; }
  if (inputSignal && INPUT_SIGNAL_TYPES.has(type)) Atomics.store(inputSignal, 0, 0);
  busy = true; activeRequestId = requestId; let succeeded = false; cancelPump(); endIdle(); if (type === 'load' || type === 'launch') operationSpans[type] = { start: epochNow(), end: null }; taskLog.begin('request:' + type, runtime);
  try {
    if (type === 'load') {
      self.__apkLoadStarted = true;
      const loadTiming = createLoadTiming();   // where the time of this load went, by progress phase (the diagnostic summary and debug-exec report it)
      rasterSender.reset();
      runtime?.fileMappings?.flushAll();   // the VM stops: nothing else writes a mapping back
      if (appData) { await appData.close().catch(() => {}); } appData = null; appDataInfo = null; loadImage?.release(); loadImage = null;
      for (const persistence of deviceData) await persistence.close().catch(() => {}); deviceData = [];
      dropDebugSession();
      clearTimeout(tierTimer); tierTimer = null; tierLastCompileAt = 0; tierLastSampleAt = 0; tierPrevSteps = 0; tierPrevCalls = 0;
      if (runtime) { runtime.wasm?.dispose?.(); disposeRegex(runtime); disposeRenderNodes(runtime); disposeTextLayout(runtime); disposeColorFilters(runtime); runtime.platform?.disposeGles?.(); } runtime?.skiaHost?.dispose?.(); runtime?.gpuRaster?.dispose(); runtime = null; archive = null; inventory = null; rendererNote = null; reportedCensus = 0; composeSemantics = null; lastComposeSemantics = null; lastMetaAt = 0; lastExecSnapshot = null; lastHeavyHealth = null; lastMetaLists = null; lastAdsSeq = -1; semanticsPacer.stale = false; layoutExportKey = null; lastLayoutExport = null; headlessRender = false; resetHeadlessFastBudget(false); lastHeadlessEventAt = 0; lastHeadlessActivity = null;
      const rawApkBuffer = data.buffer instanceof ArrayBuffer ? data.buffer : (typeof Blob !== 'undefined' && data.file instanceof Blob ? await data.file.arrayBuffer() : null);
      if (!(rawApkBuffer instanceof ArrayBuffer)) throw new TypeError('The Worker needs to receive an APK ArrayBuffer or File.');
      data.buffer = rawApkBuffer;
      // data.companionPackages: APK ArrayBuffers installed as further packages of the virtual device (src/package-registry.js, docs/MULTI-PACKAGE.md); absent = the app alone.
      if (data.companionPackages !== undefined && (!Array.isArray(data.companionPackages) || data.companionPackages.some(bytes => !(bytes instanceof ArrayBuffer)))) throw new TypeError('companionPackages must be a list of APK ArrayBuffers.');
      // the lab's own assets: this Worker's providers, all started at once by warmAssets (already when the page opened, if it sent 'prewarm'), unless the caller sent its own bytes
      const shared = warmAssets({ framework: !data.frameworkDex, frameworkResources: !data.frameworkResources, resourceConfig: !data.resourceConfigBytes, layouts: !data.layoutProfileDex });
      const pool = sharedInflatePool();   // start helper Workers immediately before awaiting provenance
      assetProviders = null;   // taken by this load: another load in this Worker gets its own framework, framework resources and resource configuration (as before warming existed); Skia, ICU and the rest stay shared
      const frameworkProvider = data.frameworkDex ? new FrameworkProvider({ bytes: data.frameworkDex }) : shared.framework;
      const frameworkResourceProvider = data.frameworkResources ? new FrameworkResourceProvider({ data: data.frameworkResources }) : shared.frameworkResources;
      const resourceConfigProvider = data.resourceConfigBytes ? new ResourceConfigProvider({ bytes: data.resourceConfigBytes, metadata: data.resourceConfigMetadata }) : shared.resourceConfig;
      const skiaProvider = shared.skia, layouts = data.layoutProfileDex ? new FrameworkProvider({ bytes: data.layoutProfileDex, filename: 'framework-aosp/profiles/layouts/framework.dex', metadata: data.layoutProfileMetadata }) : shared.layouts, configuration = shared.configuration, speech = shared.speech, telephony = shared.telephony, services = shared.services, accounts = shared.accounts, apacheHttp = shared['apache-http'], media = shared.media, concurrent = shared.concurrent, invoke = shared.invoke, net = shared.net, apacheBoot = shared['apache-boot'], color = shared.color;
      const frameworkProfileProviders = { ...(layouts ? { layouts } : {}), ...(configuration ? { configuration } : {}), ...(speech ? { speech } : {}), ...(telephony ? { telephony } : {}), ...(services ? { services } : {}), ...(apacheHttp ? { 'apache-http': apacheHttp } : {}), ...(media ? { media } : {}), ...(concurrent ? { concurrent } : {}), ...(invoke ? { invoke } : {}), ...(net ? { net } : {}), ...(apacheBoot ? { 'apache-boot': apacheBoot } : {}), ...(color ? { color } : {}), ...(accounts ? { accounts } : {}) };
      const icuBreakProvider = shared.icuBreak, sqliteProvider = shared.sqlite, tzdataProvider = shared.tzdata, zlibProvider = shared.zlib, systemProgramsProvider = shared.systemPrograms, icuConverterProvider = shared.icuConverter;
      // The browser product lays every APK's Views out in the VM (original AOSP LinearLayout/FrameLayout/ScrollView + Skia text), never with page CSS.
      // Lab-built wasm32 native libraries (libreactnative, Hermes, ...): resolved in parallel inside loadAPK once DEX parsing & resource prep complete (avoiding blocking ZIP/DEX prefetch on provenance fetches)
      // data.microg: the "com microG" device option (src/microg-device.js); its packages are fetched now, only when it is on, and their SHA-256 checked against provenance.json.
      const microg = data.microg === true ? { ...(await microgCompanions()), services: data.microgServices ?? null } : null;
      const webViewBackendReady = data.webview !== false ? loadWebViewBackend().catch(() => null) : null;
      const imageBackendOpt = data.loadImage === true ? { loadImage: { backend: await sharedImageBackend(), revision: LAB_REVISION } } : {};
      const wantGpu = sanitizeRenderer(data.renderer) === 'gpu';
      if (!wantGpu && prewarmedGpuEngine) { try { prewarmedGpuEngine.engine.dispose(); } catch {} prewarmedGpuEngine = null; }
      if (!wantGpu && prewarmedGpuLayerEngine) { try { prewarmedGpuLayerEngine.engine.dispose(); } catch {} prewarmedGpuLayerEngine = null; }
      if (wantGpu && skiaProvider && !prewarmedGpuEngine) {
        // Overlap WebGL/GrDirectContext creation (without heavy shader prewarm, which belongs in idle prewarm) with DEX inflation on helper Workers.
        skiaProvider.load().then(skia => {
          if (skia?.CanvasKit && !prewarmedGpuEngine && runtime === null) {
            try {
              const engine = createWebGLRasterEngine(skia.CanvasKit, { resourceCacheLimitBytes: 16 * 1024 * 1024 });
              prewarmedGpuEngine = { ck: skia.CanvasKit, engine };
            } catch {}
          }
        }, () => {});
      }
      const prewarmedNative = prewarmedNativeProcess; prewarmedNativeProcess = null;
      activeStorageDb = typeof data.storageDb === 'string' && data.storageDb ? data.storageDb : 'apkweb-app-data';
      const storageBackend = sharedAppDataBackend(activeStorageDb);
      const coreMemoryOpt = checkCoreMemory(data.coreMemory).error ? null : sanitizeCoreMemory(data.coreMemory);
      let prefetchedAppData = null;
      let loadCoreMemory = prewarmedCoreMemory; prewarmedCoreMemory = null;
      const result = await loadAPK(data.buffer, { arm64Native: data.arm64Native === true, customIdentity: data.customIdentity && typeof data.customIdentity === 'object' ? data.customIdentity : null, arm64Translate: data.arm64Translate !== false, nativeVersionMismatch: data.nativeVersionMismatch === true, companionPackages: data.companionPackages ?? [], ...(microg ? { microg } : {}), inflatePool: pool, maxEventWallMs: timeLimitsFor(data.eventSeconds).eventWallMs ?? EVENT_WALL_LIMIT_MS, maxHeapObjects: heapLimitFor(data), nativeLibsReady: shared.nativeLibsReady, prewarmedNativeProcess: prewarmedNative, onManifest: (manifest, getCerts) => {
        if (storageBackend && manifest?.packageName && data.clearData !== true) {
          prefetchedAppData = prefetchAppData(storageBackend, manifest.packageName, getCerts(), { keep: data.keepData !== false, clear: false }).catch(() => null);
        }
        if (data.engine === 'wasm' && data.realThreads !== true && !loadCoreMemory) {
          setTimeout(() => {
            if (!loadCoreMemory && runtime === null && activeRequestId === requestId) {
              try { loadCoreMemory = allocateCoreMemory(coreLayout(coreMemoryOpt ?? CORE_MEMORY_DEFAULT).pages, false); } catch {}
            }
          }, 0);
        }
      }, device: resolveDevice(data.device || {}), engine: data.engine === 'wasm' ? 'wasm' : 'js', tolerateMissing: ['void', 'primitives', 'all'].includes(data.tolerateMissing) ? data.tolerateMissing : 'off', strictCrash: data.strictCrash === true, enableLayoutProfile: layouts ? true : undefined, forceSkia: skiaProvider ? true : undefined, frameworkProfileProviders, frameworkProvider, frameworkResourceProvider, resourceConfigProvider, skiaProvider, icuBreakProvider, sqliteProvider, sqlcipherProvider: lazySqlcipherProvider, tzdataProvider, zlibProvider, systemProgramsProvider, icuConverterProvider, ...imageBackendOpt, onProgress: (progress) => { loadTiming.mark(progress?.phase); self.postMessage({ type: 'progress', requestId: activeRequestId, progress }); } });
      runtime = result.runtime; archive = result.archive; loadImage = result.loadImage ?? null; if (!loadImage) runtime.loadImage = { state: 'off', reason: 'the Load image setting is off' };
      skiaProvider?.clearCodecPrefetch?.();
      prepareFromLastRun = data.prepareFromLastRun !== false;
      runtime.platform.hostEventLoop = true;   // this Worker turns its event loop between pumps: work that settles a Promise can wake the VM (src/apk-checksums-host.js)
      { const of25 = data.schedulingOf25 === true, values = of25 ? SCHEDULING_OF_25 : SCHEDULING_DEFAULTS; pumpYieldMs = values.pumpYieldMs; quietPumpYield = values.quietPumpYield; rearmNow = values.rearmNow; inputFrame = values.inputFrame;
        runtime.platform.floorWhole = !of25; runtime.atomicNatives = !of25;
        if (of25) runtime.record('SCHEDULING of 25/11 (device setting): no pump yield, no posted re-arm, no frame-paced input reply, the background floor in four slices, atomics answered by JavaScript'); }
      runtime.platform.hardwareWindow = data.hardwareWindow !== false; if (!runtime.platform.hardwareWindow) runtime.record('WINDOW hardware acceleration off (device setting): Views draw through the software Canvas');
      runtime.platform.glesPath = data.glesCpu === true ? 'cpu' : 'auto';   // "OpenGL ES on the CPU": src/gles-native.js picks WebGL2 when the Worker has it unless this asks for the CPU rasterizer (src/cpu-gl/); the choice is in the trace
      runtime.platform.glPresent = frame => self.postMessage({ type: 'gl-frame', frame }, frame.bitmap ? [frame.bitmap] : []);   // eglSwapBuffers of a window surface (src/gles-native.js): the picture goes to the page as it is, transferred
      loadTiming.mark('core');
      const needsCodecsAtLoad = (runtime.dex?.files ?? []).some(({ dex }) => dex.someType(['Landroid/media/MediaCodec', 'Landroid/media/CamcorderProfile;', 'Landroid/media/MediaRecorder;']));
      runtime._appUsesCameraOrMedia = needsCodecsAtLoad || (runtime.dex?.files ?? []).some(({ dex }) => dex.someType(['Landroid/hardware/camera2/', 'Landroid/hardware/Camera;']));
      if (needsCodecsAtLoad) runtime.platform.camera?.attachCodecs(await getHostCodecs());
      else if (hostCodecs !== null) getHostCodecs().then(codecs => { if (runtime && codecs) runtime.platform._hostCodecs = codecs; });
      if (runtime.engine === 'wasm') {   // the WebAssembly core (docs/WASM-CORE-PLANO.md), before anything runs. A core that cannot start fails the load naming the other engine; the JavaScript VM is never substituted silently
        const preMem = loadCoreMemory; loadCoreMemory = null;
        try { await (await (coreAttachPromise ??= import('../vmcore/js/attach.js?v=c69b9d5d6e0e'))).attachCore(runtime, { memory: coreMemoryOpt, preallocatedMemory: preMem, realThreads: data.realThreads === true, onRealThreadActivity: () => { if (!busy) scheduleEvents(); } }); }
        catch (error) { error.message = `${coreStartMessage(error)}`; throw error; }
      } else if (data.realThreads === true) {
        runtime.realThreadsStatus = { requested: true, active: false, reason: 'real multithreading requires the WebAssembly core engine (not the JavaScript VM)', workers: 0, cpuCount: 1 };
        runtime.record('REAL-THREADS unavailable: real multithreading requires the WebAssembly core engine — running with green threads on the JavaScript VM');
      }
      if (runtime) runtime.helperPool = null;   // keep inflatePool alive for subsequent loads (disposed on Worker close)
      if (recompositionsWanted) (await loadComposeRecompositions()).startRecompositionCounting(result.runtime, { onChange: () => scheduleRecompositions() });   // the Layout panel was counting when this APK was loaded
      if (Array.isArray(data.methodOverrides) && data.methodOverrides.length) (await loadMethodOverrides()).applyMethodOverrides(result.runtime, data.methodOverrides); if (Array.isArray(data.ignoredActivities) && data.ignoredActivities.length) (await loadIgnoredActivities()).applyIgnoredActivities(result.runtime, data.ignoredActivities); if (Array.isArray(data.endpointMocks) && data.endpointMocks.length) (await loadEndpointMocks()).applyEndpointMocks(result.runtime, data.endpointMocks); if (data.harReplay?.enabled) (await loadHarReplay()).applyHarReplay(result.runtime, data.harReplay); /* before any app code runs */
      let adsState = null;
      if (result.runtime.dex?.classes?.has('Lcom/google/android/gms/ads/MobileAds;') || result.runtime.dex?.classes?.has('Lcom/google/android/gms/ads/AdView;') || result.runtime.dex?.classes?.has('Lcom/google/android/gms/ads/interstitial/InterstitialAd;')) {
        const adsMod = await loadGoogleAds();
        adsState = data.adsConfig ? adsMod.applyAdsConfig(result.runtime, data.adsConfig) : adsMod.describeAdsState(result.runtime);
      }
      inventory = result.inventory; logcat.clear(); logcat.setStreaming(data.logcatStreaming === true); logcat.attach(runtime); netlog.clear(); netlog.attach(runtime);
      runtime.contentRasterOptions = { transport: 'rgba' }; runtime.layerPixels = true; runtime.layerRasterOptions = { transport: 'rgba' };   // View layers (Drawable background/foreground, a group's overlay) travel as raw pixels like the content: the page puts them on canvases, no PNG
      runtime.textRasterScale = [1, 2, 3, 4].includes(data.textScale) ? data.textScale : 1;   // text rasters at the page's device pixels (src/view-layout-host.js): the page draws them at their CSS size, sharp on a high-density screen   // Compose/Canvas content reaches the page as raw RGBA8 (src/raster-cache.js), not as a PNG
      if (sanitizeRenderer(data.renderer) === 'gpu') selectRenderer('gpu');   // opt-in experimental GPU replay (src/gpu-raster.js); CPU (the default) leaves everything as above
      headlessRender = data.headlessRender === true; runtime.headlessRender = headlessRender;
      if (headlessRender) runtime.record('RENDER headless on (on-demand): frames rasterize only when requested');
      motionRaster = new MotionRasterPolicy({ enabled: data.motionRaster !== false, scale: MOTION_SCALE_STEPS.includes(data.rasterScale) && data.rasterScale < 1 ? data.rasterScale : 1, navigation: data.rasterNavigation === true }); if (data.rasterScale === 1) motionRaster.configure({ scale: 1 }); if (SETTLED_SCALE_STEPS.includes(data.rasterSettled)) motionRaster.configure({ settled: data.rasterSettled }); lastPointerAt = 0; readyTracker = new ScreenReadyTracker(); warmTracker = new WarmupTracker(); warmTracker.observe(firstTimeWork(runtime), performance.now());   // the clock of "warming" starts at the load: the launch is part of it   // progressive raster while the screen moves (src/motion-raster.js); ?raster=full on the page turns it off
      runtime.monitor.configure({ sink: message => { logcat.flush(); self.postMessage({ ...message, requestId: activeRequestId }); snapshotScreenDuringOperation(message); }, budgetMs: OPERATION_WALL_LIMIT_MS });   // heartbeats to the page + the operation wall budget
      applyTimeLimits(runtime, data.eventSeconds);   // "Maximum time per event" (src/time-limits.js): the per-event watchdog, the operation budget and the main-event caps
      runtime.platform.onPermissionRequest = request => self.postMessage({ type: 'permission-request', request });   // Activity.requestPermissions that needs the user: the page shows the dialog
      runtime.platform.permissionDialogs = false;   // until the page says it can show the permission dialog (permissions-config { dialogs: true }), a request is dismissed like a closed dialog
      runtime.platform.onPermissionConfig = config => self.postMessage({ type: 'permission-config', config });
      runtime.platform.onSystemPickerRequest = request => self.postMessage({ type: 'system-picker-request', request }); runtime.platform.systemPickerDialogs = false;   // a file picker Intent: the page shows the system picker once it said it can (shared-files { dialogs: true })
      if (data.permissions) { runtime.platform.runtimePermissions.setConfig(data.permissions.config); if (data.permissions.location) runtime.platform.runtimePermissions.setLocation(runtime, data.permissions.location); }   // before any app code runs
      runtime.platform.audioSink = createMessageSink((message, transfer) => self.postMessage(message, transfer));   // android.media.AudioTrack PCM goes to the page's Web Audio output
      // WebView content lives in iframes of the page: without a page that wants them (the embedded player's default) the WebView has no backend and fails explicitly
      if (data.webview !== false) { const wvMod = await webViewBackendReady; if (wvMod) runtime.platform.webViewBackend = wvMod.createWebViewBackend({ platform: runtime.platform, post: message => self.postMessage(message), labOrigin: self.location?.origin ?? '' }); } inspectNativeLibraries = result.inspectNativeLibraries;
      if (self.location?.origin) runtime.javaProperties.set('apkweb.origin', self.location.origin);   // the page origin (same as this worker's): lets sample apps address documents the lab serves itself
      runtime.platform.onExternalActivity = () => { if (!busy) scheduleEvents(); };   // network exchanges finishing wake the event pump
      runtime.scheduler.ioBoostMs = defaultIoBoostMs;   // src/scheduler.js I/O boost (debug-scheduling ioBoostMs)
      composeSemantics = createComposeSemanticsDriver(runtime); lastComposeSemantics = null; semanticsPacer.stale = false;
      runtime.gcEnabled = data.gc !== false;   // unreachable Java objects are reclaimed between events (src/heap-gc.js)
      // Stored app data goes back into the virtual filesystem before any app code runs (Application.onCreate happens at launch).
      // The browser's storage failing to answer (an IndexedDB the browser cannot open or read) does not keep the app from starting: it starts without its stored data, nothing is
      // written over what is stored, and the trace and the App data panel say so.
      const attached = await attachAppData(runtime, { backend: storageBackend, keep: data.keepData !== false, clear: data.clearData === true, prefetched: prefetchedAppData, onStatus: status => self.postMessage({ type: 'app-data', status }) })
        .catch(error => { const message = String(error?.message ?? error); runtime.record(`APPDATA the stored app data could not be read (${message}): the app starts without it and nothing is stored in this run`); return { persistence: null, status: { enabled: false, reason: 'storage-error', error: message, bytes: 0, files: 0 } }; });
      appData = attached.persistence; appDataInfo = attached.status;
      // The device option's packages (microG) keep their data as DEVICE data (shared by every app run on the device), restored before launch (their processes start lazily) and stored
      // at the same sync points; the same "Keep app data" choice. A storage failure is reported and the device starts without it.
      const device = attached.persistence || data.keepData === false ? await attachDeviceData(runtime, { backend: storageBackend, keep: data.keepData !== false, onStatus: status => self.postMessage({ type: 'microg-data', status }) })
        .catch(error => { const message = String(error?.message ?? error); runtime.record(`DEVICE microG DATA the stored device data could not be read (${message}): microG starts without it and nothing is stored in this run`); return { persistences: [], status: [] }; }) : { persistences: [], status: [] };
      deviceData = device.persistences;
      lastLoadTiming = loadTiming.finish(); runtime.loadTiming = lastLoadTiming;
      send({ type: 'result', inventory: result.inventory, appData: appDataInfo, microgData: device.status, renderer: rendererStatus(), realThreads: runtime.wasm?.realThreads?.status?.() ?? runtime.realThreadsStatus ?? null, adsState, loadTiming: lastLoadTiming, loadImage: runtime.loadImage });
    } else if (type === 'app-data-clear') {
      // Settings > Apps > Clear storage: the stored data is wiped and this process stops persisting; the page restarts the app.
      if (!runtime) throw new Error('Open an APK before clearing the app data.');
      if (appData) appDataInfo = await appData.clear();
      else { const backend = sharedAppDataBackend(); if (backend) { const { key } = await appKeyFor(runtime.platform.packageName, runtime.apkSigningCertificates?.() ?? []); await backend.clear(key); } appDataInfo = { ...(appDataInfo ?? {}), bytes: 0, files: 0 }; }
      send({ type: 'result', appData: appDataInfo });
    } else if (type === 'microg-data-clear') {
      // "Clear microG data" (the Device panel's "With microG" box): the device option's stored data is wiped and this run stops storing it; the running device keeps what it has
      // in memory until the APK is reopened (as Settings > Apps > Clear storage of a running process).
      if (!runtime) throw new Error('Open an APK before clearing the microG data.');
      const status = await clearDeviceData(runtime, { backend: sharedAppDataBackend(), persistences: deviceData });
      send({ type: 'result', microgData: status });
    } else if (type === 'device') {
      // Virtual-device settings changed while an APK runs: Configuration/resources/lifecycle exactly like ActivityThread.handleConfigurationChanged.
      if (!runtime) { send({ type: 'result', outcome: { changed: 0, applied: false } }); }
      else { resetHeadlessFastBudget(true); runtime.steps = 0; const outcome = monitored('device', () => { const applied = runtime.platform.deviceState.apply(runtime, resolveDevice(data.device || {})); drainReadyEvents(); return applied; }); send({ type: 'result', outcome, snapshot: currentSnapshot() }); }
    } else if (type === 'app-data') {
      // "Dados do app" (src/app-storage.js): the app's SharedPreferences and SQLite databases, read and edited through the app's own stack, between VM events. A change runs what it
      // makes due (a SharedPreferences listener the app registered) and answers a fresh snapshot.
      if (!runtime) throw new Error('Open an APK before viewing the app data.');
      const { createAppStorage } = await loadAppStorage();
      const storage = createAppStorage(runtime), op = String(data.op ?? 'overview'), changing = op === 'edit-prefs' || op === 'edit-row' || (op === 'sql' && !/^\s*(select|pragma|with|explain|values)\b/i.test(String(data.sql ?? '')));
      runtime.steps = 0;
      const output = monitored('app-data', () => {
        if (op === 'overview') return storage.overview();
        if (op === 'prefs') return storage.prefs(data.name);
        if (op === 'edit-prefs') return storage.editPrefs(data.name, data.changes);
        if (op === 'rows') return storage.tableRows(data.db, data.table, { offset: data.offset, limit: data.limit });
        if (op === 'edit-row') return storage.editRow(data.db, data.table, data.change ?? {});
        if (op === 'sql') return storage.sql(data.db, data.sql, Array.isArray(data.params) ? data.params : [], { limit: data.limit });
        throw new Error(`Unknown app data operation: ${op}`);
      });
      if (changing) drainReadyEvents();
      send({ type: 'result', appData: output, ...(changing && runtime.activity ? { snapshot: currentSnapshot() } : {}) });
    } else if (type === 'semantics-refresh') {
      // A page that is about to aim at a node (a tap by test tag, a lab.find, a drag) found the tree it holds paced behind the screen (`composeSemanticsStale`): the answer is a fresh snapshot of
      // the screen as it is now, whose tree is walked afresh. Nothing is run in the VM besides the read-only walk.
      send({ type: 'result', snapshot: runtime?.activity ? currentSnapshot({ forceSemantics: true }) : null });
    } else if (type === 'render-frame') {
      if (!runtime) throw new Error('Open an APK before rendering a frame.');
      send({ type: 'result', snapshot: runtime.activity ? currentSnapshot({ paced: false, pacedSemantics: false, forceRaster: true }) : null });
    } else if (type === 'invoke-method') {
      // lab.invoke (src/app-invoke.js): one of the app's methods, called on the VM's main thread as an operation of the page (like a click). What it schedules and is due
      // (a Handler message, a coroutine resumed on the main dispatcher, a recomposition) runs before the answer, which carries a fresh snapshot.
      if (!runtime) throw new Error('Open an APK before calling an app method.');
      const { invokeAppMethod } = await loadAppInvoke();
      runtime.steps = 0; lastOperationAt = performance.now(); resetHeadlessFastBudget(true);
      let invocation;
      try { invocation = monitored('invoke', () => invokeAppMethod(runtime, data)); }
      catch (error) { if (error?.name !== 'PluginQueryError') throw error; send({ type: 'result', invocation: { error: { code: error.code, message: error.message } } }); succeeded = true; return; }   // a refused call (no such method, bad argument): nothing ran
      drainReadyEvents();
      send({ type: 'result', invocation, ...(runtime.activity ? { snapshot: currentSnapshot() } : {}) });
    } else if (type === 'inspect-native') {
      if (!runtime || typeof inspectNativeLibraries !== 'function') throw new Error('Reopen the APK to make ELF inspection available.');
      const libraries = await inspectNativeLibraries(data.paths, data.limits);
      send({ type: 'result', libraries, nativeInspection: inventory.nativeInspection });
    } else if (type === 'launcher-info') {
      // What the device's launcher shows for this app: label and icon read through the app's PackageManager (src/launcher-info.js).
      if (!runtime) throw new Error('Reopen an APK before running the VM.');
      const { launcherInfo } = await loadLauncherInfo();
      const info = launcherInfo(runtime); send({ type: 'result', launcher: info });
    } else if (type === 'render-variant') {
      // lab.renderVariant (src/render-variant.js, docs/RENDER-VARIANT.md): a second instance of the Activity on top runs in the background with its own endpoint mocks, its window
      // is returned as RGBA images (transferred) and it is destroyed. It holds the one-operation slot: page input waits, no snapshot of the background instance reaches the page.
      if (!runtime) throw new Error('Reopen an APK before running the VM.');
      const [{ renderVariant, RenderVariantError }, { inspectCompose }, { compactComposeTree }] = await Promise.all([loadRenderVariant(), loadComposeInspector(), loadPluginQueries()]);
      lastOperationAt = performance.now();
      const refresh = () => { try { if (runtime?.activity) postRuntimeEvent(); } catch { snapshotOwed = true; } };   // the visible windows were redrawn: the page gets a fresh frame of them
      let variant;
      try {
        variant = await renderVariant(runtime, data.options, { drain: () => monitored('render-variant', () => drainReadyEvents()), semantics: composeSemantics,
          composeTree: () => { const maxNodes = 2000, tree = compactComposeTree(inspectCompose(runtime, { maxNodes }), { maxNodes }); tree.activityName = runtime.activityType ? runtime.activityType.slice(1, -1).replaceAll('/', '.') : null; return tree; } });
      } catch (error) {
        if (!(error instanceof RenderVariantError)) throw error;
        send({ type: 'error', error: { name: error.name, code: error.code, message: error.message } }); refresh(); succeeded = true; return;
      }
      const pixels = []; for (const entry of [variant, ...variant.images]) if (entry.image) { entry.image.pixels = entry.image.pixels.buffer; pixels.push(entry.image.pixels); }
      logcat.flush(); netlog.flush(); lastOperationAt = performance.now();
      self.postMessage({ requestId, type: 'result', variant }, [...rasterSender.takeTransfers(), ...pixels]); refresh();
    } else if (type === 'launch' || type === 'intent' || type === 'click' || type === 'back' || type === 'home' || type === 'resume-task' || type === 'reload-activity' || type === 'input' || type === 'check' || type === 'focus' || type === 'press' || type === 'scroll' || type === 'compose-action' || type === 'ime' || type === 'pointer' || type === 'scrollby' || type === 'action-item') {
      if (!runtime) throw new Error('Reopen an APK before running the VM.');
      send({ type: 'progress', progress: { phase: type, completed: 0, total: 1 } });
      lastOperationAt = performance.now(); runtime.monitor.begin(type); if (type !== 'launch' && type !== 'intent') runtime.platform.noteInput?.();   // scroll, focus, press and the rest reach the View directly below: the collector's input signal (heap-gc.js deferral)
      resetHeadlessFastBudget(type !== 'pointer' || data.action === 1 || data.action === 3);
      runtime.steps = 0; let droppedComposeAction = null, droppedEvent = null, deepLink = null, imeFallback = null;
      const mainFree = await awaitSuspendedMain(type);   // the main thread's event is suspended in a wait: the input waits for main, as on a device
      // An id the page took from an older snapshot can name a View that has since been collected (it was removed from the hierarchy): Android would not deliver the event either.
      const staleId = ['click', 'input', 'check', 'focus', 'press', 'scroll', 'scrollby'].includes(type) ? data.id : type === 'compose-action' || type === 'ime' || type === 'pointer' ? data.ownerViewId : null;
      if (!mainFree) {
        droppedEvent = { kind: 'main-thread-blocked', type, id: staleId };
        runtime.record(`EVENT dropped (${type}: the main thread stayed blocked in its suspended event for ${MAIN_BLOCKED_INPUT_MS / 1000} s; on a device the input would wait for it)`);
      }
      else if (staleId !== null && isFreedId(runtime, staleId)) {
        droppedEvent = { kind: 'stale-view-id', type, id: staleId };
        runtime.record(`EVENT dropped (${type} on View ${staleId} that no longer exists)`);
      }
      else if (type === 'scroll') {
        if (![data.x,data.y].every(value=>Number.isInteger(value)&&value>=-2147483648&&value<=2147483647)) throw new TypeError('Scrolling requires integer Android coordinates.');
        const receiver={ref:data.id};
        if(!runtime.isSubtype(runtime.object(receiver).type,'Landroid/view/View;'))throw new TypeError('The scroll target must be a real View.');
        runtime.dispatch({owner:'Landroid/view/View;',name:'scrollTo',parameters:['I','I'],result:'V',signature:'(II)V'},[receiver,data.x,data.y],'virtual');
      }
      else if (type === 'action-item') {
        // A click on an item of a floating action-mode toolbar the page drew from the snapshot: what the toolbar's OnMenuItemClickListener does (MenuBuilder.performItemAction).
        if (!Number.isSafeInteger(data.modeId) || !Number.isSafeInteger(data.itemId)) throw new TypeError('The action bar item requires integer ids.');
        const outcome = isFreedId(runtime, data.modeId) || isFreedId(runtime, data.itemId) ? null : runtime.platform.actionModes.performToolbarItem(runtime, data.modeId, data.itemId);
        if (!outcome) { droppedEvent = { kind: 'stale-action-mode', type, id: data.modeId }; runtime.record(`EVENT dropped (action item ${data.itemId} of an action mode ${data.modeId} that is no longer shown)`); }
      }
      else if (type === 'scrollby') { if (![data.dx, data.dy].every(value => Number.isFinite(value) && Math.abs(value) < 100000)) throw new TypeError('Invalid scrollBy'); runtime.dispatch({ owner: 'Landroid/view/View;', name: 'scrollBy', signature: '(II)V', parameters: ['I', 'I'], result: 'V' }, [{ ref: data.id }, Math.round(data.dx), Math.round(data.dy)], 'virtual'); }
      else if (type === 'pointer') { lastPointerAt = performance.now(); const outcome = dispatchPointer(runtime, data); if (outcome.dropped && outcome.dropped !== 'unchanged') { droppedEvent = { kind: 'pointer-' + outcome.dropped, type, id: data.ownerViewId }; runtime.record(`EVENT dropped (pointer ${data.action}: ${outcome.dropped})`); } }
      else if (type === 'compose-action') {
        try { composeSemantics.performAction({ownerViewId:data.ownerViewId,nodeId:data.nodeId,action:data.action,args:data.args}); }
        catch (error) {
          // Only a vanished target is dropped; every other semantics failure (unsupported action, bad args, VM error) still aborts.
          if (error?.details?.kind !== STALE_NODE_KIND) throw error;
          // A wheel/scroll aimed at a list whose semantics node was replaced meanwhile (navigation, recomposition): scroll the list that is under the pointer now, as a real wheel would.
          let retargeted = false;
          if (data.action === 'ScrollBy') {
            try {
              const owner = composeSemantics.snapshot().owners.find(value => value.ownerViewId === data.ownerViewId), area = node => (node.boundsInRoot.right - node.boundsInRoot.left) * (node.boundsInRoot.bottom - node.boundsInRoot.top);
              const target = owner?.nodes.filter(node => node.placed && !node.invisibleToUser && node.actions.some(action => action.name === 'ScrollBy')).sort((a, b) => area(b) - area(a))[0];
              if (target) { composeSemantics.performAction({ ownerViewId: data.ownerViewId, nodeId: target.nodeId, action: 'ScrollBy', args: data.args }); runtime.record(`COMPOSE-ACTION ScrollBy retargeted ${data.nodeId} -> ${target.nodeId}`); retargeted = true; }
            } catch (retryError) { if (retryError?.details?.kind !== STALE_NODE_KIND) throw retryError; }
          }
          if (!retargeted) {
            droppedComposeAction = { kind: STALE_NODE_KIND, ownerViewId: data.ownerViewId, nodeId: data.nodeId, action: data.action, message: error.message };
            runtime.record(`COMPOSE-ACTION dropped (stale node ${data.ownerViewId}:${data.nodeId} ${data.action}): ${error.message}`);
          }
        }
      }
      else if (type === 'ime') imeFallback = await typeWithIme(data);
      else if (type === 'focus') runtime.dispatch({ owner: 'Landroid/view/View;', name: data.focused ? 'requestFocus' : 'clearFocus', signature: data.focused ? '()Z' : '()V', parameters: [], result: data.focused ? 'Z' : 'V' }, [{ ref: data.id }], 'virtual');
      else if (type === 'press') pressView(runtime, data);
      else if (type === 'input') runtime.platform.setInput(runtime, data.id, data.text);
      else if (type === 'check') runtime.platform.checkInput(runtime, data.id, data.checked);
      else if (type === 'intent') {
        // A deep link / Intent the page describes: resolved against the manifest's intent filters and started like `am start` (see src/deep-link-host.js).
        deepLink = (await loadDeepLinkHost()).startDeepLink(runtime, data.intent || {});
      }
      else await (type === 'launch' ? runtime.launch(data.activity) : type === 'back' ? runtime.back() : type === 'home' ? runtime.home() : type === 'resume-task' ? runtime.resumeTask() : type === 'reload-activity' ? runtime.reloadActivity({ mode: data.mode === 'reopen' ? 'reopen' : 'recreate' }) : runtime.click(data.id));
      drainReadyEvents(SETTLE_WINDOW_MS, { framePaced: framePacedRequest(type, data, inputFrame), input: !['launch', 'intent', 'resume-task', 'reload-activity', 'home'].includes(type) });   // input: its reply carries the first new frame, the rest follows in scheduled pumps (inputFrame)
      if (deepLink && !deepLink.ok && !runtime.activity) { send({ type: 'result', deepLink }); succeeded = true; return; }   // nothing matched and no Activity runs yet: there is no screen to snapshot
      const motionRequest = type === 'scrollby' ? 'scrollby' : type === 'pointer' && data.action !== 1 && data.action !== 3 ? 'pointer-motion' : null;   // input in flight: a wheel step, a pointer DOWN/MOVE (UP/CANCEL end the gesture)
      const framesPending = runtime.platform.viewWindowHost?.frameState?.().pendingFrames ?? 0;
      const isPacedPointer = type === 'pointer' && (data.action === 0 || data.action === 2 || data.action === 8 || (data.action === 1 && framesPending > 0));
      const isScrollOrProgress = type === 'compose-action' && (data.action === 'ScrollBy' || data.action === 'SetProgress');
      const resultSnapshot = currentSnapshot({ request: motionRequest, pacedSemantics: type === 'scrollby' || isPacedPointer || isScrollOrProgress }); if (deepLink) resultSnapshot.deepLink = deepLink; if (droppedComposeAction) resultSnapshot.droppedComposeAction = droppedComposeAction; if (droppedEvent) resultSnapshot.droppedEvent = droppedEvent; if (imeFallback) resultSnapshot.imeFallback = imeFallback;
      send({ type: 'result', snapshot: resultSnapshot });
    } else throw new Error(`Unknown Worker operation: ${type}`);
    succeeded = true;
  } catch (error) {
    if (!diagnosticsModules && runtime) await loadDiagnostics().catch(() => {});
    send({ type: 'error', error: errorData(error) });
  } finally {
    // The request cleared the event timer when it started. A request that failed against a running app (a click whose listener raised an error the page now shows, a refused
    // argument) leaves the VM as alive as it was: what was already due still is (Handler messages, animation frames, the full-density replay owed for a frame shown reduced,
    // src/motion-raster.js), and the next request would wake it anyway. Only a failed start (load, launch, intent, restart) leaves nothing to resume.
    const resumable = !['load', 'launch', 'intent', 'reload-activity', 'resume-task'].includes(type) && !!runtime?.activity;
    if (operationSpans[type]?.end === null) operationSpans[type].end = epochNow();
    taskLog.end(runtime); runtime?.monitor?.end(); busy = false; surfaceThreadFailure(); if (succeeded || resumable) scheduleEvents(); if (type === 'launch' || type === 'intent') { loadImageAfterLaunch(); prepareListAfterLaunch(); schedulePostLaunchTrim(); }   // the load image (src/load-image.js): released, or written at quiet moments
  }
}
