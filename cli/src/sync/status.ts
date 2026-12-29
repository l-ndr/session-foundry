import type { Check } from '../doctor.js';
import { backend } from './credstore.js';
import { connect } from './connect.js';
import { loadProject } from './supabase.js';
import { serviceStatus } from './daemon.js';
import { hooksStatus } from '../hooks.js';
import { skillsInstalled } from '../skills.js';
import { loadPolicy } from '../remote/policy.js';

/** Supabase and daemon checks for `sf doctor`. */
export function syncStatus(): Check[] {
  const cfg = loadProject();
  if (!cfg) return [{ ok: false, label: 'Sync with your other machines: not set up', fix: 'Run sf trust machine on a machine that is set up: it shows a code and the sf login command. First machine: sf login sessionfoundry.ai, or sf-setup for a Supabase project of your own.', who: 'user', optional: true }];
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
    const all = enabled && start && terminals && hooksStatus().every((h) => h.current) && skillsInstalled();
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
