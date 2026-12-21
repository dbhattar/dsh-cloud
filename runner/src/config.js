import { secretProblem } from '../../common/secret.js';
/** Friendly name for the model picker: MODEL_DISPLAY_NAME, else a known friendly name for the default model, else none. */
function modelDisplayName(env) {
  const FRIENDLY = { 'openrouter/free': 'Free models (automatic)' };
  const name = env.MODEL_DISPLAY_NAME || FRIENDLY[env.DEFAULT_MODEL || 'openrouter/free'] || '';
  if (name && !/^[A-Za-z0-9][A-Za-z0-9 ._()+\/-]{0,59}$/.test(name)) throw new Error('MODEL_DISPLAY_NAME must be plain words (letters, digits, spaces and . _ ( ) + / -), at most 60 characters');
  return name;
}

/** A Docker log size such as 10m or 500k; anything else is an error rather than being passed on to the daemon. */
function logSize(value, fallback) {
  const v = value === undefined || value === '' ? fallback : value;
  if (!/^[1-9][0-9]{0,5}[kmg]$/.test(v)) throw new Error('SANDBOX_LOG_MAX_SIZE must look like 10m, 500k or 1g');
  return v;
}

export function loadConfig(env = process.env) {
  const publicUrl = env.PUBLIC_URL;
  if (!publicUrl) throw new Error('PUBLIC_URL is required (e.g. https://localhost/)');
  const url = new URL(publicUrl);
  const secret = env.RUNNER_SECRET || '';
  const problem = secretProblem(secret);
  if (problem) throw new Error(`RUNNER_SECRET ${problem}`);
  // gVisor by default, and plain runc only when the operator says so in words (docs/security-review.md, SEC-05). Sandboxes run commands
  // an AI wrote; under runc they share the host's kernel. An unset, empty or `runc` value used to be accepted silently, so a host
  // without gVisor ran every user's agent on the host kernel and the visible symptom was only a broken shell tool.
  const runtime = env.SANDBOX_RUNTIME ?? 'runsc';
  if (runtime && !/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(runtime)) throw new Error('SANDBOX_RUNTIME must be a runtime name such as runc or runsc');
  const allowInsecureRuntime = env.ALLOW_INSECURE_RUNTIME === 'true';
  if ((!runtime || runtime === 'runc') && !allowInsecureRuntime) {
    throw new Error(`refusing to start: SANDBOX_RUNTIME is ${runtime ? `"${runtime}"` : 'empty'}, which runs sandboxes on the host kernel. Use runsc (gVisor), or set ALLOW_INSECURE_RUNTIME=true for development on a machine with nothing to lose`);
  }
  const int = (k, d) => (env[k] === undefined || env[k] === '' ? d : Number.parseInt(env[k], 10));
  const artexEgressProxyUrl = (env.ARTEX_EGRESS_PROXY_URL || '').replace(/\/+$/, '');
  // Scan targets an ARTEX sandbox must be able to NAME (docs/research-artex.md, "Resolving the target"): exact lower-case DNS names only; wildcards, addresses
  // and anything else in the list are ignored here (the egress proxy reads the same list for its own purposes and checks it itself).
  const artexTargetHosts = [...new Set((env.ARTEX_TARGET_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h)))].sort().slice(0, 20);
  let artexEgressRole = '';
  if (artexEgressProxyUrl) {
    let u;
    try { u = new URL(artexEgressProxyUrl); } catch { throw new Error('ARTEX_EGRESS_PROXY_URL must be a URL such as http://egress-proxy-artex:3128'); }
    // The host name is the role the runner looks for (label dsh-cloud.role) and the DNS name it gives the proxy on an ARTEX sandbox's network.
    if (u.protocol !== 'http:' || !/^[a-z][a-z0-9-]{0,62}$/.test(u.hostname)) throw new Error('ARTEX_EGRESS_PROXY_URL must be http:// and a plain service name (for example http://egress-proxy-artex:3128)');
    artexEgressRole = u.hostname;
  }
  // The ARTEX kind's own egress proxy, one container per ARTEX sandbox (egress.js), made from the same image as the shared proxies. Its settings are the
  // operator's (the same variables the shared ARTEX proxy used to read); a changed one replaces every such proxy within a reconcile round.
  let artexProxy = null;
  if (artexEgressRole) {
    const image = env.EGRESS_PROXY_IMAGE || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,299}$/.test(image)) throw new Error('ARTEX_EGRESS_PROXY_URL needs EGRESS_PROXY_IMAGE: the image each ARTEX sandbox\'s own egress proxy runs');
    const uplink = env.EGRESS_UPLINK_NETWORK || 'dsh-sandboxes';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(uplink)) throw new Error('EGRESS_UPLINK_NETWORK must be a Docker network name');
    const list = (k) => {
      const v = (env[k] || '').split(',').map((h) => h.trim()).filter(Boolean).join(',');
      if (!/^[A-Za-z0-9.*,_-]*$/.test(v)) throw new Error(`${k} may hold only host names, addresses and * (comma separated)`);
      return v;
    };
    const whole = (k) => {
      const v = env[k] ?? '';
      if (v !== '' && !/^\d{1,9}$/.test(v)) throw new Error(`${k} must be a whole number`);
      return v;
    };
    const allow = [...new Set([...list('PENTEST_TARGET_HOST').split(','), ...list('ARTEX_EGRESS_ALLOW_HOSTS').split(',')].filter(Boolean))].join(',');
    const base = list('ARTEX_EGRESS_BASE_HOSTS');
    const ports = (env.ARTEX_EGRESS_ALLOWED_PORTS || '80,443').replace(/\s/g, '');
    if (!/^\d{1,5}(,\d{1,5})*$/.test(ports)) throw new Error('ARTEX_EGRESS_ALLOWED_PORTS must be port numbers separated by commas');
    const limits = { RATE_PER_SOURCE: 'EGRESS_RATE_PER_SOURCE', RATE_PER_DESTINATION: 'EGRESS_RATE_PER_DESTINATION', MAX_CONNECTIONS_PER_SOURCE: 'EGRESS_MAX_CONNECTIONS_PER_SOURCE', MAX_CONNECTIONS_PER_DESTINATION: 'EGRESS_MAX_CONNECTIONS_PER_DESTINATION', LIMIT_WAIT_SECONDS: 'EGRESS_LIMIT_WAIT_SECONDS' };
    artexProxy = {
      image, uplink,
      // The operator's scope (every ARTEX proxy gets it) and the rest of the environment; an account's verified domains are added to the scope per sandbox (egress.js).
      allow: allow ? allow.split(',') : [],
      env: ['EGRESS_SCOPE_STRICT=1', `ALLOWED_PORTS=${ports}`, ...(base ? [`EGRESS_BASE_HOSTS=${base}`] : []), ...Object.entries(limits).flatMap(([to, from]) => (whole(from) === '' ? [] : [`${to}=${whole(from)}`]))],
    };
  }
  return {
    port: int('PORT', 8090),
    secret,
    dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
    sandboxImage: env.SANDBOX_IMAGE || 'dsh-sandbox:latest',
    // The ARTEX kind of sandbox (sandbox-artex/, docs/research-artex.md): its image and its own limits. Its default memory is double the
    // harness's: ARTEX and its database measured about 160 MB idle and 660 MB after one browser page, before any real task.
    artexImage: env.ARTEX_SANDBOX_IMAGE || 'dsh-artex:latest',
    artexMemoryMb: int('ARTEX_MEMORY_MB', 2048),
    artexCpus: Number.parseFloat(env.ARTEX_CPUS || '2'),
    artexPids: int('ARTEX_PIDS', 512),
    // Containers (by `dsh-cloud.role` label) attached to every user network, under their role as DNS name.
    sharedRoles: (env.SHARED_ROLES ?? 'gateway,llm-proxy').split(',').map((r) => r.trim()).filter(Boolean),
    // Filtering forward proxy (a shared service under the same role name). Empty = sandboxes get no web access.
    egressProxyUrl: (env.EGRESS_PROXY_URL || '').replace(/\/+$/, ''),
    // The ARTEX kind's own egress proxy (a second instance of the same service, under its own role name). ARTEX sandboxes use ONLY this one: it is the
    // strict-scope instance, so a scan target is unreachable until the operator names it (docs/research-artex.md, "Egress policy"). Empty = ARTEX sandboxes
    // get no web access at all. Its role is attached to the networks of ARTEX sandboxes and to no other.
    artexEgressProxyUrl,
    artexEgressRole,
    artexProxy,
    artexTargetHosts,
    // Shared services attached only to the networks of one kind of sandbox, by kind id.
    kindRoles: artexEgressRole ? { artex: [artexEgressRole] } : {},
    reconcileSeconds: int('RECONCILE_SECONDS', 15),
    publicUrl: url.href,
    trustedHost: url.hostname,
    llmProxyUrl: (env.LLM_PROXY_URL || '').replace(/\/+$/, ''),
    defaultModel: env.DEFAULT_MODEL || 'openrouter/free',
    // What the model is called in the model picker. Empty = the catalog's own name. Plain words only (it goes into a YAML patch).
    modelDisplayName: modelDisplayName(env),
    // Most one model reply may produce, as the harness declares it. Without it the harness assumes 4096 for an unlisted model and cuts a long
    // file write off mid-call. Keep it at or below the llm-proxy's MAX_OUTPUT_TOKENS (16384), which clamps anyway.
    modelMaxOutputTokens: int('MODEL_MAX_OUTPUT_TOKENS', 16384),
    showHarnessSignIn: env.SHOW_HARNESS_SIGN_IN === 'true',
    sandboxMemoryMb: int('SANDBOX_MEMORY_MB', 1024),
    sandboxCpus: Number.parseFloat(env.SANDBOX_CPUS || '1'),
    sandboxPids: int('SANDBOX_PIDS', 256),
    sandboxTmpMb: int('SANDBOX_TMP_MB', 256),
    sandboxNofile: int('SANDBOX_NOFILE', 4096),
    // What a sandbox's own console output may keep on the host (the container log): without a bound, a process printing in a loop fills
    // the host's disk, outside every volume quota (SEC-07).
    sandboxLogMaxSize: logSize(env.SANDBOX_LOG_MAX_SIZE, '10m'),
    sandboxLogMaxFiles: int('SANDBOX_LOG_MAX_FILES', 3),
    // OCI runtime for sandboxes: 'runc' for dev; 'runsc' (gVisor) in production. Empty = daemon default.
    sandboxRuntime: runtime,
    allowInsecureRuntime,
  };
}

/**
 * A warning to log at startup when sandboxes will run under plain runc (or the daemon default, usually runc), or null.
 * Under runc the harness's shell tool cannot work: user namespaces are denied, so bubblewrap fails, and the Landlock
 * launcher is not in the image, so the harness refuses to run commands unconfined. gVisor (runsc) is what works.
 */
export function runtimeWarning(cfg) {
  if (cfg.sandboxRuntime && cfg.sandboxRuntime !== 'runc') return null;
  return 'INSECURE: sandbox runtime is runc (ALLOW_INSECURE_RUNTIME=true): sandboxes share the host kernel, and the agent\'s shell tool will not work in them (the harness refuses to run commands unconfined). '
    + 'Development only. Set SANDBOX_RUNTIME=runsc on a Docker host with gVisor registered (scripts/restart.sh picks it automatically; scripts/lima/setup.sh --stack for a Mac).';
}
