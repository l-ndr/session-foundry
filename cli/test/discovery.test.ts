// How `sf ls` finds and titles sessions: titles kept outside the transcript,
// injected context that must not become a title, first prompts past the
// head of a file, and full-text search of transcripts of any size.
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-discovery-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { listSessions, searchSessions } = await import('../src/catalog.js');
const { readerOf } = await import('../src/agents/index.js');
const { codexInfo, codexTitles } = await import('../src/agents/codex.js');
const { claudeInfo } = await import('../src/agents/claude.js');
const { fit, renderTranscript, sessionRows, shortPath } = await import('../src/render.js');
const { frame } = await import('../src/picker.js');
const { fileContainsAll, relativeTime, scanJsonl } = await import('../src/util.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const CODEX_ID = '019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f';
const CODEX_FIX = path.join(FIX, `rollout-2026-12-02T10-00-00-${CODEX_ID}.jsonl`);
const MiB = 1024 * 1024;

const json = (o: unknown) => JSON.stringify(o) + '\n';
const codexLine = (type: string, payload: unknown) => json({ timestamp: '2026-12-02T10:00:00.000Z', type, payload });
const codexUser = (text: string) => codexLine('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const codexAssistant = (text: string) => codexLine('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

function codexHome(name: string): string {
  const home = path.join(tmp, name);
  mkdirSync(path.join(home, 'sessions/2026/12/02'), { recursive: true });
  return home;
}

test('codex: the session index title wins, the last entry for an id counts, and search uses it', () => {
  const home = codexHome('codex-index');
  const file = path.join(home, 'sessions/2026/12/02', path.basename(CODEX_FIX));
  cpSync(CODEX_FIX, file);
  const index = path.join(home, 'session_index.jsonl');
  writeFileSync(index, json({ id: CODEX_ID, thread_name: 'First name', updated_at: '2026-12-02T10:01:00Z' }));
  appendFileSync(index, json({ id: CODEX_ID, thread_name: 'Wire up uptime probe', updated_at: '2026-12-02T10:02:00Z' }));
  appendFileSync(index, json({ id: 'someone-else', thread_name: 'Other', updated_at: '2026-12-02T10:03:00Z' }));
  assert.equal(codexTitles(home).get(CODEX_ID), 'Wire up uptime probe');

  const accounts = [{ agent: 'codex' as const, name: 'me', dir: home }];
  let [entry] = listSessions(accounts);
  assert.equal(entry.title, 'Wire up uptime probe');
  assert.deepEqual(searchSessions([entry], 'UPTIME probe').map((e) => e.id), [entry.id]);

  // A rename touches only the index, so the cached rollout metadata must not hide it.
  appendFileSync(index, json({ id: CODEX_ID, thread_name: 'Renamed again', updated_at: '2026-12-02T10:04:00Z' }));
  [entry] = listSessions(accounts);
  assert.equal(entry.title, 'Renamed again');

  // Without an index entry the title is still derived from the first prompt.
  writeFileSync(index, '');
  [entry] = listSessions(accounts);
  assert.equal(entry.title, 'Add a health check endpoint');
});

test('what a session holds reaches the terminal without its control codes', () => {
  const evil = 'a\x1b]0;owned\x07b\x1b[2Jc\rd';
  const entry = { id: 'ab12', agent: 'claude' as const, account: 'me', nativeId: 'x', path: 'x', updatedAt: new Date().toISOString(), sizeBytes: 0, title: evil, cwd: `/${evil}`, gitBranch: evil };
  const events = [
    { kind: 'message', role: 'user', text: evil },
    { kind: 'tool_call', name: 'shell', input: { command: evil }, callId: 'c' },
    { kind: 'tool_result', output: evil, isError: true, callId: 'c' },
  ];
  const text = [sessionRows([entry], { showRepo: true }), ...[true, false].map((full) => renderTranscript(entry, { ...entry, events } as any, { full }))].join('\n');
  assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f]|owned/);
  assert.match(text, /abcd/);
});

test('codex: app context is not a title, and a first prompt past the head is found', () => {
  const home = codexHome('codex-derived');
  const file = path.join(home, 'sessions/2026/12/02', `rollout-2026-12-02T10-00-00-${CODEX_ID}.jsonl`);
  writeFileSync(file, codexLine('session_meta', { id: CODEX_ID, cwd: '/home/dev/acme-app', timestamp: '2026-12-02T10:00:00.000Z' }));
  appendFileSync(file, codexUser('<external_codex_apps_open_page>\n{"url":"https://example.test"}\n</external_codex_apps_open_page>'));
  assert.equal(codexInfo(file, 'me')?.title, undefined);

  // Context followed by a real prompt in the same message keeps the prompt.
  appendFileSync(file, codexUser('<external_codex_apps_open_page>page</external_codex_apps_open_page>\nFix the login form'));
  assert.equal(codexInfo(file, 'me')?.title, 'Fix the login form');

  // A first prompt beyond the 256 KiB head.
  writeFileSync(file, codexLine('session_meta', { id: CODEX_ID, cwd: '/a', base_instructions: { text: 'x'.repeat(300 * 1024) } }));
  appendFileSync(file, codexUser('Profile the slow report page'));
  for (let i = 0; i < 40; i++) appendFileSync(file, codexAssistant(`step ${i} ${'y'.repeat(8 * 1024)}`));
  assert.equal(codexInfo(file, 'me')?.title, 'Profile the slow report page');
});

test('claude: IDE context is stripped from titles, and a first prompt past the head is found', () => {
  const dir = path.join(tmp, 'claude/projects/-a');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '6a1d9f00-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
  const user = (content: unknown, extra: object = {}) =>
    json({ type: 'user', cwd: '/a', timestamp: '2026-12-02T10:00:00.000Z', uuid: `u${Math.random()}`, message: { role: 'user', content }, ...extra });
  writeFileSync(
    file,
    user([
      { type: 'text', text: '<ide_opened_file>The user opened the file /a/src/app.ts in the IDE.</ide_opened_file>' },
      { type: 'text', text: 'Why does the build fail?' },
    ]),
  );
  assert.equal(claudeInfo(file, 'me')?.title, 'Why does the build fail?');

  writeFileSync(file, user('pasted context', { isMeta: true }).replace('pasted context', 'z'.repeat(100 * 1024)));
  appendFileSync(file, user('Split the billing module'));
  for (let i = 0; i < 12; i++) {
    appendFileSync(file, json({ type: 'assistant', timestamp: '2026-12-02T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `ok ${'w'.repeat(8 * 1024)}` }] } }));
  }
  assert.equal(claudeInfo(file, 'me')?.title, 'Split the billing module');
});

test('search reads big transcripts in chunks: words across chunk edges and lines, any case', () => {
  const file = path.join(tmp, 'big.jsonl');
  // "needle" straddles the first 1 MiB chunk edge; "Haystack" is on a later line in another chunk.
  writeFileSync(file, 'a'.repeat(MiB - 3) + 'NEEDLE' + '\n' + 'b'.repeat(2 * MiB) + '\n{"x":"HayStack"}\n');
  assert.equal(fileContainsAll(file, ['needle', 'haystack']), true);
  assert.equal(fileContainsAll(file, ['needle', 'missing']), false);
  // ASCII words are searched on bytes: next to multi-byte text, and at the very start and end.
  writeFileSync(file, 'NEEDLE ' + 'é'.repeat(MiB) + ' ünïcode Haystack');
  assert.equal(fileContainsAll(file, ['needle', 'haystack']), true);
  assert.equal(fileContainsAll(file, ['haystack', 'ünïcode']), true);
  assert.equal(fileContainsAll(file, ['haystackx']), false);
  // A multi-byte character split across a chunk edge still decodes.
  writeFileSync(file, 'c'.repeat(MiB - 1) + 'Ünïcode');
  assert.equal(fileContainsAll(file, ['ünïcode']), true);

  const entry = { id: 'k3f9', agent: 'codex' as const, nativeId: 'x', account: 'me', path: path.join(tmp, 'big.jsonl'), title: 'Something', updatedAt: '2026-12-02T10:00:00Z', sizeBytes: 0 };
  assert.equal(searchSessions([entry], 'something ünïcode').length, 1);
  assert.equal(searchSessions([{ ...entry, path: path.join(tmp, 'gone.jsonl') }], 'ünïcode').length, 0);
});

test('a folder is shown from ~ when it is the home folder or in it, not when its name only starts the same', () => {
  const home = process.env.HOME;
  try {
    for (const dir of ['/home/dev', '/home/dev/']) {
      process.env.HOME = dir;
      assert.deepEqual(['/home/dev/acme-app', '/home/dev', '/home/developer/app', '/home/devs', '/srv/home/dev/x'].map(shortPath), ['~/acme-app', '~', '/home/developer/app', '/home/devs', '/srv/home/dev/x']);
    }
  } finally {
    process.env.HOME = home;
  }
});

test('how long ago is in whole units that have passed: never 60m, 24h or a day too many', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const ago = (seconds: number) => relativeTime(new Date(now - seconds * 1000).toISOString(), now);
  const minutes = 60;
  const hours = 3600;
  assert.deepEqual([0, 59.9, 60, 89, 90, 59 * minutes + 40].map(ago), ['0s ago', '59s ago', '1m ago', '1m ago', '1m ago', '59m ago']);
  assert.deepEqual([1 * hours, 1.5 * hours, 23 * hours + 40 * minutes].map(ago), ['1h ago', '1h ago', '23h ago']);
  assert.deepEqual([24 * hours, 47 * hours, 48 * hours].map(ago), ['1d ago', '1d ago', '2d ago']);
  // A clock that is behind the other machine's shows no time to come.
  assert.equal(ago(-30), '0s ago');
  assert.deepEqual([relativeTime(undefined), relativeTime('not a date')], ['', '']);
});

test('the picker draws each line within the terminal, however narrow, so the next drawing goes over all of it', () => {
  const entry = (id: string, title: string) => ({ id, agent: 'claude' as const, nativeId: id, account: 'default', path: `/x/${id}`, title, cwd: '/home/dev/acme-app', updatedAt: '2026-12-02T10:00:00Z', sizeBytes: 0, state: 'running' });
  const entries = [entry('k3f9', 'Fix the login bug: users with a + in their email cannot sign in'), entry('9kx8', '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600} and more of it'), entry('fcb0', 'Short')];
  const shown = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, '');
  for (const columns of [200, 100, 66, 65, 40, 24, 10, 2]) {
    for (const all of [true, false]) {
      const lines = frame(entries, 1, { all, columns, rows: 20, above: 0 });
      assert.equal(lines.length, 4, 'a line a session, and the keys');
      for (const l of lines) assert.ok(shown(l).length < columns && !/[\uD800-\uDBFF]$/.test(shown(l)), `${columns} columns: ${JSON.stringify(shown(l))}`);
      assert.ok(shown(frame([], 0, { all, columns, rows: 20, above: 0 })[0]).length < columns);
    }
  }
  const wide = frame(entries, 1, { all: true, columns: 200, rows: 20, above: 0 }).map(shown);
  assert.match(wide[0], /^  k3f9  claude\/default .* cannot sign in$/);
  assert.match(wide[1], /^> 9kx8 /);
  assert.match(wide[3], /^  ↑↓ move · enter fork · s show · d delete · a this repo · q quit$/);
  // Colours take no room, and end where they did.
  assert.equal(fit('\x1b[36mk3f9\x1b[0m  claude/default', 8), '\x1b[36mk3f9\x1b[0m  cl');
  assert.equal(fit('\x1b[7m> \x1b[36mk3f9\x1b[0m\x1b[0m', 3), '\x1b[7m> \x1b[36mk\x1b[0m\x1b[0m');
  assert.equal(fit('ab\u{1F600}', 3), 'ab');
});

test('search on this machine reads the text as the cloud search does: "a phrase", -word, or', () => {
  const dir = path.join(tmp, 'asked');
  mkdirSync(dir, { recursive: true });
  const session = (name: string, title: string, said: string) => {
    const file = path.join(dir, `${name}.jsonl`);
    writeFileSync(file, json({ type: 'user', message: { role: 'user', content: said } }));
    return { id: name, agent: 'claude' as const, nativeId: name, account: 'me', path: file, title, cwd: '/home/dev/acme-app', gitBranch: 'main', updatedAt: '2026-12-02T10:00:00Z', sizeBytes: 0 };
  };
  const entries = [
    session('login', 'Fix the login bug', 'Users with a + in their email cannot sign in. Run it with --dry-run first'),
    session('health', 'Add a health check', 'GET /health, then fix the bug in the login page footer'),
    session('gone', 'Tidy up', 'nothing of note, for now'),
  ];
  const found = (text: string) => searchSessions(entries, text).map((e) => e.id);
  assert.deepEqual(found('login bug'), ['login', 'health'], 'every word, anywhere');
  assert.deepEqual(found('"login bug"'), ['login'], 'a phrase is one thing to find');
  assert.deepEqual(found('"LOGIN Bug"'), ['login']);
  assert.deepEqual(found('"bug login"'), []);
  assert.deepEqual(found('"login"'), ['login', 'health']);
  assert.deepEqual(found('"cannot sign in" email'), ['login'], 'in the transcript as in the title');
  assert.deepEqual(found('"login page'), ['health'], 'a quote left open runs to the end');
  assert.deepEqual(found('login -zzz'), ['login', 'health']);
  assert.deepEqual(found('login -footer'), ['login'], 'not there, in the transcript');
  assert.deepEqual(found('bug -"health check"'), ['login'], 'nor in the title');
  assert.deepEqual(found('-login'), ['gone']);
  assert.deepEqual(found('footer or email'), ['login', 'health']);
  assert.deepEqual(found('"health check" or tidy -note'), ['health'], 'each side of or with its own words');
  assert.deepEqual(found('zzz or yyy'), []);
  // Words with a dash in them, and flags, are words; so is "or" in quotes, or with nothing around it.
  assert.deepEqual(found('--dry-run'), ['login']);
  assert.deepEqual(found('sign-in or acme-app'), ['login', 'health', 'gone']);
  assert.deepEqual(found('"or" now'), ['gone']);
  assert.deepEqual(found('or'), ['gone']);
  assert.deepEqual(found('  '), ['login', 'health', 'gone']);
  // One that can't be read any more is not found, whatever is asked.
  assert.deepEqual(searchSessions([{ ...entries[0], path: path.join(dir, 'missing.jsonl') }], 'zzz or -zzz'), []);
});

test('a transcript that can’t be read now is looked at again', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'file permissions' }, () => {
  const home = codexHome('codex-blocked');
  const file = path.join(home, 'sessions/2026/12/02', path.basename(CODEX_FIX));
  cpSync(CODEX_FIX, file);
  chmodSync(file, 0);
  const accounts = [{ agent: 'codex' as const, name: 'me', dir: home }];
  assert.equal(listSessions(accounts).length, 0);
  chmodSync(file, 0o600);
  assert.equal(listSessions(accounts).length, 1);
});

test('scanJsonl stops early and handles lines larger than a chunk', () => {
  const file = path.join(tmp, 'lines.jsonl');
  writeFileSync(file, json({ n: 1, big: 'q'.repeat(3 * MiB) }) + 'not json\n' + json({ n: 2 }) + json({ n: 3 }));
  const seen: number[] = [];
  scanJsonl(file, (l) => {
    seen.push(l.n);
    return l.n === 2;
  });
  assert.deepEqual(seen, [1, 2]);
  const capped: number[] = [];
  scanJsonl(file, (l) => void capped.push(l.n), MiB);
  assert.deepEqual(capped, []);
});

test('a line that is not what its agent writes takes no list down: every field, as everything it should not be', () => {
  const WRONG = [5, true, null, ['x'], { a: 1 }, '', 'not a date'];
  const CLAUDE_ID = '7b2e0a11-1b2c-4d3e-8f40-a1b2c3d4e5f6';
  const at = (i: number) => `2026-12-02T10:00:0${i}.000Z`;
  const claude = [
    { type: 'user', sessionId: CLAUDE_ID, parentUuid: null, isSidechain: false, isMeta: false, cwd: '/home/dev/app', gitBranch: 'main', timestamp: at(0), uuid: 'u1', message: { role: 'user', content: 'Fix the login bug' } },
    { type: 'assistant', sessionId: CLAUDE_ID, parentUuid: 'u1', cwd: '/home/dev/app', timestamp: at(1), uuid: 'a1', message: { role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', sessionId: CLAUDE_ID, parentUuid: 'a1', cwd: '/home/dev/app', timestamp: at(2), uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.ts', is_error: false }] } },
    { type: 'user', sessionId: CLAUDE_ID, parentUuid: 'u2', cwd: '/home/dev/app', timestamp: at(3), uuid: 'u3', message: { role: 'user', content: [{ type: 'text', text: 'And the tests' }] } },
    { type: 'custom-title', sessionId: CLAUDE_ID, customTitle: 'Login fix' },
    { type: 'assistant', sessionId: CLAUDE_ID, parentUuid: 'u3', cwd: '/home/dev/app', gitBranch: 'main', timestamp: at(4), uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ];
  const item = (i: number, payload: object) => ({ timestamp: at(i), type: 'response_item', payload });
  const codex = [
    { timestamp: at(0), type: 'session_meta', payload: { id: CODEX_ID, timestamp: at(0), cwd: '/home/dev/app', git: { branch: 'main' }, model_provider: 'openai' } },
    { timestamp: at(0), type: 'turn_context', payload: { cwd: '/home/dev/app', model: 'm' } },
    item(1, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a health check' }] }),
    item(2, { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] }),
    item(3, { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"command":["ls"]}' }),
    item(4, { type: 'function_call_output', call_id: 'c1', output: '{"output":"a.ts"}' }),
    item(5, { type: 'local_shell_call', call_id: 'c2', action: { command: ['ls'] } }),
    item(6, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }),
  ];
  /** Every place in a value, as the keys that lead to it. */
  const places = (v: unknown, at: (string | number)[] = []): (string | number)[][] =>
    v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [[...at, k], ...places(x, [...at, k])]) : [];
  const changed = (line: object, place: (string | number)[], to: unknown) => {
    const copy = structuredClone(line) as any;
    place.slice(0, -1).reduce((o, k) => o[k], copy)[place.at(-1)!] = to;
    return copy;
  };

  const homes = { claude: path.join(tmp, 'odd-claude'), codex: codexHome('odd-codex') };
  const files = {
    claude: path.join(homes.claude, 'projects', '-home-dev-app', `${CLAUDE_ID}.jsonl`),
    codex: path.join(homes.codex, 'sessions/2026/12/02', `rollout-2026-12-02T10-00-00-${CODEX_ID}.jsonl`),
  };
  mkdirSync(path.dirname(files.claude), { recursive: true });
  const accounts = [{ agent: 'claude' as const, name: 'me', dir: homes.claude }, { agent: 'codex' as const, name: 'me', dir: homes.codex }];
  const write = (agent: 'claude' | 'codex', lines: unknown[]) => writeFileSync(files[agent], lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const TEXT = ['id', 'agent', 'nativeId', 'account', 'path', 'updatedAt'] as const;
  const MAYBE = ['cwd', 'gitBranch', 'title', 'createdAt', 'lastMessage'] as const;

  /** Lists, searches and (but for what only sf's cache says) shows as the commands do; the session with the odd line is still one of the two. */
  const check = (what: string, show = true) => {
    const list = listSessions(accounts);
    assert.deepEqual(list.map((e) => e.agent).sort(), ['claude', 'codex'], what);
    for (const e of list) {
      for (const k of TEXT) assert.equal(typeof e[k], 'string', `${what}: ${k}`);
      for (const k of MAYBE) assert.ok(e[k] === undefined || typeof e[k] === 'string', `${what}: ${k}`);
      assert.ok(!Number.isNaN(Date.parse(e.updatedAt)), `${what}: updatedAt ${e.updatedAt}`);
      if (show) renderTranscript(e, readerOf(e.agent).read(e.path), { full: true });
    }
    sessionRows(list, { showRepo: true, width: 100 });
    searchSessions(list, 'login nowhere');
    return list;
  };

  let cases = 0;
  for (const [agent, lines] of [['claude', claude], ['codex', codex]] as const) {
    write('claude', claude);
    write('codex', codex);
    for (let i = 0; i < lines.length; i++) {
      for (const to of WRONG) {
        // The whole line, then each place in it.
        for (const place of [undefined, ...places(lines[i])]) {
          const line = place ? changed(lines[i], place, to) : to;
          write(agent, lines.map((l, j) => (j === i ? line : l)));
          check(`${agent} line ${i} ${place?.join('.') ?? ''} = ${JSON.stringify(to)}`);
          cases++;
        }
      }
    }
  }
  assert.ok(cases > 1000, `${cases} cases`);

  // A field that is something else gives way to the next best: the first prompt for a title, the line before for a time or a branch.
  write('codex', codex);
  write('claude', claude.map((l, i) => (i === 4 ? { ...l, customTitle: ['a'] } : i === 5 ? { ...l, timestamp: 12345, gitBranch: 5 } : i === 0 ? { ...l, cwd: 123 } : l)));
  const [odd] = check('next best').filter((e) => e.agent === 'claude');
  assert.deepEqual([odd.title, odd.updatedAt, odd.gitBranch, odd.cwd], ['Fix the login bug', at(3), 'main', undefined]);
  write('claude', claude);
  write('codex', codex.map((l, i) => (i === 0 ? { ...l, payload: { ...l.payload, id: 5, cwd: ['x'] } } : i === 7 ? { ...l, timestamp: 5 } : l)));
  const [rollout] = check('next best').filter((e) => e.agent === 'codex');
  assert.deepEqual([rollout.nativeId, rollout.updatedAt, rollout.cwd], [CODEX_ID, at(5), undefined]);

  // The same from sf's own cache, were something odd in it: read again, not believed.
  const cache = path.join(process.env.SF_STATE_DIR!, 'index-cache.json');
  const saved = JSON.parse(readFileSync(cache, 'utf8'));
  for (const to of WRONG) {
    for (const place of places(saved[files.claude].session)) {
      const poisoned = structuredClone(saved);
      poisoned[files.claude].session[place[0]] = to;
      writeFileSync(cache, JSON.stringify(poisoned));
      check(`cache ${place[0]} = ${JSON.stringify(to)}`, false);
    }
  }
  for (const whole of ['null', '5', '[]', '"x"', JSON.stringify({ [files.claude]: null })]) {
    writeFileSync(cache, whole);
    check(`cache ${whole}`);
  }
});
