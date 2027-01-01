import { constants, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { readerOf } from './agents/index.js';
import { setRemoved } from './agents/addon.js';
import { isAgent, type SessionInfo } from './model.js';
import { makeStateDir, sayHere, sfStateDir, writeJson } from './util.js';

/**
 * `sf rm` moves a transcript into sf's trash instead of deleting it, with the
 * folder its agent keeps beside it: tool output and subagents' transcripts can
 * hold as much as the transcript does. So do the subagents' transcripts that its
 * agent keeps among the sessions (`parts`, as Codex does). `sf restore` moves all back. Anything
 * in the trash for over 7 days is purged, and so are transcripts read from the
 * cloud (pulled/ in engine.ts), after a day.
 */

export const TRASH_DAYS = 7;

interface TrashMeta {
  info: SessionInfo;
  id: string;
  trashedAt: string;
  /** Where its subagents' transcripts were; they are in PARTS, by file name. */
  parts?: string[];
}

/** One for this machine: what the page of a provider here deletes, sf restore brings back, and that provider's folder may be made anew. */
function trashDir() {
  return path.join(process.env.SF_LOCAL ?? sfStateDir(), 'trash');
}

/** Its name in a slot; no transcript has it. */
const FOLDER = 'folder';
const PARTS = 'parts';

function isFolder(dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** Moves a folder, also to another disk or into one that exists; no file there is replaced. */
function moveFolder(from: string, to: string) {
  try {
    if (!existsSync(to)) return renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }
  cpSync(from, to, { recursive: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
  rmSync(from, { recursive: true, force: true });
}

/** Moves a file, also to another disk. One that is there already is not replaced. */
function moveFile(from: string, to: string) {
  try {
    linkSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
    copyFileSync(from, to, constants.COPYFILE_EXCL);
  }
  unlinkSync(from);
}

export function trashSession(info: SessionInfo & { id: string }, parts: string[] = []): string {
  // Or the add-on's next run would bring it back.
  if (!isAgent(info.agent)) setRemoved(info.agent, info.nativeId, true);
  makeStateDir();
  mkdirSync(trashDir(), { recursive: true, mode: 0o700 });
  const slot = mkdtempSync(path.join(trashDir(), 'session-'));
  const target = path.join(slot, path.basename(info.path));
  const meta: TrashMeta = { info, id: info.id, trashedAt: new Date().toISOString(), ...(parts.length ? { parts } : {}) };
  // Record how to restore it before moving the only copy.
  try {
    writeJson(path.join(slot, 'meta.json'), meta, true);
    try {
      renameSync(info.path, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      copyFileSync(info.path, target, constants.COPYFILE_EXCL);
      unlinkSync(info.path);
    }
    const folder = readerOf(info.agent).folderOf?.(info.path);
    try {
      if (folder && folder !== info.path && isFolder(folder)) moveFolder(folder, path.join(slot, FOLDER));
    } catch (err) {
      // The session itself is in the trash, so this is said and not a failure.
      sayHere(`The rest of this session stays in ${folder}`, (err as Error).message);
    }
    if (parts.length) mkdirSync(path.join(slot, PARTS), { mode: 0o700 });
    for (const part of parts) {
      try {
        moveFile(part, path.join(slot, PARTS, path.basename(part)));
      } catch (err) {
        sayHere(`A subagent's transcript of this session stays at ${part}`, (err as Error).message);
      }
    }
    return slot;
  } catch (err) {
    if (!existsSync(target)) rmSync(slot, { recursive: true, force: true });
    throw err;
  }
}

export function listTrash(): (TrashMeta & { slot: string })[] {
  if (!existsSync(trashDir())) return [];
  const out: (TrashMeta & { slot: string })[] = [];
  for (const name of readdirSync(trashDir())) {
    const slot = path.join(trashDir(), name);
    try {
      const meta: TrashMeta = JSON.parse(readFileSync(path.join(slot, 'meta.json'), 'utf8'));
      if (existsSync(path.join(slot, path.basename(meta.info.path)))) out.push({ ...meta, slot });
    } catch {
      /* incomplete slot */
    }
  }
  return out.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
}

export function restoreSession(idOrPrefix: string): TrashMeta {
  if (!idOrPrefix.trim()) throw new Error('Which session? sf restore lists what is in the trash.');
  const q = idOrPrefix.toLowerCase();
  // A session trashed again after its agent wrote it anew: the newest of the two.
  const hits = listTrash()
    .filter((t) => t.id.startsWith(q) || t.info.nativeId.toLowerCase().startsWith(q))
    .filter((t, i, all) => all.findIndex((x) => x.info.path === t.info.path) === i);
  if (!hits.length) throw new Error(`Nothing in the trash matches "${idOrPrefix}". sf restore lists what is there.`);
  if (hits.length > 1) throw new Error(`"${idOrPrefix}" matches ${hits.length} trashed sessions; use more of the id.`);
  const t = hits[0];
  if (existsSync(t.info.path)) throw new Error(`${t.info.path} exists again; not overwriting it.`);
  const from = path.join(t.slot, path.basename(t.info.path));
  mkdirSync(path.dirname(t.info.path), { recursive: true, mode: 0o700 });
  // The agent may have recreated the transcript since the check above.
  // Both operations refuse to replace it, even if another restore is racing us.
  try {
    linkSync(from, t.info.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
    copyFileSync(from, t.info.path, constants.COPYFILE_EXCL);
  }
  if (!isAgent(t.info.agent)) setRemoved(t.info.agent, t.info.nativeId, false);
  // Should this fail, the slot stays, with the folder in it until it is purged.
  const folder = readerOf(t.info.agent).folderOf?.(t.info.path);
  if (folder && isFolder(path.join(t.slot, FOLDER))) moveFolder(path.join(t.slot, FOLDER), folder);
  for (const part of t.parts ?? []) {
    const kept = path.join(t.slot, PARTS, path.basename(part));
    if (!existsSync(kept) || existsSync(part)) continue;
    mkdirSync(path.dirname(part), { recursive: true, mode: 0o700 });
    moveFile(kept, part);
  }
  rmSync(t.slot, { recursive: true, force: true });
  return t;
}

export function purgeTrash(now = Date.now()): number {
  let n = 0;
  for (const t of listTrash()) {
    if (now - Date.parse(t.trashedAt) > TRASH_DAYS * 86400_000) {
      rmSync(t.slot, { recursive: true, force: true });
      n++;
    }
  }
  const pulled = path.join(sfStateDir(), 'pulled');
  for (const name of existsSync(pulled) ? readdirSync(pulled) : []) {
    const dir = path.join(pulled, name);
    if (now - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? now) > 86400_000) rmSync(dir, { recursive: true, force: true });
  }
  return n;
}
