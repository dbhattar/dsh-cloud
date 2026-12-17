// Google Analytics (docs/analytics.md): off unless GA_MEASUREMENT_ID is set; the id only reaches the pages that may carry it; a bad
// value stops the gateway at start. Needs the pages built (cd gateway/web && npm run build). No Docker, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../gateway/src/config.js';
import { adminPage, appShellPage, feedbackPage, forgotPage, launchingPage, loginPage, noticePage, resetPage, sandboxesPage, setAnalytics, waitlistPage } from '../../gateway/src/pages.js';

const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://sandbox-runner:8090', RUNNER_SECRET: 'runner-secret-0123456789' };
const boot = (html) => JSON.parse(html.match(/<script id="gw-boot" type="application\/json">([\s\S]*?)<\/script>/)[1]);

test('analytics is off by default and a bad id stops the gateway instead of reaching a page', () => {
  assert.equal(loadConfig(base).gaMeasurementId, '');
  assert.equal(loadConfig({ ...base, GA_MEASUREMENT_ID: ' G-ABCD123456 ' }).gaMeasurementId, 'G-ABCD123456');
  for (const bad of ['UA-1234-1', 'G-', 'g-abcd1234', 'G-AB"><script>alert(1)</script>', 'G-ABCD1234\nX', 'https://evil.example/x.js', 'G-' + 'A'.repeat(40)]) {
    assert.throws(() => loadConfig({ ...base, GA_MEASUREMENT_ID: bad }), /GA_MEASUREMENT_ID/, bad);
  }
});

test('the id is embedded in sign-in, waitlist, dashboard and workspace pages only', () => {
  setAnalytics('G-ABCD123456');
  try {
    for (const html of [loginPage({}), waitlistPage({}), sandboxesPage({ email: 'a@b.com' }), appShellPage({ email: 'a@b.com', src: '/x' })]) {
      assert.equal(boot(html).ga, 'G-ABCD123456', boot(html).page);
    }
    // where tokens, mail or account data are shown, no tracker: reset links, notices, the iframe's launching page, feedback, admin, forgot
    const withheld = [
      resetPage({ token: 'secret-token', status: 'valid' }),
      noticePage({ title: 't', message: 'm' }),
      launchingPage({}),
      feedbackPage({ email: 'a@b.com', context: {}, kinds: [] }),
      forgotPage({}),
      adminPage({ email: 'a@b.com', csrf: 'x' }),
    ];
    for (const html of withheld) assert.equal('ga' in boot(html), false, boot(html).page);
  } finally { setAnalytics(''); }
  assert.equal('ga' in boot(loginPage({})), false, 'unset: no page carries it');
});
