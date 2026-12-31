import { deriveKeys, type Keys } from './crypto.js';
import { getSecret } from './credstore.js';
import { Api, type Fetch } from './api.js';
import { loadProvider, type ProviderConfig } from './provider.js';

export interface Connection {
  api: Api;
  keys: Keys;
  cfg: ProviderConfig & { machineId: string };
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
  const cfg = loadProvider();
  if (!cfg?.machineId) return undefined;
  const keys = loadKeys();
  if (!keys) return undefined;
  return { api: new Api(cfg, fetchImpl), keys, cfg: cfg as Connection['cfg'] };
}
