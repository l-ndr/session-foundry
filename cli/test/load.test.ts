import assert from 'node:assert/strict';
import { test } from 'node:test';
import { busyReasons, fetchLoads, machineLoad, measureLoad, suggestInstead } from '../src/load.js';
import { nameTag } from '../src/remote/device.js';
import { deriveKeys, newContentKey } from '../src/sync/crypto.js';

const now = Date.parse('2026-06-01T12:00:00Z');
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const keys = deriveKeys(newContentKey());
const row = (id: string, cpus: number | null, load1: number | null, mem: number | null, seenMin = 1, loadMin = seenMin) => ({
  id,
  name: id,
  name_tag: nameTag(keys, id, id),
  platform: 'test',
  last_seen: ago(seenMin),
  revoked_at: null,
  cpus,
  load1,
  mem_free_pct: mem,
  load_at: ago(loadMin),
});

test('this machine measures itself: CPUs always, load and memory where the system tells', () => {
  const l = measureLoad();
  assert.ok(l.cpus! > 0);
  assert.ok(Date.now() - Date.parse(l.load_at) < 5000);
  if (process.platform === 'linux' || process.platform === 'darwin') {
    assert.equal(typeof l.load1, 'number');
    assert.ok(l.mem_free_pct! >= 0 && l.mem_free_pct! <= 100);
  }
});

test('busy means every core has work waiting, or memory nearly gone; unknown is never busy', () => {
  assert.deepEqual(busyReasons({ cpus: 8, load1: 7.5, memFreePct: 50 }), ['cpu']);
  assert.deepEqual(busyReasons({ cpus: 8, load1: 2, memFreePct: 8 }), ['memory']);
  assert.deepEqual(busyReasons({ cpus: 4, load1: 6, memFreePct: 5 }), ['cpu', 'memory']);
  assert.deepEqual(busyReasons({ cpus: 8, load1: 2, memFreePct: 60 }), []);
  assert.deepEqual(busyReasons({ cpus: null, load1: null, memFreePct: null }), []);
});

test('a reading older than the online window counts as unknown, so it neither blocks nor gets suggested', () => {
  const stale = machineLoad(row('old', 4, 8, 5, 1, 30), 'me', 0, now);
  assert.equal(stale.loadAt, null);
  assert.deepEqual(stale.busy, []);
  assert.deepEqual(suggestInstead([stale], 'x'), []);
});

test('suggestions: online, with a reading, not busy, least busy first, never the busy one', () => {
  const all = [
    machineLoad(row('busy', 8, 9, 40), 'me', 0, now),
    machineLoad(row('half', 8, 4, 60), 'me', 0, now),
    machineLoad(row('idle', 8, 0.5, 80), 'me', 0, now),
    machineLoad(row('idle-but-many', 8, 0.5, 80), 'me', 12, now),
    machineLoad(row('asleep', 8, 0.1, 90, 60), 'me', 0, now),
    machineLoad(row('nofigures', null, null, null), 'me', 0, now),
    { ...machineLoad(row('revoked', 8, 0.1, 90), 'me', 0, now), revoked: true },
  ];
  assert.deepEqual(all[0].busy, ['cpu']);
  assert.deepEqual(suggestInstead(all, 'busy').map((m) => m.name), ['idle', 'half', 'idle-but-many']);
  assert.deepEqual(suggestInstead(all, 'busy', (m) => m.name !== 'idle').map((m) => m.name), ['half', 'idle-but-many']);
});

test('fetchLoads counts recent sessions where they run and measures this machine now', async () => {
  // One whose name was changed in Supabase, by someone without the key: it goes by the start of its id.
  const machines = [row('me', 2, 99, 1, 1, 1), row('mini', 8, 1, 70), { ...row('cccccccc-0000-4000-8000-000000000003', 8, 1, 70), name: 'mini' }];
  const sessions = [
    { machine_id: 'mini', host_machine: null },
    { machine_id: 'me', host_machine: 'mini' },
    { machine_id: 'me', host_machine: null },
  ];
  const asks: { op: string; q: any }[] = [];
  const api = {
    async all(op: string, q: object) {
      asks.push({ op, q });
      return (op === 'machines' ? [...machines, { ...row('web', 1, 1, 1), platform: 'web' }] : sessions) as any[];
    },
  };
  const loads = await fetchLoads(api, keys, 'me', now);
  assert.deepEqual(asks.map((a) => [a.op, a.q.whose]), [['machines', 'mine'], ['ls', 'mine']]);
  assert.deepEqual(loads.map((m) => m.name), ['me', 'mini', 'cccccccc']);
  const mini = loads.find((m) => m.name === 'mini')!;
  const me = loads.find((m) => m.name === 'me')!;
  assert.equal(mini.activeSessions, 2);
  assert.equal(me.activeSessions, 1);
  assert.ok(me.thisMachine);
  // Measured now, not the 99 the row says.
  assert.notEqual(me.load1, 99);
  assert.equal(asks[1].q.updated_since, new Date(now - 15 * 60_000).toISOString());
});

test('sf new --on a busy machine starts nothing and names the ones with room; -y starts it anyway', async () => {
  const { execFile } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const { generateKeyPairSync } = await import('node:crypto');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const os = (await import('node:os')).default;
  const path = (await import('node:path')).default;
  const { fileURLToPath } = await import('node:url');
  const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
  const { keyTag } = await import('../src/remote/device.js');
  const { fakeSupabase } = await import('./fake-supabase.js');

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-load-'));
  const stateDir = path.join(tmp, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const contentKey = newContentKey();
  const keys = deriveKeys(contentKey);
  const fake = fakeSupabase();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, body: raw.length ? raw.toString() : undefined } as any);
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const self = 'aaaaaaaa-0000-4000-8000-000000000001';
    writeFileSync(path.join(stateDir, 'supabase.json'), JSON.stringify({ url, anonKey: 'anon', machineId: self, machineName: 'here' }), { mode: 0o600 });
    const env = { ...process.env, SF_STATE_DIR: stateDir, SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file' };
    const was = process.env.SF_STATE_DIR;
    process.env.SF_STATE_DIR = stateDir;
    process.env.SF_CREDSTORE = 'file';
    const { setSecret } = await import('../src/sync/credstore.js');
    setSecret('refresh-token', 'rt');
    setSecret('content-key', contentKey.toString('base64'));
    process.env.SF_STATE_DIR = was;

    const seen = new Date().toISOString();
    const trusted = (id: string, name: string, l: { cpus: number; load1: number; mem_free_pct: number }) => {
      const x = (generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string }).x;
      const pub = Buffer.from(x, 'base64url').toString('base64');
      return { id, name, name_tag: nameTag(keys, id, name), platform: 'test', last_seen: seen, revoked_at: null, device_key: pub, device_key_tag: keyTag(keys, id, pub), ...l, load_at: seen };
    };
    fake.tables.sf_machines.push(
      { id: self, name: 'here', platform: 'test', last_seen: seen, revoked_at: null },
      trusted('bbbbbbbb-0000-4000-8000-000000000002', 'mini', { cpus: 8, load1: 9.4, mem_free_pct: 40 }),
      trusted('cccccccc-0000-4000-8000-000000000003', 'studio', { cpus: 10, load1: 0.5, mem_free_pct: 70 }),
      trusted('dddddddd-0000-4000-8000-000000000004', 'laptop', { cpus: 8, load1: 3, mem_free_pct: 50 }),
    );
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
    const sf = (...args: string[]) =>
      new Promise<{ code: number; out: string }>((ok) =>
        execFile(process.execPath, [cli, ...args], { env, encoding: 'utf8' }, (err, stdout) => ok({ code: (err as any)?.code ?? 0, out: stdout })),
      );

    const busy = await sf('new', 'claude', '--on', 'mini', '--dir', 'shop', '--json', 'update the dependencies');
    assert.equal(busy.code, 3);
    const j = JSON.parse(busy.out);
    assert.equal(j.state, 'busy');
    assert.deepEqual(j.load.busy, ['cpu']);
    // This machine, measured now, may be suggested too, wherever its real load puts it.
    assert.deepEqual(j.suggest.map((s: any) => s.machine).filter((n: string) => n !== 'here'), ['studio', 'laptop']);
    assert.equal(fake.tables.sf_commands.length, 0);

    const text = await sf('new', 'claude', '--on', 'mini', '--dir', 'shop', 'update the dependencies');
    assert.match(text.out, /mini is busy \(load 9\.4 on 8 CPUs, 40% memory free\)/);
    assert.match(text.out, /Less busy: .*studio .*; .*laptop/);

    const anyway = await sf('new', 'claude', '--on', 'mini', '--dir', 'shop', '--json', '-y', 'update the dependencies');
    assert.equal(anyway.code, 0, anyway.out);
    assert.equal(fake.tables.sf_commands.length, 1);

    const idle = await sf('new', 'claude', '--on', 'studio', '--dir', 'shop', '--json', 'update the dependencies');
    assert.equal(idle.code, 0, idle.out);
    assert.equal(fake.tables.sf_commands.length, 2);

    const listed = JSON.parse((await sf('machines', '--json')).out);
    const mini = listed.find((m: any) => m.name === 'mini');
    assert.deepEqual([mini.online, mini.busy, mini.cpus, mini.load1], [true, ['cpu'], 8, 9.4]);
    assert.ok(listed.find((m: any) => m.name === 'here').thisMachine);
  } finally {
    server.close();
  }
});
