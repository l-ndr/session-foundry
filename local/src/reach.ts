/**
 * How another command gets to a running sf local: sf mcp --local, and each
 * command it runs, use sf local's own state folder, so they do what they always
 * do, but with its database in the place of a Supabase project.
 */
import path from 'node:path';
import { connect, type Connection } from '../../cli/src/sync/connect.js';
import { makeStateDir, sfStateDir } from '../../cli/src/util.js';

/**
 * From here on, everything sf reads and writes in this process, and in those it starts, is sf local's.
 * SF_LOCAL keeps where this machine's own state is, for what the two share: the trash, and the
 * environment that agents get (envWith in util.ts). Returns sf local's folder.
 */
export function enter(): string {
  const own = sfStateDir();
  const root = path.join(own, 'local');
  Object.assign(process.env, { SF_LOCAL: own, SF_STATE_DIR: path.join(root, 'sf'), SF_CREDSTORE: 'file' });
  delete process.env.SF_SUPABASE_URL;
  delete process.env.SF_SUPABASE_ANON_KEY;
  makeStateDir();
  return root;
}

/** The connection to sf local, read again each time, since it may have started since on another port. */
export async function reach(): Promise<Connection> {
  const conn = connect();
  // Any answer will do. Something else on that port gives one too, and then the request itself fails.
  if (!conn || !(await fetch(conn.cfg.url).then(() => true, () => false))) throw new Error('sf local is not running. Start it in a terminal of its own: sf local');
  return conn;
}
