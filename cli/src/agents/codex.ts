import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { asText, asTime, SHELL_TOOL, type Message, type SessionInfo, type SfEvent, type SfSession } from '../model.js';
import { portableEvents } from '../translate.js';
import { asPrompt, homeDir, oneLine, parseLines, RAW_TEXT, readHeadTail, readJsonl, risingClock, scanJsonl, shellQuote, textOf, uuidv7 } from '../util.js';

/**
 * Codex keeps one "rollout" JSONL file per session in
 * <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<local time>-<session id>.jsonl
 * (and archived_sessions/). CODEX_HOME defaults to ~/.codex.
 * Each line is { timestamp, type, payload }; the conversation itself is in
 * the `response_item` lines, in OpenAI Responses API item format.
 */

export const CODEX_DEFAULT_DIR = () => path.join(homeDir(), '.codex');

const CONTEXT_TEXT =
  /^\s*(<(environment_context|user_instructions|permissions instructions|skills_instructions|apps_instructions|turn_aborted|user_shell_command|collaboration_mode|subagent_notification)\b|# AGENTS\.md instructions)/;

function shellCommand(name: string, args: any): string | undefined {
  if (name === 'exec_command') return typeof args?.cmd === 'string' ? args.cmd : joinArgv(args?.command);
  if (name === 'shell' || name === 'container.exec' || name === 'local_shell') return joinArgv(args?.command);
  if (name === 'shell_command') return typeof args?.command === 'string' ? args.command : joinArgv(args?.command);
  return undefined;
}

function joinArgv(argv: unknown): string | undefined {
  if (typeof argv === 'string') return argv;
  if (!Array.isArray(argv)) return undefined;
  // ["bash", "-lc", "<script>"] is how Codex wraps commands; show the script.
  if (argv.length === 3 && /(^|\/)(ba|z)?sh$/.test(String(argv[0])) && /^-l?c$/.test(String(argv[1]))) return String(argv[2]);
  return argv.map((a) => shellQuote(String(a))).join(' ');
}

function outputText(output: unknown): string {
  if (typeof output === 'string') {
    // Older versions stored {"output": "...", "metadata": {...}} as a JSON string.
    if (output.startsWith('{"output"')) {
      try {
        return String(JSON.parse(output).output);
      } catch {
        /* plain text */
      }
    }
    return output;
  }
  if (output && typeof output === 'object') {
    const o = output as any;
    if (typeof o.content === 'string') return o.content;
    if (Array.isArray(o.content)) return textOf(o.content);
    if (Array.isArray(output)) return textOf(output);
  }
  return output == null ? '' : JSON.stringify(output);
}

/** What a subagent told this session; heard_from in cli/native/src/agents.rs. */
function heardFrom(p: any): { from: string; said: string } | undefined {
  const text = textOf(p.content);
  if (p.type === 'agent_message') {
    const at = text.indexOf('\nPayload:\n');
    const said = at < 0 ? text : text.slice(at + '\nPayload:\n'.length);
    return said.trim() ? { from: asText(p.author) ?? '', said } : undefined;
  }
  const body = p.type === 'message' && p.role === 'user' && /^<subagent_notification>([\s\S]*)<\/subagent_notification>$/.exec(text.trim())?.[1];
  if (!body) return undefined;
  try {
    const { agent_path: from, status } = JSON.parse(body);
    const said = status && typeof status === 'object' ? Object.values(status)[0] : status;
    return said == null ? undefined : { from: asText(from) ?? '', said: String(said) };
  } catch {
    return undefined;
  }
}

function itemsToEvents(items: any[], ts: string | undefined, events: SfEvent[]) {
  for (const p of items) {
    if (!p || typeof p !== 'object') continue;
    const heard = heardFrom(p);
    if (heard) {
      const id = `subagent_${events.length}`;
      events.push({ kind: 'tool_call', id, name: 'subagent', input: { description: heard.from }, ts }, { kind: 'tool_result', callId: id, output: heard.said, ts });
      continue;
    }
    switch (p.type) {
      case 'message': {
        if (p.role !== 'user' && p.role !== 'assistant') break;
        const text = textOf(p.content);
        if (!text.trim()) break;
        if (p.role === 'user' && CONTEXT_TEXT.test(text)) break;
        events.push({ kind: 'message', role: p.role, text, ts });
        break;
      }
      case 'reasoning': {
        const text = textOf((Array.isArray(p.summary) ? p.summary : []).map((s: any) => ({ type: 'text', text: s?.text ?? '' })));
        if (text.trim()) events.push({ kind: 'reasoning', text, ts });
        break;
      }
      case 'function_call': {
        let args: any = p.arguments;
        try {
          args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments;
        } catch {
          /* keep raw string */
        }
        const command = shellCommand(String(p.name), args);
        events.push(
          command !== undefined
            ? { kind: 'tool_call', id: String(p.call_id), name: SHELL_TOOL, input: { command, ...(args?.workdir ? { workdir: args.workdir } : {}) }, ts }
            : { kind: 'tool_call', id: String(p.call_id), name: String(p.name), input: args, ts },
        );
        break;
      }
      case 'local_shell_call': {
        events.push({ kind: 'tool_call', id: String(p.call_id ?? p.id), name: SHELL_TOOL, input: { command: joinArgv(p.action?.command) ?? '' }, ts });
        break;
      }
      case 'custom_tool_call': {
        events.push({ kind: 'tool_call', id: String(p.call_id), name: String(p.name), input: p.input, ts });
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'local_shell_call_output': {
        events.push({ kind: 'tool_result', callId: String(p.call_id), output: outputText(p.output), ts });
        break;
      }
      default:
        break;
    }
  }
}

export function parseCodex(lines: any[], fallbackId = ''): SfSession {
  const session: SfSession = { agent: 'codex', nativeId: fallbackId, events: [] };
  for (const line of lines) {
    const ts = asText(line?.timestamp);
    if (ts) {
      session.createdAt ??= ts;
      session.updatedAt = ts;
    }
    const p = line?.payload;
    switch (line?.type) {
      case 'session_meta':
        if (p?.id && (!session.nativeId || session.nativeId === fallbackId)) session.nativeId = String(p.id);
        session.cwd ??= asText(p?.cwd);
        if (asText(p?.git?.branch)) session.gitBranch = p.git.branch;
        break;
      case 'turn_context':
        if (asText(p?.model)) session.model = p.model;
        if (asText(p?.cwd)) session.cwd = p.cwd;
        break;
      case 'response_item':
        itemsToEvents([p], ts, session.events);
        break;
      case 'compacted':
        // Codex replaced its working history with a summary, but the rollout
        // still holds everything before it, so keep that (translate.ts condenses
        // long histories anyway). The replacement history repeats earlier user
        // messages and its summary is usually encrypted, so it is only used when
        // the rollout has nothing before the compaction.
        if (p?.message) {
          session.events.push({ kind: 'message', role: 'user', text: `[Summary of the earlier conversation]\n${p.message}`, ts });
        } else if (!session.events.length && Array.isArray(p?.replacement_history)) {
          itemsToEvents(p.replacement_history, ts, session.events);
        }
        break;
      default:
        break;
    }
  }
  return session;
}

export function readCodexSession(file: string): SfSession {
  const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return parseCodex(readJsonl(file), m?.[1] ?? '');
}

/** See AgentAdapter.said. */
export function codexSaid(line: any): Message | undefined {
  const p = line?.payload;
  if (line?.type !== 'response_item' || p?.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) return undefined;
  let text = textOf(p.content);
  if (p.role === 'user') {
    if (CONTEXT_TEXT.test(text)) return undefined;
    text = dropAppContext(text).trim();
  }
  return text.trim() ? { role: p.role, text, ts: line.timestamp } : undefined;
}

/**
 * Writes a session as a Codex rollout, `note` as its last message. Returns the new id, the file name and its
 * JSONL text. `modelProvider` is stamped on the session; "openai" unless the account uses another.
 */
export function writeCodex(session: SfSession, opts: { cwd?: string; note?: string; modelProvider?: string } = {}): { sessionId: string; file: string; jsonl: string } {
  const created = new Date(Date.parse(session.createdAt ?? '') || Date.now());
  const sessionId = uuidv7(created.getTime());
  const cwd = opts.cwd ?? session.cwd ?? process.cwd();
  const events = portableEvents(session);
  if (opts.note) events.push({ kind: 'message', role: 'assistant', text: opts.note });

  const stamp = risingClock(created.getTime());
  const lines: string[] = [];
  const push = (type: string, payload: unknown, ts?: string) => lines.push(JSON.stringify({ timestamp: stamp(ts), type, payload }));

  push(
    'session_meta',
    {
      id: sessionId,
      timestamp: created.toISOString(),
      cwd,
      originator: 'session_foundry',
      cli_version: '0.0.0',
      source: 'cli',
      model_provider: opts.modelProvider ?? 'openai',
      ...(session.gitBranch ? { git: { branch: session.gitBranch } } : {}),
    },
    session.createdAt,
  );
  for (const e of events) {
    if (e.kind === 'message' && e.role === 'user') {
      push('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: e.text }] }, e.ts);
      push('event_msg', { type: 'user_message', message: e.text, images: [] }, e.ts);
    } else if (e.kind === 'message' && e.role === 'assistant') {
      push('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: e.text }] }, e.ts);
      push('event_msg', { type: 'agent_message', message: e.text }, e.ts);
    } else if (e.kind === 'tool_call') {
      const input = e.input as any;
      push('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: input?.command ?? '', ...(input?.workdir ? { workdir: input.workdir } : {}) }), call_id: e.id }, e.ts);
    } else if (e.kind === 'tool_result') {
      push('response_item', { type: 'function_call_output', call_id: e.callId, output: e.output }, e.ts);
    }
  }

  return {
    sessionId,
    file: rolloutPath(created, sessionId),
    jsonl: lines.join('\n') + '\n',
  };
}

/** Where Codex keeps a session created at `d`, within its CODEX_HOME. */
export function rolloutPath(d: Date, sessionId: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const [year, month, day] = [String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())];
  return path.join('sessions', year, month, day, `rollout-${year}-${month}-${day}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${sessionId}.jsonl`);
}

/** Rollout files in one CODEX_HOME. */
export function codexFiles(codexHome: string): string[] {
  const out: string[] = [];
  for (const sub of ['sessions', 'archived_sessions']) {
    const root = path.join(codexHome, sub);
    if (!existsSync(root)) continue;
    for (const file of walk(root)) if (/rollout-.*\.jsonl$/.test(path.basename(file))) out.push(file);
  }
  return out;
}

function* walk(dir: string): Generator<string> {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walk(p);
    else yield p;
  }
}

/**
 * Titles the Codex app and `/rename` keep in <CODEX_HOME>/session_index.jsonl,
 * by session id. The file is append-only ({id, thread_name, updated_at} per
 * line) and the last entry for an id wins. It is read separately from the
 * rollouts because a rename does not touch the rollout file.
 */
export function codexTitles(codexHome: string): Map<string, string> {
  const titles = new Map<string, string>();
  const file = path.join(codexHome, 'session_index.jsonl');
  if (!existsSync(file)) return titles;
  try {
    scanJsonl(file, (l) => {
      const name = typeof l?.thread_name === 'string' ? oneLine(l.thread_name, RAW_TEXT) : '';
      if (typeof l?.id !== 'string') return;
      if (name) titles.set(l.id, name);
      else titles.delete(l.id);
    });
  } catch {
    /* unreadable index: fall back to derived titles */
  }
  return titles;
}

// Context the Codex app wraps in tags of its own, e.g. <external_codex_apps_open_page>.
const APP_CONTEXT_TAG = /<(external_[\w-]{1,200})[^<>]*>/g;

/** The text without those blocks. A tag that nothing closes is looked for once, so many of them stay quick. */
function dropAppContext(text: string): string {
  if (!text.includes('</external_')) return text;
  const unclosed = new Set<string>();
  let out = '';
  let from = 0;
  for (const m of text.matchAll(APP_CONTEXT_TAG)) {
    const close = `</${m[1]}>`;
    if (m.index < from || unclosed.has(close)) continue;
    const at = text.indexOf(close, m.index + m[0].length);
    if (at < 0) {
      unclosed.add(close);
      continue;
    }
    out += text.slice(from, m.index);
    from = at + close.length;
  }
  return out + text.slice(from);
}

/** The text of a user message worth showing as a title, or undefined for injected context. */
function titleText(e: SfEvent | undefined): string | undefined {
  if (e?.kind !== 'message' || e.role !== 'user') return undefined;
  const text = dropAppContext(e.text).trim();
  if (!text || /^<external_[\w-]+\b/.test(text)) return undefined;
  return oneLine(text, RAW_TEXT);
}

function firstTitle(lines: any[]): string | undefined {
  const events: SfEvent[] = [];
  itemsToEvents(lines.filter((l) => l?.type === 'response_item').map((l) => l.payload), undefined, events);
  for (const e of events) {
    const t = titleText(e);
    if (t) return t;
  }
  return undefined;
}

// How far into a rollout to look for the first user message when it is not in the head.
const TITLE_SCAN_BYTES = 16 * 1024 * 1024;

const HEAD_BYTES = 256 * 1024;

/**
 * The session a subagent's rollout belongs to. Codex keeps one file for each of its subagents and for each
 * helper of its own (guardian reviews of approvals, /review, memory), beside the person's sessions. Empty
 * when it doesn't say whose it is.
 */
function partOf(meta: any): string | undefined {
  const spawned = meta?.source?.subagent;
  if (!spawned && !meta?.source?.internal && !['subagent', 'guardian_review', 'memory_consolidation'].includes(meta?.thread_source)) return undefined;
  // session_id is the first session's, however deep this one is; older versions name only the parent.
  const root = asText(meta.session_id);
  return (root !== meta.id ? root : undefined) ?? asText(meta.parent_thread_id) ?? asText(spawned?.thread_spawn?.parent_thread_id) ?? '';
}

export function codexInfo(file: string, account: string): SessionInfo | undefined {
  const st = statSync(file);
  // session_meta can carry ~20 KB of instructions, so read a larger head.
  const { head, tail, size } = readHeadTail(file, HEAD_BYTES);
  const first = parseLines(head);
  const meta = first.find((l) => l?.type === 'session_meta')?.payload;
  const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  const nativeId = asText(meta?.id) || m?.[1];
  if (!nativeId) return undefined;
  let title = firstTitle(first);
  if (!title && size > HEAD_BYTES) {
    scanJsonl(file, (l) => Boolean(l?.type === 'response_item' && (title = firstTitle([l]))), TITLE_SCAN_BYTES);
  }
  const last = parseLines(tail);
  const lastEvents: SfEvent[] = [];
  itemsToEvents(last.filter((l) => l?.type === 'response_item').map((l) => l.payload), undefined, lastEvents);
  const lastMsg = [...lastEvents].reverse().find((e) => e.kind === 'message') as any;
  const updated = last.map((l) => asTime(l?.timestamp)).filter(Boolean).at(-1);
  if (!title && !lastMsg) return undefined;
  return {
    agent: 'codex',
    nativeId,
    account,
    path: file,
    cwd: asText(meta?.cwd),
    gitBranch: asText(meta?.git?.branch),
    title,
    createdAt: asTime(meta?.timestamp),
    updatedAt: updated ?? st.mtime.toISOString(),
    lastMessage: lastMsg ? oneLine(lastMsg.text, RAW_TEXT) : undefined,
    sizeBytes: size,
    partOf: partOf(meta),
  };
}

/**
 * The model provider this CODEX_HOME is configured for. Codex refuses to
 * resume a session under a different provider than the one stamped on it.
 */
export function codexModelProvider(codexHome: string): string {
  try {
    const toml = readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    for (const line of toml.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break; // only top-level keys
      const m = line.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/);
      if (m) return m[1];
    }
  } catch {
    /* no config */
  }
  return 'openai';
}

/** The email in Codex's stored ChatGPT login, if any. */
export function codexAccountEmail(codexHome: string): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(path.join(codexHome, 'auth.json'), 'utf8'));
    const token: string | undefined = auth?.tokens?.id_token;
    if (token) {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      if (payload?.email) return String(payload.email);
    }
    if (auth?.OPENAI_API_KEY) return 'api-key';
  } catch {
    /* not logged in */
  }
  return undefined;
}

export function codexResume(codexHome: string, sessionId: string, prompt?: string) {
  return { command: 'codex', args: ['resume', sessionId, ...asPrompt(prompt)], env: envFor(codexHome) };
}

export function codexNew(codexHome: string, prompt?: string) {
  return { command: 'codex', args: asPrompt(prompt), env: envFor(codexHome) };
}

export function codexLogin(codexHome: string) {
  return { command: 'codex', args: ['login'], env: envFor(codexHome) };
}

/** `codex login status`: exit 0 and one line on stderr when signed in. */
export function codexAuthStatus(codexHome: string) {
  return { command: 'codex', args: ['login', 'status'], env: envFor(codexHome) };
}

export function readCodexAuthStatus(out: string, code: number, codexHome: string) {
  // The API-key line shows part of the key: only the kind of login is kept.
  if (/not logged in/i.test(out)) return { state: 'signed-out' as const };
  if (code !== 0) return { state: 'unknown' as const, detail: `codex login status exited ${code}` };
  const method = /chatgpt/i.test(out) ? 'chatgpt' : /api key/i.test(out) ? 'api-key' : /access token/i.test(out) ? 'access-token' : undefined;
  const email = codexAccountEmail(codexHome);
  return { state: 'signed-in' as const, method, email: email === 'api-key' ? undefined : email };
}

/**
 * A sign-in another machine can finish: device-code auth prints a link and a
 * one-time code, then waits (up to 15 minutes) for it to be entered on any
 * device. Nothing needs to come back to this machine.
 */
export function codexRemoteLogin(codexHome: string) {
  return { command: 'codex', args: ['login', '--device-auth'], env: envFor(codexHome) };
}

export function codexCredentialFiles(codexHome: string) {
  return [path.join(codexHome, 'auth.json')];
}

function envFor(codexHome: string): Record<string, string | undefined> {
  return path.resolve(codexHome) === path.resolve(CODEX_DEFAULT_DIR()) ? { CODEX_HOME: undefined } : { CODEX_HOME: codexHome };
}
