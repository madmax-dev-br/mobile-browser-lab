// Multiplexed WebSocket channel client for APK Lab Relay (/mux, protocol v1).
// Avoids Chrome's 6-connection per-origin limit, CORS preflights on every request, and browser
// fetch Content-Encoding decoding failures on the per-request HTTP relay path. Falls back cleanly
// to per-request fetch whenever /mux is unavailable or closes.

const KIND_REQUEST_BODY = 1;
const KIND_RESPONSE_BODY = 2;
const CONNECT_TIMEOUT_MS = 2000;

function encodeBinaryFrame(kind, id, bytes) {
  const out = new Uint8Array(5 + bytes.length);
  const view = new DataView(out.buffer);
  out[0] = kind;
  view.setUint32(1, id >>> 0, false);
  out.set(bytes, 5);
  return out;
}

export function relayMuxUrl(origin) {
  const url = new URL('/mux', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

export function createRelayMuxPool({ WebSocketImpl = globalThis.WebSocket } = {}) {
  const channels = new Map(); // origin -> channel state

  function dropChannel(origin, state, reason) {
    if (channels.get(origin) === state) channels.delete(origin);
    state.closed = true;
    clearTimeout(state.helloTimer);
    if (state.resolveReady) {
      const r = state.resolveReady;
      state.resolveReady = null;
      r(null);
    }
    for (const [, ex] of state.exchanges) {
      ex.onError?.('ECONNRESET', reason || 'relay channel closed');
    }
    state.exchanges.clear();
    try { state.ws?.close(); } catch { /* ignore */ }
  }

  function getChannel(origin) {
    if (typeof WebSocketImpl !== 'function') return Promise.resolve(null);
    const existing = channels.get(origin);
    if (existing && !existing.closed) return existing.ready;

    const state = {
      origin,
      ws: null,
      closed: false,
      nextId: 1,
      maxBody: 32 * 1024 * 1024,
      frameSize: 65536,
      exchanges: new Map(),
      resolveReady: null,
      helloTimer: null,
      ready: null,
    };

    state.ready = new Promise((resolve) => {
      state.resolveReady = resolve;
    });
    channels.set(origin, state);

    let ws;
    try {
      ws = new WebSocketImpl(relayMuxUrl(origin));
      ws.binaryType = 'arraybuffer';
    } catch {
      dropChannel(origin, state, 'WebSocket unavailable');
      return Promise.resolve(null);
    }
    state.ws = ws;

    state.helloTimer = setTimeout(() => {
      if (state.resolveReady) dropChannel(origin, state, 'relay channel hello timed out');
    }, CONNECT_TIMEOUT_MS);

    ws.addEventListener('message', (event) => {
      if (state.closed) return;
      if (typeof event.data === 'string') {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg?.t === 'hello') {
          clearTimeout(state.helloTimer);
          if (Number.isFinite(msg.maxBody) && msg.maxBody > 0) state.maxBody = msg.maxBody;
          if (Number.isFinite(msg.frame) && msg.frame > 0) state.frameSize = msg.frame;
          if (state.resolveReady) {
            const r = state.resolveReady;
            state.resolveReady = null;
            r(state);
          }
          return;
        }
        const ex = state.exchanges.get(msg?.id);
        if (!ex) return;
        if (msg.t === 'head') {
          ex.onHead?.(msg.status, Array.isArray(msg.headers) ? msg.headers : []);
        } else if (msg.t === 'end') {
          state.exchanges.delete(msg.id);
          ex.onEnd?.();
        } else if (msg.t === 'error') {
          state.exchanges.delete(msg.id);
          ex.onError?.(String(msg.code || 'EFETCH'), String(msg.message || 'relay error'));
        }
        return;
      }

      const handleBytes = (buf) => {
        if (state.closed || !buf || buf.byteLength < 5) return;
        const view = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer, buf.byteOffset ?? 0, buf.byteLength);
        const kind = view.getUint8(0);
        if (kind !== KIND_RESPONSE_BODY) return;
        const id = view.getUint32(1, false);
        const ex = state.exchanges.get(id);
        if (!ex) return;
        const bytes = buf instanceof ArrayBuffer
          ? new Uint8Array(buf, 5)
          : new Uint8Array(buf.buffer, (buf.byteOffset ?? 0) + 5, buf.byteLength - 5);
        ex.onData?.(bytes);
        if (bytes.length > 0 && ws.readyState === 1) {
          try { ws.send(JSON.stringify({ t: 'credit', id, n: bytes.length })); } catch { /* ignore */ }
        }
      };

      if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
        handleBytes(event.data);
      } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        event.data.arrayBuffer().then(handleBytes).catch(() => {});
      }
    });

    ws.addEventListener('error', () => {
      if (state.resolveReady) dropChannel(origin, state, 'relay channel error');
    });
    ws.addEventListener('close', () => {
      dropChannel(origin, state, 'relay channel closed');
    });

    return state.ready;
  }

  return {
    async request(origin, { method, targetUrl, headers, body, clientIdentityKey = null, onHead, onData, onEnd, onError }) {
      const ch = await getChannel(origin);
      if (!ch || ch.closed || ch.ws.readyState !== 1) return null;
      const bodyBytes = body?.length ? body : null;
      const length = bodyBytes ? bodyBytes.length : 0;
      if (length > ch.maxBody) return null;

      const id = ch.nextId;
      ch.nextId = ch.nextId >= 0xffffffff ? 1 : ch.nextId + 1;
      ch.exchanges.set(id, { onHead, onData, onEnd, onError });

      const query = `?url=${encodeURIComponent(targetUrl)}${clientIdentityKey ? `&client-identity-key=${encodeURIComponent(clientIdentityKey)}` : ''}`;
      try {
        ch.ws.send(JSON.stringify({ t: 'req', id, method, query, headers, length }));
        if (bodyBytes) {
          const step = ch.frameSize;
          for (let offset = 0; offset < bodyBytes.length; offset += step) {
            const slice = bodyBytes.subarray(offset, Math.min(offset + step, bodyBytes.length));
            ch.ws.send(encodeBinaryFrame(KIND_REQUEST_BODY, id, slice));
          }
        }
      } catch {
        ch.exchanges.delete(id);
        return null;
      }

      return {
        abort() {
          if (!ch.exchanges.delete(id)) return;
          if (!ch.closed && ch.ws.readyState === 1) {
            try { ch.ws.send(JSON.stringify({ t: 'abort', id })); } catch { /* ignore */ }
          }
        },
      };
    },
    closeAll() {
      for (const [origin, state] of [...channels]) dropChannel(origin, state, 'closed');
    },
  };
}
