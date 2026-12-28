'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { accounts, giveCode, signedIn, signIn, whoAmI, type Account, type SignIn } from '@/lib/live';
import type { Me } from '@/lib/wire';
import { CopyButton } from './copy';
import { Icon } from './icons';
import { LetIn } from './let-in';

// The agents' accounts on a machine and whether each is signed in, asked of the
// machine itself, and signing one in again, as sf accounts login --on does.

const AGENT: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };
const STATE = { 'signed-in': 'Signed in', 'signed-out': 'Signed out', unknown: 'Unknown' };

export function SignIns({ machine, sample }: { machine: string; sample?: Account[] }) {
  const [list, setList] = useState<Account[]>();
  const [me, setMe] = useState<Me>();
  const [need, setNeed] = useState(false);
  const [error, setError] = useState('');
  const gone = useRef<AbortController>(undefined);
  useEffect(() => {
    gone.current = new AbortController();
    return () => gone.current?.abort();
  }, []);

  const load = useCallback(async () => {
    const { signal } = gone.current!;
    setError('');
    setNeed(false);
    try {
      if (sample) return setList(sample);
      const who = await whoAmI();
      if (signal.aborted) return;
      if (!who) return setNeed(true);
      setMe(who);
      const now = await accounts(who, machine, signal);
      if (!signal.aborted) setList(now);
    } catch (err) {
      if (!signal.aborted) setError((err as Error).message);
    }
  }, [machine, sample]);

  return (
    <details className="signs" onToggle={(e) => e.currentTarget.open && !list && void load()}>
      <summary className="link sm"><Icon name="key" />Accounts<Icon name="chevron" className="icon go" /></summary>
      {need ? <LetIn done={load} /> : error ? (
        <p className="alert" role="alert">{error} <button type="button" className="link" onClick={load}>Try again</button></p>
      ) : !list ? <p className="faint" role="status">Asking the machine…</p> : !list.length ? <p className="faint">No Claude Code or Codex accounts there.</p> : (
        <ul>{list.map((a) => <Row key={`${a.agent}/${a.account}`} a={a} machine={machine} me={me} done={load} />)}</ul>
      )}
    </details>
  );
}

/** One account. Without `me` it is sample data, and nothing is sent. */
function Row({ a, machine, me, done }: { a: Account; machine: string; me?: Me; done: () => Promise<void> }) {
  const [step, setStep] = useState<'' | 'starting' | 'open' | 'checking' | 'worked'>('');
  const [link, setLink] = useState<SignIn>();
  const [error, setError] = useState('');
  const run = useRef<AbortController>(undefined);
  useEffect(() => () => run.current?.abort(), []);

  const start = async () => {
    run.current?.abort();
    const { signal } = (run.current = new AbortController());
    setError('');
    setLink(undefined);
    setStep('starting');
    try {
      const paste = a.agent === 'claude';
      const s = me ? await signIn(me, machine, a, signal) : { login: '', url: 'https://example.com', paste, code: paste ? undefined : 'ABCD-12345' };
      if (signal.aborted) return;
      setLink(s);
      setStep('open');
      if (!me) return;
      await signedIn(me, s, signal);
      if (signal.aborted) return;
      setStep('worked');
      await done();
    } catch (err) {
      if (signal.aborted) return;
      setStep('');
      setError((err as Error).message);
    }
  };
  const give = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const code = String(new FormData(e.currentTarget).get('code')).trim();
    if (!code) return;
    const { signal } = run.current!;
    setError('');
    setStep('checking');
    if (!me) return setStep('worked');
    try {
      await giveCode(me, machine, a, code, signal);
    } catch (err) {
      // Its end, if the machine told it first, says more.
      if (signal.aborted) return;
      setStep((now) => (now === 'checking' ? 'open' : now));
      setError((err as Error).message);
    }
  };
  const cancel = () => {
    run.current?.abort();
    setStep('');
    setLink(undefined);
  };

  const waiting = link && (step === 'open' || step === 'checking');
  return (
    <li>
      <div className="grow">
        <p className="t">{AGENT[a.agent] ?? a.agent} <span className="faint">{a.account}</span></p>
        <p className="m"><span className={`dot${step === 'worked' || a.state === 'signed-in' ? ' s-work' : a.state === 'signed-out' ? ' s-you' : ''}`} /> {step === 'worked' ? 'Signed in just now' : STATE[a.state]}{a.email && `, ${a.email}`}{a.state === 'unknown' && a.detail && `: ${a.detail}`}</p>
      </div>
      {waiting ? <button type="button" className="button sm" onClick={cancel}>Cancel</button>
        : <button type="button" className="button sm" onClick={start} disabled={step === 'starting'}>{step === 'starting' ? 'Starting…' : a.state === 'signed-out' ? 'Sign in' : 'Sign in again'}</button>}
      {waiting && (
        <div className="sign-steps">
          {link.code && <p>Copy this code: <code className="mono">{link.code}</code> <CopyButton text={link.code} className="button sm icon-btn" iconOnly /></p>}
          <p><a href={link.url} target="_blank" rel="noreferrer" className="button primary sm">Open the sign-in page <Icon name="external" /></a></p>
          {link.paste ? (
            <form onSubmit={give}>
              <label htmlFor={`code-${machine}-${a.account}`}>Sign in with the account it should use, then paste the code that page shows</label>
              <div className="live-row">
                <input id={`code-${machine}-${a.account}`} name="code" className="input mono" autoComplete="off" autoCapitalize="none" spellCheck={false} required />
                <button className="button primary" disabled={step === 'checking'}>{step === 'checking' ? 'Checking…' : 'Finish'}</button>
              </div>
            </form>
          ) : <p className="faint" role="status">Sign in with the account it should use and enter the code there. This page shows when it has worked.</p>}
        </div>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
    </li>
  );
}
