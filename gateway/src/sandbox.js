import http from 'node:http';
import { createHmac } from 'node:crypto';
import { DEFAULT_KIND, KINDS } from '../../common/kinds.js';
import { SandboxProblem, classifyFailure, crashNotice, noticeFor, problemFor, shapeUsage, usageProblem, usageWarnings } from './states.js';

/** Startup stages in order; the launching page renders these labels from /gw/api/status. */
export const STAGES = [
  { key: 'prepare', label: 'Preparing your workspace' },
  { key: 'container', label: 'Starting your container' },
  { key: 'boot', label: 'Waiting for the harness to boot' },
  { key: 'connect', label: 'Signing in to your workspace' },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DISK_BLIND_AFTER = 3; // consecutive failed disk checks before new workspaces are held back
const DISK_HOT_SECONDS = 30; // check this often while someone is within 20% of the limit

/**
 * One container per sandbox (a user has one or more), created and driven through the sandbox-runner (the only holder of the Docker
 * socket). Volumes outlive the container's running state, so idle-stop / restart keeps $DSH_HOME and
 * the workspace.
 *
 * Everything in here is keyed by the SANDBOX id, and the parameters still named `userId` below are sandbox ids: a user's first sandbox
 * has the user's own id, so the single-sandbox world is the special case where the two are equal. The user is `ownerOf(id)`. Limits
 * that belong to the person (storage, the running cap, model tokens) are counted over `sandboxIdsOf(owner)`.
 */
/** A connect failure that ends the start at once instead of being retried until the timeout. */
const refused = (message) => Object.assign(new Error(message), { final: true });

export class SandboxManager {
  constructor({ runner, cfg, log = console.log, llm = null, audit = { record() {} }, volumeKeyOf = () => '', kindOf = () => DEFAULT_KIND, kinds = KINDS, ownerOf = (id) => id, sandboxIdsOf = (userId) => [userId], egressHostsOf = () => undefined }) {
    this.egressHostsOf = egressHostsOf; // sandbox id -> the account's verified domains for an ARTEX sandbox (added to its own egress proxy), undefined for any other kind
    this.kindOf = kindOf; // sandbox id -> its kind ('dsh' unless it was created as another kind)
    this.kinds = kinds; // the registry (common/kinds.js); a parameter so tests can add a kind
    this.volumeKeyOf = volumeKeyOf; // sandbox id -> its volume key, '' for one that predates keys (SEC-09)
    this.ownerOf = ownerOf; // sandbox id -> the user it belongs to (null if it no longer exists); a user's first sandbox has the user's id
    this.sandboxIdsOf = sandboxIdsOf; // user id -> ids of all their sandboxes
    this.audit = audit;
    this.runner = runner;
    this.llm = llm;
    this.cfg = cfg;
    this.log = log;
    this.cache = new Map(); // userId -> { cookie, startedAt, checkedAt }
    this.inflight = new Map(); // userId -> Promise
    this.errors = new Map(); // userId -> message of the last failed start
    this.progress = new Map(); // userId -> { stage, resumed, startedAt } while a start is in flight
    this.lastSeen = new Map(); // userId -> ms
    this.sockets = new Map(); // userId -> open upgraded connections
    this.held = new Map(); // userId -> why a limit stopped them; only an explicit start (the launching page) clears it
    this.admission = Promise.resolve(); // serialises the capacity check with the start that follows it
    this.admitting = []; // the waiting room: starts in line for the capacity check, oldest first (see #admit)
    this.wakeWaiter = null; // set while the first in line sleeps between checks; a stop wakes it at once
    this.sweepTimer = null;
    this.lineOpen = false; // true from the first newcomer who finds the service full until the waiting room is empty again
    this.lastDiskCheck = 0;
    this.diskFailures = 0; // consecutive failed disk checks; at DISK_BLIND_AFTER no new workspace is started (fail closed)
    this.diskHot = false; // somebody running is close to the limit: check more often
    this.diskFull = false; // the total cap is reached
    this.cpuSample = new Map(); // userId -> { ns, at } previous CPU reading, to compute use between reaps
    this.lastBusy = new Map(); // userId -> { at, signal } last time the agent looked busy
    this.keptBusy = new Set(); // userIds currently being kept alive past the idle limit (so the audit line is written once)
    this.signalWarned = false;
    this.problems = new Map(); // userId -> { code, params } of the last failure or limit stop, for the designed state
    this.diskCache = { at: 0, loaded: false, byUser: new Map(), bySandbox: new Map() }; // per-user and per-sandbox volume bytes from the runner, refreshed at most once a minute
    this.crashes = new Map(); // userId -> [ms] of recent unexpected exits, for the crash-loop guard
    this.lastCrash = new Map(); // userId -> { at, oom } of the latest one, for the banner
    this.lastStop = new Map(); // userId -> { by } when a stop the user did not ask for is waiting to be explained on return
  }

  name(userId) {
    return `dsh-sbx-${userId}`;
  }

  /** Audit one event about a sandbox: the user it belongs to, and the sandbox id when it is not their first. */
  #audit(event, id, extra = {}) {
    const owner = this.ownerOf(id) ?? id;
    this.audit.record(event, { userId: owner, ...(owner !== id ? { sandboxId: id } : {}), ...extra });
  }

  touch(userId) {
    this.lastSeen.set(userId, Date.now());
  }
  wsOpen(userId) {
    this.sockets.set(userId, (this.sockets.get(userId) ?? 0) + 1);
    this.touch(userId);
  }
  wsClose(userId) {
    this.sockets.set(userId, Math.max(0, (this.sockets.get(userId) ?? 1) - 1));
    this.touch(userId);
  }
  /**
   * A proxied request or socket to the sandbox failed: forget the cached entry. If the container turns out to have exited
   * (the browser reconnecting to a crashed harness gets here before the watchdog's next look), that is a crash: record it
   * and restart as the watchdog would.
   */
  invalidate(userId) {
    if (!this.cache.has(userId)) return;
    this.cache.delete(userId);
    this.runner.info(userId).then((info) => (info && !info.running ? this.#exited(userId, info) : undefined)).catch(() => {});
  }

  /** Cached entry if the container is still the same running instance, else null. */
  async ready(userId) {
    const entry = this.cache.get(userId);
    if (!entry) return null;
    // A sign-in that expires (ARTEX's token lasts 7 days) is renewed before it does, by starting the connect step again.
    if (entry.expiresAt && Date.now() >= entry.expiresAt) { this.cache.delete(userId); return null; }
    if (Date.now() - entry.checkedAt < 3000) return entry;
    const info = await this.runner.info(userId);
    if (info?.running && info.startedAt === entry.startedAt) {
      entry.checkedAt = Date.now();
      return entry;
    }
    // A container we had running is gone: it exited on its own (a deliberate stop clears the cache first).
    if (info && !info.running) await this.noteExit(userId, info);
    this.cache.delete(userId);
    return null;
  }

  /**
   * A sandbox we believed was running has exited without our stopping it. Record why (exit code, out of memory), and start it
   * again if the user is still around, unless it keeps happening: crashMaxRestarts exits within crashWindowSeconds hold it as
   * "crash_loop" until the user restarts it. Safe to call twice for the same exit (only the first one acts).
   */
  async noteExit(userId, info = null) {
    if (!this.cache.has(userId)) return;
    this.cache.delete(userId);
    try {
      info ??= await this.runner.info(userId);
    } catch {}
    await this.#exited(userId, info);
  }

  async #exited(userId, info) {
    const now = Date.now();
    const oom = Boolean(info?.oomKilled);
    const recent = [...(this.crashes.get(userId) ?? []).filter((t) => now - t <= this.cfg.crashWindowSeconds * 1000), now];
    this.crashes.set(userId, recent);
    this.lastCrash.set(userId, { at: now, oom });
    this.#audit('sandbox.crashed', userId, { exitCode: info?.exitCode ?? null, oom, recent: recent.length });
    this.log(`sandbox ${userId} exited unexpectedly (exit ${info?.exitCode ?? '?'}${oom ? ', out of memory' : ''})`);
    const wanted = (this.sockets.get(userId) ?? 0) > 0 || now - (this.lastSeen.get(userId) ?? 0) <= this.cfg.idleSeconds * 1000;
    if (recent.length > this.cfg.crashMaxRestarts) {
      const message = 'Your workspace keeps stopping unexpectedly.';
      this.held.set(userId, message);
      this.problems.set(userId, { code: 'crash_loop', params: { count: recent.length, windowSeconds: this.cfg.crashWindowSeconds, oom } });
      this.errors.set(userId, message);
      this.#audit('sandbox.crash_loop', userId, { count: recent.length });
      return;
    }
    if (!wanted) {
      this.lastStop.set(userId, { by: 'crashed' }); // explained on the next visit; nobody is waiting for it now
      return;
    }
    this.#audit('sandbox.auto_restart', userId);
    this.ensure(userId).catch(() => {}); // failures show through the status
  }

  /** The crash watchdog: notice sandboxes that exited on their own and restart them at once. */
  async watch() {
    const list = await this.runner.list();
    for (const s of list) {
      if (!s.running && this.cache.has(s.userId) && !this.inflight.has(s.userId)) await this.noteExit(s.userId);
    }
  }

  setStage(userId, stage, extra = {}) {
    const p = this.progress.get(userId);
    if (p) Object.assign(p, { stage }, extra);
  }

  /** Snapshot for the launching page. */
  status(userId) {
    const p = this.progress.get(userId);
    return {
      state: this.state(userId),
      stages: STAGES,
      stage: p ? STAGES.findIndex((x) => x.key === p.stage) : -1,
      resumed: p?.resumed ?? false,
      elapsedMs: p ? Date.now() - p.startedAt : 0,
      error: this.errors.get(userId), // the raw message: technical details and support, not for the main text
      problem: this.state(userId) === 'error' ? this.#problem(userId) : null,
      notice: ['starting', 'stopped'].includes(this.state(userId)) ? this.#notice(userId) : null,
      queue: this.#queueView(userId),
    };
  }

  #problem(userId) {
    const p = this.problems.get(userId) ?? { code: classifyFailure(this.errors.get(userId)), params: {} };
    return problemFor(p.code, p.params, this.cfg);
  }

  #notice(userId) {
    const stop = this.lastStop.get(userId);
    return stop ? noticeFor(stop.by, this.cfg) : null;
  }

  state(userId) {
    if (this.cache.has(userId)) return 'running';
    if (this.inflight.has(userId)) return 'starting';
    return this.errors.has(userId) ? 'error' : 'stopped';
  }

  /**
   * The state a person sees on a sandbox card: a stop they (or an administrator) asked for is held as an error internally, but it is a designed
   * state with a Start button, not something that needs attention.
   */
  displayState(userId) {
    const state = this.state(userId);
    return state === 'error' && ['stopped_user', 'stopped_admin'].includes(this.problems.get(userId)?.code) ? 'stopped' : state;
  }

  /** Create/start the user's container and exchange the launch token for the auth cookie. */
  ensure(userId, { explicit = false } = {}) {
    const ready = this.cache.get(userId);
    if (ready) return Promise.resolve(ready);
    if (this.held.has(userId)) {
      // A limit stopped this sandbox. Background requests (an open browser tab) must not quietly restart it.
      if (!explicit) {
        this.#audit('sandbox.refused', userId, { reason: 'held' });
        this.errors.set(userId, this.held.get(userId)); // the problem (code and numbers) was recorded when it was held
        return Promise.reject(new Error(this.held.get(userId)));
      }
      this.held.delete(userId);
      this.crashes.delete(userId); // the user chose to try again: a fresh count
    }
    let p = this.inflight.get(userId);
    if (!p) {
      this.errors.delete(userId); // a retry starts clean; never show the previous failure
      this.problems.delete(userId);
      const startedAt = Date.now();
      this.progress.set(userId, { stage: 'prepare', resumed: false, startedAt });
      p = this.#start(userId)
        .then((entry) => {
          this.errors.delete(userId);
          this.lastStop.delete(userId);
          this.cache.set(userId, entry);
          this.#audit('sandbox.start', userId, { resumed: this.progress.get(userId)?.resumed ?? false, ms: Date.now() - startedAt });
          return entry;
        })
        .catch((e) => {
          if (e instanceof SandboxProblem && e.code === 'queue_left') {
            // The person stopped looking while waiting; there is nothing to show them as an error when they come back.
            this.#audit('sandbox.queue_left', userId, { waitedSeconds: e.params.waitedSeconds });
            throw e;
          }
          this.errors.set(userId, e.message);
          this.problems.set(userId, e instanceof SandboxProblem ? { code: e.code, params: e.params } : { code: classifyFailure(e.message), params: {} });
          this.log(`sandbox ${userId} failed to start: ${e.message}`);
          if (/at capacity/.test(e.message)) this.#audit('sandbox.refused', userId, { reason: e.params?.queueFull ? 'queue_full' : e.params && 'waitedSeconds' in e.params ? 'queue_timeout' : 'capacity', waitedSeconds: e.params?.waitedSeconds });
          else this.#audit('sandbox.start_failed', userId, { error: e.message.slice(0, 300) });
          throw e;
        })
        .finally(() => {
          this.inflight.delete(userId);
          this.progress.delete(userId);
        });
      this.inflight.set(userId, p);
    }
    return p;
  }

  /** Create the container with a freshly issued proxy token (which revokes the user's previous one). */
  async #create(userId) {
    const token = this.llm ? await this.llm.issueToken(this.ownerOf(userId) ?? userId, userId) : undefined;
    if (token) this.#audit('token.issue', userId);
    await this.runner.create(userId, token, this.volumeKeyOf(userId), this.kindOf(userId), this.egressHostsOf(userId));
    this.#audit('sandbox.create', userId);
  }

  async #start(userId) {
    // Fail closed: with the disk check blind or the host's storage full, another workspace would start with nothing watching its disk.
    if (this.cfg.maxDiskMb && this.diskFailures >= DISK_BLIND_AFTER) throw new SandboxProblem('service_unavailable', {}, 'storage usage cannot be read, so no new workspace is started');
    if (this.diskFull) throw new SandboxProblem('service_unavailable', {}, 'storage on the server is full, so no new workspace is started');
    await this.#makeRoomForOwner(userId);
    const name = this.name(userId);
    const egress = this.egressHostsOf(userId);
    let info = await this.runner.info(userId, egress);
    if (info && this.llm && !info.llmManaged) {
      // Created before metering existed: its environment may hold the real key. Recreate; volumes keep the data.
      this.log(`sandbox ${userId}: pre-proxy container, recreating`);
      this.#audit('sandbox.recreate', userId, { reason: 'pre_proxy' });
      await this.runner.remove(userId);
      info = null;
    }
    if (info && (info.volumeKey ?? '') !== this.volumeKeyOf(userId)) {
      // A container with this id that belongs to another account (the database was replaced or restored from an older one, so ids were
      // reused): it mounts that account's volumes. Never attach this user to it; remove the container (the volumes stay) and make theirs.
      this.log(`sandbox ${userId}: container belongs to another account's volumes, recreating`);
      this.#audit('sandbox.recreate', userId, { reason: 'volume_key' });
      await this.runner.remove(userId);
      info = null;
    }
    if (info && (info.kind ?? DEFAULT_KIND) !== this.kindOf(userId)) {
      // Same cause as above (reused ids), or a kind that was changed by hand: never run one kind's container for another kind.
      this.log(`sandbox ${userId}: container is a different kind, recreating`);
      this.#audit('sandbox.recreate', userId, { reason: 'kind' });
      await this.runner.remove(userId);
      info = null;
    }
    if (info && !info.running && info.targetsCurrent === false) {
      // An ARTEX container made before its scan targets were configured (or with a different list): it lacks their names in /etc/hosts, and without them ARTEX
      // cannot resolve its target. Volumes (its database and files) stay. Only while it is not running: a running one may be in the middle of a scan, and a
      // periodic sign-in renewal comes through here too.
      this.log(`sandbox ${userId}: scan targets changed, recreating`);
      this.#audit('sandbox.recreate', userId, { reason: 'target_hosts' });
      await this.runner.remove(userId);
      info = null;
    }
    if (info && !info.running && info.imageCurrent === false) {
      // The container was made from an older sandbox image than the one the runner uses now (a release, or for ARTEX a new ARTEX_SANDBOX_IMAGE). The volumes
      // (workspace, database) stay and the new container starts from the new image. Only while it is not running, so a scan or a session is never cut off by a
      // release, and an older runner that does not report this (undefined) changes nothing. An ARTEX database is migrated forward on that first start.
      this.log(`sandbox ${userId}: its image is not the current one, recreating`);
      this.#audit('sandbox.recreate', userId, { reason: 'image' });
      await this.runner.remove(userId);
      info = null;
    }
    this.setStage(userId, 'prepare', { resumed: Boolean(info) });
    if (!info) {
      await this.#create(userId);
      info = await this.runner.info(userId);
    }
    this.setStage(userId, 'container');
    // An ARTEX sandbox's own proxy carries the account's verified domains as of now (a domain verified or removed while it was stopped).
    // A failure stops the start: carrying on could leave a removed domain reachable.
    if (egress) await this.runner.setEgress(userId, egress);
    await this.#admit(userId, async () => {
      // Always ask for a start: it is a no-op on a running container but re-attaches the gateway and
      // llm-proxy to the user's network if either was recreated.
      try {
        await this.runner.start(userId);
      } catch (e) {
        // The container is pinned to a network ID; if the network was recreated that ID is gone.
        // Recreate the container; the named volumes keep the data.
        if (!/stale_network/.test(e.message)) throw e;
        this.log(`sandbox ${userId}: stale network reference, recreating container`);
        this.#audit('sandbox.recreate', userId, { reason: 'stale_network' });
        await this.runner.remove(userId);
        await this.#create(userId);
        await this.runner.start(userId);
      }
    });
    this.setStage(userId, 'boot');
    info = await this.runner.info(userId);
    const startedAt = info.startedAt;
    this.touch(userId);

    const def = Object.hasOwn(this.kinds, this.kindOf(userId)) ? this.kinds[this.kindOf(userId)] : undefined;
    if (!def) throw new Error(`sandbox ${userId} has an unknown kind: ${this.kindOf(userId)}`);
    const connect = this.#connectors[def.connect];
    if (!connect) throw new Error(`sandbox kind ${def.id} has no way to connect (${def.connect})`);
    const port = this.portOf(userId);
    const deadline = Date.now() + this.cfg.startTimeoutSeconds * 1000;
    let lastErr = 'timed out waiting for dsh to start';
    while (Date.now() < deadline) {
      const cur = await this.runner.info(userId);
      if (!cur?.running) throw new Error('sandbox container exited during startup');
      try {
        const conn = await connect(userId, name, port);
        if (conn !== null) return { ...conn, startedAt, checkedAt: Date.now(), host: name, port };
      } catch (e) {
        if (e.final) throw e; // a definite refusal (wrong password, setup refused): retrying cannot help and, for ARTEX, counts against its login limit
        lastErr = e.message;
      }
      await sleep(500);
    }
    throw new Error(lastErr);
  }

  /** The port the sandbox's web UI listens on: its kind's, or the gateway's `sandboxPort` setting (the harness's). */
  portOf(id) {
    const k = this.kindOf(id);
    return (Object.hasOwn(this.kinds, k) ? this.kinds[k].port : undefined) ?? this.cfg.sandboxPort;
  }

  /**
   * How the gateway signs in to a sandbox once it is up, by the kind's `connect` (common/kinds.js). Each returns what the proxy adds to every
   * request: `cookie` ("name=value", replacing the browser's cookies), optionally `headers` (added after any the browser sent, which are
   * dropped) and `expiresAt` (when the sign-in must be renewed). It returns null when the sandbox is not ready yet (it is called again
   * until the start timeout); a throw is a failed attempt. Errors never carry a response body, which may hold a credential.
   */
  #connectors = {
    // The harness prints a one-time sign-in link to its console; the token in it is exchanged for the cookie.
    'harness-token': async (id, host, port) => {
      const logs = await this.runner.logs(id, 100);
      const tokens = [...logs.matchAll(/[?&]token=([A-Za-z0-9_-]+)/g)];
      if (!tokens.length) return null;
      this.setStage(id, 'connect');
      return { cookie: await this.#exchange(host, tokens.at(-1)[1], port) };
    },
    // ARTEX has one account, set up on first run with a one-time token printed in its log. The gateway sets it up with a password only it can
    // compute (see #artexPassword), signs in with it, and has the proxy send the session token as `Authorization: Bearer` on every request.
    // The UI's own route guard needs a marker cookie, which is all the sandbox is sent as its cookie (docs/research-artex.md).
    'artex-token': async (id, host, port) => {
      const call = (method, path, body) => this.#jsonCall(host, port, method, path, body);
      const status = await call('GET', '/api/auth/status'); // refused until the panel listens: a failed attempt, tried again
      if (status.status !== 200) throw new Error(`ARTEX status check returned ${status.status}`);
      let token;
      if (!status.json?.initialized) {
        const logs = await this.runner.logs(id, 200);
        const m = [...logs.matchAll(/Setup token for the \/setup page: ([0-9a-f]{16,128})/g)].at(-1);
        if (!m) return null; // the token is printed a moment after the panel starts
        const r = await call('POST', '/api/auth/init', { password: this.#artexPassword(id), setup_token: m[1] });
        if (r.status !== 200) throw refused(`ARTEX first-run setup returned ${r.status}`);
        token = r.json?.token;
      } else {
        const r = await call('POST', '/api/auth/login', { username: 'ARTEX', password: this.#artexPassword(id) });
        if (r.status !== 200) throw refused(`ARTEX sign-in returned ${r.status}`);
        token = r.json?.token;
      }
      if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw refused('ARTEX returned no session token');
      this.setStage(id, 'connect');
      return { cookie: 'artex_token=1', headers: { authorization: `Bearer ${token}` }, expiresAt: Date.now() + 6 * 24 * 3600 * 1000 };
    },
  };

  /**
   * The password of a sandbox's ARTEX account: HMAC-SHA256 of the sandbox id and its volume key under the runner secret, so the gateway can
   * sign in again after a restart without storing anything, and nobody, including the user and the agent inside the sandbox, ever sees it.
   * It is domain-separated by its prefix from the other uses of that secret. Rotating RUNNER_SECRET locks the gateway out of existing
   * ARTEX accounts (the password is on the sandbox's volume); see docs/research-artex.md.
   */
  #artexPassword(id) {
    return createHmac('sha256', this.cfg.runnerSecret).update(`artex-account|${id}|${this.volumeKeyOf(id)}`).digest('hex');
  }

  /** One JSON request to a sandbox's web port; { status, json } (json is null when the body is not JSON). */
  #jsonCall(host, port, method, path, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({ host, port, method, path, timeout: 5000, headers: { host: this.cfg.publicHost, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
          resolve({ status: res.statusCode, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
      req.on('error', reject);
      req.end(data);
    });
  }

  /**
   * The operator's cap on how many of one person's sandboxes run at once (MAX_RUNNING_PER_USER). Starting one while the cap is reached
   * stops that person's least recently used other sandboxes ("switched"), unless one of them is busy or still starting: then nothing is
   * stopped under them and the start is refused with `running_limit`. Their files are kept either way.
   */
  async #makeRoomForOwner(id) {
    const cap = this.cfg.maxRunningPerUser;
    if (!cap) return;
    const owner = this.ownerOf(id);
    if (owner === null || owner === undefined) return;
    const mine = new Set(this.sandboxIdsOf(owner));
    if (mine.size <= 1) return; // nothing else of theirs to count (and no need to ask the runner)
    const others = (await this.runner.list())
      .filter((s) => s.running && s.userId !== id && mine.has(s.userId))
      .sort((a, b) => (this.lastSeen.get(a.userId) ?? 0) - (this.lastSeen.get(b.userId) ?? 0));
    let running = others.length;
    for (const v of others) {
      if (running < cap) break;
      if (this.inflight.has(v.userId) || this.isBusy(v.userId)) continue;
      await this.stop(v.userId, 'switched');
      running--;
    }
    if (running >= cap) throw new SandboxProblem('running_limit', { limit: cap }, `you already have ${cap} ${cap === 1 ? 'workspace' : 'workspaces'} running`);
  }

  /**
   * Run `start` only if there is room. Checks and starts are serialised so two newcomers cannot both take the
   * last slot, and in the order they arrived. A sandbox that is already running never counts against itself.
   * When full, the longest-idle sandbox (no open sockets, idle for at least evictAfterIdleSeconds) is stopped to make
   * room. Otherwise the newcomer waits in line (the waiting room, WAIT_QUEUE_SECONDS) and is started as soon as a place is
   * free, instead of being refused; with WAIT_QUEUE_SECONDS=0 the start fails at once with an "at capacity" message.
   * The first in line checks again every waitPollMs and whenever a sandbox stops; the rest wait behind it. Someone who
   * stops looking (no status request for waitAbandonSeconds) leaves the line, and nobody waits longer than the limit.
   */
  #admit(userId, start) {
    const max = this.cfg.maxRunningSandboxes;
    if (!max) return start();
    const waitMs = (this.cfg.waitQueueSeconds ?? 0) * 1000;
    const now = Date.now();
    if (waitMs > 0 && this.lineOpen && this.admitting.length >= (this.cfg.maxWaiting ?? 50)) {
      throw new SandboxProblem('capacity', { queueFull: true }, 'the service is at capacity right now; try again in a few minutes');
    }
    const entry = { userId, joinedAt: now, seen: now, blocked: false, cancelled: false, admitted: false, timer: null };
    this.admitting.push(entry);
    const cancelled = new Promise((_, reject) => {
      entry.cancel = (err) => {
        if (entry.admitted || entry.cancelled) return;
        entry.cancelled = true;
        this.#leave(entry);
        this.wakeWaiter?.(); // if it was the first in line, the next one need not wait for the sleep to end
        reject(err);
      };
    });
    cancelled.catch(() => {}); // the race below consumes it; this keeps an unobserved rejection from being reported
    if (waitMs > 0) {
      entry.timer = setTimeout(() => entry.cancel(new SandboxProblem('capacity', { waitedSeconds: Math.round((Date.now() - entry.joinedAt) / 1000) }, 'the service is at capacity right now; try again in a few minutes')), waitMs);
      entry.timer.unref?.();
      this.#sweepOn();
    }
    const run = this.admission.then(async () => {
      try {
        if (entry.cancelled) return;
        await this.#waitForRoom(entry, max);
        if (entry.cancelled) return;
        entry.admitted = true;
        if (entry.blocked) this.#audit('sandbox.dequeued', userId, { waitedSeconds: Math.round((Date.now() - entry.joinedAt) / 1000) });
        await start();
      } finally {
        this.#leave(entry);
      }
    });
    this.admission = run.catch(() => {}); // a failed admission must not block the next one
    return Promise.race([run, cancelled]);
  }

  /** Resolves when there is room (stopping an idle sandbox to make some if that is allowed); throws at once when waiting is off. */
  async #waitForRoom(entry, max) {
    for (;;) {
      const others = (await this.runner.list()).filter((s) => s.running && s.userId !== entry.userId);
      if (others.length < max) return;
      const minIdle = (this.cfg.evictAfterIdleSeconds ?? 300) * 1000;
      const victim = others
        .filter((s) => !this.inflight.has(s.userId) && (this.sockets.get(s.userId) ?? 0) === 0 && !this.isBusy(s.userId) && Date.now() - (this.lastSeen.get(s.userId) ?? 0) >= minIdle)
        .sort((a, b) => (this.lastSeen.get(a.userId) ?? 0) - (this.lastSeen.get(b.userId) ?? 0))[0];
      if (victim) {
        this.log(`at capacity (${others.length}/${max}): stopping idle sandbox ${victim.userId} to make room for ${entry.userId}`);
        await this.stop(victim.userId, 'evicted');
        this.#audit('sandbox.evicted', victim.userId, { forUser: this.ownerOf(entry.userId) });
        return;
      }
      if (!(this.cfg.waitQueueSeconds > 0)) throw new SandboxProblem('capacity', {}, 'the service is at capacity right now; try again in a few minutes');
      if (!entry.blocked) {
        entry.blocked = true;
        this.lineOpen = true;
        this.#audit('sandbox.queued', entry.userId, { position: this.admitting.indexOf(entry) + 1, total: this.admitting.length });
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, this.cfg.waitPollMs ?? 2000);
        t.unref?.();
        this.wakeWaiter = () => { clearTimeout(t); resolve(); };
      });
      this.wakeWaiter = null;
      if (entry.cancelled) return;
    }
  }

  #leave(entry) {
    clearTimeout(entry.timer);
    const i = this.admitting.indexOf(entry);
    if (i >= 0) this.admitting.splice(i, 1);
    if (!this.admitting.length) { clearInterval(this.sweepTimer); this.sweepTimer = null; this.lineOpen = false; }
  }

  /** While anyone is in line, drop those who stopped looking: the status page they have open polls every second or so. */
  #sweepOn() {
    if (this.sweepTimer) return;
    const abandonMs = (this.cfg.waitAbandonSeconds ?? 30) * 1000;
    this.sweepTimer = setInterval(() => {
      if (!this.lineOpen) return;
      for (const e of [...this.admitting]) {
        if (Date.now() - e.seen > abandonMs) e.cancel(new SandboxProblem('queue_left', { waitedSeconds: Math.round((Date.now() - e.joinedAt) / 1000) }, 'left the waiting line'));
      }
    }, Math.min(5000, Math.max(100, abandonMs / 2)));
    this.sweepTimer.unref?.();
  }

  /** Where this user stands, for the launching page; null unless there is a line and they are in it. Asking counts as still being there. */
  #queueView(userId) {
    const i = this.admitting.findIndex((e) => e.userId === userId);
    if (i < 0) return null;
    const e = this.admitting[i];
    e.seen = Date.now();
    if (!this.lineOpen) return null; // everyone is only being checked in turn, and there is room: no line
    return { position: i + 1, total: this.admitting.length, waitedSeconds: Math.round((Date.now() - e.joinedAt) / 1000), maxSeconds: this.cfg.waitQueueSeconds };
  }

  /** Stop a sandbox because of a limit and keep it stopped until the user starts it again on purpose. */
  async #stopForLimit(userId, limit, params, message) {
    this.held.set(userId, message);
    this.problems.set(userId, { code: `stopped_${limit}`, params });
    this.log(`sandbox ${userId} stopped: ${message}`);
    try {
      await this.stop(userId, `limit:${limit}`);
    } catch (e) {
      this.log(`stop ${userId}: ${e.message}`);
    }
    this.errors.set(userId, message);
  }

  /** Stop sandboxes past MAX_RUN_SECONDS, and (every diskCheckSeconds) those whose volumes exceed MAX_DISK_MB. */
  async enforceLimits(list) {
    const { maxRunSeconds, maxDiskMb, diskCheckSeconds } = this.cfg;
    if (maxRunSeconds) {
      for (const { userId, running } of list) {
        if (!running) continue;
        const info = await this.runner.info(userId).catch(() => null);
        const since = info?.startedAt ? Date.parse(info.startedAt) : NaN;
        if (Number.isFinite(since) && Date.now() - since > maxRunSeconds * 1000) {
          const span = maxRunSeconds >= 3600 ? `${Math.round((maxRunSeconds / 3600) * 10) / 10} h` : `${Math.max(1, Math.round(maxRunSeconds / 60))} min`;
          await this.#stopForLimit(userId, 'run_time', { maxRunSeconds }, `Your workspace reached the maximum run time of ${span} and was stopped. Your files are kept; start it again to continue.`);
        }
      }
    }
    // Checked every diskCheckSeconds, and every 30 s while someone running is within 20% of the limit: the poll is the only thing that
    // stops a user, so the closer they are, the less time they get.
    const every = (this.diskHot ? Math.min(diskCheckSeconds, DISK_HOT_SECONDS) : diskCheckSeconds) * 1000;
    if ((maxDiskMb || this.cfg.maxTotalDiskMb) && Date.now() - this.lastDiskCheck >= every) {
      this.lastDiskCheck = Date.now();
      let rows;
      try {
        rows = await this.runner.diskUsage();
      } catch (e) {
        // Not being able to measure is not the same as being under the limit. One failure is noise; several in a row mean the next
        // workspaces would start with nothing watching their disk, so they are held back until a check succeeds again.
        this.diskFailures++;
        this.log(`disk usage: ${e.message}`);
        if (this.diskFailures === 1) this.audit.record('disk.check_failed', { error: String(e.message).slice(0, 200) });
        if (this.diskFailures === DISK_BLIND_AFTER) this.audit.record('disk.blind', { failures: this.diskFailures });
        return;
      }
      if (this.diskFailures >= DISK_BLIND_AFTER) this.audit.record('disk.check_recovered', { failures: this.diskFailures });
      this.diskFailures = 0;
      const bySandbox = this.#attribute(rows);
      const usage = this.#byOwner(bySandbox); // the limit is per person: all their sandboxes together
      const totalBytes = rows.reduce((n, r) => n + r.bytes, 0); // every volume on the host, whoever owns it
      const full = this.cfg.maxTotalDiskMb > 0 && totalBytes >= this.cfg.maxTotalDiskMb * 1024 * 1024;
      if (full && !this.diskFull) this.audit.record('disk.full', { totalMb: Math.round(totalBytes / 1024 / 1024), capMb: this.cfg.maxTotalDiskMb });
      this.diskFull = full;
      if (!maxDiskMb) return;
      const limit = maxDiskMb * 1024 * 1024;
      const running = new Set(list.filter((s) => s.running).map((s) => this.ownerOf(s.userId)));
      this.diskHot = usage.some(({ userId, bytes }) => running.has(userId) && bytes > limit * 0.8);
      for (const { userId: owner, bytes } of usage) {
        if (bytes <= limit || !running.has(owner)) continue;
        const mb = Math.round(bytes / 1024 / 1024);
        for (const s of list.filter((x) => x.running && this.ownerOf(x.userId) === owner)) {
          await this.#stopForLimit(s.userId, 'disk', { usedMb: mb, limitMb: maxDiskMb, checkSeconds: diskCheckSeconds }, `Your workspace uses ${mb} MB of storage, over the ${maxDiskMb} MB limit, so it was stopped. Start it again and delete files to get under the limit; it is checked every ${Math.max(1, Math.round(diskCheckSeconds / 60))} min.`);
        }
      }
    }
  }

  /** GET /?token=T against the sandbox; returns "name=value" of the auth cookie it sets. */
  #exchange(host, token, port = this.cfg.sandboxPort) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host,
          port,
          path: `/?token=${token}`,
          headers: { host: this.cfg.publicHost },
          timeout: 5000,
        },
        (res) => {
          res.resume();
          const set = res.headers['set-cookie'] ?? [];
          const c = set.map((s) => s.split(';')[0]).find((s) => s.startsWith('dsh-auth-'));
          if (c) resolve(c);
          else reject(new Error(`token exchange returned ${res.statusCode} without auth cookie`));
        },
      );
      req.on('timeout', () => req.destroy(new Error('token exchange timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  async stop(userId, by = 'user') {
    this.cache.delete(userId);
    await this.runner.stop(userId);
    this.#audit('sandbox.stop', userId, { by });
    if (noticeFor(by, this.cfg)) this.lastStop.set(userId, { by }); else this.lastStop.delete(userId);
    this.log(`sandbox ${userId} stopped`);
    this.wakeWaiter?.(); // a place may be free: let the first in line look now instead of at its next check
  }

  /**
   * Stop the workspace because the user asked, and keep it stopped until they start it again (or visit the app anew):
   * without the hold, the open page's next request would start it straight back up.
   */
  async stopAndHold(userId) {
    const info = await this.runner.info(userId);
    if (info?.running) await this.stop(userId, 'user');
    const message = 'You stopped your workspace.';
    this.held.set(userId, message);
    this.problems.set(userId, { code: 'stopped_user', params: {} });
    this.errors.set(userId, message);
  }

  /** An administrator stops the user's workspaces. They stay stopped (a designed state with a Start button) until the user starts one. */
  async stopByAdmin(userId) {
    for (const id of this.sandboxIdsOf(userId)) {
      const info = await this.runner.info(id);
      if (info?.running) await this.stop(id, 'admin');
      const message = 'An administrator stopped your workspace.';
      this.held.set(id, message);
      this.problems.set(id, { code: 'stopped_admin', params: {} });
      this.errors.set(id, message);
    }
  }

  /**
   * Suspend: stop every workspace of the user, keep them stopped, and cut off model access (every proxy token of the user is revoked,
   * so even a process still running somewhere cannot spend tokens). The account side (no sign-in, no sessions) is the store's suspendUser.
   */
  async suspend(userId) {
    await this.stopByAdmin(userId);
    for (const id of this.sandboxIdsOf(userId)) this.crashes.delete(id);
    if (this.llm) {
      try {
        await this.llm.revoke(userId);
      } catch (e) {
        this.log(`suspend ${userId}: could not revoke the model token: ${e.message}`);
        throw new Error('could not revoke the model token');
      }
    }
  }

  /**
   * Lift a suspension. The old containers carry revoked tokens, so they are removed (volumes stay); the next start of each creates one
   * with a fresh token.
   */
  async unsuspend(userId) {
    for (const id of this.sandboxIdsOf(userId)) {
      this.held.delete(id);
      this.problems.delete(id);
      this.errors.delete(id);
      this.cache.delete(id);
      if (await this.runner.info(id)) await this.runner.remove(id);
    }
  }

  /**
   * Delete one sandbox for good: stop and remove its container, its network and both volumes (the files are gone), revoke its model
   * token and forget everything held in memory about it. The caller deletes the database row afterwards, so a failure here leaves the
   * sandbox listed and the deletion can simply be repeated. `ownerOf(id)` must still answer when this is called.
   */
  async destroy(id) {
    const owner = this.ownerOf(id) ?? id;
    this.cache.delete(id);
    if (this.llm) await this.llm.revokeSandbox(owner, id);
    await this.runner.remove(id, { network: true, volumes: true, volumeKey: this.volumeKeyOf(id) });
    this.#audit('sandbox.destroy', id);
    for (const m of [this.cache, this.inflight, this.errors, this.progress, this.lastSeen, this.sockets, this.held, this.cpuSample, this.lastBusy, this.problems, this.crashes, this.lastCrash, this.lastStop]) m.delete(id);
    this.keptBusy.delete(id);
    this.diskCache.bySandbox?.delete(id);
    this.wakeWaiter?.();
    this.log(`sandbox ${id} deleted`);
  }

  /** Why a workspace is being held stopped (a designed-state code), or null. */
  heldCode(userId) {
    return this.held.has(userId) ? (this.problems.get(userId)?.code ?? 'held') : null;
  }

  /** Volume bytes by user id (all their sandboxes together), from the same one-minute cache as the usage panel. */
  async storageByUser() {
    await this.#storageBytes();
    // Never loaded: say so, instead of an empty map that would read as "everyone uses nothing".
    if (!this.diskCache.loaded) throw new Error('storage usage unavailable');
    return this.diskCache.byUser;
  }

  /** Volume bytes by sandbox id, from the same cache; empty until it has loaded. */
  async storageBySandbox() {
    await this.#storageBytes();
    return this.diskCache.bySandbox;
  }

  /** The user returned to the app: a stop they asked for no longer applies. Limit stops are not released this way. */
  releaseUserHold(userId) {
    if (this.problems.get(userId)?.code !== 'stopped_user') return;
    this.held.delete(userId);
    this.problems.delete(userId);
    this.errors.delete(userId);
  }

  /**
   * The account's verified domains changed (one was verified or removed): put the list on each of its ARTEX sandboxes' own proxy now, with no restart
   * and no .env. The proxy is the gate, so this alone makes a removed domain unreachable at once. A newly verified name must also be in the sandbox's
   * /etc/hosts (ARTEX cannot resolve it otherwise, and nothing resolves names on the sandbox's internal network), which is fixed when the container is
   * made: so with `recreate`, a running sandbox that is not busy is restarted (volumes kept) and one that is busy is left, and picks the name up the
   * next time it starts (see #start). Returns the sandbox ids that were restarted and those left waiting.
   */
  async syncEgress(owner, { recreate = true } = {}) {
    const out = { restarted: [], deferred: [] };
    for (const id of this.sandboxIdsOf(owner)) {
      const hosts = this.egressHostsOf(id);
      if (!hosts) continue;
      const info = await this.runner.info(id, hosts);
      if (!info) continue; // no container yet: #create passes the list
      await this.runner.setEgress(id, hosts);
      this.#audit('sandbox.egress_sync', id, { hosts: hosts.length });
      if (!recreate || info.targetsCurrent !== false || !info.running) continue; // not running: #start recreates it when stale
      if (this.inflight.has(id) || this.isBusy(id)) { out.deferred.push(id); continue; }
      await this.restart(id);
      out.restarted.push(id);
    }
    return out;
  }

  /**
   * Stop and start again: for a stuck harness. Running commands and an in-progress turn end; files and sessions are kept.
   * Resolves once the old container is stopped and the new start is under way: { done } settles when it is up. The caller
   * answers the user at that point, so a page that reloads next finds a start in flight and not a half-stopped container.
   */
  async restart(userId) {
    const info = await this.runner.info(userId);
    if (info?.running) await this.stop(userId, 'user_restart');
    this.#audit('sandbox.restart', userId);
    this.held.delete(userId);
    this.crashes.delete(userId);
    this.touch(userId);
    const done = this.ensure(userId, { explicit: true });
    done.catch(() => {}); // failures are reported through the status
    return { done };
  }

  /**
   * Bytes per account (all its sandboxes together), counting only the volumes that belong to it (the sandbox's id AND its volume key):
   * volumes left by another account that had the same id are not charged to this one, and a stale volume cannot get a new account
   * stopped for its predecessor's data.
   */
  async diskUsage() {
    return this.#byOwner(this.#attribute(await this.runner.diskUsage()));
  }

  /** Per sandbox: [{ userId: <sandbox id>, bytes }]. */
  #attribute(rows) {
    const by = new Map();
    for (const r of rows) if ((r.key ?? '') === this.volumeKeyOf(r.userId)) by.set(r.userId, (by.get(r.userId) ?? 0) + r.bytes);
    return [...by].map(([userId, bytes]) => ({ userId, bytes }));
  }

  /** Per sandbox rows to per user rows. A sandbox that no longer has an owner (deleted) is not charged to anybody. */
  #byOwner(rows) {
    const by = new Map();
    for (const { userId: id, bytes } of rows) {
      const owner = this.ownerOf(id);
      if (owner === null || owner === undefined) continue;
      by.set(owner, (by.get(owner) ?? 0) + bytes);
    }
    return [...by].map(([userId, bytes]) => ({ userId, bytes }));
  }

  /** The user's volumes in bytes, from a cache of the runner's answer (Docker computes sizes on demand, which is slow). */
  async #storageBytes(userId) {
    if (Date.now() - this.diskCache.at > 60_000) {
      try {
        const rows = this.#attribute(await this.runner.diskUsage());
        this.diskCache = { at: Date.now(), loaded: true, byUser: new Map(this.#byOwner(rows).map((u) => [u.userId, u.bytes])), bySandbox: new Map(rows.map((r) => [r.userId, r.bytes])) };
      } catch (e) {
        this.log(`storage usage: ${e.message}`);
        this.diskCache = { ...this.diskCache, at: Date.now() - 30_000 }; // try again in 30 s, keep what we had
      }
    }
    return userId === undefined ? null : (this.diskCache.byUser.get(userId) ?? null);
  }

  /**
   * Everything the usage panel shows for one user (`userId` owns tokens and storage; `sandboxId`, by default the same, is the sandbox whose state and run time are shown): model tokens, storage, time left in this run, the workspace state, any
   * model-access problem, and early warnings. Parts that cannot be known are null rather than guessed.
   */
  async limits(userId, sandboxId = userId) {
    const cfg = this.cfg;
    let tokens = null;
    if (this.llm) {
      try {
        tokens = shapeUsage(await this.llm.usage(userId));
      } catch (e) {
        this.log(`limits: usage lookup failed user=${userId}: ${e.message}`);
      }
    }
    const usedBytes = await this.#storageBytes(userId);
    const storage = usedBytes === null ? null : { usedBytes, limitBytes: cfg.maxDiskMb ? cfg.maxDiskMb * 1024 * 1024 : null };
    const startedAt = this.cache.get(sandboxId)?.startedAt;
    const started = startedAt ? Date.parse(startedAt) : NaN;
    const run = cfg.maxRunSeconds && Number.isFinite(started)
      ? { maxSeconds: cfg.maxRunSeconds, secondsLeft: Math.max(0, Math.round(cfg.maxRunSeconds - (Date.now() - started) / 1000)), startedAt }
      : null;
    return {
      workspace: { state: this.state(sandboxId) },
      // The limits as plain settings (not the user's own numbers), so the welcome screen can say what applies. 0 means no limit.
      policy: { idleSeconds: cfg.idleSeconds, maxBusySeconds: cfg.maxBusySeconds, maxRunSeconds: cfg.maxRunSeconds, maxDiskMb: cfg.maxDiskMb },
      tokens,
      storage,
      run,
      problem: usageProblem(tokens),
      warnings: [...this.#crashWarning(sandboxId), ...usageWarnings({ tokens, storage, run }, cfg)],
    };
  }

  /** For 15 minutes after an automatic restart, tell the user it happened (an empty list otherwise). */
  #crashWarning(userId) {
    const c = this.lastCrash.get(userId);
    if (!c || Date.now() - c.at > 15 * 60 * 1000 || !this.cache.has(userId)) return [];
    return [crashNotice({ oom: c.oom })];
  }

  /** True if the agent in this sandbox looked busy (model call or CPU use) within the last busySignalSeconds. */
  isBusy(userId) {
    const b = this.lastBusy.get(userId);
    return Boolean(b) && Date.now() - b.at <= this.cfg.busySignalSeconds * 1000;
  }

  /**
   * Update what we know about which running sandboxes are busy. Two signals, either is enough: the llm-proxy saw a
   * model request from the user in flight or recently, or the container's CPU use since the previous reap was above
   * busyCpuPercent of one CPU. Only sandboxes with no browser attached are sampled (the others cannot be stopped
   * for idleness anyway). A failing signal source is logged once and treated as "no signal", so the worst case is the
   * old behaviour (an idle sandbox is stopped).
   */
  async #sampleBusy(userIds) {
    if (!this.cfg.maxBusySeconds) return;
    const now = Date.now();
    let model = new Map();
    try {
      if (this.llm) model = new Map((await this.llm.activity()).users.map((u) => [u.userId, u]));
    } catch (e) {
      if (!this.signalWarned) this.log(`busy signal (llm-proxy activity) unavailable: ${e.message}`);
      this.signalWarned = true;
    }
    for (const userId of userIds) {
      const m = model.get(this.ownerOf(userId) ?? userId); // known gap: the proxy reports per user, so a user's other detached sandboxes look busy while one of theirs is
      if (m && (m.inflight > 0 || now - Date.parse(m.lastAt) <= this.cfg.busySignalSeconds * 1000)) {
        this.lastBusy.set(userId, { at: now, signal: 'model' });
      }
      try {
        const sample = await this.runner.activity(userId);
        const prev = this.cpuSample.get(userId);
        this.cpuSample.set(userId, { ns: sample.cpuNs, at: now });
        if (prev && sample.cpuNs !== null && now > prev.at) {
          const percent = ((sample.cpuNs - prev.ns) / ((now - prev.at) * 1e6)) * 100; // ns of CPU over ms of wall clock
          const alreadyModel = this.lastBusy.get(userId)?.at === now; // keep the model tag when both signals fire
          if (percent >= this.cfg.busyCpuPercent && !alreadyModel) this.lastBusy.set(userId, { at: now, signal: 'cpu' });
        }
      } catch (e) {
        if (!this.signalWarned) this.log(`busy signal (runner activity) unavailable: ${e.message}`);
        this.signalWarned = true;
      }
    }
  }

  /**
   * Stop running sandboxes that have no browser attached and no traffic for idleSeconds, unless their agent is busy:
   * a busy sandbox keeps running until maxBusySeconds after the user's last activity, then is stopped as "busy_cap".
   */
  async reap() {
    const list = await this.runner.list();
    await this.enforceLimits(list);
    const detached = list.filter((s) => s.running && !this.inflight.has(s.userId) && (this.sockets.get(s.userId) ?? 0) === 0).map((s) => s.userId);
    for (const id of detached) if (!this.lastSeen.has(id)) this.touch(id); // found after gateway restart
    await this.#sampleBusy(detached);
    const live = new Set(list.filter((s) => s.running).map((s) => s.userId));
    for (const id of [...this.cpuSample.keys(), ...this.lastBusy.keys(), ...this.keptBusy]) {
      if (!live.has(id)) { this.cpuSample.delete(id); this.lastBusy.delete(id); this.keptBusy.delete(id); }
    }
    for (const userId of detached) {
      if (Date.now() - this.lastSeen.get(userId) <= this.cfg.idleSeconds * 1000) { this.keptBusy.delete(userId); continue; }
      const sinceUser = Date.now() - this.lastSeen.get(userId);
      let by = 'idle';
      if (this.isBusy(userId)) {
        if (sinceUser <= this.cfg.maxBusySeconds * 1000) {
          if (!this.keptBusy.has(userId)) {
            this.keptBusy.add(userId);
            this.#audit('sandbox.kept_busy', userId, { signal: this.lastBusy.get(userId).signal, idleSeconds: Math.round(sinceUser / 1000) });
          }
          continue;
        }
        by = 'busy_cap';
      }
      const wasBusy = this.keptBusy.delete(userId);
      try {
        await this.stop(userId, by);
        // The agent was kept running for the user while they were away and has gone quiet: a hook for "your task finished".
        if (wasBusy && by === 'idle') this.#agentFinished(userId);
      } catch (e) {
        this.log(`reap ${userId}: ${e.message}`);
      }
    }
  }

  /** Tell whoever listens (the gateway's mail) that a kept-busy agent finished. Never lets a listener's failure reach the reaper. */
  #agentFinished(userId) {
    try {
      this.onAgentFinished?.(this.ownerOf(userId) ?? userId); // the mail is about the person, not the sandbox
    } catch (e) {
      this.log(`agent-finished listener: ${e.message}`);
    }
  }

  startReaper() {
    if (this.cfg.watchdogSeconds > 0) {
      const w = setInterval(() => this.watch().catch((e) => this.log(`watchdog: ${e.message}`)), this.cfg.watchdogSeconds * 1000);
      w.unref();
    }
    const t = setInterval(() => this.reap().catch((e) => this.log(`reap: ${e.message}`)), this.cfg.reapIntervalSeconds * 1000);
    t.unref();
    return t;
  }
}
