// NSURLSession's transport in the page (the contract of foundation/host-additions/network-host.mjs: { start(request, emit), cancel(id) }), over the browser's
// fetch from this Worker. Honest about what a browser cannot do, each case failing with the NSURLErrorDomain code a device would give and named in the Network
// panel, never answered by the lab:
//   - the device's connectivity (Controls › Network): "No connection" fails every request with -1009 (not connected) before anything is sent;
//   - "Allow all hosts" off: a host not in the list fails with -1009 as on a device that cannot reach it, and is named as blocked by the setting;
//   - a scheme other than http/https: -1002 (unsupported URL); a URL fetch cannot parse: -1000 (bad URL);
//   - the request's timeout (seconds, the app's URLRequest.timeoutInterval): an abort, -1001;
//   - a TypeError from fetch: the server is unreachable OR refused by CORS; the browser does not say which, so -1004 (cannot connect to host), or -1009 when
//     navigator.onLine says the browser itself is offline, with that sentence in the panel;
//   - requests of the app's BSD sockets (request.via === 'socket') take this same path, with the same rules, and are marked `socket: true` on their entry;
//   - headers a browser does not let a page set (Host, Cookie, Content-Length, Connection, Origin, Proxy-*, Sec-*, ...): fetch drops them; each dropped name is
//     listed on the request's entry. No raw sockets: only what fetch carries (http and https).
// What a browser's fetch does not let the page observe (answers for foundation/FOR-LAB-UI.md, in NOTES.md and the diagnostics summary):
//   redirects are followed by the browser (redirect: 'manual' gives an opaque response without status or Location, a service worker sees the same), so only response.url and `redirected` are known;
//   Set-Cookie is a forbidden response header and cookies live in the browser's jar: credentials are 'omit', so the page neither sends nor stores cookies for the app and the transport never sees Set-Cookie;
//   credentials 'omit' also means the browser never shows its own HTTP authentication dialog: a 401 reaches the app, which answers the challenge (WWW-Authenticate readable only if the server exposes it by CORS);
//   server trust (TLS) is the browser's and is not reported.
// Redirect hosts (Controls › Network, the Android lab's rules: lib/host-map.js through net-rules.mjs): a rule "api.example.com → localhost:8080" sends the app's requests for that host there instead, like an /etc/hosts entry that can
// change port and scheme; the app still sees its own URL (response.url is reported as the URL the app asked for, rewritten back); every redirected request
// shows where it went. The transport adds no request of its own (no retry, no prefetch) and sends cookies or credentials of this page to nobody (credentials: 'omit').

import { compile, matchBlock, matchMockRecord, label, redirectFor, applyJsonMergePatch } from '../../net-rules.mjs';
import { matchHarReplay } from '../../lib/har-replay.js';
import { sanitizeNetworkCondition, isConditionActive, shouldDropPacket, abortableDelay } from '../../lib/network-conditions.js';
import { localRelayUrl } from '../../local-relay.mjs';
import { createRelayMuxPool } from './relay-mux.mjs';
import {
  NO_IDENTITY_CODE,
  clientCertHostMatches,
  decodeGuestClientIdentity,
  destinationOfUrl,
  forgetClientIdentities,
  identityKey,
  parseClientCertHosts,
  registerClientIdentity,
} from '../../client-identity.mjs';

// header names fetch refuses to send from a page (Fetch standard, forbidden request-header names) and the prefixes it refuses
const FORBIDDEN = new Set(['accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'connection', 'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via']);
const RELAY_HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'expect', 'accept-encoding']);
const forbidden = (name) => { const n = name.toLowerCase(); return FORBIDDEN.has(n) || n.startsWith('proxy-') || n.startsWith('sec-'); };

// What the Network panel's request window shows (the Android lab's window of a request): the request and response headers and bodies. A body is kept as text, its first
// BODY_CAP_BYTES only (the app always gets the whole body; the cut is said on the entry), and only when it is text (a binary body keeps its size alone). Set-Cookie never reaches
// here (a browser hides it) and the page sends no cookies, so nothing about cookies is recorded.
export const BODY_CAP_BYTES = 48 * 1024;
const TEXT_TYPE = /json|text\/|xml|javascript|x-www-form-urlencoded|graphql/i;
const textOf = (bytes, contentType) => {
  if (!bytes?.length) return '';
  try { const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }); return !TEXT_TYPE.test(contentType ?? '') && text.includes('\0') ? null : text; } catch { return null; }
};
const capture = () => { const parts = []; let kept = 0, truncated = false; return { add(bytes) { if (kept >= BODY_CAP_BYTES) { truncated = truncated || bytes.length > 0; return; } const take = bytes.subarray(0, BODY_CAP_BYTES - kept); parts.push(take.slice()); kept += take.length; if (take.length < bytes.length) truncated = true; }, bytes() { const out = new Uint8Array(kept); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; }, get truncated() { return truncated; } }; };
const failureOutcome = (code) => (code === -1001 ? 'timeout' : code === -1009 ? 'offline' : 'error');

const hostMatches = (pattern, host) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) || host === pattern.slice(2) : host === pattern);

function mapRelayError(relayCode) {
  const code = String(relayCode ?? '');
  if (code === 'ETIMEDOUT') return [-1001, 'The request timed out.'];
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return [-1003, 'A server with the specified hostname could not be found.'];
  if (code === 'ECONNRESET') return [-1005, 'The network connection was lost.'];
  if (code === NO_IDENTITY_CODE || /CERT_REQUIRED|CERTIFICATE_REQUIRED/i.test(code)) {
    return [-1206, 'The server requires a client certificate.'];
  }
  if (/BAD_CERTIFICATE|UNKNOWN_CA|CERTIFICATE_EXPIRED|CERTIFICATE_REVOKED|UNSUPPORTED_CERTIFICATE|HANDSHAKE_FAILURE/i.test(code)) {
    return [-1205, 'The server rejected the client certificate.'];
  }
  if (/^(?:CERT_|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(code)) {
    return [-1202, 'The certificate for this server is invalid.'];
  }
  if (/^ERR_SSL_/.test(code)) {
    return [-1200, 'An SSL error has occurred and a secure connection to the server cannot be made.'];
  }
  return [-1004, 'Could not connect to the server.'];
}

function normalizeResponseHeaders(rawEntries, isRelay) {
  const responseHeaders = [];
  let contentType = null;
  for (const [name, value] of rawEntries) {
    const lower = String(name).toLowerCase();
    if (lower === 'content-type' && contentType === null) contentType = String(value);
    if (isRelay && lower === 'x-apkweb-set-cookie') {
      try {
        const parsed = JSON.parse(String(value));
        if (Array.isArray(parsed)) for (const c of parsed) responseHeaders.push(['set-cookie', String(c)]);
      } catch { /* ignore malformed relay cookie header */ }
      continue;
    }
    if (isRelay && /^(?:access-control-|x-apkweb-|vary$)/i.test(lower)) continue;
    responseHeaders.push([String(name), String(value)]);
  }
  const emitHeaders = {};
  for (const [name, value] of responseHeaders) emitHeaders[name] = name in emitHeaders ? `${emitHeaders[name]}, ${value}` : value;
  return { responseHeaders, emitHeaders, contentType };
}

/**
 * `getSettings()` -> { connectivity: 'online'|'metered'|'offline', allowAll, hosts (text), hostMap ([{ from, to, enabled }]; or, saved before it, redirects (text)), mocks, blocks }, read at each request (a change on the page applies to
 * the next request). `log(entry)` receives the Network panel's entry at the start and at each change: { id, method, url, status, size, ms, error, via, note, done }.
 */
export function createFetchTransport({ getSettings, log, routes = null, getHarReplay = null, onHarHit = null, now = () => performance.now(), WebSocketImpl = globalThis.WebSocket, onClientIdentity = null, onTrace = null }) {
  const live = new Map();   // id -> { controller, timer }
  const muxPool = createRelayMuxPool({ WebSocketImpl });
  let condSeq = 0, simulatedDrops = 0;
  let identityReset = null;   // { relayOrigin, job }
  const registeredIdentities = new Map();   // dest -> { key, relayOrigin, job, identity }
  const clientIdentityStatusMap = new Map();   // dest -> { dest, state, alias, detail, auto, notAfter, subject, uses, without }
  const clientIdentitySummary = () => [...clientIdentityStatusMap.values()].map((e) => ({ ...e }));
  const notifyClientIdentity = () => { try { onClientIdentity?.(clientIdentitySummary()); } catch { /* ignore */ } };
  const noteClientIdentityStatus = (dest, { state, alias = null, detail = '', auto = false, notAfter = null, subject = null }) => {
    const previous = clientIdentityStatusMap.get(dest);
    if (state === 'none' && (previous?.state === 'presented' || previous?.state === 'pending' || previous?.state === 'no-relay')) {
      previous.without = detail;
      notifyClientIdentity();
      return;
    }
    clientIdentityStatusMap.set(dest, {
      dest, state, alias, detail, auto, notAfter, subject,
      uses: state === 'presented' && previous?.state === 'presented' ? previous.uses : 0,
      without: state === 'none' ? null : previous?.without ?? (previous?.state === 'none' ? previous.detail : null),
    });
    notifyClientIdentity();
  };
  const noteClientIdentityUse = (dest) => {
    const entry = clientIdentityStatusMap.get(dest);
    if (entry?.state === 'presented') { entry.uses++; notifyClientIdentity(); }
  };
  const relayReset = (relayOrigin) => {
    if (!relayOrigin) return null;
    if (identityReset?.relayOrigin !== relayOrigin) {
      identityReset = { relayOrigin, job: forgetClientIdentities({ relayOrigin, fetch: (...a) => globalThis.fetch(...a) }) };
    }
    return identityReset;
  };
  const ensureRegisteredIdentity = async (dest, decoded, relayOrigin) => {
    const keyId = identityKey(decoded.identity);
    const meta = { auto: decoded.auto === true, notAfter: decoded.notAfter, subject: decoded.subject };
    const who = decoded.subject ? `CN=${decoded.subject}` : decoded.alias ? `"${decoded.alias}"` : 'client identity';
    const traceLine = (text) => onTrace?.(`NET tls client certificate for ${dest}${meta.auto ? ' (automatic: the app supplied a client certificate through URLSession)' : ''}: ${text}${meta.notAfter !== null ? `; certificate ${meta.subject ? `CN=${meta.subject} ` : ''}valid until ${new Date(meta.notAfter).toISOString()}` : ''}`);
    if (!relayOrigin) {
      const prev = registeredIdentities.get(dest);
      if (prev && prev.key === keyId && prev.relayOrigin === '') return { keyId, presented: false };
      registeredIdentities.set(dest, { key: keyId, relayOrigin: '', job: null, identity: decoded.identity });
      noteClientIdentityStatus(dest, { ...meta, state: 'no-relay', alias: decoded.alias, detail: 'the browser cannot present a client certificate: connect APK Lab Relay' });
      traceLine(`${who} (${decoded.identity.chain.length} certificate(s)) NOT presented: a browser cannot present a client certificate; connect APK Lab Relay (Controls › Network)`);
      return { keyId, presented: false };
    }
    const existing = registeredIdentities.get(dest);
    if (existing && existing.key === keyId && existing.relayOrigin === relayOrigin && existing.job) {
      await existing.job;
      return { keyId, presented: true, identity: existing.identity };
    }
    const reset = relayReset(relayOrigin);
    noteClientIdentityStatus(dest, { ...meta, state: 'pending', alias: decoded.alias, detail: 'handing the certificate to the relay' });
    const job = reset.job
      .then((answer) => {
        if (!answer?.supported) {
          if (identityReset === reset) identityReset = null;
          throw new Error(answer?.reason ?? 'the local relay did not answer');
        }
        return registerClientIdentity({ relayOrigin, fetch: (...a) => globalThis.fetch(...a), dest, identity: decoded.identity });
      })
      .then(() => {
        noteClientIdentityStatus(dest, { ...meta, state: 'presented', alias: decoded.alias, detail: `${decoded.identity.chain.length} certificate(s) at the relay` });
        traceLine(`${who} (${decoded.identity.chain.length} certificate(s)) handed to the relay, presented in TLS handshakes to this destination only`);
        return true;
      })
      .catch((error) => {
        const detail = String(error?.message ?? error).slice(0, 200);
        noteClientIdentityStatus(dest, { ...meta, state: 'failed', alias: decoded.alias, detail });
        traceLine(`${who} NOT presented: ${detail}`);
        if (registeredIdentities.get(dest)?.job === job) registeredIdentities.delete(dest);
        throw error;
      });
    registeredIdentities.set(dest, { key: keyId, relayOrigin, job, identity: decoded.identity });
    await job;
    return { keyId, presented: true, identity: decoded.identity };
  };
  const reregisterIdentity = async (dest, relayOrigin, identity, keyId) => {
    await registerClientIdentity({ relayOrigin, fetch: (...a) => globalThis.fetch(...a), dest, identity });
    registeredIdentities.set(dest, { key: keyId, relayOrigin, job: Promise.resolve(true), identity });
    onTrace?.(`NET tls client certificate for ${dest}: the relay no longer held it (restarted); handed to it again and the request repeated`);
  };
  const decodeBase64 = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  return {
    clientCertPolicy(urlStr) {
      let u; try { u = new URL(urlStr); } catch { return 0; }
      if (u.protocol !== 'https:') return 0;
      const s = getSettings() ?? {};
      if (clientCertHostMatches(parseClientCertHosts(s.clientCertHosts), u.hostname, u.port || 443)) return 2;
      if (s.clientCertAuto === true) return 1;
      return 0;
    },
    noteClientCert(note) {
      if (!note?.url) return;
      const s = getSettings() ?? {};
      let u; try { u = new URL(note.url); } catch { return; }
      const rule = redirectFor(s, u);
      const dest = destinationOfUrl((rule ? rule.url : u).href);
      if (!dest) return;
      const state = note.state === 'failed' ? 'failed' : 'none';
      const detail = String(note.detail ?? '');
      noteClientIdentityStatus(dest, { state, detail, auto: false });
      onTrace?.(`NET tls client certificate for ${dest}: ${state === 'failed' ? 'NOT presented' : 'the app offered none'} (${detail})`);
    },
    clientIdentitySummary,
    conditionStats() { return { simulatedDrops }; },
    close() { muxPool.closeAll(); },
    start(request, emit) {
      const t0 = now(), entry = { id: request.id, method: request.method, url: request.url, status: null, size: 0, done: false, wall: Date.now(), api: request.via === 'socket' ? 'BSD socket' : 'URLSession', outcome: 'pending', ...(request.via === 'socket' ? { socket: true } : {}) };   // request.via === 'socket': carried for a BSD socket (macho/libsystem/sockets.js); `via` of the entry stays the Redirect hosts' target
      const update = (patch) => { Object.assign(entry, patch); log({ ...entry }); };
      const fail = (code, message, note, reason) => {
        if (entry.done) return;
        const error = `${code} ${message}`;
        update({ error, failure: { type: 'NSURLErrorDomain', message: error, ...(reason ? { reason } : {}) }, outcome: entry.blockId ? 'blocked-by-user' : failureOutcome(code), note: [entry.note, note].filter(Boolean).join(' · ') || undefined, done: true, ms: now() - t0 });
        live.delete(request.id);
        emit({ kind: 'failed', code, message });
      };
      // the request as the app made it (all its headers, before the browser drops those it cannot send) and its body, for the request window
      const reqHeaders = Object.entries(request.headers ?? {}).map(([k, v]) => [String(k), String(v)]), reqType = reqHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? null;
      entry.requestHeaders = reqHeaders;
      if (request.body?.length) { const sent = request.body.subarray(0, BODY_CAP_BYTES), text = textOf(sent, reqType); entry.requestBytes = request.body.length; if (text !== null) { entry.requestBody = text; if (request.body.length > BODY_CAP_BYTES) entry.requestBodyTruncated = true; } }
      try { const u0 = new URL(request.url); Object.assign(entry, { scheme: u0.protocol.replace(/:$/, ''), host: u0.hostname, port: u0.port ? Number(u0.port) : null, path: u0.pathname + u0.search }); } catch { /* unparsable: failed below */ }
      log({ ...entry });
      const s = getSettings() ?? {};
      let url; try { url = new URL(request.url); } catch { fail(-1000, 'bad URL', 'the URL could not be parsed'); return; }
      if (!/^https?:$/.test(url.protocol)) { fail(-1002, 'unsupported URL', `${url.protocol} is not carried by a browser (http and https only; no raw sockets)`); return; }
      // Blocked calls (first), then Endpoint mocks (net-rules.mjs): the user's debugging rules, each hit marked on the entry
      const rules = compile({ mocks: s.mocks ?? [], blocks: s.blocks ?? [] }), method0 = (request.method || 'GET').toUpperCase();
      const block = matchBlock(rules, url, method0);
      if (block) { update({ blockedBy: label(block), blockId: block.id, blockLabel: label(block) }); if (block.scope === 'host') fail(-1003, 'A server with the specified hostname could not be found.', `blocked by you (Controls › Network › Blocked calls: ${label(block)}): not sent`); else fail(-1004, 'Could not connect to the server.', `blocked by you (Controls › Network › Blocked calls: ${label(block)}): not sent`); return; }

      const controller = new AbortController(), timeout = Number(request.timeout) > 0 ? Number(request.timeout) : 60;
      // a timer past setTimeout's limit (2^31-1 ms, ~24.8 days) would fire at once: an "infinite" timeout (DBL_MAX, as an HTTP engine sets for no
      // socket timeout) never ends the request, as on a device
      let timedOut = false; const timer = timeout * 1000 <= 0x7fffffff ? setTimeout(() => { timedOut = true; controller.abort(); }, timeout * 1000) : null;
      live.set(request.id, { controller, timer });

      (async () => {
        const routeRule = routes?.match?.(url.href, method0) ?? null;
        if (routeRule) {
          const decision = await routes.holdAndDecide({ rule: routeRule, request });
          if (entry.done || (controller.signal.aborted && !timedOut)) return;
          if (timedOut) { fail(-1001, 'The request timed out.', `extension route timed out after ${timeout} s`); return; }
          if (decision?.action === 'abort') {
            update({ routedBy: routeRule.owner });
            fail(Number(decision.code) || -1004, String(decision.message || 'Aborted by extension route.'), `aborted by extension (${routeRule.owner})`);
            return;
          }
          if (decision?.action === 'fulfill') {
            clearTimeout(timer); live.delete(request.id);
            const status = Number(decision.status) || 200;
            const rawHeaders = decision.headers && typeof decision.headers === 'object' ? Object.entries(decision.headers) : [];
            const headersObj = {};
            const normHeaders = rawHeaders.map(([k, v]) => { headersObj[String(k)] = String(v); return [String(k), String(v)]; });
            const ctype = headersObj['content-type'] ?? headersObj['Content-Type'] ?? null;
            const bytes = decision.bodyBase64 !== undefined
              ? decodeBase64(String(decision.bodyBase64))
              : decision.bodyText !== undefined
                ? new TextEncoder().encode(String(decision.bodyText))
                : new Uint8Array(0);
            const shown = bytes.subarray(0, BODY_CAP_BYTES);
            const text = method0 === 'HEAD' ? '' : textOf(shown, ctype);
            update({ status, size: bytes.length, responseHeaders: normHeaders, contentType: ctype, routedBy: routeRule.owner, note: `answered by extension (${routeRule.owner}): not sent` });
            emit({ kind: 'response', status, url: url.href, headers: headersObj });
            if (bytes.length && method0 !== 'HEAD') emit({ kind: 'data', bytes });
            update({ done: true, outcome: 'response', responseBytes: bytes.length, ...(text !== null && text !== '' ? { responseBody: text, ...(bytes.length > BODY_CAP_BYTES ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 });
            emit({ kind: 'finished' });
            return;
          }
          if (decision?.action === 'continue') {
            if (decision.url) {
              try { url = new URL(String(decision.url), url); request = { ...request, url: url.href }; } catch { /* ignore invalid override URL */ }
            }
            if (decision.method) request = { ...request, method: String(decision.method).toUpperCase() };
            if (decision.headers && typeof decision.headers === 'object') request = { ...request, headers: decision.headers };
            if (decision.bodyBase64 !== undefined) request = { ...request, body: decodeBase64(String(decision.bodyBase64)) };
            else if (decision.bodyText !== undefined) request = { ...request, body: new TextEncoder().encode(String(decision.bodyText)) };
            update({ url: request.url, method: request.method, routedBy: routeRule.owner, note: `modified by extension (${routeRule.owner})` });
          }
        }

        const effMethod = (request.method || 'GET').toUpperCase();
        const record = matchMockRecord(rules, url, effMethod, request.body?.length ? request.body : null);
        let patchMock = null;
        if (record) {
          if (record.compiled.mode === 'json-patch') {
            patchMock = record;
          } else {
            const mock = record.rule, answer = record.compiled.response;
            const delay = answer.delayMs;
            update({ mockedBy: label(mock), mockLabel: label(mock), mockId: mock.id, note: `answered by the lab (Controls › Network › Endpoint mocks: ${label(mock)}): not sent` });
            clearTimeout(timer);
            const mockTimer = setTimeout(() => {
              live.delete(request.id);
              if (delay >= timeout * 1000) { fail(-1001, 'The request timed out.', `the mock's delay (${delay} ms) is longer than the request's timeout (${timeout} s)`); return; }
              const bytes = answer.body, headers = {};
              for (const [name, value] of answer.headers) headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
              const ctype = headers['content-type'] ?? headers['Content-Type'] ?? null, shown = bytes.subarray(0, BODY_CAP_BYTES), text = effMethod === 'HEAD' ? '' : textOf(shown, ctype);
              update({ status: answer.status, size: bytes.length, responseHeaders: answer.headers.map(([n, v]) => [String(n), String(v)]), contentType: ctype });
              emit({ kind: 'response', status: answer.status, url: url.href, headers });
              if (bytes.length && effMethod !== 'HEAD') emit({ kind: 'data', bytes });
              update({ done: true, outcome: 'response', responseBytes: bytes.length, ...(text !== null && text !== '' ? { responseBody: text, ...(bytes.length > BODY_CAP_BYTES ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 }); emit({ kind: 'finished' });
            }, Math.min(delay, timeout * 1000));
            live.set(request.id, { controller: { abort() {} }, timer: mockTimer });
            return;
          }
        }
        const concatChunks = (chunks) => {
          let total = 0;
          for (const c of chunks) total += c.length;
          const out = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          return out;
        };
        const applyPatchAndEmit = async ({ status, responseHeaders, emitHeaders, contentType, finalUrl, chunks, extraPatch = {} }) => {
          const mock = patchMock.rule, answer = patchMock.compiled.response;
          if (answer.delayMs > 0) {
            await abortableDelay(answer.delayMs, controller.signal);
            if (entry.done || (controller.signal.aborted && !timedOut)) return;
            if (timedOut) { clearTimeout(timer); fail(-1001, 'The request timed out.', `JSON Merge Patch delay (${answer.delayMs} ms) exceeded timeout (${timeout} s)`); return; }
          }
          clearTimeout(timer); live.delete(request.id);
          const rawBytes = concatChunks(chunks);
          let outBytes = rawBytes, patched = false, patchNote = `JSON Merge Patch applied (Controls › Network › Endpoint mocks: ${label(mock)})`;
          if (effMethod !== 'HEAD' && rawBytes.length > 0) {
            try {
              const upstreamJson = JSON.parse(new TextDecoder('utf-8').decode(rawBytes));
              const merged = applyJsonMergePatch(upstreamJson, answer.patch);
              outBytes = new TextEncoder().encode(JSON.stringify(merged));
              patched = true;
            } catch {
              patchNote = `JSON Merge Patch skipped — upstream body was not valid JSON (${label(mock)})`;
            }
          } else if (effMethod !== 'HEAD' && rawBytes.length === 0) {
            const merged = applyJsonMergePatch({}, answer.patch);
            outBytes = new TextEncoder().encode(JSON.stringify(merged));
            patched = true;
          }
          const outHeadersList = responseHeaders.filter(([n]) => !['content-length', 'content-encoding'].includes(String(n).toLowerCase()));
          if (patched && !outHeadersList.some(([n]) => String(n).toLowerCase() === 'content-type')) outHeadersList.push(['Content-Type', 'application/json']);
          for (const [n, v] of answer.headers) {
            const lower = String(n).toLowerCase();
            if (lower === 'content-length' || (lower === 'content-type' && outHeadersList.some(([k]) => String(k).toLowerCase() === 'content-type'))) continue;
            const idx = outHeadersList.findIndex(([k]) => String(k).toLowerCase() === lower);
            if (idx >= 0) outHeadersList[idx] = [String(n), String(v)];
            else outHeadersList.push([String(n), String(v)]);
          }
          if (status !== 204 && status !== 304) outHeadersList.push(['Content-Length', String(outBytes.length)]);
          const outEmitHeaders = {};
          for (const [n, v] of outHeadersList) outEmitHeaders[n] = n in outEmitHeaders ? `${outEmitHeaders[n]}, ${v}` : v;
          const outType = outEmitHeaders['content-type'] ?? outEmitHeaders['Content-Type'] ?? contentType;
          const shown = outBytes.subarray(0, BODY_CAP_BYTES), text = effMethod === 'HEAD' ? '' : textOf(shown, outType);
          update({ ...extraPatch, status, size: outBytes.length, outcome: 'response', responseHeaders: outHeadersList, contentType: outType, mockedBy: label(mock), mockLabel: label(mock), mockId: mock.id, mockMode: 'json-patch', note: [entry.note, patchNote].filter(Boolean).join(' · ') });
          emit({ kind: 'response', status, url: finalUrl, headers: outEmitHeaders });
          if (outBytes.length && effMethod !== 'HEAD') emit({ kind: 'data', bytes: outBytes });
          update({ done: true, responseBytes: outBytes.length, ...(text !== null && text !== '' ? { responseBody: text, ...(outBytes.length > BODY_CAP_BYTES ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 });
          emit({ kind: 'finished' });
        };

        const harState = getHarReplay?.() ?? null;
        if (harState?.enabled) {
          const hit = matchHarReplay(harState, { method: effMethod, url: url.href, body: request.body?.length ? request.body : null });
          try { onHarHit?.(); } catch { /* ignore */ }
          if (hit) {
            if (!harState.warned) { harState.warned = true; onTrace?.(`network: HAR replay "${harState.name}" answered ${effMethod} ${url.href} -> ${hit.response.status}`); }
            if (hit.response.delayMs > 0) {
              await abortableDelay(hit.response.delayMs, controller.signal);
              if (entry.done || (controller.signal.aborted && !timedOut)) return;
              if (timedOut) { clearTimeout(timer); fail(-1001, 'The request timed out.', `HAR replay recorded delay (${hit.response.delayMs} ms) exceeded timeout (${timeout} s)`); return; }
            }
            const rawHeaders = hit.response.headers.map(([n, v]) => [String(n), String(v)]);
            const emitHeaders = {};
            for (const [n, v] of rawHeaders) emitHeaders[n] = n in emitHeaders ? `${emitHeaders[n]}, ${v}` : v;
            const ctype = emitHeaders['content-type'] ?? emitHeaders['Content-Type'] ?? null;
            if (patchMock) {
              await applyPatchAndEmit({ status: hit.response.status, responseHeaders: rawHeaders, emitHeaders, contentType: ctype, finalUrl: url.href, chunks: hit.response.body.length ? [hit.response.body] : [], extraPatch: { harReplay: true, harName: harState.name } });
              return;
            }
            clearTimeout(timer); live.delete(request.id);
            const bytes = hit.response.body;
            const shown = bytes.subarray(0, BODY_CAP_BYTES), text = effMethod === 'HEAD' ? '' : textOf(shown, ctype);
            update({ status: hit.response.status, size: bytes.length, responseHeaders: rawHeaders, contentType: ctype, harReplay: true, harName: harState.name, note: `replayed from HAR ("${harState.name}", ${hit.matchedBy}): not sent` });
            emit({ kind: 'response', status: hit.response.status, url: url.href, headers: emitHeaders });
            if (bytes.length && effMethod !== 'HEAD') emit({ kind: 'data', bytes });
            update({ done: true, outcome: 'response', responseBytes: bytes.length, ...(text !== null && text !== '' ? { responseBody: text, ...(bytes.length > BODY_CAP_BYTES ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 });
            emit({ kind: 'finished' });
            return;
          }
          if (harState.unmatched === 'fail') {
            clearTimeout(timer); live.delete(request.id);
            update({ harReplay: true, harName: harState.name });
            fail(-1004, 'Could not connect to the server.', `HAR replay ("${harState.name}"): unmatched request (policy: fail)`);
            return;
          }
          if (harState.unmatched === 'error') {
            clearTimeout(timer); live.delete(request.id);
            const bodyText = JSON.stringify({ error: 'HAR Replay: unmatched request', method: effMethod, url: url.href });
            const bytes = new TextEncoder().encode(bodyText);
            const rawHeaders = [['Content-Type', 'application/json'], ['Content-Length', String(bytes.length)]];
            update({ status: 599, size: bytes.length, responseHeaders: rawHeaders, contentType: 'application/json', harReplay: true, harName: harState.name, note: `HAR replay ("${harState.name}"): unmatched request (599)` });
            emit({ kind: 'response', status: 599, url: url.href, headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) } });
            if (effMethod !== 'HEAD') emit({ kind: 'data', bytes });
            update({ done: true, outcome: 'response', responseBytes: bytes.length, ...(effMethod !== 'HEAD' ? { responseBody: bodyText } : {}), ms: now() - t0 });
            emit({ kind: 'finished' });
            return;
          }
        }
        if (s.connectivity === 'offline') { clearTimeout(timer); live.delete(request.id); fail(-1009, 'The Internet connection appears to be offline.', 'the device has no connection (Controls › Network › Connectivity)'); return; }
        const host = url.hostname.toLowerCase(), rule = redirectFor(s, url);
        if (s.allowAll === false && !rule) { const allowed = String(s.hosts ?? '').split(/[\s,]+/).filter(Boolean).map((h) => h.toLowerCase()); if (!allowed.some((h) => hostMatches(h, host))) { clearTimeout(timer); live.delete(request.id); fail(-1009, 'The Internet connection appears to be offline.', `${host} is not in Allowed network hosts (Controls › Network)`); return; } }
        const cond = sanitizeNetworkCondition(s.condition);
        const condActive = isConditionActive(cond);
        if (condActive) {
          if (cond.latencyMs > 0) {
            await abortableDelay(cond.latencyMs, controller.signal);
            if (entry.done || (controller.signal.aborted && !timedOut)) return;
            if (timedOut) { clearTimeout(timer); fail(-1001, 'The request timed out.', `simulated latency (${cond.latencyMs} ms) exceeded timeout (${timeout} s)`); return; }
          }
          if (shouldDropPacket(cond, condSeq++)) {
            simulatedDrops++;
            clearTimeout(timer); live.delete(request.id);
            fail(-1005, 'The network connection was lost.', `simulated packet loss (${cond.packetLossPct}%, profile: ${cond.profile})`);
            return;
          }
        }
        const paceBytes = async (byteLen) => {
          if (!condActive || !(cond.bandwidthKbps > 0) || !(byteLen > 0)) return true;
          const delayMs = (byteLen / (cond.bandwidthKbps * 125)) * 1000;
          if (delayMs >= 1) await abortableDelay(delayMs, controller.signal);
          if (entry.done || (controller.signal.aborted && !timedOut)) return false;
          if (timedOut) { clearTimeout(timer); fail(-1001, 'The request timed out.', `bandwidth throttling (${cond.bandwidthKbps} kbps) exceeded timeout (${timeout} s)`); return false; }
          return true;
        };
        let target = url, via = null;
        if (rule) { target = rule.url; via = rule.origin; }
        const relay = localRelayUrl(s.relayOrigin, target);
        const headers = new Headers(), muxHeaders = [], dropped = [];
        let hasUserAgent = false;
        for (const [k, v] of Object.entries(request.headers ?? {})) {
          const lower = k.toLowerCase();
          if (lower === 'user-agent') hasUserAgent = true;
          if (relay) {
            if (RELAY_HOP_BY_HOP.has(lower) || lower.startsWith('x-apkweb-')) { dropped.push(k); continue; }
            const outName = forbidden(k) || lower === 'user-agent' ? `x-apkweb-${lower}` : k;
            muxHeaders.push([outName, String(v)]);
            try { headers.set(outName, String(v)); } catch { dropped.push(k); }
          } else {
            if (forbidden(k)) { dropped.push(k); continue; }
            try { headers.set(k, String(v)); } catch { dropped.push(k); }
          }
        }
        if (relay && !hasUserAgent) {
          headers.set('x-apkweb-user-agent', 'CFNetwork/1568 Darwin/27.2.0');
          muxHeaders.push(['x-apkweb-user-agent', 'CFNetwork/1568 Darwin/27.2.0']);
        }
        let clientIdentityCtx = null;
        let clientCertNote = null;
        if (relay && (request.clientIdentity || s.clientCertAuto === true || parseClientCertHosts(s.clientCertHosts).length > 0)) {
          const reset = relayReset(s.relayOrigin);
          if (!request.clientIdentity && reset) await reset.job;
        }
        if (request.clientIdentity && target.protocol === 'https:') {
          const dest = destinationOfUrl(target.href);
          let decoded;
          try { decoded = decodeGuestClientIdentity(request.clientIdentity); }
          catch (error) {
            clearTimeout(timer);
            const detail = String(error?.message ?? error);
            if (dest) noteClientIdentityStatus(dest, { state: 'failed', detail, auto: request.clientIdentity.auto === true });
            fail(-1200, 'An SSL error has occurred and a secure connection to the server cannot be made.', `invalid client certificate: ${detail}`);
            return;
          }
          if (dest && decoded) {
            if (relay) {
              try {
                const reg = await ensureRegisteredIdentity(dest, decoded, s.relayOrigin);
                if (controller.signal.aborted && !timedOut) return;
                if (timedOut) { fail(-1001, 'The request timed out.', `no answer within ${timeout} s`); return; }
                clientIdentityCtx = { dest, keyId: reg.keyId, identity: reg.identity, subject: decoded.subject, auto: decoded.auto };
                noteClientIdentityUse(dest);
                clientCertNote = `mTLS client certificate${decoded.subject ? ` (CN=${decoded.subject})` : ''}`;
              } catch (error) {
                clearTimeout(timer);
                if (controller.signal.aborted && !timedOut) return;
                fail(-1200, 'An SSL error has occurred and a secure connection to the server cannot be made.', `client certificate registration failed: ${String(error?.message ?? error)}`);
                return;
              }
            } else {
              await ensureRegisteredIdentity(dest, decoded, '');
              clientCertNote = `mTLS client certificate${decoded.subject ? ` (CN=${decoded.subject})` : ''} NOT presented (connect APK Lab Relay)`;
            }
          }
        }
        const notes = [entry.note, relay ? `through APK Lab Relay at ${relay.host}` : null, clientCertNote, dropped.length ? `headers a browser does not send: ${dropped.join(', ')}` : null, s.connectivity === 'metered' ? 'constrained (cellular) network' : null, condActive ? `network condition: ${cond.profile}${cond.latencyMs ? ` ${cond.latencyMs} ms` : ''}${cond.bandwidthKbps ? ` ${cond.bandwidthKbps} kbps` : ''}${cond.packetLossPct ? ` ${cond.packetLossPct}% loss` : ''}` : null].filter(Boolean);
        update({ via, ...(rule ? { redirectKey: rule.key, mappedUrl: target.href } : {}), ...(relay ? { relay: true } : {}), ...(clientIdentityCtx ? { clientCert: { dest: clientIdentityCtx.dest, key: clientIdentityCtx.keyId, subject: clientIdentityCtx.subject, auto: clientIdentityCtx.auto, presented: true } } : request.clientIdentity ? { clientCert: { dest: destinationOfUrl(target.href), subject: request.clientIdentity.subject ?? null, auto: request.clientIdentity.auto === true, presented: false } } : {}), note: notes.join(' · ') || undefined });
        const method = effMethod, body = request.body?.length && !['GET', 'HEAD'].includes(method) ? request.body.slice() : undefined;
        const sendViaRelay = async (renewed) => {
          let respType = null, headReceived = false, muxHead = null;
          const captured = capture(), patchChunks = patchMock ? [] : null;
          let muxRetrying = false;
          const muxHandle = await muxPool.request(s.relayOrigin, {
            method,
            targetUrl: target.href,
            headers: muxHeaders,
            body,
            clientIdentityKey: clientIdentityCtx?.keyId ?? null,
            onHead(status, rawHeaders) {
              if (entry.done || (controller.signal.aborted && !timedOut)) return;
              headReceived = true;
              const { responseHeaders, emitHeaders, contentType } = normalizeResponseHeaders(rawHeaders, true);
              respType = contentType;
              if (patchMock) { muxHead = { status, responseHeaders, emitHeaders, contentType }; return; }
              update({ status, outcome: 'response', responseHeaders, contentType });
              emit({ kind: 'response', status, url: url.href, headers: emitHeaders });
            },
            onData(bytes) {
              if (entry.done || (controller.signal.aborted && !timedOut)) return;
              if (patchChunks) { patchChunks.push(bytes.slice()); return; }
              entry.size += bytes.length;
              if (method !== 'HEAD') captured.add(bytes);
              emit({ kind: 'data', bytes });
            },
            onEnd() {
              if (patchMock && muxHead) {
                applyPatchAndEmit({ ...muxHead, finalUrl: url.href, chunks: patchChunks ?? [] });
                return;
              }
              clearTimeout(timer); live.delete(request.id);
              if (entry.done || (controller.signal.aborted && !timedOut)) return;
              const text = textOf(captured.bytes(), respType);
              update({ done: true, responseBytes: entry.size, ...(text ? { responseBody: text, ...(captured.truncated ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 });
              emit({ kind: 'finished' });
            },
            onError(relayCode, relayMessage) {
              if (controller.signal.aborted && !timedOut) { clearTimeout(timer); return; }
              if (timedOut) { clearTimeout(timer); fail(-1001, 'The request timed out.', `no answer within ${timeout} s`); return; }
              if (!headReceived && !renewed && relayCode === NO_IDENTITY_CODE && clientIdentityCtx) {
                muxRetrying = true;
                reregisterIdentity(clientIdentityCtx.dest, s.relayOrigin, clientIdentityCtx.identity, clientIdentityCtx.keyId)
                  .then(() => {
                    if (entry.done || controller.signal.aborted) return;
                    return sendViaRelay(true);
                  })
                  .catch((error) => {
                    clearTimeout(timer);
                    fail(-1206, 'The server requires a client certificate.', `re-registering client certificate failed: ${String(error?.message ?? error)}`);
                  });
                return;
              }
              clearTimeout(timer);
              const [code, message] = headReceived ? [-1005, 'The network connection was lost.'] : mapRelayError(relayCode);
              fail(code, message, `the relay reported ${relayCode}${relayMessage ? `: ${relayMessage}` : ''}`);
            },
          });
          if (muxHandle) {
            if (controller.signal.aborted) {
              muxHandle.abort();
              if (timedOut) fail(-1001, 'The request timed out.', `no answer within ${timeout} s`);
              return;
            }
            controller.signal.addEventListener('abort', () => {
              if (!muxRetrying) muxHandle.abort();
              if (timedOut) fail(-1001, 'The request timed out.', `no answer within ${timeout} s`);
            }, { once: true });
            return;
          }
          if (controller.signal.aborted && !timedOut) return;
          if (timedOut) { fail(-1001, 'The request timed out.', `no answer within ${timeout} s`); return; }

          const fetchRelayUrl = clientIdentityCtx
            ? localRelayUrl(s.relayOrigin, target, { 'client-identity-key': clientIdentityCtx.keyId })
            : relay;
          let response;
          try { response = await fetch(fetchRelayUrl.href, { method, headers, body, signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', mode: 'cors' }); }
          catch (error) {
            clearTimeout(timer);
            if (controller.signal.aborted && !timedOut) return;
            if (timedOut) { fail(-1001, 'The request timed out.', `no answer within ${timeout} s`); return; }
            if (!(error instanceof TypeError)) { fail(-1, error.message ?? String(error)); return; }
            if (self.navigator?.onLine === false) fail(-1009, 'The Internet connection appears to be offline.', 'the browser is offline');
            else fail(-1004, 'Could not connect to the server.', 'the browser could not reach the local relay');
            return;
          }
          const relayCode = response.headers.get('x-apkweb-relay-error-code');
          if (relayCode) {
            response.body?.cancel().catch(() => {});
            if (!renewed && relayCode === NO_IDENTITY_CODE && clientIdentityCtx) {
              try {
                await reregisterIdentity(clientIdentityCtx.dest, s.relayOrigin, clientIdentityCtx.identity, clientIdentityCtx.keyId);
                if (entry.done || controller.signal.aborted) return;
                return await sendViaRelay(true);
              } catch (error) {
                clearTimeout(timer);
                fail(-1206, 'The server requires a client certificate.', `re-registering client certificate failed: ${String(error?.message ?? error)}`);
                return;
              }
            }
            clearTimeout(timer);
            const [code, message] = mapRelayError(relayCode);
            fail(code, message, `the relay reported ${relayCode}`);
            return;
          }
          const capturedHttp = capture(), patchHttpChunks = patchMock ? [] : null;
          const { responseHeaders, emitHeaders, contentType: respTypeHttp } = normalizeResponseHeaders([...response.headers], true);
          if (!patchMock) {
            update({ status: response.status, outcome: 'response', responseHeaders, contentType: respTypeHttp });
            emit({ kind: 'response', status: response.status, url: url.href, headers: emitHeaders });
          }
          try {
            if (response.body) {
              const reader = response.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!(await paceBytes(value.length))) return;
                if (patchHttpChunks) { patchHttpChunks.push(value.slice()); continue; }
                entry.size += value.length;
                if (method !== 'HEAD') capturedHttp.add(value);
                emit({ kind: 'data', bytes: value });
              }
            }
            if (patchMock) {
              await applyPatchAndEmit({ status: response.status, responseHeaders, emitHeaders, contentType: respTypeHttp, finalUrl: url.href, chunks: patchHttpChunks });
              return;
            }
            clearTimeout(timer); live.delete(request.id);
            const text = textOf(capturedHttp.bytes(), respTypeHttp);
            update({ done: true, responseBytes: entry.size, ...(text ? { responseBody: text, ...(capturedHttp.truncated ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 }); emit({ kind: 'finished' });
          } catch (error) {
            clearTimeout(timer);
            if (controller.signal.aborted && !timedOut) return;
            if (timedOut) fail(-1001, 'The request timed out.', `the body did not finish within ${timeout} s`); else fail(-1005, 'The network connection was lost.', error.message);
          }
        };
        if (relay) { await sendViaRelay(false); return; }
        let response;
        try { response = await fetch(target.href, { method, headers, body, signal: controller.signal, redirect: 'follow', credentials: 'omit', cache: 'no-store', mode: 'cors' }); }
        catch (error) {
          clearTimeout(timer);
          if (controller.signal.aborted && !timedOut) return;   // cancelled by the app: network-host.mjs already queued -999
          if (timedOut) { fail(-1001, 'The request timed out.', `no answer within ${timeout} s`); return; }
          if (!(error instanceof TypeError)) { fail(-1, error.message ?? String(error)); return; }
          if (self.navigator?.onLine === false) fail(-1009, 'The Internet connection appears to be offline.', 'the browser is offline');
          else fail(-1004, 'Could not connect to the server.', `blocked or unreachable: the browser does not say which (for example, CORS, DNS, TLS or connection failure)${via ? `; sent to ${via}` : ''}`, 'browser-fetch-rejected');
          return;
        }
        // the app sees the URL it asked for (a redirect host is the lab's routing, not the server's); a redirect the server made shows its own URL
        let finalUrl = response.url || target.href;
        if (rule && new URL(finalUrl).origin === rule.origin) finalUrl = new URL(new URL(finalUrl).pathname + new URL(finalUrl).search, url.origin).href;
        const captured = capture(), patchDirectChunks = patchMock ? [] : null;
        const { responseHeaders, emitHeaders, contentType: respType } = normalizeResponseHeaders([...response.headers], false);
        const redirectExtra = response.redirected ? { finalUrl, redirected: true, note: [entry.note, `redirected by the server: the browser followed it itself, so the intermediate responses (status, Location) are not visible; final URL ${finalUrl}`].filter(Boolean).join(' · ') } : {};
        if (!patchMock) {
          update({ status: response.status, outcome: 'response', responseHeaders, contentType: respType, ...redirectExtra });
          emit({ kind: 'response', status: response.status, url: finalUrl, headers: emitHeaders });
        }
        try {
          if (response.body) {
            const reader = response.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!(await paceBytes(value.length))) return;
              if (patchDirectChunks) { patchDirectChunks.push(value.slice()); continue; }
              entry.size += value.length;
              if (method !== 'HEAD') captured.add(value);
              emit({ kind: 'data', bytes: value });
            }
          }
          if (patchMock) {
            await applyPatchAndEmit({ status: response.status, responseHeaders, emitHeaders, contentType: respType, finalUrl, chunks: patchDirectChunks, extraPatch: redirectExtra });
            return;
          }
          clearTimeout(timer); live.delete(request.id);
          const text = textOf(captured.bytes(), respType);
          update({ done: true, responseBytes: entry.size, ...(text ? { responseBody: text, ...(captured.truncated ? { responseBodyTruncated: true } : {}) } : {}), ms: now() - t0 }); emit({ kind: 'finished' });
        } catch (error) {
          clearTimeout(timer);
          if (controller.signal.aborted && !timedOut) return;
          if (timedOut) fail(-1001, 'The request timed out.', `the body did not finish within ${timeout} s`); else fail(-1005, 'The network connection was lost.', error.message);
        }
      })();
    },
    cancel(id) { const r = live.get(id); if (!r) return; clearTimeout(r.timer); live.delete(id); r.controller.abort(); log({ id, error: '-999 cancelled', note: 'cancelled by the app', done: true }); },
  };
}
