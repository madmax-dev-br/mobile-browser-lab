// NSURLSessionWebSocketTask's transport in the page: the browser's WebSocket from this Worker, under the same device rules as the fetch transport (net-transport.mjs) and shown in the same
// Network panel. The contract the engine-side host functions (runtime/libsystem/websocket.js, the engine's: lab_ws_open / lab_ws_send / lab_ws_next / lab_ws_close) speak to:
//   open(request { id, url, protocols[], headers{}, maximumMessageSize, timeout }, emit)
//   send(id, kind: 'text' | 'binary' | 'ping', data: string | Uint8Array) -> { ok: true } | { ok: false, code, message }
//   close(id, code, reason)         code 0: no code (an abort); the app's close
//   emit({ kind: 'open', protocol, extensions }) | { kind: 'text', text } | { kind: 'binary', bytes } | { kind: 'close', code, reason, clean } | { kind: 'failed', code, message }   (nothing follows close or failed)
// The device's rules, each one failing as a device would and named in the Network panel (never answered by the lab):
//   - connectivity off (Controls › Network): -1009 before anything is sent; a host the "allowed hosts" list leaves out: -1009; a Blocked call rule that matches (the URL read as http / https): as for fetch;
//   - redirect hosts apply ("host = http://127.0.0.1:8123" sends the socket to ws://127.0.0.1:8123, https to wss); the app still sees its own URL;
//   - a scheme other than ws, wss, http or https: -1002; an unparseable URL: -1000; no answer to the handshake within the request's timeout: -1001.
// What a browser cannot do, named on the socket's entry and in the diagnostics summary (never silently ignored):
//   - request headers: none beyond `protocols` (Sec-WebSocket-Protocol): every header the app set is listed as not sent (including Authorization and Cookie);
//   - cookies and credentials: none of the app's own (the browser's jar for the server's origin may attach cookies to the handshake; the lab neither reads nor sets them);
//   - ping and pong: the browser answers the server's pings itself and shows none; the app's sendPing fails by name (-1002 style: unsupported), it is never answered;
//   - close codes: a browser sends only 1000 or 3000-4999; any other code the app gives closes without one (the server sees 1005) and the entry says so;
//   - failures before the handshake have no code, reason or TLS detail: -1004 "Could not connect to the server" with the browser's own words about it, the reason of the failure is not known;
//   - maximumMessageSize is not enforced by the browser: the entry says so when the app set one (a message over it is delivered, where a device would close with 1009);
//   - a page served over https cannot open ws: to another machine (mixed content), only to this machine's loopback or wss:.
import { compile, matchBlock, label } from '../../net-rules.mjs';
import { redirectFor } from '../../net-rules.mjs';

const hostMatches = (pattern, host) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) || host === pattern.slice(2) : host === pattern);
const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
const toHttp = (u) => new URL(u.href.replace(/^ws(s?):/i, 'http$1:'));
const toWs = (u) => new URL(u.href.replace(/^http(s?):/i, 'ws$1:'));

export function createWebSocketTransport({ getSettings, log, now = () => performance.now(), WebSocketImpl = globalThis.WebSocket, pageProtocol = () => globalThis.location?.protocol }) {
  const live = new Map();   // id -> { socket, entry, update, emit, closed, timer, request }
  return {
    open(request, emit) {
      const t0 = now(), entry = { id: `ws-${request.id}`, method: 'WS', url: request.url, status: null, size: 0, done: false, ws: true }, counts = { sent: 0, sentBytes: 0, received: 0 }, notes = [];
      const update = (patch) => { Object.assign(entry, patch); log({ ...entry }); };
      const noteNow = () => update({ note: [...notes, `WebSocket: ${counts.sent} sent (${counts.sentBytes} B), ${counts.received} received (${entry.size} B)`].join(' · ') });
      const fail = (code, message, note) => { if (entry.done) return; update({ error: `${code} ${message}`, note: [...notes, note].filter(Boolean).join(' · '), done: true, ms: now() - t0 }); const r = live.get(request.id); if (r) { clearTimeout(r.timer); live.delete(request.id); } emit({ kind: 'failed', code, message }); };
      log({ ...entry });
      const s = getSettings() ?? {};
      let url; try { url = new URL(request.url); } catch { fail(-1000, 'bad URL', 'the URL could not be parsed'); return; }
      if (!/^(wss?|https?):$/.test(url.protocol)) { fail(-1002, 'unsupported URL', `${url.protocol} is not a WebSocket scheme (ws, wss; http and https are read as ws and wss)`); return; }
      const asHttp = toHttp(url), rules = compile({ mocks: [], blocks: s.blocks ?? [] }), block = matchBlock(rules, asHttp, 'GET');
      if (block) { update({ blockedBy: label(block), blockId: block.id }); fail(-1009, 'The Internet connection appears to be offline.', `blocked by you (Controls › Network › Blocked calls: ${label(block)}): not opened`); return; }
      if (s.connectivity === 'offline') { fail(-1009, 'The Internet connection appears to be offline.', 'the device has no connection (Controls › Network › Connectivity)'); return; }
      const host = url.hostname.toLowerCase(), rule = redirectFor(s, asHttp);   // a redirected socket is not refused by the allowed hosts (offline still applies)
      if (s.allowAll === false && !rule) { const allowed = String(s.hosts ?? '').split(/[\s,]+/).filter(Boolean).map((h) => h.toLowerCase()); if (!allowed.some((h) => hostMatches(h, host))) { fail(-1009, 'The Internet connection appears to be offline.', `${host} is not in the allowed hosts (Controls › Network): not opened`); return; } }
      let target = toWs(url), via = null;
      if (rule) { target = toWs(rule.url); via = rule.origin; entry.redirectKey = rule.key; }
      const headers = Object.keys(request.headers ?? {}); if (headers.length) notes.push(`headers a browser does not send on a WebSocket: ${headers.join(', ')}`);
      if (request.maximumMessageSize) notes.push(`maximumMessageSize ${request.maximumMessageSize} is not enforced by a browser`);
      if (s.connectivity === 'metered') notes.push('constrained (cellular) network');
      if (pageProtocol() === 'https:' && target.protocol === 'ws:' && !isLoopback(target.hostname)) { fail(-1004, 'Could not connect to the server.', `the page is served over https: a browser blocks ws:// to ${target.host} (mixed content); use wss:// or a redirect host on this machine`); return; }
      update({ via, note: notes.join(' · ') || undefined });
      let socket; const protocols = (request.protocols ?? []).filter(Boolean);
      try { socket = protocols.length ? new WebSocketImpl(target.href, protocols) : new WebSocketImpl(target.href); } catch (error) { fail(-1000, 'bad URL', `the browser refused the WebSocket: ${error.message}`); return; }
      socket.binaryType = 'arraybuffer';
      const timeout = Number(request.timeout) > 0 ? Number(request.timeout) : 60;
      const rec = { socket, entry, update, emit, noteNow, notes, counts, request, opened: false, timer: setTimeout(() => { if (!rec.opened) { fail(-1001, 'The request timed out.', `no handshake answer within ${timeout} s`); try { socket.close(); } catch { /* closing */ } } }, timeout * 1000) };
      live.set(request.id, rec);
      socket.onopen = () => { rec.opened = true; clearTimeout(rec.timer); update({ status: 101 }); noteNow(); emit({ kind: 'open', protocol: socket.protocol ?? '', extensions: socket.extensions ?? '' }); };
      socket.onmessage = (e) => {
        counts.received++; const text = typeof e.data === 'string';
        entry.size += text ? new TextEncoder().encode(e.data).length : e.data.byteLength; noteNow();
        emit(text ? { kind: 'text', text: e.data } : { kind: 'binary', bytes: new Uint8Array(e.data) });
      };
      socket.onerror = () => { rec.errored = true; };   // the event says nothing: the close event that follows carries what there is
      socket.onclose = (e) => {
        clearTimeout(rec.timer); if (!live.has(request.id)) return; live.delete(request.id);
        if (!rec.opened) { fail(-1004, 'Could not connect to the server.', `the browser does not say why (no server there, a refused handshake, TLS, or the server does not accept this page's Origin)${via ? `; sent to ${via}` : ''}`); return; }
        if (entry.done) return;
        update({ done: true, ms: now() - t0, ...(e.wasClean ? {} : { error: `${e.code} closed without a close handshake` }) }); noteNow();
        emit({ kind: 'close', code: e.code, reason: e.reason ?? '', clean: !!e.wasClean });
      };
    },
    send(id, kind, data) {
      const r = live.get(id); if (!r) return { ok: false, code: -1005, message: 'The network connection was lost.' };
      if (kind === 'ping') return { ok: false, code: -1002, message: 'A browser does not let a page send WebSocket ping frames (and never shows the server\'s): sendPing cannot be honoured.' };
      if (!r.opened || r.socket.readyState !== 1) return { ok: false, code: -1005, message: 'The network connection was lost.' };
      try { r.socket.send(data); } catch (error) { return { ok: false, code: -1005, message: error.message }; }
      r.counts.sent++; r.counts.sentBytes += typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength; r.noteNow(); return { ok: true };
    },
    close(id, code, reason) {
      const r = live.get(id); if (!r) return;
      clearTimeout(r.timer);
      if (!r.opened) { live.delete(id); try { r.socket.close(); } catch { /* closing */ } r.update({ error: '-999 cancelled', note: 'cancelled by the app before the handshake finished', done: true }); r.emit({ kind: 'failed', code: -999, message: 'cancelled' }); return; }
      const allowed = code === 1000 || (code >= 3000 && code <= 4999);
      try { if (code && allowed) r.socket.close(code, String(reason ?? '').slice(0, 123)); else r.socket.close(); } catch (error) { r.notes.push(`close failed: ${error.message}`); r.noteNow(); }
      if (code && !allowed) { r.notes.push(`close code ${code} cannot be sent from a browser (only 1000 and 3000-4999): closed without a code`); r.noteNow(); }
    },
  };
}
