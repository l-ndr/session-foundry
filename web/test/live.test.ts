// The rules of writing to a session that are not about drawing: which of the messages sent from here the
// conversation still has to show, sending one again without it arriving twice, reading back what was sent
// however many rows the day has, and when the live screen starts its clocks.
// Supabase's REST API is a stub fetch here, as in export.test.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';

// live.ts runs in a page, which has an address.
Object.assign(globalThis, { location: new URL('http://127.0.0.1:3000') });
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
const { accounts, message, notShown, outcome, Refused, sentTo, signedIn, signIn } = await import('../lib/live.ts');
const { newScreen, Pipe, sealCommand } = await import('../lib/wire.ts');

const text = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
/** Seals as wire.ts does: a nonce, then AES-GCM bound to what the bytes are for. */
async function seal(key: CryptoKey, plain: Uint8Array<ArrayBuffer>, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(aad) }, key, plain));
  return b64(Buffer.concat([iv, body]));
}
const key = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'AES-GCM', false, ['encrypt', 'decrypt']);
const me = { id: crypto.randomUUID(), key };
const t = { machine: crypto.randomUUID(), session: 'a'.repeat(32), agent: 'claude', account: 'default', nativeId: 'native-1' };

interface Row { id: string; target_machine: string; sender_browser: string; body: string; status: string; result: string | null; created_at: string }
/** sf_commands, and the few requests the page makes of it. `lose` drops the answer to the next insert, after the row is in. */
const table = { rows: [] as Row[], asked: [] as string[], lose: false };
/** sf_live: what a machine posts about a sign-in. */
const events: { id: string; session_id: string; machine_id: string; body: string }[] = [];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname === '/rest/v1/sf_live') return json(events.filter((e) => `eq.${e.session_id}` === url.searchParams.get('session_id')));
  assert.equal(url.pathname, '/rest/v1/sf_commands');
  if (init?.method === 'POST') {
    const row = JSON.parse(String(init.body));
    if (table.rows.some((r) => r.id === row.id)) return json({ code: '23505', message: 'duplicate key value violates unique constraint "sf_commands_pkey"' }, 409);
    table.rows.push({ ...row, status: 'queued', result: null, created_at: new Date(Date.now() + table.rows.length).toISOString() });
    if (table.lose) {
      table.lose = false;
      throw new TypeError('fetch failed');
    }
    return new Response(null, { status: 201 });
  }
  table.asked.push(url.search);
  const is = (col: keyof Row) => url.searchParams.get(col)?.replace(/^eq\./, '');
  const found = table.rows.filter((r) => (['id', 'sender_browser', 'target_machine'] as const).every((col) => is(col) === undefined || r[col] === is(col)))
    .toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const from = Number(url.searchParams.get('offset') ?? 0);
  const page = found.slice(from, from + Number(url.searchParams.get('limit') ?? 1000));
  return json(page, 200, { 'content-range': `${page.length ? `${from}-${from + page.length - 1}` : '*'}/${found.length}` });
};

/** What the machine writes to a row once it has acted on it (sealBrowserResult in cli/src/remote/browser.ts). */
async function answered(id: string, status: string, says: string | null) {
  const row = table.rows.find((r) => r.id === id)!;
  row.status = status;
  row.result = says === null ? 'bm90IHNlYWxlZCBmb3IgdGhpcyBicm93c2Vy' : await seal(key, text.encode(says), `sf-bresult-v1:${id}:${row.target_machine}:${status}`);
}

test('a waiting message is hidden only by its own words; a delivered one also by a longer message that starts with them', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const note = (state: string, words: string, at = now) => ({ id: words, text: words, at, state });
  const mine = (words: string, at = now + 5000) => ({ at, mine: words });
  const left = (notes: ReturnType<typeof note>[], ...items: { at: number; mine?: string }[]) => notShown(notes, [{ at: now - 3600_000 }, ...items]).map((n) => n.text);

  assert.deepEqual(left([note('waiting', 'yes')], mine('yes, but only step 1')), ['yes'], 'more typed at the terminal: it still waits, and can be taken back');
  assert.deepEqual(left([note('sending', 'yes'), note('failed', 'no')], mine('yes, but only step 1'), mine('no way')), ['yes', 'no']);
  assert.deepEqual(left([note('waiting', 'run the\ntests')], mine('run  the tests')), [], 'its own words, however they are spaced');
  assert.deepEqual(left([note('taken', 'yes')], mine('yes\n\n(Stop what you are doing first.)')), [], 'delivered with a note after it');
  assert.deepEqual(left([note('taken', 'yes')], mine('Message from your user, sent with Session Foundry (sf):\n\nyes\n\nAct on it.')), [], 'delivered inside sf\'s own note');
  assert.deepEqual(left([note('taken', 'yes')], mine('Say yes to it')), ['yes'], 'somewhere in other words is not it');
  assert.deepEqual(left([note('waiting', 'yes')], mine('Message from your user, sent with Session Foundry (sf):\n\nyes')), ['yes']);
  assert.deepEqual(left([note('taken', 'yes'), note('taken', 'yes')], mine('yes')), ['yes'], 'the same words twice are two');
  assert.deepEqual(left([note('waiting', 'yes')], mine('yes', now - 60_000)), ['yes'], 'said before it was sent');
  assert.deepEqual(left([note('waiting', 'yes')], mine('yes', now - 20_000)), [], 'the machine\'s clock may be a little behind');
  assert.deepEqual(left([note('taken', 'old', now - 2 * 3600_000), note('waiting', 'older', now - 2 * 3600_000)]), ['older'], 'a delivered one from a part not shown is left out');
  assert.deepEqual(notShown([note('waiting', 'yes'), note('taken', 'done')], []).map((n) => n.text), ['yes', 'done'], 'no conversation to look in');
});

test('a message sent again is the same row, so it arrives once', async () => {
  const id = crypto.randomUUID();
  table.lose = true;
  await assert.rejects(message(me, t, 'yes', id), /Supabase can't be reached/);
  assert.equal(table.rows.filter((r) => r.id === id).length, 1, 'it got there, though the page was not told');
  await message(me, t, 'yes', id);
  assert.equal(table.rows.filter((r) => r.id === id).length, 1);
  assert.equal(await outcome(me, id), undefined, 'not picked up yet');
  await answered(id, 'done', 'sent');
  assert.deepEqual(await outcome(me, id), { state: 'taken', says: 'sent' });
});

test('a message its machine marked done was delivered, even when what it said cannot be read', async () => {
  const [unread, refused, silent] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  for (const id of [unread, refused, silent]) await message(me, t, 'go on', id);
  await answered(unread, 'done', null);
  assert.deepEqual(await outcome(me, unread), { state: 'taken', says: undefined });
  await answered(refused, 'rejected', 'remote control is off (sf remote on, there)');
  assert.deepEqual(await outcome(me, refused), { state: 'refused', says: 'remote control is off (sf remote on, there)' });
  await answered(silent, 'failed', null);
  assert.match((await outcome(me, silent))!.says!, /could not be read/);
  assert.equal((await outcome(me, silent))!.state, 'refused');
});

test('what was sent is read back through every page of the day, oldest first', async () => {
  table.rows = [];
  const put = async (ask: Parameters<typeof sealCommand>[2], minute: number, to = t) => {
    const row = await sealCommand(me, to, ask);
    table.rows.push({ ...row, status: 'queued', result: null, created_at: new Date(Date.parse('2026-12-27T00:00:00Z') + minute * 60_000).toISOString() });
    return row.id;
  };
  const first = await put({ kind: 'send', text: 'first, still waiting', by: 'user' }, 0);
  await put({ kind: 'send', text: 'for another session', by: 'user' }, 1, { ...t, session: 'b'.repeat(32) });
  // An open screen says so every minute; a day of it is more rows than one page holds.
  for (let i = 0; i < 1300; i++) await put({ kind: 'attach', viewer: 'v' }, 2 + i);
  const last = await put({ kind: 'send', text: 'last', by: 'user' }, 1400);
  await answered(last, 'done', 'sent');
  table.asked = [];
  const got = await sentTo(me, t);
  assert.deepEqual(got.map((s) => [s.id, s.text, s.state, s.says]), [[first, 'first, still waiting', 'waiting', undefined], [last, 'last', 'taken', 'sent']]);
  assert.deepEqual(table.asked.map((q) => new URLSearchParams(q).get('offset')), ['0', '1000']);
});

test('the live screen starts its clocks at the machine\'s first frame', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-27T12:00:00Z') });
  const settle = () => new Promise((ok) => setTimeout(ok, 30));
  const s = await newScreen();
  const machine = await crypto.subtle.importKey('raw', Buffer.from(s.raw, 'base64'), 'AES-GCM', false, ['encrypt']);
  const frame = (seq: number, kind: string, says = '') => {
    const plain = new Uint8Array(5 + says.length);
    plain.set(new TextEncoder().encode(says), 5);
    plain[0] = kind.charCodeAt(0);
    new DataView(plain.buffer).setUint32(1, seq);
    return seal(machine, plain, 'm');
  };
  const posted: string[] = [];
  let ready = 0;
  let ended: string | undefined;
  const pipe = new Pipe(s.key, (d) => posted.push(d), { ready: () => ready++, output: () => {}, end: (why) => (ended = why) });

  // A machine that needs a minute to open the screen: nothing is said to a channel it is not on yet, and it is not given up on.
  ctx.mock.timers.tick(70_000);
  await settle();
  assert.deepEqual([posted.length, ended], [0, undefined]);

  pipe.take(await frame(0, 'p'));
  await settle();
  assert.deepEqual([ready, posted.length], [1, 0]);
  ctx.mock.timers.tick(15_000);
  await settle();
  assert.equal(posted.length, 1, 'from then on it says it is there');
  ctx.mock.timers.tick(45_000);
  await settle();
  assert.equal(ended, 'the machine went quiet', 'and gives up on a machine that says nothing more');
  assert.ok(pipe.broke, 'which the page may open again');

  // A lost message breaks it too, whichever end sees it. An end that was wanted doesn't.
  for (const [frames, broke] of [[[[0, 'p'], [2, 'p']], true], [[[0, 'x', 'part of the screen was lost on the way']], true], [[[0, 'x', 'nobody used it for 5 minutes']], false]] as const) {
    let why = '';
    const p = new Pipe(s.key, () => {}, { ready: () => {}, output: () => {}, end: (w) => (why = w) });
    for (const [n, kind, says] of frames) p.take(await frame(n, kind, says));
    await settle();
    assert.ok(why);
    assert.equal(p.broke, broke, why);
  }
});

test('signing an agent in again: the link, how it ended, and why a machine would not', async () => {
  const { signal } = new AbortController();
  const work = { agent: 'claude', account: 'work', state: 'signed-out' as const };
  /** Runs `ask` with a machine that answers it. */
  const with_ = async <T>(ask: () => Promise<T>, status: string, says: string): Promise<T> => {
    table.rows = [];
    const asked = ask();
    asked.catch(() => {});
    while (!table.rows.length) await new Promise((ok) => setTimeout(ok, 5));
    await answered(table.rows[0].id, status, says);
    return asked;
  };
  assert.deepEqual(await with_(() => accounts(me, t.machine, signal), 'done', JSON.stringify([work])), [work]);
  await assert.rejects(with_(() => accounts(me, t.machine, signal), 'rejected', "a browser can't send accounts"), (e: Error) => e instanceof Refused && /older than this page/.test(e.message));
  await assert.rejects(with_(() => signIn(me, t.machine, work, signal), 'done', JSON.stringify({ login: 'l', url: 'javascript:alert(1)', paste: true })), /no link/);

  const s = await with_(() => signIn(me, t.machine, work, signal), 'done', JSON.stringify({ login: 'login-1', url: 'https://claude.ai/x', paste: true }));
  const post = async (login: string, ev: object, as = key) => {
    const row = { id: crypto.randomUUID(), session_id: login, machine_id: t.machine };
    events.push({ ...row, body: await seal(as, text.encode(JSON.stringify(ev)), `sf-blive-v1:${row.id}:${login}:${t.machine}`) });
  };
  // Not from a machine of the person's: it isn't believed.
  await post('login-1', { k: 'error', text: 'forged' }, await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']));
  await post('login-1', { k: 'done', text: 'claude/work is signed in' });
  await signedIn(me, s, signal);
  await post('login-2', { k: 'error', text: "The code wasn't accepted." });
  await assert.rejects(signedIn(me, { ...s, login: 'login-2' }, signal), /wasn't accepted/);
});
