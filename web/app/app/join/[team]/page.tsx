import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { kept, PageHead } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Said } from '@/components/team';
import { redirect } from 'next/navigation';
import { signOut } from '@/app/login/actions';
import { JOIN_NOTE } from '@/edition';
import { me } from '@/lib/sf';
import { myMachines, myTeams } from '@/lib/team';
import { join, leave } from '../../team/actions';

export const metadata: Metadata = { title: 'Join a team' };

// Where an invite link leads, after signing in. It says what joining shares
// before anything is shared, and joins only the address that was invited.

export default kept(async function Join({ params, searchParams }: { params: Promise<{ team: string }>; searchParams: Promise<{ error?: string }> }) {
  const [{ team }, q] = await Promise.all([params, searchParams]);
  const [{ teams, invites }, machines, { email }] = await Promise.all([myTeams(), myMachines(), me()]);
  if (teams.some((t) => t.team === team)) redirect(`/app/team/${team}`);
  const invited = invites.find((i) => i.team === team);
  if (!invited) {
    return (
      <>
        <PageHead title="No invite here" />
        <div className="card soft stack team-new">
          <p>You are signed in as <b>{email}</b>, and there is no invite to this team for that address. Invites last 7 days, so it may have ended; ask for a new one, or sign in with the address it was sent to.</p>
          <form action={signOut}><button className="button">Sign out</button></form>
        </div>
      </>
    );
  }
  return (
    <>
      <PageHead title={<>Join <em>{team}.</em></>} sub="See what everyone's agents are on, and where work overlaps." />
      <Said q={q} />
      <div className="card stack team-new">
        <ul className="ticks">
          <li>Your sessions in the team&apos;s shared folders become visible to it, past ones too.</li>
          <li>The team&apos;s Owners and Admins choose those folders, and can change them later. You always see which they are.</li>
          <li>Everything in your other folders stays yours alone.</li>
          <li>You can leave at any time, and your sessions leave with you.</li>
        </ul>
        {machines.length ? (
          <div className="row">
            <form action={join}><input type="hidden" name="team" value={team} /><button className="button primary">Join {team} <Icon name="check" /></button></form>
            <form action={leave}><input type="hidden" name="team" value={team} /><button className="button">No thanks</button></form>
          </div>
        ) : (
          <>
            <p>First connect the computer where your agents run. {JOIN_NOTE}Then come back here to join.</p>
            <div><Link href="/app/machines/add" className="button primary">Add a machine <Icon name="arrow" /></Link></div>
          </>
        )}
        <p className="faint">Signed in as {email}. The invite is good until {new Date(invited.until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}.</p>
      </div>
    </>
  );
});
