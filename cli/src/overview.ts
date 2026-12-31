import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Entry } from './catalog.js';
import { bold, cyan, dim, green, stateLabel, table, yellow } from './render.js';
import type { InboxItem, RemoteClient } from './remote/client.js';
import { requestId } from './remote/protocol.js';
import { chatId } from './remote/replies.js';
import { isOnline } from './sync/check.js';
import type { Connection } from './sync/connect.js';
import { activeSessions, planCount, progressLine, progressTime, type ActiveSession, type Progress } from './sync/progress.js';
import { isCloudId, makeStateDir, oneLine, relativeTime, sfStateDir, stripControl as safe, writePrivate } from './util.js';

/**
 * What is going on, on every machine: the sessions that need you, with exactly
 * what each wants, and the ones at work, with how far they are. sf inbox and
 * plain sf show it; the JSON is also what an agent gets from the inbox tool and
 * the session.needs_you event.
 */

export interface Overview {
  needs: InboxItem[];
  active: ActiveSession[];
}

export async function overview(client: RemoteClient, conn: Connection): Promise<Overview> {
  const [needs, active] = await Promise.all([client.inbox(), activeSessions(conn.api)]);
  // One you typed to since it finished is at work again, and needs nothing. One that waits does, whatever else it does.
  const waiting = new Set(needs.filter((n) => n.state === 'waiting').map((n) => n.session));
  const working = active.filter((a) => !waiting.has(a.session));
  const busy = new Set(working.map((a) => a.session));
  return { needs: needs.filter((n) => !busy.has(n.session)), active: working };
}

/**
 * What this chat was last shown (as sf replies does it: a list per chat, or one for all terminals), so that
 * sf inbox --wait misses nothing that happens while the agent does something with the last answer.
 */
const seenFile = () => path.join(sfStateDir(), 'inbox-seen', `${createHash('sha256').update(chatId() ?? 'terminal').digest('hex').slice(0, 32)}.json`);
const mark = (n: InboxItem) => `${n.session}:${n.state}:${n.waiting?.request ?? n.stateAt}`;
const SEEN_MS = 7 * 24 * 3600_000;

/** The sessions that came to need you since this chat last looked. One that sf stop ended is what someone asked for. */
export function unseen(o: Overview): Set<InboxItem> {
  let seen: string[] = [];
  try {
    seen = JSON.parse(readFileSync(seenFile(), 'utf8'));
  } catch {
    /* its first look */
  }
  return new Set(o.needs.filter((n) => !n.stopped && !seen.includes(mark(n))));
}

/** Remembers that this chat was shown these. */
export function saw(o: Overview) {
  const file = seenFile();
  try {
    makeStateDir();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivate(file, JSON.stringify(o.needs.map(mark)));
    for (const f of readdirSync(path.dirname(file))) {
      const p = path.join(path.dirname(file), f);
      if (Date.now() - statSync(p).mtimeMs > SEEN_MS) rmSync(p, { force: true });
    }
  } catch {
    /* a state folder that can't be written: all of them are new again */
  }
}

/** sf inbox --wait: what is going on once a session needs you that this chat wasn't shown, or when the time is up. */
export async function nextNeed(client: RemoteClient, conn: Connection, waitMs: number): Promise<Overview> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), waitMs);
  try {
    // Listening before looking, so none falls between the two.
    const next = client.followInbox((it) => it.state !== 'running' && stop.abort(), { signal: stop.signal });
    next.catch(() => undefined);
    const now = await overview(client, conn);
    if (unseen(now).size) return now;
    await next;
    return await overview(client, conn);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/** Turns what the provider knows into what is shown, with this machine's ids and titles. */
export class Shown {
  constructor(
    private client: RemoteClient,
    private entryOf: (cloudId: string) => Entry | undefined,
  ) {}

  private machine(id: string | undefined, e?: Entry) {
    const m = id ? this.client.trusted.get(id) : undefined;
    const seen = m?.lastSeen;
    return { name: m?.name ?? e?.machine ?? 'unknown', online: id === this.client.self || !seen || isOnline(seen), seen };
  }

  private about(session: string, machineId: string | undefined) {
    const e = this.entryOf(session);
    const m = this.machine(machineId, e);
    // A session can start after inbox --follow loaded the catalog. Only put valid ids in shell commands.
    const cloud = isCloudId(session) ? session : undefined;
    return {
      id: e?.id ?? cloud, machine: m.name, online: m.online, agent: e?.agent, account: e?.account,
      title: e?.title && safe(e.title), cwd: e?.cwd, attach: cloud && !process.env.SF_LOCAL ? `sf attach ${cloud}` : undefined,
    };
  }

  need(it: InboxItem, fresh?: Set<InboxItem>) {
    const about = this.about(it.session, it.machineId);
    return {
      ...about,
      ...(fresh && { new: fresh.has(it) }),
      state: it.state,
      stateAt: it.stateAt,
      waiting: it.waiting && { what: it.waiting.what, text: it.waiting.text, request: requestId(it.waiting) },
      last: it.last,
      ...(it.attached && { attached: it.attached }),
      ...(it.presence && { presence: it.presence.k === 'attached' ? `attached from ${it.presence.who}` : `${it.presence.who} left; still ${it.state}` }),
    };
  }

  active(a: ActiveSession) {
    const about = this.about(a.session, a.machineId);
    const c = planCount(a);
    return {
      ...about,
      state: 'running',
      since: a.since,
      movedAt: a.movedAt,
      steps: c && { done: c.done, total: c.total },
      now: c?.now,
      last: a.last,
    };
  }

  /** `fresh`: the ones this chat hasn't been shown (unseen). */
  json(o: Overview, fresh?: Set<InboxItem>) {
    return { needs: o.needs.map((n) => this.need(n, fresh)), active: o.active.map((a) => this.active(a)) };
  }

  /** What a session wants, in one line. */
  want(it: InboxItem): string {
    if (it.state === 'running' && it.presence) {
      return it.presence.k === 'attached' ? `attached from ${safe(it.presence.who)}; messages to it wait until they leave` : `${safe(it.presence.who)} left; it is still running`;
    }
    const said = it.state === 'waiting' && it.waiting ? yellow(`${it.waiting.what === 'question' ? 'asks' : 'wants to run'}: `) + safe(it.waiting.text)
      : it.state === 'error' ? `${stateLabel('error')}: ${safe(it.last ?? '')}`
      : `finished ${relativeTime(it.stateAt)}: ${safe(it.last ?? '')}`;
    return oneLine(said, 90) + (it.attached ? dim(` (attached from ${safe(it.attached)})`) : '');
  }

  private head(session: string, machineId: string | undefined) {
    const a = this.about(session, machineId);
    return [cyan(a.id ?? '?'), oneLine(a.title ?? '', 28), a.online ? a.machine : `${a.machine} ${dim('(offline)')}`];
  }

  /** The two lists; with `max`, at most that many of each. */
  text(o: Overview, max = Infinity): string {
    const list = (title: string, rows: string[][]) => {
      if (!rows.length) return [];
      const more = rows.length > max ? [dim(`  … ${rows.length - max} more (sf inbox)`)] : [];
      return [[bold(title), ...table(rows.slice(0, max)).split('\n').map((l) => `  ${l}`), ...more].join('\n')];
    };
    return [
      ...list('NEEDS YOU', o.needs.map((n) => [...this.head(n.session, n.machineId), this.want(n)])),
      ...list('ACTIVE', o.active.map((a) => [...this.head(a.session, a.machineId), safe(progressLine(a, 44)), dim(progressTime(a))])),
    ].join('\n\n');
  }
}

/** A plan with a tick for each step done, as sf status shows it. */
export function planText(p: Progress): string {
  return (p.plan ?? []).map((s) => (s.state === 'done' ? `  ${green('✓')} ${dim(safe(s.text))}` : s.state === 'doing' ? `  ${yellow('▸')} ${bold(safe(s.text))}` : `  ○ ${safe(s.text)}`)).join('\n');
}
