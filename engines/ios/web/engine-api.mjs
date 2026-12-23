// THE engine boundary of the iOS lab page. The page talks to an engine only through this module; an engine runs in a Worker.
//
// Two engines plug in:
//   'binary'      the engine that runs the dropped app's own arm64 code (written by other fronts). Its Worker lives at ./engines/binary/worker.mjs. While that file
//                 does not exist the page says so by name when Run is pressed ("binary engine not available yet: <what is missing>") and runs nothing.
//   'source-dev'  development only: a SwiftUI program compiled from source by the existing source route (a .wasm), so the device view, input, panels and
//                 frame painting can be exercised today. It is not the dropped app and the page marks it as such everywhere.
//
// ---- the interface (what the page calls) -----------------------------------------------------------------------------------------------------------
//   engine.available()           -> { ok: boolean, missing: string[] }        whether Run can work, and what is missing if not (checked, not assumed)
//   engine.loadApp(input)        -> Promise<appInfo>                          the binary engine takes the analysed bundle ({ bundle, info }: see ios/analyze.mjs); the source-dev engine
//                                                                             takes { wasm: ArrayBuffer | url, args }. Resolves with the appInfo the page shows.
//   engine.start(deviceConfig)   -> Promise<void>                             starts the app; rejects with an Error whose message names what is missing (never a fake run)
//   engine.setDevice(deviceConfig)                                            size, scale, safe area, orientation changed
//   engine.setEnvironment(env)                                                { appearance, dynamicType, locale, region, timeZone, hour24, reduceMotion, battery, network, permissions, location }
//   engine.pointer(kind, x, y, timeStamp, extra)                              kind 'down'|'move'|'up'|'cancel', points in the screen's coordinate space (origin top-left)
//   engine.wheel(x, y, dx, dy, timeStamp)                                     pixel deltas, positive = down/right
//   engine.key(kind, key, code, modifiers, text)                              kind 'down'|'up'; key/code as KeyboardEvent; modifiers {shift, ctrl, alt, meta}; text: the typed characters
//   engine.stop()                -> Promise<void>
//   engine.on(name, fn)          -> off()                                     events below
//
// ---- events (what the engine sends) ----------------------------------------------------------------------------------------------------------------
//   'frame'        ops    one frame: { commands: [...], unsupported: string[], nextUpdate: seconds|null, width, height } — the op stream canvas-painter.mjs paints, in points
//   'log'          entry  { stream: 'stdout'|'stderr'|'oslog', level: 'debug'|'info'|'default'|'error'|'fault', subsystem?, category?, message, time (ms) }
//   'diagnostics'  d      { unsupported: [{ kind: 'symbol'|'instruction'|'syscall'|'class'|'wasi', name, where?, library?, count? }], tolerated: [...same], summary?: string, crashes?: [...] }
//   'exit'         e      { reason: 'exit'|'crash'|'stopped'|'error', code?, message?, signal?, where? }
//   'state'        s      { state: 'loading'|'starting'|'running'|'idle'|'stopped', text? }      status line of the page
//   'font'         f      a font the app registered at run time: { op: 'register', family (the lab's CSS family), names [postscript, full, family], desc (names and metrics in
//                         font units), bytes (ArrayBuffer, transferred) } or { op: 'unregister', names }: the page loads the bytes as a FontFace for the painter (app.mjs)
//   optional:      'network' {id, method, url, status, ms, size, error?}, 'images' [{ path, base: bigint|string, size, uuid, arch }], 'container' {tree...}, 'symbols' [...], 'trace' string
//                  'thrown' { total, groups, recent, groupsOverflow, notes, hooks }: the errors the app threw, caught or not (macho/thrown-errors.js snapshot(), at most every 500 ms)
//
// ---- the Worker protocol (WorkerEngine) --------------------------------------------------------------------------------------------------------------
//   page -> worker   { id, op, args }   op in: loadApp start setDevice setEnvironment pointer wheel key vsync stop available      (replied with { id, ok, value } or { id, ok: false, error })
//   worker -> page   { event, data }    the events above; the worker also answers { id } requests
//   A Worker engine is a module Worker (type: 'module'); it may import anything under its own directory. It receives files as ArrayBuffers (transferred).

import { decodeFrameInPlace, binaryFrameHash } from './engines/source-dev/host/frame-codec.mjs';

export const PROTOCOL = 6;   // the page <-> Worker messages; the Worker answers `hello` with its own (worker.mjs PROTOCOL): a difference is a tab with an older copy of one of them
export class EngineUnavailable extends Error {
  constructor(engineLabel, missing, unreachable = null) {
    super(unreachable ? `could not reach ${unreachable.url}: ${unreachable.reason}` : `${engineLabel} not available yet: ${missing.join('; ')}`);
    this.name = 'EngineUnavailable'; this.missing = missing; this.unreachable = unreachable;
  }
}

/** Tiny event emitter shared by the engines. */
export class Emitter {
  #handlers = new Map();
  on(name, fn) { const set = this.#handlers.get(name) ?? new Set(); set.add(fn); this.#handlers.set(name, set); return () => set.delete(fn); }
  emit(name, data) { for (const fn of this.#handlers.get(name) ?? []) { try { fn(data); } catch (error) { console.error(`engine handler for ${name} threw`, error); } } }
}

/**
 * An engine whose code runs in a module Worker. `url` is the Worker's module URL; `label` names it in messages. `probe()` says whether the Worker's module exists
 * (a HEAD-style fetch), so an engine that is not built yet reports itself instead of failing obscurely.
 */
export class WorkerEngine extends Emitter {
  constructor({ id, label, url, kind, missingWhenAbsent = [], workerFactory = null }) {
    super(); this.id = id; this.label = label; this.url = url; this.baseUrl = url; this.kind = kind; this.missingWhenAbsent = missingWhenAbsent; this.workerFactory = workerFactory;
    this.worker = null; this.pending = new Map(); this.nextId = 1; this.headless = false; this.nextInputSeq = 0;
  }
  /**
   * Reads engines/manifest.json: { "<id>": { "worker": "<path under engines/>" | null, "missing": [...] } }. An engine front sets its "worker" path when its Worker
   * module exists; until then `missing` is what Run reports. No request is made for a module that is not there (so no failed request in the console).
   */
  /**
   * A request that gets no answer ("Failed to fetch", a timeout) is not an absent file: it is tried again with backoff (`delays`, ms); if it still fails the answer is
   * { ok: false, unreachable: { url, reason }, missing: [] }, never a list of missing parts. Nothing is cached: the next call asks again.
   */
  async available({ delays = [0, 400, 1200, 3000], timeoutMs = 15000 } = {}) {
    const manifestUrl = new URL('../manifest.json', this.baseUrl).href;
    const ask = async (url, init) => {
      let last = null;
      for (const wait of delays) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
        try { return await fetch(url, { ...init, signal: controller.signal }); } catch (error) { last = controller.signal.aborted ? `no answer within ${timeoutMs / 1000} s` : error?.message ?? String(error); } finally { clearTimeout(timer); }
      }
      throw Object.assign(new Error(`${last} (${delays.length} attempts)`), { unreachableUrl: String(url) });
    };
    const rel = (url) => `engines/${new URL(url).pathname.split('/engines/').pop()}`;
    try {
      const response = await ask(manifestUrl, { cache: 'no-cache' });
      if (!response.ok) return { ok: false, unreachable: { url: 'engines/manifest.json', reason: `the server answered ${response.status}` }, missing: [] };
      let manifest; try { manifest = await response.json(); } catch (error) { return { ok: false, unreachable: { url: 'engines/manifest.json', reason: `not readable as JSON (${error.message})` }, missing: [] }; }
      const entry = manifest[this.id]; this.manifestEntry = entry ?? null;
      if (entry?.worker) {
        this.url = new URL(entry.worker, response.url).href;
        // `requires`: files (under engines/) the engine cannot run without, e.g. the synced runtime; each one the server says is absent is named, nothing else is requested
        // asked all at once (one round trip, not one per file), read in the manifest's order: the first that could not be reached is the one named, as before
        const absent = [], asked = await Promise.allSettled((entry.requires ?? []).map((need) => ask(new URL(need, response.url), { method: 'HEAD', cache: 'no-cache' })));
        for (const [i, r] of asked.entries()) { if (r.status === 'rejected') throw r.reason; if (!r.value.ok) absent.push(entry.requires[i]); }
        if (absent.length) return { ok: false, missing: absent.map((p) => `${p} (run lab-ui/tools/sync-binary-engine.sh)`) };
        return { ok: true, missing: [] };
      }
      return { ok: false, missing: entry?.missing?.length ? entry.missing : this.missingWhenAbsent };
    } catch (error) { return { ok: false, unreachable: { url: error.unreachableUrl ? rel(error.unreachableUrl) : 'engines/manifest.json', reason: error.message }, missing: [] }; }
  }
  #spawn() {
    if (this.worker) return;
    this.spawnedUrl = `${this.url}${this.urlSearch ?? ''}`; this.kept = null; this.unfit = null; this.nextInputSeq = 0;
    this.worker = this.workerFactory ? this.workerFactory(this.spawnedUrl, { type: 'module', name: this.id }) : new Worker(this.spawnedUrl, { type: 'module', name: this.id });   // urlSearch: a dev switch such as ?disable=memory64 (page URL ?engine-query=)
    this.lastMessageAt = performance.now();   // the page's watchdog: a Worker that sends nothing for a long time while the app starts is reported, not waited for
    this.lastBeat = null; this.lastLoopAt = this.lastMessageAt;   // the heartbeat (stallOf): the last snapshot and the last one its message loop posted
    this.worker.onmessage = ({ data }) => {
      this.lastMessageAt = performance.now();
      if (data && data.id !== undefined && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id); this.pending.delete(data.id);
        if (data.ok) resolve(data.value); else reject(Object.assign(new Error(data.error?.message ?? String(data.error)), { name: data.error?.name ?? 'Error', code: data.error?.code, missing: data.error?.missing, workerStack: data.error?.stack ?? null, step: data.error?.step ?? null, kind: data.error?.kind, phase: data.error?.phase, ...(data.error?.exception ? { exception: data.error.exception } : {}), ...(data.error?.errors ? { errors: data.error.errors } : {}) }));
      } else if (data?.event === 'stopflag') this.stopFlag = data.data;
      else if (data?.event === 'heartbeat') {   // the Worker's snapshot (worker.mjs, at most every second): kept, so a Worker that stops answering still says where it was
        const at = performance.now(); this.lastBeat = { at, data: data.data }; if (data.data?.via === 'loop') this.lastLoopAt = at;
        this.emit('heartbeat', data.data);
      }   // an Int32Array on a SharedArrayBuffer (the Worker is cross-origin isolated): stop() sets it
      else if (data?.event) {
        if (data.event === 'frame' && (data.data?.binary || data.data?.rawJson) && !data.data?.headless) {
          if (data.data.binary) Object.defineProperty(data.data, '_binHash', { value: binaryFrameHash(data.data.binary), enumerable: false, configurable: true });
          decodeFrameInPlace(data.data);
        }
        if (data.event === 'frame' && this.kind === 'binary' && !data.data?.headless) this.#vsyncLoop();
        if (data.event === 'frame' && data.data?.inputAt) { const ms = performance.timeOrigin + performance.now() - data.data.inputAt; if (ms >= 0 && ms < 5000) { (this.inputLatencies ??= []).push(ms); if (this.inputLatencies.length > 2000) this.inputLatencies.shift(); } }   // page input -> the frame answering it reaches the page (delivered to the painter in this task)
        // keepworker: a run that ended with a crash or an error (the engine's, the app's, the Worker's own) leaves a Worker the next Run does not reuse
        if (data.event === 'exit' && (data.data?.reason === 'crash' || data.data?.reason === 'error')) this.unfit ??= `the previous run ended with ${data.data.reason === 'crash' ? 'a crash' : 'an error'}`;
        this.emit(data.event, data.data);
      }
    };
    this.worker.onerror = (event) => {
      this.unfit ??= 'the previous Worker threw outside every handler';
      const message = event.message || 'the engine Worker failed to load or threw';
      this.emit('exit', { reason: 'error', kind: 'worker', phase: 'engine', jsStack: event.error?.stack ?? `at ${event.filename ?? '?'}:${event.lineno ?? '?'}:${event.colno ?? '?'}`, step: 'the Worker failed to load or threw outside every handler', message: `engine Worker error: ${message}${event.filename ? ` (${event.filename}:${event.lineno})` : ''}` });
      for (const { reject } of this.pending.values()) reject(new Error(message));
      this.pending.clear();
    };
  }
  // The display's refreshes for the binary engine's frame pacing (worker.mjs vsync, bridge.mjs vsyncDeadline): once the app draws, each requestAnimationFrame time is
  // posted to the Worker (a few bytes a refresh). It is posted in the task after the animation frame (a MessageChannel message), so input the page sends from its own
  // animation-frame callbacks reaches the Worker before the refresh does and is in the frame that refresh begins (posted from inside the callback, the order of
  // the callbacks decided it: measured, half the runs answered a wheel step one refresh later). A hidden tab runs no animation frames: the Worker then paces by its
  // own timer. Ends with the Worker.
  #vsyncLoop() {
    if (this.headless || this.vsyncWorker === this.worker || typeof requestAnimationFrame !== 'function') return;
    const w = this.vsyncWorker = this.worker, after = typeof MessageChannel === 'function' ? new MessageChannel() : null; let at = 0;
    const post = () => { if (this.worker === w && !this.headless) w.postMessage({ op: 'vsync', args: { t: at, origin: performance.timeOrigin } }); };
    if (after) after.port1.onmessage = post;
    const tick = (t) => { if (this.worker !== w || this.headless) { if (this.vsyncWorker === w) this.vsyncWorker = null; after?.port1.close(); return; } at = t; if (after) after.port2.postMessage(0); else post(); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }
  call(op, args = {}, transfer = []) {
    this.#spawn();
    return new Promise((resolve, reject) => { const id = this.nextId++; this.pending.set(id, { resolve, reject }); this.worker.postMessage({ id, op, args }, transfer); });
  }
  post(op, args = {}) { this.#spawn(); this.worker.postMessage({ op, args }); }
  loadApp(input, transfer = []) { return this.call('loadApp', input, transfer); }
  start(deviceConfig) { this.headless = deviceConfig?.headlessRender === true; return this.call('start', deviceConfig); }
  setHeadless(enabled) {
    this.headless = enabled === true;
    if (!this.headless && this.kind === 'binary' && this.worker) this.#vsyncLoop();
    if (!this.worker) return Promise.resolve({ headlessRender: this.headless, loaded: false, flushedBitmaps: 0 });
    return this.call('setHeadless', { enabled: this.headless });
  }
  renderFrame() {
    if (!this.worker) return Promise.resolve(null);
    return this.call('renderFrame');
  }
  setDevice(deviceConfig) { this.post('setDevice', deviceConfig); }
  setEnvironment(env) { this.post('setEnvironment', env); }
  #signalInput() { if (this.stopFlag && this.stopFlag.length >= 2) { try { Atomics.store(this.stopFlag, 1, 1); } catch { /* not writable */ } } }
  pointer(kind, x, y, timeStamp, extra = {}) { this.#signalInput(); this.post('pointer', { kind, x, y, timeStamp, origin: performance.timeOrigin, seq: ++this.nextInputSeq, ...extra }); }   // timeStamp on the page's clock; origin lets the Worker convert it
  wheel(x, y, dx, dy, timeStamp) { this.#signalInput(); this.post('wheel', { x, y, dx, dy, timeStamp, origin: performance.timeOrigin, seq: ++this.nextInputSeq }); }
  textInput(message) { this.#signalInput(); this.post('textInput', { ...message, seq: ++this.nextInputSeq }); }   // the page's text input answering a `textinput` focus event: { id, input: 'text'|'submit'|'blur', text, selectionStart, selectionEnd }
  permissionAnswer(message) { this.post('permissionAnswer', message); }   // the person's answer to a permission prompt: { id, value, once }
  setPermission(message) { this.post('setPermission', message); }   // an edit of a stored choice while the app runs: { service, value | null }
  notificationResponse(message) { this.post('notificationResponse', message); }   // the person's response to a presented notification: { id, action, text }
  webAuthAnswer(message) { this.post('webAuthAnswer', message); }   // the person's answer to a web sign-in sheet (page/web-auth-sheet.mjs): { id, url | null (cancel) }
  shareAnswer(message) { this.post('shareAnswer', message); }   // the user's answer to a share request (page/share-requests.mjs): { id, completed }
  lifecycle(phase, settleMs = 0, source = null) { return this.call('lifecycle', { phase, settleMs, source }); }   // Home ('home': background, then the run stops) / the tab's visibility ('visibility') (page/app.mjs)
  memoryWarning() { return this.call('memoryWarning'); }
  openURL(url) { return this.call('openURL', { url }); }   // a deep link for the running app (page/app.mjs, Open link)
  webReport(message) { this.post('webReport', message); }   // a web view's navigation (page/web-views.mjs): { id, code: 'start'|'commit'|'finish'|'fail'|'title', url, title, error }
  key(kind, key, code, modifiers, text) { this.#signalInput(); this.post('key', { kind, key, code, modifiers, text }); }
  debugSetBreakpoints(specs) {
    if (!this.worker) return Promise.resolve({ count: 0 });
    return this.call('debugSetBreakpoints', { specs });
  }
  debugCommand(cmd) {
    if (!this.worker) return Promise.resolve({ ok: false });
    return this.call('debugCommand', { cmd });
  }
  debugSetFatalTrapMode(mode) {
    if (!this.worker) return Promise.resolve({ mode });
    return this.call('debugSetFatalTrapMode', { mode });
  }
  pluginQuery(query, args = {}, power = undefined) {
    if (!this.worker) return Promise.reject(Object.assign(new Error('No app is running.'), { code: 'no-app' }));
    return this.call('pluginQuery', { query, args, power });
  }
  invokeMethod(args = {}) {
    if (!this.worker) return Promise.reject(Object.assign(new Error('No app is running.'), { code: 'no-app' }));
    return this.call('invokeMethod', args);
  }
  methodHook(args = {}) {
    if (!this.worker) return Promise.reject(Object.assign(new Error('No app is running.'), { code: 'no-app' }));
    return this.call('methodHook', args);
  }
  setNetworkRoutes(rules = []) {
    if (this.worker) this.post('setNetworkRoutes', { rules });
  }
  setHarReplay(config = null) {
    if (!this.worker) return Promise.resolve(null);
    return this.call('setHarReplay', config);
  }
  harReplayStatus() {
    if (!this.worker) return Promise.resolve(null);
    return this.call('harReplayStatus');
  }
  netRouteDecision(args = {}) {
    if (this.worker) this.post('netRouteDecision', args);
  }
  codeService(op, args = {}) {
    if (!this.worker) return Promise.reject(Object.assign(new Error('No app is running.'), { code: 'no-app' }));
    return this.call('codeService', { op, args });
  }
  debugOp(op, args = {}) {
    if (!this.worker) return Promise.reject(Object.assign(new Error('No app is running.'), { code: 'no-app' }));
    return this.call('debugOp', { op, args });
  }
  setAdsConfig(config) {
    if (!this.worker) return Promise.resolve(null);
    return this.call('setAdsConfig', { config });
  }
  triggerAdsAction(action = {}) {
    if (!this.worker) return Promise.resolve({ ok: false, reason: 'No app is running.' });
    return this.call('triggerAdsAction', action);
  }
  appStorage(payload = {}) {
    if (!this.worker) return Promise.resolve(null);
    return this.call('appStorage', payload);
  }
  setPluginPower(level) {
    this._pluginPower = level;
    if (this.worker) this.post('setPluginPower', { level });
  }
  pluginPowerStatus() {
    if (!this.worker) return Promise.resolve(null);
    return this.call('pluginPowerStatus');
  }
  /**
   * Stop: the Worker is asked to stop (a flag on a SharedArrayBuffer when the page is cross-origin isolated, and always a message the Worker answers between slices of instructions).
   * A Worker that does not answer within `graceMs` (a host function that waits for long, a runaway loop of the engine itself) is terminated; `lastStop` says which path ran.
   */
  /**
   * `keep` (the keepworker flag, on by default): a Worker that answered the stop is asked to release the run (`reset`: guest memory, process, threads, bridge, timers,
   * transports, prompts, every per-run global) and is kept for the next Run of the same app and build (beginRun). A Worker that does not answer the reset within
   * `graceMs`, refuses it, or ran a crash or an error is terminated as without the flag; `lastKeep` says why.
   */
  async stop({ graceMs = 1500, keep = false } = {}) {
    if (!this.worker) return;
    const worker = this.worker; let how = 'message', kept = false;
    try {
      if (this.stopFlag) { try { Atomics.store(this.stopFlag, 0, 1); how = 'atomics'; } catch { /* not writable: the message alone */ } }
      const answered = await Promise.race([this.call('stop').then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), graceMs))]);
      if (!answered) { how = 'terminate'; this.unfit ??= 'the previous Worker did not answer Stop within the grace period and was terminated'; }
      else if (keep && !this.unfit && this.keepRun) {   // keepRun: this Worker's run was begun with the flag on (beginRun); one begun without it is not kept
        const r = await Promise.race([this.call('reset').catch((error) => ({ ok: false, why: error?.message ?? String(error) })), new Promise((resolve) => setTimeout(() => resolve({ ok: false, why: `no answer within ${graceMs} ms` }), graceMs))]);
        if (r?.ok) { kept = true; this.kept = { url: this.spawnedUrl, appKey: this.appKey ?? null, runs: this.workerRuns ?? 1, released: r.released ?? null }; }
        else this.unfit ??= `the previous Worker could not release its run (${r?.why ?? 'no answer'})`;
      }
    } finally {
      this.lastStop = how; this.stopFlag = null;
      if (!kept) { worker.terminate(); if (this.worker === worker) this.worker = null; this.prewarmed = null; this.freshWhy = keep ? (this.unfit ?? (this.keepRun ? 'the previous Worker was not kept' : null)) : null; this.kept = null; this.keepRun = false; }
      for (const { reject } of this.pending.values()) reject(new Error('stopped')); this.pending.clear();
    }
    if (how === 'terminate') {   // the Worker could send no report: the exit carries the last heartbeat snapshot, and says since when the Worker did not answer
      const stall = this.stallOf();
      this.emit('exit', { reason: 'stopped', terminated: true, stall, steps: stall?.beat?.instructions, wallMs: stall?.beat?.t, message: `Stopped: ${stall ? stallSentence(stall) : 'the engine Worker did not answer within the grace period'}; it was terminated` });
    }
  }
  /** Where the Worker is now, from its heartbeat: { beat (the last snapshot, or null), loopSilentMs (since its message loop last posted), beatSilentMs (since any snapshot) }; null before a run. */
  stallOf(now = performance.now()) {
    if (!this.worker && !this.lastBeat) return null;
    return { beat: this.lastBeat?.data ?? null, loopSilentMs: Math.round(now - (this.lastLoopAt ?? now)), beatSilentMs: this.lastBeat ? Math.round(now - this.lastBeat.at) : null };
  }
  /**
   * keepworker: called by the page before each Run of the binary engine with the flag on. Reuses the Worker kept by the last stop() when it is the same app (`appKey`) and the
   * same Worker URL (lab build ?b= and ?engine-query=) and nothing marked it unfit; otherwise terminates it. Returns { reused, run, why, text } ("reused (run N)" / "fresh (why)").
   */
  /** A Worker kept by stop({ keep }) when the flag has since been switched off: terminated, so the Run starts fresh as without the flag. */
  dropKept() { if (this.worker && this.kept) { this.worker.terminate(); this.worker = null; this.kept = null; } }
  /**
   * Starts the Worker ahead of the first Run while the page is idle (app.mjs, ?engine-query=prewarm=0 to keep it off): its modules are fetched, compiled and
   * evaluated now (op `preload`: the engine's runtime modules too), not after the visitor picks an app; nothing of a run starts. The Run that comes next takes it
   * as the fresh Worker it would have spawned (beginRun, call) when its URL is the same; any other is terminated there. Returns whether one was started.
   */
  // `args`: what the Worker may read ahead (worker.mjs preload: { systemImageManifest }, the core part of the system image's manifest the site serves)
  prewarm(args = {}) {
    if (this.worker || !this.url) return false;
    this.#spawn(); this.prewarmed = this.spawnedUrl; this.worker.postMessage({ op: 'preload', args }); return true;
  }
  warmSystem(args = {}) {
    if (!this.worker || !this.prewarmed) return false;
    this.worker.postMessage({ op: 'warmSystem', args }); return true;
  }
  stopWarm() {
    if (!this.worker) return;
    try { this.worker.postMessage({ op: 'stopWarm' }); } catch {}
  }
  memoryTrim({ aggressive = false } = {}) {
    if (!this.worker) return Promise.resolve({ ok: false });
    return this.call('memoryTrim', { aggressive: aggressive === true }).catch(() => ({ ok: false }));
  }
  /** A Worker started by prewarm() that no Run has taken yet, for the URL a Run would spawn now; otherwise it is terminated (nothing of it is reused). */
  #takePrewarmed(url) {
    if (!this.worker || !this.prewarmed) return false;
    const fit = this.prewarmed === url && !this.unfit && !this.kept; this.prewarmed = null;
    if (fit) { this.lastMessageAt = performance.now(); return true; }
    this.worker.terminate(); this.worker = null; this.unfit = null; for (const { reject } of this.pending.values()) reject(new Error('stopped')); this.pending.clear();
    return false;
  }
  /** Before a Run that does not keep its Worker (keepworker off): a prewarmed Worker of another URL is not used. */
  takePrewarmed() { return this.#takePrewarmed(`${this.url}${this.urlSearch ?? ''}`); }
  beginRun({ appKey }) {
    const url = `${this.url}${this.urlSearch ?? ''}`; let why = null;
    this.nextInputSeq = 0;
    if (this.prewarmed && this.#takePrewarmed(url)) {   // the prewarmed Worker, never run: this Run's fresh Worker, said as for one spawned now
      why = this.freshWhy ?? 'the first Run with keepworker on';
      this.freshWhy = null; this.kept = null; this.appKey = appKey ?? null; this.keepRun = true; this.workerRuns = 1;
      return { reused: false, run: 1, why, text: `fresh (${why})` };
    }
    if (this.worker) {
      const k = this.kept;
      why = !k ? 'the previous Run was not released through Stop' : this.unfit ? this.unfit : k.url !== url ? 'the lab build or the engine query changed' : !appKey || k.appKey !== appKey ? 'a different app' : null;
      if (why) { this.worker.terminate(); this.worker = null; for (const { reject } of this.pending.values()) reject(new Error('stopped')); this.pending.clear(); }
    } else why = this.freshWhy ?? 'the first Run with keepworker on';
    this.freshWhy = null; this.kept = null; this.appKey = appKey ?? null; this.keepRun = true;
    if (why) { this.workerRuns = 1; this.lastMessageAt = performance.now(); return { reused: false, run: 1, why, text: `fresh (${why})` }; }
    this.workerRuns = (this.workerRuns ?? 1) + 1; this.lastMessageAt = performance.now();   // the watchdog counts from this Run, not from the last message of the previous one
    return { reused: true, run: this.workerRuns, why: null, text: `reused (run ${this.workerRuns})` };
  }
}

// ---- the heartbeat as text (the page's freeze notice, the terminate exit, the diagnostics summary) ---------------------------------------------------------
const fmtN = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} G` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : String(n));
const sec = (ms) => `${(ms / 1000).toFixed(1)} s`;
/** One sentence: "the engine Worker stopped answering 12.3 s into the run (14:02:11) after 1.20 G instructions; no answer for 9.8 s; while its heartbeat still came: the guest ran ...". */
export function stallSentence({ beat, loopSilentMs, beatSilentMs }) {
  if (!beat) return `the engine Worker did not answer for ${sec(loopSilentMs)} and had sent no heartbeat (it never reached the run, or it is an older Worker)`;
  const since = Math.max(0, (beat.t ?? 0) - Math.max(0, loopSilentMs - (beatSilentMs ?? 0)));
  const clock = beat.wall ? new Date(beat.wall - Math.max(0, loopSilentMs - (beatSilentMs ?? 0))).toLocaleTimeString('en-GB') : null;
  const still = beatSilentMs !== null && beatSilentMs < 3000 && loopSilentMs >= 3000;
  return `the engine Worker stopped answering ${sec(since)} into the run${clock ? ` (${clock})` : ''}${typeof beat.instructions === 'number' ? ` after ${fmtN(beat.instructions)} instructions` : ''}; no answer for ${sec(loopSilentMs)}`
    + (still ? `; its heartbeat still came from inside a synchronous path (${beat.via === 'wait' ? 'a wait the lab drives itself' : 'the guest running'}), so the Worker is busy, not dead` : beatSilentMs !== null ? `; no heartbeat either for ${sec(beatSilentMs)} (a JavaScript path that runs no guest instruction: a host function, a compile, or the Worker died)` : '');
}
/** The last snapshot as lines (the freeze notice in the trace, the summary's RESULT and sections). */
export function stallLines(stall) {
  const b = stall?.beat; if (!b) return [];
  const L = [`last known (${b.via === 'loop' ? 'from its message loop' : b.via === 'fetch' ? 'just before a synchronous fetch' : b.via === 'wait' ? 'from a wait the lab drove synchronously' : 'from the guest\'s heartbeat'}, ${sec(b.t ?? 0)} into the run): phase ${b.phase ?? '?'}; ${typeof b.instructions === 'number' ? `${fmtN(b.instructions)} instructions` : 'instructions unknown'}${typeof b.rate === 'number' ? `, ${fmtN(b.rate)}/s` : ''}${typeof b.translated === 'number' && b.instructions ? `, ${Math.min(100, Math.round((100 * b.translated) / b.instructions))}% translated` : b.tier === null ? ', interpreter only' : ''}; ${b.threads ?? '?'} threads${b.states ? ` (${b.states.running ?? 0} running, ${b.states.runnable ?? 0} runnable, ${b.states.waiting ?? 0} waiting)` : ''}; frames ${b.frames ?? 0}`];
  if (b.at?.pc) L.push(`  at: ${b.at.thread ?? 'a thread'} in ${b.at.pc}${b.at.nested ? ` (${b.at.nested} call${b.at.nested === 1 ? '' : 's'} deep from the lab)` : ''}`);
  if (b.syncWait) L.push(`  synchronous wait in progress: ${b.syncWait.thread ?? 'a thread'} waits on ${b.syncWait.what ?? '?'} inside a call the lab made into guest code, for ${sec(b.syncWait.forMs ?? 0)}${b.syncWait.depth > 1 ? ` (${b.syncWait.depth} such waits nested)` : ''}; the lab runs the other threads itself meanwhile and does not return to the Worker's message loop`);
  if (b.fetching) L.push(`  a synchronous fetch of the system image was in progress: ${b.fetching.path} (${(b.fetching.size / 1048576).toFixed(2)} MiB); the Worker waits for the network there`);
  if (b.fetched) L.push(`  a synchronous fetch had just ended: ${b.fetched.path} (${(b.fetched.size / 1048576).toFixed(2)} MiB, ${b.fetched.ms} ms)`);
  if (b.initializer) L.push(`  initializers running: ${b.initializer}`);
  if (b.api) L.push(`  expensive call in progress: ${b.api.api}${b.api.detail ? ` (${b.api.detail})` : ''} on ${b.api.thread}, ${fmtN(b.api.instructions)} instructions so far`);
  if (b.recentLab?.length) L.push(`  last lab functions called: ${b.recentLab.join(', ')}`);
  if (b.tier) L.push(`  translation: ${b.tier.regions} regions, ${b.tier.failed} failed, ${b.tier.compileMs} ms compiling${b.tier.queued ? `, ${b.tier.queued} queued` : ''}`);
  if (b.profile?.top?.length) L.push(`  profile so far (${b.profile.samples} samples): ${b.profile.top.map((f) => `${f.function} ${b.profile.samples ? Math.round((100 * f.samples) / b.profile.samples) : 0}%`).join('; ')}`);
  if (b.error) L.push(`  ${b.error}`);
  return L;
}
/** The threads of the last snapshot as lines (the summary's Threads section when the Worker sent no report). */
export function stallThreadLines(stall) {
  const b = stall?.beat; if (!b?.list?.length) return [];
  return [`threads at the last heartbeat (${b.threads}${b.list.length < b.threads ? `, ${b.list.length} shown` : ''}; the Worker sent no report):`, ...b.list.map((t) => `  ${t.thread}: ${t.state}${t.what ? ` on ${t.what}` : ''}${t.nested ? `, ${t.nested} call${t.nested === 1 ? '' : 's'} deep from the lab` : ''}; ${t.steps} instructions; pc ${t.pc ?? '?'}`)];
}

/** What the binary engine needs that the page cannot find yet, by name (used while ./engines/binary/worker.mjs does not exist). */
export const BINARY_ENGINE_MISSING = Object.freeze([
  'the engine Worker (page/engines/binary/worker.mjs)',
  'the AArch64 CPU and memory (copy of the Android lab\'s src/arm64)',
  'the Mach-O / dyld loader',
  'libSystem and kernel services (HLE at the libSystem symbol boundary)',
  'the Objective-C runtime',
  'open implementations of Foundation, CoreFoundation, CoreGraphics, UIKit and QuartzCore',
  'a SwiftUI built for arm64-apple-ios with module name SwiftUI',
]);

export function createEngines(base = new URL('./engines/', import.meta.url), { workerFactory = null } = {}) {
  const binary = new WorkerEngine({ id: 'binary', label: 'binary engine', url: new URL('binary/worker.mjs', base).href, kind: 'binary', missingWhenAbsent: [...BINARY_ENGINE_MISSING], workerFactory });
  const sourceDev = new WorkerEngine({ id: 'source-dev', label: 'source-built module (development only)', url: new URL('source-dev/worker.mjs', base).href, kind: 'source-dev', workerFactory });
  return { binary, 'source-dev': sourceDev };
}
