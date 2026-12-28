import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Command, CopyButton } from '@/components/copy';
import { kept, PageHead } from '@/components/dash';
import { addMachine, loginCommand } from '@/edition';
import { INSTALL, setupPrompt } from '@/lib/join';
import { myMachines } from '@/lib/team';
import { MachineCode } from './code';

export const metadata: Metadata = { title: 'Add a machine' };

const Step = ({ title, children }: { title: string; children: ReactNode }) => (
  <li><div className="stack" style={{ '--gap': '8px' } as React.CSSProperties}><h3>{title}</h3>{children}</div></li>
);

// Connecting a computer: an agent can do it from one prompt, or a person runs
// a few commands. Either way the person signs it in with a one-time code from here.

export default kept(async function AddMachine({ searchParams }: { searchParams: Promise<{ how?: string; welcome?: string }> }) {
  const { how, welcome } = await searchParams;
  const [machines, { instead, above }] = await Promise.all([myMachines(), addMachine({ welcome })]);
  const first = machines.length === 0;
  const byHand = how === 'hand';

  if (instead) return instead;
  const prompt = setupPrompt(first, loginCommand);
  const secret = first
    ? 'Then you choose a passphrase. It protects remote control and never comes here, so keep it somewhere safe.'
    : <>Then your passphrase, once. A code from <code>sf machines add</code> on a connected machine works too, and needs no passphrase.</>;

  return (
    <>
      {above}
      <PageHead title={first ? 'Connect your first machine' : 'Add a machine'} sub="A few minutes, once per computer. Your sessions show up here a minute later." />
      <nav className="tabs" aria-label="How">
        <Link href="?how=agent" aria-current={!byHand ? 'page' : undefined}>Let an agent do it</Link>
        <Link href="?how=hand" aria-current={byHand ? 'page' : undefined}>Do it yourself</Link>
      </nav>

      {!byHand ? (
        <div className="card stack" style={{ padding: 28, '--gap': '16px' } as React.CSSProperties}>
          <ol className="steps">
            <Step title="Copy this prompt"><p>It tells the agent where to get sf and how to set it up for your account.</p></Step>
            <Step title={`Paste it into Claude Code or Codex on the ${first ? 'machine' : 'new machine'}`}><p>It installs everything and stops only for what is yours to do.</p></Step>
            <Step title="Run the one command it gives you, in your own terminal, and type this code">
              <MachineCode />
              <p>{secret}</p>
            </Step>
          </ol>
          <pre className="cmd prompt-box">{prompt}</pre>
          <div><CopyButton text={prompt} label="Copy setup prompt" className="button primary" /></div>
        </div>
      ) : (
        <div className="card" style={{ padding: 28 }}>
          <ol className="steps">
            <Step title="Install sf">
              <p>Needs Node 22 or newer.</p>
              <Command text={INSTALL} />
            </Step>
            <Step title="Sign it in">
              <Command text={loginCommand} />
              <p>It asks for a code:</p>
              <MachineCode />
              <p>{secret}</p>
            </Step>
            <Step title="Keep it in sync">
              <p>A small check every minute uploads what changed. On macOS, give <code>sf-check</code> Full Disk Access first if your code is in Documents or Desktop.</p>
              <Command text="sf daemon install" />
            </Step>
            <Step title="Optional: let your other machines reach it">
              <p>Send messages to its sessions and start new ones from anywhere. Then <Link href="/app/docs#connect" className="link">connect your agents</Link>.</p>
              <Command text="sf remote on" />
            </Step>
          </ol>
        </div>
      )}
      <p className="faint">Check a machine any time with <code>sf doctor</code>. It says what is wrong and the command that fixes it.</p>
    </>
  );
});
