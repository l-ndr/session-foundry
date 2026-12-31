// Taking your data with you (Settings, Your data). It asks the provider as the person, for their own alone.

import 'server-only';
import { fileText, MAX_DOCUMENT, MAX_PART, record } from './stored.ts';
import { every, linked, parts, SfError } from './provider.ts';

type Ask = (op: string, input: object) => Promise<any>;
/** Sessions read at the same time: each is a call or more, and a provider answers only so many a minute. */
const AT_ONCE = 6;

/** Asks again, a few times, where the provider is busy or did not answer: a download of thousands of calls meets that. */
const patient = (ask: Ask): Ask => async (op, input) => {
  for (let tries = 1; ; tries++) {
    try {
      return await ask(op, input);
    } catch (err) {
      if (tries === 5 || !(err instanceof SfError) || (err.status !== 429 && err.status !== 503)) throw err;
      await new Promise((ok) => setTimeout(ok, 1000 * 2 ** (tries - 1) * (0.5 + Math.random())));
    }
  }
};

/**
 * Everything kept about a person, one JSON object a line, so it can be sent as
 * it is read however much there is. No keys, and nothing sf encrypts for its machines. The last line is {"type":"end"}: a file
 * without it was cut short. Whole transcripts are large and come only when
 * asked for. Teammates' sessions, which this person may read, are not theirs.
 */
export async function* exportLines(person: { id: string; email: string }, asks: Ask, transcripts: boolean, more: AsyncIterable<[string, object]>): AsyncGenerator<string> {
  const ask = patient(asks);
  const line = (type: string, o: object) => `${JSON.stringify({ type, ...o })}\n`;
  const rows = (op: string, input: object, name: string) => every((q) => ask(op, q), input, name);
  /** Only these fields: what is asked for may have more. */
  const only = (o: any, ...fields: string[]) => Object.fromEntries(fields.map((f) => [f, o[f] ?? null]));
  const has = async <T>(op: Promise<T>, none: T) => op.catch((err) => {
    if (err instanceof SfError && err.code === 'unsupported') return none;
    throw err;
  });

  yield line('account', { id: person.id, email: person.email, exported_at: new Date().toISOString() });
  for await (const [type, row] of more) yield line(type, row);
  for (const m of await rows('machines', { whose: 'mine', fields: ['name', 'platform', 'last_seen', 'revoked_at'] }, 'machines')) yield line('machine', only(m, 'id', 'name', 'platform', 'last_seen', 'revoked_at'));
  const trust = await has(ask('trust', {}), { browsers: [], tokens: [] });
  for (const b of trust.browsers) yield line('browser', only(b, 'name', 'created_at'));
  for (const t of trust.tokens) yield line('token', only(t, 'name', 'created_at', 'last_used_at', 'scope'));
  for (const deleted of [false, true]) {
    for (const s of await has(rows('skills', { deleted }, 'skills'), [])) {
      // By its number: a removed one is read only so.
      const { skill, versions } = await ask('skills_show', { name: s.name, version: s.version });
      yield line('skill', only(skill, 'name', 'description', 'body', 'version', 'updated_at', 'deleted_at'));
      for (const v of versions) yield line('skill_version', only((await ask('skills_show', { name: s.name, version: v.version })).skill, 'name', 'description', 'body', 'version', 'updated_at'));
    }
  }
  for (const t of (await has(ask('team', {}), { teams: [] })).teams ?? []) yield line('team', { team: t.team, roles: t.roles });

  const ids: string[] = [];
  const whole: [string, string[]][] = [];
  const fields = ['machine_id', 'agent', 'account', 'native_id', 'meta', 'created_at', 'updated_at', 'deleted_at', 'chunks'];
  for (const deleted of [false, true]) {
    for await (const some of parts((q) => ask('ls', q), { whose: 'mine', deleted, fields }, 'sessions')) {
      for (const s of some) {
        ids.push(s.id);
        if (transcripts && s.chunks != null) {
          const names = record(s.chunks);
          if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !/^[\w-]+$/.test(name))) throw new Error('Invalid transcript list');
          whole.push([s.id, names]);
        }
        yield line('session', { ...only(s, 'id', 'machine_id', 'agent', 'account', 'native_id', 'created_at', 'updated_at', 'deleted_at'), meta: record(s.meta ?? null) });
      }
    }
  }

  const said = async (id: string) => {
    const [messages, steps] = await Promise.all((['messages', 'steps'] as const).map((what) => rows('store_read', { id, what }, 'rows')));
    return messages.map((m) => line('message', { session_id: id, seq: m.seq, body: record(m.body) })).join('')
      + steps.map((m) => line('steps', { session_id: id, seq: m.seq, turn: m.turn, body: record(m.body) })).join('');
  };
  for (let i = 0; i < ids.length; i += AT_ONCE) {
    const text = (await Promise.all(ids.slice(i, i + AT_ONCE).map(said))).join('');
    if (text) yield text;
  }

  /** A file that can't be read is said so in its line; the rest still comes. */
  const file = async (session_id: string, what: 'documents' | 'transcript', name: string, max: number) => {
    try {
      const { links } = await ask('files_get', { session_id, what, names: [name] });
      if (!links[0]) throw new Error('not in the cloud');
      return { text: fileText(await linked(links[0]), max) };
    } catch (err) {
      return { error: (err as Error).message };
    }
  };
  for (const f of await has(rows('files', {}, 'files'), [])) {
    if (f.owner_id && f.owner_id !== person.id) continue;
    yield line('document', { session_id: f.session_id, path: f.path, updated_at: f.updated_at, ...(await file(f.session_id, 'documents', f.name, MAX_DOCUMENT)) });
  }
  for (const [id, names] of whole) for (const [part, name] of names.entries()) yield line('transcript', { session_id: id, part, ...(await file(id, 'transcript', name, MAX_PART)) });
  yield line('end', { transcripts });
}
