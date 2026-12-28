/**
 * How busy a machine is, so a new session can go where there is room.
 *
 * Each machine measures itself with its heartbeat (every 5 minutes, or with an
 * upload) and writes three plain numbers to its sf_machines row: CPU count,
 * the 1-minute load average and the share of memory still available. They
 * hold no user content, so they need no content key, which keeps the
 * heartbeat cheap. The heartbeat is the native program's
 * (cli/native/src/load.rs); measureLoad here measures this machine the same way
 * when sf new weighs it. Readers treat a reading older than a machine's
 * online window as unknown, and an unknown load never stops anything.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { ownName, type NamedRow } from './remote/device.js';
import type { Keys } from './sync/crypto.js';
import type { Supabase } from './sync/supabase.js';
import { isOnline, ONLINE_WITHIN_MS } from './sync/check.js';

/** What a heartbeat writes; null where the system doesn't tell. */
export interface LoadSample {
  cpus: number | null;
  load1: number | null;
  mem_free_pct: number | null;
  load_at: string;
}

/** Load per CPU at or over this means busy: every core has work waiting. */
const BUSY_LOAD_PER_CPU = 0.9;
/** Memory available at or under this share (in percent) means busy: a new agent would push it to swap. */
const BUSY_MEM_FREE_PCT = 10;
/** A session updated this recently counts as active on its machine. */
export const ACTIVE_WITHIN_MS = 15 * 60_000;

/** This machine, now. Quick: one file read on Linux, one short sysctl on macOS. */
export function measureLoad(): LoadSample {
  const cpus = os.availableParallelism();
  // Windows has no load average (Node reports zeros).
  const load1 = process.platform === 'win32' ? null : round2(os.loadavg()[0]);
  return { cpus, load1, mem_free_pct: memFreePct(), load_at: new Date().toISOString() };
}

function memFreePct(): number | null {
  try {
    if (process.platform === 'linux') {
      // MemAvailable counts the page cache that can be given back; free memory alone is always low.
      const info = readFileSync('/proc/meminfo', 'utf8');
      const kb = (k: string) => Number(info.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1]);
      const total = kb('MemTotal');
      const avail = kb('MemAvailable');
      if (total > 0 && avail >= 0) return Math.round((avail / total) * 100);
    }
    if (process.platform === 'darwin') {
      // What Activity Monitor's memory pressure is drawn from; os.freemem() leaves out cached pages.
      const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
      const n = Number(out.trim());
      if (Number.isFinite(n) && n >= 0 && n <= 100) return Math.round(n);
    }
    if (process.platform === 'win32') return Math.round((os.freemem() / os.totalmem()) * 100);
  } catch {
    /* unknown */
  }
  return null;
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/** A machine as sf new weighs it. */
export interface MachineLoad {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeen: string;
  revoked: boolean;
  thisMachine: boolean;
  cpus: number | null;
  load1: number | null;
  memFreePct: number | null;
  /** Sessions updated on it in the last 15 minutes, open in a terminal or hosted. */
  activeSessions: number;
  /** When the numbers were measured; null when it has never sent any, or they are too old to go by. */
  loadAt: string | null;
  /** Why it counts as busy: "cpu" and/or "memory". Empty when it isn't, or nobody knows. */
  busy: string[];
}

/** Why a machine with these numbers is busy; empty when it isn't or the numbers are unknown. */
export function busyReasons(l: { cpus: number | null; load1: number | null; memFreePct: number | null }): string[] {
  const out: string[] = [];
  if (l.cpus && l.load1 != null && l.load1 / l.cpus >= BUSY_LOAD_PER_CPU) out.push('cpu');
  if (l.memFreePct != null && l.memFreePct <= BUSY_MEM_FREE_PCT) out.push('memory');
  return out;
}

/** How full a machine is, 0 = idle; the larger of CPU and memory use, plus a little per active session. */
function loadScore(m: MachineLoad): number {
  const cpu = m.cpus && m.load1 != null ? m.load1 / m.cpus : 0.5;
  const mem = m.memFreePct != null ? 1 - m.memFreePct / 100 : 0.5;
  return Math.max(cpu, mem) + 0.05 * m.activeSessions;
}

/** The row a heartbeat wrote, turned into what sf new weighs. Readings older than the online window don't count. */
export function machineLoad(
  row: { id: string; name: string; platform?: string; last_seen?: string; revoked_at?: string | null; cpus?: number | null; load1?: number | null; mem_free_pct?: number | null; load_at?: string | null },
  self: string,
  active: number,
  now = Date.now(),
): MachineLoad {
  const fresh = Boolean(row.load_at) && now - Date.parse(row.load_at!) < ONLINE_WITHIN_MS;
  const l = { cpus: fresh ? (row.cpus ?? null) : null, load1: fresh ? (row.load1 ?? null) : null, memFreePct: fresh ? (row.mem_free_pct ?? null) : null };
  return {
    id: row.id,
    name: row.name,
    platform: row.platform ?? '',
    online: !row.revoked_at && isOnline(row.last_seen, now),
    lastSeen: row.last_seen ?? '',
    revoked: Boolean(row.revoked_at),
    thisMachine: row.id === self,
    ...l,
    activeSessions: active,
    loadAt: fresh ? row.load_at! : null,
    busy: busyReasons(l),
  };
}

/**
 * Machines that could take a new session instead of a busy one: online, not
 * busy, with a known load, least busy first. Unknown loads are left out: a
 * suggestion should rest on a reading.
 */
export function suggestInstead(all: MachineLoad[], busyId: string, accept: (m: MachineLoad) => boolean = () => true): MachineLoad[] {
  return all
    .filter((m) => m.id !== busyId && m.online && !m.revoked && m.loadAt && (m.load1 != null || m.memFreePct != null) && !m.busy.length && accept(m))
    .sort((a, b) => loadScore(a) - loadScore(b));
}

/** One line for a person: "load 7.2 on 8 CPUs, 6% memory free, 3 active sessions". */
export function describeLoad(m: MachineLoad): string {
  const parts: string[] = [];
  if (m.load1 != null) parts.push(`load ${m.load1}${m.cpus ? ` on ${m.cpus} CPUs` : ''}`);
  if (m.memFreePct != null) parts.push(`${m.memFreePct}% memory free`);
  if (m.activeSessions) parts.push(`${m.activeSessions} active session${m.activeSessions === 1 ? '' : 's'}`);
  return parts.join(', ') || 'load unknown';
}

/** For --json: the numbers an agent needs, without ids. */
export function loadJson(m: MachineLoad) {
  return {
    machine: m.name,
    online: m.online,
    busy: m.busy,
    cpus: m.cpus,
    load1: m.load1,
    memFreePct: m.memFreePct,
    activeSessions: m.activeSessions,
    loadAt: m.loadAt,
    ageSeconds: m.loadAt ? Math.max(0, Math.round((Date.now() - Date.parse(m.loadAt)) / 1000)) : null,
  };
}

/**
 * Every machine's load as last reported, with this one measured now: two small
 * requests at once. Each under the name it signed (ownName).
 */
export async function fetchLoads(sb: Pick<Supabase, 'selectAll' | 'userId'>, keys: Keys, self: string, now = Date.now()): Promise<MachineLoad[]> {
  const since = new Date(now - ACTIVE_WITHIN_MS).toISOString();
  // Only this person's: team members' machines and sessions show up in reads too, and sf never starts work there.
  // And not "web", which only holds sessions saved through sf-api (sf_save).
  const mine = `&owner_id=eq.${await sb.userId()}`;
  const [rows, recent] = await Promise.all([
    sb.selectAll<Parameters<typeof machineLoad>[0] & NamedRow>('sf_machines', `select=id,name,name_tag,platform,last_seen,revoked_at,cpus,load1,mem_free_pct,load_at${mine}&platform=neq.web&order=last_seen.desc,id.asc`),
    sb.selectAll<{ machine_id: string; host_machine: string | null }>('sf_sessions', `select=machine_id,host_machine&updated_at=gte.${encodeURIComponent(since)}${mine}&deleted_at=is.null&order=id.asc`).catch(() => []),
  ]);
  const active = new Map<string, number>();
  for (const s of recent) {
    const at = s.host_machine ?? s.machine_id;
    active.set(at, (active.get(at) ?? 0) + 1);
  }
  return rows.map((r) => machineLoad({ ...r, name: ownName(keys, r), ...(r.id === self && measureLoad()) }, self, active.get(r.id) ?? 0, now));
}
