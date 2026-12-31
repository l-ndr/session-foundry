import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-setup-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
const home = (process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home'));
delete process.env.SUPABASE_ACCESS_TOKEN;

const { accessToken, checkRedactor, databaseSql, forgetToken, FUNCTIONS, functionSource, wholeSql, provision, redactor, SETUP_VERSION, supabaseFile } = await import('../src/provision.js');
const { projectUrl, setUp } = await import('../src/setup.js');
const { getSecret, setSecret } = await import('../../../cli/src/sync/credstore.js');
const { saveProvider } = await import('../../../cli/src/sync/provider.js');
const { pairingSecrets } = await import('../../../cli/src/sync/crypto.js');
const { PACKAGE_ROOT } = await import('../../../cli/src/util.js');

/** The one setting for signing in that every setup makes, whoever's project it is. */
const ADDRESSES = { security_sb_forwarded_for_enabled: true };
const TOKEN = ['sbp', 'test', 'token'].join('_');

/** Supabase's Management API for one project, with `users` accounts, set up at `version`. */
function management(o: { users?: number; installed?: boolean; occupied?: boolean; version?: string; status?: number; freePlan?: boolean; machines?: boolean } = {}) {
  const calls: { route: string; auth: string; body: any }[] = [];
  const impl = (async (url: string, init: any) => {
    const route = `${init.method} ${url.replace('https://api.supabase.com/v1/projects', '')}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ route, auth: init.headers.authorization, body });
    const say = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
    if (o.status) return say({ message: 'no' }, o.status);
    if (route === 'GET ') return say([{ id: 'abcref', name: 'one', region: 'eu-west-2' }, { ref: 'defref', name: 'two', region: 'us-east-1' }]);
    if (route.endsWith('/config/auth') && o.freePlan && Object.keys(body).some((k) => k.startsWith('mailer_templates_'))) {
      return say({ message: 'Email template modification is not available', error: { code: 'entitlement_required' } }, 400);
    }
    if (/insert into public\.sf_pairings \(id, auth_hash, email/.test(body?.query) && !/create table/.test(body.query)) return say(o.machines ? [] : [{ id: 'x' }], 201);
    if (/from auth\.users/.test(body?.query)) return say([{ users: o.users ?? 0, known: Boolean(o.version), installed: o.installed, occupied: o.occupied }], 201);
    if (/^select public\.sf_setup_version/.test(body?.query)) return say([{ version: o.version }], 201);
    return say([], 201);
  }) as typeof fetch;
  return { calls, impl };
}

/** What setUp printed. */
async function printed(run: () => Promise<void>): Promise<string> {
  const write = process.stdout.write;
  let said = '';
  process.stdout.write = ((s: string) => ((said += s), true)) as typeof process.stdout.write;
  try {
    await run();
  } finally {
    process.stdout.write = write;
  }
  return said;
}

const withToken = async <T>(run: () => Promise<T>): Promise<T> => {
  process.env.SUPABASE_ACCESS_TOKEN = TOKEN;
  try {
    return await run();
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
  }
};

test('setup checks the generated redactor version, module and exports', () => {
  const text = redactor();
  checkRedactor(text);
  assert.throws(() => checkRedactor(text.replace(/^.*?,/, '// 0.0.0,')), /Expected the redactor/);
  assert.throws(() => checkRedactor(text.slice(0, -20)));
  const empty = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]).toString('base64');
  assert.throws(() => checkRedactor(text.replace(/'[^']+'/, `'${empty}'`)), /Incomplete redactor/);
});

test('a new project: the database, each function, the version last, then the command to sign in with', async () => {
  const { calls, impl } = management();
  const said = await withToken(() => printed(() => setUp({ project: 'abcref', email: 'Dev@Example.com' }, impl)));
  assert.deepEqual(calls.map((c) => c.route), [
    'POST /abcref/database/query',
    'POST /abcref/database/query',
    'POST /abcref/functions/deploy?slug=sf-embed',
    'POST /abcref/functions/deploy?slug=sf-pair',
    'POST /abcref/functions/deploy?slug=sf-api',
    'POST /abcref/database/query',
    'PATCH /abcref/config/auth',
    'PATCH /abcref/config/auth',
    'PATCH /abcref/config/auth',
  ]);
  assert.deepEqual(calls[6].body, ADDRESSES);
  // The emailed code: as long as Supabase takes and good for 10 minutes, set apart from the templates a plan may refuse.
  assert.deepEqual(calls[7].body, { mailer_otp_length: 10, mailer_otp_exp: 600 });
  assert.deepEqual(Object.keys(calls[8].body), ['mailer_subjects_magic_link', 'mailer_templates_magic_link_content', 'mailer_subjects_confirmation', 'mailer_templates_confirmation_content']);
  assert.match(calls[8].body.mailer_templates_magic_link_content, /\{\{ \.Token \}\}/);
  assert.ok(calls.every((c) => c.auth === `Bearer ${TOKEN}`));
  assert.equal(calls[1].body.query, databaseSql('https://abcref.supabase.co', 'dev@example.com'));
  // Each function goes up as its own source, with Supabase's JWT check off (they check callers themselves).
  for (const [i, slug] of FUNCTIONS.entries()) {
    const form = calls[i + 2].body as FormData;
    assert.deepEqual(JSON.parse(String(form.get('metadata'))), { name: slug, entrypoint_path: 'index.ts', verify_jwt: false });
    const files = form.getAll('file') as File[];
    assert.equal(await files[0].text(), functionSource(slug));
    // sf-api takes its redactor along.
    assert.deepEqual(files.map((f) => f.name), slug === 'sf-api' ? ['index.ts', 'tools.ts', 'v1.ts', 'redact.wasm.js'] : ['index.ts']);
  }
  assert.ok(calls[5].body.query.includes(`select '${SETUP_VERSION}'`));
  assert.match(said, /sf login abcref\.supabase\.co\/functions\/v1\/sf-api --email Dev@Example\.com/, 'to a program: no code');
  assert.doesNotMatch(said, /The code/);
  assert.ok(!said.includes(TOKEN));
});

test('setup retries a rolled-back schema only for deadlocks, at most twice', async () => {
  for (const [code, failures, attempts] of [['40P01', 1, 2], ['40P01', 4, 3], ['42501', 1, 1]] as const) {
    const { calls, impl } = management();
    const sql = 'select 1';
    let writes = 0;
    const busy: typeof fetch = async (url, init) => {
      if (typeof init?.body === 'string' && JSON.parse(init.body).query === sql) {
        if (++writes <= failures) return Response.json({ message: `Failed to run sql query: ERROR:  ${code}: test` }, { status: 400 });
      }
      return impl(url, init);
    };
    const run = provision('abcref', TOKEN, sql, () => {}, busy);
    if (failures < attempts) await run;
    else await assert.rejects(run, new RegExp(code));
    assert.equal(writes, attempts);
    assert.equal(calls.filter((c) => c.route.includes('/functions/deploy')).length, failures < attempts ? FUNCTIONS.length : 0);
  }
});

test('a failed deployment leaves the version unchanged and setup can be retried', async () => {
  const project = 'abcref';
  for (const failed of FUNCTIONS) {
    const { calls, impl } = management({ users: 1, version: String(SETUP_VERSION - 1) });
    const failOnce: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/functions/deploy?slug=' + failed)) return new Response('unavailable', { status: 503 });
      return impl(url, init);
    };
    await assert.rejects(withToken(() => printed(() => setUp({ project }, failOnce))), /Run sf setup --provider supabase again/);
    const versions = () => calls.filter((c) => /create or replace function public\.sf_setup_version/.test(c.body?.query));
    assert.equal(versions().length, 0);
    await withToken(() => printed(() => setUp({ project }, impl)));
    assert.deepEqual(versions(), [calls.filter((c) => c.route.endsWith('/database/query')).at(-1)]);
  }
});

test('unrelated users or tables stop unattended setup before any changes', async () => {
  for (const project of [{ users: 2 }, { occupied: true }]) {
    const { calls, impl } = management(project);
    await assert.rejects(withToken(() => setUp({ project: 'myref' }, impl)), /whole project/);
    assert.equal(calls.length, 1);
  }
});

test('a project with users of something else: asks for the email that may sign in, and leaves its emails', async () => {
  const { calls, impl } = management({ users: 2, version: '1', installed: false });
  assert.match(await withToken(() => printed(() => setUp({ project: 'myref' }, impl))), /up to date/);
  const real = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const typed = new PassThrough();
  Object.defineProperty(process, 'stdin', { value: Object.assign(typed, { isTTY: true }), configurable: true });
  const other = management({ users: 2 });
  try {
    setTimeout(() => typed.write('myref\n'), 20);
    await withToken(() => assert.rejects(printed(() => setUp({ project: 'myref', email: 'nobody' }, other.impl)), /Not an email/));
    const said = await withToken(() => printed(() => setUp({ project: 'myref', email: 'dev@example.com' }, other.impl)));
    assert.match(said, /sf login myref\.supabase\.co\/functions\/v1\/sf-api --email dev@example\.com/);
  } finally {
    Object.defineProperty(process, 'stdin', real);
  }
  assert.ok([...calls, ...other.calls].every((c) => !/config\/auth/.test(c.route) || isDeepStrictEqual(c.body, ADDRESSES)));
});

test('a project in use: everything again, but its emails and who may sign up stay the owner\'s', async () => {
  saveProvider({ address: 'https://myref.supabase.co/functions/v1/sf-api' });
  // Undefined: a setup that stopped before it recorded its version.
  for (const version of [undefined, String(SETUP_VERSION)]) {
    const { calls, impl } = management({ users: 2, version, installed: true });
    assert.match(await withToken(() => printed(() => setUp({}, impl))), /up to date/);
    assert.ok(calls.every((c) => c.route.includes('/myref/')), "this machine's own project");
    assert.ok(calls.every((c) => !/config\/auth/.test(c.route) || isDeepStrictEqual(c.body, ADDRESSES)));
    assert.ok(calls.some((c) => c.body?.query === databaseSql('https://myref.supabase.co')));
  }
});

test('an older sf never takes a project back', async () => {
  const { calls, impl } = management({ users: 1, version: String(SETUP_VERSION + 1) });
  await withToken(() => assert.rejects(setUp({ project: 'abcref' }, impl), /Use the newest: sf setup --provider supabase/));
  assert.equal(calls.length, 2, 'it only looked');
});

test('a plan without email templates still works, and its code is made long all the same', async () => {
  const { calls, impl } = management({ freePlan: true });
  assert.match(await withToken(() => printed(() => setUp({ project: 'abcref', email: 'dev@example.com' }, impl))), /a link instead of a code[^]*sf login abcref/);
  // The link in the email is made from the code, so the code's length is what protects it too.
  assert.deepEqual(calls.filter((c) => c.route.endsWith('/config/auth')).map((c) => c.body.mailer_otp_length), [undefined, 10, undefined]);
});

test('a refused change to the emailed code says where to set it, and the setup still ends with the sign-in', async () => {
  const { impl } = management();
  const answering = (status: number, body: string) =>
    (async (url: string, init: any) => (init.method === 'PATCH' && /mailer_otp_length/.test(init.body) ? new Response(body, { status }) : impl(url, init))) as typeof fetch;
  // Whatever Supabase's reason, a plan or a limit sf does not know of: a project that can't be set up at all is no safer.
  for (const [status, body] of [[402, JSON.stringify({ message: 'no', error: { code: 'entitlement_required' } })], [400, '{"message":"mailer_otp_length must not be greater than 8"}']] as const) {
    const said = await withToken(() => printed(() => setUp({ project: 'abcref', email: 'dev@example.com' }, answering(status, body))));
    assert.match(said, /did not take the change to the emailed sign-in code[^]*dashboard\/project\/abcref\/auth\/providers[^]*sf login abcref/);
  }
  // A server that fails, or a token that stopped working, is still an error: nothing was decided, and the next run asks again.
  await withToken(() => assert.rejects(printed(() => setUp({ project: 'abcref', email: 'dev@example.com' }, answering(503, 'upstream'))), /config\/auth: 503/));
  await withToken(() => assert.rejects(printed(() => setUp({ project: 'abcref', email: 'dev@example.com' }, answering(401, '{}'))), /refused the access token/));
});

test('a refused access token says what to do, and is forgotten only if it is the kept one', async () => {
  await withToken(() => assert.rejects(setUp({ project: 'abcref' }, management({ status: 403 }).impl), /account that owns it/));
  setSecret('supabase-access-token', 'kept');
  forgetToken('from-the-environment');
  assert.equal(getSecret('supabase-access-token'), 'kept');
  await assert.rejects(setUp({ project: 'abcref' }, management({ status: 401 }).impl), /account\/tokens/);
  assert.ok(!getSecret('supabase-access-token'));
});

test('a person gets a one-time code for the first machine, of which the project gets no part', async () => {
  const { calls, impl } = management();
  const said = await withToken(() => printed(() => setUp({ project: 'abcref', email: "O'Neil@Example.com" }, impl, true)));
  const code = /The code: \S*?((?:[0-9A-Z]{4}-){2}[0-9A-Z]{4})/.exec(said)![1];
  assert.match(said, /sf login abcref\.supabase\.co\/functions\/v1\/sf-api\S*$/m, 'and no email, which would skip the code');
  const { query } = calls.at(-1)!.body;
  const { id, auth } = pairingSecrets(code);
  assert.ok(query.includes(`'${id}', '${createHash('sha256').update(auth).digest('hex')}', 'o''neil@example.com'`), query);
  assert.ok(!query.includes(auth) && !query.includes(code) && !code.split('-').some((part) => query.includes(part)));
  // Someone whose machines are in makes a code there.
  const other = management({ users: 1, version: String(SETUP_VERSION), machines: true });
  const again = await withToken(() => printed(() => setUp({ project: 'abcref', email: 'dev@example.com' }, other.impl, true)));
  assert.match(again, /sf login abcref\.supabase\.co\/functions\/v1\/sf-api --email dev@example\.com/);
  assert.doesNotMatch(again, /The code/);
});

test('the printed SQL is for one project, names who may sign up, and records the version last', () => {
  const sql = wholeSql('https://abc.supabase.co/', "O'Neil@Example.com");
  assert.ok(sql.includes("values ('https://abc.supabase.co')"));
  assert.ok(sql.includes("cron.schedule('sf-embed'") && !sql.includes('{{project_url}}'));
  assert.ok(sql.indexOf('sf_private.embed') > sql.indexOf('create or replace function public.sf_set_embeddings'), 'after the search functions it uses');
  assert.match(sql, /values \('o''neil@example\.com'\)/);
  assert.ok(sql.lastIndexOf('sf_setup_version') > sql.indexOf('neil@example.com'));
  assert.ok(!wholeSql('https://abc.supabase.co').includes('example.com'));
  assert.throws(() => wholeSql("https://x.supabase.co'; drop table x; --"), /Not a project URL/);
});

test('--project takes a ref or a Supabase URL', () => {
  assert.equal(projectUrl('abcref'), 'https://abcref.supabase.co');
  assert.equal(projectUrl('https://abcref.supabase.co/'), 'https://abcref.supabase.co');
  assert.throws(() => projectUrl('http://abcref.supabase.co'), /--project/);
  assert.throws(() => projectUrl('https://example.com'), /hosted Supabase URL/);
  for (const suffix of ['/dashboard', '?ref=other', '#fragment', ':123']) {
    assert.throws(() => projectUrl('https://abcref.supabase.co' + suffix), /hosted Supabase URL/);
  }
});

test('an explicitly empty project never selects the saved project', async () => {
  const { calls, impl } = management();
  await assert.rejects(setUp({ project: '' }, impl), /--project/);
  await assert.rejects(setUp({ project: 'abcref', email: '' }, impl), /Not an email address/);
  assert.equal(calls.length, 0);
});

test('without a terminal nothing is asked: it says which project, email or token it needs', async () => {
  const { impl } = management();
  const saved = path.join(process.env.SF_STATE_DIR!, 'provider.json');
  writeFileSync(saved, '{}');
  await assert.rejects(setUp({}, impl), /needs a Supabase access token/);
  await withToken(() => assert.rejects(setUp({}, impl), /--project <ref>: abcref \(one\), defref \(two\)/));
  await withToken(() => assert.rejects(setUp({ project: 'abcref' }, impl), /Your email/));
});

test('signed in at the project\'s own domain, which does not say which project it is, the person says so', async () => {
  saveProvider({ address: 'https://api.example.test/functions/v1/sf-api' });
  await withToken(() => assert.rejects(setUp({}, management().impl), /--project <ref>: abcref \(one\)/));
});

test("the access token comes from the environment, sf's credential store, or the Supabase CLI login", async () => {
  const fromEnv = ['sbp', 'env'].join('_');
  process.env.SUPABASE_ACCESS_TOKEN = fromEnv;
  assert.equal(await accessToken(false), fromEnv);
  delete process.env.SUPABASE_ACCESS_TOKEN;
  assert.equal(await accessToken(false), undefined);
  mkdirSync(path.join(home, '.supabase'), { recursive: true });
  const fromCli = ['sbp', 'cli'].join('_');
  writeFileSync(path.join(home, '.supabase', 'access-token'), fromCli + '\n');
  assert.equal(await accessToken(false), fromCli);
  const kept = ['sbp', 'kept'].join('_');
  setSecret('supabase-access-token', kept);
  assert.equal(await accessToken(false), kept);
});

test('sf uses nothing of its providers', () => {
  const src = path.join(PACKAGE_ROOT, 'cli', 'src');
  for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(path.join(src, f), 'utf8'), /(from|import\()\s*'[^']*\/providers\//, f);
  }
});

test('the command: its help, a flag it does not have, and what to do by hand', () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, SF_CREDSTORE: 'file' } });
  for (const flag of ['--project', '--email', '--by-hand']) assert.ok(run('--help').stdout.includes(flag));
  assert.equal(run('--nope').status, 1);
  const dir = path.join(tmp, 'by-hand');
  assert.equal(run('--by-hand', dir, '--project', 'abcref').status, 0);
  assert.equal(readFileSync(path.join(dir, 'setup.sql'), 'utf8'), wholeSql('https://abcref.supabase.co'));
  // Each function's folder is whole: what a file there imports is beside it.
  for (const slug of FUNCTIONS) {
    const at = path.join(dir, 'supabase', 'functions', slug);
    for (const f of readdirSync(at).filter((n) => n.endsWith('.ts'))) {
      for (const [, from] of readFileSync(path.join(at, f), 'utf8').matchAll(/(?:from |import\()'(\.[^']*)'/g)) assert.ok(existsSync(path.join(at, from)), `${slug}/${f} imports ${from}`);
    }
  }
  assert.match(run('--by-hand', dir).stderr, /needs --project/);
});

test('the setup says what it waits for, and in plain words when Supabase does not answer', async () => {
  const said: string[] = [];
  const silent = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
  }) as typeof fetch;
  await assert.rejects(provision('abcref', TOKEN, 'select 1', (s) => said.push(s), silent), (err: Error) => {
    assert.match(err.message, /^Supabase did not answer \(UND_ERR_HEADERS_TIMEOUT\)\. .*sf setup --provider supabase.* again/);
    return !err.message.includes(TOKEN);
  });
  assert.deepEqual(said, ['Updating the database. With many sessions in it, this can take a few minutes.']);
});
