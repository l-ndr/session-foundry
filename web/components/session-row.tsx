import { Link } from './link';
import { Ago } from './ago';
import { AgentMark } from './agent-mark';
import { agentName, repoOf, stateOf } from '@/lib/format';
import { plainLine } from '@/lib/markdown';
import { personName } from '@/lib/overlap';
import type { Session } from '@/lib/sf';

/** One session in a list, with the words a search found in it. */
export function SessionRow({ s, said, find }: { s: Session; said?: string | null; find?: string }) {
  const st = stateOf(s.state);
  return (
    <Link href={`/app/s/${encodeURIComponent(s.id)}`} className="item">
      <span className={`glyph ${s.agent}`} title={agentName(s.agent)}><AgentMark agent={s.agent} /></span>
      <div className="grow">
        <div className="t" dir="auto" title={s.title ?? undefined}>{s.title || 'Untitled session'}</div>
        {said && <p className="said" dir="auto">{mark(plainLine(said), find)}</p>}
      </div>
      {st.group !== 'done' && <span className={`state ${st.group}`}>{st.group === 'you' && s.owner ? 'Waiting' : st.label}</span>}
      <span className="m">{[s.owner && personName(s.owner), repoOf(s.folder), s.machine].filter(Boolean).join(' · ')}</span>
      <span className="when"><Ago at={s.updated_at} /></span>
    </Link>
  );
}

/** The words looked for, marked where they stand in the text, with the text starting near them. */
function mark(text: string, find?: string) {
  const at = find ? text.toLowerCase().indexOf(find.toLowerCase()) : -1;
  if (at < 0) return text;
  const from = at > 80 ? text.indexOf(' ', at - 60) + 1 : 0;
  return <>{from > 0 && '… '}{text.slice(from, at)}<mark>{text.slice(at, at + find!.length)}</mark>{text.slice(at + find!.length)}</>;
}
