// The Scans page in a real browser (slice S1, skipped without Playwright): an ARTEX account with no verified domain is pointed at Domains, one with a
// verified domain starts a scan, watches it move on, cancels it (second click needed), starts another and reads its counts; a second scan while one is
// active is refused with a message. In-process gateway over a fake scan backend; the test drives the manager's tick. SHOT_DIR=<dir> saves screenshots.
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

test('scans page: nothing to scan without a verified domain; start, watch, cancel with a second click, read the counts; one at a time', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const audit = new Audit({ store, log: () => {} });
  const state = new Map();
  const backend = { begin: async (j) => { state.set(j.scanId, 'running'); }, poll: async (id) => state.get(id) ?? 'unknown', collect: async () => ({ counts: { critical: 0, high: 1, medium: 2, low: 3 }, findings: [{ name: '<img src=x onerror="window.__pwned=1"> Exposed .env', severity: 'high', vulnclass: 'info_disclosure', summary: 'Anyone can read the file. [click](javascript:alert(1))', evidence: 'GET /.env\nDB_PASSWORD=hunter2hunter2', verification_status: 'verified', assets: ['https://app.example.org/.env'] }] }), stop: async () => {}, remove: async (id) => { state.delete(id); } };
  const scans = new ScanManager({ store, backend, audit, log: () => {}, limits: { perDay: 5, maxSeconds: 3600, pool: 2, queueMax: 10 } });
  const server = createGateway({ cfg, store, manager, scans, audit, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('scanner@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('scanner@example.com', 'artex', true);
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true }); };

    await page.goto(`${base}/gw/sandboxes`);
    await page.getByRole('link', { name: 'Scans' }).waitFor();
    await page.getByRole('link', { name: 'Scans' }).click();
    await page.waitForURL(`${base}/gw/scans`);
    await page.getByRole('heading', { name: 'Your scans' }).waitFor();
    await page.getByText('Nothing to scan yet.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Start scan' }).count(), 0, 'no form without a verified domain');
    await shot('scans-empty');

    const dom = store.declareDomain(uid, 'app.example.org');
    store.markDomainChecked(uid, dom.id, true);
    await page.reload();
    await page.getByRole('button', { name: 'Start scan' }).waitFor();
    assert.equal(await page.getByLabel('Domain').inputValue(), String(dom.id));
    await page.getByLabel('Type').selectOption('recon_surface');
    await page.getByLabel('Time limit (minutes)').fill('10');
    await page.getByRole('button', { name: 'Start scan' }).click();
    await page.getByText('Waiting for a place').waitFor();
    assert.equal(store.scansOf(uid)[0].timeoutSeconds, 600);
    assert.equal(store.scansOf(uid)[0].profile, 'recon_surface');

    await scans.tick();
    await new Promise((r) => setImmediate(r));
    await page.getByText('Running', { exact: true }).waitFor({ timeout: 9000 }); // the page refreshes every 5 s while a scan is active
    await shot('scans-running');

    // One at a time: a second start is refused, and the page says why.
    await page.getByRole('button', { name: 'Start scan' }).click();
    await page.getByRole('alert').waitFor();
    assert.match(await page.getByRole('alert').innerText(), /already have a scan/);
    assert.equal(store.scansOf(uid).length, 1);

    // Cancel needs a second click.
    await page.getByRole('button', { name: /Cancel the scan of app.example.org/ }).click();
    await page.getByRole('button', { name: /Cancel the scan of app.example.org/ }).filter({ hasText: 'Confirm cancel' }).waitFor();
    assert.equal(store.scansOf(uid)[0].status, 'running', 'the first click cancelled nothing');
    await page.getByRole('button', { name: /Cancel the scan of app.example.org/ }).click();
    await page.getByText('You cancelled it.').waitFor();
    await scans.tick();
    await page.reload();
    await page.getByText('Stopped', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Cancel the scan/ }).count(), 0, 'nothing left to cancel');

    // A second scan runs to its end and shows its counts.
    await page.getByRole('button', { name: 'Start scan' }).click();
    await page.getByText('Waiting for a place').waitFor();
    await scans.tick(); await new Promise((r) => setImmediate(r));
    state.set(store.scansOf(uid)[0].id, 'finished');
    await scans.tick();
    await page.reload();
    await page.getByText('Finished', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Findings by severity').first().innerText().then((x) => x.replace(/\s+/g, ' ')), '0 critical 1 high 2 medium 3 low');
    await shot('scans-done');

    // Results: the findings are text (a name that is markup shows as characters and runs nothing), a secret is masked, downloads are links to the files.
    const doneCard = page.locator('li', { hasText: 'Finished' });
    await doneCard.getByRole('button', { name: /Show the findings/ }).click();
    await page.getByText('not verified').waitFor();
    await page.getByText('Exposed .env').waitFor();
    assert.match(await page.getByText('Exposed .env').first().innerText(), /^<img src=x onerror="window.__pwned=1"> Exposed \.env$/, 'markup in a name is shown as text');
    assert.equal(await page.locator('main img').count(), 0, 'no element was made from it');
    assert.equal(await page.evaluate(() => window.__pwned), undefined, 'and nothing ran');
    assert.equal(await page.locator('main a[href^="javascript:"]').count(), 0, 'no link was made from the summary');
    const evidence = await page.locator('pre').first().innerText();
    assert.match(evidence, /DB_PASSWORD=\[redacted\]/);
    assert.ok(!evidence.includes('hunter2'), 'the password is masked');
    const sid = store.scansOf(uid).find((x) => x.status === 'done').id;
    assert.equal(await page.getByRole('link', { name: /Markdown/ }).getAttribute('href'), `/gw/api/scans/${sid}/export?format=md`);
    const file = await page.evaluate(async (u) => { const r = await fetch(u); return { type: r.headers.get('content-type'), disp: r.headers.get('content-disposition'), text: await r.text() }; }, `/gw/api/scans/${sid}/export?format=md`);
    assert.match(file.type, /^text\/markdown/);
    assert.match(file.disp, /^attachment/);
    assert.ok(!file.text.includes('hunter2'));
    await shot('scans-findings');
    await doneCard.getByRole('button', { name: /Hide the findings/ }).click();
    await page.getByText('not verified').waitFor({ state: 'detached' });

    // Scan again: the same domain, type and time limit, as a new scan.
    const before = store.scansOf(uid).length;
    await doneCard.getByRole('button', { name: /again/ }).click();
    await page.getByText('Waiting for a place').waitFor();
    assert.equal(store.scansOf(uid).length, before + 1);
    assert.deepEqual(errors, [], 'no script errors');
    await context.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
