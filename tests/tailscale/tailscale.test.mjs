// Minimal Tailscale check: the machine running the tests has the CLI, is signed in and connected to its tailnet, and holds a
// Tailscale address and name. An environment check, not part of `unit` or `all` (it depends on the machine): run it with
// `tests/run.sh tailscale`. Needs the `tailscale` CLI; without one every test is skipped. TAILSCALE_BIN overrides the path
// (the macOS app's CLI is not always on PATH). Failure messages never print the node's name or addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const BIN = process.env.TAILSCALE_BIN || 'tailscale';
const run = (...args) => spawnSync(BIN, args, { encoding: 'utf8', timeout: 15000 });
const present = run('version').status === 0;
const skip = present ? false : `the tailscale CLI was not found (set TAILSCALE_BIN, or install it from https://tailscale.com/download)`;

let status; // parsed `tailscale status --json`, read once
const load = () => {
  if (status) return status;
  const r = run('status', '--json');
  // `status` exits non-zero when the daemon is stopped but still prints JSON; a parse failure is reported without the output.
  try { status = JSON.parse(r.stdout); } catch { assert.fail(`tailscale status --json did not return JSON (exit ${r.status})`); }
  return status;
};

test('the tailscale CLI answers `version`', { skip }, () => {
  assert.match(run('version').stdout, /^\d+\.\d+\.\d+/);
});

test('this node is connected: the backend is Running, not stopped or waiting for a login', { skip }, () => {
  assert.equal(load().BackendState, 'Running');
});

test('this node has a tailnet name and an address in 100.64.0.0/10', { skip }, () => {
  const self = load().Self;
  assert.ok(self, 'status has no Self entry');
  assert.ok(typeof self.DNSName === 'string' && self.DNSName.length > 0, 'the node has no tailnet DNS name');
  const v4 = (self.TailscaleIPs ?? []).filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
  assert.ok(v4.length > 0, 'the node has no Tailscale IPv4 address');
  const inCgnat = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };
  assert.ok(v4.every(inCgnat), 'a Tailscale IPv4 address is outside 100.64.0.0/10');
});
