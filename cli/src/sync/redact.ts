import { spawnSync } from 'node:child_process';
import { LOG_SAYS_WHY, sayHere } from '../util.js';
import { NEEDS_NATIVE, nativeCheck } from './daemon.js';

export const REDACTION_FAILED = `[not sent: redaction failed; ${LOG_SAYS_WHY}]`;

/** A missing helper or unreadable folder affects the entire batch. Don't repeat a timeout for each event. */
export class RedactionUnavailable extends Error {}

/**
 * The reason can name folders here, and the error's own message can go to
 * another machine. Said once until it works again, as sf keeps trying.
 */
let told: string | undefined;
function failed(why: string, err: Error = new RedactionUnavailable('could not redact, so nothing was sent')) {
  if (why !== told) sayHere('could not redact', why);
  told = why;
  return err;
}

/**
 * Removes secrets from what leaves this machine: messages sent to another
 * machine and what a session sf hosts says, before they are encrypted. The
 * redactor itself is the native program's (cli/native/src/redact.rs), the same one
 * that redacts uploads, so there is one set of rules: known key formats,
 * values of secret-looking environment variables (this process's, so the
 * login shell's once loaded) and of .env files in the working folder, and
 * long random-looking tokens become markers like [REDACTED:github_token].
 *
 * It fails closed: without the native program, or when the working folder
 * can't be read (macOS protected folders), it throws rather than let text go
 * out unredacted.
 */
export function redact<T>(values: T[], o: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): T[] {
  if (!values.length) return [];
  const bin = nativeCheck();
  if (!bin) throw failed(NEEDS_NATIVE);
  // JSON.stringify can emit escaped lone surrogates, which the native parser rejects.
  // Unicode mode matches only unpaired halves, including those inside nested tool input.
  const wellFormed = (_key: string, v: unknown) => typeof v === 'string' ? v.replace(/[\uD800-\uDFFF]/gu, '\ufffd') : v;
  const input = values.map((v) => JSON.stringify(v, wellFormed)).join('\n') + '\n';
  const r = spawnSync(bin, ['--redact', ...(o.cwd ? [o.cwd] : [])], { input, env: o.env ?? process.env, encoding: 'utf8', maxBuffer: 1 << 30, timeout: 60_000 });
  if (r.status !== 0) {
    if (r.stderr?.trim() === 'each line must be JSON') throw failed('a record is not valid JSON', new Error('could not redact an invalid record'));
    throw failed(r.stderr?.trim() || r.error?.message || `sf-check stopped (${r.signal ?? r.status})`);
  }
  const lines = r.stdout.split('\n').filter(Boolean);
  if (lines.length !== values.length) throw failed('the answer was incomplete', new Error('could not redact: the answer was incomplete'));
  told = undefined;
  return lines.map((l) => JSON.parse(l));
}

/** One text, redacted. */
export function redactText(text: string, cwd?: string): string {
  return redact([text], { cwd })[0];
}
