/**
 * Mobile Browser Lab — Native Host API & Binary WebSocket (MBLF) Client
 * Zero external dependencies. Parses 16-byte MBLF binary frames:
 *   [0..3]   magic   u32 ('MBLF' = 0x4D424C46)
 *   [4..7]   seq     u32
 *   [8..9]   width   u16
 *   [10..11] height  u16
 *   [12]     format  u8  (0=RGBA, 1=PNG, 2=SVG, 3=HTML, 4=ZLIB_RGBA)
 *   [13]     flags   u8
 *   [14..15] reserved u16
 *   [16..]   payload bytes
 */

export const MBLF_MAGIC = 0x4d424c46; // 'MBLF'
export const MBLF_MAGIC_LE = 0x464c424d;

export const FRAME_FORMAT = Object.freeze({
  RGBA: 0,
  PNG: 1,
  SVG: 2,
  HTML: 3,
  ZLIB_RGBA: 4,
});

export const FORMAT_NAMES = Object.freeze({
  0: 'RGBA',
  1: 'PNG',
  2: 'SVG',
  3: 'HTML',
  4: 'ZLIB_RGBA',
});

/**
 * Normalize an API base URL (strip trailing slashes).
 * Empty string means same-deployment relative URLs.
 */
export function normalizeBaseUrl(baseUrl) {
  if (!baseUrl) return '';
  return String(baseUrl).trim().replace(/\/+$/, '');
}

/**
 * Resolve the deployed application base URL (without trailing slash), preserving
 * any deployment subpath such as GitHub Pages `/mobile-browser-lab`:
 *  - http://127.0.0.1:8787/                          -> "http://127.0.0.1:8787"
 *  - https://madmax-dev-br.github.io/mobile-browser-lab/ -> "https://madmax-dev-br.github.io/mobile-browser-lab"
 *  - https://madmax-dev-br.github.io/mobile-browser-lab/index.html -> "https://madmax-dev-br.github.io/mobile-browser-lab"
 */
export function getAppBaseUrl({ allowFileFallback = false } = {}) {
  try {
    const dirUrl = new URL('./', import.meta.url);
    if (dirUrl.protocol === 'http:' || dirUrl.protocol === 'https:') {
      return dirUrl.href.replace(/\/+$/, '');
    }
  } catch {
    // Fallback to document.baseURI below
  }
  if (typeof document !== 'undefined' && document.baseURI) {
    try {
      const dirUrl = new URL('./', document.baseURI);
      if (dirUrl.protocol === 'http:' || dirUrl.protocol === 'https:') {
        return dirUrl.href.replace(/\/+$/, '');
      }
    } catch {
      // ignore
    }
  }
  return allowFileFallback ? 'http://127.0.0.1:8787' : '';
}

/**
 * Resolve a subpath-safe asset or API URL against an optional custom baseUrl
 * or the current deployed application base directory.
 */
export function resolveAppAssetUrl(relPath, baseUrl = '') {
  const raw = String(relPath || '');
  if (!raw) return normalizeBaseUrl(baseUrl) || getAppBaseUrl();
  if (/^https?:\/\//i.test(raw)) return raw;
  const cleanRel = raw.replace(/^\.\//, '').replace(/^\/+/, '');
  const base = normalizeBaseUrl(baseUrl) || getAppBaseUrl();
  return base ? `${base}/${cleanRel}` : `./${cleanRel}`;
}

/**
 * Probe GET api/health with a crisp timeout to determine if a Native Host is live.
 */
export async function probeHealth(baseUrl = '', timeoutMs = 2200) {
  const url = resolveAppAssetUrl('api/health', baseUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('json')) return null;
    const data = await res.json();
    if (!data || data.ok !== true || data.mode !== 'native') return null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch demo catalog from GET api/demos and normalize across response shapes.
 */
export async function fetchNativeDemos(baseUrl = '') {
  const res = await fetch(resolveAppAssetUrl('api/demos', baseUrl), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching demos`);
  const payload = await res.json();
  return normalizeDemoList(payload, baseUrl);
}

/**
 * Normalize demo responses whether flat array, { demos: [...] }, or { android: [...], ios: [...] }.
 */
export function normalizeDemoList(payload, baseUrl = '') {
  const list = [];
  const pushEntry = (item, fallbackPlatform) => {
    if (!item || typeof item !== 'object') return;
    const fileName = item.fileName || item.filename || item.file || '';
    const platform =
      item.platform ||
      fallbackPlatform ||
      (/\.ipa$|\.app(\.zip)?$/i.test(fileName) ? 'ios' : 'android');
    const rawUrl = item.url || (fileName ? `demos/${platform}/${encodeURIComponent(fileName)}` : '');
    const resolvedUrl = rawUrl ? resolveAppAssetUrl(rawUrl, baseUrl) : '';
    list.push({
      id: item.id || `${platform}-${fileName || list.length}`,
      platform,
      name: item.name || fileName.replace(/\.(apk|ipa|app\.zip|zip)$/i, '') || 'Demo App',
      fileName,
      url: resolvedUrl,
      path: item.path || '',
      sizeBytes: Number(item.sizeBytes || item.size || 0),
      description: item.description || (platform === 'ios' ? 'iOS demo bundle' : 'Android demo APK'),
    });
  };

  if (Array.isArray(payload)) {
    for (const item of payload) pushEntry(item);
  } else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.demos)) {
      for (const item of payload.demos) pushEntry(item);
    }
    if (Array.isArray(payload.android)) {
      for (const item of payload.android) pushEntry(item, 'android');
    }
    if (Array.isArray(payload.ios)) {
      for (const item of payload.ios) pushEntry(item, 'ios');
    }
  }
  return list;
}

/**
 * Create a native host session from either a demoId or raw binary bytes / File.
 */
export async function createNativeSession(baseUrl = '', opts = {}) {
  const width = opts.width || 390;
  const height = opts.height || 844;
  const sessionsEndpoint = resolveAppAssetUrl('api/sessions', baseUrl);

  let res;
  if (opts.demoId) {
    res = await fetch(sessionsEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        demoId: opts.demoId,
        platform: opts.platform || undefined,
        width,
        height,
      }),
    });
  } else if (opts.bytes || opts.file) {
    const fileName = opts.fileName || (opts.file && opts.file.name) || 'app.bin';
    const safeHeaderName = /^[\x20-\x7e]+$/.test(fileName)
      ? fileName
      : encodeURIComponent(fileName);
    const body = opts.bytes || (await opts.file.arrayBuffer());
    const qs = new URLSearchParams({ width: String(width), height: String(height) });
    if (opts.platform) qs.set('platform', opts.platform);
    res = await fetch(`${sessionsEndpoint}?${qs.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': safeHeaderName,
        Accept: 'application/json',
      },
      body,
    });
  } else {
    throw new Error('createNativeSession requires demoId, file, or bytes');
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON error body
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `Failed to boot session (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return {
    ...data,
    sessionId: data.sessionId || data.id,
  };
}

export async function stopNativeSession(baseUrl = '', sessionId) {
  if (!sessionId) return;
  try {
    await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}`, baseUrl), {
      method: 'DELETE',
    });
  } catch {
    // Ignore cleanup network errors
  }
}

export async function fetchNativeSession(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  try {
    const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}`, baseUrl), {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = await res.json();
    const s = data?.session || data;
    if (!s || !(s.sessionId || s.id)) return null;
    return { ...s, sessionId: s.sessionId || s.id };
  } catch {
    return null;
  }
}

export async function listNativeSessions(baseUrl = '') {
  try {
    const res = await fetch(resolveAppAssetUrl('api/sessions', baseUrl), {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data?.sessions) ? data.sessions : Array.isArray(data) ? data : [];
    return list.map((s) => ({ ...s, sessionId: s.sessionId || s.id })).filter((s) => s.sessionId);
  } catch {
    return [];
  }
}

export async function sendNativeInputHttp(baseUrl = '', sessionId, event) {
  if (!sessionId) return;
  try {
    await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/input`, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
  } catch {
    // Ignore transient errors
  }
}

export async function fetchNativeFrameHttp(baseUrl = '', sessionId, format = 'raw') {
  const res = await fetch(
    `${resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/frame`, baseUrl)}?format=${encodeURIComponent(format)}`,
    { cache: 'no-store' }
  );
  if (!res.ok) return null;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('image/png')) {
    return {
      format: FRAME_FORMAT.PNG,
      payload: new Uint8Array(await res.arrayBuffer()),
      width: Number(res.headers.get('x-frame-width') || 0),
      height: Number(res.headers.get('x-frame-height') || 0),
    };
  }
  if (ct.includes('image/svg')) {
    return {
      format: FRAME_FORMAT.SVG,
      payload: new Uint8Array(await res.arrayBuffer()),
      width: Number(res.headers.get('x-frame-width') || 0),
      height: Number(res.headers.get('x-frame-height') || 0),
    };
  }
  if (ct.includes('text/html')) {
    return {
      format: FRAME_FORMAT.HTML,
      payload: new Uint8Array(await res.arrayBuffer()),
      width: Number(res.headers.get('x-frame-width') || 0),
      height: Number(res.headers.get('x-frame-height') || 0),
    };
  }
  if (ct.includes('application/octet-stream')) {
    const buf = await res.arrayBuffer();
    const parsed = parseMblfFrame(buf);
    if (parsed) return parsed;
    return {
      format: FRAME_FORMAT.RGBA,
      payload: new Uint8Array(buf),
      width: Number(res.headers.get('x-frame-width') || 390),
      height: Number(res.headers.get('x-frame-height') || 844),
    };
  }
  return null;
}

/**
 * Parse a 16-byte MBLF binary frame header + payload slice.
 */
export function parseMblfFrame(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 16) {
    return null;
  }
  const view = new DataView(arrayBuffer);
  const magicBE = view.getUint32(0, false);
  let littleEndian = false;
  if (magicBE === MBLF_MAGIC) {
    littleEndian = false;
  } else if (magicBE === MBLF_MAGIC_LE) {
    littleEndian = true;
  } else {
    return null;
  }

  const seq = view.getUint32(4, littleEndian);
  const width = view.getUint16(8, littleEndian);
  const height = view.getUint16(10, littleEndian);
  const format = view.getUint8(12);
  const flags = view.getUint8(13);
  const reserved = view.getUint16(14, littleEndian);
  const payload = new Uint8Array(arrayBuffer, 16);

  return {
    seq,
    width,
    height,
    format,
    formatName: FORMAT_NAMES[format] || `FMT_${format}`,
    flags,
    reserved,
    payload,
    byteLength: arrayBuffer.byteLength,
  };
}

/**
 * Decompress a ZLIB/deflate compressed Uint8Array using native DecompressionStream.
 */
export async function inflateZlibRgba(compressedBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser does not support DecompressionStream');
  }
  const tryFormat = async (algo) => {
    const ds = new DecompressionStream(algo);
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressedBytes).then(() => writer.close());
    const chunks = [];
    let total = 0;
    const reader = ds.readable.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  };

  try {
    return await tryFormat('deflate');
  } catch {
    return await tryFormat('deflate-raw');
  }
}

/**
 * Build WebSocket URL from baseUrl + server-returned wsUrl or sessionId.
 */
export function resolveWsUrl(baseUrl, wsUrl, sessionId) {
  if (wsUrl && /^wss?:\/\//i.test(wsUrl)) return wsUrl;
  const httpBase = normalizeBaseUrl(baseUrl) || getAppBaseUrl({ allowFileFallback: true });
  const wsBase = httpBase.replace(/^http/i, 'ws');
  const relPath = (wsUrl || `ws/session/${encodeURIComponent(sessionId)}`).replace(/^\/+/, '');
  return `${wsBase}/${relPath}`;
}

/**
 * Managed Native Session WebSocket Client with binary MBLF streaming,
 * input forwarding, keep-alive, and HTTP fallback polling if WS disconnects.
 */
export class NativeSessionClient {
  constructor({ baseUrl = '', sessionId, wsUrl, onFrame, onStats, onLog, onState, onError, onTransport }) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.sessionId = sessionId;
    this.wsUrl = resolveWsUrl(this.baseUrl, wsUrl, sessionId);
    this.onFrame = onFrame || (() => {});
    this.onStats = onStats || (() => {});
    this.onLog = onLog || (() => {});
    this.onState = onState || (() => {});
    this.onError = onError || (() => {});
    this.onTransport = onTransport || (() => {});

    this.ws = null;
    this.closed = false;
    this.connected = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.pollTimer = null;
    this.lastMoveSentAt = 0;
  }

  connect() {
    if (this.closed) return;
    this._clearTimers();
    this.onTransport('WS Connecting…');

    try {
      const ws = new WebSocket(this.wsUrl);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.closed) {
          ws.close();
          return;
        }
        this.connected = true;
        this.reconnectAttempt = 0;
        this._stopHttpPoll();
        this.onTransport('WS Binary MBLF');
        this.send({ type: 'requestFrame' });
      });

      ws.addEventListener('message', (ev) => {
        if (this.closed) return;
        if (ev.data instanceof ArrayBuffer) {
          const frame = parseMblfFrame(ev.data);
          if (frame) {
            this.onFrame(frame);
          }
          return;
        }
        if (typeof ev.data === 'string') {
          let msg;
          try {
            msg = JSON.parse(ev.data);
          } catch {
            return;
          }
          this._handleJsonMessage(msg);
        }
      });

      ws.addEventListener('error', () => {
        // 'close' event handles retry/fallback cleanly
      });

      ws.addEventListener('close', () => {
        this.connected = false;
        if (this.closed) return;
        this.onTransport('HTTP Fallback');
        this._startHttpPoll();
        this.reconnectAttempt += 1;
        if (this.reconnectAttempt <= 6) {
          const delay = Math.min(4000, 350 * this.reconnectAttempt);
          this.reconnectTimer = setTimeout(() => this.connect(), delay);
        }
      });
    } catch (err) {
      this.onError(err);
      this.onTransport('HTTP Fallback');
      this._startHttpPoll();
    }
  }

  _handleJsonMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'stats':
        this.onStats(msg);
        break;
      case 'log':
        this.onLog(msg);
        break;
      case 'state':
        this.onState(msg);
        break;
      case 'frame-meta':
        this.onStats({ lastFrameMs: msg.renderMs, seq: msg.seq, format: msg.format });
        break;
      case 'error':
        this.onError(new Error(msg.message || msg.error || 'Native engine error'));
        break;
      default:
        break;
    }
  }

  send(event) {
    if (this.closed) return;
    // Light throttle for high-frequency pointermove over WS
    if (event && event.type === 'pointermove') {
      const now = performance.now();
      if (now - this.lastMoveSentAt < 12) return;
      this.lastMoveSentAt = now;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(event));
        return;
      } catch {
        // Fall through to HTTP input
      }
    }
    if (event && event.type !== 'requestFrame') {
      sendNativeInputHttp(this.baseUrl, this.sessionId, event);
    }
  }

  _startHttpPoll() {
    if (this.pollTimer || this.closed) return;
    const tick = async () => {
      if (this.closed || this.connected) return;
      try {
        const frame = await fetchNativeFrameHttp(this.baseUrl, this.sessionId, 'raw');
        if (frame && !this.closed) {
          this.onFrame(frame);
        }
      } catch {
        // Ignore polling errors
      }
      if (!this.closed && !this.connected) {
        this.pollTimer = setTimeout(tick, 220);
      }
    };
    this.pollTimer = setTimeout(tick, 120);
  }

  _stopHttpPoll() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _clearTimers() {
    this._stopHttpPoll();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  close() {
    this.closed = true;
    this.connected = false;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Session closed');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
