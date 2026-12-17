import { useEffect, useRef, useState } from 'react';
import { DISMISS_POPUPS } from './Modal.tsx';
import styles from './AccountMenu.module.css';

/**
 * The account in the top bar: a round button with the person's initial that opens a small menu with the address, the places they can go and
 * Sign out. Keeps the bar to the few things that are needed all the time.
 */
export function AccountMenu({ email, isAdmin, links = [] }: { email: string; isAdmin: boolean; links?: { href: string; label: string; phoneOnly?: boolean }[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    addEventListener('keydown', onKey);
    const shut = () => setOpen(false);
    addEventListener('mousedown', onDown);
    addEventListener('blur', shut); // focus moved into the workspace frame, whose clicks this document never sees
    addEventListener(DISMISS_POPUPS, shut);
    return () => { removeEventListener('keydown', onKey); removeEventListener('mousedown', onDown); removeEventListener('blur', shut); removeEventListener(DISMISS_POPUPS, shut); };
  }, [open]);
  return (
    <div className={styles.root} ref={root}>
      <button type="button" className={styles.trigger} aria-label="Account menu" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={styles.avatar} aria-hidden="true">{(email.trim()[0] ?? '?').toUpperCase()}</span>
      </button>
      {open && (
        <div className={styles.menu} aria-label="Account">
          <p className={styles.who}><span className={styles.whoLabel}>Signed in as</span><span className={styles.whoEmail}>{email}</span></p>
          {links.map((l) => <a key={l.href} className={`${styles.item} ${l.phoneOnly ? styles.phoneOnly : ''}`} href={l.href}>{l.label}</a>)}
          {isAdmin && <a className={styles.item} href="/gw/admin">Admin</a>}
          <form method="post" action="/gw/logout"><button type="submit" className={styles.item}>Sign out</button></form>
        </div>
      )}
    </div>
  );
}
