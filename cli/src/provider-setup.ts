import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { byPerson, confirm, die } from './cli/common.js';
import { askNpm, onNpm, PACKAGE_NAME, run, VERSION_NUMBER } from './npm.js';
import { checkBuiltBy } from './provenance.js';
import type { Fetch } from './sync/api.js';
import { newer } from './update.js';
import { homeDir, makeStateDir, PACKAGE_ROOT, sfStateDir, stripControl as safe, writeJson } from './util.js';
import { VERSION } from './help.js';

/**
 * sf setup --provider <which>: installs a provider's package in sf's state folder and runs the setup program that the
 * package names, which gets sf's own code as session-foundry/provider. Which one:
 *
 * - a short name is one of sf's own, session-foundry-provider-<name>, and runs only if sf's repository built it
 *   (provenance.ts); in a clone it is made from the clone (providers/<name>);
 * - a full package name (session-foundry-provider-<name> or @<scope>/<name>) or a folder is anyone's.
 *
 * It is someone's program, so sf says what it is and asks, for each new version; nothing of it runs before.
 */

/** Which package it is, and where it comes from. */
type Source = { kind: 'own' | 'npm'; pkg: string } | { kind: 'folder'; folder: string };

export interface Installed {
  package: string;
  version: string;
  /** npm's hash of the package. */
  integrity: string;
  /** npm, or the folder. */
  from: string;
  /** sf's own repository built it: checked when it was installed, and only then does its short name run it. */
  own?: true;
}

interface Offer extends Installed {
  /** What npm installs: the name and version, or the file in the folder it installs into. */
  spec: string;
  by: string;
}

/** What it asks of the world outside, which its tests answer. */
export interface Outside {
  fetch?: Fetch;
  npm: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => string;
  agree: (question: string) => Promise<boolean>;
}
const real: Outside = { npm: (args, cwd, env) => run('npm', args, cwd, { env: { ...process.env, ...env } }), agree: (q) => confirm(q) };

const home = (...parts: string[]) => path.join(sfStateDir(), 'providers', ...parts);
const homeOf = (pkg: string) => home(pkg.replace('/', '+'));
const json = (...file: string[]) => JSON.parse(readFileSync(path.join(...file), 'utf8'));
const say = (s: string) => process.stdout.write(s + '\n');

function installed(dir: string): Installed | undefined {
  try {
    return json(dir, 'installed.json');
  } catch {
    return undefined;
  }
}

/** The providers sf ran here, for sf doctor. */
export const installedProviders = (): Installed[] => (existsSync(home()) ? readdirSync(home()).filter((f) => !f.endsWith('.new')).flatMap((f) => installed(home(f)) ?? []) : []);

export function sourceOf(which: string): Source {
  if (/^(@[^/]+\/|session-foundry-)[^/\\]+$/.test(which) && PACKAGE_NAME.test(which)) return { kind: 'npm', pkg: which };
  if (/^[a-z0-9][a-z0-9-]*$/.test(which)) return { kind: 'own', pkg: `session-foundry-provider-${which}` };
  const folder = path.resolve(which.replace(/^~(?=$|[\\/])/, homeDir()));
  if (!existsSync(path.join(folder, 'package.json'))) throw new Error(`No provider "${safe(which)}": give the short name of one of sf's own (docs/providers.md), a package's full name, or a folder with a package.json.`);
  return { kind: 'folder', folder };
}

/** The workflow of sf's own repository that releases its providers, at the tag of this version. */
export function releaseOf(pkg: string, version: string): string {
  const repository = String(json(PACKAGE_ROOT, 'package.json').repository.url).replace(/^git\+/, '').replace(/\.git$/, '');
  return `${repository}/.github/workflows/provider.yml@refs/tags/provider-${pkg.replace(/^session-foundry-provider-/, '')}-v${version}`;
}

/** What there is to install now; undefined where npm doesn't answer. A folder is packed into `into`. */
async function offered(source: Source, into: string, out: Outside): Promise<Offer | undefined> {
  if (source.kind === 'folder') {
    const [made] = JSON.parse(out.npm(['pack', '--json', '--ignore-scripts'], source.folder, { npm_config_pack_destination: into }));
    return { package: made.name, version: made.version, integrity: made.integrity, from: source.folder, spec: `./${path.basename(made.filename)}`, by: `from ${source.folder}` };
  }
  const { pkg, kind } = source;
  const found = await onNpm(pkg, 'latest', out.fetch);
  const { version, dist } = found ?? {};
  if (typeof version !== 'string' || !VERSION_NUMBER.test(version) || typeof dist?.integrity !== 'string') return undefined;
  const names = [...new Set([found!._npmUser?.name, ...(found!.maintainers ?? []).map((m) => m?.name)].filter((n) => typeof n === 'string'))].join(', ');
  return { package: pkg, version, integrity: dist.integrity, from: 'npm', spec: `${pkg}@${version}`, by: kind === 'own' ? 'from npm' : `published on npm by ${names || 'nobody it names'}` };
}

/** Throws unless sf's own repository built what is installed in `dir`: npm checks the signatures, then sf whose they are. */
async function checkOwn(dir: string, it: Offer, out: Outside): Promise<void> {
  try {
    out.npm(['audit', 'signatures'], dir);
    const record = await askNpm(`-/npm/v1/attestations/${it.package}@${it.version}`, out.fetch).catch((err: Error) => {
      throw new Error(`npm did not say who built it (${err.message})`);
    });
    checkBuiltBy(releaseOf(it.package, it.version), { name: it.package, version: it.version, integrity: it.integrity }, record);
  } catch (err) {
    throw new Error(`${it.package} ${it.version} is not run as one of sf's own: ${safe((err as Error).message)}. If you trust who made it, give its full name (sf setup --provider ${it.package}) or its folder.`);
  }
}

/** Puts it in `dir`, with what it needs, and nothing of it has run. */
async function install(dir: string, it: Offer, own: boolean, out: Outside): Promise<void> {
  writeJson(path.join(dir, 'package.json'), { private: true });
  // No scripts: until the checks are done nothing of it may run, and afterwards only its setup program.
  out.npm(['install', it.spec, '--ignore-scripts', '--save-exact', '--package-lock', '--no-audit', '--no-fund', '--no-update-notifier'], dir);
  const got = json(dir, 'package-lock.json').packages[`node_modules/${it.package}`];
  if (got?.integrity !== it.integrity || got.version !== it.version) throw new Error(`npm installed another ${it.package} than the one it told of. Try again.`);
  if (own) await checkOwn(dir, it, out);
  const { package: pkg, version, integrity, from } = it;
  writeJson(path.join(dir, 'installed.json'), { package: pkg, version, integrity, from, ...(own && { own }) } satisfies Installed);
}

/** The setup program of the one in `dir`, which finds this sf as session-foundry. */
export function programOf(dir: string, pkg: string): string {
  const root = path.join(dir, 'node_modules', pkg);
  const about = json(root, 'package.json');
  const setup = about['session-foundry']?.setup;
  const file = typeof setup === 'string' ? path.resolve(root, setup) : root;
  if (!file.startsWith(root + path.sep) || !existsSync(file)) throw new Error(`${pkg} is no provider for sf: its package.json names no setup program that is there ("session-foundry": {"setup": ...}).`);
  const needs = /^>=(\d+\.\d+\.\d+)$/.exec(about.peerDependencies?.['session-foundry'] ?? '')?.[1];
  if (needs && newer(needs, VERSION)) throw new Error(`${pkg} ${about.version} needs sf ${needs} or newer, and this is ${VERSION}. Run sf upgrade.`);
  const link = path.join(dir, 'node_modules', 'session-foundry');
  const there = lstatSync(link, { throwIfNoEntry: false });
  if (!there || !existsSync(link) || realpathSync(link) !== realpathSync(PACKAGE_ROOT)) {
    rmSync(link, { recursive: true, force: true });
    symlinkSync(PACKAGE_ROOT, link, 'junction');
  }
  return file;
}

/** Installs what is asked for, unless this version is there, and gives its setup program. */
export async function prepare(which: string, out: Outside = real): Promise<string> {
  const asked = sourceOf(which);
  makeStateDir();
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const making = home('making.new');
  const packed = home('packed.new');
  const clear = () => [making, packed].forEach((d) => rmSync(d, { recursive: true, force: true }));
  clear();
  mkdirSync(making);
  try {
    let source = asked;
    // A clone has them itself, before they are on npm and as they are there.
    if (asked.kind === 'own' && existsSync(path.join(PACKAGE_ROOT, 'providers', which, 'package.json'))) {
      const { pack } = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'providers', 'pack.mjs')).href);
      source = { kind: 'folder', folder: pack(which, packed) };
    }
    const it = await offered(source, making, out);
    if (it && source !== asked) Object.assign(it, { from: path.join(PACKAGE_ROOT, 'providers', which), by: `from this clone, ${PACKAGE_ROOT}` });
    const pkg = it?.package ?? (asked as { pkg: string }).pkg;
    if (!PACKAGE_NAME.test(pkg)) throw new Error('That folder has no package with a name that npm takes.');
    const dir = homeOf(pkg);
    const has = installed(dir);
    const own = source.kind === 'own';
    // One that was installed by its full name was not checked to be sf's own.
    const may = has && (!own || has.own);
    const same = may && (!it || (has.integrity === it.integrity && has.from === it.from));
    if (!it && !same) throw new Error(`npm has no ${pkg}, or does not answer. Check the name and the network.`);
    if (it && !same) {
      say(`${it.package} ${safe(it.version)}, ${safe(it.by)}${has ? ` (here now: ${safe(has.version)})` : ''}`);
      say(own ? `sf downloads it, checks that it is one of sf's own (built by ${releaseOf(it.package, it.version).split('/.github/')[0]}), and only then runs it, as you.` : 'sf will run this program as you. Go on only if you trust who wrote it.');
      if (await out.agree(has ? 'Install and run this version?' : 'Install and run it?')) {
        say('Installing it...');
        await install(making, it, own, out);
        programOf(making, pkg);
        rmSync(dir, { recursive: true, force: true });
        renameSync(making, dir);
      } else if (!may || has.from !== it.from) throw new Error('cancelled');
    }
    return programOf(dir, pkg);
  } finally {
    clear();
  }
}

export async function setUpProvider(args: string[]): Promise<void> {
  const [which, ...rest] = args;
  if (!which) die('usage: sf setup --provider <name, package or folder>');
  // Someone's program, with this person's rights: theirs to start, never an agent's.
  if (!byPerson()) die(`Only you can set up a provider. Run it yourself, in a terminal: sf setup --provider ${safe(which)}`);
  const program = await prepare(which);
  const child = spawn(process.execPath, [program, ...rest], { stdio: 'inherit' });
  // Ctrl-C reaches it too, and it ends in its own time.
  process.on('SIGINT', () => {});
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise<number>((ok, fail) => child.once('error', fail).once('close', (code) => ok(code ?? 1)));
}
