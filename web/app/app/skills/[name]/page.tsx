import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Empty, kept, PageHead } from '@/components/dash';
import { Icon } from '@/components/icons';
import { Prose } from '@/components/prose';
import { ago } from '@/lib/format';
import { sfOr } from '@/lib/sf';
import { removeSkill } from '../actions';
import { Editor } from '../editor';

export const metadata: Metadata = { title: 'Skill' };

// One saved skill (sf skills show), an older version of it (?version=), or its text to change (?edit).
// Changing an older version saves it as the newest, which is how to go back to it.

type Asked = { version?: string; edit?: string; redacted?: string };

export default kept(async function SkillPage({ params, searchParams }: { params: Promise<{ name: string }>; searchParams: Promise<Asked> }) {
  const [{ name }, { version, edit, redacted }] = await Promise.all([params, searchParams]);
  const s = await sfOr('skills_show', { name, ...(version && { version: Number(version) }) });
  const all = <Link href="/app/skills" className="link back"><Icon name="back" />Skills</Link>;
  if ('error' in s) return <>{all}<Empty title="Skill not found" icon="skill"><p>It may have been removed, or that version is no longer kept.</p></Empty></>;

  const here = `/app/skills/${s.name}`;
  const newest = s.current_version ?? s.version;
  const old = s.version !== newest;
  if (edit !== undefined) {
    return (
      <>
        <Link href={here} className="link back"><Icon name="back" />{s.name}</Link>
        <PageHead title={old ? `Go back to version ${s.version}` : 'Edit skill'} sub={old ? 'Saving makes this the newest version. The others are kept.' : undefined} />
        <Editor key={s.version} name={s.name} text={s.body} revision={s.revision} back={here} />
      </>
    );
  }
  return (
    <>
      {all}
      <PageHead title={s.name} sub={<span dir="auto">{s.description}</span>}>
        <div className="skill-do">
          <Link href={`${here}?${old ? `version=${s.version}&` : ''}edit`} className="button primary sm">{old ? 'Use this version' : 'Edit'}</Link>
          {!old && <form action={removeSkill}><input type="hidden" name="name" value={s.name} /><button className="button sm">Remove</button></form>}
        </div>
      </PageHead>
      {redacted !== undefined && <p role="status" className="alert">A secret in it was taken out before it was saved.</p>}
      <article className="card paper"><Prose text={s.body.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?(\n|$)/, '').trim()} /></article>
      <nav className="versions" aria-label="Versions">
        <span>Version {s.version}, saved {ago(s.updated_at)}</span>
        {[newest, ...s.versions].filter((v) => v !== s.version).map((v) => <Link key={v} href={v === newest ? here : `${here}?version=${v}`} className="chip">{v === newest ? `${v}, newest` : v}</Link>)}
      </nav>
    </>
  );
});
