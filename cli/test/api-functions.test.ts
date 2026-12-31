import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { contract } from '../../api/test/contract.js';
import { openDb } from '../../local/src/db.js';
import { functionsProvider, inPglite, type Database } from './api-functions.js';
import { startPg } from './pg.js';

/** The contract, answered by what sf puts in a Supabase project (sf-api and the database functions): in a real Postgres where there is one, and in the one inside Node (sf local's). */

const { pg } = startPg();
if (pg) {
  after(() => pg.stop());
  const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const db: Database = {
    sql: async (text) => pg.sql(text),
    async call(fn, body, claims, headers) {
      const got = pg.tryAs(String(claims.sub), `select set_config('request.headers', ${lit(JSON.stringify(headers))}, true) \\g /dev/null\nselect ${fn.startsWith('sf_api_') ? `public.${fn}(${lit(body)}::jsonb)::text` : `to_json(public.${fn}())::text`};\nselect current_setting('response.status', true)`, claims);
      if (got.error === undefined) return { out: got.out.split('\n')[0], status: got.out.split('\n')[1] };
      return { message: /^.*?ERROR: {2}(.*)$/m.exec(got.error)?.[1] ?? got.error, detail: /^DETAIL: {2}(.*)$/m.exec(got.error)?.[1] };
    },
  };
  contract('Supabase, in Postgres', () => functionsProvider(db));
}

contract('Supabase, in PGlite', async () => {
  const db = await openDb(fileURLToPath(import.meta.url));
  const provider = await functionsProvider(inPglite(db));
  return { ...provider, close: async () => (await provider.close?.(), await db.close()) };
});
