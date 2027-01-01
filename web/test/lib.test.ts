// Unit tests for the pieces with rules in them: display helpers, the access map,
// what is safe to open. Run: npm test (node --test, TypeScript stripped, react-server conditions).

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { branch, curve, graph, GREY, hues, layout, lineage, tree } = await import('../lib/access.ts');
const { ago, attachCommand, progressOf, repoOf, shellWord, size, stateOf, titleOf, toldOf } = await import('../lib/format.ts');
const { asked, blocks, ending, found, plainLine, spans } = await import('../lib/markdown.ts');
const { overlaps, personName } = await import('../lib/overlap.ts');

test('copied commands use the full cloud id and keep document paths together', () => {
  const id = '0123456789abcdef0123456789abcdef';
  const session = { id, attach: 'sf attach native-id' };
  assert.equal(attachCommand(session), `sf attach ${id}`);
  assert.equal(attachCommand({ ...session, owner: 'teammate' }), '');
  assert.equal(attachCommand({ id, attach: null }), '');
  assert.equal(shellWord("docs/it's $HOME.md"), "'docs/it'\\''s $HOME.md'");
});

test('dashboard progress comes from the raw plan, including when no steps are done', () => {
  const plan = [{ state: 'doing' as const, text: 'Test' }, { state: 'todo' as const, text: 'Review' }];
  assert.equal(progressOf({ plan }).count, '0 of 2');
  const progress = progressOf({ plan: [{ state: 'done', text: 'Build' }, ...plan], last: 'Building' });
  assert.equal(progress.count, '1 of 3');
  assert.equal(progress.step, 'Test');
  assert.equal(progressOf({ last: 'Uploading' }).step, 'Uploading');
  assert.equal(progressOf({ plan: [] }).count, undefined);
});

test('states group into needs you, working and done', () => {
  assert.equal(stateOf({ state: 'waiting' }).group, 'you');
  assert.equal(stateOf({ state: 'error' }).group, 'you');
  assert.equal(stateOf({ state: 'running' }).group, 'work');
  assert.equal(stateOf({ state: null }).group, 'done');
  // Its turn is over, and only what it started still runs.
  assert.equal(stateOf({ state: 'running', progress: { last: 'waiting for the tests and 2 more' } }).group, 'background');
  assert.equal(stateOf({ state: 'waiting', progress: { last: 'waiting for the tests' } }).group, 'you');
  assert.equal(progressOf({ last: 'waiting for the tests and 2 more' }).step, 'The tests and 2 more', 'the page says that it waits');
  assert.equal(titleOf({ title: '[REDACTED:env_value] go-live review' }), '••• go-live review');
  assert.equal(titleOf({ title: null }), 'Untitled session');
  assert.equal(progressOf({ last: 'exec' }).step, 'Running a command');
  assert.equal(progressOf({ last: 'waiting for v2.1: the deploy' }).step, 'v2.1: the deploy');
  assert.equal(progressOf({ last: 'editing a.ts' }).step, 'Editing a.ts');
  assert.equal(repoOf('/home/you/code/web-app/'), 'web-app');
  assert.equal(repoOf('C:\\code\\api'), 'api');
  assert.equal(size(3120), '3.0 KB');
  const now = Date.parse('2026-12-21T12:00:00Z');
  assert.equal(ago('2026-12-21T11:59:30Z', now), 'just now');
  assert.equal(ago('2026-12-21T11:15:00Z', now), '45 min ago');
});

test('what an agent wrote splits into paragraphs, lists, code and tables', () => {
  const got = blocks('# Done\n\nTwo **fixes** in `a.ts`:\n- one\n  and more\n- two\n\n```sh\n- not a list\n```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n1. first');
  assert.deepEqual(got, [
    { kind: 'h', text: 'Done' },
    { kind: 'p', text: 'Two **fixes** in `a.ts`:' },
    { kind: 'ul', items: ['one and more', 'two'] },
    { kind: 'code', text: '- not a list' },
    { kind: 'table', rows: [['a', 'b'], ['1', '2']] },
    { kind: 'ol', items: ['first'] },
  ]);
  assert.deepEqual(spans('a `b` **c**'), [{ kind: 'text', text: 'a ' }, { kind: 'code', text: 'b' }, { kind: 'text', text: ' ' }, { kind: 'b', text: 'c' }]);
  assert.equal(plainLine('## Hi\n\n- **one**\n- [two](https://example.com)'), 'Hi · one · two');
  assert.equal(plainLine('**What I do:**\n- one\n- two'), 'What I do: one · two');
  assert.equal(ending('Short. Keep it?'), 'Short. Keep it?');
  assert.equal(ending('All 412 tests pass. The fix changes a limit. Keep that?', 40), 'The fix changes a limit. Keep that?');
  assert.equal(ending(''), '');
  assert.deepEqual(blocks('---\nname: a\n---\none\n\n---\n* * *\n- two'), [{ kind: 'code', text: 'name: a' }, { kind: 'p', text: 'one' }, { kind: 'hr' }, { kind: 'hr' }, { kind: 'ul', items: ['two'] }]);
  assert.deepEqual(blocks('```\nnever closed'), [{ kind: 'code', text: 'never closed' }]);
});

test('a link shows its words and its address, and code stays as it was typed', () => {
  const shown = (s: string) => spans(s).map((x) => (x.kind === 'code' ? `\`${x.text}\`` : x.kind === 'b' ? `**${x.text}**` : x.text)).join('');
  assert.equal(shown('Call `handlers[name](event)` for each one.'), 'Call `handlers[name](event)` for each one.');
  assert.equal(shown('matrix[i](j) and a[0](1)'), 'matrix[i](j) and a[0](1)', 'code without its backticks is no link');
  assert.equal(shown('I opened [PR 12](https://github.com/acme/app/pull/12) for it.'), 'I opened PR 12 for it.');
  assert.equal(shown('See [the docs](https://en.wikipedia.org/wiki/Foo_(bar)) here.'), 'See the docs here.');
  assert.equal(shown('In [`web/lib/wire.ts`](web/lib/wire.ts) and [the page](web/app/s/[id]/page.tsx).'), 'In `web/lib/wire.ts` and the page (web/app/s/[id]/page.tsx).');
  assert.equal(shown('[app/[id]/page.tsx](app/[id]/page.tsx), ![shot](a.png)'), 'app/[id]/page.tsx, shot (a.png)');
  assert.equal(shown('**[PR 12](https://example.com/12)** is **ready `now`**'), '**PR 12** is **ready now**');
  assert.equal(shown('[ ] todo, [a] (b), [x](y z)'), '[ ] todo, [a] (b), [x](y z)', 'not a link: shown as typed');
  assert.deepEqual(spans('[two](https://example.com)', false), [{ kind: 'text', text: 'two' }]);
  const links = (s: string) => spans(s).flatMap((x) => (x.href ? [[x.text, x.href]] : []));
  assert.deepEqual(links('**[PR 12](https://example.com/12)**, [`a.ts`](https://example.com/a) and [it](web/a.ts)'), [['PR 12', 'https://example.com/12'], ['a.ts', 'https://example.com/a']]);
  assert.deepEqual(links('It is out (https://example.com/a_(b)). See https://example.com/x?y=1, or `https://example.com/z`.').map(([, to]) => to), ['https://example.com/a_(b)', 'https://example.com/x?y=1']);
  assert.deepEqual(links('[a](javascript:alert(1)) [b](http://example.com) [c](data:text/html,x)'), [], 'only https goes anywhere');
  assert.equal(shown('[bank.example](https://other.example/in)'), 'bank.example (https://other.example/in)', 'words that name another site');
  // However long a line of brackets is, reading it takes no longer than its length.
  const from = Date.now();
  for (const s of ['['.repeat(200_000), '[ '.repeat(1000) + '[x] '.repeat(50_000), '[a](('.repeat(40_000), '[`a'.repeat(50_000), `https://a${')'.repeat(50_000)}`, `https://a${').'.repeat(30_000)}`]) spans(s);
  assert.ok(Date.now() - from < 2000);
});

test('a search marks each word looked for, and leaves no half of a mark', () => {
  assert.deepEqual(found('worktree** and the `Branch` of it', 'branch worktree'), { from: 0, parts: ['', 'worktree', ' and the ', 'Branch', ' of it'] });
  assert.deepEqual(found('nothing like it', 'c++'), { from: 0, parts: ['nothing like it'] });
  assert.ok(found(`${'word '.repeat(60)}here`, 'here').from > 0);
});

test('overlaps: two people on one branch, or both working in one folder', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const s = (id: string, owner: string | null, folder: string, branch: string, state: string, hours = 0): any => ({ id, owner, folder, branch, state, updated_at: new Date(now - hours * 3600_000).toISOString() });
  const at = (...l: any[]) => overlaps(l, 'me@x.io', now).map((o) => [o.repo, o.branch, o.sessions.map((x) => x.id).join()]);
  assert.deepEqual(at(s('1', null, '/a/web', 'billing', 'idle', 3), s('2', 'ben@x.io', '/b/web', 'billing', 'running')), [['web', 'billing', '1,2']]);
  assert.deepEqual(at(s('1', null, '/a/web', 'main', 'running'), s('2', 'ben@x.io', 'C:\\b\\web', 'main', 'waiting')), [['web', null, '1,2']], 'main is no overlap by itself, both working is');
  assert.deepEqual(at(s('1', null, '/a/web', 'main', 'idle', 1), s('2', 'ben@x.io', '/b/web', 'main', 'running')), [], 'one of them is done');
  assert.deepEqual(at(s('1', null, '/a/web', 'x', 'running'), s('2', null, '/a/web', 'x', 'running')), [], 'one person');
  assert.deepEqual(at(s('1', null, '/a/web', 'x', 'idle', 30), s('2', 'ben@x.io', '/b/web', 'x', 'running')), [], 'a day ago');
  assert.equal(personName('dan.smith@x.io'), 'Dan');
});

test('the export reads what sf stored: p1. records and c0. files', async () => {
  const { brotliCompressSync } = await import('node:zlib');
  const { record, fileText } = await import('../lib/stored.ts');
  assert.deepEqual(record('p1.{"role":"user","text":"hi"}'), { role: 'user', text: 'hi' });
  assert.equal(record('something else'), 'something else');
  assert.equal(record(null), null);
  const stored = (text: string) => Buffer.concat([Buffer.from('c0.'), brotliCompressSync(text)]);
  assert.equal(fileText(stored('# Plan'), 1024), '# Plan');
  assert.throws(() => fileText(Buffer.from('zz.'), 1024), /unknown file format/);
  // A few bytes that open to 8 MB: it stops at the limit and never holds them.
  const bomb = stored('a'.repeat(8 * 1024 ** 2));
  assert.ok(bomb.length < 100);
  assert.throws(() => fileText(bomb, 1024 ** 2), /it opens to more than 1 MB/);
  assert.throws(() => fileText(Buffer.from('c0.not brotli'), 1024), (err: Error) => !/opens to more/.test(err.message));
});

test('after sign-in, only a page on this site', async () => {
  const { safeNext } = await import('../lib/origin.ts');
  for (const ok of ['/app', '/start?interval=year', '/oauth/authorize?client_id=a&redirect_uri=https%3A%2F%2Fx.io%2Fcb&state=%2F%2F']) assert.equal(safeNext(ok), ok);
  for (const bad of [null, undefined, '', 'app', 'https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', '\t//evil.example', '/..//evil.example', '/.//evil.example', 'javascript:alert(1)']) {
    assert.equal(safeNext(bad), '/app', JSON.stringify(bad));
  }
});

test('the access map gives each person one colour, and grey once the colours run out', () => {
  const six = hues(['a@x', 'g@x', 'm@x', 's@x', 'b@x', 'c@x']);
  assert.equal(new Set(six.values()).size, 6, 'a taken colour goes to the next free one');
  assert.ok(![...six.values()].includes(GREY));
  assert.equal(hues([...six.keys(), 'z@x']).get('z@x'), GREY);
  assert.equal(hues([...six.keys(), 'z@x']).get('a@x'), six.get('a@x'), 'someone new changes nobody else');
});

test('the access map says what each person may do, and never more', () => {
  const people = ['ann@x', 'bob@x', 'cat@x'].map((email) => ({ email, note: '', roles: [], groups: [] }));
  const web = { project: 'web', folder: 'web-app' };
  const infra = { project: null, folder: 'infra' };
  const { nodes, lines } = graph({
    depends: false, more: 0,
    folders: [{ ...web, owners: [{ owner: 'ann@x', sessions: 3 }, { owner: 'cat@x', sessions: 1 }] }, { ...infra, owners: [] }],
    access: [
      { ...web, who: 'ann@x', can: ['see', 'read', 'steer'], as: 'Admin' },
      { ...web, who: 'bob@x', can: ['see', 'steer'], as: 'lead' },
      { ...infra, who: 'bob@x', can: ['see', 'read'], as: 'Member' },
      { ...web, who: 'gone@x', can: ['see'], as: 'base' },
    ],
  }, people, [], (_, n) => `${n} sessions`, (who, project) => (project === null && who === 'bob@x' ? '3 Jan' : undefined));
  assert.deepEqual(Object.fromEntries(lines.map((l) => [`${l.from} ${l.to}`, `${l.level}: ${l.says}`])), {
    'ann@x folder:web/web-app': 'steer: Steers', 'bob@x folder:web/web-app': 'steer: Steers, no transcripts',
    'bob@x folder:/infra': 'read: Reads all until 3 Jan', 'cat@x folder:web/web-app': 'own: Only their own',
  });
  const folder = nodes.find((n) => n.name === 'web-app')!;
  assert.equal(folder.note, '4 sessions');
  assert.equal(folder.owns[0].hue, nodes.find((n) => n.id === 'ann@x')!.hue, 'a share has its owner\'s colour');
});

test('everything on the access map fits its canvas without overlapping, on a phone too', () => {
  const nodes = [...Array(12)].map((_, i) => ({ id: String(i), kind: (['person', 'folder', 'group'] as const)[i % 3], name: '', hue: 0, note: '', owns: [], depth: i % 8, under: null }));
  for (const width of [320, 350, 884]) {
    const { at, height } = layout(nodes, width);
    const boxes = [...at.values()];
    for (const b of boxes) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= width && b.y + b.h <= height);
    for (const a of boxes) for (const b of boxes) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }
  assert.match(curve({ x: 0, y: 0, w: 10, h: 10 }, { x: 100, y: 0, w: 10, h: 10 }), /^M10 5C.* 100 5$/);
});

test('people stand in a tree: owners, admins, groups with their leads first, then the rest', () => {
  const p = (email: string, roles: string[] = [], groups: string[] = []) => ({ email, note: '', roles, groups });
  const groups = [{ name: 'back', parent: null, leads: ['cat@x'] }, { name: 'pay', parent: 'back', leads: [] }];
  const at = tree([p('bob@x', [], ['back']), p('ann@x', ['Admin'], ['back']), p('cat@x', [], ['back', 'pay']), p('dan@x', [], ['pay']), p('eve@x'), p('oli@x', ['Owner'])], groups);
  assert.deepEqual(at.map((n) => `${n.depth} ${n.id} < ${n.under}`), [
    '0 oli@x < null', '1 ann@x < oli@x', '2 group:back < ann@x', '3 cat@x < group:back', '3 bob@x < group:back',
    '3 group:pay < group:back', '4 dan@x < group:pay', '2 eve@x < ann@x',
  ]);
  assert.deepEqual(lineage(groups, 'pay'), ['pay', 'back']);
  assert.deepEqual(tree([p('me@x')], []), [{ id: 'me@x', depth: 0, under: null }], 'someone who sees only themselves');
});

test('the link from someone to their manager holds wherever either is dragged', () => {
  const above = { x: 300, y: 300, w: 180, h: 52 };
  const inside = (b: typeof above, x: number, y: number) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  for (let x = 0; x <= 700; x += 20) for (let y = 0; y <= 600; y += 20) {
    const below = { x, y, w: 150, h: 52 };
    const [, x1, y1, y2, x2] = /^M(\S+) (\S+)V(\S+)H(\S+)$/.exec(branch(above, below))!.map(Number);
    assert.ok(inside(above, x1, y1) && inside(below, x2, y2), `joined at ${x},${y}`);
  }
});

test('a card shows the question on its own only when the message ends in a short one', () => {
  assert.deepEqual(asked('All 412 tests pass. Should I keep that, or only change the test?'), { lead: 'All 412 tests pass.', ask: 'Should I keep that, or only change the test?' });
  assert.deepEqual(asked('Two ways: A or B. Which one?'), { lead: 'Two ways: A or B.', ask: 'Which one?' });
  assert.deepEqual(asked('Should I push? I will wait.'), { lead: 'Should I push? I will wait.', ask: '' });
  assert.deepEqual(asked(''), { lead: '', ask: '' });
});

test('what a machine did with a message is said in a few words, and when it can\'t approve anything', () => {
  assert.deepEqual(toldOf('sent'), { text: 'Delivered', soft: undefined });
  assert.deepEqual(toldOf('answered the question'), { text: 'Delivered', soft: undefined });
  assert.match(toldOf('delivered: the session is working in a terminal there and reads it after its current step').text, /current step/);
  assert.deepEqual(toldOf("queued: idle for long. Claude Code takes it as a request, never as the user's approval: x"), { text: 'It reads this when its next turn starts', soft: 'terminal' });
  assert.equal(toldOf("delivered: the session is working in a terminal there. Claude Code takes it as a request, never as the user's approval: x").soft, 'work');
  assert.deepEqual(toldOf('typed: the session has it as your own words'), { text: 'Delivered', soft: undefined });
  assert.match(toldOf('held: someone is attached to this session').text, /^Held/);
});

test('a sign-in link that signs nobody in says why, in each shape it comes back in', async () => {
  const { whyNot } = await import('../lib/origin.ts');
  const back = (query: string, asked: boolean) => whyNot(new URL(`http://127.0.0.1:3000/auth/callback?${query}`).searchParams, asked);
  // Opened where nobody asked for it: the link was good, so "expired" would send the person round in circles.
  assert.equal(back('code=5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6&next=%2Fapp', false), 'browser');
  assert.equal(back('code=5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6&next=%2Fapp', true), 'callback');
  // What Supabase sends back for a link that was used or is too old.
  assert.equal(back('error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired&next=%2Fapp', false), 'callback');
  assert.equal(back('error=server_error&error_description=Database+error+saving+new+user', true), 'invite');
});
