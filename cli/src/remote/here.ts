/**
 * This computer as the one machine of a provider that runs on it (local.ts). It takes commands the way a machine
 * takes them from another (service.ts): sf mcp --local and the buttons of the page
 * queue them in the database, and here they are run, so a session is started, written to, approved
 * and stopped by the same code, under the same rules, as from anywhere else.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { commandLine, localTools, runCommand } from '../mcp.js';
import { remoteClient } from './client.js';
import { ensureDeviceKey } from './device.js';
import { savePolicy } from './policy.js';
import { requestId, type Started } from './protocol.js';
import { RemoteService } from './service.js';
import { connect } from '../sync/connect.js';
import { getSecret, setSecret } from '../sync/credstore.js';
import { nativeCheck } from '../sync/daemon.js';
import { markDeleted, nativePush } from '../sync/engine.js';
import { listTrash } from '../trash.js';
import { cloudId, sfStateDir, stripControl } from '../util.js';

/** How often the sessions started here are looked after, as the background work does while it hosts one. */
const TICK_MS = 1000;
/** An agent has this long to start, and the page to hear of it. */
const ANSWER_MS = 90_000;
/** A new session is read into the database soon after it began. */
const SHOWS_MS = 15_000;

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

export interface Machine {
  /** Something was written to this table: a command to take, or what a session did, which its transcript has by now. */
  wrote(table: string): void;
  /** What a button of the page does: the sf command itself, and what came of it. */
  act(command: string, given: Record<string, unknown>): Promise<unknown>;
  /** What a session waits on, with the id that an answer to it names. */
  waiting(session: string): Promise<{ what: string; text: string; request?: string } | undefined>;
  /** Sessions deleted or brought back with sf itself, which has the same trash, are so on the page too. */
  followTrash(): Promise<void>;
  /** Uploads one at a time: two would wait for the same lock. */
  upload(o?: Parameters<typeof nativePush>[0]): ReturnType<typeof nativePush>;
  /** Says which sessions are at work and how far they are, as the background sync does every minute. Commands are this process's to take (SF_UNDER_NODE). */
  progress(): Promise<void>;
  close(): Promise<void>;
}

/** `changed`: a session here did something, so its transcript is worth reading now. */
export async function machine(o: { log: (s: string) => void; changed: () => void }): Promise<Machine> {
  if (!getSecret('content-key')) setSecret('content-key', randomBytes(32).toString('base64'));
  // Not `terminals`: that takes sf's hooks in the agents' own settings, which are the real sf's to change (sf remote on).
  savePolicy({ enabled: true, start: true });
  const conn = connect()!;
  const { api, keys, cfg } = conn;
  const tools = localTools(cfg.machineName!);
  const client = await remoteClient(conn);

  let uploading: Promise<unknown> = Promise.resolve();
  const upload: Machine['upload'] = (p = {}) => {
    const next = uploading.catch(() => {}).then(() => nativePush(p));
    uploading = next;
    return next;
  };
  const service = new RemoteService(api, keys, await ensureDeviceKey(api, keys, cfg), cfg.machineId, {
    log: o.log,
    native: nativeCheck(),
    upload: async (e) => {
      const r = await upload({ only: [e.path] });
      if (r.failed.length) throw new Error(r.failed[0].error);
      return true;
    },
  });

  let look = true;
  let wake = () => {};
  let closed = false;
  const going = (async () => {
    let said = '';
    while (!closed) {
      const receive: boolean = look;
      look = false;
      const failed = await service.tick({ receive }).then(() => (said = ''), (err: Error) => {
        if (err.message !== said) o.log((said = err.message));
        return err;
      });
      if (failed) {
        // Tried again, but not at once: what lasts would keep a core busy.
        look ||= receive;
        await wait(TICK_MS);
      }
      if (!look && !closed) await Promise.race([wait(TICK_MS), new Promise<void>((ok) => (wake = ok))]);
    }
  })();

  let trashed = new Map<string, string>();
  return {
    upload,
    progress: () => new Promise((ok) => {
      const child = spawn(nativeCheck()!, ['--sync', sfStateDir()], { stdio: 'ignore', env: { ...process.env, SF_BEAT: '1', SF_PROGRESS: '1', SF_UNDER_NODE: '1' } });
      child.on('error', () => ok());
      child.on('close', () => ok());
    }),
    wrote(table) {
      if (table === 'sf_live') return o.changed();
      if (table !== 'sf_commands') return;
      look = true;
      wake();
    },
    async act(command, given) {
      if (!Object.hasOwn(tools, command) || tools[command].manager) throw new Error(`The page has no ${command}.`);
      const { argv, stdin } = commandLine(command, given, tools);
      const out: any = await runCommand(argv, stdin).catch(async (err: Error) => {
        // Its transcript is gone, so there is nothing for sf to put in the trash: what is here is hidden.
        if (command !== 'rm' || !/^No session /.test(err.message)) throw err;
        await markDeleted(api, String(given.id), true);
        return { trashed: true };
      });
      if (typeof out?.message !== 'string') return out;
      for (const until = Date.now() + ANSWER_MS; Date.now() < until; await wait(200)) {
        const r = await client.result(out.message);
        if (!r) continue;
        if (r.status !== 'done') throw new Error(r.message);
        if (command !== 'new') return { says: r.message };
        const s: Started = JSON.parse(r.message);
        const id = cloudId(cfg.machineId, String(given.agent), s.account, s.nativeId);
        for (const shows = Date.now() + SHOWS_MS; Date.now() < shows; await wait(300)) {
          if ((await api.call('ls', { ids: [id], fields: ['id'] })).sessions.length) return { id };
        }
        return {};
      }
      throw new Error('The agent did not answer. Look at the session before trying again.');
    },
    async waiting(session) {
      const w = await client.waitingOn(session);
      return w && { what: w.what, text: stripControl(w.text), request: requestId(w) };
    },
    async followTrash() {
      // One its agent wrote anew is there again, whatever the trash has of it.
      const now = new Map(listTrash().filter(({ info }) => !existsSync(info.path)).map(({ info }) => [cloudId(cfg.machineId, info.agent, info.account, info.nativeId), info.path]));
      for (const id of now.keys()) if (!trashed.has(id)) await markDeleted(api, id, true);
      for (const [id, file] of trashed) if (!now.has(id) && existsSync(file)) await markDeleted(api, id, false);
      trashed = now;
    },
    async close() {
      closed = true;
      wake();
      service.closeAll();
      await Promise.race([going.then(() => service.flush()).catch(() => {}), wait(3000)]);
    },
  };
}
