import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppShell, NotEnabled } from '../AppShell.tsx';
import { Button, ErrorNote } from '../controls.tsx';
import { SEVERITY_LABEL, SeverityBar, SeverityChip } from '../Severity.tsx';
import { NO_FILTERS, SEVERITIES, applyFilters, classLabel, classOf, countByClass, countBySeverity, formatDuration, progressOf, reportBlocks, stepsOf, type Filters, type Finding, type Severity } from '../findings-view.ts';
import { REASON_LABEL, STATUS_LABEL, api, day, isActive, repeatBody, when, type Compare, type FindingsView, type ScanItem, type ScanReport, type ScanView } from '../scans-api.ts';
import styles from './ScanDetail.module.css';

const REFRESH_MS = 5000;

function Timeline({ scan }: { scan: ScanItem }) {
  const steps = stepsOf(scan.status, scan.startedAt !== null);
  return (
    <ol className={styles.timeline} aria-label="Progress of the scan">
      {steps.map((s) => (
        <li key={s.key} className={clsx(styles.step, styles[`t_${s.state}`])} aria-current={s.state === 'current' ? 'step' : undefined}>
          <span className={styles.stepMark} aria-hidden="true">{s.state === 'done' ? '✓' : s.state === 'ended' ? '■' : ''}</span>
          <span className={styles.stepLabel}>{s.label}<span className={styles.sr}>{s.state === 'current' ? ' (now)' : s.state === 'done' ? ' (done)' : ''}</span></span>
        </li>
      ))}
    </ol>
  );
}

/** Time used against the time limit while the scan runs. */
function TimeBar({ scan, now }: { scan: ScanItem; now: number }) {
  const p = progressOf(scan.startedAt, scan.timeoutSeconds, now);
  const pct = Math.round(p.fraction * 100);
  return (
    <div className={styles.timeBox}>
      <div className={styles.timeText}><span>{scan.startedAt === null ? 'Waiting to start' : `${formatDuration(p.elapsed)} of ${formatDuration(scan.timeoutSeconds)}`}</span><span>{scan.startedAt === null ? '' : `${pct}%`}</span></div>
      <div className={styles.track} role="progressbar" aria-label="Time used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><span className={styles.fill} style={{ width: `${pct}%` }} /></div>
      {scan.budgetUsed !== null && (
        <>
          <div className={styles.timeText}><span>Work used</span><span>{Math.round(scan.budgetUsed * 100)}%</span></div>
          <div className={styles.track} role="progressbar" aria-label="Work used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(scan.budgetUsed * 100)}><span className={styles.fill} style={{ width: `${Math.round(scan.budgetUsed * 100)}%` }} /></div>
        </>
      )}
      <p className={styles.fine}>The scan ends by itself at the time limit or when it has used its allowed work, whichever comes first. Results are read when it ends.</p>
    </div>
  );
}

/** How many findings there are in each class. The bars and the numbers are the same data, so the numbers are the table equivalent. */
function ByClass({ items, active, onPick }: { items: { vulnclass: string; count: number }[]; active: string | null; onPick: (c: string | null) => void }) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return (
    <ul className={styles.classes} aria-label="Findings by class">
      {items.map((i) => (
        <li key={i.vulnclass}>
          <button type="button" className={clsx(styles.classRow, active === i.vulnclass && styles.classOn)} aria-pressed={active === i.vulnclass} onClick={() => onPick(active === i.vulnclass ? null : i.vulnclass)}>
            <span className={styles.className}>{classLabel(i.vulnclass)}</span>
            <span className={styles.classTrack} aria-hidden="true"><span className={styles.classFill} style={{ width: `${(i.count / max) * 100}%` }} /></span>
            <strong className={styles.classCount}>{i.count}</strong>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Detail({ f, onClose }: { f: Finding; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(f.evidence); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* selectable */ } };
  return (
    <aside className={styles.panel} aria-label="Finding details">
      <div className={styles.panelHead}>
        <SeverityChip severity={f.severity} />
        <button type="button" className={styles.close} onClick={onClose} aria-label="Close the details">Close</button>
      </div>
      <h3 className={styles.panelTitle}>{f.name}</h3>
      <p className={styles.fine}>{[classLabel(classOf(f)), f.status, f.verification !== 'unknown' ? f.verification.replace(/_/g, ' ') : ''].filter(Boolean).join(' · ')}</p>
      {f.summary && <><h4 className={styles.h4}>What was found</h4><p className={styles.text}>{f.summary}</p></>}
      {f.assets.length > 0 && <><h4 className={styles.h4}>Where</h4><ul className={styles.assets}>{f.assets.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
      {f.evidence && (
        <>
          <div className={styles.evHead}><h4 className={styles.h4}>Evidence</h4><button type="button" className={styles.small} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button></div>
          <pre className={styles.evidence}>{f.evidence}</pre>
        </>
      )}
      <p className={styles.notice}>This text comes from an automated scan. The scanned site and an AI model wrote it and it is not verified. Values that look like passwords or keys are masked, but check before you share a report.</p>
    </aside>
  );
}

/** What was asked for, so a result can be read against it. Paths are shown as text. */
function Settings({ scan, areas }: { scan: ScanItem; areas: { id: string; label: string }[] }) {
  const o = scan.options;
  if (!o) return null;
  const names = (o.focus ?? []).map((f) => areas.find((a) => a.id === f)?.label ?? f);
  return (
    <details className={styles.settings}>
      <summary>Scan settings</summary>
      <dl className={styles.dl}>
        <dt>Depth</dt><dd>{scan.profileLabel}, {formatDuration(scan.timeoutSeconds)} limit</dd>
        <dt>Looked at</dt><dd>{names.length ? names.join(', ') : 'All areas'}</dd>
        {o.startPaths && <><dt>Started from</dt><dd>{o.startPaths.join(', ')}</dd></>}
        {o.skipPaths && <><dt>Asked to avoid</dt><dd>{o.skipPaths.join(', ')}</dd></>}
      </dl>
    </details>
  );
}

/** What changed since the previous scan of this domain, in words that do not overclaim: a finding not seen again is not necessarily fixed. */
function Changes({ c, onOnlyNew, onlyNew }: { c: Compare; onOnlyNew: (on: boolean) => void; onlyNew: boolean }) {
  return (
    <section className={styles.card} aria-labelledby="changes-h">
      <h2 id="changes-h" className={styles.h2}>Since the previous scan</h2>
      <p className={styles.fine}>Compared with <a href={`/gw/scans/${c.previousId}`}>the scan of {c.previousAt ? day(c.previousAt) : 'earlier'}</a>.</p>
      <p className={styles.big}>{c.counts.new} new · {c.counts.still} still present · {c.counts.gone} not seen this time</p>
      <label className={styles.fine}><input type="checkbox" checked={onlyNew} onChange={(e) => onOnlyNew(e.target.checked)} /> Show only new findings</label>
      <p className={styles.fine}>Scans are not repeatable to the letter: a model words and finds things a little differently each time. “Not seen this time” does not mean fixed{c.partial ? ', and this scan stopped early, so it may simply not have reached those places' : ''}. Matching is by class, title and place.</p>
      {c.counts.gone > 0 && (
        <details>
          <summary>Not seen this time ({c.counts.gone})</summary>
          <ul className={styles.goneList}>
            {c.gone.map((g, i) => <li key={i}><SeverityChip severity={g.severity} /> {g.name} <span className={styles.muted}>{classLabel(g.vulnclass || 'unclassified')}</span></li>)}
          </ul>
          {c.counts.gone > c.gone.length && <p className={styles.fine}>And {c.counts.gone - c.gone.length} more.</p>}
        </details>
      )}
    </section>
  );
}

/** What the scanner did and wrote down, for any finished scan (a scan that found nothing still says what it looked at). Plain text blocks only. */
function ReportPanel({ data, empty }: { data: ScanReport | 'error' | null; empty: boolean }) {
  const blocks = useMemo(() => (data && data !== 'error' && data.report ? reportBlocks(data.report) : []), [data]);
  if (data === null) return <p className={styles.fine} role="status">Loading the scanner report…</p>;
  if (data === 'error') return <ErrorNote>The scanner report could not be loaded.</ErrorNote>;
  const a = data.activity;
  const did = a ? `${a.toolCalls !== null ? `${a.toolCalls} commands and requests` : ''}${a.toolCalls !== null && a.wallSeconds !== null ? ' over ' : ''}${a.wallSeconds !== null ? formatDuration(a.wallSeconds) : ''}` : '';
  if (!data.report && !did) return empty ? <p className={styles.fine}>No scanner report was kept for this scan.</p> : null;
  return (
    <section className={styles.card} aria-labelledby="report-h">
      <h2 id="report-h" className={styles.h2}>Scanner report</h2>
      {did && <p className={styles.fine}>The scanner ran {did}.</p>}
      {data.report ? (
        <details className={styles.report} open={empty}>
          <summary>Read the report</summary>
          <div className={styles.reportBody}>
            {blocks.map((b, i) => b.kind === 'heading' ? <p key={i} className={styles.rh} data-level={b.level}>{b.text}</p>
              : b.kind === 'list' ? <ul key={i}>{b.items.map((t, j) => <li key={j}>{t}</li>)}</ul>
              : b.kind === 'code' ? <pre key={i} className={styles.rcode}>{b.text}</pre>
              : <p key={i}>{b.text}</p>)}
          </div>
          <p className={styles.fine}>Written by an AI model from what the site returned. It is not verified, and credential-like values are masked as well as we can.</p>
        </details>
      ) : <p className={styles.fine}>The scanner wrote no report this time.</p>}
    </section>
  );
}

/** One scan: where it is, and when it is over what it found, as a summary, a chart by class and a table to filter, with a panel for each finding. */
export function ScanDetail({ id, email, isAdmin, enabled = true, sandboxUi = false }: { id: number; email: string; isAdmin?: boolean | undefined; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const back = `/gw/scans/${id}`;
  const [view, setView] = useState<ScanView | null>(null);
  const [findings, setFindings] = useState<FindingsView | 'error' | null>(null);
  const [report, setReport] = useState<ScanReport | 'error' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [picked, setPicked] = useState<Finding | null>(null);
  const [arm, setArm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const live = useRef(true);
  const fetched = useRef(false);

  const load = useCallback(async () => {
    const r = await api<ScanView>('GET', '/gw/api/scans', back);
    if (!live.current) return;
    if (r.ok) { setView(r.data); setError(null); } else setError(r.error);
  }, [back]);
  const scan = view?.scans.find((s) => s.id === id) ?? null;
  const active = scan !== null && isActive(scan.status);
  useEffect(() => { live.current = true; if (enabled) void load(); return () => { live.current = false; }; }, [load, enabled]);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { setNow(Date.now()); if (document.visibilityState === 'visible') void load(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [active, load]);
  useEffect(() => { if (!arm) return; const t = setTimeout(() => setArm(false), 5000); return () => clearTimeout(t); }, [arm]);
  // Findings are read once the scan is over (and again if it was running when this page opened and has now ended).
  const over = scan !== null && !active;
  useEffect(() => {
    if (!over || fetched.current) return;
    fetched.current = true;
    void api<FindingsView>('GET', `/gw/api/scans/${id}/findings`, back).then((r) => { if (live.current) setFindings(r.ok && Array.isArray(r.data.findings) ? r.data : 'error'); });
    void api<ScanReport>('GET', `/gw/api/scans/${id}/report`, back).then((r) => { if (live.current) setReport(r.ok ? r.data : 'error'); });
  }, [over, id, back]);

  const list = Array.isArray((findings as FindingsView | null)?.findings) ? (findings as FindingsView).findings : null;
  const shown = useMemo(() => (list ? applyFilters(list, filters) : []), [list, filters]);
  const bySeverity = useMemo(() => (list ? countBySeverity(list) : null), [list]);
  const byClass = useMemo(() => (list ? countByClass(list) : []), [list]);
  const toggleSeverity = (s: Severity) => setFilters((f) => ({ ...f, severities: f.severities.includes(s) ? f.severities.filter((x) => x !== s) : [...f.severities, s] }));
  useEffect(() => { if (picked && !shown.includes(picked)) setPicked(null); }, [shown, picked]);

  const cancel = async () => {
    if (!arm) { setArm(true); return; }
    setArm(false); setBusy(true);
    const r = await api<ScanView>('POST', `/gw/api/scans/${id}/cancel`, back);
    setBusy(false);
    if (r.ok) setView(r.data); else setError(r.error);
  };
  const again = async () => {
    const d = view?.domains.find((x) => x.domain === scan?.domain);
    if (!d || !scan || busy) return;
    setBusy(true); setError(null);
    const r = await api<ScanView>('POST', '/gw/api/scans', back, repeatBody(d.id, scan));
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    const newest = r.data.scans.reduce<ScanItem | null>((a, s) => (a === null || s.id > a.id ? s : a), null);
    if (newest) location.href = `/gw/scans/${newest.id}`;
  };

  if (!enabled) return <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans"><NotEnabled /></AppShell>;
  const missing = view !== null && scan === null;
  const filtered = filters.severities.length > 0 || filters.vulnclass !== null || filters.query.trim() !== '' || filters.onlyNew;
  return (
    <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans">
      <nav aria-label="Breadcrumb" className={styles.crumbs}><a href="/gw/scans">Scans</a><span aria-hidden="true"> / </span><span>{scan ? scan.domain : 'Scan'}</span></nav>
      {error && <ErrorNote>{error}</ErrorNote>}
      {view === null && !error && <p className={styles.fine} role="status">Loading…</p>}
      {missing && (
        <section className={styles.empty}>
          <h1 className={styles.emptyTitle}>That scan was not found.</h1>
          <p className={styles.fine}>It may belong to another account, or it was removed. <a href="/gw/scans">Back to your scans</a>.</p>
        </section>
      )}
      {scan && (
        <>
          <header className={styles.head}>
            <div className={styles.headMain}>
              <h1 className={styles.title}>{scan.domain}</h1>
              <p className={styles.fine}>{scan.profileLabel} · started {when(scan.createdAt)}{scan.startedAt && scan.finishedAt ? ` · took ${formatDuration((scan.finishedAt - scan.startedAt) / 1000)}` : ''}</p>
              <span className={styles.status} data-status={scan.status}><span className={clsx(styles.statusDot, styles[`d_${scan.status}`])} aria-hidden="true" />{STATUS_LABEL[scan.status]}</span>
            </div>
            <div className={styles.actions}>
              {active && <button type="button" className={clsx(styles.btn, arm && styles.armed)} disabled={busy} onClick={() => void cancel()} onBlur={() => setArm(false)}>{busy ? 'Cancelling…' : arm ? 'Confirm cancel' : 'Cancel scan'}</button>}
              {!active && view?.domains.some((d) => d.domain === scan.domain) && <Button disabled={busy || view?.scans.some((x) => isActive(x.status))} title={view?.scans.some((x) => isActive(x.status)) ? 'Another scan is running. Wait for it or cancel it first.' : undefined} onClick={() => void again()}>{busy ? 'Starting…' : 'Scan again'}</Button>}
              {!active && list !== null && (
                <>
                  <a className={styles.btn} href={`/gw/api/scans/${id}/export?format=md`} download>Download report</a>
                  <a className={styles.btn} href={`/gw/api/scans/${id}/export?format=json`} download>JSON</a>
                </>
              )}
            </div>
          </header>

          <section className={styles.card} aria-label="Progress">
            <Timeline scan={scan} />
            {active && <TimeBar scan={scan} now={now} />}
            {scan.reason && <p className={styles.reason}>{REASON_LABEL[scan.reason] ?? 'It ended early.'}{scan.status === 'stopped' || scan.status === 'failed' ? ' Whatever was found before that is kept below.' : ''}</p>}
          </section>

          <Settings scan={scan} areas={view?.focusAreas ?? []} />
          {active && <p className={styles.fine} role="status">Results appear here when the scan ends. This page updates by itself.</p>}
          {over && findings === null && <p className={styles.fine} role="status">Loading the results…</p>}
          {over && findings === 'error' && <ErrorNote>The findings could not be loaded.</ErrorNote>}
          {over && list && list.length === 0 && (
            <section className={styles.empty}>
              <h2 className={styles.emptyTitle}>{scan.status === 'failed' ? 'No results were recorded.' : 'Nothing was found.'}</h2>
              <p className={styles.fine}>{scan.status === 'failed' ? 'Try the scan again.' : 'That is not proof there is nothing to find. A scan looks at what it can reach in the time it has.'}</p>
            </section>
          )}
          {over && list && list.length > 0 && bySeverity && (
            <>
              <div className={styles.summary}>
                <section className={styles.card} aria-labelledby="risk-h">
                  <h2 id="risk-h" className={styles.h2}>Risk summary</h2>
                  <p className={styles.big}>{list.length} {list.length === 1 ? 'finding' : 'findings'}</p>
                  <SeverityBar counts={bySeverity} />
                </section>
                <section className={styles.card} aria-labelledby="class-h">
                  <h2 id="class-h" className={styles.h2}>By class</h2>
                  <ByClass items={byClass} active={filters.vulnclass} onPick={(c) => setFilters((f) => ({ ...f, vulnclass: c }))} />
                </section>
              </div>

              {findings !== null && findings !== 'error' && findings.compare && <Changes c={findings.compare} onlyNew={filters.onlyNew} onOnlyNew={(on) => setFilters((f) => ({ ...f, onlyNew: on }))} />}

              <section aria-labelledby="findings-h">
                <h2 id="findings-h" className={styles.h2}>Findings</h2>
                <div className={styles.toolbar}>
                  <div className={styles.chips} role="group" aria-label="Filter by severity">
                    {SEVERITIES.filter((s) => bySeverity[s] > 0).map((s) => (
                      <button key={s} type="button" className={clsx(styles.fchip, filters.severities.includes(s) && styles.fchipOn)} aria-pressed={filters.severities.includes(s)} onClick={() => toggleSeverity(s)}>{SEVERITY_LABEL[s]} <span className={styles.fcount}>{bySeverity[s]}</span></button>
                    ))}
                  </div>
                  <label className={styles.search}><span className={styles.sr}>Search findings</span><input type="search" className={styles.input} placeholder="Search findings" value={filters.query} onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))} maxLength={100} /></label>
                  <label className={styles.sort}>Sort<select className={styles.inputSmall} value={filters.sort} onChange={(e) => setFilters((f) => ({ ...f, sort: e.target.value as Filters['sort'] }))}><option value="severity">Severity</option><option value="name">Name</option><option value="class">Class</option></select></label>
                  {filtered && <button type="button" className={styles.small} onClick={() => setFilters({ ...NO_FILTERS, sort: filters.sort })}>Clear filters</button>}
                </div>
                <p className={styles.fine} role="status">Showing {shown.length} of {list.length}</p>
                <div className={clsx(styles.split, picked && styles.splitOpen)}>
                  {shown.length === 0 ? <p className={styles.fine}>No finding matches these filters.</p> : (
                    <table className={styles.table}>
                      <thead><tr><th scope="col">Severity</th><th scope="col">Finding</th><th scope="col">Class</th><th scope="col">Where</th></tr></thead>
                      <tbody>
                        {shown.map((f, i) => (
                          <tr key={i} className={clsx(picked === f && styles.rowOn)}>
                            <td><SeverityChip severity={f.severity} /></td>
                            <td><button type="button" className={styles.rowButton} aria-pressed={picked === f} onClick={() => setPicked(picked === f ? null : f)}>{f.name}</button>{f.change === 'new' && <span className={styles.newTag}>New</span>}</td>
                            <td className={styles.muted}>{classLabel(classOf(f))}</td>
                            <td className={styles.muted}>{f.assets[0] ?? ''}{f.assets.length > 1 ? ` +${f.assets.length - 1}` : ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {picked && <Detail f={picked} onClose={() => setPicked(null)} />}
                </div>
              </section>
            </>
          )}
          {over && list && <ReportPanel data={report} empty={list.length === 0} />}
          {scan.finishedAt && <p className={styles.fine}>Finished {day(scan.finishedAt)}.{scan.budgetUsed !== null && ` It used ${Math.round(scan.budgetUsed * 100)}% of the work it was allowed.`}</p>}
        </>
      )}
    </AppShell>
  );
}
