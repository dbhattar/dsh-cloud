// What a scan found, made safe to store and show (slice S3): hostile text from a scanned site and a model goes in; plain, bounded, masked records come out.
// Every defence has a test that fails without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FINDINGS, MAX_REPORT, activityOf, exportJson, exportMarkdown, plain, redact, sanitiseFindings, sanitiseReport, tally } from '../../gateway/src/scan-findings.js';

const one = (f) => sanitiseFindings([f])[0];

test('text is plain, bounded and free of control and direction-changing characters', () => {
  const f = one({ name: 'A\u0000B‮c​d\nline two', summary: 'x'.repeat(5000), evidence: 'ok\u0007\r\nnext', severity: 'high' });
  assert.equal(f.name, 'AB cd line two'.replace('AB cd', 'ABcd'), 'controls, bidi and zero-width characters removed, newlines folded in a name');
  assert.equal(f.summary.length, 2000);
  assert.ok(f.summary.endsWith('…'));
  assert.equal(f.evidence, 'ok\nnext', 'evidence keeps line breaks');
  assert.equal(plain(12345, 10), '', 'a number is not text');
  assert.equal(plain({ toString: () => 'x' }, 10), '', 'nor is an object');
});

test('only the fixed fields survive: unknown keys, prototype keys and non-string values are dropped, and the severity is one of five words', () => {
  const f = one({ name: 'n', severity: 'catastrophic', status: '<script>', verification_status: 'Verified', vulnclass: { a: 1 }, __proto__: { polluted: 1 }, constructor: 'x', extra: 'y', assets: [{ value: 'https://a.example/x' }, 5, null, { nope: 1 }, 'b'] });
  assert.deepEqual(Object.keys(f).sort(), ['assets', 'evidence', 'name', 'severity', 'status', 'summary', 'verification', 'vulnclass']);
  assert.equal(f.severity, 'info');
  assert.equal(f.status, 'unknown', 'a status that is not a short word is dropped');
  assert.equal(f.verification, 'verified');
  assert.equal(f.vulnclass, '');
  assert.deepEqual(f.assets, ['https://a.example/x', 'b']);
  assert.equal(({}).polluted, undefined);
});

test('the list is bounded, worst first and stable, and anything that is not a list of objects gives an empty list', () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ name: `f${i}`, severity: i % 2 ? 'low' : 'critical' }));
  const out = sanitiseFindings(many);
  assert.equal(out.length, MAX_FINDINGS);
  assert.equal(out[0].severity, 'critical');
  assert.equal(out[0].name, 'f0');
  assert.ok(out.every((f) => f.severity === 'critical'), 'when some must go, the worst stay');
  assert.deepEqual(sanitiseFindings([{ name: 'l1', severity: 'low' }, { name: 'c1', severity: 'critical' }, { name: 'l2', severity: 'low' }, { name: 'c2', severity: 'critical' }]).map((f) => f.name), ['c1', 'c2', 'l1', 'l2']);
  for (const bad of [null, undefined, 'x', 7, {}, { findings: 'x' }, [null, 1, 'a', []]]) assert.deepEqual(sanitiseFindings(bad), []);
  assert.equal(sanitiseFindings({ findings: [{ name: 'wrapped' }] })[0].name, 'wrapped', 'a wrapped list is accepted');
});

test('values that look like credentials are masked and their names kept', () => {
  const cases = [
    ['DB_PASSWORD=hunter2hunter2', 'DB_PASSWORD=[redacted]'],
    ['"api_key": "sk-abcdefghijklmnopqrstuv"', '"api_key": "[redacted]"'],
    ['Authorization: Bearer abc.def.ghi', 'Authorization: Bearer [redacted]'],
    ['Set-Cookie: sid=abc123; HttpOnly', 'Set-Cookie: [redacted]'],
    ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature', 'token [redacted]'],
    ['key AKIAABCDEFGHIJKLMNOP here', 'key [redacted] here'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----', '-----BEGIN PRIVATE KEY----- [redacted]'],
  ];
  for (const [input, want] of cases) assert.equal(redact(input), want, input);
  assert.equal(redact('The login form has no CSRF token'), 'The login form has no CSRF token', 'prose about a token is left alone');
  const f = one({ name: 'Leaks password=abc12345', summary: 's', evidence: 'secret: topsecretvalue' });
  assert.ok(!f.name.includes('abc12345') && !f.evidence.includes('topsecretvalue'), 'masked in the name and the evidence too');
});

test('the Markdown export cannot be made to add headings, links, HTML or a closed fence from inside a finding', () => {
  const hostile = '```\n# Injected heading\n[click](javascript:alert(1)) <script>alert(1)</script>\n````\n';
  const findings = sanitiseFindings([{ name: 'Name `with` ticks\n# not a heading', vulnclass: '`x`', summary: hostile, evidence: hostile, severity: 'high', assets: ['`a`\n# h'] }]);
  const md = exportMarkdown({ id: 4, domain: 'app.example.org', profile: 'web_api', status: 'done', reason: null, finishedAt: 1_800_000_000_000 }, findings);
  // Walk the document the way a Markdown reader would: a heading only counts outside a fence, and a fence closes only on a line of at least its own length.
  let open = null;
  const headings = [];
  let injectedInside = false;
  for (const line of md.split('\n')) {
    const m = /^(`{3,})(text)?$/.exec(line);
    if (open === null && m) { open = m[1].length; continue; }
    if (open !== null) {
      if (m && !m[2] && m[1].length >= open) open = null;
      else if (line.includes('# Injected heading')) injectedInside = true;
      continue;
    }
    if (line.startsWith('#')) headings.push(line.replace(/\d+\. .*/, 'N'));
    assert.ok(!/<script|javascript:|\[click\]/.test(line), `scanned text outside a fence: ${line}`);
  }
  assert.deepEqual(headings, ['# Scan of `app.example.org`', '## N'], 'no heading comes from the content');
  assert.equal(open, null, 'every fence is closed');
  assert.ok(md.includes("## 1. [high] `Name 'with' ticks # not a heading`"), 'a name with backticks stays inside its one code span');
  assert.ok(injectedInside, 'the hostile text is inside a fence');
  assert.match(md, /not verified/, 'the notice is there');
});

test('the JSON export is valid JSON with the scan facts, a summary and no content of its own', () => {
  const findings = sanitiseFindings([{ name: 'a', severity: 'high' }, { name: 'b', severity: 'low' }]);
  const j = JSON.parse(exportJson({ id: 4, domain: 'app.example.org', profile: 'web_api', status: 'stopped', reason: 'time_limit', startedAt: 1_800_000_000_000, finishedAt: 1_800_000_060_000 }, findings));
  assert.equal(j.scan.id, 4);
  assert.equal(j.scan.finishedAt, '2027-01-15T08:01:00.000Z');
  assert.deepEqual(j.summary, { critical: 0, high: 1, medium: 0, low: 1, info: 0 });
  assert.equal(j.findings.length, 2);
  assert.deepEqual(tally([]), { critical: 0, high: 0, medium: 0, low: 0, info: 0 });
});

test('the scanner report is plain, bounded and masked text; anything that is not text is nothing', () => {
  const r = sanitiseReport('# Title\u0000\u202e\n\nTried /admin\u200b\r\nDB_PASSWORD=hunter2hunter2\nAuthorization: Bearer abc.def.ghi\n');
  assert.equal(r, '# Title\n\nTried /admin\nDB_PASSWORD=[redacted]\nAuthorization: Bearer [redacted]');
  assert.equal(sanitiseReport('x'.repeat(MAX_REPORT * 3)).length, MAX_REPORT);
  for (const v of [null, undefined, 5, {}, ['a'], '', '   \n ']) assert.equal(sanitiseReport(v), null, String(v));
  assert.ok(sanitiseReport('<script>alert(1)</script> [x](javascript:alert(1))').includes('<script>'), 'kept as the text it is: the page shows text and the exports fence it');
});

test('activity keeps two whole numbers and nothing else', () => {
  assert.deepEqual(activityOf({ tool_calls: 29, wall_seconds: 187, input_tokens: 9, note: 'x' }), { toolCalls: 29, wallSeconds: 187 });
  assert.deepEqual(activityOf({ tool_calls: '29', wall_seconds: -1 }), null);
  assert.deepEqual(activityOf({ tool_calls: 3.5, wall_seconds: 10 }), { toolCalls: null, wallSeconds: 10 });
  for (const v of [null, undefined, 4, 'x', []]) assert.equal(activityOf(v), null);
});

test('the exports carry the report and the activity, with the report in a fence nothing inside it can close, and say so when there are no findings', () => {
  const scan = { id: 3, domain: 'a.example.org', profile: 'web_api', status: 'done', reason: null, startedAt: 1, finishedAt: 2 };
  const evil = 'ok\n```\n# Injected heading\n[click](https://evil.example)\n```\n<img src=x onerror=alert(1)>';
  const md = exportMarkdown(scan, [], { report: evil, activity: { toolCalls: 12, wallSeconds: 90 } });
  assert.match(md, /No findings were recorded\./);
  assert.match(md, /## What the scanner did\n\n12 commands and requests over 90 seconds\./);
  const start = md.indexOf('````text');
  assert.ok(start > 0, 'a longer fence than any run of backticks inside');
  assert.ok(md.indexOf('# Injected heading') > start && md.indexOf('# Injected heading') < md.lastIndexOf('````'), 'inside the fence');
  assert.equal(exportMarkdown(scan, []).includes('Scanner report'), false, 'no report, no section');
  const js = JSON.parse(exportJson(scan, [], { report: 'r', activity: { toolCalls: 1, wallSeconds: 2 } }));
  assert.equal(js.scannerReport, 'r');
  assert.deepEqual(js.activity, { toolCalls: 1, wallSeconds: 2 });
  assert.equal('scannerReport' in JSON.parse(exportJson(scan, [])), false);
});
