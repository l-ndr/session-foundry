import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-security-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { deriveKeys, decryptText, newContentKey, newRecoveryCode } = await import('../src/sync/crypto.js');
const { redact } = await import('../src/sync/redact.js');
const { Supabase, secureUrl } = await import('../src/sync/supabase.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { makeStateDir, writeJson } = await import('../src/util.js');

// Fake tokens are put together at run time so secret scanners don't flag the repo.
const fake = (prefix: string, body: string) => prefix + body;

test('redaction: more key formats, header values, flags and JSON-style assignments', () => {
  const secrets = {
    supabase: fake('sb_secret_', 'Ab3dEf6hIj9kLm2nOp5q'),
    management: fake('sbp_', '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'),
    sf: fake('sft_', 'abcdefghijklmnop-qrstuvwxyz_abcdefghijklmno'),
    gitlab: fake('glpat-', 'Xy12Ab34Cd56Ef78Gh90'),
    npm: fake('npm_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
    hf: fake('hf_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'),
    sendgrid: fake('SG.', 'abcdefghijklmnop1234.qrstuvwxyzABCDEF5678'),
    google: fake('ya29.', 'a0AfH6SMBx1y2z3w4v5u6t7s8r9q'),
    bearer: 'eyQ0dGVzdC10b2tlbi1hYmMxMjM0NTY3',
    basic: 'dXNlcjpodW50ZXIyaHVudGVyMg==',
    flag: 'flag-pw-9876',
    json: 'json-secret-value-42',
    yaml: 'yaml-secret-value-43',
    azure: 'QWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo0Mg==',
  };
  const input = [
    `SUPABASE_SERVICE_ROLE=${secrets.supabase}`,
    `remote https://oauth2:${secrets.gitlab}@gitlab.com/x.git`,
    `//registry.npmjs.org/:_authToken=${secrets.npm}`,
    `huggingface-cli login --token ${secrets.hf}`,
    `curl -H "Authorization: Bearer ${secrets.bearer}" https://api.example.com`,
    `Authorization: Basic ${secrets.basic}`,
    `mysql --password=${secrets.flag} -u root`,
    `{"api_key": "${secrets.json}", "model": "x"}`,
    `client_secret: ${secrets.yaml}`,
    `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=${secrets.azure};EndpointSuffix=core.windows.net`,
    `sendgrid ${secrets.sendgrid} and google ${secrets.google}`,
    `made ${secrets.management} at Supabase and ${secrets.sf} in sf`,
  ].join('\n');
  const [out] = redact([input]);
  for (const [name, value] of Object.entries(secrets)) assert.ok(!out.includes(value), `${name} leaked:\n${out}`);
  // Ordinary text and numbers are left alone.
  const plain = 'Bearer tokens are short-lived. "input_tokens": 123456789, Basic authentication is off. --token-file ./t';
  assert.equal(redact([plain])[0], plain);
});

test('redaction: every .env.* file in the working folder counts', () => {
  const dir = mkdtempSync(path.join(tmp, 'repo-'));
  writeFileSync(path.join(dir, '.env.production.local'), 'PAYMENT_WEBHOOK=whsec-from-prod-local\n');
  writeFileSync(path.join(dir, '.env.staging'), 'X=staging-only-value\n');
  const [out] = redact(['whsec-from-prod-local and staging-only-value'], { cwd: dir });
  assert.ok(!out.includes('whsec-from-prod-local') && !out.includes('staging-only-value'), out);
});

test('redaction: .env values with a comment after them, and one value inside another', () => {
  const dir = mkdtempSync(path.join(tmp, 'repo-'));
  writeFileSync(path.join(dir, '.env'), [
    'SHORT=base-value',
    'LONG=base-value-and-the-rest',
    'QUOTED="quoted value one" # the old one',
    "SINGLE='it's # inside'",
    'BARE=bare-value-two   # rotate in May',
    'HASH=has#hash-inside',
  ].join('\n'));
  const [out] = redact(['base-value-and-the-rest, base-value, quoted value one, it\'s # inside, bare-value-two, has#hash-inside'], { cwd: dir });
  assert.equal(out, Array(6).fill('[REDACTED:env_value]').join(', '));
});

test('redaction answers each value in order, texts and transcript values alike', () => {
  const tok = fake('ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8');
  const values = ['plain', `a ${tok}`, { text: tok, n: 1 }, '', 'line one\nline two'];
  assert.deepEqual(redact(values), ['plain', 'a [REDACTED:github_token]', { text: '[REDACTED:github_token]', n: 1 }, '', 'line one\nline two']);
});

test('remote control refuses plain records, which anyone with the login could write', () => {
  const keys = deriveKeys(newContentKey());
  assert.throws(() => decryptText(keys, 'p1.{"title":"forged"}', 'x'), /unencrypted record/);
  assert.throws(() => decryptText(null, 'p1.{"title":"forged"}', 'x'), /unencrypted record/);
});

test('Supabase is only reached over https, or http on this machine', () => {
  assert.doesNotThrow(() => secureUrl('https://abc.supabase.co'));
  assert.doesNotThrow(() => secureUrl('http://127.0.0.1:54321'));
  assert.doesNotThrow(() => secureUrl('http://localhost:54321'));
  assert.throws(() => secureUrl('http://abc.supabase.co'), /https/);
  assert.throws(() => secureUrl('https://user:pw@abc.supabase.co'), /user name/);
  assert.throws(() => new Supabase({ url: 'http://evil.example.com', anonKey: 'anon' }), /https/);
});

test('the state folder is private, also when it was made readable', { skip: process.platform === 'win32' }, () => {
  const dir = process.env.SF_STATE_DIR!;
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  makeStateDir();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('recovery codes use the whole alphabet', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 40; i++) for (const c of newRecoveryCode().replace(/-/g, '')) seen.add(c);
  assert.equal(seen.size, 30);
});

test('writeJson writes the whole file at once, readable only by this user', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-json-'));
  const file = path.join(dir, 'state.json');
  writeFileSync(file, 'old');
  writeJson(file, { a: 1 }, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { a: 1 });
  assert.deepEqual(readdirSync(dir), ['state.json'], 'no temp file left');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('sf doctor sees a bucket that was made public, asking without a key', async () => {
  const db = fakeSupabase();
  const asked: any[] = [];
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, (async (url: any, init: any) => (asked.push(init), db.impl(url, init))) as typeof fetch);
  assert.equal(await sb.isPublic('sf-traces'), false);
  db.storage.public = true;
  assert.equal(await sb.isPublic('sf-traces'), true);
  assert.ok(asked.every((init) => !init.headers), 'as a stranger would');
});

test('redaction distinguishes missing folders from denied access to a folder or .env', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const cwd = path.join(tmp, 'read-access');
  assert.deepEqual(redact(['ok'], { cwd }), ['ok']);
  mkdirSync(cwd);
  const env = path.join(cwd, '.env');
  writeFileSync(env, 'EXAMPLE=fixture-value', { mode: 0 });
  try {
    assert.throws(() => redact(['fixture-value'], { cwd }), /could not redact/);
    chmodSync(env, 0o600);
    chmodSync(cwd, 0);
    assert.throws(() => redact(['fixture-value'], { cwd }), /could not redact/);
  } finally {
    chmodSync(cwd, 0o700);
  }
  assert.deepEqual(redact(['fixture-value'], { cwd }), ['[REDACTED:env_value]']);
});

test('a failed bucket check cannot report private storage', async () => {
  const check = (response: Response) => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' },
    async () => response).isPublic('sf-traces');
  assert.equal(await check(new Response('file')), true);
  await assert.rejects(check(new Response('unavailable', { status: 503 })), /Could not verify/);
  await assert.rejects(check(Response.json({ message: 'Not found' }, { status: 404 })), /Could not verify/);
});

test('commands that run at once replace and read the same secret, and none is refused', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-at-once-'));
  const store = new URL('../src/sync/credstore.js', import.meta.url).href;
  const script = `
    const { getSecret, setSecret } = await import(${JSON.stringify(store)});
    const wrong = {};
    const count = (what) => (wrong[what] = (wrong[what] ?? 0) + 1);
    setSecret('refresh-token', 'rt');
    for (let i = 0; i < 300; i++) {
      try { setSecret('refresh-token', 'rt'); } catch (err) { count('write ' + err.code); }
      try { if (getSecret('refresh-token') !== 'rt') count('read nothing'); } catch (err) { count('read ' + err.code); }
    }
    console.log(JSON.stringify(wrong));`;
  const run = () => new Promise<string>((ok) => execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, SF_STATE_DIR: dir, SF_CREDSTORE: 'file' }, encoding: 'utf8' }, (_e, out, err) => ok(err + out.trim())));
  assert.deepEqual(await Promise.all([run(), run(), run(), run()]), ['{}', '{}', '{}', '{}']);
  rmSync(dir, { recursive: true, force: true });
});
