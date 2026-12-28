// The little Markdown agents write (headings, lists, code, tables), split into
// blocks for components/prose.tsx to draw. It makes data, never HTML, so
// nothing a transcript holds can run on the page.

export type Block =
  | { kind: 'p' | 'h' | 'code'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'table'; rows: string[][] };

const BULLET = /^\s*[-*+]\s+(.*)/;
const NUMBER = /^\s*\d+[.)]\s+(.*)/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export function blocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ kind: 'p', text: para.join('\n') }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      out.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const heading = /^#{1,6}\s+(.*)/.exec(line);
    if (heading) { flush(); out.push({ kind: 'h', text: heading[1] }); continue; }
    if (line.includes('|') && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      flush();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      out.push({ kind: 'table', rows });
      continue;
    }
    const kind = BULLET.test(line) ? 'ul' : NUMBER.test(line) ? 'ol' : null;
    if (kind) {
      flush();
      const item = (kind === 'ul' ? BULLET : NUMBER).exec(line)![1];
      const last = out.at(-1);
      if (last?.kind === kind && lines[i - 1]?.trim()) last.items.push(item);
      else out.push({ kind, items: [item] });
      continue;
    }
    // A line indented under a list item belongs to it.
    const last = out.at(-1);
    if (!para.length && /^\s{2,}/.test(line) && (last?.kind === 'ul' || last?.kind === 'ol') && lines[i - 1]?.trim()) {
      last.items[last.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    para.push(line);
  }
  flush();
  return out;
}

export type Span = { kind: 'text' | 'code' | 'b'; text: string };

// A link, `code` or **bold**, whichever starts first, so what looks like a link inside code stays code. A link does
// not follow a name or a bracket: there it is code written without its backticks, as in a[0](1). Its words may
// hold code and one pair of brackets, as a file named [id] has, and its address one pair of round ones.
const PART = /(?<![\w\])])!?\[((?:`[^`]+`|\[[^[\]`]*\]|[^[\]`])+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|`[^`]+`|\*\*[^*]+\*\*/g;

/**
 * `code` and **bold** inside a line. Nothing here is a link to press, so one shows as its words and, with
 * `addresses`, where it goes after them.
 */
export function spans(text: string, addresses = true): Span[] {
  const out: Span[] = [];
  const add = (kind: Span['kind'], t: string) => {
    const last = out.at(-1);
    if (kind === 'text' && last?.kind === 'text') last.text += t;
    else if (t) out.push({ kind, text: t });
  };
  const flat = (t: string) => spans(t, addresses).map((s) => s.text).join('');
  let at = 0;
  for (const m of text.matchAll(PART)) {
    add('text', text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) {
      for (const s of spans(m[1], addresses)) add(s.kind, s.text);
      if (addresses && m[2] !== flat(m[1])) add('text', ` (${m[2]})`);
    } else if (m[0].startsWith('`')) add('code', m[0].slice(1, -1));
    else add('b', flat(m[0].slice(2, -2)));
  }
  add('text', text.slice(at));
  return out;
}

/** The same as one plain line, for a preview in a list, where a link is only its words. */
export const plainLine = (text: string) => spans(text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*#{1,6}\s+/gm, '').replace(/^\s*[-*+]\s+/gm, '· ').replace(/:\s*· /g, ': '), false).map((s) => s.text).join('').replace(/\s+/g, ' ').trim();

/** The last sentences of a message, up to about `max` characters: an agent that waits asks at the end. */
export function ending(text: string, max = 150): string {
  const all = plainLine(text).split(/(?<=[.!?])\s+/);
  let from = all.length - 1;
  while (from > 0 && all.slice(from - 1).join(' ').length <= max) from--;
  return all.slice(from).join(' ');
}

/** What is said, and the question it ends in, when it ends in a short one. */
export function asked(text: string): { lead: string; ask: string } {
  const at = /[^.!?:\n]+\?["')\]]*\s*$/.exec(text);
  const ask = at?.[0].trim() ?? '';
  return ask.length > 8 && ask.length <= 180 ? { lead: text.slice(0, at!.index).trim(), ask } : { lead: text, ask: '' };
}
