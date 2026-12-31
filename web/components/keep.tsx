'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition, type ReactNode } from 'react';
import { Icon } from './icons';

// A page whose read failed (kept in dash.tsx). A new page would take the open one's place, and with it what
// was typed there and its live screen. So the server sends no page then, only what went wrong, and the open
// one stays exactly as it is, and asks again until a read works.

const AGAIN_MS = 30_000;

/** The value, or while there is none (a read that failed) the last one there was. */
export function useLast<T>(value: T | undefined): T | undefined {
  const [last, setLast] = useState(value);
  if (value !== undefined && value !== last) setLast(value);
  return value === undefined ? last : value;
}

/** In a page's place when there is none to show: why, and a way to ask again. */
export function Failed({ why, again, trying }: { why: string; again: () => void; trying: boolean }) {
  return (
    <div className="card stack" role="alert" style={{ padding: 40, alignItems: 'center', textAlign: 'center', '--gap': '12px' } as React.CSSProperties}>
      <span className="empty-icon"><Icon name="plug" /></span>
      <h2 style={{ fontSize: 19, fontWeight: 560, letterSpacing: '-.02em' }}>This page can&apos;t be shown</h2>
      <div className="stack" style={{ alignItems: 'center', maxWidth: 440 }}>
        <p>{sentence(why)} The page keeps trying.</p>
        <button type="button" className="button primary" style={{ marginTop: 8 }} disabled={trying} onClick={again}>{trying ? 'Trying' : 'Try again'}</button>
      </div>
    </div>
  );
}

/** The provider's words are not always a sentence. */
const sentence = (why: string) => (/[.!?]$/.test(why) ? why : `${why}.`);

/** The page, or with `failed` (why it could not be read) the one read before, if it is this address's. */
export function Keep({ failed, children }: { failed?: string; children?: ReactNode }) {
  const router = useRouter();
  const here = `${usePathname()}?${useSearchParams()}`;
  const [trying, start] = useTransition();
  const [last, setLast] = useState<{ at: string; page: ReactNode }>();
  if (failed === undefined && (last?.page !== children || last?.at !== here)) setLast({ at: here, page: children });
  const again = () => start(() => router.refresh());
  const open = failed !== undefined && last?.at === here;
  useEffect(() => {
    if (failed === undefined) return;
    const t = setInterval(() => document.visibilityState === 'visible' && router.refresh(), AGAIN_MS);
    return () => clearInterval(t);
  }, [router, failed]);
  // The page is the second of the two either way, and when kept the same elements, so React leaves everything in it alone.
  return (
    <>
      {open && (
        <div className="stale">
          <p role="status" className="alert">
            <b>Not up to date.</b> {sentence(failed)} The page keeps trying.{' '}
            <button type="button" className="link" disabled={trying} onClick={again}>{trying ? 'Trying' : 'Try again'}</button>
          </p>
        </div>
      )}
      {failed === undefined ? children : open ? last.page : <Failed why={failed} again={again} trying={trying} />}
    </>
  );
}
