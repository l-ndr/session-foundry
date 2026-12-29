import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { AccessMap } from '@/components/access-map';
import { Empty, kept } from '@/components/dash';
import { Icon } from '@/components/icons';
import { TeamHead } from '@/components/team';
import { graph, lineage } from '@/lib/access';
import { me } from '@/lib/sf';
import { accessIn, myTeams, teamOf } from '@/lib/team';

export const metadata: Metadata = { title: 'Access' };

// Who can access what: everyone in the team for those who manage it, and
// one's own reach for the rest. Only to look at; People and Shared change it.

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const count = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

export default kept(async function AccessPage({ params }: { params: Promise<{ team: string }> }) {
  const { team: name } = await params;
  const [team, { teams }, { email }, access] = await Promise.all([teamOf(name), myTeams(), me(), accessIn(name)]);
  const roles = (who: string) => [...new Set(team.grants.filter((g) => g.who === `user:${who}` && g.on === 'team').map((g) => g.role))];
  const base = team.base_role === 'none' ? 'No team-wide role' : team.base_role;
  // In the order they joined, so nobody's colour changes when someone new comes.
  const joined = team.members?.filter((m) => m.joined).toSorted((a, b) => a.joined!.localeCompare(b.joined!)).map((m) => m.email) ?? [email];
  // Groups come only to those who see everyone; a lead is whoever may manage that group.
  const groups = (team.groups ?? []).map((g) => ({ ...g, leads: team.grants.filter((x) => x.on === `group:${g.name}` && x.role === 'GroupAdmin' && x.who.startsWith('user:')).map((x) => x.who.slice(5)) }));
  const inGroups = (who: string) => team.members?.find((m) => m.email === who)?.groups ?? [];
  const within = Object.fromEntries([...joined.map((e) => [e, [...new Set(inGroups(e).flatMap((g) => lineage(groups, g)))].map((g) => `group:${g}`)] as const),
    ...groups.map((g) => [`group:${g.name}`, lineage(groups, g.name).slice(1).map((x) => `group:${x}`)] as const)]);
  const { nodes, lines } = graph(access, joined.map((e) => ({ email: e, note: roles(e).join(', ') || base, roles: roles(e), groups: inGroups(e) })), groups,
    (f, n) => {
      // Only who reads the whole team is told how many sessions a project has.
      const none = team.full && !team.projects.find((p) => p.name === f.project)?.sessions ? 'No sessions yet' : 'None you can see';
      return [n ? count(n) : none, f.project !== f.folder && f.project].filter(Boolean).join(' · ');
    },
    (who, project, as) => {
      const end = team.grants.find((g) => (g.who === `user:${who}` || within[who]?.includes(g.who)) && (g.on === `project:${project}` || g.on === 'team') && g.role === as)?.until;
      return end && day(end);
    });
  const people = nodes.filter((n) => n.kind === 'person');
  const things = nodes.filter((n) => n.kind === 'folder');

  return (
    <>
      <TeamHead team={name} tab="/access" teams={teams.map((t) => t.team)} title={<>Who can access <em>what.</em></>} />
      {!things.length ? (
        <Empty title="Nothing shared yet" icon="team">
          <p>Once the team shares a folder, this shows who can reach its sessions.</p>
          <Link href={`/app/team/${name}/shared`} className="button primary" style={{ marginTop: 8 }}>Choose folders <Icon name="arrow" /></Link>
        </Empty>
      ) : (
        <section className="part" aria-label="Map">
          <AccessMap nodes={nodes} lines={lines} me={email} within={within} />
          <ul className="map-key">
            <li>Each colour is a person: their lines, and their share of each folder&apos;s sessions</li>
            {nodes.some((n) => n.under) && <li>The tree is who manages whom: owners, admins, then groups with their leads</li>}
            <li><svg viewBox="0 0 34 8" aria-hidden="true"><path d="M1 4h32" className="wire see" /></svg>Sees sessions and messages</li>
            <li><svg viewBox="0 0 34 8" aria-hidden="true"><path d="M1 4h32" className="wire read" /></svg>Also reads whole transcripts</li>
            <li><svg viewBox="0 0 34 8" aria-hidden="true"><path d="M1 4h32" className="wire steer" /></svg>Also steers them</li>
          </ul>
          {!team.members && <p className="faint">This is what you can reach. The team&apos;s admins see everyone.</p>}
          {access.more > 0 && <p className="faint">These are the folders with the most sessions. {access.more} more {access.more === 1 ? 'is' : 'are'} not shown.</p>}
          {access.depends && <p className="faint">Some of the team&apos;s rules look at more than the folder, such as the agent or how someone signs in. The map can&apos;t show those.</p>}
          <details className="map-table">
            <summary className="link">As a table</summary>
            <div>
              <table>
                <thead><tr><th scope="col">Who</th><th scope="col">Role</th>{groups.length > 0 && <th scope="col">Groups</th>}{things.map((t) => <th key={t.id} scope="col">{t.name}</th>)}</tr></thead>
                <tbody>{people.map((p) => <tr key={p.id}><th scope="row">{p.id === email ? 'You' : p.name}</th><td>{p.note}</td>{groups.length > 0 && <td>{inGroups(p.id).map((g) => lineage(groups, g).toReversed().join(' › ')).join(', ') || 'None'}</td>}{things.map((t) => <td key={t.id}>{lines.find((l) => l.from === p.id && l.to === t.id)?.says ?? 'No access'}</td>)}</tr>)}</tbody>
              </table>
            </div>
          </details>
        </section>
      )}
    </>
  );
});
