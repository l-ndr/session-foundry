// The page's side of live updates: joining, what is heard, a new ticket before the old one runs out, and the end.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from '../lib/channel.ts';

class Socket extends EventTarget {
  static OPEN = 1;
  static last: Socket;
  static refuse = false;
  readyState = 1;
  sent: any[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    Socket.last = this;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(text: string) {
    const m = JSON.parse(text);
    this.sent.push(m);
    if (m.event === 'phx_join') this.gives({ topic: m.topic, event: 'phx_reply', ref: m.ref, payload: { status: Socket.refuse ? 'error' : 'ok' } });
  }
  gives(m: object) {
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(m) })));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}
Object.assign(globalThis, { WebSocket: Socket });
const settle = () => new Promise((ok) => setImmediate(ok));

test('every topic is joined with the ticket, which is in no address, and a new one goes out in time', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  let n = 0;
  const ask = async () => ({ url: 'wss://provider.test/live', ticket: `ticket-${++n}`, expires: new Date(Date.now() + 600_000).toISOString(), topics: { moved: 'a', 'moved:t1': 'b' } });
  const heard: any[] = [];
  let lost = 0;
  const c = await join(ask, (event, payload) => heard.push([event, payload]), () => lost++);
  const ws = Socket.last;
  assert.equal(ws.url.includes('ticket'), false);
  assert.deepEqual(ws.sent.map((m) => [m.topic, m.payload.access_token, m.payload.config.private]), [['a', 'ticket-1', true], ['b', 'ticket-1', true]]);
  ws.gives({ topic: 'b', event: 'broadcast', payload: { event: 'moved', payload: { sessions: ['s1'] } } });
  ws.gives({ topic: 'other', event: 'broadcast', payload: { event: 'moved', payload: {} } });
  await settle();
  assert.deepEqual(heard, [['moved', { sessions: ['s1'] }]]);
  c.send('f', { d: 'x' });
  assert.deepEqual(ws.sent.at(-1).payload, { type: 'broadcast', event: 'f', payload: { d: 'x' } });

  ctx.mock.timers.tick(475_000);
  await settle();
  assert.deepEqual(ws.sent.filter((m) => m.event === 'access_token').map((m) => [m.topic, m.payload.access_token]), [['a', 'ticket-2'], ['b', 'ticket-2']]);
  assert.ok(ws.sent.some((m) => m.topic === 'phoenix' && m.event === 'heartbeat'));

  ws.gives({ topic: 'a', event: 'phx_close', payload: {} });
  await settle();
  assert.equal(lost, 1, 'said once');
  c.close();
  assert.equal(lost, 1);
});

test('one that is refused says so and leaves nothing open; one closed here is not lost', async () => {
  const ask = async () => ({ url: 'wss://provider.test/live', ticket: 't', expires: '', topics: { moved: 'a' } });
  Socket.refuse = true;
  await assert.rejects(join(ask, () => {}, () => assert.fail()), /can't be reached/);
  assert.equal(Socket.last.readyState, 3);
  Socket.refuse = false;
  (await join(ask, () => {}, () => assert.fail('it was closed on purpose'))).close();
});
