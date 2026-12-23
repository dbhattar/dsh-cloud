import type { ReactNode } from 'react';
import { AccountMenu } from './AccountMenu.tsx';
import { BrandWordmark } from './BrandWordmark.tsx';
import styles from './AppShell.module.css';

export type Section = 'overview' | 'domains' | 'scans';
const LINKS: ReadonlyArray<{ id: Section; href: string; label: string }> = [
  { id: 'overview', href: '/gw/overview', label: 'Overview' },
  { id: 'domains', href: '/gw/domains', label: 'Domains' },
  { id: 'scans', href: '/gw/scans', label: 'Scans' },
];

/**
 * The frame of every page of the scanning product (docs/design-scan-ui.md): the brand, the three places, the account menu. With the sandbox pages
 * switched on (SANDBOX_UI) a link back to them comes first, as before.
 */
export function AppShell({ email, isAdmin = false, sandboxUi = false, current, children }: { email: string; isAdmin?: boolean | undefined; sandboxUi?: boolean | undefined; current: Section; children: ReactNode }) {
  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <BrandWordmark size={16} className={styles.brand} />
        <nav className={styles.nav} aria-label="Main">
          {sandboxUi && <a className={styles.link} href="/gw/sandboxes">Sandboxes</a>}
          {LINKS.map((l) => <a key={l.id} className={styles.link} href={l.href} aria-current={current === l.id ? 'page' : undefined}>{l.label}</a>)}
        </nav>
        <div className={styles.account}><AccountMenu email={email} isAdmin={isAdmin} /></div>
      </header>
      <main className={styles.main}>{children}</main>
    </div>
  );
}

/** What an account sees where scanning is not available to it: a plain notice instead of a redirect. */
export function NotEnabled() {
  return (
    <section className={styles.notice}>
      <h1 className={styles.noticeTitle}>Scanning is not enabled for your account yet.</h1>
      <p className={styles.noticeText}>Ask the person who invited you to turn it on.</p>
    </section>
  );
}
