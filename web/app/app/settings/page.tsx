import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { kept, PageHead } from '@/components/dash';
import { Group, Row } from '@/components/rows';
import { signOut } from '@/app/login/actions';
import { DataSettings, PlanSettings } from '@/edition';
import { listBrowsers } from '@/lib/browsers';
import { ago } from '@/lib/format';
import { me } from '@/lib/sf';
import { listTokens } from '@/lib/tokens';
import { dropBrowser, dropToken } from './actions';
import { NewToken } from './new-token';

// What a person can change: who is signed in, and what may read
// their sessions (browsers that may attach, tokens for scripts, and apps connected with one).

export const metadata: Metadata = { title: 'Settings' };

export default kept(async function Settings({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const [{ email }, tokens, browsers, asked] = await Promise.all([me(), listTokens(), listBrowsers(), searchParams]);
  return (
    <>
      <PageHead title="Settings" />

      <Group name="Account">
        <Row name={email} text="Signed in here"><form action={signOut} className="phone"><button className="button sm">Sign out</button></form></Row>
      </Group>

      <PlanSettings {...asked} />

      <Group name="Access" id="access">
        {browsers.filter((b) => !tokens.some((t) => t.app === b.id)).map((b) => (
          <Row key={b.id} name={b.name} text={`Browser that can write to your sessions and attach, added ${ago(b.created_at)}`}>
            <form action={dropBrowser}><input type="hidden" name="id" value={b.id} /><button className="button sm" aria-label={`Remove ${b.name}`}>Remove</button></form>
          </Row>
        ))}
        {tokens.map((t) => {
          const app = t.name.startsWith('app ');
          const name = app ? t.name.slice(4) : t.name;
          // Its machine's word for it ends when that machine is revoked.
          const acts = browsers.some((b) => b.id === t.app);
          return (
            <Row key={t.id} name={name} text={`${app ? 'Connected app' : 'Token'}${acts ? ' that can run your sessions' : ''}, added ${ago(t.created_at)}, ${t.last_used_at ? `used ${ago(t.last_used_at)}` : 'not used yet'}`}>
              <form action={dropToken}><input type="hidden" name="id" value={t.id} /><button className="button sm" aria-label={`${app ? 'Disconnect' : 'Revoke'} ${name}`}>{app ? 'Disconnect' : 'Revoke'}</button></form>
            </Row>
          );
        })}
        <div className="set-row new-token">
          <div><h3>New token</h3><p>For a script that reads your sessions. It stops working after 90 days unused. <Link href="/app/docs#api" className="link">How to use it</Link></p></div>
          <NewToken />
        </div>
      </Group>

      <Group name="Your data">
        <Row name="Download" text="Download your sessions, messages, documents, skills and machines as JSON Lines. Whole transcripts, if you sync them, make it much larger.">
          <a className="button sm" href="/app/settings/export">Download</a>
          <a className="button sm" href="/app/settings/export?transcripts=1">With transcripts</a>
        </Row>
        <DataSettings />
      </Group>
    </>
  );
});
