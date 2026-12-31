import { spawn } from 'node:child_process';
import { utimesSync } from 'node:fs';
import path from 'node:path';
import { checkAll, markReported, reportIsDue, sendReport } from '../auth.js';
import { ensureDeviceKey } from '../remote/device.js';
import { Nudges } from '../remote/realtime.js';
import { RemoteService } from '../remote/service.js';
import { makeStateDir, sfStateDir, writeJson } from '../util.js';
import { CHECK_EVERY_MS } from './check.js';
import { connect, type Connection } from './connect.js';
import { nativeCheck } from './daemon.js';
import { lock, nativePush } from './engine.js';
import { loadShellEnv } from './shellenv.js';

/**
 * sf's Node work, started by the native program (cli/native/src/work.rs) only for
 * what needs Node: commands from other machines (SF_LOOK=1, once it found one
 * waiting or a session open in a terminal has something to pass on) and the
 * hourly report of which accounts are signed in. Uploads and the heartbeat
 * are the native program's. While it hosts an agent session for another
 * machine it stays, so that replies and approvals go through at once, and
 * runs the native check every minute meanwhile, which uploads as usual.
 */

const TICK_MS = 1000;
/** While someone is attached to a session here, its transcript is read and its steps sent this often. */
const WATCH_TICK_MS = 250;
/** With Realtime, commands are still asked for this often, in case a nudge was lost. */
const LOOK_ANYWAY_MS = 30_000;
/**
 * How long to stay after the last hosted session ends. A message that follows
 * soon is picked up at once, and the service remembers for this long that a
 * transcript was just written by sf and not by a terminal.
 */
const LINGER_MS = 180_000;

const log = (s: string) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);

function statusFile() {
  return path.join(sfStateDir(), 'daemon.json');
}

function status(state: string) {
  writeJson(statusFile(), { pid: process.pid, at: new Date().toISOString(), state });
}

/** Runs one job, and on failure logs it and shows it in the status. */
async function attempt(job: () => Promise<boolean>): Promise<boolean> {
  try {
    return await job();
  } catch (err) {
    log(`error: ${(err as Error).message}`);
    status(`error: ${(err as Error).message}`);
    return false;
  }
}

/**
 * The scheduled check, run from here while this process holds the work lock
 * (SF_UNDER_NODE): it uploads what changed and sends the heartbeat as the
 * scheduler's would, and starts no look for commands (SF_LISTENING), which this
 * process does itself.
 */
function check(): Promise<void> {
  const bin = nativeCheck();
  if (!bin) return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn(bin, [sfStateDir()], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, SF_UNDER_NODE: '1', SF_LISTENING: '1', SF_NODE: process.execPath } });
    child.on('error', (err) => (log(`check: ${err.message}`), resolve()));
    child.on('close', () => resolve());
  });
}

async function hosting(conn: Connection, unlock: () => void): Promise<boolean> {
  const dk = await ensureDeviceKey(conn.sb.api, conn.keys, conn.cfg);
  const requireShell = () => {
    if (!loadShellEnv()) throw new Error("could not read this machine's shell environment; try again in a minute");
  };
  const service = new RemoteService(conn.sb, conn.keys, dk, conn.cfg.machineId, {
    log,
    // The agent needs your PATH, and its output is redacted with your shell's secrets.
    beforeStart: requireShell,
    // A failure goes back to the asking machine as the reason.
    upload: async (e) => {
      requireShell();
      const r = await nativePush({ only: [e.path] });
      if (r.failed.length) throw new Error(r.failed[0].error);
      return true;
    },
    report: () => reportAccounts(conn, true),
    channel: (name) => Nudges.insist(conn.sb, conn.cfg, name),
    native: nativeCheck(),
  });
  const stop = () => {
    service.closeAll();
    // Tell Supabase the sessions ended, if it answers quickly; a stop must not hang on the network.
    const done = () => {
      unlock();
      process.exit(0);
    };
    setTimeout(done, 3000).unref();
    void service.flush().catch(() => undefined).finally(done);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  let until = 0;
  let failures = 0;
  let checked = Date.now();
  // While sessions are hosted, a new command is announced on Realtime (sf:<machine>),
  // so Supabase is asked once a nudge comes instead of every second; and every
  // LOOK_ANYWAY_MS in case one was missed. Without Realtime, every second.
  let nudges: Nudges | undefined;
  let joined = false;
  let looked = 0;
  let nudged = true;
  for (;;) {
    try {
      if (service.busy && !joined && (joined = true)) nudges = await Nudges.open(conn.sb, conn.cfg, `sf:${conn.cfg.machineId}`, { log }).catch(() => undefined);
      const look = !nudges?.live || nudged || Date.now() - looked >= LOOK_ANYWAY_MS;
      if (look) looked = Date.now();
      nudged = false;
      await service.tick({ receive: look });
      failures = 0;
    } catch (err) {
      // Keep hosted sessions through a network drop; with none, the next run tries again.
      if (!service.busy) throw err;
      if (failures++ === 0) log(`remote: ${(err as Error).message}`);
    }
    if (service.busy) until = Date.now() + LINGER_MS;
    // After an update this code may be older than what is on disk: the next run starts the new one.
    else if (Date.now() >= until || (service.upgraded && !service.hosting)) break;
    if (Date.now() - checked >= CHECK_EVERY_MS) {
      checked = Date.now();
      // Says to the program that waits for this one that it isn't stuck (listen.rs).
      utimesSync(path.join(sfStateDir(), 'work.lock'), new Date(), new Date());
      await check();
    }
    const pause = Math.min((service.watched ? WATCH_TICK_MS : TICK_MS) * 2 ** Math.min(failures, 5), 30_000);
    if (nudges?.live) nudged = (await nudges.next(pause)) !== undefined;
    else await new Promise((r) => setTimeout(r, pause));
  }
  nudges?.close();
  service.closeAll();
  await service.flush().catch(() => undefined);
  return true;
}

/**
 * Tells Supabase whether each agent account here is signed in: hourly, when a
 * login file changes, and after a sign-in from another machine (force). The
 * agents' own status commands are quick and local.
 */
async function reportAccounts(conn: Connection, force = false) {
  if (!force && !reportIsDue()) return;
  // The agents may be on your PATH only.
  if (!loadShellEnv()) return;
  try {
    await sendReport(conn.sb.api, conn.keys, conn.cfg.machineId, await checkAll());
  } catch (err) {
    // Say once an hour, don't fail the run.
    markReported();
    log(`accounts: could not report sign-ins: ${(err as Error).message}`);
  }
}

export async function work() {
  makeStateDir();
  // Set by the native program when commands wait, or a terminal session has something to pass on.
  const lookOnly = process.env.SF_LOOK === '1';
  delete process.env.SF_LOOK;
  let unlock: () => void;
  try {
    unlock = lock('work.lock', 10 * 60_000); // STALL_MS in work.rs
  } catch {
    return; // an earlier run is still at it
  }
  try {
    const conn = connect();
    if (!conn) return;
    if (!lookOnly) await reportAccounts(conn);
    await attempt(() => hosting(conn, unlock));
  } finally {
    unlock();
  }
}
