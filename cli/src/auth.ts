import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { listAccounts, type Account } from './accounts.js';
import { ADAPTERS, type AuthReading, type Launch } from './agents/index.js';
import type { AgentName } from './model.js';
import { ownName, type NamedRow } from './remote/device.js';
import { decryptText, encryptText, type Keys } from './sync/crypto.js';
import type { MachineRow, Supabase } from './sync/supabase.js';
import { envWith, makeStateDir, sfStateDir, writeJson } from './util.js';
import { program } from './program.js';

/**
 * Whether each agent account on a machine is signed in, as the agent itself
 * says (`claude auth status`, `codex login status`: fast, local, no network).
 * Each machine puts its own answer on its sf_machines row, encrypted, so
 * `sf accounts --all` shows every machine's accounts without asking them.
 * Tokens never leave the machine: only the state, the kind of login and the
 * email go up.
 */

export interface AuthState extends AuthReading {
  agent: AgentName;
  account: string;
  checkedAt: string;
}

/** How long one status check may take before it counts as unknown. */
const CHECK_TIMEOUT_MS = 15_000;
/** A report is sent at least this often, and sooner when a login file changes. */
const REPORT_EVERY_MS = 3600_000;

/** Runs a short command with the account's environment; returns its output (stdout and stderr) and exit code. */
export function capture(l: Launch, binary?: string, ms = CHECK_TIMEOUT_MS): Promise<{ out: string; code: number }> {
  const env = envWith(l.env);
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(...program(binary ?? l.command, l.args, env), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ out: (err as Error).message, code: 127 });
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      // What it started (npm's script starts the real program) can hold these open for as long as it likes.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ out: `${l.command} did not answer in time`, code: 127 });
    }, ms);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ out: err.code === 'ENOENT' ? `${l.command} is not installed or not on PATH` : err.message, code: 127 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ out, code: code ?? 1 });
    });
  });
}

/** One account's sign-in state, from the agent. */
export async function checkAccount(a: Account, binaries: Partial<Record<string, string>> = {}): Promise<AuthState> {
  const ad = ADAPTERS[a.agent];
  const r = await capture(ad.authStatus(a.dir), binaries[a.agent]);
  const reading: AuthReading = r.code === 127 ? { state: 'unknown', detail: r.out.trim().slice(0, 200) } : ad.readAuthStatus(r.out, r.code, a.dir);
  return { agent: a.agent, account: a.name, ...reading, checkedAt: new Date().toISOString() };
}

/** Every account on this machine, checked side by side. */
export function checkAll(binaries: Partial<Record<string, string>> = {}): Promise<AuthState[]> {
  return Promise.all(listAccounts().map((a) => checkAccount(a, binaries)));
}

// ---- Reports to Supabase ----

const aad = (machine: string) => `sf-accounts-v1:${machine}`;

export async function sendReport(sb: Supabase, keys: Keys, machine: string, states: AuthState[]) {
  const at = new Date().toISOString();
  await sb.update('sf_machines', `id=eq.${machine}`, { accounts: encryptText(keys, JSON.stringify(states), aad(machine)), accounts_at: at });
  saveReported(fingerprint(), Date.now());
}

export interface MachineAccounts {
  machine: string;
  machineId: string;
  lastSeen?: string;
  revoked: boolean;
  /** When the machine last reported; undefined if it never did. */
  reportedAt?: string;
  accounts: AuthState[];
  /** Set when the report could not be read. */
  problem?: string;
}

/** What every machine last reported. */
export async function readReports(sb: Supabase, keys: Keys): Promise<MachineAccounts[]> {
  type Row = MachineRow & NamedRow & { accounts: string | null; accounts_at: string | null };
  const rows = await sb.selectAll<Row>('sf_machines', `select=id,name,name_tag,last_seen,revoked_at,accounts,accounts_at&owner_id=eq.${await sb.userId()}&platform=neq.web&order=name.asc,id.asc`);
  return rows.map((r) => {
    const base = { machine: ownName(keys, r), machineId: r.id, lastSeen: r.last_seen ?? undefined, revoked: Boolean(r.revoked_at), reportedAt: r.accounts_at ?? undefined, accounts: [] as AuthState[] };
    if (!r.accounts) return base;
    try {
      return { ...base, accounts: JSON.parse(decryptText(keys, r.accounts, aad(r.id))) as AuthState[] };
    } catch (err) {
      return { ...base, problem: (err as Error).message };
    }
  });
}

// ---- When to report ----

const reportedFile = () => path.join(sfStateDir(), 'accounts-reported.json');

/** Which accounts there are and when their login files last changed. */
function fingerprint(): string {
  return listAccounts()
    .map((a) => {
      const times = ADAPTERS[a.agent].credentialFiles(a.dir).map((f) => {
        try {
          return statSync(f).mtimeMs;
        } catch {
          return 0;
        }
      });
      return `${a.agent}/${a.name}:${times.join(',')}`;
    })
    .sort()
    .join(';');
}

/** Counts a failed report as done for the hour, so it isn't retried (and logged) every run. */
export function markReported() {
  saveReported(fingerprint(), Date.now());
}

function saveReported(print: string, at: number) {
  makeStateDir();
  writeJson(reportedFile(), { at, print });
}

/** Due once an hour, or as soon as an account is added or a login file changes. */
export function reportIsDue(now = Date.now()): boolean {
  try {
    const r = JSON.parse(readFileSync(reportedFile(), 'utf8'));
    return now - r.at >= REPORT_EVERY_MS || r.print !== fingerprint();
  } catch {
    return true;
  }
}
