// Chat-channel spike (docs/research-chat-delivery.md): the gateway's minimal WebSocket client and ChannelClient against a fake sandbox
// that speaks /connect, the unary API and the mux. No Docker.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { connectWs } from '../../gateway/src/wsclient.js';
import { ChannelClient } from '../../gateway/src/channel.js';
import { loadConfig } from '../../gateway/src/config.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const closers = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

const serverFrame = (text, opcode = 1) => { const b = Buffer.from(text); const h = b.length < 126 ? Buffer.from([0x80 | opcode, b.length]) : Buffer.from([0x80 | opcode, 126, b.length >> 8, b.length & 255]); return Buffer.concat([h, b]); };
function clientFrames(buf) { // decode masked client frames (text and close), returns [{opcode,text}]
  const out = [];
  while (buf.length >= 2) {
    let len = buf[1] & 0x7f; let off = 2;
    if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
    const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    out.push({ opcode: buf[0] & 0x0f, text: data.toString() });
    buf = buf.subarray(off + 4 + len);
  }
  return out;
}

/** A fake sandbox. `script(send, state)` decides what the mux sends after the prompt; `state` records what the client did. */
async function fakeSandbox({ script, connectStatus = 302 } = {}) {
  const state = { hosts: new Set(), connects: [], rpcs: [], results: [], opened: [], cookies: new Set() };
  const server = http.createServer((req, res) => {
    state.hosts.add(req.headers.host);
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/connect') {
      state.connects.push(url.searchParams.get('interactions'));
      if (connectStatus !== 302 || url.searchParams.get('token') !== 'tok123') { res.writeHead(connectStatus === 302 ? 401 : connectStatus).end(); return; }
      res.writeHead(302, { 'set-cookie': 'dsh-auth-api=abc; Path=/', location: './api/remote.mux' }).end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.cookies.add(req.headers.cookie);
      const j = JSON.parse(body);
      state.rpcs.push({ method: j.method, args: j.payload.args });
      if (j.method === '$events/result') state.results.push(j.payload.args);
      const value = j.method === 'session/create' ? { sessionId: 'S1' } : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'server-response', rpcId: j.rpcId, result: { ok: true, value } }));
      if (j.method === 'session/prompt') setTimeout(() => script?.(state.send, state), 20);
    });
  });
  server.on('upgrade', (req, socket) => {
    state.hosts.add(req.headers.host);
    state.cookies.add(req.headers.cookie);
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    state.send = (o) => socket.write(serverFrame(JSON.stringify(o)));
    state.socket = socket;
    socket.on('data', (d) => {
      for (const f of clientFrames(d)) {
        if (f.opcode === 8) { state.closed = true; socket.end(); continue; }
        const m = JSON.parse(f.text);
        state.opened.push(m.endpoint);
        if (m.endpoint === '$events') state.send({ type: 'item', streamId: m.streamId, value: { type: 'ready', clientId: 'c1', host: { home: '/h' } } });
        if (m.endpoint === 'session/observeEvent') state.send({ type: 'item', streamId: m.streamId, value: { type: 'ready' } });
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => { state.socket?.destroy(); server.close(); });
  return { port: server.address().port, state };
}

function world(port) {
  const counters = { open: 0, close: 0, touch: 0, ensure: 0 }; const audits = [];
  const manager = {
    name: () => '127.0.0.1',
    ensure: async () => { counters.ensure++; },
    runner: { logs: async () => 'dsh web: https://dsh.test/?token=tok123\n' },
    wsOpen: () => { counters.open++; }, wsClose: () => { counters.close++; }, touch: () => { counters.touch++; },
    audit: { record: (type, data) => audits.push({ type, data }) },
  };
  return { client: new ChannelClient({ manager, cfg: { sandboxPort: port, publicHost: 'public.test:8443' }, log: () => {} }), counters, audits };
}
// The real wire envelope (seen on a live sandbox): { type, seq, time, data }, the payload under data.
let seq = 0;
const ev = (type, data) => ({ type: 'item', streamId: 's1', value: { type: 'event', event: { type, seq: ++seq, time: 1795909471304, data } } });
const finishTurn = (send, text) => { send(ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })); send(ev('turn/end', { turn: 1, reason: { kind: 'completed' } })); };

test('the WebSocket client round-trips text, answers pings, reports a refused upgrade and closes', async () => {
  const server = http.createServer((req, res) => res.writeHead(403).end());
  let got = [];
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([serverFrame('', 9), serverFrame('hello '.repeat(40))])); // a ping, then a 240-byte message
    socket.on('data', (d) => { got = got.concat(clientFrames(d)); });
    closers.push(() => socket.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); closers.push(() => server.close());
  const ws = await connectWs({ host: '127.0.0.1', port: server.address().port, path: '/x', headers: { cookie: 'a=b' } });
  const msgs = []; ws.onmessage = (t) => msgs.push(t);
  let closed = false; ws.onclose = () => { closed = true; };
  ws.send('ping me');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(msgs[0], 'hello '.repeat(40));
  assert.ok(got.some((f) => f.opcode === 10), 'the ping was answered with a pong');
  assert.ok(got.some((f) => f.opcode === 1 && f.text === 'ping me'), 'the text arrived unmasked');
  ws.close(); assert.equal(closed, true);
  const refuse = http.createServer((req, res) => res.writeHead(403).end()); await new Promise((r) => refuse.listen(0, '127.0.0.1', r)); closers.push(() => refuse.close());
  await assert.rejects(connectWs({ host: '127.0.0.1', port: refuse.address().port, path: '/x' }), (e) => e.status === 403);
});

test('send: signs in with the public Host, returns the reply, counts as an open connection, and records no text', async () => {
  const { port, state } = await fakeSandbox({ script: (send) => finishTurn(send, 'hi back') });
  const { client, counters, audits } = world(port);
  const out = await client.send(1, 'secret question');
  assert.equal(out.reply, 'hi back'); assert.equal(out.sessionId, 'S1'); assert.deepEqual(out.ended, { kind: 'completed' });
  assert.deepEqual([...state.hosts], ['public.test:8443'], 'every request carries the Host the sandbox trusts');
  assert.deepEqual(state.connects, ['answer']);
  assert.deepEqual(state.opened, ['$events', 'session/observeEvent']);
  assert.deepEqual(state.rpcs.map((r) => r.method), ['session/create', 'session/prompt']);
  assert.ok([...state.cookies].every((c) => c === 'dsh-auth-api=abc'));
  assert.deepEqual({ open: counters.open, close: counters.close }, { open: 1, close: 1 }, 'active for the idle timer while it ran');
  assert.ok(counters.touch > 0);
  assert.equal(audits.length, 1); assert.equal(audits[0].type, 'channel.message');
  assert.ok(!JSON.stringify(audits).includes('secret question') && !JSON.stringify(audits).includes('hi back'), 'the audit row never holds content');
});

test('send: reuses a given session and does not create one', async () => {
  const { port, state } = await fakeSandbox({ script: (send) => finishTurn(send, 'ok') });
  const { client } = world(port);
  const out = await client.send(1, 'x', { sessionId: 'EXISTING' });
  assert.equal(out.sessionId, 'EXISTING');
  assert.ok(!state.rpcs.some((r) => r.method === 'session/create'));
  assert.equal(state.rpcs.find((r) => r.method === 'session/prompt').args.request.sessionId, 'EXISTING');
});

test('send: an approval request is put to the caller; the answer is posted and the turn can then end; anything but allowed-once is a rejection', async () => {
  for (const [answer, expected] of [['allowed-once', 'allowed-once'], ['yes please', 'rejected'], [undefined, 'rejected']]) {
    const { port, state } = await fakeSandbox({
      script: (send, st) => {
        send({ type: 'item', streamId: 'ev', value: { type: 'waterfall', event: 'approval/request', eventId: 'e1', agentId: 'a', request: { toolName: 'bash', reason: 'needs wider access', displayReason: { en: 'Allow wider access?' } } } });
        const t = setInterval(() => { if (st.results.length) { clearInterval(t); finishTurn(send, 'done'); } }, 10);
      },
    });
    const { client } = world(port);
    const seen = [];
    const out = await client.send(1, 'x', { approve: async (r) => { seen.push(r); return answer; } });
    assert.deepEqual(seen, [{ tool: 'bash', reason: 'needs wider access', display: 'Allow wider access?' }]);
    assert.deepEqual(state.results, [{ clientId: 'c1', eventId: 'e1', outcome: { kind: 'result', value: expected } }]);
    assert.deepEqual(out.approvals, [{ tool: 'bash', reason: 'needs wider access', outcome: expected }]);
    assert.equal(out.reply, 'done');
  }
});

test('send: a refused sign-in, a missing token and a turn that never ends fail cleanly and leave the connection count balanced', async () => {
  const bad = await fakeSandbox({ connectStatus: 403 });
  const w1 = world(bad.port);
  await assert.rejects(w1.client.send(1, 'x'), /connect returned 403/);
  assert.deepEqual({ open: w1.counters.open, close: w1.counters.close }, { open: 0, close: 0 }, 'never connected, never counted');
  const ok = await fakeSandbox();
  const w2 = world(ok.port); w2.client.manager.runner.logs = async () => 'no token here';
  await assert.rejects(w2.client.send(1, 'x'), /launch token not found/);
  const quiet = await fakeSandbox({ script: () => {} });
  const w3 = world(quiet.port);
  await assert.rejects(w3.client.send(1, 'x', { timeoutMs: 300 }), /timed out waiting for the end of the turn/);
  assert.deepEqual({ open: w3.counters.open, close: w3.counters.close }, { open: 1, close: 1 }, 'the count is released after a timeout');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(quiet.state.closed, 'the server saw the close frame');
});

test('the spike route is off unless CHANNEL_SPIKE=1', () => {
  const env = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://runner:8090', RUNNER_SECRET: randomBytes(24).toString('hex') };
  assert.equal(loadConfig(env).channelSpike, false);
  assert.equal(loadConfig({ ...env, CHANNEL_SPIKE: '1' }).channelSpike, true);
  assert.equal(loadConfig({ ...env, CHANNEL_SPIKE: 'true' }).channelSpike, false, 'only the exact value 1');
});
