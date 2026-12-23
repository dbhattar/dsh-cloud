// Layout, in a real browser: opening a form on the all-sandboxes page must not move anything behind it (it is a dialog, not a card that pushes the others
// around), the dialog closes with Escape and a click outside and gives focus back, and the workspace bar and its panels fit a phone screen.
// In-process gateway over a fake runner; skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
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
before(async () => { const b = await loadBrowser(); if (b.available) browser = await b.launch(); else why = b.why; });
after(async () => { await browser?.close(); });

async function stack() {
  const port = await new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', MAX_SANDBOXES_PER_USER: '6' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const app = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>h</title><body><p>Harness</p>'));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const entry = async (id) => { const e = { host: '127.0.0.1', port: app.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
  manager.ready = entry; manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const uid = store.createUser('layout@example.com', hashPassword('a-long-password-1'));
  store.markWelcomed(uid);
  for (const n of ['Client A', 'Notes', 'Scratch']) store.createSandbox(uid, { name: n });
  return { base, store, uid, close: () => { server.closeAllConnections(); server.close(); app.close(); } };
}

test('opening New sandbox, Rename or Delete is a dialog: no card behind it moves; Escape and a click outside close it and focus returns', async (t) => {
  if (!browser) return t.skip(why);
  const g = await stack();
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    await context.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = async (n) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${n}.png` }); };
    await page.goto(`${g.base}/gw/sandboxes`);
    const cards = page.locator('ul > li');
    await cards.nth(3).waitFor();
    const boxes = async () => (await cards.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); })));
    const before = await boxes();
    assert.equal(before.length, 4);

    const dialog = page.getByRole('dialog');
    const newButton = page.getByRole('button', { name: 'New sandbox' });
    await newButton.click();
    await dialog.waitFor();
    assert.deepEqual(await boxes(), before, 'the cards did not move when New sandbox opened');
    assert.equal(await dialog.getByLabel('Name for the new sandbox').evaluate((e) => e === document.activeElement), true, 'the name field has focus');
    await shot('layout-new');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await newButton.evaluate((e) => e === document.activeElement), true, 'focus went back to the button that opened it');

    await page.getByRole('button', { name: 'Rename Notes' }).click();
    await dialog.waitFor();
    assert.deepEqual(await boxes(), before, 'the cards did not move when Rename opened');
    await page.mouse.click(5, 5); // outside the dialog
    await dialog.waitFor({ state: 'detached' });

    await page.getByRole('button', { name: 'Delete Scratch' }).click();
    await dialog.waitFor();
    assert.deepEqual(await boxes(), before, 'the cards did not move when Delete opened');
    assert.equal(await page.getByRole('button', { name: 'Delete forever' }).isDisabled(), true);
    await shot('layout-delete');
    // Tab stays inside the dialog
    for (let i = 0; i < 8; i++) await page.keyboard.press('Tab');
    assert.equal(await dialog.evaluate((d) => d.contains(document.activeElement)), true, 'focus cannot leave the dialog');
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
    await context.close();
  } finally { g.close(); }
});

test('on a phone the workspace bar fits, its panels stay on screen, the page does not scroll sideways, and the account menu holds the address, Dashboard, and Sign out', async (t) => {
  if (!browser) return t.skip(why);
  const g = await stack();
  try {
    for (const width of [360, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true });
      await context.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
      const page = await context.newPage();
      const shot = async (n) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${n}-${width}.png` }); };
      await page.goto(`${g.base}/`);
      const trigger = page.getByRole('button', { name: /^Sandboxes, current:/ });
      await trigger.waitFor({ timeout: 15000 });
      const fits = () => page.evaluate(() => ({ sideways: document.documentElement.scrollWidth > window.innerWidth, bar: Math.round(document.querySelector('header').scrollWidth) <= window.innerWidth }));
      assert.deepEqual(await fits(), { sideways: false, bar: true }, `${width}px: nothing wider than the screen`);
      const name = await page.locator('header').getByText('Framewrite Workspace').boundingBox();
      assert.ok(name === null || name.width <= 1, 'only the icon shows, the name is kept for screen readers');

      await trigger.click();
      const panel = page.getByRole('dialog', { name: 'Your sandboxes' });
      await panel.waitFor();
      let r = await panel.boundingBox();
      assert.ok(r.x >= 0 && r.x + r.width <= width, `${width}px: the switcher panel is on screen (${JSON.stringify(r)})`);
      await shot('layout-switcher');
      await page.keyboard.press('Escape');

      await page.getByRole('button', { name: 'Account menu' }).click();
      const menu = page.getByLabel('Account', { exact: true });
      await menu.waitFor();
      r = await menu.boundingBox();
      assert.ok(r.x >= 0 && r.x + r.width <= width, `${width}px: the account menu is on screen`);
      assert.match(await menu.innerText(), /layout@example\.com/);
      await menu.getByRole('link', { name: 'Dashboard' }).waitFor();
      await menu.getByRole('button', { name: 'Sign out' }).waitFor();
      await shot('layout-account');
      await context.close();
    }
    // on a desktop the Dashboard link is in the bar itself (right side, with the usage chip and the account), and not repeated in the menu
    const wide = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await wide.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
    const p = await wide.newPage();
    await p.goto(`${g.base}/`);
    await p.getByRole('button', { name: /^Sandboxes, current:/ }).waitFor({ timeout: 15000 });
    const link = p.getByRole('link', { name: 'Dashboard' });
    assert.equal(await link.evaluate((e) => e.getBoundingClientRect().x > 640), true, 'on the right half of the bar');
    assert.equal(await link.isVisible(), true);
    await p.getByRole('button', { name: 'Account menu' }).click();
    assert.equal(await p.getByLabel('Account', { exact: true }).getByRole('link', { name: 'Dashboard' }).isVisible(), false, 'and not shown again in the menu');
    await wide.close();
  } finally { g.close(); }
});

test('the admin pages fit a phone: no page is wider than the screen, a wide table scrolls inside itself, the section links scroll as one row, and the bar matches the workspace bar', async (t) => {
  if (!browser) return t.skip(why);
  const g = await stack();
  try {
    g.store.setAdmin('layout@example.com', true);
    g.store.createUser('a-person-with-a-really-long-address-to-make-a-table-wide@subdomain.example-company.example', hashPassword('a-long-password-1'));
    for (let i = 0; i < 12; i++) g.store.addAudit({ event: 'sandbox.start', userId: 1, detail: { resumed: true, ms: 3200 + i, note: 'a long detail that makes the audit row wide '.repeat(3) } });
    const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
    await context.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    for (const section of ['', '/users', '/invites', '/waitlist', '/feedback', '/audit', '/policies']) {
      await page.goto(`${g.base}/gw/admin${section}`);
      await page.getByRole('heading', { level: 1 }).waitFor();
      await page.waitForTimeout(300);
      const m = await page.evaluate(() => ({ sideways: document.documentElement.scrollWidth - window.innerWidth, nav: (() => { const n = document.querySelector('nav[aria-label="Admin sections"]'); return n ? [n.scrollWidth > n.clientWidth, Math.round(n.getBoundingClientRect().width)] : null; })() }));
      assert.ok(m.sideways <= 0, `/gw/admin${section}: the page is ${m.sideways}px wider than the screen`);
      assert.deepEqual([m.nav[0], m.nav[1] <= 390], [true, true], 'the section links scroll sideways inside their own row');
      const gap = await page.evaluate(() => Math.round(document.querySelector('h1').getBoundingClientRect().top - document.querySelector('nav[aria-label="Admin sections"]').getBoundingClientRect().bottom));
      assert.ok(gap < 60, `/gw/admin${section}: the title is ${gap}px under the section links (the page grid must not stretch its rows)`);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/layout-admin${section.replace('/', '-') || '-overview'}-390.png` });
    }
    await page.goto(`${g.base}/gw/admin/audit`);
    assert.equal(await page.locator('header').evaluate((h) => Math.round(h.getBoundingClientRect().height)), 48, 'the same 48 px bar');
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByLabel('Account', { exact: true }).getByRole('link', { name: 'Back to my workspace' }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  } finally { g.close(); }
});

test('on a phone the welcome and feedback dialogs fit the screen, stay above the bar and its panels, and close the right way', async (t) => {
  if (!browser) return t.skip(why);
  const g = await stack();
  try {
    for (const width of [360, 390]) {
      const first = g.store.createUser(`newcomer${width}@example.com`, hashPassword('a-long-password-1')); // never welcomed; closing the welcome records it
      const height = 640;
      // Welcome: the text may scroll, the button must stay reachable; a tap outside is not "seen it"; Escape closes.
      let context = await browser.newContext({ viewport: { width, height } });
      await context.addCookies([{ name: 'gw_session', value: g.store.createSession(first, 600), url: g.base }]);
      let page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${g.base}/`);
      const welcome = page.getByRole('dialog', { name: 'Welcome to your workspace' });
      await welcome.waitFor();
      await page.waitForTimeout(350); // the dialog's entry animation scales it for 160 ms
      const box = await welcome.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5 && box.y >= 0 && box.y + box.height <= height + 0.5, `welcome at ${width}px is inside the screen: ${JSON.stringify(box)}`);
      const got = await welcome.getByRole('button', { name: 'Got it' }).boundingBox();
      assert.ok(got && got.y + got.height <= height + 0.5 && got.height >= 40, `Got it is visible and a touch target at ${width}px: ${JSON.stringify(got)}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll');
      await page.mouse.click(width / 2, 5); // a stray tap above the sheet
      assert.equal(await welcome.count(), 1, 'a tap outside does not dismiss the welcome');
      await page.keyboard.press('Escape');
      await welcome.waitFor({ state: 'detached' });
      await context.close();

      // Feedback: opened by the harness (window.open); must cover the bar and close the switcher panel.
      context = await browser.newContext({ viewport: { width, height } });
      await context.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
      page = await context.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${g.base}/`);
      const trigger = page.getByRole('button', { name: /^Sandboxes, current:/ });
      await trigger.click();
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
      const frame = await (async () => { for (let i = 0; i < 50; i++) { const f = page.frames().find((x) => x !== page.mainFrame()); if (f && await f.evaluate(() => Boolean(window.__gwOpenHooked)).catch(() => false)) return f; await page.waitForTimeout(100); } throw new Error('the workspace frame was never hooked'); })();
      await frame.evaluate(() => window.open('/gw/feedback', '_blank'));
      const feedback = page.getByRole('dialog', { name: 'Send feedback' });
      await feedback.waitFor();
      await page.waitForTimeout(350);
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'the switcher panel closed when the form opened');
      const fb = await feedback.boundingBox();
      assert.ok(fb.x >= 0 && fb.x + fb.width <= width + 0.5 && Math.abs(fb.y + fb.height - height) < 1, `feedback at ${width}px is a sheet on the bottom edge: ${JSON.stringify(fb)}`);
      const close = await feedback.getByRole('button', { name: 'Close' }).boundingBox();
      assert.ok(close.width >= 40 && close.height >= 40, `the close button is a touch target: ${JSON.stringify(close)}`);
      const covering = await page.evaluate(() => { const el = document.elementFromPoint(180, 20); return Boolean(el?.closest('[role=dialog]')) || el === document.querySelector('[role=dialog]')?.parentElement; });
      assert.equal(covering, true, 'the overlay is above the bar');
      await page.keyboard.press('Escape');
      await feedback.waitFor({ state: 'detached' });
      await context.close();
      assert.deepEqual(errors, []);
    }
  } finally { g.close(); }
});
