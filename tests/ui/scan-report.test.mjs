// The scanner report on the scan page in a real browser: a scan with no findings still shows what the scanner did, the report as text (a hostile report is
// shown as characters, no element or script comes from it), and the download. Seeded rows, in-process gateway.
// Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { ScanManager } from '../../gateway/src/scans.js';
import { createGateway } from '../../gateway/src/server.js';
import { loadBrowser } from './browser.mjs';

let browser = null;
let why = '';
before(async () => { const b = await loadBrowser(); if (b.available) browser = await b.launch(); else why = b.why; });
after(async () => { await browser?.close(); });
const freePort = () => new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });
const F = (name, severity, asset) => ({ severity, name, vulnclass: 'info_disclosure', summary: 'summary', evidence: 'evidence', status: 'open', verification: 'verified', assets: [asset] });

test('a scan with no findings still shows the scanner report as text and offers the download; a scan from before reports were kept says so', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const backend = { begin: async () => {}, poll: async () => 'running', collect: async () => ({ counts: {} }), stop: async () => {} };
  const scans = new ScanManager({ store, backend, log: () => {}, limits: { perDay: 50, maxSeconds: 3600, pool: 2, queueMax: 10 } });
  const server = createGateway({ cfg, store, manager, scans, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('tester@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('tester@example.com', 'artex', true);
    const dom = store.declareDomain(uid, 'a.example.org');
    store.markDomainChecked(uid, dom.id, true);
    const seed = (report, activity) => {
      const s = store.createScan(uid, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, Date.now());
      store.saveFindings(s.id, []);
      if (report !== undefined) store.saveReport(s.id, report, activity);
      store.moveScan(s.id, ['queued'], 'done', { finishedAt: Date.now(), counts: { critical: 0, high: 0, medium: 0, low: 0 } });
      return s.id;
    };
    const hostile = '# What I did\n\nChecked **headers** and [a link](https://evil.example/x) <img src=x onerror="window.__pwned=1">\n\n- tried /admin: 404\n- tried /.env: 404\n\n```\n<script>window.__pwned=1</script>\n```';
    const withReport = seed(hostile, { toolCalls: 12, wallSeconds: 95 });
    const old = seed(undefined);
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(`${base}/gw/scans/${withReport}`);
    await page.getByRole('heading', { name: 'Nothing was found.' }).waitFor();
    await page.getByRole('heading', { name: 'Scanner report' }).waitFor();
    assert.match(await page.locator('body').innerText(), /The scanner ran 12 commands and requests over 1 min 35 s\./);
    const download = page.getByRole('link', { name: 'Download report' });
    assert.equal(await download.count(), 1, 'the download is there with no findings');
    assert.equal(await download.getAttribute('href'), `/gw/api/scans/${withReport}/export?format=md`);
    const report = page.locator('details');
    assert.equal(await report.evaluate((e) => e.open), true, 'open when there are no findings');
    const text = await report.innerText();
    assert.match(text, /What I did/);
    assert.match(text, /tried \/admin: 404/);
    assert.match(text, /window\.__pwned=1/, 'underscores in names are kept');
    assert.match(text, /<img src=x onerror=/, 'markup is shown as the characters it is');
    assert.match(text, /<script>window\.__pwned=1<\/script>/);
    assert.equal(await report.locator('a, img, script').count(), 0, 'no link, image or script element comes from the report');
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/scan-report-empty.png`, fullPage: true });
    const file = await page.evaluate(async (u) => (await fetch(u)).text(), `/gw/api/scans/${withReport}/export?format=md`);
    assert.match(file, /tried \/admin: 404/);

    await page.goto(`${base}/gw/scans/${old}`);
    await page.getByRole('heading', { name: 'Nothing was found.' }).waitFor();
    await page.getByText('No scanner report was kept for this scan.').waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  } finally { server.closeAllConnections(); server.close(); }
});
