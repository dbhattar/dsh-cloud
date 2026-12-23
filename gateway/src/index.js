import { join } from 'node:path';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { LlmProxyClient } from './llm.js';
import { Audit } from './audit.js';
import { RunnerClient } from './runner.js';
import { SandboxManager } from './sandbox.js';
import { listenGateway } from './listen.js';
import { createGateway } from './server.js';
import { ScanManager } from './scans.js';
import { ArtexScanBackend } from './scan-backend.js';

const cfg = loadConfig();
// Last resort: an error nothing handled leaves the process in an unknown state, so say what it was and exit non-zero; the
// restart policy (infra/docker-compose.gateway.yml) brings the service back. Do not keep serving.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (e) => {
    console.error(`${new Date().toISOString()} fatal ${event}: ${e?.stack ?? e}`);
    process.exit(1);
  });
}
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const store = new Store(join(cfg.dataDir, 'gateway.db'));
const llm = cfg.llmAdminSocket ? new LlmProxyClient({ socketPath: cfg.llmAdminSocket, adminSecret: cfg.llmAdminSecret }) : null;
if (!llm) log('LLM_ADMIN_SOCKET is not set: sandboxes get no model access');
const audit = new Audit({ store, log });
const manager = new SandboxManager({ runner: new RunnerClient({ url: cfg.runnerUrl, secret: cfg.runnerSecret }), cfg, log, llm, audit, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh', ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (userId) => store.sandboxesOf(userId).map((s) => s.id), egressHostsOf: (id) => (store.kindOfSandbox(id) === 'artex' ? store.verifiedDomainsOf(store.ownerOfSandbox(id)) : undefined) });

manager.startReaper();
setInterval(() => {
  store.purgeExpired();
  if (cfg.auditRetentionDays) store.purgeAudit(Date.now() - cfg.auditRetentionDays * 86400000);
  store.purgeUnconfirmedWaitlist(Date.now() - 14 * 86400000); // an address nobody confirmed in two weeks is not waiting
}, 3600 * 1000).unref();

// Managed scans (docs/design-scan-service.md): only when the operator asks, and only where an instance can be made and given a model.
let scans;
if (cfg.scansEnabled) {
  if (!cfg.enabledKinds.includes('artex') || !llm) {
    log('SCANS_ENABLED is set but needs ARTEX in ENABLED_KINDS and the llm-proxy (LLM_ADMIN_SOCKET): scans stay off');
  } else {
    const backend = new ArtexScanBackend({ runner: new RunnerClient({ url: cfg.runnerUrl, secret: cfg.runnerSecret }), llm, cfg, log, ownerOf: (scanId) => store.scanById(scanId)?.userId });
    scans = new ScanManager({ store, backend, audit, log, limits: { perDay: cfg.scansPerDay, maxSeconds: cfg.scanMaxSeconds, pool: cfg.scanPool, queueMax: cfg.scanQueueMax } });
    scans.start();
    log(`managed scans on: pool ${cfg.scanPool}, queue ${cfg.scanQueueMax}, ${cfg.scansPerDay} a day per account`);
  }
}

const server = createGateway({ cfg, store, manager, scans, log, audit });
manager.onAgentFinished = (userId) => server.mail.taskFinished(userId);
if (scans) scans.onFinished = (scan) => server.mail.scanFinished(scan);
const where = listenGateway(server, cfg, () => {
  log(`gateway listening on ${where}, public ${cfg.publicUrl}, signup=${cfg.allowSignup}, mail=${cfg.mail.provider}`);
});
