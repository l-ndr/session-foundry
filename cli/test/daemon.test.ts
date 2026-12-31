import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-daemon-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
// Run by an agent or a person, these send as a person (chatId).
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[v];
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
mkdirSync(process.env.SF_STATE_DIR, { recursive: true, mode: 0o700 });
/** Written by the native work: when each kind of run is next due (cli/native/src/check.rs). */
const scheduleFile = path.join(process.env.SF_STATE_DIR, 'schedule');

const { fakeSupabase } = await import('./fake-supabase.js');
const { lightFetch } = await import('../src/sync/http.js');
const { Supabase, saveProject } = await import('../src/sync/supabase.js');
const { deleteSecret, getSecret, setSecret } = await import('../src/sync/credstore.js');
const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { isOnline } = await import('../src/sync/check.js');
const { WORK_NODE_FLAGS, launchdPlist, nativeCheck, needsNative, runnerFile, runnerLines, serviceNode, installService, serviceStatus, systemdService, uninstallService, windowsTask } = await import('../src/sync/daemon.js');
const { lock, remoteSessions } = await import('../src/sync/engine.js');
const { nodePath } = await import('../src/util.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { RemoteClient } = await import('../src/remote/client.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(here, '../../../cli/test/fixtures');

/** The in-memory Supabase behind a real HTTP server, for processes that can't be handed a function. */
async function serve() {
  const fake = fakeSupabase();
  let tokens = 0;
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const d of req) parts.push(d as Buffer);
    const body = Buffer.concat(parts);
    if (req.url!.startsWith('/auth/v1/token')) {
      // Each refresh token works once, like Supabase's.
      const sent = JSON.parse(body.toString()).refresh_token;
      const other = sent === 'other machine';
      const ok = other || sent === `rt${tokens}`;
      if (ok && !other) tokens++;
      res.writeHead(ok ? 200 : 400);
      return res.end(JSON.stringify(ok ? { access_token: 'at', refresh_token: other ? sent : `rt${tokens}`, expires_in: 3600, user: { id: 'user-1' } } : { message: 'Already Used' }));
    }
    // An access token whose session was signed out.
    if (req.headers.authorization === 'Bearer signed-out') {
      res.writeHead(401);
      return res.end(JSON.stringify({ message: 'JWT expired' }));
    }
    if (req.url!.endsWith('/login_renew')) {
      const ok = JSON.parse(body.toString()).renew_token === `rt${tokens}`;
      if (ok) tokens++;
      res.writeHead(ok ? 200 : 401);
      return res.end(JSON.stringify(ok ? { access_token: 'at', renew_token: `rt${tokens}`, expires: new Date(Date.now() + 3600_000).toISOString(), person: { id: 'user-1' } } : { code: 'signed_out', message: 'Already used.' }));
    }
    const binary = req.headers['content-type'] === 'application/octet-stream';
    const r: Response = await fake.impl(`http://${req.headers.host}${req.url}` as any, { method: req.method, headers: req.headers as any, body: body.length ? (binary ? new Uint8Array(body) : body.toString()) : undefined } as any);
    res.writeHead(r.status);
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { fake, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokens: () => tokens };
}

test('lightFetch: text, binary, errors and refused connections', async () => {
  const s = await serve();
  const sb = new Supabase({ url: s.url, anonKey: 'anon' }, lightFetch);
  setSecret('refresh-token', 'rt0');
  const data = Buffer.from([0, 255, 10, 13, 128]);
  s.fake.files.set('u/s/f', data);
  assert.deepEqual(Buffer.from(await (await lightFetch(`${s.url}/storage/v1/object/sf-traces/u/s/f`)).arrayBuffer()), data);
  await sb.upsert('sf_machines', { id: 'm', name: 'é' });
  assert.equal((await sb.select('sf_machines', 'select=name'))[0].name, 'é');
  s.server.closeAllConnections();
  s.server.close();
  await assert.rejects(sb.select('sf_machines', 'select=name'), /ECONN|socket/);
});

test('a token another sf process already used is not sent again', async () => {
  const s = await serve();
  setSecret('refresh-token', 'rt0');
  const a = new Supabase({ url: s.url, anonKey: 'anon' }, lightFetch);
  const b = new Supabase({ url: s.url, anonKey: 'anon' }, lightFetch);
  deleteSecret('access-token');
  await a.api.accessToken();
  // Another process reuses the access token a saved instead of spending the refresh token.
  await b.api.accessToken();
  assert.equal(getSecret('refresh-token'), 'rt1');
  (a.api as any).session.expires = 0;
  deleteSecret('access-token');
  await a.api.accessToken();
  assert.equal(getSecret('refresh-token'), 'rt2');
  // A saved token that was signed out: refreshed once, and the request goes through.
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} signed-out`);
  const c = new Supabase({ url: s.url, anonKey: 'anon' }, lightFetch);
  await c.select('sf_machines', 'select=name');
  assert.equal(getSecret('refresh-token'), 'rt3');
  s.server.closeAllConnections();
  s.server.close();
});

const native = nativeCheck();
const skip = !native && 'not built; npm run native';

interface Schedule {
  since: number;
  soon: number;
  late: number;
  beat: number;
  peek: number;
  progress?: number;
  config: string[];
  roots: { dir: string; depth: number }[];
}

/** The schedule file as the work writes it (cli/native/src/work.rs write_schedule). */
function writeSchedule(s: Schedule) {
  const lines = [`since\t${s.since}`, `soon\t${s.soon}`, `late\t${s.late}`, `beat\t${s.beat}`, `peek\t${s.peek}`, `progress\t${s.progress ?? 0}`, ...s.config.map((f) => `config\t${f}`), ...s.roots.map((r) => `root\t${r.depth}\t${r.dir}`)];
  writeFileSync(scheduleFile, lines.join('\n') + '\n', { mode: 0o600 });
}

const due = (now: number) => execFileSync(native!, ['--due', process.env.SF_STATE_DIR!, String(now)], { encoding: 'utf8' }).trim();
test('the check starts the work only for new transcripts, changed settings, a heartbeat, or when it is time', { skip }, () => {
  const root = path.join(tmp, 'roots é');
  const sub = path.join(root, 'p');
  mkdirSync(path.join(sub, 'deep'), { recursive: true });
  const cfg = path.join(tmp, 'cfg.json');
  writeFileSync(cfg, '{}');
  const now = 1_800_000_000_000;
  const at = (f: string, ms: number) => {
    writeFileSync(f, 'x');
    utimesSync(f, ms / 1000, ms / 1000);
  };
  at(cfg, now - 900_000);
  at(path.join(sub, 'old.jsonl'), now - 900_000);
  const schedule = (o = {}) => writeSchedule({ since: now - 600_000, soon: now - 1, late: now + 3600_000, beat: now + 1000, peek: 0, config: [cfg], roots: [{ dir: root, depth: 2 }, { dir: path.join(tmp, 'gone'), depth: 2 }], ...o });
  schedule();
  assert.equal(due(now), 'no');
  at(path.join(sub, 'notes.txt'), now);
  at(path.join(sub, 'deep', 'sub.jsonl'), now);
  assert.equal(due(now), 'no', 'other files, and deeper folders');
  at(path.join(sub, 'new.jsonl'), now - 1000);
  assert.equal(due(now), 'yes');
  schedule({ soon: now + 1000 });
  assert.equal(due(now), 'no', 'uploaded moments ago');
  at(cfg, now);
  assert.equal(due(now), 'yes', 'settings changed');
  at(cfg, now - 900_000);
  schedule({ soon: now + 1000, late: now });
  assert.equal(due(now), 'yes', 'it is time');
  schedule({ soon: now + 86400_000, late: now + 86400_000 });
  assert.equal(due(now), 'yes', 'the clock was set back');
  schedule({ soon: now + 1000, beat: now });
  assert.equal(due(now), 'beat', 'only the heartbeat');
  schedule({ soon: now + 1000, beat: now, late: now });
  assert.equal(due(now), 'yes', 'the whole work beats too');
  schedule({ soon: now + 1000, beat: 0 });
  assert.equal(due(now), 'no', 'no heartbeat when the schedule has none');
  schedule({ soon: now + 1000, beat: now + 86400_000 });
  assert.equal(due(now), 'beat', 'the clock was set back');
  rmSync(scheduleFile);
  assert.equal(due(now), 'yes', 'first run');
});

const peek = (now: number) => execFileSync(native!, ['--peek', process.env.SF_STATE_DIR!, String(now)], { encoding: 'utf8' }).trim();
test('the check sends how far sessions are once a minute, only while a transcript changes', { skip }, () => {
  const root = path.join(tmp, 'progress roots');
  mkdirSync(path.join(root, 'p'), { recursive: true });
  const file = path.join(root, 'p', 'a.jsonl');
  const now = 1_800_000_000_000;
  const at = (ms: number) => {
    writeFileSync(file, 'x');
    utimesSync(file, ms / 1000, ms / 1000);
  };
  const progress = () => execFileSync(native!, ['--progress', process.env.SF_STATE_DIR!, String(now)], { encoding: 'utf8' }).trim();
  const schedule = (o = {}) => writeSchedule({ since: now - 200_000, soon: now + 100_000, late: now + 3600_000, beat: now + 1000, peek: 0, progress: now - 60_000, config: [], roots: [{ dir: root, depth: 2 }], ...o });
  at(now - 90_000);
  schedule();
  assert.equal(progress(), 'no', 'nothing written since');
  at(now - 5000);
  assert.equal(progress(), 'yes');
  schedule({ progress: now - 30_000 });
  assert.equal(progress(), 'no', 'sent less than a minute ago');
  schedule({ soon: now - 1 });
  assert.equal(progress(), 'no', 'the upload is due, and sends it too');
  schedule({ progress: 0 });
  assert.equal(progress(), 'no', 'not signed in');
});

test('the check asks whether commands wait once a minute, only with remote control on', { skip }, () => {
  const now = 1_800_000_000_000;
  const schedule = (p: number) => writeSchedule({ since: now, soon: now + 60_000, late: now + 60_000, beat: now + 60_000, peek: p, config: [], roots: [] });
  schedule(0);
  assert.equal(peek(now), 'no', 'remote control off');
  schedule(now);
  assert.equal(peek(now), 'yes');
  schedule(now + 30_000);
  assert.equal(peek(now), 'no', 'asked moments ago');
  schedule(now + 86400_000);
  assert.equal(peek(now), 'yes', 'the clock was set back');
  schedule(now + 60_000);
  assert.equal(peek(now + 59_000), 'no');
  assert.equal(peek(now + 60_000), 'yes');
  rmSync(scheduleFile);
  assert.equal(peek(now), 'no', 'no schedule: the whole work runs first');
});

// Every session sf starts inherits the service's priority, so no scheduler may run it in a background class.
test('the service runs at the priority of a program the user opened, on every system', () => {
  const plist = launchdPlist(['/bin/sf-check', '/state'], '/state/daemon.log');
  const type = [...plist.matchAll(/<key>ProcessType<\/key><string>(\w+)<\/string>/g)].map((m) => m[1]);
  // Interactive is the only type without limits; Standard, or no key, still throttles lightly.
  assert.deepEqual(type, ['Interactive']);
  for (const key of ['Nice', 'LowPriorityIO', 'LowPriorityBackgroundIO']) assert.doesNotMatch(plist, new RegExp(`<key>${key}<`));

  const unit = systemdService(['/bin/sf-check', '/state'], '/state/daemon.log');
  assert.match(unit, /^StandardOutput=append:\/state\/daemon\.log$/m);
  // What a run started and left (Codex's server, Claude's background sessions) goes on after it.
  assert.match(unit, /^KillMode=process$/m);
  assert.doesNotMatch(unit, /^(Nice|CPUSchedulingPolicy|CPUWeight|CPUQuota|IOSchedulingClass|IOSchedulingPriority|IOWeight)=/m);

  // Task Scheduler's default, 7, is below normal; 4 to 6 are normal.
  const priority = [...windowsTask('C:\\sf-check.exe', '"C:\\state"').matchAll(/<Priority>(\d+)<\/Priority>/g)].map((m) => Number(m[1]));
  assert.equal(priority.length, 1);
  assert.ok(priority[0] >= 4 && priority[0] <= 6, `priority ${priority[0]}`);
});

test('systemd takes the program, the folder and PATH as they are written', () => {
  const PATH = process.env.PATH;
  try {
    process.env.PATH = '/a "b"/bin:/100%/\\bin';
    const unit = systemdService(["/it's/sf-check", '/100%h/a"b\\c/${HOME}/$x'], '/100%/daemon.log');
    assert.match(unit, /^ExecStart=(.*)$/m);
    assert.equal(/^ExecStart=(.*)$/m.exec(unit)![1], String.raw`/bin/sh -c "exec \"$$0\" \"$$@\"" "/it's/sf-check" "/100%%h/a\"b\\c/$$` + '{HOME}/$$x"');
    assert.equal(/^Environment=(.*)$/m.exec(unit)![1], String.raw`SF_SERVICE=1 "PATH=/a \"b\"/bin:/100%%/\\bin"`);
    assert.match(unit, /^StandardOutput=append:\/100%%\/daemon\.log$/m);
  } finally {
    process.env.PATH = PATH;
  }
});

test('a missing native program: how to get it, or that this system has none', () => {
  assert.match(needsNative('linux-x64', false), /Run: npm --prefix ".*" run native$/);
  assert.match(needsNative('freebsd-x64', true), /Run: npm --prefix ".*" run native$/, 'a clone builds it');
  const none = needsNative('win32-arm64', false);
  assert.match(none, /no native program for this machine \(win32-arm64\).*Rust.*clone/);
  assert.doesNotMatch(none, /npm/);
  // The systems it names are those the package brings a program for.
  const targets = /const TARGETS = \[(.*)\]/.exec(readFileSync(path.resolve(here, '../../../cli/native/get.mjs'), 'utf8'))![1];
  for (const t of targets.matchAll(/'(.+?)'/g)) assert.match(needsNative(t[1], false), /run native$/, t[1]);
  assert.equal(targets.split(',').length, 5);
});

test('the service keeps a Node that lasts, and one too old or gone is said', { skip: process.platform === 'win32' }, () => {
  // Homebrew deletes the folder of a version after an update; its link stays.
  const brew = path.join(tmp, 'brew');
  mkdirSync(path.join(brew, 'opt', 'node', 'bin'), { recursive: true });
  const link = path.join(brew, 'opt', 'node', 'bin', 'node');
  const cellar = path.join(brew, 'Cellar', 'node', '22.1.0', 'bin', 'node');
  assert.equal(nodePath(cellar), cellar);
  writeFileSync(link, '#!/bin/sh\necho v20.20.2\n', { mode: 0o755 });
  assert.equal(nodePath(cellar), link);
  assert.equal(nodePath('/usr/bin/node'), '/usr/bin/node');

  const runner = path.join(process.env.SF_STATE_DIR!, 'runner');
  const starts = (node: string) => writeFileSync(runner, ['sf-check', '--sync', `--node=${node}`, '--work=x'].join('\n') + '\n');
  assert.equal(serviceNode(), undefined);
  starts(link);
  assert.match(serviceNode()!, /Node 20\.20\.2/);
  starts(path.join(tmp, 'gone'));
  assert.match(serviceNode()!, /doesn't start/);
  starts(process.execPath);
  assert.equal(serviceNode(), undefined);
  rmSync(runner);
});

test('once uninstalled, an update does not set the service up again', () => {
  const { PATH } = process.env;
  const runner = runnerFile();
  mkdirSync(path.dirname(runner), { recursive: true });
  writeFileSync(runner, 'x\n');
  writeFileSync(path.join(process.env.SF_STATE_DIR!, 'checked'), '');
  process.env.PATH = ''; // never the scheduler of the machine this runs on
  try {
    uninstallService();
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(existsSync(path.join(process.env.SF_STATE_DIR!, 'checked')), false, 'or sf login would think it still runs');
  assert.equal(existsSync(runner), false); // what sf upgrade goes by (daemonInstalled)
});

test('a machine is online while its heartbeat is recent', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(isOnline('2026-12-15T11:55:30Z', now), true);
  assert.equal(isOnline('2026-12-15T11:49:00Z', now), false);
  assert.equal(isOnline(undefined, now), false);
});

test('the check starts the work with the flags from the runner file', { skip }, () => {
  const state = mkdtempSync(path.join(tmp, 'runner-'));
  const script = path.join(state, 'work.mjs');
  writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(state, 'argv.json'))}, JSON.stringify({ argv: process.execArgv, beat: process.env.SF_BEAT ?? '', ...(process.env.SF_PEEK ? { peek: process.env.SF_PEEK, listening: process.env.SF_LISTENING ?? '' } : {}) }));`);
  // No schedule yet, so this is a first run and the work starts.
  writeFileSync(path.join(state, 'runner'), [process.execPath, ...WORK_NODE_FLAGS, script].join('\n') + '\n', { mode: 0o600 });
  execFileSync(native!, [state], { env: { ...process.env, SF_BEAT: '' } });
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, 'argv.json'), 'utf8')), { argv: WORK_NODE_FLAGS, beat: '' });
  // Only the heartbeat due: the work is told so.
  const now = Date.now();
  writeFileSync(path.join(state, 'schedule'), `since\t${now}\nsoon\t${now + 60_000}\nlate\t${now + 60_000}\nbeat\t${now - 1}\n`);
  execFileSync(native!, [state], { env: { ...process.env, SF_BEAT: '' } });
  assert.equal(JSON.parse(readFileSync(path.join(state, 'argv.json'), 'utf8')).beat, '1');
  // Time to ask whether commands wait: the work is told that.
  writeFileSync(path.join(state, 'schedule'), `since\t${now}\nsoon\t${now + 60_000}\nlate\t${now + 60_000}\nbeat\t${now + 60_000}\npeek\t${now - 1}\n`);
  execFileSync(native!, [state], { env: { ...process.env, SF_BEAT: '', SF_PEEK: '' } });
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, 'argv.json'), 'utf8')), { argv: WORK_NODE_FLAGS, beat: '', peek: '1', listening: '' });
  // Started by a run that waits for commands through Realtime: nothing to ask, nothing started.
  rmSync(path.join(state, 'argv.json'));
  execFileSync(native!, [state], { env: { ...process.env, SF_LISTENING: '1' } });
  assert.equal(existsSync(path.join(state, 'argv.json')), false);
});

test('scheduled checks upload, answer commands, and otherwise leave the network alone', { skip }, async () => {
  const s = await serve();
  const dir = path.join(process.env.SF_HOME_OVERRIDE!, '.claude', 'projects', '-tmp-d');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'dddddddd-0000-4000-8000-000000000001.jsonl');
  const line = (u: string, parentUuid: string | null = null) => JSON.stringify({ type: 'user', uuid: u, parentUuid, cwd: '/tmp/d', sessionId: 'dddddddd-0000-4000-8000-000000000001', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `hello ${u}` } }) + '\n';
  writeFileSync(file, line('a'));
  setSecret('refresh-token', 'rt0');
  deleteSecret('access-token');
  setSecret('content-key', newContentKey().toString('base64'));
  saveProject({ url: s.url, anonKey: 'anon', machineId: 'm-1', upload: { transcripts: 'all' } });
  savePolicy({ enabled: true });
  s.fake.tables.sf_machines.push({ id: 'm-1', name: 'here' });
  s.fake.tables.sf_commands.push({ id: 'c-1', target_machine: 'm-1', sender_machine: 'm-x', status: 'queued', body: 'x', sig: 'x', created_at: new Date().toISOString() });
  writeFileSync(path.join(process.env.SF_STATE_DIR!, 'runner'), runnerLines().join('\n') + '\n', { mode: 0o600 });
  // On Windows the check writes the work's output to daemon.log itself, where elsewhere the scheduler does.
  const log = path.join(process.env.SF_STATE_DIR!, 'daemon.log');
  const logged = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const check = () =>
    new Promise<string>((resolve, reject) => {
      const before = logged().length;
      const child = spawn(native!, [process.env.SF_STATE_DIR!], { env: process.env });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => {
        if (process.platform === 'win32') out += logged().slice(before);
        code === 0 ? resolve(out) : reject(new Error(out));
      });
    });
  /** Moves the schedule as if this much time had passed. */
  const later = (ms: number) => {
    const t = readFileSync(scheduleFile, 'utf8').replace(/^(soon|late)\t(\d+)/gm, (_, k, v) => `${k}\t${Number(v) - ms}`);
    writeFileSync(scheduleFile, t);
  };
  try {
    assert.match(await check(), /pushed 1 lines/);
    assert.equal(s.fake.files.size, 1);
    assert.ok(s.fake.tables.sf_machines[0].device_key && s.fake.tables.sf_machines[0].last_seen);
    assert.equal(s.fake.tables.sf_commands[0].status, 'rejected');
    assert.deepEqual(serviceStatus(), { running: true, detail: 'running, up to date' });
    assert.equal(s.tokens(), 1);

    const requests = s.fake.requests.length;
    appendFileSync(file, line('b', 'a'));
    assert.equal(await check(), '', 'within five minutes a change waits');
    assert.equal(s.fake.requests.length, requests);
    later(301_000);
    assert.match(await check(), /pushed 1 lines/);

    // The heartbeat alone: one update of last_seen, no transcripts read, the rest of the schedule kept.
    const before = readFileSync(scheduleFile, 'utf8');
    writeFileSync(scheduleFile, before.replace(/^beat\t\d+/m, `beat\t${Date.now() - 1000}`));
    const beatFrom = s.fake.requests.length;
    s.fake.tables.sf_machines[0].last_seen = '2026-01-01T00:00:00.000Z';
    assert.equal(await check(), '');
    assert.deepEqual(s.fake.requests.slice(beatFrom).map((r) => r.url.split('/').at(-1)), ['beat']);
    assert.ok(isOnline(s.fake.tables.sf_machines[0].last_seen));
    // ...which carries how busy this machine is, for sf new's suggestions.
    assert.ok(s.fake.tables.sf_machines[0].cpus > 0 && s.fake.tables.sf_machines[0].load_at);
    const after = readFileSync(scheduleFile, 'utf8');
    assert.equal(after.replace(/^beat.*\n/m, ''), before.replace(/^beat.*\n/m, ''));
    assert.ok(Number(after.match(/^beat\t(\d+)/m)![1]) > Date.now() + 240_000);

    // Signed out: one look, then nothing until the settings change.
    deleteSecret('content-key');
    saveProject({ url: s.url, anonKey: 'anon', machineId: 'm-1' });
    await check();
    assert.equal(serviceStatus().detail, 'running, not signed in');
  } finally {
    s.server.closeAllConnections();
    s.server.close();
  }
});

test('a check that finds a message hosts the session until it is done, and then exits', { skip: skip || process.platform === 'win32' }, async () => {
  const s = await serve();
  const key = newContentKey();
  // The other machine: its own state folder, and a stand-in claude on its PATH.
  const b = path.join(tmp, 'b');
  const bin = path.join(b, 'bin');
  const proj = path.join(b, 'home', '.claude', 'projects', '-tmp-h');
  mkdirSync(bin, { recursive: true });
  mkdirSync(proj, { recursive: true });
  const fakeClaude = path.join(FIX, 'fake-claude.mjs');
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeClaude}" "$@"\n`, { mode: 0o755 });
  const native = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
  cpSync(path.join(FIX, `${native}.jsonl`), path.join(proj, `${native}.jsonl`));
  const old = new Date(Date.now() - 3600_000);
  utimesSync(path.join(proj, `${native}.jsonl`), old, old);
  const state = path.join(b, 'state');
  mkdirSync(path.join(state, 'secrets'), { recursive: true });
  writeFileSync(path.join(state, 'secrets', 'refresh-token'), 'rt0');
  writeFileSync(path.join(state, 'secrets', 'content-key'), key.toString('base64'));
  writeFileSync(path.join(state, 'supabase.json'), JSON.stringify({ url: s.url, anonKey: 'anon', machineId: 'm-b' }));
  writeFileSync(path.join(state, 'remote.json'), JSON.stringify({ enabled: true }));
  s.fake.tables.sf_machines.push({ id: 'm-b', name: 'b' }, { id: 'm-a', name: 'a' });
  const env = { ...process.env, SF_STATE_DIR: state, SF_HOME_OVERRIDE: path.join(b, 'home'), PATH: `${bin}:${process.env.PATH}`, FAKE_AGENT_LOG: path.join(b, 'agent.log') };
  const workMain = runnerLines().find((l) => l.startsWith('--work='))!;
  const sfCheck = nativeCheck()!;
  writeFileSync(path.join(state, 'runner'), [sfCheck, '--sync', state, `--node=${process.execPath}`, workMain].join('\n') + '\n', { mode: 0o600 });
  const check = () => spawn(sfCheck, [state], { env });
  try {
    // First check uploads the session and publishes the machine's key.
    const first = check();
    assert.equal(await new Promise((r) => first.on('close', r)), 0);

    setSecret('refresh-token', 'other machine');
    const sb = new Supabase({ url: s.url, anonKey: 'anon' }, lightFetch);
    const keys = deriveKeys(key);
    const client = await new RemoteClient({ api: sb.api, sb, keys, cfg: { url: s.url, anonKey: 'anon', machineId: 'm-a' } }).init();
    const entry = { ...(await remoteSessions(sb.api, 'm-a'))[0], id: 'x' };
    const sent = await client.send(entry, (ref) => ({ kind: 'send', text: 'please RUN_TOOL', ...ref }));
    // A minute later: time to ask whether commands wait, and one does.
    const now = Date.now();
    writeFileSync(path.join(state, 'schedule'), `since\t${now}\nsoon\t${now + 60_000}\nlate\t${now + 3600_000}\nbeat\t${now + 60_000}\npeek\t${now - 1}\n`);
    const host = check();
    let out = '';
    host.stdout.on('data', (d) => (out += d));
    host.stderr.on('data', (d) => (out += d));
    const seen: any[] = [];
    assert.equal(await client.follow(sent, (ev) => seen.push(ev), { pollMs: 50 }), 'waiting', out);
    assert.equal(host.exitCode, null, 'stays while it hosts');
    const overlap = check(); // what the scheduler would start meanwhile
    assert.equal(await new Promise((r) => overlap.on('close', r)), 0);
    const ok = await client.send(entry, (ref) => ({ kind: 'answer', request: seen.at(-1).request, decision: 'allow', ...ref }));
    assert.equal(await client.follow(ok, (ev) => seen.push(ev), { pollMs: 50 }), 'done', out);
    assert.ok(seen.some((e) => e.k === 'text' && e.text === 'tool ran: rm -rf build'));
    host.kill('SIGTERM');
    assert.equal(await new Promise((r) => host.on('close', r)), 0);
    assert.ok(!existsSync(path.join(state, 'work.lock')));
  } finally {
    s.server.closeAllConnections();
    s.server.close();
  }
});

test('a lock left from before a restart does not block syncing', () => {
  const f = path.join(process.env.SF_STATE_DIR!, 'x.lock');
  writeFileSync(f, '');
  assert.throws(() => lock('x.lock'), /already running/);
  writeFileSync(f, String(process.ppid));
  assert.throws(() => lock('x.lock'), /already running/);
  const boot = Date.now() / 1000 - os.uptime() - 60;
  utimesSync(f, boot, boot);
  lock('x.lock')();
  // Its number can belong to another program: a holder that dates its lock is gone once it has not for that long.
  writeFileSync(f, String(process.ppid));
  utimesSync(f, Date.now() / 1000 - 30, Date.now() / 1000 - 30);
  assert.throws(() => lock('x.lock', 60_000), /already running/);
  lock('x.lock', 10_000)();
});

test('a missing login shell lookup cannot count as a successful read', { skip: process.platform === 'win32' || !native }, () => {
  const r = spawnSync(native!, ['--shell-env'], { env: { PATH: tmp, HOME: tmp }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
});

test('the service takes PATH and variables from the login shell, once', { skip: process.platform === 'win32' || !native }, async () => {
  const { loadShellEnv } = await import('../src/sync/shellenv.js');
  const sh = path.join(tmp, 'fake-shell');
  // Prints noise, as start-up files do, then runs the command it was given.
  writeFileSync(sh, `#!/bin/sh\necho hello\nexport PATH="/fake/bin:$PATH" SF_TEST_ONLY_IN_SHELL=yes SF_TEST_KEPT=shell\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
  const shell = process.env.SHELL;
  process.env.SF_TEST_KEPT = 'service';
  assert.equal(loadShellEnv(), true);
  assert.equal(process.env.SF_TEST_ONLY_IN_SHELL, undefined, 'a terminal is left alone');
  process.env.SF_SERVICE = '1';
  process.env.SHELL = '/no/such/shell';
  assert.equal(loadShellEnv(), false);
  process.env.SHELL = sh;
  assert.equal(loadShellEnv(), true, 'a failure is not remembered');
  assert.ok(process.env.PATH!.startsWith('/fake/bin:'));
  assert.equal(process.env.SF_TEST_ONLY_IN_SHELL, 'yes');
  assert.equal(process.env.SF_TEST_KEPT, 'service');
  // The programs it starts have them already, and don't ask again.
  assert.equal(process.env.SF_SHELL_ENV, '1');
  delete process.env.SF_SHELL_ENV;
  delete process.env.SF_SERVICE;
  if (shell === undefined) delete process.env.SHELL;
  else process.env.SHELL = shell;
});

test('sf sync on keeps running in the terminal where there is no scheduler, and stops with it', { skip: process.platform !== 'linux' || !nativeCheck() }, async () => {
  const state = mkdtempSync(path.join(tmp, 'loop-'));
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
  const child = spawn(process.execPath, [cli, 'sync', 'on'], { env: { ...process.env, PATH: '', XDG_CONFIG_HOME: path.join(state, 'config'), SF_STATE_DIR: state }, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise((ok) => child.on('close', ok));
  let said = '';
  child.stdout.on('data', (d) => (said += d));
  try {
    for (let i = 0; i < 100 && !existsSync(path.join(state, 'checked')); i++) await new Promise((ok) => setTimeout(ok, 100));
    assert.ok(existsSync(path.join(state, 'checked')), said);
    assert.match(said, /no scheduler sf can use, so sync keeps running here/);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
});

test('without systemd for the user, installing says so and leaves nothing behind', { skip: process.platform !== 'linux' || !nativeCheck() }, () => {
  const { PATH, XDG_CONFIG_HOME } = process.env;
  const config = (process.env.XDG_CONFIG_HOME = path.join(tmp, 'config'));
  const unit = path.join(config, 'systemd', 'user', 'session-foundry.service');
  process.env.PATH = '';
  try {
    assert.throws(() => installService(), /sf sync on/);
    assert.equal(existsSync(unit), false);
    writeFileSync(unit, 'set up earlier');
    assert.throws(() => installService(), /can't be reached from here/);
    assert.ok(existsSync(unit), 'one from before stays: this shell may only not reach it');
  } finally {
    process.env.PATH = PATH;
    if (XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME;
  }
});
