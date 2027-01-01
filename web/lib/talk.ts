// A session's page as one conversation: what was typed and the last replies (sf_messages), and between them what
// the agent said and did on the way there (sf_steps), as its own console shows it.

import type { Message, Step } from './sf';

export type Entry =
  | { kind: 'said'; key: string; role: string | null; text: string; ts: string | null; from?: string }
  | { kind: 'did'; key: string; ts: string | null; tools: { tool: string; on: string }[] };

// Said at the end of a message that sf brought and its person did not type (asTurn in cli/src/remote/terminal.ts, passedOn in cli/src/agents/claude.ts).
const SENT = /\n\n\(Sent with Session Foundry \(sf\) by ([^\n]+?)\.(?: It is a request, [^\n]*)?\)\s*$/;

/** A message without sf's note of who sent it, and who that was: undefined for one the person wrote. */
export function sender(text: string): { text: string; from?: string } {
  const m = SENT.exec(text);
  if (!m) return { text };
  const machine = /on their machine "([^"]+)"$/.exec(m[1])?.[1];
  return { text: text.slice(0, m.index), from: machine ? `Another agent, on ${machine}` : m[1].replace(/^your user's teammate /, '') };
}

/** Claude Code marks what was pasted into a prompt with tags of its own, which its console doesn't show. */
const typed = (text: string) => text.replace(/<\/?pasted_content(?: id="[^"]*")?>\n?/g, '');

export function conversation(messages: Message[], steps: Step[] = []): Entry[] {
  const time = (ts: string | null) => (ts ? Date.parse(ts) : NaN);
  // A turn's last reply is among its steps too.
  const replies = new Set(messages.filter((m) => m.role !== 'user').map((m) => `${m.seq >> 1} ${m.ts}`));
  const said = messages.map((m): Entry => ({ kind: 'said', key: `m${m.seq}`, role: m.role, ts: m.ts, ...(m.role === 'user' ? sender(typed(m.text)) : { text: m.text }) }));
  const between = steps.filter((s) => s.tool !== undefined || !replies.has(`${s.turn} ${s.ts}`)).map((s, i): Entry => {
    const key = `${s.turn}-${s.ts ?? i}`;
    return s.tool !== undefined ? { kind: 'did', key: `${key}-d`, ts: s.ts, tools: [{ tool: s.tool, on: s.on ?? '' }] } : { kind: 'said', key, role: 'assistant', text: s.text ?? '', ts: s.ts };
  });
  const out: Entry[] = [];
  const used = new Set<string>();
  // A sort keeps the order of what has the same time, or none: a message goes before the steps it asked for.
  for (const e of [...said, ...between].sort((a, b) => time(a.ts) - time(b.ts) || 0)) {
    const last = out.at(-1);
    if (e.kind === 'did' && last?.kind === 'did') last.tools.push(...e.tools);
    else {
      while (used.has(e.key)) e.key += '+'; // calls made at once have one time
      used.add(e.key);
      out.push(e);
    }
  }
  return out;
}

const KINDS: [RegExp, (n: number) => string][] = [
  [/^(shell|Bash|PowerShell|exec_command|exec)$/, (n) => `ran ${n === 1 ? 'a command' : `${n} commands`}`],
  [/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/, (n) => `made ${n === 1 ? 'an edit' : `${n} edits`}`],
  [/^(Read|Grep|Glob|WebSearch|WebFetch|web_search|view_image)$/, (n) => `looked at ${n === 1 ? 'one thing' : `${n} things`}`],
  [/^(Agent|Task|spawn_agent)$/, (n) => `started ${n === 1 ? 'a subagent' : `${n} subagents`}`],
  [/^subagent$/, (n) => `heard from ${n === 1 ? 'a subagent' : `subagents ${n} times`}`],
  [/./, (n) => `used ${n === 1 ? 'a tool' : `${n} tools`}`],
];

/** "Ran 5 commands, made 2 edits". */
export function didLine(tools: { tool: string }[]): string {
  const counts = KINDS.map(() => 0);
  for (const t of tools) counts[Math.max(0, KINDS.findIndex(([is]) => is.test(t.tool)))]++;
  const line = KINDS.flatMap(([, say], i) => (counts[i] ? [say(counts[i])] : [])).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** One call, as a line: the command itself, or the tool and what it was given. */
export const toolLine = ({ tool, on }: { tool: string; on: string }) =>
  KINDS[0][0].test(tool) && on ? on : `${tool.replace(/^mcp__/, '').replaceAll('__', ' ').replaceAll('_', ' ')}${on ? ` ${on}` : ''}`;
