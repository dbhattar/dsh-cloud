// The Domains page in a real browser (docs/design-verified-domains.md, stage 1): an ARTEX account adds a domain, sees the TXT record to publish,
// a check before publishing says so, a check after publishing verifies it, removing works; an account without ARTEX is sent away.
// In-process gateway over a fake runner and a fake DNS resolver. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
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

test('domains page: add, see the record, check before and after publishing, remove; no ARTEX grant, no page', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ENABLED_KINDS: 'dsh,artex' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  let published = [];
  const server = createGateway({ cfg, store, manager, log: () => {}, domainResolver: async () => published });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const granted = store.createUser('granted@example.com', hashPassword('a-long-password-1'));
    const plain = store.createUser('plain@example.com', hashPassword('a-long-password-1'));
    store.setKindAccess('granted@example.com', 'artex', true);
    const open = async (uid) => {
      const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
      await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      return { page, errors, context };
    };
    const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true }); };

    const p = await open(plain);
    await p.page.goto(`${base}/gw/sandboxes`);
    await p.page.getByRole('heading', { name: 'Your sandboxes' }).waitFor();
    await p.page.getByRole('button', { name: /^Open / }).first().waitFor(); // the list, and so the kinds, have loaded
    assert.equal(await p.page.getByRole('link', { name: 'Domains' }).count(), 0, 'no Domains link without ARTEX');
    await p.page.goto(`${base}/gw/domains`);
    assert.equal(new URL(p.page.url()).pathname, '/gw/sandboxes', 'an account without ARTEX is sent to its sandboxes');
    await p.context.close();

    const g = await open(granted);
    await g.page.goto(`${base}/gw/sandboxes`);
    await g.page.getByRole('link', { name: 'Domains' }).waitFor();
    await shot(g.page, 'sandboxes-with-domains-link');
    await g.page.getByRole('link', { name: 'Domains' }).click();
    await g.page.waitForURL(`${base}/gw/domains`);
    await g.page.getByRole('heading', { name: 'Your domains' }).waitFor();
    await g.page.getByText('No domains yet.').waitFor();
    await g.page.getByLabel('Domain').fill('https://bad.example.org/x');
    await g.page.getByRole('button', { name: 'Add domain' }).click();
    await g.page.getByRole('alert').waitFor();
    assert.match(await g.page.getByRole('alert').innerText(), /plain domain name/);
    assert.equal(store.domainsOf(granted).length, 0);

    await g.page.getByLabel('Domain').fill('App.Example.org');
    await g.page.getByRole('button', { name: 'Add domain' }).click();
    await g.page.getByText('app.example.org', { exact: true }).waitFor();
    const token = store.domainsOf(granted)[0].token;
    await g.page.getByText('_dsh-verify.app.example.org').waitFor();
    await g.page.getByText(`dsh-verify=${token}`).waitFor();
    await shot(g.page, 'domains-pending');

    await g.page.getByRole('button', { name: 'Check now' }).click();
    await g.page.getByText('Record not found yet').waitFor();
    assert.deepEqual(store.verifiedDomainsOf(granted), []);

    published = [[`dsh-verify=${token}`]];
    await g.page.getByRole('button', { name: 'Check now' }).click();
    await g.page.getByText('Verified', { exact: true }).waitFor();
    assert.equal(await g.page.getByText(`dsh-verify=${token}`).count(), 0, 'nothing left to publish once verified');
    assert.equal(await g.page.getByRole('button', { name: 'Check now' }).count(), 0);
    assert.deepEqual(store.verifiedDomainsOf(granted), ['app.example.org']);
    await shot(g.page, 'domains-verified');

    await g.page.getByLabel('Domain').fill('api.example.org');
    await g.page.getByRole('button', { name: 'Add domain' }).click();
    await g.page.getByText('api.example.org', { exact: true }).waitFor();
    assert.equal(await g.page.getByRole('button', { name: 'Check now' }).count(), 1, 'only the pending one can be checked');
    await shot(g.page, 'domains-mixed');
    await g.page.setViewportSize({ width: 390, height: 800 });
    await shot(g.page, 'domains-mobile');
    await g.page.setViewportSize({ width: 1000, height: 800 });

    await g.page.getByRole('button', { name: 'Remove api.example.org' }).click();
    await g.page.getByText('api.example.org', { exact: true }).waitFor({ state: 'detached' });
    await g.page.getByRole('button', { name: 'Remove app.example.org' }).click();
    await g.page.getByText('No domains yet.').waitFor();
    await shot(g.page, 'domains-empty');
    assert.deepEqual(store.domainsOf(granted), []);
    assert.deepEqual(g.errors, []);
    await g.context.close();
  } finally { server.closeAllConnections(); server.close(); }
});
