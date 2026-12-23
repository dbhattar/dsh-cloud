import clsx from 'clsx';
import { useEffect, useMemo, useState } from 'react';
import { AppShell, NotEnabled } from '../AppShell.tsx';
import { Button, ErrorNote } from '../controls.tsx';
import { parsePathLines, pathProblem, requestBody, summaryLine } from '../scan-form.ts';
import { api, isActive, type ScanItem, type ScanView } from '../scans-api.ts';
import styles from './NewScan.module.css';

/** Choose and start a scan: the domain, how deep, what to look at and where. One page with a summary that stays in view, not a wizard. */
export function NewScan({ email, isAdmin, enabled = true, sandboxUi = false }: { email: string; isAdmin?: boolean | undefined; enabled?: boolean | undefined; sandboxUi?: boolean | undefined }) {
  const [view, setView] = useState<ScanView | null>(null);
  const [domainId, setDomainId] = useState<number | ''>('');
  const [preset, setPreset] = useState('');
  const [focus, setFocus] = useState<string[] | null>(null);
  const [startText, setStartText] = useState('');
  const [skipText, setSkipText] = useState('');
  const [minutes, setMinutes] = useState<number | null>(null);
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void api<ScanView>('GET', '/gw/api/scans', '/gw/scans/new').then((r) => {
      if (!live) return;
      if (!r.ok) { setLoadError(r.error); return; }
      const v = r.data;
      setView(v);
      const wanted = Number(new URLSearchParams(location.search).get('domain'));
      setDomainId(v.domains.some((d) => d.id === wanted) ? wanted : v.domains[0]?.id ?? '');
      const def = v.presets.find((p) => p.default) ?? v.presets[0];
      if (def) { setPreset(def.id); setMinutes(Math.round(def.seconds / 60)); }
      setFocus(v.focusAreas.filter((f) => f.available).map((f) => f.id));
    });
    return () => { live = false; };
  }, [enabled]);

  const chosenPreset = view?.presets.find((p) => p.id === preset);
  const startPaths = useMemo(() => parsePathLines(startText), [startText]);
  const skipPaths = useMemo(() => parsePathLines(skipText), [skipText]);
  const startProblem = view ? pathProblem(startPaths, view.maxStartPaths) : null;
  const skipProblem = view ? pathProblem(skipPaths, view.maxSkipPaths) : null;
  const available = view?.focusAreas.filter((f) => f.available) ?? [];
  const noFocus = focus !== null && focus.length === 0;
  const minMinutes = view ? Math.ceil(view.minSeconds / 60) : 5;
  const maxMinutes = view ? Math.floor(view.maxSeconds / 60) : 60;
  const badMinutes = minutes === null || minutes < minMinutes || minutes > maxMinutes;
  const running = view?.scans.find((x) => isActive(x.status)) ?? null; // one scan at a time
  const ready = view !== null && running === null && domainId !== '' && chosenPreset !== undefined && !startProblem && !skipProblem && !noFocus && !badMinutes && view.left > 0;

  const choices = chosenPreset && focus && minutes !== null ? { preset, focus, allFocus: available.length, startPaths, skipPaths, minutes, presetMinutes: Math.round(chosenPreset.seconds / 60), notify: view?.canNotify === true && notify } : null;
  const start = async () => {
    if (choices === null || typeof domainId !== 'number' || !ready || busy) return;
    setBusy(true); setError(null);
    const r = await api<ScanView & { scan: number }>('POST', '/gw/api/scans', '/gw/scans/new', requestBody(domainId, choices));
    setBusy(false);
    if (r.ok) location.href = `/gw/scans/${r.data.scan ?? (r.data.scans as ScanItem[])[0]?.id}`; else setError(r.error);
  };
  const order = (ids: string[]) => (view?.focusAreas ?? []).map((f) => f.id).filter((id) => ids.includes(id)); // the menu's order, not the order of the clicks
  const toggle = (id: string) => setFocus((f) => order((f ?? []).includes(id) ? (f ?? []).filter((x) => x !== id) : [...(f ?? []), id]));

  if (!enabled) return <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans"><NotEnabled /></AppShell>;
  return (
    <AppShell email={email} isAdmin={isAdmin} sandboxUi={sandboxUi} current="scans">
      <nav aria-label="Breadcrumb" className={styles.crumbs}><a href="/gw/scans">Scans</a><span aria-hidden="true"> / </span><span>New scan</span></nav>
      <div><h1 className={styles.title}>New scan</h1><p className={styles.lead}>Choose what to scan and how. Only systems you own or are authorised in writing to test.</p></div>
      {loadError && <ErrorNote>{loadError}</ErrorNote>}
      {view === null && !loadError && <p className={styles.fine} role="status">Loading…</p>}
      {view !== null && view.domains.length === 0 && (
        <section className={styles.empty}><h2 className={styles.h2}>Nothing to scan yet.</h2><p className={styles.fine}>A scan needs a domain you have proved you control. <a href="/gw/domains">Add and verify one</a> first.</p></section>
      )}
      {view !== null && view.domains.length > 0 && chosenPreset && focus && (
        <form className={styles.layout} onSubmit={(e) => { e.preventDefault(); void start(); }}>
          <div className={styles.sections}>
            <section className={styles.card} aria-labelledby="s-target">
              <h2 id="s-target" className={styles.h2}>1. Domain</h2>
              <label className={styles.sr} htmlFor="scan-domain">Domain</label>
              <select id="scan-domain" className={styles.select} value={domainId} onChange={(e) => setDomainId(Number(e.target.value))}>
                {view.domains.map((d) => <option key={d.id} value={d.id}>{d.domain}</option>)}
              </select>
              <p className={styles.fine}>The domain must serve HTTPS: the scanner connects to <code>https://</code> and does not fall back to HTTP. <a href="/gw/domains">Add another domain</a></p>
            </section>

            <fieldset className={styles.card}>
              <legend className={styles.h2}>2. Depth</legend>
              <div className={styles.presets}>
                {view.presets.map((p) => (
                  <label key={p.id} className={clsx(styles.preset, preset === p.id && styles.presetOn)}>
                    <input type="radio" name="preset" className={styles.radio} checked={preset === p.id} onChange={() => { setPreset(p.id); setMinutes(Math.round(p.seconds / 60)); }} />
                    <span className={styles.presetName}>{p.label}</span>
                    <span className={styles.presetTime}>{Math.round(p.seconds / 60)} min · {p.work} work</span>
                    <span className={styles.fine}>{p.description}</span>
                  </label>
                ))}
              </div>
              <details className={styles.advanced}>
                <summary>Set the time by hand</summary>
                <label className={styles.inline} htmlFor="scan-minutes">Time limit (minutes)</label>
                <input id="scan-minutes" className={clsx(styles.select, styles.minutes)} type="number" inputMode="numeric" min={minMinutes} max={maxMinutes} value={minutes ?? ''} onChange={(e) => setMinutes(e.target.value === '' ? null : Number(e.target.value))} aria-invalid={badMinutes} />
                {badMinutes && <p className={styles.problem} role="alert">Use a whole number of minutes from {minMinutes} to {maxMinutes}.</p>}
              </details>
            </fieldset>

            <fieldset className={styles.card}>
              <legend className={styles.h2}>3. What to look at</legend>
              <ul className={styles.areas}>
                {view.focusAreas.map((f) => (
                  <li key={f.id}>
                    <label className={clsx(styles.area, !f.available && styles.areaOff)}>
                      <input type="checkbox" checked={f.available && focus.includes(f.id)} disabled={!f.available} onChange={() => toggle(f.id)} />
                      <span><strong>{f.label}</strong>{!f.available && <span className={styles.soon}> Coming soon</span>}<span className={styles.fine}>{f.description}</span></span>
                    </label>
                  </li>
                ))}
              </ul>
              {noFocus && <p className={styles.problem} role="alert">Choose at least one area.</p>}
            </fieldset>

            <fieldset className={styles.card}>
              <legend className={styles.h2}>4. Where (optional)</legend>
              <div className={styles.pair}>
                <div>
                  <label className={styles.label} htmlFor="start-paths">Start from</label>
                  <textarea id="start-paths" className={styles.area2} rows={4} value={startText} onChange={(e) => setStartText(e.target.value)} placeholder={'/app\n/api/v1'} spellCheck={false} autoCapitalize="off" aria-describedby="scope-help" aria-invalid={startProblem !== null} />
                  <p className={styles.fine}>One path per line, up to {view.maxStartPaths}.</p>
                  {startProblem && <p className={styles.problem} role="alert">{startProblem}</p>}
                </div>
                <div>
                  <label className={styles.label} htmlFor="skip-paths">Do not touch</label>
                  <textarea id="skip-paths" className={styles.area2} rows={4} value={skipText} onChange={(e) => setSkipText(e.target.value)} placeholder={'/logout\n/admin'} spellCheck={false} autoCapitalize="off" aria-describedby="scope-help" aria-invalid={skipProblem !== null} />
                  <p className={styles.fine}>One path per line, up to {view.maxSkipPaths}.</p>
                  {skipProblem && <p className={styles.problem} role="alert">{skipProblem}</p>}
                </div>
              </div>
              <p id="scope-help" className={styles.note}>The scanner is asked to start from these paths and to avoid the others. It is not a hard block: only the domain itself is enforced.</p>
            </fieldset>

            {view.canNotify && (
              <section className={styles.card} aria-labelledby="s-notify">
                <h2 id="s-notify" className={styles.h2}>5. Tell me</h2>
                <label className={styles.area}>
                  <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
                  <span><strong>Email me when it finishes</strong><span className={styles.fine}>One short message with the counts and a link. It never contains the findings themselves.</span></span>
                </label>
              </section>
            )}
          </div>

          <aside className={styles.rail} aria-label="Summary">
            <h2 className={styles.h2}>Summary</h2>
            <dl className={styles.sum}>
              <dt>Domain</dt><dd>{view.domains.find((d) => d.id === domainId)?.domain}</dd>
              <dt>Scan</dt><dd>{choices ? summaryLine(choices, chosenPreset.label) : ''}</dd>
              <dt>Today</dt><dd>{view.left} of {view.perDay} scans left</dd>
            </dl>
            {running && <p className={styles.problem} role="status">You already have a scan {running.status === 'queued' ? 'waiting to start' : 'running'} ({running.domain}). <a href={`/gw/scans/${running.id}`}>Watch it</a> or cancel it to start another.</p>}
            {view.left === 0 && <p className={styles.problem} role="alert">You have used today&apos;s scans. Try again tomorrow.</p>}
            {error && <p className={styles.problem} role="alert">{error}</p>}
            <Button disabled={!ready || busy}>{busy ? 'Starting…' : 'Start scan'}</Button>
            <p className={styles.fine}>One scan at a time. You can cancel while it runs.</p>
          </aside>
        </form>
      )}
    </AppShell>
  );
}
