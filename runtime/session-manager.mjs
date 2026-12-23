import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import {
  FRAME_FORMAT,
  FORMAT_STRING_TO_CODE,
  encodeMblfFrame,
  fastFrameSignature,
  maybeCompressRgbaForWire,
} from './png.mjs';

const WORKER_SCRIPT = new URL('./session-worker.mjs', import.meta.url);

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

class WorkerSessionBackend {
  constructor(adapterPath, platform, options, callbacks) {
    this.adapterPath = adapterPath;
    this.platform = platform;
    this.options = options;
    this.callbacks = callbacks;
    this.worker = null;
    this._rpcSeq = 0;
    this._pending = new Map();
    this._readyPromise = null;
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

    this.worker = new Worker(WORKER_SCRIPT, {
      workerData: {
        adapterPath: this.adapterPath,
        platform: this.platform,
        options: opts,
      },
      transferList,
    });

    this._readyPromise = new Promise((resolve, reject) => {
      const onInitMsg = (msg) => {
        if (msg?.type === 'ready') {
          this.worker.off('message', onInitMsg);
          resolve();
        } else if (msg?.type === 'init-error') {
          this.worker.off('message', onInitMsg);
          reject(new Error(msg.error || 'Worker initialization failed'));
        }
      };
      this.worker.on('message', onInitMsg);
      this.worker.once('error', reject);
      this.worker.once('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`Session worker exited during init with code ${code}`));
        }
      });
    });

    this.worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'rpc-res') {
        const entry = this._pending.get(msg.rpcId);
        if (!entry) return;
        this._pending.delete(msg.rpcId);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'Worker RPC failed'));
      } else if (msg.type === 'event') {
        if (msg.event === 'frame') this.callbacks.onFrame?.(msg.frame);
        else if (msg.event === 'log') this.callbacks.onLog?.(msg.log);
        else if (msg.event === 'state') this.callbacks.onState?.(msg.state);
      }
    });

    this.worker.on('exit', (code) => {
      for (const [, pending] of this._pending) {
        pending.reject(new Error(`Worker exited (code ${code})`));
      }
      this._pending.clear();
    });

    await this._readyPromise;
  }

  _call(cmd, payload, timeoutMs = 30000) {
    if (!this.worker) return Promise.reject(new Error('Worker not started'));
    const rpcId = ++this._rpcSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(rpcId);
        reject(new Error(`Session worker command "${cmd}" timed out after ${timeoutMs}ms`));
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
    return this._call('start', null, 60000);
  }

  getFrame() {
    return this._call('getFrame', null, 15000);
  }

  sendInput(event) {
    return this._call('sendInput', event, 15000);
  }

  getStats() {
    return this._call('getStats', null, 5000);
  }

  async stop() {
    if (!this.worker) return;
    try {
      await this._call('stop', null, 3000);
    } catch {
      // ignore
    }
    try {
      await this.worker.terminate();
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
    let inputBytes;
    if (this.options.bytes) {
      inputBytes = new Uint8Array(this.options.bytes.byteLength);
      inputBytes.set(this.options.bytes);
    }
    this.session = await this.adapter.createSession({
      inputPath: this.options.inputPath,
      bytes: inputBytes,
      fileName: this.options.fileName,
      width: this.options.width,
      height: this.options.height,
      scale: this.options.scale,
      headless: this.options.headless ?? true,
      onFrame: (frame) => this.callbacks.onFrame?.(frame),
      onLog: (log) => this.callbacks.onLog?.(log),
      onState: (state) => this.callbacks.onState?.(state),
    });
  }

  async start() {
    const info = await this.session.start();
    let initialFrame = null;
    try {
      initialFrame = await this.session.getFrame();
    } catch {
      // optional
    }
    return { info, initialFrame };
  }

  getFrame() {
    return this.session.getFrame();
  }

  sendInput(event) {
    return this.session.sendInput(event);
  }

  async getStats() {
    return typeof this.session.getStats === 'function' ? await Promise.resolve(this.session.getStats()) : {};
  }

  async stop() {
    if (this.session && typeof this.session.stop === 'function') {
      await this.session.stop();
    }
  }
}

export class ManagedSession {
  constructor({ id, platform, backend, workerIsolated, fileName, width, height, scale }) {
    this.id = id;
    this.platform = platform;
    this.backend = backend;
    this.workerIsolated = workerIsolated;
    this.fileName = fileName;
    this.width = width;
    this.height = height;
    this.scale = scale;

    this.appName = fileName || `${platform}-app`;
    this.packageId = '';
    this.engineMode = 'native';
    this.bootMs = 0;
    this.state = 'booting';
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
    this._clients = new Map(); // WebSocketConnection -> { compress: true }
    this._pullInFlight = false;
    this._burstUntil = 0;
    this._pumpTimer = null;
    this._statsTimer = null;
    this._stopped = false;
  }

  pushLog(entry) {
    const log =
      typeof entry === 'string'
        ? { level: 'info', source: this.platform, message: entry, timestampMs: Date.now() }
        : {
            level: entry?.level || 'info',
            source: entry?.source || this.platform,
            message: entry?.message ?? String(entry),
            timestampMs: entry?.timestampMs || Date.now(),
          };

    this._logs.push(log);
    if (this._logs.length > 200) this._logs.shift();

    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'log', ...log });
    }
  }

  pushState(state) {
    const stateStr = typeof state === 'string' ? state : state?.state || 'running';
    this.state = stateStr;
    const payload = typeof state === 'object' && state !== null ? { type: 'state', ...state } : { type: 'state', state: stateStr };
    for (const ws of this._clients.keys()) {
      ws.sendJson(payload);
    }
  }

  ingestFrame(rawFrame, { forceBroadcast = false } = {}) {
    if (!rawFrame || this._stopped) return null;
    const normalized = normalizeFrameData(rawFrame, ++this._seqCounter);
    if (!normalized) return null;

    if (!normalized.width) normalized.width = this.width;
    if (!normalized.height) normalized.height = this.height;
    if (normalized.seq <= 0) normalized.seq = ++this._seqCounter;
    else this._seqCounter = Math.max(this._seqCounter, normalized.seq);

    const sig = fastFrameSignature(normalized.data, normalized.format);
    const changed = sig !== this._latestSignature;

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

    if ((changed || forceBroadcast) && this._clients.size > 0) {
      this._broadcastFrame(normalized);
    }
    return normalized;
  }

  _encodeFrameForClient(frame, compress) {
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

  _broadcastFrame(frame) {
    let cachedCompressed = null;
    let cachedRaw = null;

    for (const [ws, cfg] of this._clients.entries()) {
      if (ws.closed) continue;
      let encoded;
      if (cfg.compress) {
        if (!cachedCompressed) cachedCompressed = this._encodeFrameForClient(frame, true);
        encoded = cachedCompressed;
      } else {
        if (!cachedRaw) cachedRaw = this._encodeFrameForClient(frame, false);
        encoded = cachedRaw;
      }
      if (ws.sendBinary(encoded.packet, { droppable: true })) {
        this._sentFrames++;
        this._bytesSent += encoded.packet.length;
      }
    }
  }

  attachClient(ws, { compress = true } = {}) {
    this._clients.set(ws, { compress });
    this.lastActivityAt = Date.now();

    ws.sendJson({
      type: 'state',
      state: this.state,
      session: this.toSummary(),
    });

    // Replay recent logs
    for (const log of this._logs.slice(-40)) {
      ws.sendJson({ type: 'log', ...log });
    }

    // Immediately deliver latest frame so screen appears instantaneously
    if (this.latestFrame) {
      const { packet } = this._encodeFrameForClient(this.latestFrame, compress);
      ws.sendBinary(packet, { droppable: false });
      ws.sendJson({
        type: 'frame-meta',
        seq: this.latestFrame.seq,
        width: this.latestFrame.width,
        height: this.latestFrame.height,
        format: this.latestFrame.format,
        renderMs: this.latestFrame.renderMs,
      });
    } else {
      this.pullFrame({ forceBroadcast: true }).catch(() => {});
    }

    ws.on('message', async (data, isBinary) => {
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

      if (msg.type === 'requestFrame') {
        try {
          const frame = await this.pullFrame({ forceBroadcast: false });
          if (frame && !ws.closed) {
            const cfg = this._clients.get(ws) || { compress: true };
            const { packet } = this._encodeFrameForClient(frame, cfg.compress);
            ws.sendBinary(packet, { droppable: false });
          }
        } catch (err) {
          ws.sendJson({ type: 'error', message: err?.message || String(err) });
        }
        return;
      }

      if (msg.type === 'setConfig') {
        const cfg = this._clients.get(ws);
        if (cfg && typeof msg.compress === 'boolean') {
          cfg.compress = msg.compress;
        }
        return;
      }

      if (msg.type === 'ping') {
        ws.sendJson({ type: 'pong', ts: msg.ts ?? Date.now() });
        return;
      }

      // Forward interactive input event to engine
      try {
        await this.sendInput(msg);
      } catch (err) {
        ws.sendJson({ type: 'error', message: err?.message || String(err) });
      }
    });

    ws.on('error', () => {
      this._clients.delete(ws);
      if (this._clients.size === 0) {
        this._stopTimers();
      }
    });

    ws.on('close', () => {
      this._clients.delete(ws);
      if (this._clients.size === 0) {
        this._stopTimers();
      }
    });

    this._ensureTimers();
  }

  _ensureTimers() {
    if (this._stopped) return;
    if (!this._pumpTimer) {
      const tick = async () => {
        if (this._stopped || this._clients.size === 0) {
          this._pumpTimer = null;
          return;
        }
        try {
          await this.pullFrame({ forceBroadcast: false });
        } catch {
          // ignore transient pull errors
        }
        if (!this._stopped && this._clients.size > 0) {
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
        if (this._stopped || this._clients.size === 0) return;
        const stats = await this.getStats();
        for (const ws of this._clients.keys()) {
          ws.sendJson({ type: 'stats', ...stats });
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

  async pullFrame({ forceBroadcast = false } = {}) {
    if (this._stopped) return this.latestFrame;
    if (this._pullInFlight) return this.latestFrame;
    this._pullInFlight = true;
    const t0 = performance.now();
    try {
      const frame = await this.backend.getFrame();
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
    if (this._stopped) throw new Error('Session stopped');
    this.lastActivityAt = Date.now();
    this._burstUntil = Date.now() + 1200;
    const result = await this.backend.sendInput(event);
    // Grab updated frame right away so taps/clicks feel instant
    try {
      await this.pullFrame({ forceBroadcast: false });
    } catch {
      // ignore if frame arrives async
    }
    return result;
  }

  async getStats() {
    let adapterStats = {};
    if (!this._stopped) {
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
    const p95FrameMs = sorted.length > 0 ? Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].toFixed(2)) : 0;
    const lastFrameMs = this._renderTimes.length > 0 ? Number(this._renderTimes[this._renderTimes.length - 1].toFixed(2)) : 0;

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
      frameCount: Math.max(this._frameCount, Number(adapterStats.frameCount || 0)),
      sentFrames: this._sentFrames,
      droppedFrames,
      lastFrameMs: adapterStats.lastFrameMs ?? lastFrameMs,
      avgFrameMs,
      p95FrameMs,
      fps: adapterStats.fps ?? this._fpsWindow.length,
      bytesSent: this._bytesSent,
      compressionRatio: this._lastCompressionRatio,
      memBytes: adapterStats.memBytes || adapterStats.workerRssBytes || process.memoryUsage().rss,
      clients: this._clients.size,
      state: this.state,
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
      clients: this._clients.size,
      wsUrl: `/ws/session/${this.id}`,
      frameUrl: `/api/sessions/${this.id}/frame`,
      createdAt: this.createdAt,
    };
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this.state = 'stopped';
    this._stopTimers();
    for (const ws of this._clients.keys()) {
      ws.sendJson({ type: 'state', state: 'stopped' });
      ws.close(1000, 'Session closed');
    }
    this._clients.clear();
    await this.backend.stop();
  }
}

export class SessionManager {
  constructor(registry, { useWorkers = true, maxSessions = 16 } = {}) {
    this.registry = registry;
    this.useWorkers = useWorkers && process.env.MBL_NO_WORKERS !== '1';
    this.maxSessions = maxSessions;
    this.sessions = new Map();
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
  }) {
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(`Maximum concurrent session limit (${this.maxSessions}) reached`);
    }

    let resolvedPath = inputPath;
    let resolvedBytes = bytes;
    let resolvedName = fileName;
    let resolvedPlatform = platformHint;

    if (demoId) {
      const demo = this.registry.findDemo(demoId);
      if (!demo) {
        throw new Error(`Demo "${demoId}" not found`);
      }
      resolvedPath = demo.path;
      resolvedName = demo.fileName;
      resolvedPlatform = demo.platform;
    }

    if (!resolvedPath && (!resolvedBytes || resolvedBytes.length === 0)) {
      throw new Error('Either demoId, inputPath, or app binary bytes must be provided');
    }

    if (resolvedPath && !fs.existsSync(resolvedPath)) {
      throw new Error(`App path does not exist: ${resolvedPath}`);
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
      throw new Error(`Could not auto-detect platform (Android .apk or iOS .ipa/.app) for "${resolvedName || 'upload'}"`);
    }

    // Re-check engine in case it landed after server startup
    let engine = this.registry.getEngine(resolvedPlatform);
    if (!engine?.available) {
      engine = await this.registry.loadOne(resolvedPlatform, { forceReload: true });
    }
    if (!engine?.available) {
      throw new Error(`Engine "${resolvedPlatform}" is not available: ${engine?.reason || 'missing adapter'}`);
    }

    const sessionId = `${resolvedPlatform.slice(0, 3)}-${crypto.randomBytes(5).toString('hex')}`;
    const opts = {
      inputPath: resolvedPath,
      bytes: resolvedBytes,
      fileName: resolvedName,
      width: Number(width) || 390,
      height: Number(height) || 844,
      scale: Number(scale) || 2,
      headless,
    };

    const wantWorker = useWorker !== undefined ? useWorker : this.useWorkers;
    let managed = null;
    const callbacks = {
      onFrame: (frame) => managed?.ingestFrame(frame),
      onLog: (log) => managed?.pushLog(log),
      onState: (state) => managed?.pushState(state),
    };

    let backend;
    let workerIsolated = false;
    const tBootStart = performance.now();

    if (wantWorker) {
      try {
        backend = new WorkerSessionBackend(engine.adapterPath, resolvedPlatform, opts, callbacks);
        await backend.init();
        workerIsolated = true;
      } catch (workerErr) {
        // Transparent fallback to in-process execution if worker init fails
        backend = new InProcessSessionBackend(engine.adapter, resolvedPlatform, opts, callbacks);
        await backend.init();
        workerIsolated = false;
        callbacks.onLog({
          level: 'warn',
          source: 'runtime',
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
    });

    const { info, initialFrame } = await backend.start();
    const measuredBootMs = performance.now() - tBootStart;

    managed.appName = info?.appName || resolvedName || `${resolvedPlatform}-app`;
    managed.packageId = info?.packageId || '';
    managed.width = Number(info?.width || opts.width);
    managed.height = Number(info?.height || opts.height);
    managed.engineMode = info?.engineMode || (workerIsolated ? 'native-worker' : 'native');
    managed.bootMs = Number(info?.bootMs ?? measuredBootMs);
    managed.state = 'running';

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
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(all.map((s) => s.stop()));
  }
}
