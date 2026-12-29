import { Link } from './link';
import { stateOf } from '@/lib/format';
import type { Session } from '@/lib/sf';

// One machine's last 24 hours: a line up to now with a mark where each of its
// sessions last moved. Working ones run on to now; amber ones wait on you.

const DAY = 24 * 3600_000;

export function DayLine({ sessions, now = Date.now() }: { sessions: Pick<Session, 'id' | 'agent' | 'state' | 'title' | 'updated_at'>[]; now?: number }) {
  const recent = sessions.filter((s) => now - Date.parse(s.updated_at) < DAY);
  return (
    <div className="day">
      {recent.map((s) => {
        const st = stateOf(s.state);
        const left = Math.max(1, Math.min(99, 100 - ((now - Date.parse(s.updated_at)) / DAY) * 100));
        return (
          <Link key={s.id} href={`/app/s/${encodeURIComponent(s.id)}`} className={`${st.group === 'you' ? 'needs' : st.group} ${s.agent}`} style={{ left: `${left}%` }} title={`${s.title || 'Untitled session'} · ${st.label}`}>
            <span className="sr">{s.title || 'Untitled session'}</span>
          </Link>
        );
      })}
    </div>
  );
}
