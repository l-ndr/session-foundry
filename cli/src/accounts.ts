import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ADAPTERS, adapter } from './agents/index.js';
import { AGENTS, type AgentName } from './model.js';
import { expandHome, homeDir, makeStateDir, sfStateDir, writeJson } from './util.js';

/**
 * An account is a name pointing at an agent's config folder. The agents already
 * support this switch (CLAUDE_CONFIG_DIR, CODEX_HOME), so logins, history and
 * settings never mix. Existing folders are adopted in place, never moved.
 */
export interface Account {
  agent: AgentName;
  name: string;
  dir: string;
  /** Taken off with sf accounts rm. Kept in the list, or the folder would be found and adopted again. */
  removed?: true;
}

function accountsFile(): string {
  return path.join(sfStateDir(), 'accounts.json');
}

function load(): Account[] {
  try {
    const j = JSON.parse(readFileSync(accountsFile(), 'utf8'));
    return Array.isArray(j.accounts) ? j.accounts : [];
  } catch {
    return [];
  }
}

function save(accounts: Account[]) {
  makeStateDir();
  writeJson(accountsFile(), { accounts }, true);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Where a folder really is, links followed: two names for one folder are one account. */
function realDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Folders on this machine that look like an agent's config folder: the default
 * one first, then the others by name, and never one folder twice. The native
 * program finds them by the same rule (store.rs), so both give them the same names.
 */
function discoverFolders(agent: AgentName): { dir: string; real: string; suggested: string }[] {
  const a = adapter(agent);
  const found: { dir: string; real: string; suggested: string }[] = [];
  const add = (dir: string, suggested: string) => {
    const resolved = path.resolve(expandHome(dir));
    if (!isDir(resolved)) return;
    const real = realDir(resolved);
    if (!found.some((f) => f.real === real)) found.push({ dir: resolved, real, suggested });
  };
  add(a.defaultDir(), 'default');
  const fromEnv = process.env[a.envVar];
  if (fromEnv) add(fromEnv, path.basename(fromEnv).replace(/^\./, '').replace(`${agent}-`, '') || 'env');
  let names: string[] = [];
  try {
    names = readdirSync(homeDir()).filter((n) => n.startsWith(a.lookalikePrefix) && !n.endsWith('.bak'));
  } catch {
    /* no home */
  }
  // By name as the native program sorts, which compares bytes.
  for (const n of names.sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)))) {
    const dir = path.join(homeDir(), n);
    if (a.marks.some((m) => existsSync(path.join(dir, m)))) add(dir, n.slice(a.lookalikePrefix.length));
  }
  return found;
}

function uniqueName(taken: Account[], agent: AgentName, wanted: string): string {
  const base = wanted.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'account';
  let name = base;
  for (let i = 2; taken.some((t) => !t.removed && t.agent === agent && t.name === name); i++) name = `${base}-${i}`;
  return name;
}

/**
 * Known accounts, adopting any newly found folders. A folder found at its
 * default place is named after the email the agent stored there.
 */
export function listAccounts(): Account[] {
  return known().filter((a) => !a.removed && isDir(a.dir));
}

/** With those taken off, and those whose folder isn't there now (a disk not mounted): they keep their names. */
function known(): Account[] {
  const accounts = load();
  let changed = false;
  for (const agent of AGENTS) {
    const have = new Set(accounts.filter((a) => a.agent === agent).map((a) => realDir(a.dir)));
    for (const f of discoverFolders(agent)) {
      if (have.has(f.real)) continue;
      let wanted = f.suggested;
      if (wanted === 'default') {
        const email = ADAPTERS[agent].email(f.dir);
        if (email && email.includes('@')) wanted = email.split('@')[0];
      }
      accounts.push({ agent, name: uniqueName(accounts, agent, wanted), dir: f.dir });
      changed = true;
    }
  }
  if (changed) save(accounts);
  return accounts;
}

export function findAccount(agent: AgentName, name?: string): Account {
  const all = listAccounts().filter((a) => a.agent === agent);
  if (!name) {
    const usual = realDir(ADAPTERS[agent].defaultDir());
    const def = all.find((a) => realDir(a.dir) === usual) ?? all[0];
    if (!def) throw new Error(`No ${agent} account on this machine. Add one with: sf accounts add ${agent} <name>`);
    return def;
  }
  const hit = all.find((a) => a.name === name);
  if (!hit) {
    const names = all.map((a) => a.name).join(', ') || 'none';
    throw new Error(`No ${agent} account named "${name}" (known: ${names}). Add it with: sf accounts add ${agent} ${name}`);
  }
  return hit;
}

/** The name becomes part of a folder's name and of commands people copy, and can come from another machine. */
function checkName(name: string) {
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) throw new Error(`"${name}" can't be an account's name: use letters, digits, ".", "_" and "-", and start with a letter or digit`);
}

/** Creates a new account folder (~/.claude-<name>, ~/.codex-<name>) and registers it. */
export function addAccount(agent: AgentName, name: string, dir?: string): Account {
  // The agent can come from another machine (a remote sign-in), and an account of anything else
  // breaks every list of accounts here.
  if (!AGENTS.includes(agent)) throw new Error(`sf knows ${AGENTS.join(' and ')} accounts only`);
  checkName(name);
  const before = load();
  if (listAccounts().some((a) => a.agent === agent && a.name === name)) throw new Error(`${agent} account "${name}" already exists`);
  const target = path.resolve(expandHome(dir ?? path.join(homeDir(), `${ADAPTERS[agent].lookalikePrefix}${name}`)));
  const has = before.find((a) => !a.removed && a.agent === agent && realDir(a.dir) === realDir(target) && isDir(a.dir));
  if (has) throw new Error(`${target} is ${agent} account "${has.name}" already. To call it ${name}: sf accounts rename ${agent} ${has.name} ${name}`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const acct = { agent, name, dir: target };
  // Re-read: listAccounts may have adopted the new folder under its suggested name already.
  // One of this name whose folder is gone gives way, and one that was taken off comes back.
  const fresh = load().filter((a) => !(a.agent === agent && ((a.name === name && !a.removed) || realDir(a.dir) === realDir(target))));
  fresh.push(acct);
  save(fresh);
  return acct;
}

export function renameAccount(agent: AgentName, from: string, to: string) {
  checkName(to);
  const accounts = known();
  const hit = accounts.find((a) => !a.removed && a.agent === agent && a.name === from);
  if (!hit) throw new Error(`No ${agent} account named "${from}"`);
  if (accounts.some((a) => !a.removed && a.agent === agent && a.name === to)) throw new Error(`${agent} account "${to}" already exists`);
  hit.name = to;
  save(accounts);
}

/** Takes an account off sf's list. Its folder stays as it is, with its sign-in and its sessions. */
export function removeAccount(agent: AgentName, name: string): Account {
  const { dir } = findAccount(agent, name);
  const accounts = load();
  const hit = accounts.find((a) => !a.removed && a.agent === agent && a.name === name)!;
  hit.removed = true;
  save(accounts);
  return { agent, name, dir };
}
