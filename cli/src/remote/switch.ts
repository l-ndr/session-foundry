import { findAccount, removeAccount, renameAccount } from '../accounts.js';
import type { AgentName } from '../model.js';
import { hooksStatus, installHooks, uninstallHooks } from '../hooks.js';
import { shortPath } from '../render.js';
import { installSkills, skillsInstalled, skillsWanted, uninstallSkills } from '../skills.js';
import { bgList, bgStop } from './claude-bg.js';
import { loadPolicy, savePolicy, teamLets, type TeamConsent } from './policy.js';
import { owned, realtimeRefused, removePresence, report, terminalKey } from './terminal.js';

const TRUST = 'Codex runs new hooks only once you trust them: in Codex, type /hooks and trust the ones from sf (once per account).';
/** Who else this machine lets in while remote control is on: the team it agreed to (sf team put machine). */
const teamLine = (t: Pick<TeamConsent, 'name' | 'commands' | 'start'>) => `Members of ${t.name} with the grant may ${teamLets(t, true)} (sf team rm machine <this machine> ends that).`;

/**
 * sf remote on and off: the one switch for who may use sf here, your other
 * machines and your agents. On gives the agents the skill that says how
 * (cli/src/skills.ts), and covers every kind of session, those open in a
 * terminal too, which need sf's hooks in the agents' settings (cli/src/hooks.ts);
 * off takes both out again. A team's members are let in by sf team
 * put machine, never by this switch, but only while it is on: so on says
 * whom it lets in again, and off stops them with everyone else.
 */
export function remoteOn(): { said: string; left?: string } {
  // The hooks first: a settings file sf can't change leaves everything as it was.
  let hooks;
  try {
    hooks = installHooks();
  } catch (err) {
    if (!loadPolicy().enabled) try { uninstallHooks(); } catch { /* the first error says which file */ }
    throw err;
  }
  savePolicy({ enabled: true, start: true, terminals: true });
  const lines = [`Remote control is on: your other machines can send messages and approvals to sessions here, also to those open in a terminal, and start new ones.`];
  if (hooks.length) lines.push(`For that, sf's hooks are in ${hooks.map((h) => shortPath(h.file)).join(', ')}. Sessions already open get them once started again.`);
  try {
    if (installSkills().length) lines.push("Claude Code and Codex here know how to run sf for you: sf's skill is in their skills folders.");
  } catch (err) {
    lines.push(`Your agents here don't have sf's skill: ${(err as Error).message}`);
  }
  const team = remoteStatus().team;
  if (team) lines.push(teamLine(team));
  return { said: lines.join('\n'), left: hooks.some((h) => h.account.agent === 'codex') ? TRUST : undefined };
}

export async function remoteOff(): Promise<string> {
  // The policy first: it stops everything at once, whatever becomes of the hooks.
  savePolicy({ enabled: false, start: false, terminals: false });
  uninstallSkills();
  uninstallHooks();
  const off = "Remote control is off for this machine, and sf's skill and hooks are out of Claude Code and Codex. It can still send to your other machines, and still takes updates and agent sign-ins from them.";
  const problems = await stopOwned();
  if (!problems.length) return off;
  return `${off}\nIt could not stop all the Claude sessions running in the background for your other machines (${problems.join('; ')}): claude agents lists them, and claude stop <id> ends one.`;
}

/**
 * Claude's background sessions that sf runs for other machines go on by
 * themselves, so they are stopped here; the service ends the rest within a
 * minute (turnedOff in service.ts). One that a person has open in a terminal is not in this list.
 * Returns what went wrong; one that fails doesn't keep the others going.
 */
async function stopOwned(): Promise<string[]> {
  const problems = new Set<string>();
  const failed = (err: unknown) => void problems.add((err as Error).message);
  const lists = new Map<string, Awaited<ReturnType<typeof bgList>>>();
  for (const o of owned()) {
    const dir = o.dir ?? findAccount('claude').dir;
    if (!lists.has(dir)) lists.set(dir, await bgList(dir).catch((err) => (failed(err), [])));
    const bg = lists.get(dir)!.find((s) => s.pid && terminalKey('claude', s.sessionId) === o.key);
    if (!bg) continue;
    try {
      await bgStop(dir, bg.id);
    } catch (err) {
      failed(err);
      continue;
    }
    // Its hooks say nothing now, so the service passes this on.
    report(o.key, { session: o.session, events: [{ k: 'ended', text: 'stopped' }] });
    removePresence(o.key);
  }
  return [...problems];
}

/** Puts this sf's hooks and skill in where remote control uses them and they are missing or another version's (sf upgrade). Returns what is left for the person to do. */
export function refreshAgents(): string | undefined {
  const p = loadPolicy();
  const old = p.enabled && p.terminals ? hooksStatus().filter((h) => !h.current) : [];
  if (old.length) installHooks();
  // Only where the skill was agreed to: machines that said yes before it came with remote control didn't.
  if (p.enabled && skillsWanted()) try { installSkills(); } catch { /* somebody else's is in its place, which sf remote on says */ }
  return old.some((h) => h.account.agent === 'codex') ? TRUST : undefined;
}

export function remoteStatus() {
  const p = loadPolicy();
  const terminals = p.enabled && p.terminals;
  return {
    enabled: p.enabled,
    start: p.enabled && p.start,
    terminals,
    /** Accounts whose sessions in a terminal can't be reached, for want of sf's hooks. */
    missingHooks: terminals ? hooksStatus().filter((h) => !h.current).map((h) => `${h.account.agent}/${h.account.name}`) : [],
    /** Whether the agents here have sf's skill. */
    skill: p.enabled && skillsInstalled(),
    /** Why messages to terminals take up to a minute, when they do. */
    realtimeRefused: (terminals && realtimeRefused()) || null,
    /** The team whose members' commands this machine agreed to take, and which of them it takes now. */
    team: p.enabled && p.team && (p.team.commands || (p.team.start && p.start)) ? { name: p.team.name, commands: p.team.commands, start: p.team.start && p.start } : null,
  };
}

export function remoteText(s: ReturnType<typeof remoteStatus>): string {
  if (!s.enabled) return 'Remote control is off for this machine (sf remote on). Updates and agent sign-ins from your machines come either way.';
  const lines = ['Remote control is on for this machine.'];
  if (!s.start) lines.push('Other machines cannot start sessions here (sf remote on allows it).');
  if (!s.terminals) lines.push('Messages do not reach sessions open in a terminal (sf remote on allows it).');
  if (s.missingHooks.length) lines.push(`sf's hooks are missing or out of date in ${s.missingHooks.join(', ')}: run sf remote on again.`);
  if (!s.skill) lines.push("Claude Code and Codex here don't have sf's skill: run sf remote on again.");
  if (s.realtimeRefused) lines.push(`Messages to terminals arrive within a minute, not seconds (${s.realtimeRefused}): sf doctor says what to do.`);
  if (s.team) lines.push(teamLine(s.team));
  return lines.join('\n');
}

/** sf accounts rename, here or for another machine (service.ts). Returns what it did. */
export function moveAccount(agent: AgentName, name: string, to: string): string {
  renameAccount(agent, name, to);
  return `Renamed ${agent}/${name} to ${agent}/${to}.`;
}

/** sf accounts rm: off the list, and sf's hooks out of its settings. */
export function dropAccount(agent: AgentName, name: string): string {
  const acct = removeAccount(agent, name);
  let left = '';
  try {
    uninstallHooks(acct);
  } catch (err) {
    left = ` sf's hooks are still in its settings: ${(err as Error).message}.`;
  }
  return `Took ${agent}/${name} off the list. Its folder, sign-in and sessions stay in ${shortPath(acct.dir)}.${left}`;
}
