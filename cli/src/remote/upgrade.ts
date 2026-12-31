import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { connect } from '../sync/connect.js';
import { redactText } from '../sync/redact.js';
import { cliFile, makeStateDir, sfStateDir } from '../util.js';
import { checkDaemon, finishUpgrade, reinstallDaemon, updateSelf, type Updated } from '../update.js';
import { loadDeviceKey } from './device.js';
import { sealEvent, type LiveEvent } from './protocol.js';

/**
 * sf upgrade for another machine (the remote command `upgrade`). The service
 * starts it as a process of its own (startUpgrade), since the update replaces
 * the code the service runs; that process (remoteUpgrade) updates sf, does
 * what the new build does after an update, and posts how it went as a live
 * event on the id the asking machine got. Nothing in it can ask a person: no
 * prompts for git.
 */

/**
 * Left once the outcome is posted. The service reads it when the process ends:
 * a run that posted how it went and then died with the service (an update that
 * reloads it stops both) is not a failure to report on top of it.
 */
const postedFile = (id: string) => path.join(sfStateDir(), `${id.replace(/[^\w-]/g, '')}.posted`);

export function markPosted(id: string) {
  makeStateDir();
  writeFileSync(postedFile(id), '', { mode: 0o600 });
}

/** True, once, if the update with this id posted its outcome. */
export function takePosted(id: string): boolean {
  const file = postedFile(id);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** The service's side: runs `sf upgrade` with SF_UPGRADE_REPORT and resolves with its exit code. */
export function startUpgrade(id: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // Its output goes where the service's goes: the daemon's log.
    const child = spawn(process.execPath, [cliFile(), 'upgrade'], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, SF_UPGRADE_REPORT: id } });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** What the asking machine reads, from what the update did and the last lines the new build printed. */
export function upgradeOutcome(updated: Updated | undefined, finish: { code: number; output: string } | undefined, err?: Error): LiveEvent {
  if (err) return { k: 'error', text: `sf upgrade failed: ${err.message}` };
  const head = updated ? `sf updated (${updated.from} -> ${updated.to})` : 'sf was up to date';
  const last = (finish?.output ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' ');
  if (finish && finish.code !== 0) return { k: 'error', text: `${head}, then: ${last || `exit code ${finish.code}`}` };
  return { k: 'done', text: last ? `${head}. ${last}` : `${head}.` };
}

/**
 * The process's side. Exits 0 once it has posted the outcome, whatever it was.
 * After an update, the new build finishes and posts (SF_UPGRADED): this code is
 * the old one, and it can't redact with the new native program.
 */
export async function remoteUpgrade(id: string, log = (s: string) => process.stdout.write(`${s}\n`)): Promise<number> {
  const handed = process.env.SF_UPGRADED?.split(' ');
  delete process.env.SF_UPGRADE_REPORT;
  delete process.env.SF_UPGRADED;
  // Nobody is there to answer.
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.GIT_SSH_COMMAND ??= 'ssh -o BatchMode=yes';
  const conn = connect();
  const dk = loadDeviceKey();
  if (!conn?.keys || !dk) {
    log('upgrade: this machine is not signed in with its keys, so the outcome cannot be sent back (sf login)');
    return 1;
  }
  let updated: Updated | undefined;
  let finish: { code: number; output: string } | undefined;
  let failed: Error | undefined;
  try {
    if (handed) updated = { from: handed[0], to: handed[1] };
    else if ((updated = updateSelf(log))) {
      const env = { ...process.env, SF_UPGRADE_REPORT: id, SF_UPGRADED: `${updated.from} ${updated.to}` };
      return spawnSync(process.execPath, [cliFile(), 'upgrade'], { stdio: 'inherit', env }).status ?? 1;
    }
    // The rest comes from the build that is on disk now, updated or not.
    finish = finishUpgrade({ capture: true });
    checkDaemon();
  } catch (err) {
    failed = err as Error;
  }
  const ev = upgradeOutcome(updated, finish, failed);
  ev.k === 'error' ? log(`upgrade: ${ev.text}`) : log(`upgrade: ${ev.text ?? 'done'}`);
  const text = redactText((ev as { text: string }).text);
  await conn.api.call('live_send', { events: [sealEvent(conn.keys, dk, conn.cfg.machineId, id, { ...ev, text } as LiveEvent)] });
  markPosted(id);
  // Last: when the daemon's service changed, reinstalling it ends this run, so it runs on its own.
  reinstallDaemon({ detached: true });
  return 0;
}
