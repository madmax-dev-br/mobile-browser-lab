'use strict';
// The iOS Browser Lab's virtual device as an iOS Simulator for `xcrun simctl` (bridge protocol 1, since 0.9.0).
//
// While an iOS Browser Lab page is connected to the WebSocket channel `/simctl`, the relay exposes that virtual device to the local `xcrun` shim (scripts/simctl-cli.mjs):
// `xcrun simctl list devices` lists `IOS-LAB (<UDID>) (Booted)` alongside any real Apple simulators, and every `xcrun simctl` command targeting `booted`, the device's UDID or
// its name (`install`, `launch`, `terminate`, `uninstall`, `listapps`, `openurl`, `io screenshot`, `ui appearance`, `spawn log show` ...) is forwarded to the lab page over this
// channel. When the last lab page leaves, the device stays for a short grace (a reload) and then goes away.
//
// The channel: a WebSocket from the lab page to ws://127.0.0.1:<relay port>/simctl (the relay's Origin rule). Text messages are JSON; binary messages are [kind u8][id u32 BE][bytes]:
//   kind 1 relay -> lab: input file bytes (for `install <app.ipa|.zip|.app>`)
//   kind 2 lab -> relay: output file bytes (for `io booted screenshot <file.png>`)
//   lab -> relay  {"t":"hello","v":1,"device":{"name":"iPhone 16 Pro","runtime":"iOS 27.2","systemVersion":"27.2"}}
//   relay -> lab  {"t":"ready","v":1,"udid":"1051AB00-0000-4000-8000-000000000001","name":"IOS-LAB","runtime":"iOS 27.2"}
//   relay -> lab  {"t":"replaced"}                                                     another lab page took the simulator over; this channel is closed next
//   relay -> lab  {"t":"exec","id":1,"args":["listapps","booted"],"file":{"name":"App.ipa","size":12345}}  (+ `size` bytes in kind 1 frames if `file` is set)
//   lab -> relay  {"t":"result","id":1,"code":0,"stdout":"...","stderr":"...","file":{"name":"screen.png","size":6789}}  (+ `size` bytes in kind 2 frames if `file` is set)
//
// Local CLI endpoint: `POST /simctl/exec` on 127.0.0.1 only, with no Origin header (never reachable from a browser page). Body is JSON `{ args: string[], cwd?: string }`.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SIMCTL_BRIDGE_VERSION = 1;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const KIND_IN = 1, KIND_OUT = 2;
const EXEC_MS = 180000, GRACE_MS = 8000;
const MAX_FILE = 1024 * 1024 * 1024, CHUNK_SIZE = 64 * 1024;
const DEFAULT_NAME = 'IOS-LAB';
const DEFAULT_UDID = '1051AB00-0000-4000-8000-000000000001';
const DEFAULT_RUNTIME = 'iOS 27.2';

// ---- WebSocket frames (same as relay.cjs / adb.cjs, kept self-contained) ----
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
const cleanName = value => String(value ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 64);

/** Turns a human runtime label ("iOS 27.2") into CoreSimulator's runtime identifier ("com.apple.CoreSimulator.SimRuntime.iOS-27-2"). */
function runtimeIdentifierOf(runtime) {
  const text = String(runtime || DEFAULT_RUNTIME).trim();
  if (text.startsWith('com.apple.CoreSimulator.SimRuntime.')) return text;
  const match = /^([A-Za-z]+)\s+([0-9]+(?:\.[0-9]+)*)$/.exec(text);
  if (match) return `com.apple.CoreSimulator.SimRuntime.${match[1]}-${match[2].replace(/\./g, '-')}`;
  return `com.apple.CoreSimulator.SimRuntime.${text.replace(/[^A-Za-z0-9]+/g, '-')}`;
}

/** Reads an `.ipa`, `.zip`, or `.app` bundle directory from disk into `{ name, bytes }` for `simctl install`. */
function readInstallable(filePath, cwd) {
  const resolved = path.resolve(cwd || process.cwd(), String(filePath));
  let stat;
  try { stat = fs.statSync(resolved); } catch (error) { throw new Error(`cannot read ${filePath}: ${error.message}`); }
  if (stat.isDirectory()) {
    if (!/\.app\/?$/i.test(resolved)) throw new Error(`${filePath} is a directory; expected a .app bundle, .ipa or .zip`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apk-lab-simctl-'));
    const zipPath = path.join(tmpDir, `${path.basename(resolved)}.zip`);
    try {
      const cmd = process.platform === 'darwin'
        ? spawnSync('ditto', ['-c', '-k', '--keepParent', resolved, zipPath], { encoding: 'utf8' })
        : spawnSync('zip', ['-r', '-q', zipPath, path.basename(resolved)], { cwd: path.dirname(resolved), encoding: 'utf8' });
      if (cmd.status !== 0) throw new Error((cmd.stderr || cmd.error?.message || 'could not archive .app bundle').trim());
      const zipStat = fs.statSync(zipPath);
      if (zipStat.size > MAX_FILE) throw new Error('app archive exceeds 1 GiB');
      return { name: `${path.basename(resolved)}.zip`, bytes: fs.readFileSync(zipPath) };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (!stat.isFile()) throw new Error(`${filePath} is not a file or .app bundle`);
  if (stat.size > MAX_FILE) throw new Error('app file exceeds 1 GiB');
  return { name: path.basename(resolved), bytes: fs.readFileSync(resolved) };
}

/**
 * The bridge: `channel(req, socket)` takes the lab's WebSocket upgrade on `/simctl`, `exec({ args, file })` runs a simctl command on the connected lab,
 * `handleHttpExec(req, res)` serves local CLI requests (`POST /simctl/exec`), `status()` reports the simulator state, `close()` ends it all.
 */
function createSimctlBridge({ allowed, name = DEFAULT_NAME, udid = DEFAULT_UDID, note = () => {}, graceMs = GRACE_MS } = {}) {
  name = cleanName(name) || DEFAULT_NAME;
  let lab = null;            // { socket, say, send, closed, pending: Map id -> handler, device }
  let active = false;        // true while lab is connected or within grace period
  let graceTimer = null, nextId = 1, closed = false;
  const labs = new Set();
  const allocId = () => { const id = nextId; nextId = nextId >= 0x7fffffff ? 1 : nextId + 1; return id; };

  function isTargetMatch(target) {
    if (!target) return false;
    const t = String(target);
    return t === 'booted' || t.toLowerCase() === udid.toLowerCase() || t === name;
  }

  function channel(req, socket) {
    const origin = req.headers.origin ?? '';
    const refuse = (status, text, message) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}`); };
    if (!allowed.has(origin)) return refuse(403, 'Forbidden', `origin not allowed: ${origin || '(none)'}`);
    const key = req.headers['sec-websocket-key']; if (!key || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return refuse(400, 'Bad Request', 'a WebSocket upgrade is expected');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${createHash('sha1').update(key + WS_GUID).digest('base64')}`, '', ''].join('\r\n'));
    socket.setNoDelay?.(true);
    const state = { socket, closed: false, pending: new Map(), device: { name, runtime: DEFAULT_RUNTIME },
      say: value => { if (!state.closed && !socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(value)))); },
      send: (kind, id, bytes) => { if (!state.closed && !socket.destroyed) socket.write(binaryFrame(kind, id, bytes)); } };
    labs.add(state);
    const end = () => {
      if (state.closed) return; state.closed = true; labs.delete(state);
      for (const handler of state.pending.values()) handler.gone?.();
      state.pending.clear();
      if (lab === state) {
        lab = null;
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => { graceTimer = null; if (!lab) active = false; }, graceMs);
        graceTimer.unref?.();
      }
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

  function onLabMessage(state, message) {
    if (message?.t === 'hello') {
      const dev = message.device && typeof message.device === 'object' ? message.device : {};
      state.device = {
        name: cleanName(dev.name) || name,
        runtime: cleanName(dev.runtime) || DEFAULT_RUNTIME,
        ...(dev.systemVersion ? { systemVersion: cleanName(dev.systemVersion) } : {}),
      };
      if (lab && lab !== state) {
        const old = lab;
        old.say({ t: 'replaced' });
        old.socket.end(wsFrame(0x8, Buffer.from([1000 >> 8, 1000 & 255])));
      }
      lab = state; active = true; clearTimeout(graceTimer); graceTimer = null;
      note({ method: 'SIMCTL', url: `simctl simulator ${name} (${udid})`, status: 200, ms: 0 });
      state.say({ t: 'ready', v: SIMCTL_BRIDGE_VERSION, udid, name, runtime: state.device.runtime });
      return;
    }
    const handler = state.pending.get(message?.id);
    if (handler) handler.message(message);
  }

  /** Runs a simctl command on the connected lab page. */
  function exec({ args, file = null, timeoutMs = EXEC_MS }) {
    return new Promise((resolve, reject) => {
      const owner = lab;
      if (!owner) return reject(new Error('iOS Browser Lab page is not connected'));
      const id = allocId();
      let result = null, expected = null, got = 0;
      const chunks = [];
      const timer = setTimeout(() => { owner.pending.delete(id); reject(new Error('iOS Browser Lab did not answer in time')); }, timeoutMs);
      const settle = () => {
        clearTimeout(timer); owner.pending.delete(id);
        resolve({
          code: Number.isInteger(result.code) ? result.code : 0,
          stdout: String(result.stdout ?? ''),
          stderr: String(result.stderr ?? ''),
          file: result.file ? { name: String(result.file.name || 'output.bin'), bytes: Buffer.concat(chunks) } : null,
        });
      };
      owner.pending.set(id, {
        message: message => {
          if (message.t !== 'result') return;
          result = message;
          if (message.file && Number(message.file.size) > 0) {
            expected = Number(message.file.size);
            if (got >= expected) settle();
          } else settle();
        },
        bytes: (kind, bytes) => {
          if (kind !== KIND_OUT) return;
          chunks.push(Buffer.from(bytes));
          got += bytes.length;
          if (expected !== null && got >= expected) settle();
        },
        gone: () => { clearTimeout(timer); reject(new Error('iOS Browser Lab page disconnected')); },
      });
      owner.say({ t: 'exec', id, args, ...(file ? { file: { name: file.name, size: file.bytes.length } } : {}) });
      if (file?.bytes?.length) {
        for (let at = 0; at < file.bytes.length; at += CHUNK_SIZE) owner.send(KIND_IN, id, file.bytes.subarray(at, at + CHUNK_SIZE));
      }
    });
  }

  /** Handles `POST /simctl/exec` from the local `xcrun` shim CLI. */
  async function handleHttpExec(req, res) {
    const replyJson = (status, body) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(body));
    };
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return replyJson(403, { code: 1, stdout: '', stderr: 'simctl: forbidden host' });
    if (req.headers.origin) return replyJson(403, { code: 1, stdout: '', stderr: 'simctl: browser requests are not allowed on /simctl/exec' });
    if (req.method !== 'POST') return replyJson(405, { code: 1, stdout: '', stderr: 'simctl: method not allowed' });
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) return replyJson(413, { code: 1, stdout: '', stderr: 'simctl: request too large' }); chunks.push(chunk); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return replyJson(400, { code: 64, stdout: '', stderr: 'simctl: invalid JSON body' }); }
    const rawArgs = Array.isArray(body?.args) ? body.args.map(String) : null;
    const cwd = typeof body?.cwd === 'string' && body.cwd ? body.cwd : process.cwd();
    if (!rawArgs || !rawArgs.length) return replyJson(400, { code: 64, stdout: '', stderr: 'simctl: args array is required' });
    if (!lab) return replyJson(503, { code: 1, stdout: '', stderr: 'simctl: iOS Browser Lab is not connected' });

    const started = Date.now();
    const args = [...rawArgs];
    const [command, target] = args;
    // Normalize the simulator selector (UDID or name) to 'booted' for the lab's simctl interpreter.
    if (target && isTargetMatch(target)) args[1] = 'booted';

    let inputFile = null;
    let screenshotOut = null;
    if (command === 'install' && args.length === 3) {
      try { inputFile = readInstallable(args[2], cwd); }
      catch (error) { return replyJson(200, { code: 1, stdout: '', stderr: `simctl: ${error.message}\n` }); }
      args[2] = inputFile.name;
    } else if (command === 'io' && args[2] === 'screenshot') {
      screenshotOut = args[3] || 'screen.png';
      args[3] = screenshotOut === '-' ? 'screen.png' : path.basename(screenshotOut);
    }

    try {
      const result = await exec({ args, file: inputFile });
      let stdout = result.stdout, stderr = result.stderr, stdoutBase64 = null;
      if (screenshotOut && result.code === 0 && result.file?.bytes) {
        if (screenshotOut === '-') {
          stdout = '';
          stdoutBase64 = result.file.bytes.toString('base64');
        } else {
          const outPath = path.resolve(cwd, screenshotOut);
          fs.writeFileSync(outPath, result.file.bytes);
          stdout = `Wrote screenshot to: ${outPath}\n`;
        }
      }
      note({ method: 'SIMCTL', url: `simctl ${rawArgs.join(' ').slice(0, 120)}`, status: result.code === 0 ? 200 : 500, ...(result.code !== 0 ? { error: `exit ${result.code}` } : {}), ms: Date.now() - started });
      return replyJson(200, { code: result.code, stdout, stderr, ...(stdoutBase64 ? { stdoutBase64 } : {}) });
    } catch (error) {
      note({ method: 'SIMCTL', url: `simctl ${rawArgs.join(' ').slice(0, 120)}`, status: 502, error: 'failed', ms: Date.now() - started });
      return replyJson(200, { code: 1, stdout: '', stderr: `simctl: ${error.message}\n` });
    }
  }

  return {
    channel,
    exec,
    handleHttpExec,
    status: () => {
      const runtime = lab?.device?.runtime ?? DEFAULT_RUNTIME;
      return {
        name,
        udid,
        lab: !!lab,
        active: active || !!lab,
        runtime,
        runtimeIdentifier: runtimeIdentifierOf(runtime),
        deviceName: lab?.device?.name ?? name,
      };
    },
    close: () => { if (closed) return; closed = true; clearTimeout(graceTimer); for (const state of [...labs]) state.socket.destroy(); lab = null; active = false; },
  };
}

module.exports = { SIMCTL_BRIDGE_VERSION, DEFAULT_NAME, DEFAULT_UDID, DEFAULT_RUNTIME, createSimctlBridge, runtimeIdentifierOf, readInstallable };
