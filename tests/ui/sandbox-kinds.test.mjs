// The Create dialog's type picker, in a real browser (docs/plan-multi-sandbox.md, part 4): shown only to an account that was granted another kind,
// the choice is what gets created, and the list marks a sandbox of another kind. An account without the grant sees the plain dialog.
// In-process gateway with a second, test-only kind over a fake runner. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { SandboxManager } from '../../gateway/src/sandbox.js';
import { createGateway } from '../../gateway/src/server.js';
import { KINDS } from '../../common/kinds.js';
import { loadBrowser } from './browser.mjs';

let browser = null;
let why = '';
before(async () => {
  const b = await loadBrowser();
  if (b.available) browser = await b.launch(); else why = b.why;
});
after(async () => { await browser?.close(); });

const freePort = () => new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });
const DEMO = Object.freeze({ id: 'demo', label: 'Demo kind', description: 'A second kind, for tests.', connect: 'harness-token', port: 0 });

test('the kind picker: only for an account granted another kind; the choice is created; the list marks it', async (t) => {
  if (!browser) return t.skip(why);
  const standIn = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>h</title><p>sandbox</p>'));
  await new Promise((r) => standIn.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = { ...loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' }), enabledKinds: ['dsh', 'demo'] };
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const entry = async (id) => { const e = { host: '127.0.0.1', port: standIn.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
  manager.ready = entry;
  manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, kinds: { ...KINDS, demo: DEMO }, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const granted = store.createUser('granted@example.com', hashPassword('a-long-password-1'));
    const plain = store.createUser('plain@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('granted@example.com', 'demo', true);
    const open = async (uid) => {
      store.markWelcomed(uid);
      const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
      await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${base}/`);
      await page.getByRole('button', { name: /^Sandboxes, current:/ }).click();
      const panel = page.getByRole('dialog', { name: 'Your sandboxes' });
      await panel.waitFor();
      await panel.getByRole('button', { name: 'New sandbox' }).click();
      return { page, panel, errors, context };
    };
    const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };

    // an account without the grant: the plain dialog, no picker, and a harness sandbox is what it creates
    const p = await open(plain);
    assert.equal(await p.panel.getByRole('radio').count(), 0, 'no picker without a grant');
    await p.panel.getByLabel('Name for the new sandbox').fill('Plain one');
    await p.panel.getByRole('button', { name: 'Create and open' }).click();
    await p.panel.waitFor({ state: 'detached' });
    assert.equal(store.sandboxesOf(plain).find((s) => s.name === 'Plain one').kind, 'dsh');
    assert.deepEqual(p.errors, []);
    await p.context.close();

    // an account with it: both types are offered, the harness is the default, and the choice is what gets created
    const g = await open(granted);
    const radios = g.panel.getByRole('radio');
    assert.equal(await radios.count(), 2);
    assert.equal(await g.panel.getByRole('radio', { name: /Harness|Workspace|DeepSeek/i }).first().isChecked(), true, 'the default kind is preselected');
    await g.panel.getByRole('radio', { name: /Demo kind/ }).check();
    await g.panel.getByLabel('Name for the new sandbox').fill('Second kind');
    await shot(g.page, 'kind-picker');
    await g.panel.getByRole('button', { name: 'Create and open' }).click();
    await g.panel.waitFor({ state: 'detached' });
    assert.equal(store.sandboxesOf(granted).find((s) => s.name === 'Second kind').kind, 'demo');
    await g.page.getByRole('button', { name: /^Sandboxes, current:/ }).click();
    const rows = await g.panel.locator('li').allInnerTexts();
    assert.match(rows.find((r) => r.includes('Second kind')), /Demo kind ·/, 'the list names the kind');
    assert.doesNotMatch(rows.find((r) => r.includes('Workspace')), /Demo kind/, 'the harness sandbox carries no badge');
    // Cancel and reopen: the choice starts again at the default
    await g.panel.getByRole('button', { name: 'New sandbox' }).click();
    assert.equal(await g.panel.getByRole('radio', { name: /Demo kind/ }).isChecked(), false);
    assert.deepEqual(g.errors, []);
    await g.context.close();
  } finally { server.closeAllConnections(); server.close(); standIn.close(); }
});
