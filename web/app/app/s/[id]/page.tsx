import type { Metadata } from 'next';
import { Link } from '@/components/link';
import { Chat } from '@/components/attach';
import type { Item } from '@/components/chat';
import { ChatHere, Delete } from '@/components/here';
import { CopyButton } from '@/components/copy';
import { Ago } from '@/components/ago';
import { Empty, kept, shownSession } from '@/components/dash';
import { AgentMark } from '@/components/agent-mark';
import { Icon } from '@/components/icons';
import { Prose } from '@/components/prose';
import { Scroll } from '@/components/scroll';
import { plainLine } from '@/lib/markdown';
import { agentName, attachCommand, fromAddon, progressOf, repoOf, shellWord, size, stateOf, titleOf, upper } from '@/lib/format';
import { conversation, didLine, toolLine } from '@/lib/talk';
import { DEMO, demoScreen } from '@/lib/demo';
import { LOCAL } from '@/lib/local';
import { personName } from '@/lib/overlap';
import { sfOr, type FileRow } from '@/lib/sf';
import { myTeams, teamOf } from '@/lib/team';
import { Said } from '@/components/team';
import { shareSession } from '../../team/actions';

// One session: the conversation as a chat, ending in what it asks or is doing; beside it the
// documents it wrote and what a terminal can do with it. All of it is one read (app_session).
// Beside its project's other sessions it is the same page (app/projects/[project]/[id]).
// A session of your own can be written to and attached to (components/attach.tsx), or in the local provider written to, stopped
// and deleted (components/here.tsx); the rest that acts is a command to copy.

const FEW = 5; // documents shown before the rest is asked for
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const download = (id: string, path: string) => `/app/s/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`;

/** This page's address. Next gives the project as it stands in it, encoded. */
const at = (id: string, project?: string) => `/app/${project ? `projects/${project}` : 's'}/${encodeURIComponent(id)}`;

type Props = { params: Promise<{ id: string; project?: string }>; searchParams: Promise<{ before?: string; doc?: string; from?: string; error?: string }> };

/** The same read as the page's own, once for both. */
const shownBy = (id: string, before?: string) => shownSession(id, Number(before) || undefined);

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const [{ id }, { before, doc }] = await Promise.all([params, searchParams]);
  if (doc) return { title: fileName(doc) };
  // The page says what went wrong.
  const shown = await shownBy(id, before).catch(() => null);
  return { title: shown ? titleOf(shown.session) : 'Session' };
}

export default kept(async function SessionPage({ params, searchParams }: Props) {
  const { id, project } = await params;
  const { before, doc, from, error } = await searchParams;
  // Called here, not placed as an element, so that its read is this page's own (kept).
  if (doc) return Document({ id, here: at(id, project), path: doc, from: Number(from) || 0 });

  const shown = await shownBy(id, before);
  const back = project ? [`/app/projects/${project}`, 'the project'] : !shown || stateOf(shown.session).group === 'done' ? ['/app/all', 'Sessions'] : ['/app', 'Now'];
  if (!shown) {
    return (
      <>
        <Link href={back[0]} className="link back"><Icon name="back" />{back[1]}</Link>
        <Empty title="Session not found" icon="find"><p>It may have been deleted, or it is not shared with you.</p></Empty>
      </>
    );
  }
  const { session: s, files, online } = shown;
  const st = stateOf(s);
  const attach = attachCommand(s);
  const ref = shellWord(s.ref ?? s.id);
  const agent = agentName(s.agent);
  const other = s.agent === 'codex' ? 'claude' : 'codex';
  const added = fromAddon(s);
  const person = s.owner ? personName(s.owner) : 'You';
  const waits = st.group === 'you' && !before;
  const works = st.group === 'work' && !before;
  const background = st.group === 'background' && !before;
  const { plan, count, step } = progressOf(s.progress);
  const talk = conversation(shown.messages, shown.steps);
  const last = talk.findLast((e) => e.kind === 'said');
  // A prompt, and what Claude Code says it needs, are not in the reply itself.
  const needs = waits && s.progress?.needs && !(last?.kind === 'said' && plainLine(last.text).includes(plainLine(s.progress.needs))) ? s.progress.needs : undefined;
  if (needs) talk.push({ kind: 'said', key: 'needs', role: 'assistant', text: upper(needs), ts: null });

  const items: Item[] = talk.map((e, i) => {
    const at = e.ts ? Date.parse(e.ts) : Math.max(Date.parse(s.updated_at), Date.parse(last?.ts ?? s.updated_at));
    if (e.kind === 'did') return {
      key: e.key, at,
      node: <li key={e.key} className="did"><details><summary>{didLine(e.tools)}<Icon name="chevron" /></summary><ol>{e.tools.map((t, k) => <li key={k}>{toolLine(t)}</li>)}</ol></details></li>,
    };
    // Once for a turn: what it said on the way there is moments apart.
    const next = talk.slice(i + 1).find((x) => x.kind === 'said' && x.key !== 'needs');
    const ends = next?.kind !== 'said' || next.role === 'user';
    const asks = waits && i === talk.findLastIndex((x) => x.kind === 'said') && e.role !== 'user';
    return e.role === 'user' ? {
      key: e.key, at, mine: e.text,
      node: <li key={e.key} className={`mine${e.from ? ' relayed' : ''}`}><div className="text" dir="auto">{e.text}</div><div className="said-by">{e.from ? `${e.from}, through sf · ` : s.owner && `${person} · `}<Ago at={e.ts} /></div></li>,
    } : {
      key: e.key, at,
      node: (
        <li key={e.key} className={`theirs${asks ? ' waits' : ''}${e.key === 'needs' ? ' needs' : ''}`}>
          <span className={`glyph ${s.agent}`}><AgentMark agent={s.agent} /></span>
          <div>{added ? <div className="text" dir="auto">{e.text}</div> : <Prose text={e.text} />}{ends && <div className="said-by">{e.ts && <Ago at={e.ts} />}{asks && <b>{st.label === 'Needs you' ? (s.owner ? `Waiting for ${person}` : 'Waiting for you') : st.label}</b>}</div>}</div>
        </li>
      ),
    };
  });
  const latest = at(id, project);
  const more = (
    <>
      {(shown.more || before) && (
        <li className="more">
          {shown.more && <Link href={`?before=${shown.messages[0].seq}`} className="button sm">Earlier messages</Link>}
          {before && <Link href={latest} className="button sm">Back to the latest</Link>}
        </li>
      )}
      {!shown.messages.length && <li className="more"><p className="faint">No messages synced yet.</p></li>}
    </>
  );
  const working = (works || background) && (
    <li className="theirs now">
      <span className={`glyph ${s.agent}`}><AgentMark agent={s.agent} /></span>
      <div>
        {works ? <div className="doing-now"><i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" /><span>{step}</span></div> : <p>Its turn is over, and it goes on by itself once this is done: {step}</p>}
        {!LOCAL && shown.seen_at && <div className="said-by">{online ? `${s.machine} reports every minute.` : <>{s.machine} is offline. It last reported <Ago at={shown.seen_at} />.</>}</div>}
      </div>
    </li>
  );

  return (
      <div className="desk">
        <section className="chat" aria-label="Conversation">
          <header>
            <Link href={back[0]} className="chat-back" aria-label={`Back to ${back[1]}`}><Icon name="back" /></Link>
            <div className="grow">
              <h1 dir="auto">{titleOf(s)}</h1>
              <p className="where">
                <span className={`agent ${s.agent}`}><AgentMark agent={s.agent} />{agent}</span>
                <span>{s.machine}{online === false && ', offline'}</span>
                {s.folder && <span title={s.folder}>{repoOf(s.folder)}{s.branch && !['main', 'HEAD'].includes(s.branch) && `, ${s.branch}`}</span>}
                {s.owner && <span>{person}</span>}
              </p>
            </div>
            {!added && !s.link && <span className={`state ${st.group}`}>{st.group === 'you' && s.owner ? 'Waiting' : st.label}</span>}
            <a href="#details" className="button sm to-details">Details</a>
          </header>
          {/* Only your own sessions, on a machine of yours: a teammate's or a cloud session is for reading. */}
          {LOCAL && !before && !added ? (
            <ChatHere key={s.id} s={s} agent={agent} items={items} more={more} working={working} />
          ) : attach && !before ? (
            <Chat key={s.id} session={s.id} machine={s.machine} offline={online === false} agent={agent} waits={waits && st.label === 'Needs you'} needs={s.progress?.needs ?? undefined} sample={DEMO ? demoScreen(s) : undefined}
              items={items} more={more} working={working} />
          ) : (
            <>
              <Scroll><ol className="talk">{more}{items.map((i) => i.node)}{working}</ol></Scroll>
              <footer><p className="faint">{added ? `From ${agent}, for you to read. Answer it there.` : attach || LOCAL ? <>These are earlier messages. <Link href={latest} className="link sm">Go to the latest</Link> to write to it.</> : s.owner ? `${person}'s session, for you to read` : s.link ? <>This is a copy. Answer where the thread runs. <a href={s.link} target="_blank" rel="noreferrer" className="link sm">Open in Claude <Icon name="external" /></a></> : 'This page shows the session; answer it where it runs'}</p></footer>
            </>
          )}
        </section>

        <aside id="details" aria-label="Details">
          {works && plan?.length ? (
            <section className="part">
              <h2>Progress <span>{count}</span></h2>
              <ol className="plan">
                {plan.map((p, i) => <li key={i} className={p.state}><span className="tick">{p.state === 'done' && <Icon name="check" />}</span><span>{p.text}<span className="sr"> ({p.state})</span></span></li>)}
              </ol>
            </section>
          ) : null}
          {!added && (
            <section className="part">
              <h2>Artifacts {files.length > 0 && <span>{files.length}</span>}</h2>
              {files.length ? (
                <div>
                  <Docs id={s.id} files={files.slice(0, FEW)} />
                  {files.length > FEW && <details className="more-docs"><summary className="link sm">{files.length - FEW} more<Icon name="chevron" className="icon go" /></summary><Docs id={s.id} files={files.slice(FEW)} /></details>}
                </div>
              ) : <p className="faint">None yet. Specs, reports and notes it writes show up here.</p>}
            </section>
          )}

          {!LOCAL && !added && !s.owner && Share({ id: s.id, team: s.team, error })}

          <details className="part from-terminal">
            <summary><h2>From a terminal <Icon name="chevron" /></h2></summary>
            <div className="cmds">
              {attach && <Copyable name="Open it live" text={attach} />}
              {attach && <Copyable name="Send it a message" text={`sf send ${ref} "…"`} />}
              {/* What it waits on is encrypted, so this site's server can't tell a request for permission from a question. */}
              {attach && waits && st.label === 'Needs you' && <Copyable name="If it wants permission, allow it" text={`sf approve ${ref}`} />}
              {attach && waits && st.label === 'Needs you' && <Copyable name="Or refuse" text={`sf deny ${ref}`} />}
              {attach && works && <Copyable name="Interrupt what it is doing" text={`sf stop ${ref}`} />}
              {added ? ['claude', 'codex'].map((a) => <Copyable key={a} name={`Give it to ${agentName(a)} to read`} text={`sf fork ${ref} --agent ${a}`} />) : <>
                <Copyable name="Carry on in a copy" text={`sf fork ${ref}`} />
                <Copyable name={`Carry on in ${agentName(other)}`} text={`sf fork ${ref} --agent ${other}`} />
              </>}
              <Copyable name={added ? 'Read all of it' : 'Read every step'} text={`sf show ${ref} --full`} />
              {/* sf files reads the cloud, so it needs a sign-in. */}
              {!LOCAL && files.length > 0 && <Copyable name="Print a document it wrote" text={`sf files ${ref} -- ${shellWord(files[0].path)}`} />}
            </div>
          </details>
          {LOCAL && <Delete id={s.id} />}
        </aside>
      </div>
  );
});

const Docs = ({ id, files }: { id: string; files: FileRow[] }) => (
  <ul className="arts">
    {files.map((f) => (
      <li key={f.path}>
        <Link href={`?doc=${encodeURIComponent(f.path)}`} title={f.path}>
          <Icon name="doc" />
          <span className="grow"><span className="t">{fileName(f.path)}</span><span className="m">{size(f.size_bytes)} · <Ago at={f.updated_at} /></span></span>
        </Link>
        <a href={download(id, f.path)} download className="copy" aria-label={`Download ${fileName(f.path)}`} title="Download"><Icon name="download" /></a>
      </li>
    ))}
  </ul>
);

const Copyable = ({ name, text }: { name: string; text: string }) => <div><span>{name}</span><code>{text}</code><CopyButton text={text} label={`Copy: ${name}`} className="copy" iconOnly /></div>;

/** Who else sees this session of yours, and a way to share it with a team by itself or end that. For people in a team. */
async function Share({ id, team, error }: { id: string; team?: string | null; error?: string }) {
  const { teams } = await myTeams();
  if (!teams.length) return null;
  const single = team ? (await teamOf(team)).shared.some((x) => x.session === id) : false;
  return (
    <section className="part">
      <h2>Team</h2>
      <Said q={{ error }} />
      {team && !single ? <p className="faint">{team} sees this session: its folder or its machine is the team&apos;s.</p> : (
        <form action={shareSession} className="stack">
          <input type="hidden" name="session" value={id} />
          <p className="faint">{team ? `You shared this session with ${team}.` : 'Only you see this session. Share it and the team can read all of it, later messages too.'}</p>
          {team ? <><input type="hidden" name="team" value={team} /><input type="hidden" name="stop" value="1" /></>
            : teams.length === 1 ? <input type="hidden" name="team" value={teams[0].team} />
            : <select name="team" className="input" aria-label="Team">{teams.map((t) => <option key={t.team}>{t.team}</option>)}</select>}
          <button className="button sm">{team ? 'Stop sharing' : teams.length === 1 ? `Share with ${teams[0].team}` : 'Share'}</button>
        </form>
      )}
    </section>
  );
}

/** A document the session wrote, to read here. */
async function Document({ id, here, path, from }: { id: string; here: string; path: string; from: number }) {
  const file = await sfOr('read', { id, path, offset: from });
  return (
    <>
      <Link href={here} className="link back"><Icon name="back" />Back to the session</Link>
      <header className="s-head doc-head"><h1 className="page-title">{fileName(path)}</h1><p className="where"><span>{path}</span></p>{!('error' in file) && <div><a href={download(id, file.path)} download className="button sm"><Icon name="download" />Download</a></div>}</header>
      {'error' in file ? <p className="alert">{file.error}</p> : (
        <article className="card paper">
          {/\.(md|markdown|txt)$/i.test(path) ? <Prose text={file.text} /> : <pre className="raw">{file.text}</pre>}
        </article>
      )}
      {!('error' in file) && (from > 0 || file.next_offset !== null) && (
        <div className="row">
          {from > 0 && <Link href={`${here}?doc=${encodeURIComponent(path)}`} className="button sm">From the start</Link>}
          {file.next_offset !== null && <Link href={`${here}?doc=${encodeURIComponent(path)}&from=${file.next_offset}`} className="button sm">Read on <Icon name="arrow" /></Link>}
        </div>
      )}
    </>
  );
}
