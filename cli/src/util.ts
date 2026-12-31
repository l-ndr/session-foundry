import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where this sf is installed: dist/cli/src/util.js is three folders down. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The sf of an install, for running it as a process of its own. */
export const cliFile = (root = PACKAGE_ROOT) => path.join(root, 'dist', 'cli', 'src', 'cli.js');

export function uuidv4(): string {
  return randomUUID();
}

/** Time-ordered UUID (RFC 9562 v7), the form Codex uses for its session ids. */
export function uuidv7(now: number = Date.now()): string {
  const b = randomBytes(16);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return formatUuid(b);
}

/** Deterministic v4-shaped UUID derived from a string, for stable ids in generated transcripts. */
export function uuidFrom(seed: string): string {
  const b = createHash('sha256').update(seed).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return formatUuid(b);
}

function formatUuid(b: Uint8Array): string {
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const SHORT_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** Short, typeable id for a session, e.g. "k3f9". Extended by callers on collision. */
export function shortHash(input: string, length = 6): string {
  const digest = createHash('sha256').update(input).digest();
  let out = '';
  for (let i = 0; i < length; i++) out += SHORT_ALPHABET[digest[i] % 32];
  return out;
}

/**
 * Every JSON line of a file; partly written or corrupt lines are skipped. Reads
 * in chunks rather than the whole file as one string, which for a large
 * transcript took three times its size in memory. keep can drop a line (null)
 * or a part of it no caller needs, before the next is read.
 */
export function readJsonl(file: string, keep: (line: any) => any = (l) => l): unknown[] {
  const out: unknown[] = [];
  scanJsonl(file, (line) => {
    const kept = keep(line);
    if (kept != null) out.push(kept);
  });
  return out;
}

/** Reads up to `bytes` from the start and end of a file, for cheap metadata scans. */
export function readHeadTail(file: string, bytes = 64 * 1024): { head: string; tail: string; size: number } {
  const size = statSync(file).size;
  const fd = openSync(file, 'r');
  try {
    const headLen = Math.min(size, bytes);
    const head = Buffer.alloc(headLen);
    readSync(fd, head, 0, headLen, 0);
    if (size <= bytes) return { head: head.toString('utf8'), tail: head.toString('utf8'), size };
    const tail = Buffer.alloc(bytes);
    readSync(fd, tail, 0, bytes, size - bytes);
    return { head: head.toString('utf8'), tail: tail.toString('utf8'), size };
  } finally {
    closeSync(fd);
  }
}

const SCAN_CHUNK = 1024 * 1024;

/**
 * Calls `onLine` with each JSON line that parses from the start of a file until it
 * returns true or `maxBytes` have been read. Lines are split as bytes, so a
 * huge transcript is never turned into one string (V8 caps strings at ~512 MB).
 */
export function scanJsonl(file: string, onLine: (line: any) => boolean | void, maxBytes = Infinity, onInvalid?: () => void): void {
  const fd = openSync(file, 'r');
  const take = (line: string, complete = true): boolean => {
    if (!line.trim()) return false;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      if (complete) onInvalid?.();
      return false;
    }
    return onLine(j) === true;
  };
  try {
    const buf = Buffer.alloc(SCAN_CHUNK);
    let pending: Buffer[] = [];
    let pos = 0;
    while (pos < maxBytes) {
      const n = readSync(fd, buf, 0, Math.min(SCAN_CHUNK, maxBytes - pos), pos);
      if (n <= 0) break;
      pos += n;
      let chunk = buf.subarray(0, n);
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10)) {
        const line = Buffer.concat([...pending, chunk.subarray(0, nl)]).toString('utf8');
        pending = [];
        chunk = chunk.subarray(nl + 1);
        if (take(line)) return;
      }
      if (chunk.length) pending.push(Buffer.from(chunk));
    }
    // The last line may have no newline; cut short (still being written), it doesn't parse.
    if (pending.length) take(Buffer.concat(pending).toString('utf8'), false);
  } finally {
    closeSync(fd);
  }
}

/**
 * True when every word (already lowercased) occurs somewhere in the file,
 * case-insensitively. Reads the file in chunks and keeps a short overlap
 * between them, so words split across chunks (or spread over different
 * lines) still match and files of any size can be searched.
 */
export function fileContainsAll(file: string, words: string[]): boolean {
  const left = new Set(words.filter(Boolean));
  if (!left.size) return true;
  if ([...left].every((w) => /^[\x00-\x7f]*$/.test(w))) return asciiFileContainsAll(file, left);
  const overlap = Math.max(...[...left].map((w) => w.length)) - 1;
  const decoder = new StringDecoder('utf8');
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(SCAN_CHUNK);
    let carry = '';
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, SCAN_CHUNK, pos);
      const text = carry + (n > 0 ? decoder.write(buf.subarray(0, n)) : decoder.end()).toLowerCase();
      for (const w of left) if (text.includes(w)) left.delete(w);
      if (!left.size) return true;
      if (n <= 0) return false;
      pos += n;
      carry = overlap > 0 ? text.slice(-overlap) : '';
    }
  } finally {
    closeSync(fd);
  }
}

const ASCII_LOWER = new Uint8Array(256).map((_, i) => (i >= 65 && i <= 90 ? i + 32 : i));

/**
 * Lower-cases ASCII letters in place. A table and a plain Uint8Array: a branch
 * on each byte of mixed-case text mispredicts, and V8 indexes Buffers slower.
 */
function lowerAscii(b: Uint8Array, from: number, to: number) {
  for (let i = from; i < to; i++) b[i] = ASCII_LOWER[b[i]];
}

/**
 * fileContainsAll for ASCII words, on bytes: lower-cases ASCII letters in
 * place and searches with Buffer.indexOf, without decoding the file into
 * strings. About twice as fast; bytes of other characters are left as they
 * are, and can't match an ASCII word.
 */
function asciiFileContainsAll(file: string, left: Set<string>): boolean {
  const needles = [...left].map((w) => Buffer.from(w, 'latin1'));
  const overlap = Math.max(...needles.map((n) => n.length)) - 1;
  const buf = Buffer.alloc(overlap + SCAN_CHUNK);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  const fd = openSync(file, 'r');
  try {
    let carry = 0;
    for (let pos = 0; ; ) {
      const n = readSync(fd, buf, carry, SCAN_CHUNK, pos);
      if (n <= 0) return false;
      const end = carry + n;
      lowerAscii(bytes, carry, end);
      const view = buf.subarray(0, end);
      for (let i = needles.length - 1; i >= 0; i--) if (view.indexOf(needles[i]) !== -1) needles.splice(i, 1);
      if (!needles.length) return true;
      carry = Math.min(overlap, end);
      buf.copy(buf, 0, end - carry, end);
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
}

/** Parses the complete JSON lines in a chunk, dropping a cut-off first or last line. */
export function parseLines(chunk: string): any[] {
  const out: any[] = [];
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* cut-off line */
    }
  }
  return out;
}

/**
 * Times for lines sf writes: each one's own time where it has one, never
 * earlier than the line before, so the agents read the lines in order.
 */
export function risingClock(start: number): (ts?: string) => string {
  let clock = start;
  return (ts) => {
    const t = Date.parse(ts ?? '');
    clock = Number.isNaN(t) || t < clock ? clock + 1 : t;
    return new Date(clock).toISOString();
  };
}

/** A prompt as an agent's last argument: after --, so one that begins with a dash isn't read as an option. */
export const asPrompt = (prompt?: string): string[] => (prompt ? ['--', prompt] : []);

/**
 * This process's variables with an agent's own changes made; undefined removes one. For a provider on this computer (local.ts), without
 * what points sf at its folder: an agent that runs sf means this machine's own.
 */
export function envWith(changes: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.SF_LOCAL) changes = { SF_STATE_DIR: env.SF_LOCAL, SF_LOCAL: undefined, SF_CREDSTORE: undefined, ...changes };
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** A session's id in the cloud, the same from every machine. */
export function cloudId(machineId: string, agent: string, account: string, nativeId: string): string {
  return createHash('sha256').update(`${machineId}:${agent}:${account}:${nativeId}`).digest('hex').slice(0, 32);
}

export const isCloudId = (id: string) => /^[0-9a-f]{32}$/.test(id);

/** The field of a tool's input that says most about the call, if it has one. */
function mainField(input: any): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const key = ['command', 'cmd', 'file_path', 'path', 'url', 'pattern', 'query', 'description'].find((k) => input[k] !== undefined && input[k] !== null);
  return key && input[key] && (typeof input[key] !== 'object' || Array.isArray(input[key])) ? key : undefined;
}

/** A short description of a tool call, for the live view: the tool and its main field. Redact it before shortening it. */
export function describeTool(name: string, input: any): string {
  const key = mainField(input);
  return key ? `${name}: ${Array.isArray(input[key]) ? input[key].join(' ') : String(input[key])}` : name;
}

/** Between the parts of a request until shortRequest puts them on lines: after a line end, so no rule reads across it. */
const PART = '\n\x1e';

/**
 * What an approval request shows: `head`, then each field as `name: value`, a value inside another by its
 * path (`edits[0].old_string`). Everything is as it was written and whole, because this is what the redactor
 * reads, and half a secret, or one with its quotes escaped, matches no rule. shortRequest makes it readable after.
 */
export function requestText(head: string, fields: (readonly [string, unknown])[]): string {
  const lines = (key: string, v: unknown): string[] =>
    Array.isArray(v) ? v.flatMap((x, i) => lines(`${key}[${i}]`, x))
      : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => lines(`${key}.${k}`, x))
        : [`${key}: ${String(v)}`];
  return [head, ...fields.flatMap(([k, v]) => lines(k, v))].map((s) => s.replaceAll('\x1e', ' ')).join(PART);
}

/**
 * What "always" adds for the rest of a Claude session, of what Claude Code suggests with a request: rules and
 * folders that allow. Never a mode, which it suggests too (accept every edit): no message from another machine picks one.
 */
export function alwaysAllows(suggestions: any): any[] {
  const list: any[] = Array.isArray(suggestions) ? suggestions : [];
  return list
    .filter((s) => (s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules)) || (s?.type === 'addDirectories' && Array.isArray(s.directories)))
    .map((s) => ({ ...s, destination: 'session' }));
}

/** A tool call as an approval request shows it: what describeTool says, the rest of its input, all of it, and what "always" would allow. */
export function describeRequest(name: string, input: any, suggestions?: any): string {
  const main = mainField(input);
  const always = alwaysAllows(suggestions).flatMap((s) => (s.type === 'addRules' ? s.rules.map((r: any) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r.toolName))) : s.directories.map((d: any) => `folder ${d}`)));
  const fields: [string, unknown][] = input && typeof input === 'object' ? Object.entries(input).filter(([k]) => k !== main) : [];
  // Each on its own: a long field is shown shortened, and one rule must not hide the next.
  return requestText(describeTool(name, input), [...always.map((a): [string, unknown] => ['--always allows', a]), ...fields]);
}

/** How much of a request is shown: of its first part (a command keeps both ends), of each field, and in all. */
const REQUEST_MAX = { head: 1500, field: 200, all: 3000 };

/**
 * A request (requestText) as people read it, once it is redacted: its first part as it is, then a line for
 * each field, a long one cut with what is left out, and fields past the limit counted, not shown.
 */
export function shortRequest(text: string): string {
  const [head, ...fields] = text.split(PART);
  const out = [truncateMiddle(head, REQUEST_MAX.head)];
  let size = out[0].length;
  for (const [i, f] of fields.entries()) {
    const line = f.trim().replace(/\s*\n\s*/g, ' ⏎ ').replace(/\s+/g, ' ');
    const cut = line.length > REQUEST_MAX.field ? `${line.slice(0, REQUEST_MAX.field).replace(/[\uD800-\uDBFF]$/, '')}… (${line.length - REQUEST_MAX.field} more characters)` : line;
    if (size + cut.length > REQUEST_MAX.all) {
      out.push(`  … and ${fields.length - i} more`);
      break;
    }
    size += cut.length;
    out.push(`  ${cut}`);
  }
  return out.join('\n');
}

export function oneLine(text: string, max = 80): string {
  const s = text.replace(/\s+/g, ' ').trim();
  // Without half of an emoji the cut goes through, as truncateMiddle.
  return s.length > max ? s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : s;
}

/**
 * How much of a title or last message the session list keeps (RAW_TEXT in
 * cli/native/src/agents.rs, which shares index-cache.json). What is shown is cut
 * shorter: in the upload only after redaction, since half a secret matches no rule.
 */
export const RAW_TEXT = 1000;

/** A name for a new session as lists show it: one line, cut at a word when it is longer than `max`. */
export function topicName(text: string, max = 60): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.floor((max - 40) / 2);
  // A cut through an emoji would leave half of it (an unpaired surrogate),
  // which the database refuses: drop that half, as the native upload does (js.rs).
  const head = text.slice(0, keep).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(-keep).replace(/^[\uDC00-\uDFFF]/, '');
  return `${head}\n…[${text.length - 2 * keep} characters omitted]…\n${tail}`;
}

export function homeDir(): string {
  return process.env.SF_HOME_OVERRIDE || os.homedir();
}

export function expandHome(p: string): string {
  if (p === '~') return homeDir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2));
  return p;
}

/** What to do about a Node older than sf needs. The service keeps the Node it was installed with, so it needs installing again. */
export const oldNode = (version = process.versions.node) =>
  Number(version.split('.')[0]) >= 22 ? undefined : `sf runs on Node ${version} and needs 22 or newer: install it on that machine, then run sf sync on in a new terminal`;

/**
 * This Node, by a path that lasts, for what starts it later (the service, the
 * hooks). Homebrew keeps each version in a folder of its own and deletes the
 * old one after an update; its opt/ link always leads to the current one.
 */
export function nodePath(node = process.execPath): string {
  const link = node.replace(/\/Cellar\/([^/]+)\/[^/]+\//, '/opt/$1/');
  return existsSync(link) ? link : node;
}

/** Where sf keeps its own state on this machine. */
export function sfStateDir(): string {
  if (process.env.SF_STATE_DIR) return process.env.SF_STATE_DIR;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local'), 'session-foundry');
  }
  if (process.platform === 'darwin') return path.join(homeDir(), 'Library', 'Application Support', 'session-foundry');
  return path.join(process.env.XDG_STATE_HOME || path.join(homeDir(), '.local', 'state'), 'session-foundry');
}

/**
 * Creates the state folder readable by this user only. It holds session
 * titles, logs, sync state and, without an OS credential store, the keys, so
 * other people on a shared machine must not be able to list or read it.
 */
export function makeStateDir(): string {
  const dir = sfStateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!stateDirFixed.has(dir)) {
    stateDirFixed.add(dir);
    try {
      // mkdir's mode does nothing to a folder that is already there.
      if (process.platform !== 'win32' && (statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
    } catch {
      /* not ours to change */
    }
  }
  return dir;
}
const stateDirFixed = new Set<string>();

/**
 * Writes a JSON file in one step: a reader (the daemon and a command often run
 * at once) never sees it half written, and a crash never leaves it empty.
 * Only this user can read it.
 */
export function writeJson(file: string, value: unknown, pretty = false): void {
  writePrivate(file, JSON.stringify(value, null, pretty ? 2 : undefined) + (pretty ? '\n' : ''));
}

/** Writes a file only this user can read, whole or not at all: a reader, or a crash midway, never meets half of it. */
export function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    replaceFile(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Windows refuses to replace a file in the instant another process replaces it too (two sf commands at once), so try again for a while. */
function replaceFile(from: string, to: string): void {
  const until = Date.now() + 2000;
  for (;;) {
    try {
      return renameSync(from, to);
    } catch (err) {
      const busy = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '');
      if (!busy || Date.now() > until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 10);
    }
  }
}

export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  // Whole units that have passed: rounding up would say 60m for what is not yet an hour.
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (typeof c === 'string') return c;
        if (c?.type === 'text' || c?.type === 'input_text' || c?.type === 'output_text') return c.text ?? '';
        if (c?.type === 'image' || c?.type === 'input_image') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && 'text' in (content as any)) return String((content as any).text);
  return content == null ? '' : JSON.stringify(content);
}

/** A word of a POSIX shell command: quoted so that the shell takes it as it is, whatever is in it. */
export const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Removes terminal control sequences, so text from another machine can't rewrite this terminal. Keeps newlines and tabs. */
export function stripControl(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b[\]P^_][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** For another machine to read, when what went wrong can hold private text or name folders here. */
export const LOG_SAYS_WHY = "daemon.log in sf's state folder there says why";

/** The reason itself: in this terminal, or in daemon.log when the service runs. The end of long output says most. */
export function sayHere(what: string, why: string) {
  process.stderr.write(`${what}: ${stripControl(why).trim().slice(-2000)}\n`);
}

/** Whether a process with this id runs (one of another user's counts too). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function questionText(input: any): string {
  const qs: any[] = input?.questions ?? [];
  return qs.map((q) => `${q.question}${q.options?.length ? ` (${q.options.map((o: any) => o.label).join(' / ')})` : ''}`).join('\n') || 'Claude has a question';
}
