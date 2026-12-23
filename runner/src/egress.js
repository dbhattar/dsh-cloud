import { createHash } from 'node:crypto';
import { isScanSandboxId } from '../../common/scan-ids.js';

/** Label on a dedicated ARTEX egress proxy container: the sandbox id whose network it serves. Deliberately not `dsh-cloud.role` (that would make every network attach it) and not `dsh-cloud.user` (that lists it as a sandbox). */
export const EGRESS_FOR_LABEL = 'dsh-cloud.egress-for';
/** Label holding a hash of what the proxy was created with, so a changed setting replaces it. */
export const EGRESS_HASH_LABEL = 'dsh-cloud.egress-hash';

/** Label holding the account's own hosts (verified domains) that were added to the operator's scope, comma separated and sorted. */
export const EGRESS_EXTRA_LABEL = 'dsh-cloud.egress-extra';

export const proxyName = (sandboxId) => `dsh-egx-${sandboxId}`;

/**
 * The container spec of the egress proxy dedicated to one ARTEX sandbox (docs/design-verified-domains.md, stage 2): the same image the shared proxies
 * run, strict scope, the operator's base list, on the uplink network (which has internet) now and on the sandbox's own network after, under the
 * ARTEX proxy's service name. Hardened like every long-running service in the compose file: no capabilities, no new privileges, a read-only root.
 * The environment is the runner's configuration plus `extraHosts`, an account's own verified domains, which the gateway sends and the runner checks
 * as exact lower-case host names (server.js) before they get here; nothing else a request says reaches it.
 */
export function buildProxySpec(cfg, sandboxId, extraHosts = []) {
  const p = cfg.artexProxy;
  const extra = [...new Set(extraHosts)].sort();
  // A scan instance (common/scan-ids.js) is allowed its one host and the base list only, never the operator's own targets and allowed hosts.
  const allow = [...new Set([...(isScanSandboxId(sandboxId) ? [] : p.allow), ...extra])];
  const env = [...p.env, ...(allow.length ? [`EGRESS_ALLOW_HOSTS=${allow.join(',')}`] : [])].sort();
  const hash = createHash('sha256').update(JSON.stringify([p.image, env])).digest('hex').slice(0, 16);
  return {
    hash,
    spec: {
      Image: p.image,
      Env: env,
      Labels: { [EGRESS_FOR_LABEL]: String(sandboxId), [EGRESS_HASH_LABEL]: hash, [EGRESS_EXTRA_LABEL]: extra.join(',') },
      HostConfig: {
        NetworkMode: p.uplink,
        Memory: 512 * 1024 * 1024,
        MemorySwap: 512 * 1024 * 1024,
        PidsLimit: 512,
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=16m' },
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        RestartPolicy: { Name: 'no' },
        LogConfig: { Type: 'local', Config: { 'max-size': '20m', 'max-file': '5' } },
      },
    },
  };
}
