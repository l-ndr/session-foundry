import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { save, saved } from './agents/whatsapp.js';
import { die, printJson } from './cli/common.js';
import { confirm } from './prompt.js';
import { dim, table } from './render.js';
import { chatId } from './remote/replies.js';
import { connect } from './sync/connect.js';
import { NEEDS_NATIVE, nativeCheck } from './sync/daemon.js';
import { NEEDS_SETUP_CHATS, projectBehind } from './sync/supabase.js';
import { relativeTime, sfStateDir, stripControl as safe } from './util.js';

/**
 * sf whatsapp: which WhatsApp chats sf saves as sessions. None until a person picks one, since other people
 * wrote in them. The native program reads them (cli/native/src/whatsapp.rs); this keeps the choice.
 */

/** As the native program lists it. */
interface Chat {
  jid: string;
  name: string;
  group: boolean;
  messages: number;
  updatedAt?: string;
}

/** The chats WhatsApp has here, and why the saved ones could not be brought up to date, if so. */
function look(): { chats: Chat[]; problem?: string | null } | { error: string } {
  const bin = nativeCheck();
  if (!bin) return { error: NEEDS_NATIVE };
  const r = spawnSync(bin, ['--whatsapp', sfStateDir()], { encoding: 'utf8', maxBuffer: 1 << 28 });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { error: r.stderr?.trim() || r.error?.message || 'sf-check could not list the chats' };
  }
}

/** For sf doctor: nothing while no chat is saved. */
export function chatsProblem(): { saved: number; problem?: string } {
  const on = saved().filter((c) => !c.off).length;
  if (!on) return { saved: 0 };
  const l = look();
  return { saved: on, problem: 'error' in l ? l.error : (l.problem ?? undefined) };
}

function find(chats: Chat[], name: string): Chat {
  const q = name.trim().toLowerCase();
  const exact = chats.filter((c) => c.name.toLowerCase() === q);
  const hits = exact.length ? exact : chats.filter((c) => c.name.toLowerCase().includes(q));
  if (!hits.length) die(`No WhatsApp chat called "${safe(name)}". sf whatsapp lists them.`);
  if (exact.length > 1) die(`${exact.length} chats are called "${safe(name)}". Give one of them another name in WhatsApp first.`);
  if (hits.length > 1) die(`"${safe(name)}" matches ${hits.length} chats: ${hits.slice(0, 5).map((c) => safe(c.name)).join(', ')}. Give the whole name.`);
  return hits[0];
}

const people = (c: Chat) => (c.group ? 'group' : 'person');

export async function whatsappCommand(sub: string | undefined, name: string, json?: boolean) {
  if (sub !== undefined && sub !== 'add' && sub !== 'rm') die('usage: sf whatsapp [add|rm <chat>]');
  if (sub && !name.trim()) die(`usage: sf whatsapp ${sub} <chat>   (its name, from sf whatsapp)`);
  // Other people's words: which of them are saved is for a person to say, never for an agent.
  if (sub && (!process.stdin.isTTY || chatId())) die(`Only you can choose which chats are saved. Run it yourself, in a terminal: sf whatsapp ${sub} "${safe(name)}"`);
  const l = look();
  if ('error' in l) die(l.error);
  const all = saved();
  const of = (c: Chat) => all.find((s) => s.jid === c.jid);

  if (!sub) {
    const rows = l.chats.map((c) => ({ name: c.name, kind: people(c), messages: c.messages, updatedAt: c.updatedAt ?? null, saved: Boolean(of(c) && !of(c)!.off) }));
    if (json) return printJson(rows);
    if (l.problem) process.stderr.write(`sf: ${safe(l.problem)}\n`);
    if (!rows.length) return void process.stdout.write('WhatsApp has no chats on this Mac.\n');
    process.stdout.write(table(rows.map((c) => [c.saved ? 'saved' : '', c.kind, `${c.messages} messages`, c.updatedAt ? relativeTime(c.updatedAt) : '', safe(c.name)])) + '\n');
    return void process.stdout.write(dim('sf whatsapp add <chat> saves one as a session. Until then sf keeps nothing of it.\n'));
  }

  const chat = find(l.chats, name);
  const was = of(chat);
  if (sub === 'rm') {
    if (!was || was.off) die(`"${safe(chat.name)}" is not saved.`);
    save(all.map((s) => (s === was ? { ...s, off: true } : s)));
    return void process.stdout.write(`"${safe(chat.name)}" is not brought up to date any more. What was saved stays in sf until you remove it: sf ls --all --agent whatsapp, then sf rm <id>.\n`);
  }

  if (was && !was.off) die(`"${safe(chat.name)}" is saved already.`);
  const conn = connect();
  if (conn && (await projectBehind(conn.sb, NEEDS_SETUP_CHATS))) die('Your Supabase project is older than WhatsApp chats in sf need. Run sf-setup, once on any machine, then this again.');
  process.stdout.write(
    `This saves all ${chat.messages} messages of "${safe(chat.name)}" that WhatsApp has on this Mac, and new ones as they come, about every half hour. ` +
      `${conn ? 'They go to your Supabase project like any session: readable there, without the secrets sf finds, and shown to no team. ' : 'They stay on this Mac until you sign in (sf login). '}` +
      `${chat.group ? 'The others in the group' : 'The other person'} wrote them too, and may not expect it. Photos and voice messages are only named. ` +
      'Messages set to disappear stay in sf. Add a chat on one Mac only, or you have it twice.\n',
  );
  if (!(await confirm('Save it?'))) die('cancelled');
  save([...all.filter((s) => s !== was), { id: was?.id ?? randomBytes(16).toString('hex'), jid: chat.jid }]);
  const after = look();
  const problem = 'error' in after ? after.error : after.problem;
  if (problem) die(problem);
  process.stdout.write(`Saved. sf ls --all --agent whatsapp shows it, sf search finds it${conn ? ' once it is uploaded (sf sync does that now)' : ''}.\n`);
}
