import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { program, target } from '../src/program.js';
import { npmCmd } from './fake-bin.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-program-'));
const windows = { skip: process.platform !== 'win32' && 'Windows only' };

test('what npm\'s and pnpm\'s .cmd scripts start', () => {
  const at = (...p: string[]) => path.join(...p);
  assert.equal(target('& "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'), at('node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  assert.equal(target('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'), at('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  assert.equal(target('  node  "%~dp0\\..\\codex\\bin\\codex.js" %*'), at('..', 'codex', 'bin', 'codex.js'));
  assert.equal(target('@echo off\r\nsomething-else %*'), undefined);
});

test('Windows: a message reaches the agent as written, and no part of it runs', windows, () => {
  const echo = path.join(tmp, 'echo.mjs');
  writeFileSync(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const cmd = npmCmd(echo);
  const args = ['fix the login', 'a & echo RAN', '"quoted" | more > out.txt', '%PATH% ^ !x!', 'two\nlines', 'back\\slash\\', ''];
  // Found on PATH by its bare name, as claude is.
  const env = { ...process.env, Path: `${path.dirname(cmd)};${process.env.Path ?? process.env.PATH}` };
  delete (env as any).PATH;
  const r = spawnSync(...program('echo', args, env), { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), args);
});

test('Windows: a script sf can\'t read through is refused, not handed to the shell', windows, () => {
  const odd = path.join(tmp, 'odd.cmd');
  writeFileSync(odd, '@echo %*\r\n');
  assert.throws(() => program(odd, ['a & b']), /can't start .*odd\.cmd safely/);
});
