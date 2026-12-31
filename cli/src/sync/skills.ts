/**
 * Saved skills: SKILL.md files the manager session (the one that looks after
 * the other sessions through sf mcp --manager) saves in the cloud to use
 * again, on any machine, and later for a team. One of each name, with the
 * whole SKILL.md; every save keeps the version it replaces.
 *
 * What a machine saves goes through its own redactor here, like everything else
 * sf uploads, because it is stored readable. What a person writes in the web app
 * goes through the same one at the provider (skills_save without a machine).
 * Agents' tools show them to the manager only: their names and descriptions in
 * its instructions when it connects, the text with skills_show. Nothing is
 * copied into the agents' skill folders, so other sessions never see them.
 */
import type { Skill } from '../../../api/types.js';
import { checkSkill, SKILL_NAME } from '../../../setup/supabase/functions/sf-api/tools.js';
import { ApiError, type Api } from './api.js';
import { redactText } from './redact.js';

export const listSkills = (api: Api, o: { deleted?: boolean } = {}): Promise<Skill[]> => api.all('skills', o.deleted ? { deleted: true } : {});

/** One skill with its text: the current version, or an older one by number; and the numbers of those kept. */
export async function getSkill(api: Api, name: string, version?: number): Promise<{ skill: Skill; versions: number[] }> {
  if (!SKILL_NAME.test(name)) throw new Error(`No skill "${name}". sf skills lists them.`);
  const { skill, versions } = await api.call('skills_show', { name, ...(version !== undefined && { version }) });
  return { skill, versions: versions.map((v) => v.version) };
}

export interface SaveResult {
  name: string;
  version: number;
  /** Whether redaction changed the text: a secret was in it. */
  redacted: boolean;
}

/**
 * Saves a SKILL.md, redacted, as this machine. base is the version the caller
 * started from (0: a new skill): given, the save is refused if another one came in between.
 */
export async function saveSkill(
  api: Api,
  machine: string,
  text: string,
  o: { name?: string; base?: number; redactor?: (s: string) => string } = {},
): Promise<SaveResult> {
  checkSkill(text, o.name);
  const body = (o.redactor ?? redactText)(text);
  const { name, description } = checkSkill(body, o.name);
  try {
    const { version } = await api.call('skills_save', { name, description, body, machine, ...(o.base === undefined ? { replace: true } : o.base > 0 && { revision: String(o.base) }) });
    return { name, version, redacted: body !== text };
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'conflict') throw err;
    throw new Error(`${err.message.replace(/\.$/, '')}: another session saved it meanwhile. Read it again (sf skills show ${name}) and save on top of that.`);
  }
}

/** Marks a skill removed; saving it again brings it back, versions and all. */
export const removeSkill = (api: Api, machine: string, name: string) => api.call('skills_rm', { name, machine });

export const restoreSkill = (api: Api, machine: string, name: string) => api.call('skills_restore', { name, machine });
