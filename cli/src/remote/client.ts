import { setTimeout as sleep } from 'node:timers/promises';
import type { LsIn, RepliesIn } from '../../../api/types.js';
import type { Entry } from '../catalog.js';
import { isAgent, type AgentName } from '../model.js';
import { isOnline } from '../sync/check.js';
import type { Connection } from '../sync/connect.js';
import { redactText } from '../sync/redact.js';
import { untilAnswered } from '../sync/api.js';
import { cloudId, isCloudId, relativeTime } from '../util.js';
import { ensureDeviceKey, loadSealKey, teamMachines, trustedMachines, type DeviceKey, type SealKey, type TeamMachine, type TrustedMachine } from './device.js';
import {
  openEvent,
  openResult,
  openTeamEvent,
  openTeamResult,
  pendingAfter,
  settles,
  sealCommand,
  sealTeamCommand,
  TEAM_KINDS,
  type Asked,
  type Author,
  type Command,
  type CommandRow,
  type LiveEvent,
  type LiveRow,
  type SessionRef,
  type Started,
  type Waiting,
} from './protocol.js';
import { Nudges, type WebSocketCtor } from './realtime.js';
import { chatId, forCommand, turnEvents } from './replies.js';

/**
 * The sending side: `sf send`, `approve`, `deny`, `stop` and `sf inbox`.
 * Commands wait at the provider for the target machine's daemon; replies are
 * read back as live events. Everything read is checked against this machine's
 * list of trusted machines before it is shown.
 */

/** Who writes what is sent from here: an agent, when sf runs in its chat; else the person at this terminal. */
/** How long a machine that is on may take to say what a session waits on. */
const ASKS_MS = 10_000;

const author = (): Author => (chatId() ? 'agent' : 'user');

/** What nobody does to a teammate's session: it stays theirs to delete or change. */
export const TEAM_READ_ONLY = (e: Entry) =>
  `That session is ${e.owner}'s (team ${e.team ?? 'unknown'}): you can read it, fork it (sf fork), and, where the team allows, send to it, approve, stop or attach; only they can change or remove it.`;

/** A command on its way. `session` is unknown for a new session until the target reports it. */
export interface Sent {
  row: CommandRow;
  machineName: string;
  session?: string;
  after: number;
  /** A message, whose turn's events name it. An answer goes on with the turn that asked. */
  message?: boolean;
}

/** Of a command, what is sent. */
const sending = ({ id, target_machine, sender_machine, body, sig }: CommandRow) => ({ id, target_machine, sender_machine, body, sig });

/** A live event as it was read back. */
export interface Seen {
  seq: number;
  ev: LiveEvent & { at: string };
}

/**
 * A session whose live events are read. One of yours goes by its id alone: its events open only with your
 * content key, whichever of your machines wrote them. A teammate's goes with the machine it is on (target(), or
 * where a command for it went), the only machine whose copies are read; by its id alone it shows nothing.
 */
export type Where = string | { session: string; machine: string };

/** How many more events are read at a time, where the newest don't hold the prompt. */
const EVENT_ROWS = 500;
/** The newest events of a session, enough to say how it stands. */
const RECENT = 30;
/** How far back to look for a prompt that those leave out. */
const LOOK_BACK = 5000;

function named<T extends TrustedMachine>(machines: Map<string, T>, name: string): T | undefined {
  const hits = [...machines.values()].filter((m) => m.name.toLowerCase() === name.toLowerCase());
  if (hits.length > 1) throw new Error(`Several machines are called "${name}". Rename one, on that machine: sf machines rename <name>`);
  return hits[0];
}

export type Outcome = 'done' | 'waiting' | 'error' | 'rejected' | 'queued' | 'running';

export class RemoteClient {
  private dk!: DeviceKey;
  trusted!: Map<string, TrustedMachine>;
  /** Teammates' machines, read when first needed. */
  private team: Map<string, TeamMachine> | undefined;
  private seal: SealKey | undefined;

  constructor(
    private conn: Connection,
    private opts: { seal?: SealKey } = {},
  ) {}

  get self() {
    return this.conn.cfg.machineId;
  }

  async init() {
    this.dk = await ensureDeviceKey(this.conn.api, this.conn.keys, this.conn.cfg, this.opts.seal);
    this.trusted = await trustedMachines(this.conn.api, this.conn.keys);
    return this;
  }

  /** Where a session lives and how that machine names it. */
  target(e: Entry): { machine: string; machineName: string; session: string; agent: AgentName } {
    if (!isAgent(e.agent)) throw new Error(`${e.id} is from ${e.agent}, which sf only reads. To ask an agent about it: sf fork ${e.id}`);
    const agent = e.agent;
    if (e.remoteId) {
      if (!e.machineId) throw new Error(`Don't know which machine ${e.id} is on.`);
      return { machine: e.machineId, machineName: e.machine ?? 'that machine', session: e.remoteId, agent };
    }
    return { machine: this.self, machineName: 'this machine', session: cloudId(this.self, e.agent, e.account, e.nativeId), agent };
  }

  /** Teammates' machines, from the database (fresh when `again`). */
  async teammates(again = false) {
    if (!this.team || again) this.team = await teamMachines(this.conn.api);
    return this.team;
  }

  private sealKey(): SealKey {
    this.seal ??= this.opts.seal ?? loadSealKey();
    if (!this.seal) throw new Error('This machine has no seal key yet: run sf upgrade.');
    return this.seal;
  }

  /** A teammate's machine by id, read again once if it isn't known yet. */
  private async teamMachine(id: string): Promise<TeamMachine | undefined> {
    return (await this.teammates()).get(id) ?? (await this.teammates(true)).get(id);
  }

  /**
   * A command to a teammate's machine: sealed to it, signed by this machine,
   * and queued by the provider only if the team allows it.
   */
  private async teamCommand(m: TeamMachine, command: Command): Promise<CommandRow> {
    if (!TEAM_KINDS.has(command.kind)) throw new Error(`A ${command.kind} command can't go to a teammate's machine.`);
    const row = sealTeamCommand(this.dk, this.self, m, command);
    await this.conn.api.call('commands_send', { ...sending(row), kind: command.kind, ...(row.session_id && { session_id: row.session_id }) });
    return row;
  }

  async send(e: Entry, make: (ref: SessionRef) => Command): Promise<Sent & { session: string }> {
    const t = this.target(e);
    const m = e.owner ? await this.teamMachine(t.machine) : this.trusted.get(t.machine);
    if (!m && t.machineName === 'web') throw new Error(`${e.id} ran in the cloud, on none of your machines. To go on with it here: sf fork ${e.id}`);
    if (!m) {
      throw new Error(
        e.owner
          ? `${e.owner}'s machine isn't one you can see; sf team --team ${e.team ?? '<team>'} shows what you may do.`
          : `${t.machineName} can't take remote commands yet: run "sf remote on" there (it publishes its key).`,
      );
    }
    const command = make({ session: t.session, agent: t.agent, account: e.account, nativeId: e.nativeId });
    // Redacted like everything else that goes up.
    if (command.kind === 'send') Object.assign(command, { text: redactText(command.text, e.cwd), by: command.by ?? author() });
    if (command.kind === 'answer' && command.message) command.message = redactText(command.message, e.cwd);
    const after = await this.lastSeq(t);
    return { row: await this.queue(m, command), machineName: e.owner ? `${m.name} (${e.owner})` : t.machineName, session: t.session, after, message: command.kind === 'send' };
  }

  /** Signs a command, seals it for that machine, and queues it. */
  private async queue(m: TrustedMachine | TeamMachine, command: Command): Promise<CommandRow> {
    if ('owner' in m) return this.teamCommand(m, command);
    const row = sealCommand(this.conn.keys, this.dk, this.self, m.id, command);
    await this.conn.api.call('commands_send', sending(row));
    return row;
  }

  private noMachine(name: string): never {
    const names = [...this.trusted.values()].map((m) => m.name).join(', ');
    throw new Error(`No machine called "${name}" takes commands. These do: ${names || 'none'}. (sf remote on, there, adds it)`);
  }

  /** A machine that takes commands, by name. */
  machine(name: string): TrustedMachine {
    return named(this.trusted, name) ?? this.noMachine(name);
  }

  /** One of your machines by name, or else a team machine you can see (sf team put machine). */
  async anyMachine(name: string): Promise<TrustedMachine | TeamMachine> {
    return named(this.trusted, name) ?? named(await this.teammates(), name) ?? this.noMachine(name);
  }

  /** Asks a machine to start a new session: one of yours, or a team machine that allows it. */
  async start(m: TrustedMachine | TeamMachine, c: { agent: AgentName; account?: string; dir: string; text: string; name?: string }): Promise<Sent> {
    const cwd = process.cwd();
    const name = c.name ? redactText(c.name, cwd) : undefined;
    const command: Command = { kind: 'start', ...c, by: author(), text: redactText(c.text, cwd), ...(name ? { name } : {}) };
    return { row: await this.queue(m, command), machineName: m.name, after: 0 };
  }

  /**
   * A command about the machine itself: start an agent's sign-in (login), pass
   * it the code from Claude's sign-in page (login-code), rename or take off an account (account), update sf (upgrade),
   * or say what it takes from a team's members (team).
   */
  async toMachine(m: TrustedMachine, c: Extract<Command, { kind: 'login' | 'login-code' | 'account' | 'upgrade' | 'team' }>): Promise<Sent> {
    return { row: await this.queue(m, c), machineName: m.name, after: 0 };
  }

  /** A new session has a cloud id before this machine's catalog can assign a short one. */
  startedEntry(m: TrustedMachine | TeamMachine, agent: AgentName, s: Started): Entry {
    const remoteId = cloudId(m.id, agent, s.account, s.nativeId);
    return {
      id: remoteId, remoteId, machine: m.name, machineId: m.id, agent, account: s.account, nativeId: s.nativeId, cwd: s.cwd,
      path: `remote:${remoteId}`, updatedAt: new Date().toISOString(), sizeBytes: 0,
    };
  }

  async lastSeq(at: Where): Promise<number> {
    return (await this.conn.api.call('replies', { ...this.from(at), last: 0 })).seq ?? 0;
  }

  /** All of a session's events after `after`, oldest first. */
  async events(at: Where, after = 0): Promise<Seen[]> {
    return this.openAll(at, await this.conn.api.all('replies', { ...this.from(at), after }));
  }

  /** The events this machine can check and read. */
  private async openAll(at: Where, rows: LiveRow[]): Promise<Seen[]> {
    const out: Seen[] = [];
    for (const r of rows) {
      const ev = await this.open(r, this.teammate(at));
      if (ev) out.push({ seq: r.seq ?? 0, ev });
    }
    return out;
  }

  /** The teammate's machine a session is on; none for a session of yours, which is on a machine with your content key. */
  private teammate(at: Where): string | undefined {
    return typeof at === 'string' || at.machine === this.self || this.trusted.has(at.machine) ? undefined : at.machine;
  }

  /**
   * The live events of a session, as they are asked for. Yours: those with no reader. A teammate's: the copies its own machine sealed for
   * this one. Never a copy from any other machine, and none at all for a session of yours: anyone in a team with
   * you can write a copy for this machine with any session's id on it.
   */
  private from(at: Where): RepliesIn {
    const machine = this.teammate(at);
    return { sessions: [typeof at === 'string' ? at : at.session], ...(machine && { machine, reader_machine: this.self }) };
  }

  /** One row, read by the same rule, whatever the provider returned. `from`: the teammate's machine the session is on. */
  private async open(r: LiveRow, from?: string) {
    if (!from) return r.reader ? undefined : openEvent(this.conn.keys, this.trusted, r);
    const m = r.reader ? await this.teamMachine(from) : undefined;
    return m ? openTeamEvent(this.sealKey(), this.self, m, r) : undefined;
  }

  /** The newest events of a session, or the newest before `before`, oldest first. */
  async recent(at: Where, n: number, before?: number): Promise<Seen[]> {
    return this.openAll(at, await this.conn.api.all('replies', { ...this.from(at), last: n, ...(before !== undefined && { before }) }));
  }

  /**
   * Takes back a command its machine hasn't picked up, so that it doesn't act on it once nobody waits. False if it
   * was too late. One to a teammate's machine too.
   */
  async takeBack(id: string): Promise<boolean> {
    return (await this.conn.api.call('commands_done', { id, status: 'withdrawn' })).changed;
  }

  /** Whether its machine says that a session waits on you. */
  async waits(session: string): Promise<boolean> {
    return (await this.conn.api.call('ls', { ids: [session], fields: ['state'] })).sessions[0]?.state === 'waiting';
  }

  /** What a session is waiting on right now, from its newest events. */
  async waitingOn(at: Where): Promise<Waiting | undefined> {
    let evs = await this.recent(at, RECENT);
    // A long turn's steps, which attaching sends, can push the prompt out of the newest events.
    for (let page = evs; page.length && evs.length < LOOK_BACK && !evs.some(({ ev }) => settles(ev)); evs = [...page, ...evs]) {
      page = await this.recent(at, EVENT_ROWS, evs[0].seq);
    }
    return evs.reduce<Waiting | undefined>((w, row) => pendingAfter(w, row.ev), undefined);
  }

  /**
   * What a Claude session the person opened themselves waits on. Its hook tells only the machine it is on, so this asks
   * there. Undefined when it waits on nothing, or that machine doesn't answer soon.
   */
  async asks(e: Entry): Promise<Waiting | undefined> {
    if (e.agent !== 'claude' || e.owner) return undefined;
    const { row } = await this.send(e, (ref) => ({ kind: 'asks', ...ref }));
    for (const end = Date.now() + ASKS_MS; Date.now() < end; await sleep(300)) {
      const r = await this.result(row.id);
      if (!r) continue;
      const a = r.status === 'done' ? (JSON.parse(r.message) as Asked | null) : null;
      return a ? { k: 'waiting', request: a.request, what: a.what, text: a.text } : undefined;
    }
    await this.takeBack(row.id);
    return undefined;
  }

  async result(id: string) {
    const row = (await this.conn.api.call('replies', { commands: [id] })).commands[0] as CommandRow | undefined;
    if (!row?.sender_owner) return row ? openResult(this.conn.keys, this.trusted, row) : undefined;
    // A teammate's machine answered: refused before it could say why, or sealed to this machine. A refusal is the
    // only status believed with nothing signed: whoever has that owner's sign-in can write any other, and "done"
    // would pass for the machine having taken it.
    if (row.status === 'rejected' && !row.result) return { status: row.status, message: 'refused there' };
    const m = await this.teamMachine(row.target_machine);
    return m ? openTeamResult(this.sealKey(), m, row) : undefined;
  }

  lastSeen(machine: string): string | undefined {
    return this.trusted.get(machine)?.lastSeen ?? this.team?.get(machine)?.lastSeen;
  }

  /**
   * Follows a command: waits for the target to accept it, then prints the
   * session's events until it finishes the turn, asks for something, or fails.
   */
  async follow(
    sent: Omit<Sent, 'row'> & { row?: CommandRow },
    print: (ev: LiveEvent) => void,
    opts: {
      pollMs?: number;
      /** How long to wait for the machine to pick the command up. */
      queuedNoticeMs?: number;
      /** Stop watching after this long, whatever the session is doing. */
      maxMs?: number;
      onStarted?: (s: Started) => string;
      /** How the target passes the message on, when that's worth saying. */
      onNote?: (text: string) => void;
    } = {},
  ): Promise<Outcome> {
    const poll = opts.pollMs ?? 1000;
    const started = Date.now();
    let accepted = !sent.row;
    const command = sent.message ? sent.row?.id : undefined;
    let session = sent.session;
    let after = sent.after;
    const end = opts.maxMs ? started + opts.maxMs : undefined;
    for (;;) {
      if (!accepted && sent.row) {
        const { id } = sent.row;
        const r = await untilAnswered(() => this.result(id), { end });
        if (r && r.status !== 'done') {
          print({ k: 'error', text: `${sent.machineName} ${r.status === 'expired' ? 'got it too late' : 'refused'}: ${r.message}` });
          return 'rejected';
        }
        if (r) {
          accepted = true;
          if (!session) session = opts.onStarted?.(JSON.parse(r.message) as Started);
          // A session open in a terminal there: how it gets the message.
          else if (/^(delivered|queued|held): /.test(r.message)) {
            opts.onNote?.(r.message.replace(/^\w+: /, ''));
            if (/^(queued|held): /.test(r.message)) return 'queued';
          }
        }
        else if (Date.now() - started > (opts.queuedNoticeMs ?? 20_000)) {
          const seen = this.lastSeen(sent.row.target_machine);
          const why = seen && !isOnline(seen) ? `looks offline (last seen ${relativeTime(seen)}), so it gets it when it is back` : `hasn't picked it up yet. A machine that is on looks at least every minute`;
          print({ k: 'error', text: `Queued. ${sent.machineName} ${why}; sf inbox shows the reply.` });
          return 'queued';
        }
      }
      // Its events come from the machine the command went to.
      const at: Where | undefined = session && sent.row ? { session, machine: sent.row.target_machine } : session;
      const batch = accepted && at ? await untilAnswered(() => this.events(at, after), { end }) : [];
      after = batch.at(-1)?.seq ?? after;
      for (const ev of turnEvents(batch.map((r) => r.ev).filter((ev) => forCommand(ev, command)))) {
        print(ev);
        if (ev.k === 'done' || ev.k === 'ended') return 'done';
        if (ev.k === 'waiting') return 'waiting';
        if (ev.k === 'error') return 'error';
      }
      if (opts.maxMs && Date.now() - started > opts.maxMs) return accepted ? 'running' : 'queued';
      await new Promise((r) => setTimeout(r, poll));
    }
  }

  /** Sessions on any machine that need you: waiting on an approval or a question, or finished a hosted turn. */
  async inbox(): Promise<InboxItem[]> {
    return this.needs({ state_since: new Date(Date.now() - 24 * 3600_000).toISOString() }, { limit: 50 });
  }

  /** The same, for the sessions that fit `only`. */
  async needs(only: Pick<LsIn, 'ids' | 'state_since'>, o: { running?: boolean; limit?: number } = {}): Promise<InboxItem[]> {
    // Running sessions only to say someone attached or left (sf inbox --follow), so a watching agent leaves them be.
    const states = ['waiting', 'idle', 'error', ...(o.running ? ['running'] : [])];
    type Row = { id: string; state: string; state_at: string; host_machine: string | null };
    const rows = await this.conn.api.all('ls', { whose: 'mine', states, order: 'state', fields: ['state', 'state_at', 'host_machine'], ...only }, o.limit) as Row[];
    const hosted = rows.filter((r): r is Row & { host_machine: string } => !!r.host_machine);
    // 30 sessions x RECENT events fit in one answer.
    const recent = new Map<string, Seen[]>();
    for (let i = 0; i < hosted.length; i += 30) {
      const sessions = hosted.slice(i, i + 30).map((r) => r.id);
      const live = await this.conn.api.all('replies', { sessions, last: RECENT });
      for (const row of live) {
        const ev = await this.open(row);
        if (!ev) continue;
        const events = recent.get(row.session_id) ?? [];
        events.push({ seq: row.seq ?? 0, ev });
        recent.set(row.session_id, events);
      }
    }
    const out: InboxItem[] = [];
    for (const r of hosted) {
      const evs = recent.get(r.id) ?? [];
      let waiting = r.state === 'waiting' ? evs.reduce<Waiting | undefined>((w, row) => pendingAfter(w, row.ev), undefined) : undefined;
      if (r.state === 'waiting' && !waiting && evs.length >= RECENT) waiting = await this.waitingOn(r.id);
      const last = [...evs].reverse().find((x) => x.ev.k === 'text' || x.ev.k === 'error' || (x.ev.k === 'done' && x.ev.text))?.ev as { text?: string } | undefined;
      // sf stop, then maybe the session's own end hook saying it ended too.
      const tail = evs.slice(-3).map((x) => x.ev);
      const stopped = tail.at(-1)?.k === 'ended' && tail.some((ev) => ev.k === 'ended' && ev.text === 'stopped') ? true : undefined;
      // Whether someone is attached with sf attach: the newest attached or left event says.
      const p = [...evs].reverse().find((x) => x.ev.k === 'attached' || x.ev.k === 'left');
      const presence = p && (p.ev.k === 'attached' || p.ev.k === 'left') ? { k: p.ev.k, who: p.ev.text, at: p.ev.at } : undefined;
      if (r.state === 'running' && !presence) continue;
      out.push({
        session: r.id,
        machine: this.trusted.get(r.host_machine)?.name ?? 'unknown',
        machineId: r.host_machine,
        state: r.state,
        stateAt: r.state_at,
        waiting,
        last: last?.text,
        ...(stopped && { stopped }),
        ...(presence?.k === 'attached' && { attached: presence.who }),
        ...(presence && { presence }),
      });
    }
    return out;
  }

  /**
   * sf inbox --follow: calls `print` once for each session that comes to need
   * you from now on (an approval or question, an error, a finished turn), and
   * keeps going until `signal` ends it. Woken by the nudge every live event
   * sends; without live updates it looks every pollMs.
   */
  async followInbox(print: (it: InboxItem) => unknown, o: { signal?: AbortSignal; pollMs?: number; WebSocket?: WebSocketCtor | null; log?: (s: string) => void; nudges?: Nudges } = {}) {
    const seen = new Map<string, string>();
    const mark = (it: InboxItem) => `${it.state}:${it.waiting?.request ?? it.stateAt}:${it.presence ? `${it.presence.k}@${it.presence.at}` : ''}`;
    const started = new Date().toISOString();
    let since = started;
    const nudges = o.nudges ?? (await Nudges.open(this.conn.api, { replies: true }, { WebSocket: o.WebSocket, log: o.log }));
    const stop = () => nudges?.close();
    o.signal?.addEventListener('abort', stop);
    try {
      while (!o.signal?.aborted) {
        let ids: Set<string> | undefined;
        if (nudges?.live) {
          ids = await nudges.next(FOLLOW_SAFETY_MS);
          // Events come in bursts; one look after the burst.
          if (ids) await new Promise((r) => setTimeout(r, FOLLOW_SETTLE_MS));
          for (const more of (await nudges.next(0)) ?? []) ids?.add(more);
        } else {
          await sleep(o.pollMs ?? FOLLOW_POLL_MS, undefined, { signal: o.signal }).catch(() => undefined); // ended by the signal
        }
        if (o.signal?.aborted) break;
        const picked = ids ? [...ids].filter(isCloudId) : [];
        const only = picked.length ? { ids: picked } : { state_since: since };
        if (ids && !picked.length) continue; // only command results
        // A state's time is when the machine heard of it, a little before it was written: looked back a while, and said once.
        const now = new Date(Date.now() - FOLLOW_LAG_MS).toISOString();
        const items = await untilAnswered(() => this.needs(only, { running: picked.length > 0 }), { over: () => !!o.signal?.aborted, down: o.log });
        for (const it of items) {
          const fresh = it.stateAt >= started || (it.presence !== undefined && it.presence.at >= started);
          if (!fresh && !seen.has(it.session)) continue; // from before we started
          // Running and nobody attached or left since we last said: nothing new for you.
          if (it.state === 'running' && (!it.presence || it.presence.at < started)) continue;
          if (it.stopped) continue; // sf stop: what someone just asked for
          const m = mark(it);
          if (seen.get(it.session) === m) continue;
          seen.set(it.session, m);
          await print(it);
        }
        if (!ids) since = now;
      }
    } finally {
      o.signal?.removeEventListener('abort', stop);
      if (!o.nudges) nudges?.close();
    }
  }
}

export interface InboxItem {
  session: string;
  machine: string;
  machineId: string;
  state: string;
  stateAt: string;
  waiting?: Waiting;
  last?: string;
  /** Ended by sf stop. */
  stopped?: true;
  /** Someone is attached to it with sf attach, from this machine; messages to it wait until they leave. */
  attached?: string;
  /** The newest attach or leave, for sf inbox --follow. */
  presence?: { k: 'attached' | 'left'; who: string; at: string };
}

/** sf inbox --follow: how long a quiet connection for live updates waits before a look anyway, the wait after a nudge, and the look without one. */
const FOLLOW_SAFETY_MS = 60_000;
const FOLLOW_SETTLE_MS = 1000;
const FOLLOW_POLL_MS = 10_000;
const FOLLOW_LAG_MS = 120_000;

export async function remoteClient(conn: Connection, opts: { seal?: SealKey } = {}) {
  return new RemoteClient(conn, opts).init();
}
