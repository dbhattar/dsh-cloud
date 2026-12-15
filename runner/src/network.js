/** Label on user networks, and on the containers that must be attached to every one of them. */
export const NET_LABEL = 'dsh-cloud.user';
export const ROLE_LABEL = 'dsh-cloud.role';
/** Label on the network of a sandbox that is not the default kind: which kind's extra shared services (cfg.kindRoles) it gets. */
export const NET_KIND_LABEL = 'dsh-cloud.net-kind';
const DEFAULT_KIND = 'dsh';
/**
 * Shared services a kind's network must NOT have, whatever else is configured. An ARTEX sandbox runs autonomous tools that can set any proxy
 * variable they like, so the open egress proxy must not be reachable from its network at all: its only web access is its own strict proxy
 * (cfg.kindRoles), or none. Holding this here, not in the sandbox's environment, is what makes it a boundary.
 */
export const ROLES_WITHOUT = Object.freeze({ artex: Object.freeze(['egress-proxy']) });

export const networkName = (userId) => `dsh-net-${userId}`;

const toInt = (ip) => ip.split('.').reduce((n, o) => ((n << 8) | Number(o)) >>> 0, 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/**
 * Fixed address for the shared service at `index` (its position in the configured roles): the top usable
 * addresses of the subnet, counting down. Docker hands out dynamic addresses from the bottom, so a sandbox
 * never lands on one, whatever order things were attached in. null if the subnet is not IPv4 or too small.
 */
export function pinnedAddress(subnet, index) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(subnet ?? '');
  if (!m || Number(m[2]) > 29) return null; // fewer than 8 addresses: no room for a sandbox plus services
  const size = 2 ** (32 - Number(m[2]));
  return toIp((toInt(m[1]) + size - 2 - index) >>> 0);
}

const subnetOf = (net) => net?.IPAM?.Config?.find((c) => c.Subnet && !c.Subnet.includes(':'))?.Subnet ?? null;

/**
 * One internal network per user: the sandbox, the gateway and the llm-proxy share it, so sandboxes
 * cannot see each other and have no route off the host. The shared services are found by their
 * `dsh-cloud.role` label (their container ids change whenever compose recreates them) and are
 * re-attached whenever that happens.
 *
 * Each shared service gets a fixed address on every user network, and the sandbox is given those as
 * `ExtraHosts`. gVisor sandboxes cannot use Docker's embedded DNS (127.0.0.11), so names must come from
 * /etc/hosts; fixed addresses keep those entries valid when a service is recreated.
 */
export class Networks {
  constructor({ docker, cfg, log = console.log }) {
    this.docker = docker;
    this.roles = cfg.sharedRoles;
    this.kindRoles = cfg.kindRoles ?? {}; // kind id -> roles attached only to that kind's networks, after the shared ones
    this.log = log;
  }

  /** The shared services a sandbox of this kind's network gets: the common ones minus those the kind must not have, then the kind's own (own-property lookups only). */
  rolesFor(kind) {
    const without = Object.hasOwn(ROLES_WITHOUT, kind) ? ROLES_WITHOUT[kind] : [];
    return [...this.roles.filter((r) => !without.includes(r)), ...(Object.hasOwn(this.kindRoles, kind) ? this.kindRoles[kind] : [])];
  }
  /** The shared roles that must be absent from a network of this kind. */
  withoutFor(kind) {
    return (Object.hasOwn(ROLES_WITHOUT, kind) ? ROLES_WITHOUT[kind] : []).filter((r) => this.roles.includes(r));
  }

  /** Create the user's network if missing and attach the shared services. Returns { role: address } for ExtraHosts. */
  async ensure(userId, kind = DEFAULT_KIND) {
    const name = networkName(userId);
    let net = await this.docker.inspectNetwork(name);
    if (!net) {
      await this.docker.createInternalNetwork(name, { [NET_LABEL]: String(userId), ...(kind === DEFAULT_KIND ? {} : { [NET_KIND_LABEL]: kind }) });
      this.log(`created network ${name}`);
      net = await this.docker.inspectNetwork(name);
    }
    await this.attachShared(name, kind);
    return this.addresses(net, kind);
  }

  /** { role: fixed address } for a network; empty if its subnet cannot hold them. */
  addresses(net, kind = net?.Labels?.[NET_KIND_LABEL] ?? DEFAULT_KIND) {
    const subnet = subnetOf(net);
    const out = {};
    this.rolesFor(kind).forEach((role, i) => {
      const ip = pinnedAddress(subnet, i);
      if (ip) out[role] = ip;
    });
    return out;
  }

  /** Attach each shared service to the network, with its role as a DNS alias. Skips ones already attached. */
  async attachShared(name, kind) {
    const net = await this.docker.inspectNetwork(name);
    if (!net) return;
    kind ??= net.Labels?.[NET_KIND_LABEL] ?? DEFAULT_KIND; // a network made before kinds, or a caller that does not know, is read from its label
    const fixed = this.addresses(net, kind);
    // First take away what this kind must not have (an ARTEX network made before this rule has the open egress proxy), which also frees its address.
    for (const role of this.withoutFor(kind)) {
      for (const c of await this.docker.list(`${ROLE_LABEL}=${role}`)) {
        if (net.Containers?.[c.Id]) {
          await this.docker.disconnect(name, c.Id);
          this.log(`detached ${role} from ${name}: not available to ${kind} sandboxes`);
        }
      }
    }
    for (const role of this.rolesFor(kind)) {
      const found = (await this.docker.list(`${ROLE_LABEL}=${role}`)).filter((c) => c.State === 'running');
      if (!found.length) this.log(`no running container with role ${role}; it cannot reach ${name}`);
      for (const c of found) {
        const current = net.Containers?.[c.Id]?.IPv4Address?.split('/')[0];
        if (current && (!fixed[role] || current === fixed[role])) continue; // attached, at the right address
        if (current) {
          // Attached earlier at a dynamic address (before addresses were pinned): move it.
          await this.docker.disconnect(name, c.Id);
          this.log(`moving ${role} on ${name} from ${current} to ${fixed[role]}`);
        }
        await this.docker.connect(name, c.Id, { aliases: [role], ipv4: fixed[role] });
        this.log(`attached ${role} to ${name}${fixed[role] ? ` at ${fixed[role]}` : ''}`);
      }
    }
  }

  /** Re-attach the shared services to every user network (after the gateway or llm-proxy was recreated). */
  async reconcile() {
    for (const n of await this.docker.listNetworks(NET_LABEL)) await this.attachShared(n.Name);
  }

  /** Remove the user's network (its sandbox container must already be gone). */
  async remove(userId) {
    const name = networkName(userId);
    const net = await this.docker.inspectNetwork(name);
    if (!net) return;
    for (const id of Object.keys(net.Containers ?? {})) await this.docker.disconnect(name, id);
    await this.docker.removeNetwork(name);
    this.log(`removed network ${name}`);
  }

  startReconciler(seconds) {
    const t = setInterval(() => this.reconcile().catch((e) => this.log(`reconcile: ${e.message}`)), seconds * 1000);
    t.unref();
    return t;
  }
}
