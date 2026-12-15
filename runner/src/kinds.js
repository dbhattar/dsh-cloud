import { DEFAULT_KIND } from '../../common/kinds.js';

/**
 * Web access goes through the egress proxy only. NODE_USE_ENV_PROXY makes Node's own fetch/http honour the
 * variables; the internal services are listed in NO_PROXY so model traffic never detours through the proxy.
 */
export function proxyEnv(cfg, proxyUrl = cfg.egressProxyUrl) {
  if (!proxyUrl) return [];
  const noProxy = ['localhost', '127.0.0.1', ...cfg.sharedRoles.filter((r) => r !== 'egress-proxy')].join(',');
  return [
    `HTTP_PROXY=${proxyUrl}`, `HTTPS_PROXY=${proxyUrl}`,
    `http_proxy=${proxyUrl}`, `https_proxy=${proxyUrl}`,
    `NO_PROXY=${noProxy}`, `no_proxy=${noProxy}`,
    'NODE_USE_ENV_PROXY=1',
  ];
}

/**
 * What the runner builds for each kind of sandbox (the shared part, id and label, is in common/kinds.js). A kind supplies only these:
 *   image(cfg)           the image to run
 *   env(cfg, { llmToken })  the environment, as KEY=value strings
 *   mounts               where its two volumes (data, workspace) are mounted in the container
 *   limits(cfg)          memory (MB), CPUs, processes, /tmp size (MB) and open files
 * Everything else about the container (read-only root, dropped capabilities, no new privileges, the runtime, the network, the log cap,
 * the volume names) is the same for every kind and lives in buildSpec, where no kind can change it.
 */
export const SPEC_KINDS = Object.freeze({
  [DEFAULT_KIND]: Object.freeze({
    image: (cfg) => cfg.sandboxImage,
    env: (cfg, { llmToken }) => [
      `DSH_PUBLIC_URL=${cfg.publicUrl}`,
      `DSH_TRUSTED_HOST=${cfg.trustedHost}`,
      ...(llmToken ? [`LLM_PROXY_TOKEN=${llmToken}`, `LLM_BASE_URL=${cfg.llmProxyUrl}/v1`] : []),
      `DSH_DEFAULT_MODEL=${cfg.defaultModel}`,
      ...(cfg.modelDisplayName ? [`DSH_MODEL_NAME=${cfg.modelDisplayName}`] : []),
      `DSH_MODEL_MAX_TOKENS=${cfg.modelMaxOutputTokens}`,
      `DSH_SHOW_SIGN_IN=${cfg.showHarnessSignIn}`,
      ...proxyEnv(cfg),
    ],
    mounts: Object.freeze({ data: '/data/dsh', ws: '/workspace' }),
    limits: (cfg) => ({ memoryMb: cfg.sandboxMemoryMb, cpus: cfg.sandboxCpus, pids: cfg.sandboxPids, tmpMb: cfg.sandboxTmpMb, nofile: cfg.sandboxNofile }),
  }),
  // ARTEX (sandbox-artex/): one container with its own database. Its model settings point at the llm-proxy as an OpenAI-compatible endpoint
  // with this sandbox's token, so it needs no key of its own and is metered like the harness. The proxy's address is private, which ARTEX
  // refuses to contact for its model list unless it is named (ARTEX_LLM_PRIVATE_ENDPOINTS). Web traffic goes through the ARTEX egress
  // proxy ONLY, never the harness's: a strict-scope instance that reaches the base list and whatever hosts the operator allowed. With no
  // ARTEX_EGRESS_PROXY_URL set an ARTEX sandbox has no web access at all (docs/research-artex.md, "Egress policy").
  artex: Object.freeze({
    image: (cfg) => cfg.artexImage,
    env: (cfg, { llmToken }) => [
      ...(llmToken ? [
        'ARTEX_LLM_PROVIDER=openai', `ARTEX_LLM_BASE_URL=${cfg.llmProxyUrl}/v1`, `OPENAI_API_KEY=${llmToken}`, `ARTEX_LLM_MODEL=${cfg.defaultModel}`,
        `ARTEX_LLM_PRIVATE_ENDPOINTS=${new URL(cfg.llmProxyUrl).host}`,
      ] : []),
      ...proxyEnv(cfg, cfg.artexEgressProxyUrl),
    ],
    mounts: Object.freeze({ data: '/data/artex', ws: '/app/data' }),
    limits: (cfg) => ({ memoryMb: cfg.artexMemoryMb, cpus: cfg.artexCpus, pids: cfg.artexPids, tmpMb: cfg.sandboxTmpMb, nofile: cfg.sandboxNofile }),
  }),
});
