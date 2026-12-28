import readline from 'node:readline';
import type { Entry } from './catalog.js';
import { dim, fit, sessionRows } from './render.js';

export type PickAction = { action: 'fork' | 'show' | 'rm'; entry: Entry } | { action: 'quit' };

/**
 * The picker as drawn: the sessions around the chosen one, and the keys. Each line is cut to the
 * terminal's width, so it takes one of its rows and the next drawing goes over all of it; a column
 * is left free, as some terminals move on once the last one is written.
 */
export function frame(entries: Entry[], index: number, o: { all: boolean; columns: number; rows: number; above: number }): string[] {
  const rows = Math.max(3, Math.min(entries.length, o.rows - 3, Math.max(8, o.rows - 3 - o.above)));
  const start = Math.min(Math.max(0, index - Math.floor(rows / 2)), Math.max(0, entries.length - rows));
  const visible = entries.slice(start, start + rows);
  const cut = (line: string) => fit(line, o.columns - 1);
  const body = visible.length
    ? sessionRows(visible, { showRepo: o.all, width: o.columns - 3 }).split('\n').map((l, i) => (start + i === index ? `\x1b[7m${cut(`> ${l}`)}\x1b[0m` : cut(`  ${l}`)))
    : [cut('  (no sessions here; press a for all repos)')];
  return [...body, dim(cut(`  ↑↓ move · enter fork · s show · d delete · a ${o.all ? 'this repo' : 'all repos'} · q quit`))];
}

/**
 * The `sf` picker: newest first, scoped to this repo. Arrows (or j/k) move,
 * Enter forks, s shows, d deletes, a toggles all repos, q quits. `above` is
 * how many lines were printed over it, to keep on the screen.
 */
export function pick(repoEntries: Entry[], allEntries: Entry[], above = 0): Promise<PickAction> {
  const input = process.stdin;
  const out = process.stdout;
  let all = repoEntries.length === 0;
  let index = 0;
  let drawn = 0;

  const list = () => (all ? allEntries : repoEntries);
  const draw = () => {
    const lines = frame(list(), index, { all, columns: out.columns ?? 100, rows: out.rows ?? 24, above });
    if (drawn) out.write(`\x1b[${drawn}A\x1b[0J`);
    out.write(lines.join('\n') + '\n');
    drawn = lines.length;
  };

  return new Promise((resolve) => {
    readline.emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    const done = (r: PickAction) => {
      input.setRawMode?.(false);
      input.pause();
      input.off('keypress', onKey);
      resolve(r);
    };
    const onKey = (_: string, key: readline.Key) => {
      const entries = list();
      const name = key?.name ?? _;
      if ((key?.ctrl && name === 'c') || name === 'q' || name === 'escape') return done({ action: 'quit' });
      if (name === 'up' || name === 'k') index = Math.max(0, index - 1);
      else if (name === 'down' || name === 'j') index = Math.min(entries.length - 1, index + 1);
      else if (name === 'a') {
        all = !all;
        index = 0;
      } else if (entries[index] && (name === 'return' || name === 'enter')) return done({ action: 'fork', entry: entries[index] });
      else if (entries[index] && name === 's') return done({ action: 'show', entry: entries[index] });
      else if (entries[index] && name === 'd') return done({ action: 'rm', entry: entries[index] });
      draw();
    };
    input.on('keypress', onKey);
    draw();
  });
}
