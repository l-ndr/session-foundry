// The browsers a person let write to their sessions and attach (sf machines add --browser).

import 'server-only';
import { DEMO, DEMO_BROWSERS } from './demo';
import { allRows } from './pages';
import { supabase } from './supabase';

export interface BrowserRow { id: string; name: string; created_at: string }

export async function listBrowsers(): Promise<BrowserRow[]> {
  if (DEMO) return DEMO_BROWSERS;
  const db = await supabase();
  return allRows<BrowserRow>((from, to, options) => db.from('sf_browsers').select('id,name,created_at', options)
    .order('created_at', { ascending: false }).order('id').range(from, to));
}

/**
 * For good: the database keeps its row, marked and out of everyone's sight, so that browser can't come back
 * under the id it had. It can be let in again as a new one.
 */
export async function removeBrowser(id: string): Promise<void> {
  if (DEMO) return;
  const { error } = await (await supabase()).rpc('app_browser_remove', { p_id: id });
  if (error) throw new Error(error.message);
}
