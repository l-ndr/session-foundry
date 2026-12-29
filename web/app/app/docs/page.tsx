import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { Link } from '@/components/link';
import { Command } from '@/components/copy';
import { PageHead } from '@/components/dash';
import { Icon } from '@/components/icons';
import { apiAddress, WebAgents } from '@/edition';
import { DOCS } from '@/lib/join';

export const metadata: Metadata = { title: 'Docs' };

// The short guide: connecting an agent, what to ask it, the commands used most
// (as sf --help has them) and the API. What a person changes is in Settings.

const PARTS = [['connect', 'Connect your agent'], ['ask', 'Ask it'], ['commands', 'Commands'], ['api', 'API']] as const;

const ASKS = ['What needs me right now?', 'Where did I fix the upload limit?', 'Start Codex on the workstation and add tests to the API.', 'Carry on the billing session in Claude Code.'];

const COMMANDS = [
  ['See what needs you and what is running', 'sf inbox'],
  ['Find a session by what was said', 'sf search "upload limit"'],
  ['Open one live, on any machine', 'sf attach <id>'],
  ['Let a browser attach, from a session\'s page', 'sf trust browser'],
  ['Send it a message', 'sf send <id> "Run the tests"'],
  ['Allow what it is asking', 'sf approve <id>'],
  ['Carry it on in a copy, in the other agent', 'sf fork <id> --agent codex'],
  ['Check that this machine is set up', 'sf doctor'],
] as const;

export default async function Docs() {
  const h = await headers();
  const origin = `${h.get('x-forwarded-proto') ?? 'https'}://${h.get('host')}`;
  return (
    <>
      <PageHead title="Docs" />
      <div className="docs">
        <nav className="toc" aria-label="On this page">
          {PARTS.map(([id, name]) => <a key={id} href={`#${id}`}>{name}</a>)}
          <a href={`${DOCS}/`}>Full guide <Icon name="external" /></a>
        </nav>
        <article>
          <section id="connect">
            <h2 className="doc-title">Connect your agent</h2>
            <p>Once connected, your own agent can look after all your sessions for you.</p>
            <h3>Claude Code or Codex</h3>
            <p>Run the line for your agent on a machine you <Link href="/app/machines/add" className="link">added</Link>. It can find any session, start new ones and send them messages.</p>
            <Command text="claude mcp add sf --scope user -- sf mcp" />
            <Command text="codex mcp add sf -- sf mcp" />
            <p>One session that looks after the others can also use your <Link href="/app/skills" className="link">skills</Link>. Connect that one with <code>--manager</code>.</p>
            <WebAgents site={origin} />
          </section>

          <section id="ask">
            <h2 className="doc-title">Ask it</h2>
            <p>Say it in your own words.</p>
            <ul className="ask-list">{ASKS.map((a) => <li key={a}>{a}</li>)}</ul>
          </section>

          <section id="commands">
            <h2 className="doc-title">Commands</h2>
            <p>The same things by hand, in a terminal on any of your machines. A session&apos;s page here gives you its id, and the lines to open, message or copy it.</p>
            <dl className="sheet">{COMMANDS.map(([what, cmd]) => <div key={cmd}><dt>{what}</dt><dd><code>{cmd}</code></dd></div>)}</dl>
            <p className="faint"><code>sf --help</code> lists them all, and <code>sf &lt;command&gt; --help</code> explains one.</p>
          </section>

          <section id="api">
            <h2 className="doc-title">API</h2>
            <p>For scripts. Make a token in <Link href="/app/settings#access" className="link">Settings</Link>, then send it with each request. A token reads your sessions and can save chats, but can&apos;t send, start or approve anything.</p>
            <pre className="cmd">{`curl -X POST ${apiAddress(origin)}/search \\
  -H "Authorization: Bearer $SF_TOKEN" -d '{"text": "login bug"}'`}</pre>
            <a className="link" href={`${DOCS}/agents.html#the-api`}>All operations <Icon name="external" /></a>
          </section>
        </article>
      </div>
    </>
  );
}
