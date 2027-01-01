import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The add-on standard (docs/addons.md), with a made-up add-on that prints what a file says.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-addons-'));
const state = path.join(tmp, 'state');
Object.assign(process.env, { SF_STATE_DIR: state, SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file' });
mkdirSync(process.env.SF_HOME_OVERRIDE!);
mkdirSync(state);

const { nativeCheck } = await import('../src/sync/daemon.js');
const { listSessions } = await import('../src/catalog.js');
const { addonStates } = await import('../src/addons.js');
const { trashSession, restoreSession } = await import('../src/trash.js');
const { PACKAGE_ROOT } = await import('../src/util.js');

const BIN = nativeCheck();
const skip = !BIN && 'not built; npm run native';
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const sf = (...args: string[]) => {
  const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, NO_COLOR: '1', SF_CHAT: '' }, encoding: 'utf8', cwd: tmp });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

const folder = path.join(tmp, 'notes');
const manifest = (m: object) => writeFileSync(path.join(folder, 'sf-addon.json'), JSON.stringify({ standard: 1, name: 'notes', title: 'Notes', run: 'main.mjs', ...m }));
const prints = (...lines: unknown[]) => writeFileSync(path.join(folder, 'says'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''));
const added = (all: object) => writeFileSync(path.join(state, 'addons.json'), JSON.stringify(all));
mkdirSync(folder);
manifest({});
writeFileSync(path.join(folder, 'main.mjs'), `
  import { readFileSync } from 'node:fs';
  const args = process.argv.slice(2);
  if (args[0] === '--sessions') process.stdout.write(readFileSync(new URL('says', import.meta.url)));
  else console.log(JSON.stringify({ args, dir: process.env.SF_ADDON_DIR, person: process.env.SF_PERSON }));
  if (args.includes('fail')) process.exit(3);
`);
const one = { session: 'one', title: 'First note', cwd: '/x/garden' };
const said = (role: string, minute: number, text: string) => ({ role, at: `2026-12-01T09:0${minute}:00Z`, text });

test('its command is its own to read, runs in its folder of sf\'s state, and brings its sessions in', { skip }, () => {
  prints(one, said('user', 0, 'plant the zebrafish'), said('assistant', 1, 'done'));
  assert.match(sf('notes').err + sf('notes').out, /sf: every session on every machine|[Uu]nknown command/, 'not before it is added');
  added({ notes: folder });
  const r = sf('notes', 'add', '--json', '-x', '--help');
  assert.deepEqual([r.status, r.err], [0, '']);
  assert.deepEqual(JSON.parse(r.out), { args: ['add', '--json', '-x', '--help'], dir: path.join(state, 'addons', 'notes', 'data'), person: '' });
  assert.deepEqual(listSessions().map((e) => [e.agent, e.title, e.cwd, e.nativeId, e.updatedAt, e.lastMessage]), [['notes', 'First note', '/x/garden', 'one', '2026-12-01T09:01:00.000Z', 'done']]);
  assert.match(sf('search', 'zebrafish', '--local').out, /First note/);
  assert.equal(sf('notes', 'fail').status, 3);
  assert.match(sf('--help').out, /Add-ons here:\n  sf notes +Notes\n/);
  assert.deepEqual(JSON.parse(sf('addons', '--json').out), [{ name: 'notes', title: 'Notes', folder, sessions: 1, problem: null }]);
});

test('what it prints wrong is said, and what it printed before that is kept', { skip }, () => {
  prints(one, said('user', 0, 'plant the zebrafish'), said('assistant', 1, 'done'), said('user', 2, 'thanks'), { session: 'two', title: 'Second' }, said('user', 3, 'hi'), said('system', 4, 'x'));
  assert.match(sf('notes').err, /sf: notes: line 7 of what it printed has a role that is neither user nor assistant/);
  assert.deepEqual(listSessions().map((e) => [e.title, e.lastMessage]), [['First note', 'thanks']], 'a session that was cut short is not kept');
  assert.match(sf('doctor').out, /Add-on notes: line 7/);
  prints(one, { problem: 'One note is locked' });
  assert.match(sf('notes').err, /sf: notes: One note is locked/);
  assert.equal(listSessions()[0].lastMessage, 'thanks', 'no messages: what there was stays');
  manifest({ standard: 2 });
  assert.match(addonStates()[0].problem!, /another version of sf/);
  manifest({ icon: 'M0 0"/><script>' });
  assert.match(addonStates()[0].problem!, /"icon" in sf-addon.json .* is not the shape of an SVG path/);
  manifest({ icon: 'M12 2 2 22h20z' });
  assert.equal(addonStates()[0].title, 'Notes');
  manifest({});
});

test('sf rm keeps a session away until sf restore, though the add-on goes on printing it', { skip }, () => {
  prints(one, said('user', 0, 'plant the zebrafish'));
  const e = listSessions()[0];
  trashSession(e);
  assert.equal(sf('notes').status, 0);
  assert.deepEqual(listSessions(), []);
  restoreSession(e.id);
  prints(one, said('user', 0, 'plant the zebrafish'), said('assistant', 5, 'back again'));
  sf('notes');
  assert.equal(listSessions()[0].lastMessage, 'back again');
});

test('only a person adds one; without it, its sessions stay', { skip }, () => {
  assert.match(sf('addons', 'add', folder).err, /Only you can add an add-on\. Run it yourself, in a terminal: sf addons add /);
  assert.match(sf('addons', 'rm', 'other').err, /No add-on "other"/);
  assert.match(sf('addons', 'rm', 'notes').out, /Its sessions stay/);
  assert.deepEqual([sf('addons').out, listSessions().length], ['No add-ons. sf addons add <folder or package> adds one.\n', 1]);
  // A name of sf's own command, however it got there, is sf's.
  added({ ls: folder });
  assert.doesNotMatch(sf('ls').out, /"args"/);
});

test('the example in the guide is an add-on that works', { skip }, () => {
  const guide = readFileSync(path.join(PACKAGE_ROOT, 'docs', 'addons.md'), 'utf8');
  const code = (kind: string) => new RegExp('```' + kind + '\\n([\\s\\S]*?)```').exec(guide)![1];
  const dir = path.join(tmp, 'example');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'sf-addon.json'), code('json'));
  const m = JSON.parse(code('json'));
  writeFileSync(path.join(dir, m.run), code('js'));
  added({ [m.name]: dir });
  const r = sf(m.name, 'planted', 'beans');
  assert.deepEqual([r.status, r.err], [0, '']);
  assert.ok(listSessions().some((e) => e.agent === m.name && e.lastMessage === 'planted beans'));
  assert.ok(existsSync(path.join(state, 'addons', m.name, 'sessions')));
});
