import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BrandWordmark } from '../BrandWordmark.tsx';
import { Modal } from '../Modal.tsx';
import { Button, Chip, ErrorNote, inputClass } from '../controls.tsx';
import { NAME_MAX, STATE_LABEL, call, mb, type SandboxItem, type SandboxView } from './Sandboxes.tsx';
import styles from './SandboxGrid.module.css';

const REFRESH_MS = 10_000; // states change while people watch (starting, stopped by the idle reaper)
const date = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(t));

/**
 * Every sandbox of the account as a card. Clicking one makes it the active sandbox and opens the workspace on it.
 * This is also where sandboxes are created, renamed and deleted (the workspace's switcher only switches and links here).
 */
type Mode = { kind: 'create' } | { kind: 'rename'; id: number } | { kind: 'delete'; id: number };

export function SandboxGrid({ email }: { email: string; workspaceName?: string | undefined }) {
  const [view, setView] = useState<SandboxView | null>(null);
  const items = view?.sandboxes ?? null;
  const [mode, setMode] = useState<Mode | null>(null);
  const [text, setText] = useState('');
  const [kindId, setKindId] = useState('dsh');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const [arm, setArm] = useState<{ id: number; action: 'stop' | 'restart' } | null>(null); // the button clicked once, waiting for the second click
  const [acting, setActing] = useState<number | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/gw/api/sandboxes');
      if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent('/gw/sandboxes')}`; return; }
      const j = (await r.json().catch(() => null)) as SandboxView | null;
      if (!live.current) return;
      if (r.ok && j) { setView(j); setError(null); } else setError('Could not load your sandboxes. Try again.');
    } catch {
      if (live.current) setError('Could not reach the server. Try again.');
    }
  }, []);
  useEffect(() => {
    live.current = true;
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, REFRESH_MS);
    return () => { live.current = false; clearInterval(timer); };
  }, [load]);

  const open = async (item: SandboxItem) => {
    if (opening !== null) return;
    setOpening(item.id);
    setError(null);
    if (!item.active) {
      try {
        const r = await fetch(`/gw/api/sandboxes/${item.id}/activate`, { method: 'POST' });
        if (!r.ok) {
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          setError(j?.error ?? `The server answered ${r.status}.`);
          setOpening(null);
          return;
        }
      } catch {
        setError('Could not reach the server. Try again.');
        setOpening(null);
        return;
      }
    }
    location.href = '/';
  };

  const kinds = view?.kinds ?? [];
  const atLimit = !!view && view.maxSandboxes !== null && view.sandboxes.length >= view.maxSandboxes;
  const nameOk = text.trim().length > 0 && text.trim().length <= NAME_MAX;
  const start = (m: Mode | null, initial = '') => { setMode(m); setText(initial); setKindId('dsh'); setFormError(null); };
  const run = async (fn: () => ReturnType<typeof call>, after: (v: SandboxView) => void) => {
    setBusy(true);
    setFormError(null);
    const r = await fn();
    setBusy(false);
    if (!r.ok || !r.view) { setFormError(r.error ?? 'That did not work.'); return; }
    after(r.view);
  };
  const create = () => void run(() => call('POST', '/gw/api/sandboxes', { name: text, kind: kindId, activate: true }), () => { location.href = '/'; });
  const rename = (item: SandboxItem) => void run(() => call('PATCH', `/gw/api/sandboxes/${item.id}`, { name: text }), (v) => { setView(v); start(null); });
  const remove = (item: SandboxItem) => void run(() => call('DELETE', `/gw/api/sandboxes/${item.id}`), (v) => { setView(v); start(null); });

  // Stop and Restart need a second click: both end whatever the sandbox is doing (files and sessions are kept).
  useEffect(() => {
    if (!arm) return;
    const t = setTimeout(() => setArm(null), 5000);
    return () => clearTimeout(t);
  }, [arm]);
  const control = async (item: SandboxItem, action: 'stop' | 'restart') => {
    if (!arm || arm.id !== item.id || arm.action !== action) { setArm({ id: item.id, action }); return; }
    setArm(null);
    setActing(item.id);
    setError(null);
    const r = await call('POST', `/gw/api/sandboxes/${item.id}/${action}`);
    setActing(null);
    if (!r.ok || !r.view) { setError(r.error ?? 'That did not work.'); return; }
    setView(r.view);
  };

  const count = items?.length ?? 0;
  const target = mode && mode.kind !== 'create' ? items?.find((x) => x.id === mode.id) ?? null : null;
  const initial = (name: string) => (name.trim()[0] ?? '?').toUpperCase();

  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <BrandWordmark size={16} className={styles.brand} />
        <span className={styles.email}>{email}</span>
        <form method="post" action="/gw/logout"><Button variant="outline" className={styles.signout}>Sign out</Button></form>
      </header>
      <main className={styles.main}>
        <div className={styles.titleRow}>
          <div>
            <h1 className={styles.title}>Your sandboxes</h1>
            {view && <p className={styles.fine}>{view.maxSandboxes !== null ? `${count} of ${view.maxSandboxes}` : count}{view.maxRunning === 1 && count > 1 ? ' · one runs at a time' : ''}{kinds.some((k) => k.id === 'artex') && <> · <a href="/gw/domains">Domains</a></>}{view.scans === true && kinds.some((k) => k.id === 'artex') && <> · <a href="/gw/scans">Scans</a></>}</p>}
          </div>
          {view && <Button className={styles.newButton} disabled={atLimit || opening !== null} onClick={() => start({ kind: 'create' })}>New sandbox</Button>}
        </div>
        {atLimit && <p className={styles.fine} role="status">You have reached the limit of {view?.maxSandboxes} sandboxes. Delete one to make another.</p>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {items === null && !error && <p className={styles.fine} role="status">Loading…</p>}
        {items !== null && (
          <ul className={styles.grid}>
            {items.map((s) => (
              <li key={s.id} className={clsx(styles.item, s.active && styles.active)}>
                <>
                    <button type="button" className={styles.card} disabled={opening !== null} aria-label={`Open ${s.name}`} aria-current={s.active ? 'true' : undefined} onClick={() => void open(s)}>
                      <span className={styles.head}>
                        <span className={clsx(styles.avatar, s.kind !== 'dsh' && styles.avatarAlt)} aria-hidden="true">{initial(s.name)}</span>
                        <span className={styles.name}>{s.name}</span>
                        {s.active && <Chip accent>In use</Chip>}
                      </span>
                      <span className={styles.kind}>{s.kindLabel ?? s.kind}</span>
                      <span className={styles.state}>
                        <span className={clsx(styles.dot, styles[`s_${s.state}`])} aria-hidden="true" />
                        {opening === s.id ? 'Opening…' : STATE_LABEL[s.state] ?? s.state}
                      </span>
                      <span className={styles.meta}>{s.storageBytes !== null ? `${mb(s.storageBytes)} stored · ` : ''}Created {date(s.createdAt)}</span>
                    </button>
                    <div className={styles.actions}>
                      {(s.state === 'running' || s.state === 'starting') && <button type="button" className={clsx(styles.small, arm?.id === s.id && arm.action === 'stop' && styles.armed)} aria-label={`Stop ${s.name}`} disabled={opening !== null || acting !== null} onClick={() => void control(s, 'stop')} onBlur={() => setArm(null)}>{acting === s.id ? 'Working…' : arm?.id === s.id && arm.action === 'stop' ? 'Confirm stop' : 'Stop'}</button>}
                      {s.state === 'running' && <button type="button" className={clsx(styles.small, arm?.id === s.id && arm.action === 'restart' && styles.armed)} aria-label={`Restart ${s.name}`} disabled={opening !== null || acting !== null} onClick={() => void control(s, 'restart')} onBlur={() => setArm(null)}>{arm?.id === s.id && arm.action === 'restart' ? 'Confirm restart' : 'Restart'}</button>}
                      <button type="button" className={styles.small} aria-label={`Rename ${s.name}`} disabled={opening !== null} onClick={() => start({ kind: 'rename', id: s.id }, s.name)}>Rename</button>
                      {items.length > 1 && <button type="button" className={clsx(styles.small, styles.danger)} aria-label={`Delete ${s.name}`} disabled={opening !== null} onClick={() => start({ kind: 'delete', id: s.id })}>Delete</button>}
                    </div>
                </>
              </li>
            ))}
          </ul>
        )}
      </main>
      {mode?.kind === 'create' && (
        <Modal title="New sandbox" onClose={() => start(null)}>
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (nameOk && !busy) create(); }}>
            <label className={styles.label} htmlFor="sbx-new">Name for the new sandbox</label>
            <input id="sbx-new" className={inputClass} value={text} maxLength={NAME_MAX} autoFocus placeholder="For example: Client A" onChange={(e) => setText(e.target.value)} />
            {kinds.length > 1 && (
              <fieldset className={styles.kinds}>
                <legend className={styles.label}>Type</legend>
                {kinds.map((k) => (
                  <label key={k.id} className={styles.kindChoice}>
                    <input type="radio" name="sbx-kind" value={k.id} checked={kindId === k.id} onChange={() => setKindId(k.id)} />
                    <span><strong>{k.label}</strong><br /><span className={styles.fine}>{k.description}</span></span>
                  </label>
                ))}
              </fieldset>
            )}
            <p className={styles.fine}>It starts empty, with its own files and sessions, and opens now.</p>
            {formError && <ErrorNote>{formError}</ErrorNote>}
            <div className={styles.buttons}>
              <Button type="submit" disabled={!nameOk || busy}>{busy ? 'Creating…' : 'Create and open'}</Button>
              <Button type="button" variant="ghost" onClick={() => start(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
      {mode?.kind === 'rename' && target && (
        <Modal title="Rename sandbox" onClose={() => start(null)}>
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (nameOk && !busy) rename(target); }}>
            <label className={styles.label} htmlFor="sbx-name">New name</label>
            <input id="sbx-name" className={inputClass} value={text} maxLength={NAME_MAX} autoFocus onChange={(e) => setText(e.target.value)} />
            {formError && <ErrorNote>{formError}</ErrorNote>}
            <div className={styles.buttons}>
              <Button type="submit" disabled={!nameOk || busy}>{busy ? 'Saving…' : 'Save'}</Button>
              <Button type="button" variant="ghost" onClick={() => start(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
      {mode?.kind === 'delete' && target && (
        <Modal title={`Delete “${target.name}”?`} onClose={() => start(null)}>
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (text === target.name && !busy) remove(target); }}>
            <p className={styles.warn}>Its files, sessions and settings are removed for good. This cannot be undone.</p>
            <label className={styles.label} htmlFor="sbx-confirm">Type the name to confirm</label>
            <input id="sbx-confirm" className={inputClass} value={text} autoFocus autoComplete="off" onChange={(e) => setText(e.target.value)} />
            {formError && <ErrorNote>{formError}</ErrorNote>}
            <div className={styles.buttons}>
              <Button type="submit" className={styles.deleteButton} disabled={text !== target.name || busy}>{busy ? 'Deleting…' : 'Delete forever'}</Button>
              <Button type="button" variant="ghost" onClick={() => start(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
