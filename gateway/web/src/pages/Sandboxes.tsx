import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorNote } from '../controls.tsx';
import type { BrowserState } from '../bridge.ts';
import { DISMISS_POPUPS } from '../Modal.tsx';
import styles from './Sandboxes.module.css';

/** One sandbox as /gw/api/sandboxes lists it (gateway/src/server.js, sandboxView). */
export interface SandboxItem { id: number; name: string; kind: string; kindLabel?: string; original: boolean; active: boolean; state: string; storageBytes: number | null; createdAt: number }
export interface KindOption { id: string; label: string; description: string }
export interface SandboxView { active: number; maxSandboxes: number | null; maxRunning: number | null; scans?: boolean; kinds?: KindOption[]; browserState?: BrowserState | null; sandboxes: SandboxItem[] }

export const NAME_MAX = 60; // the same bound the server enforces (SANDBOX_NAME_MAX)
export const STATE_LABEL: Record<string, string> = { running: 'Running', starting: 'Starting', stopped: 'Stopped', error: 'Needs attention' };
export const mb = (bytes: number) => `${new Intl.NumberFormat('en').format(Math.round(bytes / 1024 / 1024))} MB`;

export async function call(method: string, url: string, body?: unknown): Promise<{ ok: boolean; view?: SandboxView & { sandbox?: number }; error?: string }> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as (SandboxView & { sandbox?: number; error?: string }) | null;
    if (r.ok && j) return { ok: true, view: j };
    return { ok: false, error: j?.error ?? `The server answered ${r.status}.` };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/**
 * The account bar's sandbox switcher: which sandbox the browser is using and a list to switch between. Creating, renaming and deleting live on the
 * all-sandboxes page (SandboxGrid.tsx), which the panel links to.
 * `onSwitched` runs after the active sandbox changed (the shell then reloads the workspace frame at its start page).
 * `onBrowserState` is told what the active sandbox's kind needs in the browser (bridge.ts) each time the list is known or changes.
 */
export function Sandboxes({ onSwitched, onBrowserState }: { onSwitched: () => void; onBrowserState?: (state: BrowserState | null) => void }) {
  const [view, setView] = useState<SandboxView | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    const r = await call('GET', '/gw/api/sandboxes');
    if (live.current && r.ok && r.view) setView(r.view);
  }, []);
  const state = view ? view.browserState ?? null : undefined;
  const report = useRef(onBrowserState);
  report.current = onBrowserState;
  useEffect(() => { if (state !== undefined) report.current?.(state); }, [state ? JSON.stringify(state) : state]);
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [load]);

  const close = useCallback(() => { setOpen(false); setError(null); }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) close(); };
    addEventListener('keydown', onKey);
    addEventListener('mousedown', onDown);
    // A click inside the workspace frame never reaches this document, but it moves focus away (blur); the shell also says so when it opens a dialog.
    addEventListener('blur', close);
    addEventListener(DISMISS_POPUPS, close);
    return () => { removeEventListener('keydown', onKey); removeEventListener('mousedown', onDown); removeEventListener('blur', close); removeEventListener(DISMISS_POPUPS, close); };
  }, [open, close]);

  if (!view) return null;
  const active = view.sandboxes.find((s) => s.active) ?? view.sandboxes[0];

  const run = async (fn: () => Promise<{ ok: boolean; view?: SandboxView & { sandbox?: number }; error?: string }>, after?: (v: SandboxView & { sandbox?: number }) => void) => {
    setBusy(true);
    setError(null);
    const r = await fn();
    setBusy(false);
    if (!r.ok || !r.view) { setError(r.error ?? 'That did not work.'); return; }
    setView(r.view);
    after?.(r.view);
  };

  const switchTo = (item: SandboxItem) => {
    if (item.active) { close(); return; }
    void run(() => call('POST', `/gw/api/sandboxes/${item.id}/activate`), () => { close(); onSwitched(); });
  };
  const kinds = view.kinds ?? [];
  const kindLabel = (id: string) => kinds.find((k) => k.id === id)?.label ?? id; // a kind no longer on offer still shows its id

  return (
    <div className={styles.root} ref={root}>
      <button type="button" className={styles.trigger} aria-label={`Sandboxes, current: ${active?.name ?? 'Workspace'}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { if (open) close(); else { setOpen(true); void load(); } }}>
        <span className={clsx(styles.dot, styles[`s_${active?.state ?? 'stopped'}`])} aria-hidden="true" />
        <span className={styles.current}>{active?.name ?? 'Workspace'}</span>
        <span className={styles.caret} aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className={styles.panel} role="dialog" aria-label="Your sandboxes">
          <ul className={styles.list}>
            {view.sandboxes.map((s) => (
              <li key={s.id} className={clsx(styles.row, s.active && styles.rowActive)}>
                <button type="button" className={styles.pick} disabled={busy} aria-current={s.active ? 'true' : undefined} onClick={() => switchTo(s)}>
                  <span className={clsx(styles.dot, styles[`s_${s.state}`])} aria-hidden="true" />
                  <span className={styles.name}>{s.name}</span>
                  <span className={styles.meta}>{s.kind !== 'dsh' ? `${kindLabel(s.kind)} · ` : ''}{s.active ? 'In use · ' : ''}{STATE_LABEL[s.state] ?? s.state}{s.storageBytes !== null ? ` · ${mb(s.storageBytes)}` : ''}</span>
                </button>
              </li>
            ))}
          </ul>
          {view.maxRunning === 1 && view.sandboxes.length > 1 && <p className={styles.fine}>One sandbox runs at a time: switching stops the one you leave (its files are kept), unless it is busy with a task.</p>}
          <a className={styles.manage} href="/gw/sandboxes">Manage sandboxes: create, rename, delete</a>
          {error && <ErrorNote>{error}</ErrorNote>}
        </div>
      )}
    </div>
  );
}
