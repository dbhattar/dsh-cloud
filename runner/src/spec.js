/** Container label holding the owning user's id. */
export const LABEL = 'dsh-cloud.user';
/** Marks containers created with a per-user proxy token. Older ones may carry the real key in their env. */
export const LLM_LABEL = 'dsh-cloud.llm';
export const LLM_LABEL_VALUE = 'proxy-v1';

import { networkName } from './network.js';
import { DEFAULT_KIND } from '../../common/kinds.js';
import { SPEC_KINDS } from './kinds.js';

export const containerName = (userId) => `dsh-sbx-${userId}`;

/** Container label holding the account's volume key (absent for accounts that predate keys). */
export const VOLUME_KEY_LABEL = 'dsh-cloud.vkey';
/** 16 lower-case hex characters, made by the gateway when the account is created. */
export const VOLUME_KEY = /^[0-9a-f]{16}$/;
/** Container label holding the sandbox's kind. Left off for the default kind, so containers made before kinds existed already match. */
export const KIND_LABEL = 'dsh-cloud.kind';
/** Container label holding the scan targets whose names were put in an ARTEX sandbox's /etc/hosts when it was made (comma-separated, sorted). */
export const TARGETS_LABEL = 'dsh-cloud.targets';

/**
 * The two volume names of an account. The user id alone is not a safe name: ids start at 1 again on a new or older database, and
 * `dsh-ws-1` would then hold the previous owner of id 1's files and credentials for whoever is user 1 now (docs/security-review.md,
 * SEC-09). A key made when the account was created, and stored only in the gateway's database, is part of the name. Accounts that
 * predate keys keep the old names (`volumeKey` empty).
 */
export const volumeNames = (userId, volumeKey = '') => {
  const suffix = volumeKey ? `${userId}-${volumeKey}` : String(userId);
  return { data: `dsh-data-${suffix}`, ws: `dsh-ws-${suffix}` };
};

/**
 * The one container spec the runner will create. It takes a sandbox id, that sandbox's llm-proxy token, its volume key and its kind
 * and nothing else, so no caller can add binds, capabilities, devices or privileged mode. `hosts` is { name: address } computed by
 * the runner for the shared services (see Networks). `targetHosts` is the scan targets of an ARTEX sandbox (the operator's and its account's own verified domains). The kind chooses the image, environment, mount points and resource limits
 * (runner/src/kinds.js); the hardening below is the same for every kind and is not something a kind can switch off.
 */
export function buildSpec(cfg, userId, llmToken, hosts = {}, volumeKey = '', kind = DEFAULT_KIND, kinds = SPEC_KINDS, targetHosts = cfg.artexTargetHosts) {
  const k = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined; // own entries only: `__proto__` is not a kind
  if (!k) throw new Error(`unknown sandbox kind: ${kind}`);
  const vol = volumeNames(userId, volumeKey);
  const lim = k.limits(cfg);
  return {
    Image: k.image(cfg),
    Env: k.env(cfg, { llmToken }),
    Labels: { [LABEL]: String(userId), ...(llmToken ? { [LLM_LABEL]: LLM_LABEL_VALUE } : {}), ...(volumeKey ? { [VOLUME_KEY_LABEL]: volumeKey } : {}), ...(kind !== DEFAULT_KIND ? { [KIND_LABEL]: kind } : {}), ...(kind === 'artex' && targetHosts?.length ? { [TARGETS_LABEL]: targetHosts.join(',') } : {}) },
    HostConfig: {
      Binds: [`${vol.data}:${k.mounts.data}`, `${vol.ws}:${k.mounts.ws}`],
      NetworkMode: networkName(userId),
      // Names of the shared services, from /etc/hosts: gVisor sandboxes cannot use Docker's embedded DNS.
      ExtraHosts: Object.entries(hosts).map(([name, ip]) => `${name}:${ip}`),
      Memory: lim.memoryMb * 1024 * 1024,
      MemorySwap: lim.memoryMb * 1024 * 1024, // equal to Memory: no swap, so the limit is real
      NanoCpus: Math.round(lim.cpus * 1e9),
      PidsLimit: lim.pids,
      // Per-process cap only. A nproc ulimit would be counted per host UID, shared by every sandbox
      // (they all run as the same image user), so PidsLimit is what bounds processes per container.
      Ulimits: [{ Name: 'nofile', Soft: lim.nofile, Hard: lim.nofile }],
      ReadonlyRootfs: true, // only the two volumes and the tmpfs below are writable
      // `exec` is required: Docker mounts tmpfs noexec by default, and the harness dlopen()s its native binding from /tmp.
      Tmpfs: { '/tmp': `rw,exec,nosuid,nodev,size=${lim.tmpMb}m` },
      CapDrop: ['ALL'],
      // No seccomp entry on purpose: Docker applies its default profile. Never add `seccomp=unconfined`.
      SecurityOpt: ['no-new-privileges'],
      ...(cfg.sandboxRuntime ? { Runtime: cfg.sandboxRuntime } : {}),
      RestartPolicy: { Name: 'no' },
      // Bounded and rotated: the daemon's default keeps every byte a container prints, on the host's disk, outside every volume quota.
      LogConfig: { Type: 'local', Config: { 'max-size': cfg.sandboxLogMaxSize, 'max-file': String(cfg.sandboxLogMaxFiles) } },
    },
  };
}
