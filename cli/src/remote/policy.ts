import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, sfStateDir, writeJson } from '../util.js';

/**
 * What this machine accepts from other machines and from teammates, beyond
 * looking after the machine itself. It lives in a local file, not in Supabase,
 * so nothing in the cloud can loosen it. Updating sf and signing agent
 * accounts in (MANAGE in protocol.ts) need no consent here: every machine
 * signed in to your project takes them from your other machines, signed, so
 * one machine can look after all of them.
 *
 * The database also keeps what a machine's owner offers a team
 * (sf_machines.team_commands, team_start), so it can refuse early and say why.
 * That is an offer only, which a sign-in alone can make: a teammate's command
 * is taken when `team` here agrees to it, and `team` is written only with the
 * owner's keys, by sf permission put machine on this machine or through a
 * signed, encrypted command from another of their machines.
 *
 * sf-check reads this file as text, for "enabled":true and "terminals":true
 * (check.rs), so nothing else in it may go by those two names.
 */
export interface Policy {
  /** Run commands from other machines at all. */
  enabled: boolean;
  /** Also start new sessions here, not only take messages for ones that exist. */
  start: boolean;
  /**
   * Also pass messages to sessions open in a terminal here, through the
   * agents' hooks. sf remote on turns it on and says so; kept apart, since it
   * reaches sessions you are working in, which the other kinds never touch.
   */
  terminals: boolean;
  /** Most sessions hosted at once. */
  maxSessions: number;
  /** The one team whose members' commands are taken here, while `enabled`. Without it, no teammate's. */
  team?: TeamConsent;
}

/** What this machine agreed to take from a team's members. */
export interface TeamConsent {
  /** The team (sf_teams.id), and its name for sf remote to show. */
  id: string;
  name: string;
  /**
   * The offer this yes answers (sf_machines.team_offer). The database gives the
   * row a new one whenever the team or what it may do there changes, so a yes
   * is never good for an offer made later, by whoever made it.
   */
  offer: string;
  /** Send to, approve, stop and attach to the team's sessions here. */
  commands: boolean;
  /** Start new sessions here. */
  start: boolean;
}

const DEFAULTS: Policy = { enabled: false, start: false, terminals: false, maxSessions: 4 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function policyFile() {
  return path.join(sfStateDir(), 'remote.json');
}

/** A team consent as a command, the database's answer or the file gave it, if it is whole. Anything else is none. */
export function teamConsent(v: unknown): TeamConsent | undefined {
  const t = v as Partial<Record<keyof TeamConsent, unknown>> | null;
  if (!t || typeof t !== 'object') return undefined;
  if (typeof t.id !== 'string' || typeof t.offer !== 'string' || typeof t.name !== 'string') return undefined;
  if (!UUID.test(t.id) || !UUID.test(t.offer) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(t.name)) return undefined;
  return { id: t.id.toLowerCase(), name: t.name, offer: t.offer.toLowerCase(), commands: t.commands === true, start: t.start === true };
}

export function loadPolicy(): Policy {
  try {
    const saved = JSON.parse(readFileSync(policyFile(), 'utf8'));
    const policy: Policy = { ...DEFAULTS, ...saved };
    const team = teamConsent(saved.team);
    if (team) policy.team = team;
    else delete policy.team;
    return policy;
  } catch {
    return { ...DEFAULTS };
  }
}

export function savePolicy(p: Partial<Policy>) {
  makeStateDir();
  writeJson(policyFile(), { ...loadPolicy(), ...p }, true);
}

/**
 * The offer the database holds for this machine now, or none: a yes given for
 * another one is dropped, so that sf remote shows what is true. The offer was
 * taken back, or changed, from somewhere that could not tell this machine,
 * and making it again takes the owner's keys.
 */
export function keepOffer(offer: unknown) {
  const t = loadPolicy().team;
  if (t && (typeof offer !== 'string' || offer.toLowerCase() !== t.offer)) savePolicy({ team: undefined });
}

/**
 * Why a teammate's command is not taken here, or nothing when it is: this
 * machine agreed to the offer its row holds now, for the team the database let
 * the sender through, and to this kind of command (start apart from the rest).
 * Anything missing is a no.
 */
export function teamRefusal(p: Policy, team: unknown, offer: unknown, kind: string): string | undefined {
  const t = p.team;
  const start = kind === 'start';
  const none =
    `this machine has not agreed to take ${start ? 'new sessions' : 'commands'} from the team: its owner runs ` +
    `sf permission put machine with ${start ? '--start' : '--commands'} on, on one of their own machines`;
  if (!t || typeof offer !== 'string' || offer.toLowerCase() !== t.offer) return none;
  if (typeof team !== 'string' || team.toLowerCase() !== t.id) return 'this machine agreed to take commands from another team, not from this one';
  return (start ? t.start : t.commands) === true ? undefined : none;
}

/** What a consent lets a team's members do: on the machine just named, or `here` for sf remote on the machine itself. */
export function teamLets(t: Pick<TeamConsent, 'commands' | 'start'>, here = false): string {
  const commands = `send to, approve, stop and attach to ${here ? 'sessions here' : 'its sessions'}`;
  return [t.commands && commands, t.start && `start sessions ${here ? 'here' : 'on it'}`].filter(Boolean).join(' and ');
}
