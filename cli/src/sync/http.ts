import http from 'node:http';
import https from 'node:https';
import { gunzipSync } from 'node:zlib';
import type { Fetch } from './api.js';

/**
 * The part of fetch that sf's Supabase client uses, over node:https, and the
 * only way sf reaches Supabase but for setting a project up (setup/src/provision.ts).
 * Node's own fetch loads a whole HTTP client on first use (over 20 MB, for as
 * long as the process lives) and has no time limit: a Supabase that stops
 * answering would hold a command forever. This one gives up after QUICK_MS
 * without a connection, or without a byte of the answer.
 *
 * A command asks many times, one after another, and a network that drops
 * packets (a firewall, a VPN) would make it wait that long each time. So once
 * Supabase has not answered, every request still waiting ends with it, and so
 * does each new one for REST_MS: the command is over in QUICK_MS, with one
 * reason. A process that stays (sf mcp, sf attach) asks again after that.
 *
 * Answers are asked for compressed, as fetch does: a list of sessions is several times smaller,
 * and Supabase counts what it sends (egress).
 */

const QUICK_MS = 15_000;
// Edge Functions may run 150 s (Supabase's own limit), so a little longer than that.
const SLOW_MS = 160_000;
const REST_MS = 30_000;

/** What answers only when its work is done: an Edge Function, and a change to stored files. */
const slow = (url: URL, method: string) => (url.pathname.startsWith('/functions/v1/') && !url.pathname.startsWith('/functions/v1/sf-api/v1/')) || (url.pathname.startsWith('/storage/v1/') && method !== 'GET');

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 2 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 2 }),
};

/** A fetch with these limits, and its own memory of whether Supabase answers. */
export function fetchWithin(quickMs: number, slowMs: number, restMs: number): Fetch {
  /** Requests with no answer yet, which end when Supabase is found not to answer. */
  const waiting = new Set<http.ClientRequest>();
  let restUntil = 0;
  const noAnswer = (host: string, ms: number) => new Error(`${host} did not answer in ${Math.round(ms / 1000)} seconds`);

  return ((input: string | URL, init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; resend?: boolean } = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = init.body === undefined ? undefined : Buffer.from(init.body as Uint8Array);
    const patient = slow(url, method);
    const giveUp = (req: http.ClientRequest) => {
      restUntil = Date.now() + restMs;
      for (const r of waiting.add(req)) r.destroy(noAnswer(url.host, quickMs));
    };
    const attempt = (retried: boolean): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (Date.now() < restUntil) return reject(noAnswer(url.host, quickMs));
        const secure = url.protocol === 'https:';
        const req = (secure ? https : http).request(
          url,
          { method, headers: { 'accept-encoding': 'gzip', ...init.headers, ...(body ? { 'content-length': body.length } : {}) }, agent: agents[secure ? 'https:' : 'http:'] },
          (res) => {
            waiting.delete(req);
            const parts: Buffer[] = [];
            res.on('data', (d) => parts.push(d));
            res.on('error', reject);
            res.on('end', () => {
              let data = Buffer.concat(parts);
              try {
                if (data.length && res.headers['content-encoding'] === 'gzip') data = gunzipSync(data);
              } catch (err) {
                return reject(err);
              }
              const status = res.statusCode ?? 0;
              resolve({
                ok: status >= 200 && status < 300,
                status,
                statusText: res.statusMessage ?? '',
                headers: { get: (name: string) => res.headers[name.toLowerCase()] ?? null },
                text: async () => data.toString('utf8'),
                json: async () => JSON.parse(data.toString('utf8')),
                arrayBuffer: async () => data,
              });
            });
          },
        );
        waiting.add(req);
        req.on('close', () => waiting.delete(req));
        req.on('socket', (socket) => {
          // Sent on a connection that is there: what is patient now waits only for its own answer.
          const sent = () => void (patient && waiting.delete(req));
          if (!socket.connecting) return sent();
          // Node's own limit starts with the connection, which dropped packets never make.
          const late = setTimeout(() => giveUp(req), quickMs);
          socket.once(secure ? 'secureConnect' : 'connect', () => (clearTimeout(late), sent()));
          socket.once('close', () => clearTimeout(late));
        });
        // The time without a byte either way, so a long download or a slow line is no failure.
        req.setTimeout(patient ? slowMs : quickMs, () => (patient ? req.destroy(noAnswer(url.host, slowMs)) : giveUp(req)));
        req.on('error', (err: NodeJS.ErrnoException) => {
          // The server closed an idle connection just as it was used again. Only what changes nothing the second time is safe to repeat.
          if (!retried && (method === 'GET' || init.resend) && req.reusedSocket && err.code === 'ECONNRESET') attempt(true).then(resolve, reject);
          else reject(err);
        });
        req.end(body);
      });
    return attempt(false);
  }) as unknown as Fetch;
}

export const lightFetch = fetchWithin(QUICK_MS, SLOW_MS, REST_MS);
