import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Message, SfEvent } from '../model.js';
import { makeStateDir, oneLine, sfStateDir, writeJson } from '../util.js';
import type { Reader } from './index.js';

/** WhatsApp chats, as the native program writes them to sf's state folder (cli/native/src/whatsapp.rs says how). */
const RAW_TEXT = 1000;

/** A chat the person chose (sf whatsapp add). */
interface Saved {
  /** The session's id: random, since WhatsApp's own is a phone number. */
  id: string;
  jid: string;
  /** No longer brought up to date. Kept, so that adding the chat again goes on in the same session. */
  off?: boolean;
}

const chosenFile = () => path.join(sfStateDir(), 'whatsapp.json');

export function saved(): Saved[] {
  let text;
  try {
    text = readFileSync(chosenFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return JSON.parse(text).chats;
}

export function save(chats: Saved[]) {
  makeStateDir();
  writeJson(chosenFile(), { chats }, true);
}

/** sf rm of a chat's session: it is not saved any more, and one added again is a new session. */
export function forgetChat(id: string) {
  const all = saved();
  if (all.some((c) => c.id === id)) save(all.filter((c) => c.id !== id));
}

const lines = (file: string): any[] => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function said(line: any): Message | undefined {
  if (line?.type !== 'message' || typeof line.text !== 'string') return undefined;
  return { role: line.role === 'user' ? 'user' : 'assistant', text: line.text, ts: line.timestamp };
}

export const whatsappReader: Reader = {
  files: (dir) => readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(dir, f)),
  info(file, account) {
    const [head, ...rest] = lines(file);
    const last = rest.at(-1);
    if (!last) return undefined;
    return {
      agent: 'whatsapp', nativeId: path.basename(file, '.jsonl'), account, path: file, title: head.title,
      createdAt: rest[0].timestamp, updatedAt: last.until, lastMessage: oneLine(String(last.text).split('\n').at(-1)!, RAW_TEXT), sizeBytes: statSync(file).size,
    };
  },
  read(file) {
    const events = lines(file).flatMap((l): SfEvent[] => {
      const m = said(l);
      return m ? [{ kind: 'message', ...m }] : [];
    });
    return { agent: 'whatsapp', nativeId: path.basename(file, '.jsonl'), events };
  },
  said,
};
