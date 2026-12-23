// The host transport for NSURLSession (src/foundation/NSURLSession.m): three lab functions the embedder implements over
// its own network (the page: fetch, shown in its network log). Nothing here reaches a network: a transport is passed in
// (`createFakeTransport` for tests, a fetch-based one on the page); with none, every request fails with
// NSURLErrorNotConnectedToInternet and says so.
//
//   int64_t lab_net_start(const char *requestJSON, const void *body, uint64_t bodyLength)
//       requestJSON: {"method","url","headers":{name:value},"timeout"(seconds),"clientIdentity"?:{...}}. Returns the request id (> 0).
//   int32_t lab_net_client_cert_policy(const char *url)
//       Returns 0 (mTLS off), 1 (automatic mode), or 2 (host explicitly configured for mTLS).
//   void lab_net_client_cert_note(const char *noteJSON)
//       Reports a client-certificate outcome (e.g. listed host offered no cert) back to the transport/page.
//   int32_t lab_net_next(int64_t id, struct lab_net_event *event)
//       Blocks the calling guest thread (process.waitForEmbedder) until the request's next event and fills `event`:
//       struct lab_net_event { int32_t kind; int32_t status; int64_t code; const char *text; void *bytes; uint64_t length; }
//         kind 1 response: status, text = {"url","headers":{name:value}} (JSON), as the transport received them
//         kind 2 data: bytes/length (malloc'd in the guest; the caller frees them)
//         kind 3 finished
//         kind 4 failed: code = an NSURLErrorDomain code (e.g. -1001 timed out, -1003 cannot find host, -999 cancelled),
//                text = a message
//       Returns the kind.
//   void lab_net_cancel(int64_t id)
//
// A transport is { start(request, emit) -> void, cancel(id) }: `request` = { id, method, url, headers, body (Uint8Array),
// timeout }; `emit(event)` queues { kind: 'response', status, url, headers } | { kind: 'data', bytes } | { kind: 'finished' }
// | { kind: 'failed', code, message } for that request, in order, from any later point (a promise, a timer). Each started
// request is recorded in ctx.labNetworkLog ({ id, method, url, status, bytes, error }) for the run's trace.
import { n, s32 } from '../libsystem/libc.js';

const KIND = { response: 1, data: 2, finished: 3, failed: 4 };

export function installNetworkHost(libSystem, ctx, process, transport = defaultTransport) {
  const queues = new Map();   // id -> events not yet read
  const log = ctx.labNetworkLog = [];
  let nextId = 1;
  const lib = {};
  lib.lab_net_start = (p, c) => {
    const req = JSON.parse(p.readString(n(c, 0)));
    const length = Number(c.x[2]), at = n(c, 1);
    const body = length && at ? Uint8Array.from(p.memory.bytes(at, length)) : new Uint8Array(0);
    const id = nextId++, entry = { id, method: req.method, url: req.url, status: null, bytes: 0, error: null };
    log.push(entry); queues.set(id, []);
    const emit = ev => {
      const q = queues.get(id); if (!q) return;
      if (ev.kind === 'response') entry.status = ev.status;
      if (ev.kind === 'data') entry.bytes += ev.bytes.length;
      if (ev.kind === 'failed') entry.error = `${ev.code} ${ev.message}`;
      q.push(ev); process?.threads?.wake?.(); ctx.wakeThreads?.(); ctx.labNetworkNotify?.();
    };
    if (!transport) emit({ kind: 'failed', code: -1009, message: 'The lab has no network transport attached (no request leaves the page without one).' });
    else transport.start({ id, method: req.method, url: req.url, headers: req.headers ?? {}, body, timeout: req.timeout, ...(req.clientIdentity ? { clientIdentity: req.clientIdentity } : {}) }, emit);
    return id;
  };
  lib.lab_net_client_cert_policy = (p, c) => {
    const url = p.readString(n(c, 0));
    return Number(transport?.clientCertPolicy?.(url) ?? 0);
  };
  lib.lab_net_client_cert_note = (p, c) => {
    const raw = p.readString(n(c, 0));
    try { transport?.noteClientCert?.(JSON.parse(raw)); } catch { /* ignore malformed note */ }
    return 0;
  };
  lib.lab_net_next = (p, c) => {
    const id = Number(c.x[0]), out = n(c, 1), q = queues.get(id);
    if (!q) throw new Error(`lab_net_next: no request ${id}`);
    const r = p.waitForEmbedder(c, () => q.length > 0, { what: `network request ${id}` });
    if (r !== true) return r;
    const ev = q.shift(), mem = p.memory;
    mem.fill(out, 0, 40);
    mem.writeU32(out, KIND[ev.kind]);
    if (ev.kind === 'response') {
      mem.writeU32(out + 4, ev.status);
      mem.writePtr(out + 16, p.allocString(JSON.stringify({ url: ev.url, headers: ev.headers ?? {} })));
    } else if (ev.kind === 'data') {
      const a = p.malloc(Math.max(1, ev.bytes.length)); if (ev.bytes.length) mem.copyIn(a, ev.bytes);
      mem.writePtr(out + 24, a); mem.write64(out + 32, BigInt(ev.bytes.length));
    } else if (ev.kind === 'failed') {
      mem.write64(out + 8, BigInt.asUintN(64, BigInt(ev.code)));
      mem.writePtr(out + 16, p.allocString(ev.message ?? ''));
    }
    if (ev.kind === 'finished' || ev.kind === 'failed') queues.delete(id);
    return KIND[ev.kind];
  };
  lib.lab_net_cancel = (p, c) => {
    const id = Number(c.x[0]);
    const q = queues.get(id);
    if (!q) return 0;
    transport?.cancel?.(id);
    // the same array, emptied: a thread already blocked in lab_net_next waits on this array, not on a new one (m115: a
    // running task cancelled after its response never completed)
    q.splice(0, q.length, { kind: 'failed', code: -999, message: 'cancelled' });
    const e = log.find(x => x.id === id); if (e) e.error = '-999 cancelled';
    process?.threads?.wake?.(); ctx.wakeThreads?.(); ctx.labNetworkNotify?.();
    return 0;
  };
  return lib;
}

/** A transport answering from a route table, for tests: { "GET https://host.test/path": { status, headers, body (string), chunks?,
 *  releasedBy?, failure? { code, message }, authorization?, challenge?, url? } }. `url`
 *  answers as a transport that followed a redirect itself (the page's fetch): the response names that URL. With `releasedBy` ("METHOD URL" of another route), only the first chunk is sent at
 *  once; the rest of the body and the end follow when a request for that route starts, so a test can show that the app read the
 *  first chunk before the rest existed. An unknown URL fails with -1003 (cannot find host), as a lookup of a name that does not
 *  exist does. A `requireClientCert` route fails with -1206 without a client identity, as the page's relay reports a server
 *  that asked for one. No network is used. */
export function createFakeTransport(table, options = {}) {
  // a table's "$options" key: the transport's options as the page's settings give them (e.g. { "clientCertAuto": true }, the
  // page's default: Controls › Network › client certificates, automatic)
  const { $options: tableOptions = {}, ...routes } = table ?? {};
  options = { ...tableOptions, ...options };
  const held = new Map();   // "METHOD URL" of a releasing route -> [() => void] the held bodies' rest
  const clientCertNotes = [];
  const seenClientIdentities = [];
  return {
    clientCertNotes,
    seenClientIdentities,
    clientCertPolicy(url) {
      if (typeof options.clientCertPolicy === 'function') return options.clientCertPolicy(url);
      if (typeof url === 'string' && /^https:/i.test(url)) {
        for (const [key, route] of Object.entries(routes)) {
          if (route?.clientCertPolicy !== undefined && key.endsWith(` ${url}`)) return route.clientCertPolicy;
          if (route?.requireClientCert && key.endsWith(` ${url}`)) return 2;
        }
        if (options.clientCertAuto) return 1;
      }
      return 0;
    },
    noteClientCert(note) {
      clientCertNotes.push(note);
      options.onClientCertNote?.(note);
    },
    start(req, emit) {
      const key = `${req.method} ${req.url}`, route = routes[key];
      if (req.clientIdentity) seenClientIdentities.push({ url: req.url, method: req.method, clientIdentity: req.clientIdentity });
      for (const f of held.get(key) ?? []) f();
      held.delete(key);
      if (!route) { emit({ kind: 'failed', code: -1003, message: 'A server with the specified hostname could not be found.' }); return; }
      if (route.failure) { emit({ kind: 'failed', code: route.failure.code, message: route.failure.message }); return; }
      if (route.requireClientCert && !req.clientIdentity) {
        emit({ kind: 'failed', code: -1206, message: 'The server requires a client certificate.' }); return;
      }
      // `authorization`: the Authorization header the route wants; without it the answer is 401 with `challenge` as WWW-Authenticate
      const sent = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
      if (route.authorization && sent !== route.authorization) {
        emit({ kind: 'response', status: 401, url: req.url, headers: { 'WWW-Authenticate': route.challenge ?? 'Basic realm="lab"', 'Content-Type': 'text/plain' } });
        emit({ kind: 'data', bytes: new TextEncoder().encode('unauthorized') }); emit({ kind: 'finished' }); return;
      }
      const headers = { ...(route.headers ?? {}) };
      if (route.echo) headers['X-Echo-Request'] = JSON.stringify({ method: req.method, headers: req.headers, body: new TextDecoder().decode(req.body), ...(req.clientIdentity ? { clientIdentity: { keyType: req.clientIdentity.keyType, keyBits: req.clientIdentity.keyBits, subject: req.clientIdentity.subject, chainCount: req.clientIdentity.chainBase64?.length ?? 0, auto: req.clientIdentity.auto === true } } : {}) });
      emit({ kind: 'response', status: route.status ?? 200, url: route.url ?? req.url, headers });   // `url`: as a transport that followed a redirect itself
      const body = new TextEncoder().encode(route.body ?? '');
      const parts = route.chunks ?? 1, size = Math.ceil(body.length / parts) || 0;
      const chunks = []; for (let i = 0; i < body.length; i += size) chunks.push(body.subarray(i, i + size));
      const rest = from => { for (const c of chunks.slice(from)) emit({ kind: 'data', bytes: c }); emit({ kind: 'finished' }); };
      if (route.releasedBy && chunks.length > 1) {
        emit({ kind: 'data', bytes: chunks[0] });
        held.set(route.releasedBy, [...(held.get(route.releasedBy) ?? []), () => rest(1)]);
      } else rest(0);
    },
    cancel() {},
  };
}

/** The transport the lab's libSystem additions use when the embedder does not pass one to installNetworkHost (app runs whose
 *  host is set up elsewhere, e.g. ../abi's run-app.mjs through tools/run-app-net.mjs): null means none (every request fails
 *  with -1009 and says why). */
let defaultTransport = null;
export function setDefaultNetworkTransport(transport) { defaultTransport = transport; }
export function getDefaultNetworkTransport() { return defaultTransport; }
