/** Zero-dependency RFC 6455 WebSocket client built on Node stdlib (http/https/crypto). */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024;

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const WS_CLOSING = 2;
export const WS_CLOSED = 3;

function encodeClientFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
  const len = data.length;
  let headerLen = 2 + 4; // 2 base bytes + 4 mask bytes
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  const mask = crypto.randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;

  for (let i = 0; i < len; i++) {
    frame[offset + i] = data[i] ^ mask[i & 3];
  }
  return frame;
}

/** Minimal RFC 6455 client supporting custom headers, 32 MiB frames, fragmentation, ping/pong, and close. */
export class WpWebSocket extends EventEmitter {
  static CONNECTING = WS_CONNECTING;
  static OPEN = WS_OPEN;
  static CLOSING = WS_CLOSING;
  static CLOSED = WS_CLOSED;

  constructor(urlString, options = {}) {
    super();
    this.readyState = WS_CONNECTING;
    this.maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;
    this._socket = null;
    this._req = null;
    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._closeEmitted = false;
    this._closeCode = 1006;
    this._closeReason = '';

    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (err) {
      queueMicrotask(() => this._fail(err));
      return;
    }

    if (!['ws:', 'wss:'].includes(parsed.protocol)) {
      queueMicrotask(() => this._fail(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`)));
      return;
    }

    const isTls = parsed.protocol === 'wss:';
    const transport = isTls ? https : http;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(options.headers || {}),
    };

    const req = transport.request({
      protocol: isTls ? 'https:' : 'http:',
      hostname: parsed.hostname,
      port: parsed.port || (isTls ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
      timeout: options.handshakeTimeoutMs ?? 30_000,
    });
    this._req = req;

    req.on('upgrade', (res, socket, head) => {
      this._req = null;
      const accept = String(res.headers['sec-websocket-accept'] || '');
      if (accept !== expectedAccept) {
        socket.destroy();
        this._fail(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      this._socket = socket;
      socket.setNoDelay(true);
      this.readyState = WS_OPEN;

      socket.on('data', chunk => this._onData(chunk));
      socket.on('error', err => this._fail(err));
      socket.on('close', () => this._emitClose(this._closeCode, this._closeReason));
      socket.on('end', () => {
        if (this.readyState < WS_CLOSING) this.readyState = WS_CLOSING;
      });

      this.emit('open');
      if (head && head.length) this._onData(head);
    });

    req.on('response', res => {
      this._req = null;
      const status = res.statusCode || 0;
      res.resume();
      const err = new Error(`Unexpected server response: ${status}`);
      err.statusCode = status;
      this._fail(err);
    });

    req.on('timeout', () => {
      const err = new Error('WebSocket handshake timed out');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });

    req.on('error', err => {
      this._req = null;
      this._fail(err);
    });

    req.end();
  }

  send(data) {
    if (this.readyState !== WS_OPEN || !this._socket) {
      throw new Error('WebSocket is not open');
    }
    const isBinary = Buffer.isBuffer(data) || data instanceof Uint8Array;
    const payload = isBinary ? Buffer.from(data) : Buffer.from(String(data), 'utf8');
    if (payload.length > this.maxPayload) {
      throw new Error('Payload exceeds maxPayload');
    }
    this._socket.write(encodeClientFrame(isBinary ? 0x2 : 0x1, payload, true));
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== WS_OPEN || !this._socket) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this._socket.write(encodeClientFrame(0x9, payload.subarray(0, 125), true));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WS_CLOSED) return;
    if (this.readyState === WS_CONNECTING) {
      this.readyState = WS_CLOSING;
      try { this._req?.destroy(); } catch {}
      this._emitClose(code, reason);
      return;
    }
    if (this.readyState === WS_OPEN && this._socket) {
      this.readyState = WS_CLOSING;
      this._closeCode = code;
      this._closeReason = reason;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try {
        this._socket.write(encodeClientFrame(0x8, body, true));
        this._socket.end();
      } catch {
        this.terminate();
      }
    }
  }

  terminate() {
    this.readyState = WS_CLOSED;
    this._chunks = [];
    this._bufferedBytes = 0;
    try { this._req?.destroy(); } catch {}
    try { this._socket?.destroy(); } catch {}
    this._emitClose(this._closeCode, this._closeReason);
  }

  _fail(err) {
    if (this.readyState !== WS_CLOSED) {
      this.readyState = WS_CLOSED;
      this._chunks = [];
      this._bufferedBytes = 0;
      try { this._socket?.destroy(); } catch {}
    }
    if (this.listenerCount('error') > 0) this.emit('error', err);
    this._emitClose(this._closeCode, this._closeReason);
  }

  _emitClose(code, reason) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.readyState = WS_CLOSED;
    this.emit('close', code, reason);
  }

  _peekByte(index) {
    let remaining = index;
    for (let i = 0; i < this._chunks.length; i++) {
      const chunk = this._chunks[i];
      if (remaining < chunk.length) return chunk[remaining];
      remaining -= chunk.length;
    }
    return 0;
  }

  _consumeFramePayload(headerLen, payloadLen) {
    const total = headerLen + payloadLen;
    this._bufferedBytes -= total;

    // Fast path: entire frame sits inside the first buffered chunk.
    const first = this._chunks[0];
    if (first && first.length >= total) {
      const payload = payloadLen === 0 ? Buffer.alloc(0) : Buffer.from(first.subarray(headerLen, total));
      if (first.length === total) {
        this._chunks.shift();
      } else {
        this._chunks[0] = first.subarray(total);
      }
      return payload;
    }

    // Discard header bytes across chunk boundaries.
    let toSkip = headerLen;
    while (toSkip > 0 && this._chunks.length > 0) {
      const head = this._chunks[0];
      if (head.length <= toSkip) {
        toSkip -= head.length;
        this._chunks.shift();
      } else {
        this._chunks[0] = head.subarray(toSkip);
        toSkip = 0;
      }
    }

    if (payloadLen === 0) return Buffer.alloc(0);

    // Copy payload bytes in a single O(payloadLen) pass.
    const payload = Buffer.allocUnsafe(payloadLen);
    let written = 0;
    while (written < payloadLen && this._chunks.length > 0) {
      const head = this._chunks[0];
      const need = payloadLen - written;
      if (head.length <= need) {
        head.copy(payload, written);
        written += head.length;
        this._chunks.shift();
      } else {
        head.copy(payload, written, 0, need);
        this._chunks[0] = head.subarray(need);
        written += need;
      }
    }
    return payload;
  }

  _onData(chunk) {
    if (this.readyState === WS_CLOSED || !chunk || !chunk.length) return;
    this._chunks.push(chunk);
    this._bufferedBytes += chunk.length;

    while (this._bufferedBytes >= 2) {
      const b0 = this._peekByte(0);
      const b1 = this._peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      if (rsv !== 0) {
        this._protocolError('Unexpected RSV bits');
        return;
      }
      // RFC 6455 §5.1: server-to-client frames MUST NOT be masked.
      if (masked) {
        this._protocolError('Masked server frame is not allowed');
        return;
      }

      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this._bufferedBytes < 4) return;
        payloadLen = (this._peekByte(2) << 8) | this._peekByte(3);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._bufferedBytes < 10) return;
        let bigLen = 0n;
        for (let i = 2; i < 10; i++) bigLen = (bigLen << 8n) | BigInt(this._peekByte(i));
        if (bigLen > BigInt(this.maxPayload)) {
          this._protocolError('Frame exceeds maxPayload', 1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayload) {
        this._protocolError('Frame exceeds maxPayload', 1009);
        return;
      }

      const frameTotal = offset + payloadLen;
      if (this._bufferedBytes < frameTotal) return;

      const payload = this._consumeFramePayload(offset, payloadLen);

      if (!this._handleFrame(fin, opcode, payload)) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    // Control frames (0x8 close, 0x9 ping, 0xA pong)
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this._protocolError('Invalid control frame');
        return false;
      }
      if (opcode === 0x9) {
        if (this.readyState === WS_OPEN && this._socket) {
          try { this._socket.write(encodeClientFrame(0xA, payload, true)); } catch {}
        }
        this.emit('ping', payload);
        return true;
      }
      if (opcode === 0xA) {
        this.emit('pong', payload);
        return true;
      }
      if (opcode === 0x8) {
        // RFC 6455 §5.5.1: close payload must be 0 bytes or >= 2 bytes (2-byte status code + optional UTF-8 reason).
        if (payload.length === 1) {
          this._protocolError('Invalid close frame payload length');
          return false;
        }
        let code = 1005;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        }
        this._closeCode = code;
        this._closeReason = reason;
        if (this.readyState === WS_OPEN) {
          this.close(code === 1005 ? 1000 : code, reason);
        } else {
          try { this._socket?.end(); } catch {}
        }
        return false;
      }
      this._protocolError(`Unsupported control opcode ${opcode}`);
      return false;
    }

    // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
    if (opcode === 0x1 || opcode === 0x2) {
      if (this._fragOpcode !== null) {
        this._protocolError('Unexpected data frame during fragmentation');
        return false;
      }
      if (fin) {
        this.emit('message', opcode === 0x1 ? payload.toString('utf8') : payload, opcode === 0x2);
        return true;
      }
      this._fragOpcode = opcode;
      this._fragChunks = [payload];
      this._fragBytes = payload.length;
      return true;
    }

    if (opcode === 0x0) {
      if (this._fragOpcode === null) {
        this._protocolError('Unexpected continuation frame');
        return false;
      }
      this._fragBytes += payload.length;
      if (this._fragBytes > this.maxPayload) {
        this._protocolError('Fragmented message exceeds maxPayload', 1009);
        return false;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks);
        const type = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this.emit('message', type === 0x1 ? full.toString('utf8') : full, type === 0x2);
      }
      return true;
    }

    this._protocolError(`Unsupported opcode ${opcode}`);
    return false;
  }

  _protocolError(message, code = 1002) {
    this._closeCode = code;
    this._closeReason = message;
    this._fail(new Error(message));
  }
}
