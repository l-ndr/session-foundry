import { appendFileSync, closeSync, constants, copyFileSync, linkSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isAgent, type AgentName, type Message, type SessionInfo, type SfSession, type Source } from '../model.js';
import { oneLine, scanJsonl, uuidv4, uuidv7 } from '../util.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import { addonReader } from './addon.js';

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd?: string;
}

/** Reading what was said: all there is to an add-on's sessions. */
export interface Reader {
  /** Transcript files in a config folder, and the metadata of one of them. */
  files(dir: string): string[];
  /** The folder with what the agent keeps of a session outside its transcript, where it keeps any. */
  folderOf?(file: string): string;
  info(file: string, account: string): SessionInfo | undefined;
  /**
   * Titles the agent stores outside the transcript, by native id. Applied on
   * top of `info` so a rename shows even when the transcript did not change.
   */
  titles?(dir: string): Map<string, string>;
  read(file: string): SfSession;
  /**
   * What one parsed transcript line says in the conversation itself: the
   * person's input or the agent's text. Undefined for everything else (tool
   * calls and results, thinking, injected context).
   */
  said(line: any): Message | undefined;
}

export interface AgentAdapter extends Reader {
  name: AgentName;
  /** Program the user runs, for doctor checks. */
  binary: string;
  /** The env var that points the agent at another config folder. */
  envVar: string;
  defaultDir(): string;
  /** Look-alike folders in $HOME, e.g. ~/.claude-work, become accounts too. */
  lookalikePrefix: string;
  /** What the agent keeps in its folder, which tells one from another program's (~/.claude-mem). */
  marks: string[];
  /**
   * Writes a session into `dir` as a new one; returns the new native id and file path.
   * `cwd` is the folder the agent will be started in on this machine, `from`
   * the title of the session it is a fork of.
   */
  write(dir: string, session: SfSession, note: string | undefined, cwd: string, from?: string): { sessionId: string; file: string };
  /**
   * Copies a native transcript of this same agent into `dir` (its own account
   * or another) as a new session with an id and a title of its own.
   */
  fork(file: string, info: SessionInfo, dir: string, cwd: string): { sessionId: string; file: string };
  resume(dir: string, sessionId: string, prompt?: string): Launch;
  /** `name` titles the session where the agent takes one at start (Claude's --name). */
  start(dir: string, prompt?: string, name?: string): Launch;
  login(dir: string): Launch;
  email(dir: string): string | undefined;
  /** The agent's own report on its login, fast and offline, and how to read it. */
  authStatus(dir: string): Launch;
  readAuthStatus(out: string, code: number, dir: string): AuthReading;
  /**
   * A sign-in that a person finishes on another device: the agent prints a
   * link (and a code to enter there, or asks for one back on stdin: `paste`).
   */
  remoteLogin(dir: string): Launch;
  remoteLoginPastes: boolean;
  /** Files a new login changes, so a report is sent soon after. */
  credentialFiles(dir: string): string[];
}

export interface AuthReading {
  state: 'signed-in' | 'signed-out' | 'unknown';
  /** How it is signed in, in the agent's words (claude.ai, chatgpt, api-key...). */
  method?: string;
  email?: string;
  /** When the agent says the login ends, if it says. */
  expiresAt?: string;
  detail?: string;
}

// The agent and the uploader discover .jsonl files while we work. Publish
// only a completed fork, without replacing a file that appeared meanwhile.
function writeSession(file: string, write: (fd: number) => void) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.part';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      write(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file);
    } catch (err) {
      // Windows can report EISDIR for an unsupported hard link on FAT or exFAT.
      // The source is our regular file. An existing destination still fails the exclusive copy.
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EISDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      copyFileSync(tmp, file, constants.COPYFILE_EXCL);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Copies a transcript line by line through `edit` (they can be larger than one
 * string may be), then adds `end`. A last line still being written is left out.
 */
function forkLines(file: string, target: string, edit: (line: any) => boolean, end: object[] = []) {
  const invalid = () => { throw new Error('Cannot fork an incomplete or damaged transcript. Check the original session and retry sf fork.'); };
  writeSession(target, (fd) => {
    let stamped = false;
    scanJsonl(file, (j) => {
      if (!j || typeof j !== 'object' || Array.isArray(j)) invalid();
      if (edit(j)) stamped = true;
      appendFileSync(fd, JSON.stringify(j) + '\n');
    }, Infinity, invalid);
    // A valid JSON fragment with no session identity won't resume as the fork.
    if (!stamped) invalid();
    for (const j of end) appendFileSync(fd, JSON.stringify(j) + '\n');
  });
}

/** What a fork is called in every list, so it isn't taken for the session it came from. */
const forkTitle = (title: string | undefined) => (title ? oneLine(`Fork: ${title.replace(/^(Fork: )+/, '')}`, 70) : undefined);

/** Codex keeps names in this append-only index, not in the transcript. */
function nameCodexFork(dir: string, id: string, from: string | undefined) {
  const title = forkTitle(from);
  if (title) appendFileSync(path.join(dir, 'session_index.jsonl'), JSON.stringify({ id, thread_name: title, updated_at: new Date().toISOString() }) + '\n', { mode: 0o600 });
}

const claudeAdapter: AgentAdapter = {
  name: 'claude',
  binary: 'claude',
  envVar: 'CLAUDE_CONFIG_DIR',
  defaultDir: claude.CLAUDE_DEFAULT_DIR,
  lookalikePrefix: '.claude-',
  marks: ['.claude.json', '.credentials.json', 'projects'],
  files: claude.claudeFiles,
  folderOf: claude.claudeFolderOf,
  info: claude.claudeInfo,
  read: claude.readClaudeSession,
  said: claude.claudeSaid,
  write(dir, session, note, cwd, from) {
    const { sessionId, jsonl } = claude.writeClaude(session, { note, cwd });
    const file = claude.sessionPath(dir, cwd, sessionId);
    const customTitle = forkTitle(from);
    const title = customTitle ? JSON.stringify({ type: 'custom-title', customTitle, sessionId }) + '\n' : '';
    writeSession(file, (fd) => writeFileSync(fd, jsonl + title));
    return { sessionId, file };
  },
  fork(file, info, dir, cwd) {
    // Claude Code finds sessions by the folder it starts in, so file the fork
    // under that folder, and point its lines there when it came from another path.
    const moved = Boolean(info.cwd && info.cwd !== cwd);
    const sessionId = uuidv4();
    const target = claude.sessionPath(dir, cwd, sessionId);
    const customTitle = forkTitle(info.title);
    forkLines(
      file,
      target,
      (j) => {
        if ('sessionId' in j) j.sessionId = sessionId;
        if (moved && j.cwd === info.cwd) j.cwd = cwd;
        return j.sessionId === sessionId;
      },
      customTitle ? [{ type: 'custom-title', customTitle, sessionId }] : [],
    );
    return { sessionId, file: target };
  },
  resume: (dir, id, prompt) => claude.claudeResume(dir, id, prompt),
  start: (dir, prompt, name) => claude.claudeNew(dir, prompt, name),
  login: (dir) => claude.claudeLogin(dir),
  email: claude.claudeAccountEmail,
  authStatus: claude.claudeAuthStatus,
  readAuthStatus: claude.readClaudeAuthStatus,
  remoteLogin: claude.claudeRemoteLogin,
  remoteLoginPastes: true,
  credentialFiles: claude.claudeCredentialFiles,
};

const codexAdapter: AgentAdapter = {
  name: 'codex',
  binary: 'codex',
  envVar: 'CODEX_HOME',
  defaultDir: codex.CODEX_DEFAULT_DIR,
  lookalikePrefix: '.codex-',
  marks: ['auth.json', 'config.toml', 'sessions'],
  files: codex.codexFiles,
  info: codex.codexInfo,
  titles: codex.codexTitles,
  read: codex.readCodexSession,
  said: codex.codexSaid,
  write(dir, session, note, cwd, from) {
    const r = codex.writeCodex(session, { note, cwd, modelProvider: codex.codexModelProvider(dir) });
    const file = path.join(dir, r.file);
    writeSession(file, (fd) => writeFileSync(fd, r.jsonl));
    nameCodexFork(dir, r.sessionId, from);
    return { sessionId: r.sessionId, file };
  },
  fork(file, info, dir) {
    // Codex resumes by id from any folder, so the lines need no path change.
    const sessionId = uuidv7();
    const target = path.join(dir, codex.rolloutPath(new Date(), sessionId));
    const modelProvider = codex.codexModelProvider(dir);
    forkLines(file, target, (j) => {
      if (j.type !== 'session_meta' || !j.payload || typeof j.payload !== 'object' || Array.isArray(j.payload)) return false;
      j.payload.id = sessionId;
      if (j.payload.session_id) j.payload.session_id = sessionId;
      j.payload.model_provider = modelProvider;
      return true;
    });
    nameCodexFork(dir, sessionId, info.title);
    return { sessionId, file: target };
  },
  resume: (dir, id, prompt) => codex.codexResume(dir, id, prompt),
  start: (dir, prompt) => codex.codexNew(dir, prompt),
  login: (dir) => codex.codexLogin(dir),
  email: codex.codexAccountEmail,
  authStatus: codex.codexAuthStatus,
  readAuthStatus: codex.readCodexAuthStatus,
  remoteLogin: codex.codexRemoteLogin,
  remoteLoginPastes: false,
  credentialFiles: codex.codexCredentialFiles,
};

export const ADAPTERS: Record<AgentName, AgentAdapter> = { claude: claudeAdapter, codex: codexAdapter };

/** How to read a session, whatever it is from. */
export const readerOf = (s: Source): Reader => (isAgent(s) ? ADAPTERS[s] : addonReader(s));

export function adapter(name: string): AgentAdapter {
  if (!Object.hasOwn(ADAPTERS, name)) throw new Error(`Unknown agent "${name}". Known: ${Object.keys(ADAPTERS).join(', ')}`);
  return ADAPTERS[name as AgentName];
}

