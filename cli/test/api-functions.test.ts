import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { contract } from '../../api/test/contract.js';
import { openDb } from '../../providers/local/src/db.js';
import { functionsProvider, inPglite, type Database } from './api-functions.js';
import { NEW_PROJECT, STAND_INS, startPg } from './pg.js';

/** The contract, answered by what sf puts in a Supabase project (sf-api and the database functions): in a real Postgres where there is one, as a new project and as one from before Supabase stopped granting new tables to its roles, and in the one inside Node (the local provider's). */

for (const [kind, standIns] of [['a new project', NEW_PROJECT], ['an older one', STAND_INS]]) {
  const { pg } = startPg(standIns);
  if (!pg) break;
  after(() => pg.stop());
  const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const db: Database = {
    sql: async (text, role) => pg.sql(role ? `set role ${role};\n${text}` : text),
    async call(fn, body, claims, headers) {
      const got = pg.tryAs(String(claims.sub), `select set_config('request.headers', ${lit(JSON.stringify(headers))}, true) \\g /dev/null\nselect ${fn.startsWith('sf_api_') ? `public.${fn}(${lit(body)}::jsonb)::text` : `to_json(public.${fn}())::text`};\nselect current_setting('response.status', true)`, claims);
      if (got.error === undefined) return { out: got.out.split('\n')[0], status: got.out.split('\n')[1] };
      return { message: /^.*?ERROR: {2}(.*)$/m.exec(got.error)?.[1] ?? got.error, detail: /^DETAIL: {2}(.*)$/m.exec(got.error)?.[1] };
    },
  };
  contract(`Supabase, in Postgres, ${kind}`, () => functionsProvider(db));
}

contract('Supabase, in PGlite', async () => {
  const db = await openDb();
  const provider = await functionsProvider(inPglite(db));
  return { ...provider, close: async () => (await provider.close?.(), await db.close()) };
});
