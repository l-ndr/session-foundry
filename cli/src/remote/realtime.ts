import type { Supabase } from '../sync/supabase.js';
import { oldNode } from '../util.js';

/**
 * Waiting for replies without asking Supabase every second. sf replies --wait
 * joins the private Realtime channel sf-replies:<user id>, where
 * setup/supabase/schema.sql sends a nudge with the session or command id whenever
 * a live event is written or a command is answered. The nudge carries only
 * that id (already readable in its table); the rows are read as usual. A
 * daemon hosting sessions waits the same way on sf:<machine id>, where a new
 * command for it sends a nudge (sf_command_nudge).
 *
 * This uses Node's built-in WebSocket. When the channel is refused (Realtime
 * turned off), open() returns undefined and the caller looks every few seconds
 * instead. The connection lives only while something waits.
 */

/** Realtime closes a connection that sends nothing for a while; supabase-js beats every 25 s. */
const HEARTBEAT_MS = 25_000;
const JOIN_TIMEOUT_MS = 10_000;

type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: any) => void): void;
};
export type WebSocketCtor = new (url: string) => WebSocketLike;

function realtimeUrl(url: string, anonKey: string): string {
  return `${url.replace(/\/$/, '').replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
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
    private sb: Supabase,
  ) {}

  /** Joins the channel, or returns undefined (and logs why) if it can't. */
  static async open(sb: Supabase, cfg: { url: string; anonKey: string }, channel: string, o: { WebSocket?: WebSocketCtor | null; log?: (s: string) => void } = {}): Promise<Nudges | undefined> {
    try {
      return await Nudges.join(sb, cfg, channel, o.WebSocket);
    } catch (err) {
      if (o.WebSocket !== null) o.log?.(`${(err as Error).message}; looking every few seconds instead`);
      return undefined;
    }
  }

  /** Joins the channel for a screen, which has no other way: tries twice, and fails with why. */
  static async insist(sb: Supabase, cfg: { url: string; anonKey: string }, channel: string, WebSocket?: WebSocketCtor | null): Promise<Nudges> {
    return Nudges.join(sb, cfg, channel, WebSocket).catch(() => Nudges.join(sb, cfg, channel, WebSocket));
  }

  private static async join(sb: Supabase, cfg: { url: string; anonKey: string }, channel: string, given?: WebSocketCtor | null): Promise<Nudges> {
    // null: none at all (tests), so nothing reaches the network.
    const WS = given === null ? undefined : (given ?? ((globalThis as any).WebSocket as WebSocketCtor | undefined));
    if (!WS) throw new Error(oldNode() ?? 'this Node has no WebSocket');
    const token = await sb.api.accessToken();
    const topic = `realtime:${channel}`;
    const ws = new WS(realtimeUrl(cfg.url, cfg.anonKey));
    const n = new Nudges(ws, topic, sb);
    const joined = await new Promise<string | true>((resolve) => {
      const timer = setTimeout(() => resolve("Supabase Realtime didn't answer"), JOIN_TIMEOUT_MS);
      ws.addEventListener('open', () => {
        const config = { broadcast: { ack: false, self: false }, presence: { key: '', enabled: false }, postgres_changes: [], private: true };
        n.push(topic, 'phx_join', { config, access_token: token }, '1');
      });
      ws.addEventListener('error', (ev: { message?: string; error?: { message?: string; cause?: { message?: string } } }) => {
        clearTimeout(timer);
        const why = ev?.error?.cause?.message || ev?.error?.message || ev?.message;
        resolve(`could not reach Supabase Realtime${why ? ` (${why})` : ''}`);
      });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        n.end();
        resolve('Supabase Realtime closed the connection');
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
          resolve(m.payload?.status === 'ok' ? true : `Supabase Realtime refused the channel: ${m.payload?.response?.reason ?? JSON.stringify(m.payload ?? {})} (sf-setup adds its rules)`);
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

  /** Sends on the channel to everyone else on it (Realtime broadcast; the schema decides who may). */
  broadcast(event: string, payload: unknown) {
    this.push(this.topic, 'broadcast', { type: 'broadcast', event, payload });
  }

  private async heartbeat() {
    // A fresh access token for the channel before the one it joined with runs out (accessToken renews it when due).
    try {
      this.push(this.topic, 'access_token', { access_token: await this.sb.api.accessToken() });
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
