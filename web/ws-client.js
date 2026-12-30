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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const LNA_PERMISSION_NAMES = ['loopback-network', 'local-network-access'];

/**
 * Normalize an API base URL (strip trailing slashes).
 * Empty string means same-deployment relative URLs.
 */
export function normalizeBaseUrl(baseUrl) {
  if (!baseUrl) return '';
  return String(baseUrl).trim().replace(/\/+$/, '');
}

/**
 * Check Chrome's Local Network Access permission before auto-probing loopback
 * from a public HTTPS origin so we avoid unsolicited browser prompts.
 * Returns: 'granted' | 'prompt' | 'denied' | 'unsupported'
 */
export async function localNetworkAccess({
  permissions = globalThis.navigator?.permissions,
  location = globalThis.location,
} = {}) {
  try {
    if (LOOPBACK_HOSTS.has(String(location?.hostname ?? ''))) return 'granted';
  } catch {
    // fall through
  }
  if (typeof permissions?.query !== 'function') return 'unsupported';
  for (const name of LNA_PERMISSION_NAMES) {
    try {
      const status = await permissions.query({ name });
      if (['granted', 'prompt', 'denied'].includes(status?.state)) return status.state;
    } catch {
      // unknown permission name in this browser
    }
  }
  return 'unsupported';
}

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Resolve the deployed application base URL (without trailing slash), preserving
 * any deployment subpath such as GitHub Pages `/mobile-browser-lab`.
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
 * Probe GET <origin>/hello to detect a local APK Lab Relay (or co-hosted native server relay).
 */
export async function probeRelay(baseUrl = 'http://127.0.0.1:8787', timeoutMs = 1500) {
  const origin = normalizeBaseUrl(baseUrl) || 'http://127.0.0.1:8787';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/hello`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      signal: ctrl.signal,
    });
    if (!res.ok) return { found: false, reason: `HTTP ${res.status}` };
    const body = await res.json();
    if (!body || body.relay !== 'apk-lab-relay') {
      return { found: false, reason: 'Not an apk-lab-relay endpoint' };
    }
    return {
      found: true,
      origin,
      version: typeof body.version === 'string' ? body.version.slice(0, 32) : '',
      features: Array.isArray(body.features) ? body.features.map(String) : [],
      platforms: Array.isArray(body.platforms) ? body.platforms.map(String) : [],
    };
  } catch {
    return { found: false, reason: `No relay answering at ${origin}` };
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
 * Preserves both `id` and `demoId` (e.g. `android:android-dashboard`).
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
    const id = String(item.id || `${platform}-${fileName || list.length}`);
    const demoId = String(item.demoId || `${platform}:${id}`);
    list.push({
      id,
      demoId,
      platform,
      name: item.name || fileName.replace(/\.(apk|aab|apks|xapk|apkm|ipa|app\.zip|zip)$/i, '') || 'Demo App',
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
 * Forwards optional device/execution config object cleanly.
 */
export async function createNativeSession(baseUrl = '', opts = {}) {
  const width = opts.width || 390;
  const height = opts.height || 844;
  const scale = opts.scale || 2;
  const config = opts.config && typeof opts.config === 'object' ? opts.config : undefined;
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
        scale,
        ...(config ? { config, device: config } : {}),
      }),
      signal: opts.signal,
    });
  } else if (opts.bytes || opts.file) {
    const fileName = opts.fileName || (opts.file && opts.file.name) || 'app.bin';
    const safeHeaderName = /^[\x20-\x7e]+$/.test(fileName)
      ? fileName
      : encodeURIComponent(fileName);
    const body = opts.bytes || (await opts.file.arrayBuffer());
    const qs = new URLSearchParams({
      width: String(width),
      height: String(height),
      scale: String(scale),
    });
    if (opts.platform) qs.set('platform', opts.platform);
    if (config) {
      try {
        qs.set('config', JSON.stringify(config));
      } catch {
        // ignore unserializable fields
      }
    }
    res = await fetch(`${sessionsEndpoint}?${qs.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': safeHeaderName,
        'X-Width': String(width),
        'X-Height': String(height),
        'X-Scale': String(scale),
        ...(opts.platform ? { 'X-Platform': opts.platform } : {}),
        Accept: 'application/json',
      },
      body,
      signal: opts.signal,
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
    const err = new Error(msg);
    err.status = res.status;
    err.code = data?.code || null;
    err.details = data?.details || data?.refusals || null;
    throw err;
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
  if (!sessionId) return null;
  try {
    const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/input`, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    return res.ok ? await res.json().catch(() => null) : null;
  } catch {
    return null;
  }
}

export async function patchNativeConfig(baseUrl = '', sessionId, patch) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/config`, baseUrl), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch || {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} updating config`);
  return data;
}

export async function relaunchNativeSession(baseUrl = '', sessionId, opts = {}) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/relaunch`, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(opts || {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} relaunching session`);
  return data;
}

export async function sendNativeIntent(baseUrl = '', sessionId, intent) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/intent`, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(intent || {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} sending intent`);
  return data;
}

export async function sendNativeOpenUrl(baseUrl = '', sessionId, url) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/open-url`, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ url }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} opening URL`);
  return data;
}

export async function sendNativeMemoryWarning(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/memory-warning`, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} sending memory warning`);
  return data;
}

export async function fetchNativeLayoutBounds(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/layout-bounds`, baseUrl), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

export async function fetchNativeViewTree(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/view-tree`, baseUrl), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

export async function fetchNativeDiagnostics(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/diagnostics`, baseUrl), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

export async function fetchNativeNetworkLog(baseUrl = '', sessionId) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/network`, baseUrl), {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

export async function postNativeNetworkRules(baseUrl = '', sessionId, rules) {
  if (!sessionId) return null;
  const res = await fetch(resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/network-rules`, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(rules || {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} applying network rules`);
  return data;
}

export async function fetchNativeFrameHttp(baseUrl = '', sessionId, format = 'raw', { sinceSeq = null } = {}) {
  const qs = new URLSearchParams({ format });
  if (Number.isFinite(sinceSeq) && sinceSeq > 0) qs.set('sinceSeq', String(sinceSeq));
  const res = await fetch(
    `${resolveAppAssetUrl(`api/sessions/${encodeURIComponent(sessionId)}/frame`, baseUrl)}?${qs.toString()}`,
    { cache: 'no-store' }
  );
  if (res.status === 304) return { unchanged: true };
  if (!res.ok) return null;

  const seq = Number(res.headers.get('x-frame-seq') || 0);
  const width = Number(res.headers.get('x-frame-width') || 0);
  const height = Number(res.headers.get('x-frame-height') || 0);
  const renderMs = Number(res.headers.get('x-frame-render-ms') || 0);
  const ct = (res.headers.get('content-type') || '').toLowerCase();

  if (ct.includes('image/png')) {
    return {
      seq,
      renderMs,
      format: FRAME_FORMAT.PNG,
      formatName: 'PNG',
      payload: new Uint8Array(await res.arrayBuffer()),
      width,
      height,
    };
  }
  if (ct.includes('image/svg')) {
    return {
      seq,
      renderMs,
      format: FRAME_FORMAT.SVG,
      formatName: 'SVG',
      payload: new Uint8Array(await res.arrayBuffer()),
      width,
      height,
    };
  }
  if (ct.includes('text/html')) {
    return {
      seq,
      renderMs,
      format: FRAME_FORMAT.HTML,
      formatName: 'HTML',
      payload: new Uint8Array(await res.arrayBuffer()),
      width,
      height,
    };
  }
  if (ct.includes('application/octet-stream')) {
    const buf = await res.arrayBuffer();
    const parsed = parseMblfFrame(buf);
    if (parsed) return { ...parsed, renderMs: renderMs || parsed.renderMs || 0 };
    return {
      seq,
      renderMs,
      format: FRAME_FORMAT.RGBA,
      formatName: 'RGBA',
      payload: new Uint8Array(buf),
      width: width || 390,
      height: height || 844,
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
 * input forwarding, keep-alive RTT pings, graceful pointermove flushing,
 * and seq-deduplicated HTTP fallback polling if WS disconnects.
 */
export class NativeSessionClient {
  constructor({
    baseUrl = '',
    sessionId,
    wsUrl,
    onFrame,
    onStats,
    onLog,
    onState,
    onNetwork,
    onDiagnostics,
    onLayoutBounds,
    onViewTree,
    onNetworkLog,
    onDeviceConfig,
    onError,
    onTransport,
  }) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.sessionId = sessionId;
    this.wsUrl = resolveWsUrl(this.baseUrl, wsUrl, sessionId);
    this.onFrame = onFrame || (() => {});
    this.onStats = onStats || (() => {});
    this.onLog = onLog || (() => {});
    this.onState = onState || (() => {});
    this.onNetwork = onNetwork || (() => {});
    this.onDiagnostics = onDiagnostics || (() => {});
    this.onLayoutBounds = onLayoutBounds || (() => {});
    this.onViewTree = onViewTree || (() => {});
    this.onNetworkLog = onNetworkLog || (() => {});
    this.onDeviceConfig = onDeviceConfig || (() => {});
    this.onError = onError || (() => {});
    this.onTransport = onTransport || (() => {});

    this.ws = null;
    this.closed = false;
    this.connected = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.pollTimer = null;
    this.pingTimer = null;
    this.initialFrameTimer = null;
    this.lastSeq = 0;
    this.lastRttMs = null;
    this.lastMoveSentAt = 0;
    this.pendingMoves = new Map();
    this.moveFlushTimer = null;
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
        this._startPingLoop();
        // Server pushes the initial frame on WS attach; only request a fallback frame
        // if nothing has arrived within 450ms to avoid forcing a duplicate startup frame.
        if (this.initialFrameTimer) clearTimeout(this.initialFrameTimer);
        if (this.lastSeq === 0) {
          this.initialFrameTimer = setTimeout(() => {
            this.initialFrameTimer = null;
            if (!this.closed && this.connected && this.lastSeq === 0) {
              this.send({ type: 'requestFrame' });
            }
          }, 450);
        }
      });

      ws.addEventListener('message', (ev) => {
        if (this.closed) return;
        if (ev.data instanceof ArrayBuffer) {
          if (this.initialFrameTimer) {
            clearTimeout(this.initialFrameTimer);
            this.initialFrameTimer = null;
          }
          const frame = parseMblfFrame(ev.data);
          if (frame) {
            const unchangedSeq = frame.seq > 0 && frame.seq === this.lastSeq;
            if (frame.seq > 0) this.lastSeq = frame.seq;
            this.onFrame(unchangedSeq ? { ...frame, unchangedSeq: true } : frame);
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

      ws.addEventListener('close', (ev) => {
        this.connected = false;
        this._stopPingLoop();
        if (this.closed) return;
        // Policy violation / session gone (1008) — do not hammer reconnect
        if (ev.code === 1008) {
          this.onState({ state: 'stopped', reason: ev.reason || 'Session ended' });
          this.onTransport('Disconnected');
          return;
        }
        this.onTransport('HTTP Fallback');
        this._startHttpPoll();
        this.reconnectAttempt += 1;
        const delay = Math.min(15000, 400 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 8)));
        this.reconnectTimer = setTimeout(() => this.connect(), Math.round(delay));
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
      case 'network':
        this.onNetwork(msg.entry || msg);
        break;
      case 'networkLog':
        this.onNetworkLog(msg.entries || msg.network || []);
        break;
      case 'diagnostics':
        this.onDiagnostics(msg);
        break;
      case 'layoutBounds':
        this.onLayoutBounds(msg.bounds ?? msg);
        break;
      case 'viewTree':
        this.onViewTree(msg.tree ?? msg);
        break;
      case 'deviceConfig':
        this.onDeviceConfig(msg.config ?? msg);
        break;
      case 'pong':
        if (Number.isFinite(Number(msg.ts))) {
          this.lastRttMs = Math.max(0, Math.round(performance.now() - Number(msg.ts)));
          this.onStats({ rttMs: this.lastRttMs });
        }
        break;
      case 'error':
        this.onError(new Error(msg.message || msg.error || 'Native engine error'));
        break;
      default:
        break;
    }
  }

  _sendRaw(event) {
    if (this.closed || !event) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(event));
        return;
      } catch {
        // Fall through to HTTP input
      }
    }
    if (!['requestFrame', 'ping', 'setConfig'].includes(event.type)) {
      sendNativeInputHttp(this.baseUrl, this.sessionId, event);
    }
  }

  _flushPendingMoves(pointerId = null) {
    if (this.moveFlushTimer) {
      clearTimeout(this.moveFlushTimer);
      this.moveFlushTimer = null;
    }
    if (pointerId !== null) {
      const pending = this.pendingMoves.get(pointerId);
      if (pending) {
        this.pendingMoves.delete(pointerId);
        this.lastMoveSentAt = performance.now();
        this._sendRaw(pending);
      }
      return;
    }
    if (!this.pendingMoves.size) return;
    this.lastMoveSentAt = performance.now();
    for (const ev of this.pendingMoves.values()) {
      this._sendRaw(ev);
    }
    this.pendingMoves.clear();
  }

  send(event) {
    if (this.closed || !event) return;
    if (event.type === 'pointermove') {
      const pid = event.pointerId ?? 0;
      const now = performance.now();
      const elapsed = now - this.lastMoveSentAt;
      if (elapsed >= 12) {
        this.pendingMoves.delete(pid);
        this.lastMoveSentAt = now;
        this._sendRaw(event);
      } else {
        this.pendingMoves.set(pid, event);
        if (!this.moveFlushTimer) {
          this.moveFlushTimer = setTimeout(() => this._flushPendingMoves(), Math.max(1, 12 - elapsed));
        }
      }
      return;
    }
    if (event.type === 'pointerup' || event.type === 'pointercancel') {
      this._flushPendingMoves(event.pointerId ?? 0);
    }
    this._sendRaw(event);
  }

  setCompress(enabled) {
    this._sendRaw({ type: 'setConfig', compress: Boolean(enabled) });
  }

  _startPingLoop() {
    this._stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.connected) return;
      this._sendRaw({ type: 'ping', ts: performance.now() });
    }, 20000);
  }

  _stopPingLoop() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _startHttpPoll() {
    if (this.pollTimer || this.closed) return;
    const tick = async () => {
      if (this.closed || this.connected) return;
      try {
        const frame = await fetchNativeFrameHttp(this.baseUrl, this.sessionId, 'raw', {
          sinceSeq: this.lastSeq || null,
        });
        if (frame && !frame.unchanged && !this.closed) {
          if (!frame.seq || frame.seq !== this.lastSeq) {
            if (frame.seq > 0) this.lastSeq = frame.seq;
            this.onFrame(frame);
          }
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
    this._stopPingLoop();
    if (this.initialFrameTimer) {
      clearTimeout(this.initialFrameTimer);
      this.initialFrameTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.moveFlushTimer) {
      clearTimeout(this.moveFlushTimer);
      this.moveFlushTimer = null;
    }
    this.pendingMoves.clear();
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
