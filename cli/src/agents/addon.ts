import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isSource, type Message, type SfEvent, type Source } from '../model.js';
import { oneLine, sfStateDir, writeJson } from '../util.js';
import type { Reader } from './index.js';

/** The sessions add-ons printed, as the native program keeps them in sf's state folder (cli/native/src/addons.rs says how). */
const RAW_TEXT = 1000;

/** An add-on's folder in sf's state: `data` is its own, `sessions` has its transcripts. */
export const addonHome = (name: string) => path.join(sfStateDir(), 'addons', name);

/** The names that have transcripts here, also of an add-on that is gone: its sessions stay until sf rm. */
export function addonsWithSessions(): string[] {
  const dir = path.join(sfStateDir(), 'addons');
  return existsSync(dir) ? readdirSync(dir).filter((n) => isSource(n) && existsSync(path.join(dir, n, 'sessions'))).sort() : [];
}

/** sf rm took a session away, or sf restore brought it back: the add-on goes on printing it, and sf leaves it out. */
export function setRemoved(name: string, id: string, removed: boolean) {
  const file = path.join(addonHome(name), 'data', 'removed.json');
  let ids: string[] = [];
  try {
    ids = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (ids.includes(id) === removed) return;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJson(file, removed ? [...ids, id] : ids.filter((x) => x !== id));
}

const lines = (file: string): any[] => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function said(line: any): Message | undefined {
  if (line?.type !== 'message' || typeof line.text !== 'string') return undefined;
  return { role: line.role === 'user' ? 'user' : 'assistant', text: line.text, ts: line.timestamp };
}

export function addonReader(agent: Source): Reader {
  return {
    files: (dir) => readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(dir, f)),
    info(file, account) {
      const [head, ...rest] = lines(file);
      const last = rest.at(-1);
      if (!last) return undefined;
      return {
        agent, nativeId: path.basename(file, '.jsonl'), account, path: file, title: head.title ?? undefined, cwd: head.cwd ?? undefined,
        createdAt: rest[0].timestamp, updatedAt: last.timestamp, lastMessage: oneLine(String(last.text).split('\n').at(-1)!, RAW_TEXT), sizeBytes: statSync(file).size,
      };
    },
    read(file) {
      const events = lines(file).flatMap((l): SfEvent[] => {
        const m = said(l);
        return m ? [{ kind: 'message', ...m }] : [];
      });
      return { agent, nativeId: path.basename(file, '.jsonl'), events };
    },
    said,
  };
}
