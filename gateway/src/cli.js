// Operator commands, run inside the gateway container (see scripts/invite.sh):
//   node src/cli.js invite create [count] [--note TEXT] [--days N] [--link] [--email ADDRESS]   (--email mails the one invite)
//   node src/cli.js mail test ADDRESS   (sends one message through MAIL_PROVIDER; see scripts/mail-test.sh)
//   node src/cli.js invite list | invite revoke ID
//   node src/cli.js admin grant EMAIL | admin revoke EMAIL | admin list   (see scripts/make-admin.sh)
//   node src/cli.js kinds grant EMAIL KIND | kinds revoke EMAIL KIND | kinds list [EMAIL]   (see scripts/kinds.sh)
//   node src/cli.js domains list [EMAIL] | domains revoke EMAIL DOMAIN   (the domains accounts declared and verified; docs/design-verified-domains.md)
//   node src/cli.js pentest trigger EMAIL TARGET_HOST [--timeout SECONDS]   (see scripts/pentest-trigger.sh, docs/design-pentest-auto-trigger.md)
//   node src/cli.js audit [--user ID] [--event NAME|PREFIX.] [--since 24h|7d] [--limit N] [--json]
import { join } from 'node:path';
import { parseSpan } from './audit.js';
import { Audit } from './audit.js';
import { normalizeEmail } from './auth.js';
import { DEFAULT_KIND, KINDS, isKind } from '../../common/kinds.js';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { cleanDomain } from './domains.js';
import { createMailer } from './mail.js';
import { createMailFlows } from './mail-flows.js';
import { LlmProxyClient } from './llm.js';
import { RunnerClient } from './runner.js';
import { SandboxManager } from './sandbox.js';
import { triggerPentest } from './pentest.js';

const [, , area, action, ...tail] = process.argv;
// `audit` takes only flags, so its first flag lands in `action`: treat it as part of the arguments.
const rest = area === 'audit' && action !== undefined ? [action, ...tail] : tail;
const store = new Store(join(process.env.DATA_DIR || '/data', 'gateway.db'));
const flag = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};

/** The mail settings the gateway itself runs with (the container's environment), and a way to wait for delivery. */
function mailFor() {
  const cfg = loadConfig(process.env);
  const audit = new Audit({ store, log: () => {} }); // rows go to the database; the line on stdout would repeat what the command prints
  const mailer = createMailer({ cfg, audit, log: (m) => console.error(m) });
  return { mailer, flows: createMailFlows({ cfg, store, mailer, audit }), cfg };
}

if (area === 'invite' && action === 'create') {
  const to = flag('--email') === undefined ? null : normalizeEmail(flag('--email'));
  if (flag('--email') !== undefined && !to) (console.error('--email: that address does not look right'), process.exit(2));
  if (to && Number.parseInt(rest.find((a) => /^\d+$/.test(a)) ?? '1', 10) !== 1) (console.error('--email mails one invite: leave out the count'), process.exit(2));
  const mailing = to ? mailFor() : null;
  if (mailing && !mailing.mailer.enabled) (console.error('mail is not set up (MAIL_PROVIDER=log): the invite would not be sent. See docs/email.md'), process.exit(1));
  const count = Math.min(100, Math.max(1, Number.parseInt(rest.find((a) => /^\d+$/.test(a)) ?? '1', 10)));
  // --link prints each code as a sign-up link (PUBLIC_URL is set in the gateway's environment) instead of the bare code.
  const base = rest.includes('--link') ? new URL('gw/signup', process.env.PUBLIC_URL || 'https://localhost/').href : null;
  for (let i = 0; i < count; i++) {
    const code = store.createInvite({ note: flag('--note') ?? '', ttlDays: Number.parseInt(flag('--days') ?? '0', 10) || 0 });
    console.log(base ? `${base}?invite=${encodeURIComponent(code)}` : code);
    if (mailing) {
      const r = mailing.flows.invite({ email: to, code, days: Number.parseInt(flag('--days') ?? '0', 10) || 0 });
      await mailing.mailer.flush();
      console.error(r.queued ? 'mailed (see: audit --event mail. for the outcome)' : `not mailed: ${r.reason}`);
    }
  }
  store.addAudit({ event: 'admin.invite_create', detail: { count, note: flag('--note') ?? '', via: 'cli' } });
} else if (area === 'mail' && action === 'test') {
  const to = normalizeEmail(rest[0]);
  if (!to) (console.error('usage: mail test ADDRESS'), process.exit(2));
  const { mailer, flows, cfg } = mailFor();
  if (!mailer.enabled) (console.error(`MAIL_PROVIDER is ${cfg.mail.provider}: nothing would be sent. Set MAIL_PROVIDER (docs/email.md)`), process.exit(1));
  const r = flows.test(to);
  await mailer.flush();
  const last = store.queryAudit({ event: 'mail.', limit: 1 })[0];
  console.log(r.queued ? `${last?.event ?? 'queued'} via ${cfg.mail.provider}${last?.detail?.reason ? `: ${last.detail.reason}` : ''}` : `not sent: ${r.reason}`);
  process.exit(r.queued && last?.event === 'mail.sent' ? 0 : 1);
} else if (area === 'invite' && action === 'list') {
  const when = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '-');
  for (const i of store.listInvites()) console.log(`${i.id}  ${i.status === 'used' ? `used by user ${i.usedBy} ${when(i.usedAt)}` : i.status === 'revoked' ? `revoked ${when(i.revokedAt)}` : i.status === 'expired' ? 'expired' : 'unused'}  created ${when(i.createdAt)}  expires ${when(i.expiresAt)}  ${i.note}`);
} else if (area === 'invite' && action === 'revoke') {
  const result = store.revokeInvite(String(rest[0] ?? ''));
  if (result === null) (console.error('no invite with that id (see: invite list)'), process.exit(1));
  if (result === 'revoked') store.addAudit({ event: 'admin.invite_revoke', detail: { ref: rest[0], via: 'cli' } });
  console.log(result === 'revoked' ? 'revoked' : result === 'already' ? 'already revoked' : 'that invite was already used and cannot be revoked');
} else if (area === 'admin' && (action === 'grant' || action === 'revoke')) {
  const email = String(rest[0] ?? '').trim().toLowerCase();
  const result = email ? store.setAdmin(email, action === 'grant') : null;
  if (!result) (console.error(`no account with the email "${email}" (the person has to sign up first)`), process.exit(1));
  if (result.changed) store.addAudit({ event: `admin.${action}`, userId: result.id, detail: { via: 'cli' } });
  console.log(`${result.email} is ${result.isAdmin ? 'an admin' : 'not an admin'}${result.changed ? '' : ' (no change)'}`);
} else if (area === 'admin' && action === 'list') {
  const admins = store.listAdmins();
  for (const a of admins) console.log(`user ${a.id}  ${a.email}`);
  if (!admins.length) console.log('no admins yet: scripts/make-admin.sh EMAIL');
} else if (area === 'kinds' && (action === 'grant' || action === 'revoke')) {
  const [email, kind] = [String(rest[0] ?? '').trim().toLowerCase(), String(rest[1] ?? '')];
  if (!email || !kind) (console.error('usage: kinds grant|revoke EMAIL KIND'), process.exit(2));
  if (kind === DEFAULT_KIND || !isKind(kind)) (console.error(`"${kind}" is not a kind that can be granted (known: ${Object.keys(KINDS).filter((k) => k !== DEFAULT_KIND).join(', ')}; the harness is always allowed)`), process.exit(2));
  const result = store.setKindAccess(email, kind, action === 'grant');
  if (!result) (console.error(`no account with the email "${email}" (the person has to sign up first)`), process.exit(1));
  if (result.changed) store.addAudit({ event: `kinds.${action}`, userId: result.id, detail: { kind, via: 'cli' } });
  console.log(`${result.email} may create: ${['dsh', ...result.kinds].join(', ')}${result.changed ? '' : ' (no change)'}`);
} else if (area === 'kinds' && action === 'list') {
  const email = rest[0] ? String(rest[0]).trim().toLowerCase() : null;
  const rows = store.db.prepare(`SELECT id, email, kinds FROM users WHERE kinds != '' ${email ? 'AND email = ?' : ''} ORDER BY id`).all(...(email ? [email] : []));
  for (const r of rows) console.log(`user ${r.id}  ${r.email}  ${r.kinds.split(',').join(', ')}`);
  if (!rows.length) console.log('no account has an extra kind: scripts/kinds.sh grant EMAIL KIND');
} else if (area === 'domains' && action === 'list') {
  const email = rest[0] ? normalizeEmail(rest[0]) : null;
  const owner = email ? store.userByEmail(email) : null;
  if (rest[0] && !owner) (console.error(`no account with the email "${rest[0]}"`), process.exit(1));
  const rows = store.db.prepare(`SELECT d.user_id, u.email, d.domain, d.status, d.verified_at FROM verified_domains d JOIN users u ON u.id = d.user_id ${owner ? 'WHERE d.user_id = ?' : ''} ORDER BY d.user_id, d.id`).all(...(owner ? [owner.id] : []));
  for (const r of rows) console.log(`user ${r.user_id}  ${r.email}  ${r.domain}  ${r.status}${r.verified_at ? ` ${new Date(r.verified_at).toISOString().slice(0, 16).replace('T', ' ')}` : ''}`);
  if (!rows.length) console.log('no domains declared');
} else if (area === 'domains' && action === 'revoke') {
  const email = normalizeEmail(rest[0] ?? '');
  const domain = cleanDomain(String(rest[1] ?? ''));
  if (!email || !domain) (console.error('usage: domains revoke EMAIL DOMAIN'), process.exit(2));
  const user = store.userByEmail(email);
  const row = user ? store.domainsOf(user.id).find((d) => d.domain === domain) : null;
  if (!row) (console.error(`${email} has no domain "${domain}" (see: domains list ${email})`), process.exit(1));
  store.removeDomain(user.id, row.id);
  store.addAudit({ event: 'domain.revoke', userId: user.id, detail: { domainId: row.id, domain, via: 'cli' } });
  console.log(`removed ${domain} from ${email}`);
  // Take it off the account's own egress proxy now. This process is not the gateway, so it asks the runner itself; if it cannot, say so plainly.
  if (store.sandboxesOf(user.id).some((s) => s.kind === 'artex')) try {
    const cfg = loadConfig(process.env);
    const manager = new SandboxManager({
      runner: new RunnerClient({ url: cfg.runnerUrl, secret: cfg.runnerSecret }), cfg, log: () => {}, audit: new Audit({ store, log: () => {} }),
      volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh',
      ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id),
      egressHostsOf: (id) => (store.kindOfSandbox(id) === 'artex' ? store.verifiedDomainsOf(store.ownerOfSandbox(id)) : undefined),
    });
    await manager.syncEgress(user.id, { recreate: false });
    console.log('the account\'s egress proxy no longer allows it');
  } catch (e) {
    console.error(`WARNING: could not update the account's egress proxy (${e.message}). It keeps allowing ${domain} until its sandbox next starts. Run again when the runner is reachable.`);
    process.exitCode = 1;
  }
} else if (area === 'pentest' && action === 'trigger') {
  const email = normalizeEmail(rest[0] ?? '');
  const targetHost = String(rest[1] ?? '').trim();
  if (!email || !targetHost) (console.error('usage: pentest trigger EMAIL TARGET_HOST [--timeout SECONDS]'), process.exit(2));
  // A bare, lower-case DNS name only: the host a deploy workflow names lives on the server, never trusted from the caller as-is
  // for the egress scope, but this check still keeps a typo or a stray argument from reaching ARTEX as a task field.
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(targetHost)) (console.error('TARGET_HOST must be a bare host name, such as preprod.example.org'), process.exit(2));
  const timeoutSeconds = Math.min(21600, Math.max(300, Number.parseInt(flag('--timeout') ?? '1800', 10) || 1800));
  const user = store.userByEmail(email);
  if (!user) (console.error(`no account with the email "${email}"`), process.exit(1));
  const sb = store.sandboxesOf(user.id).find((s) => s.kind === 'artex');
  if (!sb) (console.error(`${email} has no ARTEX sandbox (it must already exist; this command never creates one)`), process.exit(1));
  const cfg = loadConfig(process.env);
  const audit = new Audit({ store, log: () => {} });
  const llm = cfg.llmAdminSocket ? new LlmProxyClient({ socketPath: cfg.llmAdminSocket, adminSecret: cfg.llmAdminSecret }) : null;
  const manager = new SandboxManager({
    runner: new RunnerClient({ url: cfg.runnerUrl, secret: cfg.runnerSecret }), cfg, log: (m) => console.error(m), llm, audit,
    volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh',
    ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id),
  });
  try {
    const result = await triggerPentest({ manager, sandboxId: sb.id, targetHost, timeoutSeconds });
    console.log(JSON.stringify(result));
    store.addAudit({ event: 'pentest.trigger', userId: user.id, detail: { targetHost, status: result.status, findings: result.findings.length, outsideMentions: result.outside_mentions, via: 'cli' } });
    process.exit(result.status === 'done' ? 0 : 1);
  } catch (e) {
    console.error(`pentest trigger failed: ${e.message}`);
    store.addAudit({ event: 'pentest.trigger_failed', userId: user.id, detail: { targetHost, error: e.message.slice(0, 300), via: 'cli' } });
    process.exit(1);
  }
} else if (area === 'audit') {
  const span = flag('--since') ? parseSpan(flag('--since')) : null;
  if (flag('--since') && !span) (console.error('--since must look like 90m, 24h or 7d'), process.exit(2));
  const userId = flag('--user') === undefined ? undefined : Number.parseInt(flag('--user'), 10);
  const rows = store.queryAudit({ userId, event: flag('--event'), since: span ? Date.now() - span : undefined, limit: Number.parseInt(flag('--limit') ?? '50', 10) || 50 });
  for (const r of rows.reverse()) {
    if (rest.includes('--json')) console.log(JSON.stringify({ ...r, ts: new Date(r.ts).toISOString() }));
    else console.log(`${new Date(r.ts).toISOString().slice(0, 19).replace('T', ' ')}  ${r.event.padEnd(18)} user=${String(r.userId ?? '-').padEnd(4)} ip=${String(r.ip ?? '-').padEnd(15)} ${Object.keys(r.detail).length ? JSON.stringify(r.detail) : ''}`);
  }
} else {
  console.error('usage: cli.js admin grant EMAIL | admin revoke EMAIL | admin list | kinds grant|revoke EMAIL KIND | kinds list [EMAIL] | mail test ADDRESS | invite create [count] [--note TEXT] [--days N] [--link] [--email ADDRESS] | invite list | invite revoke ID | domains list [EMAIL] | domains revoke EMAIL DOMAIN | pentest trigger EMAIL TARGET_HOST [--timeout SECONDS] | audit [--user ID] [--event NAME] [--since 24h] [--limit N] [--json]');
  process.exit(2);
}
