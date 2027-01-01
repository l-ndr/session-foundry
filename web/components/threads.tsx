'use client';

import { usePathname } from 'next/navigation';
import { Ago } from './ago';
import { Link } from './link';
import { agentName, projectAt, progressOf, stateOf, titleOf, upper } from '@/lib/format';
import type { Session } from '@/lib/sf';

/** What is worth saying below its name: what it asks, what it is on, or else what it ran in. A copied thread has none of these. */
function about(s: Session) {
  const { group, label } = stateOf(s);
  if (group === 'you') return s.progress?.needs ? upper(s.progress.needs) : label;
  if (group !== 'done') return progressOf(s.progress).step;
  return s.machine === 'web' ? '' : `${agentName(s.agent)} · ${s.machine}`;
}

/** A project's sessions, with the open one marked. */
export function Threads({ of, list }: { of: string; list: Session[] }) {
  const path = usePathname();
  return (
    <ul className="threads">
      {list.map((s) => {
        const href = `${projectAt(of)}/${encodeURIComponent(s.id)}`;
        const more = about(s);
        return (
          <li key={s.id}>
            <Link href={href} aria-current={path === href ? 'page' : undefined}>
              <i className={`dot s-${stateOf(s).group}`} />
              <span className="grow"><span className="t" dir="auto">{titleOf(s)}</span>{more && <span className="m" dir="auto">{more}</span>}</span>
              <span className="when"><Ago at={s.updated_at} /></span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
