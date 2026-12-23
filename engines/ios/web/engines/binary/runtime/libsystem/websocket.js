// WebSocket sockets for NSURLSessionWebSocketTask: the lab_ws_* host functions over an embedder's transport (the page's ws-transport.mjs, a test's script).
// Taken over from the page's ws-host.mjs (2026-11-28), same contract and same struct layout as lab_net_event (foundation/host-additions/network-host.mjs).
// The embedder installs it as the page does lab_net: Object.assign(libSystem.lib, installWebSocketHost(libSystem, ctx, process, transport)).
//
//   int64_t lab_ws_open(const char *requestJSON)
//       {"url", "protocols":[...], "headers":{name:value}, "maximumMessageSize", "timeout"(seconds)}. Returns the socket id (> 0). It never blocks: the
//       handshake's answer is the first event (open or failed).
//   int32_t lab_ws_send(int64_t id, int32_t kind, const void *bytes, uint64_t length, struct lab_ws_event *error)
//       kind 1 text (UTF-8 bytes), 2 binary, 3 ping. Returns 0 when the transport took the message, or an NSURLErrorDomain code (negative) and, when
//       `error` is not NULL, fills it as a kind 5 event (code, text). It never blocks.
//   int32_t lab_ws_next(int64_t id, struct lab_ws_event *event)
//       Blocks the calling thread until the socket's next event, and returns its kind:
//         struct lab_ws_event { int32_t kind; int32_t closeCode; int64_t code; char *text; void *bytes; uint64_t length; }   (40 bytes)
//         kind 1 open:    text = the protocol the server chose ("" when none)
//         kind 2 text:    bytes/length = the message's UTF-8
//         kind 3 binary:  bytes/length
//         kind 4 close:   closeCode, text = the reason (UTF-8). The last event of the socket
//         kind 5 failed:  code = an NSURLErrorDomain code (-1004, -1009, -1001, -999, ...), text = a message. The last event of the socket
//       `text` and `bytes` are malloc'd in the guest: the caller frees both (free(NULL) is fine). After close or failed, lab_ws_next on that id stops the
//       run by name (there is nothing to wait for).
//   void lab_ws_close(int64_t id, int32_t closeCode, const char *reason)
//       closeCode 0: close without a code (a cancel). The close (or failed) event still arrives through lab_ws_next.
// With no transport (an embedder without one), every socket fails with -1009 and says why: nothing leaves the page.
import { APKError } from '../engine/apk-error.js';
import { n } from './libc.js';

const KIND = { open: 1, text: 2, binary: 3, close: 4, failed: 5 }, SEND = { 1: 'text', 2: 'binary', 3: 'ping' }, EVENT_SIZE = 40;

export function installWebSocketHost(libSystem, ctx, process, transport) {
  const queues = new Map(), ended = new Set(), log = ctx.labWebSocketLog = [];
  let nextId = 1;
  const lib = {};
  const fillFailed = (p, at, code, message) => { const mem = p.memory; mem.fill(at, 0, EVENT_SIZE); mem.writeU32(at, KIND.failed); mem.write64(at + 8, BigInt.asUintN(64, BigInt(code))); mem.writePtr(at + 16, p.allocString(message)); };
  lib.lab_ws_open = (p, c) => {
    let req; try { req = JSON.parse(p.readString(n(c, 0))); } catch (e) { throw new APKError(`lab_ws_open: the request is not JSON (${e.message})`, { kind: 'libsystem-websocket' }); }
    const id = nextId++, entry = { id, url: req.url, opened: false, sent: 0, received: 0, closeCode: null, error: null };
    log.push(entry); queues.set(id, []);
    const emit = (ev) => {
      const q = queues.get(id); if (!q) return;   // nothing follows close or failed
      if (ev.kind === 'open') entry.opened = true; else if (ev.kind === 'text' || ev.kind === 'binary') entry.received++;
      else if (ev.kind === 'close') entry.closeCode = ev.code; else if (ev.kind === 'failed') entry.error = `${ev.code} ${ev.message}`;
      if (!(ev.kind in KIND)) throw new APKError(`WebSocket transport: event kind ${JSON.stringify(ev.kind)} is not one of ${Object.keys(KIND).join(', ')}`, { kind: 'embedder' });
      q.push(ev); ctx.labNetworkNotify?.(); process.threads?.wake?.();
    };
    if (!transport) emit({ kind: 'failed', code: -1009, message: 'The lab has no WebSocket transport attached (no socket leaves the page without one).' });
    else transport.open({ id, url: req.url, protocols: req.protocols ?? [], headers: req.headers ?? {}, maximumMessageSize: req.maximumMessageSize ?? 0, timeout: req.timeout }, emit);
    return id;
  };
  lib.lab_ws_send = (p, c) => {
    const id = Number(BigInt.asIntN(64, c.x[0])), kind = SEND[Number(c.x[1]) | 0], at = n(c, 2), length = Number(c.x[3]), err = n(c, 4), entry = log.find((e) => e.id === id);
    const fail = (code, message) => { if (err) fillFailed(p, err, code, message); return BigInt.asUintN(64, BigInt(code)); };
    if (!kind) throw new APKError(`lab_ws_send: message kind ${Number(c.x[1]) | 0} is not 1 (text), 2 (binary) or 3 (ping)`, { kind: 'libsystem-websocket' });
    if (!queues.has(id)) return fail(-1005, ended.has(id) ? 'The network connection was lost.' : `lab_ws_send: no socket ${id}`);
    if (!transport) return fail(-1009, 'The lab has no WebSocket transport attached.');
    const bytes = length && at ? Uint8Array.from(p.memory.bytes(at, length)) : new Uint8Array(0);
    const r = transport.send(id, kind, kind === 'text' ? new TextDecoder().decode(bytes) : bytes);
    if (!r?.ok) return fail(r?.code ?? -1, r?.message ?? 'the transport refused the message');
    if (entry) entry.sent++; return 0;
  };
  lib.lab_ws_next = (p, c) => {
    const id = Number(BigInt.asIntN(64, c.x[0])), out = n(c, 1), q = queues.get(id);
    if (!q) throw new APKError(`lab_ws_next: socket ${id} ${ended.has(id) ? 'has already delivered its close or failed event: nothing follows it' : 'was not opened by lab_ws_open'}`, { kind: 'libsystem-websocket' });
    const r = p.waitForEmbedder(c, () => q.length > 0, { what: `WebSocket ${id} (${log.find((e) => e.id === id)?.url ?? ''})` });
    if (r !== true) return r;
    const ev = q.shift(), mem = p.memory, put = (bytes) => { const a = p.malloc(Math.max(1, bytes.length)); if (bytes.length) mem.copyIn(a, bytes); mem.writePtr(out + 24, a); mem.write64(out + 32, BigInt(bytes.length)); };
    mem.fill(out, 0, EVENT_SIZE); mem.writeU32(out, KIND[ev.kind]);
    if (ev.kind === 'open') mem.writePtr(out + 16, p.allocString(ev.protocol ?? ''));
    else if (ev.kind === 'text') put(new TextEncoder().encode(ev.text));
    else if (ev.kind === 'binary') put(ev.bytes);
    else if (ev.kind === 'close') { mem.writeU32(out + 4, ev.code); mem.writePtr(out + 16, p.allocString(ev.reason ?? '')); }
    else { mem.write64(out + 8, BigInt.asUintN(64, BigInt(ev.code))); mem.writePtr(out + 16, p.allocString(ev.message ?? '')); }
    if (ev.kind === 'close' || ev.kind === 'failed') { queues.delete(id); ended.add(id); }
    return KIND[ev.kind];
  };
  lib.lab_ws_close = (p, c) => {
    const id = Number(BigInt.asIntN(64, c.x[0])), code = Number(c.x[1]) | 0, reason = n(c, 2) ? p.readString(n(c, 2)) : '';
    if (!queues.has(id)) return 0;   // already ended: closing again does nothing, as -cancelWithCloseCode: on a finished task
    if (transport) transport.close(id, code, reason); else { queues.get(id).push({ kind: 'close', code, reason }); process.threads?.wake?.(); }
    return 0;
  };
  return lib;
}
