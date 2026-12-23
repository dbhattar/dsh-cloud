// The Framewrite theme in a real browser: the accent and fonts reach the pages, and the harness shown in the workspace frame gets the same
// palette (the shell injects styles/framewrite.css into it). Skipped without Playwright. Needs the pages built.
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
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' });
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  // A stand-in for the harness page: it uses the design-platform names the way the harness does and has a body that the theme should restyle.
  const app = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>h</title><body data-ds-dark-theme-x><p id="p" style="color:var(--dsw-alias-brand-primary);font-family:var(--dsw-font-family)">Harness</p>'));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const entry = async (id) => { const e = { host: '127.0.0.1', port: app.address().port, cookie: 'k=v', startedAt: 't', checkedAt: Date.now() }; manager.cache.set(id, e); return e; };
  manager.ready = entry; manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const uid = store.createUser('theme@example.com', hashPassword('a-long-password-1'));
  store.markWelcomed(uid);
  return { base, store, uid, close: () => { server.closeAllConnections(); server.close(); app.close(); } };
}

for (const [scheme, accent] of [['light', 'rgb(91, 79, 233)'], ['dark', 'rgb(156, 144, 255)']]) {
  test(`${scheme}: the sign-in button is the Framewrite accent and the text is Inter, with the display face on headings`, async (t) => {
    if (!browser) return t.skip(why);
    const g = await stack();
    try {
      const context = await browser.newContext({ colorScheme: scheme });
      const page = await context.newPage();
      await page.goto(`${g.base}/gw/login`);
      await page.waitForSelector('form[action="/gw/login"] button:not([type="button"])');
      await page.evaluate(() => document.fonts.ready);
      const r = await page.evaluate(() => {
        const b = document.querySelector('form[action="/gw/login"] button:not([type="button"])');
        const h = document.querySelector('h1, h2');
        return {
          button: getComputedStyle(b).backgroundColor,
          body: getComputedStyle(document.body).fontFamily,
          heading: getComputedStyle(h).fontFamily,
          inter: document.fonts.check('14px Inter'),
          display: document.fonts.check('700 20px "Bricolage Grotesque"'),
        };
      });
      assert.equal(r.button, accent);
      assert.match(r.body, /^Inter\b/);
      assert.match(r.heading, /^"?Bricolage Grotesque/);
      assert.equal(r.inter, true, 'Inter is loaded, not just named');
      assert.equal(r.display, true, 'the display face is loaded');
      await context.close();
    } finally { g.close(); }
  });
}

test('the workspace frame gets the same palette and font as the bar around it', async (t) => {
  if (!browser) return t.skip(why);
  const g = await stack();
  try {
    const context = await browser.newContext({ colorScheme: 'light' });
    await context.addCookies([{ name: 'gw_session', value: g.store.createSession(g.uid, 600), url: g.base }]);
    const page = await context.newPage();
    await page.goto(`${g.base}/`);
    let frame;
    for (let i = 0; i < 50 && !frame; i++) { const f = page.frames().find((x) => x !== page.mainFrame()); if (f && await f.evaluate(() => Boolean(document.getElementById('gw-curation'))).catch(() => false)) frame = f; else await page.waitForTimeout(100); }
    assert.ok(frame, 'the shell curated the frame');
    const r = await frame.evaluate(async () => { await document.fonts.ready; const p = document.getElementById('p'); return { color: getComputedStyle(p).color, family: getComputedStyle(p).fontFamily }; });
    assert.equal(r.color, 'rgb(91, 79, 233)');
    assert.match(r.family, /^Inter\b/);
    await context.close();
  } finally { g.close(); }
});
