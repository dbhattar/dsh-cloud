import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppShell, NotEnabled } from '../AppShell.tsx';
import { Button, ErrorNote } from '../controls.tsx';
import { SeverityBar } from '../Severity.tsx';
import { formatDuration, type Status } from '../findings-view.ts';
import { STATUS_LABEL, api, isActive, when, type ScanItem, type ScanView } from '../scans-api.ts';
import styles from './Scans.module.css';

const REFRESH_MS = 5000; // a scan changes state while people watch
const STATUSES: Status[] = ['queued', 'starting', 'running', 'collecting', 'done', 'stopped', 'failed'];

/** Every scan of the account with filters, and a form to start one. A row opens the scan's own results page. */
export function Scans({ email, isAdmin, enabled = true, sandboxUi = false }: { email: string; isAdmin?: boolean | undefined; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [view, setView] = useState<ScanView | null>(null);
  const [domainId, setDomainId] = useState<number | ''>('');
  const [profile, setProfile] = useState('');
  const [minutes, setMinutes] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | 'start' | null>(null);
  const [arm, setArm] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fDomain, setFDomain] = useState('');
  const [fStatus, setFStatus] = useState('');
  const live = useRef(true);
  const wanted = useRef<number | null>(new URLSearchParams(location.search).get('domain') ? Number(new URLSearchParams(location.search).get('domain')) : null);

  const adopt = useCallback((v: ScanView) => {
    setView(v);
    setProfile((p) => p || v.profiles[0]?.id || '');
    setMinutes((m) => m ?? Math.round(v.defaultSeconds / 60));
    setDomainId((d) => {
      if (wanted.current !== null && v.domains.some((x) => x.id === wanted.current)) { const w = wanted.current; wanted.current = null; return w; }
      return d !== '' && v.domains.some((x) => x.id === d) ? d : v.domains[0]?.id ?? '';
    });
  }, []);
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

  const start = async () => {
    if (domainId === '' || !profile || minutes === null || busy !== null) return;
    setBusy('start'); setError(null);
    const r = await api<ScanView>('POST', '/gw/api/scans', '/gw/scans', { domainId, profile, timeoutSeconds: minutes * 60 });
    setBusy(null);
    if (r.ok) { adopt(r.data); const newest = r.data.scans.reduce<ScanItem | null>((a, s) => (a === null || s.id > a.id ? s : a), null); if (newest) location.href = `/gw/scans/${newest.id}`; } else setError(r.error);
  };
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
  const chosen = view?.profiles.find((p) => p.id === profile);
  return (
    <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans">
      <div>
        <h1 className={styles.title}>Scans</h1>
        <p className={styles.lead}>Scan one of your verified domains for security problems. Only systems you own or are authorised in writing to test.</p>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {view === null && !error && <p className={styles.fine} role="status">Loading…</p>}
      {view !== null && view.domains.length === 0 && (
        <section className={styles.empty}>
          <h2 className={styles.emptyTitle}>Nothing to scan yet.</h2>
          <p className={styles.fine}>A scan needs a domain you have proved you control. <a href="/gw/domains">Add and verify one</a> first.</p>
        </section>
      )}
      {view !== null && view.domains.length > 0 && (
        <form className={styles.form} onSubmit={(e) => { e.preventDefault(); void start(); }}>
          <h2 className={styles.formTitle}>New scan</h2>
          <div className={styles.formGrid}>
            <div className={styles.fieldBox}>
              <label className={styles.label} htmlFor="scan-domain">Domain</label>
              <select id="scan-domain" className={styles.select} value={domainId} onChange={(e) => setDomainId(Number(e.target.value))}>
                {view.domains.map((d) => <option key={d.id} value={d.id}>{d.domain}</option>)}
              </select>
            </div>
            <div className={styles.fieldBox}>
              <label className={styles.label} htmlFor="scan-profile">Type</label>
              <select id="scan-profile" className={styles.select} value={profile} onChange={(e) => setProfile(e.target.value)}>
                {view.profiles.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </div>
            <div className={styles.fieldBox}>
              <label className={styles.label} htmlFor="scan-minutes">Time limit (minutes)</label>
              <input id="scan-minutes" className={styles.select} type="number" inputMode="numeric" min={Math.ceil(view.minSeconds / 60)} max={Math.floor(view.maxSeconds / 60)} value={minutes ?? ''} onChange={(e) => setMinutes(e.target.value === '' ? null : Number(e.target.value))} />
            </div>
          </div>
          {chosen && <p className={styles.profileHelp}>{chosen.description}</p>}
          <p className={styles.fine}>You can start {view.perDay} scans a day, one at a time. The domain must serve HTTPS.</p>
          <div><Button disabled={busy !== null || domainId === '' || !profile || minutes === null}>{busy === 'start' ? 'Starting…' : 'Start scan'}</Button></div>
        </form>
      )}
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
