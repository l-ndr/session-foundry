import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { notFound, redirect } from 'next/navigation';
import { kept, PageHead } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Said } from '@/components/team';
import { mayStartTeam, TeamTag } from '@/edition';
import { myMachines, myTeams } from '@/lib/team';
import { makeTeam } from './actions';

export const metadata: Metadata = { title: 'Team' };

// The way in: to the team you are in, to an invite, or to making the first one.

export default kept(async function TeamHome({ searchParams }: { searchParams: Promise<{ error?: string; done?: string }> }) {
  const q = await searchParams;
  const [{ teams, invites }, mayStart, machines] = await Promise.all([myTeams(), mayStartTeam(), myMachines()]);
  if (invites.length && !q.done) redirect(`/app/join/${invites[0].team}`);
  if (teams.length && !q.error) redirect(`/app/team/${teams[0].team}`);
  if (!teams.length && !mayStart && !q.done) notFound();
  return (
    <>
      <PageHead title={mayStart ? <>Start a <em>team.</em></> : 'Team'} sub={<>See what everyone&apos;s agents are on. <TeamTag /></>} />
      <Said q={q} />
      {!mayStart ? null : machines.length ? (
        <form action={makeTeam} className="card stack team-new">
          <label htmlFor="name" className="h3">Team name</label>
          <div className="inline"><input id="name" name="name" className="input" required maxLength={40} placeholder="acme" autoComplete="organization" /><button className="button primary">Make the team <Icon name="arrow" /></button></div>
          <p>Next you choose which folders the team shares, and invite people. Everything else you do stays yours alone.</p>
        </form>
      ) : (
        <div className="card soft stack team-new">
          <h2 className="h3">Connect a machine first</h2>
          <p>A team shares sessions, and those come from your machines.</p>
          <div><Link href="/app/machines/add" className="button primary">Add a machine <Icon name="arrow" /></Link></div>
        </div>
      )}
    </>
  );
});
