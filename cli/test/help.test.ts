import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { COMMAND_FLAGS, flagsFor, VERSION } from '../src/help.js';

// The help text is what people and agents read first, so every command must
// have its own entry and that entry must name every flag the command takes.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-help-'));
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const env = { ...process.env, SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file' };
const sf = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

const full = sf('--help');
const commands = Object.keys(COMMAND_FLAGS).filter(Boolean);

test('sf --help names every command, on one screen', () => {
  assert.ok(full.split('\n').length <= 50, `${full.split('\n').length} lines`);
  for (const cmd of commands) assert.match(full, new RegExp(`\\bsf (\\w+\\|)?${cmd}\\b`), cmd);
  // What a bug report asks for.
  assert.match(full, /\bsf --version\b/);
});

test('sf --version is the version of the package', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const { version } = JSON.parse(readFileSync(path.join(here, '..', '..', '..', 'package.json'), 'utf8'));
  assert.equal(VERSION, version, `package.json says ${version}: give VERSION in cli/src/help.ts the same`);
  assert.equal(sf('--version'), `${version}\n`);
});

test('help for a word that is no command is the overview, whatever the word', () => {
  for (const word of ['(', '[', 'ls|x', '.*', 'nosuch', 'help', '__proto__', 'constructor']) assert.equal(sf(word, '--help'), full, word);
});

test('every command has its own help, naming each flag it takes', () => {
  assert.ok(commands.length > 25, `found only ${commands.join(', ')}`);
  for (const cmd of commands) {
    const out = sf(cmd, '--help');
    assert.notEqual(out, full, `sf ${cmd} --help printed everything`);
    const [entry, flagLine = ''] = out.split('\n\nFlags: ');
    // Items look like "--json", "--wait <value>" or "-p, --prompt <value>"; either spelling counts.
    const items = flagLine.split('\n')[0].split(/ {2,}/).filter(Boolean);
    for (const item of items) {
      const names = item.replace(' <value>', '').split(', ');
      const named = names.some((f) => new RegExp(`(^|[\\s\\[(;:,])${f}([\\s\\])=,:;]|$)`, 'm').test(entry));
      assert.ok(named, `sf ${cmd} --help doesn't explain ${names.join(' / ')}`);
    }
  }
});

test('sf team put takes the flags of what it puts, not those of all of sf team', () => {
  const kinds = [...sf('team', '--help').matchAll(/^ +sf team put (\w+)/gm)].map((m) => m[1]);
  assert.ok(kinds.length >= 7, kinds.join(', '));
  for (const kind of kinds) assert.equal(flagsFor(['team', 'put', kind])?.name, `sf team put ${kind}`);
});

test('output nobody reads any more ends sf quietly', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, [cli, '--help'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy();
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  assert.equal(await new Promise((r) => child.on('close', r)), 0);
  assert.equal(err, '');
});
