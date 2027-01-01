import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cloudEvents, handle, loadRedactor, parts, REDACT_VERSION } from '../../providers/supabase/functions/sf-api/index.js';
import { redactor as built } from '../../providers/supabase/src/provision.js';
import { redact as native } from '../src/sync/redact.js';
import { nativeCheck } from '../src/sync/daemon.js';
import { fakeSupabase } from './fake-supabase.js';

// Sessions that ran on none of the user's machines: the save tool and Claude
// Code's telemetry, both through the redactor that is compiled for sf-api.
// What the database then does with them (sf_save) is in teams.test.ts.

const fake = fakeSupabase();
globalThis.fetch = fake.impl;
const wasm = Buffer.from(/'(.+)'/.exec(built())![1], 'base64');
const redactor = await loadRedactor(new Uint8Array(wasm));
const env = { url: 'http://sb.test', anonKey: 'anon', serviceKey: 'service', redact: async (v: unknown) => redactor(v) };
const post = (route: string, body: unknown, auth: string, e: object = env, type = 'application/json') =>
  handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': type }, body: JSON.stringify(body) }), e as typeof env);
const { token } = await (await post('/tokens', { name: 'app' }, 'at')).json();
const saves = () => fake.requests.filter((r) => r.url === '/rest/v1/rpc/sf_save').map((r) => r.body);
// Made here, so no scanner takes this file for a leak.
const secret = ['sk', 'ant', 'api03', 'a1B2'.repeat(12)].join('-');

test('the redactor of sf-api is the machines\' one', { skip: !nativeCheck() && 'not built; npm run native' }, () => {
  assert.match(readFileSync('cli/native/src/redact.rs', 'utf8'), new RegExp(`REDACT_VERSION: &str = "${REDACT_VERSION}"`), 'raise both');
  const sample = [`key ${secret}`, `Authorization: Bearer ${'xY9z'.repeat(8)}`, 'password = "hunter2hunter2"', 'plain — ünïcode 🎉 text', `postgres://me:${'pw12'.repeat(3)}@db.example.test/x`, '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'];
  const clean = redactor(sample);
  assert.deepEqual(clean, native(sample));
  assert.ok(!JSON.stringify(clean).includes(secret));
  assert.equal(clean[3], sample[3]);
});

test('save redacts a whole title before cutting it to the storage limit', async () => {
  const messages = [{ role: 'user', text: 'hi' }];
  const res = await post('/save', { messages, title: 'a '.repeat(90) + secret }, token);
  assert.equal(res.status, 200);
  const title = saves().at(-1).title;
  assert.ok(title.length <= 200);
  assert.ok(!title.includes(secret.slice(0, 16)));
  assert.match(title, /REDACTED/);
  await post('/save', { messages, title: 'a'.repeat(199) + '🎉' }, token);
  assert.ok(saves().at(-1).title.isWellFormed());
});

test('save: for an app by its token, redacted, in one call or several', async () => {
  const tools = async (auth: string) => (await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth)).json()).result.tools;
  const tool = (await tools(token)).find((t: any) => t.name === 'save');
  assert.deepEqual([tool.annotations.readOnlyHint, tool.inputSchema.required, tool.inputSchema.properties.messages.items.required], [false, ['messages'], ['role', 'text']]);
  assert.ok(!(await tools('at')).some((t: any) => t.name === 'save'), 'a machine uploads its sessions itself');

  const call = async (args: object) => (await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save', arguments: args } }, token)).json()).result;
  const first = await call({ messages: [{ role: 'user', text: `use ${secret}\0` }, { role: 'assistant', text: 'x' + '🎉'.repeat(30_000) }], title: 'A chat', agent: 'codex' });
  assert.equal(first.structuredContent.id, 'web1');
  const sent = saves().at(-1);
  assert.deepEqual([sent.source, sent.session, sent.agent, sent.title], ['chat', null, 'codex', 'A chat']);
  assert.ok(!JSON.stringify(sent).includes(secret) && !sent.events[0].text.includes('\0'));
  assert.ok(sent.events[1].text.length <= 50_000 && (sent.events[1].text as any).isWellFormed());
  await call({ messages: [{ role: 'user', text: 'more' }], id: 'web1' });
  assert.equal(saves().at(-1).session, 'web1');

  const before = saves().length;
  for (const messages of [[], 'x', [{ role: 'system', text: 'x' }], [{ role: 'user', text: ' ' }], [null]]) assert.equal((await call({ messages })).isError, true);
  assert.equal(saves().length, before);
  assert.match((await call({ messages: [{ role: 'user', text: 'x' }], id: 'gone' })).content[0].text, /No saved chat/);
  assert.equal((await post('/save', { messages: [{ role: 'user', text: 'x' }] }, token, { ...env, redact: undefined })).status, 500, 'no redactor, nothing saved');
});

/** Log records as Claude Code sends them (2.1.356), with made-up ids. */
function logs(...records: Record<string, string | boolean>[]) {
  const value = (v: string | boolean) => (typeof v === 'string' ? { stringValue: v } : { boolValue: v });
  const attributes = (r: object) => Object.entries(r).map(([key, v]) => ({ key, value: value(v) }));
  return { resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ scope: { name: 'com.anthropic.claude_code.events' }, logRecords: records.map((r) => ({ attributes: attributes({ 'session.id': 's', 'ccr.session.id': 'cse_1', ...r }) })) }] }] };
}
const ts = (s: number) => ({ 'event.timestamp': `2026-12-22T10:00:0${s}.000Z` });

test('telemetry: what was said and which tools ran, of the main conversation only', async () => {
  const body = logs(
    { 'event.name': 'user_prompt', prompt: `deploy with ${secret}`, ...ts(1) },
    { 'event.name': 'assistant_response', response: 'Done.', query_source: 'repl_main_thread', ...ts(5) },
    { 'event.name': 'tool_result', tool_name: 'Bash', tool_use_id: 't1', tool_input: '{"command":"make\\u0000\\ud83d"}', success: 'false', error: 'exit 2', ...ts(3) },
    { 'event.name': 'tool_result', tool_name: 'Edit', tool_use_id: 't2', tool_input: '{"file_path":"a", "old', success: true, ...ts(4) },
    { 'event.name': 'assistant_response', response: 'a title', query_source: 'generate_session_title', ...ts(2) },
    { 'event.name': 'assistant_response', response: 'inside', query_source: 'sdk', agent_id: 'a1', ...ts(2) },
    { 'event.name': 'user_prompt', prompt: '<REDACTED>', ...ts(2) },
    { 'event.name': 'api_request', model: 'm', ...ts(2) },
    { 'event.name': 'user_prompt', prompt: 'on my own machine', 'ccr.session.id': '', ...ts(2) },
  );
  assert.deepEqual([...cloudEvents(body).keys()], ['cse_1']);
  const events = cloudEvents(body).get('cse_1')!;
  assert.deepEqual(events.map((e) => e.text ?? e.step.input ?? e.step.output), [`deploy with ${secret}`, { command: 'make\0\ud83d' }, 'exit 2', { input: '{"file_path":"a", "old' }, 'Done.']);
  assert.deepEqual(events[1].step, { kind: 'tool_call', id: 't1', name: 'shell', input: { command: 'make\0\ud83d' } });

  const res = await post('/telemetry', body, token);
  assert.deepEqual([res.status, await res.json()], [200, {}]);
  const sent = saves().at(-1);
  assert.deepEqual([sent.source, sent.native, sent.events.length], ['cloud', 'cse_1', 5]);
  assert.ok(!JSON.stringify(sent).includes(secret));
  assert.equal(sent.events[1].step.input.command, 'make\ufffd', 'only what Postgres can keep');
  assert.equal(sent.title, null, 'the database names it');
  assert.equal((await post('/telemetry', logs({ 'event.name': 'user_prompt', prompt: 'hi', 'sf.title': `Fix ${secret}`, ...ts(6) }), token)).status, 200);
  assert.match(saves().at(-1).title, /^Fix \[REDACTED/);
  assert.equal(saves().at(-1).cloud, undefined);
  await post('/telemetry', logs({ 'event.name': 'user_prompt', prompt: 'hi', 'sf.project.id': 'chan_1', 'sf.project.name': `Plan ${secret}`, ...ts(7) }), token);
  assert.equal(saves().at(-1).cloud.project, 'chan_1');
  assert.match(saves().at(-1).cloud.projectName, /^Plan \[REDACTED/);
});

test('telemetry: answers the exporter understands', async () => {
  const body = logs({ 'event.name': 'user_prompt', prompt: 'hi', ...ts(1) });
  assert.equal((await post('/telemetry', body, 'sft_wrong')).status, 401);
  assert.equal((await post('/telemetry', body, token, env, 'application/x-protobuf')).status, 415);
  assert.equal((await post('/telemetry', {}, token)).status, 200, 'nothing in it');
  assert.equal((await post('/telemetry', body, token, { ...env, redact: undefined })).status, 503, 'kept for another try, not stored as it is');
  // JSON that is no batch would be none the next time either: 400, which the exporter drops, never the 503 it sends again after.
  const before = saves().length;
  const record = (attributes: unknown) => ({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes }] }] }] });
  for (const bad of ['x', 5, null, [], { resourceLogs: 'x' }, { resourceLogs: {} }, { resourceLogs: [{ scopeLogs: 'x' }] }, { resourceLogs: [{ scopeLogs: [{ logRecords: 1 }] }] }, record({}), record('x')]) {
    const res = await post('/telemetry', bad, token);
    assert.deepEqual([res.status, await res.json()], [400, { error: 'Not a batch of OpenTelemetry logs as JSON.' }], JSON.stringify(bad));
  }
  const text = await handle(new Request('http://fn.test/sf-api/telemetry', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"resourceLogs": [' }), env);
  assert.equal(text.status, 400);
  // Parts left out, or empty, are a batch with nothing in it.
  for (const empty of [{ resourceLogs: [] }, { resourceLogs: [null, {}, { scopeLogs: [null, {}] }] }, record(undefined), record([null, {}, { key: 'event.name' }])]) {
    assert.equal((await post('/telemetry', empty, token)).status, 200, JSON.stringify(empty));
  }
  assert.equal(saves().length, before);
});

test('telemetry: an event dated no real time, or one still to come, is left out', async () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const prompt = (text: string, time: unknown) => ({ 'event.name': 'user_prompt', prompt: text, 'event.timestamp': time as string });
  // One of these stored would keep the session first in every list, and closed to every event after it.
  const unreal = ['infinity', '-infinity', 'yesterday at noon-ish', '', '9999-12-31T23:59:59.999Z', '+275760-09-13T00:00:00.000Z', '1969-12-31T23:59:59.000Z', at(6 * 60_000), at(366 * 86_400_000)];
  const body = logs(...unreal.map((t, i) => prompt(`unreal ${i}`, t)), prompt('a minute fast', at(60_000)), prompt('then', '2026-12-22T10:00:01.5+02:00'), prompt('now', at(0)));
  const events = cloudEvents(body).get('cse_1')!;
  assert.deepEqual(events.map((e) => e.text), ['then', 'now', 'a minute fast']);
  // As the database reads a time, whatever way it was written.
  assert.equal(events[0].ts, '2026-12-22T08:00:01.500Z');
  for (const e of events) assert.match(e.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  const before = saves().length;
  const res = await post('/telemetry', logs(...unreal.map((t, i) => prompt(`unreal ${i}`, t))), token);
  assert.deepEqual([res.status, await res.json(), saves().length], [200, {}, before], 'nothing real in it: nothing saved, and nothing to send again');
  assert.equal((await post('/telemetry', body, token)).status, 200);
  assert.deepEqual(saves().at(-1).events.map((e: any) => e.text), ['then', 'now', 'a minute fast']);
});

test('a save is only so large: more messages go in further calls, and a long cloud session in parts', async () => {
  const before = saves().length;
  const many = Array.from({ length: 2001 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` }));
  const res = await post('/save', { messages: many }, token);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /more than 2000 messages at once: save the first 2000, then the rest in further calls with the id/);
  assert.equal(saves().length, before, 'nothing of it was stored');
  assert.equal((await post('/save', { messages: many.slice(0, 2000) }, token)).status, 200);

  // A part ends where the time changes, since the database skips what is no newer than the save before.
  const at = (n: number) => ({ ts: new Date(Date.UTC(2026, 11, 22) + n).toISOString() });
  const sizes = (events: object[]) => parts(events).map((p) => p.length);
  assert.deepEqual(sizes(Array.from({ length: 4500 }, (_, i) => at(i))), [2000, 2000, 500]);
  assert.deepEqual(sizes(Array.from({ length: 2001 }, (_, i) => at(Math.min(i, 1998)))), [1998, 3], 'equal times stay in one save');
  assert.deepEqual(sizes(Array.from({ length: 4100 }, () => at(0))), [2000, 2000, 100], 'one time for everything is cut anyway');
  assert.deepEqual(sizes([]), []);

  const sent = saves().length;
  const records = Array.from({ length: 2500 }, (_, i) => ({ 'event.name': 'user_prompt', prompt: `p${i}`, 'event.timestamp': at(i).ts }));
  assert.equal((await post('/telemetry', logs(...records), token)).status, 200);
  assert.deepEqual(saves().slice(sent).map((b) => [b.native, b.events.length, b.events[0].text]), [['cse_1', 2000, 'p0'], ['cse_1', 500, 'p2000']]);
});
