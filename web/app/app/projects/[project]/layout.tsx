import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Ago } from '@/components/ago';
import { Empty, kept, needsMe, PageHead, projects } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Link } from '@/components/link';
import { Threads } from '@/components/threads';
import { projectName, stateOf } from '@/lib/format';
import { LOCAL } from '@/lib/local';

// One project: its sessions, and beside them the one that is open ([id], the same page as a session's own).
// Going from one to the next reads only that session, since the list is the layout's.

type Props = { params: Promise<{ project: string }>; children: ReactNode };
const keyOf = async ({ params }: Pick<Props, 'params'>) => decodeURIComponent((await params).project);

export async function generateMetadata(props: Props): Promise<Metadata> {
  const found = await projects(await keyOf(props)).catch(() => undefined);
  return { title: found?.projects[0] ? projectName(found.projects[0]) : 'Project' };
}

export default kept(async function ProjectLayout(props: Props) {
  const key = await keyOf(props);
  const { projects: [p], sessions = [] } = await projects(key);
  const back = <Link href="/app/projects" className="link back"><Icon name="back" />Projects</Link>;
  if (!p) return <>{back}<Empty title="Project not found" icon="find"><p>None of your sessions is in it now.</p></Empty></>;
  const you = sessions.filter(needsMe);
  const work = sessions.filter((s) => ['work', 'background'].includes(stateOf(s).group));
  const rest = sessions.filter((s) => !you.includes(s) && !work.includes(s));
  return (
    <div className="project">
      <div className="project-list">
        {back}
        <PageHead title={projectName(p)} sub={<>{p.claude ? 'Claude project, copied in' : `Sessions in this folder, on ${LOCAL ? 'this computer' : 'all your machines'}`}. Last active <Ago at={p.updated_at} />.</>} />
        {([['Needs you', you], ['Working', work], [p.claude ? 'Threads' : 'Sessions', rest]] as const).map(([name, list]) => list.length > 0 && (
          <section key={name} className="part"><h2>{name} <span>{list.length}</span></h2><Threads of={key} list={list} /></section>
        ))}
        {p.sessions > sessions.length && <p className="faint">The newest {sessions.length} of {p.sessions}. <Link href="/app/all" className="link sm">Search</Link> finds the others.</p>}
      </div>
      {props.children}
    </div>
  );
});
