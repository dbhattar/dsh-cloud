import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppShell, NotEnabled } from '../AppShell.tsx';
import { ErrorNote } from '../controls.tsx';
import { SeverityBar } from '../Severity.tsx';
import { ACTIVE, STATUS_LABEL, api, day, isActive, when, type DomainItem, type ScanItem, type ScanView } from '../scans-api.ts';
import { trendOf, trendWords, type TrendPoint } from '../findings-view.ts';
import styles from './Overview.module.css';

const DOMAIN_STATUS = { pending: 'Not checked yet', verified: 'Verified', failed: 'Record not found yet' } as const;
const REFRESH_MS = 5000;

/** The three steps to a first result, with the first one not yet done marked. */
function FirstSteps({ hasDomain, hasVerified }: { hasDomain: boolean; hasVerified: boolean }) {
  const steps = [
    { done: hasDomain, title: 'Add a domain', text: 'Name a site you own or are authorised in writing to test.', href: '/gw/domains', cta: 'Add a domain' },
    { done: hasVerified, title: 'Verify it', text: 'Publish one DNS record to prove you control it. Nothing is scanned before that.', href: '/gw/domains', cta: 'Verify a domain' },
    { done: false, title: 'Run a scan', text: 'Choose a depth and what to look at. Results appear here as they are found.', href: '/gw/scans/new', cta: 'Start a scan' },
  ];
  const next = steps.findIndex((s) => !s.done);
  return (
    <section className={styles.empty} aria-labelledby="first-steps">
      <h2 id="first-steps" className={styles.emptyTitle}>Get your first result in three steps</h2>
      <ol className={styles.steps}>
        {steps.map((s, i) => (
          <li key={s.title} className={clsx(styles.step, s.done && styles.stepDone, i === next && styles.stepNext)} aria-current={i === next ? 'step' : undefined}>
            <span className={styles.stepNo} aria-hidden="true">{s.done ? '✓' : i + 1}</span>
            <span className={styles.stepBody}><strong>{s.title}.</strong> {s.text}{i === next && <> <a className={styles.stepLink} href={s.href}>{s.cta} →</a></>}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Bars for the serious findings of the last few scans, with the same numbers and a sentence for anyone who cannot see them. */
function Trend({ points, words }: { points: TrendPoint[]; words: string }) {
  const max = Math.max(1, ...points.map((p) => p.serious));
  return (
    <div className={styles.trend}>
      <div className={styles.trendBars} aria-hidden="true">
        {points.map((p) => (
          <span key={p.id} className={styles.trendCol} title={`${day(p.at)}: ${p.serious}`}>
            <span className={styles.trendNo}>{p.serious}</span>
            <span className={styles.trendBar} style={{ height: `${Math.max(3, Math.round((p.serious / max) * 28))}px` }} />
          </span>
        ))}
      </div>
      <p className={styles.fine}>{words}</p>
    </div>
  );
}

function DomainCard({ d, last, trend }: { d: DomainItem; last: ScanItem | undefined; trend: TrendPoint[] }) {
  const verified = d.status === 'verified';
  const words = trendWords(trend);
  return (
    <li className={clsx(styles.card, verified && styles.verified)}>
      <div className={styles.cardHead}>
        <strong className={styles.domain}>{d.domain}</strong>
        <span className={clsx(styles.badge, verified && styles.badgeOk)}>{DOMAIN_STATUS[d.status]}</span>
      </div>
      {last ? (
        <div className={styles.latest}>
          <span className={styles.fine}>{isActive(last.status) ? STATUS_LABEL[last.status] : `Last scan ${last.finishedAt ? day(last.finishedAt) : when(last.createdAt)}`}</span>
          {last.counts ? <SeverityBar counts={last.counts} compact /> : <span className={styles.fine}>{isActive(last.status) ? 'Results appear when it finishes.' : 'No results were recorded.'}</span>}
        </div>
      ) : (
        <p className={styles.fine}>{verified ? 'Not scanned yet.' : 'Verify this domain to scan it.'}</p>
      )}
      {words && <Trend points={trend} words={words} />}
      <div className={styles.cardActions}>
        {verified && <a className={styles.primary} href={`/gw/scans/new?domain=${d.id}`}>{last && isActive(last.status) ? 'Scan again' : 'Scan'}</a>}
        {!verified && <a className={styles.secondary} href="/gw/domains">Finish verification</a>}
        {last && <a className={styles.secondary} href={`/gw/scans/${last.id}`}>View results</a>}
      </div>
    </li>
  );
}

/** Home of the scanning product: every domain with its latest result, the recent scans, and the first steps when there is nothing yet. */
export function Overview({ email, isAdmin, enabled = true, sandboxUi = false }: { email: string; isAdmin?: boolean | undefined; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [domains, setDomains] = useState<DomainItem[] | null>(null);
  const [scans, setScans] = useState<ScanItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    const [d, s] = await Promise.all([api<{ domains: DomainItem[] }>('GET', '/gw/api/domains', '/gw/overview'), api<ScanView>('GET', '/gw/api/scans', '/gw/overview')]);
    if (!live.current) return;
    if (d.ok && s.ok) { setDomains(d.data.domains); setScans(s.data.scans); setError(null); } else setError(!d.ok ? d.error : !s.ok ? s.error : null);
  }, []);
  useEffect(() => { live.current = true; if (enabled) void load(); return () => { live.current = false; }; }, [load, enabled]);
  const anyActive = scans?.some((s) => isActive(s.status)) ?? false;
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [anyActive, load]);

  if (!enabled) return <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="overview"><NotEnabled /></AppShell>;
  const lastOf = (domain: string) => scans?.find((s) => s.domain === domain); // newest first
  const loaded = domains !== null && scans !== null;
  return (
    <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="overview">
      <div>
        <h1 className={styles.title}>Overview</h1>
        <p className={styles.lead}>Your domains and what the latest scan of each found.</p>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!loaded && !error && <p className={styles.fine} role="status">Loading…</p>}
      {loaded && (domains.length === 0 || !domains.some((d) => d.status === 'verified') || scans.length === 0) && <FirstSteps hasDomain={domains.length > 0} hasVerified={domains.some((d) => d.status === 'verified')} />}
      {loaded && domains.length > 0 && (
        <section aria-labelledby="domains-h">
          <div className={styles.sectionHead}>
            <h2 id="domains-h" className={styles.h2}>Domains</h2>
            <a className={styles.more} href="/gw/domains">Manage domains</a>
          </div>
          <ul className={styles.cards}>{domains.map((d) => <DomainCard key={d.id} d={d} last={lastOf(d.domain)} trend={trendOf(scans, d.domain)} />)}</ul>
        </section>
      )}
      {loaded && scans.length > 0 && (
        <section aria-labelledby="recent-h">
          <div className={styles.sectionHead}>
            <h2 id="recent-h" className={styles.h2}>Recent scans</h2>
            <a className={styles.more} href="/gw/scans">All scans</a>
          </div>
          <ul className={styles.recent}>
            {scans.slice(0, 5).map((s) => (
              <li key={s.id} className={styles.row}>
                <a className={styles.rowLink} href={`/gw/scans/${s.id}`} aria-label={`Results of the scan of ${s.domain} started ${when(s.createdAt)}`}>
                  <span className={styles.rowMain}><strong>{s.domain}</strong><span className={styles.fine}>{s.profileLabel} · {when(s.createdAt)}</span></span>
                  <span className={clsx(styles.state, ACTIVE.includes(s.status) && styles.stateActive)}>{STATUS_LABEL[s.status]}</span>
                  <span className={styles.rowBar}>{s.counts ? <SeverityBar counts={s.counts} compact /> : null}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </AppShell>
  );
}
