// WhatsApp chats as sessions: an add-on for sf (docs/addons.md says what that is).
//
// WhatsApp's Mac app keeps every chat in a plain SQLite database. This reads it, read-only, with the sqlite3
// that macOS brings, and prints the chats the person picked. Nothing is picked until they do.
//
// What one side wrote in a row is one message, until the other side writes, half an hour passes or it gets
// long. The last one is printed only once it can no longer grow, so that what was printed does not change.
//
// Voice messages are written out on this Mac by whisper.cpp, if the person asked for that. The recording stays
// where WhatsApp has it; the chat has a reference to it, then what was said.

import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const HELP = `sf whatsapp: WhatsApp chats beside your sessions, read from WhatsApp's own Mac app

  sf whatsapp [--json]   the chats there are, and which of them are saved
  sf whatsapp add <chat> save this one, by its name: everything the app has of it, then what is new. It asks first
  sf whatsapp rm <chat>  bring it up to date no more. What was saved stays: sf rm <id> removes it
  sf whatsapp voice      write out voice messages, on this Mac: sets that up, then does those of the saved chats
  sf whatsapp voice off  stop, and delete the speech model. What was written out stays
  sf whatsapp play <ref> play a voice message of a saved chat, by the ref it has there
`;

const QUIET_MS = 30 * 60_000;
/** sf keeps a message whole up to about this. */
const LONG = 40_000;
/** Core Data counts seconds from 2001. */
const EPOCH = 978_307_200;

const DATA = process.env.SF_ADDON_DIR;
/** SF_WHATSAPP_DB is for the tests, on any system. */
const DB = process.env.SF_WHATSAPP_DB || path.join(homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite');

function die(why) {
  process.stderr.write(`${why}\n`);
  process.exit(1);
}

// Names and texts are other people's: nothing in them may steer the terminal.
const safe = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

function query(sql) {
  if (process.platform !== 'darwin' && !process.env.SF_WHATSAPP_DB) die('WhatsApp chats can be read only on a Mac.');
  // -init: without the person's own ~/.sqliterc, which can change what is printed.
  const args = ['-init', process.platform === 'win32' ? 'NUL' : '/dev/null', '-batch', '-readonly', '-json', '-cmd', '.timeout 5000', DB, sql];
  const r = spawnSync('sqlite3', args, { encoding: 'utf8', maxBuffer: 2 ** 30 });
  if (r.error) die(`Could not start sqlite3: ${r.error.message}`);
  if (r.status !== 0) {
    const why = safe(r.stderr.trim()).slice(0, 200);
    if (/no such (column|table)/.test(why)) die(`WhatsApp changed how it keeps chats, and this add-on can't read them: ${why}. Get its newest version.`);
    if (!existsSync(DB)) die("WhatsApp's Mac app has no chats here. Install it from whatsapp.com/download and link it to your phone.");
    die(`Could not read WhatsApp's chats: ${why}. In System Settings > Privacy & Security > Full Disk Access, allow sf-check, and your terminal.`);
  }
  return r.stdout.trim() ? JSON.parse(r.stdout) : []; // sqlite3 prints nothing at all for no rows
}

const text = (s) => (s ?? '').trim();
const line = (s) => safe(text(s).replace(/\s+/g, ' ')).slice(0, 80);
const time = (at) => new Date((at + EPOCH) * 1000);

/** What to call someone whose name isn't known: the end of the number, not all of it. */
const stranger = (jid) => `Someone (…${jid.split('@')[0].slice(-4)})`;

/** People and groups, not broadcast lists and statuses. */
function chats() {
  return query(`select s.ZCONTACTJID jid, s.ZPARTNERNAME name, s.ZSESSIONTYPE type, s.ZLASTMESSAGEDATE at,
    (select count(*) from ZWAMESSAGE m where m.ZCHATSESSION = s.Z_PK) messages
    from ZWACHATSESSION s where s.ZSESSIONTYPE in (0, 1) and s.ZCONTACTJID is not null order by s.ZLASTMESSAGEDATE desc`)
    .map((c) => ({ ...c, name: line(c.name) || stranger(c.jid) }));
}

// ---- What is picked, in this add-on's own folder ----
// A chat's id is random, since WhatsApp's own is a phone number. One taken off keeps it, so that adding the
// chat again goes on in the same session, unless sf rm removed that (removed.json, which sf writes).

const PICKED = path.join(DATA ?? '', 'chats.json');

function readJson(file, none = []) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return none;
    throw err;
  }
}

function picked() {
  const removed = readJson(path.join(DATA, 'removed.json'));
  return readJson(PICKED).filter((c) => !removed.includes(c.id));
}

function writeJson(file, value) {
  const next = `${file}.${process.pid}`; // sf's own run and a person's can come at once
  writeFileSync(next, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(next, file);
}

// ---- Voice messages ----

/** Good in many languages, and quick on a Mac with Apple's own chip. */
const MODEL = {
  name: 'ggml-large-v3-turbo-q5_0.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
  sha1: 'e050f7970618a659205450ad97eb95a18d69c9ee',
};
/** Voice messages are written out while the model is here: there is no other setting. */
const MODEL_FILE = path.join(DATA ?? '', MODEL.name);
/** What was said, by the message's id; empty where no words were found. */
const SAID = path.join(DATA ?? '', 'voice.json');
/** How long sf's run in the background spends on them, since uploads wait for it. The rest comes with the next. */
const VOICE_MS = 2 * 60_000;

/** The background has a short PATH, without Homebrew. */
function tool(name) {
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean)) {
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return path.join(dir, name);
    } catch {
      /* not there */
    }
  }
  throw new Error(`Voice messages need ${name}. Run: brew install whisper-cpp ffmpeg`);
}
const haveTools = () => ['ffmpeg', 'whisper-cli'].forEach(tool);

const start = (name, args) =>
  new Promise((ok, no) => execFile(tool(name), args, { encoding: 'utf8', maxBuffer: 2 ** 26, timeout: 15 * 60_000 }, (err, out) => (err ? no(err) : ok(out))));

const recording = (m) => m.file && path.join(path.dirname(DB), 'Message', m.file);
/** The end of WhatsApp's id of the message: enough to find it again, and it says nothing about anyone. */
const ref = (m) => text(m.id).replace(/\W/g, '').slice(-8);

/** Runs `use` with the recording as the plain sound that whisper.cpp and afplay read. */
async function asWav(file, use) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-whatsapp-'));
  try {
    const wav = path.join(dir, 'voice.wav');
    await start('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
    return await use(wav);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes out the voice messages in `rows` that aren't yet. Each is kept at once, so it can be stopped at any time. */
async function writeOut(rows, { until = Infinity, on = () => {} } = {}) {
  if (!existsSync(MODEL_FILE)) return;
  const said = readJson(SAID, {});
  const todo = rows.filter((m) => m.type === 3 && m.id && !(m.id in said) && m.file && existsSync(recording(m)));
  if (!todo.length) return;
  haveTools();
  for (const [i, m] of todo.entries()) {
    if (Date.now() > until) return;
    on(i + 1, todo.length);
    let words = '';
    let heard = false;
    try {
      words = await asWav(recording(m), (wav) => {
        heard = true;
        return start('whisper-cli', ['-m', MODEL_FILE, '-f', wav, '-l', 'auto', '-nt', '-np', '-sns']);
      });
    } catch (err) {
      // A recording that ffmpeg refuses, or that takes too long, stays without words. Anything else would go wrong for all of them.
      const itsOwn = err.killed || (!heard && typeof err.code === 'number');
      if (!itsOwn) throw new Error(`Could not write out voice messages: ${heard ? 'whisper-cli' : 'ffmpeg'} ended with ${err.code ?? err.signal}. Run sf whatsapp voice to see if it works now`);
    }
    writeJson(SAID, { ...readJson(SAID, {}), [m.id]: words.replace(/\s+/g, ' ').trim() });
  }
}

// ---- What sf reads: main.js --sessions ----

const MEDIA = { 1: '[photo]', 2: '[video]', 4: '[contact]', 5: '[location]', 8: '[document]', 11: '[GIF]', 15: '[sticker]', 46: '[poll]' };
/** Someone joined, a missed call, a deleted message. */
const NOTHING = [6, 10, 14];

/** The reference to a voice message, then what was said. */
function voice(m, said) {
  const long = m.seconds ? ` ${Math.floor(m.seconds / 60)}:${String(Math.floor(m.seconds % 60)).padStart(2, '0')}` : '';
  return [`[voice message${long}${ref(m) && `, ref ${ref(m)}`}]`, said[m.id]].filter(Boolean).join(' ');
}

function body(m, said) {
  if (NOTHING.includes(m.type)) return '';
  if (m.type === 3) return voice(m, said);
  const words = (m.type in MEDIA && text(m.caption)) || text(m.text);
  return [MEDIA[m.type], words].filter(Boolean).join(' ');
}

/** All of a chat's messages, oldest first. */
const read = (jid) =>
  query(`select m.ZSTANZAID id, m.ZISFROMME mine, m.ZMESSAGETYPE type, m.ZMESSAGEDATE at, m.ZTEXT text, i.ZTITLE caption, i.ZMEDIALOCALPATH file, i.ZMOVIEDURATION seconds, g.ZMEMBERJID member
    from ZWAMESSAGE m left join ZWAMEDIAITEM i on i.Z_PK = m.ZMEDIAITEM left join ZWAGROUPMEMBER g on g.Z_PK = m.ZGROUPMEMBER
    where m.ZCHATSESSION in (select Z_PK from ZWACHATSESSION where ZCONTACTJID = '${jid.replaceAll("'", "''")}') order by m.ZMESSAGEDATE, m.Z_PK`);

function messages(rows, names, chat, voices, now = Date.now()) {
  const out = [];
  for (const m of rows) {
    let said = body(m, voices);
    if (!said) continue;
    const role = m.mine ? 'user' : 'assistant';
    const who = m.member || chat;
    if (!m.mine) said = `${names.get(who) ?? stranger(who)}: ${said}`;
    const at = time(m.at);
    const last = out.at(-1);
    if (last?.role === role && at - last.at < QUIET_MS && last.text.length + said.length < LONG) {
      last.text += `\n${said}`;
      last.at = at;
    } else {
      out.push({ role, text: said, at });
    }
  }
  if (out.length && now - out.at(-1).at < QUIET_MS) out.pop();
  return out;
}

async function sessions() {
  const on = picked().filter((c) => !c.off);
  if (!on.length) return rmSync(SAID, { force: true });
  const all = chats();
  // As in the person's contacts, else as they call themselves.
  const names = new Map(query('select ZJID jid, ZPUSHNAME name from ZWAPROFILEPUSHNAME where ZJID is not null').map((r) => [r.jid, line(r.name)]).filter(([, n]) => n));
  for (const c of all) names.set(c.jid, names.has(c.jid) && c.name === stranger(c.jid) ? names.get(c.jid) : c.name);
  let gone = 0;
  let problem;
  const until = Date.now() + VOICE_MS;
  const seen = new Set();
  // One voice message can take longer than sf waits for a line.
  const alive = setInterval(() => process.stdout.write('\n'), 20_000);
  for (const c of on) {
    if (!all.some((x) => x.jid === c.jid)) {
      gone++;
      continue;
    }
    const rows = read(c.jid);
    for (const m of rows) seen.add(m.id);
    try {
      await writeOut(rows, { until });
    } catch (err) {
      problem ??= err.message;
    }
    const lines = [{ session: c.id, title: names.get(c.jid) }, ...messages(rows, names, c.jid, readJson(SAID, {}))];
    // All of it out before the next chat is read.
    await new Promise((ok) => process.stdout.write(lines.map((l) => JSON.stringify(l) + '\n').join(''), ok));
  }
  clearInterval(alive);
  // What was said goes with its message or its chat.
  const said = Object.entries(readJson(SAID, {}));
  const kept = said.filter(([id]) => seen.has(id));
  if (kept.length < said.length) writeJson(SAID, Object.fromEntries(kept));
  if (problem) process.stdout.write(JSON.stringify({ problem }) + '\n');
  // A chat that left WhatsApp keeps what sf has of it.
  if (gone) {
    process.stdout.write(JSON.stringify({ problem: `${gone} of the saved chats ${gone === 1 ? 'is' : 'are'} no longer in WhatsApp here. sf keeps what it has; sf rm of that session ends this` }) + '\n');
  }
}

// ---- What the person runs ----

function find(all, name) {
  const q = name.trim().toLowerCase();
  const exact = all.filter((c) => c.name.toLowerCase() === q);
  const hits = exact.length ? exact : all.filter((c) => c.name.toLowerCase().includes(q));
  if (!hits.length) die(`No WhatsApp chat called "${safe(name)}". sf whatsapp lists them.`);
  if (exact.length > 1) die(`${exact.length} chats are called "${safe(name)}". Give one of them another name in WhatsApp first.`);
  if (hits.length > 1) die(`"${safe(name)}" matches ${hits.length} chats: ${hits.slice(0, 5).map((c) => c.name).join(', ')}. Give the whole name.`);
  return hits[0];
}

function list(json) {
  const saved = picked().filter((c) => !c.off);
  const rows = chats().map((c) => ({ name: c.name, kind: c.type === 1 ? 'group' : 'person', messages: c.messages, updatedAt: c.at ? time(c.at).toISOString() : null, saved: saved.some((s) => s.jid === c.jid) }));
  if (json) return console.log(JSON.stringify(rows, null, 2));
  if (!rows.length) return console.log('WhatsApp has no chats on this Mac.');
  for (const c of rows) console.log(`${(c.saved ? 'saved' : '').padEnd(7)}${c.kind.padEnd(8)}${`${c.messages} messages`.padEnd(17)}${(c.updatedAt ?? '').slice(0, 10).padEnd(12)}${c.name}`);
  console.log('\nsf whatsapp add <chat> saves one as a session. Until then nothing of it is kept.');
}

async function sure(question) {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const yes = await ask.question(`${question} [y/N] `);
  ask.close();
  return /^y(es)?$/i.test(yes.trim());
}

async function add(name) {
  const chat = find(chats(), name);
  const all = picked();
  const was = all.find((c) => c.jid === chat.jid);
  if (was && !was.off) die(`"${chat.name}" is saved already.`);
  console.log(
    `This saves all ${chat.messages} messages of "${chat.name}" that WhatsApp has on this Mac, and new ones as they come, about every half hour. ` +
      'They go where your sessions go: readable in your own Supabase project if this machine is signed in, without the secrets sf finds, and shown to no team. ' +
      `${chat.type === 1 ? 'The others in the group' : 'The other person'} wrote them too, and may not expect it. Photos are only named, and so are voice messages unless you ran sf whatsapp voice. ` +
      'Messages set to disappear stay in sf. Add a chat on one Mac only, or you have it twice.',
  );
  if (!(await sure('Save it?'))) die('cancelled');
  writeJson(PICKED, [...all.filter((c) => c !== was), { id: was?.id ?? randomBytes(16).toString('hex'), jid: chat.jid }]);
  await writeOutHere([chat]);
  console.log('Saved. sf ls --all --agent whatsapp shows it, and sf search finds it once it is uploaded (sf sync does that now).');
}

function rm(name) {
  // By its name in WhatsApp, so one that left it is taken off with sf rm.
  const chat = find(chats(), name);
  const all = picked();
  const was = all.find((c) => c.jid === chat.jid && !c.off);
  if (!was) die(`"${chat.name}" is not saved.`);
  writeJson(PICKED, all.map((c) => (c === was ? { ...c, off: true } : c)));
  console.log(`"${chat.name}" is not brought up to date any more. What was saved stays in sf until you remove it: sf ls --all --agent whatsapp, then sf rm <id>.`);
}

/** Those of these chats, while the person watches: a first time can take a while, and the background has little. */
async function writeOutHere(chats) {
  const show = (n, of) => process.stdout.write(`\rWriting out voice message ${n} of ${of}. Ctrl-C stops; the rest then comes in the background`);
  let n = 0;
  for (const c of chats) await writeOut(read(c.jid), { on: (i, of) => (n++, show(i, of)) }).catch((err) => die(`${n ? '\n' : ''}${err.message}`));
  if (n) process.stdout.write('\n');
}

async function voiceOn() {
  try {
    haveTools();
  } catch (err) {
    die(`${err.message}\nThen run sf whatsapp voice again.`);
  }
  if (!existsSync(MODEL_FILE)) {
    console.log(
      'This writes out the voice messages of the chats you save, so that you can read and search them. It happens on this Mac: a recording never leaves it, ' +
        'and what was said goes where the chat goes. It downloads a speech model of 550 MB once, from Hugging Face. It makes mistakes: sf whatsapp play <ref> plays the message itself.',
    );
    if (!(await sure('Go on?'))) die('cancelled');
    await download();
  }
  await writeOutHere(picked().filter((c) => !c.off));
  console.log('Voice messages are written out from now on, once WhatsApp has downloaded them.');
}

async function download() {
  const part = `${MODEL_FILE}.part`;
  const hash = createHash('sha1');
  try {
    const res = await fetch(MODEL.url);
    if (!res.ok) throw new Error(`the server said ${res.status}`);
    const size = Number(res.headers.get('content-length'));
    let had = 0;
    let shown = -1;
    await pipeline(Readable.fromWeb(res.body), async function* (chunks) {
      for await (const c of chunks) {
        hash.update(c);
        had += c.length;
        const percent = size ? Math.floor((had / size) * 100) : 0;
        if (percent !== shown) process.stdout.write(`\rDownloading the speech model: ${(shown = percent)}%`);
        yield c;
      }
    }, createWriteStream(part, { mode: 0o600 }));
    process.stdout.write('\n');
    if (hash.digest('hex') !== MODEL.sha1) throw new Error('what came is not the model it should be');
    renameSync(part, MODEL_FILE);
  } catch (err) {
    rmSync(part, { force: true });
    die(`Could not download the speech model: ${err.cause?.message ?? err.message}. Run sf whatsapp voice to try again.`);
  }
}

async function play(which) {
  const m = picked().flatMap((c) => read(c.jid)).find((x) => x.type === 3 && ref(x) && ref(x) === which);
  if (!m) die(`No voice message "${safe(which)}" in a saved chat. The ref is in the chat: [voice message 0:12, ref ...].`);
  if (!m.file || !existsSync(recording(m))) die("WhatsApp has not downloaded that one to this Mac. Open the chat there first.");
  await asWav(recording(m), (wav) => start('afplay', [wav])).catch((err) => die(`Could not play it: ${err.message.split('\n')[0]}`));
}

const [command, ...rest] = process.argv.slice(2);
const name = rest.join(' ');
if (command === '--help' || command === '-h') process.stdout.write(HELP);
else if (!DATA) die('This is an add-on: sf runs it. See docs/addons.md in session-foundry.');
else if (command === '--sessions') await sessions();
else if (command === undefined || command === '--json') list(command === '--json');
else if (command === 'play' && name) await play(name);
else if (command === 'voice' && (!name || name === 'off')) {
  if (!process.env.SF_PERSON) die('Only you can turn this on or off. Run it yourself, in a terminal: sf whatsapp voice');
  if (!name) await voiceOn();
  else {
    rmSync(MODEL_FILE, { force: true });
    console.log('Voice messages are only named from now on. What was written out stays.');
  }
} else if ((command !== 'add' && command !== 'rm') || !name.trim()) die(`usage: sf whatsapp [--json] | add <chat> | rm <chat> | voice [off] | play <ref>`);
// Other people's words: which of them are saved is for a person to say, never for an agent.
else if (!process.env.SF_PERSON) die(`Only you can choose which chats are saved. Run it yourself, in a terminal: sf whatsapp ${command} "${safe(name)}"`);
else if (command === 'add') await add(name);
else rm(name);
