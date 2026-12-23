import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BrandWordmark } from '../BrandWordmark.tsx';
import { HeaderNav, NotEnabled } from '../HeaderNav.tsx';
import { Button, ErrorNote } from '../controls.tsx';
import styles from './Scans.module.css';

/** One scan as /gw/api/scans lists it (gateway/src/server.js, scanItem). */
interface ScanItem { id: number; domain: string; profile: string; profileLabel: string; status: Status; reason: string | null; timeoutSeconds: number; counts: Record<'critical' | 'high' | 'medium' | 'low', number> | null; createdAt: number; startedAt: number | null; finishedAt: number | null }
/** One finding as /gw/api/scans/ID/findings returns it: plain text only (gateway/src/scan-findings.js). It is shown as text, never as markup or a link. */
interface Finding { severity: string; name: string; vulnclass: string; summary: string; evidence: string; status: string; verification: string; assets: string[] }
type Status = 'queued' | 'starting' | 'running' | 'collecting' | 'done' | 'stopped' | 'failed';
interface ScanView {
  profiles: { id: string; label: string; description: string }[];
  minSeconds: number; maxSeconds: number; defaultSeconds: number; perDay: number;
  domains: { id: number; domain: string }[];
  scans: ScanItem[];
}

const REFRESH_MS = 5000; // a scan changes state while people watch
const ACTIVE: Status[] = ['queued', 'starting', 'running', 'collecting'];
const STATUS_LABEL: Record<Status, string> = { queued: 'Waiting for a place', starting: 'Starting', running: 'Running', collecting: 'Collecting results', done: 'Finished', stopped: 'Stopped', failed: 'Failed' };
const REASON_LABEL: Record<string, string> = { cancelled: 'You cancelled it.', time_limit: 'It reached its time limit.', start_failed: 'It could not be started. Try again later.', backend_failed: 'The scanner stopped unexpectedly.', collect_failed: 'The results could not be read.', lost: 'The scan was interrupted.' };
const when = (t: number) => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(t));
const COUNT_ORDER = ['critical', 'high', 'medium', 'low'] as const;

async function call(method: string, url: string, body?: unknown): Promise<{ ok: boolean; view?: ScanView; error?: string }> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as (ScanView & { error?: string }) | null;
    if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent('/gw/scans')}`; return { ok: false }; }
    if (r.ok && j) return { ok: true, view: j };
    return { ok: false, error: j?.error ?? `The server answered ${r.status}.` };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/** Managed scans of the account's verified domains: start one, watch it, read what it found. Only systems the person has proved they control. */
export function Scans({ email, enabled = true, sandboxUi = true }: { email: string; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [view, setView] = useState<ScanView | null>(null);
  const [domainId, setDomainId] = useState<number | ''>('');
  const [profile, setProfile] = useState('');
  const [minutes, setMinutes] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | 'start' | null>(null);
  const [arm, setArm] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [findings, setFindings] = useState<Record<number, Finding[] | 'error'>>({});
  const live = useRef(true);

  const adopt = useCallback((v: ScanView) => {
    setView(v);
    setProfile((p) => p || v.profiles[0]?.id || '');
    setMinutes((m) => m ?? Math.round(v.defaultSeconds / 60));
    setDomainId((d) => (d !== '' && v.domains.some((x) => x.id === d) ? d : v.domains[0]?.id ?? ''));
  }, []);
  const load = useCallback(async () => {
    const r = await call('GET', '/gw/api/scans');
    if (!live.current) return;
    if (r.ok && r.view) { adopt(r.view); setError(null); } else if (r.error) setError(r.error);
  }, [adopt]);
  const anyActive = view?.scans.some((s) => ACTIVE.includes(s.status)) ?? false;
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
    const r = await call('POST', '/gw/api/scans', { domainId, profile, timeoutSeconds: minutes * 60 });
    setBusy(null);
    if (r.ok && r.view) adopt(r.view); else if (r.error) setError(r.error);
  };
  const cancel = async (s: ScanItem) => {
    if (arm !== s.id) { setArm(s.id); return; }
    setArm(null); setBusy(s.id); setError(null);
    const r = await call('POST', `/gw/api/scans/${s.id}/cancel`);
    setBusy(null);
    if (r.ok && r.view) adopt(r.view); else if (r.error) setError(r.error);
  };

  const toggle = async (s: ScanItem) => {
    if (open === s.id) { setOpen(null); return; }
    setOpen(s.id);
    if (findings[s.id] && findings[s.id] !== 'error') return;
    try {
      const r = await fetch(`/gw/api/scans/${s.id}/findings`);
      const j = (await r.json().catch(() => null)) as { findings?: Finding[] } | null;
      setFindings((f) => ({ ...f, [s.id]: r.ok && Array.isArray(j?.findings) ? j.findings : 'error' }));
    } catch {
      setFindings((f) => ({ ...f, [s.id]: 'error' }));
    }
  };
  const again = async (s: ScanItem) => {
    const d = view?.domains.find((x) => x.domain === s.domain);
    if (!d || busy !== null) return;
    setBusy('start'); setError(null);
    const r = await call('POST', '/gw/api/scans', { domainId: d.id, profile: s.profile, timeoutSeconds: s.timeoutSeconds });
    setBusy(null);
    if (r.ok && r.view) adopt(r.view); else if (r.error) setError(r.error);
  };

  const chosen = view?.profiles.find((p) => p.id === profile);
  if (!enabled) {
    return (
      <div className={styles.page}>
        <header className={styles.bar}>
          <BrandWordmark size={16} className={styles.brand} />
          <HeaderNav sandboxUi={sandboxUi} current="scans" className={styles.back} />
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
        <HeaderNav sandboxUi={sandboxUi} current="scans" className={styles.back} />
        <span className={styles.email}>{email}</span>
        <form method="post" action="/gw/logout"><Button variant="outline" className={styles.signout}>Sign out</Button></form>
      </header>
      <main className={styles.main}>
        <div>
          <h1 className={styles.title}>Your scans</h1>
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
            <label className={styles.label} htmlFor="scan-domain">Domain</label>
            <select id="scan-domain" className={styles.select} value={domainId} onChange={(e) => setDomainId(Number(e.target.value))}>
              {view.domains.map((d) => <option key={d.id} value={d.id}>{d.domain}</option>)}
            </select>
            <label className={styles.label} htmlFor="scan-profile">Type</label>
            <select id="scan-profile" className={styles.select} value={profile} onChange={(e) => setProfile(e.target.value)}>
              {view.profiles.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            {chosen && <p className={styles.profileHelp}>{chosen.description}</p>}
            <label className={styles.label} htmlFor="scan-minutes">Time limit (minutes)</label>
            <input id="scan-minutes" className={styles.select} type="number" inputMode="numeric" min={Math.ceil(view.minSeconds / 60)} max={Math.floor(view.maxSeconds / 60)} value={minutes ?? ''} onChange={(e) => setMinutes(e.target.value === '' ? null : Number(e.target.value))} />
            <p className={styles.fine}>You can start {view.perDay} scans a day, one at a time.</p>
            <div><Button disabled={busy !== null || domainId === '' || !profile || minutes === null}>{busy === 'start' ? 'Starting…' : 'Start scan'}</Button></div>
          </form>
        )}
        {view !== null && view.scans.length > 0 && (
          <ul className={styles.grid}>
            {view.scans.map((s) => (
              <li key={s.id} className={styles.item}>
                <div className={styles.body}>
                  <div className={styles.head}>
                    <span className={styles.avatar} aria-hidden="true">{s.status === 'done' ? '✓' : '⌖'}</span>
                    <strong className={styles.name}>{s.domain}</strong>
                  </div>
                  <span className={styles.fine}>{s.profileLabel} · started {when(s.createdAt)}</span>
                  <span className={styles.state}>
                    <span className={clsx(styles.dot, styles[`s_${s.status}`])} aria-hidden="true" />
                    <span className={styles.stateLabel}>{STATUS_LABEL[s.status]}</span>
                  </span>
                  {s.reason && <p className={styles.fine}>{REASON_LABEL[s.reason] ?? 'It ended early.'}</p>}
                  {s.counts && (
                    <ul className={styles.counts} aria-label="Findings by severity">
                      {COUNT_ORDER.map((k) => <li key={k} className={styles.count}>{s.counts?.[k] ?? 0} {k}</li>)}
                    </ul>
                  )}
                </div>
                {!ACTIVE.includes(s.status) && (
                  <div className={styles.actions}>
                    <button type="button" className={styles.small} style={{ marginLeft: 0 }} aria-expanded={open === s.id} aria-label={`${open === s.id ? 'Hide' : 'Show'} the findings of the scan of ${s.domain}`} onClick={() => void toggle(s)}>{open === s.id ? 'Hide findings' : 'Show findings'}</button>
                    {view.domains.some((d) => d.domain === s.domain) && <button type="button" className={styles.small} aria-label={`Scan ${s.domain} again`} disabled={busy !== null} onClick={() => void again(s)}>Scan again</button>}
                  </div>
                )}
                {open === s.id && (
                  <div className={styles.results}>
                    <p className={styles.notice}>This text comes from an automated scan. The scanned site and an AI model wrote it and it is not verified. Values that look like passwords or keys are masked, but check before you share a report.</p>
                    {findings[s.id] === undefined && <p className={styles.fine} role="status">Loading…</p>}
                    {findings[s.id] === 'error' && <ErrorNote>The findings could not be loaded.</ErrorNote>}
                    {Array.isArray(findings[s.id]) && (findings[s.id] as Finding[]).length === 0 && <p className={styles.fine}>No findings were recorded.</p>}
                    {Array.isArray(findings[s.id]) && (findings[s.id] as Finding[]).length > 0 && (
                      <>
                        <ul className={styles.findings}>
                          {(findings[s.id] as Finding[]).map((f, i) => (
                            <li key={i} className={styles.finding}>
                              <div className={styles.findingHead}>
                                <span className={clsx(styles.sev, styles[`sev_${f.severity}`])}>{f.severity}</span>
                                <strong className={styles.findingName}>{f.name}</strong>
                              </div>
                              <span className={styles.fine}>{[f.vulnclass, f.verification !== 'unknown' ? f.verification.replace(/_/g, ' ') : ''].filter(Boolean).join(' · ')}</span>
                              {f.assets.length > 0 && <span className={styles.fine}>{f.assets.join(', ')}</span>}
                              {f.summary && <p className={styles.text}>{f.summary}</p>}
                              {f.evidence && <pre className={styles.evidence}>{f.evidence}</pre>}
                            </li>
                          ))}
                        </ul>
                        <div className={styles.links}>
                          <a href={`/gw/api/scans/${s.id}/export?format=md`} download>Download report (Markdown)</a>
                          <a href={`/gw/api/scans/${s.id}/export?format=json`} download>Download (JSON)</a>
                        </div>
                      </>
                    )}
                  </div>
                )}
                {ACTIVE.includes(s.status) && (
                  <div className={styles.actions}>
                    <button type="button" className={clsx(styles.small, arm === s.id && styles.armed)} aria-label={`Cancel the scan of ${s.domain}`} disabled={busy !== null} onClick={() => void cancel(s)} onBlur={() => setArm(null)}>{busy === s.id ? 'Cancelling…' : arm === s.id ? 'Confirm cancel' : 'Cancel'}</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
