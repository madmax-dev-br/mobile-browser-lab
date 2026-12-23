// BSD sockets of the lab's libSystem as an honest device model. What a browser can carry is carried; the rest fails as on a device without a route.
//
// - Inside the device (loopback, socketpair, AF_UNIX): real sockets between the app's own descriptors. TCP listen/accept/connect, UDP datagrams, shutdown,
//   readiness for poll/select, getsockname/getpeername and the socket options. Checked against macOS by tests/src/sockets.c.
// - Out of the device: a browser page only has fetch, so only HTTP leaves.
//   - A TCP connection to another host carries HTTP/1.x requests: the bytes the app writes are parsed as a request, sent with the embedder's
//     transport (ctx.network.transport, the same one NSURLSession uses), and the answer comes back on the socket as an HTTP/1.1 response.
//   - That response has the body as fetch decoded it, with Content-Length and Connection: close; the connection then ends.
//   - Bytes that are not an HTTP request (TLS, another protocol) reset the connection (ECONNRESET).
//   - Port 443, UDP to another host, and any connection while the device is offline or has no transport fail with ENETUNREACH, as with no route.
//   - Each case is named in the embedder's network log (ctx.network.report).
//   - A request may be written in pieces (write, send, writev, sendmsg); it is carried once its head and Content-Length body are complete. A non-blocking connect
//     answers EINPROGRESS and completes when the app next looks. A wait for the answer (read, recv, poll, select) is an embedder wait; SO_RCVTIMEO ends it with
//     EAGAIN. Checked against macOS talking to a scripted peer on loopback by tests/src/net-peer.c. Ancillary data (sendmsg/recvmsg control) stops by name.
// - Names: getaddrinfo (and gethostbyname / gethostbyname2) answer numeric hosts and localhost themselves.
//   - A host name is answered only while the device is online, with an address of the lab's from the benchmarking range 198.18.0.0/15 (RFC 2544).
//   - Each name gets one address for the run, and a connection to that address goes to the name.
//   - Offline, a name gives EAI_NONAME, as a device without a network does.
// - Interfaces (getifaddrs): lo0 always; en0 (Wi-Fi) or pdp_ip0 (cellular) while online, with the device's addresses (libsystem/device.js).
import { BLOCKED } from '../engine/cpu.js';
import { APKError } from '../engine/apk-error.js';
import { n, s32, u32, setErrno, E } from './libc.js';
import { refuse } from './tolerant.js';

const AF = { UNIX: 1, INET: 2, INET6: 30 }, SOCK = { STREAM: 1, DGRAM: 2 };
const ERR = { AFNOSUPPORT: 47, PROTONOSUPPORT: 43, PROTOTYPE: 41, NOTSOCK: 38, ADDRINUSE: 48, ADDRNOTAVAIL: 49, NETUNREACH: 51, CONNRESET: 54, ISCONN: 56, NOTCONN: 57, CONNREFUSED: 61, OPNOTSUPP: 102, INPROGRESS: 36, ALREADY: 37, DESTADDRREQ: 39, MSGSIZE: 40 };
const EAI = { NONAME: 8, SERVICE: 9, FAMILY: 5, SOCKTYPE: 10, BADFLAGS: 3 };
const SOL_SOCKET = 0xffff, SO = { REUSEADDR: 0x4, KEEPALIVE: 0x8, BROADCAST: 0x20, LINGER: 0x80, REUSEPORT: 0x200, SNDBUF: 0x1001, RCVBUF: 0x1002, SNDTIMEO: 0x1005, RCVTIMEO: 0x1006, ERROR: 0x1007, TYPE: 0x1008, NOSIGPIPE: 0x1022, NREAD: 0x1020 };
const MSG = { PEEK: 0x2, TRUNC: 0x10, WAITALL: 0x40, DONTWAIT: 0x80, NOSIGNAL: 0x80000 };
const EPHEMERAL = 49152, SYNTH_NET = [198, 18];

export function addSockets(lib, data, ctx) {
  const fds = ctx.fds, enc = new TextEncoder();
  const net = () => ctx.network ?? null;
  const settings = () => net()?.settings?.() ?? {};
  const online = () => !!net()?.transport && (settings().connectivity ?? 'online') !== 'offline';
  const report = entry => net()?.report?.({ kind: 'socket', ...entry });
  const wake = () => { ctx.wakeThreads?.(); ctx.labNetworkNotify?.(); };
  const sockOf = fd => { const d = fds.get(fd); return d?.kind === 'socket' ? d.sock : null; };
  const isLoop4 = a => a[0] === 127, isAny4 = a => a.every(b => b === 0);
  const isLoop6 = a => a.slice(0, 15).every(b => b === 0) && a[15] === 1, isAny6 = a => a.every(b => b === 0);
  const loopback = addr => addr.family === AF.INET ? isLoop4(addr.ip) || isAny4(addr.ip) : addr.family === AF.INET6 ? isLoop6(addr.ip) || isAny6(addr.ip) || (addr.ip.slice(0, 10).every(b => !b) && addr.ip[10] === 0xff && addr.ip[11] === 0xff && addr.ip[12] === 127) : true;
  // ---- sockaddr
  const readAddr = (p, at, len) => {
    const m = p.memory; if (!at || len < 2) return null; const family = m.byte(at + 1);
    if (family === AF.INET && len >= 16) return { family, port: (m.byte(at + 2) << 8) | m.byte(at + 3), ip: [...m.bytes(at + 4, 4)] };
    if (family === AF.INET6 && len >= 28) return { family, port: (m.byte(at + 2) << 8) | m.byte(at + 3), ip: [...m.bytes(at + 8, 16)], scope: m.readU32(at + 24) };
    if (family === AF.UNIX) { const raw = m.bytes(at + 2, Math.max(0, Math.min(len, 106) - 2)); const z = raw.indexOf(0); return { family, path: new TextDecoder().decode(z < 0 ? raw : raw.subarray(0, z)) }; }
    return { family };
  };
  const addrBytes = a => {
    if (a.family === AF.INET) { const b = new Uint8Array(16); b[0] = 16; b[1] = AF.INET; b[2] = a.port >> 8; b[3] = a.port & 0xff; b.set(a.ip, 4); return b; }
    if (a.family === AF.INET6) { const b = new Uint8Array(28); b[0] = 28; b[1] = AF.INET6; b[2] = a.port >> 8; b[3] = a.port & 0xff; b.set(a.ip, 8); new DataView(b.buffer).setUint32(24, a.scope ?? 0, true); return b; }
    const path = enc.encode(a.path ?? ''), b = new Uint8Array(Math.max(16, 2 + path.length + 1)); b[0] = 2 + path.length + 1; b[1] = AF.UNIX; b.set(path, 2); return b;   // sun_len counts the path and its NUL
  };
  const writeAddr = (p, at, lenPtr, a) => { if (!at || !lenPtr) return; const b = addrBytes(a), room = p.memory.readU32(lenPtr), k = Math.min(room, b.length); if (k) p.memory.copyIn(at, b.subarray(0, k)); p.memory.writeU32(lenPtr, b.length); };
  const ipText = a => a.family === AF.INET ? a.ip.join('.') : a.family === AF.INET6 ? v6Text(a.ip) : a.path;
  const key = a => a.family === AF.UNIX ? `unix:${a.path}` : `${a.family === AF.INET6 ? 6 : 4}:${a.port}`;
  // ---- the descriptors
  const bound = new Map();   // key (family:port or unix:path) -> socket, for loopback lookups
  let nextPort = EPHEMERAL;
  const ephemeral = family => { for (;;) { const port = nextPort++; if (nextPort > 65535) nextPort = EPHEMERAL; if (!bound.has(`${family === AF.INET6 ? 6 : 4}:${port}`) && !bound.has(`${family === AF.INET6 ? 4 : 6}:${port}`)) return port; } };
  const newSocket = (domain, type) => ({ domain, type, state: 'new', rx: new Uint8Array(0), datagrams: [], backlog: [], peer: null, local: null, remote: null, eof: false, error: 0, shutRd: false, shutWr: false, opts: new Map(), refs: 1, carrier: null, listenBacklog: 0 });
  const install = (sock, d0 = {}) => { const fd = ctx.nextFd(); fds.set(fd, { kind: 'socket', sock, ...d0 }); return fd; };
  lib.socket = (p, c) => {
    const domain = s32(c, 0), type = s32(c, 1) & 0xffff, proto = s32(c, 2);
    if (domain !== AF.INET && domain !== AF.INET6 && domain !== AF.UNIX) return setErrno(p, ERR.AFNOSUPPORT);
    if (type !== SOCK.STREAM && type !== SOCK.DGRAM) return setErrno(p, type === 3 ? E.PERM : ERR.PROTOTYPE);   // SOCK_RAW needs root
    if (proto && !(proto === 6 && type === SOCK.STREAM) && !(proto === 17 && type === SOCK.DGRAM)) return setErrno(p, ERR.PROTONOSUPPORT);
    return install(newSocket(domain, type));
  };
  lib.socketpair = (p, c) => {
    const domain = s32(c, 0), type = s32(c, 1) & 0xffff, out = n(c, 3);
    if (domain !== AF.UNIX) return setErrno(p, domain === AF.INET || domain === AF.INET6 ? ERR.OPNOTSUPP : ERR.AFNOSUPPORT);
    if (type !== SOCK.STREAM && type !== SOCK.DGRAM) return setErrno(p, ERR.PROTOTYPE);
    const a = newSocket(domain, type), b = newSocket(domain, type); a.peer = b; b.peer = a; a.state = b.state = 'connected'; a.local = b.local = a.remote = b.remote = { family: AF.UNIX, path: '' };
    p.memory.writeU32(out, install(a)); p.memory.writeU32(out + 4, install(b)); return 0;
  };
  lib.bind = (p, c) => {
    const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, fds.has(s32(c, 0)) ? ERR.NOTSOCK : E.BADF);
    const a = readAddr(p, n(c, 1), u32(c, 2)); if (!a || a.family !== s.domain) return setErrno(p, a ? ERR.AFNOSUPPORT : E.INVAL);
    if (s.local && s.local.port !== undefined && s.state !== 'new') return setErrno(p, E.INVAL);
    if (a.family !== AF.UNIX) {
      if (!loopback(a)) {   // the device's own addresses (getifaddrs) are not reachable from the page either: binding is allowed, nothing ever arrives
        if (!ownAddress(a)) return setErrno(p, ERR.ADDRNOTAVAIL);
      }
      if (a.port && a.port < 1024) return setErrno(p, E.ACCES);   // reserved ports need root
      if (!a.port) a.port = ephemeral(a.family);
      const k = key(a) + `/${s.type}`, other = bound.get(k); if (other && !(s.opts.get(SO.REUSEPORT) && other.opts.get(SO.REUSEPORT))) return setErrno(p, ERR.ADDRINUSE);
      bound.set(k, s);
    } else { const k = key(a); if (bound.has(k) || ctx.fsExists?.(a.path)) return setErrno(p, ERR.ADDRINUSE); bound.set(k, s); }
    s.local = a; s.state = s.state === 'new' ? 'bound' : s.state; return 0;
  };
  lib.listen = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); if (s.type !== SOCK.STREAM) return setErrno(p, ERR.OPNOTSUPP);
    if (!s.local) { lib.bind(p, { x: [c.x[0], BigInt(scratchAddr(p, { family: s.domain, port: 0, ip: s.domain === AF.INET ? [0, 0, 0, 0] : new Array(16).fill(0) })), BigInt(s.domain === AF.INET ? 16 : 28)] }); }
    s.state = 'listening'; s.listenBacklog = Math.max(1, s32(c, 1)); return 0; };
  let scratch = 0; const scratchAddr = (p, a) => { scratch ||= p.malloc(128); const b = addrBytes(a); p.memory.copyIn(scratch, b); return scratch; };
  const listenerFor = (a, type) => { for (const k of [key(a) + `/${type}`, key({ ...a, family: a.family === AF.INET ? AF.INET6 : AF.INET }) + `/${type}`]) { const s = bound.get(k); if (s && (type === SOCK.DGRAM || s.state === 'listening')) return s; } return null; };
  // connect: loopback to a listener of the app's own; anything else is the outside (carried HTTP, or no route)
  lib.connect = (p, c) => {
    const fd = s32(c, 0), s = sockOf(fd); if (!s) return setErrno(p, fds.has(fd) ? ERR.NOTSOCK : E.BADF);
    const a = readAddr(p, n(c, 1), u32(c, 2)); if (!a) return setErrno(p, E.INVAL);
    if (s.type === SOCK.DGRAM) { s.remote = a; if (!s.local) autoBind(s); return 0; }
    if (s.connecting) return setErrno(p, ERR.ALREADY);
    if (s.state === 'connected') return setErrno(p, ERR.ISCONN);
    if (s.state === 'listening') return setErrno(p, ERR.OPNOTSUPP);
    if (a.family === AF.UNIX) { const l = bound.get(key(a)); if (!l || l.state !== 'listening') return setErrno(p, l ? ERR.CONNREFUSED : E.NOENT); return joinListener(p, s, l, a); }
    if (a.family !== s.domain) return setErrno(p, ERR.AFNOSUPPORT);
    if (loopback(a)) { const l = listenerFor(a, SOCK.STREAM); if (!l) return setErrno(p, ERR.CONNREFUSED); return joinListener(p, s, l, a); }
    // the outside
    const host = synthName(a) ?? ipText(a), where = `${host}:${a.port}`;
    if (!online()) { report({ url: `tcp://${where}`, error: `${ERR.NETUNREACH} ENETUNREACH`, note: !net()?.transport ? 'no network transport is attached to the run' : 'the device is offline (Controls › Network)' }); return setErrno(p, ERR.NETUNREACH); }
    if (a.port === 443) { report({ url: `tcp://${where}`, error: `${ERR.NETUNREACH} ENETUNREACH`, note: 'TLS over a raw socket: a browser page cannot carry it (only HTTP requests leave, through fetch)' }); return setErrno(p, ERR.NETUNREACH); }
    autoBind(s); s.remote = a; s.state = 'connected'; s.carrier = { host, port: a.port, tx: new Uint8Array(0), started: false, done: false };
    if (fds.get(fd).nonblock) { s.connecting = true; return setErrno(p, ERR.INPROGRESS); }   // a non-blocking connect to another host is in progress, as on a device; it completes
    // when the app next looks (poll / select for writing, SO_ERROR, a send or receive): until then getpeername is ENOTCONN and connect EALREADY, then EISCONN
    return 0;
  };
  const autoBind = s => { if (s.local) return; const family = s.domain; s.local = { family, port: ephemeral(family), ip: family === AF.INET ? [127, 0, 0, 1] : [...new Array(15).fill(0), 1] }; if (s.type === SOCK.DGRAM) bound.set(key(s.local) + `/${s.type}`, s); };
  const joinListener = (p, s, l, a) => {
    if (l.backlog.length >= l.listenBacklog + 1) return setErrno(p, ERR.CONNREFUSED);
    autoBind(s); const server = newSocket(l.domain, SOCK.STREAM); server.state = s.state = 'connected'; server.peer = s; s.peer = server;
    server.local = { ...l.local, ip: s.domain === AF.UNIX ? undefined : a.ip }; server.remote = s.local; s.remote = a.family === AF.UNIX ? a : { ...a };
    l.backlog.push(server); wake(); return 0;
  };
  lib.accept = (p, c) => {
    const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); if (s.state !== 'listening') return setErrno(p, E.INVAL);
    if (!s.backlog.length) { if (s.nonblock || fds.get(s32(c, 0)).nonblock) return setErrno(p, E.AGAIN); const got = p.threads.wait(c, () => s.backlog.length > 0, { what: () => `accept on port ${s.local?.port}` }); if (got === BLOCKED) return BLOCKED; }
    const server = s.backlog.shift(); writeAddr(p, n(c, 1), n(c, 2), server.remote); return install(server);
  };
  // ---- the outside: HTTP requests carried by the transport
  const headerEnd = b => { for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i; return -1; };
  const carry = (p, s) => {
    const cr = s.carrier; if (cr.started) return;
    const end = headerEnd(cr.tx);
    // the request line, as soon as it can be told apart: complete (up to its CRLF), it must be `METHOD target HTTP/1.x`; while incomplete, a prefix of one
    // (an app may write a request in pieces); 8 KiB without a line end is not HTTP either
    const lineEnd = cr.tx.indexOf(10), line = new TextDecoder('latin1').decode(cr.tx.subarray(0, lineEnd < 0 ? Math.min(cr.tx.length, 8192) : lineEnd));
    const requestLine = lineEnd >= 0 ? /^[A-Z]+ \S+ HTTP\/1\.[01]\r$/.test(line) : cr.tx.length < 8192 && /^[A-Z]*$|^[A-Z]+ \S*$|^[A-Z]+ \S+ (H(T(T(P(\/(1(\.[01]?)?)?)?)?)?)?)?$/.test(line);
    const head = end < 0 ? '' : new TextDecoder('latin1').decode(cr.tx.subarray(0, end));
    if (!requestLine) {   // not an HTTP request
      report({ url: `tcp://${cr.host}:${cr.port}`, error: `${ERR.CONNRESET} ECONNRESET`, note: 'the bytes written are not an HTTP request: a browser page carries only HTTP (through fetch), not raw TCP' });
      s.error = ERR.CONNRESET; s.eof = true; cr.done = true; wake(); return; }
    if (end < 0) return;
    const lines = head.split('\r\n'), [method, target] = lines[0].split(' '), headers = {};
    for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
    const get = name => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
    if (get('transfer-encoding')) throw new APKError(`a socket's HTTP request with Transfer-Encoding: ${get('transfer-encoding')} is not carried by the lab (a Content-Length body is)`, { kind: 'libsystem-socket' });
    const length = Number(get('content-length') ?? 0); if (cr.tx.length < end + 4 + length) return;
    const body = cr.tx.slice(end + 4, end + 4 + length); cr.started = true;
    const hostHeader = get('host') ?? `${cr.host}${cr.port === 80 ? '' : `:${cr.port}`}`, url = /^https?:\/\//.test(target) ? target : `http://${hostHeader}${target}`;
    const pass = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(host|content-length|connection)$/i.test(k)));
    const id = cr.id = `socket-${++carrierSeq}`, chunks = []; let status = 0, reason = '', rh = {};
    net().transport.start({ id, method, url, headers: pass, body, timeout: 60, via: 'socket' }, ev => {
      if (cr.cancelled) return;   // the app closed the socket first
      if (ev.kind === 'response') { status = ev.status; reason = ev.statusText ?? REASONS[ev.status] ?? ''; rh = ev.headers ?? {}; }
      else if (ev.kind === 'data') chunks.push(ev.bytes);
      else if (ev.kind === 'finished') {
        const size = chunks.reduce((a, b) => a + b.length, 0), bodyOut = new Uint8Array(size); let o = 0; for (const b of chunks) { bodyOut.set(b, o); o += b.length; }
        const keep = Object.entries(rh).filter(([k]) => !/^(content-length|content-encoding|transfer-encoding|connection)$/i.test(k));
        const headText = `HTTP/1.1 ${status} ${reason}\r\n${keep.map(([k, v]) => `${k}: ${v}\r\n`).join('')}Content-Length: ${size}\r\nConnection: close\r\n\r\n`;
        append(s, concat(new TextEncoder().encode(headText), bodyOut)); s.eof = true; cr.done = true; wake();
      } else if (ev.kind === 'failed') { s.error = ERR.CONNRESET; s.eof = true; cr.done = true; wake(); }
    });
  };
  let carrierSeq = 0;
  const REASONS = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable' };
  const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
  const append = (s, bytes) => { s.rx = concat(s.rx, bytes); };
  // ---- data
  const streamReadable = s => s.rx.length > 0 || s.eof || s.error || s.shutRd || (s.peer && s.peer.closed) || (s.state === 'listening' && s.backlog.length > 0) || (s.type === SOCK.DGRAM && s.datagrams.length > 0);
  const sendBytes = (p, s, bytes, to, flags = 0) => {
    s.connecting = false;
    // a write on a connection that cannot send: EPIPE, and SIGPIPE unless SO_NOSIGPIPE or MSG_NOSIGNAL (libsystem/index.js ctx.sigpipe: as the disposition says)
    const epipe = () => { if (!s.opts.get(SO.NOSIGPIPE) && !(flags & MSG.NOSIGNAL)) ctx.sigpipe?.(p, 'a write on a socket whose connection is closed'); return setErrno(p, E.PIPE); };
    if (s.type === SOCK.DGRAM) {
      const dest = to ?? s.remote; if (!dest) return setErrno(p, ERR.DESTADDRREQ);
      if (bytes.length > 9216) return setErrno(p, ERR.MSGSIZE);   // net.inet.udp.maxdgram
      if (!s.local) autoBind(s);
      if (s.peer) { s.peer.datagrams.push({ from: s.local, bytes }); wake(); return bytes.length; }
      if (dest.family === AF.UNIX || loopback(dest)) { const l = listenerFor(dest, SOCK.DGRAM); if (l) { l.datagrams.push({ from: s.local, bytes }); wake(); } return bytes.length; }   // UDP to a port nobody holds: sent, and lost
      report({ url: `udp://${synthName(dest) ?? ipText(dest)}:${dest.port}`, error: `${ERR.NETUNREACH} ENETUNREACH`, note: 'UDP: a browser page cannot send datagrams' });
      return setErrno(p, ERR.NETUNREACH);
    }
    if (s.state !== 'connected') return setErrno(p, ERR.NOTCONN);
    if (s.shutWr) return epipe();
    if (s.error) { const e = s.error; s.error = 0; return setErrno(p, e); }
    if (s.carrier) { if (s.carrier.done && !s.carrier.started) return setErrno(p, ERR.CONNRESET); s.carrier.tx = concat(s.carrier.tx, bytes); carry(p, s); return bytes.length; }
    if (s.domain !== AF.UNIX && s.peer?.closed && !s.reset) { s.reset = true; return bytes.length; }   // TCP: the first write after the peer closed is accepted (the peer answers it with a reset); the next fails, as macOS measures
    if (!s.peer || s.peer.closed || s.peer.shutRd) return epipe();
    append(s.peer, bytes); wake(); return bytes.length;
  };
  // a blocking receive waits until `ready`, or for SO_RCVTIMEO (then EAGAIN, as Darwin's soreceive answers EWOULDBLOCK); a wait for a carried answer is the
  // embedder's (an event from outside the guest ends it), any other only another guest thread can end. Returns true (ready), BLOCKED, or the EAGAIN failure.
  const timedWait = (p, c, s, ready, external, what) => {
    const t = p.threads.current, ms = s.opts.get(SO.RCVTIMEO) ?? 0, deadline = ms > 0 ? (t.socketDeadline ??= p.now() + ms) : Infinity;
    const done = () => ready() || p.now() >= deadline;
    const got = external ? p.waitForEmbedder(c, done, { what, deadline }) : p.threads.wait(c, done, { what, deadline, wakeAt: () => deadline });
    if (got === BLOCKED) return BLOCKED; t.socketDeadline = undefined;
    return ready() ? true : setErrno(p, E.AGAIN);
  };
  const recvBytes = (p, c, s, fdObj, max, flags, fromAt, fromLen) => {
    const nonblock = fdObj.nonblock || (flags & MSG.DONTWAIT); s.connecting = false;
    if (s.type === SOCK.DGRAM) {
      if (!s.datagrams.length) { if (nonblock) return setErrno(p, E.AGAIN); const got = timedWait(p, c, s, () => s.datagrams.length > 0, false, () => `recvfrom on port ${s.local?.port}`); if (got !== true) return got; }
      const dg = flags & MSG.PEEK ? s.datagrams[0] : s.datagrams.shift(), k = Math.min(max, dg.bytes.length);
      if (fromAt) writeAddr(p, fromAt, fromLen, dg.from); return { bytes: dg.bytes.subarray(0, k), trunc: dg.bytes.length > k };
    }
    if (s.state !== 'connected') return setErrno(p, ERR.NOTCONN);
    const ready = () => s.rx.length > 0 || s.eof || s.error || s.shutRd || !s.peer && !s.carrier || (s.peer && s.peer.closed);
    if (!ready()) {
      if (nonblock) return setErrno(p, E.AGAIN);
      const got = timedWait(p, c, s, ready, !!s.carrier, s.carrier ? `the answer to an HTTP request sent on a socket (${s.carrier.host})` : () => 'a read of a socket with nothing to read');
      if (got !== true) return got;
    }
    if (!s.rx.length && s.error) { const e = s.error; s.error = 0; return setErrno(p, e); }
    const k = Math.min(max, s.rx.length), out = s.rx.subarray(0, k); if (!(flags & MSG.PEEK)) s.rx = s.rx.slice(k); return { bytes: out };
  };
  const doRecv = (p, c, fd, buf, len, flags, fromAt, fromLen) => {
    const d = fds.get(fd), s = d?.kind === 'socket' ? d.sock : null; if (!s) return setErrno(p, d ? ERR.NOTSOCK : E.BADF);
    const r = recvBytes(p, c, s, d, len, flags, fromAt, fromLen); if (r === BLOCKED || typeof r === 'number') return r;
    if (r.bytes.length) p.memory.copyIn(buf, r.bytes.slice()); return r.bytes.length;
  };
  lib.recv = (p, c) => doRecv(p, c, s32(c, 0), n(c, 1), n(c, 2), s32(c, 3), 0, 0);
  lib.recvfrom = (p, c) => doRecv(p, c, s32(c, 0), n(c, 1), n(c, 2), s32(c, 3), n(c, 4), n(c, 5));
  lib.send = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, fds.has(s32(c, 0)) ? ERR.NOTSOCK : E.BADF); const len = n(c, 2); return sendBytes(p, s, len ? p.memory.bytes(n(c, 1), len).slice() : new Uint8Array(0), null, s32(c, 3)); };
  lib.sendto = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, fds.has(s32(c, 0)) ? ERR.NOTSOCK : E.BADF); const len = n(c, 2), to = n(c, 4) ? readAddr(p, n(c, 4), u32(c, 5)) : null; return sendBytes(p, s, len ? p.memory.bytes(n(c, 1), len).slice() : new Uint8Array(0), to, s32(c, 3)); };
  // sendmsg / recvmsg: struct msghdr { name 0, namelen 8, iov 16, iovlen 24, control 32, controllen 40, flags 44 }, struct iovec { base 0, len 8 }
  const iovecs = (p, at, count) => { const out = []; for (let i = 0; i < count; i++) out.push({ base: p.memory.readPtr(at + 16 * i), len: Number(p.memory.readPtr(at + 16 * i + 8)) }); return out; };
  const gather = (p, list) => { const total = list.reduce((a, v) => a + v.len, 0), out = new Uint8Array(total); let o = 0; for (const v of list) { if (v.len) out.set(p.memory.bytes(v.base, v.len), o); o += v.len; } return out; };
  const scatter = (p, list, bytes) => { let o = 0; for (const v of list) { if (o >= bytes.length) break; const k = Math.min(v.len, bytes.length - o); if (k) p.memory.copyIn(v.base, bytes.slice(o, o + k)); o += k; } };
  const ancillary = what => { throw new APKError(`${what} with control messages (ancillary data: SCM_RIGHTS, SCM_CREDS, IP_RECVxxx) is not implemented by the lab's sockets`, { kind: 'libsystem-socket' }); };
  lib.sendmsg = (p, c) => {
    const fd = s32(c, 0), s = sockOf(fd); if (!s) return setErrno(p, fds.has(fd) ? ERR.NOTSOCK : E.BADF); const m = n(c, 1), mem = p.memory;
    const iovlen = mem.int32(m + 24); if (iovlen < 0 || iovlen > 1024) return setErrno(p, E.INVAL); if (mem.readU32(m + 40)) ancillary('sendmsg');
    const name = mem.readPtr(m), to = name ? readAddr(p, name, mem.readU32(m + 8)) : null;
    return sendBytes(p, s, gather(p, iovecs(p, mem.readPtr(m + 16), iovlen)), to, s32(c, 2));
  };
  lib.recvmsg = (p, c) => {
    const fd = s32(c, 0), d = fds.get(fd), s = d?.kind === 'socket' ? d.sock : null; if (!s) return setErrno(p, d ? ERR.NOTSOCK : E.BADF); const m = n(c, 1), mem = p.memory;
    const iovlen = mem.int32(m + 24); if (iovlen < 0 || iovlen > 1024) return setErrno(p, E.INVAL); const list = iovecs(p, mem.readPtr(m + 16), iovlen), total = list.reduce((a, v) => a + v.len, 0);
    const name = mem.readPtr(m), dgram = s.type === SOCK.DGRAM;
    const r = recvBytes(p, c, s, d, total, s32(c, 2), dgram && name ? name : 0, dgram && name ? m + 8 : 0); if (r === BLOCKED || typeof r === 'number') return r;
    scatter(p, list, r.bytes.slice()); if (name && !dgram) mem.writeU32(m + 8, 0);   // a connected stream gives no address
    mem.writeU32(m + 40, 0); mem.setInt32(m + 44, r.trunc ? MSG.TRUNC : 0); return r.bytes.length;
  };
  const readv = lib.readv, writev = lib.writev;
  lib.readv = (p, c) => { const fd = s32(c, 0), d = fds.get(fd); const count = s32(c, 2); if (count < 0 || count > 1024) return setErrno(p, E.INVAL); const list = iovecs(p, n(c, 1), count);
    if (d?.kind !== 'socket') {   // a file or a pipe: read() into each buffer in turn, ending at a short read; anything but a regular file ends after its first read, so a read that would wait comes first and nothing is read twice
      if (readv) return readv(p, c); let total = 0;
      for (const v of list) { if (!v.len) continue; const r = lib.read(p, { x: [c.x[0], BigInt(v.base), BigInt(v.len)] }); if (r === BLOCKED) return BLOCKED; const k = Number(BigInt.asIntN(64, BigInt(r))); if (k < 0) return total || r; total += k; if (k < v.len || d?.kind !== 'file') break; }
      return total; }
    const r = recvBytes(p, c, d.sock, d, list.reduce((a, v) => a + v.len, 0), 0, 0, 0); if (r === BLOCKED || typeof r === 'number') return r; scatter(p, list, r.bytes.slice()); return r.bytes.length; };
  lib.writev = (p, c) => { const fd = s32(c, 0), d = fds.get(fd); if (d?.kind !== 'socket') return writev(p, c);
    const count = s32(c, 2); if (count < 0 || count > 1024) return setErrno(p, E.INVAL); return sendBytes(p, d.sock, gather(p, iovecs(p, n(c, 1), count))); };
  // read / write / close on a socket descriptor: recv / send / the last close
  const read = lib.read, write = lib.write, close = lib.close;
  lib.read = (p, c) => { const d = fds.get(s32(c, 0)); if (d?.kind !== 'socket') return read(p, c); return doRecv(p, c, s32(c, 0), n(c, 1), n(c, 2), 0, 0, 0); };
  lib.write = (p, c) => { const d = fds.get(s32(c, 0)); if (d?.kind !== 'socket') return write(p, c); const len = n(c, 2); return sendBytes(p, d.sock, len ? p.memory.bytes(n(c, 1), len).slice() : new Uint8Array(0)); };
  lib.close = (p, c) => {
    const fd = s32(c, 0), d = fds.get(fd); if (d?.kind !== 'socket') return close(p, c);
    fds.delete(fd); const s = d.sock;
    if (![...fds.values()].some(x => x.kind === 'socket' && x.sock === s)) { s.closed = true;
      if (s.carrier?.started && !s.carrier.done) { s.carrier.cancelled = s.carrier.done = true; net()?.transport?.cancel?.(s.carrier.id); }   // a request still in flight is cancelled, as closing the connection abandons it
      for (const [k, v] of bound) if (v === s) bound.delete(k); if (s.peer) s.peer.eof = true; wake(); }   // the peer reads what is left, then end of file
    return 0;
  };
  lib.shutdown = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); if (s.state !== 'connected') return setErrno(p, ERR.NOTCONN); const how = s32(c, 1);
    if (how === 0 || how === 2) s.shutRd = true; if (how === 1 || how === 2) { s.shutWr = true; if (s.peer) s.peer.eof = true; } if (how < 0 || how > 2) return setErrno(p, E.INVAL); wake(); return 0; };
  // ---- names and options
  lib.getsockname = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); writeAddr(p, n(c, 1), n(c, 2), s.local ?? (s.domain === AF.UNIX ? { family: AF.UNIX, path: '' } : { family: s.domain, port: 0, ip: s.domain === AF.INET ? [0, 0, 0, 0] : new Array(16).fill(0) })); return 0; };
  lib.getpeername = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); if (!s.remote || s.connecting || (s.type === SOCK.STREAM && s.state !== 'connected')) return setErrno(p, ERR.NOTCONN); writeAddr(p, n(c, 1), n(c, 2), s.remote); return 0; };
  lib.setsockopt = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); const level = s32(c, 1), name = s32(c, 2), at = n(c, 3), len = u32(c, 4);
    if (level === SOL_SOCKET && (name === SO.RCVTIMEO || name === SO.SNDTIMEO)) {   // struct timeval { tv_sec (64), tv_usec (32) }: kept in ms; 0 is no timeout
      if (len < 16) return setErrno(p, E.INVAL); const sec = Number(BigInt.asIntN(64, p.memory.read64(at))), usec = p.memory.int32(at + 8);
      if (sec < 0 || usec < 0 || usec >= 1e6) return setErrno(p, 33); s.opts.set(name, sec * 1000 + usec / 1000); return 0; }   // EDOM, as Darwin's sooptcopyin_timeval
    s.opts.set(level === SOL_SOCKET ? name : `${level}:${name}`, len >= 4 ? p.memory.int32(at) : 0); return 0; };
  lib.getsockopt = (p, c) => { const s = sockOf(s32(c, 0)); if (!s) return setErrno(p, E.BADF); const level = s32(c, 1), name = s32(c, 2), at = n(c, 3), lenAt = n(c, 4);
    if (level === SOL_SOCKET && (name === SO.RCVTIMEO || name === SO.SNDTIMEO)) { const ms = s.opts.get(name) ?? 0, sec = Math.floor(ms / 1000); p.memory.fill(at, 0, 16); p.memory.write64(at, BigInt(sec)); p.memory.setInt32(at + 8, Math.round((ms - sec * 1000) * 1000)); p.memory.writeU32(lenAt, 16); return 0; }
    let v; if (level === SOL_SOCKET && name === SO.ERROR) { v = s.error; s.error = 0; s.connecting = false; } else if (level === SOL_SOCKET && name === SO.TYPE) v = s.type; else if (level === SOL_SOCKET && name === SO.NREAD) v = s.rx.length;
    else if (level === SOL_SOCKET && (name === SO.SNDBUF || name === SO.RCVBUF)) v = s.opts.get(name) ?? (s.type === SOCK.DGRAM ? 9216 : 131072); else v = s.opts.get(level === SOL_SOCKET ? name : `${level}:${name}`) ?? 0;
    p.memory.setInt32(at, v); p.memory.writeU32(lenAt, 4); return 0; };
  // ---- readiness for poll / select (libsystem/pipes.js asks)
  ctx.socketReady = { readable: s => streamReadable(s), writable: s => s.type === SOCK.DGRAM || ((s.connecting = false), s.state === 'connected' && !s.shutWr && !(s.peer && s.peer.closed)), hangup: s => s.state === 'connected' && (s.eof && !s.rx.length),
    selectWritable: s => s.type === SOCK.DGRAM || s.state === 'connected',   // select: a connected socket is writable even when it cannot send (the write then fails with EPIPE); poll gives POLLHUP and no POLLOUT then, as macOS
    external: s => !!s.carrier && !s.carrier.done };   // poll / select on it wait for the embedder (the transport's answer), not for another guest thread
  // ---- addresses as text
  const v6Text = b => { const g = []; for (let i = 0; i < 16; i += 2) g.push((b[i] << 8) | b[i + 1]);
    if (g.slice(0, 5).every(x => !x) && g[5] === 0xffff) return `::ffff:${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
    if (g.slice(0, 6).every(x => !x) && (g[6] || g[7] > 1)) return `::${b[12]}.${b[13]}.${b[14]}.${b[15]}`;   // an IPv4-compatible address (BSD inet_ntop6)
    let best = -1, bestLen = 0; for (let i = 0; i < 8;) { if (g[i]) { i++; continue; } let j = i; while (j < 8 && !g[j]) j++; if (j - i > bestLen && j - i > 1) { best = i; bestLen = j - i; } i = j; }
    const hex = g.map(x => x.toString(16)); if (best < 0) return hex.join(':'); return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`; };
  const parse4 = t => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(t); if (!m) return null; const b = m.slice(1).map(Number); return b.every(x => x < 256) ? b : null; };   // leading zeros are decimal (Apple's inet_pton takes 01.2.3.4)
  const parse6 = t => { if (!/^[0-9a-fA-F:.]+$/.test(t) || (t.match(/::/g) ?? []).length > 1) return null; let tail4 = null; if (t.includes('.')) { const i = t.lastIndexOf(':'); tail4 = parse4(t.slice(i + 1)); if (!tail4) return null; t = t.slice(0, i) + ':0:0'; }
    const [h, l] = t.includes('::') ? t.split('::') : [t, null], hs = h ? h.split(':') : [], ls = l === null ? [] : l ? l.split(':') : [];
    if (l === null && hs.length !== 8) return null; if (hs.length + ls.length > (l === null ? 8 : 7)) return null;
    const groups = [...hs, ...new Array(8 - hs.length - ls.length).fill('0'), ...ls]; if (groups.some(x => !/^[0-9a-fA-F]{1,4}$/.test(x))) return null;
    const b = []; for (const x of groups) { const v = parseInt(x, 16); b.push(v >> 8, v & 0xff); } if (tail4) b.splice(12, 4, ...tail4); return b; };
  lib.inet_pton = (p, c) => { const af = s32(c, 0), t = p.readString(n(c, 1)), dst = n(c, 2); if (af === AF.INET) { const b = parse4(t); if (!b) return 0; p.memory.copyIn(dst, Uint8Array.from(b)); return 1; }
    if (af === AF.INET6) { const b = parse6(t); if (!b) return 0; p.memory.copyIn(dst, Uint8Array.from(b)); return 1; } setErrno(p, ERR.AFNOSUPPORT); return BigInt.asUintN(64, -1n); };
  lib.inet_ntop = (p, c) => { const af = s32(c, 0), src = n(c, 1), dst = n(c, 2), size = u32(c, 3);
    const t = af === AF.INET ? [...p.memory.bytes(src, 4)].join('.') : af === AF.INET6 ? v6Text([...p.memory.bytes(src, 16)]) : null; if (t === null) { setErrno(p, ERR.AFNOSUPPORT); return 0; }
    const b = enc.encode(t); if (b.length + 1 > size) { setErrno(p, 28); return 0; } p.memory.copyIn(dst, b); p.memory.setByte(dst + b.length, 0); return dst; };   // ENOSPC
  // inet_aton as BIND's (libc/inet/inet_addr.c): a, a.b, a.b.c or a.b.c.d, each part decimal, octal (0...) or hex (0x...), trailing white space allowed
  const aton = t => {
    let i = 0; const parts = [], ch = () => t[i] ?? '\0', isDigit = x => x >= '0' && x <= '9', isHex = x => /^[0-9a-fA-F]$/.test(x); let val = 0n, digit = false;
    for (;;) {
      if (!isDigit(ch())) return null;
      val = 0n; let base = 10n; digit = false;
      if (ch() === '0') { i++; if (ch() === 'x' || ch() === 'X') { base = 16n; i++; } else { base = 8n; digit = true; } }
      for (;;) {
        const x = ch();
        if (isDigit(x)) { if (base === 8n && (x === '8' || x === '9')) return null; val = BigInt.asUintN(64, val * base + BigInt(x.charCodeAt(0) - 48)); i++; digit = true; }
        else if (base === 16n && isHex(x)) { val = BigInt.asUintN(64, (val << 4n) | BigInt(parseInt(x, 16))); i++; digit = true; }
        else break;
      }
      if (ch() === '.') { if (parts.length >= 3 || val > 0xffn) return null; parts.push(val); i++; } else break;
    }
    if (ch() !== '\0' && !/^[ \t\n\v\f\r]$/.test(ch())) return null;
    if (!digit) return null;
    const lim = [0xffffffffffffffffn, 0xffffffn, 0xffffn, 0xffn][parts.length]; if (val > lim) return null;
    parts.forEach((v, k) => { val |= v << BigInt(24 - 8 * k); });
    const v = Number(val & 0xffffffffn); return [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  };
  lib.inet_aton = (p, c) => { const b = aton(p.readString(n(c, 0))); if (!b) return 0; if (n(c, 1)) p.memory.copyIn(n(c, 1), Uint8Array.from(b)); return 1; };
  lib.inet_addr = (p, c) => { const b = aton(p.readString(n(c, 0))); return b ? (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0 : 0xffffffff; };   // INADDR_NONE
  lib.inet_ntoa = (p, c) => { const v = u32(c, 0), t = `${v & 0xff}.${(v >>> 8) & 0xff}.${(v >>> 16) & 0xff}.${v >>> 24}`; ctx.ntoaBuf ??= p.malloc(18); p.memory.copyIn(ctx.ntoaBuf, enc.encode(t + '\0')); return ctx.ntoaBuf; };
  // ---- getaddrinfo: numeric hosts, localhost, and names given lab addresses while online
  const synth = new Map(), synthBack = new Map();
  const synthFor = name => { let a = synth.get(name); if (!a) { const k = synth.size + 1; a = [SYNTH_NET[0], SYNTH_NET[1] + (k >> 16), (k >> 8) & 0xff, k & 0xff]; synth.set(name, a); synthBack.set(a.join('.'), name); report({ url: `dns://${name}`, note: `getaddrinfo: the lab's address ${a.join('.')} for ${name} (a browser page cannot resolve names; a connection to it goes to the name)` }); } return a; };
  const synthName = a => a.family === AF.INET ? synthBack.get(a.ip.join('.')) ?? null : null;
  const own = () => deviceAddresses();
  const ownAddress = a => own().some(i => i.family === a.family && i.ip.every((b, k) => b === a.ip[k]));
  const SERVICES = { http: 80, https: 443, ftp: 21, ssh: 22, domain: 53, ntp: 123, imap: 143, smtp: 25 };
  const AI = { PASSIVE: 0x1, CANONNAME: 0x2, NUMERICHOST: 0x4, NUMERICSERV: 0x1000, V4MAPPED: 0x800, ALL: 0x100, ADDRCONFIG: 0x400 };
  const infos = new Map();   // the result list's first node -> every allocation of it, for freeaddrinfo
  lib.getaddrinfo = (p, c) => {
    const node = n(c, 0) ? p.readString(n(c, 0)) : null, service = n(c, 1) ? p.readString(n(c, 1)) : null, hintsAt = n(c, 2), resAt = n(c, 3), m = p.memory;
    const hints = hintsAt ? { flags: m.int32(hintsAt), family: m.int32(hintsAt + 4), socktype: m.int32(hintsAt + 8), protocol: m.int32(hintsAt + 12) } : { flags: 0, family: 0, socktype: 0, protocol: 0 };
    if (node === null && service === null) return EAI.NONAME;
    if (hints.family && hints.family !== AF.INET && hints.family !== AF.INET6) return EAI.FAMILY;
    if (hints.socktype && hints.socktype !== SOCK.STREAM && hints.socktype !== SOCK.DGRAM && hints.socktype !== 3) return EAI.SOCKTYPE;
    let port = 0;
    if (service !== null) { if (/^\d+$/.test(service)) port = Number(service); else if (hints.flags & AI.NUMERICSERV) return EAI.NONAME; else if (SERVICES[service] !== undefined) port = SERVICES[service]; else return EAI.NONAME; if (port > 65535) return EAI.SERVICE; }   // an unknown service name is EAI_NONAME, as Apple's
    let addrs = [];   // [{ family, ip }]
    if (node === null) { const passive = hints.flags & AI.PASSIVE; if (hints.family !== AF.INET) addrs.push({ family: AF.INET6, ip: passive ? new Array(16).fill(0) : [...new Array(15).fill(0), 1] }); if (hints.family !== AF.INET6) addrs.push({ family: AF.INET, ip: passive ? [0, 0, 0, 0] : [127, 0, 0, 1] }); }
    else if (parse4(node)) addrs.push({ family: AF.INET, ip: parse4(node) });
    else if (parse6(node)) addrs.push({ family: AF.INET6, ip: parse6(node) });
    else if (hints.flags & AI.NUMERICHOST) return EAI.NONAME;
    else if (node.toLowerCase() === 'localhost') { addrs.push({ family: AF.INET6, ip: [...new Array(15).fill(0), 1] }, { family: AF.INET, ip: [127, 0, 0, 1] }); }
    else { if (!online()) { report({ url: `dns://${node}`, error: 'EAI_NONAME', note: !net()?.transport ? 'no network transport is attached to the run' : 'the device is offline (Controls › Network)' }); return EAI.NONAME; } addrs.push({ family: AF.INET, ip: synthFor(node.toLowerCase()) }); }
    if (hints.family) addrs = addrs.filter(a => a.family === hints.family);
    if (!addrs.length) return EAI.NONAME;   // (no AF_INET6 answer for a name the lab gave an IPv4 address)
    const types = hints.socktype ? [hints.socktype] : [SOCK.DGRAM, SOCK.STREAM];
    const nodes = [], allocs = [];
    for (const a of addrs) for (const t of types) {
      const ai = p.malloc(48), sa = p.malloc(a.family === AF.INET ? 16 : 28); m.fill(ai, 0, 48); allocs.push(ai, sa);
      m.copyIn(sa, addrBytes({ ...a, port }));
      m.setInt32(ai, hints.flags & (AI.PASSIVE | AI.CANONNAME | AI.NUMERICHOST | AI.NUMERICSERV)); m.setInt32(ai + 4, a.family); m.setInt32(ai + 8, t); m.setInt32(ai + 12, t === SOCK.STREAM ? 6 : t === SOCK.DGRAM ? 17 : 0); m.writeU32(ai + 16, a.family === AF.INET ? 16 : 28); m.writePtr(ai + 32, sa);
      nodes.push(ai);
    }
    if ((hints.flags & AI.CANONNAME) && node !== null) { const cn = p.allocString(node); allocs.push(cn); m.writePtr(nodes[0] + 24, cn); }
    nodes.forEach((ai, i) => m.writePtr(ai + 40, nodes[i + 1] ?? 0)); infos.set(nodes[0], allocs);
    m.writePtr(resAt, nodes[0]); return 0;
  };
  lib.freeaddrinfo = (p, c) => { const at = n(c, 0), allocs = infos.get(at); if (!allocs) return; for (const a of allocs) p.free(a); infos.delete(at); };
  const GAI = { 1: 'Address family for hostname not supported', 2: 'Temporary failure in name resolution', 3: 'Invalid value for ai_flags', 4: 'Non-recoverable failure in name resolution', 5: 'ai_family not supported', 6: 'Memory allocation failure', 7: 'No address associated with hostname', 8: 'nodename nor servname provided, or not known', 9: 'servname not supported for ai_socktype', 10: 'ai_socktype not supported', 11: 'System error returned in errno', 12: 'Invalid value for hints', 13: 'Resolved protocol is unknown', 14: 'Argument buffer overflow' };
  const gaiText = new Map();
  lib.gai_strerror = (p, c) => { const e = s32(c, 0), t = GAI[e] ?? 'Unknown error'; if (!gaiText.has(t)) gaiText.set(t, p.allocString(t)); return gaiText.get(t); };
  // getnameinfo: numeric only (NI_NUMERICHOST); a name for an address is the lab's own mapping or the text of the address
  lib.getnameinfo = (p, c) => { const a = readAddr(p, n(c, 0), u32(c, 1)); if (!a || (a.family !== AF.INET && a.family !== AF.INET6)) return EAI.FAMILY;
    const hostAt = n(c, 2), hostLen = u32(c, 3), servAt = n(c, 4), servLen = u32(c, 5), flags = s32(c, 6), name = flags & 0x2 ? ipText(a) : synthName(a) ?? (loopback(a) && !(flags & 0x2) ? 'localhost' : ipText(a));
    const put = (at, len, t) => { if (!at || !len) return true; const b = enc.encode(t); if (b.length + 1 > len) return false; p.memory.copyIn(at, b); p.memory.setByte(at + b.length, 0); return true; };
    if (!put(hostAt, hostLen, name) || !put(servAt, servLen, String(a.port))) return 14; return 0; };
  // ---- interfaces: getifaddrs (struct ifaddrs { next 0, name 8, flags 16, addr 24, netmask 32, dstaddr 40, data 48 })
  const deviceAddresses = () => {
    const out = [{ name: 'lo0', family: AF.INET, ip: [127, 0, 0, 1], mask: [255, 0, 0, 0], flags: 0x8049 }, { name: 'lo0', family: AF.INET6, ip: [...new Array(15).fill(0), 1], mask: new Array(16).fill(255), flags: 0x8049 }];
    const st = settings(), d = ctx.device ?? {};
    if (online()) { const cell = st.connectivity === 'metered', name = cell ? (d.network?.cellularInterface ?? 'pdp_ip0') : (d.network?.wifiInterface ?? 'en0'), ip = (cell ? d.cellularAddress : d.wifiAddress) ?? (cell ? '192.0.2.3' : '192.0.2.2');
      out.push({ name, family: AF.INET, ip: parse4(ip), mask: [255, 255, 255, 0], flags: cell ? 0x8851 : 0x8863 }); }
    return out;
  };
  const ifaddrAllocs = new Map();
  lib.getifaddrs = (p, c) => {
    const list = deviceAddresses(), m = p.memory, nodes = [], allocs = [];
    for (const i of list) { const e = p.malloc(56), nm = p.allocString(i.name), sa = p.malloc(28), mk = p.malloc(28); m.fill(e, 0, 56); allocs.push(e, nm, sa, mk);
      m.copyIn(sa, addrBytes({ family: i.family, port: 0, ip: i.ip })); m.copyIn(mk, addrBytes({ family: i.family, port: 0, ip: i.mask }));
      m.writePtr(e + 8, nm); m.writeU32(e + 16, i.flags); m.writePtr(e + 24, sa); m.writePtr(e + 32, mk); nodes.push(e); }
    nodes.forEach((e, k) => m.writePtr(e, nodes[k + 1] ?? 0)); ifaddrAllocs.set(nodes[0], allocs); m.writePtr(n(c, 0), nodes[0] ?? 0); return 0;
  };
  lib.freeifaddrs = (p, c) => { const allocs = ifaddrAllocs.get(n(c, 0)); if (!allocs) return; for (const a of allocs) p.free(a); ifaddrAllocs.delete(n(c, 0)); };
  lib.if_nametoindex = (p, c) => { const name = p.readString(n(c, 0)); return name === 'lo0' ? 1 : deviceAddresses().some(i => i.name === name) ? 2 : 0; };
  lib.if_indextoname = (p, c) => { const k = u32(c, 0), at = n(c, 1), name = k === 1 ? 'lo0' : k === 2 ? deviceAddresses().find(i => i.name !== 'lo0')?.name : null;
    if (!name) { setErrno(p, 6); return 0; } p.memory.copyIn(at, enc.encode(name + '\0')); return at; };   // ENXIO
  // ---- the older resolver calls: the same answers as getaddrinfo, in one static struct hostent { name 0, aliases 8, addrtype 16, length 20, addr_list 24 }
  data.h_errno = p => { const a = p.malloc(4); p.memory.writeU32(a, 0); ctx.hErrnoAt = a; return a; };
  const H = { HOST_NOT_FOUND: 1, NO_DATA: 4 };
  const setH = (p, v) => { if (ctx.hErrnoAt) p.memory.writeU32(ctx.hErrnoAt, v); return 0; };
  let hostent = 0;
  const hostentFor = (p, name, family, addrs) => {
    const m = p.memory, len = family === AF.INET ? 4 : 16;
    hostent ||= p.malloc(32 + 16 + 16 + 256 + 16 * 4); const aliases = hostent + 32, list = hostent + 48, nameAt = hostent + 64, addrAt = hostent + 320;
    m.fill(hostent, 0, 320 + 64); const nb = enc.encode(name).subarray(0, 255); m.copyIn(nameAt, nb);
    addrs.slice(0, 3).forEach((ip, i) => { m.copyIn(addrAt + 16 * i, Uint8Array.from(ip)); m.writePtr(list + 8 * i, addrAt + 16 * i); });
    m.writePtr(hostent, nameAt); m.writePtr(hostent + 8, aliases); m.setInt32(hostent + 16, family); m.setInt32(hostent + 20, len); m.writePtr(hostent + 24, list);
    return hostent;
  };
  const byName = (p, name, family) => {
    const v4 = parse4(name), v6 = parse6(name);
    if (family === AF.INET && v4) return hostentFor(p, name, family, [v4]);
    if (family === AF.INET6 && v6) return hostentFor(p, name, family, [v6]);
    if (v4 || v6) { setH(p, H.HOST_NOT_FOUND); return 0; }
    if (name.toLowerCase() === 'localhost') return hostentFor(p, name, family, [family === AF.INET ? [127, 0, 0, 1] : [...new Array(15).fill(0), 1]]);
    if (!online()) { report({ url: `dns://${name}`, error: 'HOST_NOT_FOUND', note: !net()?.transport ? 'no network transport is attached to the run' : 'the device is offline (Controls › Network)' }); setH(p, H.HOST_NOT_FOUND); return 0; }
    const ip = synthFor(name.toLowerCase()); if (family !== AF.INET) { setH(p, H.NO_DATA); return 0; }   // (no AF_INET6 answer for a name the lab gave an IPv4 address)
    return hostentFor(p, name, family, [ip]);
  };
  lib.gethostbyname = (p, c) => byName(p, p.readString(n(c, 0)), AF.INET);
  lib.gethostbyname2 = (p, c) => { const af = s32(c, 1); if (af !== AF.INET && af !== AF.INET6) { setErrno(p, ERR.AFNOSUPPORT); setH(p, 3); return 0; } return byName(p, p.readString(n(c, 0)), af); };   // NO_RECOVERY
  ctx.socketAddresses = { deviceAddresses, online };   // SystemConfiguration and Network (libsystem/reachability.js) read the same state
}
