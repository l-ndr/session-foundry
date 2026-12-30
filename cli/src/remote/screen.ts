import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeStateDir, sfStateDir } from '../util.js';
import type { Entry } from '../catalog.js';
import type { Connection } from '../sync/connect.js';
import type { RemoteClient } from './client.js';
import { ASK_MOVE } from './protocol.js';
import { Nudges, type WebSocketCtor } from './realtime.js';

/**
 * sf attach's real screen: the session's own agent, live, from another
 * machine. The two ends meet on a private Realtime channel
 * (sf-screen:<user>:<channel>) that only their user may use, and everything
 * on it is encrypted with a fresh key that only the signed, encrypted
 * `screen` command carried. Nothing is stored, so none of it is searchable;
 * the session's turns reach search through sync as always.
 *
 * Two ways, by what the agents offer (tried with Claude Code 2.1.355 and
 * Codex 0.179):
 * - pty: the session's machine runs `claude attach <id>` (a background
 *   session) or `codex resume <id>` in a terminal of its own (`sf-check
 *   --pty`) and sends what it draws; keys and the window size come back.
 * - codex: the viewer runs its own `codex resume <id> --remote`, talking to
 *   the session's Codex server through `codex app-server proxy` there; the
 *   bytes between them go on the channel. Codex draws on the viewer's machine,
 *   so typing is instant and little crosses (no spinner frames).
 *
 * Frames: kind (o output, i input, z size, p ping, x end with why, and from a
 * browser n and f, a file for the session: `receiver`), a
 * sequence number per side, then the bytes. Realtime may drop a message, so
 * a gap ends the screen rather than garble it or Codex's WebSocket, and sf
 * attach opens a new one, which the agent draws whole (attachScreen).
 * Output is most of what sf sends through Realtime, so it goes together: every
 * BATCH_MS while the viewer types, else every WATCH_MS. And a pty nobody uses
 * closes (IDLE_MS).
 */

const BATCH_MS = 40;
/** The same for a viewer who only watches: no key, mouse or new size for TYPING_MS. */
const WATCH_MS = 1000;
/** What a key draws after a pause waits only this long: the rest of it. */
const KEY_MS = 5;
const TYPING_MS = 2000;
/** Realtime takes up to 256 KB a message; base64 and the frame head fit below it. */
const CHUNK = 96 * 1024;
const PING_MS = 15_000;
/** Nothing heard for this long: the other end is gone. */
const QUIET_MS = 45_000;
/** A terminal without a key, the mouse, a new size or a file for this long closes. Codex drawn by the viewer costs next to nothing, and stays. */
const IDLE_MS = 5 * 60_000;
/** How long a screen that broke is tried again, and how often. One that breaks again within it stays closed. */
const AGAIN_MS = 60_000;
const RETRY_MS = 3000;
/** Why a screen ends on a gap. The end that saw it says so to the other, which knows it by these words (web/lib/wire.ts too). */
const LOST = 'part of the screen was lost on the way';

type Kind = 'o' | 'i' | 'z' | 'p' | 'x' | 'n' | 'f';

/** One end of the channel: frames out and in, encrypted, in order. */
export class Pipe {
  private sent = 0;
  private next = 0;
  private batch: Buffer[] = [];
  private timer: NodeJS.Timeout | undefined;
  private ping: NodeJS.Timeout | undefined;
  private heard = 0;
  private over = false;
  /** When output last went out. */
  private drew = 0;
  /** When the viewer last did something: a key, the mouse, a new size, a file. */
  used = Date.now();
  /** It ended because the way between the two broke, not because an end wanted it. */
  broke = false;
  private hello!: () => void;
  /** Resolves when the other end is heard from the first time (the machine's first frame says it is ready). */
  ready = new Promise<void>((ok) => (this.hello = ok));
  private taker?: (kind: Kind, data: Buffer) => void;
  /** What came before anything here took frames: the machine starts to draw at once. */
  private early: [Kind, Buffer][] = [];
  /** Once, when it ends: the other end said why, or it went quiet, or the channel broke. */
  onEnd: (why: string) => void = () => {};

  set onFrame(take: (kind: Kind, data: Buffer) => void) {
    this.taker = take;
    for (const [kind, data] of this.early.splice(0)) take(kind, data);
  }

  constructor(
    private ch: Pick<Nudges, 'broadcast' | 'close' | 'live'> & { onBroadcast: Nudges['onBroadcast']; listener: Nudges['listener'] },
    private key: Buffer,
    /** v (the viewer) or m (the session's machine): each side's frames are bound to it, so none can be sent back as the other's. */
    private side: 'v' | 'm',
  ) {
    ch.onBroadcast = (event, payload) => event === 'f' && this.take(payload?.d);
    ch.listener = () => !ch.live && this.end('the connection to Supabase Realtime ended', true);
    // The machine speaks first, to a viewer that joined before it asked, and ends when that viewer is never heard.
    // The viewer keeps quiet until it hears the machine (take): a ping sent before the machine has joined reaches
    // nobody, the machine would take the next frame's number for a lost message, and a machine that needs a
    // minute to open the session is not one that went quiet. Until then attachScreen decides how long to wait.
    if (side === 'm') this.beat();
  }

  /** From now on: a ping every PING_MS, and the end once the other side has been quiet for QUIET_MS. */
  private beat() {
    this.heard = Date.now();
    this.ping = setInterval(() => {
      if (Date.now() - this.heard > QUIET_MS) this.end('the other end went quiet', true);
      else this.send('p');
    }, PING_MS);
    this.ping.unref?.();
  }

  send(kind: Kind, data: Buffer = Buffer.alloc(0)) {
    if (this.over) return;
    if (kind === 'o') return this.later(data);
    if (this.side === 'v' && kind !== 'p') this.used = Date.now();
    this.flush();
    for (let at = 0; at === 0 || at < data.length; at += CHUNK) this.seal(kind, data.subarray(at, at + CHUNK));
  }

  /** Output waits for what is drawn right after it, and until enough time has passed since the last. */
  private later(data: Buffer) {
    this.batch.push(data);
    const now = Date.now();
    const typing = now - this.used < TYPING_MS;
    this.timer ??= setTimeout(() => this.flush(), Math.max(typing ? KEY_MS : BATCH_MS, this.drew + (typing ? BATCH_MS : WATCH_MS) - now));
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.batch.length) return;
    this.drew = Date.now();
    const all = Buffer.concat(this.batch);
    this.batch = [];
    for (let at = 0; at < all.length; at += CHUNK) this.seal('o', all.subarray(at, at + CHUNK));
  }

  private seal(kind: Kind, data: Buffer) {
    const head = Buffer.alloc(5);
    head.write(kind, 0, 'latin1');
    head.writeUInt32BE(this.sent++, 1);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(this.side));
    const body = Buffer.concat([c.update(Buffer.concat([head, data])), c.final()]);
    this.ch.broadcast('f', { d: Buffer.concat([iv, body, c.getAuthTag()]).toString('base64') });
  }

  private take(d: unknown) {
    if (this.over || typeof d !== 'string') return;
    let plain: Buffer;
    try {
      const raw = Buffer.from(d, 'base64');
      const c = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12)).setAAD(Buffer.from(this.side === 'v' ? 'm' : 'v'));
      c.setAuthTag(raw.subarray(-16));
      plain = Buffer.concat([c.update(raw.subarray(12, -16)), c.final()]);
    } catch {
      return; // not ours, or tampered with
    }
    // Shorter than a frame's head: nothing either end sends, so it is left out like any other that isn't ours.
    if (plain.length < 5) return;
    const seq = plain.readUInt32BE(1);
    if (seq < this.next) return;
    if (seq > this.next) return this.close(LOST);
    this.next++;
    if (this.ping) this.heard = Date.now();
    else this.beat();
    this.hello();
    const kind = plain.toString('latin1', 0, 1) as Kind;
    if (kind === 'x') {
      const why = plain.subarray(5).toString() || 'it ended';
      return this.end(why, why === LOST);
    }
    if (kind === 'p') return;
    if (this.side === 'm') {
      // What waits for a viewer who only watched goes with what the first key draws.
      if (this.timer && Date.now() - this.used >= TYPING_MS) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flush(), BATCH_MS);
      }
      this.used = Date.now();
    }
    if (this.taker) this.taker(kind, plain.subarray(5));
    else this.early.push([kind, plain.subarray(5)]);
  }

  /** Ends this side, telling the other why. */
  close(why = 'detached') {
    if (this.over) return;
    this.flush();
    this.seal('x', Buffer.from(why));
    this.end(why, why === LOST);
  }

  private end(why: string, broke = false) {
    if (this.over) return;
    this.over = true;
    this.broke = broke;
    clearInterval(this.ping);
    clearTimeout(this.timer);
    // The last frame needs a moment on the socket before it closes.
    setTimeout(() => this.ch.close(), 200).unref?.();
    this.onEnd(why);
  }
}

/** A window size as a size frame. */
function sizeFrame(cols: number, rows: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16BE(Math.max(1, Math.min(cols, 1000)), 0);
  b.writeUInt16BE(Math.max(1, Math.min(rows, 1000)), 2);
  return b;
}

/** What sf-check --pty reads on stdin: kind (0 keys, 1 size), length, bytes. */
function ptyFrame(kind: 0 | 1, data: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, data]);
}

/** As the browser's (web/lib/wire.ts): a screenshot, a log, a PDF; not a way to move a disk. */
const MAX_FILE = 20 * 1024 ** 2;

/**
 * Files a browser gives the session, which has no other way to hand it a
 * screenshot. n says the name and size, f carries the bytes, and each is
 * answered with an f: how much is here, or why not. A whole one is typed into
 * the prompt as its path, as dropping a file on a terminal does, and the agents
 * take an image from that. Each gets a folder of its own in the system's
 * temporary one, private to this user, which the system empties in time. The
 * name is only a name: the browser never says where a file goes.
 */
export function receiver(say: (s: string) => void, type: (keys: string) => void) {
  let now: { dir: string; file: string; size: number; got: number } | undefined;
  const drop = () => {
    if (now) rmSync(now.dir, { recursive: true, force: true });
    now = undefined;
  };
  const more = () => {
    say(String(now!.got));
    if (now!.got < now!.size) return;
    // A paste (bracketed), so the agent sees one thing and nothing in it is taken as a key.
    type(`\x1b[200~${now!.file}\x1b[201~ `);
    now = undefined;
  };
  return {
    take(kind: 'n' | 'f', data: Buffer) {
      try {
        if (kind === 'n') {
          drop();
          const { name, size } = JSON.parse(data.toString());
          if (!Number.isInteger(size) || size < 0 || size > MAX_FILE) return say(`it is over ${MAX_FILE / 1024 ** 2} MB`);
          const safe = String(name).normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '').slice(-80) || 'file';
          const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-file-'));
          now = { dir, file: path.join(dir, safe), size, got: 0 };
          writeFileSync(now.file, '', { mode: 0o600, flag: 'wx' });
        } else {
          // What was still on its way when one was refused.
          if (!now) return;
          if (now.got + data.length > now.size) throw new Error('it is longer than it said');
          appendFileSync(now.file, data);
          now.got += data.length;
        }
        more();
      } catch (err) {
        drop();
        say(`it could not be saved there: ${(err as Error).message}`);
      }
    },
    /** The screen closed: half a file is no use. */
    drop,
  };
}

/**
 * The session's machine: runs the program and carries it until either side
 * ends. pty: the program runs in a terminal (sf-check --pty); codex: its
 * bytes go as they are (Codex's proxy). Resolves when it is over.
 */
export function serve(pipe: Pipe, o: { mode: 'pty' | 'codex'; native: string; program: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; cols: number; rows: number; idleMs?: number }): Promise<string> {
  const argv = o.mode === 'pty' ? [o.native, ['--pty', String(o.cols), String(o.rows), o.program, ...o.args]] : [o.program, o.args];
  const child = spawn(argv[0] as string, argv[1] as string[], { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  return new Promise((resolve) => {
    let done = false;
    let idle: NodeJS.Timeout | undefined;
    const used = () => {
      if (o.mode !== 'pty') return;
      clearTimeout(idle);
      idle = setTimeout(() => pipe.close('nobody used it for 5 minutes'), o.idleMs ?? IDLE_MS);
    };
    const files = receiver((s) => pipe.send('f', Buffer.from(s)), (keys) => child.stdin.write(ptyFrame(0, Buffer.from(keys))));
    const finish = (why: string) => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      files.drop();
      // sf-check --pty ends the program when its input closes, which can take it 3 seconds (pty.rs); the proxy ends with its client.
      child.stdin.end();
      setTimeout(() => child.kill(), 10_000).unref();
      resolve(why);
    };
    used();
    pipe.onFrame = (kind, data) => {
      used();
      if (kind === 'i') child.stdin.write(o.mode === 'pty' ? ptyFrame(0, data) : data);
      else if (kind === 'z' && o.mode === 'pty') child.stdin.write(ptyFrame(1, data));
      else if ((kind === 'n' || kind === 'f') && o.mode === 'pty') files.take(kind, data);
    };
    pipe.onEnd = finish;
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (d: Buffer) => pipe.send('o', d));
    child.on('error', (err) => pipe.close(`could not start it there: ${err.message}`));
    child.on('exit', (code) => pipe.close(code ? `it ended there (exit code ${code})` : 'it ended there'));
    // Ready: the viewer starts sending once it hears this.
    pipe.send('p');
  });
}

/** What a terminal is left in by a full-screen program that ended without tidying up. */
const RESET = '\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[?25h\x1b[0m\r\n';
/** Ctrl-]: leaves the real screen from sf's side, whatever the agent does with other keys. */
const DETACH = 0x1d;

/** A terminal's modes, to put back what a Codex that was ended leaves (raw, as it dies on the signal). */
const stty = (arg: string) => spawnSync('stty', [arg], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim();

export interface Viewer {
  /** Shows a screen once its machine said it is ready, in place of one that broke. Resolves with why it ended. */
  show(pipe: Pipe): Promise<string>;
  /** The person left while no screen was there to tell. */
  gone(): boolean;
  /** No more screens: this terminal is as it was. */
  done(): Promise<void>;
}

/**
 * The viewer's end. pty: this terminal shows what the machine sends, raw, and
 * sends keys and size. codex: the local Codex draws, talking to the machine's
 * server through a socket here. It dials again when that socket closes, so
 * while a new screen is opened it stays as it is, with what was typed in it.
 */
export function viewer(o: { mode: 'pty' | 'codex'; input: NodeJS.ReadStream; output: NodeJS.WriteStream; codex?: { program: string; nativeId: string } }): Viewer {
  if (o.mode === 'codex' && o.codex) return codexViewer(o.codex);
  return {
    gone: () => false,
    done: async () => undefined,
    show: (pipe) => new Promise((resolve) => {
      const keys = (d: Buffer) => {
        const at = d.indexOf(DETACH);
        if (at >= 0) {
          if (at > 0) pipe.send('i', d.subarray(0, at));
          return pipe.close('detached');
        }
        pipe.send('i', d);
      };
      const resize = () => pipe.send('z', sizeFrame(o.output.columns ?? 80, o.output.rows ?? 24));
      pipe.onEnd = (why) => {
        o.input.off('data', keys);
        o.output.off('resize', resize);
        o.input.setRawMode?.(false);
        o.input.pause();
        o.output.write(RESET);
        resolve(why);
      };
      pipe.onFrame = (kind, data) => kind === 'o' && o.output.write(data);
      o.input.setRawMode?.(true);
      o.input.on('data', keys);
      o.input.resume();
      o.output.on('resize', resize);
    }),
  };
}

function codexViewer(codex: { program: string; nativeId: string }): Viewer {
  makeStateDir();
  const file = path.join(sfStateDir(), `screen-${randomBytes(6).toString('hex')}.sock`);
  const modes = stty('-g');
  let pipe: Pipe;
  let sock: Socket | undefined;
  let local: ChildProcess | undefined;
  let gone = false;
  const left = (why: string) => {
    gone = true;
    pipe.close(why);
  };
  const server = createServer((s) => {
    // One link: Codex's own. A second is not expected.
    if (sock) return void s.destroy();
    sock = s;
    s.on('data', (d) => pipe.send('i', d));
    s.on('error', () => undefined);
    s.on('close', () => s === sock && left('detached'));
  });
  server.on('error', (err) => left(`could not open a socket for codex here: ${err.message}`));
  return {
    gone: () => gone,
    show: (next) => new Promise((resolve) => {
      const first = !pipe;
      pipe = next;
      pipe.onEnd = resolve;
      pipe.onFrame = (kind, data) => kind === 'o' && sock?.write(data);
      if (!first) {
        // Codex dials again, and this time reaches the new screen.
        const old = sock;
        sock = undefined;
        return void old?.destroy();
      }
      server.listen(file, () => {
        local = spawn(codex.program, ['resume', codex.nativeId, '--remote', `unix://${file}`], { stdio: 'inherit' });
        local.on('error', (err) => left(`could not start codex here: ${err.message}`));
        local.on('exit', () => left('detached'));
      });
    }),
    done: async () => {
      sock?.destroy();
      server.close();
      if (!local?.pid || local.exitCode !== null || local.signalCode !== null) return;
      const over = new Promise((ok) => local!.on('exit', ok));
      local.kill();
      await over;
      if (modes) stty(modes);
      process.stdout.write(RESET);
    },
  };
}

/** A fresh channel name and key for one attach. */
export function newScreen(): { channel: string; key: Buffer } {
  return { channel: randomBytes(12).toString('hex'), key: randomBytes(32) };
}

/** How long the machine has to answer: a second or two with its listener, a minute without. */
const ANSWER_MS = 75_000;

/** A screen that is ready; or why there is none (unasked: its machine never said, so asking again may help); or what to ask the person. */
type Opened = { pipe: Pipe } | { none: string; unasked?: boolean } | { ask: string };

interface AttachOptions { input: NodeJS.ReadStream; output: NodeJS.WriteStream; say: (s: string) => void; codex?: string; move?: boolean; WebSocket?: WebSocketCtor | null }

/** Joins a fresh channel, asks the session's machine for its screen, and waits until it is ready. */
async function openScreen(client: RemoteClient, conn: Pick<Connection, 'sb' | 'cfg'>, e: Entry, mode: 'pty' | 'codex', o: AttachOptions): Promise<Opened> {
  const t = client.target(e);
  const { channel, key } = newScreen();
  const ch = await conn.sb.userId().then((user) => Nudges.insist(conn.sb, conn.cfg, `sf-screen:${user}:${channel}`, o.WebSocket)).catch((err: Error) => err);
  if (ch instanceof Error) return { none: ch.message, unasked: true };
  const pipe = new Pipe(ch, key, 'v');
  let gone: string | undefined;
  pipe.onEnd = (why) => (gone = why);
  let id: string;
  try {
    const sent = await client.send(e, (ref) => ({ kind: 'screen', channel, key: key.toString('base64'), mode, cols: o.output.columns ?? 80, rows: o.output.rows ?? 24, ...(o.move ? { move: true } : {}), ...ref }));
    id = sent.row.id;
  } catch (err) {
    pipe.close('not sent');
    return { none: (err as Error).message, unasked: true };
  }
  o.say(`Opening the real screen of ${e.id} on ${t.machineName}…`);
  const until = Date.now() + ANSWER_MS;
  let ready = false;
  void pipe.ready.then(() => (ready = true));
  while (!ready && !gone) {
    if (Date.now() > until) {
      pipe.close('no answer');
      await client.takeBack(id).catch(() => undefined);
      return { none: `${t.machineName} didn't answer` };
    }
    await Promise.race([pipe.ready, new Promise((r) => setTimeout(r, 1000))]);
    if (ready) break;
    const r = await client.result(id).catch(() => undefined);
    if (r && r.status !== 'done') {
      pipe.close('refused');
      return { none: r.message };
    }
    if (r?.message.startsWith(ASK_MOVE)) {
      pipe.close('asking first');
      return { ask: r.message.slice(ASK_MOVE.length) };
    }
  }
  if (gone) {
    if (!ready) await client.takeBack(id).catch(() => undefined);
    return { none: gone, unasked: pipe.broke };
  }
  return { pipe };
}

/**
 * sf attach's first try: the real screen. Once its machine is ready, hands
 * this terminal over until either side leaves. Resolves with why it ended,
 * with why there is no real screen (then sf attach shows its own view
 * instead), or with `ask`: the session must first close where it is open, so
 * the person decides, and a second try with `move` does it.
 *
 * A screen that broke is opened again, within what that may cost: for
 * AGAIN_MS, not twice in that time, and not for a pty nobody used lately
 * (IDLE_MS), which its machine would have closed.
 */
export async function attachScreen(client: RemoteClient, conn: Pick<Connection, 'sb' | 'cfg'>, e: Entry, o: AttachOptions): Promise<{ ended: string } | { none: string } | { ask: string }> {
  // The machine's Codex server, drawn by Codex here: instant typing. Without codex here, its screen like Claude's.
  const mode = e.agent === 'codex' && o.codex ? 'codex' : 'pty';
  let r = await openScreen(client, conn, e, mode, o);
  if (!('pipe' in r)) return 'none' in r ? { none: r.none } : r;
  o.say(mode === 'codex' ? 'Codex here is connected to it. Quit Codex to leave; the session keeps running.' : 'Ctrl-] leaves; the session keeps running.');
  const here = viewer({ mode, input: o.input, output: o.output, codex: o.codex ? { program: o.codex, nativeId: e.nativeId } : undefined });
  try {
    for (let until = 0; ; ) {
      const { pipe } = r;
      const why = await here.show(pipe);
      const now = Date.now();
      if (!pipe.broke || here.gone() || now < until || (mode === 'pty' && now - pipe.used > IDLE_MS)) return { ended: why };
      until = now + AGAIN_MS;
      // Codex is still on this terminal, and nothing may be written over it.
      if (mode === 'pty') o.say(`The screen broke off (${why}). Opening it again; Ctrl-C leaves.`);
      let next: Opened;
      for (;;) {
        next = await openScreen(client, conn, e, mode, { ...o, move: false, say: () => undefined });
        if (!('unasked' in next && next.unasked) || Date.now() + RETRY_MS > until || here.gone()) break;
        await new Promise((ok) => setTimeout(ok, RETRY_MS));
      }
      if (here.gone()) {
        if ('pipe' in next) next.pipe.close();
        return { ended: 'detached' };
      }
      if (!('pipe' in next)) return { ended: `${why}, and it didn't open again: ${'none' in next ? next.none : next.ask}` };
      next.pipe.used = pipe.used;
      r = next;
    }
  } finally {
    await here.done();
  }
}
