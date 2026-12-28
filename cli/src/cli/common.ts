/**
 * What every command shares: errors that name the fix (die), yes/no
 * questions, stdin, a signed-in connection and JSON output.
 */
import { adapter } from '../agents/index.js';
import type { AgentName } from '../model.js';
import { parseArgs } from 'node:util';
import { flagsFor, OPTIONS } from '../help.js';
import { chatId } from '../remote/replies.js';
import { connect } from '../sync/connect.js';
import { stripControl } from '../util.js';

export { confirm } from '../prompt.js';

/** A person at a terminal, who sees what they allow or let in: not a program, a pipe, or a command in an agent's chat. */
export const byPerson = () => Boolean(process.stdin.isTTY && process.stdout.isTTY && !chatId());

export type Flags = ReturnType<typeof parseCli>['flags'];

export function parseCli(argv: string[]) {
  const { values, positionals: pos } = parsed(argv);
  // Every command takes only its own flags: one that is silently ignored (say,
  // --dry-run on a command that has none) would let an agent believe it is safe.
  if (!values.help && !values.version) {
    const takes = flagsFor(pos);
    const extra = takes && Object.keys(values).find((k) => !takes.flags.includes(k));
    if (extra) die(`--${extra} doesn't go with ${takes.name}. Run sf ${pos[0] ? `${pos[0]} ` : ''}--help.`);
    // An empty shell variable must never widen a token's scope or choose a default target.
    for (const key of ['on', 'account', 'team', 'request', 'project', 'action', 'dir'] as const) {
      if (values[key] !== undefined && !values[key].trim()) die(`--${key} needs a value.`);
    }
  }
  const { wait, ...flags } = values;
  const waitMs = wait === undefined || values.help || values.version ? undefined : Number(wait) * 60_000;
  if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs <= 0)) die('--wait takes minutes, for example --wait 10');
  return { pos, flags: { ...flags, ...(waitMs && { waitMs }) } };
}

/** The flags and the words, or Node's own reason with where this command's flags are explained. */
function parsed(argv: string[]) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (!code?.startsWith('ERR_PARSE_ARGS_')) throw err;
    const word = argv.find((a) => !a.startsWith('-'));
    const help = `Run sf ${word && flagsFor([word]) ? `${word} ` : ''}--help`;
    // What is no flag may be text meant for the session, which Node explains at length.
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') die(`${message.replace(/\. To specify[\s\S]*$/, '')}. ${help} for the flags it takes. Text that starts with a dash goes after --.`);
    die(`${message.replace(/\.$/, '')}. ${help}.`);
  }
}

/**
 * --json and --wait are about what another machine was asked to do. A command
 * that does its work in this terminal has no use for them, and says so.
 */
export function onlyThere(v: Flags, here: string, there = '--on <machine>') {
  const flag = v.json ? '--json' : v.waitMs ? '--wait' : undefined;
  if (flag) die(`${flag} goes with ${there}; ${here}`);
}

/**
 * A document or a skill for stdout. Piped, it is what was saved, to the byte.
 * In a terminal it loses its control sequences: someone else may have written
 * it, and they could clear the screen or rename the window.
 */
export const onScreen = (text: string, tty = process.stdout.isTTY) => (tty ? stripControl(text) : text);

export function printJson(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function requireConnection() {
  return connect() ?? die(NOT_SIGNED_IN);
}

export const NOT_SIGNED_IN = 'This machine is not signed in. Run sf login, or sf-setup first if you have no Supabase project for sf yet.';

export function die(msg: string): never {
  process.stderr.write(`sf: ${msg}\n`);
  process.exit(1);
}

/** -n: how many to show, a positive whole number, or `def` without it. */
export function countOf(n: string | undefined, def: number): number {
  if (n !== undefined && (!/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(Number(n)))) die('-n takes a positive number, for example -n 50');
  return n ? Number(n) : def;
}

export function asAgent(v: unknown): AgentName | undefined {
  if (v === undefined) return undefined;
  return adapter(String(v)).name;
}

export function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
  });
}
