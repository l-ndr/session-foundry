// The dashboard reads through sf-api, the same Edge Function the CLI's
// `sf mcp` and agents use (setup/supabase/functions/sf-api). Each
// operation has its sf command's name and inputs (`sf ls -n 50` is
// ls { n: 50 }), and every read runs with the signed-in user's own token
// under row-level security, so a page sees exactly what `sf` would.

import 'server-only';
import { redirect } from 'next/navigation';
import { demo, DEMO } from './demo';
import { LOCAL } from './local';
import { noAnswer, SUPABASE_KEY, SUPABASE_URL, supabase } from './supabase';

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
  /** What to call it in a terminal, where that is not its id here (sf local). */
  ref?: string;
  /** A teammate's session, seen through a team grant: whose it is, and the team and project. */
  owner?: string | null;
  team?: string | null;
  project?: string | null;
  last_message?: string | null;
  progress?: Progress | null;
  /** What it waits on, where this page can answer it (sf local). */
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
  synced_at: string | null;
}

type Filters = { agent?: string; account?: string; on?: string };
export interface Ops {
  machines: [Record<string, never>, { machines: Machine[] }];
  ls: [Filters & { n?: number; before?: string }, { sessions: Session[]; next?: string }];
  search: [Filters & { text: string; n?: number }, { mode: string; hits: Hit[] }];
  /** sf files with a path: the text of that document, a part at a time. */
  read: [{ id: string; path: string; offset?: number }, { path: string; size: number; text: string; next_offset: number | null }];
  skills: [Record<string, never>, { skills: Skill[] }];
  /** current_version comes only with an older version. */
  skills_show: [{ name: string; version?: number }, Skill & { body: string; versions: number[]; current_version?: number }];
  skills_save: [{ text: string; name?: string; base: number }, { name: string; version: number; redacted: boolean }];
  skills_rm: [{ name: string }, { name: string }];
  /** Without a name: the removed ones. */
  skills_restore: [{ name?: string }, { skills?: Skill[] }];
  /** Links to a document in Storage, by the name sf_files gives it; good for a minute. */
  storage_links: [{ id: string; file: string }, { links: string[] }];
}

/** A read that failed: what to tell the person, in sf-api's own words when it gave any, and the status it came with. */
export class SfError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Nothing answered: the network, or Supabase itself. The page that is open stays, and says this (kept in components/dash.tsx). */
export const unanswered = () => new SfError(LOCAL ? 'sf local did not answer.' : "Your sessions can't be reached. Is this computer online?", 503);

/** The signed-in user's access token, or a trip to the sign-in page. */
export async function token(): Promise<string> {
  const db = await supabase();
  const { data, error } = await db.auth.getSession();
  if (!data.session && noAnswer(error)) throw unanswered();
  if (!data.session) redirect('/login');
  return data.session.access_token;
}

/** Who is signed in. */
export async function me(): Promise<{ id: string; email: string }> {
  if (DEMO) return { id: 'demo', email: 'you@example.com' };
  const db = await supabase();
  const { data, error } = await db.auth.getClaims();
  if (!data?.claims && noAnswer(error)) throw unanswered();
  if (!data?.claims) redirect('/login');
  return { id: String(data.claims.sub), email: String(data.claims.email ?? '') };
}

export async function sf<K extends keyof Ops>(op: K, input: Ops[K][0]): Promise<Ops[K][1]> {
  if (DEMO) return demo(op, input) as Ops[K][1];
  return call(`sf-api/${op === 'read' ? 'files' : op}`, input);
}

/** An sf command run on this computer, which only sf local does. */
export async function here(command: string, given: Record<string, unknown>) {
  if (!LOCAL) throw new SfError('Only sf local can do this.', 404);
  return call(`sf-local/${encodeURIComponent(command)}`, given);
}

async function call(what: string, input: unknown) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${what}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
  }).catch(() => {
    throw unanswered();
  });
  if (res.status === 401) redirect('/login');
  const body = await res.json().catch(() => ({}));
  // Without words of sf-api's own, a 5xx is from whatever stands in front of it.
  if (!res.ok) throw typeof body.error === 'string' ? new SfError(body.error, res.status) : res.status >= 500 ? unanswered() : new SfError(`${what}: ${res.status}`, res.status);
  return body;
}

/** The same, but a refusal (no such session, say) comes back as its message. */
export async function sfOr<K extends keyof Ops>(op: K, input: Ops[K][0]): Promise<Ops[K][1] | { error: string }> {
  try {
    return await sf(op, input);
  } catch (err) {
    if (err instanceof SfError && err.status === 400) return { error: err.message };
    throw err;
  }
}
