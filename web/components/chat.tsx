'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { toldOf } from '@/lib/format';
import { message, notShown, outcome, sentTo, takeBack, whereIs, whoAmI, type Sent } from '@/lib/live';
import type { Me } from '@/lib/wire';
import { Ago } from './ago';
import { Icon } from './icons';
import { LetIn } from './let-in';

// Writing to a session from here, as sf send does from a terminal: the box, and
// what was sent until the session's own transcript has it.

/** A message in the conversation. mine: the words, for one a person wrote. */
export interface Item { key: string; at: number; mine?: string; node: ReactNode }

/** sending: its row is not in yet, so there is nothing to take back. failed: as far as this page knows, it never left. */
type Note = Omit<Sent, 'state'> & { state: Sent['state'] | 'sending' | 'failed' };

export interface SentBox {
  notes: Note[];
  /** Words held back until this browser is let in. */
  held?: string;
  /** move: a session idle in a terminal may leave that, so that the words count as the person's own. */
  send: (words: string, move?: boolean) => void;
  letIn: () => void;
  notNow: () => void;
  cancel: (id: string) => void;
  /** Through this browser's key (lib/live.ts), so there is a screen to attach to as well. */
  far: boolean;
}

/** What became of a message is asked soon at first, then ever less often: a machine that is there answers in a second or two. */
const ASK_MS = 1000;
const SLOW_MS = 15_000;
/** A machine that has not answered by now is asleep or away. */
const LATE_MS = 75_000;

/**
 * Messages sent from this browser that the transcript doesn't show. Most turn up
 * there as the person's own and leave this list; one passed on inside a terminal
 * session never does, so it stays, in its place by time. Without items there is
 * no conversation to put them in: then only what still waits comes back.
 * `by`: another way to give a message, which ends with what became of it (the local provider's own, and the sample's).
 */
export function useSent(session: string, items: Pick<Item, 'at' | 'mine'>[] | undefined, by?: (words: string) => Promise<string | undefined>): SentBox {
  const [notes, setNotes] = useState<Note[]>([]);
  const [held, setHeld] = useState<string>();
  const list = !!items;
  const far = !by;
  const gone = useRef<AbortController>(undefined);
  /**
   * A message that may not have got there, by its words. Sent again, it is the same row (message in live.ts), from
   * the same moment: if the first try did arrive, the conversation shows it from then, and that hides this one.
   */
  const lost = useRef(new Map<string, Pick<Note, 'id' | 'at'>>());
  const put = useCallback((id: string, now: Partial<Note>) => setNotes((l) => l.map((n) => (n.id === id ? { ...n, ...now } : n))), []);

  const follow = useCallback(async (me: Me, id: string, signal: AbortSignal) => {
    for (let wait = ASK_MS; !signal.aborted; wait = Math.min(wait * 1.5, SLOW_MS)) {
      const now = await outcome(me, id).catch(() => undefined); // a dropped connection: asked again
      if (signal.aborted) return;
      if (now) return put(id, now);
      await new Promise((ok) => setTimeout(ok, wait));
    }
  }, [put]);

  useEffect(() => {
    const { signal } = (gone.current = new AbortController());
    // What was sent before this page was opened. Only a nicety, so it fails quietly.
    if (far) (async () => {
      const me = await whoAmI();
      if (!me) return;
      const before = (await sentTo(me, await whereIs(session))).filter((n) => n.state === 'waiting' || (list && n.state === 'taken'));
      if (signal.aborted) return;
      setNotes((l) => [...before.filter((b) => !l.some((n) => n.id === b.id)), ...l]);
      for (const n of before) if (n.state === 'waiting') void follow(me, n.id, signal);
    })().catch(() => {});
    return () => gone.current?.abort();
  }, [session, far, list, follow]);

  const send = (words: string, move = false) => {
    const signal = gone.current!.signal;
    const { id, at } = lost.current.get(words) ?? { id: crypto.randomUUID(), at: Date.now() };
    lost.current.delete(words);
    setHeld(undefined);
    setNotes((l) => [...l.filter((n) => !(n.state === 'failed' && n.text === words)), { id, text: words, at, state: 'sending' }]);
    (async () => {
      if (by) return put(id, { state: 'taken', says: await by(words) });
      const me = await whoAmI();
      if (!me) {
        setNotes((l) => l.filter((n) => n.id !== id));
        return setHeld(words);
      }
      await message(me, await whereIs(session), words, id, move);
      put(id, { state: 'waiting' });
      await follow(me, id, signal);
    })().catch((err: Error) => {
      lost.current.set(words, { id, at });
      put(id, { state: 'failed', says: err.message });
    });
  };

  const cancel = useCallback((id: string) => {
    void takeBack(id).then((back) => back && setNotes((l) => l.filter((n) => n.id !== id)), () => {});
  }, []);

  return { notes: notShown(notes, items ?? []), held, send, letIn: () => held && send(held), notNow: () => setHeld(undefined), cancel, far };
}

/** The sample's way to give a message: to nobody. */
export const pretend = async () => {
  await new Promise((ok) => setTimeout(ok, 900));
  return 'sent';
};

/** The conversation, with what was just sent in its place by time. */
export function Talk({ items, sent, machine, offline, more, working }: { items: Item[]; sent: SentBox; machine: string; offline: boolean; more?: ReactNode; working?: ReactNode }) {
  const all = [
    ...items,
    ...sent.notes.map((n) => ({ key: n.id, at: n.at, node: <li key={n.id} className={`mine ${n.state}`}><div className="text" dir="auto">{n.text}</div><Fate n={n} sent={sent} machine={machine} offline={offline} /></li> })),
  ].toSorted((a, b) => a.at - b.at);
  return <ol className="talk">{more}{all.map((i) => i.node)}{working || (
    <Soon sent={sent} heard={items.findLast((i) => i.mine === undefined)?.at}>
      <li className="theirs now" role="status"><span /><div className="doing-now"><i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" /><span>{sent.far ? 'Its reply shows here within 5 minutes. Attach shows it now.' : 'Its reply shows here in a moment.'}</span></div></li>
    </Soon>
  )}</ol>;
}

/** Every reply is uploaded within this long (sf's WORK_EVERY_MS, and a minute to get there); after that the page has it, or there is none. */
const SOON_MS = 6 * 60_000;

/** After a message was taken, until its machine reports what came of it: the page would look as if nothing happened. `heard`: when the agent last said something. */
export function Soon({ sent, heard = 0, children }: { sent: SentBox; heard?: number; children: ReactNode }) {
  const last = sent.notes.findLast((n) => n.state === 'taken' && n.at > heard && !/^(held|queued):/.test(n.says ?? ''));
  const [over, setOver] = useState<string>();
  useEffect(() => {
    if (!last) return;
    const t = setTimeout(() => setOver(last.id), Math.max(0, last.at + SOON_MS - Date.now()));
    return () => clearTimeout(t);
  }, [last?.id, last?.at]);
  return last && last.id !== over ? children : null;
}

/** What became of a message, under it. */
export function Fate({ n, sent, machine, offline }: { n: Note; sent: SentBox; machine: string; offline: boolean }) {
  // Counts up to "waiting for that machine" by itself.
  const [late, setLate] = useState(false);
  const open = n.state === 'sending' || n.state === 'waiting';
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => setLate(true), Math.max(0, n.at + LATE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [open, n.at]);
  if (open) {
    const away = offline || late;
    return (
      <div className="said-by" role="status">
        {away ? `Waiting for ${machine} to come back` : 'Sending'}
        {away && n.state === 'waiting' && <button type="button" className="link" onClick={() => sent.cancel(n.id)}>Take it back</button>}
      </div>
    );
  }
  if (n.state !== 'taken') return <div className="said-by bad" role="alert">Not delivered: {n.says ?? 'no reason given'} <button type="button" className="link" onClick={() => sent.send(n.text)}>Try again</button></div>;
  const { text, soft } = toldOf(n.says);
  return (
    <div className="said-by" role="status">
      {text}{Date.now() - n.at > 60_000 && <> · <Ago at={new Date(n.at).toISOString()} /></>}
      {soft && sent.far && '. Claude takes this as a request, not as your approval. '}
      {soft === 'work' && sent.far && 'If it asks for that, answer once it has stopped.'}
      {soft === 'terminal' && sent.far && <><button type="button" className="link" onClick={() => sent.send(n.text, true)}>Send it as my approval</button> It closes in the terminal there and goes on in the background.</>}
    </div>
  );
}

/** What is typed but not sent, kept in this tab: going to look something up, or the session moving on, must not lose it. */
function useDraft(session: string) {
  const key = `draft:${session}`;
  const [words, setWords] = useState('');
  useEffect(() => setWords(sessionStorage.getItem(key) ?? ''), [key]);
  return [words, useCallback((now: string) => {
    setWords(now);
    if (now) sessionStorage.setItem(key, now);
    else sessionStorage.removeItem(key);
  }, [key])] as const;
}

/** The box to write in. Enter sends; on a touch keyboard it is a new line, as in any chat. */
export function Composer({ session, sent, placeholder, children, small }: { session: string; sent: SentBox; placeholder: string; children?: ReactNode; small?: boolean }) {
  const [words, setWords] = useDraft(session);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [words]);
  const go = () => {
    if (!words.trim()) return;
    sent.send(words.trim());
    setWords('');
    field.current?.focus();
  };
  return (
    <>
      {sent.held && <div className="ask-in"><LetIn done={sent.letIn} /><button type="button" className="link sm" onClick={() => { setWords(sent.held!); sent.notNow(); }}>Not now</button></div>}
      <form className={`composer${small ? ' small' : ''}`} hidden={!!sent.held} onSubmit={(e) => { e.preventDefault(); go(); }}>
        <textarea ref={field} rows={1} dir="auto" value={words} aria-label={placeholder} placeholder={placeholder} enterKeyHint={small ? 'send' : undefined}
          onChange={(e) => setWords(e.target.value)}
          onKeyDown={(e) => {
            // Enter that picks a word in an input method is not a send. Safari has ended the composition by then,
            // and only the key code still says so.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229 || (!small && matchMedia('(pointer: coarse)').matches)) return;
            e.preventDefault();
            go();
          }} />
        <div className="tools">{children}<button className="send" disabled={!words.trim()} aria-label="Send" title="Send"><Icon name="up" /></button></div>
      </form>
    </>
  );
}
