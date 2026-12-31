/**
 * Signing machines in and out of a provider: sf login (the first machine
 * makes the key, the others unlock it or are paired), the pairing codes of
 * sf trust machine, sf logout. Setting a provider up is its own program's work.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { listSessions } from '../catalog.js';
import { ask, askSecret, confirm } from '../prompt.js';
import { bold, dim } from '../render.js';
import { deriveKeys, newContentKey, newPairingCode, newRecoveryCode, openFromPairing, pairingRow, pairingSecrets, sealForPairing, unwrapKey, wrapKey, type WrappedKey } from './crypto.js';
import { deleteSecret, getSecret, setSecret } from './credstore.js';
import { machineName } from './engine.js';
import { loadKeys, type Connection } from './connect.js';
import { ensureDeviceKey, MACHINE_NAME, nameTag, safeMachineName, trustedMachines } from '../remote/device.js';
import { remoteOff, remoteOn } from '../remote/switch.js';
import { installService, nativeCheck, NEEDS_NATIVE, serviceStatus, uninstallService } from './daemon.js';
import { Api, ApiError, refused } from './api.js';
import { loadProvider, providerAt, saveProvider, type ProviderConfig } from './provider.js';

const out = (s: string) => process.stdout.write(s + '\n');

/** Signing in again goes back to the same address, unless another is named. */
async function settings(address: string | undefined): Promise<ProviderConfig> {
  const saved = loadProvider();
  const to = address ?? saved?.site ?? (saved ? undefined : await ask('Address (sessionfoundry.ai, or that of a provider of your own):'));
  return to === undefined ? saved! : { ...saved, ...(await providerAt(to)) };
}

/** Signs in by email. The first time it makes the account, which the provider allows only for some emails. */
async function signIn(api: Api, email: string) {
  await api.step('login_start', { email });
  out(dim('If the email has a link instead of a code, copy the link (right-click, Copy Link) and paste it here.'));
  api.signedIn(await api.step('login_finish', { email, code: (await ask(`Enter the code or link emailed to ${email}:`)).trim() }));
}

/**
 * A machine's id belongs to one person at one provider. Signed in to another
 * one, or as someone else, this is a new machine there: with the old id, the
 * upload would take every session for one that is up already.
 */
export function signedInAs(before: ProviderConfig | undefined, now: ProviderConfig): ProviderConfig {
  const same = !before || (before.address === now.address && (!before.email || before.email.toLowerCase() === now.email?.toLowerCase()));
  return same ? now : { ...now, machineId: undefined, loginAt: undefined };
}

/** Registers this machine with the provider, and gives its settings back with the id and the name it has there. */
export async function registerMachine(api: Api, cfg: ProviderConfig): Promise<ProviderConfig> {
  let machineId = cfg.machineId ?? randomUUID();
  // Whatever name was saved here, the one that goes up is within the rule (MACHINE_NAME): providers take no other.
  const name = cfg.machineName ? safeMachineName(cfg.machineName) : machineName();
  const save = () => api.call('machines_save', { id: machineId, name, platform: `${process.platform}-${process.arch}` });
  try {
    await save();
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'denied') throw err;
    // This machine was revoked earlier; signing in again registers it afresh: a new id, and new
    // keys with it, since no other machine may have a revoked one's key.
    machineId = randomUUID();
    deleteSecret('device-key');
    deleteSecret('seal-key');
    await save();
  }
  return { ...cfg, machineId, machineName: name };
}

/** Recovery codes are compared without case, spaces or dashes, so any way of typing one works. */
export function normalizeRecovery(code: string): string {
  const raw = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw.replace(/(.{5})(?=.)/g, '$1-');
}

/**
 * The first machine makes the key that encrypts and signs remote control.
 * Session content itself is stored readable, after redaction, so the provider can search it.
 */
async function createKey(api: Api): Promise<Buffer> {
  // Machines without a key are not a new account: someone removed it, and a new one would cut them off.
  // Chats saved from an app are on a machine called web, which has no key and needs none.
  if ((await api.all('machines', { fields: ['platform'] })).some((m) => m.platform !== 'web')) {
    throw new Error(`Your machines are at ${api.host} but their key is gone, so someone changed what it keeps. Restore that from a backup, or sign in to a new provider.`);
  }
  out('');
  out('This is your first machine.');
  out('Session content is redacted on your machines and stored readable, so it can be searched.');
  out('Commands between your machines are encrypted and signed with a key that only they have.');
  const key = newContentKey();
  const code = newRecoveryCode();
  try {
    await api.call('keyring_save', { by_recovery: { ...wrapKey(key, normalizeRecovery(code)) } });
  } catch (err) {
    // Set up at the same moment on two machines, the first key there is the one.
    if (err instanceof ApiError && err.code === 'conflict') {
      out('Another machine of yours made its key first, so this one uses that.');
      return providerKey(api);
    }
    // Without an answer the key may be saved all the same, and nothing shows this again.
    if (!refused(err)) showRecovery(code);
    throw err;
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
  const { keyring } = await conn.api.call('keyring_show', {});
  const locked = { ...wrapKey(Buffer.from(getSecret('content-key')!, 'base64'), normalizeRecovery(code)) };
  await conn.api.call('keyring_save', { by_recovery: locked, revision: keyring?.revision });
  out('Done: only the new code works now.');
}

/**
 * sf trust machine: a one-time code for a new machine, good for 10 minutes.
 * The code itself stays on this machine and on the screen; the provider gets the
 * values made from it (pairingSecrets), and the content key sealed for it.
 */
export async function createPairing(conn: Connection, key = Buffer.from(getSecret('content-key')!, 'base64')): Promise<{ code: string; expiresAt: string }> {
  const code = newPairingCode();
  const secrets = pairingSecrets(code);
  const { expires } = await conn.api.call('pair_create', { ...pairingRow(secrets), wrapped_key: sealForPairing(key, secrets.wrap), machine: conn.cfg.machineId });
  return { code, expiresAt: expires };
}

/**
 * sf login --web: a link that signs the web app on this computer in, once,
 * without an emailed code. It is
 * a pairing that this machine makes and spends itself, so the browser gets a
 * session of its own. What goes up in the key's place is random: the browser
 * gets no key. Only for this computer: whoever opens the link is signed in.
 */
export async function webLink(conn: Connection, address: string): Promise<string> {
  const to = URL.canParse(address) ? new URL('/auth/callback', address) : undefined;
  if (to?.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(to.hostname)) throw new Error('--web is for the web app on this computer, such as http://127.0.0.1:3000.');
  const { id, auth } = pairingSecrets((await createPairing(conn, randomBytes(32))).code);
  const { ticket } = await conn.api.step('pair_claim', { id, auth });
  to.search = new URLSearchParams({ ticket: ticket! }).toString();
  return to.href;
}

/**
 * Signs in with a pairing code. Returns the owner's email and the content key,
 * once it is checked against the machine that made the code: that machine's
 * published key carries a tag only the real content key makes. A code from the
 * web app brings no key.
 */
export async function pairIn(api: Api, code: string): Promise<{ email: string; key?: Buffer }> {
  const { id, auth, wrap } = pairingSecrets(code);
  const claim = await api.step('pair_claim', { id, auth });
  const me = await api.step('login_finish', { ticket: claim.ticket });
  api.signedIn(me);
  const email = claim.email ?? me.person.email ?? '';
  if (!claim.wrapped_key || !claim.machine_id) return { email };
  const key = openFromPairing(claim.wrapped_key, wrap);
  if (!(await trustedMachines(api, deriveKeys(key))).has(claim.machine_id)) {
    out(dim('Could not check the key from the other machine, so it was not used.'));
    return { email };
  }
  return { email, key };
}

/**
 * sf login: sign in with a one-time code (sf trust machine, the web app or the provider's
 * setup), or with an emailed one. A code from sf trust machine brings the key for remote
 * control; otherwise the first machine makes it, and the next ones open it with the recovery code.
 * Through a website it is always a code, never an email: whoever has the website can make one.
 */
export async function login(opts: { address?: string; email?: string }) {
  if (!process.stdin.isTTY) {
    throw new Error(`sf login asks for a code that only the user types. For them to run in their own terminal: ${['sf login', opts.address, opts.email && `--email ${opts.email}`].filter(Boolean).join(' ')}`);
  }
  const before = loadProvider();
  let cfg = await settings(opts.address);
  const api = new Api(cfg);
  let email: string;
  let paired: Buffer | undefined;
  if (cfg.site && opts.email) throw new Error(`Through ${cfg.site} you sign in with a code from its Add a machine page, not by email. Run: sf login ${cfg.site}`);
  const code = cfg.site
    ? await ask(`Code from Add a machine on ${cfg.site}, or from "sf trust machine" on a machine that is in:`)
    : opts.email ? '' : (await ask('Code from "sf trust machine" on a machine that is in, from Add a machine in your web app, or from setting the provider up (or press Enter to sign in by email):')).trim();
  if (code || cfg.site) {
    const r = await pairIn(api, code);
    email = r.email;
    paired = r.key;
    out(`That code is for ${email}. If this is not your account, press Ctrl-C.`);
  } else {
    email = opts.email ?? cfg.email ?? (await ask('Email:'));
    await signIn(api, email);
  }
  const key = paired ?? (await providerKey(api));
  cfg = await registerMachine(api, signedInAs(before, { ...cfg, email }));
  api.saveSession();
  setSecret('content-key', key.toString('base64'));
  saveProvider({ ...cfg, loginAt: cfg.loginAt ?? new Date().toISOString() });
  out(`Signed in as ${email}. This machine is "${cfg.machineName}".`);
  const left = [await offerRemote(api, { machineId: cfg.machineId!, machineName: cfg.machineName }), afterLogin(moved(before, cfg))].filter(Boolean);
  if (left.length) out(`\nLeft for you:\n${left.map((l) => `  - ${l}`).join('\n')}`);
  out(dim('\nsf doctor checks this machine at any time.'));
}

/** Whether what runs in the background still waits for the commands of a provider, or of a machine there, that this no longer is. */
export const moved = (before: ProviderConfig | undefined, now: ProviderConfig) => Boolean(before?.machineId && (before.address !== now.address || before.machineId !== now.machineId));

/** The key your machines share: made by the first one, opened by the others. */
export async function providerKey(api: Api): Promise<Buffer> {
  const { keyring } = await api.call('keyring_show', {});
  return keyring ? unlock(keyring.by_recovery as unknown as WrappedKey) : createKey(api);
}

/** The content key, once the recovery code opens it: three tries. */
async function unlock(locked: WrappedKey): Promise<Buffer> {
  out(dim('This code brings no key for remote control. At a machine that is in? Press Ctrl-C and use a code from sf trust machine there: it does, and so needs no recovery code.'));
  for (let tries = 1; ; tries++) {
    try {
      return unwrapKey(locked, normalizeRecovery(await askSecret('Recovery code (sf trust recovery, on a machine that is in, makes a new one):')));
    } catch (err) {
      if (tries >= 3) throw err;
      out("That recovery code doesn't open it, try again.");
    }
  }
}

/** The one question: may the person's other machines and agents use sf here. The signing key and the name go up either way. Returns what is left for the person. */
async function offerRemote(api: Api, me: { machineId: string; machineName?: string }): Promise<string | undefined> {
  const keys = loadKeys()!;
  // Every machine gets a key so it can send; accepting commands is a separate choice.
  await ensureDeviceKey(api, keys, me);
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
 * One that runs reads the provider only when it starts (listen.rs), so after a move it is taken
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
  const cfg = loadProvider();
  if (cfg) {
    // Offline: this machine still forgets its secrets.
    await new Api(cfg).once('logout', {}).catch(() => undefined);
  }
  for (const s of ['refresh-token', 'access-token', 'content-key', 'device-key', 'seal-key']) deleteSecret(s);
  if (cfg) saveProvider(cfg); // an sf sync on that stays open looks again when this file changes
  // Last: run in a session that the service hosts, this ends with it.
  await undo('Background sync', uninstallService);
  out("Signed out on this machine and removed its keys. Background sync and remote control are off, and sf's hooks and skill are out of Claude Code and Codex. Your history stays in the cloud.");
  if (left.length) {
    out(`Not everything could be undone:\n${left.map((l) => `  ${l}`).join('\n')}`);
    process.exitCode = 1;
  }
}

/** sf machines rename: the new name goes up with this machine's tag on it, so the others take it. */
export async function setDeviceName(conn: Connection, name: string) {
  if (!MACHINE_NAME.test(name)) throw new Error(`A machine's name is 1 to 63 letters, digits, dots, dashes or underscores. For example: sf machines rename ${safeMachineName(name)}`);
  await conn.api.call('machines_save', { id: conn.cfg.machineId, name, name_tag: nameTag(conn.keys, conn.cfg.machineId, name) });
  saveProvider({ ...conn.cfg, machineName: name });
}
