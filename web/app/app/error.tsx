'use client';

import { useEffect, useTransition } from 'react';
import { Failed } from '@/components/keep';

// What stands in a page's place, inside the frame, when it could not be made. Pages that read keep the one
// that was open instead (kept in components/dash.tsx); this is for the others, and for a fault in a page itself.

const AGAIN = 15_000;

export default function PageFailed({ retry }: { retry: () => void }) {
  const [trying, start] = useTransition();
  // The frame's own reads (components/refresh.tsx) do not bring a failed page back, so this asks for it.
  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === 'visible' && start(retry), AGAIN);
    return () => clearInterval(timer);
  }, [retry]);
  return <Failed why="Something went wrong while making it." again={() => start(retry)} trying={trying} />;
}
