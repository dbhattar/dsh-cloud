import { useId, useState } from 'react';
import { Card } from '../Card.tsx';
import { Button, ErrorNote, Field, inputClass } from '../controls.tsx';
import styles from '../form.module.css';

/** Password input with a Show or Hide toggle. The label is tied by id (a button inside a <label> would be invalid). */
function PasswordField({ autoComplete, hint, minLength }: { autoComplete: string; hint?: string; minLength?: number }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className={styles.passwordField}>
      <label htmlFor={id} className={styles.passwordLabel}>Password</label>
      <div className={styles.passwordWrap}>
        <input id={id} className={inputClass} name="password" type={shown ? 'text' : 'password'} autoComplete={autoComplete} minLength={minLength} required />
        <button type="button" className={styles.reveal} aria-pressed={shown} aria-controls={id} onClick={() => setShown((v) => !v)}>
          {shown ? 'Hide' : 'Show'}<span className={styles.srOnly}> password</span>
        </button>
      </div>
      {hint && <p className={styles.hint}>{hint}</p>}
    </div>
  );
}

/** Short, plain facts about a sandbox, shown under both forms so a visitor knows what they are signing in to. */
const SANDBOX_FACTS: ReadonlyArray<{ title: string; body: string }> = [
  { title: 'Your own, walled off', body: 'Each sandbox is a private computer for one job. Other people cannot see it or reach it.' },
  { title: 'A real place to work', body: 'An AI agent runs commands and works through files inside it, while you do something else.' },
  { title: 'Kept for you', body: 'An idle sandbox stops by itself. Your files are still there when you come back.' },
  { title: 'Careful with the web', body: 'A sandbox reaches the internet only through a filter, so an agent cannot wander anywhere it likes.' },
];

function SandboxFacts() {
  return (
    <section className={styles.facts} aria-labelledby="sandbox-facts-title">
      <h2 id="sandbox-facts-title" className={styles.factsTitle}>What is a sandbox?</h2>
      <ul className={styles.factsList}>
        {SANDBOX_FACTS.map((f) => (
          <li key={f.title}><strong>{f.title}.</strong> {f.body}</li>
        ))}
      </ul>
      <img className={styles.factsShot} src="/gw/assets/sandboxes-preview.png" width={440} height={204} alt="The sandbox dashboard: four sandboxes in a grid, one in use" loading="lazy" />
    </section>
  );
}

/** The same, for a visitor to the scanning product (the sandbox pages are hidden). */
const SCAN_FACTS: ReadonlyArray<{ title: string; body: string }> = [
  { title: 'Only your own domains', body: 'You prove you control a domain with a DNS record before anything is scanned.' },
  { title: 'Nothing to install', body: 'Each scan runs in its own throwaway environment, which is deleted when the scan ends.' },
  { title: 'Results you can read and keep', body: 'Findings come with their evidence, and you can download a report.' },
  { title: 'Careful by design', body: 'The scanner can reach only the domain you chose, and text from your site is treated as untrusted.' },
];

function ScanFacts() {
  return (
    <section className={styles.facts} aria-labelledby="scan-facts-title">
      <h2 id="scan-facts-title" className={styles.factsTitle}>How scanning works</h2>
      <ul className={styles.factsList}>
        {SCAN_FACTS.map((f) => (
          <li key={f.title}><strong>{f.title}.</strong> {f.body}</li>
        ))}
      </ul>
    </section>
  );
}

interface Props {
  product?: 'workspace' | 'scans' | undefined;
  error?: string | undefined;
  notice?: string | undefined;
  canReset?: boolean | undefined;
  canJoinWaitlist?: boolean | undefined;
  allowSignup: boolean;
  inviteRequired?: boolean | undefined;
  invite?: { code: string; status: 'valid' | 'used' | 'expired' | 'revoked' | 'unknown' } | null | undefined;
  next?: string | null | undefined;
  email?: string | null | undefined;
  mode?: 'login' | 'signup' | undefined;
}

export function Login({ error, notice, canReset = false, canJoinWaitlist = false, allowSignup, inviteRequired = false, invite = null, next = null, email = null, mode = 'login', product = 'workspace' }: Props) {
  const scanning = product === 'scans';
  // One form at a time, chosen with the tabs. The server decides which one opens first (an invite link or a failed sign-up opens Create account).
  const [tab, setTab] = useState<'login' | 'signup'>(allowSignup ? mode : 'login');
  const signInForm = (
    <form key="signin" className={styles.form} method="post" action="/gw/login" aria-label="Sign in">
      {next && <input type="hidden" name="next" value={next} />}
      <Field label="Email"><input className={inputClass} name="email" type="email" autoComplete="username" defaultValue={mode === 'login' ? email ?? '' : ''} autoFocus={mode === 'login'} required /></Field>
      <PasswordField autoComplete="current-password" />
      <Button>Sign in</Button>
      {canReset && <p className={styles.hint}><a href="/gw/forgot">Forgot your password?</a></p>}
    </form>
  );
  const signUpForm = allowSignup && (
    <form key="signup" className={styles.form} method="post" action="/gw/signup" aria-label="Create account">
      {mode === 'signup' && invite?.status === 'valid' && <p className={styles.good} role="status">You have been invited. Create your account to get started.</p>}
      {next && <input type="hidden" name="next" value={next} />}
      <Field label="Email"><input className={inputClass} name="email" type="email" autoComplete="username" defaultValue={mode === 'signup' ? email ?? '' : ''} autoFocus={mode === 'signup'} required /></Field>
      <PasswordField autoComplete="new-password" minLength={10} hint="At least 10 characters." />
      {inviteRequired && (
        <Field label="Invite code"><input className={inputClass} name="invite" type="text" autoComplete="off" spellCheck={false} defaultValue={invite?.code ?? ''} required /></Field>
      )}
      <Button>Create account</Button>
      {inviteRequired && canJoinWaitlist && <p className={styles.hint}>No invite? <a href="/gw/waitlist">Join the waitlist</a></p>}
    </form>
  );
  const tabs = allowSignup && (
    <div className={styles.tabs} role="tablist" aria-label="Sign in or create an account">
      {([['login', 'Sign in'], ['signup', 'Create account']] as const).map(([id, label]) => (
        <button key={id} type="button" role="tab" className={styles.tab} aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
      ))}
    </div>
  );
  return (
    <Card title={tab === 'signup' ? 'Create your account' : 'Welcome back'} aside={scanning ? <ScanFacts /> : <SandboxFacts />} subtitle={scanning ? (tab === 'signup' ? 'It takes a minute. Verify a domain you control, then scan it.' : 'Sign in to scan the domains you own.') : (tab === 'signup' ? 'It takes a minute. Your sandboxes and files stay private to you.' : 'Sign in to open your sandboxes.')}>
      {notice && <p className={styles.good} role="status">{notice}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {tabs}
      {tab === 'signup' ? signUpForm : signInForm}
    </Card>
  );
}
