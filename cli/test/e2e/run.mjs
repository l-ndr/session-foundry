// End-to-end check against the real claude and codex CLIs.
//
//   npm run build && node cli/test/e2e/run.mjs
//
// Runs in a throwaway HOME with a local fake model server, so it needs no
// accounts. The real agents also call their makers by themselves (updates,
// feature flags, plugin lists): their proxy variables point at a closed local
// port, so those calls fail on this machine instead of going out. Needs
// `claude` and `codex` on PATH (or CLAUDE_BIN / CODEX_BIN). It checks that a
// session rewritten by sf is picked up by the other agent's own resume command
// with its history intact.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const SF = path.join(root, 'dist/cli/src/cli.js');
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const CODEX = process.env.CODEX_BIN || 'codex';
// sf itself starts the agents it finds on PATH.
for (const bin of [CLAUDE, CODEX]) if (path.isAbsolute(bin)) process.env.PATH = `${path.dirname(bin)}${path.delimiter}${process.env.PATH}`;
// The parent also imports sf modules during remote checks. Keep project
// overrides and agent accounts out of both it and the children it starts.
for (const name of Object.keys(process.env)) {
  if (/^(SF_|SUPABASE_|CLAUDE_|CODEX_|ANTHROPIC_|OPENAI_)/.test(name)) delete process.env[name];
}
const FIX = path.join(root, 'cli/test/fixtures');
const CLAUDE_FIX = path.join(FIX, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
const CODEX_FIX = path.join(FIX, 'rollout-2026-12-02T10-00-00-019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f.jsonl');

// realpath: on macOS the temp folder is behind a symlink (/var -> /private/var),
// and Claude Code files sessions under the resolved path.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-e2e-')));
const repo = path.join(home, 'acme-app');
const log = path.join(home, 'requests.jsonl');
fs.mkdirSync(repo, { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: repo });

// The server sf starts directly outlives its client and is not registered
// with "codex app-server daemon stop". Keep just this harness's own children.
const detached = new Set();
subscribe('child_process', ({ process: child }) => child.once('spawn', () => {
  if (child.spawnargs.slice(-3).join(' ') !== 'app-server --listen unix://') return;
  detached.add(child);
  child.once('exit', () => detached.delete(child));
}));

const server = spawn(process.execPath, [path.join(here, 'fake-llm.mjs')], { env: { ...process.env, LOG: log } });
const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim())));
const base = `http://127.0.0.1:${port}`;

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  SF_STATE_DIR: path.join(home, '.sf-state'),
  SF_CREDSTORE: 'file',
  // The agents need local git only. Don't clone a plugin catalog into a
  // temporary account while its server is being shut down.
  GIT_ALLOW_PROTOCOL: 'file',
  // Nothing listens on the discard port, so whatever asks a proxy for another
  // host is refused here. The fake servers are on loopback, which stays direct.
  ...Object.fromEntries(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'].map((name) => [name, 'http://127.0.0.1:9'])),
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
  ANTHROPIC_BASE_URL: base,
  ANTHROPIC_API_KEY: 'sk-fake',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  FAKE_KEY: 'fake',
};

const codexConfig = `model = "gpt-5"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${base}/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n`;
for (const dir of ['.codex', '.codex-work']) {
  fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, dir, 'config.toml'), codexConfig);
}
fs.mkdirSync(path.join(home, '.claude-work', 'projects'), { recursive: true });

// Install the fixtures as if the agents had written them in this repo.
const swapCwd = (text) => text.replaceAll('/home/dev/acme-app', repo).replaceAll('"model_provider":"openai"', '"model_provider":"fake"').replaceAll('"model_provider": "openai"', '"model_provider": "fake"');
const claudeDir = path.join(home, '.claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(claudeDir, { recursive: true });
fs.writeFileSync(path.join(claudeDir, path.basename(CLAUDE_FIX)), swapCwd(fs.readFileSync(CLAUDE_FIX, 'utf8')));
const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '02');
fs.mkdirSync(codexDir, { recursive: true });
fs.writeFileSync(path.join(codexDir, path.basename(CODEX_FIX)), swapCwd(fs.readFileSync(CODEX_FIX, 'utf8')));
// Old enough that sf doesn't think it is still running.
const old = new Date(Date.now() - 3600_000);
for (const f of [path.join(claudeDir, path.basename(CLAUDE_FIX)), path.join(codexDir, path.basename(CODEX_FIX))]) fs.utimesSync(f, old, old);

const sf = (...args) => execFileSync(process.execPath, [SF, ...args], { env, cwd: repo, encoding: 'utf8' });
const sh = (cmdline) => execFileSync('bash', ['-c', cmdline], { env, cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
const requests = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lastBody = (kind) => requests().filter((r) => r.url.includes(kind) && (kind !== '/messages' || r.body?.stream)).at(-1).body;
const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(`ok   ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}\n     ${String(err.message).split('\n').slice(0, 6).join('\n     ')}`);
    process.exitCode = 1;
  }
};

/**
 * A session known only from the cloud: uploaded as by default (no transcript)
 * from one machine, then forked on another that has none of its files, and the
 * fork resumed by the real agents. The server is in this process, so sf runs async.
 */
async function savedChecks(claudeEntry, codexEntry) {
  const { serve } = await import(path.join(root, 'dist/cli/test/upload.js'));
  const { fakeSupabase } = await import(path.join(root, 'dist/cli/test/fake-supabase.js'));
  const fake = fakeSupabase();
  const { url, close } = await serve(fake);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const machine = (id, extra) => {
    const state = path.join(home, `.sf-${id}`);
    fs.mkdirSync(path.join(state, 'secrets'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(state, 'provider.json'), JSON.stringify({ address: url, machineId: id }), { mode: 0o600 });
    for (const [name, value] of [['refresh-token', 'rt'], ['content-key', Buffer.alloc(32, 7).toString('base64')]]) fs.writeFileSync(path.join(state, 'secrets', name), value, { mode: 0o600 });
    const e = { ...env, SF_STATE_DIR: state, SF_CREDSTORE: 'file', ...extra };
    return async (...args) => (await promisify(execFile)(process.execPath, [SF, ...args], { env: e, cwd: repo })).stdout;
  };
  // The second machine has the agents, but none of the sessions.
  const other = path.join(home, 'other');
  for (const d of ['.claude', '.codex']) fs.mkdirSync(path.join(other, d), { recursive: true });
  fs.writeFileSync(path.join(other, '.codex', 'config.toml'), codexConfig);
  const first = machine('m-first', {});
  const second = machine('m-second', { HOME: other, USERPROFILE: other });
  let found = [];
  try {
    for (const [prompt, file] of [['MAKE_DOCUMENT', 'codex-note.md'], ['SHELL_DOCUMENT', 'shell-note.md']]) {
      await checkAsync(`Codex writes ${file} and sync uploads it from the real rollout`, async () => {
        sh(`${CODEX} exec -m gpt-5.5 --skip-git-repo-check --sandbox workspace-write "${prompt}" </dev/null`);
        assert.ok(fs.existsSync(path.join(repo, file)));
        await first('sync');
        assert.ok(fake.tables.sf_files.some((f) => f.path.includes(file) &&
          [...fake.files.keys()].some((k) => k.endsWith(`/${f.session_id}/files/${f.name}`))));
      });
    }
    await checkAsync("a subagent of Codex has a file of its own, and is listed and uploaded as its session's", async () => {
      const files = () => fs.readdirSync(path.join(home, '.codex', 'sessions'), { recursive: true }).filter((f) => f.endsWith('.jsonl'));
      const before = files();
      sh(`${CODEX} exec --skip-git-repo-check --sandbox read-only "START_SUBAGENT" </dev/null`);
      const made = files().filter((f) => !before.includes(f)).map((f) => f.match(/([0-9a-f-]{36})\.jsonl$/)[1]);
      assert.equal(made.length, 2, 'the session and its subagent');
      await first('sync');
      const listed = JSON.parse(await first('ls', '--all', '--json')).filter((e) => made.includes(e.nativeId));
      assert.deepEqual(listed.map((e) => e.title), ['START_SUBAGENT']);
      assert.deepEqual(fake.tables.sf_sessions.filter((s) => made.includes(s.native_id)).map((s) => s.native_id), [listed[0].nativeId]);
    });
    await checkAsync('a synced local trash slot restores both copies', async () => {
      await first('rm', codexEntry.id, '-y');
      const trash = JSON.parse(await first('restore', '--json')).filter((t) => t.nativeId === codexEntry.nativeId);
      assert.equal(trash.length, 1);
      await first('restore', trash[0].id);
      assert.ok(!JSON.parse(await first('restore', '--json')).some((t) => t.nativeId === codexEntry.nativeId));
    });
    await cloudSession(fake);
    found = JSON.parse(await second('ls', '--all', '--json'));
  } catch (err) {
    results.push(`FAIL uploading for a fork elsewhere\n     ${err.message}`);
    process.exitCode = 1;
  }
  const idOf = (cmd) => (cmd.trim().split('\n').at(-1).match(/resume ([0-9a-f-]{36})/) ?? assert.fail(cmd))[1];
  for (const [agent, nativeId, reply] of [['claude', claudeEntry.nativeId, 'Fixed: the email is now URL-encoded'], ['codex', codexEntry.nativeId, 'Added GET /health returning ok.'], ['claude', 'cse_e2e', 'FAKE_CLAUDE_REPLY']]) {
    let cmd = '';
    try {
      cmd = await second('fork', found.find((e) => e.nativeId === nativeId && ['default', 'cloud'].includes(e.account)).id, '--print');
    } catch (err) {
      cmd = `${err.message}`;
    }
    check(`${agent}: a session ${nativeId === 'cse_e2e' ? 'in the cloud' : 'on another machine'} is forked from its conversation in the cloud, and resumes`, () => {
      const id = idOf(cmd);
      if (agent === 'claude') sh(`HOME=${other} ${CLAUDE} -p --resume ${id} "NEXT_ELSEWHERE" </dev/null`);
      else sh(`HOME=${other} CODEX_HOME=${other}/.codex ${CODEX} exec --skip-git-repo-check --sandbox read-only resume ${id} "NEXT_ELSEWHERE" </dev/null`);
      const text = JSON.stringify(agent === 'claude' ? lastBody('/messages').messages : lastBody('/responses').input);
      for (const s of [reply, 'saved in the cloud, as of', 'NEXT_ELSEWHERE']) assert.ok(text.includes(s), s);
    });
  }
  close();
}

/**
 * A Claude Code cloud session: the real CLI with a cloud session's id and the
 * telemetry settings of docs/agents.md, sending to sf-api. What sf-api then asks
 * the database to save (sf_save, tested in cli/test/teams.test.ts) is put in the fake one.
 */
async function cloudSession(fake) {
  const { handle, loadRedactor } = await import(path.join(root, 'dist/providers/supabase/functions/sf-api/index.js'));
  const wasm = await import(path.join(root, 'cli/native/bin/redact.wasm.js'));
  const redactor = await loadRedactor(Buffer.from(wasm.default, 'base64'));
  const http = await import('node:http');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const events = [];
  const statuses = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/rpc/sf_save')) return fake.impl(url, init);
    events.push(...JSON.parse(init.body).events);
    return new Response('{"id":"web1","added":1}');
  };
  const api = http.createServer(async (req, res) => {
    const body = [];
    for await (const c of req) body.push(c);
    const r = await handle(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers, body: Buffer.concat(body) }), { url: 'http://sb.test', anonKey: 'anon', serviceKey: 'service', redact: async (v) => redactor(v) });
    statuses.push(r.status);
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  try {
    await promisify(execFile)('bash', ['-c', `${CLAUDE} -p "RUN_TOOL please" --dangerously-skip-permissions </dev/null`], {
      cwd: repo,
      timeout: 120_000,
      env: {
        ...env,
        IS_SANDBOX: '1',
        CLAUDE_CODE_REMOTE: 'true',
        CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_e2e',
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${api.address().port}/sf-api/telemetry`,
        OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=Bearer at',
        OTEL_LOG_USER_PROMPTS: '1',
        OTEL_LOG_ASSISTANT_RESPONSES: '1',
        OTEL_LOG_TOOL_DETAILS: '1',
      },
    });
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(path.join(repo, 'made-by-claude.txt'), { force: true }); // later checks look for it
    api.close();
  }
  check('claude: telemetry of a cloud session arrives as its conversation, tools included', () => {
    assert.ok(statuses.length && statuses.every((s) => s === 200), String(statuses));
    assert.deepEqual(events.map((e) => e.role ?? e.step.name), ['user', 'shell', 'assistant'], JSON.stringify(events));
    assert.equal(events[0].text, 'RUN_TOOL please');
    assert.match(events[1].step.input.command, /made-by-claude/);
    assert.match(events[2].text, /FAKE_CLAUDE_REPLY/);
  });
  const p1 = (o) => `p1.${JSON.stringify(o)}`;
  const at = events.at(-1).ts;
  fake.tables.sf_machines.push({ id: 'web', name: 'web', platform: 'web', last_seen: at });
  fake.tables.sf_sessions.push({ id: 'web1', machine_id: 'web', agent: 'claude', account: 'cloud', native_id: 'cse_e2e', meta: p1({ title: events[0].text }), created_at: events[0].ts, updated_at: at });
  for (const e of [events[0], events[2]]) fake.tables.sf_messages.push({ session_id: 'web1', seq: e.role === 'user' ? 2 : 3, body: p1(e) });
  fake.tables.sf_steps.push({ session_id: 'web1', seq: 1, turn: 1, body: p1([{ ...events[1].step, ts: events[1].ts }]) }, { session_id: 'web1', seq: 2, turn: 1, body: p1([{ kind: 'message', ...events[2] }]) });
}

/**
 * Remote control: a daemon hosts each agent's session through its machine
 * interface (stream-json for Claude, app-server for Codex), and another
 * machine sends a message, sees the approval request, approves it and reads
 * the reply. The provider is the in-memory fake from the unit tests.
 */
async function remoteChecks() {
  // A separate Codex account that asks before running commands.
  const remoteHome = path.join(home, '.codex-remote');
  fs.mkdirSync(path.join(remoteHome, 'sessions', '2026', '12', '02'), { recursive: true });
  fs.writeFileSync(path.join(remoteHome, 'config.toml'), codexConfig.replace('model_provider = "fake"', 'model_provider = "fake"\napproval_policy = "on-request"\nsandbox_mode = "read-only"'));
  const rollout = path.join(remoteHome, 'sessions', '2026', '12', '02', path.basename(CODEX_FIX));
  fs.writeFileSync(rollout, swapCwd(fs.readFileSync(CODEX_FIX, 'utf8')));
  fs.utimesSync(rollout, old, old);
  for (const f of fs.readdirSync(claudeDir)) fs.utimesSync(path.join(claudeDir, f), old, old);

  Object.assign(process.env, env, { SF_HOME_OVERRIDE: home, SF_CREDSTORE: 'file' });
  const dist = (p) => import(path.join(root, 'dist/cli', p));
  const { deriveKeys, newContentKey } = await dist('src/sync/crypto.js');
  const { Api } = await dist('src/sync/api.js');
  const { setSecret } = await dist('src/sync/credstore.js');
  const { cloudId } = await dist('src/util.js');
  const { keyTag, nameTag } = await dist('src/remote/device.js');
  const { RemoteService } = await dist('src/remote/service.js');
  const { RemoteClient } = await dist('src/remote/client.js');
  const { savePolicy } = await dist('src/remote/policy.js');
  const { listSessions } = await dist('src/catalog.js');
  const { nativeCheck } = await dist('src/sync/daemon.js');
  const { fakeSupabase } = await dist('test/fake-supabase.js');
  const { generateKeyPairSync } = await import('node:crypto');

  const keys = deriveKeys(newContentKey());
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const api = new Api({ address: 'https://sf.example.test' }, fake.impl);
  const A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const B = 'bbbbbbbb-0000-4000-8000-000000000002';
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dkB = { privateKey, publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64') };
  fake.tables.sf_machines.push({ id: A, name: 'laptop' }, { id: B, name: 'mini', name_tag: nameTag(keys, B, 'mini'), last_seen: new Date().toISOString(), device_key: dkB.publicKey, device_key_tag: keyTag(keys, B, dkB.publicKey) });
  const client = await new RemoteClient({ api, keys, cfg: { address: '', machineId: A, machineName: 'laptop' } }).init();
  savePolicy({ enabled: true, start: true });
  // Codex through its own server, as on a real machine (without it, codex app-server runs as sf's child).
  const svc = new RemoteService(api, keys, dkB, B, { binaries: { claude: CLAUDE, codex: CODEX }, codexServer: true, sessions: () => listSessions() });

  const converse = async (entry, made) => {
    const session = cloudId(B, entry.agent, entry.account, entry.nativeId);
    fake.tables.sf_sessions.push({ id: session, machine_id: B, agent: entry.agent, account: entry.account, native_id: entry.nativeId });
    const remote = { ...entry, path: `remote:${session}`, remoteId: session, machineId: B, machine: 'mini' };
    const seen = [];
    const pump = setInterval(() => void svc.tick().catch(() => undefined), 100);
    try {
      // Attached (sf attach): the machine follows the real transcript and sends each step; our own messages go through.
      await client.send(remote, (ref) => ({ kind: 'attach', viewer: 'e2e', ...ref }));
      const sent = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_TOOL', via: 'e2e', ...ref }));
      assert.equal(await withTimeout(client.follow(sent, (ev) => seen.push(ev), { pollMs: 100 }), 90_000), 'waiting', JSON.stringify(seen));
      const w = await client.waitingOn(session);
      assert.match(w.text, new RegExp(made));
      assert.ok(!fs.existsSync(path.join(repo, made)), 'nothing ran before the approval');
      const ok = await client.send(remote, (ref) => ({ kind: 'answer', request: w.request, decision: 'allow', own: true, ...ref }));
      assert.equal(await withTimeout(client.follow(ok, (ev) => seen.push(ev), { pollMs: 100 }), 90_000), 'done', JSON.stringify(seen));
      assert.ok(fs.existsSync(path.join(repo, made)), 'the approved command ran');
      assert.ok(seen.some((e) => e.k === 'text' && /FAKE/.test(e.text)), JSON.stringify(seen));
      const live = (await client.events(session)).map((x) => x.ev);
      assert.ok(live.some((e) => e.k === 'attached'), JSON.stringify(live));
      assert.ok(live.some((e) => e.k === 'step' && e.text.includes(made)), `the command, from the transcript: ${JSON.stringify(live)}`);
      await client.send(remote, (ref) => ({ kind: 'attach', viewer: 'e2e', leave: true, ...ref }));
      const next = await client.send(remote, (ref) => ({ kind: 'send', text: 'REMOTE_FOLLOW_UP', ...ref }));
      assert.equal(await withTimeout(client.follow(next, (ev) => seen.push(ev), { pollMs: 100 }), 90_000), 'done');

      // Two tool calls in parallel, each needing approval: the second shows once the first is answered.
      const agentName = entry.agent;
      const both = ['first-by-codex.txt', 'second-by-codex.txt'];
      for (const f of both) fs.rmSync(path.join(repo, f), { force: true });
      const two = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_TWO_TOOLS', ...ref }));
      const twoSeen = [];
      assert.equal(await withTimeout(client.follow(two, (ev) => twoSeen.push(ev), { pollMs: 100 }), 90_000), 'waiting', JSON.stringify(twoSeen));
      const answered = [];
      for (let i = 0; i < 2; i++) {
        const wi = await client.waitingOn(session);
        assert.ok(wi, `approval ${i + 1} shows: ${JSON.stringify(twoSeen)}`);
        assert.ok(!answered.includes(wi.request), 'a new request each time');
        answered.push(wi.request);
        const yes = await client.send(remote, (ref) => ({ kind: 'answer', request: wi.request, decision: 'allow', own: true, ...ref }));
        assert.equal(await withTimeout(client.follow(yes, (ev) => twoSeen.push(ev), { pollMs: 100 }), 90_000), i === 0 ? 'waiting' : 'done', JSON.stringify(twoSeen));
      }
      if (agentName === 'codex') for (const f of both) assert.ok(fs.existsSync(path.join(repo, f)), `${f} ran after its approval`);
      else {
        // Claude's two read-only calls (ls /etc, ls /usr) both ran: their results went back to the model.
        // (Claude Code may add a reminder about its to-do list after them.)
        const results = lastBody('/messages').messages.filter((m) => m.role === 'user').at(-1).content.filter((b) => b.type === 'tool_result');
        assert.equal(results.filter((r) => !r.is_error).length, 2, JSON.stringify(results).slice(0, 800));

        // Claude stores parallel results as siblings. Both must survive reading
        // the transcript even though only one is on the last parent chain.
        const { parseClaude } = await dist('src/agents/claude.js');
        const lines = fs.readFileSync(entry.path, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
        const events = parseClaude(lines).events;
        for (const r of results) assert.ok(events.some((e) => e.kind === 'tool_result' && e.callId === r.tool_use_id));

        // A command left running: the turn ends, but the session isn't done until it has said what came of it.
        const build = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_BACKGROUND', ...ref }));
        const long = [];
        let state;
        const follow = (sent) => withTimeout(client.follow(sent, (ev) => (long.push(ev), ev.k === 'background' && setTimeout(() => (state = fake.tables.sf_sessions.find((r) => r.id === session).state), 1000)), { pollMs: 100 }), 90_000);
        let end = await follow(build);
        if (end === 'waiting') {
          const wb = await client.waitingOn(session);
          end = await follow(await client.send(remote, (ref) => ({ kind: 'answer', request: wb.request, decision: 'allow', own: true, ...ref })));
        }
        assert.equal(end, 'done', JSON.stringify(long));
        assert.deepEqual(long.map((e) => e.k).filter((k) => ['text', 'background', 'done'].includes(k)), ['text', 'background', 'text', 'done'], JSON.stringify(long));
        assert.equal(long.find((e) => e.k === 'background').text, 'long build');
        assert.equal(state, 'running', 'at work while the command runs');
      }

      // sf send --now while it waits on an approval: refused as Esc would, and the message goes next.
      fs.rmSync(path.join(repo, made), { force: true });
      const again = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_TOOL', ...ref }));
      assert.equal(await withTimeout(client.follow(again, () => undefined, { pollMs: 100 }), 90_000), 'waiting');
      const cut = await client.send(remote, (ref) => ({ kind: 'send', text: 'REMOTE_INTERRUPT_WAITING', now: true, ...ref }));
      const afterCut = [];
      assert.equal(await withTimeout(client.follow(cut, (ev) => afterCut.push(ev), { pollMs: 100 }), 90_000), 'done', JSON.stringify(afterCut));
      assert.ok(!fs.existsSync(path.join(repo, made)), 'the command it waited to run did not');
      assert.ok(afterCut.some((e) => e.k === 'user' && e.text === 'REMOTE_INTERRUPT_WAITING'), JSON.stringify(afterCut));
      assert.ok(JSON.stringify(lastBody(entry.agent === 'claude' ? '/messages' : '/responses')).includes('REMOTE_INTERRUPT_WAITING'));

      // sf send --now while the model is thinking (the fake model takes a minute): stopped, and the message answered at once.
      const slow = await client.send(remote, (ref) => ({ kind: 'send', text: 'SLOW_MODEL take your time', ...ref }));
      assert.equal(await withTimeout(client.follow(slow, () => undefined, { pollMs: 100, maxMs: 3000 }), 10_000), 'running');
      const t0 = Date.now();
      const quick = await client.send(remote, (ref) => ({ kind: 'send', text: 'REMOTE_INTERRUPT_RUNNING', now: true, ...ref }));
      const afterQuick = [];
      assert.equal(await withTimeout(client.follow(quick, (ev) => afterQuick.push(ev), { pollMs: 100 }), 50_000), 'done', JSON.stringify(afterQuick));
      assert.ok(Date.now() - t0 < 45_000, 'it did not wait for the slow turn');
      assert.equal((await client.result(quick.row.id)).message, 'interrupted');
      assert.ok(afterQuick.some((e) => e.k === 'text' && /FAKE/.test(e.text)), JSON.stringify(afterQuick));
      assert.ok(JSON.stringify(lastBody(entry.agent === 'claude' ? '/messages' : '/responses')).includes('REMOTE_INTERRUPT_RUNNING'));
    } finally {
      clearInterval(pump);
    }
    return seen;
  };
  const withTimeout = (p, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  };

  const entries = listSessions();
  await checkAsync('remote: claude session hosted via stream-json, approval forwarded and answered', async () => {
    const entry = entries.find((e) => e.agent === 'claude' && e.account === 'default' && e.nativeId === '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6');
    await converse(entry, 'made-by-claude.txt');
    // The conversation landed in the same transcript, so claude --resume shows it later.
    const text = fs.readFileSync(entry.path, 'utf8');
    assert.ok(text.includes('REMOTE_FOLLOW_UP') && text.includes('made-by-claude.txt'));
    assert.ok(JSON.stringify(lastBody('/messages').messages).includes('Fix the login bug'), 'history was there');
  });
  await checkAsync("remote: codex session hosted in codex's own server, approval forwarded and answered", async () => {
    const entry = entries.find((e) => e.agent === 'codex' && e.account === 'remote');
    await converse(entry, 'made-by-codex.txt');
    const text = JSON.stringify(lastBody('/responses').input);
    assert.ok(text.includes('Add a health check endpoint') && text.includes('REMOTE_FOLLOW_UP'));
  });
  await checkAsync("remote: codex in its own server goes on when sf stops, and sf follows it again", async () => {
    const entry = entries.find((e) => e.agent === 'codex' && e.account === 'remote');
    const session = cloudId(B, entry.agent, entry.account, entry.nativeId);
    const remote = { ...entry, path: `remote:${session}`, remoteId: session, machineId: B, machine: 'mini' };
    const made = path.join(repo, 'made-by-codex.txt');
    fs.rmSync(made, { force: true });
    // The session sf hosted above lets go of it, and its transcript looks quiet, as after a while.
    svc.closeAll();
    fs.utimesSync(entry.path, old, old);
    const served = () => new RemoteService(api, keys, dkB, B, { binaries: { codex: CODEX }, codexServer: true, sessions: () => listSessions() });
    let original;
    let one = served();
    let pump = setInterval(() => void one.tick().catch(() => undefined), 100);
    try {
      const sent = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_TOOL', ...ref }));
      original = sent.row.id;
      assert.equal(await withTimeout(client.follow(sent, () => undefined, { pollMs: 100 }), 90_000), 'waiting');
    } finally {
      clearInterval(pump);
    }
    // sf stops while the session waits on an approval: Codex's server keeps it.
    one.closeAll();
    await one.flush();
    assert.ok(fs.existsSync(path.join(env.SF_STATE_DIR, 'detached.json')), 'remembered for the next run');
    assert.ok(!fs.existsSync(made));
    const before = (await client.events(session)).length;
    one = served();
    pump = setInterval(() => void one.tick().catch(() => undefined), 100);
    try {
      // The next run follows it again, and Codex asks once more.
      let w;
      for (let i = 0; i < 300 && !(w = (await client.events(session)).slice(before).find((x) => x.ev.k === 'waiting')); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(w, 'the approval came back after the restart');
      assert.deepEqual(w.ev.commands, [original]);
      const ok = await client.send(remote, (ref) => ({ kind: 'answer', request: w.ev.request, decision: 'allow', own: true, ...ref }));
      assert.equal(await withTimeout(client.follow(ok, () => undefined, { pollMs: 100 }), 90_000), 'done');
      assert.ok(fs.existsSync(made), 'the command approved after the restart ran');

      // A second restart, but this time the turn finishes while sf is down.
      const until = async (ready) => {
        for (let i = 0; i < 300; i++) {
          if (ready()) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.fail(`timed out waiting for ${ready}`);
      };
      const sent = await client.send(remote, (ref) => ({ kind: 'send', text: 'FINISH_WHILE_AWAY', ...ref }));
      await until(() => fs.existsSync(`${log}.waiting`));
      clearInterval(pump);
      one.closeAll();
      await one.flush();
      const offset = fs.statSync(rollout).size;
      fs.unlinkSync(`${log}.waiting`);
      await until(() => fs.readFileSync(rollout).subarray(offset).includes('task_complete'));
      one = served();
      pump = setInterval(() => void one.tick().catch(() => undefined), 100);
      const events = [];
      assert.equal(await withTimeout(client.follow(sent, (ev) => events.push(ev), { pollMs: 100 }), 30_000), 'done');
      assert.deepEqual(events.at(-1).commands, [sent.row.id]);

      // A third, while the model thinks: sf stop ends the turn, though it began before this run.
      const slow = await client.send(remote, (ref) => ({ kind: 'send', text: 'SLOW_MODEL take your time', ...ref }));
      const slowEvents = [];
      assert.equal(await withTimeout(client.follow(slow, () => undefined, { pollMs: 100, maxMs: 3000 }), 10_000), 'running');
      clearInterval(pump);
      one.closeAll();
      await one.flush();
      one = served();
      await one.tick();
      pump = setInterval(() => void one.tick().catch(() => undefined), 100);
      const t0 = Date.now();
      const stop = await client.send(remote, (ref) => ({ kind: 'stop', ...ref }));
      assert.notEqual(await withTimeout(client.follow(slow, (ev) => slowEvents.push(ev), { pollMs: 100 }), 40_000), 'running', JSON.stringify(slowEvents));
      assert.equal((await client.result(stop.row.id)).message, 'stopping');
      assert.ok(Date.now() - t0 < 40_000, 'it did not wait for the slow turn');
    } finally {
      clearInterval(pump);
      one.closeAll();
      try {
        execFileSync(CODEX, ['app-server', 'daemon', 'stop'], { env: { ...env, CODEX_HOME: path.join(home, '.codex-remote') }, stdio: 'ignore', timeout: 20_000 });
      } catch {
        /* nothing to stop */
      }
    }
  });
  for (const [agent, account] of [['claude', 'default'], ['codex', 'remote']]) {
    await checkAsync(`remote: a new ${agent} session started from another machine, named, resumable afterwards`, async () => {
      const seen = [];
      let started;
      const pump = setInterval(() => void svc.tick().catch(() => undefined), 100);
      try {
        const m = client.machine('mini');
        const sent = await client.start(m, { agent, account, dir: repo, text: 'REMOTE_START', name: `Remote start ${agent}` });
        const onStarted = (s) => client.startedEntry(m, agent, (started = s)).remoteId;
        assert.equal(await withTimeout(client.follow(sent, (ev) => seen.push(ev), { pollMs: 100, onStarted }), 90_000), 'done', JSON.stringify(seen));
        // Its own plan, which both agents have off by default and sf turns on: what sf inbox counts.
        const remote = client.startedEntry(m, agent, started);
        const plan = await client.send(remote, (ref) => ({ kind: 'send', text: 'please RUN_PLAN', ...ref }));
        assert.equal(await withTimeout(client.follow(plan, (ev) => seen.push(ev), { pollMs: 100 }), 90_000), 'done', JSON.stringify(seen));
        const file = listSessions().find((x) => x.agent === agent && x.nativeId === started.nativeId).path;
        const read = execFileSync(nativeCheck(), ['--probe', 'progress', agent], { input: fs.readFileSync(file), encoding: 'utf8' }).trim().split('\n').map((l) => JSON.parse(l));
        assert.deepEqual(read.at(-1).shown?.plan?.map((x) => x.state), ['done', 'doing', 'todo'], fs.readFileSync(file, 'utf8').slice(-1500));
        assert.ok(read.some((r) => r.moved && r.shown.plan) && read.at(-1).moved === null, 'at work during the turn, and not after');
      } finally {
        clearInterval(pump);
      }
      assert.ok(seen.some((e) => e.k === 'text' && /FAKE/.test(e.text)), JSON.stringify(seen));
      const e = listSessions().find((x) => x.agent === agent && x.nativeId === started.nativeId);
      assert.ok(e, 'the transcript is on disk under the reported id');
      assert.ok(fs.readFileSync(e.path, 'utf8').includes('REMOTE_START'));
      assert.equal(e.title, `Remote start ${agent}`, 'the name given with the start is the title');
    });
  }
  svc.closeAll();
}

/**
 * Messages to sessions open in a terminal: sf remote on adds sf's hooks to the
 * real agents, the daemon leaves a message in the inbox, and the agent must
 * get it (after a tool call, or at the end of a turn) and its reply go back.
 * Waking an idle interactive session needs a terminal, so it isn't run here.
 */
async function terminalChecks() {
  const dist = (p) => import(path.join(root, 'dist/cli', p));
  const T = await dist('src/remote/terminal.js');
  const { remoteOn } = await dist('src/remote/switch.js');
  const { randomUUID } = await import('node:crypto');
  remoteOn();
  const outbox = () => T.takeOutbox().map(({ file, out }) => (fs.rmSync(file), out));
  const message = (agent, nativeId, text, extra = {}) => ({ session: `s-${agent}`, agent, account: 'default', nativeId, from: 'mini', by: 'user', text, at: new Date().toISOString(), ...extra });
  const leave = (agent, nativeId, text) => T.deliver(T.terminalKey(agent, nativeId), message(agent, nativeId, text));
  // Left by the fake model while it answers, as if it came in while the agent works.
  const leaveDuringTurn = (agent, nativeId, text, extra) =>
    fs.writeFileSync(`${log}.drop`, JSON.stringify({ dir: T.inboxDir(), file: path.join(T.inboxDir(), T.terminalKey(agent, nativeId)), line: JSON.stringify(message(agent, nativeId, text, extra)) + '\n' }));
  const claudeId = randomUUID();
  const claudeRequests = () => requests().filter((r) => r.url.includes('/messages') && r.body?.stream);

  check('terminal: claude gets a message right after a tool call, and its reply goes back', () => {
    leaveDuringTurn('claude', claudeId, 'TERMINAL_MID_TURN');
    const t0 = Date.now();
    sh(`${CLAUDE} -p --session-id ${claudeId} --permission-mode bypassPermissions "please RUN_TOOL DROP_MESSAGE" </dev/null`);
    assert.ok(Date.now() - t0 < 60_000, 'the waiting hook let claude -p finish');
    const got = claudeRequests().filter((r) => JSON.stringify(r.body.messages).includes('TERMINAL_MID_TURN'));
    assert.ok(got.length, 'the agent saw the message');
    const msgs = JSON.stringify(got[0].body.messages);
    assert.ok(msgs.indexOf('tool_result') < msgs.indexOf('TERMINAL_MID_TURN'), 'right after the tool call');
    const out = outbox();
    assert.deepEqual(out[0], { session: 's-claude', cwd: repo, events: [{ k: 'user', text: 'TERMINAL_MID_TURN' }] });
    assert.match(out[1].events[0].text, /FAKE_CLAUDE_REPLY/);
    assert.equal(out[1].events.at(-1).k, 'done');
  });

  check('terminal: sf send --now stops claude before its next step, and it reads the message instead', () => {
    const made = path.join(repo, 'made-by-claude.txt');
    fs.rmSync(made, { force: true });
    // Arrives while the model is choosing its step: the step is refused, with the message as the reason.
    leaveDuringTurn('claude', claudeId, 'TERMINAL_INTERRUPT', { now: true });
    const before = claudeRequests().length;
    sh(`${CLAUDE} -p --resume ${claudeId} --permission-mode bypassPermissions "please RUN_TOOL DROP_MESSAGE" </dev/null`);
    assert.ok(!fs.existsSync(made), 'the step it was about to take did not run');
    const next = claudeRequests().slice(before)[1];
    assert.ok(next, 'the agent went on to read it');
    const last = JSON.stringify(next.body.messages.at(-1));
    assert.ok(last.includes('tool_result') && last.includes('TERMINAL_INTERRUPT') && last.includes('carry on with what you were doing'), last);
    const out = outbox();
    assert.deepEqual(out[0], { session: 's-claude', cwd: repo, events: [{ k: 'user', text: 'TERMINAL_INTERRUPT' }] });
    assert.equal(out.at(-1).events.at(-1).k, 'done');
  });

  check('terminal: claude gets a message at the end of a turn, and goes on', () => {
    leaveDuringTurn('claude', claudeId, 'TERMINAL_AT_STOP');
    const before = claudeRequests().length;
    sh(`${CLAUDE} -p --resume ${claudeId} "hello again DROP_MESSAGE" </dev/null`);
    const mine = claudeRequests().slice(before);
    assert.equal(mine.length, 2, 'the turn went on once');
    const msgs = JSON.stringify(mine[1].body.messages);
    assert.ok(msgs.indexOf('FAKE_CLAUDE_REPLY') < msgs.lastIndexOf('TERMINAL_AT_STOP'), 'after the reply');
    const out = outbox();
    assert.deepEqual(out[0].events, [{ k: 'user', text: 'TERMINAL_AT_STOP' }]);
    assert.equal(out.at(-1).events.at(-1).k, 'done');
  });

  check('terminal: claude gets a message waiting when someone types', () => {
    leave('claude', claudeId, 'TERMINAL_WITH_PROMPT');
    sh(`${CLAUDE} -p --resume ${claudeId} "typed here" </dev/null`);
    const msgs = JSON.stringify(lastBody('/messages').messages);
    assert.ok(msgs.includes('TERMINAL_WITH_PROMPT') && msgs.includes('typed here'));
    outbox();
  });

  check('terminal: codex gets a message at the end of a turn, and goes on', () => {
    const id = path.basename(CODEX_FIX).match(/([0-9a-f-]{36})\.jsonl$/)[1];
    leaveDuringTurn('codex', id, 'TERMINAL_FOR_CODEX');
    // Codex runs new hooks only once they are trusted (/hooks); here that review is skipped.
    sh(`${CODEX} exec --dangerously-bypass-hook-trust --skip-git-repo-check --sandbox read-only resume ${id} "hello codex DROP_MESSAGE" </dev/null`);
    const input = lastBody('/responses').input;
    const last = JSON.stringify(input.at(-1));
    assert.ok(last.includes('hook_prompt') && last.includes('TERMINAL_FOR_CODEX'), last);
    assert.ok(JSON.stringify(input).indexOf('FAKE_CODEX_REPLY') < JSON.stringify(input).lastIndexOf('TERMINAL_FOR_CODEX'), 'after its reply');
    const out = outbox();
    assert.deepEqual(out[0], { session: 's-codex', cwd: repo, events: [{ k: 'user', text: 'TERMINAL_FOR_CODEX' }] });
    assert.match(out.at(-1).events[0].text, /FAKE_CODEX_REPLY/);
  });

  check('terminal: sf send --now stops codex before its next shell command', () => {
    const id = path.basename(CODEX_FIX).match(/([0-9a-f-]{36})\.jsonl$/)[1];
    const made = path.join(repo, 'made-by-codex.txt');
    fs.rmSync(made, { force: true });
    leaveDuringTurn('codex', id, 'CODEX_INTERRUPT', { now: true });
    const before = requests().filter((r) => r.url.includes('/responses')).length;
    sh(`${CODEX} exec --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check resume ${id} "please RUN_TOOL DROP_MESSAGE" </dev/null`);
    assert.ok(!fs.existsSync(made), 'the command it was about to run did not');
    const mine = requests().filter((r) => r.url.includes('/responses')).slice(before);
    const text = JSON.stringify(mine.at(-1)?.body?.input ?? []);
    assert.ok(text.includes('CODEX_INTERRUPT') && text.includes('carry on with what you were doing'), text.slice(-1500));
    const out = outbox();
    assert.deepEqual(out[0], { session: 's-codex', cwd: repo, events: [{ k: 'user', text: 'CODEX_INTERRUPT' }] });
  });
}

/**
 * A background session the person started (claude --bg), with sf's hooks from
 * the account's settings: a message wakes it, and sf never starts a copy of it.
 */
async function backgroundChecks() {
  const dist = (p) => import(path.join(root, 'dist/cli', p));
  const { bgSupported, whereIs } = await dist('src/remote/claude-bg.js');
  if (!bgSupported(CLAUDE)) return;
  const T = await dist('src/remote/terminal.js');
  const { RemoteService } = await dist('src/remote/service.js');
  const { remoteOn } = await dist('src/remote/switch.js');
  const { cloudId } = await dist('src/util.js');
  remoteOn();
  const dir = path.join(home, '.claude');
  // Without a terminal nobody can answer Claude Code's first questions: this folder is trusted, and so is the key.
  const file = path.join(home, '.claude.json');
  const j = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ ...j, hasCompletedOnboarding: true, customApiKeyResponses: { approved: ['sk-fake'], rejected: [] },
    projects: { ...j.projects, [repo]: { ...j.projects?.[repo], hasTrustDialogAccepted: true } } }));
  const all = () => JSON.parse(sh(`${CLAUDE} agents --json --all`)).filter((s) => s.id);
  const until = async (what, ok) => {
    for (let i = 0; i < 150; i++, await new Promise((r) => setTimeout(r, 200))) if (await ok()) return;
    assert.fail(`never: ${what}`);
  };
  const saw = (text) => () => requests().some((r) => r.url.includes('/messages') && r.body?.stream && JSON.stringify(r.body.messages).includes(text));
  try {
    await checkAsync('background: a message reaches a claude --bg session, idle or stopped, and never starts a copy', async () => {
      sh(`${CLAUDE} --bg "hello from the person"`);
      const [{ sessionId: nativeId, pid }] = all();
      const key = T.terminalKey('claude', nativeId);
      const idle = async () => (await whereIs(dir, nativeId, CLAUDE)).bg?.status === 'idle' && T.readPresence(key)?.state === 'idle';
      await until('its first turn ends', idle);
      const session = cloudId('m-bg', 'claude', 'default', nativeId);
      const entry = { id: 'bg', agent: 'claude', account: 'default', nativeId, cwd: repo, path: path.join(claudeDir, `${nativeId}.jsonl`), updatedAt: '' };
      const svc = new RemoteService({}, {}, {}, 'm-bg', { binaries: { claude: CLAUDE }, claudeBg: true, sessions: () => [entry] });
      const send = (text) => svc.run({ kind: 'send', session, agent: 'claude', account: 'default', nativeId, text }, 'mini');

      const waiter = path.join(T.terminalsDir(), `${key}.waiter`);
      await until('its waiting hook', () => fs.existsSync(waiter));
      const previous = fs.readFileSync(waiter, 'utf8');
      assert.match(await send('BG_WOKEN'), /^delivered: /);
      await until('woken by its waiting hook', saw('BG_WOKEN'));
      await until('idle again', idle);

      // As if its waiting hook had never run: it looks closed, but Claude Code still has it.
      await until('the next waiting hook', () => fs.existsSync(waiter) && fs.readFileSync(waiter, 'utf8') !== previous);
      fs.rmSync(waiter);
      await new Promise((r) => setTimeout(r, 1500));
      fs.utimesSync(path.join(T.terminalsDir(), key), 1, 1);
      assert.equal(await send('BG_RESUMED'), 'started');
      await until('resumed with the message', saw('BG_RESUMED'));
      await until('idle again', idle);
      assert.deepEqual(all().map((s) => s.sessionId), [nativeId]);
      assert.notEqual(all()[0].pid, pid);

      sh(`${CLAUDE} stop ${all()[0].id}`);
      await until('its waiting hook is gone', () => T.waiterGone(key) || !fs.existsSync(path.join(T.terminalsDir(), `${key}.waiter`)));
      assert.equal(await send('BG_AFTER_STOP'), 'started', 'its transcript was written a moment ago, but it is closed');
      await until('resumed after claude stop', saw('BG_AFTER_STOP'));
      assert.deepEqual(all().map((s) => s.sessionId), [nativeId]);
    });

    await checkAsync('background: a question of a session sf started is answered by what its person types', async () => {
      const entries = [];
      const svc = new RemoteService({}, {}, {}, 'm-bg', { binaries: { claude: CLAUDE }, claudeBg: true, sessions: () => entries });
      const { nativeId } = await svc.begin({ kind: 'start', agent: 'claude', dir: repo, text: 'BG_HELLO' }, 'mini');
      entries.push({ id: 'ask', agent: 'claude', account: 'default', nativeId, cwd: repo, path: path.join(claudeDir, `${nativeId}.jsonl`), updatedAt: '' });
      const key = T.terminalKey('claude', nativeId);
      const send = (text, more) => svc.run({ kind: 'send', session: cloudId('m-bg', 'claude', 'default', nativeId), agent: 'claude', account: 'default', nativeId, text, ...more }, 'mini');
      // It is idle before that turn too, and a message sent then becomes part of it.
      await until('its first turn', saw('BG_HELLO'));
      await until('its first turn ends', async () => (await whereIs(dir, nativeId, CLAUDE)).bg?.status === 'idle' && T.readPresence(key)?.state === 'idle');
      await send('ASK_ME');
      await until('its question', () => T.shownQuestion(key));
      assert.equal(await send('BG_GREEN', { by: 'user', typed: Date.now() }), 'answered the question');
      await until('the answer', saw('\\"=\\"BG_GREEN'));
    });

    await checkAsync('background: what a person writes in the web app is their own turn, and never answers a prompt or takes a half-typed line along', async () => {
      const { nativeCheck } = await dist('src/sync/daemon.js');
      const native = nativeCheck();
      const entries = [];
      const svc = new RemoteService({}, {}, {}, 'm-bg', { native, binaries: { claude: CLAUDE }, claudeBg: true, sessions: () => entries });
      const before = new Set(all().map((s) => s.sessionId));
      sh(`${CLAUDE} --bg --permission-mode default "hello from the person"`);
      const { sessionId: nativeId } = all().find((s) => !before.has(s.sessionId));
      const file = path.join(claudeDir, `${nativeId}.jsonl`);
      entries.push({ id: 'typed', agent: 'claude', account: 'default', nativeId, cwd: repo, path: file, updatedAt: '' });
      const ref = { session: cloudId('m-bg', 'claude', 'default', nativeId), agent: 'claude', account: 'default', nativeId };
      const say = (text, more) => svc.run({ kind: 'send', text, by: 'user', typed: Date.now(), own: true, ...ref, ...more }, 'a browser');
      const turn = (text) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.type === 'user' && l.message?.content === text);
      const key = T.terminalKey('claude', nativeId);
      const idle = async () => (await whereIs(dir, nativeId, CLAUDE)).bg?.status === 'idle' && T.readPresence(key)?.state === 'idle';
      fs.rmSync(path.join(process.env.SF_STATE_DIR, 'outbox'), { recursive: true, force: true });
      const own = (text) => assert.deepEqual([turn(text)?.origin?.kind, turn(text)?.promptSource], ['human', 'typed']);
      // Idle before that turn as well: its reply tells the two apart.
      await until('its first turn ends', async () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('"type":"assistant"') && (await idle()));
      assert.match(await say('yes, merge it\nand say when it is done', { commands: ['cmd-1'] }), /^typed: the session has it/);
      own('yes, merge it\nand say when it is done');
      await until('idle again', idle);
      await until('its reply, for who sent it', () => T.takeOutbox().some(({ out }) => out.events.some((ev) => ev.k === 'done' && ev.commands?.includes('cmd-1'))));

      // A prompt: words are not typed at it, and what it asks is there for the browser, which allows it.
      assert.match(await say('RUN_TOOL'), /^typed: /);
      await until('its prompt', () => T.shownPrompt(key));
      assert.match(await say('BG_LATER'), /^delivered: /);
      const made = path.join(repo, 'made-by-claude.txt');
      fs.rmSync(made, { force: true });
      const asked = svc.asks({ kind: 'asks', ...ref });
      assert.equal(asked.what, 'approval');
      assert.match(asked.text, /touch made-by-claude\.txt/);
      assert.equal(await svc.run({ kind: 'answer', request: asked.request, decision: 'allow', own: true, ...ref }, 'a browser'), 'allowed');
      await until('what it allowed', () => fs.existsSync(made));
      await until('idle again', idle);
      assert.equal(svc.asks({ kind: 'asks', ...ref }), null);
      await assert.rejects(svc.run({ kind: 'answer', request: asked.request, decision: 'allow', own: true, ...ref }, 'a browser'), /no longer waiting|not running/);

      // A line left in the box is somebody's: the words go in by the hooks, and it stays.
      const box = spawn(native, ['--pty', '120', '40', CLAUDE, 'attach', all().find((s) => s.sessionId === nativeId).id], { env, stdio: ['pipe', 'pipe', 'ignore'] });
      const keys = (s) => { const h = Buffer.alloc(5); h.writeUInt32BE(s.length, 1); box.stdin.write(Buffer.concat([h, Buffer.from(s)])); };
      let shown = '';
      box.stdout.on('data', (d) => (shown += d));
      await until('its box', () => shown.includes('❯\u00a0'));
      keys('half');
      await until('the half line', () => shown.includes('half'));
      box.stdin.end();
      await new Promise((ok) => box.on('exit', ok));
      assert.match(await say('BG_BY_HOOK'), /^delivered: .*never as the user's approval/);
      await until('passed on', saw('BG_BY_HOOK'));
      await until('idle again', idle);

      sh(`${CLAUDE} stop ${all().find((s) => s.sessionId === nativeId).id}`);
      await until('closed', async () => !(await whereIs(dir, nativeId, CLAUDE)).bg?.pid);
      await say('BG_REOPENED');
      await until('opened again with the words', saw('BG_REOPENED'));
      assert.equal(all().filter((s) => s.sessionId === nativeId).length, 1);
    });
  } finally {
    for (const s of all()) if (s.pid) sh(`${CLAUDE} stop ${s.id}`);
    // Claude Code's supervisor for this HOME.
    sh(`${CLAUDE} daemon stop --any || true`);
  }
}

const checkAsync = async (name, fn) => {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}\n     ${String(err.message).split('\n').slice(0, 6).join('\n     ')}`);
    process.exitCode = 1;
  }
};

try {
  const list = JSON.parse(sf('ls', '--json'));
  const claudeEntry = list.find((e) => e.agent === 'claude');
  const codexEntry = list.find((e) => e.agent === 'codex');
  check('sf ls finds both sessions in this repo', () => {
    assert.ok(claudeEntry && codexEntry);
    assert.equal(claudeEntry.title, "Fix the login bug: users with a + in their email can't sign in");
    assert.deepEqual(new Set(list.map((e) => `${e.agent}/${e.account}`)), new Set(['claude/default', 'codex/default']));
  });

  check('claude -> codex: codex resumes the rewritten session with its history', () => {
    const cmd = sf('fork', claudeEntry.id, '--agent', 'codex', '--print', '-y').trim().split('\n').at(-1);
    const id = cmd.match(/resume ([0-9a-f-]{36})/)[1];
    sh(`${CODEX} exec --skip-git-repo-check --sandbox read-only resume ${id} "NEXT_STEP_FOR_CODEX" </dev/null`);
    const input = lastBody('/responses').input;
    const text = JSON.stringify(input);
    assert.ok(text.includes("users with a + in their email"), 'first user message');
    assert.ok(text.includes('encodeURIComponent'), 'Edit tool call shown as text');
    assert.ok(input.some((i) => i.type === 'function_call' && JSON.parse(i.arguments).cmd === 'npm test -- login'), 'Bash became exec_command');
    assert.ok(input.some((i) => i.type === 'function_call_output' && String(i.output).includes('PASS login.test.ts')));
    assert.ok(text.includes('NEXT_STEP_FOR_CODEX'));
  });

  check('codex -> claude: claude resumes the rewritten session with its history', () => {
    const cmd = sf('fork', codexEntry.id, '--agent', 'claude', '--print', '-y').trim().split('\n').at(-1);
    const id = cmd.match(/--resume ([0-9a-f-]{36})/)[1];
    sh(`${CLAUDE} -p --resume ${id} "NEXT_STEP_FOR_CLAUDE" </dev/null`);
    const msgs = lastBody('/messages').messages;
    const text = JSON.stringify(msgs);
    assert.ok(text.includes('Add a health check endpoint'));
    assert.ok(text.includes('[tool call: apply_patch]'));
    assert.ok(msgs.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === 'Bash' && b.input.command === "rg -n 'router' src")));
    assert.ok(text.includes('NEXT_STEP_FOR_CLAUDE'));
  });

  await checkAsync('claude: a session trimmed the way sf sync uploads it still resumes', async () => {
    // The native program does the slimming (sf-check --probe slim, as the upload does it).
    const { nativeCheck } = await import(path.join(root, 'dist/cli/src/sync/daemon.js'));
    const bin = nativeCheck();
    assert.ok(bin, 'npm run native first');
    const slimLine = (_agent, l) => execFileSync(bin, ['--probe', 'slim', 'claude', 'noimg', 'max=50000'], { input: l + '\n', maxBuffer: 1e9 }).toString().replace(/\n$/, '');
    const src = fs.readFileSync(path.join(claudeDir, path.basename(CLAUDE_FIX)), 'utf8');
    assert.ok(src.includes('"toolUseResult"'), 'the fixture has a toolUseResult to drop');
    const id = '7b2e0a1f-3c4d-4e5f-8a6b-c1d2e3f4a5b6';
    const slim = src.trim().split('\n').map((l) => slimLine('claude', l).replaceAll(claudeEntry.nativeId, id));
    assert.ok(!slim.join('\n').includes('"toolUseResult"'));
    fs.writeFileSync(path.join(claudeDir, `${id}.jsonl`), slim.join('\n') + '\n');
    sh(`${CLAUDE} -p --resume ${id} "AFTER_SYNC" </dev/null`);
    const text = JSON.stringify(lastBody('/messages').messages);
    assert.ok(text.includes('PASS login.test.ts'), 'tool output kept');
    assert.ok(text.includes('Fixed: the email is now URL-encoded'));
    assert.ok(text.includes('AFTER_SYNC'));
  });

  // sf fork writes the fork; returns its id, for the agent's own resume.
  const fork = (entry, ...args) => {
    const before = fs.readFileSync(entry.path, 'utf8');
    const id = sf('fork', entry.id, ...args, '--print').trim().split('\n').at(-1).match(/resume ([0-9a-f-]{36})/)[1];
    assert.notEqual(id, entry.nativeId);
    return { id, untouched: () => assert.equal(fs.readFileSync(entry.path, 'utf8'), before, 'the original did not change') };
  };
  const find = (id) => JSON.parse(sf('ls', '--all', '--json')).find((e) => e.nativeId === id);

  for (const account of ['default', 'work']) {
    check(`claude, ${account} account: a fork, and a fork of it, resume with the history; the original stays as it was`, () => {
      const dir = path.join(home, account === 'work' ? '.claude-work' : '.claude');
      const resume = (id, text) => sh(`${account === 'work' ? `CLAUDE_CONFIG_DIR=${dir} ` : ''}${CLAUDE} -p --resume ${id} "${text}" </dev/null`);
      const first = fork(claudeEntry, '--account', account);
      resume(first.id, 'NEXT_IN_FORK');
      first.untouched();
      assert.match(find(first.id).title, /^Fork: Fix the login bug/);
      const second = fork(find(first.id));
      resume(second.id, 'NEXT_IN_SECOND');
      second.untouched();
      assert.match(find(second.id).title, /^Fork: Fix the login bug/);
      const text = JSON.stringify(lastBody('/messages').messages);
      for (const s of ['Fixed: the email is now URL-encoded', 'NEXT_IN_FORK', 'NEXT_IN_SECOND']) assert.ok(text.includes(s), s);
    });

    check(`codex, ${account} account: a fork, and a fork of it, resume with the history; the original stays as it was`, () => {
      const dir = path.join(home, account === 'work' ? '.codex-work' : '.codex');
      const resume = (id, text) => sh(`CODEX_HOME=${dir} ${CODEX} exec --skip-git-repo-check --sandbox read-only resume ${id} "${text}" </dev/null`);
      const first = fork(codexEntry, '--account', account);
      resume(first.id, 'NEXT_IN_FORK');
      first.untouched();
      assert.match(find(first.id).title, /^Fork: Add a health check/);
      const second = fork(find(first.id));
      resume(second.id, 'NEXT_IN_SECOND');
      second.untouched();
      const text = JSON.stringify(lastBody('/responses').input);
      for (const s of ['Added GET /health returning ok.', 'NEXT_IN_FORK', 'NEXT_IN_SECOND']) assert.ok(text.includes(s), s);
    });
  }

  check('handoff: a fresh session gets the summary as its first prompt', () => {
    const cmd = sf('fork', claudeEntry.id, '--agent', 'codex', '--handoff', '--print', '-y');
    assert.match(cmd, /continuing a coding session that started in claude/);
  });

  check('a session from a folder this machine lacks is forked into the current repo', () => {
    // As if it was recorded on another machine under a different home folder.
    const foreign = '/Users/someone-else/acme-app';
    const workDir = path.join(home, '.claude-work', 'projects', foreign.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(workDir, { recursive: true });
    const id = '6a1d9f0e-2b3c-4d5e-8f60-b1c2d3e4f5a6';
    const text = fs.readFileSync(CLAUDE_FIX, 'utf8').replaceAll('/home/dev/acme-app', foreign).replaceAll('5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6', id);
    fs.writeFileSync(path.join(workDir, `${id}.jsonl`), text);
    fs.utimesSync(path.join(workDir, `${id}.jsonl`), old, old);
    const entry = JSON.parse(sf('ls', '--all', '--json')).find((e) => e.nativeId === id);
    const cmd = sf('fork', entry.id, '--account', 'default', '--print').trim().split('\n').at(-1);
    assert.ok(cmd.startsWith(`cd ${repo} && `), cmd);
    sh(`${CLAUDE} -p --resume ${cmd.match(/--resume ([0-9a-f-]{36})/)[1]} "NEXT_FROM_FOREIGN" </dev/null`);
    const msgs = JSON.stringify(lastBody('/messages').messages);
    assert.ok(msgs.includes('Fixed: the email is now URL-encoded'));
    assert.ok(msgs.includes('NEXT_FROM_FOREIGN'));
  });

  check('claude: a fork in a folder with a long path is filed where claude files that folder\'s own sessions', () => {
    // Claude Code cuts the name of such a folder and ends it with a hash; sf has to name it the same.
    const deep = path.join(home, 'deep', 'a'.repeat(70), 'b'.repeat(70), 'c'.repeat(70));
    fs.mkdirSync(deep, { recursive: true });
    const projects = path.join(home, '.claude', 'projects');
    const before = new Set(fs.readdirSync(projects));
    sh(`cd ${deep} && ${CLAUDE} -p "HELLO_DEEP" </dev/null`);
    const [own, ...more] = fs.readdirSync(projects).filter((name) => !before.has(name));
    assert.ok(own && !more.length && own.length < deep.length, `claude made ${[own, ...more]}`);
    const [file] = fs.readdirSync(path.join(projects, own)).filter((f) => f.endsWith('.jsonl'));
    fs.utimesSync(path.join(projects, own, file), old, old);
    const cmd = execFileSync(process.execPath, [SF, 'fork', path.basename(file, '.jsonl'), '--print'], { env, cwd: deep, encoding: 'utf8' }).trim().split('\n').at(-1);
    const id = cmd.match(/--resume ([0-9a-f-]{36})/)[1];
    assert.ok(fs.existsSync(path.join(projects, own, `${id}.jsonl`)), `the fork is in ${fs.readdirSync(projects).filter((name) => !before.has(name) && name !== own)}`);
    sh(`cd ${deep} && ${CLAUDE} -p --resume ${id} "NEXT_DEEP" </dev/null`);
    const msgs = JSON.stringify(lastBody('/messages').messages);
    assert.ok(msgs.includes('HELLO_DEEP') && msgs.includes('NEXT_DEEP'));
  });

  check('rm and restore', () => {
    sf('rm', codexEntry.id, '-y');
    assert.ok(!JSON.parse(sf('ls', '--all', '--json')).some((e) => e.nativeId === codexEntry.nativeId && e.account === 'default'));
    sf('restore', codexEntry.id);
    assert.ok(JSON.parse(sf('ls', '--all', '--json')).some((e) => e.nativeId === codexEntry.nativeId && e.account === 'default'));
  });
  check('sf accounts: each account\'s sign-in state, as the real agents report it', () => {
    // Claude counts the API key in the environment as a login; Codex has none here.
    const accounts = JSON.parse(sf('accounts', '--json'));
    const of = (agent, name) => accounts.find((a) => a.agent === agent && a.name === name);
    assert.equal(of('claude', 'default')?.state, 'signed-in', JSON.stringify(accounts));
    assert.equal(of('codex', 'default')?.state, 'signed-out', JSON.stringify(accounts));
    assert.equal(of('codex', 'work')?.state, 'signed-out');
    const bare = JSON.parse(execFileSync(process.execPath, [SF, 'accounts', '--json'], { env: { ...env, ANTHROPIC_API_KEY: '' }, cwd: repo, encoding: 'utf8' }));
    assert.equal(bare.find((a) => a.agent === 'claude' && a.name === 'work')?.state, 'signed-out');
  });
  await savedChecks(claudeEntry, codexEntry);
  await remoteChecks();
  await terminalChecks();
  await backgroundChecks();
} finally {
  // Sending a signal doesn't mean the process has finished writing its files.
  await Promise.all([...detached, server].map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.ref();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  })));
  process.stdout.write(results.join('\n') + '\n');
  // A hook that the agents left running can still write a file there. Node's own retries only try the emptied folder
  // again, so what is new in it stays: start over instead.
  for (let left = 20; !process.env.KEEP; left--) {
    try {
      fs.rmSync(home, { recursive: true, force: true });
      break;
    } catch (err) {
      if (!left) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (process.env.KEEP) process.stdout.write(`kept ${home}\n`);
}
