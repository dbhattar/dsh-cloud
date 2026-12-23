// The logic of the New scan form with no React in it (tests/gateway/scan-form.test.mjs). The gateway checks everything again; this only makes the form friendly.

/** A textarea with one path per line as a list: trimmed, empty lines dropped, duplicates removed, order kept. */
export function parsePathLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const p = line.trim();
    if (p !== '' && !out.includes(p)) out.push(p);
  }
  return out;
}

/** What is wrong with a list of paths in words, or null. */
export function pathProblem(paths: readonly string[], max: number): string | null {
  if (paths.length > max) return `Use at most ${max} paths.`;
  const bad = paths.find((p) => !p.startsWith('/') || /\s|["'`<>?#\\]/.test(p) || p.length > 100 || p.startsWith('//') || p.split('/').includes('..'));
  return bad === undefined ? null : `"${bad.length > 40 ? `${bad.slice(0, 40)}…` : bad}" is not a plain path. Start with / and leave out the host, spaces and ? or #.`;
}

export interface Choices { preset: string; focus: readonly string[]; allFocus: number; startPaths: readonly string[]; skipPaths: readonly string[]; minutes: number | null; presetMinutes: number; notify: boolean }

/** The body for POST /gw/api/scans. `focus` is left out when every available area is chosen (the gateway then uses the preset's own coverage). */
export function requestBody(domainId: number, c: Choices): Record<string, unknown> {
  return {
    domainId,
    preset: c.preset,
    ...(c.focus.length > 0 && c.focus.length < c.allFocus ? { focus: c.focus } : {}),
    ...(c.startPaths.length > 0 ? { startPaths: c.startPaths } : {}),
    ...(c.skipPaths.length > 0 ? { skipPaths: c.skipPaths } : {}),
    ...(c.notify ? { notify: true } : {}),
    ...(c.minutes !== null && c.minutes !== c.presetMinutes ? { timeoutSeconds: c.minutes * 60 } : {}),
  };
}

/** One line for the summary rail. */
export function summaryLine(c: Choices, presetLabel: string): string {
  const areas = c.focus.length >= c.allFocus ? 'all areas' : `${c.focus.length} of ${c.allFocus} areas`;
  const paths = [c.startPaths.length ? `${c.startPaths.length} start` : '', c.skipPaths.length ? `${c.skipPaths.length} avoided` : ''].filter(Boolean).join(', ');
  return `${presetLabel}, ${c.minutes ?? c.presetMinutes} min, ${areas}${paths ? `, paths: ${paths}` : ''}`;
}
