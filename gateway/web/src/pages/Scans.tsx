import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppShell, NotEnabled } from '../AppShell.tsx';
import { ErrorNote } from '../controls.tsx';
import { SeverityBar } from '../Severity.tsx';
import { formatDuration, type Status } from '../findings-view.ts';
import { STATUS_LABEL, api, isActive, when, type ScanItem, type ScanView } from '../scans-api.ts';
import styles from './Scans.module.css';

const REFRESH_MS = 5000; // a scan changes state while people watch
const STATUSES: Status[] = ['queued', 'starting', 'running', 'collecting', 'done', 'stopped', 'failed'];

/** Every scan of the account with filters, and a form to start one. A row opens the scan's own results page. */
export function Scans({ email, isAdmin, enabled = true, sandboxUi = false }: { email: string; isAdmin?: boolean | undefined; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [view, setView] = useState<ScanView | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [arm, setArm] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fDomain, setFDomain] = useState('');
  const [fStatus, setFStatus] = useState('');
  const live = useRef(true);

  const adopt = useCallback((v: ScanView) => setView(v), []);
  const load = useCallback(async () => {
    const r = await api<ScanView>('GET', '/gw/api/scans', '/gw/scans');
    if (!live.current) return;
    if (r.ok) { adopt(r.data); setError(null); } else setError(r.error);
  }, [adopt]);
  const anyActive = view?.scans.some((s) => isActive(s.status)) ?? false;
  useEffect(() => { live.current = true; if (enabled) void load(); return () => { live.current = false; }; }, [load, enabled]);
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [anyActive, load]);
  useEffect(() => { if (arm === null) return; const t = setTimeout(() => setArm(null), 5000); return () => clearTimeout(t); }, [arm]);

  const cancel = async (s: ScanItem) => {
    if (arm !== s.id) { setArm(s.id); return; }
    setArm(null); setBusy(s.id); setError(null);
    const r = await api<ScanView>('POST', `/gw/api/scans/${s.id}/cancel`, '/gw/scans');
    setBusy(null);
    if (r.ok) adopt(r.data); else setError(r.error);
  };

  const shown = useMemo(() => (view?.scans ?? []).filter((s) => (fDomain === '' || s.domain === fDomain) && (fStatus === '' || s.status === fStatus)), [view, fDomain, fStatus]);
  const scanned = useMemo(() => [...new Set((view?.scans ?? []).map((s) => s.domain))].sort(), [view]);

  if (!enabled) return <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans"><NotEnabled /></AppShell>;
  return (
    <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans">
      <div>
        <h1 className={styles.title}>Scans</h1>
        <p className={styles.lead}>Every scan of your domains, and what each found.</p>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {view === null && !error && <p className={styles.fine} role="status">Loading…</p>}
      {view !== null && view.domains.length === 0 && (
        <section className={styles.empty}>
          <h2 className={styles.emptyTitle}>Nothing to scan yet.</h2>
          <p className={styles.fine}>A scan needs a domain you have proved you control. <a href="/gw/domains">Add and verify one</a> first.</p>
        </section>
      )}
      {view !== null && view.domains.length > 0 && <div><a className={styles.newScan} href="/gw/scans/new">New scan</a></div>}
      {view !== null && view.scans.length > 0 && (
        <section aria-labelledby="all-scans">
          <div className={styles.listHead}>
            <h2 id="all-scans" className={styles.h2}>All scans</h2>
            <div className={styles.filters}>
              <label className={styles.filter}>Domain
                <select className={styles.selectSmall} value={fDomain} onChange={(e) => setFDomain(e.target.value)}>
                  <option value="">All</option>
                  {scanned.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </label>
              <label className={styles.filter}>Status
                <select className={styles.selectSmall} value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
                  <option value="">All</option>
                  {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                </select>
              </label>
            </div>
          </div>
          {shown.length === 0 ? <p className={styles.fine}>No scan matches these filters.</p> : (
            <table className={styles.table}>
              <thead><tr><th scope="col">Domain</th><th scope="col">Status</th><th scope="col">Started</th><th scope="col">Took</th><th scope="col">Findings</th><th scope="col"><span className={styles.sr}>Actions</span></th></tr></thead>
              <tbody>
                {shown.map((s) => (
                  <tr key={s.id}>
                    <td data-label="Domain"><a className={styles.domainLink} href={`/gw/scans/${s.id}`}>{s.domain}</a><span className={styles.fine}>{s.profileLabel}</span></td>
                    <td data-label="Status"><span className={styles.state}><span className={clsx(styles.dot, styles[`s_${s.status}`])} aria-hidden="true" /><span className={clsx(styles.stateLabel, isActive(s.status) && styles.stateActive)}>{STATUS_LABEL[s.status]}</span></span></td>
                    <td data-label="Started">{when(s.createdAt)}</td>
                    <td data-label="Took">{s.startedAt && s.finishedAt ? formatDuration((s.finishedAt - s.startedAt) / 1000) : '—'}</td>
                    <td data-label="Findings">{s.counts ? <SeverityBar counts={s.counts} compact /> : <span className={styles.fine}>—</span>}</td>
                    <td className={styles.actions}>
                      <a className={styles.small} href={`/gw/scans/${s.id}`} aria-label={`${isActive(s.status) ? 'Watch' : 'View results of'} the scan of ${s.domain} started ${when(s.createdAt)}`}>{isActive(s.status) ? 'Watch' : 'View results'}</a>
                      {isActive(s.status) && <button type="button" className={clsx(styles.small, arm === s.id && styles.armed)} aria-label={`Cancel the scan of ${s.domain}`} disabled={busy !== null} onClick={() => void cancel(s)} onBlur={() => setArm(null)}>{busy === s.id ? 'Cancelling…' : arm === s.id ? 'Confirm cancel' : 'Cancel'}</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </AppShell>
  );
}
