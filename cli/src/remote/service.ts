import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { addAccount, findAccount, listAccounts } from '../accounts.js';
import { ADAPTERS } from '../agents/index.js';
import { checkAccount, checkAll } from '../auth.js';
import { listSessions, type Entry } from '../catalog.js';
import { AGENTS, isAgent, type AgentName } from '../model.js';
import { looksRunning } from '../fork.js';
import { atWorkHere } from '../sync/progress.js';
import type { Keys } from '../sync/crypto.js';
import { redact, redactText, REDACTION_FAILED, RedactionUnavailable } from '../sync/redact.js';
import { refused, type Api } from '../sync/api.js';
import { cloudId, envWith, expandHome, homeDir, LOG_SAYS_WHY, oneLine, makeStateDir, sfStateDir, shortRequest, stripControl, topicName, uuidv4, writeJson } from '../util.js';
import { bgList, bgStart, bgStop, bgSupported, closeOpen, whereIs } from './claude-bg.js';
import { connectServer } from './codex-server.js';
import type { Nudges } from './realtime.js';
import { Pipe, serve } from './screen.js';
import { commandLine, runCommand } from '../mcp.js';
import { APP_TOOLS } from '../../../api/tools.js';
import { letInBy, openBrowserCommand, sealBrowserEvent, sealBrowserResult } from './browser.js';
import { TranscriptFollower } from './follow.js';
import { loadSealKey, teamName, trustedMachines, type DeviceKey, type SealKey, type TrustedMachine } from './device.js';
import { startHost, type Host, type HostState, type Pending } from './host.js';
import { Logins, type LoginEnd } from './login.js';
import { keepOffer, loadPolicy, savePolicy, teamConsent, teamLets, teamRefusal } from './policy.js';
import { saveLocalStates } from './states.js';
import {
  ASK_MOVE,
  EXPIRY_MS,
  hiddenRequest,
  MANAGE,
  openCommand,
  openTeamCommand,
  Rejected,
  sealEvent,
  sealResult,
  sealTeamEvent,
  sealTeamResult,
  SeenIds,
  type Asked,
  type Command,
  type CommandEnvelope,
  type CommandRow,
  type LiveEvent,
  type LiveRow,
  type LoginStarted,
  type Peer,
  type SessionRef,
  type Started,
  type UpgradeStarted,
} from './protocol.js';
import { dropAccount, moveAccount } from './switch.js';
import { startUpgrade, takePosted } from './upgrade.js';
import { isCommand, typeIn } from './type-in.js';
import {
  ASKS,
  awaitsAnswer,
  deliver,
  dropGoodbye,
  hasMail,
  asTurn,
  INTERRUPT_NOTE,
  leaveStart,
  startWaits,
  openInTerminal,
  owned,
  readOwner,
  readPresence,
  writePresence,
  touchOwner,
  removeOwner,
  removePresence,
  strandedInboxes,
  takeInbox,
  takeOutbox,
  takeLostStarts,
  takeStart,
  touchPresence,
  waiterGone,
  terminalKey,
  knownDecision,
  UNKNOWN_ANSWER,
  shownPrompt,
  shownQuestion,
  writeAnswer,
  writeOwner,
  type InboxMessage,
} from './terminal.js';

/**
 * The daemon's side of remote control: picks up commands addressed to this
 * machine, checks them, runs them against hosted sessions, and reports what
 * the sessions do. Every row it writes is redacted, encrypted and signed.
 */

/** A hosted session with nothing waiting is closed after this long without activity. */
const IDLE_CLOSE_MS = 30 * 60_000;
/** The same for one that waits on something it left running (a long build, a dev server), which closing would end. */
const WAITS_CLOSE_MS = 24 * 3600_000;
const TRUST_REFRESH_MS = 60_000;
/** An agent that hasn't opened a new session by then isn't going to. */
const OPEN_TIMEOUT_MS = 45_000;
const FRESH_RETRY_MS = 3000;
/** How long one attach command keeps a viewer; sf attach sends one every minute. */
export const ATTACH_LEASE_MS = 150_000;
/** Sessions followed for viewers at once, so watching can't load a busy machine. */
const MAX_ATTACHED = 8;
// A provider here has no hooks in the sessions a person opens (here.ts), so it can only say where to answer.
const LOCAL = Boolean(process.env.SF_LOCAL);
const TERMINALS_OFF = LOCAL ? 'that session is open in a terminal: write to it there, or close it and send this again' : 'that session is open in a terminal on this machine; run "sf remote on" there to let messages reach it';
const NO_HOOKS = LOCAL ? 'If it is open in a terminal, write to it there' : 'If it is open in a terminal there, run "sf remote on" there and start it again, or fork it with sf fork';
const TURNED_OFF = 'remote control was turned off on this machine (sf remote on)';
/** Real screens (sf attach) carried at once. */
const MAX_SCREENS = 4;
const SCREEN_CHECK_MS = 60_000;
/** How long an agent has to take a stop. */
const STOP_MS = 5000;
/** How often a machine that agreed to a team's commands asks whether its row still holds that offer. */
const OFFER_CHECK_MS = 3600_000;

/** A session an agent can go on in: what an add-on brought is only read. */
type AgentEntry = Entry & { agent: AgentName };

/**
 * The folder a new session starts in: a path, or the name of a folder that
 * already has sessions here, so the sender needn't know this machine's layout.
 */
export function resolveDir(dir: string, sessions: Entry[]): string {
  const isDir = (d: string) => existsSync(d) && statSync(d).isDirectory();
  const full = expandHome(dir);
  if (path.isAbsolute(full)) {
    if (!isDir(full)) throw new Rejected(`there is no folder ${dir} on this machine`);
    return full;
  }
  const known = [...new Set(sessions.map((s) => s.cwd).filter((c): c is string => Boolean(c)))].filter(isDir);
  const hits = known.filter((c) => path.basename(c) === dir);
  if (hits.length === 1) return hits[0];
  if (hits.length) throw new Rejected(`several folders are called ${dir} here: ${hits.join(', ')}`);
  const names = known.map((c) => path.basename(c)).slice(0, 10).join(', ');
  throw new Rejected(`no folder called ${dir} has sessions on this machine; give its full path${names ? ` (known here: ${names})` : ''}`);
}

/** A session left running in its agent's own server when sf stopped (detached.json). */
interface Detached extends SessionRef {
  commands?: string[];
}

const detachedFile = () => path.join(sfStateDir(), 'detached.json');

const NEEDS_WORDS = 'that is a question: it needs an answer in words';

/** What the sender of a message is told when the session asks a question and the message is no answer to it. */
function noAnswer(c: RunCommand & { kind: 'send' }): string {
  // The sender's clock against this machine's: an answer from one that is behind looks written too early, so say what to do.
  if (c.typed !== undefined) return 'queued: the session asked a question after this was written (by the clock there), so this is no answer to it: send your answer again. It reads this one as a message once the question is answered';
  const why = c.by === 'teammate' ? 'only its user answers one, or a teammate who may approve there (sf:Approve) and types it themselves'
    : "only its user answers one (their answer, passed on, needs --request with the question's id)";
  return `queued: the session waits on a question, and ${why}; it reads this as a message once the question is answered`;
}

type SessionCommand = Exclude<Command, { kind: 'start' | 'login' | 'login-code' | 'account' | 'accounts' | 'upgrade' | 'team' | 'tool' }>;
/**
 * `typed`: when the message was written, if it may answer a question the session asks: only its
 * writer's own typing does (receive), and only what was written after the question was raised (run).
 * `own`: the person's own word, or an agent's that writes as them (sf send --as-user); never a teammate's. So a message may be
 * typed on the session's own screen (typeIn), and an answer reaches a prompt in a session the person opened.
 */
type RunCommand = Exclude<SessionCommand, { kind: 'attach' | 'screen' | 'asks' }> & { commands?: string[]; typed?: number; own?: boolean };

/** A session someone watches with sf attach: its transcript, followed, and who watches until when. */
interface Attachment {
  entry: AgentEntry;
  follower: TranscriptFollower;
  viewers: Map<string, { name: string; until: number; teammate?: string }>;
}

/**
 * A teammate who sent to or attached to a session here: its events also go
 * to them, sealed to their machine, until the turn ends (or the lease does).
 */
interface Watcher extends Peer {
  owner: string;
  /** Command replies outlive an attach. Only a live viewer gets unrelated events. */
  turnUntil: number;
  commands: Set<string>;
}
/** How long a teammate's message keeps them told of the turn, at most. */
const TEAM_WATCH_MS = 6 * 3600_000;

/** Live events in requests a provider takes (2 MB at most), in order. */
function inParts(rows: LiveRow[]): LiveRow[][] {
  const parts: LiveRow[][] = [];
  let size = Infinity;
  for (const r of rows) {
    size += r.body.length + 500;
    if (size > 1_500_000) {
      parts.push([]);
      size = r.body.length + 500;
    }
    parts.at(-1)!.push(r);
  }
  return parts;
}

/** What the provider says about a teammate's command, with it. */
interface Sender {
  email: string;
  machine: string;
  machine_id: string;
  device_key: string | null;
  seal_key: string | null;
  allowed: boolean;
  why?: string;
  /** The team that lets them, and the offer this machine's row holds now (sf_machines.team_offer). */
  team?: string | null;
  offer?: string | null;
  /** Whether a message they typed may answer a question the session asks (sf:Approve, as for an approval). */
  answers?: boolean;
}

/** Messages held while someone is attached, until they leave (held.json). */
interface HeldMessage {
  c: Extract<RunCommand, { kind: 'send' }>;
  from: string;
}

/** The machine a message came from, and who wrote it there. */
type Origin = Pick<InboxMessage, 'from' | 'by' | 'commands'>;

const heldFile = () => path.join(sfStateDir(), 'held.json');
const unsentFile = () => path.join(sfStateDir(), 'unsent.json');
/** An answer that could not be sent is tried for as long as its command could still be waited for. */
const UNSENT_KEEP_MS = EXPIRY_MS.send;
/**
 * For a command that was taken before and whose answer is not kept: a run ended while it was at it, or
 * someone queued it again. It is not run twice, and its sender must not think that nothing happened.
 */
const TAKEN = 'it took this command before and has no answer left for it. If none reached you, it may have run: look at the session (sf status, sf ls) before sending it again';

interface Hosted {
  host: Host;
  entry: AgentEntry;
  session: string;
  hidden?: { pending: Pending; retryAt: number; delay: number };
}

/** The account a command names, or a refusal its sender reads. */
function accountFor(agent: Parameters<typeof findAccount>[0], name?: string) {
  try {
    return findAccount(agent, name);
  } catch (err) {
    throw new Rejected((err as Error).message);
  }
}

export class RemoteService {
  private hosted = new Map<string, Hosted>();
  /** When this daemon last hosted a session, so its own recent writes don't look like a terminal. */
  private lastHosted = new Map<string, number>();
  private outbox: LiveRow[] = [];
  /**
   * Answers to commands that ran, until the provider has them (unsent.json): sent again, by the next run if
   * this one ends first, since running the command again is refused.
   */
  private unsent = new Map<string, Record<string, unknown>>();
  /** Events from hosted sessions, redacted together at the next flush: one redactor run per round, not per event. */
  private raw: { session: string; ev: LiveEvent; cwd?: string }[] = [];
  /** The hooks' files whose events wait in `raw` or `outbox`: removed once those are in the cloud, so a run that ends first loses nothing. */
  private relayed = new Set<string>();
  /** Background sessions' prompts that could not be redacted, already said so: their hooks report them again. */
  private withheld = new Set<string>();
  private stateUpdates = new Map<string, { state: string; at: string }>();
  private trusted: Map<string, TrustedMachine> | undefined;
  private trustedAt = 0;
  private seen: SeenIds;
  /** New sessions the provider has no row for yet, so nobody else can find them. */
  private fresh = new Set<string>();
  private freshAt = 0;
  private ticking = false;
  private logins: Logins;
  /** Where each account's running sign-in reports its end (an sf_live session id, and the browser that asked, if one did), by agent/account. */
  private loginIds = new Map<string, { login: string; browser?: string }>();
  /** The update running for another machine, if any. */
  private upgrading: Promise<void> | undefined;
  /** An update ran: this process's code may be older than what is on disk now, so it ends once nothing is hosted. */
  upgraded = false;
  /** Senders the provider couldn't tell about yet: their commands wait for the next look, and this run for them. */
  private unchecked = new Set<string>();
  /** What apps asked of this run (askedByApp), and how many of those commands are still at it. */
  private asked = new Set<string>();
  private asking = 0;
  private reattached = false;
  private attached = new Map<string, Attachment>();
  /** Open real screens, and the session each shows. */
  private screens = new Map<Pipe, string>();
  private held = new Map<string, HeldMessage[]>();
  /** Attached sessions whose turn ended: uploaded at once, so search has the turn. */
  private uploadDue = new Set<string>();
  /** Teammates told of each session's events, by session, then by their machine. */
  private watchers = new Map<string, Map<string, Watcher>>();
  private seal: SealKey | undefined;
  private offerAt = 0;

  constructor(
    private api: Api,
    private keys: Keys,
    private dk: DeviceKey,
    private self: string,
    private opts: {
      log?: (s: string) => void;
      binaries?: Partial<Record<string, string>>;
      /** Codex through its own server even with a test binary (see HostOptions.server). */
      codexServer?: boolean;
      /** Claude as a background session (claude-bg.ts). Default: where claude has them, unless a test's binary is given. */
      claudeBg?: boolean;
      sessions?: () => Entry[];
      beforeStart?: () => void;
      upload?: (e: Entry) => Promise<boolean>;
      /** Sends this machine's account report again (after a sign-in ends). */
      report?: () => Promise<void>;
      /** Runs sf upgrade, which posts its outcome on `id`; resolves with its exit code (startUpgrade). */
      upgrade?: (id: string) => Promise<number>;
      /** Runs an sf command an app asked for (default: runCommand). */
      tool?: typeof runCommand;
      /** Joins a screen's own channel on the provider's live updates, for sf attach's real screen (screen.ts). */
      channel?: (name: string) => Promise<Nudges>;
      /** How often an open screen's sender is checked (default: SCREEN_CHECK_MS). */
      screenCheckMs?: number;
      /** sf-check, which gives the agent a terminal for the real screen. */
      native?: string;
      /** This machine's seal key, for teammates' commands (default: the stored one). */
      seal?: SealKey;
    } = {},
  ) {
    this.seen = new SeenIds();
    try {
      this.held = new Map(Object.entries(JSON.parse(readFileSync(heldFile(), 'utf8'))));
    } catch {
      /* none held */
    }
    if (!this.held.size) this.saveHeld(); // an empty file would have the check start Node every minute
    try {
      const kept = Object.entries(JSON.parse(readFileSync(unsentFile(), 'utf8')) as Record<string, Record<string, unknown>>);
      // The ids go into a request's address.
      this.unsent = new Map(kept.filter(([id, a]) => /^[0-9a-f-]{36}$/i.test(id) && a && typeof a === 'object'));
    } catch {
      /* none left */
    }
    this.logins = new Logins({ binaries: opts.binaries, onEnd: (end) => void this.loginEnded(end) });
  }

  /** True while anything is hosted or a sign-in waits, so the daemon stays and polls more often. */
  get busy() {
    return this.hosted.size > 0 || this.attached.size > 0 || this.screens.size > 0 || this.logins.busy || this.upgrading !== undefined || this.unsent.size > 0 || this.unchecked.size > 0 || this.asking > 0;
  }

  /** True while someone watches a session here with sf attach, so the daemon looks more often. */
  get watched() {
    return this.attached.size > 0;
  }

  /** True while sf hosts a session here. */
  get hosting() {
    return this.hosted.size > 0;
  }

  /** One round at a time: opening a new session takes a while, and an overlapping round would pick its command up again. */
  async tick(o: { receive?: boolean } = {}) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // Also when turned off: a turn that went on in Codex's own server has to be followed to be stopped.
      await this.reattach();
      if (!loadPolicy().enabled) await this.turnedOff();
      await this.checkOffer();
      // Commands are asked for only when told one came (live updates), or when the caller can't be told.
      if (o.receive !== false) await this.receive();
      this.logins.expire();
      await this.relayTerminals();
      await this.followAttached();
      await this.closeIdle();
      await this.uploadFresh();
      await this.flush();
      await this.uploadAttached();
    } finally {
      this.ticking = false;
    }
  }

  private async trust() {
    if (!this.trusted || Date.now() - this.trustedAt > TRUST_REFRESH_MS) {
      this.trusted = await trustedMachines(this.api, this.keys);
      this.trustedAt = Date.now();
    }
    return this.trusted;
  }

  private async receive() {
    await this.sendUnsent();
    const { commands } = await this.api.call('commands_take', { machine: this.self });
    const rows = commands as (CommandRow & { sender?: Sender })[];
    this.unchecked.clear();
    if (!rows.length) return;
    // Pick up revocations and new machines before acting.
    this.trustedAt = 0;
    const trusted = await this.trust();
    for (const row of rows) {
      // Its answer waits to be sent (sendUnsent), or its command is at work.
      if (this.unsent.has(row.id) || this.asked.has(row.id)) continue;
      // Its earlier command waits, and they are run in order.
      const by = row.sender_browser ?? row.sender_machine;
      if (this.unchecked.has(by)) continue;
      let status = 'done';
      let message = 'ok';
      // A teammate's command: the provider says who sent it and whether they still may.
      const sender = row.sender_owner ? row.sender : undefined;
      let browser: { name: string; app?: string } | undefined;
      let unknown: unknown;
      try {
        if (row.sender_browser) browser = await letInBy(this.api, trusted, row.sender_browser);
      } catch (err) {
        if (!(err instanceof Rejected) && !refused(err)) {
          // No answer. That says nothing about the sender, so the command waits for the next round.
          this.unchecked.add(by);
          this.opts.log?.(`remote: could not check who sent command ${row.id.slice(0, 8)} yet: ${(err as Error).message}`);
          continue;
        }
        unknown = err;
      }
      try {
        if (row.sender_owner) {
          if (!sender?.device_key) throw new Rejected('the sender is not known here');
          if (!sender.allowed) throw new Rejected(sender.why ?? 'not allowed');
        } else if (unknown) throw unknown;
        let env: CommandEnvelope;
        // One machine acts for an app: the one whose person let it in there.
        if (browser?.app && browser.app !== this.self) throw new Rejected('another machine let that app in');
        if (browser) env = openBrowserCommand(this.keys, this.self, row, this.seen, Boolean(browser.app));
        else if (sender) env = openTeamCommand(this.sealKey(), { id: sender.machine_id, publicKey: sender.device_key! }, this.self, row, this.seen);
        else env = openCommand(this.keys, trusted, this.self, row, this.seen);
        // A browser is not one of the machines, so it signs agents in only where remote control is on.
        if ((browser || !MANAGE.has(env.command.kind)) && !loadPolicy().enabled) throw new Rejected('remote commands are turned off on this machine (sf remote on)');
        if (sender) this.agreed(sender, env.command.kind);
        // Recorded before running, so a crash part-way never runs it twice.
        this.seen.add(row.id);
        // This goes into agents' prompts: one of your machines by the name it signed, a teammate's
        // by what a name may be made of.
        const from = sender ? `${sender.email} (${teamName({ id: sender.machine_id, name: sender.machine })})` : browser ? `${browser.name}, in the web app` : trusted.get(row.sender_machine)!.name;
        const c = env.command;
        if (c.kind === 'tool') {
          if (!browser?.app) throw new Rejected('only an app asks for that');
          this.askedByApp(c, row, browser.name);
          continue;
        }
        // What a person typed themselves may answer a question; a teammate's, where the database says they may approve there.
        const typed = c.kind === 'send' && c.by === 'user' && (!sender || sender.answers === true) ? Date.parse(env.issuedAt) : undefined;
        // Whoever wrote it on a teammate's machine, it isn't this machine's person.
        if (c.kind === 'send' || c.kind === 'start') c.by = sender ? 'teammate' : c.by === 'user' ? 'user' : 'agent';
        if (sender) this.opts.log?.(`remote: ${c.kind} from teammate ${from}`);
        if (c.kind === 'start') message = JSON.stringify(await this.begin(c, from));
        else if (c.kind === 'login') message = JSON.stringify(await this.login(c, from, row.sender_browser ?? undefined));
        else if (c.kind === 'account') message = await this.account(c, from);
        else if (c.kind === 'accounts') message = JSON.stringify(await checkAll(this.opts.binaries));
        else if (c.kind === 'login-code') message = this.loginCode(c, from);
        else if (c.kind === 'upgrade') message = JSON.stringify(this.upgrade(from));
        else if (c.kind === 'team') message = this.team(c, from);
        else if (c.kind === 'attach') message = this.attach(c, from, sender?.machine_id);
        else if (c.kind === 'screen') message = await this.screen(c, from, row);
        else if (c.kind === 'asks') message = JSON.stringify(this.asks(c));
        else {
          const own = !sender && (c.kind !== 'send' || c.by === 'user');
          message = await this.run(c.kind === 'send' ? { ...c, commands: [row.id], typed, own } : { ...c, own }, from);
        }
        if (sender) this.watch(c, sender, row, message);
      } catch (err) {
        // Why it failed can name folders here, so only this machine's log has it.
        const again = err instanceof Rejected && err.message === 'already handled';
        message = err instanceof RedactionUnavailable ? REDACTION_FAILED : again ? TAKEN : (err as Error).message;
        status = again || !(err instanceof Rejected) ? 'failed' : message === 'expired' ? 'expired' : 'rejected';
        this.opts.log?.(`remote: ${status} command ${row.id.slice(0, 8)}: ${message}`);
        if (!(err instanceof Rejected) || !/already handled|bad signature|not a trusted/.test(err.message)) this.seen.add(row.id);
      }
      if (row.sender_owner && !sender?.seal_key) {
        // Nobody to seal the answer to: the sender sees it refused, without a reason.
        await this.answer(row, { status: 'rejected', updated_at: new Date().toISOString() });
        continue;
      }
      let sealed: Record<string, unknown>;
      if (row.sender_browser) sealed = sealBrowserResult(this.keys, row, status, message, Boolean(browser?.app));
      else if (sender?.seal_key) sealed = sealTeamResult(this.dk, row, { id: sender.machine_id, publicKey: sender.device_key ?? '', sealKey: sender.seal_key }, status, message);
      else sealed = sealResult(this.keys, this.dk, row, status, message);
      await this.answer(row, sealed);
    }
  }

  /**
   * Runs the sf command an app asked for, as sf mcp here would, and answers with what it printed. Not
   * waited for: the command may itself be for a session here, which this service has to take meanwhile.
   */
  private askedByApp(c: Extract<Command, { kind: 'tool' }>, row: CommandRow, app: string) {
    this.asked.add(row.id);
    this.asking++;
    this.opts.log?.(`remote: ${app} (an app) asked for ${JSON.stringify(c.name)}`);
    const run = async () => {
      if (!Object.hasOwn(APP_TOOLS, c.name)) throw new Error(`An app can't ask for that here (sf upgrade, on this machine, if it is new).`);
      const { argv, stdin } = commandLine(c.name, c.input ?? {}, APP_TOOLS);
      // What it sends is redacted with your shell's secrets.
      this.opts.beforeStart?.();
      // Its own list of replies, and never taken for the person at a terminal (chatId).
      const out = await (this.opts.tool ?? runCommand)(argv, stdin, { ...process.env, SF_CHAT: `app-${row.sender_browser}` });
      return JSON.stringify(redact([out])[0]);
    };
    void run()
      .then((out) => ['done', out], (err) => ['failed', redactText((err as Error).message)])
      .catch(() => ['failed', REDACTION_FAILED])
      .then(([status, said]) => this.answer(row, sealBrowserResult(this.keys, row, status, said, true)))
      .catch((err) => this.opts.log?.(`remote: could not answer an app: ${(err as Error).message}`))
      .finally(() => void this.asking--);
  }

  /**
   * Sends a command's answer. It is kept in the state folder from before it is sent until the provider has it,
   * so a run that ends in between loses none: a dropped connection leaves it for the next round, or the
   * next run, and doesn't hold up the other commands.
   */
  private async answer(row: Pick<CommandRow, 'id'>, answer: Record<string, unknown>) {
    if (this.unsent.get(row.id) !== answer) {
      this.unsent.set(row.id, answer);
      this.saveUnsent();
    }
    try {
      const { status, result, result_sig } = answer as { status: 'done'; result?: string; result_sig?: string };
      await this.api.call('commands_done', { id: row.id, status, ...(result && { result }), ...(result_sig && { result_sig }) });
    } catch (err) {
      this.opts.log?.(`remote: could not answer command ${row.id.slice(0, 8)}: ${(err as Error).message}`);
      if (!refused(err)) return;
    }
    this.unsent.delete(row.id);
    this.saveUnsent();
  }

  /**
   * Answers left from earlier rounds or runs, before anything new is taken, wherever their commands are
   * in the queue. One whose command no longer waits changes nothing there: the answer had arrived after all, or the
   * command is gone. One too old for anybody to wait for is dropped.
   */
  private async sendUnsent() {
    // No date that can be read counts as old.
    const old = [...this.unsent].filter(([, a]) => !(Date.now() - Date.parse(String(a.updated_at)) <= UNSENT_KEEP_MS));
    for (const [id] of old) this.unsent.delete(id);
    if (old.length) this.saveUnsent();
    for (const [id, a] of [...this.unsent].slice(0, 50)) {
      await this.answer({ id }, a);
      // No answer from the provider: the others would each wait for it too.
      if (this.unsent.has(id)) return;
    }
  }

  private saveUnsent() {
    try {
      if (!this.unsent.size) return rmSync(unsentFile(), { force: true });
      makeStateDir();
      writeJson(unsentFile(), Object.fromEntries(this.unsent));
    } catch (err) {
      // The answer still goes out now; only a run that ends before it has is left without it.
      this.opts.log?.(`remote: could not keep an answer in ${unsentFile()}: ${(err as Error).message}`);
    }
  }

  private sealKey(): SealKey {
    this.seal ??= this.opts.seal ?? loadSealKey();
    if (!this.seal) throw new Rejected('this machine has no seal key yet (sf upgrade, there, makes one)');
    return this.seal;
  }

  /** A teammate's command went through: tell them what the session does next, sealed to their machine. */
  private watch(c: Command, s: Sender, row: CommandRow, message: string) {
    let session = 'session' in c ? c.session : undefined;
    if (c.kind === 'start') {
      const st = JSON.parse(message) as Started;
      session = cloudId(this.self, c.agent, st.account, st.nativeId);
    }
    if (!session || !s.seal_key || !row.sender_owner || (c.kind === 'attach' && c.leave)) return;
    const list = this.watchers.get(session) ?? new Map<string, Watcher>();
    const now = Date.now();
    const was = list.get(s.machine_id);
    const commands = was && was.turnUntil > now ? was.commands : new Set<string>();
    if (c.kind === 'send') commands.add(row.id);
    list.set(s.machine_id, {
      id: s.machine_id,
      publicKey: s.device_key ?? '',
      sealKey: s.seal_key,
      owner: row.sender_owner,
      turnUntil: c.kind === 'attach' ? was?.turnUntil ?? 0 : now + TEAM_WATCH_MS,
      commands,
    });
    this.watchers.set(session, list);
  }

  /** Copies of one event for each teammate watching the session. */
  private forWatchers(session: string, ev: LiveEvent) {
    const list = this.watchers.get(session);
    if (!list) return;
    const now = Date.now();
    const viewers = this.attached.get(session)?.viewers;
    const attached = viewers && new Set([...viewers.values()].filter((v) => v.until > now).map((v) => v.teammate));
    for (const [m, w] of list) {
      const watching = attached?.has(m);
      if (!watching && w.turnUntil <= now) {
        list.delete(m);
        continue;
      }
      const sessionEnded = ev.k === 'ended' && !ev.commands?.length;
      if (!watching && !sessionEnded && w.commands.size && !ev.commands?.some((id) => w.commands.has(id))) continue;
      try {
        this.outbox.push(sealTeamEvent(this.dk, this.self, session, w, ev));
      } catch (err) {
        this.opts.log?.(`remote: could not seal an event for a teammate: ${(err as Error).message}`);
      }
      if (ev.k === 'done' || ev.k === 'ended' || ev.k === 'error') {
        for (const id of ev.commands ?? []) w.commands.delete(id);
        if (sessionEnded) w.commands.clear();
        if (!w.commands.size) {
          w.turnUntil = 0;
          if (!watching) list.delete(m);
        }
      }
    }
    if (!list.size) this.watchers.delete(session);
  }

  private find(c: SessionCommand): AgentEntry {
    if (cloudId(this.self, c.agent, c.account, c.nativeId) !== c.session) throw new Rejected('session id does not match this machine');
    const all = this.opts.sessions?.() ?? listSessions();
    const e = all.find((x): x is AgentEntry => isAgent(x.agent) && x.agent === c.agent && x.account === c.account && x.nativeId === c.nativeId);
    if (!e) throw new Rejected('that session is not on this machine any more');
    return e;
  }

  /** Whether Claude sessions start as Claude Code background sessions here. */
  private bg(): boolean {
    return this.opts.claudeBg ?? (!this.opts.binaries?.claude && bgSupported());
  }

  /**
   * sf attach from another machine (or this one): follows the session's
   * transcript and reports each step while a viewer's lease lasts. The first
   * viewer gets the turn in progress; a renewal only extends the lease.
   */
  private attach(c: Extract<Command, { kind: 'attach' }>, from: string, teammate?: string): string {
    let a = this.attached.get(c.session);
    if (c.leave) {
      if (a) this.drop(c.session, a, c.viewer);
      return 'left';
    }
    let now: LiveEvent[] = [];
    if (!a) {
      if (this.attached.size >= MAX_ATTACHED) throw new Rejected(`${MAX_ATTACHED} sessions here are already being watched (the limit); detach from one first`);
      const entry = this.find(c);
      if (!entry.path || !existsSync(entry.path)) throw new Rejected('that session has no transcript on this machine yet');
      // What it shows is redacted with your shell's secrets and the session's .env values, like everything else.
      this.opts.beforeStart?.();
      redactText('', entry.cwd);
      a = { entry, follower: new TranscriptFollower(entry.agent, entry.path, entry.cwd), viewers: new Map() };
      now = a.follower.snapshot();
      this.attached.set(c.session, a);
      this.opts.log?.(`remote: ${from} attached to ${entry.agent} ${entry.nativeId}`);
    }
    if (!a.viewers.has(c.viewer)) this.raw.push({ session: c.session, ev: { k: 'attached', text: from }, cwd: a.entry.cwd });
    a.viewers.set(c.viewer, { name: from, until: Date.now() + ATTACH_LEASE_MS, teammate });
    for (const ev of now) this.raw.push({ session: c.session, ev, cwd: a.entry.cwd });
    return `attached${this.watchOnly(a.entry)}`;
  }

  /** One viewer leaves (or their lease ran out); the session stops being followed with the last. */
  private drop(id: string, a: Attachment, viewer: string) {
    const v = a.viewers.get(viewer);
    if (!v) return;
    a.viewers.delete(viewer);
    this.raw.push({ session: id, ev: { k: 'left', text: v.name }, cwd: a.entry.cwd });
    if (!a.viewers.size) this.attached.delete(id);
  }

  /**
   * sf attach's real screen (screen.ts): the session's own agent, carried to
   * the viewer until either side leaves. Claude: `claude attach` on its
   * background session (toBackground makes it one where it isn't).
   * Codex: Codex's server for the viewer's own Codex, or `codex resume` in a
   * terminal; it reaches sessions opened in a terminal too, since those run in
   * that server. Returns once it is ready; the screen goes on by itself.
   */
  private async screen(c: Extract<Command, { kind: 'screen' }>, from: string, row: CommandRow): Promise<string> {
    if (!this.opts.channel || !this.opts.native) throw new Rejected('this machine has no real screen to give (sf upgrade, there)');
    if (process.platform === 'win32') throw new Rejected('the real screen is not on Windows machines yet');
    if (this.screens.size >= MAX_SCREENS) throw new Rejected(`${MAX_SCREENS} real screens are open here already (the limit)`);
    if (!/^[0-9a-f]{24}$/.test(c.channel) || Buffer.from(c.key, 'base64').length !== 32) throw new Rejected('a malformed screen request');
    const entry = this.find(c);
    const cwd = entry.cwd && existsSync(entry.cwd) ? entry.cwd : homeDir();
    const binary = this.opts.binaries?.[entry.agent] ?? entry.agent;
    const acct = accountFor(entry.agent, entry.account);
    // The account's folder, as the agent's own resume would have it.
    const env = envWith(ADAPTERS[entry.agent].resume(acct.dir, '').env);
    let args: string[];
    if (entry.agent === 'claude') {
      const id = await this.toBackground(entry, c, acct.dir, cwd, from);
      if (typeof id !== 'string') return ASK_MOVE + id.ask;
      args = ['attach', id];
    } else if (c.mode === 'codex') {
      // Its server must be up for the proxy; this starts sf's own when none listens.
      const link = await connectServer(binary, env, cwd, () => undefined);
      if (!link) throw new Rejected("Codex's server doesn't start there");
      link.close();
      args = ['app-server', 'proxy'];
    } else args = ['resume', entry.nativeId];
    const ch = await this.opts.channel(c.channel).catch((err: Error) => {
      this.opts.log?.(`remote: no screen for ${from}: ${err.message}`);
      throw new Rejected(err.message);
    });
    const pipe = new Pipe(ch, Buffer.from(c.key, 'base64'), 'm');
    const mode = entry.agent === 'codex' && c.mode === 'codex' ? 'codex' : 'pty';
    this.opts.log?.(`remote: ${from} opened the real screen of ${entry.agent} ${entry.nativeId}`);
    const over = serve(pipe, { mode, native: this.opts.native, program: binary, args, env, cwd, cols: c.cols, rows: c.rows });
    this.screens.set(pipe, c.session);
    // Whoever is removed or revoked loses the screen it has open too.
    const check = setInterval(() => void this.stillAllowed(row).catch((err) => {
      // A dropped connection says nothing about the sender.
      if (err instanceof Rejected || refused(err)) pipe.close((err as Error).message);
    }), this.opts.screenCheckMs ?? SCREEN_CHECK_MS);
    void over.then((why) => {
      this.screens.delete(pipe);
      clearInterval(check);
      this.opts.log?.(`remote: the real screen of ${entry.agent} ${entry.nativeId} closed: ${why}`);
    });
    return 'screen';
  }

  /** Throws once the browser or machine that sent this may not any more. */
  private async stillAllowed(row: CommandRow) {
    const trusted = await trustedMachines(this.api, this.keys);
    if (row.sender_browser) await letInBy(this.api, trusted, row.sender_browser);
    else if (!trusted.has(row.sender_machine)) throw new Rejected('that machine was revoked');
  }

  /**
   * The short id `claude attach` takes for a session, which must be in the
   * background: only on its own screen is what the person types a turn of
   * theirs. What goes in through hooks, Claude Code marks as not from the user.
   * A closed session is opened there. One idle in a terminal is closed in it
   * first, only once the person agreed (c.move); until then, `ask` says so.
   */
  private async toBackground(entry: AgentEntry, c: Pick<Extract<Command, { kind: 'screen' }>, 'session' | 'move'>, dir: string, cwd: string, from: string): Promise<string | { ask: string }> {
    const binary = this.opts.binaries?.claude;
    const { bg, open } = await whereIs(dir, entry.nativeId, binary);
    if (bg) return bg.id;
    if (!this.bg()) throw new Rejected('Claude Code there has no background sessions (claude update, there)');
    const key = terminalKey('claude', entry.nativeId);
    if (open) {
      if (!open.terminal) throw new Rejected('it is open in an editor or another program there');
      if (!loadPolicy().terminals) throw new Rejected('it is open in a terminal there, and that machine keeps those to itself (sf remote on, there)');
      if (!open.idle) throw new Rejected('it is at work in a terminal there; once it is done, sf attach can bring its screen here (or type /bg in it)');
      if (!c.move) return { ask: 'it is open in a terminal there' };
    } else if (this.hosted.get(c.session)?.host.alive || openInTerminal(key) || atWorkHere({ open: true }).has(entry.path)) {
      // Not listed, yet something has it open: a second Claude on it would start a copy.
      throw new Rejected('it is running there, but Claude Code does not list it');
    }
    await this.makeRoom(cwd, key);
    if (open) {
      // Loading shell variables and checking the folder can take seconds.
      // A new turn or another process may own the terminal by now.
      const current = (await whereIs(dir, entry.nativeId, binary)).open;
      if (!current?.terminal || current.pid !== open.pid || !current.idle) {
        throw new Rejected('the terminal session changed. Check it before trying sf attach again.');
      }
      const policy = loadPolicy();
      if (!policy.enabled || !policy.terminals) throw new Rejected(TERMINALS_OFF);
      if (!(await closeOpen(open.pid))) throw new Rejected('it did not close in its terminal there');
      removePresence(key);
      this.opts.log?.(`remote: closed claude ${entry.nativeId} in its terminal, to open it in the background for ${from}`);
    }
    // sf's from here on, like a closed session a message resumes (startBg): messages and approvals reach it.
    const owned = readOwner(key) !== undefined;
    writeOwner(key, { session: c.session, dir });
    try {
      const { id } = await bgStart({ dir, cwd, resume: entry.nativeId, binary });
      this.opts.log?.(`remote: opened claude ${entry.nativeId} as background session ${id} for ${from}`);
      return id;
    } catch (err) {
      if (!owned) removeOwner(key);
      throw err;
    }
  }

  /** Why messages can't reach the session now, for the attach result; '' when they can. */
  private watchOnly(e: Entry): string {
    if (this.hosted.get(cloudId(this.self, e.agent, e.account, e.nativeId))?.host.alive) return '';
    const key = terminalKey(e.agent, e.nativeId);
    const mine = Boolean(readOwner(key));
    const term = openInTerminal(key);
    if (term && !loadPolicy().terminals && !mine) return ': watch only, it is open in a terminal there (sf remote on, there, lets messages in)';
    if (term && e.agent === 'codex' && term.state !== 'working') return ': watch only for now, Codex is idle in a terminal there and reads messages only when its next turn starts';
    return '';
  }

  /** Expires leases, follows the transcripts, and lets held messages go once nobody watches. */
  private async followAttached() {
    const now = Date.now();
    for (const [id, a] of this.attached) {
      for (const [v, l] of a.viewers) if (l.until < now) this.drop(id, a, v);
      if (!this.attached.has(id)) continue;
      try {
        for (const ev of a.follower.poll()) this.raw.push({ session: id, ev, cwd: a.entry.cwd });
      } catch (err) {
        this.opts.log?.(`remote: could not read ${a.entry.path}: ${(err as Error).message}`);
      }
    }
    for (const id of [...this.held.keys()]) if (!this.attached.has(id)) await this.release(id);
  }

  /** Holds a message for a session someone is attached to, unless it came through their attach. */
  private hold(c: Extract<RunCommand, { kind: 'send' }>, from: string): string | undefined {
    const a = this.attached.get(c.session);
    if (!a || (c.via && a.viewers.has(c.via))) return undefined;
    const list = this.held.get(c.session) ?? [];
    list.push({ c, from });
    this.held.set(c.session, list);
    this.saveHeld();
    const who = [...new Set([...a.viewers.values()].map((v) => v.name))].join(', ');
    this.raw.push({ session: c.session, ev: { k: 'step', text: `held a message from ${from} until you leave` }, cwd: a.entry.cwd });
    return `held: someone is attached to this session from ${who}; your message goes to it when they leave`;
  }

  private saveHeld() {
    // Only while there are some: the check looks for it, so a run that ended without passing them on is followed by one that does.
    if (!this.held.size) return rmSync(heldFile(), { force: true });
    makeStateDir();
    writeJson(heldFile(), Object.fromEntries(this.held));
  }

  /** Sends what was held for a session, in order, now that nobody is attached. */
  private async release(session: string) {
    const list = this.held.get(session) ?? [];
    this.held.delete(session);
    this.saveHeld();
    for (const m of list) {
      try {
        await this.run(m.c, m.from);
        this.opts.log?.(`remote: passed on a message from ${m.from} held while someone was attached`);
      } catch (err) {
        this.raw.push({ session, ev: { k: 'error', commands: m.c.commands, text: `a message from ${m.from}, held while you were attached, could not be passed on: ${(err as Error).message}` } });
      }
    }
  }

  /** Uploads attached sessions whose turn just ended, so search has it in seconds rather than at the next sync. */
  private async uploadAttached() {
    for (const id of [...this.uploadDue]) {
      this.uploadDue.delete(id);
      const a = this.attached.get(id);
      if (!a || !this.opts.upload) continue;
      try {
        await this.opts.upload(a.entry);
      } catch (err) {
        this.opts.log?.(`remote: could not upload ${a.entry.nativeId} after its turn: ${(err as Error).message}`);
      }
    }
  }

  /** Runs one checked command; returns a short result for the sender. */
  async run(c: RunCommand, from: string): Promise<string> {
    if (c.kind === 'send') {
      const held = this.hold(c, from);
      if (held) return held;
    }
    const h = this.hosted.get(c.session);
    // A background session sf started: reached through its hooks, like a terminal.
    const key = terminalKey(c.agent, c.nativeId);
    const owner = h ? undefined : readOwner(key);
    const mine = owner?.session === c.session ? owner : undefined;
    if (c.kind === 'stop') {
      // Claude Code's own list says whether it runs: a long step leaves its hooks silent for as long.
      if (mine && (await this.stopBg(key, mine.dir))) return 'stopped: claude attach opens it again, and a message resumes it';
      if (mine && openInTerminal(key)) throw new Rejected('Claude Code there does not list it as a running background session, so it may be open in a terminal: stop it there');
      if (!h?.host.alive) throw new Rejected('that session is not running under sf here');
      if (!(await this.stopTurn(h))) throw new Rejected('the agent there did not take the stop; send it again in a moment');
      return 'stopping';
    }
    // A newer sf may know answers this one doesn't. Whatever one means, it is not "allow".
    if (c.kind === 'answer' && !knownDecision(c.decision)) throw new Rejected(UNKNOWN_ANSWER);
    if (h?.hidden && h.hidden.pending === h.host.pending &&
      (c.kind === 'answer' || (c.kind === 'send' && !c.now && h.host.pending.what === 'question'))) {
      throw new Rejected(`sf could not show this prompt: ${LOG_SAYS_WHY}. sf stop interrupts the turn.`);
    }
    // One the person opened has the same hook (sf remote on). A teammate answers only in what sf started.
    if (c.kind === 'answer' && !h && (mine || (c.own && awaitsAnswer(key, c.request)))) {
      if (!mine && !loadPolicy().terminals) throw new Rejected(TERMINALS_OFF);
      if (c.request.startsWith('note-')) throw new Rejected('only the session itself can answer that: open it with sf attach');
      if (!awaitsAnswer(key, c.request)) throw new Rejected('that session is no longer waiting for this answer');
      const question = c.request.startsWith(ASKS) && c.decision !== 'deny';
      if (question && !c.message?.trim()) throw new Rejected(NEEDS_WORDS);
      writeAnswer(key, c.request, { decision: c.decision, message: c.message });
      return c.decision === 'deny' ? 'denied' : question ? 'answered the question' : 'allowed';
    }
    if (c.kind === 'answer') {
      // Codex numbers its requests from the start again after a restart: the moment tells two apart.
      if (!h?.host.alive || h.host.pending?.request !== c.request || (c.asked !== undefined && c.asked !== h.host.asked)) throw new Rejected('that session is no longer waiting for this answer');
      const question = h.host.pending.what === 'question' && c.decision !== 'deny';
      if (question && !c.message?.trim()) throw new Rejected(NEEDS_WORDS);
      h.host.answer(c.request, c.decision, c.message);
      return c.decision === 'deny' ? 'denied' : question ? 'answered the question' : 'allowed';
    }
    // A newer sf may send what this one doesn't know; it is not a message.
    if (c.kind !== 'send') throw new Rejected('this sf does not know that command (sf upgrade, there)');
    const origin: Origin = { from, by: c.by ?? 'agent', commands: c.commands };
    if (h?.host.alive) {
      if (c.now && h.host.state !== 'idle') {
        h.host.interrupt(`${asTurn(c.text, origin)}\n\n(${INTERRUPT_NOTE})`, c.text, c.commands);
        return 'interrupted';
      }
      // Checked before sending: the next request may show after. A question is answered only by what its
      // person typed after it was asked. Anything else is a message like any other, read once it is answered:
      // an agent's or a teammate's "yes" must not pass for the user's, nor one written before the question.
      const question = h.host.pending?.what === 'question';
      const answers = question && c.typed !== undefined && c.typed >= h.host.asked;
      h.host.send(answers ? c.text : asTurn(c.text, origin), c.text, c.commands, answers);
      if (answers) return 'answered the question';
      if (!question) return 'sent';
      return noAnswer(c);
    }
    const entry = this.find(c);
    const claude = entry.agent === 'claude' && this.bg();
    if (claude && c.own && !c.now) {
      const said = await this.asTyped(entry, c, key, Boolean(mine), from);
      if (said) return said;
    }
    let term = openInTerminal(key);
    // Silent for long, or idle with its waiting hook gone (claude stop ends that before it can say so).
    if (claude && (!term || (term.state === 'idle' && waiterGone(key, Date.now() - term.at)))) {
      term = await this.stillOpen(entry, key, from);
    }
    if (term) {
      if (!loadPolicy().terminals && !mine) throw new Rejected(TERMINALS_OFF);
      // As for a session sf hosts, above: a question it asks is answered by what its person typed after it.
      const question = (mine || c.own) && !c.now ? shownQuestion(key) : undefined;
      if (question && this.withheld.has(question.request)) throw new Rejected(`sf could not show this prompt: ${LOG_SAYS_WHY}. sf stop interrupts the turn.`);
      if (question && c.typed !== undefined && c.typed >= question.at) {
        writeAnswer(key, question.request, { decision: 'allow', message: c.text });
        return 'answered the question';
      }
      const now = c.now ? { now: true } : {};
      deliver(key, { session: c.session, agent: entry.agent, account: entry.account, nativeId: entry.nativeId, ...origin, text: c.text, at: new Date().toISOString(), ...now });
      this.opts.log?.(`remote: left a message from ${from} for ${entry.agent} ${entry.nativeId}, open in a terminal${c.now ? ', to interrupt it' : ''}`);
      if (question) return noAnswer(c);
      if (term.state === 'working' && c.now) return 'delivered: the session is working in a terminal there; it stops before its next step to read it (a command already running finishes first)';
      // What a hook passes on is never the user's own word to Claude Code, whoever typed it.
      const worth = `Claude Code takes it as a request, never as the user's approval: if it asks for one, the user gives it in the session itself (${LOCAL ? 'claude attach opens it' : 'sf attach opens it, from any machine'}), or sf send --as-user does, between turns`;
      if (term.state === 'working') return `delivered: the session is working in a terminal there and reads it after its current step${entry.agent === 'claude' ? `. ${worth}` : ''}`;
      if (entry.agent === 'claude' && waiterGone(key, Date.now() - term.at)) return `queued: the session has been idle in a terminal there for so long that sf can't wake it; it reads this when its next turn starts (or once that terminal closes, sf resumes it here). ${worth}`;
      if (entry.agent === 'claude') return `delivered: the session is idle in a terminal there and wakes up for it. ${worth}`;
      return "queued: Codex is idle in a terminal there, and Codex can't be woken from outside; it reads this when its next turn starts (or once that terminal closes, sf resumes it here)";
    }
    if (claude) return (await this.startBg(entry, c.session, c.text, origin), 'started');
    const recent = Date.now() - (this.lastHosted.get(c.session) ?? 0) < 180_000;
    if ((looksRunning(entry.path) || atWorkHere({ open: true }).has(entry.path)) && !recent && !mine) {
      throw new Rejected(`that session was at work on this machine moments ago, and sf can't reach it. If it has closed, send again in 2 minutes. ${NO_HOOKS}`);
    }
    return this.host(entry, c.session, c.text, origin);
  }

  /**
   * Gives a session what its person wrote, or an agent as them, as they would give it at its own screen, so
   * that it is theirs to Claude Code too, and a "yes" approves what the session asked for. For one between turns in the
   * background, or closed, which opens there. One open in a terminal has no screen to type on until it moves
   * (c.move). Undefined when it can't be typed: then its hooks pass it on, and the answer says what that is worth.
   */
  private async asTyped(entry: AgentEntry, c: Extract<RunCommand, { kind: 'send' }>, key: string, mine: boolean, from: string): Promise<string | undefined> {
    const no = (why: string) => {
      if (c.move) throw new Rejected(why);
      this.opts.log?.(`remote: did not type a message from ${from} into ${entry.nativeId}: ${why}`);
      return undefined;
    };
    if (!this.opts.native) return no('this machine has no real screen to give (sf upgrade, there)');
    if (isCommand(c.text)) return no('a message that starts with / or ! is a command in Claude Code: attach to give it one');
    const { dir } = accountFor('claude', entry.account);
    const binary = this.opts.binaries?.claude ?? 'claude';
    const cwd = entry.cwd && existsSync(entry.cwd) ? entry.cwd : homeDir();
    const { bg, open } = await whereIs(dir, entry.nativeId, binary);
    if ((bg?.pid || open) && !mine && !loadPolicy().terminals) return no(TERMINALS_OFF);
    // At work it reads the message after its current step, through its hooks. Waiting on a prompt, Enter would answer that.
    if (bg?.pid && ((bg.status !== 'idle' && bg.status !== 'shell') || bg.waitingFor)) return no('it is at work: send this again when it is done');
    if (open && !c.move) return undefined;
    let id = bg?.id;
    if (!bg?.pid) {
      try {
        if (bg) await this.makeRoom(cwd, key);
        else {
          const there = await this.toBackground(entry, c, dir, cwd, from);
          if (typeof there !== 'string') return undefined;
          id = there;
        }
      } catch (err) {
        if (!(err instanceof Rejected)) throw err;
        return no(err.message);
      }
    }
    // Its hooks say what came of the turn to whoever sent the words, as of a message they pass on themselves.
    const before = () => {
      const now = readPresence(key);
      writePresence(key, { state: now?.state ?? 'idle', replyTo: c.session, commands: [...(now?.commands ?? []), ...(c.commands ?? [])], ...(now?.waits && { waits: now.waits }) });
    };
    const did = await typeIn({ native: this.opts.native, program: binary, id: id!, env: envWith(ADAPTERS.claude.resume(dir, '').env), cwd, words: c.text, transcript: entry.path, before });
    if ('not' in did) return no(did.not);
    this.opts.log?.(`remote: typed a message from ${from} into claude ${entry.nativeId}`);
    return did.taken ? 'typed: the session has it as the user\'s own words' : 'typed: it is on the session\'s screen, but Claude Code has not begun on it; attach to see why';
  }

  /** What the session waits on, for whoever asks (Asked). Redacted like everything else that leaves the machine. */
  private asks(c: Extract<Command, { kind: 'asks' }>): Asked {
    const h = this.hosted.get(c.session);
    const key = terminalKey(c.agent, c.nativeId);
    const entry = this.find(c);
    if (!h && readOwner(key)?.session !== c.session && !loadPolicy().terminals) return null;
    const hook = h ? undefined : shownPrompt(key);
    const pending = h?.host.pending;
    const ev = pending ? { k: 'waiting' as const, ...pending } : hook?.ev;
    if (!ev) return null;
    this.opts.beforeStart?.();
    const [clean] = cleanEvents([ev], h ? h.entry.cwd : hook?.cwd ?? entry.cwd);
    if (clean.k !== 'waiting' || clean.request !== ev.request) throw new Rejected(`sf could not show this prompt: ${LOG_SAYS_WHY}`);
    return { request: clean.request, what: clean.what, text: stripControl(clean.text), ...(h && { asked: h.host.asked }) };
  }

  /**
   * Whether a Claude session whose hooks have gone silent is still running, by
   * Claude Code's own list: resumed then, it would become two, both doing the
   * same work. One idle in the background, where no hook would wake it, is
   * stopped for the caller to resume (undefined, as for a closed one). Any
   * other reads its messages in its next hook. Refused where it has none.
   */
  private async stillOpen(entry: Entry, key: string, from: string) {
    const { dir } = accountFor('claude', entry.account);
    const { bg, open } = await whereIs(dir, entry.nativeId, this.opts.binaries?.claude);
    if (!open && !bg?.pid) return undefined;
    const session = cloudId(this.self, 'claude', entry.account, entry.nativeId);
    if (!loadPolicy().terminals && readOwner(key)?.session !== session) throw new Rejected(TERMINALS_OFF);
    const p = readPresence(key);
    // Resuming a background session preserves its settings, including the absence of hooks.
    if (!p) throw new Rejected(`that session is open on this machine, without sf's hooks. ${NO_HOOKS}`);
    // An interrupted turn can miss Stop and leave a stale "working" marker.
    // Claude's live status is authoritative. Check it again before stopping.
    if (bg?.status === 'idle' && !bg.waitingFor && !p.waits) {
      await this.makeRoom(entry.cwd, key);
      const current = (await whereIs(dir, entry.nativeId, this.opts.binaries?.claude)).bg;
      if (current?.id !== bg.id || current.pid !== bg.pid || current.status !== 'idle' || current.waitingFor ||
        readPresence(key)?.at !== p.at) {
        throw new Rejected('the background session changed. Check sf status before sending again.');
      }
      await bgStop(dir, bg.id, this.opts.binaries?.claude);
      removePresence(key);
      dropGoodbye(key);
      this.opts.log?.(`remote: stopped idle background session ${entry.nativeId}, to resume it with a message from ${from}`);
      return undefined;
    }
    touchPresence(key); // open after all: not asked again for a while
    return p;
  }

  /**
   * Before a session starts here for another machine: not over the limit
   * (hosted ones, and the background sessions sf started that are open; the
   * quietest makes way), and its working folder's .env values readable, or nothing it says could go
   * out redacted.
   */
  private async makeRoom(cwd: string | undefined, replacing?: string) {
    const running = () => this.hosted.size + owned().filter((o) => o.key !== replacing && openInTerminal(o.key)).length;
    while (running() >= loadPolicy().maxSessions) {
      if (!(await this.closeQuietest(replacing))) throw new Rejected(`this machine already runs ${running()} sessions for other machines (the limit), all in use`);
    }
    this.opts.beforeStart?.();
    redactText('', cwd);
  }

  /** Closes the session quiet for longest, which a message opens again. False when each is at work, watched or waited on. */
  private async closeQuietest(replacing?: string): Promise<boolean> {
    const quiet: { at: number; close: () => Promise<boolean> }[] = [];
    for (const [id, h] of this.hosted) {
      if (h.host.state !== 'idle' || h.host.pending || h.host.background || this.watching(id)) continue;
      quiet.push({ at: h.host.lastActive, close: async () => (this.closeHost(id, h), true) });
    }
    for (const o of owned()) {
      const p = openInTerminal(o.key);
      if (o.key === replacing || p?.state !== 'idle' || p.waits || hasMail(o.key) || (o.start && startWaits(o.start)) || this.watching(o.session)) continue;
      quiet.push({ at: o.at, close: () => this.stopBg(o.key, o.dir, o.at) });
    }
    for (const q of quiet.sort((a, b) => a.at - b.at)) if (await q.close()) return true;
    return false;
  }

  /** Whether someone has this session's screen or steps before them. */
  private watching(session: string) {
    return this.attached.has(session) || [...this.screens.values()].includes(session);
  }

  private closeHost(id: string, h: Hosted) {
    h.host.close();
    this.hosted.delete(id);
    this.stateUpdates.set(id, { state: 'idle', at: new Date().toISOString() });
  }

  /**
   * Resumes a Claude session as a background session (claude-bg.ts) with this
   * message; or, without `entry.nativeId`, starts a new one. The message waits
   * for the session's first prompt hook, named by a token in that prompt, so
   * it never goes on a command line.
   */
  private async startBg(entry: Pick<Entry, 'account' | 'nativeId' | 'cwd'>, session: string | undefined, text: string, { from, by, commands }: Origin, name?: string) {
    const acct = accountFor('claude', entry.account);
    const cwd = entry.cwd && existsSync(entry.cwd) ? entry.cwd : homeDir();
    const key = entry.nativeId ? terminalKey('claude', entry.nativeId) : undefined;
    await this.makeRoom(cwd, key);
    const token = randomBytes(8).toString('hex');
    const at = new Date().toISOString();
    leaveStart(token, { machine: this.self, account: acct.name, message: { session, agent: 'claude', account: acct.name, nativeId: entry.nativeId || undefined, from, by, commands, text, at } });
    const owned = key !== undefined && readOwner(key) !== undefined;
    if (session && key) writeOwner(key, { session, dir: acct.dir });
    let bg;
    try {
      bg = await bgStart({ dir: acct.dir, cwd, token, by, name: entry.nativeId ? undefined : name, resume: entry.nativeId || undefined, binary: this.opts.binaries?.claude });
    } catch (err) {
      takeStart(token);
      if (key && !owned) removeOwner(key); // it never became sf's
      throw err;
    }
    const nativeId = bg.sessionId;
    const id = session ?? cloudId(this.self, 'claude', acct.name, nativeId);
    writeOwner(terminalKey('claude', nativeId), { session: id, dir: acct.dir, start: token });
    this.lastHosted.set(id, Date.now());
    this.stateUpdates.set(id, { state: 'running', at });
    this.opts.log?.(`remote: ${session ? 'resumed' : 'started'} claude/${acct.name} ${nativeId} as background session ${bg.id} for ${from}`);
    return { nativeId, cwd, account: acct.name, session: id };
  }

  /**
   * claude stop: the session ends, its conversation stays. False, and nothing
   * done, when it isn't running in the background: a person opened it in a
   * terminal (claude --resume), which is theirs to close.
   */
  private async stopBg(key: string, dir: string | undefined, quietSince?: number): Promise<boolean> {
    const o = readOwner(key);
    const nativeId = key.replace(/^claude-/, '');
    const acct = dir ?? accountFor('claude').dir;
    const bg = (await bgList(acct, this.opts.binaries?.claude)).find((s) => s.sessionId === nativeId && s.pid);
    if (!bg?.pid) return false;
    // The person can start a turn while claude agents is running. Only an
    // explicit stop may interrupt work or a pending permission prompt. Claude
    // also says busy while what the last turn left running goes on (waits).
    const p = openInTerminal(key);
    if (quietSince !== undefined) {
      if (bg.waitingFor || (bg.status !== 'idle' && !p?.waits)) return false;
      // Busy could also be a turn that starts right now: its hook says so in a moment.
      if (bg.status !== 'idle') await new Promise((r) => setTimeout(r, 2000));
      if (hasMail(key) || readOwner(key)?.at !== quietSince || openInTerminal(key)?.state !== 'idle') return false;
    }
    await bgStop(acct, bg.id, this.opts.binaries?.claude);
    // Its hooks went with it; without its presence, the next message resumes it at once.
    removePresence(key);
    if (o) {
      this.raw.push({ session: o.session, ev: { k: 'ended', text: 'stopped' } });
      this.stateUpdates.set(o.session, { state: 'idle', at: new Date().toISOString() });
    }
    return true;
  }

  /** Resumes a session here and sends it a message; without one, only follows it (after sf restarted). */
  private async host(entry: AgentEntry, session: string, text: string | undefined, { from, by, commands }: Origin): Promise<string> {
    const acct = accountFor(entry.agent, entry.account);
    await this.makeRoom(entry.cwd);
    const host = startHost({
      agent: entry.agent,
      dir: acct.dir,
      nativeId: entry.nativeId,
      cwd: entry.cwd,
      binary: this.opts.binaries?.[entry.agent],
      server: this.opts.codexServer,
      resumedCommands: text === undefined ? commands : undefined,
      onEvent: (ev) => this.raw.push({ session, ev, cwd: entry.cwd }),
      onState: (s) => this.state(session, s),
    });
    this.hosted.set(session, { host, entry, session });
    this.lastHosted.set(session, Date.now());
    this.opts.log?.(`remote: hosting ${entry.agent}/${entry.account} ${entry.nativeId} for ${from}`);
    if (text !== undefined) host.send(asTurn(text, { from, by }), text, commands);
    return 'started';
  }

  /**
   * Passes on what the hooks of terminal sessions left (a message arrived, the
   * reply), and resumes here any session that closed before it took its messages.
   */
  async relayTerminals() {
    const out = takeOutbox().filter(({ file }) => !this.relayed.has(file));
    if (out.length) {
      // Redacted with your shell's secrets, like everything else that leaves the machine; else kept for later.
      try {
        this.opts.beforeStart?.();
      } catch (err) {
        this.opts.log?.(`remote: ${(err as Error).message}`);
        return;
      }
      for (const { file, out: o } of out) {
        for (const ev of o.events) {
          this.raw.push({ session: o.session, ev, cwd: o.cwd });
          if (ev.k === 'user' || ev.k === 'answered' || ev.k === 'background') this.stateUpdates.set(o.session, { state: 'running', at: new Date().toISOString() });
          if (ev.k === 'waiting') this.stateUpdates.set(o.session, { state: 'waiting', at: new Date().toISOString() });
          if (ev.k === 'done' || ev.k === 'ended') this.stateUpdates.set(o.session, { state: 'idle', at: new Date().toISOString() });
        }
        this.relayed.add(file);
      }
    }
    for (const key of strandedInboxes()) {
      const msgs = takeInbox(key);
      const m = msgs.at(-1);
      if (!m) continue;
      const text = msgs.map((x) => x.text).join('\n\n');
      // Several go in as one, said to be the person's only if they wrote them all.
      const origin: Origin = { from: m.from, commands: msgs.flatMap((x) => x.commands ?? []), by: msgs.every((x) => x.by === m.by) ? m.by : 'agent' };
      try {
        if (!loadPolicy().enabled) throw new Error(TURNED_OFF);
        const entry = this.find({ kind: 'send', session: m.session, agent: m.agent, account: m.account, nativeId: m.nativeId, text });
        const claude = entry.agent === 'claude' && this.bg();
        if (claude && (await this.stillOpen(entry, key, m.from))) {
          for (const x of msgs) deliver(key, x);
          continue;
        }
        this.opts.log?.(`remote: ${m.agent} ${m.nativeId} closed before it read its messages; resuming it here`);
        if (claude) await this.startBg(entry, m.session, text, origin);
        else await this.host(entry, m.session, text, origin);
      } catch (err) {
        this.opts.log?.(`remote: could not resume ${m.agent} ${m.nativeId} for its messages: ${(err as Error).message}`);
        this.raw.push({ session: m.session, ev: { k: 'error', commands: origin.commands, text: `the session did not read your message, and sf could not resume it: ${(err as Error).message}` } });
      }
    }
  }

  /** Starts a new session, with this machine's own settings and permissions. */
  private async begin(c: Extract<Command, { kind: 'start' }>, from: string): Promise<Started> {
    if (!loadPolicy().start) throw new Rejected('this machine does not let other machines start sessions (sf remote on, there, allows it)');
    const origin: Origin = { from, by: c.by ?? 'agent' };
    const sessions = this.opts.sessions?.() ?? listSessions();
    const cwd = resolveDir(c.dir, sessions);
    const acct = accountFor(c.agent, c.account);
    // Named only by the sender (an agent names it after the task). Never after the message: Claude takes a name
    // on its command line, which other users of this machine can read, and the message is kept off it.
    const name = typeof c.name === 'string' && c.name.trim() ? topicName(c.name, 80) : undefined;
    if (c.agent === 'claude' && this.bg()) {
      const r = await this.startBg({ account: acct.name, nativeId: '', cwd }, undefined, c.text, origin, name);
      this.fresh.add(r.session);
      return { account: r.account, nativeId: r.nativeId, cwd: r.cwd };
    }
    await this.makeRoom(cwd);
    let session = '';
    let problem = '';
    const host = startHost({
      agent: c.agent,
      dir: acct.dir,
      nativeId: uuidv4(),
      fresh: true,
      name,
      cwd,
      binary: this.opts.binaries?.[c.agent],
      server: this.opts.codexServer,
      // Until the agent has opened the session there is nowhere to report to but the result.
      onEvent: (ev) => (session ? this.raw.push({ session, ev, cwd }) : ev.k === 'error' && (problem ||= ev.text)),
      onState: (s) => session && this.state(session, s),
    });
    let timer: NodeJS.Timeout | undefined;
    let nativeId: string;
    try {
      nativeId = await Promise.race([host.opened(), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${c.agent} did not start in time`)), OPEN_TIMEOUT_MS)))]);
    } catch (err) {
      if (host.alive) host.close();
      throw new Error(redactText(problem || (err as Error).message, cwd));
    } finally {
      clearTimeout(timer);
    }
    session = cloudId(this.self, c.agent, acct.name, nativeId);
    const now = new Date().toISOString();
    const entry: AgentEntry = { id: '', agent: c.agent, account: acct.name, nativeId, cwd, path: '', sizeBytes: 0, updatedAt: now };
    this.hosted.set(session, { host, entry, session });
    this.lastHosted.set(session, Date.now());
    this.fresh.add(session);
    this.opts.log?.(`remote: started ${c.agent}/${acct.name} ${nativeId} in ${cwd} for ${from}`);
    host.send(asTurn(c.text, origin), c.text);
    return { account: acct.name, nativeId, cwd };
  }

  /** Starts an agent's sign-in here and answers with the link the person opens. */
  private async login(c: Extract<Command, { kind: 'login' }>, from: string, browser?: string): Promise<LoginStarted> {
    // Taken with remote control off, so whatever a trusted machine sends gets here: an account of
    // anything but an agent sf knows would break every list of accounts on this machine.
    if (!AGENTS.includes(c.agent)) throw new Rejected(`sf signs in ${AGENTS.join(' and ')} only`);
    const known = listAccounts().some((a) => a.agent === c.agent && (c.account ? a.name === c.account : true));
    if (c.add && !c.account) throw new Rejected('give the new account a name');
    const acct = c.add && !known ? addAccount(c.agent, c.account!) : accountFor(c.agent, c.account);
    this.opts.beforeStart?.();
    let prompt;
    try {
      prompt = await this.logins.start(acct);
    } catch (err) {
      throw new Error(redactText((err as Error).message));
    }
    const login = `login-${uuidv4()}`;
    this.loginIds.set(`${acct.agent}/${acct.name}`, { login, browser });
    this.opts.log?.(`remote: started a ${acct.agent} sign-in for ${acct.name} for ${from}`);
    return { login, agent: acct.agent, account: acct.name, ...prompt };
  }

  private loginCode(c: Extract<Command, { kind: 'login-code' }>, from: string): string {
    const acct = accountFor(c.agent, c.account);
    if (!this.logins.feed(acct.agent, acct.name, c.code)) {
      throw new Rejected(`no ${acct.agent} sign-in for ${acct.name} is waiting for a code here; start one with sf accounts login ${acct.agent} ${acct.name} --on <this machine>`);
    }
    this.opts.log?.(`remote: passed ${from}'s sign-in code to ${acct.agent}/${acct.name}`);
    return 'passed the code on; sf replies shows whether the sign-in worked';
  }

  /** sf accounts rename and rm, for another machine. */
  private async account(c: Extract<Command, { kind: 'account' }>, from: string): Promise<string> {
    const { agent, name } = accountFor(c.agent, c.account);
    const text = c.to === undefined ? dropAccount(agent, name) : moveAccount(agent, name, c.to);
    this.opts.log?.(`remote: ${text} Asked by ${from}`);
    await this.opts.report?.().catch((err) => this.opts.log?.(`accounts: ${(err as Error).message}`));
    return text;
  }

  /**
   * Updates sf here for another machine. The update runs as its own process
   * (sf upgrade, which can replace this very code) and posts how it ended on
   * the id answered now; this process stays until it has, because the
   * scheduler ends what is left of a run once the run itself is over.
   */
  private upgrade(from: string): UpgradeStarted {
    if (this.upgrading) throw new Rejected('sf is already being updated on this machine');
    const id = `upgrade-${uuidv4()}`;
    this.opts.log?.(`remote: updating sf, asked by ${from}`);
    const run = this.opts.upgrade ?? startUpgrade;
    this.upgrading = run(id)
      .then((code) => {
        // 0: it posted how it went; anything else: it stopped before it could, unless
        // it posted and was then stopped with this run (an update that reloads the service).
        const posted = takePosted(id);
        if (code !== 0 && !posted) this.outbox.push(sealEvent(this.keys, this.dk, this.self, id, { k: 'error', text: `sf upgrade stopped (exit code ${code}); ${LOG_SAYS_WHY}` }));
      })
      .catch((err) => void this.outbox.push(sealEvent(this.keys, this.dk, this.self, id, { k: 'error', text: `could not run sf upgrade: ${(err as Error).message}` })))
      .finally(() => {
        this.upgrading = undefined;
        this.upgraded = true;
      });
    return { upgrade: id };
  }

  /**
   * A teammate's command is taken only for what this machine agreed to itself
   * (remote.json), whatever the database lets through: that is a sign-in's to
   * change, and this machine's yes is not.
   */
  private agreed(s: Sender, kind: Command['kind']) {
    // What the database offers now is not what the yes was for: it is over, and is not asked about again.
    keepOffer(s.offer);
    const no = teamRefusal(loadPolicy(), s.team, s.offer, kind);
    if (no) throw new Rejected(no);
  }

  /**
   * sf team put machine or rm machine, run on another of this person's
   * machines: what this machine takes from a team's members from now on. It
   * came the way their own commands do (content key, device signature), which
   * is what makes it this machine's own yes.
   */
  private team(c: Extract<Command, { kind: 'team' }>, from: string): string {
    const team = c.team === undefined ? undefined : teamConsent(c.team);
    if (c.team !== undefined && !(team?.commands || team?.start)) throw new Rejected('that names no team and nothing its members may do here');
    savePolicy({ team });
    const text = team ? `members of ${team.name} with the grant may ${teamLets(team)}` : 'teammates can send nothing to this machine';
    this.opts.log?.(`remote: ${text}, says ${from}`);
    return text;
  }

  /**
   * The yes this machine gave a team answers one offer of its row in the
   * database. Once the row holds another, or none (the machine was taken out
   * of the team in the web app, or from a machine that could not tell this
   * one), the yes is dropped. Asked only while there is one.
   */
  private async checkOffer() {
    if (Date.now() - this.offerAt < OFFER_CHECK_MS) return;
    this.offerAt = Date.now();
    if (!loadPolicy().team) return;
    try {
      const { machines: [me] } = await this.api.call('machines', { whose: 'all', ids: [this.self], fields: ['team_offer'] });
      keepOffer(me?.team_offer);
    } catch (err) {
      // Nothing is taken on the strength of this: a command is checked against the offer when it comes.
      this.opts.log?.(`remote: could not ask whether this machine is still offered to its team: ${(err as Error).message}`);
    }
  }

  /** Reports how a sign-in ended to whoever started it, and the account's new state to everyone. */
  private async loginEnded(end: LoginEnd) {
    const key = `${end.acct.agent}/${end.acct.name}`;
    const asked = this.loginIds.get(key);
    this.loginIds.delete(key);
    if (!asked) return;
    let ev: LiveEvent;
    if (end.ok) {
      const st = await checkAccount(end.acct, this.opts.binaries).catch(() => undefined);
      const who = st?.email ? ` as ${st.email}` : '';
      ev = st && st.state !== 'signed-in' ? { k: 'error', text: `the sign-in finished, but ${key} still says it is ${st.state}` } : { k: 'done', text: `${key} is signed in${who}` };
    } else {
      ev = { k: 'error', text: `the ${end.acct.agent} sign-in for ${end.acct.name} did not work: ${end.detail}` };
    }
    this.opts.log?.(`remote: sign-in for ${key} ${end.ok ? 'finished' : 'failed'}`);
    const clean = cleanEvents([ev])[0];
    this.outbox.push(asked.browser ? sealBrowserEvent(this.keys, asked.browser, this.self, asked.login, clean) : sealEvent(this.keys, this.dk, this.self, asked.login, clean));
    await this.opts.report?.().catch((err) => this.opts.log?.(`accounts: ${(err as Error).message}`));
  }

  /** Uploads new sessions as soon as they are on disk, instead of at the next sync, so they can be listed and approved. */
  private async uploadFresh() {
    if (!this.fresh.size || Date.now() - this.freshAt < (this.opts.sessions ? 0 : FRESH_RETRY_MS)) return;
    this.freshAt = Date.now();
    const all = this.opts.sessions?.() ?? listSessions();
    for (const e of all) {
      const id = cloudId(this.self, e.agent, e.account, e.nativeId);
      if (!this.fresh.has(id)) continue;
      try {
        if (await (this.opts.upload?.(e) ?? true)) this.fresh.delete(id);
      } catch (err) {
        this.opts.log?.(`remote: could not upload the new session yet: ${(err as Error).message}`);
      }
    }
  }

  /** Redacts the waiting events, like everything else that leaves the machine, one run per folder. */
  private sealRaw() {
    // Only the live host owns these prompts. A different request can reuse an
    // agent's id, so retry by object identity and never replay a settled one.
    const retries = new Set<LiveEvent>();
    for (const h of this.hosted.values()) {
      if (!h.hidden) continue;
      const { pending, retryAt } = h.hidden;
      if (h.host.pending !== pending || !h.host.alive) {
        h.hidden = undefined;
        continue;
      }
      if (Date.now() < retryAt || this.raw.some((r) => r.session === h.session && r.ev.k === 'waiting')) continue;
      const ev: LiveEvent = { k: 'waiting', ...pending, commands: h.host.activeCommands };
      retries.add(ev);
      this.raw.push({ session: h.session, ev, cwd: h.entry.cwd });
    }
    const raw = this.raw.splice(0);
    for (const cwd of new Set(raw.map((r) => r.cwd))) {
      const group = raw.filter((r) => r.cwd === cwd);
      const clean = cleanEvents(group.map((r) => r.ev), cwd);
      group.forEach((r, i) => {
        const c = clean[i];
        if (r.ev.k === 'waiting' && c.k === 'waiting') {
          const h = this.hosted.get(r.session);
          const pending = h?.host.pending;
          if (h && pending && pending.request === r.ev.request) {
            if (c.request === r.ev.request) {
              // Refresh state_at so polling inboxes also notice the recovered prompt.
              if (retries.has(r.ev)) this.state(r.session, 'waiting');
              h.hidden = undefined;
            } else {
              const delay = h.hidden?.pending === pending ? Math.min(h.hidden.delay * 2, 30_000) : 2000;
              h.hidden = { pending, retryAt: Date.now() + delay, delay };
              if (retries.has(r.ev)) return; // one notice per failure, not one per poll
              c.text = WITHHELD;
            }
          } else if (c.request === r.ev.request) this.withheld.delete(c.request);
          else {
            // Its hook waits on its own, whatever becomes of this process, so it does the asking again.
            const key = owned().find((o) => o.session === r.session)?.key;
            if (key && awaitsAnswer(key, r.ev.request)) {
              writeAnswer(key, r.ev.request, { decision: 'again' });
              if (this.withheld.has(r.ev.request)) return;
              this.withheld.add(r.ev.request);
              c.text = WITHHELD;
            }
          }
        }
        this.outbox.push(sealEvent(this.keys, this.dk, this.self, r.session, c));
        this.forWatchers(r.session, c);
        if ((c.k === 'done' || c.k === 'background') && this.attached.has(r.session)) this.uploadDue.add(r.session);
        if (c.k === 'waiting') this.opts.log?.(`remote: ${r.session.slice(0, 8)} waiting: ${oneLine(c.text, 80)}`);
      });
    }
  }

  private state(session: string, s: HostState) {
    // Idle with something left running that will wake it: still at work.
    const state = s === 'ended' ? 'idle' : s === 'idle' && this.hosted.get(session)?.host.background ? 'running' : s;
    this.stateUpdates.set(session, { state, at: new Date().toISOString() });
    this.lastHosted.set(session, Date.now());
    if (s === 'ended' || s === 'error') this.hosted.delete(session);
  }

  /** Tells the sender of a message that its session started without ever taking it. */
  private lostStarts() {
    for (const { token, start } of takeLostStarts()) {
      const { message: m } = start;
      const session = m.session ?? owned().find((o) => o.start === token)?.session;
      this.opts.log?.(`remote: no session took the message from ${m.from} it was started with`);
      if (!session) continue;
      this.raw.push({ session, ev: { k: 'error', commands: m.commands, text: "the session did not read your message: Claude Code could not run it (claude agents there says why), or sf's hooks did not run in it (sf remote on there puts them in). Then send it again" } });
      this.stateUpdates.set(session, { state: 'idle', at: new Date().toISOString() });
    }
  }

  private async closeIdle() {
    this.lostStarts();
    // Background sessions sf started stop after the same quiet time; claude attach or a message brings one back.
    for (const o of owned()) {
      const p = openInTerminal(o.key);
      if (!p) {
        // Closed a day ago or more: nothing left to report to.
        if (Date.now() - o.at > 24 * 3600_000 && !hasMail(o.key)) removeOwner(o.key);
        continue;
      }
      if (p.state !== 'idle' || hasMail(o.key) || this.watching(o.session) || Date.now() - o.at <= (p.waits ? WAITS_CLOSE_MS : IDLE_CLOSE_MS)) continue;
      try {
        if (await this.stopBg(o.key, o.dir, o.at)) this.opts.log?.(`remote: stopped background session ${o.key} after ${Math.round((Date.now() - o.at) / 60_000)} quiet minutes`);
        else touchOwner(o.key); // not one to stop: asked again after another quiet time
      } catch (err) {
        this.opts.log?.(`remote: could not stop background session ${o.key}: ${(err as Error).message}`);
      }
    }
    for (const [id, h] of this.hosted) {
      if (!h.host.alive) {
        this.hosted.delete(id);
        continue;
      }
      if (h.host.state === 'idle' && !h.host.pending && !this.watching(id) && Date.now() - h.host.lastActive > (h.host.background ? WAITS_CLOSE_MS : IDLE_CLOSE_MS)) {
        this.closeHost(id, h);
      }
    }
  }

  /** Sends queued events and state changes; keeps them for the next tick if the provider is unreachable. */
  async flush() {
    this.sealRaw();
    if (this.outbox.length) {
      const relayed = [...this.relayed];
      // A request for each reader: the provider refuses copies for a teammate who left, which must not hold up the rest.
      for (const reader of new Set(this.outbox.map((r) => r.reader))) {
        const rows = this.outbox.filter((r) => r.reader === reader);
        try {
          for (const events of inParts(rows)) await this.api.call('live_send', { events });
        } catch (err) {
          if (!reader || !refused(err)) throw err;
          this.opts.log?.(`remote: a teammate no longer gets a session's events: ${(err as Error).message}`);
          for (const list of this.watchers.values()) for (const [m, w] of list) if (w.owner === reader) list.delete(m);
        }
        this.outbox = this.outbox.filter((r) => !rows.includes(r));
      }
      for (const file of relayed) {
        rmSync(file, { force: true });
        this.relayed.delete(file);
      }
    }
    if (this.stateUpdates.size) {
      const sending = [...this.stateUpdates].filter(([id]) => !this.fresh.has(id)); // those have no row to put it on yet
      saveLocalStates(Object.fromEntries(sending));
      for (let i = 0; i < sending.length; i += 50) {
        const part = sending.slice(i, i + 50);
        await this.api.call('sessions_save', { sessions: part.map(([id, st]) => ({ id, state: st.state, state_at: st.at, host_machine: this.self })) });
        // Unless it changed again while that was on its way.
        for (const [id, st] of part) if (this.stateUpdates.get(id) === st) this.stateUpdates.delete(id);
      }
    }
  }

  /**
   * sf remote off stops at once what other machines have going here: sessions
   * sf hosts, viewers, real screens, and messages not passed on yet. Updates
   * and sign-ins need no consent, so they go on. Claude's background sessions
   * need nothing from here: the command itself stops them (switch.ts).
   */
  private async turnedOff() {
    // Leaving Codex's own server doesn't end the turn there, so turns are stopped first.
    // One that doesn't stop yet is kept, and stopped on the next round.
    const going = new Set<Hosted>();
    await Promise.all([...this.hosted.values()].map(async (h) => {
      if (h.host.alive && h.host.state !== 'idle' && !(await this.stopTurn(h))) going.add(h);
    }));
    this.closeHosted(false, going);
    for (const pipe of this.screens.keys()) pipe.close(TURNED_OFF);
    for (const [id, a] of this.attached) for (const viewer of a.viewers.keys()) this.drop(id, a, viewer);
    for (const [session, list] of this.held) {
      for (const m of list) this.raw.push({ session, ev: { k: 'error', commands: m.c.commands, text: `a message from ${m.from} was not passed on: ${TURNED_OFF}` } });
    }
    if (this.held.size) {
      this.held.clear();
      this.saveHeld();
    }
  }

  /** Whether the agent took the stop, within STOP_MS. */
  private async stopTurn(h: Hosted): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), STOP_MS)));
    return Promise.race([h.host.stop(), late]).finally(() => clearTimeout(timer));
  }

  /** Ends everything, for daemon shutdown. */
  closeAll() {
    this.logins.closeAll();
    this.closeHosted();
  }

  /** Ends every hosted session cleanly, but for those in `except`. */
  private closeHosted(resume = true, except = new Set<Hosted>()) {
    const at = new Date().toISOString();
    const left: Detached[] = [];
    for (const [id, h] of this.hosted) {
      if (except.has(h)) continue;
      this.hosted.delete(id);
      const alive = h.host.alive;
      const continuing = resume && alive && h.host.detached && h.host.state !== 'idle';
      if (continuing) {
        // Its turn goes on in the agent's own server: the next run follows it again.
        left.push({ commands: h.host.activeCommands, session: id, agent: h.entry.agent, account: h.entry.account, nativeId: h.entry.nativeId });
      }
      // Report unsent turns before the session-wide end so a waiting
      // sender sees the failure even when following live.
      h.host.close();
      if (alive && !continuing) {
        this.raw.push({ session: id, ev: { k: 'ended' }, cwd: h.entry.cwd });
        this.stateUpdates.set(id, { state: 'idle', at });
      }
    }
    if (left.length) {
      makeStateDir();
      writeJson(detachedFile(), left);
    }
  }

  /**
   * Follows again the sessions whose turns went on in the agent's own server
   * while sf was not running, once: their events and any approval waiting
   * come through as if sf had never left.
   */
  private async reattach() {
    if (this.reattached) return;
    this.reattached = true;
    let left: Detached[] = [];
    try {
      left = JSON.parse(readFileSync(detachedFile(), 'utf8'));
    } catch {
      return;
    }
    rmSync(detachedFile(), { force: true });
    for (const d of left) {
      if (this.hosted.has(d.session)) continue;
      try {
        const entry = this.find({ kind: 'send', text: '', ...d });
        await this.host(entry, d.session, undefined, { from: 'its earlier run', by: 'agent', commands: d.commands ?? [] });
      } catch (err) {
        this.raw.push({ session: d.session, ev: { k: 'error', commands: d.commands, text: 'Could not follow this session after a restart. Check sf status.' } });
        this.opts.log?.(`remote: could not follow ${d.agent} ${d.nativeId} again: ${(err as Error).message}`);
      }
    }
  }
}

const WITHHELD = `${REDACTION_FAILED} sf will retry. Use sf stop to interrupt this turn.`;

/**
 * Events with their text redacted, in one call. If redaction fails, the text
 * is not sent: the event goes out saying so instead.
 */
function cleanEvents(events: LiveEvent[], cwd?: string): LiveEvent[] {
  // Every text an event carries: its text, and a step's detail (a command, a diff).
  const fields = ['text', 'detail'] as const;
  const texts: string[] = [];
  for (const ev of events) for (const f of fields) if (typeof (ev as any)[f] === 'string') texts.push((ev as any)[f]);
  let clean: string[];
  let failed = false;
  try {
    clean = redact(texts, { cwd });
  } catch (err) {
    // Isolate bad records. A folder or helper failure affects every record.
    if (events.length > 1 && !(err instanceof RedactionUnavailable)) return events.flatMap((ev) => cleanEvents([ev], cwd));
    failed = true;
    clean = texts.map(() => REDACTION_FAILED);
  }
  let i = 0;
  return events.map((ev) => {
    const out: any = { ...ev };
    // An instruction we couldn't show must never carry an actionable approval.
    if (failed && out.k === 'waiting') out.request = hiddenRequest(out.request);
    for (const f of fields) if (typeof out[f] === 'string') out[f] = clean[i++];
    if (out.k === 'tool') out.text = oneLine(out.text, 220);
    // What it asks to run: every field on a line, cut only now that it is redacted.
    if (out.k === 'waiting' && out.what === 'approval') out.text = shortRequest(out.text);
    if (out.k === 'background') out.text = oneLine(out.text, 1000);
    if (out.k === 'error') out.text = oneLine(out.text, 500);
    return out as LiveEvent;
  });
}
