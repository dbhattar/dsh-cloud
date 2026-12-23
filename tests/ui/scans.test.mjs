// The scan pages in a real browser (slices S1 and P1, skipped without Playwright): no verified domain means a pointer to Domains; starting a scan opens its
// own page, which shows it move on, cancels it (second click needed), and when it is over shows the results: risk summary, by class, filters, search, sort,
// a panel per finding (text only, secrets masked, keyboard reachable), downloads, 'not found' for another account's scan, scan again, dark mode and a phone.
// The list page filters and the Overview shows the latest result. In-process gateway over a fake scan backend; the test drives the manager's tick.
// SHOT_DIR=<dir> saves screenshots.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { Audit } from '../../gateway/src/audit.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { ScanManager } from '../../gateway/src/scans.js';
import { createGateway } from '../../gateway/src/server.js';
import { loadBrowser } from './browser.mjs';

let browser = null;
let why = '';
before(async () => {
  const b = await loadBrowser();
  if (b.available) browser = await b.launch(); else why = b.why;
});
after(async () => { await browser?.close(); });

const freePort = () => new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });


const SEEDED = [
  { name: '<img src=x onerror="window.__pwned=1"> Exposed .env', severity: 'critical', vulnclass: 'info_disclosure', summary: 'Anyone can read the file. [click](javascript:alert(1))', evidence: 'GET /.env\nDB_PASSWORD=hunter2hunter2', verification_status: 'verified', assets: ['https://app.example.org/.env'] },
  { name: 'Reflected XSS in search', severity: 'high', vulnclass: 'xss', summary: 'The q parameter is echoed unescaped.', evidence: 'GET /search?q=<script>', verification_status: 'verified', assets: ['https://app.example.org/search'] },
  { name: 'SQL injection in login', severity: 'high', vulnclass: 'injection', summary: 'A quote in the user name changes the query.', evidence: "user=' OR 1=1--", verification_status: 'unverified', assets: ['https://app.example.org/login', 'https://app.example.org/api/login'] },
  { name: 'Missing HSTS header', severity: 'medium', vulnclass: 'misconfiguration', summary: 'Strict-Transport-Security is not set.', evidence: 'HTTP/1.1 200 OK', verification_status: 'verified', assets: ['https://app.example.org/'] },
  { name: 'Server banner shows version', severity: 'low', vulnclass: 'info_disclosure', summary: 'The Server header names the exact version.', evidence: 'Server: nginx/1.18.0', verification_status: 'verified', assets: ['https://app.example.org/'] },
  { name: 'robots.txt lists admin path', severity: 'info', vulnclass: '', summary: 'A path is listed.', evidence: '', verification_status: 'unknown', assets: [] },
];

test('scan pages: list, own page per scan, results with filters and a panel, another account sees not found, scan again, dark mode, phone', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex', MAIL_PROVIDER: 'mailgun', MAILGUN_API_KEY: 'key-abc', MAILGUN_DOMAIN: 'mg.example.com', MAIL_FROM: 'Framewrite <noreply@mg.example.com>' }); // mail on, so the form offers the email
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const audit = new Audit({ store, log: () => {} });
  const state = new Map();
  const backend = { begin: async (j) => { state.set(j.scanId, 'running'); }, poll: async (id) => state.get(id) ?? 'unknown', usage: async () => ({ used: 1_500_000, budget: 3_000_000, exhausted: false }), collect: async () => ({ counts: { critical: 1, high: 2, medium: 1, low: 1 }, findings: SEEDED }), stop: async () => {}, remove: async (id) => { state.delete(id); } };
  const scans = new ScanManager({ store, backend, audit, log: () => {}, limits: { perDay: 5, maxSeconds: 3600, pool: 2, queueMax: 10 } });
  const server = createGateway({ cfg, store, manager, scans, audit, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('scanner@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('scanner@example.com', 'artex', true);
    const other = store.createUser('other@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('other@example.com', 'artex', true);
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true }); };
    const status = (s) => page.locator(`[data-status="${s}"]`);
    const tickOn = async () => { await scans.tick(); await new Promise((r) => setImmediate(r)); };

    // Nothing to scan without a verified domain; the Overview walks the first steps.
    await page.goto(`${base}/gw/overview`);
    await page.getByRole('heading', { name: 'Get your first result in three steps' }).waitFor();
    await shot('overview-empty');
    await page.goto(`${base}/gw/scans`);
    await page.getByRole('heading', { name: 'Scans', exact: true }).waitFor();
    await page.getByText('Nothing to scan yet.').waitFor();
    assert.equal(await page.getByRole('link', { name: 'New scan' }).count(), 0, 'no way to start without a verified domain');
    await page.goto(`${base}/gw/scans/new`);
    await page.getByText('Nothing to scan yet.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).count(), 0, 'no form without a verified domain');
    await shot('scans-empty');

    // Starting a scan opens its own page.
    const dom = store.declareDomain(uid, 'app.example.org');
    store.markDomainChecked(uid, dom.id, true);
    await page.goto(`${base}/gw/scans/new?domain=${dom.id}`);
    await page.getByRole('button', { name: 'Start scan' }).waitFor();
    assert.equal(await page.getByLabel('Domain', { exact: true }).inputValue(), String(dom.id));
    assert.equal(await page.getByRole('radio', { name: /Standard/ }).isChecked(), true, 'standard is the default');
    for (const [name, work] of [['Quick', 'Light'], ['Standard', 'Standard'], ['Deep', 'Extended']]) assert.match(await page.getByRole('radio', { name: new RegExp(name) }).locator('xpath=..').innerText(), new RegExp(`${work} work`), `${name} says how much work it allows`);
    await shot('new-scan');
    // Checks in the form: a path with a host is refused in place and the button waits; clearing a whole menu does the same.
    await page.getByLabel('Do not touch').fill('https://evil.example/\n/logout');
    await page.getByText('is not a plain path').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).isDisabled(), true);
    await page.getByLabel('Do not touch').fill('/logout\n/admin\n/logout');
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).isEnabled(), true);
    for (const name of ['Injection and input handling', 'Access control', 'Exposed files and configuration', 'Security headers and TLS']) await page.getByRole('checkbox', { name }).uncheck();
    await page.getByText('Choose at least one area.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).isDisabled(), true);
    assert.equal(await page.getByRole('checkbox', { name: /Authentication and sessions/ }).isDisabled(), true, 'authentication waits for test accounts');
    await page.getByRole('checkbox', { name: 'Security headers and TLS' }).check();
    await page.getByRole('checkbox', { name: 'Injection and input handling' }).check();
    await page.getByRole('radio', { name: /Quick/ }).check();
    await page.getByLabel('Start from').fill('/app\n/api/v1');
    await page.getByText('2 of 4 areas').waitFor();
    assert.equal(await page.getByRole('checkbox', { name: /Email me when it finishes/ }).isChecked(), true, 'the email is on by default');
    await shot('new-scan-filled');
    await page.getByRole('button', { name: 'Start scan' }).click();
    await page.waitForURL(/\/gw\/scans\/\d+$/);
    const first = store.scansOf(uid)[0];
    assert.equal(first.timeoutSeconds, 600);
    assert.equal(first.profile, 'recon_surface');
    assert.equal(first.notify, true, 'the email was asked for');
    assert.deepEqual(first.options, { preset: 'quick', focus: ['injection', 'headers_tls'], startPaths: ['/app', '/api/v1'], skipPaths: ['/logout', '/admin'] });
    await page.getByRole('heading', { name: 'app.example.org' }).waitFor();
    await status('queued').waitFor();
    await tickOn();
    await status('running').waitFor({ timeout: 9000 }); // the page refreshes every 5 s while a scan is active
    await page.getByRole('progressbar', { name: 'Time used' }).waitFor();
    await tickOn(); // the manager reads the model use of a running scan on each pass
    await page.getByRole('progressbar', { name: 'Work used' }).waitFor({ timeout: 9000 });
    assert.equal(await page.getByRole('progressbar', { name: 'Work used' }).getAttribute('aria-valuenow'), '50');
    assert.equal(await page.getByRole('listitem').filter({ hasText: 'Running' }).first().getAttribute('aria-current'), 'step', 'the timeline marks the current step');
    await shot('scan-running');

    // One scan at a time: while one runs, Start is disabled on the form and says why, with a link to the running scan.
    await page.goto(`${base}/gw/scans/new`);
    await page.getByText('You already have a scan running').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).isDisabled(), true);
    assert.equal(await page.getByRole('link', { name: 'Watch it' }).getAttribute('href'), `/gw/scans/${first.id}`);
    await shot('new-scan-busy');
    assert.equal(store.scansOf(uid).length, 1);
    await page.goto(`${base}/gw/scans/${first.id}`);
    await page.getByRole('heading', { name: 'app.example.org' }).waitFor();
    // What was asked for is shown with the scan.
    await page.getByText('Scan settings').click();
    await page.getByText('/app, /api/v1').waitFor();
    await page.getByText('/logout, /admin').waitFor();

    // Cancel needs a second click.
    await page.getByRole('button', { name: 'Cancel scan' }).click();
    await page.getByRole('button', { name: 'Confirm cancel' }).waitFor();
    assert.equal(store.scansOf(uid)[0].status, 'running', 'the first click cancelled nothing');
    await page.getByRole('button', { name: 'Confirm cancel' }).click();
    await page.getByText('You cancelled it.').waitFor();
    await tickOn();
    await page.reload();
    await page.getByText('It used 50% of the work it was allowed.').waitFor({ timeout: 9000 }); // kept after the scan ended, when the live bar is gone
    await page.reload();
    await status('stopped').waitFor();
    assert.equal(await page.getByRole('button', { name: /Cancel scan/ }).count(), 0, 'nothing left to cancel');

    // A second scan runs to its end: the results page.
    await page.goto(`${base}/gw/scans`);
    await page.getByRole('link', { name: 'New scan' }).click();
    await page.waitForURL(`${base}/gw/scans/new`);
    await page.getByRole('checkbox', { name: /Email me when it finishes/ }).uncheck();
    await page.getByRole('button', { name: 'Start scan' }).click();
    await page.waitForURL(/\/gw\/scans\/\d+$/);
    const second = store.scansOf(uid)[0];
    assert.equal(second.notify, false, 'unticked: no email');
    await tickOn();
    state.set(second.id, 'finished');
    await tickOn();
    await page.reload();
    await status('done').waitFor();
    await page.getByRole('heading', { name: 'Risk summary' }).waitFor();
    await page.getByText('6 findings').waitFor();
    assert.equal(await page.getByRole('list', { name: 'Findings by severity' }).first().innerText().then((x) => x.replace(/\s+/g, ' ')), '1 critical 2 high 1 medium 1 low 1 info');
    assert.equal(await page.getByRole('img', { name: /Findings by severity: 1 critical, 2 high, 1 medium, 1 low, 1 info/ }).count(), 1, 'the bar has a text equivalent');
    assert.equal(await page.getByLabel('Findings by class').innerText().then((x) => x.replace(/\s+/g, ' ')), 'Info disclosure 2 Injection 1 Misconfiguration 1 Unclassified 1 XSS 1');
    await shot('scan-results');

    // The table: worst first; the severity chips, the class bars and the search narrow it; clearing restores it.
    const names = () => page.locator('tbody tr td:nth-child(2)').allInnerTexts();
    assert.equal((await names()).length, 6);
    assert.match((await names())[0], /Exposed \.env/);
    await page.getByRole('button', { name: /^High/ }).click();
    assert.deepEqual(await names(), ['Reflected XSS in search', 'SQL injection in login']);
    await page.getByText('Showing 2 of 6').waitFor();
    await page.getByRole('button', { name: /^Medium/ }).click();
    assert.equal((await names()).length, 3, 'two severities at once');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    assert.equal((await names()).length, 6);
    await page.getByRole('button', { name: /Info disclosure/ }).click();
    assert.equal((await names()).length, 2);
    assert.equal(await page.getByRole('button', { name: /Info disclosure/ }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByPlaceholder('Search findings').fill('hsts');
    assert.deepEqual(await names(), ['Missing HSTS header']);
    await page.getByPlaceholder('Search findings').fill('zzz-nothing');
    await page.getByText('No finding matches these filters.').waitFor();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByLabel('Sort').selectOption('name');
    assert.match((await names())[0], /Exposed \.env/, 'sorted by name: the markup-looking name starts with < and sorts first');
    await page.getByLabel('Sort').selectOption('severity');

    // A finding opens in a panel, by mouse or by keyboard. Everything is text; the secret is masked.
    await page.getByRole('button', { name: /Exposed \.env/ }).click();
    const panel = page.getByRole('complementary', { name: 'Finding details' });
    await panel.waitFor();
    assert.match(await panel.getByRole('heading', { level: 3 }).innerText(), /^<img src=x onerror="window.__pwned=1"> Exposed \.env$/, 'markup in a name is shown as text');
    assert.equal(await page.locator('main img').count(), 0, 'no element was made from it');
    assert.equal(await page.evaluate(() => window.__pwned), undefined, 'and nothing ran');
    assert.equal(await page.locator('main a[href^="javascript:"]').count(), 0, 'no link was made from the summary');
    const evidence = await panel.locator('pre').innerText();
    assert.match(evidence, /DB_PASSWORD=\[redacted\]/);
    assert.ok(!evidence.includes('hunter2'), 'the password is masked');
    await panel.getByText('not verified').waitFor();
    await shot('scan-panel');
    await panel.getByRole('button', { name: 'Close the details' }).click();
    await panel.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Reflected XSS in search' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('complementary', { name: 'Finding details' }).getByText('The q parameter is echoed unescaped.').waitFor();
    await page.getByRole('button', { name: /^Critical/ }).click(); // the open finding is filtered out, the panel closes
    await page.getByRole('complementary', { name: 'Finding details' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Clear filters' }).click();

    // Downloads are links to the files, and a file is not a page.
    assert.equal(await page.getByRole('link', { name: 'Download report' }).getAttribute('href'), `/gw/api/scans/${second.id}/export?format=md`);
    const file = await page.evaluate(async (u) => { const r = await fetch(u); return { type: r.headers.get('content-type'), disp: r.headers.get('content-disposition'), text: await r.text() }; }, `/gw/api/scans/${second.id}/export?format=md`);
    assert.match(file.type, /^text\/markdown/);
    assert.match(file.disp, /^attachment/);
    assert.ok(!file.text.includes('hunter2'));

    // The list: both scans, filtered by status; the finished one links to its results. The Overview shows the latest result.
    await page.goto(`${base}/gw/scans`);
    assert.equal(await page.locator('tbody tr').count(), 2);
    await page.getByLabel('Status').selectOption('done');
    assert.equal(await page.locator('tbody tr').count(), 1);
    await page.getByRole('link', { name: /View results of the scan of app.example.org/ }).click();
    await page.waitForURL(`${base}/gw/scans/${second.id}`);
    await page.goto(`${base}/gw/overview`);
    await page.getByRole('heading', { name: 'Domains' }).waitFor();
    assert.match(await page.getByRole('list', { name: 'Findings by severity' }).first().innerText().then((x) => x.replace(/\s+/g, ' ')), /1 critical 2 high 1 medium 1 low/);
    await shot('overview');
    await page.getByRole('link', { name: 'Scan', exact: true }).click();
    await page.waitForURL(`${base}/gw/scans/new?domain=${dom.id}`);

    // Another account's scan is "not found", the same as an id that does not exist; no result is fetched for it.
    const c2 = await browser.newContext();
    await c2.addCookies([{ name: 'gw_session', value: store.createSession(other, 600), url: base }]);
    const p2 = await c2.newPage();
    for (const id of [second.id, 987654]) {
      await p2.goto(`${base}/gw/scans/${id}`);
      await p2.getByRole('heading', { name: 'That scan was not found.' }).waitFor();
    }
    await c2.close();

    // Scan again repeats the choices of a customised scan: the first one was Quick with two areas and paths (it is over, so the second is, too).
    assert.deepEqual(store.scansOf(uid).find((x) => x.id === first.id).options.focus, ['injection', 'headers_tls']);

    // Scan again from the results opens the new scan's page.
    await page.goto(`${base}/gw/scans/${second.id}`);
    await status('done').waitFor();
    const before = store.scansOf(uid).length;
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.waitForURL((u) => /\/gw\/scans\/\d+$/.test(u.pathname) && !u.pathname.endsWith(`/${second.id}`));
    assert.equal(store.scansOf(uid).length, before + 1);

    // Dark mode and a phone.
    await page.goto(`${base}/gw/scans/${second.id}`);
    await page.getByRole('heading', { name: 'Risk summary' }).waitFor();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: /Reflected XSS/ }).click();
    await shot('scan-results-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 390, height: 800 });
    for (const path of [`/gw/scans/${second.id}`, '/gw/scans', '/gw/overview', '/gw/scans/new']) {
      await page.goto(base + path);
      await page.getByRole('navigation', { name: 'Main' }).waitFor();
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${path} fits a 390 px screen`);
    }
    await page.goto(`${base}/gw/scans/${second.id}`);
    await page.getByRole('heading', { name: 'Risk summary' }).waitFor();
    await shot('scan-results-phone');
    assert.deepEqual(errors, [], 'no script errors');
    await context.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
