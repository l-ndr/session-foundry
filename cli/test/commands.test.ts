import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { OPS } from '../../setup/supabase/functions/sf-api/index.js';
import { onScreen } from '../src/cli/common.js';
import { TOOLS } from '../../setup/supabase/functions/sf-api/tools.js';
import { commandLine, localTools, runCommand } from '../src/mcp.js';
import { cliFile, shellQuote } from '../src/util.js';

// One command, one endpoint: an API operation or MCP tool is a command of sf,
// under its name and with its arguments and flags. And each command does one
// job, with flags that all work.

// As an agent records its folder: macOS's temporary folder is a link.
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sf-commands-')));
const state = path.join(tmp, 'state');
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const env = { ...process.env, SF_STATE_DIR: state, SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file', NO_COLOR: '1' };
const sf = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', cwd: tmp });

test('an empty target cannot select a session, account or machine by default', () => {
  for (const id of ['', '  ']) {
    const sent = sf('send', id, 'do it', '--now');
    assert.notEqual(sent.status, 0);
    assert.match(sent.stderr, /usage: sf send <id>/);
    assert.match(sf('sync', 'allow', 'abcd', id).stderr, /usage: sf sync allow <id>/);
  }
  assert.match(sf('new', 'codex', '--on=', '--dir', 'repo', 'work').stderr, /--on needs a value/);
  assert.match(sf('fork', '--account', ' ').stderr, /--account needs a value/);
  assert.match(sf('trust', 'token', 'limited', '--project=').stderr, /--project needs a value/);
});

test('rejects inherited object names and non-finite or unsafe counts before running commands', () => {
  for (const name of ['constructor', '__proto__']) {
    const result = sf('ls', '--agent', name);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown agent/);
  }
  assert.match(sf('replies', '--wait', 'Infinity').stderr, /--wait takes minutes/);
  assert.match(sf('ls', '-n', '9007199254740992').stderr, /positive number/);
});

/** A command's flags and its own help lines, from sf <command> --help. */
function help(name: string) {
  const words = name.split('_');
  const out = sf(words[0], '--help').stdout;
  const flags = [...(/^Flags: (.*)$/m.exec(out)?.[1] ?? '').matchAll(/--?([a-z][\w-]*)/g)].map((m) => m[1]);
  // "sf skills rm|restore <name>" is both sf skills rm and sf skills restore.
  const lines = [...out.matchAll(/^ {2}sf (.*)$/gm)].map((m) => m[1]);
  const own = lines.filter((l) => {
    const said = l.split(' ');
    return words.every((w, i) => said[i]?.split('|').includes(w));
  });
  return { flags, own };
}

/** Reading a long answer in parts: the API's own, since a terminal scrolls. */
const PAGING = ['n', 'before', 'offset', 'length'];

// But for save: it keeps the chat an app is in (op.app), and a terminal has none.
test('every API operation and MCP tool is a command, with its arguments and flags', () => {
  const all: [string, string[]][] = [
    ...Object.entries(OPS).filter(([, op]) => !op.rest && !op.app).map(([n, op]) => [n, Object.keys(op.input)] as [string, string[]]),
    ...Object.entries(TOOLS).map(([n, t]) => [n, Object.keys(t.input)] as [string, string[]]),
  ];
  assert.equal(new Set(all.map(([n]) => n)).size, all.length, 'no name is both');
  for (const [name, inputs] of all) {
    const { flags, own } = help(name);
    assert.ok(own.length, `${name}: there is no command sf ${name.replace('_', ' ')}`);
    for (const k of inputs) {
      const flag = flags.includes(k.replaceAll('_', '-'));
      const arg = own.some((l) => new RegExp(`[<["]${k}[>\\]"]`).test(l));
      assert.ok(flag || arg || PAGING.includes(k) || TOOLS[name]?.stdin?.input === k, `${name}: sf ${name.replace('_', ' ')} has no ${k}`);
    }
  }
});

test('the API names the commands that need a machine, and sf mcp has each of them', () => {
  // sf mcp --local has one machine, so no tool or input is about another, and new starts there.
  const here = localTools('mini');
  assert.deepEqual(Object.keys(TOOLS).filter((t) => !here[t]), ['accounts', 'accounts_add', 'accounts_login', 'accounts_rename', 'accounts_rm', 'trust', 'upgrade']);
  assert.ok(Object.values(here).every((t) => !('on' in t.input)));
  assert.ok(commandLine('new', { agent: 'claude', prompt: 'hi', dir: '/w' }, here).argv.includes('--on=mini'));
  assert.throws(() => commandLine('new', { agent: 'claude', prompt: 'hi', dir: '/w', on: 'other' }, here), /takes no on/);
});

test('a tool call becomes its command line, values never read as flags', () => {
  assert.deepEqual(commandLine('new', { agent: 'claude', prompt: '-y do it', on: 'mini', dir: 'shop', name: '--x' }).argv, ['new', '--json', '--on=mini', '--dir=shop', '--name=--x', '--', 'claude', '-y do it']);
  assert.deepEqual(commandLine('skills_save', { text: '---', base: 0 }), { argv: ['skills', 'save', '--json', '--base=0', '--', '-'], stdin: '---' });
  assert.deepEqual(commandLine('accounts_login', { agent: 'claude', name: 'work', on: 'mini', code: 'abc#1' }), { argv: ['accounts', 'login', '--json', '--on=mini', '--code', '--', 'claude', 'work'], stdin: 'abc#1' });
  assert.deepEqual(commandLine('deny', { id: 'k3f9', request: 'ab12' }).argv, ['deny', '--json', '--request=ab12', '--', 'k3f9']);
  assert.throws(() => commandLine('send', { id: 'k3f9', text: 'x', yes: true }), /send takes no yes/);
  assert.throws(() => commandLine('stop', {}), /id is required/);
  assert.throws(() => commandLine('approve', { id: 'k3f9' }), /request is required/);
  assert.throws(() => commandLine('replies', { wait: 'long' }), /whole number/);
  // No minutes to wait is the default said in so many words, not an error.
  assert.deepEqual([0, 5].map((wait) => commandLine('replies', { wait }).argv), [['replies', '--json', '--'], ['replies', '--json', '--wait=5', '--']]);
});

test('a tool runs the command: its JSON, or its reason', async () => {
  Object.assign(process.env, { SF_STATE_DIR: state, SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file' });
  assert.deepEqual(await runCommand(commandLine('restore', {}).argv), []);
  await assert.rejects(runCommand(commandLine('restore', { id: '--zz' }).argv), /^Error: (?!sf: ).*--zz/);
  await assert.rejects(runCommand(commandLine('inbox', {}).argv), /sf login/);
});

test('a flag sf does not have, or one without its value, names the help of the command it was given to', () => {
  const said = (...args: string[]) => [sf(...args).status, sf(...args).stderr];
  assert.deepEqual(said('ls', '--bogus'), [1, "sf: Unknown option '--bogus'. Run sf ls --help for the flags it takes. Text that starts with a dash goes after --.\n"]);
  assert.deepEqual(said('send', 'k3f9', '-x'), [1, "sf: Unknown option '-x'. Run sf send --help for the flags it takes. Text that starts with a dash goes after --.\n"]);
  assert.deepEqual(said('--bogus'), [1, "sf: Unknown option '--bogus'. Run sf --help for the flags it takes. Text that starts with a dash goes after --.\n"]);
  assert.deepEqual(said('ls', '--agent'), [1, "sf: Option '--agent <value>' argument missing. Run sf ls --help.\n"]);
  assert.deepEqual(said('sync', 'set', '--json=5'), [1, "sf: Option '--json' does not take an argument. Run sf sync --help.\n"]);
  // After --, it is text.
  assert.doesNotMatch(sf('send', 'k3f9', '--', '-x').stderr, /Unknown option/);
});

test('--on goes where its help says', () => {
  // Each stops at the sign-in or the empty catalog, not at the flag.
  for (const args of [['search', 'x', '--on', 'mini', '--local'], ['team', 'grant', 'dan@example.test', 'Viewer', '--on', 'team'], ['ls', '--on', 'mini']]) {
    assert.doesNotMatch(sf(...args).stderr, /--on/, args.join(' '));
  }
  assert.match(sf('send', 'k3f9', 'x', '--on', 'mini').stderr, /--on doesn't go with sf send/);
});

test('sf ls lists, sf search searches', () => {
  assert.match(sf('ls', 'login', 'bug').stderr, /usage: sf ls.*sf search/);
  const dir = path.join(tmp, 'home', '.claude', 'projects', '-app');
  mkdirSync(dir, { recursive: true });
  const id = '11111111-2222-4333-8444-555555555555';
  const line = (o: object) => JSON.stringify({ sessionId: id, cwd: '/app', timestamp: '2026-12-01T10:00:00Z', ...o });
  writeFileSync(path.join(dir, `${id}.jsonl`), [
    line({ type: 'user', uuid: 'a', message: { role: 'user', content: 'why is it slow' } }),
    line({ type: 'assistant', uuid: 'b', parentUuid: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'ZEBRAWORD index missing' }] } }),
  ].join('\n') + '\n');
  const hit = JSON.parse(sf('search', 'zebraword', '--local', '--json').stdout);
  assert.deepEqual([hit.mode, hit.results.map((r: any) => r.nativeId)], ['local', [id]]);
});

test('trash keeps the original when the agent recreates its file before restore', () => {
  const dir = path.join(tmp, 'home', '.claude', 'projects', '-restore');
  mkdirSync(dir, { recursive: true });
  const id = 'eeeeeeee-2222-4333-8444-555555555555';
  const file = path.join(dir, `${id}.jsonl`);
  const body = JSON.stringify({ sessionId: id, cwd: tmp, type: 'user', uuid: 'u1', message: { role: 'user', content: 'keep me' } }) + '\n';
  writeFileSync(file, body);
  // Written to just now: its agent may still be at work, and would do to it what follows here.
  const running = sf('rm', id, '-y', '--json');
  assert.deepEqual([running.status, running.stdout], [1, '']);
  assert.match(running.stderr, /^sf: \w+ is running, or was a moment ago\. Stop it first \(sf stop (\w+), or in its own terminal\), then remove it once sf ls no longer shows it as running\.\n$/);
  assert.ok(existsSync(file) && sf('restore', '--json').stdout.trim() === '[]', 'nothing was moved');
  const before = new Date(Date.now() - 10 * 60_000);
  utimesSync(file, before, before);
  const removed = JSON.parse(sf('rm', id, '-y', '--json').stdout);
  writeFileSync(file, 'new turn');
  assert.match(sf('restore', removed.restoreId).stderr, /exists again/);
  assert.equal(readFileSync(file, 'utf8'), 'new turn');
  unlinkSync(file);
  assert.equal(sf('restore', removed.restoreId).status, 0);
  assert.equal(readFileSync(file, 'utf8'), body);
});

test('sf rm takes what Claude keeps beside a transcript with it, and sf restore brings it back without replacing anything', () => {
  const dir = path.join(tmp, 'home', '.claude', 'projects', '-beside');
  const id = 'dddddddd-2222-4333-8444-555555555555';
  const file = path.join(dir, `${id}.jsonl`);
  // As Claude Code files them: long tool output, and a subagent's own transcript.
  const output = path.join(dir, id, 'tool-results', 'b1.txt');
  const agent = path.join(dir, id, 'subagents', 'agent-a1.jsonl');
  for (const f of [output, agent]) mkdirSync(path.dirname(f), { recursive: true });
  mkdirSync(path.join(dir, 'memory'));
  writeFileSync(file, JSON.stringify({ sessionId: id, cwd: tmp, type: 'user', uuid: 'u1', message: { role: 'user', content: 'count' } }) + '\n');
  writeFileSync(output, 'long output');
  writeFileSync(agent, '{}\n');
  const before = new Date(Date.now() - 10 * 60_000);
  utimesSync(file, before, before);
  const rm = () => {
    const r = sf('rm', id, '-y', '--json');
    assert.deepEqual([r.status, r.stderr], [0, '']);
    return JSON.parse(r.stdout).restoreId;
  };
  const first = rm();
  assert.ok(!existsSync(file) && !existsSync(path.join(dir, id)), 'nothing of it is left');
  assert.ok(existsSync(path.join(dir, 'memory')), "the project's memory is no session's");
  assert.equal(sf('restore', first).status, 0);
  assert.deepEqual([readFileSync(output, 'utf8'), readFileSync(agent, 'utf8')], ['long output', '{}\n']);

  // The agent wrote into the folder again while the session was in the trash: that stays.
  const second = rm();
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, 'newer');
  assert.equal(sf('restore', second).status, 0);
  assert.deepEqual([readFileSync(output, 'utf8'), readFileSync(agent, 'utf8')], ['newer', '{}\n']);
  assert.deepEqual(JSON.parse(sf('restore', '--json').stdout).filter((t: any) => t.nativeId === id), []);
});

test('a new user: what sf says with no sessions, with one in another folder, and not signed in', () => {
  const home = path.join(tmp, 'new');
  mkdirSync(home);
  const fresh = { ...env, SF_HOME_OVERRIDE: home, SF_STATE_DIR: path.join(home, 'state'), CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' };
  const sf = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: fresh, encoding: 'utf8', cwd: home });
  assert.match(sf().stdout, /^No sessions yet\./);
  assert.match(sf('inbox').stderr, /Run sf login, or sf-setup first/);
  const dir = path.join(home, '.claude', 'projects', '-home-dev-app');
  mkdirSync(dir, { recursive: true });
  const id = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
  const line = { type: 'user', sessionId: id, cwd: '/home/dev/app', timestamp: '2026-12-01T09:00:00.000Z', uuid: 'u1', message: { role: 'user', content: 'Fix the login bug' } };
  writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(line) + '\n');
  assert.match(sf('ls').stdout, /\/home\/dev\/app +Fix the login bug/, 'from elsewhere, each with its folder');
  const status = sf('status', id);
  assert.match(status.stdout, /Fix the login bug/);
  assert.doesNotMatch(status.stdout, /sf send/, 'which needs a sign-in');
});

test('sf sync set shows and keeps what uploads include', () => {
  assert.match(sf('sync', 'set').stderr, /sf login/);
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'supabase.json'), JSON.stringify({ url: 'https://x.example', anonKey: 'anon' }));
  assert.deepEqual(JSON.parse(sf('sync', 'set', '--json').stdout), { transcripts: 'off', files: 'on' });
  for (const [k, x] of [['transcripts', 'on'], ['files', 'off']]) assert.equal(sf('sync', 'set', k, x).status, 0);
  // What the native upload reads.
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, 'supabase.json'), 'utf8')).upload, { transcripts: 'all', files: 'off' });
  sf('sync', 'set', 'files', 'on');
  assert.equal(JSON.parse(sf('sync', 'set', '--json').stdout).files, 'on');
  assert.match(sf('sync', 'set', 'files', 'maybe').stderr, /usage: sf sync set files on\|off/);
  assert.match(sf('sync', 'set', 'constructor', 'x').stderr, /No setting/);
});

test('a flag that a subcommand would ignore is refused, and so is a number that is not one', () => {
  const says = (re: RegExp, ...args: string[]) => {
    const r = sf(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, re);
  };
  says(/--dry-run doesn't go with sf sync allow/, 'sync', 'allow', 'x', '--dry-run');
  says(/-n takes a positive number/, 'ls', '-n', 'abc');
});

test('--json and --wait are refused where the command does its work in this terminal', () => {
  // With no program to find: a refusal that is missing shows as another error, and starts nothing.
  const nowhere = { ...env, PATH: path.join(tmp, 'no-programs') };
  const said = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, ...args], { env: nowhere, encoding: 'utf8', cwd: tmp });
    return [r.status, r.stderr];
  };
  const refused = (flag: string, rest: string) => `sf: ${flag} goes with --on <machine>${rest}\n`;
  assert.deepEqual(said('new', 'claude', '--json', 'x', '-y'), [1, refused('--json', '; here the agent opens in this terminal.')]);
  assert.deepEqual(said('new', 'codex', '--wait', '5', 'x', '-y'), [1, refused('--wait', '; here the agent opens in this terminal.')]);
  assert.deepEqual(said('accounts', 'login', 'claude', 'default', '--json'), [1, refused('--json', '; here the sign-in opens in this terminal.')]);
  assert.deepEqual(said('accounts', 'add', 'claude', 'second', '--wait', '5'), [1, refused('--wait', '; here the sign-in opens in this terminal.')]);
  assert.equal(existsSync(path.join(tmp, 'home', '.claude-second')), false);
  assert.deepEqual(said('upgrade', '--json'), [1, refused('--json', ' or --all; here sf upgrade says what it does as it goes.')]);
});

test('sf fork takes its prompt after the id, or alone for the latest session here', () => {
  const dir = path.join(tmp, 'home', '.claude', 'projects', '-fork');
  mkdirSync(dir, { recursive: true });
  const id = 'cccccccc-2222-4333-8444-555555555555';
  writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ sessionId: id, cwd: tmp, type: 'user', uuid: 'u1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'first' } }) + '\n');
  for (const args of [[id, 'go on'], ['go on'], [id, 'go', 'on']]) assert.match(sf('fork', ...args, '--print').stdout, /claude.*'go on'/, args.join(' '));
  assert.doesNotMatch(sf('fork', id, '--print').stdout, /go on/);
});

test('a document or a skill is shown in a terminal without its control sequences, and piped as it was saved', () => {
  // A window title, a cleared screen, the cursor sent home, a line begun again.
  const saved = '# Notes\r\n\x1b]0;owned\x07one\x1b[2J\x1b[1;1H\ttwo\rthree\x9b\n';
  assert.equal(onScreen(saved, true), '# Notes\none\ttwothree\n');
  assert.equal(onScreen(saved, false), saved);
});

test('sf finds its own program, and a command it prints survives a shell', { skip: process.platform === 'win32' }, () => {
  assert.equal(cliFile(), path.resolve(cli));
  for (const s of ['plain', "it's $HOME `x` \"y\"", 'two\nlines', '']) {
    assert.equal(spawnSync('/bin/sh', ['-c', `printf %s ${shellQuote(s)}`], { encoding: 'utf8' }).stdout, s);
  }
});
