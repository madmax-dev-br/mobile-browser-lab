// Offline HAR 1.2 Replay engine (DOM-free, no process.*): shared by the Worker (matching, delivery) and the page/MCP (parsing, capture, export).
// Precedence in net-transport.mjs: Blocked calls -> Extension routes -> Endpoint mocks -> HAR Replay -> Real network.
// Never silent: every hit is counted and marked `harReplay` in the Network panel, written to the execution log, and listed in the diagnostics summary.
import { REASONS } from './http-reasons.js';

export const MAX_HAR_ENTRIES = 2000;
export const UNMATCHED_POLICIES = ['passthrough', 'fail', 'error'];
export const TIMING_MODES = ['none', 'recorded'];
export const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token']);

const MAX_REPLAY_DELAY_MS = 30000;
const MAX_UNMATCHED_LOG = 50;
const SKIP_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

export function redactHarHeaders(headers, redactSet = SENSITIVE_HEADERS) {
  return (headers ?? []).map((item) => {
    const name = String(Array.isArray(item) ? item[0] : item?.name ?? '');
    const value = String(Array.isArray(item) ? item[1] : item?.value ?? '');
    return { name, value: redactSet && redactSet.has(name.toLowerCase()) ? '[REDACTED]' : value };
  });
}

function base64ToBytes(text) {
  if (typeof globalThis.atob !== 'function') throw new Error('base64 decoding unavailable');
  const binary = globalThis.atob(String(text).replace(/\s+/g, '')), out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Normalizes a URL for replay matching: lowercases scheme/host, removes default port, optionally strips ignored query params (sorted) or drops query entirely. */
export function canonicalUrlKey(urlString, { ignoreQuery = [], dropQuery = false } = {}) {
  let u;
  try { u = new URL(String(urlString ?? '')); } catch { return String(urlString ?? '').trim(); }
  const protocol = u.protocol.toLowerCase();
  const host = u.hostname.toLowerCase();
  const defaultPort = protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '';
  const port = u.port && u.port !== defaultPort ? `:${u.port}` : '';
  const pathname = u.pathname || '/';
  if (dropQuery) return `${protocol}//${host}${port}${pathname}`;
  const ignored = new Set((ignoreQuery ?? []).map((name) => String(name).trim().toLowerCase()).filter(Boolean));
  const pairs = [];
  for (const [key, value] of u.searchParams) {
    if (ignored.has(key.toLowerCase())) continue;
    pairs.push([key, value]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const query = pairs.length ? '?' + pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
  return `${protocol}//${host}${port}${pathname}${query}`;
}

function normalizeHeaderPairs(rawHeaders) {
  const out = [];
  if (!Array.isArray(rawHeaders)) return out;
  for (const item of rawHeaders) {
    const name = String(Array.isArray(item) ? item[0] : item?.name ?? '').trim();
    const value = String(Array.isArray(item) ? item[1] : item?.value ?? '');
    if (!name || name.startsWith(':') || /[\r\n\0]/.test(name) || /[\r\n\0]/.test(value)) continue;
    out.push([name, value]);
  }
  return out;
}

/**
 * Parses a HAR 1.2 document (JSON text or object) into replayable entries.
 * -> { ok: true, entries, skipped, hosts, warnings } | { ok: false, error }
 */
export function parseHarReplay(input, { maxEntries = MAX_HAR_ENTRIES } = {}) {
  let doc = input;
  if (typeof input === 'string') {
    if (!input.trim()) return { ok: false, error: 'HAR input is empty.' };
    try { doc = JSON.parse(input); } catch (error) { return { ok: false, error: `Invalid HAR JSON: ${String(error?.message ?? error).slice(0, 120)}` }; }
  }
  if (!doc || typeof doc !== 'object' || !doc.log || !Array.isArray(doc.log.entries)) {
    return { ok: false, error: 'Expected a HAR 1.2 document with log.entries array.' };
  }
  const entries = [], hosts = new Set(), warnings = [];
  let skipped = 0;
  for (const raw of doc.log.entries) {
    if (entries.length >= maxEntries) {
      warnings.push(`Entry limit (${maxEntries}) reached; remaining entries skipped.`);
      break;
    }
    const req = raw?.request, res = raw?.response;
    const rawUrl = String(req?.url ?? '').trim();
    let parsedUrl;
    try { parsedUrl = new URL(rawUrl); } catch { skipped++; continue; }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') { skipped++; continue; }
    const status = Number(res?.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) { skipped++; continue; }
    const method = String(req?.method ?? 'GET').trim().toUpperCase() || 'GET';
    const content = res?.content ?? {};
    let body = new Uint8Array(0);
    if (typeof content.text === 'string' && content.text.length > 0 && status !== 204 && status !== 304) {
      if (String(content.encoding ?? '').toLowerCase() === 'base64') {
        try { body = base64ToBytes(content.text); } catch {
          warnings.push(`Skipped invalid base64 body for ${method} ${rawUrl}.`);
          body = new Uint8Array(0);
        }
      } else {
        body = encoder.encode(content.text);
      }
    }
    const headers = normalizeHeaderPairs(res?.headers).filter(([name]) => !SKIP_RESPONSE_HEADERS.has(name.toLowerCase()));
    if (!headers.some(([name]) => name.toLowerCase() === 'content-type') && typeof content.mimeType === 'string' && content.mimeType && content.mimeType !== 'x-unknown') {
      headers.push(['Content-Type', content.mimeType]);
    }
    if (status !== 204 && status !== 304) headers.push(['Content-Length', String(body.length)]);
    const rawTime = Number(raw?.time);
    const timeMs = Number.isFinite(rawTime) && rawTime > 0 ? Math.min(MAX_REPLAY_DELAY_MS, Math.round(rawTime)) : 0;
    const reason = String(res?.statusText ?? '').trim() || REASONS[status] || '';
    const requestBody = typeof req?.postData?.text === 'string' ? req.postData.text : null;
    hosts.add(parsedUrl.hostname.toLowerCase());
    if (parsedUrl.port) hosts.add(`${parsedUrl.hostname.toLowerCase()}:${parsedUrl.port}`);
    entries.push({ method, url: rawUrl, status, reason, headers, body, requestBody, timeMs });
  }
  if (!entries.length) return { ok: false, error: 'HAR document contains no replayable HTTP(S) responses.' };
  return { ok: true, entries, skipped, hosts: [...hosts], warnings };
}

/** Builds a clean HAR 1.2 document from live Network panel entries for export or one-click replay capture. */
export function harDocumentFromNetlog(entries, { packageName = '', includeBodies = true, redactSensitive = true, redactHeaders = null } = {}) {
  const redactSet = redactSensitive ? new Set([...SENSITIVE_HEADERS, ...(redactHeaders ?? []).map((h) => String(h).toLowerCase())]) : null;
  const formatHeaders = (headers) => (redactSet ? redactHarHeaders(headers, redactSet) : (headers ?? []).map((item) => ({ name: String(Array.isArray(item) ? item[0] : item?.name ?? ''), value: String(Array.isArray(item) ? item[1] : item?.value ?? '') })));
  const harEntries = [];
  for (const entry of entries ?? []) {
    if (!entry || !Number.isInteger(entry.status)) continue;
    if (entry.outcome && entry.outcome !== 'response') continue;
    if (!/^https?:\/\//i.test(String(entry.url ?? ''))) continue;
    const reqContentType = (entry.requestHeaders ?? []).find(([name]) => String(name).toLowerCase() === 'content-type')?.[1] ?? '';
    const dur = Number.isFinite(entry.durationMs) ? entry.durationMs : Number.isFinite(entry.ms) ? entry.ms : 0;
    const reqBytes = entry.requestBytes ?? 0;
    const respBytes = entry.responseBytes ?? entry.size ?? 0;
    const request = {
      method: entry.method ?? 'GET',
      url: entry.url,
      httpVersion: 'HTTP/1.1',
      cookies: [],
      headers: formatHeaders(entry.requestHeaders),
      queryString: (() => { try { return [...new URL(entry.url).searchParams].map(([name, value]) => ({ name, value })); } catch { return []; } })(),
      headersSize: -1,
      bodySize: reqBytes,
    };
    if (includeBodies && typeof entry.requestBody === 'string' && entry.requestBody.length > 0) {
      request.postData = { mimeType: reqContentType.split(';')[0].trim() || 'text/plain', text: entry.requestBody };
    }
    const content = { size: respBytes, mimeType: String(entry.contentType ?? '').split(';')[0].trim() || 'x-unknown' };
    if (includeBodies && typeof entry.responseBody === 'string' && entry.responseBody.length > 0) content.text = entry.responseBody;
    harEntries.push({
      startedDateTime: new Date(entry.wall ?? Date.now()).toISOString(),
      time: Math.max(0, Math.round(dur * 100) / 100),
      request,
      response: {
        status: entry.status,
        statusText: String(entry.reason ?? REASONS[entry.status] ?? ''),
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: formatHeaders(entry.responseHeaders),
        content,
        redirectURL: (entry.responseHeaders ?? []).find(([name]) => String(name).toLowerCase() === 'location')?.[1] ?? '',
        headersSize: -1,
        bodySize: respBytes,
      },
      cache: {},
      timings: { send: 0, wait: Math.max(Number(dur) || 0, 0), receive: 0 },
    });
  }
  return {
    log: {
      version: '1.2',
      creator: { name: 'iOS Browser Lab', version: '1' },
      comment: `${packageName ? `${packageName}; ` : ''}captured for HAR replay${redactSensitive ? ' (sensitive headers redacted)' : ''}`,
      entries: harEntries,
    },
  };
}

function emptyStatus() {
  return { active: false, name: '', count: 0, hits: 0, unmatched: 0, unmatchedPolicy: 'passthrough', looseQuery: false, timing: 'none', unmatchedEntries: [], hosts: [], warnings: [] };
}

/**
 * Installs (or clears) offline HAR Replay on `runtime.platform.harReplay`.
 * `rawConfig`: { enabled, name, har (string|object), entries (pre-parsed), unmatched, looseQuery, ignoreQuery, matchBody, timing } | null.
 */
export function applyHarReplay(runtime, rawConfig) {
  const platform = runtime?.platform;
  if (!platform) return emptyStatus();
  if (!rawConfig || rawConfig.enabled === false) {
    platform.harReplay = null;
    return emptyStatus();
  }
  let parsed;
  if (Array.isArray(rawConfig.entries)) {
    const hosts = new Set();
    const normalized = rawConfig.entries.map((item) => {
      try {
        const u = new URL(String(item.url));
        hosts.add(u.hostname.toLowerCase());
        if (u.port) hosts.add(`${u.hostname.toLowerCase()}:${u.port}`);
      } catch { /* ignored */ }
      const body = item.body instanceof Uint8Array ? item.body : ArrayBuffer.isView(item.body) ? new Uint8Array(item.body.buffer, item.body.byteOffset, item.body.byteLength) : typeof item.body === 'string' ? encoder.encode(item.body) : new Uint8Array(0);
      return {
        method: String(item.method ?? 'GET').toUpperCase(),
        url: String(item.url ?? ''),
        status: Number(item.status ?? 200),
        reason: String(item.reason ?? REASONS[item.status] ?? ''),
        headers: Array.isArray(item.headers) ? item.headers.map(([n, v]) => [String(n), String(v)]) : [],
        body,
        requestBody: typeof item.requestBody === 'string' ? item.requestBody : null,
        timeMs: Number.isFinite(Number(item.timeMs)) ? Math.max(0, Math.min(MAX_REPLAY_DELAY_MS, Math.round(Number(item.timeMs)))) : 0,
      };
    });
    parsed = normalized.length ? { ok: true, entries: normalized, skipped: 0, hosts: [...hosts], warnings: [] } : { ok: false, error: 'HAR replay has no entries.' };
  } else if (rawConfig.har !== undefined && rawConfig.har !== null && rawConfig.har !== '') {
    parsed = parseHarReplay(rawConfig.har);
  } else {
    platform.harReplay = null;
    return emptyStatus();
  }
  if (!parsed.ok) {
    platform.harReplay = null;
    return { ...emptyStatus(), error: parsed.error };
  }
  const ignoreQuery = (Array.isArray(rawConfig.ignoreQuery) ? rawConfig.ignoreQuery : typeof rawConfig.ignoreQuery === 'string' ? rawConfig.ignoreQuery.split(/[,\s]+/) : [])
    .map((v) => String(v).trim()).filter(Boolean);
  const unmatched = UNMATCHED_POLICIES.includes(rawConfig.unmatched) ? rawConfig.unmatched : 'passthrough';
  const timing = TIMING_MODES.includes(rawConfig.timing) ? rawConfig.timing : 'none';
  const looseQuery = rawConfig.looseQuery === true;
  const matchBody = rawConfig.matchBody === true;
  const name = String(rawConfig.name ?? 'recording.har').trim().slice(0, 160) || 'recording.har';
  const exactMap = new Map(), looseMap = new Map();
  const push = (map, key, entry) => {
    let bucket = map.get(key);
    if (!bucket) map.set(key, bucket = { list: [], cursor: 0 });
    bucket.list.push(entry);
  };
  for (const entry of parsed.entries) {
    push(exactMap, `${entry.method} ${canonicalUrlKey(entry.url, { ignoreQuery })}`, entry);
    push(looseMap, `${entry.method} ${canonicalUrlKey(entry.url, { dropQuery: true })}`, entry);
  }
  const state = {
    enabled: true,
    name,
    unmatched,
    looseQuery,
    ignoreQuery,
    matchBody,
    timing,
    exactMap,
    looseMap,
    hosts: new Set(parsed.hosts.map((h) => h.toLowerCase())),
    count: parsed.entries.length,
    hits: 0,
    unmatchedCount: 0,
    unmatchedLog: [],
    warnings: parsed.warnings ?? [],
    warned: false,
  };
  platform.harReplay = state;
  runtime.record?.(`network: HAR replay on ("${name}", ${state.count} entries, unmatched=${unmatched}${looseQuery ? ', loose-query' : ''}${ignoreQuery.length ? `, ignore-query=${ignoreQuery.join(',')}` : ''}${matchBody ? ', match-body' : ''}, timing=${timing})`);
  return describeHarReplay(runtime);
}

function takeFromBucket(bucket, state, request) {
  if (!bucket || !bucket.list.length) return null;
  if (state.matchBody) {
    const reqText = request.body?.length ? decoder.decode(request.body) : null;
    const len = bucket.list.length;
    for (let offset = 0; offset < len; offset++) {
      const idx = (bucket.cursor + offset) % len;
      const candidate = bucket.list[idx];
      if ((candidate.requestBody ?? null) === reqText) {
        bucket.cursor = Math.min(idx + 1, len - 1);
        return candidate;
      }
    }
    return null;
  }
  const idx = Math.min(bucket.cursor, bucket.list.length - 1);
  if (bucket.cursor < bucket.list.length - 1) bucket.cursor++;
  return bucket.list[idx];
}

/** Matches an outgoing request against active HAR Replay state. */
export function matchHarReplay(state, request) {
  if (!state?.enabled) return null;
  const method = String(request.method ?? 'GET').toUpperCase();
  const exactKey = `${method} ${canonicalUrlKey(request.url, { ignoreQuery: state.ignoreQuery })}`;
  let entry = takeFromBucket(state.exactMap.get(exactKey), state, request);
  let matchedBy = 'exact';
  if (!entry && state.looseQuery) {
    const looseKey = `${method} ${canonicalUrlKey(request.url, { dropQuery: true })}`;
    entry = takeFromBucket(state.looseMap.get(looseKey), state, request);
    matchedBy = 'loose-query';
  }
  if (!entry) {
    state.unmatchedCount++;
    if (state.unmatchedLog.length < MAX_UNMATCHED_LOG) state.unmatchedLog.push({ method, url: String(request.url ?? '') });
    return null;
  }
  state.hits++;
  return {
    entry,
    matchedBy,
    response: {
      status: entry.status,
      reason: entry.reason,
      headers: entry.headers.map(([n, v]) => [n, v]),
      body: entry.body,
      delayMs: state.timing === 'recorded' ? entry.timeMs : 0,
    },
  };
}

/** Returns true if HAR replay serves `host` (or intercepts all hosts because unmatched is fail/error). */
export function harReplayServesHost(state, host, port = null) {
  if (!state?.enabled) return false;
  if (state.unmatched !== 'passthrough') return true;
  const lower = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return false;
  if (port !== null && state.hosts.has(`${lower}:${Number(port)}`)) return true;
  return state.hosts.has(lower);
}

/** Live status snapshot for UI/MCP/diagnostics. */
export function describeHarReplay(runtime) {
  const state = runtime?.platform?.harReplay;
  if (!state?.enabled) return emptyStatus();
  return {
    active: true,
    name: state.name,
    count: state.count,
    hits: state.hits,
    unmatched: state.unmatchedCount,
    unmatchedPolicy: state.unmatched,
    looseQuery: state.looseQuery,
    ignoreQuery: [...state.ignoreQuery],
    matchBody: state.matchBody,
    timing: state.timing,
    unmatchedEntries: state.unmatchedLog.map((item) => ({ ...item })),
    hosts: [...state.hosts].filter((h) => !h.includes(':')),
    warnings: [...state.warnings],
  };
}

/** Summary lines for diagnostics, or null when inactive. */
export function harReplaySummaryLines(stateOrRuntime) {
  const state = stateOrRuntime?.platform ? stateOrRuntime.platform.harReplay : stateOrRuntime;
  if (!state?.enabled && !state?.active) return null;
  const unmatched = state.unmatchedCount ?? state.unmatched ?? 0;
  const policy = state.unmatchedPolicy ?? state.unmatched ?? 'passthrough';
  return [
    `HAR replay ACTIVE: "${state.name}" (${state.count} entries, ${state.hits} hit${state.hits === 1 ? '' : 's'}, ${unmatched} unmatched, policy=${policy}, timing=${state.timing ?? 'none'})`,
  ];
}
