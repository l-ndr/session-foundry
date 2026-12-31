/**
 * sf setup --provider local: the web app with this computer's sessions, without an account
 * anywhere. It starts a database in this process (db.ts) behind a provider
 * of its own (server.ts), has sf's own uploader fill it, as it fills a real one, and
 * opens the app on it. Everything is in the folder `local` of sf's state and stops with Ctrl-C.
 *
 * It has a state folder of its own in there, so it knows nothing of the
 * provider this machine may sync with, and changes nothing about that sync.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { bold, dim, enter, hold, join, loadProvider, machine, machineName, sfStateDir, stripControl, writePrivate } from 'session-foundry/provider';
import { openDb, USER, type Db } from './db.js';
import { webApp, webAppIsReady } from './install.js';
import { serve, type Local } from './server.js';

/** Between looks for what changed: the app reads again as often (refresh.tsx). */
const AGAIN_MS = 15_000;
/** The same once a session started from here did something, and at most this often. */
const SOON_MS = 1000;
const FIRST_PORT = 4350;
const AGAIN = 'sf setup --provider local';

const say = (s = '') => process.stdout.write(s + '\n');

/** One line that is written over, in a terminal. */
function status(s: string) {
  if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${stripControl(s).slice(0, (process.stdout.columns || 80) - 1)}`);
}

const free = (port: number) => new Promise<boolean>((ok) => {
  const s = createServer().once('error', () => ok(false)).once('listening', () => s.close(() => ok(true)));
  s.listen(port, '127.0.0.1');
});

/** The app's port: PORT, or the first free one from 4350, so that a bookmark usually works. */
async function appPort(): Promise<number> {
  const asked = process.env.PORT;
  if (asked) {
    const port = Number(asked);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT is "${asked}", which is not a port.`);
    if (!(await free(port))) throw new Error(`Port ${port} is taken. Leave PORT out, and it finds a free one.`);
    return port;
  }
  for (let port = FIRST_PORT; port < FIRST_PORT + 50; port++) if (await free(port)) return port;
  throw new Error(`Ports ${FIRST_PORT} to ${FIRST_PORT + 49} are all taken. Choose another: PORT=5000 ${AGAIN}`);
}

/**
 * The provider, on the port it had before. The uploader
 * tells providers apart by address, and with another one it reads every session again.
 */
export async function project(db: Db, files: string): Promise<Local> {
  const saved = loadProvider();
  const keyFile = path.join(sfStateDir(), 'key');
  if (!existsSync(keyFile)) writePrivate(keyFile, randomBytes(32).toString('hex'));
  const secret = readFileSync(keyFile, 'utf8');
  const port = Number(saved && new URL(saved.address).port) || undefined;
  const local = await serve(db, { files, secret, port }).catch((err) => {
    if (port && ['EADDRINUSE', 'EACCES'].includes(err.code)) return serve(db, { files, secret });
    throw err;
  });
  const machineId = saved?.machineId ?? randomUUID();
  await db.query(
    `insert into public.sf_machines (id, owner_id, name, platform, last_seen) values ($1, $2, $3, $4, now())
     on conflict (id) do update set name = excluded.name, last_seen = now()`,
    [machineId, USER.id, machineName(), `${process.platform}-${process.arch}`],
  );
  join({ address: local.url, email: USER.email, machineId, machineName: machineName(), loginAt: saved?.loginAt ?? new Date().toISOString() }, local.session());
  return local;
}

/** Starts the app and waits until it answers. */
async function startApp(server: string, local: Local, port: number): Promise<ChildProcess> {
  let said = '';
  // Its stdin ends when this process does, however that went, and the app with it: nothing is left holding the port.
  const withUs = `data:text/javascript,process.stdin.on('end',()=>process.exit()).resume()`;
  const app = spawn(process.execPath, ['--import', withUs, server], {
    cwd: path.dirname(server),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', PORT: String(port), HOSTNAME: '127.0.0.1', SF_LOCAL_URL: local.url },
  });
  for (const s of [app.stdout!, app.stderr!]) s.on('data', (d) => (said = (said + d).slice(-2000)));
  for (let i = 0; i < 300; i++) {
    if (app.exitCode !== null || app.signalCode) break;
    if (await fetch(`http://127.0.0.1:${port}/login`).then((r) => r.ok, () => false)) return app;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  app.kill();
  throw new Error(`The web app did not start:\n${said.trim()}`);
}

/**
 * Opens the link in the browser from a file that only this user can read: on a
 * command line, anyone on this computer could read it, and it signs in.
 */
function openBrowser(link: string) {
  const file = path.join(sfStateDir(), 'open.html');
  writePrivate(file, `<!doctype html><meta charset="utf-8"><title>Your sessions</title><meta http-equiv="refresh" content="0;url=${link}"><a href="${link}">Open your sessions</a>\n`);
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [file], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

export async function local(): Promise<void> {
  const accounts = path.join(sfStateDir(), 'accounts.json');
  const root = enter();
  const release = hold();
  if (!release) throw new Error('It is running already, in another terminal. Its link is there; Ctrl-C there stops it.');

  let app: ChildProcess | undefined;
  let stand: Local | undefined;
  let db: Db | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= (async () => {
    app?.kill();
    await stand?.machine?.close();
    await stand?.close();
    await db?.close().catch(() => {});
    release();
  })());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (process.stdout.isTTY) say();
      void stop().then(() => process.exit(0));
    });
  }

  try {
    const files = path.join(root, 'files');
    mkdirSync(files, { recursive: true, mode: 0o700 });
    // The names accounts have in sf, for accounts it knows already.
    if (existsSync(accounts)) copyFileSync(accounts, path.join(sfStateDir(), 'accounts.json'));
    if (!webAppIsReady(root)) say('Setting up the web app. This takes a minute or two, the first time and after an update.');
    const port = await appPort();
    // The app is made while the sessions are read. A failure is shown when its turn comes.
    const built = webApp(root);
    built.catch(() => {});
    db = await openDb(path.join(root, 'data')).catch((err) => {
      // The whole folder: what the uploader wrote down about this database goes with it.
      throw new Error(`The local database did not open (${(err as Error).message.slice(0, 200)}). Delete ${root} and run ${AGAIN}; it is made from your sessions.`);
    });
    stand = await project(db, files);

    let told = '';
    const tell = (s: string) => {
      if (s && s !== told) {
        status('');
        process.stderr.write(`sf: ${stripControl(s)}\n`);
      }
      told = s;
    };
    let soon = false;
    let wake = () => {};
    const here = await machine({ log: tell, changed: () => ((soon = true), wake()) });
    stand.machine = here;

    let opened = false;
    let line = 'Reading your sessions...';
    // By number: the app listens on 127.0.0.1 alone, and where the name localhost means ::1 first, whatever
    // listens there would get the link.
    const link = `http://127.0.0.1:${port}/auth/callback?ticket=${stand.linkToken}`;
    const ready = built.then((server) => startApp(server, stand!, port)).then((child) => {
      app = child;
      app.on('exit', () => {
        if (stopping) return;
        process.stderr.write(`\nsf: the web app stopped. Start it again: ${AGAIN}\n`);
        void stop().then(() => process.exit(1));
      });
      status('');
      say(`${bold('Your sessions:')} ${link}`);
      say(`${bold('For an agent:')} claude mcp add sf-local -- sf mcp --local   ${dim('(or codex mcp add ...)')}`);
      say(dim('What it keeps stays on this computer. Ctrl-C stops it; your sessions stay as they are.'));
      if (process.stdout.isTTY && !process.env.SSH_CONNECTION) openBrowser(link);
      opened = true;
      status(line);
    });

    const read = async () => {
      soon = false;
      try {
        await here.followTrash();
        const r = await here.upload({ onProgress: (i, n) => n > 3 && status((line = `Reading your sessions: ${i + 1} of ${n}`)) });
        tell(r.failed.length ? `${r.failed.length} could not be read, and are tried again: ${r.failed[0].title ?? 'a session'}: ${r.failed[0].error}` : '');
        await here.progress();
      } catch (err) {
        if (!stopping) tell((err as Error).message);
      }
      status((line = ''));
    };
    status(line);
    const first = read();
    if (!opened) void first.then(() => !opened && status((line = 'Building the web app...')));
    await ready;
    await first;
    for (;;) {
      await new Promise((ok) => setTimeout(ok, SOON_MS));
      if (!soon) await Promise.race([new Promise((ok) => setTimeout(ok, AGAIN_MS - SOON_MS)), new Promise<void>((ok) => (wake = ok))]);
      if (stopping) return await stopping;
      await read();
    }
  } catch (err) {
    if (stopping) return await stopping;
    status('');
    await stop();
    throw err;
  }
}
