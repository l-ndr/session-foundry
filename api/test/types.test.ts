import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OPEN, OPTIONAL, REQUIRED, STATUS } from '../groups.js';
import { misfits, named, schemas, spec, type Schema } from './schema.js';

// sf's types are written by hand. This reads them as text and holds each field to openapi.json: its name, its
// type and whether it may be left out. (A field in one and not the other is how two programs come to disagree.)

const source = readFileSync(new URL('../../../api/types.ts', import.meta.url), 'utf8').replace(/\/\*\*[\s\S]*?\*\//g, '');

/** Each interface's fields, as "name?: type". */
function interfaces(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [, name, body] of text.matchAll(/export interface (\w+) \{([\s\S]*?)\}\n/g)) {
    out.set(name, body.split(/[;\n]/).map((f) => f.trim()).filter(Boolean));
  }
  return out;
}

/** A schema as TypeScript writes it. */
function written(s: Schema): string {
  if (s.$ref) return s.$ref.replace('#/components/schemas/', '');
  if (s.anyOf) return s.anyOf.map(written).join(' | ');
  if (s.enum) return s.enum.map((x: string) => `'${x}'`).join(' | ');
  if (s.type === 'array') return `${written(s.items)}[]`;
  if (s.type === 'object') return `Record<string, ${written(s.additionalProperties)}>`;
  return [s.type].flat().map((t) => (t === 'integer' ? 'number' : t)).join(' | ');
}

const found = interfaces(source);

test('every type has the fields the contract gives it', () => {
  const plain = ['Id', 'Time', 'Revision', 'Next', 'Doc'];
  assert.deepEqual([...found.keys()].filter((n) => n !== 'Operations').sort(), Object.keys(schemas).filter((n) => !plain.includes(n)).sort());
  for (const [name, fields] of found) {
    if (name === 'Operations' || name === 'AgentIn') continue; // AgentIn: whatever the agent's own protocol says
    const s = named(name);
    const want = Object.entries<Schema>(s.properties ?? {}).map(([k, p]) => `${k}${s.required?.includes(k) ? '' : '?'}: ${written(p)}`);
    assert.deepEqual(fields, want, name);
  }
});

test('every operation is in the contract, in its group, with its types', () => {
  const groups: Record<string, readonly string[]> = { required: REQUIRED, ...OPTIONAL };
  const paths = Object.keys(spec.paths).filter((p) => !p.startsWith('/.')).map((p) => p.slice(1));
  assert.equal(REQUIRED.length, 24);
  assert.deepEqual(Object.values(groups).flat(), paths);
  for (const line of found.get('Operations')!) {
    const [, op, takes, gives] = /^(\w+): \[(\w+), (\w+)\]$/.exec(line)!;
    const { post } = spec.paths[`/${op}`];
    assert.ok(groups[post['x-group']]?.includes(op), `${op} is not in the group "${post['x-group']}"`);
    assert.equal(written(post.requestBody.content['application/json'].schema), takes, op);
    assert.equal(written(post.responses['200'].content['application/json'].schema), gives, op);
    assert.equal(post.security?.length === 0, OPEN.includes(op as any), `${op}: whether it needs a sign-in`);
  }
  assert.equal(found.get('Operations')!.length, paths.length);
  assert.deepEqual(Object.keys(STATUS), named('ApiError').properties.code.enum);
});

test('the check of a value against the contract finds what does not fit', () => {
  const beat = named('BeatOut');
  assert.deepEqual(misfits({ now: '2026-01-02T03:04:05Z', waiting: false, later: 1 }, beat), [], 'a field nobody knows yet is fine');
  assert.deepEqual(misfits({ now: 'soon' }, beat), ['body.waiting is missing', 'body.now is "soon", no UTC time']);
  assert.deepEqual(misfits({ id: 'x'.repeat(201) }, named('MachinesRmIn')), ['body.id has 201 characters']);
  assert.deepEqual(misfits({ keyring: null }, named('KeyringShowOut')), []);
});
