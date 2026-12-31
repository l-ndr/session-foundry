import assert from 'node:assert/strict';
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

// sf attach's real screen (screen.ts): the frames between the two ends, the
// session's machine running the agent's own attach in a terminal (sf-check
// --pty), and Codex drawn by the viewer's own Codex through a socket.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-screen-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
process.env.FAKE_BG_STATE = path.join(tmp, 'bg.json');
process.env.FAKE_AGENT_LOG = path.join(tmp, 'agent.log');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { cloudId, oldNode } = await import('../src/util.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { keyTag, nameTag } = await import('../src/remote/device.js');
const { RemoteService } = await import('../src/remote/service.js');
const { RemoteClient } = await import('../src/remote/client.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { Nudges } = await import('../src/remote/realtime.js');
const { Pipe, attachScreen, newScreen, serve, viewer } = await import('../src/remote/screen.js');
const T = await import('../src/remote/terminal.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const FAKE = path.join(FIX, 'fake-claude-bg.mjs');
const NATIVE = nativeCheck();
const skip = (!NATIVE || process.platform === 'win32') && 'needs sf-check (npm run native) and a unix terminal';

/** Realtime, in memory: joins always succeed; a broadcast reaches everyone else on its topic. */
function hub() {
  const topics = new Map<string, Set<any>>();
  const sent: any[] = [];
  const o = { drop: 0 };
  class WS {
    readyState = 1;
    private on: Record<string, ((ev: any) => void)[]> = {};
    private topic = '';
    constructor() {
      setImmediate(() => this.emit('open', {}));
    }
    addEventListener(t: string, fn: (ev: any) => void) {
      (this.on[t] ??= []).push(fn);
    }
    private emit(t: string, ev: any) {
      for (const fn of this.on[t] ?? []) fn(ev);
    }
    private deliver(m: unknown) {
      setImmediate(() => this.emit('message', { data: JSON.stringify(m) }));
    }
    send(data: string) {
      const m = JSON.parse(data);
      if (m.event === 'phx_join') {
        this.topic = m.topic;
        if (!topics.has(m.topic)) topics.set(m.topic, new Set());
        topics.get(m.topic)!.add(this);
        this.deliver({ topic: m.topic, event: 'phx_reply', ref: m.ref, payload: { status: 'ok' } });
      } else if (m.event === 'broadcast') {
        sent.push(m.payload);
        if (o.drop > 0 && o.drop-- === 1) return;
        for (const peer of topics.get(this.topic) ?? []) if (peer !== this) peer.deliver({ topic: this.topic, event: 'broadcast', payload: m.payload });
      }
    }
    close() {
      topics.get(this.topic)?.delete(this);
    }
  }
  return { WS, sent, o };
}

const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
};
/** A provider's live updates: the topic is the thing asked for. */
const api = { once: async (_: string, what: any) => ({ url: 'wss://live.example.test/', ticket: 'ticket', expires: new Date(Date.now() + 3600_000).toISOString(), topics: { it: JSON.stringify(what) } }) } as any;
const cfg = { url: 'https://abc.supabase.co', anonKey: 'anon' };

async function pair(h: ReturnType<typeof hub>) {
  const { key } = newScreen();
  const open = () => Nudges.open(api, { screen: 'c' }, { WebSocket: h.WS as any });
  return { v: new Pipe((await open())!, key, 'v'), m: new Pipe((await open())!, key, 'm') };
}

test('frames: encrypted, in order, never taken back as the sender\'s own, and a lost one ends it', async () => {
  const h = hub();
  const { v, m } = await pair(h);
  const got: string[] = [];
  m.onFrame = (k, d) => got.push(`${k}:${d}`);
  v.send('i', Buffer.from('secret keys'));
  await m.ready;
  await until('the keys', () => got.length === 1);
  assert.deepEqual(got, ['i:secret keys']);
  assert.ok(!JSON.stringify(h.sent).includes('secret'), 'nothing readable on the channel');
  // Output in a burst goes as one message.
  const shown: string[] = [];
  const before = h.sent.length;
  for (const part of ['a', 'b', 'c']) m.send('o', Buffer.from(part));
  // Drawn before the viewer's terminal was ready for it: shown then, not lost.
  await new Promise((r) => setTimeout(r, 100));
  v.onFrame = (k, d) => shown.push(`${k}:${d}`);
  await until('the output', () => shown.length === 1);
  assert.deepEqual(shown, ['o:abc']);
  assert.equal(h.sent.length, before + 1);
  // One message lost: the screen would be garbled, so it ends instead.
  let ended = '';
  m.onEnd = (why) => (ended = why);
  h.o.drop = 1;
  v.send('i', Buffer.from('lost'));
  v.send('i', Buffer.from('next'));
  await until('the end', () => ended !== '');
  assert.match(ended, /lost on the way/);
  v.close();
});

test('output goes every second while the viewer only watches, and at once while it types', async (t) => {
  const h = hub();
  const { v, m } = await pair(h);
  let shown = '';
  v.onFrame = (_k, d) => (shown += d);
  m.send('p');
  await v.ready;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const settle = () => new Promise((ok) => setImmediate(() => setImmediate(ok)));
  /** Draws every 10 ms for so long; how many messages that took. */
  const draw = async (ms: number) => {
    const before = h.sent.length;
    for (let at = 0; at < ms; at += 10) {
      m.send('o', Buffer.from('.'));
      t.mock.timers.tick(10);
    }
    await settle();
    return h.sent.length - before;
  };
  t.mock.timers.tick(2000);
  await draw(1000);
  const watching = await draw(10_000);
  assert.ok(watching >= 9 && watching <= 11, `watching: ${watching} in 10 s`);
  // A key in the middle of a slow step: what waited comes with what the key draws, and doesn't wait for the step's end.
  await draw(300);
  shown = '';
  v.send('i', Buffer.from('k'));
  await settle();
  m.send('o', Buffer.from('K'));
  t.mock.timers.tick(40);
  await settle();
  assert.match(shown, /^\.+K$/);
  // The next one, with nothing waiting, goes sooner still.
  t.mock.timers.tick(200);
  v.send('i', Buffer.from('k'));
  await settle();
  m.send('o', Buffer.from('L'));
  t.mock.timers.tick(5);
  await settle();
  assert.match(shown, /L$/);
  const typing = await draw(1000);
  assert.ok(typing >= 20 && typing <= 26, `typing: ${typing} in 1 s`);
  v.close();
});

test('a frame shorter than its head is left out, and nothing a message does gets out of the socket', async () => {
  const h = hub();
  const { key } = newScreen();
  const open = () => Nudges.open(api, { screen: 'short' }, { WebSocket: h.WS as any });
  const m = new Pipe((await open())!, key, 'm');
  const peer = (await open())!;
  // Sealed as the viewer's are, by whoever holds this screen's key (a browser that was let in).
  const sealed = (kind: string, seq: number | undefined, data = '') => {
    const head = Buffer.alloc(seq === undefined ? 2 : 5);
    head.write(kind, 0, 'latin1');
    if (seq !== undefined) head.writeUInt32BE(seq, 1);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from('v'));
    const body = Buffer.concat([c.update(Buffer.concat([head, Buffer.from(data)])), c.final()]);
    return { d: Buffer.concat([iv, body, c.getAuthTag()]).toString('base64') };
  };
  const got: string[] = [];
  m.onFrame = (k, d) => got.push(`${k}:${d}`);
  // Two bytes, where a frame has five before its data. Thrown from the socket's handler, this ended sf's work there.
  peer.broadcast('f', sealed('i', undefined));
  peer.broadcast('f', sealed('i', 0, 'keys'));
  await until('the frame after the short one', () => got.length === 1);
  assert.deepEqual(got, ['i:keys'], 'the short one counted for nothing');
  // Whatever goes wrong with one message where it is used, the next is still taken.
  m.onFrame = () => {
    throw new Error('this frame broke something');
  };
  peer.broadcast('f', sealed('i', 1, 'bad'));
  await new Promise((r) => setTimeout(r, 50));
  m.onFrame = (k, d) => got.push(`${k}:${d}`);
  peer.broadcast('f', sealed('i', 2, 'more'));
  await until('the frame after the one that threw', () => got.length === 2);
  assert.equal(got[1], 'i:more');
  // The same for a nudge and for the end of the connection, which go to the caller's listener.
  const nudges = (await Nudges.open(api, { replies: true }, { WebSocket: h.WS as any }))!;
  const other = (await Nudges.open(api, { replies: true }, { WebSocket: h.WS as any }))!;
  nudges.listener = () => {
    throw new Error('this listener broke');
  };
  other.broadcast('moved', { session: 'ses-1' });
  assert.deepEqual([...((await nudges.next(5000)) ?? [])], ['ses-1']);
  m.close();
  for (const n of [peer, nudges, other]) n.close();
});

test('the viewer keeps quiet until the machine is there, and the machine ends when no viewer is', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  // A second at a time: one long step would run every timer with the clock already at its end.
  const pass = (seconds: number) => {
    for (let at = 0; at < seconds; at++) t.mock.timers.tick(1000);
  };
  // As Realtime's broadcast: a message reaches whoever has joined by then, and nothing is kept for later.
  const link = () => {
    const ends: Record<string, any> = {};
    const o = { lost: [] as string[], cut: '' };
    const join = (side: 'v' | 'm') =>
      (ends[side] = {
        live: true,
        onBroadcast: undefined,
        listener: undefined,
        close: () => undefined,
        broadcast: (event: string, payload: unknown) => {
          const to = ends[side === 'v' ? 'm' : 'v'];
          if (o.cut === side) return;
          if (to) to.onBroadcast(event, payload);
          else o.lost.push(side);
        },
      });
    return { join, o };
  };
  const { key } = newScreen();
  const a = link();
  const v = new Pipe(a.join('v'), key, 'v');
  let vEnd = '';
  let mEnd = '';
  v.onEnd = (why) => (vEnd = why);
  // A cold resume on a busy machine: a minute until it has joined. A ping sent meanwhile would be frame 0, to nobody.
  pass(60);
  assert.deepEqual(a.o.lost, [], 'the viewer sent nothing to nobody');
  assert.equal(vEnd, '', 'and a machine that has not joined yet has not gone quiet');
  const m = new Pipe(a.join('m'), key, 'm');
  m.onEnd = (why) => (mEnd = why);
  const got: string[] = [];
  m.onFrame = (k, d) => got.push(`${k}:${d}`);
  m.send('p');
  v.send('z', Buffer.from('size'));
  assert.deepEqual(got, ['z:size'], "the viewer's first frame is the one the machine expects");
  // From the machine's first frame on both ping, and neither takes the other for gone.
  pass(120);
  assert.equal(vEnd + mEnd, '');
  // The viewer stops being heard (its laptop closed): the machine ends the screen by itself.
  a.o.cut = 'v';
  pass(60);
  assert.match(mEnd, /went quiet/);
  // And a machine whose viewer left before it joined does not keep a screen open for nobody.
  const b = link();
  let alone = '';
  const m2 = new Pipe(b.join('m'), key, 'm');
  m2.onEnd = (why) => (alone = why);
  m2.send('p');
  pass(60);
  assert.match(alone, /went quiet/);
  v.close();
});

test('a channel for a screen is tried twice, and says why there is none', async () => {
  const h = hub();
  let tries = 0;
  const down = (times: number) =>
    class extends h.WS {
      constructor() {
        super();
        if (tries++ < times) this.send = () => (this as any).emit('error', { message: 'connect ETIMEDOUT' });
      }
    } as any;
  const once = await Nudges.insist(api, { screen: 'c' }, down(1));
  assert.ok(once.live && tries === 2, 'one failure is made good');
  once.close();
  tries = 0;
  await assert.rejects(Nudges.insist(api, { screen: 'c' }, down(9)), /could not reach live updates \(connect ETIMEDOUT\)/);
  assert.equal(tries, 2);
  await assert.rejects(Nudges.insist(api, { screen: 'c' }, null), /no WebSocket|Node 22/);
});

test('an sf on an older Node says so', () => {
  assert.equal(oldNode('22.0.0'), undefined);
  assert.match(oldNode('20.20.2')!, /Node 20\.20\.2 and needs 22 or newer.*sf sync on/);
});

test('the machine runs the agent in a terminal, and the viewer uses it until it leaves', { skip }, async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  let down = false;
  const sb = () => new Supabase(cfg, (async (url: any, init: any) => {
    if (down) throw new TypeError('fetch failed');
    return fake.impl(url, init);
  }) as typeof fetch);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dkB = { privateKey, publicKey: Buffer.from((publicKey.export({ format: 'jwk' }) as any).x, 'base64url').toString('base64') };
  const keys = deriveKeys(newContentKey());
  const A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const B = 'bbbbbbbb-0000-4000-8000-000000000002';
  fake.tables.sf_machines.push(
    { id: B, name: 'mini', name_tag: nameTag(keys, B, 'mini'), platform: 'test', last_seen: new Date().toISOString(), device_key: dkB.publicKey, device_key_tag: keyTag(keys, B, dkB.publicKey), revoked_at: null },
    { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() },
  );
  const client = await new RemoteClient({ api: sb().api, sb: sb(), keys, cfg: { ...cfg, machineId: A } }).init();
  const h = hub();
  const bgId = '7a1b2c3d-0000-4000-8000-00000000abcd';
  const known = [
    { agent: 'claude', account: 'default', nativeId: bgId, cwd: tmp, path: 'x', updatedAt: '' },
    { agent: 'claude', account: 'default', nativeId: '9f9f9f9f-0000-4000-8000-000000000000', cwd: tmp, path: 'y', updatedAt: '' },
  ] as any[];
  writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([{ id: bgId.slice(0, 8), sessionId: bgId, state: 'working' }]));
  savePolicy({ enabled: true });
  mkdirSync(path.join(process.env.SF_HOME_OVERRIDE!, '.claude'), { recursive: true });
  const logs: string[] = [];
  let beforeStart = () => {};
  const svc = new RemoteService(sb(), keys, dkB, B, {
    beforeStart: () => beforeStart(),
    log: (s) => logs.push(s),
    binaries: { claude: FAKE },
    claudeBg: true,
    sessions: () => known,
    native: NATIVE!,
    screenCheckMs: 100,
    channel: (name) => Nudges.insist(sb().api, { screen: name }, h.WS as any),
  });
  const pump = setInterval(() => void svc.tick().catch(() => undefined), 20);
  const entry = (k: any) => ({ ...k, id: k.nativeId.slice(0, 4), remoteId: cloudId(B, 'claude', 'default', k.nativeId), machineId: B, machine: 'mini' });
  try {
    const input = new PassThrough() as any;
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 30 }) as any;
    let screen = '';
    output.on('data', (d: Buffer) => (screen += d));
    const said: string[] = [];
    const conn = { api: sb().api };
    const r = attachScreen(client, conn, entry(known[0]), { input, output, say: (s) => said.push(s), WebSocket: h.WS as any });
    await until('the agent in its terminal', () => screen.includes(`ATTACHED ${bgId.slice(0, 8)} 100x30`));
    assert.ok(svc.busy, 'the service stays while a screen is open');
    input.write('hello\r');
    await until('the keys there', () => screen.includes('KEY:hello'));
    output.columns = 90;
    output.rows = 20;
    output.emit('resize');
    await until('the new size there', () => screen.includes('SIZE 90x20'));
    input.write(Buffer.from([0x1d]));
    assert.deepEqual(await r, { ended: 'detached' });
    await until('the machine closing it', () => logs.some((l) => /real screen of claude .* closed: detached/.test(l)));
    assert.equal(svc.busy, false);
    // A message lost on the way breaks the screen, and it opens again by itself, once in a minute.
    said.length = 0;
    const broken = attachScreen(client, conn, entry(known[0]), { input, output, say: (s) => said.push(s), WebSocket: h.WS as any });
    const lose = () => {
      h.o.drop = 1;
      input.write('a');
      setImmediate(() => input.write('b'));
    };
    await until('the screen to break', () => said.some((s) => s.startsWith('Ctrl-]')));
    screen = '';
    lose();
    await until('it opening again', () => screen.includes('ATTACHED'));
    assert.match(said.at(-1)!, /broke off \(part of the screen was lost/);
    input.write('back\r');
    await until('the keys there again', () => screen.includes('KEY:back'));
    lose();
    assert.match(JSON.stringify(await broken), /"ended":"part of the screen was lost/);
    await until('the machine closing it', () => !svc.busy);
    // sf remote off there closes a screen that is open.
    const again = attachScreen(client, conn, entry(known[0]), { input, output, say: () => undefined, WebSocket: h.WS as any });
    await until('the screen again', () => svc.busy);
    savePolicy({ enabled: false });
    assert.match(JSON.stringify(await again), /remote control was turned off/);
    await until('the machine closing it', () => !svc.busy);
    savePolicy({ enabled: true });
    // So does revoking the machine that watches; a dropped connection doesn't.
    const third = attachScreen(client, conn, entry(known[0]), { input, output, say: () => undefined, WebSocket: h.WS as any });
    await until('the screen a third time', () => svc.busy);
    down = true;
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(svc.busy);
    down = false;
    const laptop = fake.tables.sf_machines.find((m) => m.id === A);
    laptop.revoked_at = new Date().toISOString();
    assert.match(JSON.stringify(await third), /that machine was revoked/);
    await until('the machine closing it', () => !svc.busy);
    laptop.revoked_at = null;
    // Not in the background: what has it open decides. sf attach shows its own view where it can't move.
    const { nativeId } = known[1];
    const key = T.terminalKey('claude', nativeId);
    const attach = (move = false) => attachScreen(client, conn, entry(known[1]), { input, output, move, say: () => undefined, WebSocket: h.WS as any }) as Promise<any>;
    T.writePresence(key, { state: 'idle' });
    assert.match((await attach()).none, /running there, but Claude Code does not list it/);
    // Open in a terminal, played by a process that does nothing.
    const { spawn } = await import('node:child_process');
    const term = spawn('sleep', ['60'], { stdio: 'ignore' });
    const closed = new Promise((ok) => term.on('exit', (_c, signal) => ok(signal)));
    const sessions = path.join(process.env.SF_HOME_OVERRIDE!, '.claude', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const openAs = (status: string, entrypoint: string) => {
      writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([{ kind: 'interactive', sessionId: nativeId, pid: term.pid, status }]));
      writeFileSync(path.join(sessions, `${term.pid}.json`), JSON.stringify({ pid: term.pid, sessionId: nativeId, entrypoint }));
    };
    openAs('idle', 'cli');
    assert.match((await attach(true)).none, /keeps those to itself/, 'terminals have their own consent');
    savePolicy({ enabled: true, terminals: true });
    // A stale list can name a process that now belongs to another session.
    writeFileSync(path.join(sessions, `${term.pid}.json`), JSON.stringify({ pid: term.pid, sessionId: bgId, entrypoint: 'cli' }));
    assert.match((await attach(true)).none, /open in an editor/);
    assert.equal(term.exitCode ?? term.signalCode, null);
    openAs('idle', 'claude-vscode');
    assert.match((await attach(true)).none, /open in an editor/);
    openAs('busy', 'cli');
    assert.match((await attach(true)).none, /at work in a terminal there/);
    openAs('idle', 'cli');
    assert.match((await attach()).ask, /open in a terminal there/);
    assert.equal(term.exitCode ?? term.signalCode, null, 'nothing closes before the person agreed');
    beforeStart = () => openAs('busy', 'cli');
    assert.match((await attach(true)).none, /terminal session changed/);
    assert.equal(term.exitCode ?? term.signalCode, null, 'a new turn started before the move');
    beforeStart = () => {};
    openAs('idle', 'cli');
    // Agreed: it closes there and opens in the background, idle, with nothing said to it.
    screen = '';
    const moved = attach(true);
    assert.equal(await closed, 'SIGTERM');
    await until('its screen', () => screen.includes(`ATTACHED ${nativeId.slice(0, 8)}`));
    input.write(Buffer.from([0x1d]));
    assert.deepEqual(await moved, { ended: 'detached' });
    assert.equal(T.readOwner(key)?.session, cloudId(B, 'claude', 'default', nativeId), "it is sf's now, so messages reach it");
    const started = readFileSync(process.env.FAKE_AGENT_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l).args).filter((a) => a[0] === '--bg');
    assert.deepEqual(started.map((a) => [a[1], a[2], a[3], a.length]), [['--resume', nativeId, '--settings', 5]]);
  } finally {
    clearInterval(pump);
    svc.closeAll();
    // The background session the fake left running.
    for (const s of JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8'))) if (s.id && s.pid) process.kill(s.pid);
  }
});

test('sf-check --pty: the last of what a program draws comes out before it ends', { skip }, async () => {
  const { spawn } = await import('node:child_process');
  for (let i = 0; i < 20; i++) {
    const p = spawn(NATIVE!, ['--pty', '80', '24', 'sh', '-c', 'seq 1 300; echo the end; exit 3'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    const code = await new Promise((ok) => p.on('close', ok));
    assert.equal(code, 3);
    assert.match(out, /300\s+the end\s*$/);
  }
});

test('sf-check --pty: the program gets its terminal and nothing else of sf-check', { skip: skip || (process.platform !== 'linux' && 'lists /proc') }, async () => {
  const { spawn } = await import('node:child_process');
  const open = async (...command: string[]) => {
    const p = spawn(command[0], [...command.slice(1), 'sh', '-c', 'ls /proc/$$/fd; echo end'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    await new Promise((ok) => p.on('close', ok));
    return out.trim().split(/\s+/);
  };
  // Whatever runs these tests may leave files open for every program it starts (GitHub's runner does).
  const anyway = await open('env');
  assert.ok(['0', '1', '2', 'end'].every((x) => anyway.includes(x)));
  assert.deepEqual(await open(NATIVE!, '--pty', '80', '24'), anyway);
});

test('sf-check --pty: leaving ends what the program started too, even if it ignores being asked', { skip }, async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  // As npm's codex: a script that waits for the real program, here one that ignores the hang-up.
  const p = spawn(NATIVE!, ['--pty', '80', '24', 'sh', '-c', "sh -c 'trap \"\" HUP; echo pid $$ up; while :; do sleep 1; done' & wait"], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  while (!/pid \d+ up/.test(out)) await new Promise((ok) => setTimeout(ok, 50));
  p.stdin.end();
  await new Promise((ok) => p.on('exit', ok));
  const pid = /pid (\d+)/.exec(out)![1];
  // Gone, or dead and not yet collected (Z) by whatever runs as this system's first process.
  const left = () => spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout.replace(/^\s*Z.*/, '').trim();
  for (let i = 0; i < 40 && left(); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(left(), '');
});

test('a screen nobody uses closes, however much it draws; a key keeps it open', { skip }, async () => {
  const { v, m } = await pair(hub());
  let ended = '';
  v.onEnd = (why) => (ended = why);
  const served = serve(m, { mode: 'pty', native: NATIVE!, program: 'sh', args: ['-c', 'while :; do echo busy; sleep 0.05; done'], env: process.env, cwd: tmp, cols: 80, rows: 24, idleMs: 1500 });
  await v.ready;
  for (let i = 0; i < 12; i++) {
    v.send('i', Buffer.from('k'));
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(ended, '', 'in use for longer than that');
  assert.match(await served, /nobody used it/);
  await until('the viewer hearing why', () => /nobody used it/.test(ended));
});

test("Codex: the viewer's own Codex talks to the machine's server through a socket", { skip }, async () => {
  const h = hub();
  const { v, m } = await pair(h);
  // The machine's side: Codex's proxy, here a program that answers each line in capitals.
  const proxy = path.join(tmp, 'proxy.mjs');
  writeFileSync(proxy, "process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()));");
  const served = serve(m, { mode: 'codex', native: NATIVE!, program: process.execPath, args: [proxy], env: process.env, cwd: tmp, cols: 80, rows: 24, idleMs: 1 });
  await v.ready;
  // The viewer's Codex: connects where --remote says, sends a line, writes the answer down, and quits.
  const codex = path.join(tmp, 'codex.mjs');
  const out = path.join(tmp, 'codex.out');
  writeFileSync(
    codex,
    `#!/usr/bin/env node
     import net from 'node:net'; import fs from 'node:fs';
     const [, , cmd, id, flag, addr] = process.argv;
     const s = net.connect(addr.replace('unix://', ''), () => s.write('thread/resume ' + id + ' via ' + cmd + ' ' + flag));
     s.on('data', (d) => { fs.writeFileSync(${JSON.stringify(out)}, String(d)); s.end(); process.exit(0); });`,
    { mode: 0o755 },
  );
  const here = viewer({ mode: 'codex', input: process.stdin, output: process.stdout, codex: { program: codex, nativeId: 'th-1' } });
  assert.equal(await here.show(v), 'detached');
  assert.ok(here.gone());
  await here.done();
  assert.equal(readFileSync(out, 'utf8'), 'THREAD/RESUME TH-1 VIA RESUME --REMOTE');
  assert.equal(await served, 'detached');
});

test('Codex stays on the terminal when the screen breaks, and dials again into the new one', { skip }, async () => {
  const h = hub();
  const echo = path.join(tmp, 'echo.mjs');
  writeFileSync(echo, "process.stdin.on('data', (d) => process.stdout.write('re:' + d));");
  const open = async () => {
    const { v, m } = await pair(h);
    const served = serve(m, { mode: 'codex', native: NATIVE!, program: process.execPath, args: [echo], env: process.env, cwd: tmp, cols: 80, rows: 24 });
    await v.ready;
    return { v, m, served };
  };
  // As Codex does: one process, which dials again when its connection closes.
  const codex = path.join(tmp, 'codex-again.mjs');
  const out = path.join(tmp, 'codex-again.out');
  writeFileSync(
    codex,
    `#!/usr/bin/env node
     import net from 'node:net'; import fs from 'node:fs';
     let n = 0;
     const dial = () => { const s = net.connect(process.argv[5].replace('unix://', ''), () => s.write(process.pid + ' link ' + ++n + ';'));
       s.on('data', (d) => fs.appendFileSync(${JSON.stringify(out)}, String(d))); s.on('error', () => {}); s.on('close', () => setTimeout(dial, 50)); };
     dial();`,
    { mode: 0o755 },
  );
  writeFileSync(out, '');
  const said = () => readFileSync(out, 'utf8');
  const here = viewer({ mode: 'codex', input: process.stdin, output: process.stdout, codex: { program: codex, nativeId: 'th-2' } });
  const one = await open();
  const first = here.show(one.v);
  await until('the first link', () => /link 1;/.test(said()));
  h.o.drop = 1;
  one.m.send('p');
  one.m.send('p');
  assert.match(await first, /lost on the way/);
  assert.ok(one.v.broke && !here.gone());
  const two = await open();
  const second = here.show(two.v);
  await until('the second link', () => /link 2;/.test(said()));
  assert.equal(new Set(said().match(/\d+(?= link)/g)).size, 1, 'the same Codex');
  two.v.close();
  assert.equal(await second, 'detached');
  await here.done();
  await Promise.all([one.served, two.served]);
});
