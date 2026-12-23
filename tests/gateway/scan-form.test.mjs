// The logic of the New scan form (gateway/web/src/scan-form.ts), without a browser. The gateway checks everything again (scan-options.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePathLines, pathProblem, requestBody, summaryLine } from '../../gateway/web/src/scan-form.ts';
import { repeatBody } from '../../gateway/web/src/scans-api.ts';

test('path lines: trimmed, empty lines dropped, duplicates removed, order kept, either line ending', () => {
  assert.deepEqual(parsePathLines(' /a \r\n\n/b\n/a\n   \n/c'), ['/a', '/b', '/c']);
  assert.deepEqual(parsePathLines(''), []);
});

test('path problems are said in words: too many, no leading slash, a host, a query, spaces, dot segments, too long', () => {
  assert.equal(pathProblem(['/a', '/b/c'], 2), null);
  assert.match(pathProblem(['/a', '/b', '/c'], 2), /at most 2/);
  for (const bad of ['a', 'http://x/', '//x/y', '/a b', '/a?x', '/a#f', '/../x', '/a"b', "/a'b", '/' + 'a'.repeat(100)]) assert.match(pathProblem([bad], 5), /not a plain path/, bad);
});

test('the request leaves out what is default: all areas, no paths, the preset time', () => {
  const base = { preset: 'standard', focus: ['injection', 'headers_tls'], allFocus: 2, startPaths: [], skipPaths: [], minutes: 30, presetMinutes: 30 };
  assert.deepEqual(requestBody(7, { ...base, notify: false }), { domainId: 7, preset: 'standard' });
  assert.deepEqual(requestBody(7, { ...base, notify: true }), { domainId: 7, preset: 'standard', notify: true });
  assert.deepEqual(requestBody(7, { ...base, notify: false, focus: ['injection'], startPaths: ['/a'], skipPaths: ['/b'], minutes: 15 }), { domainId: 7, preset: 'standard', focus: ['injection'], startPaths: ['/a'], skipPaths: ['/b'], timeoutSeconds: 900 });
});

test('the summary line and repeating a scan: a customised scan repeats its choices, an older one its type and time', () => {
  assert.equal(summaryLine({ preset: 'quick', focus: ['a'], allFocus: 4, startPaths: ['/x'], skipPaths: ['/y', '/z'], minutes: 10, presetMinutes: 10 }, 'Quick'), 'Quick, 10 min, 1 of 4 areas, paths: 1 start, 2 avoided');
  assert.equal(summaryLine({ preset: 'deep', focus: ['a', 'b'], allFocus: 2, startPaths: [], skipPaths: [], minutes: null, presetMinutes: 60 }, 'Deep'), 'Deep, 60 min, all areas');
  const item = { profile: 'web_api', timeoutSeconds: 900, notify: true, options: { preset: 'quick', focus: ['injection'], startPaths: ['/a'] } };
  assert.deepEqual(repeatBody(3, item), { domainId: 3, preset: 'quick', timeoutSeconds: 900, notify: true, focus: ['injection'], startPaths: ['/a'] });
  assert.deepEqual(repeatBody(3, { ...item, options: null }), { domainId: 3, profile: 'web_api', timeoutSeconds: 900, notify: true });
});
