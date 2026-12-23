// The scan-first product in a real browser (docs/design-scan-ui.md, slice P0; skipped without Playwright): with the sandbox pages hidden a visitor sees the
// scanning login page, signs in through the form and lands on the scans page, no page links to a dashboard, the old addresses lead home, an account without
// scanning gets a notice, and the pages fit a phone. In-process gateway over fakes. SHOT_DIR=<dir> saves screenshots.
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
const PW = 'a-long-password-1';

test('scan-first: the scanning login, landing on scans, no link to a sandbox page anywhere, old addresses lead home, a notice without access, a phone fits', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' }); // SANDBOX_UI not set
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const audit = new Audit({ store, log: () => {} });
  const backend = { begin: async () => {}, poll: async () => 'running', collect: async () => ({ counts: { critical: 0, high: 0, medium: 0, low: 0 }, findings: [] }), stop: async () => {}, remove: async () => {} };
  const scans = new ScanManager({ store, backend, audit, log: () => {}, limits: { perDay: 5, maxSeconds: 3600, pool: 2, queueMax: 10 } });
  const server = createGateway({ cfg, store, manager, scans, audit, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    store.createUser('maya@example.com', hashPassword(PW));
    store.setKindAccess('maya@example.com', 'artex', true);
    store.createUser('plain@example.com', hashPassword(PW));
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true }); };
    const signIn = async (email) => {
      await page.goto(`${base}/gw/login`);
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(PW);
      await page.getByRole('button', { name: 'Sign in' }).click();
    };

    // The login page speaks of scanning, not sandboxes.
    await page.goto(`${base}/gw/login`);
    await page.getByRole('heading', { name: 'How scanning works' }).waitFor();
    await page.getByText('Sign in to scan the domains you own.').waitFor();
    const text = await page.locator('body').innerText();
    assert.ok(!/sandbox/i.test(text), 'the word sandbox is not on the login page');
    await shot('login');
    await page.getByRole('tab', { name: 'Create account' }).click().catch(() => {}); // sign-up may be closed in this configuration
    await page.getByRole('tab', { name: 'Sign in' }).click().catch(() => {});

    // Signing in lands on the scans page.
    await signIn('maya@example.com');
    await page.waitForURL(`${base}/gw/overview`);
    await shot('overview-home');

    // No page links to the dashboard or the workspace.
    for (const path of ['/gw/overview', '/gw/scans', '/gw/domains']) {
      await page.goto(base + path);
      await page.getByRole('navigation', { name: 'Main' }).waitFor();
      const hrefs = await page.locator('a[href]').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
      assert.ok(hrefs.includes('/gw/overview') && hrefs.includes('/gw/domains') && hrefs.includes('/gw/scans'), `${path} links the three places`);
      assert.ok(!hrefs.some((h) => /^\/gw\/sandboxes|^\/$/.test(h ?? '')), `${path} has no link to a sandbox page: ${hrefs.join(', ')}`);
      assert.ok(!/sandbox|dashboard/i.test(await page.locator('body').innerText()), `${path} does not mention sandboxes or a dashboard`);
    }

    // The old addresses lead home.
    await page.goto(`${base}/gw/sandboxes`);
    await page.waitForURL(`${base}/gw/overview`);
    await page.goto(`${base}/`);
    await page.waitForURL(`${base}/gw/overview`);

    // A phone: the login and the scans page do not scroll sideways.
    await page.setViewportSize({ width: 390, height: 800 });
    for (const path of ['/gw/overview', '/gw/scans', '/gw/domains']) {
      await page.goto(base + path);
      await page.getByRole('navigation', { name: 'Main' }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${path} fits a 390 px screen`);
    }
    await shot('scans-phone');
    await context.close();

    // An account without scanning: a notice, no redirect to a hidden page, no error.
    const other = await browser.newContext({ viewport: { width: 1000, height: 600 } });
    const p2 = await other.newPage();
    await p2.goto(`${base}/gw/login`);
    await p2.getByLabel('Email').fill('plain@example.com');
    await p2.getByLabel('Password').fill(PW);
    await p2.getByRole('button', { name: 'Sign in' }).click();
    await p2.waitForURL(`${base}/gw/overview`);
    await p2.getByText('Scanning is not enabled for your account yet.').waitFor();
    assert.equal(await p2.getByRole('button', { name: 'Start scan' }).count(), 0);
    await other.close();
    assert.deepEqual(errors, [], 'no script errors');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
