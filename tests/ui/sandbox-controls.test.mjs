// Stop and Restart on the sandbox cards, in a real browser (skipped without Playwright): the buttons show only when they apply, need a second click,
// and the card shows "Stopped" afterwards (not "Needs attention"). In-process gateway over a fake runner. SHOT_DIR=<dir> saves screenshots.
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

test('cards: Stop and Restart appear for a running sandbox only, need a second click, and a stopped card reads Stopped', async (t) => {
  if (!browser) return t.skip(why);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' });
  const running = new Set();
  const stops = [];
  const runner = { diskUsage: async () => [], list: async () => [], remove: async () => {}, info: async (id) => (running.has(id) ? { running: true } : null), stop: async (id) => { stops.push(id); running.delete(id); } };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('fresh@example.com', hashPassword('a-long-password-1'));
    const second = store.createSandbox(uid, { name: 'Second' });
    // Only the second sandbox is running: the page must show the buttons for it and not for the first.
    manager.cache.set(second.id, { host: 'x' });
    running.add(second.id);
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/gw/sandboxes`);
    await page.getByRole('heading', { name: 'Your sandboxes' }).waitFor();
    await page.getByRole('button', { name: 'Stop Second' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^Stop / }).count(), 1, 'a stopped sandbox has no Stop button');
    assert.equal(await page.getByRole('button', { name: /^Restart / }).count(), 1, 'and no Restart button');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/controls-running.png`, fullPage: true });

    // One click only arms the button.
    await page.getByRole('button', { name: 'Stop Second' }).click();
    await page.getByRole('button', { name: 'Stop Second' }).filter({ hasText: 'Confirm stop' }).waitFor();
    assert.deepEqual(stops, [], 'the first click stopped nothing');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/controls-armed.png`, fullPage: true });
    // Clicking elsewhere disarms it.
    await page.getByRole('heading', { name: 'Your sandboxes' }).click();
    await page.getByRole('button', { name: 'Stop Second' }).filter({ hasText: /^Stop$/ }).waitFor();

    await page.getByRole('button', { name: 'Stop Second' }).click();
    await page.getByRole('button', { name: 'Stop Second' }).click();
    await page.getByRole('button', { name: 'Stop Second' }).waitFor({ state: 'detached' });
    assert.deepEqual(stops, [second.id]);
    const card = page.locator('li', { hasText: 'Second' });
    await card.getByText('Stopped').waitFor();
    assert.equal(await page.getByText('Needs attention').count(), 0, 'a stop the person asked for is not a problem');
    assert.equal(await page.getByRole('button', { name: /^Restart / }).count(), 0, 'nothing left to restart');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/controls-stopped.png`, fullPage: true });
    assert.deepEqual(errors, [], 'no script errors');
    await context.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
