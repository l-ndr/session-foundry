/**
 * This machine and the others: accounts and their sign-ins, sf upgrade --on,
 * machines revoke, what uploads include (sf sync set, allow) and the
 * manager's skills.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { listAccounts } from '../accounts.js';
import type { AuthState, MachineAccounts } from '../auth.js';
import { askSecret } from '../prompt.js';
import { ADAPTERS } from '../agents/index.js';
import { listSessions, type Entry } from '../catalog.js';
import type { AgentName } from '../model.js';
import { bold, dim, green, shortPath, table, yellow } from '../render.js';
import { cliFile, oneLine as oneLineCut, relativeTime, stripControl as safe } from '../util.js';
import { connect, type Connection } from '../sync/connect.js';
import { machineNames } from '../remote/device.js';
import { loadProject, saveProject, type UploadSettings } from '../sync/supabase.js';
import { isOnline } from '../sync/check.js';
import { record, remember, replies } from '../remote/replies.js';
import { type Flags, requireConnection, printJson, NOT_SIGNED_IN, die, confirm, readStdin, onScreen } from './common.js';
import { everySession, findSession } from './sessions.js';
import { remoteFor, printReplies, queuedFollow, pickup } from './remote.js';
import { parseSkill } from '../../../setup/supabase/functions/sf-api/tools.js';

/**
 * sf sync allow: whole transcripts of these sessions go up, whatever sf sync
 * set says and however large they are. Storage is the user's to spend, so an
 * agent runs it only once the user has said which.
 */
export async function allowTranscripts(ids: string[], remove?: boolean) {
  if (!ids.length || ids.some((id) => !id.trim())) die('usage: sf sync allow <id>... [--remove]');
  const cfg = loadProject() ?? die(NOT_SIGNED_IN);
  const entries = listSessions();
  const selected: Entry[] = [];
  for (const id of ids) {
    try {
      selected.push(findSession(entries, id));
    } catch {
      // sf ls --all lists other machines' sessions too, under ids of its own. A transcript
      // is on the machine its session ran on, and going up whole is that machine's to allow.
      const e = findSession(await everySession(true), id);
      const whose = `${safe(e.machine ?? '')}${e.owner ? ` (${safe(e.owner)}'s)` : ''}`;
      if (e.machine) die(`${e.id} is a session of ${whose}, and its transcript is there. On that machine: sf sync allow ${e.nativeId}${remove ? ' --remove' : ''}`);
      selected.push(e);
    }
  }
  const allow = new Set(cfg.upload?.allow);
  for (const e of selected) {
    if (remove) allow.delete(e.path);
    else allow.add(e.path);
  }
  saveProject({ ...cfg, upload: { ...cfg.upload, allow: [...allow] } });
  for (const e of selected) {
    process.stdout.write(`${e.id} "${oneLineCut(safe(e.title ?? ''), 50)}": ${remove ? 'follows sf sync set again' : 'its whole transcript goes up with the next sync'}.\n`);
  }
}

/** What sf sync set changes: how each setting (on or off) is stored, and how it reads now. */
const UPLOAD_SETTINGS: Record<string, { read(u: UploadSettings): string; write(u: UploadSettings, value: string): void }> = {
  transcripts: { read: (u) => (u.transcripts === 'all' ? 'on' : 'off'), write: (u, x) => void (x === 'on' ? (u.transcripts = 'all') : delete u.transcripts) },
  files: { read: (u) => u.files ?? 'on', write: (u, x) => void (x === 'off' ? (u.files = 'off') : delete u.files) },
};

/** sf sync set: what uploads from this machine include, for sf sync and the daemon alike. */
export function syncSettings(name: string | undefined, value: string | undefined, json?: boolean) {
  const cfg = loadProject() ?? die(NOT_SIGNED_IN);
  const upload: UploadSettings = { ...cfg.upload };
  if (name !== undefined) {
    const s = Object.hasOwn(UPLOAD_SETTINGS, name) ? UPLOAD_SETTINGS[name] : die(`No setting "${name}". They are: ${Object.keys(UPLOAD_SETTINGS).join(', ')}.`);
    if (value !== 'on' && value !== 'off') die(`usage: sf sync set ${name} on|off`);
    s.write(upload, value);
    saveProject({ ...cfg, upload });
  }
  const now = Object.fromEntries(Object.entries(UPLOAD_SETTINGS).map(([k, s]) => [k, s.read(upload)]));
  if (json) return printJson(now);
  process.stdout.write(table(Object.entries(now).map(([k, x]) => [k, x])) + '\n');
  if (name !== undefined) process.stdout.write(dim('Saved for every upload from now on; sf sync uploads now.\n'));
}

/**
 * sf skills: the skills the manager session saved in Supabase (sync/skills.ts),
 * for the manager on any machine. Reads and writes go to the cloud only.
 */
export async function skillsCommand(rest: string[], v: Flags) {
  const conn = requireConnection();
  const sk = await import('../sync/skills.js');
  const names = () => machineNames(conn.sb, conn.keys);
  const [sub, ...args] = rest;
  const one = () => args[0] ?? die(`usage: sf skills ${sub} <name>`);
  switch (sub) {
    case undefined: {
      const [list, machines] = await Promise.all([sk.listSkills(conn.sb, { deleted: v.removed }), names()]);
      const rows = list.map((s) => ({ ...s, machine: s.machine_id ? (machines.get(s.machine_id) ?? null) : null }));
      if (v.json) return printJson(rows);
      if (!rows.length) {
        return void process.stdout.write(v.removed ? 'No removed skills.\n' : 'No skills yet. sf skills save <SKILL.md> saves one; the manager session (sf mcp --manager) saves its own.\n');
      }
      process.stdout.write(table(rows.map((s) => [s.name, `v${s.version}`, relativeTime(s.updated_at), s.machine ?? '', dim(oneLineCut(safe(s.description), 70))])) + '\n');
      if (!v.removed) process.stdout.write(dim('sf skills show <name> prints one. The manager session (sf mcp --manager) gets this list when it starts.\n'));
      return;
    }
    case 'show': {
      const version = args[1] === undefined ? undefined : Number(args[1].replace(/^v/, ''));
      if (version !== undefined && !(Number.isInteger(version) && version > 0)) die('usage: sf skills show <name> [<version number>]');
      const s = await sk.getSkill(conn.sb, one(), version);
      const kept = await sk.skillVersions(conn.sb, s.name).catch(() => []);
      if (v.json) return printJson({ ...s, versions: kept.map((k) => k.version) });
      const body = onScreen(s.body ?? '');
      process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
      const older = kept.filter((k) => k.version !== s.version).map((k) => k.version);
      process.stderr.write(dim(`${s.name} v${s.version}, saved ${relativeTime(s.updated_at)}${older.length ? `; also kept: ${older.join(', ')} (sf skills show ${s.name} <version>)` : ''}\n`));
      return;
    }
    case 'save': {
      const given = args[0] ?? die('usage: sf skills save <SKILL.md, its folder, or - for stdin> [--base <version>]');
      const base = v.base === undefined ? undefined : /^\d+$/.test(v.base) ? Number(v.base) : die('--base takes a version number (0: a new skill)');
      if (given === '-') {
        const saved = await sk.saveSkill(conn.sb, conn.cfg.machineId, await readStdin(), { base });
        if (v.json) return printJson(saved);
        return void process.stdout.write(`Saved ${saved.name} (v${saved.version}).\n`);
      }
      const { existsSync, readdirSync, readFileSync, statSync } = await import('node:fs');
      const file = existsSync(given) && statSync(given).isDirectory() ? path.join(given, 'SKILL.md') : given;
      if (!existsSync(file)) die(`No ${file}.`);
      const text = readFileSync(file, 'utf8');
      const fm = parseSkill(text);
      // A folder's name is the skill's name when the frontmatter has none, as Claude Code reads it.
      const inFolder = path.basename(file) === 'SKILL.md';
      const name = fm.name || !inFolder ? undefined : path.basename(path.dirname(path.resolve(file)));
      const saved = await sk.saveSkill(conn.sb, conn.cfg.machineId, text, { name, base });
      if (v.json) return printJson(saved);
      const others = readdirSync(path.dirname(file)).filter((f) => f !== 'SKILL.md' && !f.startsWith('.'));
      process.stdout.write(`Saved ${saved.name} (v${saved.version}).\n`);
      if (saved.redacted) process.stdout.write(yellow('A secret in it was replaced with [REDACTED:...] before it went up.\n'));
      if (others.length && inFolder) process.stdout.write(dim(`Only SKILL.md goes up; ${others.join(', ')} stayed here.\n`));
      return;
    }
    case 'rm': {
      await sk.removeSkill(conn.sb, conn.cfg.machineId, one());
      if (v.json) return printJson({ name: one(), removed: true });
      return void process.stdout.write(`Removed ${one()}. sf skills restore ${one()} brings it back.\n`);
    }
    case 'restore': {
      await sk.restoreSkill(conn.sb, conn.cfg.machineId, one());
      if (v.json) return printJson({ name: one(), restored: true });
      return void process.stdout.write(`Restored ${one()}.\n`);
    }
    default:
      die('usage: sf skills [show|save|rm|restore] <name>  (the sf-control skill: sf teach)');
  }
}

/** How a sign-in state reads in a table. */
function signedIn(st: AuthState | undefined): string {
  if (!st) return dim('not reported');
  if (st.state === 'signed-in') return green('signed in');
  if (st.state === 'signed-out') return yellow('signed out');
  return dim(`unknown${st.detail ? ` (${safe(st.detail)})` : ''}`);
}

/** Sends this machine's account report now, if signed in to sync; never holds sf up for long. */
export async function reportHere(states?: AuthState[]) {
  const conn = connect();
  if (!conn) return;
  const send = import('../auth.js').then(async ({ checkAll, sendReport }) =>
    sendReport(conn.sb, conn.keys, conn.cfg.machineId, states ?? await checkAll()));
  await Promise.race([send.catch(() => undefined), new Promise((r) => setTimeout(r, 3000).unref())]);
}

/** sf accounts: this machine's accounts and whether each is signed in; --all: every machine's, as last reported. */
export async function accountsList(v: Flags) {
  const { checkAll, readReports } = await import('../auth.js');
  const here = await checkAll();
  await reportHere(here);
  const accounts = listAccounts();
  if (!v.all) {
    const rows = accounts.map((a) => ({ a, st: here.find((s) => s.agent === a.agent && s.account === a.name) }));
    if (v.json) {
      const out = rows.map(({ a, st }) => ({ agent: a.agent, name: a.name, state: st?.state ?? 'unknown', method: st?.method ?? null, email: st?.email ?? ADAPTERS[a.agent].email(a.dir) ?? null, expiresAt: st?.expiresAt ?? null, dir: a.dir }));
      return printJson(out);
    }
    if (!rows.length) return void process.stdout.write('No agent accounts found. Add one: sf accounts add claude work\n');
    const t = rows.map(({ a, st }) => [a.agent, a.name, signedIn(st), st?.email ?? ADAPTERS[a.agent].email(a.dir) ?? '', shortPath(a.dir)]);
    process.stdout.write(table([[bold('agent'), bold('name'), bold('sign-in'), bold('as'), bold('folder')], ...t]) + '\n');
    if (rows.some((r) => r.st?.state === 'signed-out')) process.stdout.write(dim('Sign one in: sf accounts login <agent> <name>\n'));
    return;
  }
  const conn = requireConnection();
  let reports: MachineAccounts[];
  try {
    reports = await readReports(conn.sb, conn.keys);
  } catch (err) {
    die((err as Error).message);
  }
  // This machine's own answer is the one just checked, not its last report.
  const machines = reports
    .filter((m) => !m.revoked)
    .map((m) => (m.machineId === conn.cfg.machineId ? { ...m, accounts: here, reportedAt: new Date().toISOString() } : m));
  if (v.json) {
    const out = machines.map((m) => ({
      machine: m.machine,
      thisMachine: m.machineId === conn.cfg.machineId,
      online: m.machineId === conn.cfg.machineId || (m.lastSeen ? isOnline(m.lastSeen) : false),
      lastSeen: m.lastSeen ?? null,
      reportedAt: m.reportedAt ?? null,
      ageSeconds: m.reportedAt ? Math.round((Date.now() - Date.parse(m.reportedAt)) / 1000) : null,
      problem: m.problem ?? null,
      accounts: m.accounts.map((a) => ({ agent: a.agent, name: a.account, state: a.state, method: a.method ?? null, email: a.email ?? null, expiresAt: a.expiresAt ?? null, checkedAt: a.checkedAt })),
    }));
    return printJson(out);
  }
  for (const m of machines) {
    const self = m.machineId === conn.cfg.machineId;
    const online = self || (m.lastSeen ? isOnline(m.lastSeen) : false);
    const when = self ? 'checked now' : m.reportedAt ? `reported ${relativeTime(m.reportedAt)}` : 'never reported';
    process.stdout.write(`${bold(m.machine)}${self ? ' (this one)' : ''} ${online ? green('online') : yellow('offline')}, ${dim(when)}\n`);
    if (m.problem) process.stdout.write(`  ${dim(safe(m.problem))}\n`);
    if (m.accounts.length) process.stdout.write(table(m.accounts.map((a) => ['  ' + a.agent, a.account, signedIn(a), a.email ?? ''])) + '\n');
  }
  if (machines.some((m) => m.accounts.some((a) => a.state === 'signed-out'))) process.stdout.write(dim('Sign one in from here: sf accounts login <agent> <name> --on <machine>\n'));
}

/** sf accounts login --on: start the sign-in there (its link comes back through sf replies), or pass it Claude's code. */
export async function accountsLoginOn(agent: AgentName, name: string | undefined, v: Flags, add = false) {
  const conn = requireConnection();
  const client = await remoteFor(conn);
  const m = client.machine(v.on!);
  if (v.code) {
    if (!ADAPTERS[agent].remoteLoginPastes) die(`${agent} needs no code sent back: enter the code from sf replies on the sign-in page.`);
    // A code on the command line would be visible to other processes; it comes on stdin.
    const code = (process.stdin.isTTY ? await askSecret('Code from the sign-in page:') : await readStdin()).trim();
    if (!code) die('No code given. Paste the code from the sign-in page, or pipe it in.');
    const sent = await client.toMachine(m, { kind: 'login-code', agent, account: name, code });
    remember(record(sent, 'login-code', { agent, account: name }));
    if (!v.json) process.stdout.write(dim(`Sent the code to ${m.name}.\n`));
    return queuedFollow(client, conn, sent.row.id, v, 'sf replies --wait 2 shows whether the sign-in worked.');
  }
  const sent = await client.toMachine(m, { kind: 'login', agent, account: name, ...(add ? { add: true } : {}) });
  remember(record(sent, 'login', { agent, account: name }));
  if (!v.json) process.stdout.write(dim(`Asked ${m.name} to start a ${agent} sign-in${name ? ` for ${name}` : ''}.\n`));
  return queuedFollow(client, conn, sent.row.id, v, 'Its link: sf replies --wait 2');
}

/** sf accounts rename (to) and rm, here or with --on: what that machine did comes back through sf replies. */
export async function accountsChange(agent: AgentName, name: string, to: string | undefined, v: Flags) {
  if (v.on) {
    const conn = requireConnection();
    const client = await remoteFor(conn);
    const m = client.machine(v.on);
    const sent = await client.toMachine(m, { kind: 'account', agent, account: name, ...(to !== undefined && { to }) });
    remember(record(sent, 'account', { agent, account: name }));
    if (!v.json) process.stdout.write(dim(`Asked ${m.name}.\n`));
    return queuedFollow(client, conn, sent.row.id, v, 'sf replies --wait 2 shows whether it did.');
  }
  if (v.waitMs) die('--wait goes with --on <machine>.');
  const { dropAccount, moveAccount } = await import('../remote/switch.js');
  const text = to === undefined ? dropAccount(agent, name) : moveAccount(agent, name, to);
  await reportHere();
  if (v.json) return printJson({ agent, name: to ?? name, ...(to === undefined ? { removed: true } : { was: name }) });
  process.stdout.write(`${text}\n`);
}

/**
 * sf upgrade --on / --all: queues the update on those machines and returns
 * (each answers through sf replies); --all then updates this machine too.
 */
export async function upgradeOn(v: Flags) {
  if (v['no-update']) die('--no-update goes with sf upgrade here, not --on or --all.');
  if (v.on && v.all) die('Give --on <machine> or --all, not both.');
  const conn = requireConnection();
  const client = await remoteFor(conn);
  const targets = v.all ? [...client.trusted.values()].filter((m) => m.id !== conn.cfg.machineId) : [client.machine(v.on!)];
  const sent: { message: string; machine: string; state: 'sent'; expect: ReturnType<typeof pickup> }[] = [];
  for (const m of targets) {
    const s = await client.toMachine(m, { kind: 'upgrade' });
    remember(record(s, 'upgrade', {}));
    sent.push({ message: s.row.id, machine: m.name, state: 'sent', expect: pickup(client, m, 'a day') });
  }
  if (v.json && !v.all && !v.waitMs) return printJson(sent[0]);
  if (!v.json) {
    if (!targets.length) process.stdout.write(dim('No other machine takes commands yet (it needs sf login there).\n'));
    for (const s of sent) process.stdout.write(dim(`Asked ${s.machine} to update sf. ${s.expect.text}\n`));
  }
  if (v.all) {
    // This machine last, and in its own process: the update replaces the code running now.
    const here = spawnSync(process.execPath, [cliFile(), 'upgrade'], { stdio: ['inherit', v.json ? 2 : 'inherit', 'inherit'] });
    if (here.status !== 0) process.exitCode = here.status ?? 1;
    if (v.json && !v.waitMs) return printJson({ here: here.status === 0 ? 'done' : 'error', sent });
  }
  if (v.waitMs) return printReplies(await replies(client, conn, { waitMs: v.waitMs, only: sent.map((s) => s.message) }), v.json);
  if (!v.json && sent.length) process.stdout.write(dim('How each went: sf replies --wait 15\n'));
}

/** What sf machines revoke ends besides the machine, since Supabase can't end one sign-in alone. */
const EVERY_OTHER = 'every other sign-in of yours: your other machines, every API token (sf tokens) and the web app';

/**
 * sf machines revoke: the machine is cut off for good, and every other sign-in ends, at once
 * (the database asks whether a sign-in is still there, sf_session_live). By the name sf machines
 * shows: the one the machine signed, or the start of its id.
 */
export async function revokeMachine(conn: Connection, name: string | undefined, yes?: boolean) {
  if (!name) die('usage: sf machines revoke <name>');
  const [names, mine] = await Promise.all([
    machineNames(conn.sb, conn.keys),
    conn.sb.selectAll<{ id: string; revoked_at: string | null }>('sf_machines', `select=id,revoked_at&owner_id=eq.${await conn.sb.userId()}&order=id.asc`),
  ]);
  const found = mine.filter((m) => names.get(m.id) === name);
  if (!found.length) die(`No machine named "${name}". See: sf machines`);
  const rows = found.filter((m) => !m.revoked_at);
  // A guess could cut off the wrong one, and revoking can't be undone.
  if (rows.length > 1) die(`${rows.length} machines are named "${name}". Run sf machines rename <name> on the one you keep, then this again.`);
  if (rows[0]?.id === conn.cfg.machineId) die('That is this machine; use sf logout here instead.');
  if (!yes && !(await confirm(`Revoke "${name}"? It is cut off for good, and this ends ${EVERY_OTHER}. Afterwards, run sf login on the machines you keep and make new tokens.`))) die('cancelled (use -y to skip the question)');
  if (rows[0]) await conn.sb.update('sf_machines', `id=eq.${rows[0].id}`, { revoked_at: new Date().toISOString() });
  // Supabase can't end one specific machine's sign-in, so end all others; signing in again needs your email.
  // If this fails, the same command does it again, for a machine revoked already.
  await conn.sb.signOutOthers().catch((err) => die(`"${name}" is revoked, but it and your other sign-ins are not ended yet (${(err as Error).message}). Run this again.`));
  process.stdout.write(
    `Revoked "${name}" and ended ${EVERY_OTHER}.\n` +
      `Run sf login on the machines you keep, and make new tokens (sf tokens create).\n` +
      `The revoked machine still holds what it downloaded and a copy of your content key. If whoever has it can also sign in as you, revoking doesn't keep them out: only a new key would, and sf can't change the key yet (SECURITY.md).\n`,
  );
}
