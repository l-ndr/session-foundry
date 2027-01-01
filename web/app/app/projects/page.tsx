import type { Metadata } from 'next';
import { Ago } from '@/components/ago';
import { Empty, kept, PageHead, projects } from '@/components/dash';
import { Link } from '@/components/link';
import { projectAt, projectName } from '@/lib/format';

export const metadata: Metadata = { title: 'Projects' };

// Every project: a repository's folder, or a Claude project whose threads were copied in. The sidebar has the latest.

export default kept(async function Projects() {
  const all = (await projects()).projects;
  return (
    <>
      <PageHead title={<>Your <em>projects.</em></>} />
      {all.length ? (
        <ul className="threads">
          {all.map((p) => (
            <li key={p.key}>
              <Link href={projectAt(p.key)}>
                <i className={`dot s-${p.waiting ? 'you' : p.running ? 'work' : 'done'}`} />
                <span className="grow"><span className="t" dir="auto">{projectName(p)}</span>
                  <span className="m">{[p.claude && 'Claude project', `${p.sessions} ${p.claude ? 'thread' : 'session'}${p.sessions === 1 ? '' : 's'}`, p.waiting && `${p.waiting} ${p.waiting === 1 ? 'needs' : 'need'} you`, p.running && `${p.running} running`].filter(Boolean).join(' · ')}</span></span>
                <span className="when"><Ago at={p.updated_at} /></span>
              </Link>
            </li>
          ))}
        </ul>
      ) : <Empty title="No projects yet"><p>Sessions are grouped here by the folder they work in, and threads of a Claude project by that project.</p></Empty>}
    </>
  );
});
