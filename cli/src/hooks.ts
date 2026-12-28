import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAccounts, type Account } from './accounts.js';
import type { AgentName } from './model.js';
import { nativeCheck } from './sync/daemon.js';
import { nodePath, sfStateDir, writeJson } from './util.js';

/**
 * sf remote on: adds sf's hooks to every Claude Code and Codex account on this
 * machine, so messages sent with sf reach sessions open in a terminal (see
 * cli/src/remote/hook.ts for what each one does). Claude reads them from the
 * account's settings.json, Codex from its hooks.json. Only sf's own entries
 * are ever changed; anything else in those files stays as it is.
 */

const MARK = 'hook-main.js';
/** The waiting hook's limit, a little over how long it waits (WAIT_MAX_MS). */
const WAIT_TIMEOUT_S = 24 * 3600;
const QUICK_TIMEOUT_S = 10;

type Handler = Record<string, unknown>;
type Groups = { matcher?: string; hooks: Handler[] }[];

export function hookScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote', MARK);
}

/**
 * A word of the line Codex runs for a hook. Codex has no form without a shell: on macOS and Linux
 * the line goes to the person's shell as one argument (hooks/src/engine/command_runner.rs there),
 * so each word is in single quotes, where a shell leaves everything as it is. A quote or a backslash
 * goes outside them, escaped, because fish reads \' and \\ inside single quotes as well.
 */
const quote = (s: string) => `'${s.replace(/['\\]/g, "'\\$&'")}'`;
/**
 * The same for Windows, where Codex gives the line to cmd.exe /C in quotes of its own: double quotes,
 * in which cmd leaves all but a %NAME% alone, with the backslashes doubled that the program started
 * would read as escaping a quote (before one, and at the end of the word).
 */
const quoteWindows = (s: string) => `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;

/**
 * The native program runs sf's hooks in Node's place: the waiting hook
 * (sf-check --wait) at a megabyte or two where Node takes ~45 MB for each open
 * session, and the hooks on every tool call (sf-check --hook), starting Node
 * only when a message waits or a reply goes back: a few milliseconds per tool
 * call instead of two Node starts (~80 ms). Not on Windows, where it is built
 * without a console. nativeCheck accepts only the version this sf was written
 * for, which has both.
 */
export function nativeHooks(): string | undefined {
  return process.platform === 'win32' ? undefined : nativeCheck();
}

/**
 * What each agent runs, by its own event names. Claude gets the program and
 * its arguments without a shell (with `args`, Claude Code starts `command`
 * itself); Codex gets one line for a shell, each word quoted for it. `owned`:
 * also PermissionRequest, for the background sessions sf starts
 * (cli/src/remote/claude-bg.ts).
 */
export function hookEntries(agent: AgentName, o: { node?: string; script?: string; state?: string; hooks?: string; owned?: boolean } = {}): Record<string, Groups> {
  const { node = nodePath(), script = hookScript(), state = sfStateDir() } = o;
  const hooks = 'hooks' in o ? o.hooks : nativeHooks();
  // Node's own hooks where the native program can't run them (Windows).
  const argv = (a: AgentName, event: string) => (hooks && event !== 'wait' ? [hooks, '--hook', state, node, script, a, event] : [node, script, a, event, state]);
  const claude = (event: string, extra: Handler = {}): Handler => {
    const [command, ...args] = argv('claude', event);
    return { type: 'command', command, args, timeout: QUICK_TIMEOUT_S, ...extra };
  };
  const codex = (event: string): Handler => {
    const words = argv('codex', event);
    return { type: 'command', command: words.map(quote).join(' '), commandWindows: words.map(quoteWindows).join(' '), timeout: QUICK_TIMEOUT_S };
  };
  if (agent === 'claude') {
    const wait = { asyncRewake: true, timeout: WAIT_TIMEOUT_S };
    const waiting = hooks ? { type: 'command', command: hooks, args: ['--wait', state, node, script], ...wait } : claude('wait', wait);
    // Holds an approval until it is answered from another machine, so always Node (it reports and waits).
    const perm = { type: 'command', command: node, args: [script, 'claude', 'perm', state], timeout: WAIT_TIMEOUT_S };
    return {
      ...(o.owned ? { PermissionRequest: [{ hooks: [perm] }], Notification: [{ hooks: [claude('notify')] }] } : {}),
      SessionStart: [{ hooks: [claude('start'), waiting] }],
      UserPromptSubmit: [{ hooks: [claude('prompt')] }],
      PreToolUse: [{ hooks: [claude('pre')] }],
      PostToolUse: [{ hooks: [claude('tool')] }],
      Stop: [{ hooks: [claude('stop'), waiting] }],
      SessionEnd: [{ hooks: [claude('end')] }],
    };
  }
  return {
    SessionStart: [{ hooks: [codex('start')] }],
    UserPromptSubmit: [{ hooks: [codex('prompt')] }],
    PreToolUse: [{ hooks: [codex('pre')] }],
    PostToolUse: [{ hooks: [codex('tool')] }],
    Stop: [{ hooks: [codex('stop')] }],
    SessionEnd: [{ hooks: [codex('end')] }],
  };
}

function hookFile(a: Account): string {
  return path.join(a.dir, a.agent === 'claude' ? 'settings.json' : 'hooks.json');
}

const isOurs = (h: Handler) => [h.command, ...((h.args as unknown[]) ?? [])].some((x) => typeof x === 'string' && x.includes(MARK));

function read(file: string): Record<string, any> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object' && !Array.isArray(j)) return j;
  } catch {
    /* below */
  }
  throw new Error(`${file} isn't valid JSON, so sf left it alone; fix it and run sf remote on again.`);
}

function write(file: string, j: Record<string, any>) {
  mkdirSync(path.dirname(file), { recursive: true });
  // A link (settings kept in a dotfiles repo) is written through, not replaced.
  const real = existsSync(file) ? realpathSync(file) : file;
  writeJson(real, j, true);
}

/** Removes sf's entries; returns whether there were any. */
function strip(hooks: Record<string, Groups>): boolean {
  let found = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => {
        const hs = (g?.hooks ?? []).filter((h) => !isOurs(h));
        if (hs.length !== (g?.hooks ?? []).length) found = true;
        return { ...g, hooks: hs };
      })
      .filter((g) => g.hooks.length);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return found;
}

/** Accounts may share a folder through a link; each file is changed once. */
function files(accounts = listAccounts()): { account: Account; file: string }[] {
  const seen = new Set<string>();
  return accounts
    .map((account) => ({ account, file: hookFile(account) }))
    .filter(({ file }) => {
      const real = existsSync(file) ? realpathSync(file) : path.resolve(file);
      return !seen.has(real) && Boolean(seen.add(real));
    });
}

/** Each file is read before the first is changed, so one sf can't read leaves them all as they were. */
export function installHooks(): { account: Account; file: string }[] {
  const fast = nativeHooks();
  const all = files().map((f) => ({ f, j: read(f.file) }));
  for (const { f, j } of all) {
    const hooks = (j.hooks && typeof j.hooks === 'object' ? j.hooks : {}) as Record<string, Groups>;
    strip(hooks);
    for (const [event, groups] of Object.entries(hookEntries(f.account.agent, { hooks: fast }))) hooks[event] = [...(hooks[event] ?? []), ...groups];
    j.hooks = hooks;
  }
  for (const { f, j } of all) write(f.file, j);
  return all.map(({ f }) => f);
}

/** `gone`: only those of an account sf no longer has, unless another account uses the same file. */
export function uninstallHooks(gone?: Account): { account: Account; file: string }[] {
  const done = [];
  for (const f of gone ? files([...listAccounts(), gone]).filter((x) => x.account === gone) : files()) {
    if (!existsSync(f.file)) continue;
    const j = read(f.file);
    if (!j.hooks || !strip(j.hooks)) continue;
    if (!Object.keys(j.hooks).length) delete j.hooks;
    write(f.file, j);
    done.push(f);
  }
  return done;
}

/** Each account, and whether sf's hooks in it point at this sf. */
export function hooksStatus(): { account: Account; file: string; installed: boolean; current: boolean }[] {
  const fast = nativeHooks();
  const want = JSON.stringify(hookEntries('claude', { hooks: fast })) + JSON.stringify(hookEntries('codex', { hooks: fast }));
  return files().map((f) => {
    let hooks: Record<string, Groups> = {};
    try {
      hooks = read(f.file).hooks ?? {};
    } catch {
      /* unreadable: not installed */
    }
    const ours = Object.values(hooks).flatMap((g) => (Array.isArray(g) ? g.flatMap((x) => x?.hooks ?? []) : [])).filter(isOurs);
    // Current: each of sf's hooks is this sf's, and none this sf adds is missing (a newer sf adds more).
    const missing = Object.keys(hookEntries(f.account.agent, { hooks: fast })).filter((ev) => !(hooks[ev] ?? []).some((g) => (g?.hooks ?? []).some(isOurs)));
    return { ...f, installed: ours.length > 0, current: ours.length > 0 && !missing.length && ours.every((h) => want.includes(JSON.stringify(h))) };
  });
}
