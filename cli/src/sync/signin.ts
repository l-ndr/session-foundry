/**
 * Signing machines in and out of the Supabase project: sf login (the first machine
 * makes the key, the others unlock it or are paired), the pairing codes of
 * sf trust machine, sf logout. The project itself is sf-setup's (setup/).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { listSessions } from '../catalog.js';
import { ask, askSecret, confirm } from '../prompt.js';
import { bold, dim } from '../render.js';
import { deriveKeys, newContentKey, newPairingCode, newRecoveryCode, openFromPairing, pairingSecrets, sealForPairing, unwrapKey, wrapKey, type WrappedKey } from './crypto.js';
import { deleteSecret, getSecret, setSecret } from './credstore.js';
import { machineName } from './engine.js';
import { connect, loadKeys, type Connection } from './connect.js';
import { ensureDeviceKey, MACHINE_NAME, nameTag, safeMachineName, trustedMachines } from '../remote/device.js';
import { remoteOff, remoteOn } from '../remote/switch.js';
import { installService, nativeCheck, NEEDS_NATIVE, serviceStatus, uninstallService } from './daemon.js';
import { lightFetch } from './http.js';
import { loadProject, saveProject, secureUrl, Supabase, type Fetch, type ProjectConfig } from './supabase.js';

const out = (s: string) => process.stdout.write(s + '\n');

type Project = Pick<ProjectConfig, 'site' | 'url' | 'anonKey'>;

/**
 * sf login <address>: which project that is. A website such as sessionfoundry.ai names the one it
 * is for; a Supabase project says its own publishable key, through sf-pair. So no command has a key
 * in it. Whoever names an address trusts it with their sessions: https only, and no redirect is
 * followed to another one.
 */
export async function projectAt(address: string, fetchImpl: Fetch = lightFetch): Promise<Project> {
  const full = /^https?:\/\//i.test(address) ? address : `https://${address}`;
  const at = URL.canParse(full) ? new URL(full) : undefined;
  // A code given here would end up in the shell's history, and is no address.
  if (!at || (!at.hostname.includes('.') && at.hostname !== 'localhost') || at.pathname !== '/' || at.search || at.hash) {
    throw new Error(`"${address}" is not an address, such as sessionfoundry.ai or <project-ref>.supabase.co. A code goes in when sf login asks for it.`);
  }
  secureUrl(at.href);
  const says = async (where: string): Promise<{ url?: unknown; anon_key?: unknown } | undefined> => {
    const res = await fetchImpl(new URL(where, at).href).catch((err: Error) => {
      throw new Error(`Could not reach ${at.host}: ${err.message}`);
    });
    return res.ok ? ((await res.json().catch(() => undefined)) ?? {}) : undefined;
  };
  const website = await says('/.well-known/session-foundry.json');
  const { url, anon_key: anonKey } = website ?? { ...(await says('/functions/v1/sf-pair')), url: at.origin };
  if (typeof url !== 'string' || typeof anonKey !== 'string' || !/^[\w.-]+$/.test(anonKey)) {
    throw new Error(`${at.host} is not a Session Foundry website, nor a Supabase project that is ready for this sf. Check the address; if it is your own project, run sf-setup.`);
  }
  if (isSecretKey(anonKey)) throw new Error(`${at.host} gave a secret key, which must never be on a machine. sf needs the publishable one.`);
  return { site: !website ? undefined : at.protocol === 'https:' ? at.host : at.origin, url: new URL(secureUrl(url)).origin, anonKey };
}

/** Signing in again goes back to the same address, unless another is named. */
async function projectSettings(address: string | undefined): Promise<ProjectConfig> {
  const saved = loadProject();
  const to = address ?? saved?.site ?? (saved ? undefined : await ask('Address (sessionfoundry.ai, or <project-ref>.supabase.co for a project of your own; none yet? Press Ctrl-C and run sf-setup):'));
  return to === undefined ? saved! : { ...saved, ...(await projectAt(to)) };
}

/** A key that must never be stored on a machine, whoever passes it. */
export function isSecretKey(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true;
  try {
    return JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role === 'service_role';
  } catch {
    return false;
  }
}

/** Signs in by email. The first time it makes the account, which the database allows only for the emails it lists (sf_guard_signup). */
async function signIn(sb: Supabase, email: string) {
  try {
    await sb.sendCode(email);
  } catch (err) {
    if (!isSignUpRefused(err)) throw err;
    throw new Error(`${email} has no account in this project and may not make one. Check the address; to let it in, the project's owner runs sf-setup --email ${email}, or invites it to a team.`);
  }
  out(dim('If the email has a link instead of a code, copy the link (right-click, Copy Link) and paste it here.'));
  const answer = (await ask(`Enter the code or link Supabase emailed to ${email}:`)).trim();
  if (/^https?:\/\//i.test(answer)) await sb.verifyLink(answer);
  else await sb.verifyCode(email, answer.replace(/\s/g, ''));
}

/**
 * A machine's id belongs to one person in one project. Signed in to another
 * project, or as someone else, this is a new machine there: with the old id, the
 * upload would take every session for one that is up already.
 */
export function signedInAs(before: ProjectConfig | undefined, now: ProjectConfig): ProjectConfig {
  const same = !before || (before.url === now.url && (!before.email || before.email.toLowerCase() === now.email?.toLowerCase()));
  return same ? now : { ...now, machineId: undefined, loginAt: undefined };
}

/** Puts this machine's row in the project, and gives its settings back with the id and the name it has there. */
export async function registerMachine(sb: Supabase, cfg: ProjectConfig): Promise<ProjectConfig> {
  let machineId = cfg.machineId ?? randomUUID();
  // Whatever name was saved here, the one that goes up is within the rule (MACHINE_NAME): the database takes no other.
  const name = cfg.machineName ? safeMachineName(cfg.machineName) : machineName();
  const row = () => ({ id: machineId, name, platform: `${process.platform}-${process.arch}`, last_seen: new Date().toISOString() });
  try {
    await sb.upsert('sf_machines', row());
  } catch (err) {
    if (!/revoked/i.test((err as Error).message)) throw err;
    // This machine was revoked earlier; signing in again registers it afresh: a new id, and new
    // keys with it, since the database lets no other row have a revoked machine's key.
    machineId = randomUUID();
    deleteSecret('device-key');
    deleteSecret('seal-key');
    await sb.upsert('sf_machines', row());
  }
  return { ...cfg, machineId, machineName: name };
}

/** The key, locked with the recovery code. */
type Keyring = { by_recovery: WrappedKey };

/** Recovery codes are compared without case, spaces or dashes, so any way of typing one works. */
export function normalizeRecovery(code: string): string {
  const raw = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw.replace(/(.{5})(?=.)/g, '$1-');
}

/** Supabase's answers when the database turned a new account away, or sign-up is off. */
export const isSignUpRefused = (err: unknown) => /sign-up is closed|database error saving new user|signups? not allowed/i.test((err as Error)?.message ?? '');

/**
 * The first machine makes the key that encrypts and signs remote control.
 * Session content itself is stored readable, after redaction, so Supabase can search it.
 */
async function createKey(sb: Supabase): Promise<Buffer> {
  // Machines without a key are not a new account: someone removed it, and a new one would cut them off.
  // Chats saved from an app are on a machine called web, which has no key and needs none.
  if ((await sb.select('sf_machines', `select=id&owner_id=eq.${await sb.userId()}&platform=neq.web&limit=1`)).length) {
    throw new Error("Your machines are in this project but their key is gone, so someone changed the project. Restore its database from a backup, or set up a new project with sf-setup.");
  }
  out('');
  out('This is your first machine.');
  out('Session content is redacted on your machines and stored readable, so Supabase can search it.');
  out('Commands between your machines are encrypted and signed with a key that only they have.');
  const key = newContentKey();
  const code = newRecoveryCode();
  const mine = wrapKey(key, normalizeRecovery(code));
  await sb.insert('sf_keyring', { by_recovery: mine });
  // Set up at the same moment on two machines, the first key there is the one.
  const [ring] = await sb.select<Keyring>('sf_keyring', 'select=by_recovery').catch((err) => {
    showRecovery(code); // the key is saved, and nothing shows this again
    throw err;
  });
  if (ring && ring.by_recovery.wrapped !== mine.wrapped) {
    out('Another machine of yours made its key first, so this one uses that.');
    return unlock(ring);
  }
  showRecovery(code);
  await ask('Press Enter once it is saved.');
  return key;
}

function showRecovery(code: string) {
  out('');
  out(bold(`Recovery code: ${code}`));
  out('Save it in your password manager. It lets a new machine in when you have none at hand to make a code.');
}

/** sf trust recovery: a new recovery code. The old one works until the person has saved this one. */
export async function newRecovery(conn: Connection): Promise<void> {
  const code = newRecoveryCode();
  showRecovery(code);
  out('Until you go on, the old one still works.');
  await ask('Press Enter once it is saved.');
  // by_passphrase: what an sf before 0.4 locked the key with too. It goes with the old code.
  const locked = wrapKey(Buffer.from(getSecret('content-key')!, 'base64'), normalizeRecovery(code));
  await conn.sb.update('sf_keyring', `owner_id=eq.${await conn.sb.userId()}`, { by_recovery: locked, by_passphrase: null, rotated_at: new Date().toISOString() });
  out('Done: only the new code works now.');
}

/**
 * sf trust machine: a one-time code for a new machine, good for 10 minutes.
 * The code itself stays on this machine and on the screen; Supabase gets the
 * values made from it (pairingSecrets), and the content key sealed for it.
 */
export async function createPairing(fetchImpl?: Fetch): Promise<{ code: string; expiresAt: string }> {
  const conn = connect(fetchImpl);
  if (!conn) throw new Error('This machine is not signed in. Run sf login here first.');
  return openPairing(conn, Buffer.from(getSecret('content-key')!, 'base64'));
}

/**
 * sf login --web: a link that signs the web app on this computer in, once,
 * without an emailed code (Supabase's own mail sends only a few an hour). It is
 * a pairing that this machine makes and spends itself, so the browser gets a
 * session of its own. What goes up in the key's place is random: the browser
 * gets no key. Only for this computer: whoever opens the link is signed in.
 */
export async function webLink(address: string, fetchImpl?: Fetch): Promise<string> {
  const to = URL.canParse(address) ? new URL('/auth/callback', address) : undefined;
  if (to?.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(to.hostname)) throw new Error('--web is for the web app on this computer, such as http://127.0.0.1:3000.');
  const conn = connect(fetchImpl);
  if (!conn) throw new Error('This machine is not signed in. Run sf login here first.');
  const { id, auth } = pairingSecrets((await openPairing(conn, randomBytes(32))).code);
  const claim = await conn.sb.pairClaim(id, auth);
  to.search = new URLSearchParams({ token_hash: claim.token_hash, type: claim.type }).toString();
  return to.href;
}

async function openPairing(conn: Connection, key: Buffer): Promise<{ code: string; expiresAt: string }> {
  const code = newPairingCode();
  const { id, auth, wrap } = pairingSecrets(code);
  // Every argument by name, so a project whose function takes fewer says that it is older (isBehind in supabase.ts).
  const expiresAt = await conn.sb.rpc<string>('sf_pair_create', {
    p_id: id,
    p_auth_hash: createHash('sha256').update(auth).digest('hex'),
    p_wrapped_key: sealForPairing(key, wrap),
    p_machine: conn.cfg.machineId,
    p_browser: null,
    p_browser_sig: null,
  });
  return { code, expiresAt };
}

/**
 * Signs in with a pairing code. Returns the owner's email and the content key,
 * once it is checked against the machine that made the code: that machine's
 * published key carries a tag only the real content key makes. A code from the
 * web app brings no key.
 */
export async function pairIn(sb: Supabase, code: string): Promise<{ email: string; key?: Buffer }> {
  const { id, auth, wrap } = pairingSecrets(code);
  let claim;
  try {
    claim = await sb.pairClaim(id, auth);
  } catch (err) {
    throw new Error(((err as Error).message ?? '').replace(/^Supabase POST \/functions\/v1\/sf-pair: /, '') || 'Pairing failed.');
  }
  await sb.verifyTokenHash(claim.token_hash, claim.type);
  if (!claim.wrapped_key || !claim.machine_id) return { email: claim.email };
  const key = openFromPairing(claim.wrapped_key, wrap);
  if (!(await trustedMachines(sb, deriveKeys(key))).has(claim.machine_id)) {
    out(dim('Could not check the key from the other machine, so it was not used.'));
    return { email: claim.email };
  }
  return { email: claim.email, key };
}

/**
 * sf login: sign in with a one-time code (sf trust machine, the web app or sf-setup), or, in a
 * project of one's own, with an emailed one. A code from sf trust machine brings the key for remote
 * control; otherwise the first machine makes it, and the next ones open it with the recovery code.
 * Through a website it is always a code, never an email: whoever has the website can make one.
 */
export async function login(opts: { address?: string; email?: string }) {
  if (!process.stdin.isTTY) {
    throw new Error(`sf login asks for a code that only the user types. For them to run in their own terminal: ${['sf login', opts.address, opts.email && `--email ${opts.email}`].filter(Boolean).join(' ')}`);
  }
  const before = loadProject();
  let cfg = await projectSettings(opts.address);
  const sb = new Supabase(cfg);
  let email: string;
  let paired: Buffer | undefined;
  if (cfg.site && opts.email) throw new Error(`Through ${cfg.site} you sign in with a code from its Add a machine page, not by email. Run: sf login ${cfg.site}`);
  const code = cfg.site
    ? await ask(`Code from Add a machine on ${cfg.site}, or from "sf trust machine" on a machine that is in:`)
    : opts.email ? '' : (await ask('Code from sf-setup, from "sf trust machine" on a machine that is in, or from Add a machine in your web app (or press Enter to sign in by email):')).trim();
  if (code || cfg.site) {
    const r = await pairIn(sb, code);
    email = r.email;
    paired = r.key;
    out(`That code is for ${email}. If this is not your account, press Ctrl-C.`);
  } else {
    email = opts.email ?? cfg.email ?? (await ask('Email:'));
    await signIn(sb, email);
  }
  const key = paired ?? (await projectKey(sb));
  cfg = await registerMachine(sb, signedInAs(before, { ...cfg, email }));
  sb.saveSession();
  setSecret('content-key', key.toString('base64'));
  saveProject({ ...cfg, loginAt: cfg.loginAt ?? new Date().toISOString() });
  out(`Signed in as ${email}. This machine is "${cfg.machineName}".`);
  const left = [await offerRemote(sb, { machineId: cfg.machineId!, machineName: cfg.machineName }), afterLogin(moved(before, cfg))].filter(Boolean);
  if (left.length) out(`\nLeft for you:\n${left.map((l) => `  - ${l}`).join('\n')}`);
  out(dim('\nsf doctor checks this machine at any time.'));
}

/** Whether what runs in the background still waits for the commands of a project, or of a machine there, that this no longer is. */
export const moved = (before: ProjectConfig | undefined, now: ProjectConfig) => Boolean(before?.machineId && (before.url !== now.url || before.machineId !== now.machineId));

/** The key your machines share: made by the first one, opened by the others. */
export async function projectKey(sb: Supabase): Promise<Buffer> {
  const [ring] = await sb.select<Keyring>('sf_keyring', 'select=by_recovery');
  return ring ? unlock(ring) : createKey(sb);
}

/** The content key, once the recovery code opens it: three tries. */
async function unlock(ring: Keyring): Promise<Buffer> {
  out(dim('This code brings no key for remote control. At a machine that is in? Press Ctrl-C and use a code from sf trust machine there: it does, and so needs no recovery code.'));
  for (let tries = 1; ; tries++) {
    try {
      return unwrapKey(ring.by_recovery, normalizeRecovery(await askSecret('Recovery code (sf trust recovery, on a machine that is in, makes a new one):')));
    } catch (err) {
      if (tries >= 3) throw err;
      out("That recovery code doesn't open it, try again.");
    }
  }
}

/** The one question: may the person's other machines and agents use sf here. The signing key and the name go up either way. Returns what is left for the person. */
async function offerRemote(sb: Supabase, me: { machineId: string; machineName?: string }): Promise<string | undefined> {
  const keys = loadKeys()!;
  // Every machine gets a key so it can send; accepting commands is a separate choice.
  await ensureDeviceKey(sb, keys, me);
  out('');
  const yes = await confirm('May your other machines and your agents use sf here? They can then start sessions, and message and approve those here, also ones open in a terminal. It adds sf\'s skill and hooks to Claude Code and Codex; sf remote off undoes it. (Updates and agent sign-ins from your machines come either way.)', true);
  try {
    if (!yes) return void out(await remoteOff());
    const { said, left } = remoteOn();
    out(said);
    return left;
  } catch (err) {
    return `Remote control is not on yet: ${(err as Error).message}. Then run sf remote on.`;
  }
}

/**
 * Signing in is what syncing needs, so it starts here; what stops it is never fatal. Returns what is left for the person.
 * One that runs reads the project only when it starts (listen.rs), so after a move it is taken
 * out first, which ends it. Otherwise it is left alone: a session it hosts would end with it.
 */
export function startSync(afterMove: boolean): string | undefined {
  if (afterMove) uninstallService();
  else if (serviceStatus().running) return;
  if (!nativeCheck()) return `Not syncing yet: ${NEEDS_NATIVE}`;
  try {
    out(installService());
    out('This machine now syncs in the background (sf sync off ends it).');
    if (process.platform === 'darwin') return `If you keep code in Documents, Desktop, Downloads or iCloud: allow ${nativeCheck()} in System Settings > Privacy & Security > Full Disk Access. Sessions there wait until then.`;
  } catch (err) {
    return `Not syncing yet: ${(err as Error).message}`;
  }
}

/** Shows what is already on this machine, and starts syncing it. */
function afterLogin(afterMove: boolean): string | undefined {
  const entries = listSessions();
  const byAcct = new Map<string, number>();
  for (const e of entries) byAcct.set(`${e.agent}/${e.account}`, (byAcct.get(`${e.agent}/${e.account}`) ?? 0) + 1);
  out('');
  if (!entries.length) {
    out('No existing sessions found on this machine. New ones upload as they happen.');
  } else {
    out(`Found ${entries.length} sessions on this machine:`);
    for (const [k, n] of byAcct) out(`  ${k.padEnd(28)} ${n}`);
    const oldest = entries[entries.length - 1]?.updatedAt?.slice(0, 10);
    out(dim(`  newest ${entries[0].updatedAt.slice(0, 10)}, oldest ${oldest}. They upload newest first, redacted.`));
  }
  out('');
  return startSync(afterMove);
}

/**
 * sf logout: this machine as it was before sf login, but for sf itself. What fails is said and
 * keeps nothing else from going, the keys least of all.
 */
export async function logout() {
  const left: string[] = [];
  const undo = async (what: string, how: () => unknown) => {
    try {
      await how();
    } catch (err) {
      left.push(`${what}: ${(err as Error).message}`);
    }
  };
  await undo('Remote control', async () => {
    const said = (await remoteOff()).split('\n').slice(1); // its first line says that it is off
    if (said.length) throw new Error(said.join(' '));
  });
  const cfg = loadProject();
  if (cfg) {
    try {
      await new Supabase(cfg).signOut();
    } catch {
      /* offline: still forget local secrets */
    }
  }
  deleteSecret('refresh-token');
  deleteSecret('access-token');
  deleteSecret('content-key');
  deleteSecret('device-key');
  deleteSecret('seal-key');
  if (cfg) saveProject(cfg); // an sf sync on that stays open looks again when this file changes
  // Last: run in a session that the service hosts, this ends with it.
  await undo('Background sync', uninstallService);
  out("Signed out on this machine and removed its keys. Background sync and remote control are off, and sf's hooks and skill are out of Claude Code and Codex. Your history stays in Supabase.");
  if (left.length) {
    out(`Not everything could be undone:\n${left.map((l) => `  ${l}`).join('\n')}`);
    process.exitCode = 1;
  }
}

/** sf machines rename: the new name goes up with this machine's tag on it, so the others take it. */
export async function setDeviceName(conn: Connection, name: string) {
  if (!MACHINE_NAME.test(name)) throw new Error(`A machine's name is 1 to 63 letters, digits, dots, dashes or underscores. For example: sf machines rename ${safeMachineName(name)}`);
  await conn.sb.update('sf_machines', `id=eq.${conn.cfg.machineId}`, { name, name_tag: nameTag(conn.keys, conn.cfg.machineId, name) });
  saveProject({ ...conn.cfg, machineName: name });
}
