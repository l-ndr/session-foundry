import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { AgentMark } from '@/components/agent-mark';
import { GitHubMark, Icon } from '@/components/icons';
import { SIGN_IN_LINE } from '@/edition';
import { DEMO } from '@/lib/demo';
import { LOCAL } from '@/lib/local';
import { sendCode, signInWith, verifyCode } from './actions';

export const metadata: Metadata = { title: 'Sign in' };

const ERRORS: Record<string, string> = {
  oauth: 'That sign-in did not finish. Try again, or use another way.',
  provider: 'That sign-in is not available.',
  email: 'That does not look like an email address.',
  send: 'We could not send a code to that address. Only an invited address can sign in.',
  down: 'Your provider did not answer. Try again in a minute.',
  tries: 'Too many tries. Wait a minute, then try again.',
  slow: 'No more codes can be sent for now. The last one you got may still work; if not, try again in an hour.',
  code: 'That code is not right, or it has expired. Check the latest email.',
  expired: 'That took too long. Enter your email again.',
  invite: 'That account has not been invited.',
  browser: 'That link opened in another browser than the one you asked from, so it could not sign you in, and it is used up. Enter your email here, then open the link of the new email in this browser: copy it from the email and paste it into the address bar.',
  callback: 'That sign-in link has expired or was already used. Get a new one, or a code by email.',
};

function GoogleMark() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.8Z" />
      <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1Z" />
      <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.9 3.6-4.9 6.7-4.9Z" />
    </svg>
  );
}

const OPTIONS = [
  { id: 'google', label: 'Continue with Google', mark: <GoogleMark /> },
  { id: 'github', label: 'Continue with GitHub', mark: <GitHubMark /> },
  { id: 'claude', label: 'Continue with Claude', mark: <AgentMark agent="claude" className="claude-mark" /> },
];

// Only what is switched on at the provider is offered (SIGN_IN_WITH); an emailed code always works.
const offered = () => (DEMO ? OPTIONS : OPTIONS.filter((o) => (process.env.SIGN_IN_WITH ?? '').split(',').some((p) => p.trim() === o.id)));

export default async function Login({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { next = '/app', error, step } = await searchParams;
  const email = (await cookies()).get('sf_login_email')?.value;
  const coding = step === 'code' && email;
  return (
    <main className="auth">
      <div className="auth-box stack" style={{ '--gap': '22px' } as React.CSSProperties}>
        <div className="login-brand">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.svg" alt="" />
          <span>session foundry</span>
        </div>
        <div className="card stack" style={{ padding: 32, borderRadius: 22, '--gap': '12px' } as React.CSSProperties}>
          <h1 className="serif" style={{ fontSize: 40, textAlign: 'center', lineHeight: 1 }}>{coding ? 'Check your email' : LOCAL ? 'Your sessions' : 'Sign in'}</h1>
          <p style={{ textAlign: 'center', fontSize: 15, marginBottom: 10 }}>
            {coding ? <>We sent a code to <b style={{ color: 'var(--ink)' }}>{email}</b>. If the email has a link instead, copy it and paste it into the address bar of this browser: it works in no other one.</> : LOCAL ? <>Open the link that <code>sf setup --provider local</code> shows in its terminal. After that, this address is enough.</> : SIGN_IN_LINE}
          </p>
          {error && !LOCAL && <p role="alert" className="alert">{Object.hasOwn(ERRORS, error) ? ERRORS[error] : ERRORS.oauth}</p>}
          {LOCAL ? null : coding ? (
            <form action={verifyCode} className="stack">
              <input type="hidden" name="next" value={next} />
              <label htmlFor="code" className="label">Code</label>
              <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" required autoFocus placeholder="1234567890" className="input mono" style={{ fontSize: 22, letterSpacing: '.2em', textAlign: 'center' }} />
              <button className="button primary" style={{ marginTop: 4 }}>Sign in</button>
              <Link href={`/login?next=${encodeURIComponent(next)}`} className="faint" style={{ textAlign: 'center', marginTop: 6 }}>Use another email</Link>
            </form>
          ) : (
            <>
              {offered().map((o) => (
                <form key={o.id} action={signInWith}>
                  <input type="hidden" name="provider" value={o.id} />
                  <input type="hidden" name="next" value={next} />
                  <button className="button provider">{o.mark}{o.label}</button>
                </form>
              ))}
              {offered().length > 0 && <div className="or"><span>or</span></div>}
              <form action={sendCode} className="stack">
                <input type="hidden" name="next" value={next} />
                <label htmlFor="email" className="label">Email</label>
                <input id="email" name="email" type="email" required autoComplete="email" placeholder="you@example.com" className="input" />
                <button className="button primary"><Icon name="mail" />Email me a code</button>
              </form>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
