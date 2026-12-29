#!/usr/bin/env node
// Just enough of Claude Code's background sessions (claude --bg, agents,
// stop, attach) for the unit tests: each session is a detached process that runs the
// hooks from the settings it was started with, the way Claude Code does.
// A message containing RUN_TOOL asks for approval first (PermissionRequest);
// any other is answered "echo: <message>". The list of sessions lives in
// FAKE_BG_STATE; every call is logged to FAKE_AGENT_LOG. With FAKE_BG_PROJECTS,
// a folder, each session writes its transcript there.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const STATE = process.env.FAKE_BG_STATE;
const args = process.argv.slice(2);
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};
// A concurrent "agents" call must see either snapshot, never a truncated file.
const save = (list) => {
  const tmp = `${STATE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list));
  fs.renameSync(tmp, STATE);
};
// Every session changes the one list, so one at a time: else a session that ends its turn writes back a list without the one just started.
const change = (to) => {
  const lock = `${STATE}.lock`;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err; // EPERM: Windows, while it is being removed
      // Left by one that was stopped while it held it.
      if (Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 2000) fs.rmSync(lock, { recursive: true, force: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    save(to(load()));
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
};
const update = (id, patch) => change((list) => list.map((s) => (s.sessionId === id ? { ...s, ...patch } : s)));
if (args[0] !== '__session' && process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ bg: true, args, cwd: process.cwd() }) + '\n');

if (args[0] === '--help') {
  console.log('  --bg, --background   Start the session in the background\n  attach <id|name>     Open a background session');
} else if (args[0] === 'agents') {
  if (process.env.FAKE_BG_INVALID) {
    console.log(process.env.FAKE_BG_INVALID);
    process.exit(0);
  }
  const list = load().map(({ settings, ...s }) => s);
  // Another session was launched under the same name before the list refreshed.
  if (process.env.FAKE_BG_TWIN && list.length) list.push({ ...list[0], id: 'bbbbbbbb', sessionId: 'other' });
  console.log(JSON.stringify(list));
} else if (args[0] === 'attach') {
  // The session's screen, in the terminal sf gives it: its size, then each line typed; q leaves.
  if (!load().some((x) => x.id === args[1])) process.exit(1);
  process.stdout.write(`ATTACHED ${args[1]} ${process.stdout.columns}x${process.stdout.rows}\r\n`);
  process.stdout.on('resize', () => process.stdout.write(`SIZE ${process.stdout.columns}x${process.stdout.rows}\r\n`));
  process.stdin.setRawMode?.(false);
  process.stdin.on('data', (d) => {
    const line = String(d).trim();
    if (line === 'q') process.exit(0);
    process.stdout.write(`KEY:${line}\r\n`);
  });
} else if (args[0] === 'stop') {
  const s = load().find((x) => x.id === args[1]);
  if (s?.pid) {
    for (const h of (s.settings?.hooks?.SessionEnd ?? []).flatMap((g) => g.hooks)) {
      spawnSync(h.command, h.args ?? [], { input: JSON.stringify({ session_id: s.sessionId }), env: { ...process.env, ...(s.settings.env ?? {}) } });
    }
    try {
      process.kill(-s.pid, 'SIGTERM'); // its hooks too, as claude stop does
    } catch {
      /* gone */
    }
  }
  if (s) update(s.sessionId, { state: 'done', status: null, pid: null });
  console.log(`stopped ${args[1]}`);
} else if (args[0] === '--bg') {
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  // Without a prompt (sf attach) it opens idle.
  const prompt = /^(--|\{)/.test(args.at(-1)) || args.at(-1) === opt('--resume') ? undefined : args.at(-1);
  const resume = opt('--resume');
  const list = load();
  const known = resume && list.find((s) => s.id && s.sessionId === resume);
  if (known && (opt('--settings') || opt('--name'))) {
    console.error('note: flags with --resume of a background session start a copy');
    process.exit(3); // sf must never do this
  }
  // As Claude Code does while the session is running: a copy, with its settings. FAKE_BG_COPY: it was opened just now.
  const copy = known && (known.pid || process.env.FAKE_BG_COPY);
  const sessionId = copy ? randomUUID() : (resume ?? randomUUID());
  const s = copy ? { ...known, id: sessionId.slice(0, 8), sessionId } : known ?? { id: sessionId.slice(0, 8), sessionId, name: opt('--name'), cwd: process.cwd(), settings: JSON.parse(opt('--settings') ?? '{}') };
  // Started and listed in one step, so that the session finds itself in the list.
  change((now) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '__session', JSON.stringify({ sessionId, prompt, settings: s.settings })], { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env });
    child.unref();
    return [...now.filter((x) => x.sessionId !== sessionId), { ...s, pid: child.pid, state: 'working', status: 'busy' }];
  });
  console.log(process.env.FAKE_BG_TWIN ? `\x1b[32mbackgrounded · ${s.id}\x1b[0m` : `backgrounded · ${s.id}`);
} else if (args[0] === '__session') {
  const { sessionId, prompt, settings } = JSON.parse(args[1]);
  const env = { ...process.env, ...(settings.env ?? {}), CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: String(process.pid) };
  const handlers = (event) => (settings.hooks?.[event] ?? []).flatMap((g) => g.hooks);
  const input = (extra) => JSON.stringify({ session_id: sessionId, cwd: process.cwd(), ...extra });
  let busy = false;
  let last = null;
  const write = (entry) => {
    if (!process.env.FAKE_BG_PROJECTS) return;
    const uuid = randomUUID();
    fs.appendFileSync(`${process.env.FAKE_BG_PROJECTS}/${sessionId}.jsonl`, JSON.stringify({ parentUuid: last, uuid, sessionId, cwd: process.cwd(), timestamp: new Date().toISOString(), ...entry }) + '\n');
    last = uuid;
  };
  const run = (event, extra = {}) => {
    const outs = [];
    for (const h of handlers(event)) {
      if (h.asyncRewake) {
        const c = spawn(h.command, h.args ?? [], { env, stdio: ['pipe', 'ignore', 'pipe'] });
        let err = '';
        c.stderr.on('data', (d) => (err += d));
        c.stdin.end(input(extra));
        c.on('close', (code) => code === 2 && !busy && turn(err, true));
        continue;
      }
      const r = spawnSync(h.command, h.args ?? [], { input: input(extra), env, encoding: 'utf8' });
      if (r.stdout?.trim()) outs.push(JSON.parse(r.stdout));
    }
    return outs;
  };
  const turn = (text, woken) => {
    busy = true;
    update(sessionId, { state: 'working', status: 'busy' });
    let said = text;
    write({ type: 'user', message: { role: 'user', content: woken ? `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${text}\n</system-reminder>` : text } });
    if (!woken) {
      const ctx = run('UserPromptSubmit', { prompt: text }).map((o) => o.hookSpecificOutput?.additionalContext).filter(Boolean);
      if (ctx.length) said = ctx.join('\n');
      if (ctx.length) write({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ctx } });
    }
    // sf says who wrote the message before it, and what to do with it after (forAgent).
    const message = /^Message from [^\n]*\n\n([\s\S]*?)\n\nAct on it,/.exec(said)?.[1] ?? said;
    let reply = `echo: ${message}`;
    if (message.includes('RUN_TOOL')) {
      update(sessionId, { state: 'blocked', status: 'waiting', waitingFor: 'permission prompt' });
      const d = run('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, permission_suggestions: [] }).map((o) => o.hookSpecificOutput?.decision).find(Boolean);
      reply = d?.behavior === 'allow' ? 'tool ran: rm -rf build' : `tool refused: ${d?.message ?? 'no answer'}`;
      run('PostToolUse', { tool_name: 'Bash' });
    }
    write({ type: 'assistant', message: { role: 'assistant', id: randomUUID(), model: 'claude-test', content: [{ type: 'text', text: reply }] } });
    run('Stop', { last_assistant_message: reply });
    update(sessionId, { state: 'done', status: 'idle', waitingFor: null });
    busy = false;
  };
  run('SessionStart');
  if (prompt === undefined) update(sessionId, { status: 'idle' });
  else turn(prompt, false);
  setInterval(() => {}, 1 << 30); // idle, as a background session stays until it is stopped
}
