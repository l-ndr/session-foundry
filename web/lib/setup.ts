// The Supabase project and this app are updated apart: sf-setup brings the
// project up to date, a deploy this app. The project says how far it is.

import 'server-only';
import { DEMO } from './demo';
import { supabase } from './supabase';

/**
 * The oldest setup of the project this app works with (SETUP_VERSION in setup/src/provision.ts),
 * or, when newer, the one with the latest security fix in the database: people are told to run
 * sf-setup for either.
 */
export const NEEDS_SETUP = 24;

let recent = false; // it never goes back, so one good answer will do

/** Whether the project was set up by an sf older than this app needs. */
export async function projectBehind(): Promise<boolean> {
  if (DEMO || recent) return false;
  const { data, error } = await (await supabase()).rpc('sf_setup_version');
  if (error && error.code !== 'PGRST202') return false; // no answer, which the page itself will say
  recent = !error && Number(data) >= NEEDS_SETUP;
  return !recent;
}
