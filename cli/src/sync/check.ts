import path from 'node:path';
import { sfStateDir } from '../util.js';

/**
 * Background sync without a process that stays running. The system's scheduler
 * starts sf's native program (cli/native/src/check.rs) every minute; it compares a
 * few times and file dates from the `schedule` file and exits, and only when
 * there is something to do starts the work (cli/native/src/work.rs): uploading,
 * the heartbeat, and asking whether commands from other machines wait. Node
 * (work.ts) starts only for what needs it. This file keeps the times sf's
 * commands read back.
 */

export const CHECK_EVERY_MS = 60_000;
/**
 * Time between two heartbeats (BEAT_EVERY_MS in cli/native/src/work.rs): one small
 * update of this machine's last_seen. A machine not seen for ONLINE_WITHIN_MS
 * counts as offline (asleep, shut down, or its scheduler stopped).
 */
const BEAT_EVERY_MS = 5 * 60_000;
export const ONLINE_WITHIN_MS = 2 * BEAT_EVERY_MS;

/** Whether a machine last seen then is on now. */
export function isOnline(lastSeen: string | undefined, now = Date.now()): boolean {
  return Boolean(lastSeen) && now - Date.parse(lastSeen!) < ONLINE_WITHIN_MS;
}

/** Written by the work: when each kind of run is next due (see cli/native/src/check.rs). */
export function scheduleFile() {
  return path.join(sfStateDir(), 'schedule');
}

/** Its date is when a check last ran, which is how sf tells that the scheduler works. */
export function checkedFile() {
  return path.join(sfStateDir(), 'checked');
}
