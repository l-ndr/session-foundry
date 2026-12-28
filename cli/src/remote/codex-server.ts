import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { LOG_SAYS_WHY, sayHere, sfStateDir } from '../util.js';
import { program } from '../program.js';

/**
 * Codex's own background server, so a session sf runs for another machine
 * doesn't depend on sf: `codex app-server --listen unix://` listens on the
 * account's control socket (<CODEX_HOME>/app-server-control/), which is where
 * `codex resume` and `codex agents` look for it, so a person on that machine
 * opens the same live session in the normal Codex CLI. sf reaches it through
 * `codex app-server proxy`, which carries a WebSocket over stdin and stdout;
 * the JSON-RPC inside is the same as `codex app-server` speaks on stdio.
 *
 * sf starts the server itself, detached, rather than `codex app-server daemon
 * start`, which first copies Codex (about 400 MB) into every account's folder.
 * If sf ends, the server and its turns go on; a later sf connects again, and
 * Codex sends it any approval still waiting. On Windows, which has no unix
 * sockets for it, callers run `codex app-server` themselves.
 */

/** A line-based connection to an agent: a child process's stdio, or the WebSocket through the proxy. */
export interface Link {
  write(line: string): void;
  /** Ends the connection; for a child process, the agent with it (gently, then after 5 s for good). */
  close(): void;
  onLine(cb: (line: string) => void): void;
  /** When the connection ends (each callback once): the exit code, and the last of stderr. */
  onEnd(cb: (code: number | null, stderr: string) => void): void;
  /** True when the agent's work outlives this connection (Codex's server). */
  readonly detached: boolean;
}

/** Ends of WebSocket frames: text, close, ping, pong. */
const OP_TEXT = 1;
const OP_CLOSE = 8;
const OP_PING = 9;
const OP_PONG = 10;

/** One client-to-server WebSocket frame (always masked, RFC 6455 5.3). */
export function frame(op: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127]), u64(n)]);
  const body = Buffer.alloc(n);
  for (let i = 0; i < n; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

/**
 * Reads server-to-client frames (unmasked) from a byte stream. Fragmented
 * messages are joined; returns whole messages and whatever is left over.
 */
export class FrameReader {
  private buf = Buffer.alloc(0);
  private parts: Buffer[] = [];

  push(chunk: Buffer): { op: number; data: Buffer }[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: { op: number; data: Buffer }[] = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const fin = (this.buf[0] & 0x80) !== 0;
      const op = this.buf[0] & 0x0f;
      const masked = (this.buf[1] & 0x80) !== 0;
      let len = this.buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskAt = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) break;
      let data = this.buf.subarray(off, off + len);
      if (masked) {
        const m = this.buf.subarray(maskAt, maskAt + 4);
        data = Buffer.from(data.map((b, i) => b ^ m[i & 3]));
      }
      this.buf = this.buf.subarray(off + len);
      if (op === 0) {
        this.parts.push(Buffer.from(data));
        if (fin) out.push({ op: OP_TEXT, data: Buffer.concat(this.parts.splice(0)) });
      } else if (op === OP_TEXT && !fin) this.parts = [Buffer.from(data)];
      else out.push({ op, data: Buffer.from(data) });
    }
    return out;
  }
}

/** The agent as sf's own child process, talking JSON lines on stdio. */
export function spawnLink(command: string, args: string[], o: { env: NodeJS.ProcessEnv; cwd: string; onError: (err: NodeJS.ErrnoException) => void }): Link {
  const proc = spawn(...program(command, args, o.env), { env: o.env, cwd: o.cwd }) as ChildProcessWithoutNullStreams;
  return processLink(proc, o.onError, false);
}

function processLink(proc: ChildProcessWithoutNullStreams, onError: (err: NodeJS.ErrnoException) => void, detached: boolean, ws?: { reader: FrameReader }): Link {
  let stderr = '';
  let cut = false;
  let lineCb: (line: string) => void = () => undefined;
  const endCbs: ((code: number | null, stderr: string) => void)[] = [];
  let ended = false;
  proc.stderr.setEncoding('utf8').on('data', (d: string) => {
    stderr += d;
    cut ||= stderr.length > 2000;
    stderr = stderr.slice(-2000);
  });
  // Writing to a process that just exited fails with EPIPE; unhandled, that would end the
  // daemon and every session it hosts. The exit handler reports the end instead.
  proc.stdin.on('error', () => undefined);
  proc.on('error', onError);
  proc.on('exit', (code) => {
    if (ended) return;
    ended = true;
    let told = false;
    const tell = () => {
      if (told) return;
      told = true;
      // Text cut short can't be redacted reliably, so it stays here.
      const whole = !cut && proc.stderr.readableEnded;
      if (code && stderr && !whole) sayHere(`${path.basename(proc.spawnfile)} exited with code ${code}`, stderr);
      for (const cb of endCbs) cb(code, whole || !stderr ? stderr : LOG_SAYS_WHY);
    };
    if (!code || proc.stderr.readableEnded) return tell();
    // Its last words can come after the exit; a pipe something else inherited stays open.
    proc.stderr.once('end', tell);
    setTimeout(tell, 500);
  });
  if (ws) {
    proc.stdout.on('data', (chunk: Buffer) => {
      for (const f of ws.reader.push(chunk)) {
        if (f.op === OP_TEXT) lineCb(f.data.toString('utf8'));
        else if (f.op === OP_PING && proc.stdin.writable) proc.stdin.write(frame(OP_PONG, f.data));
        else if (f.op === OP_CLOSE) proc.kill();
      }
    });
  } else {
    let rest = '';
    // Decoded by the stream, which keeps a character split between two chunks whole.
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) lineCb(l);
    });
  }
  return {
    detached,
    write(line) {
      if (!proc.stdin.writable) throw new Error('the agent is not running');
      proc.stdin.write(ws ? frame(OP_TEXT, Buffer.from(line, 'utf8')) : line + '\n');
    },
    close() {
      if (ws) {
        // Only the connection: the server and its turns stay.
        if (proc.stdin.writable) proc.stdin.end(frame(OP_CLOSE, Buffer.alloc(0)));
        setTimeout(() => proc.kill(), 1000).unref();
        return;
      }
      proc.stdin.end();
      setTimeout(() => proc.kill(), 5000).unref();
    },
    onLine(cb) {
      lineCb = cb;
    },
    onEnd(cb) {
      endCbs.push(cb);
    },
  };
}

/** How long a new server may take to listen. */
const SERVER_START_MS = 15_000;
const HANDSHAKE_MS = 5_000;

/**
 * A connection to the account's Codex server, starting the server first if
 * none listens. Undefined on Windows, or when the server doesn't come up: the
 * caller then runs `codex app-server` as its own child.
 */
export async function connectServer(binary: string, env: NodeJS.ProcessEnv, cwd: string, onError: (err: NodeJS.ErrnoException) => void): Promise<Link | undefined> {
  if (process.platform === 'win32') return undefined;
  const first = await handshake(binary, env, cwd, onError);
  if (first) return first;
  const server = startServer(binary, env, cwd);
  if (!server) return undefined;
  const until = Date.now() + SERVER_START_MS;
  while (Date.now() < until && !server.ended) {
    await new Promise((r) => setTimeout(r, 300));
    const link = await handshake(binary, env, cwd, onError);
    if (link) return link;
  }
  return undefined;
}

/** Opens `codex app-server proxy` and upgrades it to a WebSocket; undefined if nothing answers. */
function handshake(binary: string, env: NodeJS.ProcessEnv, cwd: string, onError: (err: NodeJS.ErrnoException) => void): Promise<Link | undefined> {
  return new Promise((resolve) => {
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(binary, ['app-server', 'proxy'], { env, cwd }) as ChildProcessWithoutNullStreams;
    } catch {
      return resolve(undefined);
    }
    let head = Buffer.alloc(0);
    let done = false;
    const fail = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.kill();
      resolve(undefined);
    };
    const timer = setTimeout(fail, HANDSHAKE_MS);
    proc.on('error', fail);
    proc.on('exit', fail);
    proc.stdin.on('error', () => undefined);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      proc.stdout.off('data', onData);
      if (!/^HTTP\/1\.1 101/.test(head.subarray(0, end).toString('latin1'))) return fail();
      done = true;
      clearTimeout(timer);
      proc.off('error', fail);
      proc.off('exit', fail);
      const reader = new FrameReader();
      const link = processLink(proc, onError, true, { reader });
      // Anything that came with the upgrade answer is the first frames.
      const rest = head.subarray(end + 4);
      if (rest.length) setImmediate(() => proc.stdout.emit('data', rest));
      resolve(link);
    };
    proc.stdout.on('data', onData);
    const key = randomBytes(16).toString('base64');
    proc.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

/** Codex's own plan, which it has only when asked to: sf inbox shows how far a session is from it. */
export const PLAN_TOOL = ['-c', 'tools.update_plan.enabled=true'];

/**
 * Starts `codex app-server --listen unix://` on its own (a new process group,
 * no terminal, output to a log in sf's state folder), so it outlives sf.
 */
function startServer(binary: string, env: NodeJS.ProcessEnv, cwd: string): { ended: boolean } | undefined {
  try {
    const logs = path.join(sfStateDir(), 'logs');
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    const out = openSync(path.join(logs, 'codex-server.log'), 'a', 0o600);
    const child = spawn(binary, [...PLAN_TOOL, 'app-server', '--listen', 'unix://'], { env, cwd, detached: true, stdio: ['ignore', out, out] });
    closeSync(out);
    const state = { ended: false };
    child.on('error', () => (state.ended = true));
    child.on('exit', () => (state.ended = true));
    child.unref();
    return state;
  } catch {
    return undefined;
  }
}
