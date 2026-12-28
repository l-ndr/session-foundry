'use client';

import { useActionState } from 'react';
import { Command } from '@/components/copy';
import { makeToken, type Made } from './actions';

/** Make a token; it is shown here once and never again. */
export function NewToken() {
  const [made, act, busy] = useActionState<Made, FormData>(makeToken, {});
  return (
    <div className="stack" style={{ '--gap': '12px' } as React.CSSProperties}>
      <form action={act} className="row" style={{ flexWrap: 'nowrap' }}>
        <label htmlFor="token-name" className="sr">Token name</label>
        <input id="token-name" name="name" required maxLength={60} placeholder="Name it, such as ci-reader" className="input" />
        <button className="button primary" disabled={busy}>{busy ? 'Making…' : 'Make a token'}</button>
      </form>
      {made.error && <p role="alert" className="alert">{made.error}</p>}
      {made.token && (
        <div className="card soft stack" style={{ '--gap': '8px' } as React.CSSProperties}>
          <b style={{ fontSize: 14 }}>“{made.name}” is ready. Copy it now: it is not shown again.</b>
          <Command text={made.token} prompt={false} />
        </div>
      )}
    </div>
  );
}
