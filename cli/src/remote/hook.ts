import type { AgentName } from '../model.js';
import type { LiveEvent } from './protocol.js';
import {
  ASKS,
  answersDir,
  awaitsAnswer,
  endTurn,
  forAgent,
  markWaiting,
  readOwner,
  takeAnswer,
  takeStart,
  takeTurn,
  touchOwner,
  writeOwner,
  hasMail,
  hasUrgentMail,
  knownDecision,
  readPresence,
  sweepAnswers,
  removePresence,
  report,
  takeInbox,
  terminalKey,
  terminalsDir,
  touchPresence,
  TOUCH_EVERY_MS,
  UNKNOWN_ANSWER,
  writePresence,
  type InboxMessage,
} from './terminal.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { alwaysAllows, cloudId, describeRequest, questionText } from '../util.js';
import { loadPolicy } from './policy.js';

/**
 * What sf's hooks do inside a Claude Code or Codex session open in a
 * terminal (installed by sf remote on). They pass on messages the daemon left
 * in the inbox, and tell the daemon where the session stands. They run on
 * every tool call, so they stay small: local files only, no keys, no network.
 *
 *   start   SessionStart       the session is open
 *   prompt  UserPromptSubmit   someone typed; a waiting message goes along with it
 *   pre     PreToolUse         a message sent with --now stops the step about to run, and the agent reads it instead
 *   tool    PostToolUse        a waiting message reaches the agent before its next step (with --now, as a block it must answer)
 *   stop    Stop               a waiting message keeps the turn going; else the reply goes back, and whether
 *           something left running will wake the session: then it isn't done yet
 *   end     SessionEnd         closed; messages it didn't take go to the daemon, which resumes it
 *   wait    (Claude, asyncRewake, from start and stop) waits while the session is idle,
 *           and wakes it when a message comes. cli/native/src/check.rs has the same
 *           waiting without Node, which then runs:
 *   wake    takes the messages and wakes the session (exit code 2), once
 *   perm    PermissionRequest  waits for an answer to the approval, or the question, from elsewhere. Claude Code shows it
 *           in the session meanwhile, and ends the hook when it is answered there
 *   notify  Notification       (sessions sf started) anything else it waits on, which only
 *           the session itself can answer: said, so the person knows to open it
 *
 * Sessions sf started itself as Claude Code background sessions have
 * SF_OWNED=1 in their settings: they need no `terminals` consent of their
 * own (starting them was the consent), and report every turn to their cloud
 * session, not only replies to a message. The message a background session is
 * started or resumed with is taken by the token in its prompt, whoever started
 * it first: one the person started is resumed with its own settings, without SF_OWNED.
 *
 * A hook must never break the session, so any failure is silent.
 */

export type HookEvent = 'start' | 'prompt' | 'pre' | 'tool' | 'stop' | 'end' | 'wait' | 'wake' | 'perm' | 'notify';

export interface HookResult {
  code: number;
  stdout?: string;
  stderr?: string;
}

const EVENT_NAMES: Record<string, string> = { prompt: 'UserPromptSubmit', pre: 'PreToolUse', tool: 'PostToolUse', stop: 'Stop' };
/** Waiting stops a little before the hook's own timeout (24 hours), so it ends on its own terms. */
const WAIT_MAX_MS = 23 * 3600_000;
const POLL_MS = 1000;
/** An idle session must stay idle this long before a waiting hook wakes it, so the turn's own hooks go first. */
const SETTLE_MS = 1500;
/** How long a held approval waits for sf approve / deny; then Claude Code asks in its own way. */
const PERM_MAX_MS = 23 * 3600_000;
/** The longest pause before a prompt the service could not redact is reported again. */
const AGAIN_MAX_MS = 5 * 60_000;
/** The first prompt of a session sf started: `[sf <token>] ...` (claude-bg.ts). */
const START_TOKEN = /^\[sf ([a-z0-9]{8,32})\]/;

const isOwned = () => process.env.SF_OWNED === '1';

/** The session's folder, as the upload knows it: the one it was opened in, not where the agent has moved since. */
const folder = (input: any): string | undefined => process.env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' ? input.cwd : undefined);

function delivered(key: string, msgs: InboxMessage[], cwd?: string) {
  // Hooks may consume several commands before a single Stop. They all
  // receive that completion, including any already delivered in this turn.
  const commands = [...(readPresence(key)?.commands ?? []), ...msgs.flatMap((m) => m.commands ?? [])];
  writePresence(key, { state: 'working', replyTo: msgs.at(-1)!.session, commands });
  // One report per sender's session, so each sender sees its own message arrive.
  for (const session of new Set(msgs.map((m) => m.session))) {
    report(key, { session, cwd, events: msgs.filter((m) => m.session === session).map((m): LiveEvent => ({ k: 'user', text: m.text })) });
  }
}

function context(agent: AgentName, event: HookEvent, text: string, urgent = false): string {
  // An interrupt before a step: the step doesn't run, and the agent reads why.
  if (event === 'pre') return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } });
  // Codex continues a stopped turn only on a block, and reads its reason as the next prompt.
  if (event === 'stop' && agent === 'codex') return JSON.stringify({ decision: 'block', reason: text });
  // After a step, an interrupt is a block: the agent is told to deal with it, where context is only something to read.
  if (event === 'tool' && urgent) return JSON.stringify({ decision: 'block', reason: text });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT_NAMES[event], additionalContext: text } });
}

/** Runs one hook. `input` is what the agent wrote on stdin. */
export async function runHook(agent: AgentName, event: HookEvent, input: any, opts: { parentAlive?: () => boolean; pollMs?: number; maxMs?: number } = {}): Promise<HookResult> {
  const id = typeof input?.session_id === 'string' ? input.session_id : '';
  // A session sf hosts itself gets its messages directly.
  if (!id || process.env.SF_HOSTED === '1') return { code: 0 };
  const key = terminalKey(agent, id);
  const cwd = folder(input);
  const was = readPresence(key);

  const owner = isOwned() ? readOwner(key)?.session : undefined;
  if (event === 'end') {
    const to = was?.replyTo ?? owner;
    if (to) report(key, { session: to, events: [{ k: 'ended' }] });
    removePresence(key);
    rmSync(path.join(terminalsDir(), `${key}.waiter`), { force: true });
    sweepAnswers(key);
    return { code: 0 };
  }
  // Turned off here (sf remote off): do nothing, and leave no trace that would have the daemon look.
  const p = loadPolicy();
  if (!p.enabled || !(p.terminals || isOwned())) return { code: 0 };
  if (event === 'wait') return wait(key, cwd, opts);
  if (event === 'wake') return wake(key, cwd);
  if (event === 'perm') return isOwned() || !oneRun() ? perm(key, input, opts) : { code: 0 };
  if (event === 'notify') return isOwned() ? notify(key, input) : { code: 0 };

  // The message sf started or resumed a background session with; only a token sf left a file for counts.
  const token = event === 'prompt' ? START_TOKEN.exec(String(input.prompt ?? ''))?.[1] : undefined;
  const first = token ? takeStart(token, id) : undefined;
  if (first) {
    const session = first.message.session ?? cloudId(first.machine, agent, first.account, id);
    writeOwner(key, { session }, true);
    const m: InboxMessage = { ...first.message, session, nativeId: id };
    const msgs = [m, ...takeInbox(key)];
    delivered(key, msgs, cwd);
    return { code: 0, stdout: context(agent, event, forAgent(msgs)) };
  }
  touchOwner(key); // also one the person started and sf resumed: closeIdle in service.ts counts from here

  // Before a step, only a message that interrupts is taken; the others wait until after it.
  const msgs = event === 'start' || (event === 'pre' && !hasUrgentMail(key)) ? [] : takeInbox(key);
  if (msgs.length) {
    delivered(key, msgs, cwd);
    return { code: 0, stdout: context(agent, event, forAgent(msgs), msgs.some((m) => m.now)) };
  }
  if (event === 'stop') {
    const left = leftRunning(input.background_tasks);
    const to = was?.replyTo ?? owner;
    if (to) {
      const text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
      const end: LiveEvent = left ? { k: 'background', text: left } : { k: 'done' };
      report(key, { session: to, cwd, events: text ? [{ k: 'text', text }, end] : [end] });
    }
    // With something left running, whoever waits for the reply still waits for the one that follows.
    const waits = left || input.session_crons?.length ? { waits: true as const } : {};
    writePresence(key, { state: 'idle', ...(left && was?.replyTo && { replyTo: was.replyTo, commands: was.commands }), ...waits });
    return { code: 0 };
  }
  const state = event === 'start' ? 'idle' : 'working';
  if (!was || was.state !== state) writePresence(key, { state, replyTo: was?.replyTo, commands: was?.commands });
  else touchPresence(key);
  return { code: 0 };
}

/**
 * What a turn left running that wakes the session when it ends: background
 * commands, monitors and subagents, in the words Claude gave them. Claude Code
 * lists them to its Stop hook (`background_tasks`, sf's own waiting hook not
 * among them); Codex has nothing that wakes a session. Long, since it is
 * redacted later and half a secret would not be found; who shows it cuts it.
 */
export function leftRunning(tasks: unknown): string | undefined {
  const names = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && (t.status === undefined || t.status === 'running' || t.status === 'pending'))
    .map((t) => String(t.description || t.command || 'a background task'));
  if (!names.length) return undefined;
  return names.length > 1 ? `${names[0]} and ${names.length - 1} more` : names[0];
}

/** Wakes an idle session with its messages, if any are left. */
function wake(key: string, cwd?: string): HookResult {
  const msgs = takeInbox(key);
  if (!msgs.length) return { code: 0 };
  delivered(key, msgs, cwd);
  return { code: 2, stderr: forAgent(msgs, true) };
}

/**
 * A run that ends with its turn (claude -p, the Agent SDK). Nobody attends a
 * background session (claude --bg) either, but it stays open, and Claude Code
 * says it was opened with the CLI (seen in 2.1.358; claude -p says sdk-cli).
 */
const oneRun = () => process.env.CLAUDE_CODE_SESSION_ATTENDED === '0' && process.env.CLAUDE_CODE_ENTRYPOINT !== 'cli';

/**
 * Claude Code only: runs in the background (asyncRewake) and wakes the
 * session by exiting with 2, its message on stderr. One per session: a newer
 * one takes over, and the older one leaves.
 */
async function wait(key: string, cwd: string | undefined, opts: { parentAlive?: () => boolean; pollMs?: number; maxMs?: number }): Promise<HookResult> {
  const mine = path.join(terminalsDir(), `${key}.waiter`);
  const me = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(mine, me, { mode: 0o600 });
  } catch {
    return { code: 0 };
  }
  const parent = process.ppid;
  // Claude -p waits for a waiting hook to end, and is over then: there is nothing to wait for.
  if (!opts.parentAlive && !isOwned() && oneRun()) return { code: 0 };
  const parentAlive = opts.parentAlive ?? agentAlive(parent);
  const poll = opts.pollMs ?? POLL_MS;
  const until = Date.now() + (opts.maxMs ?? WAIT_MAX_MS);
  let touched = Date.now();
  let idleSince = 0;
  while (Date.now() < until) {
    const p = readPresence(key);
    if (!p || !parentAlive() || !existsSync(mine) || readFileSync(mine, 'utf8') !== me) return { code: 0 };
    idleSince = p.state === 'idle' ? idleSince || Date.now() : 0;
    if (idleSince && Date.now() - idleSince >= Math.min(SETTLE_MS, poll * 2) && hasMail(key)) {
      const r = wake(key, cwd);
      if (r.code) return r;
    }
    if (Date.now() - touched >= TOUCH_EVERY_MS) {
      touchPresence(key);
      touched = Date.now();
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  return { code: 0 };
}

/** Whether the agent that ran this hook is still there; the system takes over a hook whose agent is gone. */
function agentAlive(parent = process.ppid): () => boolean {
  const agentPid = Number(process.env.CLAUDE_PID) || parent;
  return () => {
    if (process.ppid !== parent) return false;
    try {
      process.kill(agentPid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
}

/**
 * PermissionRequest: says what waits, and waits
 * until sf approve / deny or the web app answers the approval, or the
 * person the question (service.ts writes the answer file). In a session the person opened, only what they press
 * in the web app answers. Without an answer in time, or once the session is gone, it says
 * nothing, and Claude Code asks the way it always does, for whoever attaches.
 */
async function perm(key: string, input: any, opts: { parentAlive?: () => boolean; pollMs?: number; maxMs?: number }): Promise<HookResult> {
  const to = isOwned() ? readPresence(key)?.replyTo ?? readOwner(key)?.session : undefined;
  if (isOwned() && !to) return { code: 0 };
  // One in a session the person opened goes nowhere: the web app asks this machine for it (asks in service.ts).
  const say = (events: LiveEvent[], cwd?: string) => to && report(key, { session: to, cwd, events });
  const tool = String(input.tool_name ?? 'a tool');
  const question = tool === 'AskUserQuestion';
  const request = `${question ? ASKS : 'perm-'}${randomUUID().slice(0, 12)}`;
  const always = alwaysAllows(input.permission_suggestions);
  const ev = { k: 'waiting' as const, request, ...(question ? { what: 'question' as const, text: questionText(input.tool_input) } : { what: 'approval' as const, text: describeRequest(tool, input.tool_input, input.permission_suggestions) }) };
  const cwd = folder(input);
  markWaiting(key, request, { ev, cwd });
  const poll = opts.pollMs ?? POLL_MS;
  let pause = poll;
  // When to say what waits: now, once no other approval of this session is shown.
  let askAt = 0;
  let shown = false;
  const alive = opts.parentAlive ?? agentAlive();
  const until = Date.now() + (opts.maxMs ?? PERM_MAX_MS);
  try {
    while (Date.now() < until && alive()) {
      const a = takeAnswer(key, request);
      if (a?.decision === 'again') {
        pause = Math.min(pause * 2, AGAIN_MAX_MS);
        askAt = Date.now() + pause;
      } else if (a && !knownDecision(a.decision)) {
        // Not an allow, and nobody denied it either: Claude Code asks in the session, as when no answer came.
        say([{ k: 'answered', request, text: `left to the session: ${UNKNOWN_ANSWER}` }]);
        return { code: 0 };
      } else if (a) {
        // One message answers all it asked at once. Claude Code reads `answers` from a hook, and passes over `response`.
        const answers = question ? Object.fromEntries((input.tool_input?.questions ?? []).map((q: any) => [q.question, a.message ?? ''])) : {};
        const decision =
          a.decision === 'deny'
            ? { behavior: 'deny', message: a.message || 'The user declined this from another machine.' }
            : question
              ? { behavior: 'allow', updatedInput: { ...input.tool_input, answers } }
              : a.decision === 'always' && always.length
                ? { behavior: 'allow', updatedPermissions: always }
                : { behavior: 'allow' };
        const text = a.decision === 'deny' ? 'denied' : question ? `answered: ${a.message ?? ''}` : a.decision === 'always' && always.length ? 'allowed for this session' : 'allowed';
        say([{ k: 'answered', request, text }]);
        return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }) };
      }
      if (Date.now() >= askAt && (shown ||= takeTurn(key, request))) {
        askAt = Infinity;
        say([ev], cwd);
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    if (shown) say([{ k: 'answered', request, text: 'left to the session (no answer in time)' }]);
    return { code: 0 };
  } finally {
    if (shown) endTurn(key);
    markWaiting(key, request);
  }
}

/** What Notification types mean the session waits for someone; idle_prompt is a finished turn, which stop reports. */
const NEEDS_YOU = new Set(['permission_prompt', 'elicitation_dialog', 'agent_needs_input']);

/**
 * Notification in a session sf started. An approval perm holds is already
 * said; anything else it waits on (an MCP server asking) can be
 * answered only in the session, so the person is told to open it there.
 */
function notify(key: string, input: any): HookResult {
  const to = readPresence(key)?.replyTo ?? readOwner(key)?.session;
  if (!to || !NEEDS_YOU.has(String(input.notification_type ?? ''))) return { code: 0 };
  if (heldApproval(key)) return { code: 0 };
  const text = `${String(input.message ?? 'Claude needs you')}; answer it in the session itself (claude attach there, or sf attach)`;
  report(key, { session: to, cwd: folder(input), events: [{ k: 'waiting', request: `note-${randomUUID().slice(0, 12)}`, what: 'question', text }] });
  return { code: 0 };
}

function heldApproval(key: string): boolean {
  try {
    return readdirSync(answersDir()).some((n) => n.startsWith(`${key}.`) && n.endsWith('.wait') && awaitsAnswer(key, n.slice(key.length + 1, -5)));
  } catch {
    return false;
  }
}
