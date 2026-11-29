import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 4 * 1024 * 1024; // a longer message closes the socket: bounded memory for one connection

/**
 * A minimal WebSocket client over http.request, text messages only. The gateway has no dependencies, and Node's built-in WebSocket
 * cannot set the Host header, which the sandbox checks against its trusted host (see docs/research-chat-delivery.md).
 * Resolves to { send(text), close(), onmessage, onclose } once the upgrade succeeded; rejects with the status when it did not.
 */
export function connectWs({ host, port, path, headers = {}, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = http.request({ host, port, path, headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': key }, timeout: timeoutMs });
    req.on('timeout', () => req.destroy(new Error('websocket connect timed out')));
    req.on('error', reject);
    req.on('response', (res) => { res.resume(); reject(Object.assign(new Error(`websocket upgrade refused: ${res.statusCode}`), { status: res.statusCode })); });
    req.on('upgrade', (res, socket, head) => {
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== accept) { socket.destroy(); return reject(new Error('websocket handshake failed')); }
      socket.setTimeout(0);
      const ws = { onmessage: () => {}, onclose: () => {}, closed: false };
      let buf = head.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragments = [];
      let fragBytes = 0;
      const finish = () => { if (ws.closed) return; ws.closed = true; socket.destroy(); ws.onclose(); };
      const frame = (opcode, payload) => {
        const mask = randomBytes(4);
        const n = payload.length;
        const header = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]) : null;
        if (!header) throw new Error('message too large to send');
        const body = Buffer.from(payload);
        for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
        return Buffer.concat([header, mask, body]);
      };
      ws.send = (text) => { if (!ws.closed) socket.write(frame(1, Buffer.from(text))); };
      // end(), not destroy(): the close frame must be flushed before the socket goes (a destroy right after a write can drop it).
      ws.close = () => { if (ws.closed) return; ws.closed = true; try { socket.end(frame(8, Buffer.alloc(0))); } catch {} setTimeout(() => socket.destroy(), 1000).unref(); ws.onclose(); };
      const drain = () => {
        for (;;) {
          if (buf.length < 2) return;
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(MAX_MESSAGE)) return finish(); len = Number(big); off = 10; }
          if (len > MAX_MESSAGE) return finish();
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 8) return finish();
          if (opcode === 9) { socket.write(frame(10, payload)); continue; }
          if (opcode === 10) continue;
          if (opcode === 1 || opcode === 2 || opcode === 0) {
            fragBytes += payload.length;
            if (fragBytes > MAX_MESSAGE) return finish();
            fragments.push(Buffer.from(payload));
            if (fin) { const text = Buffer.concat(fragments).toString('utf8'); fragments = []; fragBytes = 0; ws.onmessage(text); }
          }
        }
      };
      socket.on('data', (d) => { buf = Buffer.concat([buf, d]); drain(); });
      socket.on('close', finish);
      socket.on('error', finish);
      resolve(ws);
      if (buf.length) setImmediate(drain); // bytes that came with the upgrade: after the caller has had a chance to set onmessage
    });
    req.end();
  });
}
