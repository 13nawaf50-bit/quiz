'use strict';
// خادم WebSocket مصغّر (RFC 6455) بلا أي مكتبات خارجية.
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024;
const MAX_BACKLOG = 1024 * 1024;

class Socket {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.frag = null;
    this.onmessage = null;
    this.onclose = null;
    this.lastHb = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._closed(1006));
    socket.on('error', () => this._closed(1006));
  }

  _data(d) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) return this._fail(1009);
        len = b.readUInt32BE(6);
        off = 10;
      }
      if (!masked) return this._fail(1002);
      if (len > MAX_PAYLOAD) return this._fail(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = b[off + 4 + i] ^ mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this._frame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this._write(0x8, payload.subarray(0, 2));
      this.socket.end();
      return this._closed(code);
    }
    if (opcode === 0x9) return this._write(0xa, payload);
    if (opcode === 0xa) return;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) return this._deliver(payload);
      this.frag = [payload];
      return;
    }
    if (opcode === 0x0 && this.frag) {
      this.frag.push(payload);
      const total = this.frag.reduce((n, x) => n + x.length, 0);
      if (total > MAX_PAYLOAD) return this._fail(1009);
      if (fin) {
        const all = Buffer.concat(this.frag);
        this.frag = null;
        this._deliver(all);
      }
      return;
    }
    this._fail(1002);
  }

  _deliver(payload) {
    if (this.onmessage) {
      try { this.onmessage(payload.toString('utf8')); } catch (e) { console.error('ws message error', e); }
    }
  }

  _write(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    this.socket.write(Buffer.concat([head, payload]));
    if (this.socket.writableLength > MAX_BACKLOG) this.terminate();
  }

  send(obj) {
    this._write(0x1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8'));
  }

  close(code = 1000) {
    if (this.closed) return;
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code, 0);
    this._write(0x8, p);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1500).unref();
    this._closed(code);
  }

  terminate() {
    this.socket.destroy();
    this._closed(1006);
  }

  _fail(code) {
    this.close(code);
  }

  _closed(code) {
    if (this.closed) return;
    this.closed = true;
    if (this.onclose) {
      try { this.onclose(code); } catch (e) { console.error('ws close error', e); }
    }
  }
}

function accept(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket' || req.headers['sec-websocket-version'] !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const acc = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acc + '\r\n\r\n'
  );
  const s = new Socket(socket);
  if (head && head.length) s._data(head);
  return s;
}

module.exports = { accept };
