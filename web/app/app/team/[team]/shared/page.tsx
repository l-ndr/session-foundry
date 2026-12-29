import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { kept } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Said, TeamHead } from '@/components/team';
import { shellWord } from '@/lib/format';
import { personName } from '@/lib/overlap';
import { me } from '@/lib/sf';
import { mayIn, myMachines, myTeams, teamOf } from '@/lib/team';
import { putProject, removeProject, shareMachine, shareSession, unshareMachine } from '../../actions';

export const metadata: Metadata = { title: 'Shared' };

// What the team sees of each person: sessions in the shared folders, all
// of them on a machine its owner links, and those shared one by one. Nothing else ever leaves them.
// What teammates may do on a linked machine is only offered here. The machine
// takes their commands once its owner ran sf team put machine, which
// needs their keys, so the page gives that command and never says it is on.

export default kept(async function Shared({ params, searchParams }: { params: Promise<{ team: string }>; searchParams: Promise<{ error?: string; done?: string }> }) {
  const [{ team: name }, q] = await Promise.all([params, searchParams]);
  const [team, { teams }, machines, may, { email }] = await Promise.all([teamOf(name), myTeams(), myMachines(), mayIn(name), me()]);
  const linked = (m: { name: string }) => team.machines.find((x) => x.owner === email && x.name === m.name);
  const theirs = team.machines.filter((m) => m.owner !== email);
  const Hidden = (p: Record<string, string>) => Object.entries({ team: name, ...p }).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);

  return (
    <>
      <TeamHead team={name} tab="/shared" teams={teams.map((t) => t.team)} title={<>What you <em>share.</em></>} />
      <Said q={q} />

      <section className="set">
        <h2 className="doc-title">Folders</h2>
        <div>
          <p className="lead-in">When anyone in the team works in one of these, the session is the team&apos;s. In any other folder it stays theirs alone.</p>
          {team.projects.map((p) => (
            <div key={p.name} className="set-row">
              <div><h3>{p.name}</h3><p>{[...p.repos.map((r) => <code key={r}>{r}</code>), ...p.machines.map((m) => <span key={`m-${m}`}>on {m}</span>)].flatMap((x, i) => (i ? [', ', x] : [x]))} · {p.sessions} {p.sessions === 1 ? 'session' : 'sessions'}</p></div>
              {may.projects && <details className="edit"><summary className="button sm">Remove</summary><form action={removeProject}><Hidden name={p.name} /><p>Its sessions become each person&apos;s own again.</p><button className="button sm">Stop sharing {p.name}</button></form></details>}
            </div>
          ))}
          {may.projects && (
            <form action={putProject} className="set-row give">
              <Hidden />
              <label>Project<input name="name" className="input" required maxLength={40} placeholder="web" /></label>
              <label className="wide">Folder names, * for any ending<input name="repos" className="input" required maxLength={400} placeholder="web-app, web-*" autoCapitalize="none" spellCheck={false} /></label>
              <button className="button sm primary">Share it</button>
            </form>
          )}
        </div>
      </section>

      <section className="set">
        <h2 className="doc-title">Single sessions</h2>
        <div>
          <p className="lead-in">To share one session from any other folder, open it and choose Share. {team.shared.length ? 'You share these:' : 'You share none this way.'}</p>
          {team.shared.map((s) => (
            <div key={s.session} className="set-row">
              <div><h3><Link href={`/app/s/${encodeURIComponent(s.session)}`}>{s.title || 'Untitled session'}</Link></h3></div>
              <form action={shareSession}><Hidden session={s.session} stop="1" listed="1" /><button className="button sm">Stop sharing</button></form>
            </div>
          ))}
        </div>
      </section>

      <section className="set">
        <h2 className="doc-title">Your machines</h2>
        <div>
          <p className="lead-in">Link a machine and every session on it is the team&apos;s, whatever the folder. Good for a shared build server, not for your own laptop.{!may.machines && ' Linking one takes a role that allows it: ask an Owner or Admin of the team.'}</p>
          {machines.map((m) => {
            const on = linked(m);
            const flags = `${on?.commands ? ' --commands on' : ''}${on?.start ? ' --start on' : ''}`;
            return (
              <div key={m.id} className="set-row machine">
                <div><h3>{m.name}</h3><p>{on ? 'Linked: every session on it is shared' : m.team_id ? 'Linked to another team' : 'Only shared folders'}</p></div>
                {on ? (
                  <>
                    <form action={unshareMachine}><Hidden name={m.name} /><button className="button sm">Unlink</button></form>
                    {may.machines && (
                      <form action={shareMachine} className="allow">
                        <Hidden name={m.name} />
                        <label><input type="checkbox" name="commands" defaultChecked={on.commands} /> Offer teammates with a role that allows it to answer and message its sessions</label>
                        <label><input type="checkbox" name="start" defaultChecked={on.start} /> Offer teammates with a role that allows it to start sessions on it</label>
                        <button className="button sm">Save</button>
                        {flags && <p>This page can only offer it. {m.name} takes their commands once you have run this on one of your own machines, and again after each change here: <code>sf team put machine {shellWord(m.name)}{flags} --team {name}</code></p>}
                      </form>
                    )}
                  </>
                ) : !m.team_id && may.machines && (
                  <details className="edit"><summary className="button sm">Link</summary><form action={shareMachine}><Hidden name={m.name} /><p>The team will see every session on {m.name}, past ones too.</p><button className="button sm primary">Link {m.name}</button></form></details>
                )}
              </div>
            );
          })}
          <div className="set-row"><Link href="/app/machines/add" className="link">Add a machine <Icon name="arrow" /></Link></div>
        </div>
      </section>

      {theirs.length > 0 && (
        <section className="set">
          <h2 className="doc-title">Teammates&apos; machines</h2>
          <div>{theirs.map((m) => (
            <div key={m.owner + m.name} className="set-row"><div><h3>{m.name}</h3><p>{personName(m.owner)}&apos;s. {m.commands && m.start ? 'You may message its sessions and start new ones' : m.commands ? 'You may message its sessions' : m.start ? 'You may start sessions on it' : 'To look at only'}{(m.commands || m.start) && ', if your role allows it and its owner has agreed to that on the machine itself'}</p></div></div>
          ))}</div>
        </section>
      )}
    </>
  );
});
