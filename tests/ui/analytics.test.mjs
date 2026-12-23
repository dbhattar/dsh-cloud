// Analytics in a real browser (docs/analytics.md), with the Google script replaced by an empty stub so nothing leaves the machine:
// what the page puts in its data layer, that secrets in the address never do, and that opt-out signals switch it off.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { loadConfig } from '../../gateway/src/config.js';
import { Store } from '../../gateway/src/db.js';
import { createGateway } from '../../gateway/src/server.js';
import { hashPassword } from '../../gateway/src/auth.js';
import { loadBrowser } from './browser.mjs';

let browser = null;
let why = '';
before(async () => {
  const b = await loadBrowser();
  if (b.available) browser = await b.launch(); else why = b.why;
});
after(async () => { await browser?.close(); });

const freePort = () => new Promise((r) => { const sv = net.createServer().listen(0, '127.0.0.1', () => { const p = sv.address().port; sv.close(() => r(p)); }); });

async function start(env = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const cfg = loadConfig({ SANDBOX_UI: 'true', PUBLIC_URL: `${base}/`, RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789', ...env });
  const store = new Store(':memory:');
  const manager = { touch() {}, releaseUserHold() {}, ready: async () => null, ensure: async () => ({}), status: () => ({}), limits: async () => null };
  const server = createGateway({ cfg, store, manager, log: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { base, store, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A page whose request for the Google script is answered by an empty file; returns the page and the script addresses it asked for. */
async function openPage(context, url) {
  const asked = [];
  await context.route('https://www.googletagmanager.com/**', (route) => { asked.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' }); });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(500);
  return { page, asked };
}
const dataLayer = (page) => page.evaluate(() => JSON.stringify((window.dataLayer || []).map((a) => Array.from(a))));

test('with an id: one page view per load, the id in the script address, and nothing from the address bar in what is sent', async (t) => {
  if (!browser) return t.skip(why);
  const gw = await start({ GA_MEASUREMENT_ID: 'G-ABCD123456' });
  try {
    const context = await browser.newContext();
    const { page, asked } = await openPage(context, `${gw.base}/gw/login?invite=SECRETINVITE123&next=%2Fprivate%2Fplace#frag-secret`);
    assert.deepEqual(asked, ['https://www.googletagmanager.com/gtag/js?id=G-ABCD123456']);
    const sent = await dataLayer(page);
    assert.match(sent, /"page_view"/);
    assert.match(sent, /"page_title":"login"/);
    assert.match(sent, new RegExp(`"page_location":"${gw.base.replace(/[.]/g, '\\.')}/gw/login"`));
    for (const secret of ['SECRETINVITE123', 'private', 'frag-secret', 'invite=', 'next=']) assert.ok(!sent.includes(secret), `${secret} must not be sent: ${sent}`);
    assert.match(sent, /"allow_google_signals":false/);
    assert.match(sent, /"allow_ad_personalization_signals":false/);
    assert.match(sent, /"page_referrer":""/);
    await context.close();
  } finally { gw.close(); }
});

test('signed in: the dashboard is measured without the account address or any id', async (t) => {
  if (!browser) return t.skip(why);
  const gw = await start({ GA_MEASUREMENT_ID: 'G-ABCD123456' });
  try {
    const uid = gw.store.createUser('tracked.person@example.com', hashPassword('a-long-password-1'));
    gw.store.markWelcomed(uid);
    const context = await browser.newContext();
    await context.addCookies([{ name: 'gw_session', value: gw.store.createSession(uid, 600), url: gw.base }]);
    const { page, asked } = await openPage(context, `${gw.base}/gw/sandboxes`);
    assert.equal(asked.length, 1);
    const sent = await dataLayer(page);
    assert.match(sent, /"page_title":"sandboxes"/);
    assert.ok(!/tracked\.|example\.com|@/.test(sent), sent);
    await context.close();
  } finally { gw.close(); }
});

test('Do Not Track and Global Privacy Control: nothing is loaded and nothing is queued', async (t) => {
  if (!browser) return t.skip(why);
  const gw = await start({ GA_MEASUREMENT_ID: 'G-ABCD123456' });
  try {
    for (const flag of ['doNotTrack', 'globalPrivacyControl']) {
      const context = await browser.newContext();
      await context.addInitScript((f) => Object.defineProperty(Navigator.prototype, f, { get: () => (f === 'doNotTrack' ? '1' : true) }), flag);
      const { page, asked } = await openPage(context, `${gw.base}/gw/login`);
      assert.deepEqual(asked, [], flag);
      assert.equal(await dataLayer(page), '[]', flag);
      await context.close();
    }
  } finally { gw.close(); }
});

test('without an id, and on the reset page, no script is requested', async (t) => {
  if (!browser) return t.skip(why);
  // one gateway at a time: the page module holds the id for the process (a gateway sets it at start)
  const off = await start();
  try {
    const context = await browser.newContext();
    const r = await openPage(context, `${off.base}/gw/login`);
    assert.deepEqual(r.asked, []);
    await context.close();
  } finally { off.close(); }
  const on = await start({ GA_MEASUREMENT_ID: 'G-ABCD123456' });
  try {
    const context = await browser.newContext();
    const r = await openPage(context, `${on.base}/gw/reset?token=not-a-real-token`);
    assert.deepEqual(r.asked, [], 'the reset page carries a token in its address and never loads a tracker');
    await context.close();
  } finally { on.close(); }
});
