/**
 * The part of Supabase's REST API (PostgREST) that sf's uploader, sf-api and
 * the web app use, as SQL for the database of sf local. Every request runs in a
 * transaction as the person here, under the schema's row-level security. Names
 * go into the SQL only when they look like names; values are always parameters.
 */
import type { Db, Sql } from './db.js';

export interface Asked {
  method: string;
  /** What comes after /rest/v1/: a table, or rpc/<function>. */
  target: string;
  query: URLSearchParams;
  body?: any;
  prefer: string;
  /** What the access token says, as auth.jwt() reads it. */
  claims: object;
}
export interface Answer { status: number; body?: unknown; headers?: Record<string, string> }

/** Supabase answers at most this many rows at once, and its callers page. */
const MAX_ROWS = 1000;

class Bad extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

const name = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Bad(`"${s}" is not a name`);
  return `"${s}"`;
};

/** Splits at commas that are in no parentheses and no quotes. */
function list(s: string): string[] {
  const out = [''];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted && c === '\\') {
      out[out.length - 1] += c + (s[++i] ?? '');
      continue;
    }
    if (c === '"') quoted = !quoted;
    if (!quoted && c === '(') depth++;
    if (!quoted && c === ')') depth--;
    if (c === ',' && !depth && !quoted) out.push('');
    else out[out.length - 1] += c;
  }
  return out.filter(Boolean);
}
const inside = (s: string) => {
  if (!s.startsWith('(') || !s.endsWith(')')) throw new Bad(`expected (...), got ${s}`);
  return list(s.slice(1, -1));
};
const unquote = (s: string) => (/^".*"$/s.test(s) ? s.slice(1, -1).replace(/\\(.)/gs, '$1') : s);

const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
const NOT_FILTERS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);

/** One request's SQL: its parameters, and the types of the columns it may name. */
class Query {
  params: unknown[] = [];
  constructor(private from: string, private types?: Map<string, string>) {}

  param(v: unknown): string {
    this.params.push(v);
    return `$${this.params.length}`;
  }

  column(c: string): string {
    if (this.types && !this.types.has(c)) throw new Bad(`column ${c} does not exist`, 400, '42703');
    return `${this.from}.${name(c)}`;
  }

  private condition(c: string, test: string): string {
    const [op, ...rest] = test.split('.');
    const value = rest.join('.');
    const col = this.column(c);
    const type = this.types?.get(c) ?? 'text';
    if (op === 'not') return `not (${this.condition(c, value)})`;
    if (op === 'is' && /^(null|true|false)$/.test(value)) return `${col} is ${value}`;
    if (op === 'like') return `${col}::text like ${this.param(value.replaceAll('*', '%'))}::text`;
    if (op === 'in') return `${col} in (${inside(value).map((v) => `${this.param(unquote(v))}::text::${type}`).join(', ') || 'null'})`;
    if (Object.hasOwn(COMPARE, op)) return `${col} ${COMPARE[op]} ${this.param(value)}::text::${type}`;
    throw new Bad(`sf local does not know the filter ${op}`);
  }

  private either(items: string[], word: string): string {
    return `(${items.map((x) => {
      const group = /^(and|or)(\(.*\))$/s.exec(x);
      if (group) return this.either(inside(group[2]), group[1]);
      const dot = x.indexOf('.');
      return this.condition(x.slice(0, dot), unquoteEnd(x.slice(dot + 1)));
    }).join(` ${word} `) || 'true'})`;
  }

  where(q: URLSearchParams): string {
    const all = [...q].filter(([k]) => !NOT_FILTERS.has(k)).map(([k, v]) => (k === 'or' || k === 'and' ? this.either(inside(v), k) : this.condition(k, v)));
    return all.length ? ` where ${all.join(' and ')}` : '';
  }

  page(q: URLSearchParams): string {
    const by = list(q.get('order') ?? '').map((o) => {
      const [c, ...how] = o.split('.');
      return this.column(c) + (how.includes('desc') ? ' desc' : ' asc') + (how.includes('nullsfirst') ? ' nulls first' : how.includes('nullslast') ? ' nulls last' : '');
    });
    const number = (k: string, d: number) => {
      const n = Number(q.get(k) ?? d);
      if (!Number.isSafeInteger(n) || n < 0) throw new Bad(`${k} must be a number`);
      return n;
    };
    return `${by.length ? ` order by ${by.join(', ')}` : ''} limit ${Math.min(number('limit', MAX_ROWS), MAX_ROWS)} offset ${number('offset', 0)}`;
  }
}

/** In a list, a value with commas or dots comes in quotes: eq."a,b". */
const unquoteEnd = (test: string) => test.replace(/^((?:not\.)?[a-z]+\.)(".*")$/s, (_, op, v) => op + unquote(v));

export class Rest {
  private tables = new Map<string, { types: Map<string, string>; key: string[] }>();
  constructor(private db: Db) {}

  async handle(a: Asked): Promise<Answer> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(a.claims)]);
        await tx.exec('set local role authenticated');
        return a.target.startsWith('rpc/') ? await this.call(tx, a) : await this.table(tx, a);
      });
    } catch (err) {
      const e = err as { message: string; code?: string; status?: number };
      const status = e.status ?? (e.code === '23505' ? 409 : e.code === '42501' ? 403 : 400);
      return { status, body: { code: e.code ?? null, message: e.message } };
    }
  }

  private async describe(tx: Sql, table: string) {
    const known = this.tables.get(table);
    if (known) return known;
    const { rows } = await tx.query(
      `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, coalesce(a.attnum = any (i.indkey), false) as key
       from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
       left join pg_index i on i.indrelid = c.oid and i.indisprimary
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname = $1`, [table]);
    if (!rows.length) throw new Bad(`Could not find the table ${table}`, 404, 'PGRST205');
    const found = { types: new Map<string, string>(rows.map((r) => [r.name, r.type])), key: rows.filter((r) => r.key).map((r) => r.name) };
    this.tables.set(table, found);
    return found;
  }

  private async table(tx: Sql, a: Asked): Promise<Answer> {
    const { types, key } = await this.describe(tx, a.target);
    const t = `public.${name(a.target)}`;
    const q = new Query('t', types);
    if (a.method === 'GET' || a.method === 'HEAD') return this.read(tx, a, q, `${t} t`);

    const columns = [...new Set([a.body ?? {}].flat().flatMap((r) => Object.keys(r)))];
    columns.forEach((c) => q.column(c));
    const back = a.prefer.includes('return=representation') ? ' returning to_jsonb(t) as row' : '';
    const done = async (sql: string, status: number): Promise<Answer> => {
      const { rows } = await tx.query(sql, q.params);
      return back ? { status, body: rows.map((r) => r.row) } : { status: status === 201 ? 201 : 204 };
    };
    if (a.method === 'POST') {
      if (!columns.length) return { status: 201, ...(back && { body: [] }) };
      const names = columns.map(name).join(', ');
      const rest = columns.filter((c) => !key.includes(c));
      const merge = a.prefer.includes('resolution=merge-duplicates') && rest.length;
      const same = merge ? ` on conflict (${key.map(name).join(', ')}) do update set ${rest.map((c) => `${name(c)} = excluded.${name(c)}`).join(', ')}`
        : a.prefer.includes('resolution=') ? ' on conflict do nothing' : '';
      return done(`insert into ${t} as t (${names}) select ${names} from json_populate_recordset(null::${t}, ${q.param(JSON.stringify([a.body].flat()))}::json)${same}${back}`, 201);
    }
    if (a.method === 'PATCH' && columns.length) {
      const from = `json_populate_record(null::${t}, ${q.param(JSON.stringify(a.body))}::json) as n`;
      return done(`update ${t} as t set ${columns.map((c) => `${name(c)} = n.${name(c)}`).join(', ')} from ${from}${q.where(a.query)}${back}`, 200);
    }
    if (a.method === 'DELETE') return done(`delete from ${t} as t${q.where(a.query)}${back}`, 200);
    throw new Bad(`${a.method} is not something sf local does`, 405);
  }

  /** Rows of a table, or of a function that returns some. */
  private async read(tx: Sql, a: Asked, q: Query, from: string): Promise<Answer> {
    const columns = (a.query.get('select') ?? '*').split(',').map((c) => (c.trim() === '*' ? 't.*' : q.column(c.trim()))).join(', ');
    const where = q.where(a.query);
    const { rows: [{ rows }] } = await tx.query(`select coalesce(json_agg(r), '[]') as rows from (select ${columns} from ${from}${where}${q.page(a.query)}) r`, q.params);
    if (!a.prefer.includes('count=exact')) return { status: 200, body: rows };
    const { rows: [{ n }] } = await tx.query(`select count(*)::int as n from ${from}${where}`, q.params);
    const at = Number(a.query.get('offset') ?? 0);
    return { status: 200, body: a.method === 'HEAD' ? undefined : rows, headers: { 'content-range': `${rows.length ? `${at}-${at + rows.length - 1}` : '*'}/${n}` } };
  }

  private async call(tx: Sql, a: Asked): Promise<Answer> {
    const fn = a.target.slice(4);
    const given = a.body ?? {};
    const { rows } = await tx.query<{ sets: boolean; names: string[]; types: string[] }>(
      `select p.proretset as sets, coalesce(p.proargnames[1:p.pronargs], '{}') as names,
         array(select format_type(x.t, null) from unnest(p.proargtypes) with ordinality x(t, i) order by x.i) as types
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = $1`, [fn]);
    const keys = Object.keys(given).filter((k) => given[k] !== undefined);
    const f = rows.find((r) => keys.every((k) => r.names.includes(k)));
    if (!f) throw new Bad(`Could not find the function public.${fn}(${keys.join(', ')})`, 404, 'PGRST202');
    const q = new Query('t');
    const call = `public.${name(fn)}(${keys.map((k) => `${name(k)} => a.${name(k)}`).join(', ')})`;
    const args = keys.length ? `json_to_record(${q.param(JSON.stringify(given))}::json) as a(${keys.map((k) => `${name(k)} ${f.types[f.names.indexOf(k)]}`).join(', ')})` : '(select 1) as a';
    if (f.sets) return this.read(tx, a, q, `${args}, lateral ${call} t`);
    const { rows: [{ out }] } = await tx.query(`select to_json(${call}) as out from ${args}`, q.params);
    return { status: 200, body: out };
  }
}
