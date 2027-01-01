import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Empty, kept, needsMe, PageHead, personal } from '@/components/dash';
import { Icon } from '@/components/icons';
import { NowRow, TurnCard } from '@/components/now-row';
import { stateOf } from '@/lib/format';
import { LOCAL } from '@/lib/local';
import type { Session } from '@/lib/sf';
import { myMachines } from '@/lib/team';

export const metadata: Metadata = { title: 'Now' };

// The sessions that need you first, each with its question and a box to answer it, then what is running and the
// step it is on, then those that only wait for something they started, then the last few. It follows them live
// (components/refresh.tsx). Finding an older one is the Sessions page's job.

const RECENT = 6;
const start = <Link href="/app/new" className="button primary">New session</Link>;

export default kept(async function Now() {
  const list = await personal();
  if (!list.length) {
    const connected = LOCAL || (await myMachines()).length > 0;
    return (
      <>
        <PageHead title={connected ? <>All <em>quiet.</em></> : <>Let&apos;s <em>connect.</em></>}>{LOCAL && start}</PageHead>
        {connected ? (
          <Empty title="No sessions yet"><p>Start Claude Code or Codex on {LOCAL ? 'this computer' : 'a connected machine'}, and it shows up here within a minute.</p></Empty>
        ) : (
          <Empty title="Connect your first machine" icon="laptop">
            <p>Your sessions show up here once a machine is connected: Claude Code, Codex and what your add-ons bring.</p>
            <Link href="/app/machines/add" className="button primary" style={{ marginTop: 8 }}>Add a machine <Icon name="arrow" /></Link>
          </Empty>
        )}
      </>
    );
  }
  const you = list.filter(needsMe);
  const work = list.filter((s) => stateOf(s).group === 'work');
  const background = list.filter((s) => stateOf(s).group === 'background');
  const rest = list.filter((s) => ![you, work, background].some((l) => l.includes(s))).slice(0, RECENT);
  const row = (s: Session) => <NowRow key={s.id} s={s} />;

  return (
    <>
      <PageHead title={LOCAL ? <>Your <em>sessions.</em></> : you.length ? <>{you.length} {you.length === 1 ? 'session needs' : 'sessions need'} <em>you.</em></> : <>Nothing needs <em>you.</em></>}>{LOCAL && start}</PageHead>
      {you.length > 0 && <section className="part"><h2>Your turn <span>{you.length}</span></h2><div className="turns">{you.map((s) => <TurnCard key={s.id} s={s} />)}</div></section>}
      {work.length > 0 && <section className="part"><h2>Working <span>{work.length}</span></h2><div>{work.map(row)}</div></section>}
      {background.length > 0 && <section className="part"><h2>In the background <span>{background.length}</span></h2><div>{background.map(row)}</div></section>}
      {rest.length > 0 && <section className="part"><h2>Lately <Link href="/app/all" className="link">All sessions <Icon name="arrow" /></Link></h2><div>{rest.map(row)}</div></section>}
    </>
  );
});
