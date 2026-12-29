import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { addonHome } from './agents/addon.js';
import { byPerson, die, printJson } from './cli/common.js';
import { COMMAND_FLAGS } from './help.js';
import { isAgent, isSource } from './model.js';
import { confirm } from './prompt.js';
import { dim, table } from './render.js';
import { connect } from './sync/connect.js';
import { NEEDS_NATIVE, nativeCheck } from './sync/daemon.js';
import { projectBehind } from './sync/supabase.js';
import { homeDir, makeStateDir, sfStateDir, stripControl as safe, writeJson } from './util.js';

/**
 * sf addons: programs that bring sf what is no coding agent's, as sessions. docs/addons.md is the standard
 * they follow. This keeps which are added and runs their commands; the native program reads their sessions
 * (cli/native/src/addons.rs), so that they come in by one way, for the background work and a terminal alike.
 */

const STANDARD = 1;
const MANIFEST = 'sf-addon.json';
/** The shape of an SVG path and nothing else, since it is someone else's and goes into a web page. is_icon in addons.rs is the same. */
const ICON = /^[Mm][\dMmZzLlHhVvCcSsQqTtAaEe+\-., ]{1,1999}$/;

interface Manifest {
  standard: number;
  name: string;
  /** What it brings, in a few words. */
  title: string;
  /** Its program, in its folder. */
  run: string;
  /** What the web app shows its sessions with (ICON). */
  icon?: string;
}

const listFile = () => path.join(sfStateDir(), 'addons.json');

/** Each add-on's folder, by its name. */
function added(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(listFile(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

function manifest(folder: string): Manifest {
  let m: any;
  try {
    m = JSON.parse(readFileSync(path.join(folder, MANIFEST), 'utf8'));
  } catch (err) {
    throw new Error(`could not read ${MANIFEST} in ${folder}: ${(err as Error).message}`);
  }
  if (m?.standard !== STANDARD) throw new Error(`the add-on in ${folder} was made for another version of sf. Run sf upgrade, or get the add-on's newest version`);
  for (const k of ['name', 'title', 'run']) if (typeof m[k] !== 'string' || !m[k].trim()) throw new Error(`${MANIFEST} in ${folder} has no "${k}"`);
  if (!isSource(m.name) || isAgent(m.name)) throw new Error(`"${safe(m.name)}" can't be an add-on's name: small letters, digits and -, 30 at most, and not an agent's`);
  if (m.icon !== undefined && !(typeof m.icon === 'string' && ICON.test(m.icon))) throw new Error(`"icon" in ${MANIFEST} in ${folder} is not the shape of an SVG path (its d), of 2000 characters at most`);
  if (!existsSync(path.join(folder, m.run))) throw new Error(`${safe(m.run)}, which ${MANIFEST} names, is not in ${folder}`);
  return m;
}

/** For sf --help. */
export function addonLines(): string {
  const lines = Object.entries(added()).map(([name, folder]) => {
    let title = '';
    try {
      title = safe(manifest(folder).title);
    } catch {
      /* sf addons and sf doctor say what is wrong */
    }
    return `  sf ${name.padEnd(20)} ${title}`.trimEnd();
  });
  return lines.length ? `\nAdd-ons here:\n${lines.join('\n')}\n` : '';
}

export interface AddonState {
  name: string;
  title: string | null;
  folder: string;
  sessions: number;
  /** Why its sessions are not up to date. */
  problem: string | null;
}

export function addonStates(): AddonState[] {
  return Object.entries(added()).map(([name, folder]) => {
    const dir = path.join(addonHome(name), 'sessions');
    const state: AddonState = { name, title: null, folder, sessions: existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length : 0, problem: problemOf(name) };
    try {
      state.title = manifest(folder).title;
    } catch (err) {
      state.problem = (err as Error).message;
    }
    return state;
  });
}

function problemOf(name: string): string | null {
  try {
    return readFileSync(path.join(addonHome(name), 'problem'), 'utf8');
  } catch {
    return null;
  }
}

/** Reads its sessions now, as the background work does every half hour. */
function refresh(name: string): string | null {
  const bin = nativeCheck();
  if (!bin) return NEEDS_NATIVE;
  const r = spawnSync(bin, ['--addon', name, sfStateDir()], { env: { ...process.env, SF_NODE: process.execPath }, stdio: 'ignore' });
  return r.error ? r.error.message : problemOf(name);
}

/** sf <name> ...: the add-on's own command, given everything after its name. False where there is no such add-on. */
export function runAddon(name: string | undefined, args: string[]): boolean {
  if (!name || Object.hasOwn(COMMAND_FLAGS, name)) return false;
  const all = added();
  if (!Object.hasOwn(all, name)) return false;
  const m = manifest(all[name]);
  const data = path.join(addonHome(name), 'data');
  makeStateDir();
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const file = path.join(all[name], m.run);
  const [program, first] = /\.m?js$/.test(file) ? [process.execPath, [file]] : [file, []];
  const r = spawnSync(program, [...first, ...args], { stdio: 'inherit', env: { ...process.env, SF_ADDON_DIR: data, SF_PERSON: byPerson() ? '1' : '' } });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
  // What the person chose shows at once, and so does what stands in its way.
  const problem = refresh(name);
  if (problem) die(`${name}: ${safe(problem)}`);
  return true;
}

/** A folder, or the name of a package that npm install -g put on this machine. */
function folderOf(what: string): string {
  const dir = path.resolve(what.replace(/^~(?=$|[\\/])/, homeDir()));
  if (existsSync(path.join(dir, MANIFEST))) return dir;
  if (/^(@[\w.-]+\/)?[\w.-]+$/.test(what)) {
    // npm is a .cmd script on Windows, which only starts through a shell. Nothing here is anyone's text.
    const root = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).stdout?.trim();
    if (root && existsSync(path.join(root, what, MANIFEST))) return path.join(root, what);
  }
  die(existsSync(dir) && statSync(dir).isDirectory() ? `${safe(dir)} is no add-on: it has no ${MANIFEST}.` : `No add-on "${safe(what)}" here. Give its folder, or install its package first: npm install -g <package>`);
}

export async function addonsCommand(sub: string | undefined, what: string | undefined, json?: boolean) {
  if (sub === undefined) {
    const all = addonStates();
    if (json) return printJson(all);
    if (!all.length) return void process.stdout.write('No add-ons. sf addons add <folder or package> adds one.\n');
    process.stdout.write(table(all.map((a) => [`sf ${a.name}`, safe(a.title ?? ''), `${a.sessions} ${a.sessions === 1 ? 'session' : 'sessions'}`, dim(safe(a.folder))])) + '\n');
    for (const a of all) if (a.problem) process.stderr.write(`sf: ${a.name}: ${safe(a.problem)}\n`);
    return;
  }
  if ((sub !== 'add' && sub !== 'rm') || !what) die('usage: sf addons [add <folder or package> | rm <name>]');
  const all = added();
  if (sub === 'rm') {
    if (!Object.hasOwn(all, what)) die(`No add-on "${safe(what)}". sf addons lists them.`);
    delete all[what];
    writeJson(listFile(), all, true);
    return void process.stdout.write(`sf ${what} is gone, and nothing more comes from it. Its sessions stay until you remove them: sf ls --all --agent ${what}, then sf rm <id>.\n`);
  }
  // It is someone's program, which then runs by itself: for a person to decide, never for an agent.
  if (!byPerson()) die(`Only you can add an add-on. Run it yourself, in a terminal: sf addons add ${safe(what)}`);
  const folder = folderOf(what);
  const m = manifest(folder);
  if (Object.hasOwn(COMMAND_FLAGS, m.name)) die(`sf ${m.name} is a command of sf's own, so an add-on can't have that name.`);
  if (!nativeCheck()) die(NEEDS_NATIVE);
  const conn = connect();
  if (conn && (await projectBehind(conn.sb))) die('Your Supabase project is older than this sf. Run sf-setup, once on any machine, then this again.');
  process.stdout.write(`${safe(m.title)}, from ${folder}\nsf will run this program as you: now, about every half hour, and as sf ${m.name}. Add it only if you trust who wrote it.\n`);
  if (!(await confirm('Add it?'))) die('cancelled');
  makeStateDir();
  writeJson(listFile(), { ...all, [m.name]: folder }, true);
  const problem = refresh(m.name);
  process.stdout.write(`Added. sf ${m.name} is its command.\n`);
  if (problem) die(`${m.name}: ${safe(problem)}`);
}
