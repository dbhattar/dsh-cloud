// Comparing scans in a real browser (docs/design-scan-ui.md, P4): the scan page marks new findings and lists the ones not seen, with the caution that
// "not seen" is not "fixed"; "Show only new" filters; the Overview domain card shows the trend of serious findings. Seeded rows, in-process gateway.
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

test('scan page: new findings marked, not-seen list with its caution, only-new filter; overview: a trend of serious findings', async (t) => {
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
    let at = Date.now() - 10 * 86400_000;
    const seed = (findings, counts) => {
      const s = store.createScan(uid, { domain: 'a.example.org', profile: 'web_api', timeoutSeconds: 600 }, (at += 86400_000));
      store.saveFindings(s.id, findings);
      store.moveScan(s.id, ['queued'], 'done', { finishedAt: at + 1000, counts });
      return s.id;
    };
    seed([F('Exposed .env', 'high', 'https://a.example.org/.env'), F('Open admin', 'critical', 'https://a.example.org/admin'), F('Old banner', 'low', 'https://a.example.org/')], { critical: 1, high: 1, medium: 0, low: 1 });
    seed([F('Exposed .env', 'high', 'https://a.example.org/.env'), F('Old banner', 'low', 'https://a.example.org/')], { critical: 0, high: 1, medium: 0, low: 1 });
    const last = seed([F('Exposed .env', 'high', 'https://a.example.org/.env'), F('Debug page', 'medium', 'https://a.example.org/debug')], { critical: 0, high: 1, medium: 1, low: 0 });
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(`${base}/gw/scans/${last}`);
    await page.getByRole('heading', { name: 'Since the previous scan' }).waitFor();
    assert.match(await page.getByText(/new · .* still present/).innerText(), /1 new · 1 still present · 1 not seen this time/);
    assert.match(await page.locator('body').innerText(), /does not mean fixed/);
    const rows = page.locator('tbody tr');
    assert.equal(await rows.count(), 2);
    assert.equal(await page.locator('tbody tr', { hasText: 'Debug page' }).getByText('New').count(), 1);
    assert.equal(await page.locator('tbody tr', { hasText: 'Exposed .env' }).getByText('New').count(), 0, 'a repeated finding is not marked new');
    await page.getByText('Not seen this time (1)').click();
    await page.getByText('Old banner').first().waitFor();
    await page.getByLabel('Show only new findings').check();
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /Debug page/);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/scan-compare.png`, fullPage: true });
    await page.getByRole('button', { name: 'Clear filters' }).click();
    assert.equal(await rows.count(), 2);

    await page.goto(`${base}/gw/scans/${store.scansOf(uid)[2].id}`);
    await page.getByRole('heading', { name: 'Findings' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Since the previous scan' }).count(), 0, 'the first scan has nothing to compare with');

    await page.goto(`${base}/gw/overview`);
    await page.getByText(/High and critical findings over the last 3 scans: 2, 1, 1 \(now 1, down from 2\)/).waitFor();
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/overview-trend.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();
  } finally { server.closeAllConnections(); server.close(); }
});
