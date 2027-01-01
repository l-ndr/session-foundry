import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Ago } from '@/components/ago';
import { DayLine } from '@/components/day-line';
import { Empty, kept, PageHead, machineActivity, personal } from '@/components/dash';
import { Icon, type IconName } from '@/components/icons';
import { SignIns } from '@/components/sign-ins';
import { DEMO, DEMO_ACCOUNTS } from '@/lib/demo';
import { PLATFORMS, stateOf } from '@/lib/format';
import { sf, type Machine } from '@/lib/sf';

export const metadata: Metadata = { title: 'Machines' };

// Every machine signed in to your sf: whether it is online (it checks in every
// 5 minutes), how busy it is, its sessions over the last day, and its agents' accounts.

const ICON: Record<string, IconName> = { darwin: 'laptop', win32: 'desktop' };

/** The busy rule of sf new: 90% of its CPUs, or a tenth of its memory left. */
function load(m: Machine): '' | 'quiet' | 'fairly busy' | 'busy' {
  if (!m.load) return '';
  const used = m.load.load1 / m.load.cpus;
  return used >= 0.9 || m.load.mem_free_pct <= 10 ? 'busy' : used >= 0.4 ? 'fairly busy' : 'quiet';
}

const live = (s: { state: string | null }) => stateOf(s).group !== 'done';

export default kept(async function Machines() {
  const [{ machines }, activity, mine] = await Promise.all([sf('machines', {}), machineActivity(), personal()]);
  // What each is on comes with the sidebar's sessions, read once for both.
  const now = new Map(mine.map((s) => [s.id, s]));
  const online = machines.filter((m) => m.online).length;
  return (
    <>
      <PageHead title={machines.length ? <>{machines.length} {machines.length === 1 ? 'machine' : 'machines'}, <em>{online === machines.length ? (online === 1 ? 'online.' : 'all online.') : `${online} online.`}</em></> : 'Machines'}>
        {machines.length > 0 && <Link href="/app/machines/add" className="button primary sm">Add a machine <Icon name="arrow" /></Link>}
      </PageHead>
      {machines.length ? (
        <div className="machines">
          {machines.map((m) => {
            const { recent: last, count } = activity[m.id] ?? { recent: [], count: 0 };
            const recent = last.map((s) => now.get(s.id) ?? s);
            const busy = load(m);
            const [system] = m.platform.split('-'); // darwin-arm64
            return (
              <article key={m.id} className={`machine-row${m.online ? '' : ' off'}`}>
                <span className="mark-box"><Icon name={ICON[system] ?? 'server'} /></span>
                <div>
                  <h2 className="t">{m.name}</h2>
                  <p className="m"><span className={`dot${m.online ? ' s-work' : ''}`} /> {m.online ? `Online${busy && `, ${busy}`}` : <>Last seen <Ago at={m.last_seen} /></>} · {PLATFORMS[system] ?? system}</p>
                </div>
                <DayLine sessions={recent} />
                <Link href={`/app/all?on=${encodeURIComponent(m.name)}`} className="link sm">{count} {count === 1 ? 'session' : 'sessions'}<Icon name="chevron" className="icon go" /></Link>
                {recent.some(live) && (
                  <ul className="on-it">
                    {recent.filter(live).slice(0, 4).map((s) => <li key={s.id}><Link href={`/app/s/${encodeURIComponent(s.id)}`}><i className={`dot s-${stateOf(s).group}`} /><span>{s.title || 'Untitled session'}</span></Link></li>)}
                  </ul>
                )}
                {m.online && <SignIns machine={m.id} sample={DEMO ? DEMO_ACCOUNTS : undefined} />}
              </article>
            );
          })}
          <div className="day-axis" aria-hidden="true"><span>24 h ago</span><span>now</span></div>
        </div>
      ) : (
        <Empty title="No machines yet" icon="laptop">
          <p>Connect the computers where you run Claude Code or Codex. It takes a few minutes, and an agent can do it for you.</p>
          <Link href="/app/machines/add" className="button primary" style={{ marginTop: 8 }}>Add your first machine <Icon name="arrow" /></Link>
        </Empty>
      )}
      <p className="faint">Lost or sold one? Run <code>sf trust rm &lt;name&gt;</code> on another machine to cut it off. That ends every other sign-in of yours too, this one included.</p>
    </>
  );
});
