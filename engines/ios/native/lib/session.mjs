// Headless Node.js session for iOS Browser Lab: runs the unmodified browser Worker (page/engines/binary/worker.mjs)
// inside a Node worker_threads Worker, driven through page/engine-api.mjs (WorkerEngine + workerFactory), with
// CanvasKit WebAssembly text metrics & PNG/JPEG/WebP rendering (zero Chromium, zero DOM).
// Per-session manager bridging the engine Worker, screen painter, and host ops.
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFile, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HttpError, badRequest, conflict, notFound, timeoutError } from './errors.mjs';
import { hostDeviceMemory, workerHeapMb } from './memory.mjs';
import { createScreenPainter } from './screen.mjs';

const DEFAULT_PAGE_DIR = path.resolve(fileURLToPath(new URL('../../../web', import.meta.url)));
const VM_WORKER_URL = new URL('./vm-worker.mjs', import.meta.url);
const LOG_RING = 5000, NET_RING = 2000, TRACE_RING = 4000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function walkFolderFiles(rootDir) {
  const out = [];
  const baseName = path.basename(rootDir);
  async function walk(cur, relPrefix) {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(cur, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(full, rel);
      } else if (e.isFile()) {
        const st = await stat(full);
        out.push({
          path: `${baseName}/${rel}`,
          file: {
            size: st.size,
            arrayBuffer: async () => {
              const b = await readFile(full);
              return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
            },
          },
        });
      }
    }
  }
  await walk(rootDir, '');
  return out;
}

const pageModulesCache = new Map();
export function loadPageModules(pageDir = DEFAULT_PAGE_DIR) {
  const root = path.resolve(pageDir);
  let p = pageModulesCache.get(root);
  if (p) return p;
  const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  p = Promise.all([
    imp('engine-api.mjs'),
    imp('devices.mjs'),
    imp('ios/bundle.mjs'),
    imp('ios/analyze.mjs'),
    imp('engines/source-dev/host/frame-codec.mjs'),
    imp('plugins/plugin-host.mjs'),
    imp('layout-panel.mjs'),
    imp('lib/host-map.js'),
    imp('ios/ipa-compat.mjs').catch(() => null),
  ]).then(([engineApi, devices, bundle, analyze, codec, pluginHost, layoutPanel, hostMap, ipaCompat]) => ({
    root,
    engineApi,
    devices,
    bundle,
    analyze,
    codec,
    pluginHost,
    layoutPanel,
    hostMap,
    ipaCompat,
  }));
  pageModulesCache.set(root, p);
  return p;
}

export class IosSession extends EventEmitter {
  constructor({
    id = randomUUID(),
    pageDir = DEFAULT_PAGE_DIR,
    canvaskitDir = null,
    painter = null,
    appDataDir = null,
    cacheDir = null,
    policy = {},
    limits = {},
    engineQuery = '',
    textMetrics = 'canvaskit',
    crossOriginIsolated = false,
    log = () => {},
  } = {}) {
    super();
    this.setMaxListeners(100);
    this.id = id;
    this.pageDir = path.resolve(pageDir);
    this.canvaskitDir = canvaskitDir ?? path.resolve(fileURLToPath(new URL('../vendor/canvaskit/0.42.0', import.meta.url)));
    this.painter = painter ?? createScreenPainter({ pageDir: this.pageDir, canvaskitDir: this.canvaskitDir });
    this.ownPainter = !painter;
    this.appDataDir = appDataDir;
    this.cacheDir = cacheDir;
    this.policy = { allowPrivateNetwork: false, allowedHosts: ['*'], ...policy };
    this.limits = { vmHeapMb: 2048, vmHeapMaxMb: 6144, loadTimeoutMs: 120000, operationTimeoutMs: 45000, ...limits };
    this.engineQuery = engineQuery;
    this.textMetricsMode = textMetrics;
    this.crossOriginIsolated = crossOriginIsolated === true;
    this.log = log;

    this.state = 'created';
    this.createdAt = Date.now();
    this.lastUsedAt = Date.now();
    this.mods = null;
    this.engine = null;
    this.settings = null;
    this.appInfo = null;
    this.loadedBundle = null;
    this.running = false;
    this.runSeq = 0;
    this.realFrames = 0;
    this.lastFrame = null;
    this.guestIdle = null;
    this.lastExit = null;
    this.lastReport = null;
    this.diagnostics = null;
    this.thrown = null;
    this.compat = null;
    this.relayOrigin = null;
    this.statusBarStyle = null;
    this.statusBarHidden = false;
    this.textFocus = null;
    this.cachedWindows = null;
    this.cachedRunSeq = -1;

    this.logs = [];
    this.logTotal = 0;
    this.netlog = new Map();
    this.netTotal = 0;
    this.traceLines = [];
    this.mocks = [];
    this.blocks = [];
    this.mockSeq = 1;
    this.blockSeq = 1;
    this.pendingResourceOps = new Set();
    this.signalWaiters = new Set();
    this.metrics = { loadMs: null, startMs: null, firstFrameMs: null, operations: 0 };
  }

  touch() { this.lastUsedAt = Date.now(); }

  _notifySignal() {
    if (!this.signalWaiters.size) return;
    const list = [...this.signalWaiters];
    this.signalWaiters.clear();
    for (const resolve of list) resolve();
  }

  _waitSignal(ms) {
    return new Promise((resolve) => {
      if (!(ms > 0)) { resolve(); return; }
      const done = () => { clearTimeout(timer); this.signalWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.signalWaiters.add(done);
    });
  }

  _trackResource(promise) {
    const p = Promise.resolve(promise).catch((err) => this.log('warn', `resource op failed: ${err?.message ?? err}`));
    this.pendingResourceOps.add(p);
    p.finally(() => this.pendingResourceOps.delete(p));
    return p;
  }

  async _flushResources() {
    while (this.pendingResourceOps.size > 0) {
      await Promise.all([...this.pendingResourceOps]);
    }
  }

  async _ensureInit() {
    if (this.mods && this.engine) return;
    this.mods = await loadPageModules(this.pageDir);
    if (!this.settings) {
      this.settings = this.mods.devices.sanitizeSettings({
        ...this.mods.devices.DEFAULT_SETTINGS,
        headlessRender: false,
        parallelThreads: this.crossOriginIsolated,
        systemImageWarm: false,
      });
    }
    const base = pathToFileURL(path.join(this.pageDir, 'engines/'));
    const heapMb = workerHeapMb(this.limits);
    const deviceMemory = hostDeviceMemory();

    const workerFactory = (url, opts) => {
      const thread = new Worker(VM_WORKER_URL, {
        workerData: {
          workerURL: String(url),
          pageDir: this.pageDir,
          canvaskitDir: this.canvaskitDir,
          appDataDir: this.appDataDir,
          cacheDir: this.cacheDir,
          deviceMemory,
          allowPrivateNetwork: this.policy.allowPrivateNetwork === true,
          textMetrics: this.textMetricsMode,
          crossOriginIsolated: this.crossOriginIsolated,
        },
        resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: 64, stackSizeMb: 16 },
        execArgv: [],
        name: `ios-vm:${this.id.slice(0, 8)}:${opts?.name ?? 'binary'}`,
        stdout: true,
        stderr: true,
      });
      thread.stdout.on('data', (chunk) => this.log('stdout', String(chunk).trimEnd()));
      thread.stderr.on('data', (chunk) => this.log('stderr', String(chunk).trimEnd()));
      const adapter = {
        onmessage: null,
        onerror: null,
        postMessage: (data, transfer) => thread.postMessage(
          data,
          Array.isArray(transfer) ? transfer.filter((x) => x instanceof ArrayBuffer || (typeof MessagePort !== 'undefined' && x instanceof MessagePort)) : undefined,
        ),
        terminate: () => { adapter.terminated = true; thread.terminate().catch(() => {}); },
      };
      thread.on('message', (data) => {
        if (data?.type === '__ready') return;
        if (data?.type === '__fatal') {
          this.log('error', `session ${this.id}: ${data.message}`);
          adapter.onerror?.({ message: data.message });
          return;
        }
        adapter.onmessage?.({ data });
      });
      thread.on('error', (error) => {
        const oom = error?.code === 'ERR_WORKER_OUT_OF_MEMORY';
        const message = oom ? `Worker memory exhausted (limit ${heapMb} MiB)` : String(error?.message ?? error);
        this.log('warn', `session ${this.id}: ${message}`);
        adapter.onerror?.({ message, error });
      });
      thread.on('exit', (code) => {
        if (!adapter.terminated && this.state !== 'closed' && this.running) {
          this.running = false;
          this.state = 'crashed';
          this.lastExit = { reason: 'crash', code, message: `Engine worker exited unexpectedly (code ${code})` };
          this._notifySignal();
          this.emit('exit', this.lastExit);
        }
      });
      return adapter;
    };

    const engines = this.mods.engineApi.createEngines(base, { workerFactory });
    this.engine = engines.binary;
    if (this.engineQuery) {
      this.engine.urlSearch = this.engineQuery.startsWith('?') ? this.engineQuery : `?${this.engineQuery}`;
    }

    this._bindEngineEvents();
  }

  _updateStatusBarFromFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.statusBar && typeof frame.statusBar === 'object') {
      const rawStyle = frame.statusBar.style;
      if (rawStyle !== undefined) {
        this.statusBarStyle = rawStyle === 'lightContent' ? 'light' : rawStyle === 'darkContent' ? 'dark' : rawStyle;
      }
      if ('hidden' in frame.statusBar) {
        this.statusBarHidden = !!frame.statusBar.hidden;
      }
    }
    if ('statusBarStyle' in frame) this.statusBarStyle = frame.statusBarStyle;
    if ('statusBarHidden' in frame) this.statusBarHidden = !!frame.statusBarHidden;
  }

  _bindEngineEvents() {
    const eng = this.engine;
    eng.on('frame', (frame) => {
      if (frame && (frame.binary || frame.rawJson) && !frame.headless) {
        try { this.mods?.codec?.decodeFrameInPlace?.(frame); } catch { /* ignore */ }
      }
      this._updateStatusBarFromFrame(frame);
      if (frame?.launchScreen) {
        if (!this.lastFrame) this.lastFrame = frame;
        return;
      }
      this.lastFrame = frame;
      this.realFrames++;
      if (this.metrics.firstFrameMs === null && this._startT0) {
        this.metrics.firstFrameMs = +(performance.now() - this._startT0).toFixed(1);
      }
      this._notifySignal();
      this.emit('frame', { frames: this.realFrames, width: frame.width, height: frame.height, headless: !!frame.headless });
    });
    eng.on('imagebitmap', (b) => {
      this._trackResource(this.painter.setImageBitmap(b));
    });
    eng.on('bitmap', (b) => {
      this._trackResource(this.painter.setRuntimeBitmap(b));
    });
    eng.on('font', (f) => {
      this._trackResource(this.painter.handleFont(f));
    });
    eng.on('idle', (info) => {
      this.guestIdle = {
        idle: true,
        frames: info?.frames ?? this.realFrames,
        inputSeq: info?.inputSeq ?? 0,
        framedInputSeq: info?.framedInputSeq ?? 0,
        animating: !!info?.animating,
        lifecycle: info?.lifecycle ?? null,
      };
      this._notifySignal();
    });
    eng.on('textinput', (ev) => {
      if (ev?.op === 'focus') this.textFocus = { id: ev.id, rect: ev.rect, options: ev.options ?? {}, text: ev.text ?? '' };
      else if (ev?.op === 'blur' && (!this.textFocus || this.textFocus.id === ev.id)) this.textFocus = null;
      this._notifySignal();
    });
    eng.on('statusbar', (sb) => {
      if (sb?.style !== undefined) this.statusBarStyle = sb.style;
      if (sb?.hidden !== undefined) this.statusBarHidden = !!sb.hidden;
    });
    eng.on('log', (entry) => {
      const list = Array.isArray(entry) ? entry : [entry];
      for (const item of list) {
        const rec = { seq: ++this.logTotal, ...item };
        this.logs.push(rec);
        if (this.logs.length > LOG_RING) this.logs.shift();
      }
      this.emit('log', list);
    });
    eng.on('network', (entry) => {
      const id = entry?.id ?? `net-${++this.netTotal}`;
      const prev = this.netlog.get(id);
      const merged = prev ? { ...prev, ...entry, id } : { seq: ++this.netTotal, ...entry, id };
      this.netlog.set(id, merged);
      if (this.netlog.size > NET_RING) {
        const firstKey = this.netlog.keys().next().value;
        this.netlog.delete(firstKey);
      }
      this.emit('network', [merged]);
    });
    eng.on('trace', (line) => {
      const lines = Array.isArray(line) ? line : [String(line)];
      for (const l of lines) {
        this.traceLines.push(l);
        if (this.traceLines.length > TRACE_RING) this.traceLines.shift();
      }
    });
    eng.on('diagnostics', (d) => { this.diagnostics = d; this.emit('diagnostics', d); });
    eng.on('report', (r) => { this.lastReport = r; this.emit('report', r); });
    eng.on('thrown', (t) => { this.thrown = t; this.emit('thrown', t); });
    eng.on('orientation-request', (d) => {
      const want = d?.raw === 3 || d?.raw === 4 ? 'landscape' : 'portrait';
      if (this.settings && this.settings.orientation !== want) {
        this.settings = this.mods.devices.sanitizeSettings({ ...this.settings, orientation: want });
        this._pushEnvironment();
      }
      this.emit('orientation-request', { ...d, orientation: want });
    });
    eng.on('webview', (m) => { this.emit('webview', m); });
    eng.on('openurl', (m) => { this.emit('openurl', m); });
    eng.on('notification', (n) => { this.emit('notification', n); });
    eng.on('exit', (e) => {
      this.running = false;
      this.lastExit = e;
      this.state = e?.reason === 'crash' || e?.reason === 'error'
        ? 'crashed'
        : e?.reason === 'exit'
          ? 'exited'
          : 'stopped';
      this._notifySignal();
      this.emit('exit', e);
    });
    // Server-side non-interactive defaults (never hang waiting for a human dialog):
    // Note: worker.mjs emits 'permission-prompt' (not 'permission'); subscribe to both for safety.
    const onPermissionPrompt = (p) => {
      if (!p || p.id === undefined) return;
      const ev = { ...p, handled: false };
      this.emit('permission-prompt', ev);
      if (!ev.handled) eng.permissionAnswer({ id: p.id, value: 'denied', once: true });
    };
    eng.on('permission-prompt', onPermissionPrompt);
    eng.on('permission', onPermissionPrompt);
    eng.on('webauth', (w) => { if (w?.id !== undefined) eng.webAuthAnswer({ id: w.id, url: null }); });
    eng.on('share', (s) => { if (s?.id !== undefined) eng.shareAnswer({ id: s.id, completed: false }); });
  }

  /** Prewarms the Worker and CanvasKit ahead of loadApp (optional). */
  async prewarm() {
    await this._ensureInit();
    await this.painter.warmup();
    this.engine.prewarm({});
  }

  /** Loads an .ipa, zipped .app, .app directory, or raw arm64 Mach-O executable, analyzes it, and optionally starts it. */
  async load(input, { fileName = 'app.ipa', config = {}, launch = true, waitFrame = false, allowCleanExit = false, timeoutMs = 120000 } = {}) {
    this.touch();
    await this._ensureInit();
    const t0 = performance.now();

    if (this.running) await this.stop({ keep: false });
    await this.painter.resetResources();

    let bundle, rawBytes = null, folderFiles = null;
    if (typeof input === 'string') {
      const resolved = path.resolve(input);
      const st = await stat(resolved);
      if (st.isDirectory()) {
        folderFiles = await walkFolderFiles(resolved);
        bundle = this.mods.bundle.bundleFromFiles(folderFiles, { name: path.basename(resolved), size: 0 });
      } else {
        const buf = await readFile(resolved);
        rawBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const displayName = path.basename(resolved);
        bundle = this.mods.bundle.isMachO(rawBytes)
          ? this.mods.bundle.bundleFromExecutable(rawBytes, displayName)
          : this.mods.bundle.bundleFromZip(rawBytes, { name: displayName, size: rawBytes.length });
      }
    } else if (input instanceof Uint8Array || Buffer.isBuffer(input)) {
      rawBytes = input instanceof Uint8Array ? input : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      const displayName = fileName || 'app.ipa';
      bundle = this.mods.bundle.isMachO(rawBytes)
        ? this.mods.bundle.bundleFromExecutable(rawBytes, displayName)
        : this.mods.bundle.bundleFromZip(rawBytes, { name: displayName, size: rawBytes.length });
    } else {
      throw badRequest('load requires a file path (.ipa / .zip / .app directory / Mach-O) or Uint8Array');
    }

    const info = await this.mods.analyze.analyzeBundle(bundle);
    this.compat = this.mods.ipaCompat?.analyzeIpaCompatibility?.(info) ?? null;
    if (!info.canRun) {
      const reasons = (info.refusals ?? []).map((r) => `${r.code}: ${r.message}`).join('; ');
      throw new HttpError(422, 'app-refused', `${info.displayName ?? bundle.name} cannot be run: ${reasons || 'refused'}`, { refusals: info.refusals });
    }

    // Apply initial config over defaults
    if (config && typeof config === 'object') {
      this._applyConfig(config);
    }

    this.appInfo = info;
    this.loadedBundle = { bundle, rawBytes, folderFiles };
    await this._sendLoadToWorker();
    this.metrics.loadMs = +(performance.now() - t0).toFixed(1);
    this.state = 'loaded';

    if (launch) {
      await this.start();
      if (waitFrame) await this.waitFrame({ timeoutMs, allowCleanExit });
    }
    return this.status();
  }

  async _sendLoadToWorker() {
    const { bundle, rawBytes } = this.loadedBundle;
    if (bundle.archive && rawBytes) {
      const copy = rawBytes.slice();
      await this.engine.loadApp({
        info: this.appInfo,
        archive: { bytes: copy, prefix: bundle.archive.prefix, keep: false },
      }, [copy.buffer]);
    } else {
      const paths = bundle.paths();
      const files = [];
      const transfer = [];
      for (const p of paths) {
        const bytes = (await bundle.read(p)).slice();
        files.push({ path: p, bytes });
        transfer.push(bytes.buffer);
      }
      await this.engine.loadApp({ info: this.appInfo, files }, transfer);
    }
  }

  _applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    const normalized = { ...cfg };
    if (normalized.darkTheme !== undefined && normalized.dark === undefined) normalized.dark = !!normalized.darkTheme;
    if (typeof normalized.appearance === 'string' && normalized.dark === undefined) {
      normalized.dark = normalized.appearance.toLowerCase() === 'dark';
    }
    if (normalized.tolerateMissing !== undefined && normalized.tolerate === undefined) {
      normalized.tolerate = normalized.tolerateMissing === true || normalized.tolerateMissing === 'report' ? 'report' : 'off';
    }
    if (typeof normalized.tolerate === 'boolean') {
      normalized.tolerate = normalized.tolerate ? 'report' : 'off';
    }
    if (typeof normalized.dynamicType === 'string' && this.mods?.devices?.DYNAMIC_TYPE) {
      const idx = this.mods.devices.DYNAMIC_TYPE.findIndex((d) => d.id.toLowerCase() === normalized.dynamicType.toLowerCase());
      if (idx >= 0) normalized.dynamicType = idx;
    }
    if (Number.isFinite(Number(normalized.fontScale)) && normalized.dynamicType === undefined) {
      const fs = Number(normalized.fontScale);
      const stops = [0.82, 0.88, 0.94, 1.0, 1.12, 1.24, 1.35, 1.5, 1.65, 1.85, 2.1, 2.35];
      let best = 3, bestDist = Infinity;
      for (let i = 0; i < stops.length; i++) {
        const d = Math.abs(stops[i] - fs);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      normalized.dynamicType = best;
    }
    if (Array.isArray(normalized.launchArgs)) {
      normalized.launchArgs = normalized.launchArgs.map((a) => (/\s/.test(String(a)) ? `"${String(a)}"` : String(a))).join(' ');
    }
    if (typeof normalized.connectivity === 'string') {
      normalized.network = { ...(normalized.network && typeof normalized.network === 'object' ? normalized.network : {}), connectivity: normalized.connectivity };
    }
    if (normalized.relayOrigin !== undefined || normalized.network?.relayOrigin !== undefined) {
      this.relayOrigin = normalized.network?.relayOrigin ?? normalized.relayOrigin ?? null;
    }

    const next = structuredClone(this.settings);
    const merge = (target, source) => {
      if (!source || typeof source !== 'object') return;
      for (const [k, v] of Object.entries(source)) {
        if (!(k in target)) continue;
        if (target[k] && typeof target[k] === 'object' && !Array.isArray(target[k]) && v && typeof v === 'object' && !Array.isArray(v)) {
          merge(target[k], v);
        } else {
          target[k] = v;
        }
      }
    };
    merge(next, normalized);
    if (Array.isArray(normalized.hostMap)) next.network.hostMap = this.mods.hostMap.sanitizeHostMap(normalized.hostMap);
    this.settings = this.mods.devices.sanitizeSettings(next);
    if (Array.isArray(normalized.endpointMocks)) {
      this.mocks = normalized.endpointMocks.map((m) => ({ id: m.id ?? `mock-${this.mockSeq++}`, enabled: m.enabled !== false, ...m }));
    }
    if (Array.isArray(normalized.blockedCalls)) {
      this.blocks = normalized.blockedCalls.map((b) => ({ id: b.id ?? `block-${this.blockSeq++}`, enabled: b.enabled !== false, ...b }));
    }
  }

  _deviceConfig() {
    const dc = this.mods.devices.deviceConfigFor(this.settings);
    dc.headlessRender = this.settings.headlessRender === true;
    dc.network = {
      ...dc.network,
      ...(this.relayOrigin ? { relayOrigin: this.relayOrigin } : {}),
      mocks: this.mocks.filter((m) => m.enabled !== false),
      blocks: this.blocks.filter((b) => b.enabled !== false),
    };
    return dc;
  }

  _pushEnvironment() {
    if (!this.engine?.worker || !this.running) return;
    const dc = this._deviceConfig();
    this.engine.setDevice(dc);
    this.engine.setEnvironment({
      appearance: dc.appearance,
      dynamicType: dc.dynamicType,
      locale: dc.locale,
      language: dc.language,
      region: dc.region,
      timeZone: dc.timeZone,
      hour24: dc.hour24,
      reduceMotion: dc.reduceMotion,
      battery: dc.battery,
      network: dc.network,
    });
  }

  async start() {
    this.touch();
    if (!this.loadedBundle) throw conflict('no-app', 'No app is loaded (call load first)');
    if (this.running) throw conflict('already-running', 'The app is already running');
    this.runSeq++;
    this.realFrames = 0;
    this.lastFrame = null;
    this.guestIdle = null;
    this.lastExit = null;
    this.lastReport = null;
    this.diagnostics = null;
    this.textFocus = null;
    this.statusBarStyle = null;
    this.statusBarHidden = false;
    this.cachedWindows = null;
    this.metrics.firstFrameMs = null;
    this._startT0 = performance.now();

    const dc = this._deviceConfig();
    this.running = true;
    this.state = 'running';
    await this.engine.start(dc);
    this.metrics.startMs = +(performance.now() - this._startT0).toFixed(1);
    return this.status();
  }

  async relaunch(config = null) {
    this.touch();
    if (!this.loadedBundle) throw conflict('no-app', 'No app is loaded');
    if (config) this._applyConfig(config);
    await this.stop({ keep: false });
    await this.painter.resetResources();
    await this._sendLoadToWorker();
    return this.start();
  }

  async stop({ keep = false, graceMs = 1500 } = {}) {
    this.running = false;
    if (this.engine?.worker) {
      await this.engine.stop({ graceMs, keep });
    }
    this.state = 'stopped';
  }

  async close() {
    this.state = 'closed';
    this.running = false;
    try { await this.engine?.stop({ graceMs: 1000, keep: false }); } catch { /* ignore */ }
    if (this.ownPainter) {
      try { await this.painter.dispose(); } catch { /* ignore */ }
    } else {
      try { await this.painter.resetResources(); } catch { /* ignore */ }
    }
    this._notifySignal();
  }

  // ---- Waiting & settling ----

  async waitFrame({ after = null, timeoutMs = 30000, settleMs = 0, allowCleanExit = false } = {}) {
    this.touch();
    const until = Date.now() + Math.max(0, timeoutMs);
    const has = () => !!(this.lastFrame && !this.lastFrame.launchScreen && (after === null || this.realFrames > after));
    while (!has() && this.running && Date.now() < until) {
      await this._waitSignal(Math.min(100, until - Date.now()));
    }
    if (!has()) {
      if (!this.running) {
        if (allowCleanExit && this.lastExit?.reason === 'exit' && (this.lastExit?.code === 0 || this.lastExit?.code === undefined)) {
          return {
            ready: false,
            exited: true,
            exitCode: this.lastExit?.code ?? 0,
            frames: this.realFrames,
            exit: this.lastExit,
          };
        }
        const msg = this.lastExit?.message ?? 'the app exited before producing a frame';
        throw new HttpError(422, 'app-exited', msg, { exit: this.lastExit });
      }
      throw timeoutError(`Timed out after ${timeoutMs} ms waiting for frame`);
    }
    if (settleMs > 0) {
      let last = this.realFrames, lastAt = Date.now();
      while (Date.now() < until && this.running) {
        const remain = settleMs - (Date.now() - lastAt);
        if (remain <= 0) break;
        await this._waitSignal(Math.min(remain, until - Date.now()));
        if (this.realFrames !== last) { last = this.realFrames; lastAt = Date.now(); }
      }
    }
    return { ready: true, frames: this.realFrames, width: this.lastFrame.width, height: this.lastFrame.height };
  }

  async _afterInput(beforeFrames, { waitMs = 1500, settleMs = 120 } = {}) {
    const startAt = Date.now(), until = startAt + Math.max(0, waitMs);
    const targetSeq = this.engine?.nextInputSeq ?? 0;
    let last = this.realFrames, lastAt = startAt;
    if (waitMs > 0 && targetSeq > 0) {
      const phase1Until = until;
      let idleAt = 0;
      while (Date.now() < phase1Until && this.running) {
        if (this.realFrames !== last) { last = this.realFrames; lastAt = Date.now(); }
        const gi = this.guestIdle;
        if (gi && gi.inputSeq >= targetSeq && gi.idle) {
          if ((gi.framedInputSeq ?? 0) >= targetSeq) break;
          if (!gi.animating) {
            if (!idleAt) idleAt = Date.now();
            if (Date.now() - idleAt >= Math.min(Math.max(settleMs, 40), 120)) break;
          }
        }
        await this._waitSignal(Math.min(20, phase1Until - Date.now()));
      }
      if (settleMs > 0 && Date.now() < phase1Until && this.running) {
        const settleEnd = Math.min(phase1Until, Date.now() + settleMs);
        while (Date.now() < settleEnd && this.running) {
          if (this.realFrames !== last) {
            last = this.realFrames;
            lastAt = Date.now();
            if (this.realFrames > beforeFrames + 1) break;
          }
          const gi = this.guestIdle;
          if (gi && gi.inputSeq >= targetSeq && gi.idle && !gi.animating && this.realFrames > beforeFrames) {
            const remain = Math.min(settleMs, 24) - (Date.now() - lastAt);
            if (remain <= 0) break;
            await this._waitSignal(Math.min(remain, settleEnd - Date.now()));
          } else {
            const remain = settleEnd - Date.now();
            if (remain <= 0) break;
            await this._waitSignal(Math.min(20, remain));
          }
        }
      }
    }
    return { framesAfter: Math.max(0, this.realFrames - beforeFrames), frames: this.realFrames, running: this.running };
  }

  // ---- Screen reading: layout_bounds, view_tree, screenshot ----

  async _currentFrame({ forceRender = false } = {}) {
    if (!this.running) throw conflict('no-app', 'No app is running');
    if (forceRender && this.settings.headlessRender && this.lastFrame?.deferredBitmaps) {
      await this.engine.renderFrame();
      if (this.lastFrame) this.lastFrame.deferredBitmaps = false;
    }
    if (!this.lastFrame || this.lastFrame.launchScreen) throw conflict('no-frame', 'No frame has been produced yet');
    this.mods.codec.decodeFrameInPlace(this.lastFrame);
    return this.lastFrame;
  }

  async layoutBounds() {
    this.touch();
    this.metrics.operations++;
    const frame = await this._currentFrame({ forceRender: false });
    const elements = this.mods.pluginHost.layoutBoundsFromFrame(frame);
    return {
      screen: { width: frame.width, height: frame.height, unit: 'points' },
      frames: this.realFrames,
      elements: elements.map((item) => ({
        key: item.key,
        kind: item.kind,
        name: item.name,
        bounds: item.bounds,
        texts: item.texts,
        ...(item.testTag ? { testTag: item.testTag } : {}),
        ...(item.contentDescriptions?.length ? { contentDescriptions: item.contentDescriptions } : {}),
      })),
    };
  }

  async viewTree({ maxNodes = 800 } = {}) {
    this.touch();
    this.metrics.operations++;
    if (!this.running) throw conflict('no-app', 'No app is running');
    let tree;
    if (this.guestIdle?.lifecycle === 'SwiftUI (App.main)') {
      tree = { windows: [], scan: { scanned: 0, done: true, pages: 0, ms: 0, reused: true }, truncated: false };
    } else {
      if (this.cachedRunSeq !== this.runSeq) { this.cachedRunSeq = this.runSeq; this.cachedWindows = null; }
      tree = await this.mods.layoutPanel.fetchViewTree((q, a) => this.engine.pluginQuery(q, a), { known: this.cachedWindows });
      this.cachedWindows = (tree.windows ?? []).map((w) => w.handle).filter(Boolean);
    }
    const frame = this.lastFrame && !this.lastFrame.launchScreen ? this.lastFrame : null;
    if (frame) this.mods.codec.decodeFrameInPlace(frame);
    const rendered = frame ? this.mods.layoutPanel.renderedHierarchyOf(frame, null, maxNodes) : [];
    return { windows: tree.windows ?? [], scan: tree.scan, truncated: !!tree.truncated, rendered };
  }

  async _findElement({ elementKey, key, text }) {
    const lb = await this.layoutBounds();
    const wantedKey = elementKey ?? key;
    if (wantedKey) {
      const hit = lb.elements.find((e) => e.key === wantedKey);
      if (!hit) throw notFound(`Element "${wantedKey}" not found`, 'element-not-found');
      return hit;
    }
    if (text) {
      const exact = lb.elements.find((e) => (e.texts ?? []).some((t) => t === text) || e.testTag === text);
      if (exact) return exact;
      const sub = lb.elements.find((e) => (e.texts ?? []).some((t) => t.includes(text)));
      if (sub) return sub;
      throw notFound(`Element with text "${text}" not found`, 'element-not-found');
    }
    throw badRequest('Specify x/y, elementKey, or text');
  }

  async screenshot({
    maxWidth = null,
    format = 'png',
    quality = 0.85,
    crop = null,
    elementKey = null,
    text = null,
    padding = 0,
    statusBar = true,
    waitFrame = false,
    timeoutMs = 15000,
    settleMs = 0,
  } = {}) {
    this.touch();
    this.metrics.operations++;
    if (waitFrame) await this.waitFrame({ timeoutMs, settleMs });
    const frame = await this._currentFrame({ forceRender: true });
    await this._flushResources();

    let targetCrop = crop;
    let element = null;
    if (!targetCrop && (elementKey || text)) {
      element = await this._findElement({ elementKey, text });
      targetCrop = element.bounds;
    }

    const geometry = this.mods.devices.geometryFor(this.settings);
    const result = await this.painter.paintFrame(frame, {
      geometry,
      settings: this.settings,
      statusBar,
      statusBarStyle: this.statusBarStyle,
      statusBarHidden: this.statusBarHidden,
      maxWidth,
      crop: targetCrop,
      padding,
      format,
      quality,
    });
    return { ...result, frames: this.realFrames, screen: { width: frame.width, height: frame.height, unit: 'points' }, ...(element ? { element } : {}) };
  }

  // ---- Input: tap, swipe, scroll, type ----

  async tap({ x, y, text, elementKey, holdMs = 60, waitMs = 1500, settleMs = 120 } = {}) {
    this.touch();
    this.metrics.operations++;
    if (!this.running) throw conflict('no-app', 'No app is running');
    let tx = x, ty = y, element = null;
    if (tx === undefined || ty === undefined) {
      element = await this._findElement({ elementKey, text });
      tx = (element.bounds.left + element.bounds.right) / 2;
      ty = (element.bounds.top + element.bounds.bottom) / 2;
    }
    const before = this.realFrames;
    const t0 = performance.now();
    const fastHeadless = !!(this.settings.headlessRender && holdMs <= 80);
    this.engine.pointer('down', tx, ty, t0);
    if (!fastHeadless) await sleep(holdMs);
    if (this.running) this.engine.pointer('up', tx, ty, fastHeadless ? t0 + holdMs : performance.now());
    const after = await this._afterInput(before, { waitMs, settleMs });
    return { x: tx, y: ty, ...(element ? { element: { key: element.key, texts: element.texts } } : {}), ...after };
  }

  async swipe({ fromX, fromY, toX, toY, durationMs = 240, waitMs = 1500, settleMs = 120 } = {}) {
    this.touch();
    this.metrics.operations++;
    if (!this.running) throw conflict('no-app', 'No app is running');
    const before = this.realFrames;
    const started = performance.now();
    this.engine.pointer('down', fromX, fromY, started);
    const ms = Math.max(16, Number(durationMs) || 240);
    for (;;) {
      await sleep(16);
      if (!this.running) break;
      const t = Math.min(1, (performance.now() - started) / ms);
      this.engine.pointer('move', fromX + (toX - fromX) * t, fromY + (toY - fromY) * t, performance.now());
      if (t >= 1) break;
    }
    if (this.running) this.engine.pointer('up', toX, toY, performance.now());
    const after = await this._afterInput(before, { waitMs, settleMs });
    return { from: { x: fromX, y: fromY }, to: { x: toX, y: toY }, ...after };
  }

  async scroll({ x, y, dx = 0, dy = 0, waitMs = 1500, settleMs = 120 } = {}) {
    this.touch();
    this.metrics.operations++;
    if (!this.running) throw conflict('no-app', 'No app is running');
    const g = this.mods.devices.geometryFor(this.settings);
    const sx = Number.isFinite(x) ? x : g.width / 2;
    const sy = Number.isFinite(y) ? y : g.height / 2;
    const before = this.realFrames;
    this.engine.wheel(sx, sy, Number(dx) || 0, Number(dy) || 0, performance.now());
    const after = await this._afterInput(before, { waitMs, settleMs });
    return { x: sx, y: sy, dx, dy, ...after };
  }

  async type({ value, submit = false, text, elementKey, x, y, focusWaitMs = 400, waitMs = 1500, settleMs = 120 } = {}) {
    this.touch();
    this.metrics.operations++;
    if (!this.running) throw conflict('no-app', 'No app is running');
    if (text || elementKey || (Number.isFinite(x) && Number.isFinite(y))) {
      await this.tap({ x, y, text, elementKey, waitMs: focusWaitMs, settleMs: 60 });
    }
    const until = Date.now() + focusWaitMs;
    while (!this.textFocus && Date.now() < until && this.running) {
      await this._waitSignal(Math.min(40, until - Date.now()));
    }
    if (!this.textFocus) throw conflict('no-focus', 'No text field of the app has keyboard focus');
    const str = String(value ?? '');
    const before = this.realFrames;
    this.textFocus.text = str;
    this.engine.textInput({ id: this.textFocus.id, input: 'text', text: str, selectionStart: str.length, selectionEnd: str.length });
    if (submit && !this.textFocus.options?.multiline) {
      this.engine.textInput({ id: this.textFocus.id, input: 'submit', text: str, selectionStart: str.length, selectionEnd: str.length });
    }
    const after = await this._afterInput(before, { waitMs, settleMs });
    return { typed: str.length, submitted: Boolean(submit && !this.textFocus.options?.multiline), ...after };
  }

  // ---- Controls, network mocks/blocks, inspection, code/debug ----

  updateDevice(patch) {
    this.touch();
    if (!this.mods) throw conflict('not-ready', 'Session not initialized');
    this._applyConfig(patch);
    this._pushEnvironment();
    return this.status();
  }

  setMock(spec) {
    this.touch();
    const id = spec.id ?? `mock-${this.mockSeq++}`;
    const idx = this.mocks.findIndex((m) => m.id === id);
    const entry = { enabled: true, ...spec, id };
    if (idx >= 0) this.mocks[idx] = entry; else this.mocks.push(entry);
    this._pushEnvironment();
    return { id };
  }

  removeMock(id) {
    const before = this.mocks.length;
    this.mocks = this.mocks.filter((m) => m.id !== id);
    if (this.mocks.length !== before) this._pushEnvironment();
    return { removed: this.mocks.length !== before };
  }

  setBlock(spec) {
    this.touch();
    const id = spec.id ?? `block-${this.blockSeq++}`;
    this.blocks.push({ enabled: true, ...spec, id });
    this._pushEnvironment();
    return { id };
  }

  removeBlock(id) {
    const before = this.blocks.length;
    this.blocks = this.blocks.filter((b) => b.id !== id);
    if (this.blocks.length !== before) this._pushEnvironment();
    return { removed: this.blocks.length !== before };
  }

  setHostRedirects(rules) {
    this.touch();
    this.settings.network.hostMap = this.mods.hostMap.sanitizeHostMap(rules ?? []);
    this._pushEnvironment();
    return { rules: this.settings.network.hostMap };
  }

  async pluginQuery(query, args = {}) {
    this.touch();
    if (!this.running) throw conflict('no-app', 'No app is running');
    return this.engine.pluginQuery(query, args);
  }

  async invokeMethod(args = {}) {
    this.touch();
    if (!this.running) throw conflict('no-app', 'No app is running');
    return this.engine.invokeMethod(args);
  }

  async methodHook(args = {}) {
    this.touch();
    if (!this.running) throw conflict('no-app', 'No app is running');
    return this.engine.methodHook(args);
  }

  async codeService(op, args = {}) {
    this.touch();
    if (!this.running) throw conflict('no-app', 'No app is running');
    return this.engine.codeService(op, args);
  }

  async debugOp(op, args = {}) {
    this.touch();
    if (!this.running) throw conflict('no-app', 'No app is running');
    return this.engine.debugOp(op, args);
  }

  async lifecycle(phase = 'background', settleMs = 150, source = 'home') {
    this.touch();
    if (!this.running || !this.engine?.lifecycle) return { delivered: false };
    return this.engine.lifecycle(phase, settleMs, source);
  }

  async openURL(url) {
    this.touch();
    if (!this.running || !this.engine?.openURL) return { delivered: false, reason: 'No app is running' };
    return this.engine.openURL(String(url));
  }

  async memoryWarning() {
    this.touch();
    if (!this.running || !this.engine?.memoryWarning) return { delivered: false };
    return this.engine.memoryWarning();
  }

  async setHarReplay(config = null) {
    this.touch();
    if (!this.engine?.setHarReplay) return null;
    return this.engine.setHarReplay(config);
  }

  async harReplayStatus() {
    this.touch();
    if (!this.engine?.harReplayStatus) return null;
    return this.engine.harReplayStatus();
  }

  getNetworkLog() {
    return { requests: [...this.netlog.values()], total: this.netTotal };
  }

  getDiagnostics() {
    const lines = [];
    if (this.compat && this.mods?.ipaCompat?.formatIpaCompatReport) {
      lines.push(this.mods.ipaCompat.formatIpaCompatReport(this.compat));
    }
    if (this.lastReport?.text) {
      lines.push('', '--- Engine Report ---', this.lastReport.text);
    }
    if (this.diagnostics?.summary) {
      lines.push('', '--- Diagnostics ---', this.diagnostics.summary);
    }
    if (this.lastExit) {
      lines.push('', `--- Exit ---\nreason=${this.lastExit.reason} code=${this.lastExit.code ?? 'n/a'} ${this.lastExit.message ?? ''}`);
    }
    if (this.traceLines.length) {
      lines.push('', '--- Execution Trace (last 60 lines) ---', ...this.traceLines.slice(-60));
    }
    return {
      platform: 'ios',
      app: this.status().app,
      device: this.status().device,
      compat: this.compat,
      diagnostics: this.diagnostics,
      report: this.lastReport,
      thrown: this.thrown,
      exit: this.lastExit,
      traceTail: this.traceLines.slice(-100),
      text: lines.join('\n').trim(),
    };
  }

  status() {
    const g = this.mods && this.settings ? this.mods.devices.geometryFor(this.settings) : null;
    return {
      sessionId: this.id,
      state: this.state,
      running: this.running,
      frames: this.realFrames,
      app: this.appInfo ? {
        name: this.appInfo.displayName ?? this.appInfo.bundleDir,
        bundleId: this.appInfo.bundleId ?? null,
        executable: this.appInfo.executableName ?? null,
        canRun: !!this.appInfo.canRun,
      } : null,
      device: g ? {
        name: g.name, width: g.width, height: g.height, scale: g.scale, orientation: this.settings.orientation,
        appearance: this.settings.dark ? 'dark' : 'light', headlessRender: this.settings.headlessRender,
        system: `iOS ${this.mods.devices.SYSTEM_VERSION}`,
      } : null,
      renderer: 'canvaskit-wasm',
      textMetrics: this.textMetricsMode,
      metrics: { ...this.metrics },
      ...(this.lastExit ? { exit: this.lastExit } : {}),
    };
  }
}
