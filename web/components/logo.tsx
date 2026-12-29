import { Link } from './link';

// The logo is public/logo.svg (and app/icon.svg for the browser tab).

export function Logo({ href = '/', size }: { href?: string; size?: number }) {
  return (
    <Link href={href} className="brand">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/logo.svg" alt="" width={size} height={size} />
      session foundry
    </Link>
  );
}
