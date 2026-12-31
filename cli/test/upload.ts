import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Entry } from '../src/catalog.js';
import type { PushResult } from '../src/sync/engine.js';
import type { fakeSupabase } from './fake-supabase.js';

/**
 * Uploads in tests go through sf's native program, as they do for real
 * (nativePush, sf-check --push), against a fake Supabase served on loopback,
 * the one place it allows plain http. Set SF_STATE_DIR, SF_CREDSTORE=file and
 * SF_HOME_OVERRIDE before importing.
 */

type Fake = ReturnType<typeof fakeSupabase>;

// What a test fails on purpose is tried again at once, not after seconds.
process.env.SF_RETRY_MS ??= '1';

const served = new WeakMap<Fake, Promise<{ url: string; close: () => void }>>();

/** Serves the fake over http; once per fake. The server doesn't keep the process alive. */
export function serve(fake: Fake) {
  let s = served.get(fake);
  if (!s) {
    s = (async () => {
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks);
        const binary = (req.url!.startsWith('/storage/v1/object/sf-traces/') && req.method === 'POST') || req.method === 'PUT';
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
        const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body: raw.length ? (binary ? new Uint8Array(raw) : raw.toString()) : undefined } as any);
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      server.unref();
      return { url: `http://127.0.0.1:${(server.address() as any).port}`, close: () => server.close() };
    })();
    served.set(fake, s);
  }
  return s;
}

export interface UploadOptions {
  machineId: string;
  /** Only these sessions (by default every one on the machine). */
  entries?: Entry[];
  dryRun?: boolean;
  /** Sessions over this keep their transcript here unless allowed (sf's own limit unless given). */
  maxMB?: number;
  allow?: string[];
  /** 'all' unless given; 'off' as when it isn't set. */
  transcripts?: 'all' | 'off';
  loginAt?: string;
}

/** Writes this test's settings where the native program reads them (supabase.json). */
async function settings(fake: Fake, o: UploadOptions) {
  const { url } = await serve(fake);
  const dir = process.env.SF_STATE_DIR!;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'supabase.json');
  let cfg: any = {};
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    /* first upload */
  }
  const upload = { transcripts: o.transcripts ?? 'all', allow: o.allow ?? [] };
  writeFileSync(file, JSON.stringify({ ...cfg, url, anonKey: cfg.anonKey ?? 'anon', machineId: o.machineId, loginAt: o.loginAt, upload }), { mode: 0o600 });
}

/** One upload, as sf sync or the daemon does it. */
export async function upload(fake: Fake, o: UploadOptions): Promise<PushResult> {
  if (o.entries && !o.entries.length) return { sessions: 0, lines: 0, skipped: 0, pending: 0, pendingBytes: 0, held: [], failed: [] };
  await settings(fake, o);
  if (o.maxMB) process.env.SF_MAX_MB = String(o.maxMB);
  else delete process.env.SF_MAX_MB;
  const { nativePush } = await import('../src/sync/engine.js');
  return nativePush({ dryRun: o.dryRun, only: o.entries?.map((e) => e.path) });
}

/** The native slimming of one transcript line (sf-check --probe slim), as an upload keeps it before redaction. */
export function slimLine(agent: 'claude' | 'codex', line: string): string {
  const bin = nativeBin();
  const args = ['--probe', 'slim', agent];
  return execFileSync(bin, args, { input: line + '\n', env: { PATH: process.env.PATH! }, maxBuffer: 1e9 }).toString().replace(/\n$/, '');
}

function nativeBin(): string {
  const exe = process.platform === 'win32' ? 'sf-check.exe' : 'sf-check';
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/native/bin', `${process.platform}-${process.arch}`, exe);
}
