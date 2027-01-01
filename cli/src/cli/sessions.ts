/**
 * Finding, reading, forking and removing sessions (sf ls, search, show,
 * status, files, fork, rm), on this machine or, through the cloud alone,
 * any other.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readerOf, type Launch } from '../agents/index.js';
import { findAccount } from '../accounts.js';
import { cloudThread, copyCloud, saveCloud } from '../agents/claude-cloud.js';
import { assignShortIds, listSessions, partsOf, resolveSession, searchSessions, type Entry } from '../catalog.js';
import { hasConsent, looksRunning, planFork, recordConsent, run, startFolder, type ForkOptions } from '../fork.js';
import { AGENTS, isAgent, isSource, type Message, type SessionInfo, type SfEvent, type SfSession } from '../model.js';
import { dim, sessionRows, table, yellow } from '../render.js';
import { trashSession, TRASH_DAYS } from '../trash.js';
import { cloudId, isCloudId, makeStateDir, oneLine as oneLineCut, relativeTime, sfStateDir, shellQuote, stripControl as safe, writePrivate } from '../util.js';
import { connect, type Connection } from '../sync/connect.js';
import type { LsIn } from '../../../api/types.js';
import { signInEnded } from '../sync/api.js';
import { markDeleted, pull, remoteLatest, remoteSessions, savedConversation, transcriptParts } from '../sync/engine.js';
import type { SessionFile } from '../sync/files.js';
import { isOnline } from '../sync/check.js';
import { atWorkHere, movedAt, parseProgress, planCount, stateNow, waitsElsewhere, waitsHere, type Progress } from '../sync/progress.js';
import { machineNames, safeMachineName } from '../remote/device.js';
import { requestId } from '../remote/protocol.js';
import { loadLocalStates, type LocalState } from '../remote/states.js';
import { overview, Shown } from '../overview.js';
import { expectReply, type Expect } from '../remote/replies.js';
import { type Flags, requireConnection, printJson, NOT_SIGNED_IN, die, confirm, countOf, onScreen } from './common.js';
import { remoteFor } from './remote.js';

/**
 * sf files: what sessions wrote, read from the cloud (the native upload puts
 * it there), so it works the same for this machine's sessions and others'.
 */
export async function sessionFilesCommand(rest: string[], v: Flags) {
  const conn = requireConnection();
  const { sessionFiles, recentFiles, findFile, fileText } = await import('../sync/files.js');
  const where = (e?: Entry) => (e ? (e.machine ?? 'here') : '');
  const show = (f: SessionFile, e?: Entry) => ({
    session: e?.id ?? null, machine: e ? where(e) : null, agent: e?.agent ?? null, title: e?.title ?? null, path: f.path, size: f.size_bytes, updatedAt: f.updated_at,
  });
  const size = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)} KB` : `${n} B`);
  if (!rest[0]) {
    const n = countOf(v.n, 30);
    const rows = await recentFiles(conn.api, n);
    const entryOf = await sessionsOf(conn, rows.map((f) => f.session_id));
    if (v.json) return printJson(rows.map((f) => show(f, entryOf(f.session_id))));
    if (!rows.length) return void process.stdout.write('No files yet: sessions upload the documents they write (Markdown, text, HTML, CSV) with each sync.\n');
    process.stdout.write(table(rows.map((f) => {
      const s = show(f, entryOf(f.session_id));
      return [s.session ?? '?', s.machine ?? '', relativeTime(f.updated_at), size(f.size_bytes), safe(f.path), dim(oneLineCut(safe(s.title ?? ''), 40))];
    })) + '\n');
    process.stdout.write(dim('sf files <id> lists a session\'s files; sf files <id> <path> prints one.\n'));
    return;
  }
  const e = await sessionById(rest[0]);
  const rows = await sessionFiles(conn.api, inCloud(conn, e));
  if (rest[1]) {
    let f;
    try {
      f = findFile(rows, rest.slice(1).join(' '));
    } catch (err) {
      die((err as Error).message);
    }
    const text = await fileText(conn.api, f);
    if (v.json) return printJson({ ...show(f, e), text });
    const out = onScreen(text);
    process.stdout.write(out.endsWith('\n') ? out : out + '\n');
    return;
  }
  if (v.json) return printJson(rows.map((f) => show(f, e)));
  if (!rows.length) {
    const how = e.machine ? `it syncs from ${e.machine}` : 'it syncs (sf sync)';
    return void process.stdout.write(`No files from this session yet. Documents it writes go up when ${how}.\n`);
  }
  process.stdout.write(table(rows.map((f) => [relativeTime(f.updated_at), size(f.size_bytes), safe(f.path)])) + '\n');
}

/** What --agent, --account and --on pick out, for sf ls and sf search. */
export function picked(v: Flags): (e: Entry) => boolean {
  if (v.agent !== undefined && !isSource(v.agent)) die(`Unknown agent "${safe(v.agent)}". Known: ${AGENTS.join(', ')}, and the names of add-ons`);
  const on = v.on?.toLowerCase();
  // This machine's sessions go by the name the other machines know it by, which is the one it publishes (ensureDeviceKey).
  const mine = on ? requireConnection().cfg.machineName : undefined;
  const here = mine ? safeMachineName(mine) : '';
  return (e) =>
    (!v.agent || e.agent === v.agent) && (!v.account || e.account === v.account) && (!on || (e.machine ?? here).toLowerCase() === on);
}

/**
 * --on with a name that is no machine's is a mistake to say, not a list with nothing in it.
 * A machine with no session yet is in no list, so the machines themselves are asked then.
 */
export async function knownNames(v: Flags, entries: Entry[]) {
  // An add-on's name may be one of another machine's, so only the sessions tell.
  if (v.agent && !isAgent(v.agent) && !entries.some((e) => e.agent === v.agent)) die(`Unknown agent "${safe(v.agent)}": no session is from it. Known: ${AGENTS.join(', ')}, and add-ons that brought sessions`);
  const on = v.on?.toLowerCase();
  const conn = on ? requireConnection() : undefined;
  if (!conn || entries.some((e) => (e.machine ?? conn.cfg.machineName ?? '').toLowerCase() === on)) return;
  // Without the cloud there is no telling, and the list has said why it is short.
  const machines = await machineNames(conn.api, conn.keys).catch(() => undefined);
  const names = [...new Set(machines?.values())].sort();
  if (machines && !names.some((n) => n.toLowerCase() === on)) die(`No machine called "${safe(v.on!)}". There are: ${names.join(', ') || 'none'}.`);
}

/**
 * sf search: ranked search in the database across every machine (see
 * sync/search.ts). Without sync it falls back to this machine's transcripts,
 * unranked, which --local asks for.
 */
export async function search(text: string, v: Flags) {
  const conn = v.local ? undefined : connect();
  if (!text.trim()) die('usage: sf search <text> (sf search --help)');
  const limit = countOf(v.n, 20);
  const keep = picked(v);
  if (!conn) {
    const entries = await everySession(false);
    await knownNames(v, entries);
    const found = searchSessions(entries, text).filter(keep).slice(0, limit);
    if (v.json) return printJson({ query: text, mode: 'local', results: found.map((e) => ({ ...e, match: null })) });
    if (!v.local) process.stderr.write(dim('(this machine only, unranked: sf login adds ranked search across your machines)\n'));
    return void process.stdout.write((found.length ? sessionRows(found, { showRepo: true }) : 'No sessions found.') + '\n');
  }

  let machines: string[] | undefined;
  if (v.on) {
    const entries = await everySession(true);
    await knownNames(v, entries);
    machines = [...new Set(entries.filter(keep).map((e) => e.machineId ?? conn.cfg.machineId))];
  }
  const { cloudSearch } = await import('../sync/search.js');
  const r = await cloudSearch(conn.api, text, limit, { agent: v.agent, account: v.account, machines });
  const entryOf = await sessionsOf(conn, r.hits.map((h) => h.session));
  const results = r.hits
    .map((h) => ({ entry: entryOf(h.session), hit: h }))
    .filter((x): x is { entry: Entry; hit: (typeof r.hits)[number] } => Boolean(x.entry) && keep(x.entry!))
    .slice(0, limit);
  if (v.json) {
    const out = results.map(({ entry, hit }) => ({
      ...entry,
      score: hit.score,
      match: { seq: hit.seq, role: hit.role, snippet: hit.snippet, keywordRank: hit.keywordRank, semanticRank: hit.semanticRank },
    }));
    return printJson({ query: text, mode: r.mode, vectorNote: r.vectorNote, results: out });
  }
  if (r.vectorNote) process.stderr.write(dim(`(${r.vectorNote})\n`));
  if (!results.length) return void process.stdout.write('No sessions found.\n');
  const rows = sessionRows(results.map((x) => x.entry), { showRepo: true }).split('\n');
  const width = process.stdout.columns ?? 120;
  rows.forEach((row, i) => {
    const h = results[i].hit;
    const who = h.role === 'title' ? 'title' : h.role === 'user' ? 'you' : results[i].entry.agent;
    process.stdout.write(`${row}\n      ${dim(`${who}: ${oneLineCut(safe(h.snippet), width - 14)}`)}\n`);
  });
}

export async function fork(entry: Entry, opts: ForkOptions & { yes?: boolean; print?: boolean }) {
  const plan = planFork(entry, opts);
  process.stdout.write(`${plan.summary}\n`);
  if (plan.crossProvider && !hasConsent(entry.agent, plan.to.agent)) {
    const ok =
      opts.yes ||
      (await confirm(!isAgent(entry.agent)
        ? `This sends all of it, with what others wrote in it, to ${plan.to.agent}'s provider. Continue? (asked once)`
        : `This sends the session's history, including code and command output, from ${entry.agent} to ${plan.to.agent}. Continue? (asked once)`));
    if (!ok) die(process.stdin.isTTY ? 'cancelled' : 'cancelled: there is no terminal to ask in; add -y once the user agrees to send this history to the other agent');
    recordConsent(entry.agent, plan.to.agent);
  }
  let sessionId = entry.nativeId;
  if (plan.prepare) {
    try {
      const r = plan.prepare();
      sessionId = r.sessionId;
      if (r.file) process.stdout.write(dim(`Wrote ${r.file}\n`));
    } catch (err) {
      if (plan.method !== 'translate') throw err;
      process.stdout.write(`Rewriting failed (${(err as Error).message}); handing off with a summary instead.\n`);
      const { handoffPlan } = await import('../fork.js');
      return finish(handoffPlan(entry, plan.to, opts).launch(''), opts.print);
    }
  }
  return finish(plan.launch(sessionId), opts.print);
}

async function finish(launch: Launch, print?: boolean) {
  if (print) {
    // Prepare only, and print the command instead of running it.
    const env = Object.entries(launch.env).flatMap(([k, val]) => (val === undefined ? [] : [`${k}=${shellQuote(val)}`]));
    const command = [...env, ...[launch.command, ...launch.args].map(shellQuote)].join(' ');
    process.stdout.write(`cd ${shellQuote(startFolder(launch))} && ${command}\n`);
    // The line is a POSIX shell's. PowerShell has no line that passes any text on unchanged in each of its versions.
    if (process.platform === 'win32') process.stderr.write(dim('This line is for Git Bash. In PowerShell or cmd, leave out --print and sf starts the session itself.\n'));
    return;
  }
  process.exit(await run(launch));
}

/** What a session the daemon hosts is at now. `moved`: when it last moved in a turn, as atWorkHere has it. */
const hostedNow = (h: LocalState, moved?: number) => stateNow({ state: h.state, state_at: h.at, progress_at: moved ? new Date(moved).toISOString() : null });

/** Marks local sessions that are running, or that this machine's daemon hosts. */
function withStates(entries: Entry[], conn?: Connection): Entry[] {
  const hosted = conn ? loadLocalStates() : {};
  const working = conn ? atWorkHere() : new Map<string, number>();
  for (const e of entries) {
    // What an add-on brought is never at work.
    if (e.remoteId || !isAgent(e.agent)) continue;
    const h = conn ? hosted[inCloud(conn, e)] : undefined;
    if (h && h.state !== 'idle') e.state = hostedNow(h, working.get(e.path));
    // At work, or written to a moment ago, unless sf saw its turn end after that. Its last lines may come just after the end.
    else if ((working.has(e.path) || looksRunning(e.path)) && !(h && Date.parse(h.at) + 5000 > Math.max(Date.parse(e.updatedAt), working.get(e.path) ?? 0))) e.state = 'running';
  }
  return entries;
}

/**
 * Marks the sessions whose last turn ended in a question, for sf ls. Only there: such a session does nothing,
 * so sf rm and the like go by the states without it. Asks the provider only when another machine's are shown.
 */
export async function withQuestions(entries: Entry[]): Promise<Entry[]> {
  const conn = connect();
  if (!conn) return entries;
  const here = waitsHere();
  const there = entries.some((e) => e.remoteId) ? await waitsElsewhere(conn.api, conn.cfg.machineId).catch(() => new Set<string>()) : new Set<string>();
  return entries.map((e) => (e.remoteId ? there.has(e.remoteId) : here.has(e.path)) ? { ...e, state: 'waiting' } : e);
}

/** A session's id in the cloud, which the API and MCP tools give, whichever machine it is on. */
export const inCloud = (conn: Connection, e: SessionInfo) => e.remoteId ?? cloudId(conn.cfg.machineId, e.agent, e.account, e.nativeId);

/** The session an id means: short, the agent's own, or its id in the cloud; none: the latest in this repo. */
export function findSession(entries: Entry[], id?: string): Entry {
  const conn = id && isCloudId(id) ? connect() : undefined;
  return (conn && entries.find((e) => inCloud(conn, e) === id)) ?? resolveSession(entries, id);
}

/** The short ids the last list of every session gave, by id in the cloud, so that one of them costs one row and not that list again. */
const shownFile = () => path.join(sfStateDir(), 'shown-ids.json');

function shownIds(): Map<string, string> {
  try {
    return new Map(Object.entries<string>(JSON.parse(readFileSync(shownFile(), 'utf8'))));
  } catch {
    return new Map();
  }
}

/** The id in the cloud of the session the last list showed under this short id. */
export const shownCloudId = (short: string): string | undefined => [...shownIds()].find(([, s]) => s === short)?.[0];

function keepShown(conn: Connection, entries: Entry[]) {
  const text = JSON.stringify(Object.fromEntries(entries.map((e) => [inCloud(conn, e), e.id])));
  try {
    if (text === readFileSync(shownFile(), 'utf8')) return;
  } catch {
    /* the first list */
  }
  try {
    makeStateDir();
    writePrivate(shownFile(), text);
  } catch {
    /* a state folder that can't be written: each id asks for the list */
  }
}

/**
 * Local sessions, plus sessions from other machines when this machine is signed in. That is about half a
 * kilobyte for every session there is, so what needs only some of them says which: `only`. Those keep the short id they were last shown under, or have their id in the cloud: how long a
 * short one must be depends on all the others.
 */
export async function everySession(withRemote: boolean, only?: Pick<LsIn, 'ids' | 'native_id'>): Promise<Entry[]> {
  const conn = connect();
  const local = withStates(listSessions(), conn);
  if (!withRemote || !conn) return local;
  try {
    const remote = await remoteSessions(conn.api, conn.cfg.machineId, conn.keys, only);
    if (only) {
      const shown = shownIds();
      return [
        ...local.map((e) => ({ ...e, id: shown.get(inCloud(conn, e)) ?? e.id })),
        ...remote.map((e) => ({ ...e, id: shown.get(e.remoteId!) ?? e.remoteId! })),
      ];
    }
    const merged = assignShortIds([...local, ...remote].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')));
    keepShown(conn, merged);
    return merged;
  } catch (err) {
    // An ended sign-in is not a passing failure: no other machine can be seen until the person
    // signs in again, and a list without them would read as "no such session".
    if (signInEnded(err)) throw err;
    process.stderr.write(dim(`(other machines unavailable: ${(err as Error).message})\n`));
    return local;
  }
}

/** The session an id means, on any machine. An agent that watches a few asks again and again, so the whole list is the last resort. */
export async function sessionById(id: string): Promise<Entry> {
  const conn = connect();
  const thread = cloudThread(id);
  if (thread) return (await savedThread(thread)) ?? die(`That cloud session is not in sf yet. Copy it in: sf sync ${shellQuote(id.trim())}`);
  const q = id.trim().toLowerCase();
  if (conn) {
    const cloud = isCloudId(q) ? q : shownCloudId(q);
    const native = !cloud && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(q);
    if (cloud || native) {
      const entries = await everySession(true, cloud ? { ids: [cloud] } : { native_id: q });
      const found = entries.filter((e) => (cloud ? inCloud(conn, e) === cloud : e.nativeId.toLowerCase() === q));
      const here = found.filter((e) => !e.remoteId);
      // The same native id here and elsewhere: this machine's, as resolveSession has it.
      if (found.length === 1 || here.length === 1) return here[0] ?? found[0];
      if (cloud === q) return findSession(entries, id); // no list has it either: says so
    }
  }
  return findSession(await everySession(true), id);
}

/** A Claude cloud session as sf has it saved, if it has. */
const savedThread = async (thread: string) => (await everySession(true, { native_id: thread })).find((e) => e.nativeId === thread);

/** sf sync <link>: copies a Claude cloud session in, or what is new of one that is in already. */
export async function syncCloud(id: string, v: Flags) {
  const conn = requireConnection();
  const thread = cloudThread(id) ?? cloudThread((await sessionById(id)).nativeId)
    ?? die(`${safe(id)} is no cloud session. sf sync alone uploads this machine's sessions; sf sync <claude.ai/code link> copies a cloud one in.`);
  if (!v.json) process.stderr.write(dim('Copying it with Claude Code; this takes a few seconds.\n'));
  const { events, left, from, title, project } = copyCloud(findAccount('claude', v.account), thread, conn.cfg.machineId);
  if (!events.length) die('Nothing was said in that session yet.');
  const before = from && (await savedThread(thread))?.updatedAt;
  const missingBefore = from && !(before && Date.parse(before) >= Date.parse(from)) ? from : undefined;
  await saveCloud(conn.api, thread, events, v.name?.trim() || title, project);
  // The background upload may have met the copy before it was removed here.
  await markDeleted(conn.api, left, true).catch(() => undefined);
  const e = (await savedThread(thread)) ?? die('It was sent, but sf does not show it. If you removed it before, sf restore lists it.');
  if (v.json) return printJson({ ...e, missingBefore });
  process.stdout.write(`Saved as ${e.id}: ${safe(e.title ?? '(untitled)')}\n`);
  process.stdout.write(dim(`sf show ${e.id} reads it, sf send ${e.id} "text" messages it, and sf sync ${e.id} brings in what is new.\n`));
  if (missingBefore) process.stdout.write(yellow(`Claude Code had summarized this session, and gives only what was said since ${new Date(missingBefore).toLocaleString()}. ${before ? 'Some of what was said between the last copy and then may be missing.' : 'What came before is not here.'}\n`));
}

/** Looks up these sessions, by their ids in the cloud. */
export async function sessionsOf(conn: Connection, ids: string[]): Promise<(id: string) => Entry | undefined> {
  const want = [...new Set(ids)].filter(isCloudId);
  const found = want.length ? await everySession(true, { ids: want }) : [];
  const byCloud = new Map(found.map((e) => [inCloud(conn, e), e]));
  return (id) => byCloud.get(id);
}

/** How long plain sf waits for the two lists above its picker once the sessions are there. */
export const OVERVIEW_WAIT_MS = 1500;
/** At most this many of each list there; sf inbox has them all. */
const OVERVIEW_ROWS = 6;

/** The two lists of sf inbox for plain sf: asks now, and shows them once the sessions are known. Nothing when not signed in. */
export async function goingOn(): Promise<(entries: Entry[]) => string> {
  const conn = connect();
  if (!conn) return () => '';
  const client = await remoteFor(conn);
  const o = await overview(client, conn);
  return (entries) => {
    const byCloud = new Map(entries.map((e) => [inCloud(conn, e), e]));
    return new Shown(client, (id) => byCloud.get(id)).text(o, OVERVIEW_ROWS);
  };
}

/**
 * A session from another machine, from what the cloud has of it: its whole
 * transcript when that is kept there, otherwise the saved conversation, which
 * is newer than any old copy of the transcript. Its machine is never asked.
 */
export async function materialize(e: Entry): Promise<{ entry: Entry; saved?: SfSession }> {
  if (!e.remoteId) return { entry: e };
  const conn = requireConnection();
  const whole = await transcriptParts(conn.api, e);
  const what = whole ? 'whole transcript' : 'saved conversation (long output shortened)';
  const running = e.state === 'running' ? `; it is still running on ${e.machine ?? 'its machine'}, so the last few minutes may be missing` : '';
  process.stderr.write(dim(`Reading the ${what} of ${e.id} from the cloud, as of ${relativeTime(e.updatedAt)}${running}.\n`));
  if (whole) return { entry: { ...e, path: await pull(conn.api, e, whole) } };
  const saved = await savedConversation(conn.api, e);
  if (!saved.events.length) die(`Nothing of ${e.id} is saved in the cloud yet. Run sf sync, on ${e.machine ?? 'its machine'}.`);
  return { entry: { ...e, path: `on ${e.machine ?? 'its machine'}` }, saved };
}

export interface Status extends Pick<Entry, 'id' | 'machine' | 'agent' | 'account' | 'title' | 'cwd' | 'updatedAt'> {
  /** Whether that machine checked in within the last 10 minutes; unset for this machine and for a cloud session. */
  online?: boolean;
  state: string;
  lastInput?: { text: string; ts?: string };
  lastReply?: { text: string; ts?: string };
  /** request: what sf approve and sf deny take back, so they answer this and nothing else. */
  waiting?: { what: string; text: string; request?: string };
  /** The turn it is in: since when, when it last moved, and its plan or latest step, as its machine last reported (about once a minute). */
  progress?: Progress & { movedAt?: string; steps?: { done: number; total: number } };
  /** Where the rest comes from: the transcript on this machine, or the last sync. */
  source: 'local' | 'cloud';
  /** The last successful upload; missing until the first one ends. */
  asOf?: string;
  ageSeconds?: number;
  /** The command that opens it live in a terminal, for an agent to hand to the person. None for what an add-on brought, which is only read, nor for a cloud session. */
  attach?: string;
  /** What a message sent now would meet: how soon it arrives, and whether a turn is in the way. Missing when not signed in, as sf send needs that. */
  expect?: Expect;
}

/**
 * The latest of a session from what is already known (this machine's
 * transcript, or what its machine last synced), so it answers at once. Asking
 * the session itself is the second step: sf send, then sf replies.
 */
export async function sessionStatus(e: Entry): Promise<Status> {
  const conn = connect();
  const session = conn ? inCloud(conn, e) : e.id;
  const nowIso = new Date().toISOString();
  const out: Status = {
    id: e.id, machine: e.machine, agent: e.agent, account: e.account, title: e.title, cwd: e.cwd, state: e.state ?? 'idle', updatedAt: e.updatedAt,
    source: e.remoteId ? 'cloud' : 'local', ...(!e.remoteId && { asOf: nowIso, ageSeconds: 0 }),
    ...(isAgent(e.agent) && !cloudThread(e.nativeId) && { attach: `sf attach ${isCloudId(session) ? session : e.id}` }),
  };
  // Walk back only as far as the last prompt. Any earlier reply was to a different prompt.
  const last = (events: (Message | SfEvent)[]) => {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (!('role' in event)) continue;
      const { role, text, ts } = event;
      if (role === 'user') {
        out.lastInput = { text, ts };
        break;
      }
      out.lastReply ??= { text, ts };
    }
  };
  /** What its machine reported of the turn it is in; the plan stays after the turn, as far as it got. */
  const turn = async (conn: Connection, id: string) => {
    const [row] = (await conn.api.call('ls', { ids: [id], fields: ['state', 'state_at', 'progress', 'progress_at'] })).sessions;
    const moved = row && movedAt(row);
    const { moved: quietSince, needs, ...p } = parseProgress(row?.progress);
    if (needs) out.state = 'waiting';
    if (moved && out.state !== 'waiting') out.state = 'running';
    if (!row || !(moved || p.plan)) return;
    const c = planCount(p);
    out.progress = { ...p, movedAt: moved && (quietSince ?? moved), steps: c && { done: c.done, total: c.total } };
  };
  const waits = async (conn: Connection, id: string) => {
    // With its machine: a teammate's session is read from the copies that machine sealed for this one.
    const client = await remoteFor(conn);
    const w = await client.waitingOn({ session: id, machine: e.machineId ?? conn.cfg.machineId }).then((w) => w ?? client.asks(e)).catch(() => undefined);
    if (w) out.waiting = { what: w.what, text: w.text, request: requestId(w) };
  };
  if (!e.remoteId) {
    last(readerOf(e.agent).read(e.path).events);
    const st = conn ? loadLocalStates()[session] : undefined;
    // The daemon's last word, unless the session went on by itself since (what it left running ended).
    const moved = atWorkHere().get(e.path);
    if (st && !(st.state === 'idle' && moved)) out.state = hostedNow(st, moved) ?? out.state;
    if (!isAgent(e.agent)) return out;
    // Known here without the cloud, but for the plan; offline, it is left out.
    if (conn) await turn(conn, session).catch(() => undefined);
    if (conn && out.state === 'waiting') await waits(conn, session);
    // Messages go through the cloud, on this machine too.
    if (conn) out.expect = expectReply({ machineName: 'this machine', online: true, state: st?.state, stateAt: st?.at, updatedAt: e.updatedAt });
    return out;
  }
  if (!conn) die(NOT_SIGNED_IN);
  // The cloud's copy and the machine's check-in, at the same time.
  const [latest, { machines }] = await Promise.all([remoteLatest(conn.api, e), conn.api.call('machines', { ids: [e.machineId!], whose: 'all', fields: ['last_seen'] }), turn(conn, e.remoteId)]);
  last(latest);
  const machine = machines[0];
  const thread = cloudThread(e.nativeId);
  if (!thread) out.online = isOnline(machine?.last_seen);
  if (e.syncedAt) {
    out.asOf = e.syncedAt;
    out.ageSeconds = Math.max(0, Math.round((Date.now() - Date.parse(e.syncedAt)) / 1000));
  }
  if (!isAgent(e.agent)) return out;
  // On none of the user's machines: Claude Code takes the message there, and the answer comes with the next copy.
  if (thread) return { ...out, expect: { pickupSeconds: 10, busy: false, text: `It should have the message within seconds. Its answer comes in with sf sync ${e.id}.` } };
  out.expect = expectReply({ machineName: e.machine, online: out.online, lastSeen: machine?.last_seen, state: e.state, stateAt: e.stateAt, updatedAt: e.updatedAt });
  if (out.state === 'waiting') await waits(conn, e.remoteId);
  return out;
}

/**
 * A session here whose agent is still at work is not removed: the agent would write its file again
 * where it was, and sf restore could then not put this part back. Asked before the question, too.
 */
export function refuseRunning(e: Entry) {
  if (e.remoteId || (e.state !== 'running' && e.state !== 'waiting')) return;
  die(`${e.id} is ${e.state === 'running' ? 'running, or was a moment ago' : 'waiting on you'}. ${process.env.SF_LOCAL ? 'Stop it first, or close its terminal, then try again in 2 minutes.' : `Stop it first (sf stop ${e.id}, or in its own terminal), then remove it once sf ls no longer shows it as ${e.state}.`}`);
}

export async function remove(e: Entry, json?: boolean) {
  refuseRunning(e);
  const say = (text: string) => void (json ? printJson({ id: e.id, machine: e.machine, trashed: true, restoreId: e.remoteId ?? e.id }) : process.stdout.write(text));
  const conn = connect();
  if (e.owner) die((await import('../remote/client.js')).TEAM_READ_ONLY(e));
  if (e.remoteId) {
    if (!conn) die(NOT_SIGNED_IN);
    await markDeleted(conn.api, e.remoteId, true);
    say(`Trashed ${e.id} from ${e.machine}. Run sf restore ${e.remoteId} to unhide it. Any local file stays on its machine.\n`);
    return;
  }
  trashSession(e, partsOf(e));
  if (conn) await markDeleted(conn.api, inCloud(conn, e), true).catch(() =>
    process.stderr.write('Moved the local file, but could not hide the cloud copy. Check whether sf restore lists it, and run sf rm again if not.\n'));
  say(`Trashed ${e.id}. It is purged after ${TRASH_DAYS} days; sf restore ${e.id} brings it back.\n`);
}
