import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { listAccounts } from './accounts.js';
import { addonHome, addonsWithSessions } from './agents/addon.js';
import { readerOf } from './agents/index.js';
import { soundInfo, type SessionInfo, type Source } from './model.js';
import { fileContainsAll, isCloudId, makeStateDir, oneLine, sfStateDir, shortHash, writePrivate } from './util.js';

export interface Entry extends SessionInfo {
  /** The id shown to the user, usually short, e.g. "k3f9". */
  id: string;
}

/** A folder of transcripts, and what to call it. */
interface Shelf {
  agent: Source;
  name: string;
  dir: string;
}

/** What add-ons brought. */
const fromAddons = (): Shelf[] => addonsWithSessions().map((agent) => ({ agent, name: 'default', dir: path.join(addonHome(agent), 'sessions') }));

/** Raised with what is read of a session, so that each is read again; FORMAT in cli/native/src/catalog.rs. */
const CACHE_FORMAT = 3;

interface CacheEntry {
  format: number;
  mtimeMs: number;
  size: number;
  /** False: the file was read, and is no session. */
  session: SessionInfo | false;
}

function cacheFile() {
  return path.join(sfStateDir(), 'index-cache.json');
}

/**
 * Every session on this machine, newest first. File metadata is cached by
 * path, size and mtime, so repeated runs only re-read files that changed. The
 * native upload shares it, and needs titles longer than they are shown (RAW_TEXT).
 */
export function listSessions(accounts?: Shelf[]): Entry[] {
  return assignShortIds(transcripts(accounts).filter((i) => i.partOf === undefined));
}

/** The transcripts of the subagents that worked for this session, where its agent keeps them among the sessions. */
export function partsOf(e: SessionInfo): string[] {
  return transcripts().filter((i) => i.partOf === e.nativeId && i.agent === e.agent && i.account === e.account).map((i) => i.path);
}

/** Every transcript, a subagent's too. */
function transcripts(accounts: Shelf[] = [...listAccounts(), ...fromAddons()]): SessionInfo[] {
  let saved = '';
  let cache: Record<string, CacheEntry> = {};
  try {
    saved = readFileSync(cacheFile(), 'utf8');
    cache = JSON.parse(saved) ?? {};
  } catch {
    /* first run */
  }
  const next: Record<string, CacheEntry> = {};
  const infos = accounts.flatMap((acct) => listWithCache(acct, cache, next));
  const text = JSON.stringify(next);
  if (text !== saved) {
    try {
      makeStateDir();
      writePrivate(cacheFile(), text);
    } catch {
      /* read-only state dir: run without a cache */
    }
  }
  return infos.sort((x, y) => (y.updatedAt ?? '').localeCompare(x.updatedAt ?? ''));
}

function listWithCache(acct: Shelf, cache: Record<string, CacheEntry>, next: Record<string, CacheEntry>): SessionInfo[] {
  const a = readerOf(acct.agent);
  const out: SessionInfo[] = [];
  const titles = a.titles?.(acct.dir);
  for (const file of a.files(acct.dir)) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    const hit = cache[file];
    let info: SessionInfo | false;
    // What the cache holds is used only as sf would write it now; anything else is read again.
    if (hit && hit.format === CACHE_FORMAT && hit.mtimeMs === st.mtimeMs && hit.size === st.size && (hit.session === false || (hit.session?.account === acct.name && soundInfo(hit.session) === hit.session))) {
      info = hit.session;
    } else {
      try {
        info = soundInfo(a.info(file, acct.name)) ?? false;
      } catch {
        continue; // can't be read now: looked at again the next time
      }
    }
    next[file] = { format: CACHE_FORMAT, mtimeMs: st.mtimeMs, size: st.size, session: info };
    if (!info) continue;
    const title = titles?.get(info.nativeId) ?? info.title;
    out.push({ ...info, title: title && oneLine(title, 80), lastMessage: info.lastMessage && oneLine(info.lastMessage, 100) });
  }
  return out;
}

export function assignShortIds(infos: SessionInfo[]): Entry[] {
  const ids = infos.map((i) => shortHash(`${i.machine ?? ''}:${i.agent}:${i.account}:${i.nativeId}`, 8));
  for (let len = 4; len < 8; len++) {
    const short = ids.map((id) => id.slice(0, len));
    if (new Set(short).size === ids.length) return infos.map((info, i) => ({ ...info, id: short[i] }));
  }
  // Two machines can share both a name and a native session id. No hash prefix distinguishes them.
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return infos.map((info, i) => {
    const id = ids[i];
    return { ...info, id: counts.get(id)! > 1 && info.remoteId && isCloudId(info.remoteId) ? info.remoteId : id };
  });
}

/** The root of the git repo containing `dir`, or `dir` itself. */
export function repoRoot(dir: string = process.cwd()): string {
  let cur = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(dir);
    cur = up;
  }
}

export function inRepo(e: SessionInfo, root: string): boolean {
  if (!e.cwd) return false;
  const rel = path.relative(root, e.cwd);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Finds a session by short id, native id (or a prefix of either), or the
 * latest session in the current repo when no id is given.
 */
export function resolveSession(entries: Entry[], idOrPrefix?: string): Entry {
  if (idOrPrefix === undefined) {
    const root = repoRoot();
    const hit = entries.find((e) => inRepo(e, root));
    if (!hit) throw new Error(`No sessions in ${root}. Run "sf ls --all" to see every session.`);
    return hit;
  }
  if (!idOrPrefix.trim()) throw new Error('Empty session id. Run "sf ls --all" to pick one.');
  const q = idOrPrefix.toLowerCase();
  const exact = entries.filter((e) => e.id === q || e.nativeId.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  // The same native id on this machine and another (a session continued elsewhere): prefer this machine.
  const localExact = exact.filter((e) => !e.machine);
  if (exact.length > 1 && localExact.length === 1) return localExact[0];
  const prefix = entries.filter((e) => e.id.startsWith(q) || e.nativeId.toLowerCase().startsWith(q));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) throw new Error(`"${idOrPrefix}" matches ${prefix.length} sessions: ${prefix.slice(0, 5).map((e) => e.id).join(', ')}…`);
  throw new Error(`No session "${idOrPrefix}". Run "sf ls --all" to see every session.`);
}

/** Text a search asks for, or with `not`, text that must not be there. */
interface Term {
  text: string;
  not: boolean;
}

/**
 * What a search asks for, read as the cloud search reads it: every word,
 * "a phrase in quotes" as one, -word (or -"a phrase") for what must not be
 * there, and `or` between alternatives, of which each list here is one.
 * A dash counts only alone at the start of a word, so --dry-run is a word.
 */
function searchTerms(text: string): Term[][] {
  const groups: Term[][] = [[]];
  let ors = 0;
  for (const [, dash, phrase, word] of text.toLowerCase().matchAll(/(-(?!-))?(?:"([^"]*)"?|([^\s"]+))/g)) {
    if (word === 'or' && !dash) {
      ors++;
      groups.push([]);
    } else if ((phrase ?? word).trim()) groups.at(-1)!.push({ text: (phrase ?? word).trim(), not: Boolean(dash) });
  }
  const asked = groups.filter((g) => g.length);
  // Nothing but "or": the word itself is meant.
  return asked.length || !ors ? asked : [[{ text: 'or', not: false }]];
}

/**
 * Search of the transcripts on disk, and of each session's title, folder and
 * branch: plain text in any case, found anywhere, tool output too.
 */
export function searchSessions(entries: Entry[], text: string): Entry[] {
  const asked = searchTerms(text);
  if (!asked.length) return entries;
  return entries.filter((e) => {
    const meta = `${e.title ?? ''} ${e.cwd ?? ''} ${e.gitBranch ?? ''}`.toLowerCase();
    try {
      return asked.some((terms) => {
        const rest = terms.filter((t) => !t.not && !meta.includes(t.text)).map((t) => t.text);
        if (rest.length && !fileContainsAll(e.path, rest)) return false;
        return !terms.some((t) => t.not && (meta.includes(t.text) || fileContainsAll(e.path, [t.text])));
      });
    } catch {
      return false; // deleted or unreadable since it was listed
    }
  });
}
