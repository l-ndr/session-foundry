import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { findAccount, type Account } from './accounts.js';
import { ADAPTERS, readerOf, type Launch } from './agents/index.js';
import type { Entry } from './catalog.js';
import { isAgent, type AgentName, type SfSession, type Source } from './model.js';
import { handoffPrompt, readingPrompt } from './translate.js';
import { envWith, makeStateDir, sfStateDir, stripControl, writeJson } from './util.js';
import { program } from './program.js';

/** Every way starts a new session; the one it is based on is never continued or changed. */
export type Method = 'fork' | 'translate' | 'handoff';

export interface ForkPlan {
  method: Method;
  to: Account;
  /** What will be shown to the user before running. */
  summary: string;
  /** Present when a file has to be written first. */
  prepare?: () => { sessionId: string; file?: string };
  launch: (sessionId: string) => Launch;
  crossProvider: boolean;
}

export interface ForkOptions {
  agent?: AgentName;
  account?: string;
  prompt?: string;
  /** Skip rewriting the transcript; start fresh with a summary prompt. */
  handoff?: boolean;
  /** What the cloud has saved of a session whose whole transcript isn't there (engine.ts savedConversation). */
  saved?: SfSession;
}

/** A session written to in the last two minutes is treated as still running somewhere. */
export function looksRunning(file: string, now = Date.now()): boolean {
  try {
    return now - statSync(file).mtimeMs < 120_000;
  } catch {
    return false;
  }
}

function sameOrDefault(agent: AgentName, account: string): Account {
  try {
    return findAccount(agent, account);
  } catch {
    // A session from another machine whose account doesn't exist here.
    return findAccount(agent);
  }
}

/** Decides how to start a session based on another, without changing anything yet. */
export function planFork(from: Entry, opts: ForkOptions = {}): ForkPlan {
  // What an add-on brought has no agent of its own to go on in.
  const agent = opts.agent ?? (isAgent(from.agent) ? from.agent : 'claude');
  const to = opts.account ? findAccount(agent, opts.account) : agent === from.agent ? sameOrDefault(agent, from.account) : findAccount(agent);
  const target = ADAPTERS[agent];
  const crossProvider = agent !== from.agent;
  // Where the agent will start here: the session's folder if this machine has it, otherwise the current one.
  const cwd = from.cwd && existsSync(from.cwd) ? from.cwd : process.cwd();
  const label = `${from.machine ? from.machine + ':' : ''}${from.agent}/${from.account} ${from.id}`;

  if (opts.handoff) return handoffPlan(from, to, opts);

  // Said to the agent at the end of the history: what it is missing.
  const partial =
    opts.saved &&
    `It was written from the conversation saved in the cloud, as of ${from.updatedAt}: long command output and edits are shortened, ` +
      'and what was read is not included. Read files again before relying on them.';

  if (!crossProvider) {
    return {
      method: 'fork',
      to,
      crossProvider,
      summary: `Forking ${label} into a new session under ${agent}/${to.name}; the original is untouched.`,
      prepare: () => (opts.saved ? target.write(to.dir, opts.saved, `(This session is a fork, made by session foundry. ${partial})`, cwd, from.title) : target.fork(from.path, from, to.dir, cwd)),
      launch: (id) => ({ ...target.resume(to.dir, id, opts.prompt), cwd }),
    };
  }

  const read = () => opts.saved ?? readerOf(from.agent).read(from.path);
  if (!isAgent(from.agent)) {
    // One message of the person's with all of it in it: written as the agent's own, what others said would be its words.
    const given = (): SfSession => ({ agent, nativeId: from.nativeId, events: [{ kind: 'message', role: 'user', text: readingPrompt(read(), from.title) }] });
    return {
      method: 'translate',
      to,
      crossProvider,
      summary: `Starting a new ${agent} session under ${agent}/${to.name} with ${label} to read. It will be sent to ${agent}'s provider.`,
      prepare: () => target.write(to.dir, given(), '(This was added by session foundry. Nothing was asked about it yet.)', cwd, from.title),
      launch: (id) => ({ ...target.resume(to.dir, id, opts.prompt), cwd }),
    };
  }

  const note =
    `(Session continued from ${from.agent} by session foundry. Shell commands are kept as commands; ` +
    `other tool calls from ${from.agent} are shown as text. Hidden reasoning from ${from.agent} is not carried over.${partial ? ` ${partial}` : ''})`;
  return {
    method: 'translate',
    to,
    crossProvider,
    summary: `Forking ${label} into a new ${agent} session under ${agent}/${to.name}; the original is untouched. Its history will be sent to ${agent}'s provider.`,
    prepare: () => target.write(to.dir, read(), note, cwd, from.title),
    launch: (id) => ({ ...target.resume(to.dir, id, opts.prompt), cwd }),
  };
}

/**
 * The longest prompt that can go on a command line: Linux takes 128 KB in one
 * argument, and Windows 32,767 characters on the whole line.
 */
const PROMPT_BYTES = process.platform === 'win32' ? 24_000 : 120_000;

/** The history as one prompt, shorter where it wouldn't fit beside what comes next. */
function fittingPrompt(session: SfSession, title: string | undefined, next: string): string {
  for (let max = 60_000; ; max = Math.floor(max * 0.8)) {
    const prompt = (isAgent(session.agent) ? handoffPrompt(session, max) : readingPrompt(session, title, max)) + next;
    if (Buffer.byteLength(prompt) <= PROMPT_BYTES || max < 5000) return prompt;
  }
}

export function handoffPlan(from: Entry, to: Account, opts: ForkOptions): ForkPlan {
  const target = ADAPTERS[to.agent];
  return {
    method: 'handoff',
    to,
    crossProvider: to.agent !== from.agent,
    summary: `Starting a new ${to.agent} session under ${to.agent}/${to.name} with a summary of ${from.agent}/${from.account} ${from.id} as its first prompt.`,
    launch: () => {
      const session = opts.saved ?? readerOf(from.agent).read(from.path);
      return { ...target.start(to.dir, fittingPrompt(session, from.title, opts.prompt ? `\n\n## Next instruction\n${opts.prompt}` : '')), cwd: from.cwd };
    },
  };
}

/** The folder a launch starts in: its own if this machine has it, otherwise the current one, which it says. */
export function startFolder(l: Launch): string {
  const cwd = l.cwd && existsSync(l.cwd) ? l.cwd : process.cwd();
  // The folder's name can be another machine's, or a teammate's.
  if (l.cwd && cwd !== l.cwd) process.stderr.write(`Note: ${stripControl(l.cwd)} doesn't exist on this machine; starting in ${cwd}.\n`);
  return cwd;
}

export function run(l: Launch): Promise<number> {
  const env = envWith(l.env);
  const cwd = startFolder(l);
  return new Promise((resolve) => {
    const child = spawn(...program(l.command, l.args, env), { stdio: 'inherit', env, cwd });
    child.on('error', (err: NodeJS.ErrnoException) => {
      process.stderr.write(err.code === 'ENOENT' ? `"${l.command}" is not installed or not on PATH.\n` : `${err.message}\n`);
      resolve(127);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/** Moving history to another provider asks once per direction, then remembers the answer. */
function consentFile() {
  return path.join(sfStateDir(), 'consents.json');
}

export function hasConsent(from: Source, to: AgentName): boolean {
  try {
    return JSON.parse(readFileSync(consentFile(), 'utf8'))[`${from}->${to}`] === true;
  } catch {
    return false;
  }
}

export function recordConsent(from: Source, to: AgentName) {
  let all: Record<string, boolean> = {};
  try {
    all = JSON.parse(readFileSync(consentFile(), 'utf8'));
  } catch {
    /* first */
  }
  all[`${from}->${to}`] = true;
  makeStateDir();
  writeJson(consentFile(), all, true);
}
