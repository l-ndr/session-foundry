'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { join, type Channel, type Live } from '@/lib/channel';
import { ask } from '@/lib/live';

/** With the channel open, a page is read without being told only this often: should a word have been lost. */
const QUIET_MS = 5 * 60_000;

/** How far apart reads are while sessions keep moving: closest for the one that is open, and furthest where they are only in the sidebar. */
function gap(path: string, moved?: string[]) {
  const open = /^\/app\/(?:s|projects\/[^/]+)\/([^/]+)/.exec(path)?.[1];
  if (open && moved?.includes(decodeURIComponent(open))) return 4000;
  // Without ids it is a teammate's: it may be the one that is open.
  return path === '/app' || path.startsWith('/app/team') || (open && !moved) ? 10_000 : 30_000;
}

/**
 * Keeps the page current. The provider says when one of the person's sessions,
 * or their team's, moved (`live`), and the page reads again: at once after a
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
    const old = () => Date.now() - last > (channel ? QUIET_MS : every * 900);
    const look = () => { if (document.visibilityState === 'visible' && (missed || old())) read(); };
    const timer = setInterval(look, every * 1000);
    document.addEventListener('visibilitychange', look);

    let gone = false;
    let channel: Channel | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;
    const listen = async (tries = 0): Promise<void> => {
      const lost = () => {
        channel = undefined;
        missed = true; // whatever moves until it is back goes unheard
        if (!gone) again = setTimeout(() => void listen(tries + 1), Math.min(5000 * 2 ** tries, QUIET_MS) * (0.5 + Math.random()));
      };
      try {
        const got = await join(() => ask<Live>('live', { moved: true }), (event, payload) => void (event === 'moved' && moved(payload?.sessions)), () => {
          tries = 0;
          lost();
        });
        if (gone) return got.close();
        channel = got;
        if (missed) look();
      } catch {
        lost(); // still read every so often
      }
    };
    if (live) void listen();

    return () => {
      gone = true;
      channel?.close();
      clearTimeout(again);
      clearInterval(timer);
      clearTimeout(soon);
      document.removeEventListener('visibilitychange', look);
    };
  }, [router, live, every]);
  return null;
}
