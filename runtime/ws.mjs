import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

function buildFrameHeader(opcode, payloadLen) {
  let header;
  if (payloadLen < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = payloadLen;
  } else if (payloadLen < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(payloadLen, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payloadLen), 2);
  }
  return header;
}

export class WebSocketConnection extends EventEmitter {
  constructor(
    socket,
    {
      maxPayloadBytes = 32 * 1024 * 1024,
      maxBackpressureBytes = 4 * 1024 * 1024,
      maxTextBackpressureBytes = 16 * 1024 * 1024,
    } = {}
  ) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxBackpressureBytes = maxBackpressureBytes;
    this.maxTextBackpressureBytes = maxTextBackpressureBytes;
    this.closed = false;
    this.droppedFrames = 0;
    this.bytesSent = 0;
    this.lastActivityMs = Date.now();

    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._markClosed(1006, ''));
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0 && err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') {
        this.emit('error', err);
      }
      this._markClosed(1006, err?.message || 'socket error');
    });

    this._pingTimer = setInterval(() => {
      if (this.closed) return;
      if (Date.now() - this.lastActivityMs > 60000) {
        this.close(1001, 'Idle timeout');
        return;
      }
      this.ping();
    }, 25000);
    if (this._pingTimer.unref) this._pingTimer.unref();
  }

  get readyState() {
    return this.closed ? 3 : 1;
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this._pingTimer);
    this._buf = Buffer.alloc(0);
    this._fragChunks = [];
    this._fragOpcode = null;
    this._fragBytes = 0;
    this.emit('close', code, reason);
  }

  _writeFrame(opcode, payloadBuf, { droppable = false, softLimit = null } = {}) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    if (droppable && this.socket.writableLength > this.maxBackpressureBytes) {
      this.droppedFrames++;
      return false;
    }
    if (softLimit !== null && this.socket.writableLength > softLimit) {
      return false;
    }

    const header = buildFrameHeader(opcode, payloadBuf.length);
    try {
      this.socket.cork();
      this.socket.write(header);
      if (payloadBuf.length > 0) {
        this.socket.write(payloadBuf);
      }
      this.socket.uncork();
      this.bytesSent += header.length + payloadBuf.length;
      return true;
    } catch (err) {
      this._markClosed(1006, err?.message || 'write error');
      return false;
    }
  }

  sendText(text, { droppable = false } = {}) {
    const payload = Buffer.from(String(text), 'utf8');
    return this._writeFrame(OP_TEXT, payload, {
      droppable: false,
      softLimit: droppable ? this.maxBackpressureBytes : this.maxTextBackpressureBytes,
    });
  }

  sendJson(obj, { droppable = false } = {}) {
    return this.sendText(JSON.stringify(obj), { droppable });
  }

  sendBinary(data, { droppable = false } = {}) {
    const payload = Buffer.isBuffer(data)
      ? data
      : data instanceof Uint8Array
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data);
    return this._writeFrame(OP_BINARY, payload, { droppable });
  }

  ping(payload = Buffer.alloc(0)) {
    return this._writeFrame(OP_PING, Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
  }

  pong(payload = Buffer.alloc(0)) {
    return this._writeFrame(OP_PONG, Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._writeFrame(OP_CLOSE, payload);
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this._markClosed(code, reason);
  }

  _onData(chunk) {
    this.lastActivityMs = Date.now();
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);

    while (this._buf.length >= 2 && !this.closed) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Payload too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this._buf.length < frameLen) return;

      let payload;
      if (masked) {
        const maskKey = this._buf.subarray(offset, offset + 4);
        payload = Buffer.allocUnsafe(payloadLen);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this._buf[start + i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(this._buf.subarray(offset, offset + payloadLen));
      }

      this._buf = frameLen === this._buf.length ? Buffer.alloc(0) : this._buf.subarray(frameLen);

      // Control frames (may appear interleaved with fragmented data frames)
      if (opcode === OP_PING) {
        this.pong(payload);
        continue;
      }
      if (opcode === OP_PONG) {
        continue;
      }
      if (opcode === OP_CLOSE) {
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(closeCode, closeReason);
        return;
      }

      // Data frames (supports RFC 6455 fragmentation via OP_CONT)
      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (this._fragOpcode !== null) {
          this.close(1002, 'Unexpected new data frame during fragmented message');
          return;
        }
        if (fin) {
          this._deliverMessage(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
      } else if (opcode === OP_CONT) {
        if (this._fragOpcode === null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this._fragBytes += payload.length;
        if (this._fragBytes > this.maxPayloadBytes) {
          this.close(1009, 'Fragmented message too large');
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragBytes = 0;
          this._deliverMessage(op, full);
        }
      } else {
        this.close(1002, `Unsupported opcode 0x${opcode.toString(16)}`);
        return;
      }
    }
  }

  _deliverMessage(opcode, payload) {
    if (opcode === OP_TEXT) {
      this.emit('message', payload.toString('utf8'), false);
    } else {
      this.emit('message', payload, true);
    }
  }
}

/**
 * Attaches a zero-dependency RFC 6455 WebSocket upgrade handler to a Node http.Server.
 * Supports optional `fallback(req, socket, head, url)` for co-hosted upgrade handlers
 * (e.g. embedded APK/iOS Lab Relay /mux, /tcp, /webview, /adb, /simctl).
 */
export function attachWebSocketServer(
  httpServer,
  { match, onConnection, fallback = null, maxPayloadBytes, maxBackpressureBytes }
) {
  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      socket.destroy();
    });

    const host = req.headers.host || '127.0.0.1';
    let url;
    try {
      url = new URL(req.url || '/', `http://${host}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const params = match ? match(url, req) : null;
    if (!params) {
      if (typeof fallback === 'function' && fallback(req, socket, head, url)) {
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(String(wsKey) + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    socket.write(headers);
    const conn = new WebSocketConnection(socket, { maxPayloadBytes, maxBackpressureBytes });
    if (head && head.length > 0) {
      conn._onData(head);
    }
    onConnection(conn, req, url, params);
  });
}
