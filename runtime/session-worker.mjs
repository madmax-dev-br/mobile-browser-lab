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
    stack: err?.stack,
  });
}

async function initSession() {
  const { adapterPath, options } = workerData;
  const mod = await import(pathToFileURL(adapterPath).href);
  if (typeof mod.createSession !== 'function') {
    throw new Error(`Adapter at ${adapterPath} does not export createSession`);
  }

  const inputBytes = options.bytes ? new Uint8Array(options.bytes) : undefined;

  session = await mod.createSession({
    inputPath: options.inputPath,
    bytes: inputBytes,
    fileName: options.fileName,
    width: options.width,
    height: options.height,
    scale: options.scale,
    headless: options.headless ?? true,
    onFrame: (frame) => {
      if (stopped) return;
      const { frame: out, transfer } = serializeFrame(frame);
      if (out) {
        parentPort.postMessage({ type: 'event', event: 'frame', frame: out }, transfer);
      }
    },
    onLog: (entry) => {
      if (stopped) return;
      const normalized =
        typeof entry === 'string'
          ? { level: 'info', message: entry, timestampMs: Date.now() }
          : {
              level: entry?.level || 'info',
              source: entry?.source || workerData.platform,
              message: entry?.message ?? String(entry),
              timestampMs: entry?.timestampMs || Date.now(),
            };
      parentPort.postMessage({ type: 'event', event: 'log', log: normalized });
    },
    onState: (state) => {
      if (stopped) return;
      parentPort.postMessage({ type: 'event', event: 'state', state });
    },
  });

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
        // adapter may push frame asynchronously
      }
      sendRpcOk(rpcId, { info, initialFrame }, transfer);
      return;
    }

    if (cmd === 'getFrame') {
      const f = await session.getFrame();
      const { frame, transfer } = serializeFrame(f);
      sendRpcOk(rpcId, frame, transfer);
      return;
    }

    if (cmd === 'sendInput') {
      const res = await session.sendInput(payload || {});
      sendRpcOk(rpcId, res ?? { ok: true });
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
    stack: err?.stack,
  });
  process.exit(1);
});
