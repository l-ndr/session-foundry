/**
 * Saved skills: SKILL.md files the manager session (the one that looks after
 * the other sessions through sf mcp --manager) saves in Supabase to use
 * again, on any machine, and later for a team. One sf_skills row per name
 * with the whole SKILL.md; every save keeps the version it replaces
 * (sf_skill_versions).
 *
 * Writes happen only here, on a machine: the text goes through the redactor
 * first, like everything else sf uploads, because it is stored readable.
 * sf-api reads them for the manager only (sf-api/mcp/manager): their names
 * and descriptions in its instructions when it connects, the text with
 * skills_show. Nothing is copied into the agents' skill folders, so other
 * sessions never see them.
 */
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

/** Claude Code's rule for skill names: lowercase letters, digits and hyphens, at most 64. */
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_BYTES = 256 * 1024;
/** sf's own skills come with sf; a saved one of the same name would hide or replace them. */
const RESERVED = new Set(['sf-control', 'sf-setup', 'sf-peers']);

const COLUMNS = 'select=name,description,version,updated_at,machine_id,session_id';

/** The frontmatter fields sf needs, from a SKILL.md: name and description (one line, or a folded/literal block). */
export function parseSkill(text: string): { name?: string; description?: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?(\n|$)/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
    } else if (/^(['"]).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    out[kv[1]] = value;
  }
  return out;
}

/** Checks a SKILL.md and returns its name and description, or throws saying what to fix. */
export function checkSkill(text: string, name?: string): { name: string; description: string } {
  const fm = parseSkill(text);
  const n = name ?? fm.name;
  if (!n) throw new Error('A skill starts with frontmatter that names it:\n---\nname: my-skill\ndescription: When to use it.\n---');
  if (fm.name && name && fm.name !== name) throw new Error(`The frontmatter says name: ${fm.name}, not ${name}.`);
  if (!NAME.test(n)) throw new Error(`"${n}" can't be a skill name: use lowercase letters, digits and hyphens, at most 64.`);
  if (RESERVED.has(n)) throw new Error(`${n} is one of sf's own skills; pick another name.`);
  if (!fm.description) throw new Error('Give the skill a description in its frontmatter (description: when to use it); agents pick skills by it.');
  if (fm.description.length > 1024) throw new Error('The description is longer than 1,024 characters.');
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(`The skill is larger than ${MAX_BYTES / 1024} KB.`);
  return { name: n, description: fm.description };
}

export async function listSkills(sb: Supabase, o: { deleted?: boolean } = {}): Promise<Skill[]> {
  return sb.selectAll<Skill>('sf_skills', `${COLUMNS},deleted_at&${o.deleted ? 'deleted_at=not.is.null' : 'deleted_at=is.null'}&order=name.asc`);
}

/** One skill with its text: the current version, or an older one by number. */
export async function getSkill(sb: Supabase, name: string, version?: number): Promise<Skill> {
  if (!NAME.test(name)) throw new Error(`No skill "${name}". sf skills lists them.`);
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
