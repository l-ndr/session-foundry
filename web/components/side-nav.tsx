'use client';

import { Link } from './link';
import { usePathname } from 'next/navigation';
import { Icon, type IconName } from './icons';
import { useLast } from './keep';
import { projectAt } from '@/lib/format';

const ITEMS: { href: string; label: string; icon: IconName }[] = [
  { href: '/app', label: 'Now', icon: 'now' },
  { href: '/app/all', label: 'Sessions', icon: 'find' },
  { href: '/app/machines', label: 'Machines', icon: 'laptop' },
  { href: '/app/skills', label: 'Skills', icon: 'skill' },
  { href: '/app/docs', label: 'Docs', icon: 'book' },
  { href: '/app/settings', label: 'Settings', icon: 'settings' },
];

const TEAM = { href: '/app/team', label: 'Team', icon: 'team' } as const;

const LIVE = 9;
const PROJECTS = 8;

/**
 * team: how many invites wait, or null for someone Team is not for. local: only what the local provider has. skills: whether the provider keeps them. live: the sessions to jump to. projects: the latest first.
 * What could not be read this time is left out, and stays as it was.
 */
export function SideNav({ local, skills, ...read }: { waiting?: number; team?: number | null; local: boolean; skills: boolean; live?: { id: string; title: string; group: string }[]; projects?: { key: string; name: string; waiting: number; running: number }[] }) {
  const path = usePathname();
  const waiting = useLast(read.waiting) ?? 0;
  const team = useLast(read.team) ?? null;
  const live = useLast(read.live) ?? [];
  const projects = useLast(read.projects) ?? [];
  const current = (href: string) => (href === '/app' ? path === '/app' : path.startsWith(href) || (href === TEAM.href && path.startsWith('/app/join')));
  const items = local ? ITEMS.slice(0, 2) : (team === null ? ITEMS : ITEMS.toSpliced(4, 0, TEAM)).filter((i) => skills || i.href !== '/app/skills');
  const link = (i: (typeof ITEMS)[number]) => (
    <Link key={i.href} href={i.href} aria-current={current(i.href) ? 'page' : undefined}>
      <Icon name={i.icon} /><span>{i.label}</span>
      {i.href === '/app' && waiting > 0 && <span className="count" title={`${waiting} need you`}>{waiting}</span>}
      {i.href === TEAM.href && !!team && <span className="count" title="You are invited">{team}</span>}
    </Link>
  );
  const foot = items.findIndex((i) => i.href === '/app/docs');
  return (
    <nav aria-label="Dashboard">
      {items.slice(0, foot < 0 ? undefined : foot).map(link)}
      {/* Left out on a phone, where Now is a tap away. */}
      <div className="side-live">
        {live.slice(0, LIVE).map((s) => (
          <Link key={s.id} href={`/app/s/${encodeURIComponent(s.id)}`} title={s.title} aria-current={path === `/app/s/${encodeURIComponent(s.id)}` ? 'page' : undefined}>
            <i className={`dot s-${s.group}`} /><span dir="auto">{s.title}</span><span className="sr">{s.group === 'you' ? ', needs you' : s.group === 'work' ? ', working' : ', in the background'}</span>
          </Link>
        ))}
        {projects.length > 0 && <h2><Link href="/app/projects" aria-current={path === '/app/projects' ? 'page' : undefined}>Projects</Link></h2>}
        {projects.slice(0, PROJECTS).map((p) => (
          <Link key={p.key} href={projectAt(p.key)} title={p.name} aria-current={`${path}/`.startsWith(`${projectAt(p.key)}/`) ? 'page' : undefined}>
            <i className={`dot s-${p.waiting ? 'you' : p.running ? 'work' : 'done'}`} /><span dir="auto">{p.name}</span><span className="sr">{p.waiting ? ', needs you' : p.running ? ', working' : ''}</span>
            {p.waiting > 0 && <span className="count" aria-hidden="true">{p.waiting}</span>}
          </Link>
        ))}
      </div>
      {foot >= 0 && items.slice(foot).map(link)}
    </nav>
  );
}
