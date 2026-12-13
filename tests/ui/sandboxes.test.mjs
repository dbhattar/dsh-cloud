// Several sandboxes per account, in a real browser (part 3 of docs/plan-multi-sandbox.md): the switcher in the account bar, creating,
// switching, renaming and deleting a sandbox with the typed-name confirmation. In-process gateway with the real manager over a fake runner;
// each sandbox is a small stand-in web server that says which sandbox it is. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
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

test('the sandbox switcher: create, switch, rename, delete with the typed name; the workspace frame follows the active sandbox', async (t) => {
  if (!browser) return t.skip(why);
  const harnesses = new Map(); // sandbox id -> stand-in server
  const harnessOf = async (id) => {
    if (!harnesses.has(id)) {
      const srv = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>h</title><body><p id="who">Harness of sandbox ${id}</p></body>`));
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      harnesses.set(id, srv);
    }
    return harnesses.get(id);
  };
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_RUNNING_PER_USER: '1', MAX_SANDBOXES_PER_USER: '4' });
  const removed = [];
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async (id, o) => { removed.push({ id, ...o }); } };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  // The sandbox is "running" as soon as it is asked for, and serves from its own stand-in.
  const entry = async (id) => { const h = await harnessOf(id); const e = { host: '127.0.0.1', port: h.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
  manager.ready = entry;
  manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('multi@example.com', hashPassword('a-long-password-1'));
    store.markWelcomed(uid);
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };
    const frame = page.frameLocator('iframe[title="Workspace"]');
    const panel = page.getByRole('dialog', { name: 'Your sandboxes' });
    const openPanel = async () => { await page.getByRole('button', { name: /^Sandboxes, current:/ }).click(); await panel.waitFor(); };

    // 1. a first visit: one sandbox, called Workspace, its frame loaded; no Delete offered for the only one
    await page.goto(`${base}/`);
    await frame.getByText('Harness of sandbox 1').waitFor({ timeout: 15000 });
    await openPanel();
    assert.equal(await panel.getByRole('button', { name: /^Delete / }).count(), 0, 'the only sandbox cannot be deleted, so no button');
    await shot('1-one-sandbox');

    // 2. create: the dialog asks for a name, the new sandbox opens
    await panel.getByRole('button', { name: 'New sandbox' }).click();
    const create = panel.getByRole('button', { name: 'Create and open' });
    assert.equal(await create.isDisabled(), true, 'no name, no create');
    await panel.getByLabel('Name for the new sandbox').fill('Client A');
    await shot('2-create');
    await create.click();
    await panel.waitFor({ state: 'detached' });
    const made = store.sandboxesOf(uid).find((s) => s.name === 'Client A');
    assert.ok(made, 'created on the server');
    await frame.getByText(`Harness of sandbox ${made.id}`).waitFor({ timeout: 15000 });
    assert.equal(store.activeSandboxId(uid), made.id);
    await page.getByRole('button', { name: 'Sandboxes, current: Client A' }).waitFor();

    // 3. the list shows both, the one in use marked; switching back loads the first sandbox's workspace
    await openPanel();
    const rows = await panel.locator('li').allInnerTexts();
    assert.equal(rows.length, 2);
    assert.match(rows[1], /Client A[\s\S]*In use/);
    await shot('3-list');
    await panel.getByRole('button', { name: /^Workspace/ }).first().click();
    await frame.getByText('Harness of sandbox 1').waitFor({ timeout: 15000 });
    assert.equal(store.activeSandboxId(uid), 1);

    // 4. a name that is taken is refused with the server's words, and the dialog stays open
    await openPanel();
    await panel.getByRole('button', { name: 'New sandbox' }).click();
    await panel.getByLabel('Name for the new sandbox').fill('client a');
    await panel.getByRole('button', { name: 'Create and open' }).click();
    await panel.getByRole('alert').waitFor();
    assert.match(await panel.getByRole('alert').innerText(), /already have a sandbox with that name/);
    await shot('4-name-taken');
    await panel.getByRole('button', { name: 'Cancel' }).click();

    // 5. rename
    await panel.getByRole('button', { name: 'Rename Client A' }).click();
    await panel.getByLabel('New name').fill('Notes');
    await panel.getByRole('button', { name: 'Save' }).click();
    await panel.getByRole('button', { name: /^Notes/ }).waitFor();
    assert.equal(store.sandbox(made.id).name, 'Notes');

    // 6. delete asks for the name: wrong text keeps the button disabled; the right text deletes the files through the runner
    await panel.getByRole('button', { name: 'Delete Notes' }).click();
    const del = panel.getByRole('button', { name: 'Delete forever' });
    assert.match(await panel.innerText(), /removed for good/);
    assert.equal(await del.isDisabled(), true);
    await panel.getByLabel('Type the name to confirm').fill('notes');
    assert.equal(await del.isDisabled(), true, 'the name must match exactly');
    await panel.getByLabel('Type the name to confirm').fill('Notes');
    await shot('6-delete');
    await del.click();
    await panel.getByRole('button', { name: /^Notes/ }).waitFor({ state: 'detached' });
    assert.equal(store.sandbox(made.id), null);
    assert.deepEqual(removed.map((r) => [r.id, r.volumes, r.network]), [[made.id, true, true]]);

    // 7. deleting the sandbox in use moves the frame to the one that is left
    await panel.getByRole('button', { name: 'New sandbox' }).click();
    await panel.getByLabel('Name for the new sandbox').fill('Temp');
    await panel.getByRole('button', { name: 'Create and open' }).click();
    const temp = await (async () => { for (let i = 0; i < 50; i++) { const s = store.sandboxesOf(uid).find((x) => x.name === 'Temp'); if (s) return s; await page.waitForTimeout(50); } })();
    await frame.getByText(`Harness of sandbox ${temp.id}`).waitFor({ timeout: 15000 });
    await openPanel();
    await panel.getByRole('button', { name: 'Delete Temp' }).click();
    await panel.getByLabel('Type the name to confirm').fill('Temp');
    await panel.getByRole('button', { name: 'Delete forever' }).click();
    await frame.getByText('Harness of sandbox 1').waitFor({ timeout: 15000 });
    assert.equal(store.activeSandboxId(uid), 1);

    // 8. Escape closes the panel
    await openPanel();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(errors, [], 'no script errors in the page');
    await context.close();
  } finally {
    server.closeAllConnections(); server.close();
    for (const h of harnesses.values()) { h.closeAllConnections(); h.close(); }
  }
});
