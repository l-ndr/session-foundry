// What this browser and your machines say to each other, with WebCrypto. The
// machine's side is in cli/src/remote/browser.ts (letting a browser in, its
// commands and their answers) and cli/src/remote/screen.ts (the live screen);
// cli/test/browser.test.ts runs the two against each other. Only bytes here: no
// React and no server.

const text = new TextEncoder();
const read = new TextDecoder();
type Bytes = Uint8Array<ArrayBuffer>;

const b64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** Not extractable: a script on the page could use the key while it is open, but not carry it away. */
const aes = (raw: Bytes) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(key: CryptoKey, plain: Bytes, aad: string): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(aad) }, key, plain));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

const open = async (key: CryptoKey, sealed: Bytes, aad: string): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: text.encode(aad) }, key, sealed.subarray(12)));

// ---- Letting this browser in ----

/** The code from sf trust browser (or sf trust app) as XXXXXXXXXXXX, however it was typed; undefined if it can't be one. */
export function cleanCode(code: string): string | undefined {
  const c = code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{12}$/.test(c) ? c : undefined;
}

/**
 * What the code turns into: the name of its row, proof of the code for the database, and the key to what the
 * machine left there. All three are cut from what PBKDF2 makes of the whole code, so no part of the code is sent
 * (as browserPairingSecrets does in cli/src/sync/crypto.ts, where codeParts says why HKDF comes between).
 * `app`: the code is from sf trust app, for an app being connected.
 */
export async function codeSecrets(c: string, app = false): Promise<{ id: string; auth: string; wrap: CryptoKey }> {
  const base = await crypto.subtle.importKey('raw', text.encode(c), 'PBKDF2', false, ['deriveBits']);
  const slow = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: text.encode(app ? 'sf-pair-app-v1' : 'sf-pair-browser-v2'), iterations: 600_000 }, base, 256);
  const parts = await crypto.subtle.importKey('raw', slow, 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: text.encode('sf-pair-parts') }, parts, 640));
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return { id: hex(bits.subarray(0, 16)), auth: hex(bits.subarray(16, 48)), wrap: await aes(bits.slice(48)) };
}

/** This browser's own key, out of what the machine left for it. */
export const unwrapKey = async (wrap: CryptoKey, wrapped: string, browser: string) => aes(await open(wrap, unb64(wrapped), `sf-browser-key:${browser}`));

/** The same for an app's, as text: it goes to the provider, which keeps it locked with the app's token. */
export const appKey = async (wrap: CryptoKey, wrapped: string, app: string) => b64(await open(wrap, unb64(wrapped), `sf-browser-key:${app}`));

// ---- Commands ----

/** This browser, as your machines know it. */
export interface Me { id: string; key: CryptoKey }
export interface Target { machine: string; session: string; agent: string; account: string; nativeId: string }
type Ask =
  | { kind: 'screen'; channel: string; key: string; mode: 'pty'; cols: number; rows: number; move?: true }
  | { kind: 'attach'; viewer: string; leave?: boolean }
  | { kind: 'send'; text: string; by: 'user'; move?: true }
  | { kind: 'asks' }
  | { kind: 'answer'; request: string; decision: 'allow' | 'always' | 'deny'; asked?: number }
  | { kind: 'accounts' }
  | { kind: 'login'; agent: string; account: string }
  | { kind: 'login-code'; agent: string; account: string; code: string };
/** How long a machine may still act on each. */
const TTL = { screen: 60_000, attach: 120_000, send: 24 * 3600_000, asks: 60_000, answer: 120_000, accounts: 60_000, login: 60_000, 'login-code': 60_000 };

/** A row for sf_commands, to a session or to the machine itself. With `id`, the same command again: the table takes an id once, so it is never there twice. */
export async function sealCommand(me: Me, t: Target | Pick<Target, 'machine'>, ask: Ask, id: string = crypto.randomUUID()) {
  const now = Date.now();
  const { machine, ...ref } = t;
  const env = { command: { ...ask, ...ref }, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + TTL[ask.kind]).toISOString() };
  const body = b64(await seal(me.key, text.encode(JSON.stringify(env)), `sf-bcmd-v1:${id}:${me.id}:${machine}`));
  return { id, target_machine: machine, sender_browser: me.id, body, sig: '' };
}

/** What this browser asked in a row of its own, or undefined if the row isn't one. */
export async function openAsk(me: Me, row: { id: string; target_machine: string; body: string }): Promise<(Ask & { session: string }) | undefined> {
  try {
    return JSON.parse(read.decode(await open(me.key, unb64(row.body), `sf-bcmd-v1:${row.id}:${me.id}:${row.target_machine}`))).command;
  } catch {
    return undefined;
  }
}

/** The machine's answer, or undefined if it isn't one this browser can check. */
export async function openResult(me: Me, row: { id: string; target_machine: string; status: string; result: string | null }): Promise<string | undefined> {
  try {
    return read.decode(await open(me.key, unb64(row.result ?? ''), `sf-bresult-v1:${row.id}:${row.target_machine}:${row.status}`));
  } catch {
    return undefined;
  }
}

/** What a machine posts later about something this browser asked for (sealBrowserEvent), or undefined if it isn't that. */
export async function openEvent(me: Me, row: { id: string; session_id: string; machine_id: string; body: string }): Promise<{ k: string; text: string } | undefined> {
  try {
    return JSON.parse(read.decode(await open(me.key, unb64(row.body), `sf-blive-v1:${row.id}:${row.session_id}:${row.machine_id}`)));
  } catch {
    return undefined;
  }
}

// ---- The screen ----

/** Realtime takes up to 256 KB a message. */
const CHUNK = 96 * 1024;
/** As the machine's (cli/src/remote/screen.ts). */
const MAX_FILE = 20 * 1024 ** 2;
const PING_MS = 15_000;
const QUIET_MS = 45_000;
const LOST = 'part of the screen was lost on the way';

/** A fresh channel and key for one screen. The key goes to the machine inside the encrypted command. */
export async function newScreen() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const channel = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  return { channel, raw: b64(raw), key: await aes(raw) };
}

interface Heard { ready: () => void; output: (d: Uint8Array) => void; end: (why: string) => void }

/**
 * The viewer's end of a session's live screen. A frame is its kind (o output,
 * i keys, z size, p ping, x end with why, n and f a file), a number that counts up, and bytes.
 * WebCrypto answers later, so frames wait for the one before them, both ways.
 */
export class Pipe {
  private key: CryptoKey;
  private post: (d: string) => void;
  private on: Heard;
  private sent = 0;
  private next = 0;
  private out: Promise<unknown> = Promise.resolve();
  private in: Promise<unknown> = Promise.resolve();
  private heard = 0;
  private spoke = 0;
  private timer?: ReturnType<typeof setInterval>;
  /** How much of the file being sent the machine has, or why it won't take it. */
  private got: number | string = -1;
  private giving = false;
  over = false;
  /** When the person last did something here: a key, the mouse, a new size, a file. */
  used = Date.now();
  /** It ended because the way to the machine broke, not because an end wanted it. */
  broke = false;

  constructor(key: CryptoKey, post: (d: string) => void, on: Heard) {
    // Written out: Node runs this file as it is in the tests, and takes no shorthand for these.
    this.key = key;
    this.post = post;
    this.on = on;
  }

  keys = (s: string) => this.frame('i', text.encode(s));
  /** Mouse reports from older programs, which aren't text. */
  raw = (s: string) => this.frame('i', Uint8Array.from(s, (c) => c.charCodeAt(0)));
  size(cols: number, rows: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint16(0, cols);
    new DataView(b.buffer).setUint16(2, rows);
    this.frame('z', b);
  }

  /**
   * A file for the session: the machine keeps it and types its path into the
   * prompt (receiver in cli/src/remote/screen.ts). It says how much it has, and
   * this stays only a little ahead, so keys typed meanwhile don't wait long.
   */
  async file(name: string, data: Blob, progress: (part: number) => void) {
    if (this.giving) throw new Error('another file is on its way');
    if (data.size > MAX_FILE) throw new Error(`it is over ${MAX_FILE / 1024 ** 2} MB`);
    this.giving = true;
    this.got = -1;
    const has = async (n: number) => {
      for (;;) {
        if (this.over) throw new Error('the screen closed');
        if (typeof this.got === 'string') throw new Error(this.got);
        progress(data.size ? Math.max(0, this.got) / data.size : 1);
        if (this.got >= n) return;
        await new Promise((ok) => setTimeout(ok, 20));
      }
    };
    try {
      this.frame('n', text.encode(JSON.stringify({ name, size: data.size })));
      await has(0);
      for (let at = 0; at < data.size; at += CHUNK) {
        await has(at - 3 * CHUNK);
        this.frame('f', new Uint8Array(await data.slice(at, at + CHUNK).arrayBuffer()));
      }
      await has(data.size);
    } finally {
      this.giving = false;
    }
  }

  private ping() {
    if (Date.now() - this.spoke >= PING_MS - 1000) this.frame('p', new Uint8Array(0));
  }

  private frame(kind: string, data: Bytes) {
    if (this.over) return;
    this.spoke = Date.now();
    if (kind !== 'p') this.used = this.spoke;
    for (let at = 0; at === 0 || at < data.length; at += CHUNK) {
      const part = data.subarray(at, at + CHUNK);
      const plain = new Uint8Array(5 + part.length);
      plain[0] = kind.charCodeAt(0);
      new DataView(plain.buffer).setUint32(1, this.sent++);
      plain.set(part, 5);
      this.out = this.out.then(async () => this.post(b64(await seal(this.key, plain, 'v'))));
    }
  }

  /** A frame from the channel. */
  take(d: unknown) {
    if (typeof d === 'string') this.in = this.in.then(() => this.opened(d));
  }

  private async opened(d: string) {
    let f: Bytes;
    try {
      f = await open(this.key, unb64(d), 'm');
    } catch {
      return; // not from the machine
    }
    if (this.over) return;
    const seq = new DataView(f.buffer).getUint32(1);
    if (seq < this.next) return;
    if (seq > this.next) return void this.close(LOST);
    this.next++;
    this.heard = Date.now();
    // The machine is on the channel only once it has the screen, which can take it a minute. A ping before its
    // first frame reaches nobody, and it ends the screen when a frame is missing. So both clocks start here.
    if (this.timer === undefined) {
      this.spoke = this.heard;
      this.timer = setInterval(() => (Date.now() - this.heard > QUIET_MS ? this.end('the machine went quiet', true) : this.ping()), PING_MS);
    }
    this.on.ready();
    const kind = String.fromCharCode(f[0]);
    if (kind === 'x') this.end(read.decode(f.subarray(5)) || 'it ended');
    else if (kind === 'o') this.on.output(f.subarray(5));
    else if (kind === 'f') {
      const said = read.decode(f.subarray(5));
      this.got = /^\d+$/.test(said) ? Number(said) : said;
    }
    // A tab in the background has its timers slowed down, but not this.
    else if (kind === 'p') this.ping();
  }

  /** Leaves. Resolves once the machine has been told. */
  async close(why = 'detached') {
    this.frame('x', text.encode(why));
    this.end(why);
    await this.out;
  }

  end(why: string, broke = why === LOST) {
    if (this.over) return;
    this.over = true;
    this.broke = broke;
    clearInterval(this.timer);
    this.on.end(why);
  }
}
