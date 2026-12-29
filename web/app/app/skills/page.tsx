import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Command } from '@/components/copy';
import { Empty, kept, PageHead } from '@/components/dash';
import { Icon } from '@/components/icons';
import { ago } from '@/lib/format';
import { sf } from '@/lib/sf';
import { restoreSkill } from './actions';
import { Editor } from './editor';

export const metadata: Metadata = { title: 'Skills' };

// The saved skills (sf skills): SKILL.md files that the manager session, the one
// that looks after the others, reads and writes too. ?new writes one: a page of
// its own would take the address of a skill with that name.

const STARTER = `---
name: my-skill
description: What it does, and when to use it.
---

1. The first step.
2. The next one.
`;

export default kept(async function Skills({ searchParams }: { searchParams: Promise<{ new?: string }> }) {
  if ((await searchParams).new !== undefined) {
    return (
      <>
        <Link href="/app/skills" className="link back"><Icon name="back" />Skills</Link>
        <PageHead title={<>Write a <em>skill.</em></>} sub="Steps for your agent to follow again. It picks a skill by its description, so say there when to use it." />
        <Editor text={STARTER} base={0} back="/app/skills" />
      </>
    );
  }
  const [{ skills }, { skills: removed = [] }] = await Promise.all([sf('skills', {}), sf('skills_restore', {})]);
  const write = <Link href="/app/skills?new" className="button primary sm">New skill <Icon name="arrow" /></Link>;
  return (
    <>
      <PageHead title="Skills" sub="Steps your manager session follows again, on any machine.">{skills.length > 0 && write}</PageHead>
      {skills.length ? (
        <div>
          {skills.map((s) => (
            <article key={s.name} className="skill-row">
              <div className="grow">
                <h2 className="t"><Link href={`/app/skills/${s.name}`}>{s.name}</Link></h2>
                <p className="said" dir="auto">{s.description}</p>
              </div>
              <span className="when">{ago(s.updated_at)}</span>
            </article>
          ))}
        </div>
      ) : (
        <Empty title="No skills yet" icon="skill"><p>Write down how you want something done, and your agent does it that way each time. It can save its own here too.</p>{write}</Empty>
      )}
      {removed.length > 0 && (
        <details className="from-terminal">
          <summary><h2>Removed <span>{removed.length}</span><Icon name="chevron" /></h2></summary>
          {removed.map((s) => (
            <div key={s.name} className="set-row">
              <div><h3>{s.name}</h3><p dir="auto">{s.description}</p></div>
              <form action={restoreSkill}><input type="hidden" name="name" value={s.name} /><button className="button sm" aria-label={`Restore ${s.name}`}>Restore</button></form>
            </div>
          ))}
        </details>
      )}
      <section className="part">
        <h2>Let an agent use them</h2>
        <p className="faint">Only the session you connect like this sees them. Run it in the folder where that session works.</p>
        <Command text="claude mcp add sf-manager --scope local -- sf mcp --manager" />
      </section>
    </>
  );
});
