// The logic of the results page (gateway/web/src/findings-view.ts), without a browser: filters, search, sort, counts, bar shares, the timeline and
// the time formats. Each test fails when the rule it names is removed (see the mutation list in docs/design-scan-ui.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_FILTERS, applyFilters, classLabel, countByClass, countBySeverity, formatDuration, progressOf, reportBlocks, shares, stepsOf } from '../../gateway/web/src/findings-view.ts';

const F = (name, severity, vulnclass = '', extra = {}) => ({ name, severity, vulnclass, summary: '', evidence: '', status: 'pending', verification: 'unverified', assets: [], ...extra });
const LIST = [
  F('Reflected XSS', 'high', 'xss', { assets: ['https://a.example/search'] }),
  F('Missing HSTS', 'low', 'headers'),
  F('Exposed .env', 'medium', 'information_disclosure', { summary: 'DB_PASSWORD is readable' }),
  F('Admin open', 'high', 'broken_access_control'),
  F('Server banner', 'info', ''),
  F('RCE', 'critical', 'injection'),
];

test('no filters: worst first, and original order within a severity', () => {
  assert.deepEqual(applyFilters(LIST, NO_FILTERS).map((f) => f.name), ['RCE', 'Reflected XSS', 'Admin open', 'Exposed .env', 'Missing HSTS', 'Server banner']);
});

test('severity chips combine (any of them), the class filter narrows, and an unknown class matches nothing', () => {
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, severities: ['high', 'low'] }).map((f) => f.name), ['Reflected XSS', 'Admin open', 'Missing HSTS']);
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, severities: ['high'], vulnclass: 'xss' }).map((f) => f.name), ['Reflected XSS']);
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, vulnclass: 'nope' }), []);
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, vulnclass: 'unclassified' }).map((f) => f.name), ['Server banner'], 'a finding with no class is "unclassified"');
});

test('search is case-insensitive over name, summary, class and affected assets, and ignores surrounding spaces', () => {
  const names = (q) => applyFilters(LIST, { ...NO_FILTERS, query: q }).map((f) => f.name);
  assert.deepEqual(names('XSS'), ['Reflected XSS']);
  assert.deepEqual(names('  db_password '), ['Exposed .env'], 'summary');
  assert.deepEqual(names('a.example/search'), ['Reflected XSS'], 'asset');
  assert.deepEqual(names('headers'), ['Missing HSTS'], 'class');
  assert.deepEqual(names('zzz'), []);
  assert.equal(names('   ').length, LIST.length, 'blank search is no search');
});

test('sorting by name and by class, stable on ties', () => {
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, sort: 'name' }).map((f) => f.name), ['Admin open', 'Exposed .env', 'Missing HSTS', 'RCE', 'Reflected XSS', 'Server banner']);
  assert.deepEqual(applyFilters(LIST, { ...NO_FILTERS, sort: 'class' }).map((f) => f.name).slice(0, 2), ['Admin open', 'Missing HSTS'], 'broken_access_control, headers, ...');
});

test('counts by severity and by class, unknown severities counted as info, most common class first', () => {
  assert.deepEqual(countBySeverity(LIST), { critical: 1, high: 2, medium: 1, low: 1, info: 1 });
  assert.equal(countBySeverity([F('x', 'weird')]).info, 1);
  assert.deepEqual(countByClass([...LIST, F('Another XSS', 'high', 'xss')]).slice(0, 2), [{ vulnclass: 'xss', count: 2 }, { vulnclass: 'broken_access_control', count: 1 }]);
  assert.equal(classLabel('info_disclosure'), 'Info disclosure');
  assert.equal(classLabel(''), 'Unclassified');
  assert.equal(classLabel('xss'), 'XSS');
  assert.equal(classLabel('sql_injection'), 'Sql injection');
  assert.equal(classLabel('api_key_leak'), 'API key leak');
});

test('bar shares add up to exactly 100 and an empty list is all zeros', () => {
  const s = shares({ critical: 1, high: 2, medium: 0, low: 0, info: 0 });
  assert.equal(s.critical + s.high, 100);
  assert.equal(s.medium, 0);
  const odd = shares({ critical: 1, high: 1, medium: 1, low: 0, info: 0 });
  assert.equal(Math.round((odd.critical + odd.high + odd.medium) * 10) / 10, 100);
  assert.deepEqual(shares({ critical: 0, high: 0, medium: 0, low: 0, info: 0 }), { critical: 0, high: 0, medium: 0, low: 0, info: 0 });
});

test('the timeline marks the current step while active and shows how a finished scan ended', () => {
  const state = (steps) => steps.map((s) => `${s.key}:${s.state}`).join(' ');
  assert.equal(state(stepsOf('running', true)), 'queued:done starting:done running:current collecting:todo done:todo');
  assert.equal(state(stepsOf('queued', false)), 'queued:current starting:todo running:todo collecting:todo done:todo');
  assert.equal(state(stepsOf('done', true)), 'queued:done starting:done running:done collecting:done done:done');
  assert.equal(state(stepsOf('stopped', true)), 'queued:done starting:done running:done collecting:done stopped:ended', 'a stopped scan ends in Stopped, not Done');
  assert.equal(state(stepsOf('failed', false)), 'queued:done starting:done running:todo collecting:done failed:ended', 'a scan that failed before running never shows Running as done');
});

test('progress is elapsed against the time limit, never past 100% and never negative', () => {
  assert.deepEqual(progressOf(1_000_000, 600, 1_000_000 + 150_000), { elapsed: 150, fraction: 0.25 });
  assert.equal(progressOf(1_000_000, 600, 1_000_000 + 9_000_000).fraction, 1);
  assert.deepEqual(progressOf(null, 600, 5), { elapsed: 0, fraction: 0 });
  assert.equal(progressOf(2_000_000, 600, 1_000_000).elapsed, 0, 'a clock behind the start is not negative');
});

test('durations read plainly', () => {
  assert.equal(formatDuration(45), '45 s');
  assert.equal(formatDuration(95), '1 min 35 s');
  assert.equal(formatDuration(600), '10 min');
  assert.equal(formatDuration(3725), '1 h 2 min');
  assert.equal(formatDuration(7200), '2 h');
  assert.equal(formatDuration(-5), '0 s');
});

test('onlyNew keeps just the findings marked new; findings without a mark never count as new', async () => {
  const { NO_FILTERS, applyFilters } = await import('../../gateway/web/src/findings-view.ts');
  const f = (name, change) => ({ severity: 'high', name, vulnclass: 'x', summary: '', evidence: '', status: 'open', verification: 'verified', assets: [], ...(change ? { change } : {}) });
  const list = [f('a', 'new'), f('b', 'still'), f('c'), f('d', 'new')];
  assert.deepEqual(applyFilters(list, { ...NO_FILTERS, onlyNew: true }).map((x) => x.name), ['a', 'd']);
  assert.equal(applyFilters(list, NO_FILTERS).length, 4);
});

test('trendOf: the serious counts of the last finished scans of one domain, oldest first; stopped, failed, other domains and missing counts are left out', async () => {
  const { trendOf, trendWords } = await import('../../gateway/web/src/findings-view.ts');
  const s = (id, domain, status, counts, at = id * 10) => ({ id, domain, status, counts, finishedAt: at, createdAt: at - 1 });
  const c = (critical, high) => ({ critical, high, medium: 5, low: 5 });
  const scans = [s(9, 'a.org', 'done', c(0, 1)), s(8, 'a.org', 'stopped', c(9, 9)), s(7, 'b.org', 'done', c(5, 5)), s(6, 'a.org', 'failed', null), s(5, 'a.org', 'done', c(1, 2)), s(4, 'a.org', 'done', null), s(3, 'a.org', 'done', c(2, 4))];
  const t = trendOf(scans, 'a.org');
  assert.deepEqual(t.map((p) => [p.id, p.serious]), [[3, 6], [5, 3], [9, 1]]);
  assert.deepEqual(trendOf(scans, 'a.org', 2).map((p) => p.id), [5, 9], 'the latest n');
  assert.deepEqual(trendOf(scans, 'none.org'), []);
  assert.match(trendWords(t), /6, 3, 1 \(now 1, down from 6\)/);
  assert.match(trendWords([{ id: 1, at: 1, serious: 2 }, { id: 2, at: 2, serious: 2 }]), /the same as 2/);
  assert.match(trendWords([{ id: 1, at: 1, serious: 0 }, { id: 2, at: 2, serious: 3 }]), /up from 0/);
  assert.equal(trendWords(t.slice(0, 1)), null, 'one point is not a trend');
  assert.equal(trendWords([]), null);
});

test('the report is drawn from four block types as text: HTML, links and marks inside it stay characters or words, and an open fence is closed by the end', () => {
  const blocks = reportBlocks('# Title\n\nSome **bold** text with a [link](https://evil.example) and <b>html</b>\nsecond line\n\n- one\n- two `code`\n\n```\n<script>alert(1)</script>\n# not a heading\n```\n## Next\nafter');
  assert.deepEqual(blocks, [
    { kind: 'heading', level: 1, text: 'Title' },
    { kind: 'paragraph', text: 'Some bold text with a link and <b>html</b> second line' },
    { kind: 'list', items: ['one', 'two code'] },
    { kind: 'code', text: '<script>alert(1)</script>\n# not a heading' },
    { kind: 'heading', level: 2, text: 'Next' },
    { kind: 'paragraph', text: 'after' },
  ]);
  assert.deepEqual(reportBlocks('uses DB_PASSWORD and __init__ in info_disclosure'), [{ kind: 'paragraph', text: 'uses DB_PASSWORD and __init__ in info_disclosure' }], 'underscores are part of names');
  assert.deepEqual(reportBlocks('```\nunclosed'), [{ kind: 'code', text: 'unclosed' }]);
  assert.deepEqual(reportBlocks(''), []);
  assert.ok(reportBlocks('# '.repeat(1) + 'x\n'.repeat(1)).length === 1);
  assert.ok(reportBlocks('a\n\n'.repeat(5000)).length <= 2000, 'bounded');
  assert.equal(reportBlocks('###### deep')[0].level, 3, 'deeper headings are level 3');
});
