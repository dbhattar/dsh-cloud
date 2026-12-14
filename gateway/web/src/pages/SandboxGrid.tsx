import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BrandWordmark } from '../BrandWordmark.tsx';
import { Button, ErrorNote } from '../controls.tsx';
import { STATE_LABEL, mb, type SandboxItem, type SandboxView } from './Sandboxes.tsx';
import styles from './SandboxGrid.module.css';

const REFRESH_MS = 10_000; // states change while people watch (starting, stopped by the idle reaper)
const date = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(t));

/**
 * Every sandbox of the account as a card. Clicking one makes it the active sandbox and opens the workspace on it.
 * Create, rename and delete stay in the switcher's panel in the workspace's account bar for now.
 */
export function SandboxGrid({ email, workspaceName = 'Workspace' }: { email: string; workspaceName?: string | undefined }) {
  const [items, setItems] = useState<SandboxItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/gw/api/sandboxes');
      if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent('/gw/sandboxes')}`; return; }
      const j = (await r.json().catch(() => null)) as SandboxView | null;
      if (!live.current) return;
      if (r.ok && j) { setItems(j.sandboxes); setError(null); } else setError('Could not load your sandboxes. Try again.');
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

  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <BrandWordmark size={16} />
        <a className={styles.back} href="/">Open {workspaceName}</a>
        <span className={styles.email}>{email}</span>
        <form method="post" action="/gw/logout"><Button variant="outline" className={styles.signout}>Sign out</Button></form>
      </header>
      <main className={styles.main}>
        <h1 className={styles.title}>Your sandboxes</h1>
        {error && <ErrorNote>{error}</ErrorNote>}
        {items === null && !error && <p className={styles.fine} role="status">Loading…</p>}
        {items !== null && (
          <ul className={styles.grid}>
            {items.map((s) => (
              <li key={s.id}>
                <button type="button" className={clsx(styles.card, s.active && styles.active)} disabled={opening !== null} aria-label={`Open ${s.name}`} aria-current={s.active ? 'true' : undefined} onClick={() => void open(s)}>
                  <span className={styles.head}>
                    <span className={styles.name}>{s.name}</span>
                    {s.active && <span className={styles.inUse}>In use</span>}
                  </span>
                  <span className={styles.kind}>{s.kindLabel ?? s.kind}</span>
                  <span className={styles.state}>
                    <span className={clsx(styles.dot, styles[`s_${s.state}`])} aria-hidden="true" />
                    {opening === s.id ? 'Opening…' : STATE_LABEL[s.state] ?? s.state}
                  </span>
                  <span className={styles.meta}>{s.storageBytes !== null ? `${mb(s.storageBytes)} stored · ` : ''}Created {date(s.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
