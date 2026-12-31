import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * Shared skills (cli/src/sync/skills.ts): saved redacted,
 * read back with their versions, and read by agents through sf-api.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-skills-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { Api } = await import('../src/sync/api.js');
const { setSecret } = await import('../src/sync/credstore.js');
const sk = await import('../src/sync/skills.js');
const { handle } = await import('../../setup/supabase/functions/sf-api/index.js');
const { checkSkill, parseSkill } = await import('../../setup/supabase/functions/sf-api/tools.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { nativeCheck } = await import('../src/sync/daemon.js');

setSecret('refresh-token', 'rt');
const fake = fakeSupabase();
const api = new Api({ address: 'http://127.0.0.1:1' }, fake.impl);
const machine = 'm1';
// Stands in for the native redactor; built here so secret scanners don't flag the repo.
const secret = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8xx';
const redactor = (s: string) => s.split(secret).join('[REDACTED:github_token]');

const skill = (name: string, steps: string, description = 'Deploy the shop to staging.') => `---\nname: ${name}\ndescription: ${description}\n---\n\n${steps}\n`;

test('skill history remains complete on projects with a one-row limit', async () => {
  const small = fakeSupabase(1);
  small.tables.sf_skill_versions.push(...[1, 2, 3].map((version) => ({ name: 'shop', version, updated_at: '2026-12-01T00:00:00Z' })));
  small.tables.sf_skills.push({ name: 'shop', version: 4 });
  const client = new Api({ address: 'https://sf.example.test' }, small.impl);
  assert.deepEqual((await sk.getSkill(client, 'shop')).versions, [3, 2, 1]);
});

test('frontmatter: one-line, quoted and folded descriptions; names Claude Code accepts', () => {
  assert.deepEqual(parseSkill(skill('deploy', 'Run it.')), { name: 'deploy', description: 'Deploy the shop to staging.' });
  assert.deepEqual(parseSkill('---\nname: "a-b"\ndescription: >\n  Two\n  lines.\nother: x\n---\nbody'), { name: 'a-b', description: 'Two lines.' });
  assert.deepEqual(parseSkill('no frontmatter'), {});
  // sf-api reads what anyone signed in sends, so a line made to be slow must not be: this one took many seconds.
  const start = Date.now();
  parseSkill(`---\nname:${' '.repeat(200_000)}x\u2028x\n---\n`);
  assert.ok(Date.now() - start < 1000);
  assert.throws(() => checkSkill('just text'), /frontmatter/);
  assert.throws(() => checkSkill(skill('Deploy It', 'x')), /can't be a skill name/);
  assert.throws(() => checkSkill(skill('sf-control', 'x')), /sf's own/);
  assert.throws(() => checkSkill('---\nname: a\n---\nx'), /description/);
  assert.throws(() => checkSkill(skill('a', 'x'.repeat(256 * 1024))), /larger/);
  assert.equal(checkSkill('---\ndescription: d\n---\n', 'from-folder').name, 'from-folder');
});

test('save: redacted, versioned, unchanged text keeps its version, a stale base is refused', async () => {
  const first = await sk.saveSkill(api, machine, skill('deploy', `Use ${secret} to push.`), { redactor });
  assert.deepEqual(first, { name: 'deploy', version: 1, redacted: true });
  assert.ok(!JSON.stringify(fake.tables.sf_skills).includes(secret), 'no secret in the cloud');
  assert.equal((await sk.saveSkill(api, machine, skill('deploy', 'Use [REDACTED:github_token] to push.'), { redactor })).version, 1);

  const second = await sk.saveSkill(api, machine, skill('deploy', 'Run make deploy.'), { base: 1, redactor });
  assert.equal(second.version, 2);
  await assert.rejects(sk.saveSkill(api, machine, skill('deploy', 'Stale edit.'), { base: 1, redactor }), /at version 2.*another session/);
  await assert.rejects(sk.saveSkill(api, machine, skill('fresh', 'x'), { base: 3, redactor }), /at version 0/);

  assert.match((await sk.getSkill(api, 'deploy')).skill.body!, /make deploy/);
  assert.match((await sk.getSkill(api, 'deploy', 1)).skill.body!, /REDACTED/);
  await assert.rejects(sk.getSkill(api, 'deploy', 7), /no version 7/);
  assert.deepEqual((await sk.getSkill(api, 'deploy')).versions, [1]);
  assert.deepEqual((await sk.listSkills(api)).map((s) => [s.name, s.version]), [['deploy', 2]]);
});

test('remove and restore; saving a removed one brings it back', async () => {
  await sk.saveSkill(api, machine, skill('review', 'Read the diff.', 'Review a pull request.'), { redactor });
  await sk.removeSkill(api, machine, 'review');
  assert.ok(!(await sk.listSkills(api)).some((s) => s.name === 'review'));
  assert.deepEqual((await sk.listSkills(api, { deleted: true })).map((s) => s.name), ['review']);
  await assert.rejects(sk.getSkill(api, 'review'), /No skill/);
  await assert.rejects(sk.removeSkill(api, machine, 'nope'), /No skill/);
  await sk.restoreSkill(api, machine, 'review');
  assert.ok((await sk.listSkills(api)).some((s) => s.name === 'review'));
  await sk.removeSkill(api, machine, 'review');
  assert.equal((await sk.saveSkill(api, machine, skill('review', 'Read the diff, then test.', 'Review a pull request.'), { redactor })).version, 2);
  await sk.removeSkill(api, machine, 'deploy');
});

test('sf-api: skills and skills_show, current and older versions', async () => {
  globalThis.fetch = fake.impl;
  const env = { url: 'http://sb.test', anonKey: 'anon' };
  const call = async (route: string, body: unknown) =>
    handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: 'Bearer at' }, body: JSON.stringify(body) }), env);
  const list = await (await call('/skills', {})).json();
  assert.deepEqual(list.skills.map((s: any) => s.name), ['review']);
  const one = await (await call('/skills_show', { name: 'review' })).json();
  assert.equal(one.version, 2);
  assert.match(one.body, /then test/);
  const old = await (await call('/skills_show', { name: 'review', version: 1 })).json();
  assert.deepEqual([old.version, old.current_version], [1, 2]);
  assert.equal((await call('/skills_show', { name: 'deploy' })).status, 400, 'a removed skill is not served');
  assert.equal((await call('/skills_show', { name: '../x' })).status, 400);
});

test('sf-api: the web app saves, removes and restores; a token does not', async () => {
  globalThis.fetch = fake.impl;
  const env = { url: 'http://sb.test', anonKey: 'anon', serviceKey: 'service', redact: async (v: unknown) => JSON.parse(redactor(JSON.stringify(v))) };
  const post = async (route: string, body: unknown, auth = 'at', e: object = env) => {
    const res = await handle(new Request(`http://fn.test/sf-api/${route}`, { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }), e as typeof env);
    return { status: res.status, ...((await res.json()) as any) };
  };
  const row = (name: string) => fake.tables.sf_skills.find((s) => s.name === name);

  const first = await post('skills_save', { text: skill('from-web', `Push with ${secret}. ${'x'.repeat(5000)}`), base: 0 });
  assert.deepEqual([first.name, first.version, first.redacted], ['from-web', 1, true]);
  assert.ok(!row('from-web').body.includes(secret));
  assert.equal(row('from-web').machine_id, null);
  assert.equal((await post('skills_save', { text: skill('from-web', 'Two.'), name: 'from-web', base: 1 })).version, 2);
  assert.deepEqual((await post('skills_show', { name: 'from-web' })).versions, [1]);

  const refused = async (body: object, why: RegExp) => {
    const out = await post('skills_save', body);
    assert.equal(out.status, 400);
    assert.match(out.error, why);
  };
  await refused({ text: skill('from-web', 'Stale.'), base: 1 }, /changed meanwhile/);
  await refused({ text: skill('from-web', 'Another.'), base: 0 }, /already a skill called from-web/);
  await refused({ text: skill('renamed', 'x'), name: 'from-web', base: 2 }, /says name: renamed, not from-web/);
  await refused({ text: 'no frontmatter', base: 0 }, /frontmatter/);
  await refused({ text: 'x'.repeat(262_145), base: 0 }, /too long/);
  assert.equal((await post('skills_save', { text: skill('bare', 'x'), base: 0 }, 'at', { ...env, redact: undefined })).status, 500);
  assert.equal(row('bare'), undefined, 'no redactor, nothing saved');

  const { token } = await post('tokens', { name: 'reader' });
  for (const [route, body] of [['skills_save', { text: skill('by-token', 'x') }], ['skills_rm', { name: 'from-web' }], ['skills_restore', { name: 'deploy' }]] as const) {
    assert.equal((await post(route, body, token)).status, 403, route);
  }
  assert.equal(row('by-token'), undefined);

  assert.equal((await post('skills_rm', { name: 'from-web' })).removed, true);
  assert.equal((await post('skills_rm', { name: 'from-web' })).status, 400);
  assert.ok((await post('skills_restore', {})).skills.some((s: any) => s.name === 'from-web'));
  assert.ok(!(await post('skills', {})).skills.some((s: any) => s.name === 'from-web'));
  assert.equal((await post('skills_restore', { name: 'from-web' })).restored, true);
  await post('skills_rm', { name: 'from-web' });
});

test('save uses the native redactor when none is given', { skip: !nativeCheck() && 'not built; npm run native' }, async () => {
  const saved = await sk.saveSkill(api, machine, skill('real-redact', `Push with ${secret}.`));
  assert.equal(saved.redacted, true);
  const body = (await sk.getSkill(api, 'real-redact')).skill.body!;
  assert.ok(!body.includes(secret));
  assert.match(body, /\[REDACTED:/);
});

test('MCP: skills only for the manager, with their names in its instructions', async () => {
  globalThis.fetch = fake.impl;
  const env = { url: 'http://sb.test', anonKey: 'anon' };
  const rpc = async (route: string, method: string, params: unknown = {}) =>
    (await handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: 'Bearer at' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env)).json();

  const plain = await rpc('/mcp', 'initialize');
  assert.doesNotMatch(plain.result.instructions, /skill/i, 'other sessions are not sent looking for skills');
  const plainTools = (await rpc('/mcp', 'tools/list')).result.tools.map((t: any) => t.name);
  assert.ok(!plainTools.includes('skills') && !plainTools.includes('skills_show'));
  assert.equal((await rpc('/mcp', 'tools/call', { name: 'skills_show', arguments: { name: 'review' } })).error.code, -32602);

  const manager = await rpc('/mcp/manager', 'initialize');
  assert.match(manager.result.instructions, /manager session/);
  assert.match(manager.result.instructions, /- review: Review a pull request\./);
  assert.doesNotMatch(manager.result.instructions, /deploy/, 'removed skills are not listed');
  const tools = (await rpc('/mcp/manager', 'tools/list')).result.tools.map((t: any) => t.name);
  assert.ok(tools.includes('skills') && tools.includes('skills_show') && tools.includes('ls'));
  const got = (await rpc('/mcp/manager', 'tools/call', { name: 'skills_show', arguments: { name: 'review' } })).result;
  assert.match(got.structuredContent.body, /then test/);
});
