import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ADAPTERS } from '../agents/index.js';
import { hookEntries } from '../hooks.js';
import { alive, envWith, LOG_SAYS_WHY, makeStateDir, sayHere, sfStateDir, stripControl, writeJson } from '../util.js';
import type { Author } from './protocol.js';

/**
 * Claude Code sessions that sf starts for another machine run as Claude
 * Code's own background sessions (`claude --bg`), not as sf's children:
 * Claude Code's supervisor keeps them, so they go on while sf is stopped or
 * upgraded, and the person can open one with `claude attach` (or see them all
 * in `claude agents`) like any session of theirs.
 *
 * sf talks to them only through hooks, the way it reaches sessions open in a
 * terminal (terminal.ts, hook.ts): the settings it starts them with turn on
 * sf's hooks with SF_OWNED=1. Messages go in through the inbox, replies and
 * approvals come out through the outbox, and a PermissionRequest hook holds
 * each approval until sf approve / deny answers it.
 *
 * Verified on Claude Code 2.1.352: --bg ignores --session-id (the id comes
 * from `claude agents --json`, found by the --name sf gives it, which is also
 * the session's title); resuming a session that ran in the background with
 * any flag starts a copy, so such a session is resumed with none and keeps
 * the options it was started with. On 2.1.358: without a prompt, --bg --resume
 * opens the session idle; while it is running, in the background or anywhere
 * else, it starts a copy ("backgrounded · <id>" names what started), so a
 * running one is stopped first (claude stop keeps the conversation), or gets
 * its messages through its hooks; and SIGTERM closes one in a terminal the way
 * /exit does.
 */

export interface BgSession {
  /** The short id that attach, stop and rm take. */
  id: string;
  /** Its process, while it runs. */
  pid?: number | null;
  sessionId: string;
  name?: string;
  cwd?: string;
  state?: string;
  status?: string | null;
  waitingFor?: string | null;
  startedAt?: number | string;
}

/** How long claude --bg and claude agents may take. */
const CLI_MS = 30_000;
/** How long a new session may take to show up in claude agents. */
const SHOW_UP_MS = 20_000;

function env(dir: string): NodeJS.ProcessEnv {
  return envWith({ SF_HOSTED: undefined, ...ADAPTERS.claude.resume(dir, '').env });
}

/** A program found on PATH (or the path given, if it exists). */
export function which(binary: string): string | undefined {
  if (binary.includes(path.sep)) return existsSync(binary) ? binary : undefined;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, binary);
    if (dir && existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Whether this claude has background sessions. Asked once per installed
 * version (the file's date), since starting claude takes a moment.
 */
export function bgSupported(binary = 'claude'): boolean {
  if (process.platform === 'win32') return false;
  const bin = which(binary);
  if (!bin) return false;
  let stamp = '';
  try {
    const st = statSync(bin);
    stamp = `${bin}:${st.mtimeMs}:${st.size}`;
  } catch {
    return false;
  }
  const cache = path.join(sfStateDir(), 'claude-bg.json');
  try {
    const c = JSON.parse(readFileSync(cache, 'utf8'));
    if (c.stamp === stamp) return c.ok === true;
  } catch {
    /* ask */
  }
  const r = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: CLI_MS });
  const ok = r.status === 0 && /--bg\b/.test(r.stdout ?? '') && /\battach\b/.test(r.stdout ?? '');
  try {
    makeStateDir();
    writeJson(cache, { stamp, ok });
  } catch {
    /* asked again next time */
  }
  return ok;
}

function run(binary: string, args: string[], dir: string, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env: env(dir), cwd, encoding: 'utf8', timeout: CLI_MS, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // This error goes to another machine, and Claude's output can include the prompt or settings.
      sayHere(`claude ${args[0]}`, stderr || stdout || `exit ${err.code ?? err.signal}`);
      reject(new Error(`claude ${args[0]} failed; ${LOG_SAYS_WHY}`));
    });
  });
}

/** Every session Claude Code lists for this account: background ones (finished ones too), and those open elsewhere. */
async function listed(dir: string, binary: string): Promise<any[]> {
  const text = await run(binary, ['agents', '--json', '--all'], dir);
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list)) return list.filter((s) => s && typeof s.sessionId === 'string');
  } catch {
    // A parse error may quote private output from Claude.
  }
  throw new Error('Could not read the session list. Check claude agents --json --all on that machine.');
}

/** Only background sessions have the short id. */
const background = (list: any[]): BgSession[] => list.filter((s) => typeof s.id === 'string');

/** Background sessions of this account, finished ones too. */
export async function bgList(dir: string, binary = 'claude'): Promise<BgSession[]> {
  return background(await listed(dir, binary));
}

/** A session open outside the background: its process, whether it is between turns, and whether that is a terminal (not an editor or a script). */
export interface OpenSession {
  pid: number;
  idle: boolean;
  terminal: boolean;
}

/** Where Claude Code has a session: in the background, or open somewhere else. */
export async function whereIs(dir: string, sessionId: string, binary = 'claude'): Promise<{ bg?: BgSession; open?: OpenSession }> {
  const list = (await listed(dir, binary)).filter((s) => s.sessionId === sessionId);
  // --all includes finished background entries even after a terminal has reopened the session.
  const history = background(list);
  const bg = history.find((s) => s.pid);
  // The terminal sf attach just closed may still appear in the next list.
  const o = list.find((s) => typeof s.id !== 'string' && Number.isInteger(s.pid) && s.pid > 1 && alive(s.pid));
  if (bg || !o) return { bg: bg ?? history[0] };
  let entrypoint: unknown;
  try {
    // Claude Code's own note of the process; the list leaves out what opened it.
    const note = JSON.parse(readFileSync(path.join(dir, 'sessions', `${o.pid}.json`), 'utf8'));
    if (note.sessionId === sessionId) entrypoint = note.entrypoint;
  } catch {
    /* not known to be a terminal */
  }
  return { open: { pid: o.pid, idle: o.status === 'idle', terminal: entrypoint === 'cli' } };
}

/** Closes Claude Code in a terminal, as /exit would, and waits until it is gone; false if it stays. */
export async function closeOpen(pid: number, ms = 10_000): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM');
    for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * What a session sf starts runs with: sf's hooks and SF_OWNED. Where the
 * account has sf's hooks already (sf remote on), only what they lack, so no
 * hook runs twice.
 */
export function bgSettings(dir: string): string {
  const all = hookEntries('claude', { owned: true });
  let has: string[] = [];
  // Claude's own to-do list, off by default on newer models: sf inbox shows how far a session is from it.
  let todos = process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? '1';
  try {
    // sf's hooks for this state folder; ones for another (another sf, a test) don't reach this one.
    const text = readFileSync(path.join(dir, 'settings.json'), 'utf8');
    const mine = (groups: unknown) => ['hook-main.js', JSON.stringify(sfStateDir()).slice(1, -1)].every((part) => JSON.stringify(groups).includes(part));
    has = Object.entries(JSON.parse(text).hooks ?? {}).filter(([, groups]) => mine(groups)).map(([event]) => event);
    todos = String(JSON.parse(text).env?.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? todos);
  } catch {
    /* none */
  }
  const hooks = Object.fromEntries(Object.entries(all).filter(([event]) => !has.includes(event)));
  return JSON.stringify({ env: { SF_OWNED: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: todos }, hooks });
}

/** The first prompt: the message itself goes in through the hook that reads the token (hook.ts START_TOKEN). */
export function startPrompt(token: string, by: Author): string {
  return `[sf ${token}] Message ${by === 'user' ? 'from your user, ' : ''}sent with Session Foundry (sf); it follows below.`;
}

/**
 * Starts a background session, or wakes one, and answers with its ids.
 * `resume` is a session id; without it the session is new. Without a message
 * (`token`), a resumed one opens idle, for someone to type in.
 */
export async function bgStart(o: { dir: string; cwd: string; token?: string; by?: Author; name?: string; resume?: string; binary?: string }): Promise<BgSession> {
  const binary = o.binary ?? 'claude';
  const prompt = o.token ? [startPrompt(o.token, o.by ?? 'agent')] : [];
  const settings = ['--settings', bgSettings(o.dir)];
  let args: string[];
  // Sessions already listed under this name, so a new one is told apart from them.
  let before = new Set<string>();
  let known: BgSession | undefined;
  if (o.resume) {
    const { bg, open } = await whereIs(o.dir, o.resume, binary);
    if (open || bg?.pid) throw new Error('that session is already running. Check claude agents before sending again.');
    known = bg;
    // Ran in the background before: woken with no flags, or Claude Code would start a copy.
    // Otherwise it keeps its own title: --name would rename the person's session.
    args = known ? ['--bg', '--resume', o.resume, ...prompt] : ['--bg', '--resume', o.resume, ...settings, ...prompt];
  } else {
    // Without a name from the sender, one that says nothing: it goes on the command line, and the list below finds the session by it.
    const name = o.name || `sf-${(o.token ?? 'new').slice(0, 8)}`;
    before = new Set((await bgList(o.dir, binary)).filter((s) => s.name === name).map((s) => s.sessionId));
    o = { ...o, name };
    args = ['--bg', '--name', name, ...settings, ...prompt];
  }
  const said = await run(binary, args, o.dir, o.cwd);
  const started = /^\s*backgrounded\W+([0-9a-f]{8})\b/m.exec(stripControl(said))?.[1];
  const until = Date.now() + SHOW_UP_MS;
  while (Date.now() < until) {
    // If Claude named the process it launched, wait for that exact entry.
    // A same-name start or a reopened original may show up before it.
    const list = (await bgList(o.dir, binary)).filter((s) => !started || s.id === started);
    // Someone opened it meanwhile, so Claude Code started a copy: two of them would do the same work.
    if (started && list.length > 1) throw new Error('More than one session has that short id. Check claude agents on that machine.');
    const copy = o.resume && started ? list.find((s) => s.sessionId !== o.resume) : undefined;
    if (copy) {
      await bgStop(o.dir, copy.id, binary);
      throw new Error('that session was opened meanwhile, so Claude Code started a copy, which sf stopped; send the message again');
    }
    // One that ran before is listed all along, so its process says that it is back.
    const found = list.filter((s) => o.resume
      ? s.sessionId === o.resume && (!known || s.pid || started)
      : (started || s.name === o.name) && !before.has(s.sessionId));
    if (found.length > 1) throw new Error('More than one session matched the launch. Check claude agents on that machine.');
    if (found.length) return found[0];
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('claude started the background session, but it did not show up in claude agents');
}

/** Stops a background session; its conversation stays, and claude attach opens it again. */
export async function bgStop(dir: string, id: string, binary = 'claude') {
  await run(binary, ['stop', id], dir);
}
