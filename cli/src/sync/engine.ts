import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asText, soundEvent, soundInfo, type Message, type SessionInfo, type SfEvent, type SfSession } from '../model.js';
import { machineNames, safeMachineName } from '../remote/device.js';
import { alive, makeStateDir, sfStateDir } from '../util.js';
import { readBlob, readText, type Keys } from './crypto.js';
import { NEEDS_NATIVE, nativeCheck } from './daemon.js';
import { movedAt, type TurnRow } from './progress.js';
import { SupabaseError, type Supabase } from './supabase.js';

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

export const BUCKET = 'sf-traces';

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
    const child = spawn(bin, [...args, sfStateDir()], { stdio: ['inherit', 'pipe', 'pipe'] });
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
    const pid = Number(readFileSync(file, 'utf8')) || 0;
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
    if ((Number(readFileSync(aside, 'utf8')) || 0) === pid) rmSync(aside, { force: true });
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
export async function prune(sb: Supabase, dryRun = false): Promise<{ sessions: number; files: number }> {
  const user = await sb.userId();
  // Only this person's: a team member's sessions show up in reads too, and are theirs to prune.
  type Row = { id: string; meta: string; chunks: string | null; prune_chunks: string | null };
  const query = `select=id,meta,chunks,prune_chunks&owner_id=eq.${user}&or=(chunks.not.is.null,prune_chunks.not.is.null)&order=id.asc`;
  const out = { sessions: 0, files: 0 };
  for (const row of await sb.selectAll<Row>('sf_sessions', query)) {
    const expected = row.prune_chunks ?? (remoteMeta(row.meta).local ? row.chunks : null);
    if (!expected) continue;
    const names = transcriptNames(expected, row.id);
    const args = { session: row.id, expected };
    if (!dryRun) {
      if (!row.prune_chunks && !(await sb.rpc('sf_prune', { ...args, finished: false }))) continue;
      await sb.deleteFiles(BUCKET, names.map((n) => `${user}/${row.id}/${n}`));
      await sb.rpc('sf_prune', { ...args, finished: true });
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

// sf_sessions stores the agent's native id separately from the cloud id.
interface SessionRow extends TurnRow {
  id: string;
  owner_id: string;
  team_id: string | null;
  machine_id: string;
  agent: SessionInfo['agent'];
  account: string;
  native_id: string;
  meta: string;
  created_at: string | null;
  updated_at: string;
  synced_at: string | null;
  size_bytes: number;
  imported: boolean;
}

/**
 * Sessions from other machines, as catalog entries. Each says its machine by the name that machine
 * signed (machineNames); without the content key none can be checked, and the start of its id stands for it.
 * `only`: just the ones this PostgREST filter picks (id=eq.…).
 */
export async function remoteSessions(sb: Supabase, ownMachineId: string, keys?: Keys, only?: string): Promise<SessionInfo[]> {
  const [names, rows] = await Promise.all([
    keys ? machineNames(sb, keys) : new Map<string, string>(),
    // By owner first, so Postgres starts from the owner's index. By id alone it walks every
    // session of the project in id order, looking for the few this person may read.
    sb.selectAll<SessionRow>(
      'sf_sessions',
      `select=id,owner_id,team_id,machine_id,agent,account,native_id,meta,created_at,updated_at,synced_at,size_bytes,imported,state,state_at,progress_at&deleted_at=is.null&machine_id=neq.${ownMachineId}${only ? `&${only}` : ''}&order=owner_id.asc,id.asc`,
    ),
  ]);
  // Team members' sessions come too (setup/supabase/schema.sql, sf_read): say whose they are.
  const me = rows.some((r) => r.owner_id) ? await sb.userId() : undefined;
  const dir = rows.some((r) => r.owner_id && r.owner_id !== me)
    ? await sb.rpc<{ people: Record<string, string>; teams: Record<string, string> }>('sf_directory', {}).catch(() => undefined)
    : undefined;
  const out: SessionInfo[] = [];
  for (const r of rows) {
    // A row without what names it and its machine would be taken for a session of this machine.
    if (!asText(r.id) || !asText(r.machine_id)) continue;
    const meta = remoteMeta(r.meta);
    // At work, whether or not sf or its hooks report its state.
    const moved = r.state === 'waiting' ? undefined : movedAt(r);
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
      machine: names.get(r.machine_id) ?? r.machine_id.slice(0, 8),
      machineId: r.machine_id,
      remoteId: r.id,
      imported: r.imported,
      state: moved ? 'running' : (r.state ?? undefined),
      stateAt: moved ?? r.state_at ?? undefined,
      ...(r.owner_id && me && r.owner_id !== me && { owner: asText(dir?.people?.[r.owner_id]) ?? 'a team member', team: r.team_id ? dir?.teams?.[r.team_id] : undefined }),
    });
    if (info) out.push(info);
  }
  return out;
}

/** The inputs and final replies of a remote session, without its steps. */
export async function remoteMessages(sb: Supabase, e: SessionInfo): Promise<SfSession> {
  return { agent: e.agent, nativeId: e.nativeId, cwd: e.cwd, gitBranch: e.gitBranch, events: (await messageRows(sb, e)).map(([, m]) => m) };
}

async function messageRows(sb: Supabase, e: SessionInfo): Promise<[number, SfEvent][]> {
  const rows = await sb.selectAll<{ seq: number; body: string }>('sf_messages', `select=seq,body&session_id=eq.${e.remoteId}&order=seq.asc`);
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

/** The message in a row of sf_messages; none when it holds something else. */
function messageIn(body: unknown): (SfEvent & { kind: 'message' })[] {
  const m = soundEvent({ ...bodyOf(body), kind: 'message' });
  return m?.kind === 'message' ? [m] : [];
}

/** A session's record, with only what is text kept; {} for one this sf doesn't read. */
function remoteMeta(meta: string): RemoteMeta {
  try {
    const m = JSON.parse(readText(meta));
    return { title: asText(m.title), cwd: asText(m.cwd), gitBranch: asText(m.gitBranch), lastMessage: asText(m.lastMessage), file: asText(m.file), local: m.local === true };
  } catch {
    return {};
  }
}

/** The last few inputs and replies of a remote session, oldest first: enough to say where it stands. */
export async function remoteLatest(sb: Supabase, e: SessionInfo, n = 4): Promise<Message[]> {
  const rows = await sb.selectAll<{ seq: number; body: string }>(
    'sf_messages', `select=seq,body&session_id=eq.${e.remoteId}&order=seq.desc`, { limit: n },
  );
  return rows.reverse().flatMap((r) => messageIn(r.body).map(({ kind: _, ...m }) => m));
}

/** Rows of steps read at once: each can be 64 KB. */
const STEP_ROWS = 100;

interface TranscriptParts {
  file?: string;
  chunks: string;
}

/** Ignore a copy left in Storage after the user stopped syncing whole transcripts. */
export async function transcriptParts(sb: Supabase, e: SessionInfo): Promise<TranscriptParts | undefined> {
  const [row] = await sb.select<{ meta: string; chunks: string | null }>('sf_sessions', `select=meta,chunks&id=eq.${e.remoteId}`);
  if (!row) throw new Error('That session is not in the cloud any more.');
  const { file, local } = remoteMeta(row.meta);
  if (row.chunks && !local) return { file, chunks: row.chunks };
}

/**
 * A remote session as its agent's console showed it: every message, with the
 * steps in between. The last reply of a turn is both a message and its last
 * step, so it is taken from the steps when they have it. A team member's
 * session comes without steps (setup/supabase/schema.sql, sf_steps).
 */
export async function savedConversation(sb: Supabase, e: SessionInfo): Promise<SfSession> {
  const turns = new Map<number, SfEvent[]>();
  for (const r of await sb.selectAll<{ turn: number; body: string }>('sf_steps', `select=turn,body&session_id=eq.${e.remoteId}&order=seq.asc`, { page: STEP_ROWS })) {
    const steps = turns.get(r.turn) ?? [];
    const body = bodyOf(r.body);
    for (const step of Array.isArray(body) ? body : []) {
      const ev = soundEvent(step);
      if (ev) steps.push(ev);
    }
    turns.set(r.turn, steps);
  }
  const messages = new Map(await messageRows(sb, e));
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
export async function pull(sb: Supabase, e: SessionInfo, initial?: TranscriptParts): Promise<string> {
  if (!e.remoteId) throw new Error('Not a remote session');
  if (e.owner) return pullShared(sb, e);
  const folder = `${await sb.userId()}/${e.remoteId}`;
  for (let tries = 0; ; tries++) {
    const parts = tries === 0 && initial ? initial : await transcriptParts(sb, e);
    if (!parts) throw new Error(`This session's whole transcript is not in the cloud. sf sync allow <id>, on ${e.machine ?? 'its machine'}, uploads it.`);
    const names = transcriptNames(parts.chunks, e.remoteId);
    if (!names.length) throw new Error('The cloud transcript is empty. Run sf sync on its machine.');
    try {
      return await save(e, parts.file, names, (name) => sb.download(BUCKET, `${folder}/${name}`));
    } catch (err) {
      // The session grew while it was downloading and a file was replaced: read the new list.
      if (tries < 2 && err instanceof SupabaseError && err.status === 404) continue;
      throw err;
    }
  }
}

/**
 * A team member's session: its files are in their Storage folder, which this
 * login can't read, so sf-api checks the grant (sf:ReadTranscript), logs it,
 * and hands back a link to each file that works for a minute.
 */
async function pullShared(sb: Supabase, e: SessionInfo): Promise<string> {
  const got = await sb.invoke<{ file: string | null; links: string[] }>('sf-api/storage_links', { id: e.remoteId });
  return save(e, got.file, got.links, (link) => sb.downloadLink(link));
}

/** Puts a transcript together from its parts; it gets its name only once it is whole. */
async function save(e: SessionInfo, file: string | null | undefined, parts: string[], get: (part: string) => Promise<Buffer>): Promise<string> {
  // A teammate's machine chose this id: it names one folder here and nothing else.
  if (!/^\w[\w.:-]*$/.test(e.remoteId!)) throw new Error(`"${e.remoteId}" is not a session id sf makes.`);
  const dir = path.join(sfStateDir(), 'pulled', e.remoteId!);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, path.basename(file ?? `${e.nativeId}.jsonl`));
  // Two simultaneous readers of a session must not append to the same file.
  const partial = path.join(dir, `${randomUUID()}.part`);
  try {
    writeFileSync(partial, '', { mode: 0o600 });
    // Four at once, written in order: more would hold too much of a large transcript in memory.
    for (let i = 0; i < parts.length; i += 4) {
      for (const data of await Promise.all(parts.slice(i, i + 4).map(get))) appendFileSync(partial, readBlob(data));
    }
    renameSync(partial, target);
    return target;
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

/** Cloud-only sessions have no local trash slot. Keep the full id for an unambiguous restore. */
export async function cloudTrash(sb: Supabase) {
  const rows = await sb.selectAll<Pick<SessionRow, 'id' | 'agent' | 'account' | 'native_id' | 'meta'> & { deleted_at: string }>(
    'sf_sessions', `select=id,agent,account,native_id,meta,deleted_at&owner_id=eq.${await sb.userId()}&deleted_at=not.is.null&order=id.asc`);
  return rows.map((r) => ({ id: r.id, trashedAt: r.deleted_at, info: {
    agent: r.agent, account: r.account, nativeId: r.native_id, title: remoteMeta(r.meta).title, remoteId: r.id,
  } }));
}

export async function markDeleted(sb: Supabase, remoteId: string, deleted: boolean) {
  await sb.update('sf_sessions', `id=eq.${encodeURIComponent(remoteId)}&owner_id=eq.${await sb.userId()}`, { deleted_at: deleted ? new Date().toISOString() : null });
}

/** The name a machine first gets: its host name, with what a machine's name can't have replaced (MACHINE_NAME). */
export function machineName(): string {
  return safeMachineName(os.hostname().replace(/\.local$/, ''));
}
