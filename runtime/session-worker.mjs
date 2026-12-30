import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

if (!parentPort) {
  throw new Error('session-worker.mjs must be launched as a worker_thread');
}

let session = null;
let stopped = false;

function serializeFrame(frame) {
  if (!frame) return { frame: null, transfer: [] };
  const format = String(frame.format || 'rgba').toLowerCase();
  let data = frame.data;
  const transfer = [];

  if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
    // Always copy into a fresh ArrayBuffer so we never detach an adapter's reused framebuffer!
    const cloned = new Uint8Array(data.byteLength);
    cloned.set(data);
    data = cloned;
    transfer.push(cloned.buffer);
  } else if (data instanceof ArrayBuffer) {
    const cloned = data.slice(0);
    data = new Uint8Array(cloned);
    transfer.push(cloned);
  } else if (typeof data !== 'string') {
    data = String(data ?? '');
  }

  return {
    frame: {
      width: Number(frame.width || 0),
      height: Number(frame.height || 0),
      format,
      data,
      seq: Number(frame.seq ?? 0),
      timestampMs: Number(frame.timestampMs ?? Date.now()),
      renderMs: Number(frame.renderMs ?? 0),
    },
    transfer,
  };
}

function sendRpcOk(rpcId, result, transfer = []) {
  parentPort.postMessage({ type: 'rpc-res', rpcId, ok: true, result }, transfer);
}

function sendRpcErr(rpcId, err) {
  parentPort.postMessage({
    type: 'rpc-res',
    rpcId,
    ok: false,
    error: err?.message || String(err),
    status: Number.isInteger(err?.status) ? err.status : undefined,
    code: typeof err?.code === 'string' ? err.code : undefined,
    details: err?.details,
    exit: err?.exit,
    stack: err?.stack,
  });
}

function normalizeLog(entry, platform) {
  if (typeof entry === 'string') {
    return { platform, level: 'info', source: platform, message: entry, timestampMs: Date.now() };
  }
  const out = {
    platform: entry?.platform || platform,
    level: entry?.level || 'info',
    source: entry?.source || entry?.platform || platform,
    message: entry?.message ?? String(entry),
    timestampMs: entry?.timestampMs || Date.now(),
  };
  if (entry?.tag) out.tag = String(entry.tag);
  if (entry?.stream) out.stream = String(entry.stream);
  if (entry?.subsystem) out.subsystem = String(entry.subsystem);
  if (entry?.category) out.category = String(entry.category);
  return out;
}

async function initSession() {
  const { adapterPath, platform, options } = workerData;
  const mod = await import(pathToFileURL(adapterPath).href);
  if (typeof mod.createSession !== 'function') {
    throw new Error(`Adapter at ${adapterPath} does not export createSession`);
  }

  const inputBytes = options.bytes ? new Uint8Array(options.bytes) : undefined;
  const cfg = options.config && typeof options.config === 'object' ? options.config : {};
  const dev = options.device && typeof options.device === 'object' ? options.device : {};

  // Flatten top-level & nested config/device options so both adapters receive all supported knobs
  const createOpts = {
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
    onFrame: (frame) => {
      if (stopped) return;
      const { frame: out, transfer } = serializeFrame(frame);
      if (out) {
        parentPort.postMessage({ type: 'event', event: 'frame', frame: out }, transfer);
      }
    },
    onLog: (entry) => {
      if (stopped) return;
      parentPort.postMessage({ type: 'event', event: 'log', log: normalizeLog(entry, platform) });
    },
    onState: (state) => {
      if (stopped) return;
      parentPort.postMessage({ type: 'event', event: 'state', state });
    },
    onNetwork: (entry) => {
      if (stopped) return;
      parentPort.postMessage({ type: 'event', event: 'network', entry });
    },
    onDiagnostics: (diagnostics) => {
      if (stopped) return;
      parentPort.postMessage({ type: 'event', event: 'diagnostics', diagnostics });
    },
  };

  session = await mod.createSession(createOpts);
  parentPort.postMessage({ type: 'ready' });
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const { rpcId, cmd, payload } = msg;

  try {
    if (!session) {
      throw new Error('Worker session not initialized');
    }

    if (cmd === 'start') {
      const info = await session.start();
      let initialFrame = null;
      let transfer = [];
      try {
        const f = await session.getFrame();
        const serialized = serializeFrame(f);
        initialFrame = serialized.frame;
        transfer = serialized.transfer;
      } catch {
        // adapter may push frame asynchronously or have no frame on CLI exit
      }
      sendRpcOk(rpcId, { info, initialFrame }, transfer);
      return;
    }

    if (cmd === 'getFrame') {
      const f = await session.getFrame(payload || {});
      const { frame, transfer } = serializeFrame(f);
      sendRpcOk(rpcId, frame, transfer);
      return;
    }

    if (cmd === 'sendInput') {
      const res = await session.sendInput(payload || {});
      sendRpcOk(rpcId, res ?? { ok: true });
      return;
    }

    if (cmd === 'setDevice' || cmd === 'configure') {
      const fn = session.setDevice || session.configure;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, { supported: false, applied: false });
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, { supported: true, applied: true, result: res ?? null });
      return;
    }

    if (cmd === 'relaunch') {
      const fn = session.relaunch || session.reloadActivity || session.restart;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, { supported: false });
        return;
      }
      const arg = payload?.mode && fn === session.reloadActivity ? payload.mode : payload || undefined;
      const res = await fn.call(session, arg);
      sendRpcOk(rpcId, { supported: true, result: res ?? null });
      return;
    }

    if (cmd === 'openIntent') {
      const fn = session.openIntent || session.startIntent;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, { supported: false });
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, { supported: true, result: res ?? null });
      return;
    }

    if (cmd === 'openURL') {
      const fn = session.openURL || session.openIntent;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, { supported: false });
        return;
      }
      const arg = typeof payload === 'string' ? payload : payload?.url;
      const res = await fn.call(session, fn === session.openIntent ? { action: 'android.intent.action.VIEW', data: arg } : arg);
      sendRpcOk(rpcId, { supported: true, result: res ?? null });
      return;
    }

    if (cmd === 'memoryWarning') {
      if (typeof session.memoryWarning !== 'function') {
        sendRpcOk(rpcId, { supported: false });
        return;
      }
      const res = await session.memoryWarning(payload || {});
      sendRpcOk(rpcId, { supported: true, result: res ?? null });
      return;
    }

    if (cmd === 'getLayoutBounds') {
      const fn = session.getLayoutBounds || session.layoutBounds;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, null);
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, res ?? null);
      return;
    }

    if (cmd === 'getViewTree') {
      const fn = session.getViewTree || session.viewTree || session.inspectCompose;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, null);
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, res ?? null);
      return;
    }

    if (cmd === 'getDiagnostics') {
      const fn = session.getDiagnostics || session.diagnostic;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, null);
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, res ?? null);
      return;
    }

    if (cmd === 'getNetworkLog') {
      const fn = session.getNetworkLog || session.networkLog;
      if (typeof fn !== 'function') {
        sendRpcOk(rpcId, null);
        return;
      }
      const res = await fn.call(session, payload || {});
      sendRpcOk(rpcId, res ?? null);
      return;
    }

    if (cmd === 'setNetworkRules') {
      const p = payload || {};
      if (typeof session.setNetworkRules === 'function') {
        const res = await session.setNetworkRules(p);
        sendRpcOk(rpcId, { supported: true, result: res ?? null });
        return;
      }
      const applied = {};
      if (p.mock && typeof session.setMock === 'function') applied.mock = await session.setMock(p.mock);
      if (p.removeMockId && typeof session.removeMock === 'function') applied.removedMock = await session.removeMock(p.removeMockId);
      if (p.block && typeof session.setBlock === 'function') applied.block = await session.setBlock(p.block);
      if (p.removeBlockId && typeof session.removeBlock === 'function') applied.removedBlock = await session.removeBlock(p.removeBlockId);
      if (Array.isArray(p.hostRedirects || p.hostMap) && typeof session.setHostRedirects === 'function') {
        applied.hostRedirects = await session.setHostRedirects(p.hostRedirects || p.hostMap);
      }
      if (p.har && typeof session.setHarReplay === 'function') applied.har = await session.setHarReplay(p.har);
      if (Object.keys(applied).length === 0 && typeof (session.setDevice || session.configure) === 'function') {
        const fn = session.setDevice || session.configure;
        applied.device = await fn.call(session, { network: p });
      }
      sendRpcOk(rpcId, { supported: Object.keys(applied).length > 0, applied });
      return;
    }

    if (cmd === 'pluginQuery') {
      if (typeof session.pluginQuery !== 'function') {
        sendRpcOk(rpcId, { supported: false });
        return;
      }
      const res = await session.pluginQuery(payload?.query, payload?.args ?? {});
      sendRpcOk(rpcId, { supported: true, result: res ?? null });
      return;
    }

    if (cmd === 'getStats') {
      const stats = typeof session.getStats === 'function' ? await Promise.resolve(session.getStats()) : {};
      sendRpcOk(rpcId, {
        ...stats,
        workerRssBytes: process.memoryUsage().rss,
      });
      return;
    }

    if (cmd === 'stop') {
      stopped = true;
      if (typeof session.stop === 'function') {
        await session.stop();
      }
      sendRpcOk(rpcId, { ok: true });
      setTimeout(() => process.exit(0), 20);
      return;
    }

    throw new Error(`Unknown worker command: ${cmd}`);
  } catch (err) {
    sendRpcErr(rpcId, err);
  }
});

initSession().catch((err) => {
  parentPort.postMessage({
    type: 'init-error',
    error: err?.message || String(err),
    status: Number.isInteger(err?.status) ? err.status : undefined,
    code: typeof err?.code === 'string' ? err.code : undefined,
    details: err?.details,
    stack: err?.stack,
  });
  process.exit(1);
});
