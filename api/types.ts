/**
 * The sf API: what sf asks of a provider, and what it gets back. A provider is a server at an address that
 * answers these operations; sf knows it by the address alone. openapi.json is the contract, for whoever writes
 * a provider in any language. These are the same shapes for sf's own code, written by hand and held to that
 * file by api/test/types.test.ts, so a change goes in both.
 *
 * A call is POST <base>/<operation> with JSON in and out. What an operation means never changes: something new
 * is a new optional field, or a new operation, and both sides leave out of account what they don't know.
 */

/** Chosen by whoever makes the row, so that a call sent again changes nothing. 1 to 200 characters. */
export type Id = string;
/** RFC 3339, in UTC. */
export type Time = string;
/** Which state of a row someone read. Sent back with a change: if the row has another by then, the answer is conflict. */
export type Revision = string;
/** Where the next part of a long answer starts. Only the provider knows what is in it. */
export type Next = string;
/** A JSON object that sf keeps or shows as it is. */
export type Doc = Record<string, unknown>;

// ---- Finding a provider ----

/** GET <address>/.well-known/session-foundry.json, which needs no sign-in. */
export interface Discovery {
  /** The version of this API: 1. */
  api: number;
  /** The provider's short name, for sf doctor to show. sf decides nothing by it. */
  provider: string;
  /** The package that sets this provider up, for messages about updating it. Left out by one that its people don't set up themselves. */
  package?: string;
  /** That package's version. */
  version: string;
  /**
   * Answers every operation in `operations`: the call goes to `base` with the operation's name put right after it, so
   * it ends in / or in what stands before the name (.../rpc/sf_api_). On the site of the address.
   */
  base: string;
  operations: string[];
  /** Shorter ways to some of the operations, for someone who is signed in. A long-lived token (trust_token) is taken at `base` alone. */
  routes?: Route[];
}
export interface Route {
  /** As the base above, and on the site of the address too: sf sends its token nowhere else. */
  base: string;
  /** Sent with each call that goes this way, such as a public key. */
  headers?: Record<string, string>;
  operations: string[];
}

/** The body of every answer that is no success. */
export interface ApiError {
  code: 'invalid' | 'signed_out' | 'denied' | 'not_found' | 'conflict' | 'too_large' | 'moved' | 'busy' | 'unsupported';
  /** What happened and what to do next, in plain words: people read it as it is. */
  message: string;
}

// ---- Signing in ----

/**
 * Sends the person a one-time code. An address that may not sign in is denied.
 * For a page, that a browser comes back to: `redirect` is the page's address and `challenge` its PKCE challenge (S256).
 * With `with` (google, github, ...) in place of an email, the answer is the address to send the person to.
 */
export interface LoginStartIn { email?: string; with?: string; redirect?: string; challenge?: string }
export interface LoginStartOut { url?: string }
/** With `email`, `code` is what the person typed: the code, or the link the email had in its place. With `ticket`, what pair_claim gave. With `verifier`, `code` is what came back to the page. */
export interface LoginFinishIn { email?: string; code?: string; ticket?: string; verifier?: string }
export interface SignIn {
  access_token: string;
  /** Works once: login_renew gives the next one. */
  renew_token: string;
  /** When the access token runs out. */
  expires: Time;
  person: Person;
}
export interface Person { id: Id; email?: string }
export interface LoginRenewIn { renew_token: string }
/** `others`: every other sign-in of this person, and not this one. Without it, this one. */
export interface LogoutIn { others?: boolean }
export interface LogoutOut {}

// ---- The key ----

/** The key for remote control, locked with the recovery code. The provider never has what opens it. */
export interface Keyring { by_recovery: Doc; created_at: Time; rotated_at?: Time | null; revision: Revision }
export interface KeyringShowIn {}
export interface KeyringShowOut { keyring: Keyring | null }
/** Without `revision` it is the first: conflict if there is one already. Nothing removes a keyring. */
export interface KeyringSaveIn { by_recovery: Doc; revision?: Revision }
export interface KeyringSaveOut { revision: Revision }

// ---- Machines ----

export interface Machine {
  id: Id;
  owner_id?: Id;
  name?: string;
  /** The machine's own mark on its name, which the others check before they use it. */
  name_tag?: string | null;
  platform?: string;
  /** By the provider's clock. */
  last_seen?: Time;
  revoked_at?: Time | null;
  device_key?: string | null;
  device_key_tag?: string | null;
  seal_key?: string | null;
  cpus?: number | null;
  load1?: number | null;
  mem_free_pct?: number | null;
  load_at?: Time | null;
  /** Encrypted by the machine. */
  accounts?: string | null;
  accounts_at?: Time | null;
  team_id?: Id | null;
  team_commands?: boolean;
  team_start?: boolean;
  /** New with every change to the three before it. */
  team_offer?: Id | null;
  revision?: Revision;
}
export interface MachinesIn {
  ids?: Id[];
  /** 'mine' unless said. 'others': those that teams show the caller. */
  whose?: 'mine' | 'others' | 'all';
  /** Only these fields of each, besides its id: a list is asked for often. */
  fields?: string[];
  next?: Next;
}
export interface MachinesOut { machines: Machine[]; next?: Next }
/** Adds a machine or changes the fields given. A machine that was removed stays so: denied. With `revision`, a stale change is a conflict. */
export interface MachinesSaveIn {
  id: Id;
  name?: string;
  name_tag?: string | null;
  platform?: string;
  device_key?: string | null;
  device_key_tag?: string | null;
  seal_key?: string | null;
  accounts?: string | null;
  revision?: Revision;
}
export interface MachinesSaveOut { revision: Revision }
/** Removes a machine for good and ends every other sign-in of the person, since none says which machine it is on. */
export interface MachinesRmIn { id: Id }
export interface MachinesRmOut {}

/** The one call of a machine where nothing happens. */
export interface BeatIn {
  machine: Id;
  /** When the heartbeat is due (every 5 minutes): the machine was seen now, and is this busy. */
  load?: Load;
  /** How far running sessions are, for those where it changed. */
  progress?: Progress[];
}
export interface Load { cpus?: number | null; load1?: number | null; mem_free_pct?: number | null }
/** A field that is left out stays as it was; null empties it. */
export interface Progress { id: Id; progress?: string | null; progress_at?: Time | null }
/** `waiting`: a command is there to take. */
export interface BeatOut { now: Time; waiting: boolean }

// ---- Sessions ----

/** A session's record, without what was said in it. A list may leave out a field that is empty. */
export interface Session {
  id: Id;
  owner_id?: Id;
  machine_id?: Id;
  agent?: string;
  account?: string;
  native_id?: string;
  /** What sf wrote of it (title, folder, branch), redacted. */
  meta?: string;
  /** How much of it is up. Left out by a writer whose content is not all there yet. */
  line_count?: number;
  size_bytes?: number;
  imported?: boolean;
  created_at?: Time | null;
  updated_at?: Time;
  /** By the provider's clock: when its content was last saved, by store_write. */
  synced_at?: Time | null;
  deleted_at?: Time | null;
  /** Its transcript files, in order, as sf wrote the list. */
  chunks?: string | null;
  /** The files that sync_prune is taking away. */
  prune_chunks?: string | null;
  /** running, waiting, idle or error. */
  state?: string | null;
  state_at?: Time | null;
  host_machine?: Id | null;
  progress?: string | null;
  progress_at?: Time | null;
  team_id?: Id | null;
  project?: string | null;
}
/** Every filter given has to fit. */
export interface LsIn {
  /** So that a command about one session never takes the list. */
  ids?: Id[];
  /** 'all' unless said: the caller's own, and those that teams show them. */
  whose?: 'mine' | 'others' | 'all';
  machines?: Id[];
  /** All but this machine's, which knows its own. */
  not_machine?: Id;
  agent?: string;
  account?: string;
  /** The id its agent gave it. */
  native_id?: string;
  states?: string[];
  updated_since?: Time;
  state_since?: Time;
  /** Only those at work: their progress_at is after this, or they are running and their state_at is. */
  moved_since?: Time;
  /** Only those whose `progress` has a "needs": they wait for their person. */
  needs?: boolean;
  /** Only those in the trash. Without it, only those that are not. */
  deleted?: boolean;
  /** Only those with transcript files, or with files being taken away. */
  stored?: boolean;
  /** 'id' unless said. The others are newest first. */
  order?: 'id' | 'updated' | 'state';
  /** Only these fields of each, besides its id. */
  fields?: string[];
  /** This many over all parts of the answer. */
  limit?: number;
  /** This many in one part at most, for a list that is shown a page at a time. */
  page?: number;
  next?: Next;
}
export interface LsOut { sessions: Session[]; next?: Next }
/** Changes records alone, up to 50: the fields given, of sessions that are there. */
export interface SessionsSaveIn { sessions: Session[] }
/** What came of each session of a batch. One that fails keeps no other from being saved. */
export interface Saved {
  /** How many. Every session sent is one of these or in `failed`. */
  saved: number;
  failed: Failed[];
}
export interface Failed { id: Id; code: string; message: string }
/** To the trash, or out of it. Ids that are not there, or not the caller's, are left out of the answer. */
export interface IdsIn { ids: Id[] }
export interface IdsOut { ids: Id[] }
/** Takes a session's transcript files off its record: first with `finished` false, then, once the files are gone, true. */
export interface SyncPruneIn { id: Id; expected: string; finished: boolean }
/** Whether the record still had the files that were expected. */
export interface SyncPruneOut { changed: boolean }
/** What the caller's sign-in reaches. `write`: which of `sessions` they may change, in place of which they may read. */
export interface AccessIn {
  sessions?: Id[];
  write?: boolean;
}
export interface AccessOut {
  user: Person;
  /** The people and teams whose sessions the caller can read: id to email, id to name. */
  people: Record<string, string>;
  teams: Record<string, string>;
  /** When `sessions` was given: those of them that the caller may read, or change. One that is not there is left out the same way. */
  sessions?: Id[];
}

// ---- What was said ----

export interface Message { seq: number; body: string }
/** `turn`: the message it answers, as that message's seq halved. */
export interface Step { seq: number; turn: number; body: string }
/** Up to 50 sessions. A reader never finds a record that promises content which is not there. */
export interface StoreWriteIn { sessions: StoreSession[] }
export interface StoreSession {
  /** Of a new session or one that is there: always with its machine, agent, account, native_id, meta and updated_at. */
  record: Session;
  messages?: Message[];
  steps?: Step[];
  /**
   * What the session has in these ranges is exactly what is given here: the rest of them goes. Without it, rows are
   * added or changed and none removed. By range, because an edited session can lose a reply in the middle, and a
   * long one takes several calls.
   */
  replace?: Replace;
  /**
   * More of this session follows. The record is made if it is missing, but says neither line_count nor synced_at:
   * only the last part does, so a reader never sees a record ahead of its content.
   */
  partial?: boolean;
}
export interface Replace { messages?: Range; steps?: Range }
/** By seq: `from` counts, `to` does not. Without `to`, to the end. */
export interface Range { from: number; to?: number }
export interface StoreReadIn {
  id: Id;
  what: 'messages' | 'steps';
  /** 'oldest' first unless said. */
  order?: 'oldest' | 'newest';
  limit?: number;
  next?: Next;
}
export interface StoreReadOut { rows: StoreRow[]; next?: Next }
export interface StoreRow { seq: number; turn?: number; body: string }
/** By words, and by meaning where the provider can. 1,000 characters at most. */
export interface StoreSearchIn { text: string; agent?: string; account?: string; machines?: Id[]; limit?: number }
export interface StoreSearchOut {
  mode: 'hybrid' | 'keyword';
  hits: Hit[];
  /** Why it was not searched by meaning, when it should have been. */
  note?: string;
}
export interface Hit {
  session_id: Id;
  /** The message that fits best; -1 for the session's title, folder or branch. */
  seq: number;
  score: number;
  keyword_rank?: number | null;
  semantic_rank?: number | null;
  role: string;
  snippet: string;
}

// ---- Remote control ----

/** Encrypted and signed by the sender. The provider reads nothing of it but what a teammate's command says in the clear. */
export interface Command {
  id: Id;
  target_machine: Id;
  sender_machine?: Id | null;
  sender_browser?: Id | null;
  /** A teammate's: whose it is, by the provider's word. */
  sender_owner?: Id | null;
  kind?: string | null;
  session_id?: Id | null;
  body: string;
  sig: string;
  status?: string;
  result?: string | null;
  result_sig?: string | null;
  created_at?: Time;
  /** A teammate's, when it is taken: who sent it, and whether they still may. */
  sender?: Doc;
}
/** One with `kind` goes to a teammate's machine, if the team allows it: denied if not. */
export interface CommandsSendIn {
  id: Id;
  target_machine: Id;
  sender_machine?: Id;
  sender_browser?: Id;
  body: string;
  sig: string;
  kind?: string;
  session_id?: Id;
}
export interface CommandsSendOut {}
/** What waits for this machine, oldest first. It waits on until commands_done says what came of it. `ids`: only those of these that still wait. */
export interface CommandsTakeIn { machine: Id; ids?: Id[]; limit?: number }
export interface CommandsTakeOut { commands: Command[] }
/** What came of a command. 'withdrawn' is its sender's to say, and only while it waits: it is then gone. */
export interface CommandsDoneIn { id: Id; status: 'done' | 'rejected' | 'failed' | 'expired' | 'withdrawn'; result?: string; result_sig?: string }
/** False when it was no longer waiting. */
export interface CommandsDoneOut { changed: boolean }
/** Something that happened in a session, encrypted and signed by its machine. */
export interface LiveEvent {
  id: Id;
  /** The provider's: grows with every event. */
  seq?: number;
  session_id: Id;
  machine_id: Id;
  body: string;
  sig: string;
  /** A copy for a teammate, sealed for that machine of theirs. */
  reader?: Id | null;
  reader_machine?: Id | null;
  created_at?: Time;
}
export interface LiveSendIn { events: LiveEvent[] }
export interface LiveSendOut {}
/** What came of commands, by their ids; and what happened in sessions. */
export interface RepliesIn {
  commands?: Id[];
  sessions?: Id[];
  /** Copies sealed for this machine. Without it, only events that are no copies. */
  reader_machine?: Id;
  /** Only events from this machine. */
  machine?: Id;
  after?: number;
  before?: number;
  /** Only the newest so many events of each session. 0: none, but `seq` says where they are. */
  last?: number;
  /** Alone: the commands that this browser sent after `since`, oldest first. */
  browser?: Id;
  since?: Time;
  next?: Next;
}
/** Events are oldest first. `seq`, with `last: 0`: the newest one's, or 0, to ask for what comes `after` it. */
export interface RepliesOut { commands: Command[]; events: LiveEvent[]; seq?: number; next?: Next }

// ---- Pairing: a one-time code in place of an emailed one ----

/** `id`, `auth_hash` and the locked key come from the code, which never leaves the machines. */
export interface PairCreateIn { id: Id; auth_hash: string; wrapped_key?: string; machine?: Id }
export interface PairOut { expires: Time }
/** Needs no sign-in: the code is the proof. Signed in, a browser says its `name` and is let in. */
export interface PairClaimIn { id: Id; auth: string; name?: string }
export interface PairClaimOut { ticket?: string; email?: string; wrapped_key?: string | null; machine_id?: Id | null; browser?: Id }

// ---- Files ----

export interface SessionFile { id: Id; session_id: Id; owner_id?: Id; machine_id?: Id; path: string; name: string; size_bytes: number; updated_at: Time }
export interface FilesIn { session_id?: Id; limit?: number; next?: Next }
export interface FilesOut { files: SessionFile[]; next?: Next }
/** Asks where to put files, by name: each link takes one PUT. A name that is there already is the same file and gets no link. Documents are listed by a second call with `documents`, once they are there. */
export interface FilesPutIn { session_id: Id; what: 'transcript' | 'documents'; names?: string[]; documents?: SessionFile[] }
export interface FilesGetIn { session_id: Id; what: 'transcript' | 'documents'; names?: string[] }
/** Each link works for a short time and by itself: sf sends no token with it. */
export interface FileLinks { links: FileLink[]; expires?: Time }
export interface FileLink { name: string; url: string; headers?: Record<string, string> }
export interface FilesRmIn { session_id: Id; what: 'transcript' | 'documents'; names: string[] }
/** `kept`: those that stay, because the session still has them. */
export interface FilesRmOut { kept: string[] }

// ---- Live: to be told at once ----

/**
 * What to be told of: commands for a machine, replies for the caller, one screen's own channel, or that sessions moved. That
 * last has a topic more for each team, `moved:<team>`: what comes there names no session.
 */
export interface LiveIn { machine?: Id; replies?: boolean; screen?: string; moved?: boolean }
/**
 * A WebSocket's address, what lets its holder in, and the topic of each thing asked for, by its name in LiveIn.
 * sf makes no topic itself, and asks again before `expires`. The messages are LiveFrame.
 */
export interface LiveOut { url: string; ticket: string; expires: Time; topics: Record<string, string> }
/**
 * A message on that WebSocket, as JSON text. sf sends:
 * phx_join to join a topic, with { config, access_token: ticket }, answered by phx_reply with the same ref and { status: "ok" };
 * phx_leave to leave it;
 * heartbeat on the topic "phoenix" every 25 seconds, answered by phx_reply, to keep the connection;
 * broadcast to send, with { type: "broadcast", event, payload }, which everyone else on the topic gets as it is;
 * access_token on a topic, with { access_token: ticket }, before the ticket it joined with runs out.
 * phx_error and phx_close say that a topic is gone.
 */
export interface LiveFrame { topic: string; event: string; payload: Doc; ref?: string | null; join_ref?: string | null }

// ---- What the provider finds wrong with itself ----

export interface DoctorIn {}
/** What its person should put right, such as files that anyone could read, and how: each a text that sf doctor shows as it is. */
export interface DoctorOut { warnings: string[] }

// ---- Who else has access ----

/** `browser`: only that one, or none if it was removed, and no tokens. */
export interface TrustIn { browser?: Id }
export interface TrustOut { browsers: Browser[]; tokens: Token[] }
export interface Browser { id: Id; name: string; machine_id: Id; sig: string; created_at: Time }
export interface Token { id: Id; name: string; created_at: Time; last_used_at?: Time | null; scope?: Doc | null; app?: Id | null }
/** `app`: for an app that a machine let in, its id and its key, so that the token can act for it. */
export interface TrustTokenIn { name: string; scope?: Doc; app?: AppKey }
export interface AppKey { id: Id; key: string }
/** The token is given once and kept nowhere. */
export interface TrustTokenOut { id: Id; name: string; token: string; scope?: Doc }
/** A pairing code for a browser or an app, with the machine's word for its new id. */
export interface TrustCodeIn { id: Id; auth_hash: string; wrapped_key: string; machine: Id; browser: Id; browser_sig: string }
export interface TrustRmIn { kind: 'browser' | 'app' | 'token'; id: Id }
export interface TrustRmOut {}

// ---- Teams: the provider decides who may do what, and says why not ----

/**
 * `unused_days` answers { unused } instead: who has a role and used nothing for so long. `access` answers { folders, access,
 * depends, more }: who may see, read and steer what is in each of the team's folders.
 */
export interface TeamIn { team?: string; unused_days?: number; access?: boolean }
export interface TeamInviteIn { team: string; email: string; machine: Id }
export interface TeamJoinIn { team: string; machine: Id }
export interface TeamPutTeamIn { team: string; machine: Id; base?: string; domain?: string }
export interface TeamPutProjectIn { team: string; project: string; machine: Id; repos: string[]; machines: string[] }
/** `share` false ends it. */
export interface TeamPutSessionIn { team: string; session: Id; machine: Id; share: boolean }
export interface TeamPutGroupIn { team: string; group: string; machine: Id; parent?: string; add?: string[]; remove?: string[] }
export interface TeamPutRoleIn { team: string; role: Doc; machine: Id }
export interface TeamPutPolicyIn { team: string; policy: Doc; machine: Id }
/** `join` false takes the machine out of the team. */
export interface TeamPutMachineIn { team: string; name: string; machine: Id; join: boolean; commands?: boolean; start?: boolean }
/** `undo` takes the role away. */
export interface TeamGrantIn { team: string; who: string; role: string; on: string; machine: Id; until?: Time; undo?: boolean }
export interface TeamRmIn { team: string; name?: string; machine: Id }
export interface TeamCheckIn { action: string; resource: string; as?: string }
export interface TeamLogIn { team: string; limit?: number }
export interface TeamLogOut { entries: Doc[] }

// ---- Skills ----

export interface Skill { name: string; description?: string; body?: string; version?: number; updated_at?: Time; deleted_at?: Time | null; machine_id?: Id | null; revision?: Revision }
export interface SkillsIn { deleted?: boolean; next?: Next }
export interface SkillsOut { skills: Skill[]; next?: Next }
export interface SkillsShowIn { name: string; version?: number }
export interface SkillsShowOut { skill: Skill; versions: SkillVersion[] }
export interface SkillVersion { version: number; updated_at: Time }
/**
 * Without `revision` it is a new one: conflict if the name is taken, by a removed one too. `replace` takes the place of
 * whatever is there. A machine has taken secrets out of the text; without `machine` the provider does, and says so (`redacted`).
 */
export interface SkillsSaveIn { name: string; description: string; body: string; machine?: Id; revision?: Revision; replace?: boolean }
export interface SkillsSaveOut { version: number; revision: Revision; redacted?: boolean }
export interface SkillsRmIn { name: string; machine?: Id }
export interface SkillsRmOut { revision: Revision }

// ---- The web app's pages ----

export interface AppNowIn { team?: string; project?: string }
export interface AppNowOut { sessions: Doc[] }
export interface AppSessionIn { id: Id; limit?: number; before?: number }
export interface AppActivityIn {}
/** A project is the Claude project that copied threads are of (`claude`), or a folder by its name. Without `key`, all of them, the latest first; with it, that one and its newest sessions. */
export interface AppProjectsIn { key?: string }
export interface AppProject { key: string; name?: string | null; claude: boolean; sessions: number; waiting: number; running: number; updated_at: Time }
export interface AppProjectsOut { projects: AppProject[]; sessions?: Doc[] }

// ---- The agents' door ----

/**
 * mcp takes one MCP message (JSON-RPC) and answers with one, `manager` beside it for the tools of the manager session.
 * save takes what the save tool there does, telemetry an OpenTelemetry batch of logs.
 */
export interface AgentIn { [field: string]: unknown }

/** Every operation, with what it takes and gives. */
export interface Operations {
  login_start: [LoginStartIn, LoginStartOut];
  login_finish: [LoginFinishIn, SignIn];
  login_renew: [LoginRenewIn, SignIn];
  logout: [LogoutIn, LogoutOut];
  keyring_show: [KeyringShowIn, KeyringShowOut];
  keyring_save: [KeyringSaveIn, KeyringSaveOut];
  machines: [MachinesIn, MachinesOut];
  machines_save: [MachinesSaveIn, MachinesSaveOut];
  machines_rm: [MachinesRmIn, MachinesRmOut];
  beat: [BeatIn, BeatOut];
  ls: [LsIn, LsOut];
  sessions_save: [SessionsSaveIn, Saved];
  rm: [IdsIn, IdsOut];
  restore: [IdsIn, IdsOut];
  sync_prune: [SyncPruneIn, SyncPruneOut];
  access: [AccessIn, AccessOut];
  store_write: [StoreWriteIn, Saved];
  store_read: [StoreReadIn, StoreReadOut];
  store_search: [StoreSearchIn, StoreSearchOut];
  commands_send: [CommandsSendIn, CommandsSendOut];
  commands_take: [CommandsTakeIn, CommandsTakeOut];
  commands_done: [CommandsDoneIn, CommandsDoneOut];
  live_send: [LiveSendIn, LiveSendOut];
  replies: [RepliesIn, RepliesOut];
  pair_create: [PairCreateIn, PairOut];
  pair_claim: [PairClaimIn, PairClaimOut];
  files: [FilesIn, FilesOut];
  files_put: [FilesPutIn, FileLinks];
  files_get: [FilesGetIn, FileLinks];
  files_rm: [FilesRmIn, FilesRmOut];
  live: [LiveIn, LiveOut];
  doctor: [DoctorIn, DoctorOut];
  trust: [TrustIn, TrustOut];
  trust_token: [TrustTokenIn, TrustTokenOut];
  trust_browser: [TrustCodeIn, PairOut];
  trust_app: [TrustCodeIn, PairOut];
  trust_rm: [TrustRmIn, TrustRmOut];
  team: [TeamIn, Doc];
  team_invite: [TeamInviteIn, Doc];
  team_join: [TeamJoinIn, Doc];
  team_put_team: [TeamPutTeamIn, Doc];
  team_put_project: [TeamPutProjectIn, Doc];
  team_put_session: [TeamPutSessionIn, Doc];
  team_put_group: [TeamPutGroupIn, Doc];
  team_put_role: [TeamPutRoleIn, Doc];
  team_put_policy: [TeamPutPolicyIn, Doc];
  team_put_machine: [TeamPutMachineIn, Doc];
  team_grant: [TeamGrantIn, Doc];
  team_rm_team: [TeamRmIn, Doc];
  team_rm_member: [TeamRmIn, Doc];
  team_rm_group: [TeamRmIn, Doc];
  team_rm_role: [TeamRmIn, Doc];
  team_rm_project: [TeamRmIn, Doc];
  team_rm_policy: [TeamRmIn, Doc];
  team_check: [TeamCheckIn, Doc];
  team_log: [TeamLogIn, TeamLogOut];
  skills: [SkillsIn, SkillsOut];
  skills_show: [SkillsShowIn, SkillsShowOut];
  skills_save: [SkillsSaveIn, SkillsSaveOut];
  skills_rm: [SkillsRmIn, SkillsRmOut];
  skills_restore: [SkillsRmIn, SkillsRmOut];
  app_now: [AppNowIn, AppNowOut];
  app_session: [AppSessionIn, Doc];
  app_activity: [AppActivityIn, Doc];
  app_projects: [AppProjectsIn, AppProjectsOut];
  mcp: [AgentIn, Doc];
  save: [AgentIn, Doc];
  telemetry: [AgentIn, Doc];
}
export type Operation = keyof Operations;
