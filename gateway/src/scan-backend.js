// The real scan backend (docs/design-scan-service.md, slice S2): one throwaway ARTEX instance per scan, made through the runner, driven through ARTEX's
// own HTTP API, and removed with its network, volumes and model token when the scan ends. It implements the contract at the top of scans.js.
//
// What makes it safe to hand to strangers' targets:
//  - The instance is an ARTEX sandbox under an id in the scan range (common/scan-ids.js). The runner gives such an id exactly one reachable host (the
//    verified one) and none of the operator's own targets, and refuses anything else for that range.
//  - The gateway is the only client of the instance's API; its account password is derived from the runner secret and the instance id (a different
//    prefix from the sandbox accounts') and never leaves the gateway. Nobody else can reach the instance's port: it is on its own internal network.
//  - The model token is issued for this instance alone and revoked when it is removed.
//  - What the target and the model write is read here only as parsed JSON (the findings) and handed to scan-findings.js, which reduces it to plain, bounded
//    text before it is stored. ARTEX's own Markdown report is read as text and reduced the same way (scan-findings.js, sanitiseReport).
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { KINDS } from '../../common/kinds.js';
import { scanIdOf, scanSandboxId } from '../../common/scan-ids.js';

const PORT = KINDS.artex.port;
const COUNT_KEYS = ['critical', 'high', 'medium', 'low'];
const DONE_STATUSES = new Set(['done', 'completed', 'complete', 'finished', 'succeeded', 'timeout', 'timed_out']);

/** ARTEX task status to the backend contract's three words. Anything it does not recognise is 'running': a scan is never called finished on a guess, and the time limit bounds it. */
export function mapTaskState(task) {
  const status = String(task?.status ?? '').toLowerCase();
  if (/error|fail|crash/.test(status)) return 'failed';
  if (DONE_STATUSES.has(status) || Number(task?.completed_unix) > 0) return 'finished';
  return 'running';
}

/** The four severity counts of a task, or zeros: only whole numbers are taken. */
export function countsOf(task) {
  const f = task?.findings;
  const out = {};
  for (const k of COUNT_KEYS) out[k] = Number.isInteger(f?.[k]) && f[k] >= 0 ? f[k] : 0;
  return out;
}

const refused = (message) => Object.assign(new Error(message), { final: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class ArtexScanBackend {
  /**
   * runner: RunnerClient; llm: LlmProxyClient (or null, then the instance has no model and the scan cannot work); ownerOf(scanId): the account's id.
   * address(instanceId): { host, port } the gateway reaches the instance at (default: its container name on the shared network).
   */
  constructor({ runner, llm, cfg, ownerOf, log = () => {}, address, readyTimeoutMs = 180_000, readyEveryMs = 2000, sleep = wait }) {
    this.runner = runner;
    this.llm = llm;
    this.cfg = cfg;
    this.ownerOf = ownerOf;
    this.log = log;
    this.address = address ?? ((id) => ({ host: `dsh-sbx-${id}`, port: PORT }));
    this.readyTimeoutMs = readyTimeoutMs;
    this.readyEveryMs = readyEveryMs;
    this.sleep = sleep;
    this.sessions = new Map(); // instance id -> { token, expiresAt }
  }

  #hmac(label, id) { return createHmac('sha256', this.cfg.runnerSecret).update(`${label}|${id}`).digest('hex'); }
  /** The 16 hex characters that name the instance's volumes; derived, so removal needs no stored state. */
  volumeKey(id) { return this.#hmac('scan-volume', id).slice(0, 16); }
  /** The password of the instance's one ARTEX account: its own domain-separated derivation, 64 hex characters. */
  #password(id) { return this.#hmac('artex-scan-account', id); }

  #request(id, method, path, body, token) {
    const { host, port } = this.address(id);
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({ host, port, method, path, timeout: 20_000, headers: { host: this.cfg.publicHost, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size <= 1_048_576) chunks.push(c); });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, json, text: Buffer.concat(chunks).toString() });
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
      req.on('error', reject);
      req.end(data);
    });
  }

  /** The session token of the instance's account, signing in (and first setting the account up) when there is none. Errors never carry a response body. */
  async #session(id, { fresh = false } = {}) {
    const have = this.sessions.get(id);
    if (!fresh && have && have.expiresAt > Date.now()) return have.token;
    const status = await this.#request(id, 'GET', '/api/auth/status');
    if (status.status !== 200) throw new Error(`ARTEX status check returned ${status.status}`);
    let r;
    if (!status.json?.initialized) {
      const logs = await this.runner.logs(id, 200);
      const m = [...logs.matchAll(/Setup token for the \/setup page: ([0-9a-f]{16,128})/g)].at(-1);
      if (!m) throw new Error('ARTEX has not printed its setup token yet');
      r = await this.#request(id, 'POST', '/api/auth/init', { password: this.#password(id), setup_token: m[1] });
      if (r.status !== 200) throw refused(`ARTEX first-run setup returned ${r.status}`);
    } else {
      r = await this.#request(id, 'POST', '/api/auth/login', { username: 'ARTEX', password: this.#password(id) });
      if (r.status !== 200) throw refused(`ARTEX sign-in returned ${r.status}`);
    }
    const token = r.json?.token;
    if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw refused('ARTEX returned no session token');
    this.sessions.set(id, { token, expiresAt: Date.now() + 6 * 24 * 3600 * 1000 });
    return token;
  }

  /** An authenticated call; one fresh sign-in and a retry when the session was refused. */
  async #api(id, method, path, body) {
    let r = await this.#request(id, method, path, body, await this.#session(id));
    if (r.status === 401) r = await this.#request(id, method, path, body, await this.#session(id, { fresh: true }));
    return r;
  }

  async #waitReady(id) {
    const end = Date.now() + this.readyTimeoutMs;
    for (;;) {
      try {
        await this.#session(id);
        return;
      } catch (e) {
        if (e.final) throw e;
        if (Date.now() >= end) throw new Error(`ARTEX did not become ready: ${e.message}`);
      }
      await this.sleep(this.readyEveryMs);
    }
  }

  /** The instance's one task (an instance holds exactly one), or null. */
  async #task(id) {
    const r = await this.#api(id, 'GET', '/api/tasks');
    if (r.status !== 200) throw new Error(`ARTEX task list returned ${r.status}`);
    const list = Array.isArray(r.json) ? r.json : (Array.isArray(r.json?.tasks) ? r.json.tasks : []);
    return list[0] ?? null;
  }

  async begin({ scanId, userId, host, task, depth = 'standard' }) {
    const id = scanSandboxId(scanId);
    if (!this.llm) throw new Error('the llm-proxy is not configured: a scan has no model');
    const token = await this.llm.issueToken(userId, id, { scan: true, depth });
    await this.runner.create(id, token, this.volumeKey(id), 'artex', [host]);
    await this.runner.start(id);
    await this.#waitReady(id);
    const r = await this.#api(id, 'POST', '/api/tasks', task);
    if (r.status !== 200 && r.status !== 201) throw new Error(`ARTEX refused the task (${r.status})`);
  }

  /** What this scan's model use is against its job budget: { used, budget, exhausted } (the llm-proxy counts it). */
  usage(scanId) {
    if (!this.llm) throw new Error('the llm-proxy is not configured');
    return this.llm.scanUsage(scanSandboxId(scanId));
  }

  async poll(scanId) {
    const id = scanSandboxId(scanId);
    const info = await this.runner.info(id);
    if (!info) return 'unknown';
    if (!info.running) return 'failed'; // the container died or was stopped under the scan
    const task = await this.#task(id);
    if (!task) return 'running'; // created a moment ago
    return mapTaskState(task);
  }

  async collect(scanId) {
    const id = scanSandboxId(scanId);
    const task = await this.#task(id);
    // The findings are untrusted text (the target's and a model's); they leave here as parsed JSON and nothing more. scan-findings.js reduces them.
    let findings = [];
    if (task?.id !== undefined) {
      const r = await this.#api(id, 'GET', `/api/exploration/findings?task_id=${encodeURIComponent(String(task.id))}`);
      if (r.status !== 200 || r.json === null) throw new Error(`ARTEX findings returned ${r.status}`);
      findings = r.json;
    }
    // The report and the activity are best effort: a scan whose findings were read is not failed because ARTEX's report could not be.
    let report = null;
    let activity = null;
    if (task?.id !== undefined) {
      const tid = encodeURIComponent(String(task.id));
      try { const r = await this.#api(id, 'GET', `/api/report?task_id=${tid}`); if (r.status === 200) report = r.text; } catch (e) { this.log(`scan ${scanId}: report not read: ${e.message}`); }
      try { const r = await this.#api(id, 'GET', `/api/tasks/${tid}/outcome`); if (r.status === 200) activity = r.json; } catch (e) { this.log(`scan ${scanId}: outcome not read: ${e.message}`); }
    }
    return { counts: countsOf(task), findings, report, activity };
  }

  async stop(scanId) {
    const id = scanSandboxId(scanId);
    const task = await this.#task(id);
    if (task?.id !== undefined) await this.#api(id, 'POST', `/api/tasks/${encodeURIComponent(String(task.id))}/control`, { action: 'pause' });
  }

  /** Remove everything the instance had; safe to call twice and on an instance that was never made. */
  async remove(scanId) {
    const id = scanSandboxId(scanId);
    this.sessions.delete(id);
    const owner = this.ownerOf?.(scanId);
    if (this.llm && owner) {
      try { await this.llm.revokeSandbox(owner, id); } catch (e) { this.log(`scan ${scanId}: could not revoke the model token: ${e.message}`); }
    }
    await this.runner.remove(id, { network: true, volumes: true, volumeKey: this.volumeKey(id) });
  }

  /** Remove every scan instance whose scan is not active any more (a crash, a restart, a failed removal). `isActive(scanId)` says which are still wanted. */
  async sweep(isActive) {
    let removed = 0;
    for (const c of await this.runner.listScans()) {
      const scanId = scanIdOf(c.userId);
      if (isActive(scanId)) continue;
      try { await this.remove(scanId); removed += 1; } catch (e) { this.log(`scan sweep: could not remove instance ${c.userId}: ${e.message}`); }
    }
    return removed;
  }
}
