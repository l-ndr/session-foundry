import type { Metadata } from 'next';
import { connection } from 'next/server';
import { Link } from '@/components/link';
import { Logo } from '@/components/logo';

export const metadata: Metadata = { title: 'Page not found' };

/** For an address with no page, and for what is not the person's to see: neither says which. */
export default async function NotFound() {
  // Made when it is asked for: a page built ahead has scripts without the request's value, and the browser would not run them.
  await connection();
  return (
    <main className="auth">
      <div className="auth-box stack" style={{ '--gap': '22px' } as React.CSSProperties}>
        <div style={{ display: 'grid', justifyItems: 'center' }}><Logo /></div>
        <div className="card stack" style={{ padding: 32, borderRadius: 22, justifyItems: 'center', textAlign: 'center', '--gap': '14px' } as React.CSSProperties}>
          <h1 className="serif" style={{ fontSize: 34, lineHeight: 1.1 }}>Nothing here.</h1>
          <p>The address may be mistyped, or the page is not shared with you.</p>
          <Link href="/app" className="button primary">Go to your sessions</Link>
        </div>
      </div>
    </main>
  );
}
