'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition, type ReactNode } from 'react';
import { act, deleted, type Deleted, type Did } from '@/app/app/here';
import { ago } from '@/lib/format';
import type { Session, Waiting } from '@/lib/sf';
import { Composer, Talk, useSent, type Item } from './chat';
import { Icon } from './icons';

// The local provider: the page is on the computer the sessions run on, so its buttons run sf's own commands there
// (providers/local/src/machine.ts), with no browser to let in and no screen to attach to.

function useAct() {
  const [busy, start] = useTransition();
  const [bad, setBad] = useState<string>();
  const run = (command: string, given: Record<string, unknown>, then?: (did: Did) => void) => start(async () => {
    setBad(undefined);
    const did = await act(command, given).catch((): Did => ({ error: 'The provider on this computer did not answer.' }));
    if (did.error) setBad(did.error);
    else then?.(did);
  });
  return { busy, run, bad: bad && <p className="bad" role="alert" dir="auto">{bad}</p> };
}

/** How useSent gives a message to a session here. To one that asks a question, it is the answer. */
export const writeHere = (id: string, waiting?: Waiting | null) => async (text: string) => {
  const did = await act('send', { id, text, ...(waiting?.what === 'question' && { request: waiting.request }) });
  if (did.error) throw new Error(did.error);
  return did.says;
};

/** What a session waits on, and the buttons that allow or refuse it. A question is answered in the box below it. */
export function Asks({ id, waiting }: { id: string; waiting: Waiting }) {
  const { busy, run, bad } = useAct();
  const { request } = waiting;
  return (
    <div className="asks" role="group" aria-label="It waits for you">
      <p>{waiting.what === 'approval' ? 'May it do this?' : 'It asks'}</p>
      <pre dir="auto" tabIndex={0}>{waiting.text}</pre>
      {waiting.what === 'approval' && (
        <div className="row">
          <button type="button" className="button sm primary" disabled={busy} onClick={() => run('approve', { id, request })}>Allow</button>
          <button type="button" className="button sm" disabled={busy} onClick={() => run('approve', { id, request, always: true })}>Allow for this session</button>
          <button type="button" className="button sm" disabled={busy} onClick={() => run('deny', { id, request })}>Refuse</button>
        </div>
      )}
      {bad}
    </div>
  );
}

/** The conversation, with a box to write in. */
export function ChatHere({ s, agent, items, more, working }: { s: Session; agent: string; items: Item[]; more?: ReactNode; working?: ReactNode }) {
  const box = useSent(s.id, items, writeHere(s.id, s.waiting));
  const { busy, run, bad } = useAct();
  return (
    <>
      <div className="chat-scroll" tabIndex={0}><Talk items={items} sent={box} machine={s.machine} offline={false} more={more} working={working} /></div>
      <footer>
        {s.waiting && <Asks key={s.waiting.request} id={s.id} waiting={s.waiting} />}
        <Composer sent={box} placeholder={s.waiting?.what === 'question' ? `Answer ${agent}` : `Message ${agent}`}>
          {(working || s.waiting) && <button type="button" className="tool" disabled={busy} title="Interrupt what it is doing" onClick={() => run('stop', { id: s.id })}><Icon name="pause" />Stop</button>}
        </Composer>
        {bad}
      </footer>
    </>
  );
}

export function StartForm({ folders, agents }: { folders: string[]; agents: { value: string; name: string }[] }) {
  const router = useRouter();
  const { busy, run, bad } = useAct();
  return (
    <form className="card start" onSubmit={(e) => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      const [agent, account] = String(f.get('agent')).split('/');
      // yes: whoever sits at this computer knows how busy it is.
      run('new', { agent, ...(account && { account }), dir: f.get('dir'), prompt: f.get('prompt'), yes: true }, ({ id }) => router.push(id ? `/app/s/${encodeURIComponent(id)}` : '/app'));
    }}>
      <label>What should it do?<textarea name="prompt" className="input" rows={5} dir="auto" required autoFocus /></label>
      <label>Folder<input name="dir" className="input" list="folders" required defaultValue={folders[0]} placeholder="/path/to/your/project" autoComplete="off" spellCheck={false} /></label>
      <datalist id="folders">{folders.map((d) => <option key={d} value={d} />)}</datalist>
      <label>Agent<select name="agent" className="input">{agents.map((a) => <option key={a.value} value={a.value}>{a.name}</option>)}</select></label>
      {bad}
      <div><button className="button primary" disabled={busy}>{busy ? 'Starting' : 'Start'}</button></div>
    </form>
  );
}

export function Delete({ id }: { id: string }) {
  const router = useRouter();
  const [sure, setSure] = useState(false);
  const { busy, run, bad } = useAct();
  return (
    <section className="part">
      {sure ? (
        <>
          <p>Delete this session? You can bring it back for 7 days.</p>
          <div className="row">
            <button type="button" className="button sm primary" disabled={busy} onClick={() => run('rm', { id }, () => router.push('/app/all'))}>Delete</button>
            <button type="button" className="button sm" disabled={busy} onClick={() => setSure(false)}>Keep it</button>
          </div>
        </>
      ) : <div><button type="button" className="button sm" onClick={() => setSure(true)}><Icon name="trash" />Delete</button></div>}
      {bad}
    </section>
  );
}

/** Deleted sessions, read once it is opened. */
export function Trash() {
  const [list, setList] = useState<Deleted[]>();
  const { busy, run, bad } = useAct();
  const read = () => void deleted().then(setList, () => setList([]));
  return (
    <details className="part from-terminal" onToggle={(e) => e.currentTarget.open && read()}>
      <summary><h2>Deleted <Icon name="chevron" /></h2></summary>
      {bad}
      {list?.map((t) => (
        <div key={t.id} className="gone">
          <span className="t" dir="auto">{t.title || 'Untitled session'}</span>
          <span className="when">{ago(t.trashedAt)}</span>
          <button type="button" className="button sm" disabled={busy} onClick={() => run('restore', { id: t.id }, read)}>Bring back</button>
        </div>
      ))}
      {list && !list.length && <p className="faint">Nothing. A deleted session stays here for 7 days.</p>}
    </details>
  );
}
