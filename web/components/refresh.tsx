'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';

/** With the channel open, a page is read without being told only this often: should a word have been lost. */
const QUIET_MS = 5 * 60_000;

/** How far apart reads are while sessions keep moving: closest for the one that is open, and furthest where they are only in the sidebar. */
function gap(path: string, moved?: string[]) {
  const open = /^\/app\/s\/([^/]+)/.exec(path)?.[1];
  if (open && moved?.includes(decodeURIComponent(open))) return 4000;
  // Without ids it is a teammate's, or the project's setup is older: it may be the one that is open.
  return path === '/app' || path.startsWith('/app/team') || (open && !moved) ? 10_000 : 30_000;
}

/**
 * Keeps the page current. The database says when one of the person's sessions,
 * or their team's, moved (app_session_moved), and the page reads again: at once after a
 * quiet while, and then with a gap, so that a burst is one read. Only the ids of the person's own
 * sessions go through that channel. Without it the page reads every so often. A tab nobody looks at reads
 * nothing until it is looked at again, and then only if something moved.
 */
export function Refresh({ live, every = 60 }: { live: boolean; every?: number }) {
  const router = useRouter();
  const path = usePathname();
  const at = useRef(path);
  useEffect(() => { at.current = path; }, [path]);
  useEffect(() => {
    let last = Date.now();
    let due = Infinity;
    let soon: ReturnType<typeof setTimeout> | undefined;
    let missed = false;
    let topics: string[] = [];
    const joined = new Set<string>();
    const read = () => {
      clearTimeout(soon);
      due = Infinity;
      missed = document.visibilityState !== 'visible';
      if (missed) return;
      last = Date.now();
      router.refresh();
    };
    const moved = (ids?: string[]) => {
      const next = Math.max(Date.now() + 300, last + gap(at.current, ids));
      if (next >= due) return;
      due = next;
      clearTimeout(soon);
      soon = setTimeout(read, due - Date.now());
    };
    const old = () => Date.now() - last > (topics.length && joined.size === topics.length ? QUIET_MS : every * 900);
    const look = () => { if (document.visibilityState === 'visible' && (missed || old())) read(); };
    const timer = setInterval(look, every * 1000);
    document.addEventListener('visibilitychange', look);

    let gone = false;
    let close = () => {};
    if (live) (async () => {
      const { createBrowserClient } = await import('@supabase/ssr');
      // The same client as lib/live.ts makes, so with the same cookies.
      const db = createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { cookieOptions: { secure: location.protocol === 'https:' } });
      const { data } = await db.rpc('app_topics');
      if (gone || !Array.isArray(data)) return;
      topics = data;
      await db.realtime.setAuth();
      if (gone) return;
      for (const t of topics) {
        db.channel(t, { config: { private: true } }).on('broadcast', { event: 'moved' }, ({ payload }) => moved(payload?.sessions)).subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            joined.add(t);
            if (missed) look();
          } else if (joined.delete(t)) missed = true; // whatever moves until it is back goes unheard
        });
      }
      close = () => void db.removeAllChannels();
    })().catch(() => {}); // still read every so often

    return () => {
      gone = true;
      close();
      clearInterval(timer);
      clearTimeout(soon);
      document.removeEventListener('visibilitychange', look);
    };
  }, [router, live, every]);
  return null;
}
