'use client';

import { useState, type FormEvent } from 'react';
import { letIn } from '@/lib/live';
import { Command } from './copy';

/** Before this browser may message or open a session: a code from one of the person's machines, once. */
export function LetIn({ done }: { done: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await letIn(String(new FormData(e.currentTarget).get('code')));
      done();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form className="live-card" onSubmit={submit}>
      <h2>Let this browser in</h2>
      <p>From here you can steer your sessions, so one of your machines has to agree first. In a terminal on any of them, run:</p>
      <Command text="sf machines add --browser" />
      <label htmlFor="browser-code">Then type the code it shows</label>
      <div className="live-row">
        <input id="browser-code" name="code" className="input mono" placeholder="XXXX-XXXX-XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} required autoFocus />
        <button className="button primary" disabled={busy}>{busy ? 'Checking…' : 'Let it in'}</button>
      </div>
      {error && <p className="alert" role="alert">{error}</p>}
      <p className="faint">Once per browser. You can remove it in Settings.</p>
    </form>
  );
}
