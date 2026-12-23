// The ids of throwaway scan instances (docs/design-scan-service.md, slice S2). A scan instance is an ARTEX container the gateway makes for one scan and
// removes after. It lives in the runner like any sandbox, under a numeric id, but in a range no account's sandbox can reach: user sandbox ids start
// at 1,000,000 and count up, scan ids start here. The runner decides what a scan instance may reach from the id alone (runner/src/server.js,
// egress.js), so the rule holds across a reconcile round, a restart and a changed host list without another label to keep in step.
export const SCAN_ID_BASE = 900_000_000;
/** The highest scan row id that fits (ids are at most nine digits: volume names and the runner's usage listing rely on it). */
export const SCAN_ID_MAX = 99_999_999;

/** True for an id in the scan range. */
export const isScanSandboxId = (id) => {
  const n = Number(id);
  return Number.isSafeInteger(n) && n >= SCAN_ID_BASE && n <= SCAN_ID_BASE + SCAN_ID_MAX;
};

/** The runner id of a scan's instance. */
export function scanSandboxId(scanId) {
  if (!Number.isSafeInteger(scanId) || scanId < 1 || scanId > SCAN_ID_MAX) throw new Error(`scan id out of range: ${scanId}`);
  return SCAN_ID_BASE + scanId;
}
/** The scan row id of an instance id (the inverse of scanSandboxId). */
export const scanIdOf = (sandboxId) => Number(sandboxId) - SCAN_ID_BASE;
