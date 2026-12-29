'use client';

import { useEffect, useState } from 'react';
import { ago } from '@/lib/format';

/** "4 min ago", counting on by itself, so that no page is read again only for the time. */
export function Ago({ at }: { at: string | null | undefined }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  return <time dateTime={at ?? undefined} suppressHydrationWarning>{ago(at)}</time>;
}
