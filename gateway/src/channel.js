import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { connectWs } from './wsclient.js';

/**
 * Spike (docs/research-chat-delivery.md): deliver one text to a user's agent without a browser, as a second client of the web process's own
 * API. It wakes the sandbox if needed, signs in with the launch token on /connect (a new API peer: the browser's peer is untouched), opens
 * the session the browser uses (or a new one), sends the text, and returns the reply when the turn ends. Approval requests are put to
 * `approve(request)`, which answers 'allowed-once' or 'rejected'; with no answer in time the turn stays waiting, so the caller's timeout applies.
 * While it runs the user counts as active (an open socket), so the idle timer does not stop the sandbox under it.
 */
export class ChannelClient {
  constructor({ manager, cfg, log = console.log }) {
    this.manager = manager;
    this.cfg = cfg;
    this.log = log;
  }

  #request(userId, { method = 'GET', path, cookie, body }) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(
        { host: this.manager.name(userId), port: this.cfg.sandboxPort, method, path, timeout: 10000, headers: { host: this.cfg.publicHost, ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('sandbox request timed out')));
      req.on('error', reject);
      req.end(data);
    });
  }

  /** The launch token the harness printed at boot. Only the gateway can read it (through the runner), and it never leaves this process. */
  async #launchToken(userId) {
    const logs = await this.manager.runner.logs(userId, 300);
    const tokens = [...logs.matchAll(/[?&]token=([A-Za-z0-9_-]+)/g)];
    if (!tokens.length) throw new Error('launch token not found in the sandbox log');
    return tokens.at(-1)[1];
  }

  async #connect(userId) {
    await this.manager.ensure(userId);
    const token = await this.#launchToken(userId);
    const r = await this.#request(userId, { path: `/connect?token=${token}&interactions=answer` });
    const cookie = [].concat(r.headers['set-cookie'] ?? []).map((s) => s.split(';')[0])[0];
    if (r.status !== 302 || !cookie) throw new Error(`sandbox /connect returned ${r.status}`);
    return cookie;
  }

  /**
   * @returns {{ sessionId: string, reply: string, ended: object, approvals: { tool: string, reason: string, outcome: string }[], ms: number }}
   */
  async send(userId, text, { sessionId, approve = async () => 'rejected', timeoutMs = 120000 } = {}) {
    const t0 = Date.now();
    const cookie = await this.#connect(userId);
    const rpc = async (method, args, raw = false) => {
      const r = await this.#request(userId, { method: 'POST', path: `/api/${method}`, cookie, body: { type: 'client-request', rpcId: randomUUID(), method, payload: { args: raw ? args : { request: args } } } });
      let j; try { j = JSON.parse(r.text); } catch { throw new Error(`${method}: ${r.status} not JSON`); }
      if (r.status !== 200 || !j.result?.ok) throw new Error(`${method}: ${j?.result?.error?.code ?? r.status}`);
      return j.result.value;
    };
    const ws = await connectWs({ host: this.manager.name(userId), port: this.cfg.sandboxPort, path: '/api/remote.mux', headers: { host: this.cfg.publicHost, cookie } });
    this.manager.wsOpen(userId); // counts as an open connection for the idle timer until wsClose
    const state = { trace: [], clientId: null, ready: false, sessionReady: false, reply: [], ended: null, approvals: [], waiting: [] };
    const waitFor = (pred, what) => new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), Math.max(1, timeoutMs - (Date.now() - t0)));
      const check = () => { if (pred()) { clearTimeout(deadline); resolve(); return true; } return false; };
      if (check()) return;
      state.waiting.push(check);
    });
    const poke = () => { this.manager.touch(userId); for (const c of [...state.waiting]) if (c()) state.waiting.splice(state.waiting.indexOf(c), 1); };
    let promptSent = false;
    ws.onmessage = (raw) => {
      let f; try { f = JSON.parse(raw); } catch { return; }
      const v = f.value;
      if (f.type === 'item' && f.streamId === 'ev') {
        if (v?.type === 'ready') { state.clientId = v.clientId; state.ready = true; }
        else if (v?.type === 'waterfall' && v.event === 'approval/request') {
          const rec = { tool: String(v.request?.toolName ?? ''), reason: String(v.request?.reason ?? ''), outcome: 'pending' };
          state.approvals.push(rec);
          Promise.resolve(approve({ tool: rec.tool, reason: rec.reason, display: v.request?.displayReason?.en }))
            .then((outcome) => { rec.outcome = outcome === 'allowed-once' ? 'allowed-once' : 'rejected'; return rpc('$events/result', { clientId: state.clientId, eventId: v.eventId, outcome: { kind: 'result', value: rec.outcome } }, true); })
            .catch((e) => this.log(`channel approval answer failed: ${e.message}`));
        }
      } else if (f.type === 'item' && f.streamId === 's1') {
        if (v?.type === 'ready') state.sessionReady = true;
        else if (promptSent && v?.type === 'event') {
          const e = v.event; // wire envelope: { type, seq, time, data }; the payload is under data
          const d = e.data ?? {};
          if (state.trace.length < 80) state.trace.push(e.type === 'turn/end' ? `turn/end ${JSON.stringify(d.reason)}` : e.type);
          if (e.type === 'assistant/message') for (const p of d.message?.content ?? []) if (p.type === 'text') state.reply.push(p.text);
          if (e.type === 'turn/end') state.ended = d.reason ?? { kind: 'unknown' };
        }
      } else if (f.type === 'error') state.ended ??= { kind: 'stream-error', code: f.error?.code };
      poke();
    };
    ws.onclose = () => { state.ended ??= { kind: 'connection-closed' }; poke(); };
    try {
      ws.send(JSON.stringify({ type: 'open', streamId: 'ev', endpoint: '$events', payload: { args: {} } }));
      await waitFor(() => state.ready, 'the approval stream');
      const sid = sessionId ?? (await rpc('session/create', { cwd: '/workspace' })).sessionId;
      ws.send(JSON.stringify({ type: 'open', streamId: 's1', endpoint: 'session/observeEvent', payload: { args: { request: { address: { kind: 'session', sessionId: sid } } } } }));
      await waitFor(() => state.sessionReady, 'the session stream');
      promptSent = true;
      await rpc('session/prompt', { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }] });
      await waitFor(() => state.ended !== null, 'the end of the turn');
      const ms = Date.now() - t0;
      this.manager.audit.record('channel.message', { userId: this.manager.ownerOf?.(userId) ?? userId, ms, approvals: state.approvals.length }); // never the text or the reply
      return { sessionId: sid, reply: state.reply.join('\n'), ended: state.ended, approvals: state.approvals, ms, trace: state.trace };
    } finally {
      ws.close();
      this.manager.wsClose(userId);
    }
  }
}
