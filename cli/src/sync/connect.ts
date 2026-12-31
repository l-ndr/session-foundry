import { deriveKeys, type Keys } from './crypto.js';
import { getSecret } from './credstore.js';
import type { Api, Fetch } from './api.js';
import { loadProject, Supabase, type ProjectConfig } from './supabase.js';

export interface Connection {
  api: Api;
  /** What still goes past the API: remote control, sign-in, access, teams and skills. */
  sb: Supabase;
  keys: Keys;
  cfg: ProjectConfig & { machineId: string };
}

/** The content key on this machine, or undefined when not signed in. */
export function loadKeys(): Keys | undefined {
  const stored = getSecret('content-key');
  if (!stored) return undefined;
  // Buffer.from accepts anything, so check the length: a damaged key must stop
  // uploads (treated as not signed in), never mean a wrong key.
  const key = Buffer.from(stored.trim(), 'base64');
  if (key.length !== 32 || key.toString('base64') !== stored.trim()) return undefined;
  return deriveKeys(key);
}

/** The connection to the provider if this machine has logged in, otherwise undefined. */
export function connect(fetchImpl?: Fetch): Connection | undefined {
  const cfg = loadProject();
  if (!cfg?.machineId) return undefined;
  const keys = loadKeys();
  if (!keys) return undefined;
  const sb = new Supabase(cfg, fetchImpl);
  return { api: sb.api, sb, keys, cfg: cfg as Connection['cfg'] };
}
