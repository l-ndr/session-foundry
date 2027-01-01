import { unstable_rethrow } from 'next/navigation';
import { Logo } from '@/components/logo';
import { SideNav } from '@/components/side-nav';
import { signOut } from '@/app/login/actions';
import { needsMe, personal } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Refresh } from '@/components/refresh';
import { OWN_PROJECT } from '@/edition';
import { DEMO } from '@/lib/demo';
import { stateOf } from '@/lib/format';
import { DOCS } from '@/lib/join';
import { LOCAL } from '@/lib/local';
import { behind as providerBehind, has } from '@/lib/provider';
import type { Session } from '@/lib/sf';
import { teamNav } from '@/lib/team';
import './dashboard.css';

export const dynamic = 'force-dynamic';

// The dashboard's frame: the sidebar, with the sessions that need you or are at work.
// Every page inside reads from the provider as the person signed in.

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // The frame still shows when a read fails, with the sessions it had (SideNav); the page says what went wrong.
  const or = <T,>(x: T) => (e: unknown) => { unstable_rethrow(e); return x; };
  const [list, team, behind, skills] = await Promise.all([
    personal().catch(or(undefined)), LOCAL ? { show: false, invites: 0 } : teamNav().catch(or(undefined)),
    // On someone's own provider, whoever reads this can fix it.
    OWN_PROJECT && !LOCAL && !DEMO ? providerBehind() : undefined,
    DEMO || has('skills').catch(or(true)),
  ]);
  const rank = (s: Session) => (needsMe(s) ? 0 : stateOf(s).group === 'background' ? 2 : 1);
  const waiting = list?.filter(needsMe).length;
  const live = list?.filter((s) => stateOf(s).group !== 'done').toSorted((a, b) => rank(a) - rank(b))
    .map((s) => ({ id: s.id, title: s.title || 'Untitled session', group: stateOf(s).group }));
  return (
    <div className="shell">
      <aside className="side">
        <Logo href="/app" />
        <SideNav waiting={waiting} team={team && (team.show ? team.invites : null)} local={LOCAL} skills={skills} live={live} />
        <div className="me">
          {LOCAL ? <p className="only-here">Only on this computer. <a href={`${DOCS}/#sync-your-machines`} className="link">Add your other machines</a></p>
            : <form action={signOut}><button><Icon name="out" />Sign out</button></form>}
        </div>
      </aside>
      <main className="main" id="main">
        {behind && <p role="alert" className="alert">{behind}</p>}
        {children}
      </main>
      <Refresh live={!DEMO && !LOCAL} every={LOCAL ? 3 : 60} />
    </div>
  );
}

