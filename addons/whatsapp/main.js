// WhatsApp chats as sessions: an add-on for sf (docs/addons.md says what that is).
//
// WhatsApp's Mac app keeps every chat in a plain SQLite database. This reads it, read-only, with the sqlite3
// that macOS brings, and prints the chats the person picked. Nothing is picked until they do.
//
// What one side wrote in a row is one message, until the other side writes, half an hour passes or it gets
// long. The last one is printed only once it can no longer grow, so that what was printed does not change.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';

const HELP = `sf whatsapp: WhatsApp chats beside your sessions, read from WhatsApp's own Mac app

  sf whatsapp [--json]   the chats there are, and which of them are saved
  sf whatsapp add <chat> save this one, by its name: everything the app has of it, then what is new. It asks first
  sf whatsapp rm <chat>  bring it up to date no more. What was saved stays: sf rm <id> removes it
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

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function picked() {
  const removed = readJson(path.join(DATA, 'removed.json'));
  return readJson(PICKED).filter((c) => !removed.includes(c.id));
}

function pick(list) {
  writeFileSync(`${PICKED}.new`, JSON.stringify(list, null, 2), { mode: 0o600 });
  renameSync(`${PICKED}.new`, PICKED);
}

// ---- What sf reads: main.js --sessions ----

const MEDIA = { 1: '[photo]', 2: '[video]', 3: '[voice message]', 4: '[contact]', 5: '[location]', 8: '[document]', 11: '[GIF]', 15: '[sticker]', 46: '[poll]' };
/** Someone joined, a missed call, a deleted message. */
const NOTHING = [6, 10, 14];

function body(m) {
  if (NOTHING.includes(m.type)) return '';
  const said = (m.type in MEDIA && text(m.caption)) || text(m.text);
  return [MEDIA[m.type], said].filter(Boolean).join(' ');
}

function messages(rows, names, chat, now = Date.now()) {
  const out = [];
  for (const m of rows) {
    let said = body(m);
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
  if (!on.length) return;
  const all = chats();
  // As in the person's contacts, else as they call themselves.
  const names = new Map(query('select ZJID jid, ZPUSHNAME name from ZWAPROFILEPUSHNAME where ZJID is not null').map((r) => [r.jid, line(r.name)]).filter(([, n]) => n));
  for (const c of all) names.set(c.jid, names.has(c.jid) && c.name === stranger(c.jid) ? names.get(c.jid) : c.name);
  let gone = 0;
  for (const c of on) {
    if (!all.some((x) => x.jid === c.jid)) {
      gone++;
      continue;
    }
    const rows = query(`select m.ZISFROMME mine, m.ZMESSAGETYPE type, m.ZMESSAGEDATE at, m.ZTEXT text, i.ZTITLE caption, g.ZMEMBERJID member
      from ZWAMESSAGE m left join ZWAMEDIAITEM i on i.Z_PK = m.ZMEDIAITEM left join ZWAGROUPMEMBER g on g.Z_PK = m.ZGROUPMEMBER
      where m.ZCHATSESSION in (select Z_PK from ZWACHATSESSION where ZCONTACTJID = '${c.jid.replaceAll("'", "''")}') order by m.ZMESSAGEDATE, m.Z_PK`);
    const lines = [{ session: c.id, title: names.get(c.jid) }, ...messages(rows, names, c.jid)];
    // All of it out before the next chat is read.
    await new Promise((ok) => process.stdout.write(lines.map((l) => JSON.stringify(l) + '\n').join(''), ok));
  }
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

async function add(name) {
  const chat = find(chats(), name);
  const all = picked();
  const was = all.find((c) => c.jid === chat.jid);
  if (was && !was.off) die(`"${chat.name}" is saved already.`);
  console.log(
    `This saves all ${chat.messages} messages of "${chat.name}" that WhatsApp has on this Mac, and new ones as they come, about every half hour. ` +
      'They go where your sessions go: readable in your own Supabase project if this machine is signed in, without the secrets sf finds, and shown to no team. ' +
      `${chat.type === 1 ? 'The others in the group' : 'The other person'} wrote them too, and may not expect it. Photos and voice messages are only named. ` +
      'Messages set to disappear stay in sf. Add a chat on one Mac only, or you have it twice.',
  );
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const yes = await ask.question('Save it? [y/N] ');
  ask.close();
  if (!/^y(es)?$/i.test(yes.trim())) die('cancelled');
  pick([...all.filter((c) => c !== was), { id: was?.id ?? randomBytes(16).toString('hex'), jid: chat.jid }]);
  console.log('Saved. sf ls --all --agent whatsapp shows it, and sf search finds it once it is uploaded (sf sync does that now).');
}

function rm(name) {
  // By its name in WhatsApp, so one that left it is taken off with sf rm.
  const chat = find(chats(), name);
  const all = picked();
  const was = all.find((c) => c.jid === chat.jid && !c.off);
  if (!was) die(`"${chat.name}" is not saved.`);
  pick(all.map((c) => (c === was ? { ...c, off: true } : c)));
  console.log(`"${chat.name}" is not brought up to date any more. What was saved stays in sf until you remove it: sf ls --all --agent whatsapp, then sf rm <id>.`);
}

const [command, ...rest] = process.argv.slice(2);
const name = rest.join(' ');
if (command === '--help' || command === '-h') process.stdout.write(HELP);
else if (!DATA) die('This is an add-on: sf runs it. See docs/addons.md in session-foundry.');
else if (command === '--sessions') await sessions();
else if (command === undefined || command === '--json') list(command === '--json');
else if ((command !== 'add' && command !== 'rm') || !name.trim()) die(`usage: sf whatsapp [--json] | add <chat> | rm <chat>`);
// Other people's words: which of them are saved is for a person to say, never for an agent.
else if (!process.env.SF_PERSON) die(`Only you can choose which chats are saved. Run it yourself, in a terminal: sf whatsapp ${command} "${safe(name)}"`);
else if (command === 'add') await add(name);
else rm(name);
