import { Link } from './link';
import { PageHead } from './dash';
import { TeamTag } from '@/edition';
import { hueOf } from '@/lib/access';
import { personName } from '@/lib/overlap';

// What the Team pages share: the head with its tabs, a person's mark, and
// what came of the last change.

const DONE: Record<string, string> = {
  made: 'Your team is ready. Add the folders you share, then invite people.',
  joined: 'You are in. This is what everyone is on.',
  invited: 'Invited for 7 days. We don\'t send an email yet, so send it to them yourself, from the list below.',
  removed: 'Removed. Their access is gone and their sessions are theirs alone again.',
  left: 'Done. You are not in that team.',
  saved: 'Saved.',
};

export function Said({ q }: { q: { error?: string; done?: string } }) {
  if (q.error) return <p role="alert" className="alert">{q.error}</p>;
  return q.done && DONE[q.done] ? <p role="status" className="card soft green" style={{ fontWeight: 520 }}>{DONE[q.done]}</p> : null;
}

export function TeamHead({ team, tab, teams, title }: { team: string; tab: '' | '/people' | '/access' | '/shared'; teams: string[]; title: React.ReactNode }) {
  const at = `/app/team/${team}`;
  return (
    <>
      <PageHead title={title} sub={<>{team} <TeamTag /></>} />
      <div className="team-bar">
        <nav className="tabs" aria-label="Team">
          {([['', 'Work'], ['/people', 'People'], ['/access', 'Access'], ['/shared', 'Shared']] as const).map(([to, name]) => (
            <Link key={to} href={at + to} aria-current={to === tab ? 'page' : undefined}>{name}</Link>
          ))}
        </nav>
        {teams.length > 1 && <nav className="chips" aria-label="Other teams">{teams.map((t) => <Link key={t} href={`/app/team/${t}${tab}`} className="chip" aria-current={t === team}>{t}</Link>)}</nav>}
      </div>
    </>
  );
}

export function Face({ email }: { email: string }) {
  return <span className={`face f${hueOf(email)}`} aria-hidden="true">{personName(email).charAt(0)}</span>;
}
