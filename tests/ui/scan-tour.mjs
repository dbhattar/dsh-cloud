// Screenshots of the scanning pages for the marketing site (framewrite.cc), from invented demo data. Not a test: it asserts nothing but "no script errors".
// An in-process gateway over a fake scan backend, signed in as a demo account that owns three example domains, a finished scan with findings, an earlier
// one and a running one. Every name, host, path and finding here is made up (example.com is reserved); never put anything real in it.
//   node tests/ui/scan-tour.mjs OUTDIR [--themes light,dark] [--width 1280] [--height 800]
// Writes scan-overview, scan-hero (a narrower window), scan-new, scan-results, scan-panel, scan-running and scan-domains, each as NAME-light.png and NAME-dark.png (viewport crops).
// Marketing keeps the converted copies (vid2doc, marketing/src/assets/screens; see its README). Needs Playwright (tests/ui/browser.mjs).
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { Audit } from '../../gateway/src/audit.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { sanitiseFindings } from '../../gateway/src/scan-findings.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { ScanManager } from '../../gateway/src/scans.js';
import { createGateway } from '../../gateway/src/server.js';
import { loadBrowser } from './browser.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const out = args.find((a) => !a.startsWith('--') && a.includes('/'));
if (!out) { console.error('usage: node tests/ui/scan-tour.mjs OUTDIR [--themes light,dark] [--width 1280] [--height 800]'); process.exit(2); }
mkdirSync(out, { recursive: true });
const themes = opt('themes', 'light,dark').split(',');
const width = Number(opt('width', '1280'));
const height = Number(opt('height', '800'));

const b = await loadBrowser();
if (!b.available) { console.log(`scan tour skipped: ${b.why}`); process.exit(0); }
const browser = await b.launch();

const port = await new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });
const base = `http://127.0.0.1:${port}`;
const store = new Store(':memory:');
const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
const audit = new Audit({ store, log: () => {} });
const backend = { begin: async () => {}, poll: async () => 'running', collect: async () => ({ counts: null, findings: [] }), stop: async () => {}, remove: async () => {} };
const scans = new ScanManager({ store, backend, audit, log: () => {}, limits: { perDay: 5, maxSeconds: 3600, pool: 2, queueMax: 10 } });
const server = createGateway({ cfg, store, manager, scans, audit, log: () => {} });
await new Promise((r) => server.listen(port, '127.0.0.1', r));

const uid = store.createUser('demo@example.com', hashPassword('a-long-password-1'));
store.setKindAccess('demo@example.com', 'artex', true);
const verified = (name) => { const d = store.declareDomain(uid, name); store.markDomainChecked(uid, d.id, true); return d.id; };
const shop = verified('shop.example.com');
verified('api.example.com');
store.declareDomain(uid, 'docs.example.com'); // pending: its DNS record is shown on the Domains page

const F = (severity, name, vulnclass, summary, evidence, assets, verification_status = 'verified') => ({ severity, name, vulnclass, summary, evidence, assets, verification_status, status: 'open' });
const FINDINGS = [
  F('critical', 'SQL injection in the order search', 'injection', 'The search term is placed into a database query without escaping, so a crafted term returns rows it should not.', "GET /api/orders?search=' OR '1'='1\nHTTP/1.1 200 OK\n412 orders returned for a search that should match none", ['https://shop.example.com/api/orders']),
  F('high', 'Customer invoices can be read by other accounts', 'access_control', 'An invoice is returned for any signed-in user who knows its number.', 'GET /invoices/1043 as user B\nHTTP/1.1 200 OK\nInvoice 1043 belongs to user A', ['https://shop.example.com/invoices/1043']),
  F('high', 'Reflected cross-site scripting in the help search', 'xss', 'The q parameter is echoed into the page without encoding.', 'GET /help?q=<svg onload=alert(1)>\nThe markup is returned unescaped inside the results heading', ['https://shop.example.com/help']),
  F('medium', 'Environment file is publicly readable', 'exposed_files', 'A configuration file is served to anyone. Secret values are masked in this report.', 'GET /.env\nHTTP/1.1 200 OK\nAPP_ENV=production\nAPP_KEY=base64:Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyMTIzNDU2Nzg=\nDB_PASSWORD=correct-horse-battery-staple', ['https://shop.example.com/.env']),
  F('medium', 'Session cookie is missing the Secure flag', 'headers_tls', 'The session cookie can be sent over an unencrypted connection.', 'Set-Cookie: session=...; Path=/; HttpOnly', ['https://shop.example.com/login']),
  F('medium', 'Directory listing is enabled on /uploads/', 'misconfiguration', 'Anyone can list the uploaded files.', 'GET /uploads/\nIndex of /uploads/\n  receipt-2201.pdf\n  receipt-2202.pdf', ['https://shop.example.com/uploads/']),
  F('low', 'Server version is shown in response headers', 'info_disclosure', 'The Server header names the exact version.', 'Server: nginx/1.18.0', ['https://shop.example.com/']),
  F('low', 'Error page reveals the framework', 'info_disclosure', 'A malformed request returns a stack trace.', 'GET /product/%\nHTTP/1.1 500 Internal Server Error\nTraceback (most recent call last): ...', ['https://shop.example.com/product/']),
  F('info', 'security.txt is not published', 'misconfiguration', 'There is no contact for people who find a problem.', 'GET /.well-known/security.txt\nHTTP/1.1 404 Not Found', ['https://shop.example.com/.well-known/security.txt'], 'unknown'),
  F('info', 'robots.txt lists an admin path', 'info_disclosure', 'A path that should not be advertised is listed.', 'Disallow: /staff-admin/', ['https://shop.example.com/robots.txt'], 'unknown'),
];
const day = 86_400_000;
const mk = (domain, ago, counts, findings, seconds = 1800, took = 1500_000) => {
  const s = store.createScan(uid, { domain, profile: 'web_api', timeoutSeconds: seconds, options: { preset: 'standard' } }, Date.now() - ago);
  if (findings) store.saveFindings(s.id, sanitiseFindings(findings));
  store.moveScan(s.id, ['queued'], 'done', { counts, startedAt: Date.now() - ago + 10_000, finishedAt: Date.now() - ago + 10_000 + took });
  return s;
};
mk('api.example.com', 6 * day, { critical: 0, high: 1, medium: 2, low: 1 }, null);
mk('shop.example.com', 3 * day, { critical: 1, high: 3, medium: 4, low: 2 }, null);
const results = mk('shop.example.com', 2 * 3600_000, { critical: 1, high: 2, medium: 3, low: 2 }, FINDINGS);
// The running scan is made only after the pages that would otherwise show Start and Scan again as disabled (one scan at a time).
let running = null;
const startRunning = () => {
  running = store.createScan(uid, { domain: 'api.example.com', profile: 'web_api', timeoutSeconds: 1800, options: { preset: 'standard', focus: ['injection', 'access_control'], startPaths: ['/v2'], skipPaths: ['/v2/logout'] } }, Date.now() - 14 * 60_000);
  store.moveScan(running.id, ['queued'], 'running', { startedAt: Date.now() - 14 * 60_000 });
};

const SHOTS = [
  ['scan-new', `/gw/scans/new?domain=${shop}`, async (p) => { await p.getByLabel('Do not touch').fill('/logout\n/staff-admin'); await p.getByLabel('Start from').fill('/shop\n/api/v1'); await p.getByRole('radio', { name: /Deep/ }).check(); await p.getByRole('checkbox', { name: 'Exposed files and configuration' }).uncheck(); await p.evaluate(() => window.scrollTo(0, 0)); }],
  ['scan-results', `/gw/scans/${results.id}`, async (p) => { await p.getByRole('heading', { name: 'Risk summary' }).waitFor(); }],
  ['scan-panel', `/gw/scans/${results.id}`, async (p) => { await p.getByRole('button', { name: /Customer invoices/ }).click(); await p.getByRole('complementary', { name: 'Finding details' }).waitFor(); await p.evaluate(() => window.scrollTo(0, document.getElementById('findings-h').offsetTop - 64)); }],
  ['scan-domains', '/gw/domains'],
  ['@start-running'],
  ['scan-overview', '/gw/overview'],
  ['scan-hero', '/gw/overview', null, null, { width: 860, height: 520 }], // a narrower window, so the text stays readable when the image is shown small
  ['scan-running', () => `/gw/scans/${running.id}`, async (p) => { await p.getByRole('progressbar', { name: 'Time used' }).waitFor(); }, 460],
];
let errors = 0;
const contexts = {};
for (const theme of themes) {
  contexts[theme] = await browser.newContext({ viewport: { width, height }, colorScheme: theme });
  await contexts[theme].addCookies([{ name: 'gw_session', value: store.createSession(uid, 3600), url: base }]);
}
for (const [name, path, before, clipHeight, viewport] of SHOTS) {
  if (name === '@start-running') { startRunning(); continue; }
  for (const theme of themes) {
    const page = await contexts[theme].newPage();
    page.on('pageerror', (e) => { errors++; console.error(`${name}: script error ${e}`); });
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(`${base}${typeof path === 'function' ? path() : path}`);
    await page.getByRole('navigation', { name: 'Main' }).waitFor();
    await page.waitForTimeout(700);
    if (before) await before(page);
    await page.waitForTimeout(300);
    const file = `${out}/${name}-${theme}.png`;
    await page.screenshot({ path: file, ...(clipHeight ? { clip: { x: 0, y: 0, width: viewport?.width ?? width, height: clipHeight } } : {}) });
    console.log(file);
    await page.close();
  }
}
await browser.close();
server.closeAllConnections();
server.close();
process.exit(errors ? 1 : 0);
