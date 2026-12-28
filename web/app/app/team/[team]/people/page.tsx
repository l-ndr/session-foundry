import type { Metadata } from 'next';
import { CopyButton } from '@/components/copy';
import { kept } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Face, Said, TeamHead } from '@/components/team';
import { origin } from '@/app/login/actions';
import { invitation } from '@/edition';
import { REPO } from '@/lib/join';
import { personName } from '@/lib/overlap';
import { me } from '@/lib/sf';
import { mayIn, myTeams, teamOf } from '@/lib/team';
import { grant, invite, leave, removeMember, setRole, takeBack } from '../../actions';

export const metadata: Metadata = { title: 'People' };

// Who is in the team and what each may do. One role for the whole team, and
// more on one project where it is needed, for a while or for good. Groups,
// custom roles and guardrails stay with sf permission.

const SAYS: Record<string, string> = {
  Owner: 'Everything, and may remove the team',
  Admin: 'Invites people and manages access',
  Member: 'Reads whole transcripts and documents too',
  Viewer: 'Sees sessions and their messages',
};
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

export default kept(async function People({ params, searchParams }: { params: Promise<{ team: string }>; searchParams: Promise<{ error?: string; done?: string }> }) {
  const [{ team: name }, q] = await Promise.all([params, searchParams]);
  const [team, { teams }, { email }, may, site] = await Promise.all([teamOf(name), myTeams(), me(), mayIn(name), origin()]);
  const owner = teams.find((t) => t.team === name)?.roles?.includes('Owner');
  const base = team.base_role === 'none' ? 'No access' : team.base_role;
  const members = team.members ?? [{ email, joined: 'yes', groups: null }];
  const joined = members.filter((m) => m.joined);
  const invited = members.filter((m) => !m.joined);
  const onTeam = (who: string) => team.grants.filter((g) => g.who === `user:${who}` && g.on === 'team').map((g) => g.role);
  // A role is offered only where this person could give it.
  const roles = team.roles.filter((r) => !['GroupAdmin', 'Billing', team.base_role].includes(r.name) && (r.name !== 'Owner' || owner)).toReversed();
  const more = team.grants.filter((g) => g.on !== 'team' || g.who.startsWith('group:'));
  const Hidden = (p: Record<string, string>) => Object.entries({ team: name, ...p }).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);
  const pick = (id: string, now = '') => (
    <select name="role" id={id} className="input" defaultValue={now}>
      <option value="">{base}, like everyone</option>
      {roles.map((r) => <option key={r.name} value={r.name}>{r.name}{SAYS[r.name] ? `: ${SAYS[r.name].toLowerCase()}` : ''}</option>)}
    </select>
  );

  return (
    <>
      <TeamHead team={name} tab="/people" teams={teams.map((t) => t.team)} title={team.members ? <>{joined.length} {joined.length === 1 ? 'person' : 'people'}<em>.</em></> : 'People'} />
      <Said q={q} />

      {may.people && (
        <form action={invite} className="card invite">
          <Hidden />
          <div><label htmlFor="email" className="h3">Invite someone</label><p>They join with this address, then see the shared sessions.</p></div>
          <input id="email" name="email" type="email" required className="input" placeholder={`name@${team.invite_domain ?? 'example.com'}`} autoComplete="off" />
          <label htmlFor="invite-role" className="sr">Role</label>{pick('invite-role')}
          <button className="button primary">Invite <Icon name="arrow" /></button>
        </form>
      )}

      {invited.length > 0 && (
        <section className="part">
          <h2>Invited <span>{invited.length}</span></h2>
          <div className="people">
            {invited.map((m) => (
              <div key={m.email} className="who-row">
                <Face email={m.email} />
                <div className="grow"><div className="t">{m.email}</div><div className="m">Has not joined yet{onTeam(m.email).length > 0 && `, will be ${onTeam(m.email).join(', ')}`}</div></div>
                <div className="set-do">
                  <CopyButton {...invitation(name, m.email, site).copy} className="button sm" />
                  <a className="button sm" href={`mailto:${encodeURIComponent(m.email)}?subject=${encodeURIComponent(`Join ${name} on Session Foundry`)}&body=${encodeURIComponent(`I've invited you to ${name}, where we can see what each other's coding agents are working on.\n\n${invitation(name, m.email, site).mail}`)}`}><Icon name="mail" />Email it</a>
                  {may.people && <form action={removeMember}><Hidden who={m.email} /><button className="button sm">Cancel</button></form>}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="part">
        <h2>In the team</h2>
        {!team.members && <p className="faint">The team&apos;s admins see everyone and what each may do. This is you.</p>}
        <div className="people">
          {joined.map((m) => {
            const mine = m.email === email;
            const has = onTeam(m.email);
            const role = has[0] ?? '';
            // Only an Owner changes another Owner.
            const edit = !mine && may.people && (owner || !has.includes('Owner'));
            return (
              <div key={m.email} className="who-row">
                <Face email={m.email} />
                <div className="grow"><div className="t">{mine ? 'You' : personName(m.email)}</div><div className="m">{[m.email, ...(m.groups ?? [])].join(' · ')}</div></div>
                <span className="role" title={SAYS[has[0] ?? team.base_role]}>{has.join(', ') || base}</span>
                {(edit || mine) && (
                  <details className="edit">
                    <summary className="button sm">{mine ? 'Leave' : 'Change'}</summary>
                    {mine ? (
                      <form action={leave}><Hidden /><p>Your sessions become yours alone again, and you stop seeing theirs.</p><button className="button sm">Leave {name}</button></form>
                    ) : (
                      <>
                        <form action={setRole} className="inline"><Hidden who={m.email} /><label className="sr" htmlFor={`r-${m.email}`}>Role for {m.email}</label>{pick(`r-${m.email}`, role)}<button className="button sm primary">Save</button></form>
                        <form action={removeMember} className="inline"><Hidden who={m.email} /><p>Or take them out of the team, with all their access.</p><button className="button sm">Remove {personName(m.email)}</button></form>
                      </>
                    )}
                  </details>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {(may.people && team.projects.length > 0 || more.length > 0) && (
        <section className="part">
          <h2>More on one project</h2>
          <div className="people">
            {more.map((g) => (
              <div key={g.who + g.role + g.on} className="who-row">
                <div className="grow"><div className="t">{g.who.startsWith('user:') ? personName(g.who.slice(5)) : g.who.slice(6)}</div><div className="m">{g.role} on {g.on.replace(/^\w+:/, '')}{g.until && ` until ${day(g.until)}`}</div></div>
                {may.people && g.who !== `user:${email}` && <form action={takeBack}><Hidden who={g.who.replace(/^user:/, '')} role={g.role} on={g.on} /><button className="button sm">Take back</button></form>}
              </div>
            ))}
            {may.people && team.projects.length > 0 && joined.length + invited.length > 1 && (
              <details className="who-row edit">
                <summary className="link">Give someone more on a project</summary>
                <form action={grant} className="give">
                  <Hidden />
                  <label>Who<select name="who" className="input">{members.filter((m) => m.email !== email).map((m) => <option key={m.email}>{m.email}</option>)}{team.groups?.map((g) => <option key={g.name} value={`group:${g.name}`}>{g.name} (group)</option>)}</select></label>
                  <label>May<select name="role" className="input">{roles.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}</select></label>
                  <label>On<select name="on" className="input">{team.projects.map((p) => <option key={p.name} value={`project:${p.name}`}>{p.name}</option>)}</select></label>
                  <label>For<select name="days" className="input"><option value="7">7 days</option><option value="30">30 days</option><option value="0">As long as they are here</option></select></label>
                  <button className="button sm primary">Give it</button>
                </form>
              </details>
            )}
          </div>
        </section>
      )}
      <p className="faint">Groups, your own roles, rules that deny and the log of every change are in <a className="link sm" href={`${REPO}/blob/main/docs/teams.md`}>sf permission <Icon name="external" /></a></p>
    </>
  );
});
