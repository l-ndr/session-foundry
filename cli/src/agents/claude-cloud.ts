import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account } from '../accounts.js';
import { SHELL_TOOL, type SfEvent } from '../model.js';
import { program } from '../program.js';
import { redact } from '../sync/redact.js';
import type { Api } from '../sync/api.js';
import { cloudId, envWith, parseLines, textOf, truncateMiddle } from '../util.js';
import { claudeCopy, claudeFiles, claudeTell, decodeEntities, parseClaude, PROMPT_CONTEXT_BLOCK, unwrapPrompt } from './claude.js';

/**
 * Claude Code's cloud sessions, the threads of a Claude project among them. They run on none of the
 * user's machines, so what sf does with one it does through Claude Code's own commands, with the
 * sign-in of an account here: --cloud gives it a message, --teleport copies its conversation. There
 * is no such command to approve, stop or watch one.
 *
 * A copy is saved in sf as the session's telemetry would be (docs/agents.md), so copying it again
 * adds what is new to the same session, and the provider needs nothing for it.
 */

const LINK = /^(?:(?:https?:\/\/)?claude\.ai\/code\/)?(?:session|cse)_([A-Za-z0-9]{8,64})(?:[?#].*)?$/;

/** A cloud session's id as its own machine has it (cse_...), from that, its other form (session_...) or its link. */
export const cloudThread = (id: string): string | undefined => {
  const m = LINK.exec(id.trim());
  return m ? `cse_${m[1]}` : undefined;
};

const asSession = (thread: string) => thread.replace(/^cse_/, 'session_');

const TELL_MS = 60_000;
const COPY_MS = 180_000;
/** Far under what a provider takes in one call, which counts more than this text. */
const BATCH_CHARS = 1_000_000;
/** As Claude Code's telemetry cuts a tool's input: a file a step wrote is not what is looked for here. */
const MAX_INPUT = 500;

function runClaude(l: ReturnType<typeof claudeTell>, ms: number, o: { cwd?: string; input?: string } = {}) {
  const env = envWith(l.env);
  const r = spawnSync(...program(l.command, l.args, env), { env, cwd: o.cwd, input: o.input ?? '', encoding: 'utf8', timeout: ms, maxBuffer: 1 << 26 });
  if ((r.error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('Claude Code is not installed here, or not on PATH. Run this on a machine that has it.');
  if ((r.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') throw new Error('Claude Code did not answer in time. Try again.');
  let said: any;
  try {
    said = JSON.parse(r.stdout);
  } catch {
    /* an error, in words */
  }
  return { said, why: String(said?.error ?? '').trim() || r.stderr?.trim() || r.error?.message || `claude exited ${r.status ?? r.signal}`, ok: r.status === 0 };
}

const withAccount = (why: string, a: Account) => `${why}\nClaude Code said this under the account ${a.name}. Another one: --account <name> (sf accounts).`;

/** Gives a cloud session a message, which it takes as sent by a program: no approval. Its answer doesn't come back. */
export function tellCloud(a: Account, thread: string, text: string): string {
  const r = runClaude(claudeTell(a.dir, asSession(thread)), TELL_MS, { input: text });
  if (!r.ok || !r.said?.ok) throw new Error(withAccount(r.why, a));
  return `https://claude.ai/code/${asSession(thread)}`;
}

/**
 * A cloud session's conversation. Claude Code copies one only into a checkout of its repository, and
 * takes an empty one that names it: nothing is fetched, and no folder of the user's changes its branch.
 * Of a session that got so long that Claude Code summarized it, only what came after is given: `from` is when that starts.
 * The copy it leaves among this machine's sessions is removed, as it would be one more each time.
 */
export function copyCloud(a: Account, thread: string, machineId: string): { events: SfEvent[]; left: string; from?: string; title?: string; project?: CloudProject } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-cloud-'));
  try {
    const launch = claudeCopy(a.dir, asSession(thread));
    let r = runClaude(launch, COPY_MS, { cwd: dir });
    const repo = /from a checkout of ([\w.-]+\/[\w.-]+?)\.?(?:\s|$)/.exec(r.why)?.[1];
    if (!r.ok && repo) {
      const git = (...args: string[]) => spawnSync('git', args, { cwd: dir }).status === 0;
      if (!git('init', '-q') || !git('remote', 'add', 'origin', `https://github.com/${repo}.git`)) throw new Error('git is needed to copy a cloud session, and did not run here.');
      r = runClaude(launch, COPY_MS, { cwd: dir });
    }
    const id = String(r.said?.session_id ?? '');
    const file = id && claudeFiles(a.dir).find((f) => path.basename(f) === `${id}.jsonl`);
    if (!r.ok || !file) throw new Error(withAccount(r.ok ? 'Claude Code left no copy of that session.' : r.why, a));
    try {
      const lines = parseLines(readFileSync(file, 'utf8'));
      const events = cloudConversation(lines);
      const from = lines.some((e) => e?.subtype === 'compact_boundary') ? events.find((e) => e.ts)?.ts : undefined;
      return { events, left: cloudId(machineId, 'claude', a.name, id), from, title: cloudTitle(lines), project: cloudProject(lines) };
    } finally {
      rmSync(file, { force: true });
      rmSync(file.replace(/\.jsonl$/, ''), { recursive: true, force: true });
      try {
        // Made for the temporary folder, so empty now but for a folder for notes that Claude Code puts there.
        for (const d of [path.join(path.dirname(file), 'memory'), path.dirname(file)]) if (existsSync(d)) rmdirSync(d);
      } catch {
        /* something else is in it */
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The tool a project's thread speaks to its person with. */
const POSTS = 'mcp__hearthbot__post_message';

/** Said there by the person or the agent: a synthetic line and the summary of a long session are Claude Code's own, though marked like the rest. */
const fromCloud = (e: any) => e?.remoteSourced === true && (e.type === 'user' || e.type === 'assistant') && e.message?.model !== '<synthetic>' && !e.isCompactSummary;

/**
 * The person's own words in a line that another thread of the project, or its chat, passed on: Claude Code marks
 * the line as context, or keeps it beside the turn it came into. Older ones say only whose message it was.
 * Each is told once, however often it is passed on.
 */
function passedOn(e: any, told: Set<string>): any {
  const rows = (e?.hearthRelayRows ?? e?.attachment?.hearthRelayRows ?? []).filter((r: any) => (r?.own_words ?? r?.author_kind === 'owner') && typeof r.text === 'string' && !told.has(r.id));
  if (!rows.length) return e;
  for (const r of rows) told.add(r.id);
  return { ...e, type: 'user', isMeta: undefined, message: { role: 'user', content: rows.map((r: any) => r.text).join('\n\n') } };
}

/** What was said and done in the cloud, without the lines Claude Code adds when it copies a session here. */
export function cloudConversation(lines: any[]): SfEvent[] {
  const told = new Set<string>();
  const all = lines.map((e) => passedOn(e, told));
  let end = all.length;
  while (end && !fromCloud(all[end - 1])) end--;
  const out: SfEvent[] = [];
  let posted = false;
  // In the order of the file: the cloud writes some lines before the ones they follow, and has no other branches.
  for (const e of parseClaude(all.slice(0, end).filter(fromCloud), '', true).events) {
    if (e.kind === 'message' && e.role === 'user') {
      if (e.text.startsWith('<task-notification>')) continue; // a notice, which nobody wrote
      posted = false;
      out.push({ ...e, text: unwrapPrompt(e.text) });
      continue;
    }
    const text = e.kind === 'tool_call' && e.name === POSTS ? (e.input as any)?.text : undefined;
    if (typeof text === 'string' && text) {
      posted = true;
      out.push({ kind: 'message', role: 'assistant', text, ts: e.ts });
    } else if (!posted || e.kind !== 'message') out.push(e); // after a post, plain text is a note to itself, and would stand as the answer
  }
  return out;
}

/** The name of a project's thread, which it is told as it starts, so a copy from after a summary may lack it. */
export function cloudTitle(lines: any[]): string | undefined {
  for (const e of lines) {
    const text = e?.type === 'user' && e.isMeta ? textOf(e.message?.content) : '';
    const title = text.trimStart().startsWith('<session-context') && /^\W*Thread title: "(.+?)"/m.exec(text)?.[1];
    if (title) return title;
  }
  return undefined;
}

export interface CloudProject { id: string; name?: string }

/** The Claude project a thread is of, which what it is sent comes with. Only some say the name too. */
export function cloudProject(lines: any[]): CloudProject | undefined {
  let found: CloudProject | undefined;
  for (const e of lines) {
    const text = e?.type === 'user' && e.remoteSourced === true ? textOf(e.message?.content).replace(PROMPT_CONTEXT_BLOCK, '').trimStart() : '';
    const tag = /^<wake\b[^>]*>\s*<project\b([^>]*)>/.exec(text)?.[1];
    const id = tag && /\bid="(\w+)"/.exec(tag)?.[1];
    const name = tag && /\bname="([^"]+)"/.exec(tag)?.[1];
    if (id && name) return { id, name: decodeEntities(name) };
    if (id) found ??= { id };
  }
  return found;
}

/** Events as Claude Code's telemetry has them, which is what the provider saves a cloud session from. */
export function asTelemetry(thread: string, events: SfEvent[]): Record<string, string>[] {
  const failed = new Map(events.flatMap((e) => (e.kind === 'tool_result' && e.isError ? [[e.callId, e.output] as const] : [])));
  let at: string | undefined;
  return events.flatMap((e): Record<string, string>[] => {
    at = e.ts ?? at;
    if (!at) return [];
    const base = { 'ccr.session.id': thread, 'event.timestamp': at };
    if (e.kind === 'message') return [e.role === 'user' ? { ...base, 'event.name': 'user_prompt', prompt: e.text } : { ...base, 'event.name': 'assistant_response', response: e.text }];
    if (e.kind !== 'tool_call') return [];
    const error = failed.get(e.id);
    return [{
      ...base, 'event.name': 'tool_result', tool_name: e.name === SHELL_TOOL ? 'Bash' : e.name, tool_use_id: e.id,
      tool_input: JSON.stringify(e.input ?? {}, (_, v) => (typeof v === 'string' ? truncateMiddle(v, MAX_INPUT) : v)),
      success: String(error === undefined), ...(error !== undefined && { error: truncateMiddle(error, MAX_INPUT) }),
    }];
  });
}

/** Saves a copy's events, and its name and project if they are known. Secrets are taken out here first, and before anything is shortened: half of one matches no rule. */
export async function saveCloud(api: Api, thread: string, events: SfEvent[], title?: string, project?: CloudProject): Promise<void> {
  // In the order of their times, as the provider takes nothing older than what it has.
  const records = asTelemetry(thread, redact(events)).sort((x, y) => Date.parse(x['event.timestamp']) - Date.parse(y['event.timestamp']));
  if (title && records.length) records[0]['sf.title'] = redact([title])[0];
  if (project && records.length) Object.assign(records[0], { 'sf.project.id': project.id, ...(project.name && { 'sf.project.name': redact([project.name])[0] }) });
  for (let from = 0; from < records.length; ) {
    let to = from;
    // Never cut between two of one time: the second would look like one the provider has.
    for (let size = 0; to < records.length && (size < BATCH_CHARS || records[to]['event.timestamp'] === records[to - 1]['event.timestamp']); to++) size += JSON.stringify(records[to]).length;
    const logRecords = records.slice(from, to).map((r) => ({ attributes: Object.entries(r).map(([key, stringValue]) => ({ key, value: { stringValue } })) }));
    await api.call('telemetry', { resourceLogs: [{ scopeLogs: [{ logRecords }] }] });
    from = to;
  }
}
