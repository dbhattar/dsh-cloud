// Test accounts on the Domains page in a real browser (docs/design-scan-ui.md, P3): only a verified domain offers them, saving one shows a name and a
// username but never the password (not in the page, not in the stored row), the password field is masked, replacing and removing work.
// In-process gateway, fake runner and resolver. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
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
const PW = 'Browser-T3st-Pa55';

test('test accounts: offered on a verified domain only, password masked and never shown, replace and remove', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const server = createGateway({ cfg, store, manager, log: () => {}, domainResolver: async () => [] });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('tester@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('tester@example.com', 'artex', true);
    const ok = store.declareDomain(uid, 'ok.example.org');
    store.markDomainChecked(uid, ok.id, true);
    store.declareDomain(uid, 'later.example.org');
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/gw/domains`);
    await page.getByRole('heading', { name: 'Your domains' }).waitFor();
    await page.getByRole('button', { name: 'Remove later.example.org' }).waitFor();
    assert.equal(await page.getByText('Test accounts').count(), 1, 'only the verified domain offers them');
    await page.getByText('Test accounts').click();
    const pw = page.getByLabel('Password', { exact: true });
    assert.equal(await pw.getAttribute('type'), 'password', 'the field is masked');
    await page.getByLabel('Name', { exact: true }).fill('Regular user');
    await page.getByLabel('Username', { exact: true }).fill('tester@ok.example.org');
    await pw.fill(PW);
    await page.getByRole('button', { name: 'Save test account' }).click();
    await page.getByText('password hidden').waitFor();
    assert.match(await page.locator('body').innerText(), /Regular user/);
    assert.doesNotMatch(await page.content(), new RegExp(PW), 'the password is not in the page');
    assert.equal(await pw.inputValue(), '', 'the form is cleared');
    assert.equal(store.credentialsOf(uid, ok.id).length, 1);
    assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM scan_credentials').all()), new RegExp(PW), 'sealed at rest');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/test-accounts.png`, fullPage: true });
    const before = store.db.prepare('SELECT secret FROM scan_credentials').get().secret;
    await page.getByRole('button', { name: 'Replace the password of Regular user' }).click();
    await page.getByRole('button', { name: 'Replace password' }).waitFor();
    assert.equal(await page.getByLabel('Name', { exact: true }).isDisabled(), true, 'the name stays');
    await pw.fill(`${PW}-2`);
    await page.getByRole('button', { name: 'Replace password' }).click();
    await page.getByRole('button', { name: 'Save test account' }).waitFor();
    assert.notEqual(store.db.prepare('SELECT secret FROM scan_credentials').get().secret, before);
    await page.getByRole('button', { name: 'Remove Regular user' }).click();
    assert.equal(store.credentialsOf(uid, ok.id).length, 1, 'one click only asks');
    await page.getByRole('button', { name: 'Remove for good?' }).click();
    await page.getByText('password hidden').waitFor({ state: 'detached' });
    assert.equal(store.credentialsOf(uid, ok.id).length, 0);
    assert.deepEqual(errors, []);
    await context.close();
  } finally { server.closeAllConnections(); server.close(); }
});
