// The browser state a kind's page needs (common/kinds.js `browserState`, gateway/web/src/bridge.ts): ARTEX's page keeps its session in localStorage and sends
// the browser to its sign-in page without it. The shell writes a placeholder (never the real session, which the gateway swaps in per request).
// Here: the API names it only for an active sandbox of that kind, the placeholder is not a credential, and the sync function writes, keeps and cleans up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { KINDS } from '../../common/kinds.js';

const src = stripTypeScriptTypes(readFileSync(fileURLToPath(new URL('../../gateway/web/src/bridge.ts', import.meta.url)), 'utf8'));
const { syncBrowserState } = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);

const memory = (initial = {}) => {
  const m = new Map(Object.entries(initial));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), all: () => Object.fromEntries(m) };
};
const ARTEX = KINDS.artex.browserState;

test('the ARTEX placeholder is JWT-shaped, names the account, and is not a credential', () => {
  const token = ARTEX.localStorage.artex_token;
  const [h, p, sig] = token.split('.');
  assert.equal(token.split('.').length, 3);
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'none' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { sub: 'ARTEX' }, 'the page reads the account name from the payload');
  assert.match(sig, /placeholder/);
  assert.equal(Object.keys(KINDS.dsh).includes('browserState'), false, 'the harness needs none');
  assert.throws(() => { ARTEX.localStorage.artex_token = 'x'; }, TypeError, 'frozen: a kind cannot be changed at run time');
});

test('sync writes what the kind wants, reports a change once, and leaves unrelated keys alone', () => {
  const store = memory({ theme: 'dark' });
  const bridged = { keys: [] };
  assert.equal(syncBrowserState(store, ARTEX, bridged), true);
  assert.deepEqual(store.all(), { theme: 'dark', artex_token: ARTEX.localStorage.artex_token });
  assert.equal(syncBrowserState(store, ARTEX, bridged), false, 'already there: no change, so no reload');
  assert.deepEqual(bridged.keys, ['artex_token']);
});

test('sync removes only its own keys when the next kind needs none, and never a key it did not write', () => {
  const store = memory({ artex_token: 'the-pages-own-value' });
  const bridged = { keys: [] };
  assert.equal(syncBrowserState(store, null, bridged), false, 'a harness sandbox first: nothing of ours to remove');
  assert.equal(store.getItem('artex_token'), 'the-pages-own-value');
  syncBrowserState(store, ARTEX, bridged);
  assert.equal(syncBrowserState(store, null, bridged), true);
  assert.equal(store.getItem('artex_token'), null, 'removed after leaving the kind');
  assert.deepEqual(bridged.keys, []);
});

test('sync replaces a stale value and survives a sign-out by the page', () => {
  const store = memory({ artex_token: 'stale' });
  const bridged = { keys: [] };
  assert.equal(syncBrowserState(store, ARTEX, bridged), true);
  assert.equal(store.getItem('artex_token'), ARTEX.localStorage.artex_token);
  store.removeItem('artex_token'); // the page cleared its session
  assert.equal(syncBrowserState(store, ARTEX, bridged), true, 'written again');
});
