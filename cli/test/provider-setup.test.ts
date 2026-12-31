import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

// sf setup --provider: which package a name is, that nothing of it runs before its checks and a yes, and who built one of sf's own.

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sf-provider-')));
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: tmp, SF_CREDSTORE: 'file' });
delete process.env.SF_PROVIDER;
after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => rmSync(path.join(tmp, 'state'), { recursive: true, force: true }));

const { checkBuiltBy } = await import('../src/provenance.js');
const { installedProviders, prepare, releaseOf, sourceOf } = await import('../src/provider-setup.js');
const { cliFile, PACKAGE_ROOT } = await import('../src/util.js');

// ---- a made-up record of who built a package, as npm keeps one ----

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
const oid = (hex: string) => der(6, Buffer.from(hex, 'hex'));
const SEQ = 0x30;
const ECDSA_SHA256 = der(SEQ, oid('2a8648ce3d040302'));

/** The certificate Sigstore would give this workflow: its address is the one thing sf reads there. */
function certificate(workflow: string, publicKey: KeyObject, privateKey: KeyObject): Buffer {
  const name = der(SEQ, der(0x31, der(SEQ, oid('550403'), der(0x0c, Buffer.from('made up')))));
  const day = (s: string) => der(0x17, Buffer.from(s));
  const san = der(SEQ, oid('551d11'), der(4, der(SEQ, der(0x86, Buffer.from(workflow)))));
  const body = der(SEQ, der(0xa0, der(2, Buffer.from([2]))), der(2, Buffer.from([1])), ECDSA_SHA256, name, der(SEQ, day('260101000000Z'), day('270101000000Z')), name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(SEQ, san)));
  return der(SEQ, body, ECDSA_SHA256, der(3, Buffer.from([0]), sign('sha256', body, privateKey)));
}

const TYPE = 'application/vnd.in-toto+json';
const SLSA = 'https://slsa.dev/provenance/v1';
const NAME = 'session-foundry-provider-made-up';
const integrity = `sha512-${createHash('sha512').update('the package').digest('base64')}`;
const built = { name: NAME, version: '1.2.3', integrity };

function record(o: { workflow?: string; name?: string; version?: string; hash?: string; forged?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signer = o.forged ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey : privateKey;
  const payload = Buffer.from(JSON.stringify({
    _type: 'https://in-toto.io/Statement/v1', predicateType: SLSA,
    subject: [{ name: `pkg:npm/${o.name ?? NAME}@${o.version ?? '1.2.3'}`, digest: { sha512: o.hash ?? Buffer.from(integrity.slice(7), 'base64').toString('hex') } }],
  }));
  const signature = sign('sha256', Buffer.concat([Buffer.from(`DSSEv1 ${TYPE.length} ${TYPE} ${payload.length} `), payload]), signer);
  return { attestations: [
    { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1', bundle: {} },
    { predicateType: SLSA, bundle: {
      verificationMaterial: { certificate: { rawBytes: certificate(o.workflow ?? releaseOf(NAME, '1.2.3'), publicKey, privateKey).toString('base64') } },
      dsseEnvelope: { payloadType: TYPE, payload: payload.toString('base64'), signatures: [{ sig: signature.toString('base64') }] },
    } },
  ] };
}

const OURS = releaseOf(NAME, '1.2.3');
const elsewhere: [string, unknown, RegExp][] = [
  ['another repository', record({ workflow: OURS.replace(/github\.com\/[^/]+\//, 'github.com/someone/') }), /was not built by/],
  ['another workflow', record({ workflow: OURS.replace('provider.yml', 'ci.yml') }), /was not built by/],
  ['the tag of another version', record({ workflow: OURS.replace('v1.2.3', 'v1.2.2') }), /was not built by/],
  ["another provider's tag", record({ workflow: OURS.replace('provider-made-up', 'provider-other') }), /was not built by/],
  ['a branch', record({ workflow: OURS.replace(/@.*/, '@refs/heads/main') }), /was not built by/],
  ['a statement about another version', record({ version: '1.2.2' }), /about something else/],
  ['a statement about another package', record({ name: 'session-foundry-provider-other' }), /about something else/],
  ['another hash', record({ hash: 'ab'.repeat(64) }), /about something else/],
  ['a signature by another key', record({ forged: true }), /signature .* is wrong/],
  ['no attestations', { attestations: [] }, /no record/],
  ['only the publish record', { attestations: record().attestations.slice(0, 1) }, /no record/],
  ['two of them', { attestations: [...record().attestations, ...record().attestations] }, /no record/],
  ['no answer', undefined, /no record/],
  ['one that is not whole', { attestations: [{ predicateType: SLSA, bundle: {} }] }, /can't be read/],
];

test('only what the release workflow of this repository built, at that version, is one of sf\'s own', () => {
  assert.match(OURS, /^https:\/\/github\.com\/[^/]+\/[^/.]+\/\.github\/workflows\/provider\.yml@refs\/tags\/provider-made-up-v1\.2\.3$/);
  assert.ok(existsSync(path.join(PACKAGE_ROOT, '.github', 'workflows', 'provider.yml')), 'the workflow it names is there');
  checkBuiltBy(OURS, built, record());
  for (const [what, answer, why] of elsewhere) assert.throws(() => checkBuiltBy(OURS, built, answer), why, what);
});

// ---- installing one from npm, with a stand-in for npm ----

const program = 'setup.js';
interface Registry { version: string; record?: unknown; down?: boolean; signatures?: boolean; other?: boolean }
function outside(r: Registry, yes = true) {
  const did: string[] = [];
  return {
    did,
    fetch: (async (url: any) => {
      const route = String(url);
      if (r.down) throw new Error('offline');
      if (route.includes('/attestations/')) return r.record ? Response.json(r.record) : new Response('', { status: 404 });
      return Response.json({ version: r.version, dist: { integrity }, _npmUser: { name: 'sam' }, maintainers: [{ name: 'sam' }, { name: 'kim\u001b[2J' }] });
    }) as typeof fetch,
    npm(args: string[], cwd: string) {
      did.push(args.slice(0, args[0] === 'audit' ? 2 : 1).join(' '));
      if (args[0] === 'audit' && r.signatures === false) throw new Error('npm audit signatures failed: 1 package has an invalid registry signature');
      if (args[0] !== 'install') return '';
      assert.ok(args.includes('--ignore-scripts'));
      const [, pkg, version] = /^(.+)@([^@]+)$/.exec(args[1])!;
      const at = path.join(cwd, 'node_modules', pkg);
      mkdirSync(at, { recursive: true });
      writeFileSync(path.join(at, 'package.json'), JSON.stringify({ name: pkg, version, type: 'module', 'session-foundry': { setup: program } }));
      writeFileSync(path.join(at, program), `import { sfStateDir, machineName } from 'session-foundry/provider';\nconsole.log(sfStateDir(), typeof machineName, ...process.argv.slice(2));\n`);
      writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ packages: { [`node_modules/${pkg}`]: { version, integrity: r.other ? 'sha512-other' : integrity } } }));
      return '';
    },
    agree: async () => (did.push('asked'), yes),
  };
}

test('a short name is one of sf\'s own, a full name or a folder anyone\'s', () => {
  assert.deepEqual(sourceOf('made-up'), { kind: 'own', pkg: NAME });
  assert.deepEqual(sourceOf(NAME), { kind: 'npm', pkg: NAME });
  assert.deepEqual(sourceOf('@acme/sf'), { kind: 'npm', pkg: '@acme/sf' });
  writeFileSync(path.join(tmp, 'package.json'), '{}');
  assert.deepEqual(sourceOf('~'), { kind: 'folder', folder: tmp });
  for (const none of ['./nowhere', '@acme/sf; rm', 'Made-Up', '--x']) assert.throws(() => sourceOf(none), /No provider/, none);
});

test('one of sf\'s own runs once it was asked for, checked and found to be so, and then without a question', async () => {
  const good = outside({ version: '1.2.3', record: record() });
  const file = await prepare('made-up', good);
  assert.deepEqual(good.did, ['asked', 'install', 'audit signatures']);
  const said = spawnSync(process.execPath, [file, '--flag'], { encoding: 'utf8' });
  assert.equal(said.stdout, `${path.join(tmp, 'state')} function --flag\n`, said.stderr);
  assert.deepEqual(installedProviders(), [{ package: NAME, version: '1.2.3', integrity, from: 'npm', own: true }]);

  for (const again of [outside({ version: '1.2.3' }), outside({ version: '', down: true })]) {
    assert.equal(await prepare('made-up', again), file);
    assert.deepEqual(again.did, []);
  }
  // A new version is asked for, and a no keeps the one that is here.
  const no = outside({ version: '1.2.4' }, false);
  (no as any).fetch = async () => Response.json({ version: '1.2.4', dist: { integrity: 'sha512-new' } });
  assert.equal(await prepare('made-up', no), file);
  assert.deepEqual([no.did, installedProviders()[0].version], [['asked'], '1.2.3']);
});

test('a short name that is not sf\'s own leaves nothing here, and says how to give it', async () => {
  const cases: [string, Registry][] = [
    ...elsewhere.map(([what, answer]): [string, Registry] => [what, { version: '1.2.3', record: answer }]),
    ['a signature npm refuses', { version: '1.2.3', record: record(), signatures: false }],
  ];
  for (const [what, r] of cases) {
    await assert.rejects(prepare('made-up', outside(r)), (err: Error) => {
      assert.match(err.message, /^session-foundry-provider-made-up 1\.2\.3 is not run as one of sf's own: .*give its full name \(sf setup --provider session-foundry-provider-made-up\) or its folder\.$/, what);
      return true;
    });
    assert.deepEqual(readdirSync(path.join(tmp, 'state', 'providers')), [], what);
  }
  await assert.rejects(prepare('made-up', outside({ version: '1.2.3', record: record(), other: true })), /npm installed another/);
  await assert.rejects(prepare('made-up', outside({ version: '', down: true })), /does not answer/);
});

test('one that was let in by its full name does not pass for sf\'s own', async () => {
  const anyone = outside({ version: '1.2.3' });
  await prepare(NAME, anyone);
  assert.deepEqual(anyone.did, ['asked', 'install']);
  assert.equal(installedProviders()[0].own, undefined);
  await assert.rejects(prepare('made-up', outside({ version: '1.2.3' })), /is not run as one of sf's own/);
  await assert.rejects(prepare('made-up', outside({ version: '1.2.3', record: record() }, false)), /cancelled/);
  await assert.rejects(prepare('made-up', outside({ version: '', down: true })), /does not answer/);
  await prepare(NAME, outside({ version: '', down: true }));
});

test('only a person at a terminal sets one up, and an agent gets the line to pass on', () => {
  const r = spawnSync(process.execPath, [cliFile(), 'setup', '--provider', 'made-up', '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Only you can set up a provider\. Run it yourself, in a terminal: sf setup --provider made-up/);
  assert.match(spawnSync(process.execPath, [cliFile(), 'setup'], { encoding: 'utf8' }).stderr, /usage: sf setup --provider/);
});

// ---- the providers of this repository, with the real npm and no network ----

const { pack } = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'providers', 'pack.mjs')).href);

test('a clone has sf\'s own providers itself, as npm would have them', async () => {
  const { run } = await import('../src/npm.js');
  const asked: string[] = [];
  const out = {
    npm: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => run('npm', args, cwd, { env: { ...process.env, npm_config_offline: 'true', npm_config_cache: path.join(tmp, 'npm'), ...env } }),
    agree: async (q: string) => (asked.push(q), true),
  };
  const file = await prepare('supabase', out);
  assert.deepEqual(asked, ['Install and run it?']);
  const help = spawnSync(process.execPath, [file, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--project/, help.stderr);
  const dir = path.join(tmp, 'by-hand');
  assert.equal(spawnSync(process.execPath, [file, '--by-hand', dir, '--project', 'abcref']).status, 0);
  assert.match(readFileSync(path.join(dir, 'setup.sql'), 'utf8'), /create table if not exists public\.sf_sessions/);
  const [it] = installedProviders();
  assert.match(it.integrity, /^sha512-/);
  assert.equal(it.from, path.join(PACKAGE_ROOT, 'providers', 'supabase'));
  await prepare('supabase', out);
  assert.equal(asked.length, 1, 'the same one is not asked about again');
});

test('each provider\'s package has every file it uses, and of sf only session-foundry/provider', () => {
  for (const name of readdirSync(path.join(PACKAGE_ROOT, 'providers'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const dir: string = pack(name, path.join(tmp, 'packed', name));
    const about = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(about.name, `session-foundry-provider-${name}`);
    assert.ok(existsSync(path.join(dir, about['session-foundry'].setup)), name);
    for (const f of readdirSync(path.join(dir, 'dist'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js'))) {
      const at = path.join(dir, 'dist', f);
      for (const [, a, b] of readFileSync(at, 'utf8').matchAll(/^(?:import|export)[^'"\n]* from ['"]([^'"]+)['"]|\bimport\(['"]([^'"]+)['"]\)/gm)) {
        const from = a ?? b;
        if ( from.startsWith('node:')) continue;
        if (from.startsWith('.')) assert.ok(existsSync(path.resolve(path.dirname(at), from)) || from.endsWith('redact.wasm.js'), `${name}: ${f} imports ${from}`);
        else assert.ok(from === 'session-foundry/provider' || Object.hasOwn(about.dependencies ?? {}, from.split('/').slice(0, 2).join('/')), `${name}: ${f} imports ${from}`);
      }
    }
  }
});
