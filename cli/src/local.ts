/**
 * A provider on this computer alone, for its sessions and nobody else's: what such a provider uses of sf
 * (session-foundry/provider), and how sf mcp --local, with each command it runs, gets to the one that is running.
 * All of them use a state folder of its own in sf's, so they do what they always do and know nothing
 * of the provider this machine may sync with.
 */
import path from 'node:path';
import type { SignIn } from '../../api/types.js';
import type { Machine } from './remote/here.js';
import { saveSignIn } from './sync/api.js';
import { connect, type Connection } from './sync/connect.js';
import { NEEDS_NATIVE, nativeCheck } from './sync/daemon.js';
import { lock } from './sync/engine.js';
import { saveProvider, type ProviderConfig } from './sync/provider.js';
import { makeStateDir, sfStateDir } from './util.js';

export type { Machine };

/**
 * From here on, everything sf reads and writes in this process, and in those it starts, is in that folder, which it returns.
 * SF_LOCAL keeps where this machine's own state is, for what the two share: the trash, and the
 * environment that agents get (envWith in util.ts).
 */
export function enter(): string {
  const own = sfStateDir();
  const root = path.join(own, 'local');
  Object.assign(process.env, { SF_LOCAL: own, SF_STATE_DIR: path.join(root, 'sf'), SF_CREDSTORE: 'file' });
  delete process.env.SF_PROVIDER;
  makeStateDir();
  return root;
}

/** Keeps a second one from starting, and says now if it could not work; gives what lets go. Undefined where one runs already. */
export function hold(): (() => void) | undefined {
  if (!nativeCheck()) throw new Error(NEEDS_NATIVE);
  try {
    return lock('local.lock');
  } catch {
    return undefined;
  }
}

/** Signs this computer in to the provider, as sf login does with one elsewhere. */
export function join(cfg: ProviderConfig, signIn: SignIn): void {
  saveProvider(cfg);
  saveSignIn(signIn);
}

/** This computer as that provider's one machine. Loaded only now: what it says and where it looks depends on enter. */
export const machine = async (o: Parameters<typeof import('./remote/here.js').machine>[0]): Promise<Machine> => (await import('./remote/here.js')).machine(o);

/** The connection to the one that runs, read again each time, since it may have started since on another port. */
export async function reach(): Promise<Connection> {
  const conn = connect();
  // Any answer will do. Something else on that port gives one too, and then the request itself fails.
  if (!conn || !(await fetch(conn.cfg.address).then(() => true, () => false))) throw new Error('Nothing serves the sessions of this computer. Start it in a terminal of its own: sf setup --provider local');
  return conn;
}
