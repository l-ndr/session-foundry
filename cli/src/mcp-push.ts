/**
 * What sf mcp tells a chat without being asked, through two extensions of MCP
 * 2026-07-28:
 *
 * - Tasks: a command to another machine (send, new, approve...) answers at
 *   once with a task, and the task ends with that command's reply. The agent
 *   goes on meanwhile. One sf replies --wait serves all of them, and runs only
 *   while a task is open.
 * - Events: session.needs_you, each time a session on any machine comes to
 *   need the user. Listens only while someone is subscribed.
 *
 * Both are kept in memory: a server that starts again has no tasks or
 * subscriptions, and what they would have said is in sf replies and sf inbox.
 */
import { randomUUID } from 'node:crypto';
import { toolResult } from '../../setup/supabase/functions/sf-api/tools.js';

/** A JSON-RPC error the caller gets as it is. */
class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

interface Task {
  taskId: string;
  status: 'working' | 'completed' | 'cancelled';
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  result?: object;
}

/** A reply may take as long as the session's turn; the client may stop asking after this. */
const TASK_TTL_MS = 24 * 3600_000;
const TASK_POLL_MS = 10_000;
/** One look waits this many minutes for a reply; a new command starts the next look sooner than that. */
const LOOK_MINUTES = 1;
const LOOK_AGAIN_MS = 10_000;
/** The reply ends the task: finished, or it needs the user. */
const ENDED = new Set(['done', 'waiting', 'error', 'rejected']);

export class Tasks {
  /** By the command's id (sf_commands), which sf replies names. */
  private tasks = new Map<string, Task>();
  private looking = false;
  private closed = false;

  constructor(private run: (argv: string[]) => Promise<unknown>) {}

  private expire() {
    const cutoff = Date.now() - TASK_TTL_MS;
    for (const [id, t] of this.tasks) if (Date.parse(t.createdAt) <= cutoff) this.tasks.delete(id);
  }

  start(command: string, expect?: string): object {
    this.expire();
    const now = new Date().toISOString();
    const t: Task = { taskId: command, status: 'working', statusMessage: expect, createdAt: now, lastUpdatedAt: now, ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_MS };
    this.tasks.set(command, t);
    if (!this.looking) void this.look();
    return { resultType: 'task', ...t };
  }

  handle(method: string, params: { taskId?: string }): object {
    this.expire();
    const t = this.tasks.get(String(params.taskId));
    if (!t) throw new RpcError(-32602, `No task ${params.taskId} here; the replies tool has what came of every command.`);
    if (method === 'tasks/get') return t;
    if (method === 'tasks/update') return {}; // it never asks for anything
    if (method !== 'tasks/cancel') throw new RpcError(-32601, `Unknown method: ${method}`);
    // The command is with the other machine: only waiting for its reply ends.
    if (t.status === 'working') this.end(t, 'cancelled', 'No longer waiting for the reply. The session goes on; stop interrupts it.');
    return {};
  }

  close() {
    this.closed = true;
    this.tasks.clear();
  }

  private end(t: Task, status: Task['status'], message: string, result?: object) {
    Object.assign(t, { status, statusMessage: message, lastUpdatedAt: new Date().toISOString(), result });
  }

  private open() {
    this.expire();
    return [...this.tasks.values()].filter((t) => t.status === 'working');
  }

  private async look() {
    this.looking = true;
    try {
      while (!this.closed && this.open().length) {
        const asked = this.open();
        const from = Date.now();
        const list = await this.run(['replies', '--json', `--wait=${LOOK_MINUTES}`]).catch(() => undefined);
        if (Array.isArray(list)) {
          for (const t of asked) {
            const r = list.find((x) => x.message === t.taskId);
            if (r && !ENDED.has(r.state)) t.statusMessage = [r.state, r.note ?? r.text].filter(Boolean).join(': ');
            else if (t.status === 'working') {
              const { new: _, ...said } = r ?? { message: t.taskId, state: 'done', text: 'Taken back, or answered from this chat; the reply to that has what followed.' };
              this.end(t, 'completed', said.state, toolResult(said, said.state === 'error' || said.state === 'rejected'));
            }
          }
        }
        // It came back early for something else, or failed: not again at once.
        if (this.open().length && Date.now() - from < LOOK_AGAIN_MS) await new Promise((ok) => setTimeout(ok, LOOK_AGAIN_MS).unref());
      }
    } finally {
      this.looking = false;
    }
  }
}

/** A session that needs the user, as sf inbox --json shows it. */
export type Need = object;

const NEEDS_YOU = 'session.needs_you';
const EVENT_DEFS = [
  {
    name: NEEDS_YOU,
    description:
      "A session on one of the user's machines came to need them: it wants to run something (waiting, with its request id for approve or deny), asks a question, hit an error, or finished its turn. Tell the user in one sentence which session it is and what it wants; approving is theirs to say.",
    delivery: ['push', 'poll'],
    inputSchema: { type: 'object', properties: {} },
    payloadSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, machine: { type: 'string' }, title: { type: 'string' }, state: { type: 'string', enum: ['waiting', 'idle', 'error', 'running'] },
        waiting: { type: 'object', properties: { what: { type: 'string' }, text: { type: 'string' }, request: { type: 'string' } } },
        last: { type: 'string' }, attach: { type: 'string' },
      },
    },
  },
];
/** Kept for a subscriber that comes back or polls. */
const KEEP_EVENTS = 100;
const HEARTBEAT_MS = 30_000;
/** Nobody polled for this long: stop listening. */
const POLL_LEASE_MS = 5 * 60_000;
const NEXT_POLL_MS = 10_000;

interface Occurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Need;
}

export class Events {
  private kept: Occurrence[] = [];
  /** How many there have been; a cursor is this server's run and that number. */
  private count = 0;
  private readonly epoch = randomUUID().slice(0, 8);
  private streams = new Map<string | number, { next: (e: Occurrence) => void; stop: () => void }>();
  private listening: AbortController | undefined;
  private polledAt = 0;
  private lease: NodeJS.Timeout | undefined;

  constructor(
    private watch: ((event: (n: Need) => void, signal: AbortSignal) => Promise<void>) | undefined,
    private send: (msg: object) => void,
    private minHeartbeatMs = 5000,
  ) {}

  handle(method: string, params: any, id: string | number): object | undefined {
    if (!this.watch) throw new RpcError(-32601, `Unknown method: ${method}`);
    if (method === 'events/list') return { events: EVENT_DEFS };
    if (method !== 'events/poll' && method !== 'events/stream') throw new RpcError(-32601, `Unknown method: ${method}`);
    if (params.name !== NEEDS_YOU) throw new RpcError(-32023, `No event ${params.name}. There is ${NEEDS_YOU}.`);
    const missed = this.since(params.cursor);
    if (method === 'events/stream') return void this.stream(id, params, missed);
    this.polledAt = Date.now();
    this.listen();
    const max = Math.max(1, Math.min(Number(params.maxEvents) || KEEP_EVENTS, KEEP_EVENTS));
    const events = missed.events.slice(0, max);
    const left = missed.events.length - events.length;
    return { events, cursor: this.cursor(this.count - left), truncated: missed.truncated, hasMore: left > 0, nextPollMs: NEXT_POLL_MS };
  }

  /** notifications/cancelled: how a client on stdio ends a stream. */
  cancel(id: string | number) {
    this.streams.get(id)?.stop();
  }

  close() {
    for (const s of [...this.streams.values()]) s.stop();
    clearInterval(this.lease);
    this.listening?.abort();
  }

  private cursor(n = this.count) {
    return `${this.epoch}-${n}`;
  }

  /** What came after a cursor; from now on without one. One from another run may have missed some. */
  private since(cursor: unknown): { events: Occurrence[]; truncated: boolean } {
    if (cursor === undefined || cursor === null) return { events: [], truncated: false };
    const m = /^(\w{8})-(\d+)$/.exec(String(cursor));
    if (!m) throw new RpcError(-32602, 'Unknown cursor');
    if (m[1] !== this.epoch) return { events: [...this.kept], truncated: true };
    const missed = this.count - Number(m[2]);
    return { events: missed > 0 ? this.kept.slice(-missed) : [], truncated: missed > this.kept.length };
  }

  private stream(id: string | number, params: any, missed: { events: Occurrence[]; truncated: boolean }) {
    const heartbeatMs = Math.max(this.minHeartbeatMs, Math.min(Number(params.heartbeatMs) || HEARTBEAT_MS, 5 * 60_000));
    const say = (what: string, p: object) => this.send({ method: `notifications/events/${what}`, params: { ...p, _meta: { 'io.modelcontextprotocol/subscriptionId': id } } });
    const beat = setInterval(() => say('heartbeat', { cursor: this.cursor() }), heartbeatMs).unref();
    let at = this.count - missed.events.length;
    const next = (e: Occurrence) => say('event', { ...e, cursor: this.cursor(++at) });
    this.streams.set(id, {
      next,
      stop: () => {
        clearInterval(beat);
        this.streams.delete(id);
        this.rest();
      },
    });
    say('active', { cursor: this.cursor(at), truncated: missed.truncated, heartbeatMs });
    missed.events.forEach(next);
    this.listen();
  }

  private listen() {
    this.lease ??= setInterval(() => this.rest(), POLL_LEASE_MS).unref();
    if (this.listening) return;
    const stop = (this.listening = new AbortController());
    const event = (data: Need) => {
      const e = { eventId: randomUUID(), name: NEEDS_YOU, timestamp: new Date().toISOString(), data };
      this.kept = [...this.kept, e].slice(-KEEP_EVENTS);
      this.count++;
      for (const s of this.streams.values()) s.next(e);
    };
    const ended = () => void (this.listening === stop && (this.listening = undefined));
    this.watch!(event, stop.signal).then(
      ended,
      (err) => {
        ended();
        for (const [id, s] of [...this.streams]) {
          this.send({ method: 'notifications/events/terminated', params: { error: { code: -32603, message: (err as Error).message }, _meta: { 'io.modelcontextprotocol/subscriptionId': id } } });
          s.stop();
        }
      },
    );
  }

  /** Stops listening once nobody is subscribed. */
  private rest() {
    if (this.streams.size || Date.now() - this.polledAt < POLL_LEASE_MS) return;
    clearInterval(this.lease);
    this.lease = undefined;
    this.listening?.abort();
    this.listening = undefined;
  }
}
