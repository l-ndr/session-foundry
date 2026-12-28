import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Account } from '../accounts.js';
import { ADAPTERS } from '../agents/index.js';
import { envWith, LOG_SAYS_WHY, sayHere } from '../util.js';
import { program } from '../program.js';

/**
 * Sign-ins that a person finishes from another machine. The agent's own login
 * runs here (Claude: `claude auth login`; Codex: `codex login --device-auth`)
 * and prints a link, plus a one-time code for Codex. That goes back to the
 * person; they sign in on any device, and Claude's sign-in page then shows a
 * code that comes back here on the agent's stdin. The tokens are written by
 * the agent into the account's own folder and never pass through sf.
 */

/** What the person needs to finish the sign-in. */
export interface LoginPrompt {
  url: string;
  /** Codex: the code to enter on that page. */
  code?: string;
  /** Claude: the page shows a code to send back with `sf accounts login ... --code`. */
  paste: boolean;
  expiresAt: string;
}

/** Codex's device code lasts 15 minutes; a Claude login waiting for its code is ended after the same. */
const LOGIN_MS = 15 * 60_000;
/** The agent prints its link within seconds; a login that hasn't by then is stuck. */
const PROMPT_MS = 30_000;

const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** The link (and code) in an agent's login output, once it is all there. */
export function parsePrompt(out: string, paste: boolean): { url: string; code?: string } | undefined {
  const text = out.replace(ansi, '').replace(/\r/g, '');
  // Whitespace after the link shows it is complete, not cut off mid-chunk.
  const url = text.match(/https:\/\/[^\s"'<>]+(?=\s)/)?.[0];
  if (!url) return undefined;
  if (paste) return { url };
  const code = text.match(/one-time code[^\n]*\n\s*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)\s/)?.[1];
  return code ? { url, code } : undefined;
}

interface Pending {
  acct: Account;
  proc: ChildProcessWithoutNullStreams;
  until: number;
  cancelPrompt?: (why: string) => void;
}

export interface LoginEnd {
  acct: Account;
  ok: boolean;
  /** A safe failure summary. The agent's output can include the code or link. */
  detail: string;
}

export class Logins {
  private pending = new Map<string, Pending>();

  constructor(
    private opts: {
      binaries?: Partial<Record<string, string>>;
      /** Called once when a sign-in ends, whichever way. */
      onEnd: (end: LoginEnd) => void;
    },
  ) {}

  get busy() {
    return this.pending.size > 0;
  }

  private key(a: Pick<Account, 'agent' | 'name'>) {
    return `${a.agent}/${a.name}`;
  }

  /** Starts the agent's sign-in for an account and resolves with its link once printed. A sign-in already running for it is ended first. */
  start(acct: Account): Promise<LoginPrompt> {
    this.end(acct, 'replaced by a new sign-in');
    const ad = ADAPTERS[acct.agent];
    const l = ad.remoteLogin(acct.dir);
    const env = envWith(l.env);
    const proc = spawn(...program(this.opts.binaries?.[acct.agent] ?? l.command, l.args, env), { env }) as ChildProcessWithoutNullStreams;
    const key = this.key(acct);
    const p: Pending = { acct, proc, until: Date.now() + LOGIN_MS };
    this.pending.set(key, p);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.get(key) === p && p.cancelPrompt) {
          this.end(acct, `${acct.agent} did not print a sign-in link within ${PROMPT_MS / 1000} seconds`);
        }
      }, PROMPT_MS);
      p.cancelPrompt = (why) => {
        clearTimeout(timer);
        reject(new Error(why));
      };
      let out = '';
      let declined = false;
      const data = (d: string) => {
        if (this.pending.get(key) !== p) return;
        out += d;
        if (out.length > 64_000) out = out.slice(-32_000);
        if (!p.cancelPrompt) {
          // Recognise a common failure without forwarding an echoed code.
          declined ||= /code wasn't accepted/i.test(out);
          out = out.slice(-32);
          return;
        }
        const found = parsePrompt(out, ad.remoteLoginPastes);
        if (!found) return;
        clearTimeout(timer);
        p.cancelPrompt = undefined;
        out = '';
        resolve({ ...found, paste: ad.remoteLoginPastes, expiresAt: new Date(p.until).toISOString() });
      };
      proc.stdout.setEncoding('utf8').on('data', data);
      proc.stderr.setEncoding('utf8').on('data', data);
      const fail = (why: string) => {
        // A late error from a cancelled process must not end its replacement.
        if (this.pending.get(key) === p) this.end(acct, why);
      };
      proc.stdin.on('error', () => fail('the agent stopped accepting input. Start the sign-in again.'));
      proc.on('error', (err: NodeJS.ErrnoException) => {
        fail(err.code === 'ENOENT' ? `${l.command} is not installed or not on PATH on this machine` : `could not run ${l.command}. Check it on that machine.`);
      });
      proc.on('close', (code) => {
        if (this.pending.get(key) !== p) return;
        this.pending.delete(key);
        if (p.cancelPrompt) {
          // No link or code yet, so nothing in it signs anyone in.
          sayHere(`${acct.agent} sign-in`, out);
          return p.cancelPrompt(`${acct.agent} ended before it printed a sign-in link; ${LOG_SAYS_WHY}`);
        }
        const detail = declined ? "The code wasn't accepted." : `${acct.agent} ended the sign-in.`;
        this.opts.onEnd({ acct, ok: code === 0, detail: `${detail} Start the sign-in again.` });
      });
    });
  }

  /** Passes the code from Claude's sign-in page to the login waiting for it. */
  feed(agent: string, account: string, code: string): boolean {
    const p = this.pending.get(`${agent}/${account}`);
    if (!p || p.cancelPrompt || !ADAPTERS[p.acct.agent].remoteLoginPastes || !p.proc.stdin.writable) return false;
    p.proc.stdin.write(code.trim() + '\n');
    return true;
  }

  /** Ends sign-ins nobody finished in time. */
  expire(now = Date.now()) {
    for (const p of [...this.pending.values()]) if (now > p.until) this.end(p.acct, 'the sign-in was not finished within 15 minutes; start it again');
  }

  /** Stops an account's sign-in; reports it as failed with `why`. */
  private end(acct: Pick<Account, 'agent' | 'name'>, why: string) {
    const p = this.pending.get(this.key(acct));
    if (!p) return;
    this.pending.delete(this.key(acct));
    p.proc.kill();
    if (p.cancelPrompt) p.cancelPrompt(why);
    else this.opts.onEnd({ acct: p.acct, ok: false, detail: why });
  }

  closeAll() {
    for (const p of [...this.pending.values()]) this.end(p.acct, 'sf stopped on that machine before the sign-in was finished');
  }
}
