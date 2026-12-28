// Calling sf's database functions as the person signed in.

import 'server-only';
import { DEMO } from './demo';
import { demoTeam } from './demo-team';
import { supabase } from './supabase';

export class TeamError extends Error {}

/** One database function. Its errors start with a code for sf, which a person needn't see. */
export async function rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  if (DEMO) return demoTeam(fn, args) as T;
  const { data, error } = await (await supabase()).rpc(fn, args);
  if (error) throw new TeamError(error.message.replace(/^sf_(not_found|invalid|denied): /, ''));
  if (data?.error) throw new TeamError(data.error);
  return data as T;
}
