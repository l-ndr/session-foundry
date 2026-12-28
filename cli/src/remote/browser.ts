import { createHash, randomUUID } from 'node:crypto';
import type { Connection } from '../sync/connect.js';
import { browserPairingSecrets, newPairingCode, open, seal, sign, type Keys } from '../sync/crypto.js';
import type { Supabase } from '../sync/supabase.js';
import { ensureDeviceKey, signWith, verifyWith, type TrustedMachine } from './device.js';
import { checkTimes, Rejected, type Command, type CommandEnvelope, type CommandRow, type LiveEvent, type LiveRow, type SeenIds } from './protocol.js';

/**
 * Sessions opened from the web app. A browser never gets the content key.
 * `sf trust browser` gives it a key of its own instead, made from the
 * content key and the browser's id, so every machine of yours can make it
 * again and none has to store it. The key travels once, wrapped with a code
 * that you carry from the terminal to the page (as for a new machine,
 * signin.ts). Only that browser and your machines can encrypt with it, so its
 * commands and their answers carry no signatures.
 *
 * The machine that makes the code vouches for the browser: it signs the
 * browser's id with its device key, and the signature stays on the browser's
 * row (sf_browsers). A machine takes a browser's command only while a machine
 * it trusts vouches for that browser. So the content key and a Supabase
 * sign-in are not enough to let one in, and a browser goes with the machine
 * that let it in when that one is revoked. Removing a browser is final: its
 * row stays, marked (removed_at), so its id can't be let in again.
 *
 * web/lib/wire.ts is the browser's side of the same formats.
 *
 * An app the user connects to sf-api (the Claude app) is let in the same way, by
 * `sf trust app`, as a row and a key of its own. What it asks is one of the
 * user's sessions' tools (APP_TOOLS), and only the machine that made its code takes
 * that: it runs the command itself, as sf mcp there would. Its code, its key and the
 * signature for it are of another kind than a browser's, so neither passes for the
 * other. sf-api has the app's side: it keeps the key locked with the app's token.
 */

/**
 * What a browser may ask: a session's screen, the attach lease that goes with it, a message to a session that has
 * no screen, and to sign an agent's account in again: which accounts there are, the sign-in, and Claude's code for it.
 */
const BROWSER_KINDS: ReadonlySet<Command['kind']> = new Set(['screen', 'attach', 'send', 'accounts', 'login', 'login-code']);

/** `app`: an app's key, in place of a browser's. */
export const browserKey = (keys: Keys, id: string, app = false): Buffer => Buffer.from(sign(keys, `sf-${app ? 'app' : 'browser'}-v1:${id}`), 'base64url');

/** What a machine signs to let a browser (or an app) in: its own id and the browser's, so the signature is good for nothing else. */
const letInSigned = (machine: string, browser: string, app = false) => `sf-letin-${app ? 'app-' : ''}v1|${machine}|${browser}`;

const commandAad = (r: CommandRow) => `sf-bcmd-v1:${r.id}:${r.sender_browser}:${r.target_machine}`;
const resultAad = (r: CommandRow, status: string) => `sf-bresult-v1:${r.id}:${r.target_machine}:${status}`;
const eventAad = (r: Pick<LiveRow, 'id' | 'session_id' | 'machine_id'>) => `sf-blive-v1:${r.id}:${r.session_id}:${r.machine_id}`;

/** Opens a browser's (or an app's) command to `self`; throws Rejected for anything that must not run. */
export function openBrowserCommand(keys: Keys, self: string, row: CommandRow, seen: SeenIds, app = false, now = Date.now()): CommandEnvelope {
  if (row.target_machine !== self) throw new Rejected('addressed to another machine');
  if (seen.has(row.id)) throw new Rejected('already handled');
  let env: CommandEnvelope;
  try {
    env = JSON.parse(open(browserKey(keys, row.sender_browser!, app), Buffer.from(row.body, 'base64'), commandAad(row)).toString('utf8'));
  } catch {
    // Not recorded as handled (service.ts): anyone with the sign-in can write a row like this.
    throw new Rejected('bad signature: not encrypted with that browser\'s key');
  }
  checkTimes(env, now);
  const c = env.command;
  if (app) {
    if (c.kind !== 'tool') throw new Rejected(`an app can't send ${c.kind}`);
    return env;
  }
  // Codex's own protocol (mode codex) is for another sf; a page shows a terminal.
  if (!BROWSER_KINDS.has(c.kind) || (c.kind === 'screen' && c.mode !== 'pty')) throw new Rejected(`a browser can't send ${c.kind}`);
  if (c.kind === 'login' && c.add) throw new Rejected("a browser can't add an account (sf accounts login --add)");
  return env;
}

export function sealBrowserResult(keys: Keys, row: CommandRow, status: string, message: string, app = false) {
  const result = seal(browserKey(keys, row.sender_browser!, app), Buffer.from(message), resultAad(row, status)).toString('base64');
  return { status, result, updated_at: new Date().toISOString() };
}

/** How a sign-in a browser started ended, for that browser alone to read. */
export function sealBrowserEvent(keys: Keys, browser: string, machine: string, session: string, ev: LiveEvent): LiveRow {
  const row = { id: randomUUID(), session_id: session, machine_id: machine };
  return { ...row, body: seal(browserKey(keys, browser), Buffer.from(JSON.stringify(ev)), eventAad(row)).toString('base64'), sig: '' };
}

/**
 * The names the web app gives browsers (browserName in web/lib/live.ts). Nothing vouches for a name, and it is
 * read to agents with the browser's messages, so one of another shape isn't passed on.
 */
const NAME = /^[A-Za-z]{1,20}( on [A-Za-z]{1,20})?$/;

/** What a machine in `trusted` let in under this id, if one did: its signature is for a browser or for an app, never both. */
export function vouchedFor(trusted: Map<string, TrustedMachine>, id: string, machine: string, sig: string): 'browser' | 'app' | undefined {
  const by = trusted.get(machine);
  return by && (['browser', 'app'] as const).find((kind) => verifyWith(by.publicKey, letInSigned(by.id, id, kind === 'app'), sig));
}

/**
 * Who a browser or an app that is let in is: not removed, and vouched for by a machine in `trusted`
 * (trustedMachines). An app has `app`, the machine that let it in, the only one it may ask.
 */
export async function letInBy(sb: Supabase, trusted: Map<string, TrustedMachine>, id: string): Promise<{ name: string; app?: string }> {
  const [row] = await sb.select<{ name: string; machine_id: string; sig: string }>('sf_browsers', `select=name,machine_id,sig&id=eq.${id}&removed_at=is.null`);
  if (!row) throw new Rejected('that browser was removed');
  const named = NAME.test(row.name) ? row.name : undefined;
  const kind = vouchedFor(trusted, id, row.machine_id, row.sig);
  if (kind === 'app') return { name: named ?? 'an app', app: row.machine_id };
  if (!kind) {
    throw new Rejected('no machine of yours vouches for that browser now: remove it in Settings, then let it in again (sf trust browser)');
  }
  return { name: named ?? 'a browser' };
}

/** sf trust browser (`app`: sf trust app): a one-time code for the web app (or for the page that connects an app), good for 10 minutes. */
export async function createBrowserPairing(conn: Pick<Connection, 'sb' | 'keys' | 'cfg'>, app = false): Promise<{ code: string; expiresAt: string }> {
  const dk = await ensureDeviceKey(conn.sb, conn.keys, conn.cfg);
  const browser = randomUUID();
  const code = newPairingCode();
  const { id, auth, wrap } = browserPairingSecrets(code, app);
  const expiresAt = await conn.sb.rpc<string>('sf_pair_create', {
    p_id: id,
    p_auth_hash: createHash('sha256').update(auth).digest('hex'),
    p_wrapped_key: seal(wrap, browserKey(conn.keys, browser, app), `sf-browser-key:${browser}`).toString('base64'),
    p_machine: conn.cfg.machineId,
    p_browser: browser,
    p_browser_sig: signWith(dk, letInSigned(conn.cfg.machineId, browser, app)),
  });
  return { code, expiresAt };
}
