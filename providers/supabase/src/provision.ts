import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { askSecret, confirm, deleteSecret, getSecret, homeDir, newPairingCode, pairingSecrets, setSecret } from 'session-foundry/provider';
import { ROOT } from '../../root.js';

export type Fetch = typeof fetch;

/**
 * What the setup puts in a Supabase project, and how: the database
 * (providers/supabase/schema.sql and auto-embed.sql) and the Edge Functions
 * (providers/supabase/functions/*), through Supabase's Management API, so there is
 * no SQL to paste and no Supabase CLI to install.
 *
 * It needs a personal access token (supabase.com/dashboard/account/tokens),
 * which can do anything on the account, so it is kept only if you say so (in
 * the credential store, credstore.ts): it comes from SUPABASE_ACCESS_TOKEN,
 * the Supabase CLI's own login file, or that store, or it is asked for.
 */

/**
 * The version of the setup, which the project keeps (sf_setup_version). Raise it
 * with any change to this folder's database or functions, so that an older package does not take a project back.
 * sf and the web app know no number: they see which operations the provider answers, and ask npm about its package.
 */
export const SETUP_VERSION = 31;

export const AGAIN = 'sf setup --provider supabase';

/** The Edge Functions sf deploys. Each checks callers themselves, so Supabase's JWT check is off. */
export const FUNCTIONS = ['sf-embed', 'sf-pair', 'sf-api'] as const;

const API = 'https://api.supabase.com/v1/projects';
const TOKENS_PAGE = 'https://supabase.com/dashboard/account/tokens';
const TOKEN_SECRET = 'supabase-access-token';

/** A file of the setup, as this sf has it. */
export function supabaseFile(...parts: string[]): string {
  return readFileSync(path.join(ROOT, 'providers', 'supabase', ...parts), 'utf8');
}

/** The list of tools, which sf has too, is not in the function's folder here; where it runs, all its files are in one. */
export function functionSource(slug: string): string {
  return supabaseFile('functions', slug, 'index.ts').replace("'../../../../api/tools.ts'", "'./tools.ts'");
}

/** sf's redactor for sf-api (WebAssembly), which npm run native makes from cli/native/redact, and the version that folder is at. */
const redactorVersion = () => /^version = "(.*)"/m.exec(readFileSync(path.join(ROOT, 'cli', 'native', 'redact', 'Cargo.toml'), 'utf8'))![1];
export const redactor = () => readFileSync(path.join(ROOT, 'cli', 'native', 'bin', 'redact.wasm.js'), 'utf8');

// A checkout may still have the previous release's generated module. Check the
// version and the compiled interface without executing JavaScript from the file.
export function checkRedactor(text: string): void {
  const match = /^\/\/ ([^,\r\n]+), made by npm run native from cli\/native\/redact\r?\nexport default '([A-Za-z0-9+/]+={0,2})';\r?\n?$/.exec(text);
  if (!match || match[1] !== redactorVersion()) throw new Error('Expected the redactor for ' + redactorVersion());
  const module = new WebAssembly.Module(Buffer.from(match[2], 'base64'));
  const names = new Map(WebAssembly.Module.exports(module).map((e) => [e.name, e.kind]));
  if (names.get('memory') !== 'memory' || ['alloc', 'free', 'redact'].some((n) => names.get(n) !== 'function')) {
    throw new Error('Incomplete redactor');
  }
}

/** The SQL that records the version; it goes last, so it is only there once the rest ran. */
const VERSION_SQL = `
create or replace function public.sf_setup_version() returns text language sql immutable as $$ select '${SETUP_VERSION}'::text $$;
revoke all on function public.sf_setup_version() from public, anon;
grant execute on function public.sf_setup_version() to authenticated;
`;

/**
 * The database: the schema, the once-a-minute job that has sf-embed give new
 * messages their vectors (it calls the project at this URL), and an email that
 * may make an account.
 */
export function databaseSql(url: string, email?: string): string {
  if (!/^https:\/\/[^'\s]+$/.test(url)) throw new Error(`Not a project URL: ${url}`);
  const allow = email ? `\ninsert into public.sf_allowed_emails (email) values ('${email.toLowerCase().replace(/'/g, "''")}') on conflict (email) do update set invited = false;\n` : '';
  return supabaseFile('schema.sql') + supabaseFile('auto-embed.sql').replace('{{project_url}}', url.replace(/\/$/, '')) + allow;
}

/** All of it, version included, to run by hand after the functions are deployed. */
export const wholeSql = (url: string, email?: string) => databaseSql(url, email) + VERSION_SQL;

async function call(token: string, method: string, route: string, o: { json?: unknown; form?: FormData }, fetchImpl: Fetch) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (o.json) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetchImpl(API + route, { method, headers, body: o.json ? JSON.stringify(o.json) : o.form });
  } catch (err) {
    // Node waits five minutes for an answer and then says only "fetch failed".
    const why = (err as { cause?: { code?: string } }).cause?.code;
    throw new Error(`Supabase did not answer${why ? ` (${why})` : ''}. Check the network and https://status.supabase.com, then run ${AGAIN} again: each step can be repeated.`);
  }
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 401) throw new Error(`Supabase refused the access token (expired or revoked). Make a new one at ${TOKENS_PAGE}.`);
    if (res.status === 403) throw new Error(`This access token may not change that project. Set SUPABASE_ACCESS_TOKEN to one from the Supabase account that owns it (${TOKENS_PAGE}).`);
    throw new Error(`Supabase management API ${route.split('?')[0]}: ${res.status} ${text}`);
  }
  return res;
}

/** Runs SQL as the database owner. */
export async function managementQuery<T = any>(ref: string, token: string, query: string, fetchImpl: Fetch = fetch): Promise<T[]> {
  return (await call(token, 'POST', `/${ref}/database/query`, { json: { query } }, fetchImpl)).json() as Promise<T[]>;
}

/**
 * A one-time code for `sf login`, for an email that has no machine here yet; undefined for one that
 * has, whose machines make codes themselves. As with every code, the project gets only what is
 * made from it (pairingSecrets).
 */
export async function firstCode(ref: string, token: string, email: string, fetchImpl: Fetch = fetch): Promise<string | undefined> {
  const code = newPairingCode();
  const { id, auth } = pairingSecrets(code);
  const who = `'${email.toLowerCase().replace(/'/g, "''")}'`;
  const made = await managementQuery(ref, token, `
    insert into public.sf_pairings (id, auth_hash, email, expires_at)
    select '${id}', '${createHash('sha256').update(auth).digest('hex')}', ${who}, now() + interval '10 minutes'
    where not exists (select from public.sf_machines m join auth.users u on u.id = m.owner_id
      where lower(u.email) = ${who} and m.platform <> 'web' and m.revoked_at is null)
    returning id`, fetchImpl);
  return made.length ? code : undefined;
}

/** The projects this token can reach. */
export async function listProjects(token: string, fetchImpl: Fetch = fetch): Promise<{ ref: string; name: string; region: string }[]> {
  const rows = (await (await call(token, 'GET', '', {}, fetchImpl)).json()) as { ref?: string; id: string; name: string; region: string }[];
  return rows.map((p) => ({ ref: p.ref ?? p.id, name: p.name, region: p.region }));
}

/** Any 4xx but a refused token, which call() says for itself. */
const REFUSED = /config\/auth: 4\d\d /;

/** A change to the project's sign-in settings, or false where Supabase refuses it in the words of `refusal`. */
async function authConfig(ref: string, token: string, json: Record<string, unknown>, refusal: RegExp, fetchImpl: Fetch): Promise<boolean> {
  try {
    await call(token, 'PATCH', `/${ref}/config/auth`, { json }, fetchImpl);
    return true;
  } catch (err) {
    if (refusal.test((err as Error).message)) return false;
    throw err;
  }
}

/** The emailed sign-in code: the most digits Supabase takes, and as long as a one-time code lasts. */
const CODE_DIGITS = 10;
const CODE_SECONDS = 600;

/**
 * Makes the emailed sign-in code 10 digits, good for 10 minutes; Supabase starts a project with 6 and an hour.
 * Supabase Auth counts guesses by the address they come from (30, and 30 more every 5 minutes), not by the
 * account, and a wrong guess leaves the code as it is (internal/api/verify.go and apilimiter in
 * github.com/supabase/auth). So only its length stands against someone with many addresses: with a thousand,
 * a code of 6 digits is guessed within its hour four times in ten, and one of 10 digits within its 10 minutes
 * once in a hundred thousand. The link in the email is made from the same code, so this protects both.
 * False where Supabase refuses the change, whatever its reason (any 4xx but a refused token): the project
 * works with the code as it is, and one that could not be set up at all would be no safer.
 */
export async function signInCode(ref: string, token: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  return authConfig(ref, token, { mailer_otp_length: CODE_DIGITS, mailer_otp_exp: CODE_SECONDS }, REFUSED, fetchImpl);
}

/** So that Supabase counts tries at signing in by who tries, not all of them as sf-api's (signingIn in sf-api/v1.ts). */
export async function forwardAddresses(ref: string, token: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  return authConfig(ref, token, { security_sb_forwarded_for_enabled: true }, REFUSED, fetchImpl);
}

/**
 * Has sign-in emails carry the code rather than only a link, which is easier
 * to use on a machine without a browser. False where the plan can't change the
 * templates (free projects on Supabase's own email service): the link works too.
 */
export async function emailCodes(ref: string, token: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  const subject = 'Your Session Foundry sign-in code';
  const content = '<p>Your sign-in code is <strong>{{ .Token }}</strong></p>';
  return authConfig(ref, token, {
    mailer_subjects_magic_link: subject,
    mailer_templates_magic_link_content: content,
    mailer_subjects_confirmation: subject,
    mailer_templates_confirmation_content: content,
  }, /entitlement_required|email template/i, fetchImpl);
}

/** The files of a function as they are deployed. */
function functionFiles(slug: string): Record<string, string> {
  const files: Record<string, string> = { 'index.ts': functionSource(slug) };
  if (slug !== 'sf-api') return files;
  const version = String(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  files['tools.ts'] = readFileSync(path.join(ROOT, 'api', 'tools.ts'), 'utf8');
  files['v1.ts'] = supabaseFile('functions', slug, 'v1.ts').replace('{{version}}', version);
  try {
    checkRedactor((files['redact.wasm.js'] = redactor()));
  } catch {
    throw new Error(`sf-api needs a working redactor for ${redactorVersion()}, and this copy of the setup has none. From a clone of sf: npm run native, then this again.`);
  }
  return files;
}

// Prepare all the files before the first write. Deploy exactly what we checked,
// even if another process updates the installation while the SQL runs.
function functionForm(slug: string): FormData {
  const form = new FormData();
  form.append('metadata', JSON.stringify({ name: slug, entrypoint_path: 'index.ts', verify_jwt: false }));
  for (const [f, text] of Object.entries(functionFiles(slug))) form.append('file', new Blob([text], { type: f.endsWith('.js') ? 'application/javascript' : 'application/typescript' }), f);
  return form;
}

/** All that provision puts in a project, as files in `dir` to do it by hand: the functions where the Supabase CLI looks for them, and the SQL. */
export function writeByHand(dir: string, url: string, email?: string): void {
  const sql = wholeSql(url, email);
  for (const slug of FUNCTIONS) {
    const at = path.join(dir, 'supabase', 'functions', slug);
    mkdirSync(at, { recursive: true });
    for (const [f, text] of Object.entries(functionFiles(slug))) writeFileSync(path.join(at, f), text);
  }
  writeFileSync(path.join(dir, 'setup.sql'), sql);
}

/** Database first (the functions read its tables), then the functions, then the version. */
export async function provision(ref: string, token: string, sql: string, log: (s: string) => void, fetchImpl: Fetch = fetch) {
  const functions = FUNCTIONS.map((slug) => ({ slug, form: functionForm(slug) }));
  log('Updating the database. With many sessions in it, this can take a few minutes.');
  // A concurrent upload can still be writing tables the schema needs.
  // Only retry a confirmed rollback, never an ambiguous network failure.
  for (let attempt = 1; ; attempt++) {
    try {
      await managementQuery(ref, token, sql, fetchImpl);
      break;
    } catch (err) {
      if (attempt >= 3 || !/ERROR:\s*40P01:/.test((err as Error).message)) throw err;
      log('The database was busy. Retrying setup.');
      await wait(250 * attempt);
    }
  }
  log('Set up the database: tables, row-level security, search and the automatic vectors.');
  for (const { slug, form } of functions) {
    try {
      await call(token, 'POST', `/${ref}/functions/deploy?slug=${slug}`, { form }, fetchImpl);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes(TOKENS_PAGE)) throw err;
      throw new Error(`${msg}\nThe database is set up. Run ${AGAIN} again.`);
    }
    log(`Deployed the Edge Function ${slug}.`);
  }
  await managementQuery(ref, token, VERSION_SQL, fetchImpl);
}

/** The Supabase CLI keeps its login here when it has no keychain to use. */
function cliToken(): string | undefined {
  try {
    return readFileSync(path.join(homeDir(), '.supabase', 'access-token'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * An access token from where you already keep one, or asked for, in a terminal
 * only: an agent running this can't type a secret, and mustn't see one. One typed
 * here is kept in the OS credential store only if you agree.
 */
export async function accessToken(ask = Boolean(process.stdin.isTTY)): Promise<string | undefined> {
  const found = process.env.SUPABASE_ACCESS_TOKEN?.trim() || getSecret(TOKEN_SECRET) || cliToken();
  if (found || !ask) return found;
  const typed = (await askSecret(`Supabase access token (make one at ${TOKENS_PAGE}):`)).trim();
  if (!typed) return undefined;
  if (await confirm("Keep it in this machine's credential store, for the next time?", false)) setSecret(TOKEN_SECRET, typed);
  return typed;
}

/** After Supabase refused `token`, so the next run asks again. One from elsewhere leaves the kept one alone. */
export function forgetToken(token: string) {
  if (getSecret(TOKEN_SECRET) === token) deleteSecret(TOKEN_SECRET);
}
