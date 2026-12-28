'use server';

import { DEMO } from '@/lib/demo';
import { codeRow, newCode } from '@/lib/machine-code';
import { rpc } from '@/lib/rpc';

export type Code = { code?: string; until?: string; error?: string };

/** A code for one machine, for whoever is signed in. It ends the one before. */
export async function getCode(): Promise<Code> {
  const code = newCode();
  if (DEMO) return { code, until: new Date(Date.now() + 600_000).toISOString() };
  try {
    return { code, until: await rpc<string>('app_pair_create', await codeRow(code)) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
