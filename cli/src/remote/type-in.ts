import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { stripControl } from '../util.js';
import { ptyFrame } from './screen.js';

/**
 * Types what a person wrote (in the web app's chat, or with sf send) into their Claude session, on the session's own screen,
 * as they would after pressing Attach. A hook can bring words into a session too (terminal.ts), but Claude Code tells the
 * agent that those are no user input and approve nothing. Typed on the screen, they are the person's own
 * turn, so a "yes" is a yes. An agent's message comes this way only with sf send --as-user, a teammate's never (`own` in service.ts).
 *
 * It runs `claude attach` in a terminal of its own (sf-check --pty), and presses Enter only when the screen says
 * where the words went: into an empty input box. Enter in a dialog would accept what it asks, and a line someone left
 * half typed would go along with the words. (Seen in Claude Code 2.1.358: the box starts with ❯ and a no-break
 * space, the choices of a dialog with ❯ alone, and a line left in the box is there in every terminal that attaches.)
 */

/** How long the screen may take to show its box (a stopped session starts first), and the words in it. */
const BOX_MS = 20_000;
const ECHO_MS = 5000;
/** Claude Code writes a turn to the transcript as soon as it begins. */
const TAKEN_MS = 10_000;
/** The screen counts as drawn once nothing came for this long. */
const STILL_MS = 300;
const PROMPT = '❯';
const BOX = `${PROMPT}\u00a0`;

/** Words the box would take as something else: a command of Claude Code's, or of the shell. */
export const isCommand = (words: string) => /^\s*[/!]/.test(words);

/** What stands in the input box of a drawn screen, or undefined when something else has the keys. */
export function inBox(screen: string): string | undefined {
  const at = screen.lastIndexOf(PROMPT);
  if (at < 0 || !screen.startsWith(BOX, at)) return undefined;
  return stripControl(screen.slice(at + BOX.length).split(/[\r\n]/, 1)[0]).trim();
}

/** Whether what was drawn after the paste shows the words in the box. Only their start: the screen wraps them, and shortens a long paste. */
export function showsWords(drawn: string, words: string): boolean {
  const flat = (s: string) => stripControl(s).replace(/\s+/g, '');
  const other = drawn.replaceAll(BOX, '').includes(PROMPT);
  return !other && (flat(drawn).includes(flat(words).slice(0, 12)) || flat(drawn).includes('[Pastedtext'));
}

/** Whether the transcript has the words as a turn, after `from`. */
function hasTurn(file: string, from: number, words: string): boolean {
  try {
    const fd = openSync(file, 'r');
    try {
      const more = Buffer.alloc(Math.max(0, fstatSync(fd).size - from));
      readSync(fd, more, 0, more.length, from);
      return more.toString('utf8').includes(JSON.stringify(words.slice(0, 200)).slice(1, -1));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Where the transcript ends now. */
function endOf(file: string): number {
  try {
    const fd = openSync(file, 'r');
    try {
      return fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    return 0;
  }
}

/**
 * `before` runs just before Enter. `not`: why nothing was typed. `sent`: Enter was pressed; `taken` is whether the transcript has the turn.
 */
export async function typeIn(o: { native: string; program: string; id: string; env: NodeJS.ProcessEnv; cwd: string; words: string; transcript: string; before?: () => void }): Promise<{ not: string } | { sent: true; taken: boolean }> {
  // Nothing in it may end the paste, or be taken as a key.
  const words = stripControl(o.words.replace(/\r\n?/g, '\n')).trim();
  const child = spawn(o.native, ['--pty', '200', '50', o.program, 'attach', o.id], { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let drawn = Buffer.alloc(0);
  let last = Date.now();
  let gone = false;
  child.stdout.on('data', (d: Buffer) => {
    drawn = Buffer.concat([drawn, d]);
    last = Date.now();
  });
  child.stdin.on('error', () => undefined);
  child.on('error', () => (gone = true));
  child.on('exit', () => (gone = true));
  const until = async (ms: number, ok: () => boolean) => {
    for (const end = Date.now() + ms; Date.now() < end && !gone; await new Promise((r) => setTimeout(r, 25))) if (ok()) return true;
    return false;
  };
  try {
    const still = () => Date.now() - last > STILL_MS;
    if (!(await until(BOX_MS, () => still() && inBox(drawn.toString('utf8')) !== undefined))) return { not: 'its screen shows no box to type in' };
    if (inBox(drawn.toString('utf8'))) return { not: 'someone left a line half typed in it' };
    drawn = Buffer.alloc(0);
    // The space ends a file's name, or Enter would pick it from the list Claude Code shows.
    child.stdin.write(ptyFrame(0, Buffer.from(`\x1b[200~${words}\x1b[201~ `)));
    if (!(await until(ECHO_MS, () => showsWords(drawn.toString('utf8'), words)))) return { not: 'its screen did not show what was typed' };
    const from = endOf(o.transcript);
    o.before?.();
    child.stdin.write(ptyFrame(0, Buffer.from('\r')));
    return { sent: true, taken: await until(TAKEN_MS, () => hasTurn(o.transcript, from, words)) };
  } finally {
    // sf-check --pty ends the program when its input closes; the session stays.
    child.stdin.end();
    setTimeout(() => child.kill(), 10_000).unref();
  }
}
