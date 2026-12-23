/**
 * The links in a page's top bar. While the sandbox pages exist (SANDBOX_UI on) the one link goes back to the dashboard, as before; with them hidden the
 * product is scanning, so the bar links the two scan pages. P1 (docs/design-scan-ui.md) replaces this with the shared app shell.
 */
export function HeaderNav({ sandboxUi, current, className }: { sandboxUi: boolean; current: 'domains' | 'scans'; className: string | undefined }) {
  if (sandboxUi) return <a className={className} href="/gw/sandboxes">← Sandboxes</a>;
  return (
    <nav aria-label="Main" style={{ display: 'flex', gap: 4 }}>
      <a className={className} href="/gw/domains" aria-current={current === 'domains' ? 'page' : undefined}>Domains</a>
      <a className={className} href="/gw/scans" aria-current={current === 'scans' ? 'page' : undefined}>Scans</a>
    </nav>
  );
}

/** What an account sees where scanning is not available to it: a plain notice, not a redirect to a page that no longer exists. */
export function NotEnabled({ className, titleClass, fineClass }: { className: string | undefined; titleClass: string | undefined; fineClass: string | undefined }) {
  return (
    <section className={className}>
      <h2 className={titleClass}>Scanning is not enabled for your account yet.</h2>
      <p className={fineClass}>Ask the person who invited you to turn it on.</p>
    </section>
  );
}
