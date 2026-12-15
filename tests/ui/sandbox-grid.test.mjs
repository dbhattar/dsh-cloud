// The all-sandboxes page in a real browser: every sandbox as a card (name, kind in words, state, storage, created), the one in use marked, clicking a card
// makes it active and opens the workspace on it, and the workspace's account bar links to the page. In-process gateway with the real manager over a fake
// runner; each sandbox is a stand-in web server that says which sandbox it is. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

test('the sandbox grid: cards for every sandbox, click opens that sandbox in the workspace, the bar links back to the grid', async (t) => {
  if (!browser) return t.skip(why);
  const servers = new Map();
  const standIn = async (id) => {
    if (!servers.has(id)) {
      const srv = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>h</title><p id="who">Sandbox ${id}</p>`));
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      servers.set(id, srv);
    }
    return servers.get(id);
  };
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = { ...loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_RUNNING_PER_USER: '1' }), enabledKinds: ['dsh', 'artex'] };
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh', ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const entry = async (id) => { const h = await standIn(id); const e = { host: '127.0.0.1', port: h.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
  manager.ready = entry;
  manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('grid@example.com', hashPassword('a-long-password-1'));
    store.markWelcomed(uid);
    store.setKindAccess('grid@example.com', 'artex', true);
    const second = store.createSandbox(uid, { name: 'Pentest', kind: 'artex' });
    const third = store.createSandbox(uid, { name: 'Client A', kind: 'dsh' });
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };

    // 1. the grid: three cards, each with its name and kind in words; the one in use is marked
    await page.goto(`${base}/gw/sandboxes`);
    const cards = page.locator('ul > li button[aria-label^="Open "]');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 3);
    const text = await cards.allInnerTexts();
    assert.match(text[0], /Workspace[\s\S]*In use[\s\S]*Agent workspace/);
    assert.match(text[1], /Pentest[\s\S]*ARTEX/);
    assert.doesNotMatch(text[1], /In use/);
    assert.match(text[2], /Client A[\s\S]*Agent workspace/);
    assert.match(text[2], /Created \w{3} \d{1,2}, \d{4}/);
    await shot('grid');

    // 2. click a card: it becomes the active sandbox and the workspace opens on it
    await page.getByRole('button', { name: 'Open Pentest' }).click();
    await page.waitForURL(`${base}/`);
    await page.frameLocator('iframe[title="Workspace"]').getByText(`Sandbox ${second.id}`).waitFor({ timeout: 15000 });
    assert.equal(store.activeSandboxId(uid), second.id);

    // 3. the workspace's bar links back to the grid, which now marks Pentest
    await page.getByRole('link', { name: 'All sandboxes' }).click();
    await page.waitForURL(`${base}/gw/sandboxes`);
    await page.getByRole('button', { name: 'Open Pentest' }).waitFor();
    assert.match(await page.getByRole('button', { name: 'Open Pentest' }).innerText(), /In use/);
    assert.doesNotMatch(await page.getByRole('button', { name: 'Open Workspace' }).innerText(), /In use/);

    // 4. clicking the one already in use just opens it, changing nothing
    await page.getByRole('button', { name: 'Open Pentest' }).click();
    await page.waitForURL(`${base}/`);
    assert.equal(store.activeSandboxId(uid), second.id);

    // 5. the grid's link goes back to the workspace; signed out, the page asks to sign in and returns to it
    await page.goto(`${base}/gw/sandboxes`);
    await page.getByRole('link', { name: /^Open / }).click();
    await page.waitForURL(`${base}/`);
    const out = await browser.newContext();
    const p2 = await out.newPage();
    await p2.goto(`${base}/gw/sandboxes`);
    assert.match(p2.url(), /\/gw\/login\?next=%2Fgw%2Fsandboxes/);
    // 6. signing in lands on the grid, not in the active sandbox; a page that was asked for still wins
    const fresh = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    const p3 = await fresh.newPage();
    await p3.goto(`${base}/gw/login`);
    await p3.getByRole('form', { name: 'Sign in' }).getByLabel('Email').fill('grid@example.com');
    await p3.getByRole('form', { name: 'Sign in' }).getByLabel('Password').fill('a-long-password-1');
    await Promise.all([p3.waitForURL(`${base}/gw/sandboxes`), p3.getByRole('form', { name: 'Sign in' }).getByRole('button', { name: 'Sign in' }).click()]);
    await p3.getByRole('button', { name: 'Open Pentest' }).waitFor();
    await fresh.clearCookies();
    await p3.goto(`${base}/gw/login?next=%2F`);
    await p3.getByRole('form', { name: 'Sign in' }).getByLabel('Email').fill('grid@example.com');
    await p3.getByRole('form', { name: 'Sign in' }).getByLabel('Password').fill('a-long-password-1');
    await Promise.all([p3.waitForURL(`${base}/`), p3.getByRole('form', { name: 'Sign in' }).getByRole('button', { name: 'Sign in' }).click()]);
    await fresh.close();
    assert.deepEqual(errors, []);
    await out.close();
    void third;
  } finally { server.closeAllConnections(); server.close(); for (const s of servers.values()) s.close(); }
});
