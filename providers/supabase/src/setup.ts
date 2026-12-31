import { ask, bold, byPerson, dim, loadProvider } from 'session-foundry/provider';
import { accessToken, AGAIN, databaseSql, emailCodes, firstCode, forgetToken, forwardAddresses, listProjects, managementQuery, provision, SETUP_VERSION, signInCode, writeByHand, type Fetch } from './provision.js';

/**
 * sf setup --provider supabase: makes a Supabase project ready for sf, and brings one up to date
 * after an update that changed the database or the Edge Functions. Safe to run
 * any time: the schema can be run again, and a function replaces the one there.
 * It changes the project only, never this machine; sf login does that.
 */

/** Where a project answers the sf API. */
const API_PATH = '/functions/v1/sf-api';

const out = (s: string) => process.stdout.write(s + '\n');

export interface Options {
  /** A project's ref or URL. */
  project?: string;
  email?: string;
  /** A folder for what the setup would do, to do it by hand; nothing else is done. */
  byHand?: string;
}

export function projectRef(url: string): string {
  const m = HOSTED.exec(url);
  if (!m) throw new Error(`Use a hosted Supabase URL like https://<project-ref>.supabase.co without a path or query.`);
  return m[1];
}

const HOSTED = /^https:\/\/([a-z0-9]+)\.supabase\.(?:co|in)\/*$/;

/** The project this machine is signed in to, where its provider is one. A project's own domain doesn't say which it is, so then the person does. */
function ownProject(): string | undefined {
  const { address } = loadProvider() ?? {};
  const url = address?.endsWith(API_PATH) ? address.slice(0, -API_PATH.length) : '';
  return HOSTED.test(url) ? url : undefined;
}

/** The project's address, from its ref or its URL. */
export function projectUrl(project: string): string {
  if (/^[a-z0-9]+$/.test(project)) return `https://${project}.supabase.co`;
  if (!/^https:\/\//.test(project)) throw new Error('--project takes the project ref, or its URL (https://<ref>.supabase.co).');
  projectRef(project);
  return project.replace(/\/+$/, '');
}

async function chooseProject(token: string, fetchImpl: Fetch): Promise<string> {
  const projects = await listProjects(token, fetchImpl);
  if (!projects.length) throw new Error('There is no Supabase project yet. Create one at https://supabase.com/dashboard/new (the free plan is fine), then run this again.');
  if (!process.stdin.isTTY) throw new Error(`Say which project, with --project <ref>: ${projects.map((p) => `${p.ref} (${p.name})`).join(', ')}`);
  out('Your Supabase projects:');
  projects.forEach((p, i) => out(`  ${i + 1}  ${p.name}  ${dim(`${p.ref}, ${p.region}`)}`));
  for (;;) {
    const n = Number(await ask(`Which one is for sf (1-${projects.length})?`));
    if (projects[n - 1]) return projectUrl(projects[n - 1].ref);
  }
}

function checkEmail(email: string): string {
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error(`Not an email address: ${email}`);
  return email;
}

export async function setUp(o: Options, fetchImpl: Fetch = fetch, person = byPerson()): Promise<void> {
  const project = o.project ?? ownProject();
  const given = project === undefined ? undefined : projectUrl(project);
  if (o.email !== undefined) checkEmail(o.email);
  if (o.byHand) {
    if (!given) throw new Error('--by-hand needs --project <ref>: the database calls its own Edge Functions at that address.');
    writeByHand(o.byHand, given, o.email);
    return void out(`The functions and setup.sql are in ${o.byHand}. What to do with them: docs/how-it-works.md, Without an access token.`);
  }

  const token = await accessToken();
  if (!token) throw new Error('The setup needs a Supabase access token: it asks for one, or set SUPABASE_ACCESS_TOKEN. By hand instead: docs/how-it-works.md, Without an access token.');
  try {
    const url = given ?? (await chooseProject(token, fetchImpl));
    const ref = projectRef(url);
    const [now] = await managementQuery<{ users: number; known: boolean; installed: boolean; occupied: boolean }>(ref, token, `
      select (select count(*) from auth.users)::int as users,
        to_regprocedure('public.sf_setup_version()') is not null as known,
        to_regclass('public.sf_sessions') is not null and to_regclass('public.sf_allowed_emails') is not null as installed,
        exists (select from pg_tables where schemaname = 'public') as occupied`, fetchImpl);
    if (!now.known && !now.installed && (now.users || now.occupied)) {
      const warning = `Project ${ref} already has users or tables. sf restricts new sign-ups for the whole project to its email allowlist.`;
      if (!process.stdin.isTTY || await ask(`${warning} Type ${ref} to continue.`) !== ref) {
        throw new Error(`${warning} Use a dedicated project or type its name to confirm.`);
      }
    }
    if (now.known) {
      const [{ version }] = await managementQuery<{ version: string }>(ref, token, 'select public.sf_setup_version() as version', fetchImpl);
      if (Number(version) > SETUP_VERSION) throw new Error(`A newer version of this set this project up, so this one would take it back. Use the newest: ${AGAIN}`);
    }
    // Nobody has an account yet: it is new, or an earlier try stopped halfway.
    const fresh = !now.users;
    // Users of something else don't make it ready for you: sign-up is closed to all but the emails it is told.
    const first = fresh || !(now.known || now.installed);
    const email = o.email ?? (first ? checkEmail(await ask('Your email (only it may make an account):')) : undefined);

    out(`Setting up ${new URL(url).hostname}...`);
    await provision(ref, token, databaseSql(url, email), out, fetchImpl);
    if (!(await forwardAddresses(ref, token, fetchImpl))) {
      out(dim(`Supabase did not take one setting, without which one person trying to sign in again and again could use up everyone's tries. Turn on "Enable IP address forwarding" yourself at https://supabase.com/dashboard/project/${ref}/auth/rate-limits.`));
    }
    // Only at the start: later on, how people sign in and the wording of the emails are the owner's.
    if (fresh) {
      // Apart from the templates, which some plans refuse: the link in an email is made from the code too.
      if (!(await signInCode(ref, token, fetchImpl))) {
        out(dim(`Supabase did not take the change to the emailed sign-in code, so it stays as the project has it (6 digits, good for an hour, on a new one). You can set 10 digits and 600 seconds yourself at https://supabase.com/dashboard/project/${ref}/auth/providers, under Email.`));
      }
      if (!(await emailCodes(ref, token, fetchImpl))) out(dim("This plan can't change Supabase's email templates, so sign-in emails have a link instead of a code; sf login takes that too."));
    }

    out('');
    if (!email) return void out('Your Supabase project is up to date.');
    out(first ? 'Your Supabase project is ready. Now sign this machine in, in this terminal:' : `Your Supabase project is up to date, and ${email} may sign in. On their machine:`);
    const login = `  sf login ${new URL(url).host}${API_PATH}`;
    // As with sf trust, a code shows only to a person: in an agent's chat it would be saved and uploaded.
    const code = person ? await firstCode(ref, token, email, fetchImpl) : undefined;
    out(`\n${bold(code ? login : `${login} --email ${email}`)}\n`);
    if (code) out(`The code: ${bold(code)}\n${dim(`It works once, for 10 minutes. For a new one, run ${AGAIN} --email ${email}.`)}`);
    else out(dim(`It asks for the code that Supabase sends to ${email}.`));
  } catch (err) {
    if (/refused the access token/.test((err as Error).message)) forgetToken(token);
    throw err;
  }
}
