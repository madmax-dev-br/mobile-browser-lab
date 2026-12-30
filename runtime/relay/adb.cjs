'use strict';
// The lab's virtual device as an Android device for adb and Android Studio (bridge protocol 1, since 0.8.0).
//
// While a lab page is connected to the channel below, the relay is an Android device on this computer: it listens on an emulator port (127.0.0.1:5555, or the next free odd port up
// to 5585) and speaks the ADB transport protocol there, as an emulator's adbd does. The adb server finds it by itself: it scans those ports when it starts, and the relay tells a
// running server (host:emulator:<port> on 127.0.0.1:5037), as an emulator does. So `adb devices` lists `emulator-5554  device` (model APK-LAB), Android Studio shows it, and every
// adb command (shell, exec-out, install, push, pull, logcat, emu ...) goes to the lab page, which runs it on its virtual device. The console port (the adb port - 1) answers
// `adb emu` / Android Studio's console commands (avd name ...). When the last lab page leaves, the device stays for a short grace (a reload) and then goes away.
//
// What the relay does itself: the ADB transport (CNXN, OPEN, WRTE, OKAY, CLSE, one write in flight per stream), the shell protocol v2 framing (stdout, stderr, exit code, stdin,
// window size), and the file sync protocol (STAT, LIST, SEND, RECV, QUIT), which it turns into file operations of the lab. The lab never sees ADB bytes.
//
// The channel: a WebSocket from the lab page to ws://127.0.0.1:<relay port>/adb (the relay's Origin rule). Text messages are JSON; binary messages are [kind u8][id u32 BE][bytes]:
//   kind 1 relay -> lab: a stream's stdin, or the bytes of a file being written      kind 2 lab -> relay: a stream's stdout, or the bytes of a file being read
//   kind 3 lab -> relay: a stream's stderr
//   lab -> relay  {"t":"hello","v":1,"props":{"ro.build.version.sdk":"34",...}}       first message; props go into the device banner (ro.product.* are the relay's name)
//   relay -> lab  {"t":"ready","v":1,"serial":"emulator-5554","adbPort":5555,"consolePort":5554,"name":"APK-LAB","props":{...}}   the device is listed by adb now
//   relay -> lab  {"t":"replaced"}                                                     another lab page took the device over; this channel is closed next
//   relay -> lab  {"t":"open","id","kind":"shell"|"exec"|"service","command","pty","term","service"}   a stream (adb shell / exec-out / any other service string)
//   lab -> relay  {"t":"ok","id"} | {"t":"refuse","id","message"}                      the stream is accepted (then output) or refused (adb sees it closed)
//   lab -> relay  kind 2 / kind 3 frames, then {"t":"exit","id","code"}                the command's output and its exit status (the stream closes after the output left)
//   relay -> lab  kind 1 frames, {"t":"eof","id"}, {"t":"window","id","rows","cols"}, {"t":"close","id"}   stdin, stdin closed, terminal size, adb closed the stream
//   relay -> lab  {"t":"file","id","op":"stat"|"list"|"read","path"}                    a sync request (adb push / pull / install)
//   relay -> lab  {"t":"file","id","op":"write","path","mode","mtime","size"} + `size` bytes in kind 1 frames
//   lab -> relay  {"t":"file","id","ok":true,"mode","size","mtime"} (stat) | {"ok":true,"entries":[{name,mode,size,mtime}]} (list) | {"ok":true,"size"} + `size` bytes in kind 2
//                 frames (read) | {"ok":true} (write) | {"t":"file","id","ok":false,"message"}   mode is the st_mode number (0o100644 a file, 0o40755 a folder), mtime in seconds
//   relay -> lab  {"t":"console","id","command"}  ->  lab {"t":"console","id","ok":true|false,"text"}   an emulator console command (adb emu geo fix ..., rotate ...)
// Safety: the ADB and console ports listen on 127.0.0.1 only, and only while an allowed lab page holds the channel. adb has no authentication on an emulator port, as on an
// emulator: a program on this computer can use the device, as it can use an emulator. Nothing is stored.
const net = require('node:net');
const { createHash } = require('node:crypto');

const ADB_BRIDGE_VERSION = 1;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const A_CNXN = 0x4e584e43, A_AUTH = 0x48545541, A_OPEN = 0x4e45504f, A_OKAY = 0x59414b4f, A_CLSE = 0x45534c43, A_WRTE = 0x45545257;
const A_VERSION = 0x01000001, MAX_PAYLOAD = 1024 * 1024;
const DEVICE_FEATURES = ['shell_v2'];
const FIRST_PORT = 5555, LAST_PORT = 5585, ADB_SERVER_PORT = 5037;
const KIND_IN = 1, KIND_OUT = 2, KIND_ERR = 3;
const OPEN_MS = 30000, FILE_MS = 300000, CONSOLE_MS = 10000, GRACE_MS = 8000, NOTIFY_MS = 10000;
const MAX_FILE = 1024 * 1024 * 1024, SYNC_DATA = 64 * 1024;
const DEFAULT_NAME = 'APK-LAB';

// ---- WebSocket frames (the same as relay.cjs and webview.cjs, kept here so the file stands alone) ----
function wsFrame(opcode, payload) {
  const n = payload.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10, out = Buffer.alloc(head + n);
  out[0] = 0x80 | opcode; if (n < 126) out[1] = n; else if (n < 65536) { out[1] = 126; out.writeUInt16BE(n, 2); } else { out[1] = 127; out.writeUInt32BE(Math.floor(n / 0x100000000), 2); out.writeUInt32BE(n >>> 0, 6); }
  payload.copy(out, head); return out;
}
function wsDecoder() {
  let buffer = Buffer.alloc(0), parts = null, partsOpcode = 0;
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]); const out = [];
    for (;;) {
      if (buffer.length < 2) break;
      const fin = (buffer[0] & 0x80) !== 0, opcode = buffer[0] & 0x0f, masked = (buffer[1] & 0x80) !== 0; let length = buffer[1] & 0x7f, at = 2;
      if (length === 126) { if (buffer.length < 4) break; length = buffer.readUInt16BE(2); at = 4; } else if (length === 127) { if (buffer.length < 10) break; length = buffer.readUInt32BE(2) * 0x100000000 + buffer.readUInt32BE(6); at = 10; }
      const mask = at; if (masked) at += 4; if (buffer.length < at + length) break;
      const payload = Buffer.from(buffer.subarray(at, at + length)); if (masked) for (let i = 0; i < length; i++) payload[i] ^= buffer[mask + (i & 3)];
      buffer = buffer.subarray(at + length);
      if (opcode >= 0x8) { out.push({ opcode, payload }); continue; }
      if (opcode === 0) parts?.push(payload); else { parts = [payload]; partsOpcode = opcode; }
      if (fin && parts) { out.push({ opcode: partsOpcode, payload: Buffer.concat(parts) }); parts = null; }
    }
    return out;
  };
}
const binaryFrame = (kind, id, bytes) => { const payload = Buffer.allocUnsafe(5 + bytes.length); payload[0] = kind; payload.writeUInt32BE(id >>> 0, 1); bytes.copy(payload, 5); return wsFrame(0x2, payload); };

// ---- the ADB transport ----
/** One ADB message: the 24-byte header (little-endian) and its payload. The checksum is the byte sum (hosts of protocol 0x01000001 and later do not check it). */
function adbPacket(command, arg0, arg1, data = Buffer.alloc(0)) {
  const out = Buffer.allocUnsafe(24 + data.length); let sum = 0; for (const byte of data) sum = (sum + byte) >>> 0;
  out.writeUInt32LE(command, 0); out.writeUInt32LE(arg0 >>> 0, 4); out.writeUInt32LE(arg1 >>> 0, 8); out.writeUInt32LE(data.length, 12); out.writeUInt32LE(sum, 16); out.writeUInt32LE((command ^ 0xffffffff) >>> 0, 20);
  data.copy(out, 24); return out;
}
/** The ADB messages of a byte stream: push(chunk) -> [{ command, arg0, arg1, data }]; throws on a header that is not ADB. */
function adbDecoder() {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk; const out = [];
    while (buffer.length >= 24) {
      const command = buffer.readUInt32LE(0), length = buffer.readUInt32LE(12);
      if (((command ^ 0xffffffff) >>> 0) !== buffer.readUInt32LE(20)) throw new Error('not an ADB message');
      if (length > MAX_PAYLOAD) throw new Error(`ADB message of ${length} bytes`);
      if (buffer.length < 24 + length) break;
      out.push({ command, arg0: buffer.readUInt32LE(4), arg1: buffer.readUInt32LE(8), data: Buffer.from(buffer.subarray(24, 24 + length)) });
      buffer = buffer.subarray(24 + length);
    }
    return out;
  };
}
/** What a service string asks for: shell (v1 or v2, pty or raw), exec, sync, or another service the lab decides (jdwp, reboot, tcp:..., framebuffer ...). */
function parseService(service) {
  if (service === 'sync:') return { kind: 'sync' };
  const shell = /^shell(,[^:]*)?:([\s\S]*)$/.exec(service);
  if (shell) {
    const options = (shell[1] ?? '').split(',').filter(Boolean), command = shell[2];
    return { kind: 'shell', command, v2: options.includes('v2'), pty: options.includes('pty') || (!options.includes('raw') && command === ''), term: options.find(option => option.startsWith('TERM='))?.slice(5) ?? null };
  }
  if (service.startsWith('exec:')) return { kind: 'exec', command: service.slice(5) };
  return { kind: 'service', service };
}
/** A property value as the banner can carry it (no ; = or :, one line): the adb server splits the banner at ':' (parse_banner), so a ':' in a value (ro.build.fingerprint) would hide
 *  the rest of the banner, features=shell_v2 included, and adb would fall back to the shell without exit codes. */
const bannerValue = value => String(value ?? '').replace(/[;=:\r\n\0]/g, ' ').trim().slice(0, 200);
const propKey = key => /^[A-Za-z0-9_.\-]{1,96}$/.test(key);
function bannerOf(name, props) {
  const fields = { 'ro.product.name': name, 'ro.product.model': name, 'ro.product.device': name };
  for (const [key, value] of Object.entries(props ?? {})) if (propKey(key) && !key.startsWith('ro.product.') && key !== 'features') fields[key] = bannerValue(value);
  return Buffer.from(`device::${Object.entries(fields).map(([key, value]) => `${key}=${bannerValue(value)}`).join(';')};features=${DEVICE_FEATURES.join(',')}`);
}
/** The properties the lab should answer getprop with, so adb, Android Studio and the banner agree on the device. */
function deviceProps(name, serial, consolePort) {
  return { 'ro.product.model': name, 'ro.product.name': name, 'ro.product.device': name, 'ro.product.manufacturer': 'APK Lab', 'ro.product.brand': 'apklab',
    'ro.serialno': serial, 'ro.boot.serialno': serial, 'ro.kernel.qemu': '1', 'ro.boot.qemu': '1', 'ro.boot.qemu.avd_name': name, 'ro.kernel.qemu.avd_name': name,
    'ro.boot.qemu.console_port': String(consolePort) };
}
const shellPacket = (id, bytes) => { const out = Buffer.allocUnsafe(5 + bytes.length); out[0] = id; out.writeUInt32LE(bytes.length, 1); bytes.copy(out, 5); return out; };
const syncHeader = (id, value) => { const out = Buffer.allocUnsafe(8); out.write(id, 0, 'latin1'); out.writeUInt32LE(value >>> 0, 4); return out; };
const syncFail = message => { const text = Buffer.from(String(message).slice(0, 4000)); return Buffer.concat([syncHeader('FAIL', text.length), text]); };
const u32 = value => Math.max(0, Math.min(0xffffffff, Math.floor(Number(value) || 0)));

/** Tells the adb server on this computer that an emulator listens on `port` (what the emulator does when it starts); nothing happens if no server runs. */
function notifyAdbServer(port, serverPort = ADB_SERVER_PORT) {
  return new Promise(resolve => {
    const request = `host:emulator:${port}`, socket = net.connect({ host: '127.0.0.1', port: serverPort });
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000, () => done(false));
    socket.on('connect', () => socket.end(request.length.toString(16).padStart(4, '0') + request));
    socket.on('error', () => done(false)); socket.on('close', () => resolve(true));
  });
}
const listen = (server, port) => new Promise(resolve => {
  const onError = () => { server.off('listening', onListening); resolve(false); }, onListening = () => { server.off('error', onError); resolve(true); };
  server.once('error', onError); server.once('listening', onListening); server.listen(port, '127.0.0.1');
});

/**
 * The bridge: `channel(req, socket)` takes the lab's WebSocket upgrade on /adb, `status()` says what adb sees, `close()` ends it all.
 * Options: allowed (Set of page origins), name (the device's name), port (the preferred adb port, odd, 5555 by default; the next free odd one is taken), adbServerPort, note(item).
 */
function createAdbBridge({ allowed, name = DEFAULT_NAME, port: preferredPort = FIRST_PORT, adbServerPort = ADB_SERVER_PORT, note = () => {}, graceMs = GRACE_MS } = {}) {
  name = bannerValue(name) || DEFAULT_NAME;
  let lab = null;                 // the lab channel that answers: { socket, say, send, closed, pending: Map id -> handler }
  let listening = null;           // { adbServer, consoleServer, adbPort, consolePort, serial }
  let graceTimer = null, notifyTimer = null, nextId = 1, closed = false;
  const hosts = new Set();        // the ADB connections (adb servers, Android Studio's adb)
  const labs = new Set();
  const allocId = () => { const id = nextId; nextId = nextId >= 0x7fffffff ? 1 : nextId + 1; return id; };

  // ---- the device's ports ----
  async function startListening() {
    if (listening) return listening;
    const first = preferredPort % 2 ? preferredPort : preferredPort + 1;
    const candidates = [first, ...Array.from({ length: (LAST_PORT - FIRST_PORT) / 2 + 1 }, (_, i) => FIRST_PORT + 2 * i).filter(p => p !== first)];
    for (const adbPort of candidates) {
      const adbServer = net.createServer(socket => hostConnection(socket));
      if (!(await listen(adbServer, adbPort))) continue;
      const consoleServer = net.createServer(socket => consoleConnection(socket)), consolePort = adbPort - 1;
      const withConsole = await listen(consoleServer, consolePort);
      listening = { adbServer, consoleServer: withConsole ? consoleServer : null, adbPort, consolePort, serial: `emulator-${consolePort}` };
      note({ method: 'ADB', url: `adb device ${listening.serial} (127.0.0.1:${adbPort})`, status: 200, ms: 0 });
      notifyAdbServer(adbPort, adbServerPort);
      notifyTimer = setInterval(() => { if (!hosts.size) notifyAdbServer(adbPort, adbServerPort); }, NOTIFY_MS); notifyTimer.unref?.();
      return listening;
    }
    throw new Error(`no free emulator port between ${FIRST_PORT} and ${LAST_PORT}`);
  }
  function stopListening() {
    clearInterval(notifyTimer); notifyTimer = null;
    for (const host of hosts) host.destroy();
    if (!listening) return;
    listening.adbServer.close(); listening.consoleServer?.close(); listening = null;
  }

  // ---- the lab's channel ----
  function channel(req, socket) {
    const origin = req.headers.origin ?? '';
    const refuse = (status, text, message) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}`); };
    if (!allowed.has(origin)) return refuse(403, 'Forbidden', `origin not allowed: ${origin || '(none)'}`);
    const key = req.headers['sec-websocket-key']; if (!key || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return refuse(400, 'Bad Request', 'a WebSocket upgrade is expected');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${createHash('sha1').update(key + WS_GUID).digest('base64')}`, '', ''].join('\r\n'));
    socket.setNoDelay?.(true);
    const state = { socket, closed: false, pending: new Map(), props: {},
      say: value => { if (!state.closed && !socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(value)))); },
      send: (kind, id, bytes) => { if (!state.closed && !socket.destroyed) socket.write(binaryFrame(kind, id, bytes)); } };
    labs.add(state);
    const end = () => {
      if (state.closed) return; state.closed = true; labs.delete(state);
      for (const handler of state.pending.values()) handler.gone?.();
      state.pending.clear();
      if (lab === state) { lab = null; for (const host of hosts) host.labGone(); scheduleStop(); }
    };
    const decode = wsDecoder();
    socket.on('data', chunk => {
      let frames; try { frames = decode(chunk); } catch { return socket.destroy(); }
      for (const { opcode, payload } of frames) {
        if (state.closed) return;
        if (opcode === 0x1) { let message; try { message = JSON.parse(payload.toString('utf8')); } catch { continue; } onLabMessage(state, message); }
        else if (opcode === 0x2) { if (payload.length >= 5) state.pending.get(payload.readUInt32BE(1))?.bytes?.(payload[0], payload.subarray(5)); }
        else if (opcode === 0x9) socket.write(wsFrame(0xA, payload));
        else if (opcode === 0x8) { end(); if (!socket.destroyed) socket.end(wsFrame(0x8, Buffer.from([1000 >> 8, 1000 & 255]))); }
      }
    });
    socket.on('error', () => {}); socket.on('close', end);
  }
  async function onLabMessage(state, message) {
    if (message?.t === 'hello') {
      state.props = message.props && typeof message.props === 'object' ? message.props : {};
      if (lab && lab !== state) { const old = lab; old.say({ t: 'replaced' }); for (const host of hosts) host.labGone(); old.socket.end(wsFrame(0x8, Buffer.from([1000 >> 8, 1000 & 255]))); }
      lab = state; clearTimeout(graceTimer); graceTimer = null;
      let where; try { where = await startListening(); } catch (error) { state.say({ t: 'error', code: 'EADDRINUSE', message: error.message }); return; }
      if (lab !== state) return;
      state.say({ t: 'ready', v: ADB_BRIDGE_VERSION, serial: where.serial, adbPort: where.adbPort, consolePort: where.consoleServer ? where.consolePort : null, name, props: deviceProps(name, where.serial, where.consolePort) });
      return;
    }
    const handler = state.pending.get(message?.id); if (handler) handler.message(message);
  }
  function scheduleStop() {
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => { graceTimer = null; if (!lab) stopListening(); }, graceMs); graceTimer.unref?.();
  }

  // ---- one ADB connection (an adb server) ----
  function hostConnection(socket) {
    socket.setNoDelay(true);
    const streams = new Map();   // device-side id -> stream
    let maxData = MAX_PAYLOAD, connected = false, nextLocal = 1;
    const write = packet => { if (!socket.destroyed) socket.write(packet); };
    const banner = () => bannerOf(name, lab?.props);
    const host = {
      destroy: () => socket.destroy(),
      labGone: () => { for (const stream of [...streams.values()]) stream.abort(); },
    };
    hosts.add(host);

    function makeStream(remote, spec) {
      const stream = { local: nextLocal++, remote, spec, queue: [], queued: 0, inFlight: false, closing: false, closed: false, labId: null, owner: null, v2in: Buffer.alloc(0), sync: null };
      streams.set(stream.local, stream);
      stream.output = bytes => { if (stream.closed || stream.closing || !bytes.length) return; stream.queue.push(bytes); stream.queued += bytes.length; pump(stream); };
      stream.finish = () => { if (stream.closed) return; stream.closing = true; pump(stream); };
      stream.abort = () => { if (stream.closed) return; stream.queue = []; stream.queued = 0; stream.closing = true; stream.inFlight = false; pump(stream); };
      return stream;
    }
    function pump(stream) {
      if (stream.closed || stream.inFlight) return;
      if (stream.queue.length) {
        let chunk = stream.queue.shift();
        while (stream.queue.length && chunk.length + stream.queue[0].length <= maxData) chunk = Buffer.concat([chunk, stream.queue.shift()]);
        if (chunk.length > maxData) { stream.queue.unshift(chunk.subarray(maxData)); chunk = chunk.subarray(0, maxData); }
        stream.queued -= chunk.length; stream.inFlight = true; write(adbPacket(A_WRTE, stream.local, stream.remote, chunk)); return;
      }
      if (stream.closing) closeStream(stream, true);
    }
    function closeStream(stream, tellHost) {
      if (stream.closed) return; stream.closed = true; streams.delete(stream.local);
      if (tellHost) write(adbPacket(A_CLSE, stream.local, stream.remote));
      if (stream.labId !== null && stream.owner) { stream.owner.pending.delete(stream.labId); if (!stream.exited) stream.owner.say({ t: 'close', id: stream.labId }); }
      stream.sync?.cancel();
    }

    function open(remote, service) {
      const spec = parseService(service);
      if (!lab) return write(adbPacket(A_CLSE, 0, remote));   // no lab page: the device has nothing behind it
      const stream = makeStream(remote, spec);
      if (spec.kind === 'sync') { stream.sync = syncSession(stream); write(adbPacket(A_OKAY, stream.local, remote)); return; }
      const owner = lab, id = allocId(); stream.labId = id; stream.owner = owner;
      let accepted = false;
      const timer = setTimeout(() => { if (!accepted) { owner.pending.delete(id); stream.closed = true; streams.delete(stream.local); write(adbPacket(A_CLSE, 0, remote)); } }, OPEN_MS);
      owner.pending.set(id, {
        message: message => {
          if (message.t === 'ok' && !accepted) { accepted = true; clearTimeout(timer); write(adbPacket(A_OKAY, stream.local, remote)); }
          else if (message.t === 'refuse' && !accepted) {
            clearTimeout(timer); owner.pending.delete(id); stream.closed = true; streams.delete(stream.local);
            note({ method: 'ADB', url: `refused: ${service.slice(0, 120)}${message.message ? ` (${String(message.message).slice(0, 120)})` : ''}`, status: 404, error: 'refused', ms: 0 });
            write(adbPacket(A_CLSE, 0, remote));
          }
          else if (message.t === 'exit' && accepted) {
            stream.exited = true; owner.pending.delete(id);
            if (spec.kind === 'shell' && spec.v2) stream.output(shellPacket(3, Buffer.from([u32(message.code) & 0xff])));
            stream.finish();
          }
        },
        bytes: (kind, bytes) => {
          if (!accepted) return;
          if (spec.kind === 'shell' && spec.v2) { if (kind === KIND_OUT || kind === KIND_ERR) stream.output(shellPacket(kind === KIND_OUT ? 1 : 2, bytes)); return; }
          if (kind === KIND_OUT || (kind === KIND_ERR && spec.kind !== 'exec')) stream.output(bytes);
        },
        gone: () => { clearTimeout(timer); if (accepted) stream.abort(); else { stream.closed = true; streams.delete(stream.local); write(adbPacket(A_CLSE, 0, remote)); } },
      });
      owner.say({ t: 'open', id, kind: spec.kind, ...(spec.kind === 'service' ? { service: spec.service } : { command: spec.command }), ...(spec.kind === 'shell' ? { pty: spec.pty, term: spec.term } : {}), ...(spec.kind !== 'service' ? { service } : {}) });
    }
    function hostWrote(stream, data) {
      if (stream.sync) return stream.sync.push(data);
      if (!stream.owner || stream.owner.closed || stream.exited) return;
      if (!(stream.spec.kind === 'shell' && stream.spec.v2)) { stream.owner.send(KIND_IN, stream.labId, data); return; }
      stream.v2in = Buffer.concat([stream.v2in, data]);
      while (stream.v2in.length >= 5) {
        const id = stream.v2in[0], length = stream.v2in.readUInt32LE(1); if (stream.v2in.length < 5 + length) break;
        const body = stream.v2in.subarray(5, 5 + length); stream.v2in = stream.v2in.subarray(5 + length);
        if (id === 0) stream.owner.send(KIND_IN, stream.labId, Buffer.from(body));
        else if (id === 4) stream.owner.say({ t: 'eof', id: stream.labId });
        else if (id === 5) { const size = /^(\d+)x(\d+)/.exec(body.toString('latin1')); if (size) stream.owner.say({ t: 'window', id: stream.labId, rows: Number(size[1]), cols: Number(size[2]) }); }
      }
    }

    // the sync protocol of one stream: requests are read in order, one at a time (the host waits for each answer, except the data of a SEND it streams)
    function syncSession(stream) {
      let buffer = Buffer.alloc(0), busy = false, cancelled = false, sending = null;
      const reply = bytes => stream.output(bytes);
      const ask = (request, data = null) => new Promise((resolve, reject) => {
        const owner = lab; if (!owner) return reject(new Error('the lab page is not connected'));
        const id = allocId(); let chunks = [], expected = null, got = 0, answer = null;
        const timer = setTimeout(() => { owner.pending.delete(id); reject(new Error('the lab did not answer')); }, FILE_MS);
        const settle = () => { clearTimeout(timer); owner.pending.delete(id); resolve({ ...answer, data: expected === null ? null : Buffer.concat(chunks) }); };
        owner.pending.set(id, {
          message: message => {
            if (message.t !== 'file') return;
            if (!message.ok) { clearTimeout(timer); owner.pending.delete(id); return reject(new Error(String(message.message ?? 'failed'))); }
            answer = message;
            if (request.op === 'read') { expected = u32(message.size); if (got >= expected) settle(); } else settle();
          },
          bytes: (kind, bytes) => { if (kind !== KIND_OUT || request.op !== 'read') return; chunks.push(Buffer.from(bytes)); got += bytes.length; if (expected !== null && got >= expected) settle(); },
          gone: () => { clearTimeout(timer); reject(new Error('the lab page left')); },
        });
        owner.say({ t: 'file', id, ...request });
        if (data) for (let at = 0; at < data.length; at += SYNC_DATA) owner.send(KIND_IN, id, data.subarray(at, at + SYNC_DATA));
      });
      async function step() {
        if (busy || cancelled) return;
        while (!cancelled) {
          if (sending) {
            if (buffer.length < 8) return;
            const id = buffer.toString('latin1', 0, 4), value = buffer.readUInt32LE(4);
            if (id === 'DATA') {
              if (buffer.length < 8 + value) return;
              sending.size += value;
              if (sending.size > MAX_FILE) sending.failed = 'file over 1 GiB';
              else sending.chunks.push(Buffer.from(buffer.subarray(8, 8 + value)));
              buffer = buffer.subarray(8 + value); continue;
            }
            if (id !== 'DONE') { reply(syncFail(`unexpected ${id} during SEND`)); sending = null; stream.finish(); return; }
            buffer = buffer.subarray(8);
            const file = sending; sending = null;
            if (file.failed) { reply(syncFail(file.failed)); continue; }
            busy = true;
            try { await ask({ op: 'write', path: file.path, mode: file.mode, mtime: value, size: file.size }, Buffer.concat(file.chunks)); reply(syncHeader('OKAY', 0)); note({ method: 'ADB', url: `push ${file.path} (${file.size} bytes)`, status: 200, ms: Date.now() - file.started }); }
            catch (error) { reply(syncFail(error.message)); }
            busy = false; continue;
          }
          if (buffer.length < 8) return;
          const id = buffer.toString('latin1', 0, 4), length = buffer.readUInt32LE(4);
          if (id === 'QUIT') { buffer = buffer.subarray(8); stream.finish(); return; }
          if (length > 4096) { reply(syncFail(`${id}: path too long`)); stream.finish(); return; }
          if (buffer.length < 8 + length) return;
          const text = buffer.toString('utf8', 8, 8 + length); buffer = buffer.subarray(8 + length);
          if (id === 'SEND') {
            const comma = text.lastIndexOf(','), path = comma >= 0 ? text.slice(0, comma) : text, mode = comma >= 0 ? Number(text.slice(comma + 1)) || 0o100644 : 0o100644;
            sending = { path, mode, chunks: [], size: 0, failed: null, started: Date.now() }; continue;
          }
          busy = true;
          try {
            if (id === 'STAT') {
              let answer = null; try { answer = await ask({ op: 'stat', path: text }); } catch { answer = null; }
              const out = Buffer.alloc(16); out.write('STAT', 0, 'latin1');
              if (answer) { out.writeUInt32LE(u32(answer.mode), 4); out.writeUInt32LE(u32(answer.size), 8); out.writeUInt32LE(u32(answer.mtime), 12); }
              reply(out);
            } else if (id === 'LIST') {
              let entries = []; try { entries = (await ask({ op: 'list', path: text })).entries ?? []; } catch { entries = []; }
              for (const entry of Array.isArray(entries) ? entries : []) {
                const entryName = Buffer.from(String(entry?.name ?? '')); if (!entryName.length) continue;
                const head = Buffer.alloc(20); head.write('DENT', 0, 'latin1'); head.writeUInt32LE(u32(entry.mode), 4); head.writeUInt32LE(u32(entry.size), 8); head.writeUInt32LE(u32(entry.mtime), 12); head.writeUInt32LE(entryName.length, 16);
                reply(Buffer.concat([head, entryName]));
              }
              const done = Buffer.alloc(20); done.write('DONE', 0, 'latin1'); reply(done);
            } else if (id === 'RECV') {
              try {
                const started = Date.now(), { data } = await ask({ op: 'read', path: text });
                for (let at = 0; at < data.length; at += SYNC_DATA) { const part = data.subarray(at, at + SYNC_DATA); reply(Buffer.concat([syncHeader('DATA', part.length), part])); }
                reply(syncHeader('DONE', 0)); note({ method: 'ADB', url: `pull ${text} (${data.length} bytes)`, status: 200, ms: Date.now() - started });
              } catch (error) { reply(syncFail(error.message)); }
            } else { reply(syncFail(`sync request ${id} is not supported`)); busy = false; stream.finish(); return; }
          } finally { busy = false; }
        }
      }
      return { push: data => { buffer = Buffer.concat([buffer, data]); step(); }, cancel: () => { cancelled = true; } };
    }

    const decode = adbDecoder();
    socket.on('data', chunk => {
      let packets; try { packets = decode(chunk); } catch { return socket.destroy(); }
      for (const { command, arg0, arg1, data } of packets) {
        if (command === A_CNXN) {
          maxData = Math.max(4096, Math.min(arg1 || MAX_PAYLOAD, MAX_PAYLOAD));
          if (connected) for (const stream of [...streams.values()]) closeStream(stream, false);   // a new CNXN restarts the connection
          connected = true; write(adbPacket(A_CNXN, A_VERSION, MAX_PAYLOAD, banner())); continue;
        }
        if (!connected) continue;   // nothing before the host's CNXN (the device asks for no AUTH, as an emulator with ro.adb.secure=0)
        if (command === A_OPEN) open(arg0, data.toString('utf8').replace(/\0+$/, ''));
        else if (command === A_WRTE) { const stream = streams.get(arg1); write(adbPacket(stream ? A_OKAY : A_CLSE, stream ? stream.local : 0, arg0)); if (stream) hostWrote(stream, data); }
        else if (command === A_OKAY) { const stream = streams.get(arg1); if (stream) { if (stream.remote !== arg0) stream.remote = arg0; stream.inFlight = false; pump(stream); } }
        else if (command === A_CLSE) { const stream = streams.get(arg1); if (stream) closeStream(stream, false); }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { hosts.delete(host); for (const stream of [...streams.values()]) closeStream(stream, false); });
  }

  // ---- the emulator console (adb emu ..., Android Studio's avd name) ----
  function consoleConnection(socket) {
    let buffer = '';
    const line = text => { if (!socket.destroyed) socket.write(text); };
    line('Android Console: type \'help\' for a list of commands\r\nOK\r\n');
    const handle = async command => {
      const words = command.trim().split(/\s+/), head = (words[0] ?? '').toLowerCase();
      if (!head) return;
      if (head === 'quit' || head === 'exit') return socket.end();
      if (head === 'auth') return line('OK\r\n');
      if (head === 'ping') return line('I am alive!\r\nOK\r\n');
      if (head === 'help') return line('Android console commands of APK Lab (the device is a lab page):\r\n    avd name|status|id\r\n    ping\r\n    quit|exit\r\n    other commands are passed to the lab page (geo, rotate, power, sms ...)\r\nOK\r\n');
      if (head === 'avd' && (words[1] === 'name' || words[1] === 'id')) return line(`${name}\r\nOK\r\n`);
      if (head === 'avd' && words[1] === 'status') return line(`virtual device is ${lab ? 'running' : 'waiting for the lab page'}\r\nOK\r\n`);
      if (head === 'kill') return line('KO: APK-LAB is a lab page in a browser: close the page to stop it\r\n');
      const owner = lab; if (!owner) return line('KO: the lab page is not connected\r\n');
      const id = allocId();
      const answer = await new Promise(resolve => {
        const timer = setTimeout(() => { owner.pending.delete(id); resolve({ ok: false, text: 'the lab page did not answer' }); }, CONSOLE_MS);
        owner.pending.set(id, { message: message => { if (message.t !== 'console') return; clearTimeout(timer); owner.pending.delete(id); resolve(message); }, gone: () => { clearTimeout(timer); resolve({ ok: false, text: 'the lab page left' }); } });
        owner.say({ t: 'console', id, command: command.trim() });
      });
      const text = String(answer.text ?? '').replace(/\r?\n/g, '\r\n');
      if (answer.ok) line(`${text}${text && !text.endsWith('\r\n') ? '\r\n' : ''}OK\r\n`); else line(`KO: ${text.replace(/\r\n/g, ' ') || 'unknown command, try \'help\''}\r\n`);
    };
    let chain = Promise.resolve();
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let at; while ((at = buffer.indexOf('\n')) >= 0) { const command = buffer.slice(0, at).replace(/\r$/, ''); buffer = buffer.slice(at + 1); chain = chain.then(() => handle(command)).catch(() => {}); }
    });
    socket.on('error', () => {});
  }

  return {
    channel,
    status: () => ({ name, lab: !!lab, serial: listening?.serial ?? null, adbPort: listening?.adbPort ?? null, consolePort: listening?.consoleServer ? listening.consolePort : null, hosts: hosts.size }),
    close: () => { if (closed) return; closed = true; clearTimeout(graceTimer); for (const state of [...labs]) state.socket.destroy(); stopListening(); },
  };
}

module.exports = { ADB_BRIDGE_VERSION, DEFAULT_NAME, createAdbBridge, parseService, adbPacket, adbDecoder, bannerOf, deviceProps, notifyAdbServer };
