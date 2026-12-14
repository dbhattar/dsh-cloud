import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, ErrorNote, inputClass } from '../controls.tsx';
import type { BrowserState } from '../bridge.ts';
import styles from './Sandboxes.module.css';

/** One sandbox as /gw/api/sandboxes lists it (gateway/src/server.js, sandboxView). */
export interface SandboxItem { id: number; name: string; kind: string; kindLabel?: string; original: boolean; active: boolean; state: string; storageBytes: number | null; createdAt: number }
export interface KindOption { id: string; label: string; description: string }
export interface SandboxView { active: number; maxSandboxes: number | null; maxRunning: number | null; kinds?: KindOption[]; browserState?: BrowserState | null; sandboxes: SandboxItem[] }

const NAME_MAX = 60; // the same bound the server enforces (SANDBOX_NAME_MAX)
export const STATE_LABEL: Record<string, string> = { running: 'Running', starting: 'Starting', stopped: 'Stopped', error: 'Needs attention' };
export const mb = (bytes: number) => `${new Intl.NumberFormat('en').format(Math.round(bytes / 1024 / 1024))} MB`;

async function call(method: string, url: string, body?: unknown): Promise<{ ok: boolean; view?: SandboxView & { sandbox?: number }; error?: string }> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as (SandboxView & { sandbox?: number; error?: string }) | null;
    if (r.ok && j) return { ok: true, view: j };
    return { ok: false, error: j?.error ?? `The server answered ${r.status}.` };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

type Mode = { kind: 'list' } | { kind: 'create' } | { kind: 'rename'; item: SandboxItem } | { kind: 'delete'; item: SandboxItem };

/**
 * The account bar's sandbox switcher: which sandbox the browser is using, a list to switch between, and create, rename and delete.
 * `onSwitched` runs after the active sandbox changed (the shell then reloads the workspace frame at its start page).
 * `onBrowserState` is told what the active sandbox's kind needs in the browser (bridge.ts) each time the list is known or changes.
 */
export function Sandboxes({ onSwitched, onBrowserState }: { onSwitched: () => void; onBrowserState?: (state: BrowserState | null) => void }) {
  const [view, setView] = useState<SandboxView | null>(null);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [kindId, setKindId] = useState('dsh');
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

  const close = useCallback(() => { setOpen(false); setMode({ kind: 'list' }); setError(null); setText(''); }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) close(); };
    addEventListener('keydown', onKey);
    addEventListener('mousedown', onDown);
    return () => { removeEventListener('keydown', onKey); removeEventListener('mousedown', onDown); };
  }, [open, close]);

  if (!view) return null;
  const active = view.sandboxes.find((s) => s.active) ?? view.sandboxes[0];
  const atLimit = view.maxSandboxes !== null && view.sandboxes.length >= view.maxSandboxes;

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
  const create = () => void run(() => call('POST', '/gw/api/sandboxes', { name: text, kind: kindId, activate: true }), () => { close(); onSwitched(); });
  const rename = (item: SandboxItem) => void run(() => call('PATCH', `/gw/api/sandboxes/${item.id}`, { name: text }), () => { setMode({ kind: 'list' }); setText(''); });
  const remove = (item: SandboxItem) => void run(() => call('DELETE', `/gw/api/sandboxes/${item.id}`), (v) => {
    setMode({ kind: 'list' });
    setText('');
    if (item.active && v.active !== item.id) { close(); onSwitched(); } // the one in use is gone: the gateway moved us to another
  });

  const startMode = (m: Mode, initial = '') => { setMode(m); setText(initial); setError(null); setKindId('dsh'); };
  const kinds = view.kinds ?? [];
  const kindLabel = (id: string) => kinds.find((k) => k.id === id)?.label ?? id; // a kind no longer on offer still shows its id
  const nameOk = text.trim().length > 0 && text.trim().length <= NAME_MAX;

  return (
    <div className={styles.root} ref={root}>
      <button type="button" className={styles.trigger} aria-label={`Sandboxes, current: ${active?.name ?? 'Workspace'}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { if (open) close(); else { setOpen(true); void load(); } }}>
        <span className={clsx(styles.dot, styles[`s_${active?.state ?? 'stopped'}`])} aria-hidden="true" />
        <span className={styles.current}>{active?.name ?? 'Workspace'}</span>
        <span className={styles.caret} aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className={styles.panel} role="dialog" aria-label="Your sandboxes">
          {mode.kind === 'list' && (
            <>
              <ul className={styles.list}>
                {view.sandboxes.map((s) => (
                  <li key={s.id} className={clsx(styles.row, s.active && styles.rowActive)}>
                    <button type="button" className={styles.pick} disabled={busy} aria-current={s.active ? 'true' : undefined} onClick={() => switchTo(s)}>
                      <span className={clsx(styles.dot, styles[`s_${s.state}`])} aria-hidden="true" />
                      <span className={styles.name}>{s.name}</span>
                      <span className={styles.meta}>{s.kind !== 'dsh' ? `${kindLabel(s.kind)} · ` : ''}{s.active ? 'In use · ' : ''}{STATE_LABEL[s.state] ?? s.state}{s.storageBytes !== null ? ` · ${mb(s.storageBytes)}` : ''}</span>
                    </button>
                    <button type="button" className={styles.small} aria-label={`Rename ${s.name}`} onClick={() => startMode({ kind: 'rename', item: s }, s.name)}>Rename</button>
                    {view.sandboxes.length > 1 && <button type="button" className={clsx(styles.small, styles.danger)} aria-label={`Delete ${s.name}`} onClick={() => startMode({ kind: 'delete', item: s })}>Delete</button>}
                  </li>
                ))}
              </ul>
              {view.maxRunning === 1 && view.sandboxes.length > 1 && <p className={styles.fine}>One sandbox runs at a time: switching stops the one you leave (its files are kept), unless it is busy with a task.</p>}
              <Button type="button" variant="outline" className={styles.wide} disabled={atLimit} onClick={() => startMode({ kind: 'create' })}>New sandbox</Button>
              {atLimit && <p className={styles.fine}>You have reached the limit of {view.maxSandboxes} sandboxes. Delete one to make another.</p>}
            </>
          )}
          {mode.kind === 'create' && (
            <form onSubmit={(e) => { e.preventDefault(); if (nameOk && !busy) create(); }} className={styles.form}>
              <label className={styles.label} htmlFor="sbx-name">Name for the new sandbox</label>
              <input id="sbx-name" className={inputClass} value={text} maxLength={NAME_MAX} autoFocus placeholder="For example: Client A" onChange={(e) => setText(e.target.value)} />
              {kinds.length > 1 && (
                <fieldset className={styles.kinds}>
                  <legend className={styles.label}>Type</legend>
                  {kinds.map((k) => (
                    <label key={k.id} className={styles.kind}>
                      <input type="radio" name="sbx-kind" value={k.id} checked={kindId === k.id} onChange={() => setKindId(k.id)} />
                      <span><strong>{k.label}</strong><br /><span className={styles.fine}>{k.description}</span></span>
                    </label>
                  ))}
                </fieldset>
              )}
              <p className={styles.fine}>It starts empty, with its own files and sessions, and you switch to it now.</p>
              <div className={styles.buttons}>
                <Button type="submit" disabled={!nameOk || busy}>{busy ? 'Creating…' : 'Create and open'}</Button>
                <Button type="button" variant="ghost" onClick={() => startMode({ kind: 'list' })}>Cancel</Button>
              </div>
            </form>
          )}
          {mode.kind === 'rename' && (
            <form onSubmit={(e) => { e.preventDefault(); if (nameOk && !busy) rename(mode.item); }} className={styles.form}>
              <label className={styles.label} htmlFor="sbx-name">New name</label>
              <input id="sbx-name" className={inputClass} value={text} maxLength={NAME_MAX} autoFocus onChange={(e) => setText(e.target.value)} />
              <div className={styles.buttons}>
                <Button type="submit" disabled={!nameOk || busy}>{busy ? 'Saving…' : 'Save'}</Button>
                <Button type="button" variant="ghost" onClick={() => startMode({ kind: 'list' })}>Cancel</Button>
              </div>
            </form>
          )}
          {mode.kind === 'delete' && (
            <form onSubmit={(e) => { e.preventDefault(); if (text === mode.item.name && !busy) remove(mode.item); }} className={styles.form}>
              <p className={styles.warn}><strong>Delete “{mode.item.name}”?</strong> Its files, sessions and settings are removed for good. This cannot be undone.</p>
              <label className={styles.label} htmlFor="sbx-confirm">Type the name to confirm</label>
              <input id="sbx-confirm" className={inputClass} value={text} autoFocus autoComplete="off" onChange={(e) => setText(e.target.value)} />
              <div className={styles.buttons}>
                <Button type="submit" className={styles.deleteButton} disabled={text !== mode.item.name || busy}>{busy ? 'Deleting…' : 'Delete forever'}</Button>
                <Button type="button" variant="ghost" onClick={() => startMode({ kind: 'list' })}>Cancel</Button>
              </div>
            </form>
          )}
          {error && <ErrorNote>{error}</ErrorNote>}
        </div>
      )}
    </div>
  );
}
