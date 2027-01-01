import { Link } from './link';
import { Ago } from './ago';
import { AgentMark } from './agent-mark';
import { agentName, repoOf, stateOf } from '@/lib/format';
import { found, plainLine } from '@/lib/markdown';
import { personName } from '@/lib/overlap';
import type { Session } from '@/lib/sf';

/** One session in a list, with the words a search found in it. */
export function SessionRow({ s, said, find }: { s: Session; said?: string | null; find?: string }) {
  const st = stateOf(s);
  const where = [s.owner && personName(s.owner), repoOf(s.folder)].filter(Boolean).join(' · ');
  return (
    <Link href={`/app/s/${encodeURIComponent(s.id)}`} className="item">
      <span className={`glyph ${s.agent}`} title={agentName(s.agent)}><AgentMark agent={s.agent} /></span>
      <div className="grow">
        <div className="t" dir="auto" title={s.title ?? undefined}>{s.title || 'Untitled session'}</div>
        {said && <p className="said" dir="auto">{mark(plainLine(said), find)}</p>}
      </div>
      {st.group !== 'done' && <span className={`state ${st.group}`}>{st.group === 'you' && s.owner ? 'Waiting' : st.label}</span>}
      <span className="m">{where && <span>{where}</span>}<span>{s.machine}</span></span>
      <span className="when"><Ago at={s.updated_at} /></span>
    </Link>
  );
}

/** The words looked for, marked where they stand in the text, with the text starting near the first. */
function mark(text: string, find = '') {
  const { from, parts } = found(text, find);
  return <>{from > 0 && '… '}{parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p))}</>;
}
