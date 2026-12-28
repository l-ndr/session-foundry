import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ADAPTERS } from '../agents/index.js';
import type { AgentName } from '../model.js';
import { alwaysAllows, describeRequest, describeTool, envWith, homeDir, questionText, requestText } from '../util.js';
import { connectServer, PLAN_TOOL, spawnLink, type Link } from './codex-server.js';
import { leftRunning } from './hook.js';
import type { LiveEvent } from './protocol.js';
import { knownDecision, UNKNOWN_ANSWER } from './terminal.js';

/**
 * Runs a session on this machine through the agent's own machine interface,
 * so another machine can type into it and answer its approvals:
 *
 * - Claude Code: `claude -p --input-format stream-json --output-format
 *   stream-json --permission-prompt-tool stdio --resume <id>`. Messages go in
 *   as JSON lines; approval and question requests come out as `can_use_tool`
 *   control requests and are answered on stdin.
 * - Codex: `codex app-server` (JSON-RPC over stdio), `thread/resume`, then
 *   `turn/start` per message; approvals arrive as server requests.
 *
 * Both write their normal transcript, so the session stays resumable in a
 * terminal afterwards and keeps syncing like any other.
 */

export type HostState = 'running' | 'waiting' | 'idle' | 'error' | 'ended';
export type Decision = 'allow' | 'always' | 'deny';

export interface HostOptions {
  agent: AgentName;
  /** The account's config folder. */
  dir: string;
  nativeId: string;
  /** Start a new session instead of resuming one. Claude takes `nativeId`; Codex picks its own (see opened). */
  fresh?: boolean;
  cwd?: string;
  /**
   * A new session's title, when the sender gave one (--name for Claude, thread/name/set for Codex).
   * Without it the agent titles the session by its first message, as it does any other.
   */
  name?: string;
  onEvent: (ev: LiveEvent) => void;
  onState: (s: HostState) => void;
  /** A turn that continued in the agent server while sf restarted. */
  resumedCommands?: string[];
  /** Override for tests. */
  binary?: string;
  /** Codex: use Codex's own server (codex-server.ts). Default: yes, unless a test's binary is given. */
  server?: boolean;
}

export interface Pending {
  request: string;
  what: 'approval' | 'question';
  text: string;
}

export abstract class Host {
  state: HostState = 'idle';
  lastActive = Date.now();
  /** What the last turn left running, which wakes the session when it ends (Claude): idle, but not done. */
  background: string | undefined;
  /** The request shown to the user, the one sf approve / sf deny answer. */
  pending: Pending | undefined;
  /** When it was raised: a message written before that can't be the answer to it. */
  asked = 0;
  /**
   * Requests that came while another was shown: parallel tool calls each ask
   * on their own. Shown one at a time, oldest first, so an answer always goes
   * to the request the user saw, and none is left unanswered.
   */
  private queued: Pending[] = [];
  protected link: Link | undefined;

  // Serialize remote turns. The streams don't identify which queued prompt
  // an answer belongs to, so only hand over the next one when the agent is idle.
  private turns: { text: string; shown: string; commands: string[] }[] = [];
  private commands: string[] = [];

  get activeCommands() { return this.commands; }

  constructor(protected o: HostOptions) {
    this.commands = o.resumedCommands ?? [];
    if (o.resumedCommands) this.state = 'running';
    const emit = o.onEvent;
    this.o = { ...o, onEvent: (ev) => emit(this.commands.length && !ev.commands ? { ...ev, commands: this.commands } : ev) };
  }

  /**
   * `answers`: the message may settle a question that waits (the service decides whose message does).
   * Any other waits for the turn after it, like a message that comes during an approval.
   */
  send(text: string, shown = text, commands: string[] = [], answers = false) {
    this.touch();
    const question = this.pending?.what === 'question';
    if ((question && !answers) || (commands.length && (this.state === 'running' || this.pending?.what === 'approval'))) {
      this.turns.push({ text, shown, commands });
      return;
    }
    this.commands = this.state === 'waiting' || this.background ? [...this.commands, ...commands] : commands;
    // A typed reply answers a question. An approval still needs an explicit decision.
    if (this.pending && question) return this.answer(this.pending.request, 'allow', text);
    this.submit(text);
    this.o.onEvent({ k: 'user', text: shown });
    if (this.pending) this.o.onEvent({ k: 'waiting', ...this.pending });
    this.setState(this.pending ? 'waiting' : 'running');
  }

  /** The agent's environment: this account's config folder, and a note to sf's own hooks. */
  protected agentEnv(hosted = true): NodeJS.ProcessEnv {
    // sf's own hooks are for terminals; here sf talks to the agent directly.
    const env = envWith({ SF_HOSTED: hosted ? '1' : undefined, ...ADAPTERS[this.o.agent].resume(this.o.dir, this.o.nativeId).env });
    // Claude's own to-do list, off by default on newer models: sf inbox shows how far a session is from it.
    if (this.o.agent === 'claude') env.CLAUDE_CODE_ENABLE_TODO_TOOLS ??= '1';
    return env;
  }

  protected workDir() {
    return this.o.cwd && existsSync(this.o.cwd) ? this.o.cwd : homeDir();
  }

  protected spawnError(command: string) {
    return (err: NodeJS.ErrnoException) => {
      this.o.onEvent({ k: 'error', text: err.code === 'ENOENT' ? `${command} is not installed on this machine` : err.message });
      this.setState('error');
    };
  }

  /** Runs the agent as sf's own child process. */
  protected launch(command: string, args: string[]) {
    this.attach(spawnLink(this.o.binary ?? command, args, { env: this.agentEnv(), cwd: this.workDir(), onError: this.spawnError(command) }));
  }

  /** Talks to the agent over `link`, a child process's stdio or a connection to the agent's own server. */
  protected attach(link: Link) {
    this.link = link;
    link.onEnd((code, stderr) => {
      if (this.state === 'ended') return;
      const why = code ? `${this.o.agent} exited with code ${code}${stderr ? `: ${stderr}` : ''}` : undefined;
      if (why) this.o.onEvent({ k: 'error', text: why });
      this.o.onEvent({ k: 'ended' });
      this.setState('ended');
    });
    link.onLine((line) => {
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      this.lastActive = Date.now();
      try {
        this.onLine(j);
      } catch (err) {
        this.o.onEvent({ k: 'error', text: `sf could not read ${this.o.agent}'s output: ${(err as Error).message}` });
      }
    });
  }

  /** True when the session's work goes on without sf (Codex's own server). */
  get detached() {
    return this.link?.detached ?? false;
  }

  protected write(obj: unknown) {
    if (!this.link) throw new Error(`${this.o.agent} is not running`);
    this.link.write(JSON.stringify(obj));
  }

  protected setState(s: HostState) {
    if (this.state === s) return;
    this.state = s;
    this.o.onState(s);
    if (s === 'idle' && !this.next && this.turns.length) {
      const next = this.turns.shift()!;
      this.send(next.text, next.shown, next.commands);
    }
    if (s === 'ended' || s === 'error') this.failUnsent();
  }

  private failUnsent() {
    const unsent = this.turns.splice(0).map((t) => t.commands);
    if (this.next) {
      clearTimeout(this.next.timer);
      unsent.push(this.next.commands);
      this.next = undefined;
    }
    for (const commands of unsent) {
      this.o.onEvent({ k: 'error', commands, text: 'The session closed before it read this message. Send it again.' });
    }
  }

  protected wait(p: Pending) {
    if (this.pending) {
      this.queued.push(p);
      return;
    }
    this.pending = p;
    this.asked = Date.now();
    this.o.onEvent({ k: 'waiting', ...p });
    this.setState('waiting');
  }

  /**
   * A request is no longer outstanding (answered, cancelled, or resolved by
   * the agent): shows the next one waiting, or goes back to running.
   */
  protected settle(request: string) {
    this.queued = this.queued.filter((q) => q.request !== request);
    if (this.pending?.request !== request) return;
    this.pending = undefined;
    const next = this.queued.shift();
    if (next) this.wait(next);
    else if (this.alive) this.setState('running');
  }

  /** Every request outstanding, the shown one first. */
  protected outstanding(): Pending[] {
    return this.pending ? [this.pending, ...this.queued] : [...this.queued];
  }

  /** The turn ended: nothing it asked can still be answered. */
  protected clearWaits() {
    this.pending = undefined;
    this.queued = [];
  }

  get alive() {
    return this.state !== 'ended' && this.state !== 'error';
  }

  abstract start(): void;
  /** The session's id, once the agent has it open. */
  async opened(): Promise<string> {
    return this.o.nativeId;
  }
  protected abstract onLine(j: any): void;
  protected abstract submit(text: string): void;
  abstract answer(request: string, decision: Decision, message?: string): void;
  /** Stops the current turn, as Esc would. False if the agent didn't take it. */
  abstract stop(): boolean | Promise<boolean>;
  /**
   * Stops the current turn, as Esc would, then sends `text` as the next
   * message. `shown` is what the live view shows of it (without sf's note).
   */
  abstract interrupt(text: string, shown?: string, commands?: string[]): void;

  /** Lets the agent exit cleanly; the transcript stays as it is. */
  close() {
    if (this.state === 'ended') return;
    this.state = 'ended';
    this.failUnsent();
    this.link?.close();
  }

  protected touch() {
    this.lastActive = Date.now();
  }

  /** A message to send once the interrupted turn has ended. */
  protected next: { text: string; shown?: string; commands: string[]; timer: NodeJS.Timeout } | undefined;

  /**
   * Holds `text` until the interrupted turn ends (or the grace time is up).
   * False when one already waits: this one goes along with it, and the turn
   * is being stopped already.
   */
  protected holdNext(text: string, shown: string, commands: string[]): boolean {
    this.touch();
    if (this.next) {
      this.next.commands = [...this.next.commands, ...commands];
      this.next.text += `\n\n${text}`;
      this.next.shown = `${this.next.shown}\n\n${shown}`;
      return false;
    }
    // An interrupt asks the agent to carry on with the original task too.
    // Its refusal of pending tools and the following reply belong to both sends.
    this.commands = [...this.commands, ...commands];
    this.next = { text, shown, commands: this.commands, timer: setTimeout(() => this.sendNext(), INTERRUPT_GRACE_MS) };
    this.next.timer.unref?.();
    return true;
  }

  protected sendNext() {
    const m = this.next;
    if (!m) return;
    clearTimeout(m.timer);
    if (this.alive) {
      this.setState('idle');
      this.next = undefined;
      this.send(m.text, m.shown, m.commands);
    }
  }
}

/** How long an interrupted turn may take to end before the waiting message goes anyway. */
const INTERRUPT_GRACE_MS = 15_000;

export class ClaudeHost extends Host {
  private requests = new Map<string, { input: any; always: any[]; tool: string }>();
  private n = 0;
  private stopping = false;

  start() {
    this.launch('claude', [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-prompt-tool', 'stdio',
      this.o.fresh ? '--session-id' : '--resume', this.o.nativeId,
      ...(this.o.fresh && this.o.name ? ['--name', this.o.name] : []),
    ]);
    this.write({ type: 'control_request', request_id: `sf-init-${++this.n}`, request: { subtype: 'initialize' } });
  }

  protected onLine(j: any) {
    // A turn nobody sent a message for: something left running ended and woke the session.
    if (j.type === 'assistant' && this.state === 'idle') this.setState('running');
    if (j.type === 'system' && j.subtype === 'background_tasks_changed') this.background = leftRunning(j.tasks);
    if (j.type === 'assistant' && Array.isArray(j.message?.content) && !j.parent_tool_use_id) {
      for (const b of j.message.content) {
        if (b.type === 'text' && b.text?.trim()) this.o.onEvent({ k: 'text', text: b.text });
        if (b.type === 'tool_use' && b.name !== 'AskUserQuestion') this.o.onEvent({ k: 'tool', text: describeTool(b.name, b.input) });
      }
    } else if (j.type === 'control_request' && j.request?.subtype === 'can_use_tool') {
      const r = j.request;
      this.requests.set(j.request_id, { input: r.input, always: alwaysAllows(r.permission_suggestions), tool: r.tool_name });
      if (r.tool_name === 'AskUserQuestion') this.wait({ request: j.request_id, what: 'question', text: questionText(r.input) });
      else this.wait({ request: j.request_id, what: 'approval', text: describeRequest(r.tool_name, r.input, r.permission_suggestions) });
    } else if (j.type === 'control_request' && j.request_id) {
      // Something sf can't answer (it registers no hooks or SDK tools): refused, so Claude never waits on it.
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: j.request_id, error: `Session Foundry does not support ${j.request?.subtype ?? 'this request'}` } });
    } else if (j.type === 'control_cancel_request' && j.request_id) {
      this.requests.delete(j.request_id);
      if (this.pending?.request === j.request_id) this.o.onEvent({ k: 'answered', request: j.request_id, text: 'cancelled by Claude' });
      this.settle(j.request_id);
    } else if (j.type === 'result') {
      this.clearWaits();
      this.requests.clear();
      // The turn a message interrupted: no "done" for it, since the sender waits for the reply to the message.
      if (this.next) {
        this.stopping = false;
        this.setState('idle');
        return this.sendNext();
      }
      // Claude reports an interrupted turn as an error; after a stop it isn't one.
      if (this.stopping) this.o.onEvent({ k: 'done', text: 'stopped' });
      else this.o.onEvent(j.is_error ? { k: 'error', text: String(j.result ?? j.subtype ?? 'error') } : this.background ? { k: 'background', text: this.background } : { k: 'done' });
      this.stopping = false;
      this.setState('idle');
    }
  }

  protected submit(text: string) {
    this.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
  }

  interrupt(text: string, shown = text, commands: string[] = []) {
    if (this.state === 'idle' && !this.next) return this.send(text, shown, commands);
    if (!this.holdNext(text, shown, commands)) return;
    const waits = this.outstanding().filter((p) => this.requests.has(p.request));
    if (waits.length) {
      // Waiting on approvals or a question: refusing them with interrupt is what Esc does there.
      // Every one is refused, parallel calls included, so none is left waiting.
      for (const p of waits) {
        this.write({ type: 'control_response', response: { subtype: 'success', request_id: p.request, response: { behavior: 'deny', message: 'The user interrupted this to send a message.', interrupt: true } } });
        this.requests.delete(p.request);
      }
      if (this.pending) this.o.onEvent({ k: 'answered', request: this.pending.request, text: 'interrupted' });
      this.clearWaits();
    } else {
      this.write({ type: 'control_request', request_id: `sf-stop-${++this.n}`, request: { subtype: 'interrupt' } });
    }
  }

  answer(request: string, decision: Decision, message?: string) {
    const r = this.requests.get(request);
    if (!r) throw new Error('That request is no longer waiting');
    if (!knownDecision(decision)) throw new Error(UNKNOWN_ANSWER);
    this.touch();
    let response: any;
    if (decision === 'deny') response = { behavior: 'deny', message: message || 'The user declined this from another machine.' };
    else if (r.tool === 'AskUserQuestion') response = { behavior: 'allow', updatedInput: { ...r.input, answers: {}, response: message ?? '' } };
    else {
      response = { behavior: 'allow', updatedInput: r.input };
      // For this session only, never in a settings file.
      if (decision === 'always' && r.always.length) response.updatedPermissions = r.always;
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: request, response } });
    this.requests.delete(request);
    this.o.onEvent({ k: 'answered', request, text: decision === 'deny' ? 'denied' : r.tool === 'AskUserQuestion' ? `answered: ${message ?? ''}` : decision === 'always' && r.always.length ? 'allowed for this session' : 'allowed' });
    this.settle(request);
  }

  stop() {
    this.stopping = this.state !== 'idle';
    this.write({ type: 'control_request', request_id: `sf-stop-${++this.n}`, request: { subtype: 'interrupt' } });
    return true;
  }
}

/** A file of a Codex patch (FileUpdateChange in its app-server protocol): `diff` is a new file's text, else the change. */
interface FileChange {
  path: string;
  kind?: { type?: string; move_path?: string | null };
  diff?: string;
}

/** A Codex patch as its approval request shows it: each file it adds, deletes or changes, with the change. */
function patchText(p: { reason?: string | null; grantRoot?: string | null }, changes: FileChange[]): string {
  const files = changes.map((c) => [`${c.kind?.type ?? 'change'} ${c.path}${c.kind?.move_path ? ` -> ${c.kind.move_path}` : ''}`, c.diff ?? ''] as const);
  return requestText(`edit files${p.reason ? ` (${p.reason})` : ''}`, [...(p.grantRoot ? [['asks to write under', p.grantRoot] as const] : []), ...files]);
}

export class CodexHost extends Host {
  private id = 0;
  private calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private requests = new Map<string, { rpcId: number | string; method: string; params: any }>();
  /** The files of each patch proposed in this turn, by its item: a request to approve one names only the item. */
  private patches = new Map<string, FileChange[]>();
  private turnId: string | undefined;
  private ready: Promise<void> | undefined;

  start() {
    this.ready = (async () => {
      await this.connect();
      await this.call('initialize', { clientInfo: { name: 'session-foundry', title: 'Session Foundry', version: '0' }, capabilities: null });
      this.write({ jsonrpc: '2.0', method: 'initialized', params: {} });
      if (this.o.fresh) {
        const r = await this.call('thread/start', { cwd: this.o.cwd });
        this.o.nativeId = r.thread.id;
        // Not waited for: a Codex without thread/name/set still starts, only unnamed.
        if (this.o.name) void this.call('thread/name/set', { threadId: r.thread.id, name: this.o.name }).catch(() => undefined);
      } else {
        const { thread } = await this.call('thread/resume', { threadId: this.o.nativeId, excludeTurns: true });
        // The server may have finished the detached turn while we were away.
        const status = thread?.status?.type;
        if (this.o.resumedCommands && status && status !== 'active' && this.state === 'running') {
          this.o.onEvent(status === 'systemError'
            ? { k: 'error', text: 'The Codex turn failed during the restart. Check sf status before retrying.' }
            : { k: 'ended', text: 'The turn ended during the restart. Run sf show to read the session.' });
          this.setState('idle');
        }
      }
    })();
    this.ready.catch((err) => {
      this.o.onEvent({ k: 'error', text: `codex could not open this session: ${err.message}` });
      this.setState('error');
      this.close();
    });
  }

  /**
   * Codex's own server where this Codex has one (codex-server.ts), so the
   * session goes on if sf ends and opens with `codex resume` there; else
   * `codex app-server` as sf's child. Not for tests' fake agents
   * (o.binary set without o.server).
   */
  private async connect() {
    const binary = this.o.binary ?? 'codex';
    // The server is shared with the person's own Codex sessions, so it gets no SF_HOSTED: their hooks must still run.
    const useServer = this.o.server ?? !this.o.binary;
    const server = useServer ? await connectServer(binary, this.agentEnv(false), this.workDir(), this.spawnError('codex')) : undefined;
    if (server) this.attach(server);
    else this.launch('codex', [...PLAN_TOOL, 'app-server']);
    // Calls still out when the connection ends would never be answered: opening the session, a message.
    this.link!.onEnd(() => {
      for (const c of this.calls.values()) c.reject(new Error('codex exited'));
      this.calls.clear();
    });
  }

  async opened() {
    await this.ready;
    return this.o.nativeId;
  }

  private call(method: string, params: unknown): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  protected onLine(j: any) {
    if (j.id !== undefined && j.method === undefined) {
      const c = this.calls.get(j.id);
      this.calls.delete(j.id);
      if (j.error) c?.reject(new Error(j.error.message ?? 'error'));
      else c?.resolve(j.result);
      return;
    }
    if (j.id !== undefined && j.method) return this.onRequest(j);
    const p = j.params ?? {};
    if (p.threadId && p.threadId !== this.o.nativeId) return;
    switch (j.method) {
      case 'turn/started':
        this.turnId = p.turn?.id;
        this.setState('running');
        // A message that interrupts a turn which hadn't started yet.
        if (this.next) void this.stop();
        break;
      case 'item/started':
        if (p.item?.type === 'commandExecution') this.o.onEvent({ k: 'tool', text: `shell: ${String(p.item.command ?? '')}` });
        if (p.item?.type === 'fileChange') {
          this.patches.set(p.item.id, p.item.changes ?? []);
          this.o.onEvent({ k: 'tool', text: 'edit files' });
        }
        break;
      case 'item/fileChange/patchUpdated':
        this.patches.set(p.itemId, p.changes ?? []);
        break;
      case 'item/completed':
        if (p.item?.type === 'agentMessage' && p.item.text?.trim()) this.o.onEvent({ k: 'text', text: p.item.text });
        break;
      case 'serverRequest/resolved':
        // Codex settled it itself (the turn moved on): it no longer waits on it, so neither does the user.
        for (const [k, r] of this.requests) {
          if (r.rpcId !== p.requestId) continue;
          this.requests.delete(k);
          if (this.pending?.request === k) this.o.onEvent({ k: 'answered', request: k, text: 'resolved by Codex' });
          this.settle(k);
        }
        break;
      case 'error':
        if (!p.willRetry) this.o.onEvent({ k: 'error', text: String(p.error?.message ?? 'codex error') });
        break;
      case 'turn/completed': {
        this.turnId = undefined;
        this.clearWaits();
        this.requests.clear();
        this.patches.clear();
        // The turn a message interrupted: its message goes next, and the sender waits for that reply instead.
        if (this.next) {
          this.setState('idle');
          this.sendNext();
          break;
        }
        const st = p.turn?.status;
        const err = p.turn?.error?.message;
        this.o.onEvent(st === 'failed' ? { k: 'error', text: String(err ?? 'turn failed') } : { k: 'done' });
        this.setState('idle');
        break;
      }
    }
  }

  private onRequest(j: any) {
    const p = j.params ?? {};
    // Codex reuses RPC ids after a restart. A delayed answer must never
    // settle a later request that happened to get the same number.
    const key = randomUUID();
    switch (j.method) {
      case 'item/commandExecution/requestApproval': {
        this.requests.set(key, { rpcId: j.id, method: j.method, params: p });
        const net = p.networkApprovalContext;
        const text = requestText(`shell: ${String(p.command ?? '')}${p.reason ? ` (${p.reason})` : ''}`, net ? [['network access', `${net.protocol} ${net.host}`]] : []);
        return this.wait({ request: key, what: 'approval', text });
      }
      case 'item/fileChange/requestApproval':
        this.requests.set(key, { rpcId: j.id, method: j.method, params: p });
        return this.wait({ request: key, what: 'approval', text: patchText(p, this.patches.get(p.itemId) ?? []) });
      case 'item/tool/requestUserInput': {
        this.requests.set(key, { rpcId: j.id, method: j.method, params: p });
        const text = (p.questions ?? []).map((q: any) => q.question).join('\n') || 'Codex has a question';
        return this.wait({ request: key, what: 'question', text });
      }
      default:
        // Anything sf can't show remotely is declined, so the agent never hangs on it.
        this.write({ jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'Not supported by Session Foundry' } });
    }
  }

  protected submit(text: string) {
    void (this.ready ?? Promise.resolve())
      .then(() => this.call('turn/start', { threadId: this.o.nativeId, input: [{ type: 'text', text, text_elements: [] }] }))
      .catch((err) => {
        this.o.onEvent({ k: 'error', text: `codex refused the message: ${err.message}` });
        // A turn still under way (or waiting on an approval) goes on; only with none is the session idle.
        if (!this.turnId) this.setState('idle');
      });
  }

  answer(request: string, decision: Decision, message?: string) {
    const r = this.requests.get(request);
    if (!r) throw new Error('That request is no longer waiting');
    if (!knownDecision(decision)) throw new Error(UNKNOWN_ANSWER);
    this.touch();
    let result: any;
    if (r.method === 'item/tool/requestUserInput') {
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of r.params.questions ?? []) answers[q.id] = { answers: decision === 'deny' ? [] : [message ?? ''] };
      result = { answers };
    } else {
      result = { decision: decision === 'deny' ? 'decline' : decision === 'always' ? 'acceptForSession' : 'accept' };
    }
    this.write({ jsonrpc: '2.0', id: r.rpcId, result });
    this.requests.delete(request);
    this.o.onEvent({ k: 'answered', request, text: decision === 'deny' ? 'denied' : decision === 'always' ? 'allowed for this session' : r.method === 'item/tool/requestUserInput' ? `answered: ${message ?? ''}` : 'allowed' });
    this.settle(request);
  }

  async stop() {
    try {
      await this.ready;
      // Followed again after a restart, its turn began before this connection, so Codex is asked which it is.
      const turnId = this.turnId ?? (this.state === 'idle' ? undefined : await this.runningTurn());
      if (!turnId) return this.state === 'idle';
      await this.call('turn/interrupt', { threadId: this.o.nativeId, turnId });
      return true;
    } catch {
      return !this.alive || (this.state as HostState) === 'idle'; // it ended meanwhile
    }
  }

  private async runningTurn(): Promise<string | undefined> {
    const { data } = await this.call('thread/turns/list', { threadId: this.o.nativeId, limit: 1 });
    return data?.find((t: any) => t.status === 'inProgress')?.id;
  }

  interrupt(text: string, shown = text, commands: string[] = []) {
    if (!this.turnId && this.state !== 'running' && this.state !== 'waiting' && !this.next) return this.send(text, shown, commands);
    if (!this.holdNext(text, shown, commands)) return;
    // Waiting on approvals or a question: all declined, parallel calls included, then the turn is stopped.
    // Newest first, so declining one never shows the next.
    for (const p of this.outstanding().reverse()) if (this.requests.has(p.request)) this.answer(p.request, 'deny');
    if (this.turnId) void this.stop();
  }
}

export function startHost(o: HostOptions): Host {
  const h = o.agent === 'claude' ? new ClaudeHost(o) : new CodexHost(o);
  h.start();
  return h;
}
