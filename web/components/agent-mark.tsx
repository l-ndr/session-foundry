import 'server-only';
import { cache } from 'react';
import { DEMO } from '@/lib/demo';
import { fromAddon } from '@/lib/format';
import { record } from '@/lib/stored';
import { supabase } from '@/lib/supabase';

/**
 * The icon an add-on brings (docs/addons.md), from the newest of its sessions, once a page. It is only the shape
 * of a path, so whoever wrote it, nothing in it can run, link or load anything.
 */
const iconOf = cache(async (agent: string): Promise<string | null> => {
  if (DEMO) return null;
  const { data } = await (await supabase()).from('sf_sessions').select('meta').eq('agent', agent).order('updated_at', { ascending: false }).limit(1);
  const meta = record(data?.[0]?.meta ?? null) as { icon?: unknown } | null;
  return typeof meta?.icon === 'string' ? meta.icon : null;
});

/** Claude's spark, Codex's prompt, and for what an add-on brought its own icon, or a speech bubble. */
export async function AgentMark({ agent, className }: { agent: string; className?: string }) {
  if (fromAddon({ agent })) {
    const icon = await iconOf(agent);
    return icon ? (
      <svg className={className} viewBox="0 0 24 24" aria-hidden="true"><path d={icon} fill="currentColor" /></svg>
    ) : (
      <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="M5 27l1.8-6A11 11 0 1 1 11 25.4zM11.5 14h9m-9 5h6" stroke="currentColor" strokeWidth="2.7" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
    );
  }
  return agent === 'codex' ? (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="M5 9l8 7-8 7m11 0h10" stroke="currentColor" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ) : (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true"><path d="m16 3 1 26M3 16l26-1M6 7l20 18M6 25 25 6M11 4l10 24M4 21l24-10M4 11l24 10M11 28 21 4" stroke="currentColor" strokeWidth="2.7" strokeLinecap="round" /></svg>
  );
}
