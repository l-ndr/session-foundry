'use client';

import { useEffect, useRef } from 'react';

/** The latest words in a session. New ones arriving while the page is open light up for a moment. */
export function Reply({ text }: { text: string }) {
  const el = useRef<HTMLParagraphElement>(null);
  const was = useRef(text);
  useEffect(() => {
    if (was.current === text) return;
    was.current = text;
    el.current?.animate([{ backgroundColor: '#c9eed9' }, { backgroundColor: 'transparent' }], { duration: 2000, easing: 'ease-out' });
  }, [text]);
  return <p ref={el} className="reply" dir="auto">{text}</p>;
}
