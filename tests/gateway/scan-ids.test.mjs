// The scan id range (common/scan-ids.js) and the two places the gateway must honour it: the runner client's list keeps scan instances out of the manager's
// view, and the config switch is off unless asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCAN_ID_BASE, SCAN_ID_MAX, isScanSandboxId, scanIdOf, scanSandboxId } from '../../common/scan-ids.js';
import { loadConfig } from '../../gateway/src/config.js';
import { RunnerClient } from '../../gateway/src/runner.js';

test('the scan range: the base and the last id are in, one below and above are out, and the conversion is exact both ways and refuses a bad scan id', () => {
  assert.equal(isScanSandboxId(SCAN_ID_BASE), true);
  assert.equal(isScanSandboxId(SCAN_ID_BASE + SCAN_ID_MAX), true);
  assert.equal(isScanSandboxId(SCAN_ID_BASE - 1), false);
  assert.equal(isScanSandboxId(SCAN_ID_BASE + SCAN_ID_MAX + 1), false);
  for (const v of [1, 1_000_000, 25, '900000001', 900000001.5, NaN, null, undefined, -900000001, 1e300]) assert.equal(isScanSandboxId(v), typeof v === 'string', String(v));
  assert.equal(scanIdOf(scanSandboxId(12345)), 12345);
  for (const bad of [0, -1, 1.5, SCAN_ID_MAX + 1, NaN, '5']) assert.throws(() => scanSandboxId(bad), /out of range/, String(bad));
  assert.ok(SCAN_ID_BASE + SCAN_ID_MAX < 1_000_000_000, 'nine digits: volume names and the usage listing rely on it');
  assert.ok(SCAN_ID_BASE > 1_000_000 * 100, 'far above where account sandbox ids start');
});

test('the runner client lists account sandboxes without the scan instances, and listScans returns only those', async () => {
  const rows = [{ userId: 1, running: true, kind: 'dsh' }, { userId: 1000001, running: false, kind: 'artex' }, { userId: scanSandboxId(3), running: true, kind: 'artex' }];
  const client = new RunnerClient({ url: 'http://r:1', secret: 's', fetchImpl: async () => ({ ok: true, status: 200, json: async () => rows }) });
  assert.deepEqual((await client.list()).map((r) => r.userId), [1, 1000001], 'the idle stop, eviction and disk rules never see a scan');
  assert.deepEqual((await client.listScans()).map((r) => r.userId), [scanSandboxId(3)]);
});

test('managed scans are off unless SCANS_ENABLED=true, with the documented defaults', () => {
  const base = { PUBLIC_URL: 'https://localhost/', RUNNER_URL: 'http://r:1', RUNNER_SECRET: 'runner-secret-0123456789' };
  for (const v of [undefined, '', 'false', '1', 'yes', 'TRUE']) assert.equal(loadConfig({ ...base, ...(v === undefined ? {} : { SCANS_ENABLED: v }) }).scansEnabled, false, String(v));
  const on = loadConfig({ ...base, SCANS_ENABLED: 'true' });
  assert.equal(on.scansEnabled, true);
  assert.deepEqual([on.scansPerDay, on.scanMaxSeconds, on.scanPool, on.scanQueueMax], [3, 3600, 2, 10]);
  assert.equal(loadConfig({ ...base, SCANS_PER_DAY: '', SCAN_POOL: '5' }).scanPool, 5);
});
