import { Link } from './link';
import { Ago } from './ago';
import { Chain } from './chain';
import { AgentMark } from './agent-mark';
import { QuickReply } from './quick-reply';
import { Reply } from './reply';
import { agentName, attachCommand, progressOf, repoOf, stateOf } from '@/lib/format';
import { DEMO } from '@/lib/demo';
import { LOCAL } from '@/lib/local';
import { asked, ending, plainLine } from '@/lib/markdown';
import type { Session } from '@/lib/sf';

const at = (s: Session) => `/app/s/${encodeURIComponent(s.id)}`;
const where = (s: Session) => [s.owner, repoOf(s.folder), s.machine].filter(Boolean).join(' · ');
const Mark = ({ s }: { s: Session }) => <span className={`glyph ${s.agent}`} title={agentName(s.agent)}><AgentMark agent={s.agent} /></span>;

/** One that waits on you: what it asks, and a box to answer it in. */
export function TurnCard({ s }: { s: Session }) {
  const { label } = stateOf(s);
  // A question comes at the end of a reply, so that is the part to show.
  const end = asked(s.last_message ? ending(s.last_message, 320) : '');
  // What it needs, in its agent's own words: a prompt is in no reply.
  const needs = s.progress?.needs ? plainLine(s.progress.needs) : '';
  const { lead, ask } = !needs || end.ask ? end : { lead: end.lead.replace(needs, '').trim(), ask: needs };
  return (
    <article className={`turn ${s.agent}`}>
      <header><Mark s={s} /><h3 className="t" dir="auto"><Link href={at(s)}>{s.title || 'Untitled session'}</Link></h3><span className="m">{where(s)}</span><span className="when"><Ago at={s.updated_at} /></span></header>
      {/* The words are the way in too: the answer may need more than the question. */}
      <Link href={at(s)} className="turn-says" tabIndex={-1}>
        {s.state === 'error' && <p className="bad">{label}</p>}
        {(lead || !ask) && <p dir="auto">{lead || label}</p>}
        {ask && <p className="ask" dir="auto">{ask}</p>}
      </Link>
      {(LOCAL || attachCommand(s)) && <QuickReply session={s.id} machine={s.machine} agent={agentName(s.agent)} sample={DEMO} here={LOCAL} waiting={s.waiting} prompt={/[^?]$/.test(needs) ? needs : undefined} />}
    </article>
  );
}

/** One session on the Now list: the latest the agent said, and what it is on. */
export function NowRow({ s }: { s: Session }) {
  const { group, label } = stateOf(s);
  const goesOn = group === 'work' || group === 'background';
  const progress = progressOf(s.progress);
  const text = s.last_message ? plainLine(s.last_message) : '';
  return (
    <article className={`now-row ${group} ${s.agent}`}>
      <Mark s={s} />
      <div className="grow">
        <h3 className="t" dir="auto"><Link href={at(s)}>{s.title || 'Untitled session'}</Link></h3>
        <Reply text={text || (goesOn ? 'Nothing said yet.' : label)} />
        <div className="m">{where(s)}</div>
      </div>
      <div className="now-end">
        <span className="when"><Ago at={s.updated_at} /></span>
        {goesOn && <div className="step">{group === 'work' && <Chain {...progress} />}<span title={progress.step}>{progress.step}</span></div>}
      </div>
    </article>
  );
}
