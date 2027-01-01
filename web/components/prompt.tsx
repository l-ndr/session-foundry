'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { upper } from '@/lib/format';
import { asksNow, decide, whereIs, whoAmI, type Asked } from '@/lib/live';
import { Asks } from './asks';
import { LetIn } from './let-in';

/** The demo's prompt. */
const made = (text: string): Asked => ({ request: '', what: 'approval', text });

/**
 * The prompt a waiting session shows, to allow or refuse here. The machine says what it is; for a question in
 * the conversation there is none, and the box answers it. `later`: a list of them asks no machine until it is pressed.
 */
export function Prompt({ session, agent, sample, later }: { session: string; agent: string; sample?: string; later?: boolean }) {
  const [now, setNow] = useState<Asked | 'code' | 'let-in' | 'none' | 'attach' | 'done' | 'later' | 'asking' | 'nothing'>(later ? 'later' : sample ? made(sample) : 'none');
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState('');
  const gone = useRef<AbortController>(undefined);
  const look = useCallback(async () => {
    const { signal } = gone.current!;
    try {
      const me = await whoAmI();
      const asked = me && await asksNow(me, await whereIs(session), signal);
      if (!signal.aborted) setNow((was) => (me ? asked ?? (was === 'done' ? 'done' : later ? 'nothing' : 'none') : later ? 'let-in' : 'code'));
    } catch {
      // Asleep, or its sf is older: the screen still answers it.
      if (!signal.aborted) setNow('attach');
    }
  }, [session, later]);
  useEffect(() => {
    gone.current = new AbortController();
    if (sample === undefined && !later) void look();
    return () => gone.current?.abort();
  }, [look, sample, later]);
  // One step allowed often leads to the next prompt, which the provider hears of only within a minute.
  useEffect(() => {
    if (now !== 'done' || sample !== undefined) return;
    const t = setTimeout(() => void look(), 5000);
    return () => clearTimeout(t);
  }, [now, look, sample]);

  if (now === 'none') return null;
  if (now === 'later') return <p className="faint">If it is asking for permission, <button type="button" className="link" onClick={() => { if (sample) return setNow(made(sample)); setNow('asking'); void look(); }}>allow or refuse it here</button>.</p>;
  if (now === 'asking') return <p className="faint" role="status">Asking its machine…</p>;
  if (now === 'nothing') return <p className="faint" role="status">It shows no prompt now, so write your answer below.</p>;
  if (now === 'code') return <p className="faint">If it is asking for permission, <button type="button" className="link" onClick={() => setNow('let-in')}>answer it here</button>.</p>;
  if (now === 'let-in') return <div className="ask-in"><LetIn done={() => void look()} /></div>;
  if (now === 'attach') return <p className="faint">If it is asking for permission, attach and allow it there.</p>;
  if (now === 'done') return <p className="faint answered" role="status">Answered. {agent} goes on.</p>;
  return (
    <Asks waiting={now} busy={busy} bad={bad && <p className="bad" role="alert">{bad}</p>} decide={(d) => {
      if (sample !== undefined) return setNow('done');
      setBusy(true);
      setBad('');
      (async () => {
        const me = await whoAmI();
        if (!me) return setNow('code');
        await decide(me, await whereIs(session), now, d, gone.current!.signal);
        setNow('done');
      })().catch((err: Error) => setBad(`${upper(err.message)}.`.replace(/\.\.$/, '.'))).finally(() => setBusy(false));
    }} />
  );
}
