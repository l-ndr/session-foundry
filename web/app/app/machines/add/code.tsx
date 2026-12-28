'use client';

import { useActionState } from 'react';
import { Command } from '@/components/copy';
import { getCode, type Code } from './actions';

/** A code for one machine, made when asked for: it is good for 10 minutes, and shown only here. */
export function MachineCode() {
  const [made, act, busy] = useActionState<Code>(getCode, {});
  return (
    <form action={act} className="stack" style={{ '--gap': '8px' } as React.CSSProperties}>
      {made.code && <Command text={made.code} prompt={false} />}
      {made.until && <p role="status" style={{ fontSize: 14 }}>Works once, until {new Date(made.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Whoever types it is signed in as you, so keep it out of chats.</p>}
      {made.error && <p role="alert" className="alert">{made.error}</p>}
      <div><button className={made.code ? 'button sm' : 'button primary'} disabled={busy}>{busy ? 'Making…' : made.code ? 'Get another code' : 'Get a code'}</button></div>
    </form>
  );
}
