import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// The WebSocket framing sf speaks to Codex's own server through `codex app-server proxy`,
// and the fallback when a Codex has no server. The real server is tried in the e2e test.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-codex-server-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
mkdirSync(process.env.SF_HOME_OVERRIDE, { recursive: true });

const { frame, FrameReader, connectServer, spawnLink } = await import('../src/remote/codex-server.js');

/** A frame as the server sends it: unmasked, optionally split. */
function serverFrame(op: number, payload: Buffer, fin = true): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, n]) : Buffer.from([(fin ? 0x80 : 0) | op, 126, n >> 8, n & 255]);
  return Buffer.concat([head, payload]);
}

test('client frames are masked and read back intact, short and long', () => {
  for (const text of ['{"id":1}', 'x'.repeat(300), 'y'.repeat(70_000)]) {
    const f = frame(1, Buffer.from(text));
    assert.ok(f[1] & 0x80, 'masked');
    const [m] = new FrameReader().push(f);
    assert.equal(m.op, 1);
    assert.equal(m.data.toString(), text);
  }
});

test('server frames split across reads, and fragmented messages, come out whole', () => {
  const r = new FrameReader();
  const a = serverFrame(1, Buffer.from('{"method":"turn/started"}'));
  const b = Buffer.concat([serverFrame(1, Buffer.from('{"id":'), false), serverFrame(0, Buffer.from('2}'))]);
  const all = Buffer.concat([a, b]);
  const got: string[] = [];
  for (let i = 0; i < all.length; i += 5) for (const m of r.push(all.subarray(i, i + 5))) got.push(m.data.toString());
  assert.deepEqual(got, ['{"method":"turn/started"}', '{"id":2}']);
});

test('a Codex without a server: sf falls back at once, and remembers', async () => {
  const old = path.join(tmp, 'old-codex');
  writeFileSync(old, '#!/bin/sh\necho "error: unrecognized subcommand" >&2\nexit 2\n');
  chmodSync(old, 0o755);
  const t0 = Date.now();
  assert.equal(await connectServer(old, process.env, tmp, () => undefined), undefined);
  assert.equal(await connectServer(old, process.env, tmp, () => undefined), undefined);
  assert.ok(Date.now() - t0 < 20_000, 'no long wait');
});

test('a character split between two reads of the agent\'s output arrives whole', { skip: process.platform === 'win32' }, async () => {
  const js = `const b = Buffer.from('{"t":"é€😀"}\\n'); let i = 0; const next = () => i < b.length && process.stdout.write(b.subarray(i, ++i), () => setTimeout(next, 5)); next();`;
  const link = spawnLink(process.execPath, ['-e', js], { env: process.env, cwd: tmp, onError: assert.ifError });
  const line = await new Promise<string>((resolve) => link.onLine(resolve));
  assert.equal(JSON.parse(line).t, 'é€😀');
  link.close();
});

test('why an agent ended is sent whole, or kept in the log here when it is too long to redact reliably', async (t) => {
  const said = t.mock.method(process.stderr, 'write', () => true);
  const end = (js: string) => new Promise<string>((resolve) => spawnLink(process.execPath, ['-e', js], { env: process.env, cwd: tmp, onError: assert.ifError }).onEnd((_code, why) => resolve(why)));
  const quit = "process.stderr.write('Invalid API key', () => process.stderr.end(() => setTimeout(() => process.exit(1), 100)))";
  const short = await end(quit);
  const long = await end(`process.stderr.write('warning '.repeat(500)); ${quit}`);
  const log = said.mock.calls.map((c) => String(c.arguments[0])).join('');
  said.mock.restore();
  assert.equal(short, 'Invalid API key');
  assert.match(long, /daemon\.log/);
  assert.doesNotMatch(long, /Invalid API key/);
  assert.match(log, /exited with code 1: .*Invalid API key\n$/);
});
