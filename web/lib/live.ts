// Reaching a session from this page: a message to it, or its agent's own screen,
// live, from the machine it runs on. The page puts a command in the person's own Supabase
// project and meets the machine on a private Realtime channel, both under their
// sign-in and both encrypted (wire.ts). The key that makes a machine listen is this
// browser's own, from sf machines add --browser. It stays in the browser's
// storage and never goes to the site.

import { createBrowserClient } from '@supabase/ssr';
import { allRows } from './pages.ts';
import { appKey, cleanCode, codeSecrets, newScreen, openAsk, openEvent, openResult, Pipe, sealCommand, unwrapKey, type Me, type Target } from './wire.ts';

// When the page renews the sign-in itself, its cookie stays one that only goes over https, where the page does (lib/supabase.ts).
const db = () => createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { cookieOptions: { secure: location.protocol === 'https:' } });
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function user(): Promise<string> {
  const { data } = await db().auth.getSession();
  if (!data.session) throw new Error('You are signed out. Sign in again.');
  return data.session.user.id;
}

/** This browser's keys, one for each person who signs in here. */
async function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const done = <R,>(r: IDBRequest<R>) => new Promise<R>((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
  const asked = indexedDB.open('session-foundry', 1);
  asked.onupgradeneeded = () => asked.result.createObjectStore('browser');
  const at = await done(asked);
  try {
    return await done(run(at.transaction('browser', mode).objectStore('browser')));
  } finally {
    at.close();
  }
}

/** This browser, if it was let in and not removed since. */
export async function whoAmI(): Promise<Me | undefined> {
  const id = await user();
  const me = await store<Me | undefined>('readonly', (s) => s.get(id));
  if (!me) return undefined;
  const { data, error } = await db().from('sf_browsers').select('id').eq('id', me.id);
  if (error) throw new Error(error.message);
  if (data.length) return me;
  await store('readwrite', (s) => s.delete(id));
  return undefined;
}

/** A name to know this browser by in Settings. */
function browserName(): string {
  const ua = navigator.userAgent;
  const app = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
  const on = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return on ? `${app} on ${on}` : app;
}

/** Spends a code from sf machines add: the id it lets in, and that one's key, still wrapped. */
async function claim(typed: string, name: string, app = false) {
  const code = cleanCode(typed);
  if (!code) throw new Error('A code looks like XXXX-XXXX-XXXX.');
  const { id, auth, wrap } = await codeSecrets(code, app);
  const { data, error } = await db().rpc('app_browser_claim', { p_id: id, p_auth: auth, p_name: name });
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error('That code is wrong, used or more than 10 minutes old. Run the command again for a new one.');
  return { wrap, id: data[0].id as string, wrapped: data[0].wrapped_key as string };
}

/** Lets this browser in, with the code from sf machines add --browser. */
export async function letIn(typed: string): Promise<Me> {
  const { wrap, id, wrapped } = await claim(typed, browserName());
  const me: Me = { id, key: await unwrapKey(wrap, wrapped, id) };
  const who = await user();
  await store('readwrite', (s) => s.put(me, who));
  return me;
}

/** Lets an app in, with the code from sf machines add --app: what sf-api needs to make its token (sessionfoundry.ai's page that connects one). */
export async function letInApp(typed: string, name: string): Promise<{ id: string; key: string }> {
  const { wrap, id, wrapped } = await claim(typed, name, true);
  return { id, key: await appKey(wrap, wrapped, id) };
}

/** Where a session runs and how its machine names it. */
export async function whereIs(session: string): Promise<Target> {
  const { data, error } = await db().from('sf_sessions').select('machine_id,agent,account,native_id').eq('id', session);
  if (error || !data?.length) throw new Error(error?.message ?? 'That session is gone.');
  return { session, machine: data[0].machine_id, agent: data[0].agent, account: data[0].account, nativeId: data[0].native_id };
}

/** Puts a command in. With `id` it is one that may be there already, from a try whose answer never came back. */
async function send(me: Me, t: Target | Pick<Target, 'machine'>, what: Parameters<typeof sealCommand>[2], id?: string): Promise<string> {
  const row = await sealCommand(me, t, what, id);
  const { error, status } = await db().from('sf_commands').insert(row);
  // 23505: the table has that id. Then the earlier try got there, and this one must not add a second.
  if (error && !(id && error.code === '23505')) throw new Error(status ? error.message : "Supabase can't be reached.");
  return row.id;
}

/** What the machine said to a command, once it has. Without `text`, its answer is not one this browser can read. */
async function answer(me: Me, id: string): Promise<{ done: boolean; text?: string } | undefined> {
  const { data } = await db().from('sf_commands').select('id,target_machine,status,result').eq('id', id);
  const row = data?.[0];
  if (!row || row.status === 'queued') return undefined;
  return { done: row.status === 'done', text: await openResult(me, row) };
}
const UNREAD = 'its answer could not be read (sf upgrade, there)';

/** How long the machine has to answer: a second or two if it listens, a minute if it only looks once a minute. */
const ANSWER_MS = 75_000;
const LEASE_MS = 60_000;

/** The machine said no, and why. A message may still reach the session. */
export class Refused extends Error {}

/** The session must first close in the terminal it is open in there, so the person decides (move, below). */
export class AskFirst extends Error {}
/** How the machine's answer starts then: ASK_MOVE in cli/src/remote/protocol.ts. */
const ASK_MOVE = 'move: ';

/** A message to a session: waiting for its machine, taken by it (says: what it did with it), or refused (says: why). */
export interface Sent { id: string; text: string; at: number; state: 'waiting' | 'taken' | 'refused'; says?: string }

/**
 * Leaves a message for the session. Its machine picks it up when it is next awake, within a day. The page gives
 * the row its id, so a message that may not have got there is sent again as the same row, and arrives once.
 */
export async function message(me: Me, t: Target, words: string, id: string): Promise<void> {
  await send(me, t, { kind: 'send', text: words, by: 'user' }, id);
}

/** What came of a message, once its machine has answered. One it marked done was delivered, whether or not what it said about it can be read. */
export async function outcome(me: Me, id: string): Promise<Pick<Sent, 'state' | 'says'> | undefined> {
  const a = await answer(me, id);
  return a && (a.done ? { state: 'taken', says: a.text } : { state: 'refused', says: a.text ?? UNREAD });
}

/** Takes back a message its machine has not picked up. False if it was too late. */
export async function takeBack(id: string): Promise<boolean> {
  const { data, error } = await db().from('sf_commands').delete().eq('id', id).eq('status', 'queued').select('id');
  if (error) throw new Error(error.message);
  return data.length > 0;
}

/** What this browser sent the session in the last day, oldest first. The rows are encrypted with its key, so only it can read them back. */
export async function sentTo(me: Me, t: Target): Promise<Sent[]> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  // Every row of the day, a page at a time: an open screen adds one a minute (attached, below), and the messages are among them.
  const rows = await allRows<{ id: string; target_machine: string; body: string; status: string; result: string | null; created_at: string }>((from, to, options) =>
    db().from('sf_commands').select('id,target_machine,body,status,result,created_at', options).eq('sender_browser', me.id).eq('target_machine', t.machine)
      .gt('created_at', since).order('created_at').order('id').range(from, to));
  const all = await Promise.all(rows.map(async (row): Promise<Sent | undefined> => {
    const ask = await openAsk(me, row);
    if (ask?.kind !== 'send' || ask.session !== t.session) return undefined;
    const says = row.status === 'queued' ? undefined : await openResult(me, row);
    return { id: row.id, text: ask.text, at: Date.parse(row.created_at), state: row.status === 'queued' ? 'waiting' : row.status === 'done' ? 'taken' : 'refused', says };
  }));
  return all.filter((x) => x !== undefined);
}

/** Its machine's clock may be a little behind this one's. */
const CLOCK_MS = 30_000;
const plain = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The messages sent from here that the conversation doesn't show. One the transcript has as the person's own has
 * left this list: it stands there with the same words. One its machine took may have gone in with more after it,
 * or inside sf's own note of where it came from, so for those the start of a message, or its words in such a note,
 * are enough. One that still waits is not hidden by that: someone typing more words at the terminal would take
 * away the button that takes it back. Each message in the transcript stands for one sent, so the same words twice
 * are two. `items` is the conversation as shown, oldest first.
 */
export function notShown<N extends Pick<Sent, 'text' | 'at'> & { state: string }>(notes: N[], items: { at: number; mine?: string }[]): N[] {
  const theirs = items.filter((i) => i.mine !== undefined).map((i) => ({ at: i.at, text: plain(i.mine!) }));
  const from = items[0]?.at ?? 0; // older ones belong to a part not shown
  return notes.filter((n) => {
    const taken = n.state === 'taken';
    if (taken && n.at < from - CLOCK_MS) return false;
    const text = plain(n.text);
    const at = theirs.findIndex((t) => t.at > n.at - CLOCK_MS && (t.text === text || (taken && (t.text.startsWith(text) || (t.text.includes('Session Foundry (sf)') && t.text.includes(text))))));
    if (at < 0) return true;
    theirs.splice(at, 1);
    return false;
  });
}

/**
 * Opens the screen. Resolves once the machine shows it, with the pipe to type
 * into; onEnd is told once, when a screen that was open ends. While it is open the person counts
 * as attached, as with sf attach: messages from elsewhere wait until they leave.
 */
export async function openScreen(me: Me, t: Target, size: { cols: number; rows: number; move?: true }, on: { output: (d: Uint8Array) => void; end: (why: string) => void }, signal: AbortSignal): Promise<Pipe> {
  const s = await newScreen();
  await db().realtime.setAuth();
  const channel = db().channel(`sf-screen:${await user()}:${s.channel}`, { config: { private: true, broadcast: { self: false } } });
  let ready = false;
  let ended: string | undefined;
  let heard = () => {};
  /** The machine's first frame, or the end. */
  const something = new Promise<void>((ok) => (heard = ok));
  let lease: ReturnType<typeof setInterval> | undefined;
  const viewer = crypto.randomUUID();
  const attached = (leave?: boolean) => void send(me, t, { kind: 'attach', viewer, ...(leave && { leave }) }).catch(() => {});
  let opened = false;
  const pipe = new Pipe(s.key, (d) => void channel.send({ type: 'broadcast', event: 'f', payload: { d } }), {
    ready: () => {
      ready = true;
      heard();
    },
    output: on.output,
    end: (why) => {
      ended = why;
      heard();
      if (lease) attached(true);
      clearInterval(lease);
      // Its last frame goes out first.
      setTimeout(() => void db().removeChannel(channel), 300);
      if (opened) on.end(why);
    },
  });
  let id: string | undefined;
  try {
    await new Promise<void>((ok, no) => {
      channel.on('broadcast', { event: 'f' }, (m) => pipe.take(m.payload?.d)).subscribe((status) => {
        if (status === 'SUBSCRIBED') return ok();
        no(new Error("Supabase Realtime can't be reached."));
        pipe.end('the connection was lost');
      });
    });
    id = await send(me, t, { kind: 'screen', channel: s.channel, key: s.raw, mode: 'pty', ...size });
    // The screen comes on the channel; its row says only why there is none.
    for (const until = Date.now() + ANSWER_MS; !ready; await Promise.race([something, wait(1000)])) {
      if (signal.aborted) throw new Error('closed');
      if (ended) throw new Error(ended);
      if (Date.now() > until) throw new Error("The machine didn't answer. It may be asleep or offline.");
      const a = await answer(me, id);
      if (a && !(a.done && a.text !== undefined)) throw new Refused(a.text ?? UNREAD);
      if (a?.text?.startsWith(ASK_MOVE)) throw new AskFirst(a.text.slice(ASK_MOVE.length));
    }
    if (ended) throw new Error(ended);
  } catch (err) {
    void pipe.close('not opened');
    // Not picked up yet: a machine that wakes later must not open it, or close a terminal, for nobody.
    if (id) void db().from('sf_commands').delete().eq('id', id).eq('status', 'queued').then();
    throw err;
  }
  opened = true;
  attached();
  lease = setInterval(attached, LEASE_MS);
  return pipe;
}

// ---- Signing an agent's account in again ----
//
// As sf accounts login --on does: the agent's own sign-in runs on its machine, and only its link and a
// one-time code pass through here. What it signs in with stays in the agent's folder there.

/** An agent's account on a machine, as the agent there says (AuthState in cli/src/auth.ts). */
export interface Account { agent: string; account: string; state: 'signed-in' | 'signed-out' | 'unknown'; email?: string; detail?: string }
/** What the person needs to finish a sign-in (LoginStarted in cli/src/remote/protocol.ts): paste, the page gives a code to bring back; else code is the one to type there. */
export interface SignIn { login: string; url: string; code?: string; paste: boolean }

/** Asks a machine for something and waits for what it says. */
async function ask(me: Me, machine: string, what: Parameters<typeof sealCommand>[2], signal: AbortSignal): Promise<string> {
  const id = await send(me, { machine }, what);
  for (const until = Date.now() + ANSWER_MS; !signal.aborted && Date.now() < until; await wait(1000)) {
    const a = await answer(me, id);
    if (a?.done && a.text !== undefined) return a.text;
    if (a?.text?.startsWith("a browser can't send")) throw new Refused('sf on that machine is older than this page. Run sf upgrade there.');
    if (a) throw new Refused(a.text ?? UNREAD);
  }
  // A machine that wakes later must not start it for nobody.
  void db().from('sf_commands').delete().eq('id', id).eq('status', 'queued').then();
  throw new Error("The machine didn't answer. It may be asleep or offline.");
}

export const accounts = async (me: Me, machine: string, signal: AbortSignal): Promise<Account[]> => JSON.parse(await ask(me, machine, { kind: 'accounts' }, signal));

export async function signIn(me: Me, machine: string, a: Account, signal: AbortSignal): Promise<SignIn> {
  const s: SignIn = JSON.parse(await ask(me, machine, { kind: 'login', agent: a.agent, account: a.account }, signal));
  if (!s.url.startsWith('https://')) throw new Error('The machine gave no link that can be opened.');
  return s;
}

/** Passes on the code Claude's page showed. Whether it was right comes as the sign-in's end. */
export const giveCode = (me: Me, machine: string, a: Account, code: string, signal: AbortSignal) => ask(me, machine, { kind: 'login-code', agent: a.agent, account: a.account, code }, signal);

/** The machine ends a sign-in nobody finished after 15 minutes, and says so. */
const SIGN_IN_MS = 16 * 60_000;

/** Resolves once the sign-in worked; throws why it didn't. */
export async function signedIn(me: Me, s: SignIn, signal: AbortSignal): Promise<void> {
  for (const until = Date.now() + SIGN_IN_MS; !signal.aborted && Date.now() < until; await wait(2000)) {
    // A dropped connection: asked again.
    const { data } = await db().from('sf_live').select('id,session_id,machine_id,body').eq('session_id', s.login);
    for (const row of data ?? []) {
      const ev = await openEvent(me, row);
      if (ev?.k === 'done') return;
      if (ev) throw new Error(ev.text);
    }
  }
  throw new Error('The machine never said how the sign-in went. Start it again.');
}
