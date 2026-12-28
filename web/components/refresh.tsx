'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

const GAP = 4000; // a burst of changes is one read

/**
 * Keeps the page current. The database says when one of the person's sessions,
 * or their team's, moved (app_session_moved), and the page reads again; nothing
 * about the session itself goes through that channel. Without it, and for
 * times such as "4 min ago", it reads every so often, and on coming back to the tab.
 */
export function Refresh({ live, every = 60 }: { live: boolean; every?: number }) {
  const router = useRouter();
  useEffect(() => {
    let last = Date.now();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const again = () => {
      if (document.visibilityState !== 'visible') return;
      last = Date.now();
      router.refresh();
    };
    const moved = () => {
      clearTimeout(soon);
      soon = setTimeout(again, Math.max(300, last + GAP - Date.now()));
    };
    const timer = setInterval(again, every * 1000);
    document.addEventListener('visibilitychange', again);

    let gone = false;
    let close = () => {};
    if (live) (async () => {
      const { createBrowserClient } = await import('@supabase/ssr');
      // The same client as lib/live.ts makes, so with the same cookies.
      const db = createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { cookieOptions: { secure: location.protocol === 'https:' } });
      const { data: topics } = await db.rpc('app_topics');
      if (gone || !Array.isArray(topics)) return;
      await db.realtime.setAuth();
      if (gone) return;
      for (const t of topics) db.channel(t, { config: { private: true } }).on('broadcast', { event: 'moved' }, moved).subscribe();
      close = () => void db.removeAllChannels();
    })().catch(() => {}); // still read every so often

    return () => {
      gone = true;
      close();
      clearInterval(timer);
      clearTimeout(soon);
      document.removeEventListener('visibilitychange', again);
    };
  }, [router, live, every]);
  return null;
}
