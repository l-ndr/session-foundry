import { redirect } from 'next/navigation';

// The dashboard, which sends anyone signed out to the sign-in page.
export const dynamic = 'force-dynamic';

export default function Root() {
  redirect('/app');
}
