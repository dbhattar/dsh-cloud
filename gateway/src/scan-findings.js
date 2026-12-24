// What a scan found, made safe to store and show (docs/design-scan-service.md, slice S3).
//
// Everything in a finding is untrusted twice over: the scanned site wrote some of it (a page can carry text meant to steer a model or a reader) and a
// model wrote the rest. So the gateway keeps a fixed set of fields, each reduced to plain text of a bounded size, and builds its own exports from them.
// ARTEX's own report (Markdown, the same untrusted text) is kept too, so a scan that found nothing can still say what it did, but only as bounded plain
// text (sanitiseReport): the page draws it from a few block types, never as HTML or a link, and the exports put it in a code fence. Nothing here is ever
// sent back to a model.

import { createHash } from 'node:crypto';

export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low', 'info']);
export const MAX_FINDINGS = 200;
const LIMITS = Object.freeze({ name: 200, vulnclass: 100, summary: 2000, evidence: 8000, asset: 300, assets: 20 });

// Control characters (except tab and, where allowed, newline), the bidirectional overrides that make text read differently from what it is,
// zero-width characters, and the BOM.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** Plain text of at most `max` characters; `multiline` keeps newlines (evidence), otherwise every line break becomes a space. Anything that is not a string is ''. */
export function plain(v, max, { multiline = false } = {}) {
  if (typeof v !== 'string') return '';
  let s = v.slice(0, max * 4).normalize('NFC').replace(/\r\n?/g, '\n');
  s = multiline ? s.replace(/[^\S\n]*\n/g, '\n') : s.replace(/\s+/g, ' ');
  s = s.replace(CONTROL, '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export const MAX_REPORT = 100_000;

const MASK = '[redacted]';
/**
 * Values that look like credentials are masked, keeping the name that says what was exposed: a finding that says "the .env file exposes DB_PASSWORD" is
 * useful, and the password itself is not something this service should store or put in a download. Best effort, not a guarantee: a secret in a shape
 * none of these match stays (docs/design-scan-service.md, "not verified").
 */
export function redact(text) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, `-----BEGIN PRIVATE KEY----- ${MASK}`)
    .replace(/\b(authorization|proxy-authorization)(\s*[:=]\s*)(?:(bearer|basic|token|digest)\s+)?[^\s"',;]+/gi, (_m, k, sep, scheme) => `${k}${sep}${scheme ? `${scheme} ` : ''}${MASK}`)
    .replace(/\b(set-cookie|cookie)(\s*:\s*)[^\r\n]+/gi, (_m, k, sep) => `${k}${sep}${MASK}`)
    .replace(/\b([\w.-]*(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\w.-]*)(["']?\s*[:=]\s*)(["']?)[^\s"'&,;<>]{1,}/gi, (_m, k, sep, q) => `${k}${sep}${q}${MASK}`)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK)
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{16,}/g, MASK)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, MASK);
}

/** ARTEX's report as plain text for storage: control and direction characters gone, credential-like values masked, at most MAX_REPORT characters. Not text at all is null. */
export function sanitiseReport(raw) {
  if (typeof raw !== 'string') return null;
  const text = redact(plain(raw, MAX_REPORT, { multiline: true }));
  return text === '' ? null : text;
}

/** What the scanner did, from ARTEX's outcome: two whole numbers (commands run, seconds of work) or null. Nothing else from the outcome is kept. */
export function activityOf(raw) {
  const whole = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : null);
  const toolCalls = whole(raw?.tool_calls);
  const wallSeconds = whole(raw?.wall_seconds);
  return toolCalls === null && wallSeconds === null ? null : { toolCalls, wallSeconds };
}

function severityOf(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return SEVERITIES.includes(s) ? s : 'info';
}
/** A short lower-case word such as "verified" or "needs_review"; anything else is 'unknown'. */
const wordOf = (v) => (typeof v === 'string' && /^[A-Za-z][A-Za-z _-]{0,29}$/.test(v.trim()) ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : 'unknown');

function assetsOf(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const a of v) {
    const raw = typeof a === 'string' ? a : (a !== null && typeof a === 'object' ? (a.value ?? a.url ?? a.host ?? a.name) : '');
    const s = plain(raw, LIMITS.asset);
    if (s) out.push(s);
    if (out.length >= LIMITS.assets) break;
  }
  return out;
}

/** The findings a backend returned, as a list of fixed-shape plain-text records, worst first, at most MAX_FINDINGS. Never throws. */
export function sanitiseFindings(raw) {
  const list = Array.isArray(raw) ? raw : (raw !== null && typeof raw === 'object' && Array.isArray(raw.findings) ? raw.findings : []);
  const out = [];
  for (const f of list.slice(0, MAX_FINDINGS * 2)) {
    if (f === null || typeof f !== 'object' || Array.isArray(f)) continue;
    const name = plain(f.name ?? f.title, LIMITS.name);
    const summary = redact(plain(f.summary ?? f.description, LIMITS.summary, { multiline: true }));
    if (!name && !summary) continue;
    out.push({
      severity: severityOf(f.severity),
      name: redact(name) || 'Untitled finding',
      vulnclass: plain(f.vulnclass ?? f.class, LIMITS.vulnclass),
      summary,
      evidence: redact(plain(f.evidence, LIMITS.evidence, { multiline: true })),
      status: wordOf(f.status),
      verification: wordOf(f.verification_status ?? f.verification),
      assets: assetsOf(f.assets).map(redact),
    });
  }
  const rank = new Map(SEVERITIES.map((s, i) => [s, i]));
  return out.map((f, i) => [f, i]).sort((a, b) => rank.get(a[0].severity) - rank.get(b[0].severity) || a[1] - b[1]).map(([f]) => f).slice(0, MAX_FINDINGS);
}

// ---- comparing two scans of one domain (docs/design-scan-ui.md, P4) ----

const norm = (v) => String(v ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** The address part of an asset that identifies where: no scheme, query, fragment or trailing slash. */
const where = (a) => norm(String(a ?? '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, ''));

/**
 * A short stable identity for a finding, from its class, its title and its first asset, each lower-cased and reduced to letters and digits. The same
 * problem found twice usually gets the same words, and a model may word it differently, so a match is a good sign and a miss proves nothing.
 * Derived from the stored text when needed, never stored, so it covers scans made before this existed.
 */
export function fingerprint(f) {
  return createHash('sha256').update(`${norm(f?.vulnclass)}|${norm(f?.name)}|${where(f?.assets?.[0])}`).digest('hex').slice(0, 16);
}

const MAX_GONE = 50;

/**
 * Compare this scan's findings with an earlier scan's of the same domain. `states` has one entry per current finding, in order: 'new' (nothing like
 * it before) or 'still' (it was there). `gone` lists earlier findings with no match now, with only severity, name and class. Two findings with the
 * same fingerprint match one for one, so a repeated finding is not hidden by its twin.
 */
export function compareFindings(current, previous) {
  const left = new Map();
  for (const f of previous) { const k = fingerprint(f); left.set(k, (left.get(k) ?? 0) + 1); }
  const states = current.map((f) => {
    const k = fingerprint(f);
    const n = left.get(k) ?? 0;
    if (n > 0) { left.set(k, n - 1); return 'still'; }
    return 'new';
  });
  const matched = new Map();
  for (let i = 0; i < current.length; i++) if (states[i] === 'still') { const k = fingerprint(current[i]); matched.set(k, (matched.get(k) ?? 0) + 1); }
  const gone = [];
  for (const f of previous) {
    const k = fingerprint(f);
    const m = matched.get(k) ?? 0;
    if (m > 0) { matched.set(k, m - 1); continue; }
    gone.push({ severity: f.severity, name: f.name, vulnclass: f.vulnclass });
  }
  return { states, gone: gone.slice(0, MAX_GONE), counts: { new: states.filter((x) => x === 'new').length, still: states.filter((x) => x === 'still').length, gone: gone.length } };
}

/** A fence for a code block that nothing inside the text can close. */
function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(longest + 1);
  return `${f}text\n${text}\n${f}`;
}

/** Counts by severity of a sanitised list (the export's own summary; the scan row keeps the counts ARTEX reported). */
export function tally(findings) {
  const t = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const f of findings) t[f.severity] += 1;
  return t;
}

/** Counts by class, most common first (then by name), for the results page's chart. An empty class is 'unclassified'. */
export function tallyClasses(findings) {
  const m = new Map();
  for (const f of findings) m.set(f.vulnclass || 'unclassified', (m.get(f.vulnclass || 'unclassified') ?? 0) + 1);
  return [...m].map(([vulnclass, count]) => ({ vulnclass, count })).sort((a, b) => b.count - a.count || a.vulnclass.localeCompare(b.vulnclass));
}

const ISO = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);

/** The JSON export: what the page shows, plus the scan's own facts. */
export function exportJson(scan, findings, extra = null) {
  return JSON.stringify({
    scan: { id: scan.id, domain: scan.domain, profile: scan.profile, status: scan.status, reason: scan.reason, startedAt: ISO(scan.startedAt), finishedAt: ISO(scan.finishedAt) },
    notice: 'Findings come from an automated scan. Text in them was written by the scanned site and by an AI model and is not verified. Credential-like values are masked on a best-effort basis.',
    summary: tally(findings),
    findings,
    ...(extra?.activity ? { activity: extra.activity } : {}),
    ...(extra?.report ? { scannerReport: extra.report } : {}),
  }, null, 2);
}

/** The Markdown export. Every piece of scanned text sits in a code fence or a one-line code span, so it cannot add headings, links or HTML. */
export function exportMarkdown(scan, findings, extra = null) {
  const span = (s) => `\`${s.replace(/`/g, "'")}\``;
  const t = tally(findings);
  const lines = [
    `# Scan of ${span(scan.domain)}`,
    '',
    `Scan ${scan.id} · ${scan.profile} · ${scan.status}${scan.reason ? ` (${scan.reason})` : ''}${scan.finishedAt ? ` · finished ${ISO(scan.finishedAt)}` : ''}`,
    '',
    '> Findings come from an automated scan. Text in them was written by the scanned site and by an AI model and is not verified. Credential-like values are masked on a best-effort basis.',
    '',
    `${SEVERITIES.map((s) => `${t[s]} ${s}`).join(' · ')}`,
    '',
  ];
  findings.forEach((f, i) => {
    lines.push(`## ${i + 1}. [${f.severity}] ${span(f.name)}`, '');
    lines.push(`Class: ${span(f.vulnclass || 'unknown')} · Status: ${span(f.status)} · Verification: ${span(f.verification)}`, '');
    if (f.assets.length) lines.push('Affected:', '', ...f.assets.map((a) => `- ${span(a)}`), '');
    if (f.summary) lines.push('Summary:', '', fenced(f.summary), '');
    if (f.evidence) lines.push('Evidence:', '', fenced(f.evidence), '');
  });
  if (!findings.length) lines.push('No findings were recorded.', '');
  const a = extra?.activity;
  if (a) lines.push('## What the scanner did', '', `${a.toolCalls !== null ? `${a.toolCalls} commands and requests` : ''}${a.toolCalls !== null && a.wallSeconds !== null ? ' over ' : ''}${a.wallSeconds !== null ? `${a.wallSeconds} seconds` : ''}.`, '');
  if (extra?.report) lines.push('## Scanner report', '', 'The scanner\'s own report, as plain text. It was written by an AI model from what the site returned and is not verified.', '', fenced(extra.report), '');
  return lines.join('\n');
}
