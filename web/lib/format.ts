// Small display helpers shared by the dashboard pages.

import type { Progress } from './sf';

/** As a sentence starts; a name such as v2.1 or a.ts stays as it is. */
export const upper = (s: string) => (/^\p{L}+(\P{L}?\s|$)/u.test(s) ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** A session's name. A word in it that a secret variable also holds was taken out before upload (sf's redactor), and shows as dots. */
export const titleOf = (s: { title?: string | null }) => s.title?.replace(/\[REDACTED:\w+\]/g, '•••') || 'Untitled session';

/** What sf says of a session whose turn is over while something it started still runs, before the name of that (waits_on in cli/native/src/progress.rs). */
const LEFT_RUNNING = /^waiting for /;

/** app_now and app_session send the plan itself. Derive the same labels for dashboard and session pages. */
export function progressOf(progress?: Progress | null) {
  const plan = progress?.plan;
  const count = plan?.length ? `${plan.filter((p) => p.state === 'done').length} of ${plan.length}` : undefined;
  const said = plan?.find((p) => p.state === 'doing')?.text ?? progress?.last ?? 'Working';
  // Codex runs what it writes with a tool of this name, which says nothing to a person.
  const step = said === 'exec' ? 'Running a command' : upper(said.replace(LEFT_RUNNING, ''));
  return { plan, count, step };
}

/** What a machine did with a message (service.ts in sf), in a few words. `soft`: it can't stand for the person's approval, because the session was at work, or is open in a terminal. */
export function toldOf(says = ''): { text: string; soft?: 'work' | 'terminal' } {
  const kind = says.split(':')[0];
  const text = kind === 'held' ? 'Held until whoever has it open leaves'
    : kind === 'queued' ? 'It reads this when its next turn starts'
      : kind === 'delivered' && /is working/.test(says) ? 'Delivered, it reads this after its current step'
        : 'Delivered';
  return { text, soft: !/never as the user's approval/.test(says) ? undefined : /is working/.test(says) ? 'work' : 'terminal' };
}

/** sf's session states (sf_sessions.state) as the dashboard groups them. */
export type Group = 'you' | 'work' | 'background' | 'done';

const STATES: Record<string, { label: string; group: Group }> = {
  waiting: { label: 'Needs you', group: 'you' },
  error: { label: 'Stopped on an error', group: 'you' },
  running: { label: 'Working', group: 'work' },
  idle: { label: 'Done', group: 'done' },
};

export function stateOf({ state, progress }: { state: string | null; progress?: Progress | null }): { label: string; group: Group } {
  if (state === 'running' && LEFT_RUNNING.test(progress?.last ?? '')) return { label: 'In the background', group: 'background' };
  return STATES[state ?? ''] ?? { label: 'Done', group: 'done' };
}

export const AGENTS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };
/** What an add-on brought, such as a chat between people: sf only reads it. */
export const fromAddon = (s: { agent: string }) => !Object.hasOwn(AGENTS, s.agent);
export const agentName = (a: string) => (Object.hasOwn(AGENTS, a) ? AGENTS[a] : a.charAt(0).toUpperCase() + a.slice(1));

/** "just now", "4 min ago", "3 h ago", "yesterday", "12 Dec". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** The last part of a folder, which is what people call the repo. */
export const repoOf = (folder: string | null | undefined) => (folder ? folder.split(/[\\/]/).filter(Boolean).pop() ?? folder : '');

export const projectName = (p: { key: string; name?: string | null; claude: boolean }) => (p.claude ? titleOf({ title: p.name ?? 'Claude project' }) : p.key);
export const projectAt = (key: string) => `/app/projects/${encodeURIComponent(key)}`;

/** "3.1 KB", "12 MB". */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Keep a copied path or id one argument, even if it contains shell syntax. */
export const shellWord = (s: string) => /^[\w./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/** Only the full cloud id identifies the same session on every machine. */
export function attachCommand(s: { id: string; attach: string | null; owner?: string | null }): string {
  return s.attach && !s.owner ? `sf attach ${shellWord(s.id)}` : '';
}

export const PLATFORMS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
