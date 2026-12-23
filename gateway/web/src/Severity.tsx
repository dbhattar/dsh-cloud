import clsx from 'clsx';
import { SEVERITIES, shares, type Severity } from './findings-view.ts';
import styles from './Severity.module.css';

export const SEVERITY_LABEL: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };

/** The severity as a word in a coloured pill: the word, never the colour alone, says which it is. */
export function SeverityChip({ severity }: { severity: string }) {
  const s = (SEVERITIES as readonly string[]).includes(severity) ? (severity as Severity) : 'info';
  return <span className={clsx(styles.chip, styles[`c_${s}`])}>{SEVERITY_LABEL[s]}</span>;
}

/**
 * One stacked bar of how many findings there are of each severity, with the counts written out under it (that list is the same data as text, for a
 * screen reader and for anyone who cannot tell the colours apart). `compact` is the thin bar for a row of a list.
 */
export function SeverityBar({ counts, compact = false, label = 'Findings by severity' }: { counts: Partial<Record<Severity, number>>; compact?: boolean; label?: string }) {
  const full: Record<Severity, number> = { critical: counts.critical ?? 0, high: counts.high ?? 0, medium: counts.medium ?? 0, low: counts.low ?? 0, info: counts.info ?? 0 };
  const total = SEVERITIES.reduce((n, s) => n + full[s], 0);
  const w = shares(full);
  return (
    <div className={clsx(styles.wrap, compact && styles.compact)}>
      <div className={styles.bar} role="img" aria-label={total === 0 ? `${label}: none` : `${label}: ${SEVERITIES.filter((s) => full[s] > 0).map((s) => `${full[s]} ${s}`).join(', ')}`}>
        {total === 0 ? <span className={styles.none} /> : SEVERITIES.filter((s) => full[s] > 0).map((s) => <span key={s} className={clsx(styles.seg, styles[`c_${s}`])} style={{ width: `${w[s]}%` }} />)}
      </div>
      <ul className={styles.legend} aria-label={label}>
        {SEVERITIES.filter((s) => !compact || full[s] > 0).map((s) => (
          <li key={s} className={clsx(styles.item, full[s] === 0 && styles.zero)}><span className={clsx(styles.dot, styles[`c_${s}`])} aria-hidden="true" /><strong>{full[s]}</strong> {SEVERITY_LABEL[s].toLowerCase()}</li>
        ))}
        {compact && total === 0 && <li className={styles.item}>No findings</li>}
      </ul>
    </div>
  );
}
