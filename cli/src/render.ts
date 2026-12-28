import type { Entry } from './catalog.js';
import type { SfSession } from './model.js';
import { oneLine, relativeTime, stripControl, truncateMiddle } from './util.js';

const useColor = () => process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = wrap('2');
export const bold = wrap('1');
export const cyan = wrap('36');
export const yellow = wrap('33');
export const green = wrap('32');
export const red = wrap('31');

export function table(rows: string[][], widths?: number[]): string {
  if (!rows.length) return '';
  const w = widths ?? rows[0].map((_, i) => Math.max(...rows.map((r) => visible(r[i] ?? '').length)));
  return rows
    .map((r) => r.map((c, i) => (i === r.length - 1 ? c : c + ' '.repeat(Math.max(0, w[i] - visible(c).length)))).join('  '))
    .join('\n');
}

function visible(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

/** A line cut to `max` characters as shown, with its colours and where they end. */
export function fit(line: string, max: number): string {
  let room = Math.max(0, max);
  return line
    .split(/(\x1b\[[0-9;]*m)/)
    .map((part) => {
      if (part.startsWith('\x1b[')) return part;
      // Without half of an emoji the cut goes through.
      const kept = part.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
      room -= kept.length;
      return kept;
    })
    .join('');
}

export function sessionRows(entries: Entry[], opts: { showRepo: boolean; width?: number }): string {
  const width = opts.width ?? process.stdout.columns ?? 120;
  const showState = entries.some((e) => e.state && e.state !== 'idle');
  const rows = entries.map((e) => {
    const where = opts.showRepo && e.cwd ? shortPath(stripControl(e.cwd)) : '';
    return [
      cyan(e.id),
      // A team member's session shows whose it is instead of their account's name.
      stripControl(e.owner ? `${e.agent}/${e.owner}` : `${e.agent}/${e.account}`),
      dim(relativeTime(e.updatedAt).padStart(7)),
      ...(showState ? [stateLabel(e.state)] : []),
      ...(opts.showRepo ? [where] : []),
      stripControl(e.title ?? ''),
    ];
  });
  const fixed = rows.length ? rows[0].slice(0, -1).map((_, i) => Math.max(...rows.map((r) => visible(r[i]).length))) : [];
  const room = Math.max(20, width - fixed.reduce((a, b) => a + b + 2, 0));
  for (const r of rows) r[r.length - 1] = oneLine(r[r.length - 1], room);
  return table(rows, [...fixed, 0]);
}

/** running, waiting for you, error; nothing for idle. */
export function stateLabel(state: string | undefined): string {
  if (state === 'waiting') return yellow('waiting for you');
  if (state === 'running') return green('running');
  if (state === 'error') return yellow('error');
  return '';
}

export function shortPath(p: string): string {
  const home = (process.env.HOME || process.env.USERPROFILE || '').replace(/[\\/]+$/, '');
  // The home folder itself or what is in it, not a folder beside it whose name starts the same.
  const s = home && p.startsWith(home) && /^([\\/]|$)/.test(p.slice(home.length)) ? '~' + p.slice(home.length) : p;
  return s.length > 32 ? '…' + s.slice(-31) : s;
}

/** What a session says can hold anything a tool printed, or a teammate wrote: never the terminal's own codes. */
export function renderTranscript(e: Entry, s: SfSession, opts: { full?: boolean } = {}): string {
  const out: string[] = [];
  const clip = (text: string, max: number) => truncateMiddle(stripControl(text), max);
  const line = (text: string, max: number) => oneLine(stripControl(text), max);
  out.push(bold(stripControl(`${e.id}  ${e.agent}/${e.account}  ${e.title ?? ''}`)));
  out.push(dim(stripControl([e.cwd, e.gitBranch && `branch ${e.gitBranch}`, e.updatedAt && `updated ${relativeTime(e.updatedAt)}`, e.path].filter(Boolean).join(' · '))));
  out.push('');
  const max = opts.full ? Infinity : 1500;
  for (const ev of s.events) {
    switch (ev.kind) {
      case 'message':
        out.push(ev.role === 'user' ? green('▶ you') : cyan('◀ ' + s.agent));
        out.push(clip(ev.text, max), '');
        break;
      case 'reasoning':
        if (opts.full) out.push(dim('… thinking'), dim(clip(ev.text, max)), '');
        break;
      case 'tool_call': {
        const input = ev.name === 'shell' ? `$ ${(ev.input as any)?.command ?? ''}` : `${ev.name} ${line(JSON.stringify(ev.input ?? ''), 160)}`;
        out.push(yellow(`  ⚙ ${line(input, opts.full ? 10_000 : 160)}`));
        break;
      }
      case 'tool_result':
        if (opts.full) out.push(dim(clip(ev.output, max).replace(/^/gm, '    ')));
        else if (ev.isError) out.push(dim(`    ✗ ${line(ev.output, 140)}`));
        break;
    }
  }
  return out.join('\n');
}
