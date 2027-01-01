// What the pages read and change, by the names of sf's commands (`sf ls` is ls), from the provider's operations
// (lib/provider.ts). Every call runs with the signed-in person's own token, so a page sees exactly what `sf` would.

import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { demo, DEMO } from './demo';
import { LOCAL } from './local';
import { call, every, linked, localCommand, saidNo, SfError, unanswered } from './provider';
import { RENEW, accessIn } from './session';
import { checkSkill } from './skill';
import { fileText, MAX_DOCUMENT } from './stored';
import { summary } from './summary';

export { SfError, unanswered };

export interface Session {
  id: string;
  title: string | null;
  machine: string;
  agent: string;
  account: string;
  folder: string | null;
  branch: string | null;
  state: string | null;
  updated_at: string;
  /** What to type to work with it live (sf attach <id>); null for a teammate's session. */
  attach: string | null;
  /** A copy of a Claude cloud session: where the session itself is. */
  link?: string | null;
  /** What to call it in a terminal, where that is not its id here (the local provider). */
  ref?: string;
  /** A teammate's session, seen through a team grant: whose it is, and the team and project. */
  owner?: string | null;
  team?: string | null;
  project?: string | null;
  last_message?: string | null;
  progress?: Progress | null;
  /** What it waits on, where this page can answer it (the local provider). */
  waiting?: Waiting | null;
}
/** request: the id an answer names, so that it answers this and nothing that came after. */
export interface Waiting { what: 'approval' | 'question'; text: string; request: string }
export interface Message { seq: number; role: string | null; text: string; ts: string | null }
/** What an agent said (text) or did (tool, and what it was given) on the way to its last reply; turn is that message's seq / 2. */
export interface Step { turn: number; ts: string | null; text?: string; tool?: string; on?: string | null }
export interface Machine {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  last_seen: string;
  load: { cpus: number; load1: number; mem_free_pct: number } | null;
}
export interface Hit { session: Session; seq: number; role: string | null; snippet: string }
export interface FileRow { path: string; size_bytes: number; updated_at: string }
/** A saved skill: its SKILL.md is only in skills_show. */
export interface Skill { name: string; description: string; version: number; updated_at: string }
/** The turn a session is in: the agent's plan, or its latest step when it keeps none. */
export interface Progress {
  plan?: { text: string; state: 'done' | 'doing' | 'todo' }[] | null;
  last?: string | null;
  /** What it waits on its person for: a question its turn ended in, or a prompt. */
  needs?: string | null;
}
/** A session as its page shows it (app_session), with the last of its messages or those before one. */
export interface Shown {
  session: Session;
  messages: Message[];
  /** Not for a teammate's session. */
  steps?: Step[];
  more: boolean;
  files: FileRow[];
  online: boolean | null;
  /** When its machine last reported: what is shown is as of then. */
  seen_at?: string | null;
}

/** A Claude project that copied threads are of, or a folder by its name, with how many of its sessions wait or run. */
export interface Project { key: string; name?: string | null; claude: boolean; sessions: number; waiting: number; running: number; updated_at: string }

type Filters = { on?: string };
export interface Ops {
  machines: [Record<string, never>, { machines: Machine[] }];
  ls: [Filters & { n?: number; before?: string }, { sessions: Session[]; next?: string }];
  search: [Filters & { text: string; n?: number }, { mode: string; hits: Hit[] }];
  /** sf files with a path: the text of that document, a part at a time. */
  read: [{ id: string; path: string; offset?: number }, { path: string; size: number; text: string; next_offset: number | null }];
  skills: [Record<string, never>, { skills: Skill[] }];
  /** revision: what a change of it names, so that it is refused once the skill has moved on. current_version comes only with an older version. */
  skills_show: [{ name: string; version?: number }, Skill & { body: string; revision: string; versions: number[]; current_version?: number }];
  /** Without a revision it is a new one. */
  skills_save: [{ text: string; name?: string; revision?: string }, { name: string; version: number; redacted: boolean }];
  skills_rm: [{ name: string }, { name: string }];
  /** Without a name: the removed ones. */
  skills_restore: [{ name?: string }, { skills?: Skill[] }];
}

/** The signed-in user's access token, or a trip to the sign-in page. */
export async function token(): Promise<string> {
  const jar = await cookies();
  const got = accessIn(jar);
  if (got) return got;
  // It has run out and proxy.ts got no answer when it renewed it.
  if (jar.get(RENEW)) throw unanswered();
  redirect('/login');
}

/** One operation of the provider's, as the person signed in. */
export async function ask<T = any>(op: string, input: object = {}): Promise<T> {
  try {
    return await call<T>(op, input, await token());
  } catch (err) {
    if (err instanceof SfError && err.status === 401) redirect('/login');
    throw err;
  }
}
const list = <T = any>(op: string, input: object, rows: string) => every<T>((q) => ask(op, q), input, rows);

/** Who is signed in, and the people and teams whose sessions they can read: asked once for a page. */
const reach = cache(() => ask<{ user: { id: string; email?: string }; people: Record<string, string>; teams: Record<string, string> }>('access'));

/** Who is signed in, by the provider's word. */
export async function me(): Promise<{ id: string; email: string }> {
  if (DEMO) return { id: 'demo', email: 'you@example.com' };
  const { user } = await reach();
  return { id: user.id, email: user.email ?? '' };
}

/** This person's machines, as the provider has them, by name, so each keeps its place: not a removed one, nor what stands for the web. */
export const mine = cache(async () => (await list('machines', { whose: 'mine', fields: ['name', 'platform', 'last_seen', 'revoked_at', 'cpus', 'load1', 'mem_free_pct', 'team_id', 'team_commands', 'team_start'] }, 'machines'))
  .filter((m) => !m.revoked_at && m.platform !== 'web').sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }) || a.id.localeCompare(b.id)));
/** Every machine whose sessions the person can see. */
const machineNames = cache(async () => new Map<string, { name: string; platform: string }>((await list('machines', { whose: 'all', fields: ['name', 'platform'] }, 'machines')).map((m) => [m.id, m])));

const FIELDS = ['owner_id', 'team_id', 'project', 'machine_id', 'agent', 'account', 'native_id', 'meta', 'state', 'state_at', 'progress', 'progress_at', 'updated_at'];
/** Records as the pages show them. */
async function shown(rows: any[]): Promise<Session[]> {
  const [machines, { user, people, teams }] = await Promise.all([machineNames(), reach()]);
  const all = rows.map((s) => summary(s, { me: user.id, machines, people, teams }));
  // How far a teammate's session is tells what was said in it, so that is only for who may read it.
  const theirs = all.filter((s) => s.progress && s.owner !== undefined).map((s) => s.id);
  const may = theirs.length ? new Set((await ask('access', { sessions: theirs })).sessions) : undefined;
  return all.map((s) => (may && s.owner !== undefined && !may.has(s.id) ? { ...s, progress: undefined } : s));
}
/** The ids of the machine with that name, for a filter. */
const onIds = async (on?: string) => (on ? { machines: [...(await machineNames())].filter(([id, m]) => m.name === on || id === on).map(([id]) => id) } : {});

const ONLINE_MS = 10 * 60_000;
const PART = 8000;

/** The text of a document a session wrote, by its path, as it is in the cloud: with secrets removed. */
export async function document(id: string, path: string): Promise<string> {
  const f = (await list('files', { session_id: id }, 'files')).find((x) => x.path === path);
  if (!f) throw new SfError('That document is gone.', 404, 'not_found');
  // The provider decides about a teammate's session here, and logs it.
  const { links } = await ask('files_get', { session_id: id, what: 'documents', names: [f.name] });
  if (!links[0]) throw new SfError('That document is not in the cloud.', 404, 'not_found');
  try {
    return fileText(await linked(links[0]), MAX_DOCUMENT);
  } catch (err) {
    throw new SfError(`That document can't be read: ${(err as Error).message}.`, 404, 'not_found');
  }
}

const RUN: { [K in keyof Ops]: (input: Ops[K][0]) => Promise<Ops[K][1]> } = {
  machines: async () => ({
    machines: (await mine()).map((m) => ({
      id: m.id, name: m.name, platform: m.platform, last_seen: m.last_seen, online: Date.now() - Date.parse(m.last_seen) < ONLINE_MS,
      load: m.cpus ? { cpus: m.cpus, load1: m.load1, mem_free_pct: m.mem_free_pct } : null,
    })),
  }),
  async ls({ n = 20, before, on }) {
    const got = await ask('ls', { fields: FIELDS, order: 'updated', page: n, ...(await onIds(on)), ...(before && { next: before }) });
    return { sessions: await shown(got.sessions), ...(got.next && { next: got.next }) };
  },
  async search({ text, n = 10, on }) {
    const { mode, hits } = await ask('store_search', { text, limit: n, ...(await onIds(on)) });
    if (!hits.length) return { mode, hits };
    const found = new Map((await shown((await ask('ls', { ids: hits.map((h: any) => h.session_id), fields: FIELDS })).sessions)).map((s) => [s.id, s]));
    return { mode, hits: hits.flatMap((h: any) => found.has(h.session_id) ? [{ session: found.get(h.session_id)!, seq: h.seq, role: h.role, snippet: (h.snippet ?? '').replace(/\s+/g, ' ').trim() }] : []) };
  },
  async read({ id, path, offset = 0 }) {
    const text = await document(id, path);
    // No character of two halves is cut in the middle.
    const at = (i: number) => (/[\uDC00-\uDFFF]/.test(text.charAt(i)) ? i - 1 : i);
    const [from, to] = [at(Math.max(0, offset)), at(offset + PART)];
    return { path, size: text.length, text: text.slice(from, to), next_offset: to < text.length ? to : null };
  },
  skills: async () => ({ skills: await list('skills', {}, 'skills') }),
  async skills_show({ name, version }) {
    const [now, old] = await Promise.all([ask('skills_show', { name }), version ? ask('skills_show', { name, version }) : undefined]);
    const skill = old?.skill ?? now.skill;
    return { ...skill, revision: now.skill.revision, versions: now.versions.map((v: any) => v.version), ...(skill.version !== now.skill.version && { current_version: now.skill.version }) };
  },
  async skills_save({ text, name, revision }) {
    const skill = checkSkill(text, name);
    const saved = await ask('skills_save', { ...skill, body: text, ...(revision && { revision }) }).catch((err) => {
      if (!(err instanceof SfError) || err.code !== 'conflict') throw err;
      throw new SfError(revision ? `${skill.name} was changed meanwhile, so this was not saved. Copy your text, open the skill again and save on top of that.`
        : `There is already a skill called ${skill.name}, or a removed one. Give this one another name, or change that one.`, 409, 'conflict');
    });
    return { name: skill.name, version: saved.version, redacted: Boolean(saved.redacted) };
  },
  skills_rm: async ({ name }) => (await ask('skills_rm', { name }), { name }),
  skills_restore: async ({ name }) => (name ? (await ask('skills_restore', { name }), {}) : { skills: await list('skills', { deleted: true }, 'skills') }),
};

export async function sf<K extends keyof Ops>(op: K, input: Ops[K][0]): Promise<Ops[K][1]> {
  return DEMO ? demo(op, input) as Ops[K][1] : RUN[op](input);
}

/** An sf command run on this computer, which only the local provider does. */
export async function here(command: string, given: Record<string, unknown>) {
  if (!LOCAL) throw new SfError('Only the provider on this computer can do this.', 404);
  return localCommand(command, given, await token());
}

/** The same as sf, but a refusal (no such session, say) comes back as its message. */
export async function sfOr<K extends keyof Ops>(op: K, input: Ops[K][0]): Promise<Ops[K][1] | { error: string }> {
  try {
    return await sf(op, input);
  } catch (err) {
    if (saidNo(err)) return { error: err.message };
    throw err;
  }
}
