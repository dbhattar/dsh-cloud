import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Networks, networkName } from './network.js';
import { KIND_LABEL, LABEL, LLM_LABEL, LLM_LABEL_VALUE, TARGETS_LABEL, VOLUME_KEY, VOLUME_KEY_LABEL, buildSpec, containerName, volumeNames } from './spec.js';
import { SPEC_KINDS } from './kinds.js';
import { DEFAULT_KIND, isKind } from '../../common/kinds.js';
import { isCleanHostname } from '../../common/hostname.js';
import { isScanSandboxId } from '../../common/scan-ids.js';

const USER_ID = /^[1-9][0-9]{0,15}$/;
const LLM_TOKEN = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_BODY = 4096;
/** Most of an account's own hosts a sandbox's proxy takes (the gateway holds the same number as its per-account cap on domains). */
const MAX_EGRESS_HOSTS = 10;

/** The account's own hosts as the runner will use them: a list of exact lower-case host names, no duplicates, sorted; anything else is a 400. */
function cleanHosts(value) {
  if (!Array.isArray(value) || value.length > MAX_EGRESS_HOSTS || !value.every((h) => typeof h === 'string' && isCleanHostname(h))) throw new HttpError(400, 'invalid egressHosts');
  return [...new Set(value)].sort();
}
/**
 * The sorted union that an ARTEX sandbox's scan targets are: the operator's and the account's. A scan instance (an id in the scan range, common/scan-ids.js)
 * gets only its own one host: the operator's targets are for the operator's and the accounts' own ARTEX sandboxes, not for a stranger's scan.
 */
const targetList = (cfg, own, id) => [...new Set([...(isScanSandboxId(id) ? [] : cfg.artexTargetHosts), ...own])].sort();
/** A scan instance is an ARTEX container with exactly one host reachable: anything else asked for an id in the scan range is a 400. */
function checkScanInstance(id, kind, own) {
  if (!isScanSandboxId(id)) return;
  if (kind !== 'artex') throw new HttpError(400, 'a scan instance is an ARTEX sandbox');
  if (own.length !== 1) throw new HttpError(400, 'a scan instance reaches exactly one host');
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorized(req, secret) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

/**
 * Narrow sandbox API on the control network (all but /healthz need `Authorization: Bearer RUNNER_SECRET`):
 *   GET    /v1/sandboxes              [{ userId, running, kind }]
 *   GET    /v1/sandboxes/:id          { running, startedAt, llmManaged, volumeKey, kind, exitCode, oomKilled } or 404
 *   PUT    /v1/sandboxes/:id/egress   { hosts } set an ARTEX sandbox's own hosts (verified domains) on its egress proxy now; 404 if it has no network
 *   POST   /v1/sandboxes/:id          { llmToken?, volumeKey?, kind?, egressHosts? } create (409 if it exists); volumeKey is part of the volume names;
 *                                     kind (default dsh) must be a registered kind (runner/src/kinds.js), else 400
 *   POST   /v1/sandboxes/:id/start    204; 409 { error: 'stale_network' } if its network was recreated
 *   POST   /v1/sandboxes/:id/stop     204
 *   GET    /v1/sandboxes/:id/activity { cpuNs, memBytes } cumulative CPU time and memory of the running container
 *   DELETE /v1/sandboxes/:id          remove the container, keep the volumes; ?network=1 also its network; ?volumes=1[&volumeKey=<16 hex>]
 *                                     also its two volumes (the data is gone for good: this is how a sandbox is deleted)
 *   GET    /v1/sandboxes/:id/logs     { logs } (?tail=N, max 500)
 */
/** An IPv4 address that is neither this host nor a private, link-local or shared range: the only kind a scan target's name may be pinned to. */
export function isPublicV4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0))) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}
const resolveV4 = async (name) => (await lookup(name, { family: 4 })).address;

/**
 * { name: address } for the scan targets of an ARTEX sandbox, resolved here on the host side. ARTEX checks that a target resolves before it will use any
 * tool, through Docker's own resolver, which has no way out of an internal network; a fixed /etc/hosts line satisfies that check and opens no path (the
 * traffic still goes through the ARTEX egress proxy, which resolves the name itself). A name that does not resolve, or resolves to a private address, is left out.
 */
export async function resolveTargets(names, resolve, log) {
  const out = {};
  for (const name of names) {
    try {
      const ip = await resolve(name);
      if (isPublicV4(ip)) out[name] = ip; else log(`scan target ${name} resolved to ${ip}, which is not a public address: not added`);
    } catch (e) {
      log(`scan target ${name} did not resolve (${e.code ?? e.message}): not added`);
    }
  }
  return out;
}

export function createRunner({ cfg, docker, log = console.log, networks = new Networks({ docker, cfg, log }), kinds = SPEC_KINDS, resolve = resolveV4 }) {
  /**
   * Whether a container runs the image this runner would create a new one from. It compares image ids, not names: a tag that was rebuilt (a
   * local dev image) names a new id, and a digest reference names exactly one. True when it cannot tell (the container record carries no image
   * id, the kind is unknown, the daemon does not have the configured image yet, or the lookup failed): a status call never fails on this and a
   * sandbox is never recreated on a guess.
   */
  async function imageIsCurrent(info) {
    const have = info.Image;
    const kind = info.Config?.Labels?.[KIND_LABEL] ?? DEFAULT_KIND;
    const k = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
    if (typeof have !== 'string' || !have || !k) return true;
    try {
      const want = await docker.imageId(k.image(cfg));
      return want === null || want === have;
    } catch (e) {
      log(`could not read the configured image: ${e.message}`);
      return true;
    }
  }

  async function route(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['v1','sandboxes',id?,action?]
    if (parts[0] === 'v1' && parts[1] === 'usage' && parts.length === 2) {
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      // Bytes per account across its two volumes (dsh-data-<id>[-<key>] and dsh-ws-<id>[-<key>]), one row per (id, key): after a reset
      // database two accounts can have the same id with different keys, and each must be charged only for its own volumes.
      const bytes = new Map();
      for (const v of await docker.volumes()) {
        const m = /^dsh-(?:data|ws)-(\d{1,9})(?:-([0-9a-f]{16}))?$/.exec(v.Name);
        if (!m || !(v.Size >= 0)) continue;
        const k = `${m[1]}|${m[2] ?? ''}`;
        bytes.set(k, (bytes.get(k) ?? 0) + v.Size);
      }
      return json(res, 200, [...bytes].map(([k, b]) => { const [id, key] = k.split('|'); return { userId: Number(id), key, bytes: b }; }));
    }
    if (parts[0] !== 'v1' || parts[1] !== 'sandboxes') throw new HttpError(404, 'not found');
    const [, , id, action] = parts;
    const method = req.method;

    if (id === undefined) {
      if (method !== 'GET') throw new HttpError(405, 'method not allowed');
      const list = await docker.list(LABEL);
      return json(res, 200, list.map((c) => ({ userId: Number(c.Labels[LABEL]), running: c.State === 'running', kind: c.Labels[KIND_LABEL] ?? DEFAULT_KIND })));
    }
    if (!USER_ID.test(id)) throw new HttpError(400, 'invalid user id');
    const name = containerName(id);

    if (action === undefined && method === 'GET') {
      const info = await docker.inspect(name);
      if (!info) throw new HttpError(404, 'no such sandbox');
      const own = cleanHosts((url.searchParams.get('egressHosts') ?? '').split(',').filter(Boolean));
      return json(res, 200, {
        running: Boolean(info.State?.Running),
        startedAt: info.State?.StartedAt ?? null,
        // Why it is not running, for the gateway's crash watchdog (null while running).
        exitCode: info.State?.Running ? null : (info.State?.ExitCode ?? null),
        oomKilled: Boolean(info.State?.OOMKilled),
        llmManaged: info.Config?.Labels?.[LLM_LABEL] === LLM_LABEL_VALUE,
        // Which account's volumes this container mounts (empty for one that predates keys); the gateway recreates a container whose key is not the account's.
        volumeKey: info.Config?.Labels?.[VOLUME_KEY_LABEL] ?? '',
        // Which kind of sandbox this container is (a container made before kinds existed has no label and is the default kind).
        kind: info.Config?.Labels?.[KIND_LABEL] ?? DEFAULT_KIND,
        // False for an ARTEX container made before its scan targets were configured (or with other ones): the gateway recreates it, volumes kept.
        // ?egressHosts=a,b is the account's own hosts, which the gateway holds: they are scan targets too.
        // False when the container was made from an image other than the one this runner would use now (a new release of the sandbox image: for
        // ARTEX, ARTEX_SANDBOX_IMAGE changed). The gateway recreates a stopped one, volumes kept, so its next start runs the new image.
        imageCurrent: await imageIsCurrent(info),
        targetsCurrent: (info.Config?.Labels?.[KIND_LABEL] ?? DEFAULT_KIND) !== 'artex' || (info.Config?.Labels?.[TARGETS_LABEL] ?? '') === targetList(cfg, own, id).join(','),
      });
    }
    if (action === undefined && method === 'POST') {
      const { llmToken, volumeKey = '', kind = DEFAULT_KIND, egressHosts = [] } = await readJson(req);
      if (!isKind(kind, kinds)) throw new HttpError(400, 'invalid kind'); // before anything is created
      const own = cleanHosts(egressHosts);
      if (own.length && kind !== 'artex') throw new HttpError(400, 'egressHosts is only for ARTEX sandboxes');
      checkScanInstance(id, kind, own);
      if (volumeKey !== '' && !(typeof volumeKey === 'string' && VOLUME_KEY.test(volumeKey))) throw new HttpError(400, 'invalid volumeKey');
      if (llmToken !== undefined && !(typeof llmToken === 'string' && LLM_TOKEN.test(llmToken))) {
        throw new HttpError(400, 'invalid llmToken');
      }
      if (llmToken && !cfg.llmProxyUrl) throw new HttpError(400, 'llm proxy is not configured');
      if (await docker.inspect(name)) throw new HttpError(409, 'sandbox already exists');
      const shared = await networks.ensure(id, kind, kind === 'artex' ? own : undefined);
      const wanted = kind === 'artex' ? targetList(cfg, own, id) : [];
      const targets = wanted.length ? await resolveTargets(wanted, resolve, log) : {};
      const hosts = { ...targets, ...shared }; // a shared service's name always wins
      await docker.create(name, buildSpec(cfg, id, llmToken, hosts, volumeKey, kind, kinds, wanted));
      // Trust what the daemon made, not what was asked for: a daemon that quietly substitutes another runtime would leave every
      // sandbox on the host kernel. A mismatch removes the container and refuses.
      const made = await docker.inspect(name);
      if (cfg.sandboxRuntime && made && made.HostConfig?.Runtime !== cfg.sandboxRuntime) {
        await docker.remove(name);
        log(`refused sandbox ${id}: created with runtime "${made.HostConfig?.Runtime}", expected "${cfg.sandboxRuntime}"`);
        throw new HttpError(500, 'sandbox runtime mismatch');
      }
      log(`created sandbox ${id}`);
      return json(res, 201, {});
    }
    if (action === undefined && method === 'DELETE') {
      const wipe = url.searchParams.get('volumes') === '1';
      const key = url.searchParams.get('volumeKey') ?? '';
      if (wipe && key && !/^[0-9a-f]{16}$/.test(key)) throw new HttpError(400, 'bad volumeKey'); // before anything is removed
      await docker.remove(name);
      // ?network=1 also removes the user's network (when their data is deleted); plain DELETE keeps it.
      if (url.searchParams.get('network') === '1') await networks.remove(id);
      if (wipe) {
        const v = volumeNames(id, key);
        await docker.removeVolume(v.data);
        await docker.removeVolume(v.ws);
        log(`removed volumes of sandbox ${id}`);
      }
      log(`removed sandbox ${id}`);
      return json(res, 204);
    }
    if (action === 'start' && method === 'POST') {
      try {
        // The gateway or llm-proxy may have been recreated. The container knows its kind even when its network predates the kind label.
        await networks.attachShared(networkName(id), (await docker.inspect(name))?.Config?.Labels?.[KIND_LABEL] ?? DEFAULT_KIND);
        await docker.start(name);
      } catch (e) {
        // The container is pinned to a network ID that no longer exists (stack brought down and up).
        if (/network .* not found/.test(e.message)) throw new HttpError(409, 'stale_network');
        throw e;
      }
      return json(res, 204);
    }
    if (action === 'egress' && method === 'PUT') {
      const { hosts } = await readJson(req);
      const own = cleanHosts(hosts); // before anything is touched
      const info = await docker.inspect(name);
      if (!info) throw new HttpError(404, 'no such sandbox');
      if ((info.Config?.Labels?.[KIND_LABEL] ?? DEFAULT_KIND) !== 'artex') throw new HttpError(400, 'only an ARTEX sandbox has an egress proxy of its own');
      checkScanInstance(id, 'artex', own);
      if (!(await networks.setProxyHosts(id, own))) throw new HttpError(404, 'no network yet');
      return json(res, 204);
    }
    if (action === 'stop' && method === 'POST') {
      await docker.stop(name);
      log(`stopped sandbox ${id}`);
      return json(res, 204);
    }
    if (action === 'activity' && method === 'GET') {
      // Cumulative CPU time of the container; the gateway differences two samples to see whether it is busy.
      const sample = await docker.stats(name);
      if (!sample) throw new HttpError(404, 'no such sandbox');
      return json(res, 200, sample);
    }
    if (action === 'logs' && method === 'GET') {
      const tail = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get('tail') ?? '100', 10) || 100));
      return json(res, 200, { logs: await docker.logs(name, tail) });
    }
    throw new HttpError(404, 'not found');
  }

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://x'); // inside the guard: an invalid target must be a 400, not the end of the process
    } catch {
      return json(res, 400, { error: 'bad request' });
    }
    try {
      if (url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (!authorized(req, cfg.secret)) throw new HttpError(401, 'unauthorized');
      await route(req, res, url);
    } catch (e) {
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      log(`runner error ${req.method} ${url.pathname}: ${e.message}`);
      json(res, 502, { error: 'docker request failed' });
    }
  });
}

function json(res, status, body) {
  if (status === 204) return res.writeHead(204).end();
  const data = JSON.stringify(body ?? {});
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }).end(data);
}
