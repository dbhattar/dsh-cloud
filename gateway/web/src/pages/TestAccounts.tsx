import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, ErrorNote, Field, inputClass } from '../controls.tsx';
import styles from './Domains.module.css';

/** One saved login as /gw/api/domains/:id/accounts lists it. The password is never part of it. */
interface Account { id: number; label: string; username: string; createdAt: number; updatedAt: number }

async function call(method: string, url: string, body?: unknown): Promise<{ accounts?: Account[]; error?: string }> {
  try {
    const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const j = (await r.json().catch(() => null)) as { accounts?: Account[]; error?: string } | null;
    if (r.status === 401) { location.href = `/gw/login?next=${encodeURIComponent('/gw/domains')}`; return {}; }
    if (r.ok && j?.accounts) return { accounts: j.accounts };
    return { error: j?.error ?? `The server answered ${r.status}.` };
  } catch {
    return { error: 'Could not reach the server. Try again.' };
  }
}

/**
 * The logins saved for one verified domain. They are write-only: the page shows a name and a username, never the password, and a
 * password can only be replaced. Saving one does not yet make a scan sign in with it (docs/design-scan-ui.md, P3).
 */
export function TestAccounts({ domainId, domain }: { domainId: number; domain: string }) {
  const url = `/gw/api/domains/${domainId}/accounts`;
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [label, setLabel] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [replacing, setReplacing] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    const r = await call('GET', url);
    if (!live.current) return;
    if (r.accounts) setAccounts(r.accounts);
    else if (r.error) setError(r.error);
  }, [url]);
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [load]);

  const run = async (fn: () => ReturnType<typeof call>) => {
    setBusy(true);
    setError(null);
    const r = await fn();
    setBusy(false);
    if (!live.current) return false;
    if (r.accounts) { setAccounts(r.accounts); return true; }
    if (r.error) setError(r.error);
    return false;
  };
  const clear = () => { setLabel(''); setUsername(''); setPassword(''); setReplacing(null); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const done = replacing === null ? run(() => call('POST', url, { label, username, password })) : run(() => call('PUT', `${url}/${replacing}`, { username, password }));
    void done.then((ok) => { if (ok) clear(); });
  };

  const rows = accounts ?? [];
  return (
    <details className={styles.accounts}>
      <summary className={styles.accountsSummary}>Test accounts{accounts !== null && rows.length > 0 ? ` (${rows.length})` : ''}</summary>
      <p className={styles.fine}>Logins for <strong>{domain}</strong> that a scan can use to see the pages behind sign-in. Use a dedicated test account with the least access that makes sense, never a real person’s. Passwords are stored encrypted and are never shown again. Scans do not sign in with them yet.</p>
      {rows.length > 0 && (
        <ul className={styles.accountList}>
          {rows.map((a) => (
            <li key={a.id} className={styles.accountRow}>
              <span className={styles.accountName}><strong>{a.label}</strong> <span className={styles.fine}>{a.username} · password hidden</span></span>
              <button type="button" className={styles.small} disabled={busy} aria-label={`Replace the password of ${a.label}`} onClick={() => { setReplacing(a.id); setUsername(a.username); setPassword(''); setLabel(a.label); setConfirming(null); }}>Replace</button>
              {confirming === a.id
                ? <button type="button" className={clsx(styles.small, styles.danger)} disabled={busy} onClick={() => void run(() => call('DELETE', `${url}/${a.id}`)).then(() => setConfirming(null))}>Remove for good?</button>
                : <button type="button" className={clsx(styles.small, styles.danger)} disabled={busy} aria-label={`Remove ${a.label}`} onClick={() => setConfirming(a.id)}>Remove</button>}
            </li>
          ))}
        </ul>
      )}
      <form className={styles.accountForm} onSubmit={submit}>
        <Field label="Name"><input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} disabled={replacing !== null} autoComplete="off" placeholder="Regular user" /></Field>
        <Field label="Username"><input className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} maxLength={120} autoComplete="off" autoCapitalize="off" spellCheck={false} /></Field>
        <Field label="Password"><input className={inputClass} type="password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} autoComplete="new-password" /></Field>
        <div className={styles.accountButtons}>
          <Button disabled={busy || !label.trim() || !username.trim() || !password}>{busy ? 'Saving…' : replacing === null ? 'Save test account' : 'Replace password'}</Button>
          {replacing !== null && <button type="button" className={styles.small} onClick={clear}>Cancel</button>}
        </div>
      </form>
      {error && <ErrorNote>{error}</ErrorNote>}
    </details>
  );
}
