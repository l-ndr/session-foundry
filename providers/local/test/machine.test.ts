import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// What the page and sf mcp --local do to sessions: this computer as the one machine of the local provider's
// project, with a stand-in for Claude Code's background sessions.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-machine-'));
const [home, own, bin, work] = ['home', 'state', 'bin', 'work'].map((d) => path.join(tmp, d));
const projects = path.join(home, '.claude', 'projects', '-work');
for (const d of [projects, bin, work]) mkdirSync(d, { recursive: true });
const fake = path.join(root, 'cli', 'test', 'fixtures', 'fake-claude-bg.mjs');
chmodSync(fake, 0o755);
// Claude's background sessions are not used on Windows (bgSupported), where a link needs rights of its own too.
const skip = process.platform === 'win32' && 'sf hosts Claude itself on Windows';
if (!skip) symlinkSync(fake, path.join(bin, 'claude'));
Object.assign(process.env, {
  SF_STATE_DIR: own, SF_HOME_OVERRIDE: home, SF_CREDSTORE: 'file', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  FAKE_BG_STATE: path.join(tmp, 'bg.json'), FAKE_BG_PROJECTS: projects, FAKE_AGENT_LOG: path.join(tmp, 'agent.log'),
});
for (const k of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'SF_OWNED', 'SF_LOCAL']) delete process.env[k];

const { enter, reach } = await import('../../../cli/src/local.js');
const nothing = await (enter(), reach()).catch((err: Error) => err.message);
const { openDb } = await import('../src/db.js');
const { project } = await import('../src/local.js');
const { machine } = await import('../../../cli/src/remote/here.js');
const { envWith } = await import('../../../cli/src/util.js');
const { RemoteService } = await import('../../../cli/src/remote/service.js');

const db = await openDb();
const local = await project(db, path.join(tmp, 'files'));
const logs: string[] = [];
const here = await machine({ log: (s) => logs.push(s), changed: () => void here.upload().catch(() => {}) });
local.machine = here;
after(async () => {
  for (const s of existsSync(process.env.FAKE_BG_STATE!) ? JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8')) : []) {
    if (s.pid) try { process.kill(-s.pid, 'SIGTERM'); } catch { /* gone */ }
  }
  await here.close();
  await local.close();
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const post = async (route: string, body: unknown = {}, token = local.session().access_token) => {
  const res = await fetch(`${local.url}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const until = async <T>(what: string, look: () => Promise<T | undefined | false | null>): Promise<T> => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const x = await look();
    if (x) return x;
  }
  throw new Error(`never: ${what}\n${logs.join('\n')}`);
};
const tool = async (name: string, args: unknown = {}) => (await post('api/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body.result.structuredContent ?? {};
const status = async (id: string) => (await tool('status', { id })).session ?? {};
const said = async (id: string) => ((await tool('show', { id })).messages ?? []).map((m: any) => m.text);

test('nothing answers before the local provider runs, and that says what to run', () => {
  assert.match(String(nothing), /^Nothing serves the sessions of this computer\. Start it .*: sf setup --provider local$/);
});

test('an agent started here gets this machine\'s own sf, not the one of the local provider', () => {
  const env = envWith({});
  assert.deepEqual([env.SF_STATE_DIR, env.SF_LOCAL, env.SF_CREDSTORE], [own, undefined, undefined]);
});

test('only the page and the agents that hold its token run anything', async () => {
  for (const token of ['', 'x', local.session().renew_token]) assert.equal((await post('sf-local/new', {}, token)).status, 401);
  for (const [command, why] of [['upgrade', /no upgrade/], ['constructor', /no constructor/], ['new', /agent is required/]] as const) {
    const r = await post(`sf-local/${command}`);
    assert.equal(r.status, 400);
    assert.match(r.body.error, why);
  }
});

test('a look that fails is tried again, a second later and not at once', async () => {
  const { tick } = RemoteService.prototype;
  let tries = 0;
  RemoteService.prototype.tick = async () => { tries++; throw new Error('no database'); };
  here.wrote('sf_commands');
  await new Promise((ok) => setTimeout(ok, 1500));
  RemoteService.prototype.tick = tick;
  assert.ok(tries >= 1 && tries <= 3, `${tries} tries in 1.5 seconds`);
  assert.deepEqual(logs.splice(0), ['no database'], 'said once');
});

test('a session is started, approved, written to, stopped, deleted and brought back', { skip }, async () => {
  const started = await post('sf-local/new', { agent: 'claude', dir: work, prompt: 'please RUN_TOOL', yes: true });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { id } = started.body;
  const asks = await until('it asks', async () => (await status(id)).waiting);
  assert.deepEqual([asks.what, asks.text], ['approval', 'Bash: rm -rf build']);
  // What it asks comes by itself, its title with the next upload.
  assert.equal(await until('its title', async () => (await status(id)).title), 'please RUN_TOOL', 'not the name sf finds it by');
  const now = (await post('api/v1/app_now')).body.sessions;
  assert.equal(now[0].waiting.request, asks.request, 'on the list of what is going on too');

  assert.equal((await post('sf-local/approve', { id, request: 'other' })).status, 400, 'only what was shown is allowed');
  assert.equal((await post('sf-local/approve', { id, request: asks.request })).status, 200);
  await until('it ran', async () => (await said(id)).includes('tool ran: rm -rf build'));
  assert.equal((await post('sf-local/send', { id, text: 'hello again' })).status, 200);
  await until('it answered', async () => (await said(id)).includes('echo: hello again'));
  assert.deepEqual(await said(id), ['please RUN_TOOL', 'tool ran: rm -rf build', 'hello again', 'echo: hello again'], 'as they were written');

  const file = path.join(projects, `${JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8'))[0].sessionId}.jsonl`);
  assert.match((await post('sf-local/stop', { id })).body.says, /^stopped/);
  await until('it is over', async () => (await status(id)).state === 'idle');
  assert.equal((await post('sf-local/rm', { id })).body.trashed, true, 'at once, though it was written to a moment ago');
  assert.equal(existsSync(file), false);
  assert.ok(existsSync(path.join(own, 'trash')), 'in the trash of sf itself');
  assert.deepEqual((await tool('ls')).sessions, []);
  const [gone] = (await post('sf-local/restore')).body;
  assert.equal(gone.title, 'please RUN_TOOL');
  assert.equal((await post('sf-local/restore', { id: gone.id })).status, 200);
  assert.ok(existsSync(file));
  assert.equal((await tool('ls')).sessions.length, 1);
});

test('sf mcp --local, as any agent starts it, has the sessions of this computer', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, SF_STATE_DIR: own };
  for (const k of ['SF_LOCAL', 'SF_CREDSTORE']) delete env[k];
  const child = spawn(process.execPath, [path.join(root, 'dist', 'cli', 'src', 'cli.js'), 'mcp', '--local'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const calls = [['initialize', { protocolVersion: '2025-11-25', capabilities: {} }], ['tools/list', {}], ['tools/call', { name: 'machines', arguments: {} }]] as const;
  for (const [i, [method, params]] of calls.entries()) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
  const answers = await until('three answers', async () => out.trim().split('\n').length === calls.length && out.trim().split('\n').map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id));
  child.stdin.end();
  assert.match(answers[0].result.instructions, /This is sf mcp --local/);
  const tools = answers[1].result.tools.map((t: any) => t.name);
  for (const t of ['ls', 'show', 'new', 'send', 'approve', 'stop', 'rm', 'restore']) assert.ok(tools.includes(t), t);
  assert.ok(!tools.includes('upgrade'));
  assert.equal(answers[2].result.structuredContent.machines.length, 1);
});
