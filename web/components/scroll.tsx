'use client';

import { useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';

/** Further up than this, the latest message is out of sight. */
const FAR = 400;

/** A conversation in a box that is laid out from its end, so it opens at the latest message and stays there as new ones come. */
export function Scroll({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [up, setUp] = useState(false);
  // Counted from its end too: 0 is the latest message, and above it is less than 0.
  return (
    <div ref={box} className="chat-scroll" tabIndex={0} onScroll={(e) => setUp(e.currentTarget.scrollTop < -FAR)}>
      {up && <button type="button" className="button sm to-latest" onClick={() => { box.current!.scrollTop = 0; box.current!.focus(); }}><Icon name="chevron" />Latest</button>}
      {children}
    </div>
  );
}
