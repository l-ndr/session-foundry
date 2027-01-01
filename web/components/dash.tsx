import { unstable_rethrow } from 'next/navigation';
import { cache } from 'react';
import { DEMO, demoActivity, demoProjects, demoShown } from '@/lib/demo';
import { Icon, type IconName } from './icons';
import { Keep } from './keep';
import { stateOf } from '@/lib/format';
import { has } from '@/lib/provider';
import { ask, sf, SfError, type Project, type Session, type Shown } from '@/lib/sf';

// Pieces every dashboard page uses.

/**
 * A page that reads. When a read fails it gives no page, only what went wrong: in the provider's own words when it
 * gave any (SfError), and otherwise in a sentence that is always true, with the rest in the server's log. The
 * page that is open then stays as it is (keep.tsx). Leaving for the sign-in page is not a failure, and goes on.
 */
export const kept = <P,>(Page: (props: P) => Promise<React.ReactNode>) => async (props: P) => {
  try {
    return <Keep>{await Page(props)}</Keep>;
  } catch (err) {
    unstable_rethrow(err);
    if (!(err instanceof SfError)) console.error(err);
    return <Keep failed={err instanceof SfError ? err.message : 'Something went wrong while reading it.'} />;
  }
};

/** The provider selects active and recent sessions before fetching their details. */
async function dashboard(team?: string, project?: string): Promise<Session[]> {
  if (DEMO) {
    const { sessions } = await sf('ls', { n: 100 });
    return sessions.filter((s) => team ? s.team === team && (!project || s.project === project) : !s.owner);
  }
  return (await ask('app_now', { ...(team && { team }), ...(project && { project }) })).sessions;
}

export const personal = cache(() => dashboard());
export const teamSessions = dashboard;

/** All that a session's page shows of it, in one read, or null when there is none this person may see. */
export const shownSession = cache(async (session: string, before?: number): Promise<Shown | null> =>
  DEMO ? demoShown(session) : ask<Shown>('app_session', { id: session, ...(before && { before }) }).catch((err) => {
    if (err instanceof SfError && err.status === 404) return null;
    throw err;
  }));

/** Your projects, the latest first; with a key that one alone, and its newest sessions. None from a provider that can't tell yet. */
export const projects = cache(async (key?: string): Promise<{ projects: Project[]; sessions?: Session[] }> => {
  if (DEMO) return demoProjects(key);
  return (await has('app_projects')) ? ask('app_projects', key === undefined ? {} : { key }) : { projects: [] };
});

type Activity = { count: number; recent: Pick<Session, 'id' | 'agent' | 'state' | 'title' | 'updated_at'>[] };

export async function machineActivity(): Promise<Record<string, Activity>> {
  if (DEMO) return demoActivity();
  return ask('app_activity');
}

/** Waits on the person who is signed in, not on a teammate. */
export const needsMe = (s: Session) => stateOf(s).group === 'you' && !s.owner;

export function PageHead({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children}
    </header>
  );
}

export function Empty({ title, children, icon = 'sessions' }: { title: string; children: React.ReactNode; icon?: IconName }) {
  return (
    <div className="card stack" style={{ padding: 40, alignItems: 'center', textAlign: 'center', '--gap': '12px' } as React.CSSProperties}>
      <span className="empty-icon"><Icon name={icon} /></span>
      <h2 style={{ fontSize: 19, fontWeight: 560, letterSpacing: '-.02em' }}>{title}</h2>
      <div className="stack" style={{ alignItems: 'center', maxWidth: 440 }}>{children}</div>
    </div>
  );
}
