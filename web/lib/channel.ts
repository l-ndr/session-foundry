// Being told at once, in an open page: the provider's live updates (`live` in session-foundry's api/openapi.json,
// and LiveFrame there for what goes over it). cli/src/remote/realtime.ts is sf's side of the same. What lets the page in
// (the ticket) is asked for when the connection opens and kept in this module's memory alone: never in
// the browser's storage, nor in an address.

/** A connection that sends nothing for longer may be closed. */
const HEARTBEAT_MS = 25_000;
const JOIN_MS = 10_000;

export interface Live { url: string; ticket: string; expires: string; topics: Record<string, string> }
/** Asked again with a quarter of its time left, 5 minutes at most. */
const renewAt = (l: Live) => {
  const left = Math.max((Date.parse(l.expires) || Date.now() + 600_000) - Date.now(), 0);
  return Date.now() + left - Math.min(left / 4, 300_000);
};

export interface Channel {
  /** Sends to everyone else on the first topic. */
  send(event: string, payload: object): void;
  close(): void;
}

/**
 * Opens every topic that `ask` gives and resolves once all are joined; `heard` gets what comes there. `lost` is told
 * once if the connection goes after that, unless it was closed here.
 */
export async function join(ask: () => Promise<Live>, heard: (event: string, payload: any) => void, lost: () => void): Promise<Channel> {
  const live = await ask();
  const topics = Object.values(live.topics);
  if (!topics.length) throw new Error('There are no live updates.');
  const ws = new WebSocket(live.url);
  let refs = 0;
  let renew = renewAt(live);
  let open = false;
  let beat: ReturnType<typeof setInterval> | undefined;
  const push = (topic: string, event: string, payload: object) => {
    const ref = String(++refs);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: '1' }));
    return ref;
  };
  const end = () => {
    clearInterval(beat);
    ws.close();
    if (open) {
      open = false;
      lost();
    }
  };
  const close = () => {
    open = false;
    end();
  };
  try {
    await new Promise<void>((ok, no) => {
      const failed = () => no(new Error("Live updates can't be reached."));
      const timer = setTimeout(failed, JOIN_MS);
      const waits = new Map<string, string>();
      ws.addEventListener('open', () => {
        const config = { broadcast: { ack: false, self: false }, presence: { key: '', enabled: false }, postgres_changes: [], private: true };
        for (const t of topics) waits.set(push(t, 'phx_join', { config, access_token: live.ticket }), t);
      });
      ws.addEventListener('close', () => (clearTimeout(timer), failed(), end()));
      ws.addEventListener('error', failed);
      ws.addEventListener('message', (ev) => {
        let m: any;
        try {
          m = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (m.event === 'phx_reply' && waits.has(m.ref)) {
          if (m.payload?.status !== 'ok') return failed();
          waits.delete(m.ref);
          if (!waits.size) (clearTimeout(timer), ok());
        } else if (m.event === 'broadcast' && topics.includes(m.topic)) heard(String(m.payload?.event ?? ''), m.payload?.payload);
        else if ((m.event === 'phx_error' || m.event === 'phx_close') && topics.includes(m.topic)) (failed(), end());
      });
    });
  } catch (err) {
    close();
    throw err;
  }
  open = true;
  beat = setInterval(() => {
    push('phoenix', 'heartbeat', {});
    if (Date.now() < renew) return;
    renew = Infinity;
    // Without a new one the provider ends the connection when the old one runs out, which says so by itself.
    ask().then((l) => {
      renew = renewAt(l);
      for (const t of topics) push(t, 'access_token', { access_token: l.ticket });
    }, () => (renew = Date.now() + HEARTBEAT_MS));
  }, HEARTBEAT_MS);
  return { send: (event, payload) => void push(topics[0], 'broadcast', { type: 'broadcast', event, payload }), close };
}
