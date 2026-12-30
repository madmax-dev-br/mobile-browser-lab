import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { workerHeapMb } from './env.mjs';
import {
  FRAME_FORMAT,
  FORMAT_STRING_TO_CODE,
  encodeMblfFrame,
  fastFrameSignature,
  maybeCompressRgbaForWire,
  maybeCompressRgbaForWireAsync,
} from './png.mjs';

const WORKER_SCRIPT = new URL('./session-worker.mjs', import.meta.url);

export class RuntimeError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'RuntimeError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function hydrateError(msg, fallbackMessage = 'Session error') {
  const err = new Error(msg?.error || fallbackMessage);
  if (Number.isInteger(msg?.status)) err.status = msg.status;
  if (typeof msg?.code === 'string') err.code = msg.code;
  if (msg?.details !== undefined) err.details = msg.details;
  if (msg?.exit !== undefined) err.exit = msg.exit;
  return err;
}

function isCleanExitZeroError(platform, err) {
  if (platform !== 'ios' || !err) return false;
  if (err.exit && err.exit.code === 0) return true;
  if (err.exitCode === 0) return true;
  const msg = String(err.message || '');
  return /\bexit status 0\b/i.test(msg);
}

function normalizeFrameData(frame, fallbackSeq = 0) {
  if (!frame) return null;
  const format = String(frame.format || 'rgba').toLowerCase();
  const data =
    typeof frame.data === 'string'
      ? frame.data
      : Buffer.isBuffer(frame.data)
        ? frame.data
        : frame.data instanceof Uint8Array
          ? Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength)
          : Buffer.from(String(frame.data ?? ''), 'utf8');

  return {
    width: Number(frame.width || 0),
    height: Number(frame.height || 0),
    format,
    data,
    seq: Number(frame.seq ?? fallbackSeq),
    timestampMs: Number(frame.timestampMs ?? Date.now()),
    renderMs: Number(frame.renderMs ?? 0),
  };
}

function buildAdapterCreateOptions(options, platform, callbacks) {
  let inputBytes;
  if (options.bytes) {
    inputBytes = new Uint8Array(options.bytes.byteLength);
    inputBytes.set(options.bytes);
  }
  const cfg = options.config && typeof options.config === 'object' ? options.config : {};
  const dev = options.device && typeof options.device === 'object' ? options.device : {};
  return {
    ...cfg,
    ...dev,
    config: cfg,
    device: options.device ?? cfg.device,
    inputPath: options.inputPath,
    bytes: inputBytes,
    fileName: options.fileName,
    width: options.width,
    height: options.height,
    scale: options.scale,
    headless: options.headless ?? true,
    appDataDir: options.appDataDir ?? cfg.appDataDir ?? null,
    cacheDir: options.cacheDir ?? cfg.cacheDir ?? null,
    darkTheme: options.darkTheme ?? cfg.darkTheme ?? cfg.dark ?? dev.darkTheme ?? dev.dark,
    dark: options.dark ?? cfg.dark ?? cfg.darkTheme ?? dev.dark ?? dev.darkTheme,
    orientation: options.orientation ?? cfg.orientation ?? dev.orientation,
    locale: options.locale ?? cfg.locale ?? dev.locale,
    region: options.region ?? cfg.region ?? dev.region,
    timeZone: options.timeZone ?? cfg.timeZone ?? dev.timeZone,
    fontScale: options.fontScale ?? cfg.fontScale ?? dev.fontScale,
    dynamicType: options.dynamicType ?? cfg.dynamicType ?? dev.dynamicType,
    animatorScale: options.animatorScale ?? cfg.animatorScale ?? dev.animatorScale,
    battery: options.battery ?? cfg.battery ?? dev.battery,
    charging: options.charging ?? cfg.charging ?? dev.charging,
    connectivity: options.connectivity ?? cfg.connectivity ?? dev.connectivity,
    navigation: options.navigation ?? cfg.navigation ?? dev.navigation,
    tolerateMissing: options.tolerateMissing ?? cfg.tolerateMissing ?? cfg.tolerate,
    tolerate: options.tolerate ?? cfg.tolerate ?? cfg.tolerateMissing,
    launchArgs: options.launchArgs ?? cfg.launchArgs,
    arm64Native: options.arm64Native ?? cfg.arm64Native,
    activity: options.activity ?? cfg.activity,
    network: options.network ?? cfg.network,
    cgRasterWasm: options.cgRasterWasm ?? cfg.cgRasterWasm,
    translateOnWorkers: options.translateOnWorkers ?? cfg.translateOnWorkers,
    onFrame: (frame) => callbacks.onFrame?.(frame),
    onLog: (log) => callbacks.onLog?.(log),
    onState: (state) => callbacks.onState?.(state),
    onNetwork: (entry) => callbacks.onNetwork?.(entry),
    onDiagnostics: (diag) => callbacks.onDiagnostics?.(diag),
  };
}

class WorkerSessionBackend {
  constructor(adapterPath, platform, options, callbacks, { startTimeoutMs = 120000 } = {}) {
    this.adapterPath = adapterPath;
    this.platform = platform;
    this.options = options;
    this.callbacks = callbacks;
    this.startTimeoutMs = startTimeoutMs;
    this.worker = null;
    this._rpcSeq = 0;
    this._pending = new Map();
    this._readyPromise = null;
    this._stopping = false;
    this._initialized = false;
  }

  async init() {
    const opts = { ...this.options };
    let transferList;
    if (opts.bytes) {
      const copy = new Uint8Array(opts.bytes.byteLength);
      copy.set(opts.bytes);
      opts.bytes = copy;
      transferList = [copy.buffer];
    }

    const maxOldGenerationSizeMb = workerHeapMb({
      budgetMiB: Number(opts.config?.memoryMiB || 0),
    });

    this.worker = new Worker(WORKER_SCRIPT, {
      workerData: {
        adapterPath: this.adapterPath,
        platform: this.platform,
        options: opts,
      },
      transferList,
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb,
        maxYoungGenerationSizeMb: 64,
        stackSizeMb: 16,
      },
    });

    this._readyPromise = new Promise((resolve, reject) => {
      const cleanupInit = () => {
        this.worker?.off('message', onInitMsg);
        this.worker?.off('error', onInitErr);
        this.worker?.off('exit', onInitExit);
      };
      const onInitMsg = (msg) => {
        if (msg?.type === 'ready') {
          cleanupInit();
          this._initialized = true;
          resolve();
        } else if (msg?.type === 'init-error') {
          cleanupInit();
          reject(hydrateError(msg, 'Worker initialization failed'));
        }
      };
      const onInitErr = (err) => {
        cleanupInit();
        reject(err);
      };
      const onInitExit = (code) => {
        cleanupInit();
        if (code !== 0) {
          reject(new Error(`Session worker exited during init with code ${code}`));
        }
      };
      this.worker.on('message', onInitMsg);
      this.worker.on('error', onInitErr);
      this.worker.on('exit', onInitExit);
    });

    // Steady-state message, error, and exit listeners (never allow uncaught worker 'error' to crash the server)
    this.worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'rpc-res') {
        const entry = this._pending.get(msg.rpcId);
        if (!entry) return;
        this._pending.delete(msg.rpcId);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(hydrateError(msg, 'Worker RPC failed'));
      } else if (msg.type === 'event') {
        if (msg.event === 'frame') this.callbacks.onFrame?.(msg.frame);
        else if (msg.event === 'log') this.callbacks.onLog?.(msg.log);
        else if (msg.event === 'state') this.callbacks.onState?.(msg.state);
        else if (msg.event === 'network') this.callbacks.onNetwork?.(msg.entry);
        else if (msg.event === 'diagnostics') this.callbacks.onDiagnostics?.(msg.diagnostics);
      }
    });

    this.worker.on('error', (err) => {
      if (!this._initialized || this._stopping) return;
      const oom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY';
      const message = oom ? `Worker out of memory (limit ${maxOldGenerationSizeMb} MiB)` : (err?.message || String(err));
      for (const [, pending] of this._pending) {
        pending.reject(new RuntimeError(500, oom ? 'worker-oom' : 'worker-error', message));
      }
      this._pending.clear();
      this.callbacks.onCrash?.({ code: oom ? 'worker-oom' : 'worker-error', message });
    });

    this.worker.on('exit', (code) => {
      for (const [, pending] of this._pending) {
        pending.reject(new RuntimeError(409, 'worker-exited', `Worker exited (code ${code})`));
      }
      this._pending.clear();
      const wasInit = this._initialized;
      this.worker = null;
      if (wasInit && !this._stopping) {
        this.callbacks.onCrash?.({
          code: 'worker-exited',
          exitCode: code,
          message: `Session worker exited unexpectedly (code ${code})`,
        });
      }
    });

    try {
      await this._readyPromise;
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  _call(cmd, payload, timeoutMs = 30000) {
    if (!this.worker) return Promise.reject(new RuntimeError(409, 'session-not-running', 'Worker not running'));
    const rpcId = ++this._rpcSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(rpcId);
        reject(new RuntimeError(408, 'worker-timeout', `Session worker command "${cmd}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._pending.set(rpcId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.worker.postMessage({ rpcId, cmd, payload });
    });
  }

  start() {
    return this._call('start', null, this.startTimeoutMs);
  }

  getFrame(opts = {}) {
    return this._call('getFrame', opts, 20000);
  }

  sendInput(event) {
    return this._call('sendInput', event, 15000);
  }

  setDevice(patch) {
    return this._call('setDevice', patch, 15000);
  }

  relaunch(opts) {
    return this._call('relaunch', opts, this.startTimeoutMs);
  }

  openIntent(intent) {
    return this._call('openIntent', intent, 15000);
  }

  openURL(url) {
    return this._call('openURL', { url }, 15000);
  }

  memoryWarning() {
    return this._call('memoryWarning', null, 10000);
  }

  getLayoutBounds(opts) {
    return this._call('getLayoutBounds', opts, 15000);
  }

  getViewTree(opts) {
    return this._call('getViewTree', opts, 15000);
  }

  getDiagnostics() {
    return this._call('getDiagnostics', null, 15000);
  }

  getNetworkLog() {
    return this._call('getNetworkLog', null, 10000);
  }

  setNetworkRules(rules) {
    return this._call('setNetworkRules', rules, 10000);
  }

  pluginQuery(query, args) {
    return this._call('pluginQuery', { query, args }, 15000);
  }

  getStats() {
    return this._call('getStats', null, 5000);
  }

  async stop() {
    this._stopping = true;
    const w = this.worker;
    if (!w) return;
    try {
      if (this._initialized) {
        await this._call('stop', null, 3000);
      }
    } catch {
      // ignore
    }
    try {
      await w.terminate();
    } catch {
      // ignore
    }
    this.worker = null;
  }
}

class InProcessSessionBackend {
  constructor(adapter, platform, options, callbacks) {
    this.adapter = adapter;
    this.platform = platform;
    this.options = options;
    this.callbacks = callbacks;
    this.session = null;
  }

  async init() {
    const createOpts = buildAdapterCreateOptions(this.options, this.platform, this.callbacks);
    this.session = await this.adapter.createSession(createOpts);
  }

  async start() {
    const info = await this.session.start();
    let initialFrame = null;
    try {
      initialFrame = await this.session.getFrame();
    } catch {
      // optional or CLI binary without console frame
    }
    return { info, initialFrame };
  }

  getFrame(opts = {}) {
    return this.session.getFrame(opts);
  }

  sendInput(event) {
    return this.session.sendInput(event);
  }

  async setDevice(patch) {
    const fn = this.session?.setDevice || this.session?.configure;
    if (typeof fn !== 'function') return { supported: false, applied: false };
    const result = await fn.call(this.session, patch || {});
    return { supported: true, applied: true, result: result ?? null };
  }

  async relaunch(opts) {
    const fn = this.session?.relaunch || this.session?.reloadActivity || this.session?.restart;
    if (typeof fn !== 'function') return { supported: false };
    const arg = opts?.mode && fn === this.session.reloadActivity ? opts.mode : opts || undefined;
    const result = await fn.call(this.session, arg);
    return { supported: true, result: result ?? null };
  }

  async openIntent(intent) {
    const fn = this.session?.openIntent || this.session?.startIntent;
    if (typeof fn !== 'function') return { supported: false };
    const result = await fn.call(this.session, intent || {});
    return { supported: true, result: result ?? null };
  }

  async openURL(url) {
    const fn = this.session?.openURL || this.session?.openIntent;
    if (typeof fn !== 'function') return { supported: false };
    const result = await fn.call(
      this.session,
      fn === this.session.openIntent ? { action: 'android.intent.action.VIEW', data: url } : url
    );
    return { supported: true, result: result ?? null };
  }

  async memoryWarning() {
    if (typeof this.session?.memoryWarning !== 'function') return { supported: false };
    const result = await this.session.memoryWarning();
    return { supported: true, result: result ?? null };
  }

  async getLayoutBounds(opts) {
    const fn = this.session?.getLayoutBounds || this.session?.layoutBounds;
    if (typeof fn !== 'function') return null;
    return await fn.call(this.session, opts || {});
  }

  async getViewTree(opts) {
    const fn = this.session?.getViewTree || this.session?.viewTree || this.session?.inspectCompose;
    if (typeof fn !== 'function') return null;
    return await fn.call(this.session, opts || {});
  }

  async getDiagnostics() {
    const fn = this.session?.getDiagnostics || this.session?.diagnostic;
    if (typeof fn !== 'function') return null;
    return await fn.call(this.session);
  }

  async getNetworkLog() {
    const fn = this.session?.getNetworkLog || this.session?.networkLog;
    if (typeof fn !== 'function') return null;
    return await fn.call(this.session);
  }

  async setNetworkRules(rules = {}) {
    if (typeof this.session?.setNetworkRules === 'function') {
      const result = await this.session.setNetworkRules(rules);
      return { supported: true, result: result ?? null };
    }
    const applied = {};
    if (rules.mock && typeof this.session?.setMock === 'function') applied.mock = await this.session.setMock(rules.mock);
    if (rules.removeMockId && typeof this.session?.removeMock === 'function') applied.removedMock = await this.session.removeMock(rules.removeMockId);
    if (rules.block && typeof this.session?.setBlock === 'function') applied.block = await this.session.setBlock(rules.block);
    if (rules.removeBlockId && typeof this.session?.removeBlock === 'function') applied.removedBlock = await this.session.removeBlock(rules.removeBlockId);
    if (Array.isArray(rules.hostRedirects || rules.hostMap) && typeof this.session?.setHostRedirects === 'function') {
      applied.hostRedirects = await this.session.setHostRedirects(rules.hostRedirects || rules.hostMap);
    }
    if (rules.har && typeof this.session?.setHarReplay === 'function') applied.har = await this.session.setHarReplay(rules.har);
    if (Object.keys(applied).length === 0 && typeof (this.session?.setDevice || this.session?.configure) === 'function') {
      const fn = this.session.setDevice || this.session.configure;
      applied.device = await fn.call(this.session, { network: rules });
    }
    return { supported: Object.keys(applied).length > 0, applied };
  }

  async pluginQuery(query, args) {
    if (typeof this.session?.pluginQuery !== 'function') return { supported: false };
    const result = await this.session.pluginQuery(query, args ?? {});
    return { supported: true, result: result ?? null };
  }

  async getStats() {
    return typeof this.session?.getStats === 'function' ? await Promise.resolve(this.session.getStats()) : {};
  }

  async stop() {
    if (this.session && typeof this.session.stop === 'function') {
      await this.session.stop();
    }
  }
}

export class ManagedSession {
  constructor({ id, platform, backend, workerIsolated, fileName, width, height, scale, config = {} }) {
    this.id = id;
    this.platform = platform;
    this.backend = backend;
    this.workerIsolated = workerIsolated;
    this.fileName = fileName;
    this.width = width;
    this.height = height;
    this.scale = scale;
    this.config = { ...config };

    this.appName = fileName || `${platform}-app`;
    this.packageId = '';
    this.engineMode = 'native';
    this.bootMs = 0;
    this.state = 'booting';
    this.exitInfo = null;
    this.lastError = null;
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();

    this.latestFrame = null;
    this._latestSignature = null;
    this._seqCounter = 0;
    this._frameCount = 0;
    this._sentFrames = 0;
    this._bytesSent = 0;
    this._lastCompressionRatio = 1;
    this._renderTimes = [];
    this._fpsWindow = [];
    this._logs = [];
    this._networkLog = [];
    this._latestDiagnostics = null;
    this._clients = new Map(); // WebSocketConnection -> { compress: true }
    this._pullInFlight = false;
    this._statsInFlight = false;
    this._broadcastGen = 0;
    this._opChain = Promise.resolve();
    this._burstUntil = 0;
    this._pumpTimer = null;
    this._statsTimer = null;
    this._stopped = false;
  }

  _enqueueOp(fn) {
    const p = this._opChain.then(fn, fn);
    this._opChain = p.catch(() => {});
    return p;
  }

  pushLog(entry) {
    const log =
      typeof entry === 'string'
        ? { platform: this.platform, level: 'info', source: this.platform, message: entry, timestampMs: Date.now() }
        : {
            platform: entry?.platform || this.platform,
            level: entry?.level || 'info',
            source: entry?.source || entry?.platform || this.platform,
            message: entry?.message ?? String(entry),
            timestampMs: entry?.timestampMs || Date.now(),
            ...(entry?.tag ? { tag: String(entry.tag) } : {}),
            ...(entry?.stream ? { stream: String(entry.stream) } : {}),
            ...(entry?.subsystem ? { subsystem: String(entry.subsystem) } : {}),
            ...(entry?.category ? { category: String(entry.category) } : {}),
          };

    this._logs.push(log);
    if (this._logs.length > 500) this._logs.shift();

    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'log', ...log }, { droppable: true });
    }
  }

  pushNetwork(entry) {
    if (!entry || typeof entry !== 'object') return;
    const item = { platform: this.platform, timestampMs: Date.now(), ...entry };
    this._networkLog.push(item);
    if (this._networkLog.length > 1000) this._networkLog.shift();
    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'network', entry: item }, { droppable: true });
    }
  }

  pushDiagnostics(diagnostics) {
    this._latestDiagnostics = diagnostics;
    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'diagnostics', diagnostics }, { droppable: true });
    }
  }

  pushState(state) {
    const stateStr = typeof state === 'string' ? state : state?.state || 'running';
    this.state = stateStr;
    if (typeof state === 'object' && state !== null) {
      if (state.appName) this.appName = state.appName;
      if (state.packageId) this.packageId = state.packageId;
      if (state.exit) this.exitInfo = state.exit;
      if (state.error) this.lastError = state.error;
    }
    if (stateStr === 'crashed' || stateStr === 'stopped' || stateStr === 'exited') {
      this._stopTimers();
    }
    const payload =
      typeof state === 'object' && state !== null
        ? { type: 'state', ...state, session: this.toSummary() }
        : { type: 'state', state: stateStr, session: this.toSummary() };
    for (const ws of this._clients.keys()) {
      ws.sendJson(payload);
    }
  }

  handleCrash(info = {}) {
    if (this._stopped) return;
    this.state = 'crashed';
    this.lastError = info?.message || 'Session crashed';
    this.exitInfo = info;
    this._stopTimers();
    this.pushLog({ level: 'error', tag: 'Runtime', message: this.lastError });
    for (const ws of this._clients.keys()) {
      ws.sendJson({
        type: 'state',
        state: 'crashed',
        error: this.lastError,
        code: info?.code || 'crashed',
        exit: info,
        session: this.toSummary(),
      });
    }
  }

  ingestFrame(rawFrame, { forceBroadcast = false } = {}) {
    if (!rawFrame || this._stopped) return null;
    const normalized = normalizeFrameData(rawFrame, this._seqCounter);
    if (!normalized) return null;

    if (!normalized.width) normalized.width = this.width;
    if (!normalized.height) normalized.height = this.height;

    const sig = fastFrameSignature(normalized.data, normalized.format);
    const isFirst = this.latestFrame === null;
    const changed = isFirst || sig !== this._latestSignature;

    if (changed) {
      normalized.seq = ++this._seqCounter;
      this.latestFrame = normalized;
      this._latestSignature = sig;
      this._frameCount++;
      this.lastActivityAt = Date.now();

      if (normalized.renderMs >= 0) {
        this._renderTimes.push(normalized.renderMs);
        if (this._renderTimes.length > 60) this._renderTimes.shift();
      }

      const now = Date.now();
      this._fpsWindow.push(now);
      while (this._fpsWindow.length > 0 && now - this._fpsWindow[0] > 1000) {
        this._fpsWindow.shift();
      }
    }

    const frameToReturn = this.latestFrame || normalized;
    if ((changed || forceBroadcast) && this._clients.size > 0 && frameToReturn) {
      this._broadcastFrameAsync(frameToReturn);
    }
    return frameToReturn;
  }

  _encodeFrameSync(frame, compress) {
    let formatCode = FORMAT_STRING_TO_CODE[frame.format] ?? FRAME_FORMAT.RGBA;
    let payload = frame.data;

    if (formatCode === FRAME_FORMAT.RGBA && compress) {
      const res = maybeCompressRgbaForWire(frame.data, { enableCompression: true });
      formatCode = res.formatCode;
      payload = res.payload;
      this._lastCompressionRatio = res.ratio;
    }

    return {
      formatCode,
      packet: encodeMblfFrame({
        seq: frame.seq,
        width: frame.width,
        height: frame.height,
        format: formatCode,
        flags: 0,
        payload,
      }),
    };
  }

  async _encodeFrameAsync(frame, compress) {
    let formatCode = FORMAT_STRING_TO_CODE[frame.format] ?? FRAME_FORMAT.RGBA;
    let payload = frame.data;

    if (formatCode === FRAME_FORMAT.RGBA && compress) {
      const res = await maybeCompressRgbaForWireAsync(frame.data, { enableCompression: true });
      formatCode = res.formatCode;
      payload = res.payload;
      this._lastCompressionRatio = res.ratio;
    }

    return {
      formatCode,
      packet: encodeMblfFrame({
        seq: frame.seq,
        width: frame.width,
        height: frame.height,
        format: formatCode,
        flags: 0,
        payload,
      }),
    };
  }

  _broadcastFrameAsync(frame) {
    const gen = ++this._broadcastGen;
    const needCompressed = [...this._clients.values()].some((cfg) => cfg.compress);
    const needRaw = [...this._clients.values()].some((cfg) => !cfg.compress);
    if (!needCompressed && !needRaw) return;

    Promise.all([
      needCompressed ? this._encodeFrameAsync(frame, true) : null,
      needRaw ? this._encodeFrameAsync(frame, false) : null,
    ])
      .then(([encodedCompressed, encodedRaw]) => {
        // Drop stale frames if a newer frame superseded this one while compressing
        if (this._stopped || gen !== this._broadcastGen || this._clients.size === 0) return;

        for (const [ws, cfg] of this._clients.entries()) {
          if (ws.closed) continue;
          const encoded = cfg.compress ? encodedCompressed : encodedRaw;
          if (!encoded) continue;
          if (ws.sendBinary(encoded.packet, { droppable: true })) {
            this._sentFrames++;
            this._bytesSent += encoded.packet.length;
            ws.sendJson(
              {
                type: 'frame-meta',
                seq: frame.seq,
                width: frame.width,
                height: frame.height,
                format: frame.format,
                wireBytes: encoded.packet.length,
                renderMs: frame.renderMs,
                timestampMs: frame.timestampMs,
              },
              { droppable: true }
            );
          }
        }
      })
      .catch(() => {
        // ignore transient encode errors
      });
  }

  attachClient(ws, { compress = true } = {}) {
    this._clients.set(ws, { compress });
    this.lastActivityAt = Date.now();

    ws.sendJson({
      type: 'state',
      state: this.state,
      ...(this.exitInfo ? { exit: this.exitInfo } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      session: this.toSummary(),
    });

    // Replay recent logs (preserving tag/platform/subsystem/category)
    for (const log of this._logs.slice(-60)) {
      ws.sendJson({ type: 'log', ...log }, { droppable: true });
    }

    // Immediately push initial stats so HUD memory/metrics populate without waiting 1s
    this.getStats()
      .then((stats) => {
        if (!ws.closed) ws.sendJson({ type: 'stats', ...stats }, { droppable: true });
      })
      .catch(() => {});

    // Immediately deliver latest frame so screen appears instantaneously
    if (this.latestFrame) {
      const { packet } = this._encodeFrameSync(this.latestFrame, compress);
      ws.sendBinary(packet, { droppable: false });
      ws.sendJson({
        type: 'frame-meta',
        seq: this.latestFrame.seq,
        width: this.latestFrame.width,
        height: this.latestFrame.height,
        format: this.latestFrame.format,
        wireBytes: packet.length,
        renderMs: this.latestFrame.renderMs,
        timestampMs: this.latestFrame.timestampMs,
      });
    } else if (this.state === 'running') {
      this.pullFrame({ forceBroadcast: true }).catch(() => {});
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      this.lastActivityAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        ws.sendJson({ type: 'error', message: 'Invalid JSON command' });
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      // Fast-path non-queued commands
      if (msg.type === 'ping') {
        ws.sendJson({ type: 'pong', ts: msg.ts ?? Date.now() });
        return;
      }
      if (msg.type === 'setConfig') {
        const cfg = this._clients.get(ws);
        if (cfg && typeof msg.compress === 'boolean') {
          cfg.compress = msg.compress;
        }
        return;
      }

      // Serialize all interactive/control commands per session to prevent pointer/input race conditions
      this._enqueueOp(async () => {
        if (ws.closed) return;
        try {
          await this._handleClientCommand(ws, msg);
        } catch (err) {
          if (!ws.closed) {
            ws.sendJson({
              type: 'error',
              code: err?.code || 'command-failed',
              message: err?.message || String(err),
              ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
            });
          }
        }
      });
    });

    ws.on('error', () => {
      this._clients.delete(ws);
      if (this._clients.size === 0) this._stopTimers();
    });

    ws.on('close', () => {
      this._clients.delete(ws);
      if (this._clients.size === 0) this._stopTimers();
    });

    if (this.state === 'running') {
      this._ensureTimers();
    }
  }

  async _handleClientCommand(ws, msg) {
    const reqTag = msg.requestId !== undefined ? { requestId: msg.requestId } : {};

    switch (msg.type) {
      case 'requestFrame': {
        const frame = await this.pullFrame({ forceBroadcast: false });
        if (frame && !ws.closed) {
          const cfg = this._clients.get(ws) || { compress: true };
          const { packet } = await this._encodeFrameAsync(frame, cfg.compress);
          ws.sendBinary(packet, { droppable: false });
          ws.sendJson({
            type: 'frame-meta',
            seq: frame.seq,
            width: frame.width,
            height: frame.height,
            format: frame.format,
            wireBytes: packet.length,
            renderMs: frame.renderMs,
            timestampMs: frame.timestampMs,
          });
        }
        return;
      }

      case 'setDevice':
      case 'configure': {
        const patch = msg.patch || msg.config || msg.device || msg;
        const res = await this.setDevice(patch);
        if (!ws.closed) ws.sendJson({ type: 'deviceConfig', ...reqTag, config: this.config, ...res });
        return;
      }

      case 'relaunch': {
        const res = await this.relaunch(msg.config || msg);
        if (!ws.closed) ws.sendJson({ type: 'state', state: this.state, ...reqTag, relaunched: true, result: res, session: this.toSummary() });
        return;
      }

      case 'openIntent': {
        const res = await this.openIntent(msg.intent || msg);
        if (!ws.closed) ws.sendJson({ type: 'intentResult', ...reqTag, ...res });
        return;
      }

      case 'openURL': {
        const res = await this.openURL(msg.url);
        if (!ws.closed) ws.sendJson({ type: 'openURLResult', ...reqTag, ...res });
        return;
      }

      case 'memoryWarning': {
        const res = await this.memoryWarning();
        if (!ws.closed) ws.sendJson({ type: 'memoryWarningResult', ...reqTag, ...res });
        return;
      }

      case 'getLayoutBounds': {
        const bounds = await this.getLayoutBounds(msg);
        if (!ws.closed) ws.sendJson({ type: 'layoutBounds', ...reqTag, ...(bounds || { screen: { width: this.width, height: this.height }, elements: [] }) });
        return;
      }

      case 'getViewTree': {
        const tree = await this.getViewTree(msg);
        if (!ws.closed) ws.sendJson({ type: 'viewTree', ...reqTag, tree });
        return;
      }

      case 'getDiagnostics': {
        const diagnostics = await this.getDiagnostics();
        if (!ws.closed) ws.sendJson({ type: 'diagnostics', ...reqTag, diagnostics });
        return;
      }

      case 'getNetworkLog': {
        const network = await this.getNetworkLog();
        if (!ws.closed) ws.sendJson({ type: 'networkLog', ...reqTag, ...network });
        return;
      }

      case 'setNetworkRules': {
        const res = await this.setNetworkRules(msg.rules || msg);
        if (!ws.closed) ws.sendJson({ type: 'networkRulesResult', ...reqTag, ...res });
        return;
      }

      default: {
        await this.sendInput(msg);
      }
    }
  }

  _ensureTimers() {
    if (this._stopped || this.state !== 'running') return;
    if (!this._pumpTimer) {
      const tick = async () => {
        if (this._stopped || this.state !== 'running' || this._clients.size === 0) {
          this._pumpTimer = null;
          return;
        }
        try {
          await this.pullFrame({ forceBroadcast: false });
        } catch {
          // ignore transient pull errors
        }
        if (!this._stopped && this.state === 'running' && this._clients.size > 0) {
          const inBurst = Date.now() < this._burstUntil;
          this._pumpTimer = setTimeout(tick, inBurst ? 33 : 220);
          if (this._pumpTimer.unref) this._pumpTimer.unref();
        }
      };
      this._pumpTimer = setTimeout(tick, 120);
      if (this._pumpTimer.unref) this._pumpTimer.unref();
    }

    if (!this._statsTimer) {
      this._statsTimer = setInterval(async () => {
        if (this._stopped || this._clients.size === 0 || this._statsInFlight) return;
        this._statsInFlight = true;
        try {
          const stats = await this.getStats();
          for (const ws of this._clients.keys()) {
            ws.sendJson({ type: 'stats', ...stats }, { droppable: true });
          }
        } catch {
          // ignore
        } finally {
          this._statsInFlight = false;
        }
      }, 1000);
      if (this._statsTimer.unref) this._statsTimer.unref();
    }
  }

  _stopTimers() {
    if (this._pumpTimer) {
      clearTimeout(this._pumpTimer);
      this._pumpTimer = null;
    }
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
  }

  async pullFrame({ forceBroadcast = false, force = false, ...frameOpts } = {}) {
    if (this._stopped || this.state === 'crashed') return this.latestFrame;
    const isCustomShot =
      Boolean(frameOpts.format && frameOpts.format !== 'rgba') ||
      Boolean(frameOpts.crop || frameOpts.rect || frameOpts.elementKey || frameOpts.text || frameOpts.maxWidth || frameOpts.scale);

    if (this.state === 'exited' && this.latestFrame && !isCustomShot) {
      return this.latestFrame;
    }

    if (isCustomShot) {
      const t0 = performance.now();
      const frame = await this.backend.getFrame({ force, ...frameOpts });
      const elapsed = Number((performance.now() - t0).toFixed(2));
      if (!frame) return null;
      const norm = normalizeFrameData(frame, this._seqCounter);
      if (norm && (norm.renderMs === undefined || norm.renderMs === null)) norm.renderMs = elapsed;
      return norm;
    }

    if (this._pullInFlight) return this.latestFrame;
    this._pullInFlight = true;
    const t0 = performance.now();
    try {
      const frame = await this.backend.getFrame({ force });
      const elapsed = Number((performance.now() - t0).toFixed(2));
      if (frame) {
        if (frame.renderMs === undefined || frame.renderMs === null) {
          frame.renderMs = elapsed;
        }
        return this.ingestFrame(frame, { forceBroadcast });
      }
      return this.latestFrame;
    } finally {
      this._pullInFlight = false;
    }
  }

  async sendInput(event) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    if (this.state === 'crashed') throw new RuntimeError(409, 'session-crashed', this.lastError || 'Session crashed');
    if (this.state === 'exited') return { ok: false, state: 'exited' };
    this.lastActivityAt = Date.now();
    this._burstUntil = Date.now() + 1200;

    const seqBefore = this._seqCounter;
    const result = await this.backend.sendInput(event);

    // Avoid forcing blocking getFrame() RPCs on high-frequency pointermove / pointerdown;
    // for discrete actions (tap, pointerup, scroll, key, text, back, home), pull only if adapter didn't already push a new frame.
    const evType = String(event?.type || '').toLowerCase();
    const isHighFreq = evType === 'pointermove' || evType === 'pointerdown';
    if (!isHighFreq && this._seqCounter === seqBefore) {
      try {
        await this.pullFrame({ forceBroadcast: false });
      } catch {
        // ignore if frame arrives async
      }
    }
    return result;
  }

  getConfig() {
    return { ...this.config, width: this.width, height: this.height, scale: this.scale };
  }

  async setDevice(patch = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    const clean = { ...patch };
    delete clean.type;
    delete clean.requestId;
    this.config = { ...this.config, ...clean };
    if (Number.isFinite(Number(clean.width)) && Number(clean.width) >= 120) this.width = Math.round(Number(clean.width));
    if (Number.isFinite(Number(clean.height)) && Number(clean.height) >= 120) this.height = Math.round(Number(clean.height));
    if (Number.isFinite(Number(clean.scale)) && Number(clean.scale) > 0) this.scale = Number(clean.scale);
    const res = await this.backend.setDevice(clean);
    this._burstUntil = Date.now() + 1200;
    try {
      await this.pullFrame({ forceBroadcast: true });
    } catch {
      // ignore
    }
    return res;
  }

  async relaunch(opts = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    const res = await this.backend.relaunch(opts);
    this.state = 'running';
    this._burstUntil = Date.now() + 1500;
    try {
      await this.pullFrame({ forceBroadcast: true });
    } catch {
      // ignore
    }
    return res;
  }

  async openIntent(intent = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    const res = await this.backend.openIntent(intent);
    this._burstUntil = Date.now() + 1200;
    try {
      await this.pullFrame({ forceBroadcast: false });
    } catch {
      // ignore
    }
    return res;
  }

  async openURL(url) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    const res = await this.backend.openURL(url);
    this._burstUntil = Date.now() + 1200;
    try {
      await this.pullFrame({ forceBroadcast: false });
    } catch {
      // ignore
    }
    return res;
  }

  async memoryWarning() {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    return await this.backend.memoryWarning();
  }

  async getLayoutBounds(opts = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    const raw = await this.backend.getLayoutBounds(opts);
    if (!raw) return { screen: { width: this.width, height: this.height, unit: 'points' }, elements: [] };
    if (Array.isArray(raw)) {
      return { screen: { width: this.width, height: this.height, unit: 'points' }, elements: raw };
    }
    return {
      screen: raw.screen || { width: this.width, height: this.height, unit: 'points' },
      elements: Array.isArray(raw.elements) ? raw.elements : [],
      ...(raw.activity ? { activity: raw.activity } : {}),
      ...(raw.frames !== undefined ? { frames: raw.frames } : {}),
    };
  }

  async getViewTree(opts = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    return await this.backend.getViewTree(opts);
  }

  async getDiagnostics() {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    const live = await this.backend.getDiagnostics();
    if (live) {
      this._latestDiagnostics = live;
      return live;
    }
    if (this._latestDiagnostics) return this._latestDiagnostics;
    return {
      session: this.toSummary(),
      stats: await this.getStats(),
      recentLogs: this._logs.slice(-50),
      lastError: this.lastError,
      exit: this.exitInfo,
    };
  }

  async getNetworkLog() {
    if (!this._stopped) {
      try {
        const live = await this.backend.getNetworkLog();
        if (live && Array.isArray(live.requests)) {
          return { requests: live.requests, total: live.total ?? live.requests.length };
        }
        if (Array.isArray(live)) {
          return { requests: live, total: live.length };
        }
      } catch {
        // fallback to streamed ring buffer
      }
    }
    return { requests: [...this._networkLog], total: this._networkLog.length };
  }

  async setNetworkRules(rules = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    this.lastActivityAt = Date.now();
    return await this.backend.setNetworkRules(rules);
  }

  async pluginQuery(query, args = {}) {
    if (this._stopped) throw new RuntimeError(409, 'session-stopped', 'Session stopped');
    return await this.backend.pluginQuery(query, args);
  }

  async getStats() {
    let adapterStats = {};
    if (!this._stopped && this.state === 'running') {
      try {
        adapterStats = (await this.backend.getStats()) || {};
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    while (this._fpsWindow.length > 0 && now - this._fpsWindow[0] > 1000) {
      this._fpsWindow.shift();
    }

    const sorted = [...this._renderTimes].sort((a, b) => a - b);
    const avgFrameMs =
      sorted.length > 0 ? Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)) : 0;
    const p95FrameMs =
      sorted.length > 0
        ? Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].toFixed(2))
        : 0;
    const lastFrameMs =
      this._renderTimes.length > 0 ? Number(this._renderTimes[this._renderTimes.length - 1].toFixed(2)) : 0;

    let droppedFrames = 0;
    for (const ws of this._clients.keys()) {
      droppedFrames += ws.droppedFrames || 0;
    }

    return {
      sessionId: this.id,
      platform: this.platform,
      appName: this.appName,
      packageId: this.packageId,
      engineMode: adapterStats.engineMode || this.engineMode,
      workerIsolated: this.workerIsolated,
      bootMs: Number(this.bootMs.toFixed(2)),
      frameCount: this._frameCount,
      sentFrames: this._sentFrames,
      droppedFrames,
      lastFrameMs: adapterStats.lastFrameMs ?? lastFrameMs,
      avgFrameMs,
      p95FrameMs,
      fps: this._fpsWindow.length,
      bytesSent: this._bytesSent,
      compressionRatio: this._lastCompressionRatio,
      memBytes: adapterStats.memBytes || adapterStats.workerRssBytes || process.memoryUsage().rss,
      clients: this._clients.size,
      state: this.state,
      ...(this.exitInfo ? { exit: this.exitInfo } : {}),
    };
  }

  toSummary() {
    return {
      sessionId: this.id,
      id: this.id,
      platform: this.platform,
      appName: this.appName,
      packageId: this.packageId,
      fileName: this.fileName,
      width: this.width,
      height: this.height,
      scale: this.scale,
      bootMs: Number(this.bootMs.toFixed(2)),
      engineMode: this.engineMode,
      workerIsolated: this.workerIsolated,
      state: this.state,
      ...(this.exitInfo ? { exit: this.exitInfo } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      clients: this._clients.size,
      wsUrl: `/ws/session/${this.id}`,
      frameUrl: `/api/sessions/${this.id}/frame`,
      createdAt: this.createdAt,
    };
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    if (this.state !== 'crashed' && this.state !== 'exited') {
      this.state = 'stopped';
    }
    this._stopTimers();
    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'state', state: this.state });
      ws.close(1000, 'Session closed');
    }
    this._clients.clear();
    await this.backend.stop();
  }
}

export class SessionManager {
  constructor(
    registry,
    {
      useWorkers = true,
      maxSessions = 16,
      idleTimeoutMs = Number(process.env.MBL_IDLE_TIMEOUT_S || 900) * 1000,
      maxSessionMs = Number(process.env.MBL_SESSION_MAX_S || 7200) * 1000,
      startTimeoutMs = 120000,
      appDataDir = null,
      cacheDir = null,
    } = {}
  ) {
    this.registry = registry;
    this.useWorkers = useWorkers && process.env.MBL_NO_WORKERS !== '1';
    this.maxSessions = maxSessions;
    this.idleTimeoutMs = Math.max(0, Number(idleTimeoutMs) || 0);
    this.maxSessionMs = Math.max(0, Number(maxSessionMs) || 0);
    this.startTimeoutMs = startTimeoutMs;
    this.appDataDir = appDataDir;
    this.cacheDir = cacheDir;
    this.sessions = new Map();

    // Idle & max-age sweeper prevents leaked sessions from exhausting RAM
    this._sweeper = setInterval(() => this._sweepSessions(), 10000);
    if (this._sweeper.unref) this._sweeper.unref();
  }

  _sweepSessions() {
    if (this.sessions.size === 0) return;
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (session._clients.size > 0) {
        session.lastActivityAt = now;
        continue;
      }
      const idleExceeded = this.idleTimeoutMs > 0 && now - session.lastActivityAt > this.idleTimeoutMs;
      const ageExceeded = this.maxSessionMs > 0 && now - session.createdAt > this.maxSessionMs;
      if (idleExceeded || ageExceeded) {
        this.delete(id).catch(() => {});
      }
    }
  }

  async createSession({
    demoId,
    inputPath,
    bytes,
    fileName,
    platformHint,
    width = 390,
    height = 844,
    scale = 2,
    headless = true,
    useWorker,
    config = {},
    device,
    appDataDir,
    cacheDir,
    ...extraOpts
  }) {
    if (this.sessions.size >= this.maxSessions) {
      throw new RuntimeError(503, 'at-capacity', `Maximum concurrent session limit (${this.maxSessions}) reached`);
    }

    let resolvedPath = inputPath;
    let resolvedBytes = bytes;
    let resolvedName = fileName;
    let resolvedPlatform = platformHint;

    if (demoId) {
      const demo = this.registry.findDemo(demoId, platformHint);
      if (!demo) {
        throw new RuntimeError(404, 'demo-not-found', `Demo "${demoId}" not found`);
      }
      resolvedPath = demo.path;
      resolvedName = demo.fileName;
      resolvedPlatform = demo.platform;
    }

    if (!resolvedPath && (!resolvedBytes || resolvedBytes.length === 0)) {
      throw new RuntimeError(400, 'missing-app', 'Either demoId, inputPath, or app binary bytes must be provided');
    }

    if (resolvedPath && !fs.existsSync(resolvedPath)) {
      throw new RuntimeError(404, 'app-not-found', `App path does not exist: ${resolvedPath}`);
    }

    if (!resolvedName && resolvedPath) {
      resolvedName = path.basename(resolvedPath);
    }

    resolvedPlatform = this.registry.detectPlatform({
      bytes: resolvedBytes,
      inputPath: resolvedPath,
      fileName: resolvedName,
      platformHint: resolvedPlatform,
    });

    if (!resolvedPlatform) {
      throw new RuntimeError(
        422,
        'unknown-platform',
        `Could not auto-detect platform (Android .apk/.aab or iOS .ipa/.app/Mach-O) for "${resolvedName || 'upload'}"`
      );
    }

    // Re-check engine in case it landed after server startup
    let engine = this.registry.getEngine(resolvedPlatform);
    if (!engine?.available) {
      engine = await this.registry.loadOne(resolvedPlatform, { forceReload: true });
    }
    if (!engine?.available) {
      throw new RuntimeError(503, 'engine-unavailable', `Engine "${resolvedPlatform}" is not available: ${engine?.reason || 'missing adapter'}`);
    }

    const clampedWidth = Math.max(120, Math.min(2048, Math.round(Number(width) || 390)));
    const clampedHeight = Math.max(120, Math.min(2048, Math.round(Number(height) || 844)));
    const clampedScale = Math.max(0.5, Math.min(4, Number(scale) || 2));

    const mergedConfig = {
      ...(config && typeof config === 'object' ? config : {}),
      ...(extraOpts && typeof extraOpts === 'object' ? extraOpts : {}),
    };
    const resolvedAppDataDir = appDataDir !== undefined ? appDataDir : this.appDataDir;
    const resolvedCacheDir = cacheDir !== undefined ? cacheDir : this.cacheDir;

    const sessionId = `${resolvedPlatform.slice(0, 3)}-${crypto.randomBytes(5).toString('hex')}`;
    const opts = {
      inputPath: resolvedPath,
      bytes: resolvedBytes,
      fileName: resolvedName,
      width: clampedWidth,
      height: clampedHeight,
      scale: clampedScale,
      headless,
      config: mergedConfig,
      device,
      appDataDir: resolvedAppDataDir,
      cacheDir: resolvedCacheDir,
    };

    // Respect capabilities().selfIsolated (e.g. iOS already runs its VM inside vm-worker.mjs)
    const adapterSelfIsolated = Boolean(engine.capabilities?.selfIsolated);
    const wantOuterWorker =
      useWorker !== undefined ? (useWorker && !adapterSelfIsolated) : (this.useWorkers && !adapterSelfIsolated);

    let managed = null;
    const earlyLogs = [];
    const callbacks = {
      onFrame: (frame) => managed?.ingestFrame(frame),
      onLog: (log) => {
        if (managed) managed.pushLog(log);
        else earlyLogs.push(log);
      },
      onState: (state) => managed?.pushState(state),
      onNetwork: (entry) => managed?.pushNetwork(entry),
      onDiagnostics: (diag) => managed?.pushDiagnostics(diag),
      onCrash: (info) => managed?.handleCrash(info),
    };

    let backend;
    let workerIsolated = adapterSelfIsolated;
    const tBootStart = performance.now();

    if (wantOuterWorker) {
      try {
        backend = new WorkerSessionBackend(engine.adapterPath, resolvedPlatform, opts, callbacks, {
          startTimeoutMs: this.startTimeoutMs,
        });
        await backend.init();
        workerIsolated = true;
      } catch (workerErr) {
        // Transparent fallback to in-process execution if worker init fails
        backend = new InProcessSessionBackend(engine.adapter, resolvedPlatform, opts, callbacks);
        await backend.init();
        workerIsolated = adapterSelfIsolated;
        earlyLogs.push({
          level: 'warn',
          source: 'runtime',
          tag: 'Runtime',
          message: `Worker fallback to in-process: ${workerErr?.message || workerErr}`,
        });
      }
    } else {
      backend = new InProcessSessionBackend(engine.adapter, resolvedPlatform, opts, callbacks);
      await backend.init();
    }

    managed = new ManagedSession({
      id: sessionId,
      platform: resolvedPlatform,
      backend,
      workerIsolated,
      fileName: resolvedName,
      width: opts.width,
      height: opts.height,
      scale: opts.scale,
      config: mergedConfig,
    });

    for (const log of earlyLogs) managed.pushLog(log);

    let startResult;
    try {
      startResult = await backend.start();
    } catch (startErr) {
      if (isCleanExitZeroError(resolvedPlatform, startErr)) {
        // Clean exit-0 CLI / non-GUI iOS binary: report exited state instead of throwing a crash error
        const measuredBootMs = performance.now() - tBootStart;
        managed.bootMs = measuredBootMs;
        managed.state = 'exited';
        managed.exitInfo = startErr.exit || { code: 0, reason: 'exit', message: startErr.message };
        managed.pushLog({ level: 'info', tag: 'CLI', message: startErr.message || 'Process exited with status 0' });
        await backend.stop().catch(() => {});
        this.sessions.set(sessionId, managed);
        return managed;
      }
      // CRITICAL: always terminate & clean up worker on start() failure so workers never leak or hang shutdown!
      await backend.stop().catch(() => {});
      if (!Number.isInteger(startErr?.status)) {
        startErr.status = 422;
        startErr.code = startErr.code || 'load-failed';
      }
      throw startErr;
    }

    const { info, initialFrame } = startResult || {};
    const measuredBootMs = performance.now() - tBootStart;

    managed.appName = info?.appName || resolvedName || `${resolvedPlatform}-app`;
    managed.packageId = info?.packageId || '';
    managed.width = Number(info?.width || opts.width);
    managed.height = Number(info?.height || opts.height);
    managed.engineMode = info?.engineMode || (workerIsolated ? 'native-worker' : 'native');
    managed.bootMs = Number(info?.bootMs ?? measuredBootMs);

    if (info?.exited || info?.state === 'exited') {
      managed.state = 'exited';
      managed.exitInfo = info.exit || { code: info.exitCode ?? 0, reason: 'exit', stdout: info.stdout || '' };
      if (info.stdout) {
        managed.pushLog({ level: 'info', tag: 'stdout', message: String(info.stdout) });
      }
    } else {
      managed.state = 'running';
    }

    if (initialFrame) {
      managed.ingestFrame(initialFrame);
    }

    this.sessions.set(sessionId, managed);
    return managed;
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async listSummaries() {
    const out = [];
    for (const s of this.sessions.values()) {
      const stats = await s.getStats();
      out.push({ ...s.toSummary(), stats });
    }
    return out;
  }

  async delete(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    await session.stop();
    return true;
  }

  async stopAll() {
    clearInterval(this._sweeper);
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(all.map((s) => s.stop()));
  }
}
