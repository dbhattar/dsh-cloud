// A screenshot tour of every page the gateway serves, for looking at the UI (AGENTS.md: anything a user sees needs a look in a real browser).
// Not a test: it asserts nothing but "no script errors". An in-process gateway with seeded data, signed in as an admin with sandboxes of two
// kinds, photographed at desktop and phone width in light and dark.
//   node tests/ui/tour.mjs OUTDIR [--only name,name] [--widths 1280,390] [--themes light,dark]
// Pages are named: login signup forgot waitlist grid shell shell-panel admin-overview admin-users admin-invites admin-waitlist admin-feedback
// admin-audit admin-policies feedback welcome feedback-dialog. Needs Playwright (tests/ui/browser.mjs); exits 0 with a message when it is not available.
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';
import { loadBrowser } from './browser.mjs';

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--') && !/^[\d,a-z-]+$/.test(a) || a.includes('/')) ?? args[0];
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
if (!out || out.startsWith('--')) { console.error('usage: node tests/ui/tour.mjs OUTDIR [--only a,b] [--widths 1280,390] [--themes light,dark]'); process.exit(2); }
mkdirSync(out, { recursive: true });
const only = opt('only', '') ? opt('only').split(',') : null;
const widths = opt('widths', '1280,390').split(',').map(Number);
const themes = opt('themes', 'light,dark').split(',');

const b = await loadBrowser();
if (!b.available) { console.log(`tour skipped: ${b.why}`); process.exit(0); }
const browser = await b.launch();

const port = await new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });
const base = `http://127.0.0.1:${port}`;
const store = new Store(':memory:');
const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_SANDBOXES_PER_USER: '6', MAX_RUNNING_PER_USER: '1', ALLOW_SIGNUP: 'true' });
const iso = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const boxes = new Map([[1, true]]);
const runner = {
  diskUsage: async () => [{ userId: 1, bytes: 3 * 1024 ** 3 }, { userId: 2, bytes: 5 * 1024 ** 2 }],
  info: async (id) => (boxes.has(id) ? { running: boxes.get(id), startedAt: '2026-11-26T08:00:00Z', llmManaged: true } : null),
  list: async () => [...boxes].map(([userId, running]) => ({ userId, running })), stop: async () => {}, remove: async () => {},
};
const llm = {
  stats: async () => ({ days: [3, 2, 1, 0].map((n, i) => ({ day: iso(n), tokens: [1000, 0, 4000, 2500][i], requests: [4, 0, 12, 8][i], users: [1, 0, 2, 2][i] })), global: { used: 2500, limit: 10000, exhausted: false } }),
  usageAll: async () => [{ userId: 1, day: { used: 2000, limit: 2500 }, month: { used: 7000, limit: 50000 }, exhausted: false }, { userId: 2, day: { used: 500, limit: 2500 }, month: { used: 500, limit: 50000 }, exhausted: false }],
  activity: async () => ({ users: [] }),
  usage: async (id) => ({ userId: id, day: { used: id * 100, limit: 2500, resetsAt: '2026-11-27T00:00:00.000Z' }, month: { used: id * 1000, limit: 50000, resetsAt: '2026-12-01T00:00:00.000Z' }, exhausted: false, blockedBy: null, global: null }),
  revoke: async () => {},
  policy: async () => ({ settings: [{ key: 'dailyTokenQuota', group: 'Model allowances', label: 'Daily tokens per user', description: 'Input plus output tokens one user may use per UTC day.', unit: 'tokens', min: 1000, max: 10_000_000_000, value: 500_000, default: 500_000, overridden: false }] }),
  setPolicy: async () => ({}), resetPolicy: async () => ({}),
};
const manager = new SandboxManager({ runner, cfg, log: () => {}, llm, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
const standIn = (await import('node:http')).createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body style="font:14px system-ui;padding:32px"><h2>Workspace app (stand-in)</h2><p>The real app appears here.</p>'));
await new Promise((r) => standIn.listen(0, '127.0.0.1', r));
const entry = async (id) => { const e = { host: '127.0.0.1', port: standIn.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
manager.ready = entry; manager.ensure = entry;
const server = createGateway({ cfg, store, manager, log: () => {} });
await new Promise((r) => server.listen(port, '127.0.0.1', r));

const PW = 'a-long-password-1';
const boss = store.createUser('boss@example.com', hashPassword(PW));
store.createUser('plain@example.com', hashPassword(PW));
store.setAdmin('boss@example.com', true);
store.markWelcomed(boss);
store.setKindAccess('boss@example.com', 'artex', true);
for (const [name, kind] of [['Client A report', 'dsh'], ['Pentest: staging', 'artex'], ['Scratch', 'dsh']]) store.createSandbox(boss, { name, kind });
store.addAudit({ event: 'admin.grant', userId: 1, detail: { via: 'cli' } });
store.addAudit({ event: 'sandbox.start', userId: 1, detail: { resumed: true, ms: 3200 } });
store.addAudit({ event: 'sandbox.refused', userId: 2, detail: { reason: 'capacity' } });
const session = store.createSession(boss, 3600);
const newcomer = store.createUser('new@example.com', hashPassword(PW)); // never welcomed: the first page shows the welcome dialog
const newSession = store.createSession(newcomer, 3600);

const PAGES = [
  ['login', '/gw/login', false], ['signup', '/gw/signup', false], ['forgot', '/gw/forgot', false],
  ['grid', '/gw/sandboxes', true], ['shell', '/', true], ['feedback', '/gw/feedback', true],
  ['admin-overview', '/gw/admin', true], ['admin-users', '/gw/admin/users', true], ['admin-invites', '/gw/admin/invites', true], ['admin-waitlist', '/gw/admin/waitlist', true],
  ['admin-feedback', '/gw/admin/feedback', true], ['admin-audit', '/gw/admin/audit', true], ['admin-policies', '/gw/admin/policies', true],
];
let errors = 0;
for (const theme of themes) for (const width of widths) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 800 : 800 }, colorScheme: theme });
  await context.addCookies([{ name: 'gw_session', value: session, url: base }]);
  const anon = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: theme });
  for (const [name, path, signedIn] of PAGES) {
    if (only && !only.includes(name)) continue;
    const page = await (signedIn ? context : anon).newPage();
    page.on('pageerror', (e) => { errors++; console.error(`${name}: script error ${e}`); });
    await page.goto(`${base}${path}`);
    await page.waitForTimeout(name === 'shell' ? 1500 : 500);
    const file = `${out}/${name}-${width}-${theme}.png`;
    await page.screenshot({ path: file, fullPage: name !== 'shell' });
    console.log(file);
    if (name === 'shell') {
      const trigger = page.getByRole('button', { name: /^Sandboxes, current:/ });
      if (await trigger.count()) { await trigger.click(); await page.waitForTimeout(300); await page.screenshot({ path: `${out}/shell-panel-${width}-${theme}.png` }); console.log(`${out}/shell-panel-${width}-${theme}.png`); }
    }
    if (name === 'shell' && (!only || only.includes('feedback-dialog'))) {
      // the harness opens its feedback form with window.open(); the shell shows it in a dialog
      const frame = page.frames().find((f) => f !== page.mainFrame());
      if (frame) { await frame.evaluate(() => window.open('/gw/feedback', '_blank')); await page.waitForTimeout(700); await page.screenshot({ path: `${out}/feedback-dialog-${width}-${theme}.png` }); console.log(`${out}/feedback-dialog-${width}-${theme}.png`); }
    }
    await page.close();
  }
  if (!only || only.includes('welcome')) {
    const fresh = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: theme });
    await fresh.addCookies([{ name: 'gw_session', value: newSession, url: base }]);
    const page = await fresh.newPage();
    page.on('pageerror', (e) => { errors++; console.error(`welcome: script error ${e}`); });
    await page.goto(`${base}/`);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${out}/welcome-${width}-${theme}.png` });
    console.log(`${out}/welcome-${width}-${theme}.png`);
    await page.close(); await fresh.close();
  }
  await context.close(); await anon.close();
}
await browser.close(); server.closeAllConnections(); server.close(); standIn.close();
console.log(errors ? `${errors} script error(s)` : 'no script errors');
process.exit(errors ? 1 : 0);
