import type { Check } from '../doctor.js';
import { backend } from './credstore.js';
import { connect } from './connect.js';
import { loadProject } from './supabase.js';
import { serviceStatus } from './daemon.js';
import { hooksStatus } from '../hooks.js';
import { loadPolicy } from '../remote/policy.js';

/** Supabase and daemon checks for `sf doctor`. */
export function syncStatus(): Check[] {
  const cfg = loadProject();
  if (!cfg) return [{ ok: false, label: 'Sync with your other machines: not set up', fix: 'Run the sf login command that sf machines add prints on a machine that is set up. First machine: run sf-setup, which prints it.', who: 'user', optional: true }];
  const checks: Check[] = [{ ok: true, label: `Supabase project ${new URL(cfg.url).hostname}` }];
  const conn = connect();
  checks.push(
    conn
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
    const { enabled, start, terminals } = loadPolicy();
    const all = enabled && start && terminals && hooksStatus().every((h) => h.current);
    checks.push({
      ok: all,
      label: all ? 'Remote control: on' : enabled ? 'Remote control: on, but not for everything (starting sessions, or those open in a terminal)' : 'Remote control: off',
      fix: "Run: sf remote on (your other machines can then start and message sessions here, those open in a terminal too; it adds sf's hooks to Claude Code and Codex)",
      who: 'user',
      optional: true,
    });
  }
  const svc = serviceStatus();
  const fix = svc.stuck ? `Run: kill ${svc.stuck}` : 'Run: sf daemon install';
  checks.push(svc.running ? { ok: true, label: `Daemon: ${svc.detail}` } : { ok: false, label: `Daemon: ${svc.detail}`, fix, who: 'agent' });
  return checks;
}
