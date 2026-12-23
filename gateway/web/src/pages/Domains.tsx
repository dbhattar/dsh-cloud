import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BrandWordmark } from '../BrandWordmark.tsx';
import { HeaderNav, NotEnabled } from '../HeaderNav.tsx';
import { Button, ErrorNote, inputClass } from '../controls.tsx';
import styles from './Domains.module.css';

/** One domain as /gw/api/domains lists it (gateway/src/server.js, domainItem). */
interface DomainItem { id: number; domain: string; status: 'pending' | 'verified' | 'failed'; createdAt: number; verifiedAt: number | null; lastCheckedAt: number | null; txtName: string; txtValue: string | null }
interface DomainView { domains: DomainItem[] }

const STATUS_LABEL = { pending: 'Not checked yet', verified: 'Verified', failed: 'Record not found yet' } as const;
const date = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(t));

async function call(method: string, url: string, body?: unknown): Promise<{ ok: boolean; view?: DomainView; error?: string }> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as (DomainView & { error?: string }) | null;
    if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent('/gw/domains')}`; return { ok: false }; }
    if (r.ok && j) return { ok: true, view: j };
    return { ok: false, error: j?.error ?? `The server answered ${r.status}.` };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/** A value to copy into a DNS provider's form, with a button that copies it. */
function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* the value is selectable as text */ }
  };
  return (
    <div className={styles.copyRow}>
      <span className={styles.copyLabel}>{label}</span>
      <code className={styles.code}>{value}</code>
      <button type="button" className={styles.copyButton} aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** The domains the account has declared: the DNS record to publish for each, a way to check it, and which are verified. */
export function Domains({ email, enabled = true, sandboxUi = true }: { email: string; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [view, setView] = useState<DomainView | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<number | 'add' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    const r = await call('GET', '/gw/api/domains');
    if (!live.current) return;
    if (r.ok && r.view) setView(r.view);
    else if (r.error) setError(r.error);
  }, []);
  useEffect(() => { live.current = true; if (enabled) void load(); return () => { live.current = false; }; }, [load, enabled]);

  const run = async (key: number | 'add', fn: () => ReturnType<typeof call>, after?: () => void) => {
    setBusy(key);
    setError(null);
    const r = await fn();
    setBusy(null);
    if (!r.ok || !r.view) { if (r.error) setError(r.error); return; }
    setView(r.view);
    after?.();
  };

  const domains = view?.domains ?? null;
  if (!enabled) {
    return (
      <div className={styles.page}>
        <header className={styles.bar}>
          <BrandWordmark size={16} className={styles.brand} />
          <HeaderNav sandboxUi={sandboxUi} current="domains" className={styles.back} />
          <span className={styles.email}>{email}</span>
          <form method="post" action="/gw/logout"><Button variant="outline" className={styles.signout}>Sign out</Button></form>
        </header>
        <main className={styles.main}><NotEnabled className={styles.empty} titleClass={styles.emptyTitle} fineClass={styles.fine} /></main>
      </div>
    );
  }
  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <BrandWordmark size={16} className={styles.brand} />
        <HeaderNav sandboxUi={sandboxUi} current="domains" className={styles.back} />
        <span className={styles.email}>{email}</span>
        <form method="post" action="/gw/logout"><Button variant="outline" className={styles.signout}>Sign out</Button></form>
      </header>
      <main className={styles.main}>
        <div>
          <h1 className={styles.title}>Your domains</h1>
          <p className={styles.lead}>{sandboxUi ? 'Prove you control a domain, and it becomes one your ARTEX sandbox is allowed to test.' : 'Prove you control a domain, and you can scan it.'} Only add systems you own or are authorised in writing to test.</p>
        </div>
        <form className={styles.add} onSubmit={(e) => { e.preventDefault(); if (text.trim() && busy === null) void run('add', () => call('POST', '/gw/api/domains', { domain: text }), () => setText('')); }}>
          <input className={clsx(inputClass, styles.addInput)} aria-label="Domain" value={text} onChange={(e) => setText(e.target.value)} placeholder="app.example.org" maxLength={253} autoComplete="off" autoCapitalize="off" spellCheck={false} />
          <Button className={styles.addButton} disabled={busy !== null || !text.trim()}>{busy === 'add' ? 'Adding…' : 'Add domain'}</Button>
        </form>
        {error && <ErrorNote>{error}</ErrorNote>}
        {domains === null && !error && <p className={styles.fine} role="status">Loading…</p>}
        {domains !== null && domains.length === 0 && (
          <section className={styles.empty}>
            <h2 className={styles.emptyTitle}>No domains yet.</h2>
            <ol className={styles.steps}>
              <li><strong>Add</strong> the domain you want to test, such as <code>app.example.org</code>.</li>
              <li><strong>Publish</strong> the DNS TXT record we show you, at your DNS provider.</li>
              <li><strong>Check</strong> it. Once it is found, the domain is verified.</li>
            </ol>
          </section>
        )}
        {domains !== null && domains.length > 0 && (
          <ul className={styles.grid}>
            {domains.map((d) => (
              <li key={d.id} className={clsx(styles.item, d.status === 'verified' && styles.verified)}>
                <div className={styles.body}>
                  <div className={styles.head}>
                    <span className={clsx(styles.avatar, d.status === 'verified' && styles.avatarOk)} aria-hidden="true">{d.status === 'verified' ? '✓' : '@'}</span>
                    <strong className={styles.name}>{d.domain}</strong>
                  </div>
                  <span className={styles.state}>
                    <span className={clsx(styles.dot, styles[`s_${d.status}`])} aria-hidden="true" />
                    <span className={clsx(styles.stateLabel, d.status === 'verified' && styles.stateOk)}>{STATUS_LABEL[d.status]}</span>
                  </span>
                  {d.txtValue !== null ? (
                    <div className={styles.record}>
                      <p className={styles.fine}>Add this TXT record at your DNS provider, then check. It can take a few minutes to show up.</p>
                      <Copyable label="Name" value={d.txtName} />
                      <Copyable label="Value" value={d.txtValue} />
                    </div>
                  ) : (
                    <p className={styles.fine}>Verified{d.verifiedAt ? ` on ${date(d.verifiedAt)}` : ''}. You can remove the TXT record from your DNS now, though keeping it does no harm.</p>
                  )}
                </div>
                <div className={styles.actions}>
                  {d.status !== 'verified' && <Button type="button" className={styles.check} disabled={busy !== null} onClick={() => void run(d.id, () => call('POST', `/gw/api/domains/${d.id}/verify`))}>{busy === d.id ? 'Checking…' : 'Check now'}</Button>}
                  <button type="button" className={clsx(styles.small, styles.danger)} aria-label={`Remove ${d.domain}`} disabled={busy !== null} onClick={() => void run(d.id, () => call('DELETE', `/gw/api/domains/${d.id}`))}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
