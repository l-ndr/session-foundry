import type { Check } from '../doctor.js';
import { remoteStatus } from '../remote/switch.js';
import { backend } from './credstore.js';
import { connect } from './connect.js';
import { serviceStatus } from './daemon.js';
import { BUCKET } from './engine.js';
import { loadProject, projectBehind, signInEnded } from './supabase.js';

/** What `sf doctor` says of sync from this machine alone. `ended`: Supabase no longer takes the sign-in saved here (cloudStatus). */
export function syncStatus(ended = false): Check[] {
  const cfg = loadProject();
  if (!cfg) return [{ ok: false, label: 'Sync with your other machines: not set up', fix: 'Run sf trust machine on a machine that is set up: it shows a code and the sf login command. First machine: sf login sessionfoundry.ai, or sf-setup for a Supabase project of your own.', who: 'user', optional: true }];
  const checks: Check[] = [{ ok: true, label: `Supabase project ${new URL(cfg.url).hostname}` }];
  const conn = connect();
  checks.push(
    ended
      ? { ok: false, label: "This machine's sign-in has ended", fix: 'Run: sf login', who: 'user' }
      : conn
        ? { ok: true, label: `Signed in as ${cfg.email ?? 'you'} on machine "${cfg.machineName}", remote control key loaded` }
        : { ok: false, label: 'Not signed in on this machine', fix: 'Run: sf login', who: 'user' },
  );
  const b = backend();
  checks.push(
    b === 'file'
      ? { ok: true, label: 'Secrets are kept in a file only you can read (no OS credential store found)' }
      : { ok: true, label: `Secrets are kept in the OS credential store (${b})` },
  );
  if (conn) {
    const { enabled, start, terminals, missingHooks, skill } = remoteStatus();
    const all = start && terminals && !missingHooks.length && skill;
    checks.push({
      ok: all,
      label: all ? 'Remote control: on' : enabled ? 'Remote control: on, but not for everything (starting sessions, those open in a terminal, or your agents here)' : 'Remote control: off',
      fix: "Run: sf remote on (your other machines can then start and message sessions here, those open in a terminal too, and your agents here can run sf for you; it adds sf's skill and hooks to Claude Code and Codex)",
      who: 'user',
      optional: true,
    });
  }
  const svc = serviceStatus();
  const fix = svc.stuck ? `Run: kill ${svc.stuck}` : 'Run: sf sync on';
  checks.push(svc.running ? { ok: true, label: `Background sync: ${svc.detail}` } : { ok: false, label: `Background sync: ${svc.detail}`, fix, who: 'agent' });
  return checks;
}

/** What Supabase itself says for `sf doctor`; nothing when not signed in, undefined when it no longer takes this sign-in. */
export async function cloudStatus(): Promise<Check[] | undefined> {
  const conn = connect();
  const checks: Check[] = [];
  if (!conn) return checks;
  try {
    await conn.sb.userId(); // asks Supabase about a saved sign-in, where one that was ended would only read as no rows
    const [me] = await conn.sb.select<{ revoked_at: string | null }>('sf_machines', `select=revoked_at&id=eq.${conn.cfg.machineId}`);
    checks.push(
      me && !me.revoked_at
        ? { ok: true, label: 'Supabase reachable, session valid' }
        : { ok: false, label: me ? 'This machine was revoked' : 'This machine is missing from the project', fix: 'Run sf login to register it again.', who: 'user' },
    );
    if (await projectBehind(conn.sb)) checks.push({ ok: false, label: 'Your Supabase project is older than this sf', fix: 'Run: sf-setup (once, on any machine)', who: 'user' });
    // The one setting that opens every file, whatever the policies say: a switch in Supabase's dashboard.
    checks.push(
      (await conn.sb.isPublic(BUCKET))
        ? { ok: false, label: `Files in Supabase can be downloaded by anyone: the ${BUCKET} bucket is public`, fix: `In Supabase, Storage > ${BUCKET} > Edit bucket, turn off "Public bucket".`, who: 'user' }
        : { ok: true, label: 'Files in Supabase are private' },
    );
  } catch (err) {
    if (signInEnded(err)) return undefined;
    checks.push({ ok: false, label: `Supabase: ${(err as Error).message}`, fix: 'Check the network, or run sf login.', who: 'user' });
  }
  return checks;
}
