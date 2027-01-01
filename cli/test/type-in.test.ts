import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inBox, isCommand, showsWords, typeIn } from '../src/remote/type-in.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-type-'));
const NB = '\u00a0';

// Screens as Claude Code 2.1.358 draws them: the words of an earlier turn, a line, the box, a line.
const screen = (box: string) => `\x1b[H\x1b[97m❯ \x1b[39mhello\r\x1b[5B────\r\x1b[1B${box}\r\x1b[1B────\r\x1b[2C\x1b[1Bauto mode on`;
const DIALOG = screen('Do you want to proceed?\r\x1b[1B ❯ \x1b[37m1. Yes');

test('the input box is told from a dialog, and an empty one from a line somebody left in it', () => {
  assert.equal(inBox(screen(`❯${NB}\x1b[7m `)), '');
  assert.equal(inBox(screen(`❯${NB}`)), '');
  assert.equal(inBox(screen(`❯${NB}my\x1b[6Gdraft\x1b[7m `)), 'mydraft');
  assert.equal(inBox(DIALOG), undefined);
  assert.equal(inBox(screen(`❯${NB}`) + DIALOG), undefined, 'a dialog that came after');
  assert.equal(inBox(screen(`!${NB}ls`)), undefined, 'a line for the shell');
  assert.equal(inBox(''), undefined);
});

test('the words count as typed only once the box shows them', () => {
  assert.ok(showsWords('\x1b[2C\x1b[47Byes,\x1b[8Ggo\x1b[11Gahead\r\x1b[1B  and\x1b[7Gmerge\x1b[7m ', 'yes, go ahead\nand merge'));
  assert.ok(showsWords(`❯${NB}[Pasted text #1 +40 lines]`, 'a long\none'));
  assert.ok(!showsWords('\x1b[?25l', 'yes'));
  assert.ok(!showsWords(' ❯ 1. Yes, go ahead', 'Yes, go'), 'a dialog that says the same');
  for (const c of ['/clear', ' !rm x']) assert.ok(isCommand(c), c);
  assert.ok(!isCommand('yes / no'));
});

/** In place of sf-check --pty: draws `first`, echoes a paste, and on Enter writes the turn to the transcript. */
function terminal(name: string, first: string, after = '') {
  const file = path.join(tmp, name);
  const log = `${file}.keys`;
  const transcript = `${file}.jsonl`;
  writeFileSync(transcript, '{"type":"user","message":{"content":"yes"}}\n');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
process.stdout.write(${JSON.stringify(first)});
let words = '';
process.stdin.on('data', (d) => {
  const keys = d.subarray(5).toString();
  fs.appendFileSync(${JSON.stringify(log)}, keys);
  if (keys === '\\r') fs.appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({ type: 'user', message: { content: words } }) + '\\n');
  else process.stdout.write(${JSON.stringify(after)} + (words = keys.replace(/\\x1b\\[20[01]~/g, '').trim()));
}).on('end', () => process.exit(0));
`);
  chmodSync(file, 0o755);
  return {
    type: (words: string) => typeIn({ native: file, program: 'claude', id: 'x', env: process.env, cwd: tmp, words, transcript }),
    keys: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
  };
}

test('words go in as one paste, then Enter, and the transcript says that they are a turn', { skip: process.platform === 'win32' }, async () => {
  const t = terminal('box', screen(`❯${NB}\x1b[7m `));
  assert.deepEqual(await t.type('yes\r\nmerge \x1b[201~\x03it'), { sent: true, taken: true });
  assert.equal(t.keys(), '\x1b[200~yes\nmerge it\x1b[201~ \r', 'nothing in them ends the paste or is a key');
});

test('Enter is never pressed on a half-typed line or a dialog', { skip: process.platform === 'win32' }, async () => {
  const half = terminal('half', screen(`❯${NB}delete`));
  assert.deepEqual(await half.type('yes'), { not: 'someone left a line half typed in it' });
  assert.equal(half.keys(), '');
  const late = terminal('late', screen(`❯${NB}`), DIALOG);
  assert.deepEqual(await late.type('yes'), { not: 'its screen did not show what was typed' });
  assert.ok(!late.keys().includes('\r'));
});
