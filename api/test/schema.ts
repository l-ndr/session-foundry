import { readFileSync } from 'node:fs';

/** openapi.json, and whether a value fits one of its schemas: the few words of JSON Schema that file uses, and an error for any other. */

export type Schema = Record<string, any>;
export const spec: Schema = JSON.parse(readFileSync(new URL('../../../api/openapi.json', import.meta.url), 'utf8'));
export const schemas: Record<string, Schema> = spec.components.schemas;

const KNOWN = new Set(['$ref', 'type', 'enum', 'items', 'properties', 'required', 'additionalProperties', 'anyOf', 'format', 'minLength', 'maxLength', 'maxItems', 'description']);

export const named = (ref: string): Schema => schemas[ref.replace('#/components/schemas/', '')] ?? fail(`no schema ${ref}`);
const fail = (why: string): never => {
  throw new Error(why);
};
const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** What is wrong with a value, by where; empty when it fits. Fields the schema doesn't name are allowed, as the contract says. */
export function misfits(v: any, s: Schema, at = 'body'): string[] {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) fail(`schema.ts can't check "${k}" (${at})`);
  if (s.$ref) return misfits(v, named(s.$ref), at);
  if (s.anyOf) return s.anyOf.some((x: Schema) => !misfits(v, x, at).length) ? [] : [`${at} fits none of its forms`];
  const types: string[] = [s.type ?? []].flat();
  const type = typeOf(v);
  if (types.length && !types.includes(type) && !(type === 'number' && types.includes('integer') && Number.isInteger(v))) return [`${at} is ${type}, not ${types.join(' or ')}`];
  if (type === 'string') {
    if (s.enum && !s.enum.includes(v)) return [`${at} is "${v}", not one of ${s.enum.join(', ')}`];
    if (v.length < (s.minLength ?? 0) || v.length > (s.maxLength ?? Infinity)) return [`${at} has ${v.length} characters`];
    if (s.format === 'date-time' && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|\+00:00)$/.test(v) && Number.isFinite(Date.parse(v)))) return [`${at} is "${v}", no UTC time`];
  }
  if (type === 'array') {
    if (v.length > (s.maxItems ?? Infinity)) return [`${at} has ${v.length} entries`];
    return s.items ? v.flatMap((x: unknown, i: number) => misfits(x, s.items, `${at}[${i}]`)) : [];
  }
  if (type !== 'object') return [];
  const lacks = (s.required ?? []).filter((k: string) => v[k] === undefined).map((k: string) => `${at}.${k} is missing`);
  return lacks.concat(Object.entries(v).flatMap(([k, x]) => {
    const p = s.properties?.[k] ?? (typeof s.additionalProperties === 'object' ? s.additionalProperties : undefined);
    return p && x !== undefined ? misfits(x, p, `${at}.${k}`) : [];
  }));
}

/** What an operation takes and gives. */
export function shapes(op: string): { in: Schema; out: Schema } {
  const post = spec.paths[`/${op}`]?.post ?? fail(`openapi.json has no ${op}`);
  const of = (x: Schema) => x.content['application/json'].schema;
  return { in: of(post.requestBody), out: of(post.responses['200']) };
}
