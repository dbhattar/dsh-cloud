// The page-side sign-in for the ARTEX kind, in a real browser (docs/research-artex.md): ARTEX's page keeps its session in localStorage and shows its own
// sign-in page without it. The shell writes a placeholder before the frame loads (or reloads the frame once if the list arrives after it), the gateway's proxy
// puts the REAL session on every request, and the real token never reaches the page. A stand-in plays ARTEX's page and API; the registry's real `artex`
// entry is used. In-process gateway over a fake runner. Skipped without Playwright. SHOT_DIR=<dir> saves screenshots.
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
const REAL = 'real.session-token.signature'; // what the gateway holds for the sandbox; must never reach the page

const PAGE = `<!doctype html><title>artex</title><body><p id="s">loading</p><script>
  const t = localStorage.getItem('artex_token');
  if (!t) document.getElementById('s').textContent = 'ARTEX sign-in page';
  else fetch('/api/whoami', { headers: { authorization: 'Bearer ' + t } }).then((r) => r.text()).then((r2) => { document.getElementById('s').textContent = 'ARTEX app'; });
</script></body>`;

test('ARTEX: the page finds its session in localStorage, the server sees the real one, the page never does; leaving the kind removes it', async (t) => {
  if (!browser) return t.skip(why);
  const seen = []; // what the ARTEX server received on its API, kept here and never sent to the page
  const artexWeb = http.createServer((req, res) => {
    if (req.url === '/api/whoami') { seen.push({ auth: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null }); return res.writeHead(200).end('ok'); }
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  const harnessWeb = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>h</title><p id="s">Harness page</p>'));
  await Promise.all([artexWeb, harnessWeb].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const store = new Store(':memory:');
  const cfg = { ...loadConfig({ PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' }), enabledKinds: ['dsh', 'artex'] };
  const runner = { diskUsage: async () => [], info: async () => null, list: async () => [], remove: async () => {} };
  const manager = new SandboxManager({ runner, cfg, log: () => {}, volumeKeyOf: (id) => store.volumeKeyOfSandbox(id), kindOf: (id) => store.kindOfSandbox(id) ?? 'dsh', ownerOf: (id) => store.ownerOfSandbox(id), sandboxIdsOf: (u) => store.sandboxesOf(u).map((s) => s.id) });
  const entry = async (id) => {
    const isArtex = store.kindOfSandbox(id) === 'artex';
    const e = { host: '127.0.0.1', port: (isArtex ? artexWeb : harnessWeb).address().port, cookie: isArtex ? 'artex_token=1' : 'k=v', ...(isArtex ? { headers: { authorization: `Bearer ${REAL}` } } : {}), startedAt: 't', checkedAt: Date.now() };
    manager.cache.set(id, e);
    return e;
  };
  manager.ready = entry;
  manager.ensure = entry;
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  try {
    const uid = store.createUser('sec@example.com', hashPassword('a-long-password-1'));
    store.markWelcomed(uid);
    store.setKindAccess('sec@example.com', 'artex', true);
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    await context.addCookies([{ name: 'gw_session', value: store.createSession(uid, 600), url: base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const frame = page.frameLocator('iframe[title="Workspace"]');
    const shown = () => frame.locator('#s');
    const stored = () => page.evaluate(() => localStorage.getItem('artex_token'));
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };

    // 1. the harness sandbox first: no ARTEX state in the browser
    await page.goto(`${base}/`);
    await shown().getByText('Harness page').waitFor({ timeout: 15000 });
    assert.equal(await stored(), null, 'nothing is written for the harness');

    // 2. create an ARTEX sandbox: its page opens signed in, the server saw the real session, the page holds only the placeholder
    await page.getByRole('button', { name: /^Sandboxes, current:/ }).click();
    const panel = page.getByRole('dialog', { name: 'Your sandboxes' });
    await panel.getByRole('button', { name: 'New sandbox' }).click();
    await panel.getByLabel('Name for the new sandbox').fill('Pentest');
    await panel.getByRole('radio', { name: /ARTEX/ }).check();
    await panel.getByRole('button', { name: 'Create and open' }).click();
    await shown().getByText('ARTEX app').waitFor({ timeout: 15000 });
    assert.deepEqual(seen.at(-1), { auth: `Bearer ${REAL}`, cookie: 'artex_token=1' }, 'the page sent its placeholder; the proxy replaced it with the real session');
    assert.match((await stored()) ?? '', /placeholder-not-a-credential/);
    const everything = await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.cookie + document.documentElement.outerHTML + document.querySelector('iframe').contentDocument.documentElement.outerHTML);
    assert.ok(!everything.includes(REAL), 'the real session token is nowhere in the page');
    await shot('artex-signed-in');

    // 3. a reload of the shell with the ARTEX sandbox active: signed in again
    await page.reload();
    await shown().getByText('ARTEX app').waitFor({ timeout: 15000 });

    // 4. the list arrives AFTER the frame loaded: the frame first shows ARTEX's own sign-in page, then is reloaded once and shows the app
    await page.evaluate(() => localStorage.removeItem('artex_token'));
    await page.route('**/gw/api/sandboxes', async (route) => { await new Promise((r) => setTimeout(r, 1200)); await route.continue(); });
    await page.reload();
    await shown().getByText('ARTEX sign-in page').waitFor({ timeout: 15000 });
    await shot('artex-before-bridge');
    await shown().getByText('ARTEX app').waitFor({ timeout: 15000 });
    await page.unroute('**/gw/api/sandboxes');

    // 5. back to the harness sandbox: the placeholder is removed and the harness page shows
    await page.getByRole('button', { name: /^Sandboxes, current:/ }).click();
    await panel.getByRole('button', { name: /^Workspace/ }).first().click();
    await shown().getByText('Harness page').waitFor({ timeout: 15000 });
    assert.equal(await stored(), null, 'the placeholder is gone when the kind is left');
    assert.deepEqual(errors, []);
  } finally { server.closeAllConnections(); server.close(); artexWeb.close(); harnessWeb.close(); }
});
