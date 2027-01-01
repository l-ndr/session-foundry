import type { Metadata } from 'next';
import { Form, Link } from '@/components/link';
import { Empty, kept, PageHead, projects } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Trash } from '@/components/here';
import { SessionRow } from '@/components/session-row';
import { LOCAL } from '@/lib/local';
import { sf, sfOr } from '@/lib/sf';
import { myMachines } from '@/lib/team';

export const metadata: Metadata = { title: 'Sessions' };

// Finding a session: by anything said in it (sf search, keywords and
// meaning), by machine, or by when it was last active.

const DAY = 24 * 3600_000;

export default kept(async function All({ searchParams }: { searchParams: Promise<{ q?: string; on?: string; before?: string }> }) {
  const { q: typed, on, before } = await searchParams;
  const q = typed?.trim();
  const machines = LOCAL ? [] : await myMachines();
  const link = (p: Record<string, string | undefined>) => {
    const s = new URLSearchParams(Object.entries(p).filter((e): e is [string, string] => Boolean(e[1]))).toString();
    return s ? `/app/all?${s}` : '/app/all';
  };

  let body: React.ReactNode;
  let next: string | undefined;
  if (q) {
    const found = await sfOr('search', { text: q, n: 30, ...(on && { on }) });
    body = 'error' in found ? <p className="alert">{found.error}</p> : found.hits.length ? (
      <section className="part">
        <h2>Found <span>{found.hits.length}</span></h2>
        <div className="rows">{found.hits.map((h) => <SessionRow key={h.session.id} s={h.session} said={h.snippet} find={q} />)}</div>
      </section>
    ) : (
      <Empty title={`Nothing about “${q}”`} icon="find"><p>Search covers what you typed and what agents replied. Try fewer or other words.</p></Empty>
    );
  } else {
    const page = await sf('ls', { n: 100, on, before });
    const list = page.sessions;
    next = page.next;
    const age = (iso: string) => Date.now() - Date.parse(iso);
    const parts = [
      ['Last 24 hours', list.filter((s) => age(s.updated_at) < DAY)],
      ['Last 7 days', list.filter((s) => age(s.updated_at) >= DAY && age(s.updated_at) < 7 * DAY)],
      ['Earlier', list.filter((s) => age(s.updated_at) >= 7 * DAY)],
    ] as const;
    body = list.length ? parts.filter(([, l]) => l.length).map(([name, l]) => (
      <section key={name} className="part">
        <h2>{name}</h2>
        <div className="rows">{l.map((s) => <SessionRow key={s.id} s={s} />)}</div>
      </section>
    )) : <Empty title={on ? `No sessions on ${on} yet` : 'No sessions yet'}><p>Start Claude Code or Codex there, and it shows up here within a minute.</p></Empty>;
  }

  return (
    <>
      <PageHead title={<>Find a <em>session.</em></>}>{(await projects()).projects.length > 0 && <Link href="/app/projects" className="button">By project</Link>}</PageHead>
      <div className="finder">
        <Form className="search" role="search" action="/app/all">
          <Icon name="find" />
          <label htmlFor="q" className="sr">Search sessions</label>
          <input id="q" name="q" type="search" dir="auto" defaultValue={q} key={q} placeholder="Anything you or the agent said" className="input" enterKeyHint="search" />
          {on && <input type="hidden" name="on" value={on} />}
        </Form>
        {machines.length > 1 && (
          <nav className="chips" aria-label="Machine">
            <Link href={link({ q })} className="chip" aria-current={!on}>All</Link>
            {machines.map((m) => <Link key={m.id} href={link({ q, on: m.name })} className="chip" aria-current={on === m.name}>{m.name}</Link>)}
          </nav>
        )}
      </div>
      {body}
      {LOCAL && !q && <Trash />}
      {next && <Link className="button" href={link({ on, before: next })}>Older sessions <Icon name="arrow" /></Link>}
    </>
  );
});
