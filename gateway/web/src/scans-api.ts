// What the scan pages ask the gateway (gateway/src/server.js, scanItem, scanView, domainItem) and how, shared by Overview, Scans and ScanDetail.
import type { Finding, Status } from './findings-view.ts';

export interface Counts { critical: number; high: number; medium: number; low: number }
export interface ScanOptions { preset?: string; focus?: string[]; startPaths?: string[]; skipPaths?: string[] }
export interface ScanItem { options: ScanOptions | null; notify: boolean; budgetUsed: number | null; id: number; domain: string; profile: string; profileLabel: string; status: Status; reason: string | null; timeoutSeconds: number; counts: Counts | null; createdAt: number; startedAt: number | null; finishedAt: number | null }
export interface ScanView {
  profiles: { id: string; label: string; description: string }[];
  minSeconds: number; maxSeconds: number; defaultSeconds: number; perDay: number;
  left: number;
  canNotify: boolean;
  presets: { id: string; label: string; description: string; seconds: number; work: string; default: boolean }[];
  focusAreas: { id: string; label: string; description: string; available: boolean }[];
  maxStartPaths: number; maxSkipPaths: number;
  domains: { id: number; domain: string }[];
  scans: ScanItem[];
}
export interface DomainItem { id: number; domain: string; status: 'pending' | 'verified' | 'failed' }
export interface Compare { previousId: number; previousAt: number | null; partial: boolean; counts: { new: number; still: number; gone: number }; gone: { severity: string; name: string; vulnclass: string }[] }
export interface ScanReport { report: string | null; activity: { toolCalls: number | null; wallSeconds: number | null } | null }
export interface FindingsView { findings: Finding[]; summary: Record<string, number>; byClass: { vulnclass: string; count: number }[]; compare?: Compare | null }

export const ACTIVE: readonly Status[] = ['queued', 'starting', 'running', 'collecting'];
export const isActive = (s: Status) => ACTIVE.includes(s);
export const STATUS_LABEL: Record<Status, string> = { queued: 'Waiting for a place', starting: 'Starting', running: 'Running', collecting: 'Collecting results', done: 'Finished', stopped: 'Stopped', failed: 'Failed' };
export const REASON_LABEL: Record<string, string> = { cancelled: 'You cancelled it.', time_limit: 'It reached its time limit.', start_failed: 'It could not be started. Try again later.', backend_failed: 'The scanner stopped unexpectedly.', budget: 'It used all the work it was allowed.', collect_failed: 'The results could not be read.', lost: 'The scan was interrupted.' };

export const when = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(t));
export const day = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(t));

export type Result<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

/** One call to the gateway. A signed-out session goes to the sign-in page and back to `back`. Errors carry the gateway's own plain message, or a generic one. */
export async function api<T>(method: string, url: string, back: string, body?: unknown): Promise<Result<T>> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
    if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent(back)}`; return { ok: false, error: 'Sign in again.', status: 401 }; }
    if (r.ok && j) return { ok: true, data: j };
    return { ok: false, error: j?.error ?? `The server answered ${r.status}.`, status: r.status };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.', status: 0 };
  }
}

/** The request that repeats a scan with the same choices (a scan from before choices existed repeats by its type and time). */
export function repeatBody(domainId: number, s: ScanItem): Record<string, unknown> {
  const o = s.options;
  return o?.preset ? { domainId, preset: o.preset, timeoutSeconds: s.timeoutSeconds, ...(s.notify ? { notify: true } : {}), ...(o.focus ? { focus: o.focus } : {}), ...(o.startPaths ? { startPaths: o.startPaths } : {}), ...(o.skipPaths ? { skipPaths: o.skipPaths } : {}) } : { domainId, profile: s.profile, timeoutSeconds: s.timeoutSeconds, ...(s.notify ? { notify: true } : {}) };
}
