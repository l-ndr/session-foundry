import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { parseClaude } from '../agents/claude.js';
import { parseCodex } from '../agents/codex.js';
import { SHELL_TOOL, type AgentName, type SfEvent } from '../model.js';
import { redact, REDACTION_FAILED } from '../sync/redact.js';
import { describeTool, oneLine } from '../util.js';
import type { LiveEvent } from './protocol.js';

/**
 * What sf attach shows of a session's work, read from its transcript as the
 * agent writes it: every command with its output, every edit with its diff,
 * plan and todo updates, and the replies between steps. The hooks and the
 * hosts report only turns, replies and approvals; the transcript has every
 * step, for any session (one sf hosts, a Claude background session, or one
 * opened by hand in a terminal), so the machine follows it while someone is
 * attached. The adapters' own parsers read the lines, so the agents' formats
 * stay in cli/src/agents. What comes out is redacted and encrypted like every
 * live event before it leaves the machine (service.ts).
 */

/** How much of a transcript's end is read for the turn in progress when someone attaches. */
const SNAPSHOT_BYTES = 512 * 1024;
/** At most this many steps of the turn in progress are sent on attach. */
const SNAPSHOT_STEPS = 40;
/** Caps that keep one event small: a diff or a full command, and a tool's output. */
export const DETAIL_MAX = 8000;
const OUTPUT_LINES = 20;
const OUTPUT_MAX = 4000;
/** Lines read per look, so a huge burst can't hold up the rest of the work. */
const READ_MAX = 4 * 1024 * 1024;

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch']);

function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}\n… (${text.length - head.length} more characters)`;
}

/** The last lines of a tool's output. */
export function outputTail(text: string): string {
  const lines = text.trimEnd().split('\n');
  const tail = lines.length > OUTPUT_LINES ? [`… (${lines.length - OUTPUT_LINES} lines before)`, ...lines.slice(-OUTPUT_LINES)] : lines;
  const out = tail.join('\n');
  return out.length > OUTPUT_MAX ? `…${out.slice(-OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, '')}` : out;
}

/** A plain line diff of an edit: the old text as removed lines, the new as added. */
function diff(oldText: string, newText: string): string {
  const minus = oldText ? oldText.split('\n').map((l) => `- ${l}`) : [];
  const plus = newText ? newText.split('\n').map((l) => `+ ${l}`) : [];
  return [...minus, ...plus].join('\n');
}

function editDetail(name: string, input: any): string | undefined {
  if (name === 'apply_patch') return typeof input === 'string' ? input : typeof input?.input === 'string' ? input.input : undefined;
  if (name === 'Write') return diff('', String(input?.content ?? ''));
  if (name === 'MultiEdit' && Array.isArray(input?.edits)) return input.edits.map((e: any) => diff(String(e?.old_string ?? ''), String(e?.new_string ?? ''))).join('\n…\n');
  if (name === 'NotebookEdit') return diff('', String(input?.new_source ?? ''));
  return diff(String(input?.old_string ?? ''), String(input?.new_string ?? ''));
}

/** Files an edit touches, for its headline: a patch names them in its own headers. */
function editTarget(name: string, input: any): string {
  if (name !== 'apply_patch') return String(input?.file_path ?? input?.notebook_path ?? input?.path ?? 'a file');
  const patch = typeof input === 'string' ? input : String(input?.input ?? '');
  const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
  return files.length ? files.join(', ') : 'files';
}

function todoDetail(input: any): string | undefined {
  const items: any[] = input?.todos ?? input?.plan ?? [];
  if (!Array.isArray(items) || !items.length) return undefined;
  const mark = (s: unknown) => (s === 'completed' ? '[x]' : s === 'in_progress' ? '[~]' : '[ ]');
  return items.map((t) => `${mark(t?.status)} ${String(t?.content ?? t?.step ?? '')}`).join('\n');
}

/** One step of the shared session format as a live event, or nothing for what attach doesn't show (reasoning). */
export function stepEvent(ev: SfEvent): LiveEvent | undefined {
  switch (ev.kind) {
    case 'message':
      return ev.text.trim() ? { k: 'say', who: ev.role === 'user' ? 'user' : 'agent', text: cap(ev.text, DETAIL_MAX) } : undefined;
    case 'tool_call': {
      const input = ev.input as any;
      if (ev.name === SHELL_TOOL) {
        const command = String(input?.command ?? '');
        const short = oneLine(command, 200);
        return { k: 'step', text: `$ ${short}`, ...(short !== command.trim() ? { detail: cap(command, DETAIL_MAX) } : {}) };
      }
      if (EDIT_TOOLS.has(ev.name)) {
        const d = editDetail(ev.name, input);
        return { k: 'step', text: `edit ${oneLine(editTarget(ev.name, input), 200)}`, ...(d ? { detail: cap(d, DETAIL_MAX) } : {}) };
      }
      if (ev.name === 'TodoWrite' || ev.name === 'update_plan') {
        const d = todoDetail(input);
        return { k: 'step', text: ev.name === 'TodoWrite' ? 'todo' : 'plan', ...(d ? { detail: cap(d, DETAIL_MAX) } : {}) };
      }
      return { k: 'step', text: oneLine(describeTool(ev.name, input), 220) };
    }
    case 'tool_result': {
      const text = outputTail(ev.output ?? '');
      return text.trim() || ev.isError ? { k: 'out', text: text || '(no output)', ...(ev.isError ? { error: true } : {}) } : undefined;
    }
    default:
      return undefined;
  }
}

function parse(agent: AgentName, lines: string[], live: boolean): SfEvent[] {
  const parsed: any[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      parsed.push(JSON.parse(l));
    } catch {
      /* a line still being written, or not JSON */
    }
  }
  return agent === 'claude' ? parseClaude(parsed, '', live).events : parseCodex(parsed).events;
}

function readRange(file: string, from: number, to: number): Buffer {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (!n) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

export class TranscriptFollower {
  private offset = 0;
  /** The end of a line the agent is still writing, as bytes: a read can end inside a character. */
  private partial: Buffer[] = [];
  private skipping = false;

  constructor(
    readonly agent: AgentName,
    readonly file: string,
    private readonly cwd?: string,
  ) {}

  // Keep incomplete UTF-8 as bytes. Large lines can span many reads, so
  // concatenate the pieces only when we have the whole record.
  private consume(bytes: Buffer, snapshot = false): SfEvent[] {
    this.offset += bytes.length;
    if (this.skipping) {
      const first = bytes.indexOf(10);
      if (first < 0) return [];
      bytes = bytes.subarray(first + 1);
      this.skipping = false;
    }
    const split = bytes.lastIndexOf(10) + 1;
    if (!split && !snapshot) {
      if (bytes.length) this.partial.push(bytes);
      return [];
    }
    const complete = Buffer.concat([...this.partial, bytes.subarray(0, split)]);
    this.partial = [];
    const rest = bytes.subarray(split);
    const lines = complete.toString('utf8').split('\n');
    if (rest.length) {
      this.partial.push(Buffer.from(rest));
      if (snapshot) {
        // A complete last record can also lack its final newline.
        const last = rest.toString('utf8');
        try {
          JSON.parse(last);
          lines.push(last);
          this.partial = [];
        } catch { /* the agent is still writing it */ }
      }
    }
    return parse(this.agent, lines, !snapshot);
  }

  private steps(events: SfEvent[]): LiveEvent[] {
    // Redacting the finished preview alone misses a secret split by a
    // headline, a diff prefix or a tool output cutoff.
    let clean: SfEvent[];
    try {
      clean = redact(events, { cwd: this.cwd });
    } catch {
      // The file cursor has advanced. Show the gap without exposing raw output
      // or holding later steps behind a record that might never redact.
      return [{ k: 'step', text: REDACTION_FAILED }];
    }
    return clean.map(stepEvent).filter((e): e is LiveEvent => Boolean(e));
  }

  private size(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  /**
   * The turn in progress (from the last message of yours on), and follows on
   * from the end of the file. Called once, when the first viewer attaches.
   */
  snapshot(): LiveEvent[] {
    const size = this.size();
    this.offset = Math.max(0, size - SNAPSHOT_BYTES - 1);
    this.partial = [];
    this.skipping = this.offset > 0;
    if (!size) return [];
    const events = this.consume(readRange(this.file, this.offset, size), true);
    const lastUser = events.map((e) => e.kind === 'message' && e.role === 'user').lastIndexOf(true);
    const turn = this.steps(events.slice(Math.max(lastUser, 0)));
    return turn.length > SNAPSHOT_STEPS ? [{ k: 'step', text: `… ${turn.length - SNAPSHOT_STEPS} earlier steps` }, ...turn.slice(-SNAPSHOT_STEPS)] : turn;
  }

  /** The steps written since the last look. */
  poll(): LiveEvent[] {
    const size = this.size();
    if (size < this.offset) {
      // Rewritten or replaced: carry on from its end.
      this.offset = size;
      this.partial = [];
      this.skipping = false;
      return [];
    }
    if (size === this.offset) return [];
    const to = Math.min(size, this.offset + READ_MAX);
    return this.steps(this.consume(readRange(this.file, this.offset, to)));
  }
}
