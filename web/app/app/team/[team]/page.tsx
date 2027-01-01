import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Ago } from '@/components/ago';
import { Chain } from '@/components/chain';
import { Empty, kept, teamSessions } from '@/components/dash';
import { AgentMark } from '@/components/agent-mark';
import { Icon } from '@/components/icons';
import { Face, Said, TeamHead } from '@/components/team';
import { agentName, progressOf, repoOf, stateOf, titleOf } from '@/lib/format';
import { overlaps, personName } from '@/lib/overlap';
import { me, type Session } from '@/lib/sf';
import { myTeams, teamOf } from '@/lib/team';

export const metadata: Metadata = { title: 'Team' };

// Who is on what: where two people's agents may collide first, then each
// person with what their agents are doing now and finished lately.

const LATELY = 2;

export default kept(async function Work({ params, searchParams }: { params: Promise<{ team: string }>; searchParams: Promise<{ error?: string; done?: string; project?: string }> }) {
  const [{ team: name }, q] = await Promise.all([params, searchParams]);
  const [team, { teams }, list, { email }] = await Promise.all([teamOf(name), myTeams(), teamSessions(name, q.project), me()]);
  const who = (s: Session) => s.owner ?? email;
  const active = (s: Session) => stateOf(s).group !== 'done';
  const joined = team.members?.filter((m) => m.joined).map((m) => m.email) ?? [];
  // The busiest first; people with nothing going on come last, and are still there.
  const people = [...new Set([...list.map(who), ...joined])]
    .map((p) => ({ p, live: list.filter((s) => who(s) === p && active(s)), late: list.filter((s) => who(s) === p && !active(s)).slice(0, LATELY) }))
    .sort((a, b) => b.live.length - a.live.length || b.late.length - a.late.length || a.p.localeCompare(b.p));
  const clash = overlaps(list, email);
  const live = people.reduce((n, x) => n + x.live.length, 0);
  const called = (p: string) => (p === email ? 'You' : personName(p));

  return (
    <>
      <TeamHead team={name} tab="" teams={teams.map((t) => t.team)} title={live ? <>{live} {live === 1 ? 'session' : 'sessions'} <em>on the go.</em></> : <>All <em>quiet.</em></>} />
      <Said q={q} />
      {team.projects.length > 1 && (
        <nav className="chips" aria-label="Project">
          <Link href={`/app/team/${name}`} className="chip" aria-current={!q.project}>All</Link>
          {team.projects.map((p) => <Link key={p.name} href={`/app/team/${name}?project=${p.name}`} className="chip" aria-current={q.project === p.name}>{p.name}</Link>)}
        </nav>
      )}

      {clash.length > 0 && (
        <section className="clashes" aria-label="Possible overlaps">
          {clash.map((c) => (
            <div key={c.repo + c.branch} className={`clash${c.branch ? '' : ' mild'}`}>
              <h2 className="h3">{[...new Set(c.sessions.map(who))].map(called).join(' and ')} {c.branch ? 'may be changing the same thing' : `are in ${c.repo} now`}</h2>
              {c.branch && <p>Same branch, <code>{c.branch}</code>, in {c.repo}</p>}
              <ul>{c.sessions.map((s) => <li key={s.id}><Link href={`/app/s/${encodeURIComponent(s.id)}`}><Face email={who(s)} />{titleOf(s)}</Link></li>)}</ul>
            </div>
          ))}
        </section>
      )}

      {!list.length && (
        <Empty title="Nothing shared yet" icon="team">
          <p>{team.projects.length ? 'Sessions show up here once someone works in one of the shared folders.' : 'Choose which folders the team shares. Sessions in them show up here for everyone.'}</p>
          {!team.projects.length && <Link href={`/app/team/${name}/shared`} className="button primary" style={{ marginTop: 8 }}>Choose folders <Icon name="arrow" /></Link>}
        </Empty>
      )}

      {list.length > 0 && people.map(({ p, live, late }) => (
        <section key={p} className="person">
          <header><Face email={p} /><h2 className="h3" title={p}>{called(p)}</h2><span>{live.length ? `${live.length} on the go` : late.length ? '' : 'Nothing lately'}</span></header>
          <div>
            {live.map((s) => {
              const progress = progressOf(s.progress);
              const { group, label } = stateOf(s);
              const waits = group === 'you';
              return (
                <Link key={s.id} href={`/app/s/${encodeURIComponent(s.id)}`} className={`lane-row ${s.agent}${waits ? ' waits' : ''}`}>
                  <span className={`glyph ${s.agent}`} title={agentName(s.agent)}><AgentMark agent={s.agent} /></span>
                  <span className="t">{titleOf(s)}</span>
                  <span className="when">{waits ? 'Waiting' : progress.count ?? <Ago at={s.updated_at} />}</span>
                  {group === 'work' && <Chain {...progress} />}
                  <span className="m">{!waits && <b>{group === 'background' && `${label}: `}{progress.step}</b>}{[repoOf(s.folder), s.branch !== 'HEAD' && s.branch].filter(Boolean).join(' · ')}</span>
                </Link>
              );
            })}
            {late.map((s) => (
              <Link key={s.id} href={`/app/s/${encodeURIComponent(s.id)}`} className="late-row">
                <span className={`glyph ${s.agent}`} title={agentName(s.agent)}><AgentMark agent={s.agent} /></span>
                <span className="t">{titleOf(s)}</span><span className="when"><Ago at={s.updated_at} /></span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </>
  );
});
