import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { kept, PageHead } from '@/components/dash';
import { StartForm } from '@/components/here';
import { agentName } from '@/lib/format';
import { LOCAL } from '@/lib/local';
import { sf } from '@/lib/sf';

export const metadata: Metadata = { title: 'New session' };

// Starting a session, in the local provider: the folders and accounts to choose from are those of the latest sessions.

const FOLDERS = 20;

export default kept(async function New() {
  if (!LOCAL) notFound();
  const { sessions } = await sf('ls', { n: 100 });
  const folders = [...new Set(sessions.flatMap((s) => s.folder ?? []))].slice(0, FOLDERS);
  const others = [...new Set(sessions.filter((s) => s.account !== 'default').map((s) => `${s.agent}/${s.account}`))];
  const agents = [...['claude', 'codex'].map((a) => ({ value: a, name: agentName(a) })), ...others.map((v) => ({ value: v, name: `${agentName(v.split('/')[0])}, ${v.slice(v.indexOf('/') + 1)}` }))];
  return (
    <>
      <PageHead title={<>Start a <em>session.</em></>} sub="It runs in the background on this computer, with that agent's own settings and permissions." />
      <StartForm folders={folders} agents={agents} />
    </>
  );
});
