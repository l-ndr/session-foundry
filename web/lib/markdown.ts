// The little Markdown agents write (headings, lists, code, tables), split into
// blocks for components/prose.tsx to draw. It makes data, never HTML, so
// nothing a transcript holds can run on the page.

export type Block =
  | { kind: 'p' | 'h' | 'code'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'hr' };

const BULLET = /^\s*[-*+]\s+(.*)/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const NUMBER = /^\s*\d+[.)]\s+(.*)/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export function blocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ kind: 'p', text: para.join('\n') }); para = []; };
  // What a skill or a note says of itself before its text.
  const head = lines[0] === '---' && /^[\w-]+:/.test(lines[1] ?? '') ? lines.indexOf('---', 1) : -1;
  if (head > 0) out.push({ kind: 'code', text: lines.splice(0, head + 1).slice(1, -1).join('\n') });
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
    if (RULE.test(line)) { flush(); out.push({ kind: 'hr' }); continue; }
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

/** href: where it goes when pressed. Only an https address does, so nothing a transcript holds can run on the page. */
export type Span = { kind: 'text' | 'code' | 'b'; text: string; href?: string };

// A link, `code` or **bold**, whichever starts first, so what looks like a link inside code stays code. A link does
// not follow a name or a bracket: there it is code written without its backticks, as in a[0](1). Its words may
// hold code and one pair of brackets, as a file named [id] has, and its address one pair of round ones.
const PART = /(?<![\w\])])!?\[((?:`[^`]+`|\[[^[\]`]*\]|[^[\]`])+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|`[^`]+`|\*\*[^*]+\*\*|\bhttps:\/\/[^\s<>`*"]+/g;
const WEB = /^https:\/\/[^/\s]/;
/** Words that name a site. In a link to some other address they would mislead, so that address is shown too. */
const SITE = /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)*\.[a-z]{2,}(\/\S*)?$/i;
/** What ends the sentence, or closes a bracket opened before the address, is no part of it. */
const trimmed = (url: string) => {
  let open = url.split('(').length - url.split(')').length; // less than 0: more are closed than were opened
  let end = url.length;
  for (; /[.,;:!?'\]})]/.test(url[end - 1]); end--) if (url[end - 1] === ')' && open++ >= 0) break;
  return url.slice(0, end);
};

/**
 * `code`, **bold** and links inside a line. A link to the web is there to press; any other, such as one to a file
 * in the repository, goes nowhere from here, so with `addresses` its address stands after its words.
 */
export function spans(text: string, addresses = true): Span[] {
  const out: Span[] = [];
  const add = (kind: Span['kind'], t: string, href?: string) => {
    const last = out.at(-1);
    if (kind !== 'code' && last?.kind === kind && last.href === href) last.text += t;
    else if (t) out.push({ kind, text: t, ...(href && { href }) });
  };
  const flat = (t: string) => spans(t, addresses).map((s) => s.text).join('');
  let at = 0;
  for (const m of text.matchAll(PART)) {
    add('text', text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) {
      const words = flat(m[1]);
      const href = addresses && WEB.test(m[2]) ? m[2] : undefined;
      for (const s of spans(m[1], false)) add(s.kind, s.text, href);
      if (addresses && m[2] !== words && (!href || SITE.test(words))) add('text', ` (${m[2]})`);
    } else if (m[0].startsWith('https://')) {
      const url = trimmed(m[0]);
      add('text', url, addresses ? url : undefined);
      add('text', m[0].slice(url.length));
    } else if (m[0].startsWith('`')) add('code', m[0].slice(1, -1));
    else for (const s of spans(m[0].slice(2, -2), addresses)) add('b', s.text, s.href);
  }
  add('text', text.slice(at));
  return out;
}

/** The same as one plain line, for a preview in a list, where a link is only its words. */
export const plainLine = (text: string) => spans(text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*#{1,6}\s+/gm, '').replace(/^\s*[-*+]\s+/gm, '· '), false).map((s) => s.text).join('').replace(/\s+/g, ' ').replaceAll(': · ', ': ').trim();

/**
 * A search's snippet cut at the words looked for, which are every second part; it starts at `from`, near the first. A
 * snippet may begin or end inside **bold** or `code`, so what is left of their marks goes.
 */
export function found(snippet: string, find: string): { from: number; parts: string[] } {
  const text = snippet.replace(/\*\*|`/g, '');
  const words = find.match(/[\p{L}\p{N}_]+/gu)?.toSorted((a, b) => b.length - a.length);
  if (!words) return { from: 0, parts: [text] };
  const is = new RegExp(`(?<![\\p{L}\\p{N}_])(${words.join('|')})`, 'giu');
  const at = text.search(is);
  const from = at > 80 ? text.indexOf(' ', at - 60) + 1 : 0;
  return { from, parts: text.slice(from).split(is) };
}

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
