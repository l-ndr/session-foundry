import type { AgentName } from '../model.js';
import { runHook, type HookEvent } from './hook.js';

// Entry for the hooks that sf remote on adds to Claude Code and Codex:
//   node hook-main.js <claude|codex> <start|prompt|pre|tool|stop|end|wait|wake|perm|notify> <sf's state folder>
// Loads nothing but the hook itself, since it runs on every tool call. The
// state folder is the one sf used when it added the hook, which the agent's
// own environment may not say.
const [agent, event, state] = process.argv.slice(2) as [AgentName, HookEvent, string | undefined];
if (state) process.env.SF_STATE_DIR = state;
let raw = '';
try {
  for await (const chunk of process.stdin) raw += chunk;
  const r = await runHook(agent, event, JSON.parse(raw || '{}'));
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exitCode = r.code;
} catch {
  // Never get in the agent's way.
  process.exitCode = 0;
}
