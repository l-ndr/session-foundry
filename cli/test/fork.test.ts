import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// sf fork never continues a session: it starts a new one from it, even under
// the same account and while the original is still being written.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-go-'));
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
process.env.SF_STATE_DIR = path.join(tmp, 'state');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const claudeFile = path.join(tmp, 'home/.claude/projects/-home-dev-acme-app/5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
const codexFile = path.join(tmp, 'home/.codex/sessions/2026/12/02/rollout-2026-12-02T10-00-00-019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f.jsonl');
for (const f of [claudeFile, codexFile]) {
  mkdirSync(path.dirname(f), { recursive: true });
  cpSync(path.join(FIX, path.basename(f)), f);
  // The agent is in the middle of writing a line.
  appendFileSync(f, '{"type":"assistant","message":{"cont');
}

const { planFork } = await import('../src/fork.js');
const { listSessions } = await import('../src/catalog.js');
const { ADAPTERS } = await import('../src/agents/index.js');

test('fork: Windows drives without hard links still publish exclusively', (t) => {
  const from = listSessions().find((e) => e.agent === 'claude')!;
  const dir = mkdtempSync(path.join(tmp, 'drive-'));
  let concurrent = false;
  let collision = '';
  const link = t.mock.method(fs, 'linkSync', (_src: string, target: string) => {
    if (concurrent) {
      collision = target;
      writeFileSync(target, 'another session');
    }
    throw Object.assign(new Error('hard links unsupported'), { code: 'EISDIR' });
  });
  syncBuiltinESMExports();
  try {
    const fork = () => ADAPTERS.claude.fork(claudeFile, from, dir, tmp);
    const { file, sessionId } = fork();
    assert.ok(readFileSync(file, 'utf8').includes(sessionId));
    concurrent = true;
    assert.throws(fork, { code: 'EEXIST' });
    assert.equal(readFileSync(collision, 'utf8'), 'another session');
    assert.ok(!fs.existsSync(collision + '.part'));
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const agent of ['claude', 'codex'] as const) {
  test(`${agent}: a missing or damaged source leaves no partial session or index entry`, () => {
    const from = listSessions().find((e) => e.agent === agent)!;
    const dir = mkdtempSync(path.join(tmp, 'target-'));
    const source = path.join(tmp, agent + '-broken.jsonl');
    const fork = () => ADAPTERS[agent].fork(source, from, dir, tmp);
    assert.throws(fork, /ENOENT/);
    const first = readFileSync(from.path, 'utf8').split('\n')[0];
    for (const data of ['', '{}\n', first + '\ninvalid record\n', first + '\nnull\n']) {
      writeFileSync(source, data);
      assert.throws(fork, /damaged transcript/);
      assert.equal(readFileSync(source, 'utf8'), data);
    }
    assert.deepEqual(readdirSync(dir, { recursive: true }).filter((name) => /\.(jsonl|part)$/.test(String(name))), []);
  });

  test(`${agent}: sf fork on a running session of the same account starts a fork`, () => {
    const from = listSessions().find((e) => e.agent === agent)!;
    const before = readFileSync(from.path, 'utf8');
    const plan = planFork(from);
    assert.equal(plan.method, 'fork');
    const made = plan.prepare!();
    assert.notEqual(made.sessionId, from.nativeId);
    assert.ok(plan.launch(made.sessionId).args.includes(made.sessionId));
    assert.ok(!plan.launch(made.sessionId).args.includes(from.nativeId));
    assert.equal(readFileSync(from.path, 'utf8'), before, 'the original did not change');
    if (process.platform !== 'win32') assert.equal(statSync(made.file!).mode & 0o777, 0o600);

    // Every line of the fork is whole and has the new id; the history is the same.
    const text = readFileSync(made.file!, 'utf8');
    for (const l of text.trim().split('\n')) JSON.parse(l);
    assert.ok(!text.includes(`"${from.nativeId}"`));
    assert.deepEqual(ADAPTERS[agent].read(made.file!).events, ADAPTERS[agent].read(from.path).events);

    const fork = listSessions().find((e) => e.nativeId === made.sessionId)!;
    assert.equal(fork.title, `Fork: ${from.title}`.length > 70 ? `Fork: ${from.title}`.slice(0, 69) + '…' : `Fork: ${from.title}`);
    // A fork of a fork is not "Fork: Fork: ...".
    const again = planFork(fork).prepare!();
    assert.equal(listSessions().find((e) => e.nativeId === again.sessionId)!.title, fork.title);
  });
}

for (const [agent, to] of [['claude', 'claude'], ['codex', 'codex'], ['claude', 'codex']] as const) {
  test(`${agent} to ${to}: a session from another machine is forked from its saved conversation`, () => {
    const local = listSessions().find((e) => e.agent === agent && !e.title?.startsWith('Fork: '))!;
    const from = { ...local, path: 'on mini', machine: 'mini', remoteId: 'r1' };
    const saved = {
      agent, nativeId: from.nativeId, cwd: from.cwd,
      events: [
        { kind: 'message' as const, role: 'user' as const, text: 'run the tests' },
        { kind: 'tool_call' as const, id: 't1', name: 'shell', input: { command: 'npm test' } },
        { kind: 'tool_result' as const, callId: 't1', output: 'ok' },
        { kind: 'message' as const, role: 'assistant' as const, text: 'All pass.' },
      ],
    };
    const made = planFork(from, { saved, agent: to }).prepare!();
    const got = ADAPTERS[to].read(made.file!).events.map((e: any) => e.text ?? e.output ?? e.input.command);
    assert.deepEqual(got.slice(0, 4), ['run the tests', 'npm test', 'ok', 'All pass.']);
    assert.match(got[4], /saved in the cloud, as of .*Read files again/s);
    assert.match(listSessions().find((e) => e.nativeId === made.sessionId)!.title!, /^Fork: /);
  });
}

test('a handoff fits on a command line however long the session and its script', async () => {
  const { handoffPlan } = await import('../src/fork.js');
  const { writeClaude } = await import('../src/agents/claude.js');
  const { readClaudeSession } = await import('../src/agents/claude.js');
  const session = readClaudeSession(claudeFile);
  // Three bytes a character.
  session.events = Array.from({ length: 200 }, (_, i) => ({ kind: 'message', role: i % 2 ? 'assistant' : 'user', text: '\u4f60'.repeat(1000) }) as const);
  const long = writeClaude(session, { cwd: '/home/dev/acme-app' });
  const file = path.join(path.dirname(claudeFile), `${long.sessionId}.jsonl`);
  writeFileSync(file, long.jsonl);
  const from = listSessions().find((e) => e.nativeId === long.sessionId)!;
  const plan = handoffPlan(from, { agent: 'codex', name: 'default', dir: path.join(tmp, 'home/.codex') }, { prompt: 'then ship it' });
  const prompt = plan.launch('').args.find((a) => a.includes('then ship it'))!;
  assert.ok(Buffer.byteLength(prompt) <= 120_000, `${Buffer.byteLength(prompt)} bytes`);
  fs.rmSync(file);
});

test('sf fork --print names a folder that is here, for a handoff too', () => {
  // The session's own folder, /home/dev/acme-app, is another machine's.
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
  const sf = (...args: string[]) => spawnSync(process.execPath, [cli, 'fork', '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6', '--print', ...args], { encoding: 'utf8', cwd: tmp, env: { ...process.env, NO_COLOR: '1' } });
  const here = fs.realpathSync(tmp);
  const cd = `cd ${/^[\w./-]+$/.test(here) ? here : `'${here}'`} && `; // quoted on Windows
  const forked = sf();
  const line = forked.stdout.trim().split('\n').at(-1)!;
  assert.ok(line.startsWith(cd), line);
  assert.match(line.slice(cd.length), /^claude --resume [0-9a-f-]{36}$/);
  const handed = sf('--handoff');
  assert.ok(handed.stdout.split('\n')[1].startsWith(`${cd}claude -- 'You are continuing a coding session`), handed.stdout.slice(0, 300));
  assert.equal(handed.stderr.split('\n')[0], `Note: /home/dev/acme-app doesn't exist on this machine; starting in ${here}.`);
});

test('trash: the same session twice restores the newest; old copies of cloud transcripts go', async () => {
  const { purgeTrash, restoreSession, trashSession } = await import('../src/trash.js');
  const e = listSessions().find((s) => s.agent === 'claude')!;
  const [first, second] = ['first', 'second'].map((text) => {
    writeFileSync(e.path, text);
    return trashSession(e);
  });
  // The same moment on a fast machine.
  const meta = path.join(first, 'meta.json');
  writeFileSync(meta, readFileSync(meta, 'utf8').replace(/"trashedAt": ?"[^"]+"/, `"trashedAt":"${new Date(Date.now() - 60_000).toISOString()}"`));
  restoreSession(e.id);
  assert.equal(readFileSync(e.path, 'utf8'), 'second');
  assert.ok(fs.existsSync(first) && !fs.existsSync(second));
  const pulled = path.join(process.env.SF_STATE_DIR!, 'pulled');
  for (const d of ['old', 'new']) mkdirSync(path.join(pulled, d), { recursive: true });
  const before = new Date(Date.now() - 2 * 86400_000);
  fs.utimesSync(path.join(pulled, 'old'), before, before);
  purgeTrash();
  assert.deepEqual(readdirSync(pulled), ['new']);
});
