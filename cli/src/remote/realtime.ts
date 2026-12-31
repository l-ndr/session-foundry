import type { LiveIn } from '../../../api/types.js';
import type { Api } from '../sync/api.js';
import { siteOf } from '../sync/provider.js';
import { oldNode } from '../util.js';

/**
 * Being told at once, in place of asking every second: the provider's live updates (`live` in api/openapi.json).
 * It says where its WebSocket is, what lets this machine in, and the topic of each thing asked for: replies (a nudge
 * with the session's or command's id whenever a live event is written or a command is answered), commands for this
 * machine, or one screen's own channel (screen.ts). A nudge carries only that id; what happened is read as usual.
 *
 * This uses Node's built-in WebSocket. Where the provider has no live updates or refuses, open() returns undefined
 * and the caller looks every few seconds instead. The connection lives only while something waits.
 */

/** The contract's: a connection that sends nothing for longer may be closed. */
const HEARTBEAT_MS = 25_000;
const JOIN_TIMEOUT_MS = 10_000;

type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: any) => void): void;
};
export type WebSocketCtor = new (url: string) => WebSocketLike;

export type LiveApi = Pick<Api, 'once'>;

/** Asked for again with a quarter of its time left, 5 minutes at most, as listen.rs does. */
function renewal(live: { ticket: string; expires: string }) {
  const left = Math.max((Date.parse(live.expires) || Date.now() + 600_000) - Date.now(), 0);
  return { is: live.ticket, renewAt: Date.now() + left - Math.min(left / 4, 300_000) };
}

export class Nudges {
  private ids = new Set<string>();
  private wake: (() => void) | undefined;
  private beat: NodeJS.Timeout | undefined;
  private refs = 1;
  /** False once the connection is gone; the caller goes back to looking every few seconds. */
  live = true;
  /** Called on every nudge and when the connection ends, for a caller that waits in its own way (sf attach). */
  listener: (() => void) | undefined;
  /** Takes every broadcast in place of nudges, for a channel that carries data (screen.ts). */
  onBroadcast: ((event: string, payload: any) => void) | undefined;

  private constructor(
    private ws: WebSocketLike,
    private topic: string,
    private api: LiveApi,
    private what: LiveIn,
    private ticket: { is: string; renewAt: number },
  ) {}

  /** Joins what is asked for, one thing, or returns undefined (and logs why) if it can't. */
  static async open(api: LiveApi, what: LiveIn, o: { WebSocket?: WebSocketCtor | null; log?: (s: string) => void } = {}): Promise<Nudges | undefined> {
    try {
      return await Nudges.join(api, what, o.WebSocket);
    } catch (err) {
      if (o.WebSocket !== null) o.log?.(`${(err as Error).message}; looking every few seconds instead`);
      return undefined;
    }
  }

  /** Joins the channel for a screen, which has no other way: tries twice, and fails with why. */
  static async insist(api: LiveApi, what: LiveIn, WebSocket?: WebSocketCtor | null): Promise<Nudges> {
    return Nudges.join(api, what, WebSocket).catch(() => Nudges.join(api, what, WebSocket));
  }

  private static async join(api: LiveApi, what: LiveIn, given?: WebSocketCtor | null): Promise<Nudges> {
    // null: none at all (tests), so nothing reaches the network.
    const WS = given === null ? undefined : (given ?? ((globalThis as any).WebSocket as WebSocketCtor | undefined));
    if (!WS) throw new Error(oldNode() ?? 'this Node has no WebSocket');
    const live = await api.once('live', what);
    const topic = Object.values(live.topics)[0];
    // The ticket goes there, as the sign-in goes to the provider: never in the clear but to this machine.
    siteOf(live.url.replace(/^ws/, 'http'));
    const ws = new WS(live.url);
    const n = new Nudges(ws, topic, api, what, renewal(live));
    const joined = await new Promise<string | true>((resolve) => {
      const timer = setTimeout(() => resolve("live updates didn't answer"), JOIN_TIMEOUT_MS);
      ws.addEventListener('open', () => {
        const config = { broadcast: { ack: false, self: false }, presence: { key: '', enabled: false }, postgres_changes: [], private: true };
        n.push(topic, 'phx_join', { config, access_token: live.ticket }, '1');
      });
      ws.addEventListener('error', (ev: { message?: string; error?: { message?: string; cause?: { message?: string } } }) => {
        clearTimeout(timer);
        const why = ev?.error?.cause?.message || ev?.error?.message || ev?.message;
        resolve(`could not reach live updates${why ? ` (${why})` : ''}`);
      });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        n.end();
        resolve('live updates closed the connection');
      });
      ws.addEventListener('message', (ev: { data: unknown }) => {
        let m: any;
        try {
          m = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (m.topic !== topic) return;
        if (m.event === 'phx_reply' && m.ref === '1') {
          clearTimeout(timer);
          resolve(m.payload?.status === 'ok' ? true : `live updates refused this machine: ${m.payload?.response?.reason ?? JSON.stringify(m.payload ?? {})}`);
        } else if (m.event === 'broadcast' && n.onBroadcast) n.call(() => n.onBroadcast?.(String(m.payload?.event ?? ''), m.payload?.payload));
        else if (m.event === 'broadcast') {
          const p = m.payload?.payload ?? m.payload ?? {};
          n.nudged(String(p.session ?? p.command ?? ''));
        } else if (m.event === 'phx_error' || m.event === 'phx_close') n.end();
      });
    });
    if (joined !== true) {
      n.close();
      throw new Error(joined);
    }
    n.beat = setInterval(() => void n.heartbeat(), HEARTBEAT_MS);
    n.beat.unref?.();
    return n;
  }

  private push(topic: string, event: string, payload: unknown, ref = String(++this.refs)) {
    try {
      this.ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: '1' }));
    } catch {
      this.end();
    }
  }

  /** Sends on the channel to everyone else on it (the provider decides who may). */
  broadcast(event: string, payload: unknown) {
    this.push(this.topic, 'broadcast', { type: 'broadcast', event, payload });
  }

  private async heartbeat() {
    // A fresh ticket before the one it joined with runs out.
    try {
      if (Date.now() >= this.ticket.renewAt) {
        this.ticket = renewal(await this.api.once('live', this.what));
        this.push(this.topic, 'access_token', { access_token: this.ticket.is });
      }
    } catch {
      /* the next look says so */
    }
    this.push('phoenix', 'heartbeat', {});
  }

  /**
   * Runs a caller's function for something the socket brought. What it throws stays here: thrown
   * out of the socket's handler, one message nobody expected would end the whole process, and
   * with it every session this machine hosts.
   */
  private call(fn: (() => void) | undefined) {
    try {
      fn?.();
    } catch {
      /* the next message is taken as usual */
    }
  }

  private nudged(id: string) {
    this.ids.add(id);
    this.wake?.();
    this.call(this.listener);
  }

  private end() {
    this.live = false;
    this.wake?.();
    this.call(this.listener);
  }

  /**
   * Waits up to `ms` for nudges. Returns the ids nudged since the last call
   * ('' for one without an id), or undefined when the time ran out.
   */
  async next(ms: number): Promise<Set<string> | undefined> {
    if (!this.ids.size && this.live) {
      await new Promise<void>((ok) => {
        const timer = setTimeout(ok, ms);
        this.wake = () => {
          clearTimeout(timer);
          ok();
        };
      });
      this.wake = undefined;
    }
    if (!this.ids.size) return undefined;
    const got = this.ids;
    this.ids = new Set();
    return got;
  }

  close() {
    this.live = false;
    clearInterval(this.beat);
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}
