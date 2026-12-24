// The logic of the results page, with no React in it so it can be tested on its own (tests/gateway/findings-view.test.mjs): filtering, searching, sorting
// and counting findings, the steps of a scan's timeline and its progress. Everything here works on plain text the gateway already cleaned.

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Finding { severity: string; name: string; vulnclass: string; summary: string; evidence: string; status: string; verification: string; assets: string[]; change?: 'new' | 'still' }
export interface Filters { severities: readonly Severity[]; vulnclass: string | null; query: string; sort: 'severity' | 'name' | 'class'; onlyNew: boolean }
export const NO_FILTERS: Filters = { severities: [], vulnclass: null, query: '', sort: 'severity', onlyNew: false };

const RANK = new Map<string, number>(SEVERITIES.map((s, i) => [s, i]));
const rankOf = (s: string) => RANK.get(s) ?? SEVERITIES.length;

/** The class as stored, or 'unclassified' when the scanner gave none. */
export const classOf = (f: Finding) => f.vulnclass || 'unclassified';

const ACRONYMS = new Set(['xss', 'csrf', 'ssrf', 'xxe', 'rce', 'idor', 'sqli', 'cors', 'tls', 'ssl', 'dos', 'api', 'jwt']);

/** "info_disclosure" as "Info disclosure"; a known acronym stays in capitals ("xss" as "XSS"). */
export function classLabel(c: string): string {
  const s = c.replace(/[_-]+/g, ' ').trim();
  if (!s) return 'Unclassified';
  const words = s.split(' ').map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w));
  const out = words.join(' ');
  return ACRONYMS.has(words[0]!.toLowerCase()) ? out : out[0]!.toUpperCase() + out.slice(1);
}

/** The findings that pass the filters, in the chosen order. Severity order is worst first and keeps the original order within a severity. */
export function applyFilters(findings: readonly Finding[], f: Filters): Finding[] {
  const q = f.query.trim().toLowerCase();
  const out = findings
    .map((x, i) => ({ x, i }))
    .filter(({ x }) => (f.severities.length === 0 || f.severities.includes(x.severity as Severity)) && (f.vulnclass === null || classOf(x) === f.vulnclass) && (!f.onlyNew || x.change === 'new'))
    .filter(({ x }) => q === '' || [x.name, x.summary, x.vulnclass, ...x.assets].some((t) => t.toLowerCase().includes(q)));
  const cmp = {
    severity: (a: { x: Finding; i: number }, b: { x: Finding; i: number }) => rankOf(a.x.severity) - rankOf(b.x.severity) || a.i - b.i,
    name: (a: { x: Finding; i: number }, b: { x: Finding; i: number }) => a.x.name.localeCompare(b.x.name) || a.i - b.i,
    class: (a: { x: Finding; i: number }, b: { x: Finding; i: number }) => classOf(a.x).localeCompare(classOf(b.x)) || rankOf(a.x.severity) - rankOf(b.x.severity) || a.i - b.i,
  }[f.sort];
  return out.sort(cmp).map(({ x }) => x);
}

export function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const out: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) out[(RANK.has(f.severity) ? f.severity : 'info') as Severity] += 1;
  return out;
}

/** Counts by class, most common first, then by name. */
export function countByClass(findings: readonly Finding[]): { vulnclass: string; count: number }[] {
  const m = new Map<string, number>();
  for (const f of findings) m.set(classOf(f), (m.get(classOf(f)) ?? 0) + 1);
  return [...m].map(([vulnclass, count]) => ({ vulnclass, count })).sort((a, b) => b.count - a.count || a.vulnclass.localeCompare(b.vulnclass));
}

/** Width of each severity's share of a bar, in percent, that add up to 100 (an empty list is all zeros). */
export function shares(counts: Record<Severity, number>): Record<Severity, number> {
  const total = SEVERITIES.reduce((n, s) => n + counts[s], 0);
  const out: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  if (total === 0) return out;
  let used = 0;
  const present = SEVERITIES.filter((s) => counts[s] > 0);
  present.forEach((s, i) => {
    out[s] = i === present.length - 1 ? 100 - used : Math.round((counts[s] / total) * 1000) / 10;
    used += out[s];
  });
  return out;
}

export type Status = 'queued' | 'starting' | 'running' | 'collecting' | 'done' | 'stopped' | 'failed';
export interface Step { key: string; label: string; state: 'done' | 'current' | 'todo' | 'ended' }
const ORDER = ['queued', 'starting', 'running', 'collecting'] as const;
const LABELS: Record<string, string> = { queued: 'Queued', starting: 'Starting', running: 'Running', collecting: 'Collecting results', done: 'Done', stopped: 'Stopped', failed: 'Failed' };

/** The timeline's five steps for a status. A scan that stopped or failed shows its last step as the ending, in place of Done. */
export function stepsOf(status: Status, reachedRunning: boolean): Step[] {
  const finalKey = status === 'stopped' || status === 'failed' ? status : 'done';
  const idx = (ORDER as readonly string[]).indexOf(status);
  const steps: Step[] = ORDER.map((k, i) => ({ key: k, label: LABELS[k]!, state: idx === -1 ? (k === 'queued' || k === 'starting' || (k === 'running' && reachedRunning) || k === 'collecting' ? 'done' : 'todo') : i < idx ? 'done' : i === idx ? 'current' : 'todo' }));
  steps.push({ key: finalKey, label: LABELS[finalKey]!, state: idx === -1 ? (finalKey === 'done' ? 'done' : 'ended') : 'todo' });
  return steps;
}

/** How far through its time limit a running scan is: elapsed seconds and a fraction from 0 to 1. */
export function progressOf(startedAt: number | null, timeoutSeconds: number, now: number): { elapsed: number; fraction: number } {
  if (startedAt === null || timeoutSeconds <= 0) return { elapsed: 0, fraction: 0 };
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  return { elapsed, fraction: Math.min(1, elapsed / timeoutSeconds) };
}

/** 95 as "1 min 35 s", 3725 as "1 h 2 min". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

/** One point of a domain's trend: a finished scan and how many serious (critical or high) findings it had. */
export interface TrendPoint { id: number; at: number; serious: number }

/**
 * The serious-finding counts of a domain's last `n` scans that ran to their end (status done), oldest first, from the scans list (newest first).
 * A scan that was stopped or failed is left out: its count is partial, so it would make a trend that is not true.
 */
export function trendOf(scans: readonly { id: number; domain: string; status: string; counts: { critical: number; high: number } | null; finishedAt: number | null; createdAt: number }[], domain: string, n = 6): TrendPoint[] {
  const out: TrendPoint[] = [];
  for (const s of scans) {
    if (s.domain !== domain || s.status !== 'done' || !s.counts) continue;
    out.push({ id: s.id, at: s.finishedAt ?? s.createdAt, serious: s.counts.critical + s.counts.high });
    if (out.length === n) break;
  }
  return out.reverse();
}

/** The words for a trend, or null when there are fewer than two points (one point is not a trend). */
export function trendWords(points: readonly TrendPoint[]): string | null {
  if (points.length < 2) return null;
  const first = points[0]!.serious;
  const last = points[points.length - 1]!.serious;
  const dir = last < first ? 'down from' : last > first ? 'up from' : 'the same as';
  return `High and critical findings over the last ${points.length} scans: ${points.map((p) => p.serious).join(', ')} (now ${last}, ${dir} ${first}).`;
}

// ---- the scanner's own report (plain text from the gateway; drawn from a few block types, never as HTML or a link) ----

export type ReportBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; text: string };

/** Take away the Markdown marks inside a line (asterisk emphasis, code ticks, a link becomes its text) so what is left is plain words. Underscores stay: they are in names such as DB_PASSWORD. */
const unmark = (s: string) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]{1,3}|~~/g, '').trim();

/**
 * The scanner's report as blocks: headings, paragraphs, bullet lists and code. The page shows each as text, so whatever the report contains (HTML,
 * a link, a script) is shown as the characters it is. At most 2000 blocks.
 */
export function reportBlocks(text: string): ReportBlock[] {
  const out: ReportBlock[] = [];
  let para: string[] = [];
  let list: string[] | null = null;
  const flush = () => {
    if (para.length) { out.push({ kind: 'paragraph', text: para.join(' ') }); para = []; }
    if (list) { out.push({ kind: 'list', items: list }); list = null; }
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < 2000; i++) {
    const line = lines[i] ?? '';
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      for (i += 1; i < lines.length && !(lines[i] ?? '').trim().startsWith(fence[1] ?? '```'); i++) body.push(lines[i] ?? '');
      out.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { flush(); const t = unmark(h[2] ?? ''); if (t) out.push({ kind: 'heading', level: Math.min(3, (h[1] ?? '#').length) as 1 | 2 | 3, text: t }); continue; }
    const li = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) { if (para.length) { out.push({ kind: 'paragraph', text: para.join(' ') }); para = []; } (list ??= []).push(unmark(li[1] ?? '')); continue; }
    if (line.trim() === '') { flush(); continue; }
    if (list) { out.push({ kind: 'list', items: list }); list = null; }
    para.push(unmark(line));
  }
  flush();
  return out;
}
