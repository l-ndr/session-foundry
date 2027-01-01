import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LsIn, Session } from '../../../api/types.js';
import { asText, soundEvent, soundInfo, type Message, type SessionInfo, type SfEvent, type SfSession } from '../model.js';
import { machinesSeen, safeMachineName } from '../remote/device.js';
import { alive, makeStateDir, sfStateDir } from '../util.js';
import { ApiError, type Api } from './api.js';
import { readBlob, readText, type Keys } from './crypto.js';
import { NEEDS_NATIVE, nativeCheck } from './daemon.js';
import { movedAt, stateNow } from './progress.js';

/**
 * Sessions in the cloud. A session is stored in two places:
 *
 * - Database: one sf_sessions row and what the agent's console shows: the
 *   person's inputs and the agent's final reply to each (sf_messages, which sf
 *   search looks through), and the steps in between, output shortened
 *   (sf_steps). All redacted and readable. Every session always has it.
 * - Storage: the whole transcript, redacted and trimmed, as a series of files
 *   in <user>/<session>/, each a few MB of lines, compressed. Only with
 *   sf sync set transcripts on, or sf sync allow for one session.
 *
 * What is here is all another machine gets: sf fork and sf show never ask the
 * machine a session is on.
 *
 * Uploads are made by sf's native program (cli/native/src/engine.rs, through
 * nativePush here or the scheduled check); this file reads what it wrote:
 * pull and savedConversation, for a session from another machine, and the
 * records for sf ls, show and search.
 */


/**
 * With transcripts on, one bigger than this many MB on disk stays here (what
 * its console shows still goes up) unless allowed with sf sync allow: one
 * runaway session could fill the free plan's storage for every machine.
 * The native upload applies it (MAX_MB in engine.rs).
 */
export const MAX_MB = 100;

export interface PushResult {
  sessions: number;
  lines: number;
  skipped: number;
  pending: number;
  /** Size on disk of the sessions that would upload (dry run). */
  pendingBytes: number;
  /** Sessions over MAX_MB whose transcript stays here, by path. */
  held: string[];
  /** Sessions that failed to upload this run; they are tried again next time. */
  failed: { title?: string; error: string }[];
  /** Documents sessions wrote that went up (sf files); with a dry run, sessions with files to look at. */
  files?: number;
}

/**
 * An upload now, by the native program (sf-check --push, see work.rs
 * push_command), with the saved settings: sf sync, or a session sf hosts
 * (`only`). It asks the login shell for the secrets set there, unless this runs in a terminal or has them (shellenv.rs).
 */
export async function nativePush(o: { dryRun?: boolean; only?: string[]; onProgress?: (done: number, total: number, title: string) => void }): Promise<PushResult> {
  const bin = nativeCheck();
  if (!bin) throw new Error(NEEDS_NATIVE);
  const args = ['--push'];
  if (o.dryRun) args.push('--dry-run');
  for (const p of o.only ?? []) args.push(`--only=${p}`);
  if (o.onProgress) args.push('--progress');
  let said = '';
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(bin, [...args, sfStateDir()], { stdio: ['inherit', 'pipe', 'pipe'], env: { ...process.env, SF_NODE: process.execPath } });
    let stdout = '';
    let rest = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      rest += d;
      const lines = rest.split('\n');
      rest = lines.pop()!;
      for (const l of lines) {
        if (!l.startsWith('{')) said = (said + '\n' + l).slice(-400);
        try {
          const p = JSON.parse(l);
          o.onProgress?.(p.i, p.n, `${p.agent}/${p.account} ${p.title ?? ''}`);
        } catch {
          /* not progress */
        }
      }
    });
    child.on('error', reject);
    child.on('close', () => {
      said = (said + '\n' + rest).trim().slice(-400);
      resolve(stdout);
    });
  });
  let r: any;
  try {
    r = JSON.parse(out.trim().split('\n').at(-1) ?? '');
  } catch {
    throw new Error(`the upload stopped without an answer${said ? `: ${said}` : ''}`);
  }
  if (r.error) throw new Error(r.error);
  return r;
}

/** The process that a lock file names, 0 while it names none yet; undefined once the file is gone. */
function holder(file: string): number | undefined {
  try {
    return Number(readFileSync(file, 'utf8')) || 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * One push at a time on a machine: the daemon and a manual sf sync would
 * otherwise replace the same files under each other. A holder that dates its
 * lock as it goes on gives `stallMs`: one not dated for that long was left behind.
 */
export function lock(name = 'sync.lock', stallMs = Infinity): () => void {
  const file = path.join(sfStateDir(), name);
  makeStateDir();
  for (let tries = 0; ; tries++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const pid = holder(file);
    if (pid === undefined) continue; // given back just now
    // As in work.rs, a newly created lock can still be waiting for its PID.
    const age = Date.now() - (safeStat(file)?.mtimeMs ?? Date.now());
    const busy = pid ? age < Math.min(os.uptime() * 1000, stallMs) && alive(pid) : age < 60_000;
    if (tries || busy) throw new Error(`Another sync is already running on this machine${pid ? ` (process ${pid})` : ''}.`);
    // Left behind by a sync that was killed, and taken away as work.rs does.
    const aside = `${file}.${process.pid}`;
    try {
      renameSync(file, aside);
    } catch {
      continue; // another was quicker
    }
    if (holder(aside) === pid) rmSync(aside, { force: true });
    else renameSync(aside, file);
  }
}

// Check every object name before downloading or retiring any part of a transcript.
// JSON parser errors can include the untrusted contents of the record.
function transcriptNames(stored: string, id: string): string[] {
  const json = readText(stored);
  let names: unknown;
  try { names = JSON.parse(json); } catch { /* report only the session below */ }
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !/^[\w-]+$/.test(n))) {
    throw new Error(`Invalid transcript list for ${id}. Run sf sync on its machine.`);
  }
  return names;
}

/**
 * Removes transcripts that sessions keep only on their machine (meta.local)
 * from Storage, on every machine's sessions: what went up before transcripts
 * were turned off. The row lets go of them first,
 * so a reader never finds a list of missing files.
 */
export async function prune(api: Api, dryRun = false): Promise<{ sessions: number; files: number }> {
  const out = { sessions: 0, files: 0 };
  // Only this person's: a team member's sessions show up in lists too, and are theirs to prune.
  for (const row of await api.all('ls', { whose: 'mine', stored: true, fields: ['meta', 'chunks', 'prune_chunks'] })) {
    const expected = row.prune_chunks ?? (remoteMeta(row.meta).local ? row.chunks : null);
    if (!expected) continue;
    const names = transcriptNames(expected, row.id);
    if (!dryRun) {
      if (!row.prune_chunks && !(await api.call('sync_prune', { id: row.id, expected, finished: false })).changed) continue;
      for (let i = 0; i < names.length; i += 1000) await api.call('files_rm', { session_id: row.id, what: 'transcript', names: names.slice(i, i + 1000) });
      await api.call('sync_prune', { id: row.id, expected, finished: true });
    }
    out.sessions++;
    out.files += names.length;
  }
  return out;
}

function safeStat(p: string) {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}

interface RemoteMeta extends Pick<SessionInfo, 'title' | 'cwd' | 'gitBranch' | 'lastMessage'> {
  file?: string;
  /** Its transcript stays on its machine: what Storage has of it, if anything, is old. */
  local?: boolean;
}

/** Of a session's record, what a list of them shows. */
const LISTED = ['owner_id', 'team_id', 'machine_id', 'agent', 'account', 'native_id', 'meta', 'created_at', 'updated_at', 'synced_at', 'size_bytes', 'state', 'state_at', 'progress_at'];

/**
 * Sessions from other machines, as catalog entries. Each says its machine by the name that machine
 * signed (machineNames); without the content key none can be checked, and the start of its id stands for it.
 * `only`: just the ones that fit this.
 */
export async function remoteSessions(api: Api, ownMachineId: string, keys?: Keys, only?: Pick<LsIn, 'ids' | 'native_id'>): Promise<SessionInfo[]> {
  const [{ names, mine }, rows] = await Promise.all([
    keys ? machinesSeen(api, keys) : { names: new Map<string, string>(), mine: new Set<string>() },
    api.all('ls', { not_machine: ownMachineId, fields: LISTED, ...only }),
  ]);
  // Team members' sessions come too: say whose they are. Asked only when there can be any: more than one owner, or a machine that isn't this person's.
  const theirs = new Set(rows.map((r) => r.owner_id)).size > 1 || rows.some((r) => r.owner_id && !mine.has(r.machine_id!));
  const who = theirs ? await api.call('access', {}).catch(() => undefined) : undefined;
  const another = (r: Session) => Boolean(r.owner_id) && (who ? r.owner_id !== who.user.id : theirs && !mine.has(r.machine_id!));
  const out: SessionInfo[] = [];
  for (const r of rows) {
    // A row without what names it and its machine would be taken for a session of this machine.
    if (!asText(r.id) || !asText(r.machine_id)) continue;
    const meta = remoteMeta(r.meta);
    // At work, whether or not sf or its hooks report its state.
    const moved = movedAt(r);
    // Rows are their writers': a teammate's, or another version of sf's. One this sf can't show (another agent's, say) is left out.
    const info = soundInfo({
      agent: r.agent,
      nativeId: r.native_id,
      account: r.account,
      path: `remote:${r.id}`,
      cwd: meta.cwd,
      gitBranch: meta.gitBranch,
      title: meta.title,
      createdAt: r.created_at ?? undefined,
      updatedAt: r.updated_at,
      syncedAt: r.synced_at ?? undefined,
      lastMessage: meta.lastMessage,
      sizeBytes: r.size_bytes,
      machine: names.get(r.machine_id!) ?? r.machine_id!.slice(0, 8),
      machineId: r.machine_id,
      remoteId: r.id,
      state: stateNow(r),
      stateAt: moved ?? r.state_at ?? undefined,
      ...(another(r) && { owner: asText(who?.people?.[r.owner_id!]) ?? 'a team member', team: r.team_id ? who?.teams?.[r.team_id] : undefined }),
    });
    if (info) out.push(info);
  }
  return out;
}

/** The inputs and final replies of a remote session, without its steps. */
export async function remoteMessages(api: Api, e: SessionInfo): Promise<SfSession> {
  return { agent: e.agent, nativeId: e.nativeId, cwd: e.cwd, gitBranch: e.gitBranch, events: (await messageRows(api, e)).map(([, m]) => m) };
}

async function messageRows(api: Api, e: SessionInfo): Promise<[number, SfEvent][]> {
  const rows = await api.all('store_read', { id: e.remoteId!, what: 'messages' });
  return rows.flatMap((r) => messageIn(r.body).map((m): [number, SfEvent] => [r.seq, m]));
}

/** What a row holds, or undefined when that is no JSON. A row of another version of sf is said, not skipped (readText). */
function bodyOf(stored: unknown): any {
  if (typeof stored !== 'string') return undefined;
  const text = readText(stored);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The message in a row of a session's messages; none when it holds something else. */
function messageIn(body: unknown): (SfEvent & { kind: 'message' })[] {
  const m = soundEvent({ ...bodyOf(body), kind: 'message' });
  return m?.kind === 'message' ? [m] : [];
}

/** A session's record, with only what is text kept; {} for one this sf doesn't read. */
function remoteMeta(meta: string | undefined): RemoteMeta {
  try {
    const m = JSON.parse(readText(meta!));
    return { title: asText(m.title), cwd: asText(m.cwd), gitBranch: asText(m.gitBranch), lastMessage: asText(m.lastMessage), file: asText(m.file), local: m.local === true };
  } catch {
    return {};
  }
}

/** What a team lets this person see but not read is no failure: nothing is known of it. */
const unread = (err: unknown): [] => {
  if (err instanceof ApiError && err.code === 'denied') return [];
  throw err;
};

/** The last few inputs and replies of a remote session, oldest first: enough to say where it stands. */
export async function remoteLatest(api: Api, e: SessionInfo, n = 4): Promise<Message[]> {
  const rows = await api.all('store_read', { id: e.remoteId!, what: 'messages', order: 'newest' }, n).catch(unread);
  return rows.reverse().flatMap((r) => messageIn(r.body).map(({ kind: _, ...m }) => m));
}

interface TranscriptParts {
  file?: string;
  chunks: string;
}

/** Ignore a copy left in Storage after the user stopped syncing whole transcripts. */
export async function transcriptParts(api: Api, e: SessionInfo): Promise<TranscriptParts | undefined> {
  const [row] = (await api.call('ls', { ids: [e.remoteId!], fields: ['meta', 'chunks'] })).sessions;
  if (!row) throw new Error('That session is not in the cloud any more.');
  const { file, local } = remoteMeta(row.meta);
  if (row.chunks && !local) return { file, chunks: row.chunks };
}

/**
 * A remote session as its agent's console showed it: every message, with the
 * steps in between. The last reply of a turn is both a message and its last
 * step, so it is taken from the steps when they have it. A team member's
 * session comes without steps where the team doesn't let this person read them.
 */
export async function savedConversation(api: Api, e: SessionInfo): Promise<SfSession> {
  const turns = new Map<number, SfEvent[]>();
  for (const r of await api.all('store_read', { id: e.remoteId!, what: 'steps' }).catch(unread)) {
    const steps = turns.get(r.turn!) ?? [];
    const body = bodyOf(r.body);
    for (const step of Array.isArray(body) ? body : []) {
      const ev = soundEvent(step);
      if (ev) steps.push(ev);
    }
    turns.set(r.turn!, steps);
  }
  const messages = new Map(await messageRows(api, e));
  for (const seq of messages.keys()) {
    const turn = Math.floor(seq / 2);
    if (!turns.has(turn)) turns.set(turn, []);
  }
  const events: SfEvent[] = [];
  for (const [turn, steps] of [...turns].sort(([a], [b]) => a - b)) {
    const [asked, replied] = [messages.get(turn * 2), messages.get(turn * 2 + 1)];
    if (asked) events.push(asked);
    for (const step of steps) events.push(step);
    if (replied && !steps.some((s) => s.kind === 'message')) events.push(replied);
  }
  return { agent: e.agent, nativeId: e.nativeId, cwd: e.cwd, gitBranch: e.gitBranch, createdAt: e.createdAt, updatedAt: e.updatedAt, events };
}

/** Downloads a remote session into sf's state folder and returns it as a local file. */
export async function pull(api: Api, e: SessionInfo, initial?: TranscriptParts): Promise<string> {
  if (!e.remoteId) throw new Error('Not a remote session');
  for (let tries = 0; ; tries++) {
    const parts = tries === 0 && initial ? initial : await transcriptParts(api, e);
    if (!parts) throw new Error(`This session's whole transcript is not in the cloud. sf sync allow <id>, on ${e.machine ?? 'its machine'}, uploads it.`);
    const names = transcriptNames(parts.chunks, e.remoteId);
    if (!names.length) throw new Error('The cloud transcript is empty. Run sf sync on its machine.');
    try {
      return await save(e, parts.file, (each) => api.files(e.remoteId!, 'transcript', names, each));
    } catch (err) {
      // The session grew while it was downloading and a file was replaced: read the new list.
      if (tries < 2 && err instanceof ApiError && err.code === 'not_found') continue;
      throw err;
    }
  }
}

/** Puts a transcript together from its parts; it gets its name only once it is whole. */
async function save(e: SessionInfo, file: string | undefined, parts: (each: (data: Buffer) => void) => Promise<void>): Promise<string> {
  // A teammate's machine chose this id: it names one folder here and nothing else.
  if (!/^\w[\w.:-]*$/.test(e.remoteId!)) throw new Error(`"${e.remoteId}" is not a session id sf makes.`);
  const dir = path.join(sfStateDir(), 'pulled', e.remoteId!);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, path.basename(file ?? `${e.nativeId}.jsonl`));
  // Two simultaneous readers of a session must not append to the same file.
  const partial = path.join(dir, `${randomUUID()}.part`);
  try {
    writeFileSync(partial, '', { mode: 0o600 });
    await parts((data) => appendFileSync(partial, readBlob(data)));
    renameSync(partial, target);
    return target;
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

/** Cloud-only sessions have no local trash slot. Keep the full id for an unambiguous restore. */
export async function cloudTrash(api: Api) {
  const rows = await api.all('ls', { whose: 'mine', deleted: true, fields: ['agent', 'account', 'native_id', 'meta', 'deleted_at'] });
  return rows.map((r) => ({ id: r.id, trashedAt: r.deleted_at!, info: {
    agent: r.agent as SessionInfo['agent'], account: r.account!, nativeId: r.native_id!, title: remoteMeta(r.meta).title, remoteId: r.id,
  } }));
}

/** One that isn't there, or is another person's, stays as it is. */
export async function markDeleted(api: Api, remoteId: string, deleted: boolean) {
  await api.call(deleted ? 'rm' : 'restore', { ids: [remoteId] });
}

/** The name a machine first gets: its host name, with what a machine's name can't have replaced (MACHINE_NAME). */
export function machineName(): string {
  return safeMachineName(os.hostname().replace(/\.local$/, ''));
}
