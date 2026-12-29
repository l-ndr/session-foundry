import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { listAccounts } from './accounts.js';
import { checkAll } from './auth.js';
import { ADAPTERS } from './agents/index.js';
import { AGENTS } from './model.js';
import { dim, green, yellow } from './render.js';
import { makeStateDir, oldNode, sfStateDir } from './util.js';
import { NEEDS_NATIVE, nativeCheck, serviceNode, serviceThrottle } from './sync/daemon.js';
import { skillsInstalled } from './skills.js';
import { syncStatus } from './sync/status.js';
import { program } from './program.js';
import { chatsProblem } from './whatsapp.js';

/**
 * `sf doctor`: what is set up on this machine and whether it works, for a person or
 * for the coding agent setting it up. It only looks. `who` says whether an agent
 * may do the fix, or it takes a secret or a decision that is the user's.
 */
export interface Check {
  ok: boolean;
  label: string;
  fix?: string;
  who?: 'agent' | 'user';
  /** sf works without it. */
  optional?: boolean;
}

/** True when nothing sf needs is missing. */
export const allOk = (checks: Check[]) => checks.every((c) => c.ok || c.optional);

/** What the agent's --version says, or '' when it can't be started. */
function versionOf(binary: string): string {
  try {
    const r = spawnSync(...program(binary, ['--version']), { encoding: 'utf8', timeout: 15_000 });
    return r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
  } catch {
    return '';
  }
}

export async function runChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push({ ok: !oldNode(), label: `Node ${process.versions.node}`, fix: 'Install Node 22 or newer, then run sf daemon install in a new terminal.', who: 'user' });

  try {
    makeStateDir();
    accessSync(sfStateDir(), constants.W_OK);
    checks.push({ ok: true, label: `State folder ${sfStateDir()}` });
  } catch {
    checks.push({ ok: false, label: `State folder ${sfStateDir()} is not writable`, fix: 'Fix its permissions, or set SF_STATE_DIR.', who: 'user' });
  }

  // Every upload is the native program's, so sync needs the one this sf was written for.
  const native = nativeCheck();
  checks.push(native ? { ok: true, label: `Native program ${native}` } : { ok: false, label: "sf's native program is missing or out of date (sync needs it)", fix: NEEDS_NATIVE, who: 'agent' });

  // Everything the service starts inherits its priority, so a background class slows every session sf starts.
  const throttle = serviceThrottle();
  if (throttle) checks.push({ ok: false, label: `Background service: ${throttle}`, fix: 'Run: sf daemon install, then restart sessions sf started', who: 'agent' });

  const node = serviceNode();
  if (node) checks.push({ ok: false, label: `Background service: ${node}`, fix: 'Run: sf daemon install, in a new terminal where node --version says 22 or newer', who: 'agent' });

  const accounts = listAccounts();
  const states = await checkAll();
  for (const agent of AGENTS) {
    const a = ADAPTERS[agent];
    const version = versionOf(a.binary);
    checks.push(
      version
        ? { ok: true, label: `${agent}: ${version}` }
        : { ok: false, label: `${agent}: "${a.binary}" not found on PATH`, fix: `Install ${agent} if you use it; sf still lists its sessions on disk.`, who: 'user', optional: true },
    );
    const mine = accounts.filter((x) => x.agent === agent);
    if (!mine.length) checks.push({ ok: true, label: `${agent}: no accounts on this machine` });
    for (const acct of mine) {
      // The agent's own word where it gives one: an API key or a cloud provider has no email.
      const st = states.find((s) => s.agent === agent && s.account === acct.name);
      const email = st?.email ?? a.email(acct.dir);
      const how = email ?? st?.method;
      checks.push(
        st?.state === 'signed-in' || (st?.state !== 'signed-out' && email)
          ? { ok: true, label: `${agent}/${acct.name}: signed in${how ? ` ${email ? 'as' : 'with'} ${how}` : ''} (${acct.dir})` }
          : { ok: false, label: `${agent}/${acct.name}: not signed in (${acct.dir})`, fix: `Run: sf accounts login ${agent} ${acct.name}`, who: 'user' },
      );
    }
  }
  if (!accounts.length) checks.push({ ok: false, label: 'Claude Code and Codex: neither is signed in', fix: 'Run: claude   (or: codex login)', who: 'user' });
  checks.push(...syncStatus());
  const chats = chatsProblem();
  if (chats.problem) checks.push({ ok: false, label: `WhatsApp: ${chats.problem}`, fix: 'Then run: sf whatsapp', who: 'user' });
  else if (chats.saved) checks.push({ ok: true, label: `WhatsApp: ${chats.saved} ${chats.saved === 1 ? 'chat' : 'chats'} saved` });
  checks.push(
    skillsInstalled()
      ? { ok: true, label: 'Claude Code and Codex know how to use sf' }
      : { ok: false, label: "Claude Code and Codex don't know how to use sf", fix: 'Run: sf teach (it adds a skill to their skills folders, so ask the user first)', who: 'agent', optional: true },
  );
  return checks;
}

export function printChecks(checks: Check[]): boolean {
  for (const c of checks) {
    process.stdout.write(`${c.ok ? green('✓') : c.optional ? dim('○') : yellow('!')} ${c.label}${!c.ok && c.optional ? dim(' (optional)') : ''}\n`);
    if (!c.ok && c.fix) process.stdout.write(`    ${c.fix}\n`);
  }
  return allOk(checks);
}
