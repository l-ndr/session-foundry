import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import type { Keys } from '../sync/crypto.js';
import { sign, verify } from '../sync/crypto.js';
import { getSecret, setSecret } from '../sync/credstore.js';
import type { MachineRow, Supabase } from '../sync/supabase.js';

/**
 * Each machine signs what it sends with its own Ed25519 key. The private key
 * never leaves the machine (OS credential store, or a 0600 file). The public
 * key is published in sf_machines with a tag made from the content key, so a
 * stolen Supabase login can read the list but can't add a key of its own.
 */

/** A key pair whose private half is kept on this machine: the device key (Ed25519) or the seal key (X25519). */
export interface DeviceKey {
  privateKey: KeyObject;
  /** Base64 of the raw 32-byte public key. */
  publicKey: string;
}

const SECRET = 'device-key';

function rawPublic(pub: KeyObject): string {
  const jwk = pub.export({ format: 'jwk' }) as { x: string };
  return Buffer.from(jwk.x, 'base64url').toString('base64');
}

function publicFromRaw(raw: string, crv: 'Ed25519' | 'X25519' = 'Ed25519'): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv, x: Buffer.from(raw, 'base64').toString('base64url') }, format: 'jwk' });
}

function loadKey(secret: string): DeviceKey | undefined {
  const stored = getSecret(secret);
  if (!stored) return undefined;
  const privateKey = createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: rawPublic(createPublicKey(privateKey)) };
}

function newKey(type: 'ed25519' | 'x25519', secret: string | undefined): DeviceKey {
  const { privateKey, publicKey } = type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519');
  if (secret) setSecret(secret, (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64'));
  return { privateKey, publicKey: rawPublic(publicKey) };
}

export const loadDeviceKey = () => loadKey(SECRET);
export const newDeviceKey = () => newKey('ed25519', SECRET);

/** The tag that vouches for a machine's public key: only holders of the content key can make it. */
export function keyTag(keys: Keys, machineId: string, publicKey: string): string {
  return sign(keys, `sf-device-v1:${machineId}:${publicKey}`);
}

/**
 * A machine's name is printed in terminals, written into agents' prompts and typed after --on,
 * and it is kept in Supabase, where a sign-in alone can change it. So it is only these characters
 * (the database has the same rule), and each machine signs its own with the content key, as it
 * does its key: name_tag, over the id and the name. A name that isn't signed is not used.
 */
export const MACHINE_NAME = /^[A-Za-z0-9_.-]{1,63}$/;

/** The nearest name the rule allows, for a host name, which can be any text. */
export const safeMachineName = (name: string) => name.replace(/[^A-Za-z0-9_.-]/gu, '-').slice(0, 63) || 'machine';

export function nameTag(keys: Keys, machineId: string, name: string): string {
  return sign(keys, `sf-name-v1:${machineId}:${name}`);
}

/** A machine's row, as far as its name goes. */
export interface NamedRow {
  id: string;
  name: string;
  name_tag?: string | null;
  platform?: string | null;
}

/** What stands for a name that can't be used: the start of the id, which no one can change. */
const idName = (id: string) => id.slice(0, 8);

/**
 * The name of one of your machines, to show and to take after --on: the one on its row while
 * the machine's own tag fits it, and otherwise the start of its id. So someone with only your
 * Supabase login can't rename a machine, give it another one's name, or put words of their own
 * where a name is printed.
 */
export function ownName(keys: Keys, r: NamedRow): string {
  const signed = typeof r.name === 'string' && MACHINE_NAME.test(r.name) && !!r.name_tag && verify(keys, `sf-name-v1:${r.id}:${r.name}`, r.name_tag);
  return signed ? r.name : idName(r.id);
}

/**
 * The name of a teammate's machine. Their key signed it, not yours, so it can't be checked here:
 * like everything about a team it is the database's word, and only what it is made of is looked at.
 */
export function teamName(r: Pick<NamedRow, 'id' | 'name'>): string {
  return typeof r.name === 'string' && MACHINE_NAME.test(r.name) ? r.name : idName(r.id);
}

/**
 * The name of every machine this sign-in reads, yours and teammates', by id. "web" is where the
 * database keeps the sessions saved through sf-api: no machine, so it has no key to sign with, and
 * is told by its platform.
 */
export async function machineNames(sb: Pick<Supabase, 'selectAll' | 'userId'>, keys: Keys): Promise<Map<string, string>> {
  const me = await sb.userId();
  const [mine, others] = await Promise.all([
    sb.selectAll<NamedRow>('sf_machines', `select=id,name,name_tag,platform&owner_id=eq.${me}&order=id.asc`),
    sb.selectAll<NamedRow>('sf_machines', `select=id,name&owner_id=neq.${me}&order=id.asc`),
  ]);
  const out = new Map<string, string>();
  for (const r of others) out.set(r.id, teamName(r));
  for (const r of mine) out.set(r.id, r.platform === 'web' ? 'web' : ownName(keys, r));
  return out;
}

export function signWith(dk: DeviceKey, message: string): string {
  return edSign(null, Buffer.from(message), dk.privateKey).toString('base64');
}

export function verifyWith(publicKey: string, message: string, signature: string): boolean {
  try {
    return edVerify(null, Buffer.from(message), publicFromRaw(publicKey), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/**
 * Teammates don't share the content key, so what they send this machine (and
 * what it sends back to them) is sealed to its X25519 seal key instead: an
 * ephemeral key pair per message, HKDF-SHA256 over the shared secret, then
 * AES-256-GCM bound to the row like the content-key formats. The private
 * half stays here, like the device key; the public half is sf_machines.seal_key.
 */
export type SealKey = DeviceKey;

const SEAL_SECRET = 'seal-key';

export const loadSealKey = () => loadKey(SEAL_SECRET);
/** `save` false: a key for tests, kept nowhere. */
export const newSealKey = (save = true) => newKey('x25519', save ? SEAL_SECRET : undefined);

const sealKdf = (shared: Buffer, eph: string, to: string) => Buffer.from(hkdfSync('sha256', shared, Buffer.from(`${eph}|${to}`), 'sf-seal-v1', 32));

/** Seals text for whoever holds the private half of `to`: "x1.<ephemeral>.<iv>.<ciphertext+tag>". */
export function sealTo(to: string, text: string, aad: string): string {
  const eph = generateKeyPairSync('x25519');
  const ephRaw = rawPublic(eph.publicKey);
  const key = sealKdf(diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(to, 'X25519') }), ephRaw, to);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(text, 'utf8'), c.final(), c.getAuthTag()]);
  return `x1.${ephRaw}.${iv.toString('base64')}.${body.toString('base64')}`;
}

/** Opens what sealTo made for this key; throws if it was made for another, or changed. */
export function openSealed(sk: SealKey, sealed: string, aad: string): string {
  const [v, eph, iv, body] = sealed.split('.');
  if (v !== 'x1' || !eph || !iv || !body) throw new Error('not a sealed record');
  const key = sealKdf(diffieHellman({ privateKey: sk.privateKey, publicKey: publicFromRaw(eph, 'X25519') }), eph, sk.publicKey);
  const data = Buffer.from(body, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString('utf8');
}

/**
 * Makes this machine's keys if it has none, and publishes the public halves and its name, each with
 * the tag that vouches for it. The name is the one this machine keeps (`me`), never the row's: what
 * someone changed there is put right the next time this runs, which the background work does every hour.
 */
export async function ensureDeviceKey(sb: Supabase, keys: Keys, me: { machineId: string; machineName?: string }, seal = loadSealKey() ?? newSealKey()): Promise<DeviceKey> {
  const dk = loadDeviceKey() ?? newDeviceKey();
  const id = me.machineId;
  type Row = { name: string; name_tag: string | null; device_key: string | null; device_key_tag: string | null; seal_key: string | null };
  const rows = await sb.select<Row>('sf_machines', `select=name,name_tag,device_key,device_key_tag,seal_key&id=eq.${id}`);
  const want: Partial<Row> = { device_key: dk.publicKey, device_key_tag: keyTag(keys, id, dk.publicKey), seal_key: seal.publicKey };
  const name = me.machineName && safeMachineName(me.machineName);
  if (name) Object.assign(want, { name, name_tag: nameTag(keys, id, name) });
  if (Object.entries(want).some(([k, v]) => rows[0]?.[k as keyof Row] !== v)) await sb.update('sf_machines', `id=eq.${id}`, want);
  return dk;
}

/** A teammate's machine, as the database shows it to you (sf_read on sf_machines). */
export interface TeamMachine {
  id: string;
  name: string;
  owner: string;
  publicKey: string;
  sealKey?: string;
  lastSeen?: string;
}

/** Teammates' machines you can see, with their keys: identity comes from the database, as for every team decision. */
export async function teamMachines(sb: Supabase): Promise<Map<string, TeamMachine>> {
  type Row = MachineRow & { owner_id: string; device_key: string | null; seal_key: string | null };
  const rows = await sb.selectAll<Row>('sf_machines', `select=id,name,owner_id,device_key,seal_key,last_seen,revoked_at&owner_id=neq.${await sb.userId()}&order=id.asc`);
  const out = new Map<string, TeamMachine>();
  for (const r of rows) {
    if (r.revoked_at || !r.device_key) continue;
    out.set(r.id, { id: r.id, name: teamName(r), owner: r.owner_id, publicKey: r.device_key, sealKey: r.seal_key ?? undefined, lastSeen: r.last_seen });
  }
  return out;
}

export interface TrustedMachine {
  id: string;
  name: string;
  publicKey: string;
  lastSeen?: string;
}

/**
 * Machines whose keys this machine accepts: tagged with our content key and
 * not revoked. A machine missing from this list is never trusted, so deleting
 * or editing rows in Supabase can only remove trust, never add it.
 */
export async function trustedMachines(sb: Supabase, keys: Keys): Promise<Map<string, TrustedMachine>> {
  // Only this person's machines: a team member's show up in reads too, and are never trusted (their tag needs their key).
  type Row = MachineRow & NamedRow & { device_key: string | null; device_key_tag: string | null };
  const rows = await sb.selectAll<Row>('sf_machines', `select=id,name,name_tag,platform,device_key,device_key_tag,revoked_at,last_seen&owner_id=eq.${await sb.userId()}&order=id.asc`);
  const out = new Map<string, TrustedMachine>();
  for (const r of rows) {
    if (r.revoked_at || !r.device_key || !r.device_key_tag) continue;
    if (!verify(keys, `sf-device-v1:${r.id}:${r.device_key}`, r.device_key_tag)) continue;
    out.set(r.id, { id: r.id, name: ownName(keys, r), publicKey: r.device_key, lastSeen: r.last_seen });
  }
  return out;
}
