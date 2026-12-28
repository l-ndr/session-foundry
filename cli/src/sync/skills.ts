/**
 * Saved skills: SKILL.md files the manager session (the one that looks after
 * the other sessions through sf mcp --manager) saves in Supabase to use
 * again, on any machine, and later for a team. One sf_skills row per name
 * with the whole SKILL.md; every save keeps the version it replaces
 * (sf_skill_versions).
 *
 * What a machine saves goes through its own redactor here, like everything else
 * sf uploads, because it is stored readable. What a person writes in the web app
 * goes through the same one in sf-api (skills_save there).
 * sf-api reads them for the manager only (sf-api/mcp/manager): their names
 * and descriptions in its instructions when it connects, the text with
 * skills_show. Nothing is copied into the agents' skill folders, so other
 * sessions never see them.
 */
import { checkSkill, SKILL_NAME } from '../../../setup/supabase/functions/sf-api/tools.js';
import { redactText } from './redact.js';
import { type Supabase } from './supabase.js';

export interface Skill {
  name: string;
  description: string;
  version: number;
  updated_at: string;
  machine_id: string | null;
  session_id: string | null;
  /** The whole SKILL.md (only when asked for). */
  body?: string;
  deleted_at?: string | null;
}

const COLUMNS = 'select=name,description,version,updated_at,machine_id,session_id';

export async function listSkills(sb: Supabase, o: { deleted?: boolean } = {}): Promise<Skill[]> {
  return sb.selectAll<Skill>('sf_skills', `${COLUMNS},deleted_at&${o.deleted ? 'deleted_at=not.is.null' : 'deleted_at=is.null'}&order=name.asc`);
}

/** One skill with its text: the current version, or an older one by number. */
export async function getSkill(sb: Supabase, name: string, version?: number): Promise<Skill> {
  if (!SKILL_NAME.test(name)) throw new Error(`No skill "${name}". sf skills lists them.`);
  const [cur] = await sb.select<Skill>('sf_skills', `${COLUMNS},body,deleted_at&name=eq.${name}`);
  if (!cur || (cur.deleted_at && version === undefined)) throw new Error(`No skill "${name}". sf skills lists them.`);
  if (version === undefined || version === cur.version) return cur;
  const [old] = await sb.select<Skill>('sf_skill_versions', `select=name,description,version,updated_at,machine_id,session_id,body&name=eq.${name}&version=eq.${version}`);
  if (!old) throw new Error(`${name} has no version ${version} (it is at ${cur.version}; the last 20 are kept).`);
  return old;
}

/** The versions kept of a skill, newest first, without their text. */
export async function skillVersions(sb: Supabase, name: string): Promise<Pick<Skill, 'version' | 'updated_at'>[]> {
  return sb.selectAll('sf_skill_versions', `select=version,updated_at&name=eq.${encodeURIComponent(name)}&order=version.desc`);
}

export interface SaveResult {
  name: string;
  version: number;
  /** Whether redaction changed the text: a secret was in it. */
  redacted: boolean;
}

/**
 * Saves a SKILL.md, redacted, as this machine. base is the version the caller
 * started from: given, the save is refused if another one came in between.
 */
export async function saveSkill(
  sb: Supabase,
  machineId: string,
  text: string,
  o: { name?: string; base?: number; session?: string; redactor?: (s: string) => string } = {},
): Promise<SaveResult> {
  checkSkill(text, o.name);
  const clean = (o.redactor ?? redactText)(text);
  const { name, description } = checkSkill(clean, o.name);
  try {
    const version = await sb.rpc<number>('sf_skill_save', {
      skill_name: name,
      skill_description: description,
      skill_body: clean,
      machine: machineId,
      session: o.session ?? null,
      base: o.base ?? null,
    });
    return { name, version: Number(version), redacted: clean !== text };
  } catch (err) {
    const m = /sf_skill_conflict: (.*)/.exec((err as Error).message);
    if (m) throw new Error(`${m[1]}: another session saved it meanwhile. Read it again (sf skills show ${name}) and save on top of that.`);
    throw err;
  }
}

/** Marks a skill removed; saving it again brings it back, versions and all. */
export async function removeSkill(sb: Supabase, machineId: string, name: string): Promise<void> {
  const [cur] = await sb.select<Skill>('sf_skills', `select=name&name=eq.${encodeURIComponent(name)}&deleted_at=is.null`);
  if (!cur) throw new Error(`No skill "${name}". sf skills lists them.`);
  await sb.update('sf_skills', `name=eq.${encodeURIComponent(name)}`, { deleted_at: new Date().toISOString(), machine_id: machineId });
}

export async function restoreSkill(sb: Supabase, machineId: string, name: string): Promise<void> {
  const [cur] = await sb.select<Skill>('sf_skills', `select=name&name=eq.${encodeURIComponent(name)}&deleted_at=not.is.null`);
  if (!cur) throw new Error(`No removed skill "${name}".`);
  await sb.update('sf_skills', `name=eq.${encodeURIComponent(name)}`, { deleted_at: null, machine_id: machineId });
}
