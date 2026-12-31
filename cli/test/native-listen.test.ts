import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';

/**
 * sf-check waits for commands through the provider's live updates (cli/native/src/listen.rs)
 * instead of asking once a minute, and keeps waiting while the machine is idle.
 * These tests run it against a fake live server on loopback: it must join
 * this machine's topic with the ticket the provider gives, start Node's look for
 * commands on each nudge and for replies a hook left, keep running the
 * scheduled check meanwhile, end only when the connection drops, and fall back
 * to what the check asked for once when the channel is refused.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-listen-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { setSecret, getSecret } = await import('../src/sync/credstore.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { asked } = await import('./fake-api.js');
const { realtimeRefused } = await import('../src/remote/terminal.js');

const BIN = nativeCheck();
const skip = !BIN && 'not built; npm run native';
const MACHINE = '7b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';

interface Frame {
  topic: string;
  event: string;
  payload: any;
  ref: string | null;
}

/** A WebSocket server, just enough to speak the frames of api/openapi.json with one client. */
function realtime(server: Server, onJoin: (f: Frame) => { status: 'ok' | 'error'; response?: any }) {
  const got: Frame[] = [];
  let socket: Duplex | undefined;
  const o = { mute: false };
  const send = (f: Frame) => {
    const data = Buffer.from(JSON.stringify(f));
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
    socket?.write(Buffer.concat([head, data]));
  };
  server.on('upgrade', (req, sock) => {
    assert.match(req.url!, /^\/realtime\/v1\/websocket\?apikey=anon&vsn=1\.0\.0$/);
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket = sock;
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) [len, at] = [buf.readUInt16BE(2), 4];
        if (buf.length < at + 4 + len) return;
        assert.ok(buf[1] & 0x80, 'a client masks its frames');
        const mask = buf.subarray(at, at + 4);
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]));
        const opcode = buf[0] & 0x0f;
        buf = buf.subarray(at + 4 + len);
        if (opcode !== 1) continue;
        const f: Frame = JSON.parse(data.toString());
        got.push(f);
        if (f.event === 'phx_join') send({ topic: f.topic, event: 'phx_reply', payload: onJoin(f), ref: f.ref });
        if (f.event === 'heartbeat' && !o.mute) send({ topic: 'phoenix', event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: f.ref });
      }
    });
    sock.on('error', () => undefined);
  });
  return { got, send, o, close: () => socket?.destroy() };
}

async function serve(onJoin: Parameters<typeof realtime>[1]) {
  const fake = fakeSupabase();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, body: raw || undefined } as any);
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  const rt = realtime(server, onJoin);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    fake,
    rt,
    url: `http://127.0.0.1:${(server.address() as any).port}`,
    close: () => {
      rt.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** A state folder with remote control on and a terminal session whose hooks just ran; Node is a stub that logs each start. */
function state(name: string, url: string) {
  const dir = path.join(tmp, name);
  process.env.SF_STATE_DIR = dir;
  mkdirSync(path.join(dir, 'terminals'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(dir, 'outbox'), { recursive: true });
  writeFileSync(path.join(dir, 'supabase.json'), JSON.stringify({ url, anonKey: 'anon', machineId: MACHINE }), { mode: 0o600 });
  writeFileSync(path.join(dir, 'remote.json'), JSON.stringify({ enabled: true, terminals: true }));
  writeFileSync(path.join(dir, 'terminals', 'claude-abc'), JSON.stringify({ state: 'idle' }));
  setSecret('refresh-token', 'rt');
  // Nothing due, so the check this run starts once a minute only marks that it ran.
  const later = Date.now() + 3600_000;
  writeFileSync(path.join(dir, 'schedule'), `since\t${Date.now()}\nsoon\t${later}\nlate\t${later}\nbeat\t${later}\npeek\t0\n`, { mode: 0o600 });
  const stub = path.join(dir, 'stub.mjs');
  const calls = path.join(dir, 'calls.log');
  // Node's look sends replies on: here it takes them out of the outbox.
  writeFileSync(
    stub,
    `import fs from 'node:fs'; import path from 'node:path';
     const d = process.env.SF_STATE_DIR;
     for (const f of fs.readdirSync(path.join(d, 'outbox'))) fs.rmSync(path.join(d, 'outbox', f));
     fs.appendFileSync(${JSON.stringify(calls)}, (process.env.SF_LOOK ?? '') + (process.env.SF_PEEK ?? '') + '\\n');`,
  );
  return { dir, stub, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []) };
}

function listen(s: ReturnType<typeof state>, env: Record<string, string> = {}, bin = BIN!): ChildProcess & { log: () => string; done: Promise<number | null> } {
  let out = '';
  const p = spawn(bin, ['--sync', `--node=${process.execPath}`, `--work=${s.stub}`, s.dir], {
    env: { ...process.env, SF_STATE_DIR: s.dir, SF_LOOK: '1', SF_LISTEN_CHECK_MS: '1500', SF_LISTEN_BEAT_MS: '1000', ...env },
  }) as any;
  p.stdout.on('data', (d: Buffer) => (out += d));
  p.stderr.on('data', (d: Buffer) => (out += d));
  p.log = () => out;
  p.done = new Promise((ok) => p.on('exit', ok));
  return p;
}

async function until(what: string, ok: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('waits for commands through live updates, idle or not, until the connection drops', { skip }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('ok', sv.url);
  // The once-a-minute ask (peek) is what starts it on an idle machine.
  const p = listen(s, { SF_LOOK: '', SF_PEEK: '1' });
  try {
    // Joined this machine's topic with the ticket.
    await until('the join', () => sv.rt.got.some((f) => f.event === 'phx_join'));
    const join = sv.rt.got.find((f) => f.event === 'phx_join')!;
    assert.equal(join.topic, `realtime:sf:${MACHINE}`);
    assert.equal(join.payload.config.private, true);
    assert.equal(join.payload.access_token, 'at');
    // The token is kept for the next run, so it needn't spend the refresh token.
    assert.match(getSecret('access-token') ?? '', /^\d+ at$/);
    // One look at the start, for anything queued before the join.
    await until('the first look', () => s.calls().length === 1);
    assert.deepEqual(s.calls(), ['1']);
    // A nudge: Node looks at once.
    sv.rt.send({ topic: join.topic, event: 'broadcast', payload: { type: 'broadcast', event: 'command', payload: {} }, ref: null });
    await until('a look after the nudge', () => s.calls().length === 2);
    // A nudge for another topic is not ours.
    sv.rt.send({ topic: 'realtime:sf:someone-else', event: 'broadcast', payload: {}, ref: null });
    // A reply a hook left in the outbox goes on without waiting for the next check.
    writeFileSync(path.join(s.dir, 'outbox', 'claude-abc-1.json'), '{}');
    await until('a look for the reply', () => s.calls().length === 3);
    assert.equal(existsSync(path.join(s.dir, 'outbox', 'claude-abc-1.json')), false);
    // The scheduled check still runs, from here, and the connection is kept alive.
    const before = Date.now();
    await until('the check', () => existsSync(path.join(s.dir, 'checked')) && statSync(path.join(s.dir, 'checked')).mtimeMs >= before - 1000, 5000);
    await until('a heartbeat', () => sv.rt.got.some((f) => f.topic === 'phoenix' && f.event === 'heartbeat'));
    assert.equal(s.calls().length, 3, 'nothing else started Node');
    // No terminal session, remote control off: it keeps waiting (updates and sign-ins come either way).
    rmSync(path.join(s.dir, 'terminals', 'claude-abc'));
    writeFileSync(path.join(s.dir, 'remote.json'), JSON.stringify({ enabled: false }));
    const checks = () => statSync(path.join(s.dir, 'checked')).mtimeMs;
    const seen = checks();
    await until('another check', () => checks() > seen, 5000);
    assert.equal(p.exitCode, null, 'still waiting');
    sv.rt.send({ topic: join.topic, event: 'broadcast', payload: { type: 'broadcast', event: 'command', payload: {} }, ref: null });
    await until('a look on an idle machine', () => s.calls().length === 4);
    // The connection dies quietly (a sleep, a network change): heartbeats go unanswered, and the run ends;
    // the next check starts it again.
    sv.rt.o.mute = true;
    assert.equal(await Promise.race([p.done, new Promise((r) => setTimeout(() => r('still running'), 20_000))]), 0);
    assert.match(p.log(), /stopped waiting for commands \(live updates stopped answering\)/);
    assert.equal(existsSync(path.join(s.dir, 'listen.lock')), false);
  } finally {
    p.kill();
    sv.close();
  }
});

// Otherwise an update leaves the old program listening until its connection drops, which can be days.
test('ends when its program is updated, so the next check starts the new one', { skip }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('updated', sv.url);
  const dir = path.join(tmp, 'updated-bin');
  mkdirSync(dir);
  const bin = path.join(dir, path.basename(BIN!));
  copyFileSync(BIN!, bin);
  const p = listen(s, { SF_LOOK: '', SF_PEEK: '1' }, bin);
  try {
    await until('the join', () => sv.rt.got.some((f) => f.event === 'phx_join'));
    await until('the first check', () => existsSync(path.join(s.dir, 'checked')), 5000);
    assert.equal(p.exitCode, null, 'still waiting');
    // What npm run native does: a new file renamed over the running one.
    copyFileSync(BIN!, `${bin}.new`);
    utimesSync(`${bin}.new`, new Date(), new Date(Date.now() + 60_000));
    if (process.platform === 'win32') renameSync(bin, `${bin}.old`); // which doesn't replace a running one, but renames it
    renameSync(`${bin}.new`, bin);
    assert.equal(await Promise.race([p.done, new Promise((r) => setTimeout(() => r('still running'), 8000))]), 0);
    assert.match(p.log(), /stopped waiting for commands \(sf-check was updated/);
    assert.equal(existsSync(path.join(s.dir, 'listen.lock')), false);
  } finally {
    p.kill();
    sv.close();
  }
});

test("looks less often at a reply Node couldn't pass on, and not at a background session's first message", { skip }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('stuck', sv.url);
  // This Node leaves the outbox as it is, as one that can't read the shell's variables does.
  writeFileSync(s.stub, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(s.dir, 'calls.log'))}, '1\\n');`);
  mkdirSync(path.join(s.dir, 'inbox'), { recursive: true });
  writeFileSync(path.join(s.dir, 'inbox', 'start-abc123'), '{}');
  const p = listen(s, { SF_LOOK: '', SF_PEEK: '1', SF_LISTEN_CHECK_MS: '600000' });
  try {
    await until('the first look', () => s.calls().length === 1);
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(s.calls().length, 1, 'a first message is not a reason to look');
    writeFileSync(path.join(s.dir, 'outbox', 'claude-abc-1.json'), '{}');
    await until('a look for the reply', () => s.calls().length === 2, 5000);
    // Every 3 s it would be 4 more in 12 s; backing off (3, 6, 12 s) it is 2 at most.
    await new Promise((r) => setTimeout(r, 12_000));
    assert.ok(s.calls().length <= 4, `looked ${s.calls().length} times`);
  } finally {
    p.kill();
    sv.close();
  }
});

test('falls back to one look when the channel is refused, and leaves live updates alone for a while', { skip }, async () => {
  const sv = await serve(() => ({ status: 'error', response: { reason: 'Unauthorized: You do not have permissions to read from this Channel topic' } }));
  const s = state('refused', sv.url);
  try {
    const p = listen(s);
    assert.equal(await p.done, 0);
    assert.deepEqual(s.calls(), ['1'], 'looked once, as before');
    assert.match(p.log(), /live updates refused this machine: Unauthorized/);
    assert.ok(existsSync(path.join(s.dir, 'realtime-off')));
    assert.match(realtimeRefused() ?? '', /Unauthorized/, 'sf remote shows why');
    assert.equal(realtimeRefused(Date.now() + 31 * 60_000), undefined);
    // The next look within the half hour goes straight to Node.
    const joins = sv.rt.got.filter((f) => f.event === 'phx_join').length;
    const q = listen(s);
    assert.equal(await q.done, 0);
    assert.equal(sv.rt.got.filter((f) => f.event === 'phx_join').length, joins);
    assert.deepEqual(s.calls(), ['1', '1']);
  } finally {
    sv.close();
  }
});

test('live updates are tried again within minutes when only the network was down', { skip }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('down', sv.url);
  sv.close();
  const p = listen(s);
  await p.done;
  assert.ok(realtimeRefused());
  assert.equal(realtimeRefused(Date.now() + 3 * 60_000), undefined);
});

test('a look that found another run at work is made again once that one ends', { skip }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('behind', sv.url);
  const p = listen(s, { SF_LOOK: '', SF_PEEK: '1', SF_LISTEN_CHECK_MS: '600000' });
  try {
    await until('the first look', () => s.calls().length === 1);
    // It sees that a look ended within a second. A lock made before that would be the first look's, too.
    await new Promise((r) => setTimeout(r, 2000));
    const lock = path.join(s.dir, 'work.lock');
    writeFileSync(lock, String(process.pid));
    writeFileSync(path.join(s.dir, 'outbox', 'claude-abc-1.json'), '{}');
    await until('a look at the reply', () => s.calls().length === 2);
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(s.calls().length, 2, 'not again and again while the other works');
    rmSync(lock);
    await until('the look', () => s.calls().length === 3, 5000);
  } finally {
    p.kill();
    sv.close();
  }
});

test('without live updates, asks once a minute whether a command waits, and starts Node only if one does', { skip }, async () => {
  const sv = await serve(() => ({ status: 'error', response: { reason: 'Realtime is off' } }));
  const s = state('peek', sv.url);
  try {
    const run = () => {
      const p = listen(s, { SF_LOOK: '', SF_PEEK: '1' });
      return p.done;
    };
    assert.equal(await run(), 0);
    assert.deepEqual(s.calls(), [], 'nothing queued: Node never started');
    const peek = Number(/^peek\t(\d+)$/m.exec(readFileSync(path.join(s.dir, 'schedule'), 'utf8'))![1]);
    assert.ok(peek > Date.now() + 50_000, 'the next ask is a minute away');
    const asks = asked(sv.fake.requests).filter((op) => op === 'beat').length;
    assert.equal(asked(sv.fake.requests).filter((op) => op === 'login_renew').length, 1);
    sv.fake.tables.sf_commands.push({ id: 'c1', target_machine: MACHINE, status: 'queued' });
    assert.equal(await run(), 0);
    assert.deepEqual(s.calls(), ['1'], 'a command waits: Node looks (SF_LOOK only)');
    assert.equal(asked(sv.fake.requests).filter((op) => op === 'beat').length, asks + 1);
    // The second run used the saved access token: still only one sign-in refresh.
    assert.equal(asked(sv.fake.requests).filter((op) => op === 'login_renew').length, 1);
    // Remote control off: it still asks, since updates and sign-ins from your machines come either way.
    writeFileSync(path.join(s.dir, 'remote.json'), JSON.stringify({ enabled: false }));
    assert.equal(await run(), 0);
    assert.equal(asked(sv.fake.requests).filter((op) => op === 'beat').length, asks + 2);
  } finally {
    sv.close();
  }
});

test('a stop ends the Node it started too, and only then this run', { skip: skip || (process.platform === 'win32' && 'Task Scheduler ends the whole tree') }, async () => {
  const sv = await serve(() => ({ status: 'ok' }));
  const s = state('stopped', sv.url);
  const marks = path.join(s.dir, 'marks.log');
  // As Node's work while it hosts a session: it stays, and ends on a stop.
  writeFileSync(s.stub, `import fs from 'node:fs'; const say = (t) => fs.appendFileSync(${JSON.stringify(marks)}, t + '\\n');
    process.on('SIGTERM', () => { say('stopped'); process.exit(0); }); setInterval(() => {}, 1000); say(process.pid);`);
  const said = () => (existsSync(marks) ? readFileSync(marks, 'utf8').split('\n').filter(Boolean) : []);
  const p = listen(s);
  try {
    await until('Node', () => said().length === 1);
    p.kill('SIGTERM');
    await p.done;
    assert.equal(p.signalCode, 'SIGTERM');
    await until('its end', () => said().length === 2);
    assert.equal(said()[1], 'stopped');
  } finally {
    p.kill('SIGKILL');
    if (said().length === 1) process.kill(Number(said()[0]), 'SIGKILL');
    sv.close();
  }
});
