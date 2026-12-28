/**
 * `sf mcp`: an MCP server over stdio for agents on this machine
 * (claude mcp add sf -- sf mcp). One command, one tool: every tool has its
 * command's name (sf skills show is skills_show) and takes that command's
 * arguments and flags (a long flag's dashes are underscores); cli/test/commands.test.ts
 * checks it. The tools that only read what is in the cloud live in the sf-api
 * Edge Function (setup/supabase/functions/sf-api); this passes each JSON-RPC line to
 * it with this machine's sign-in and writes the answer back. The ones in TOOLS
 * need the machine: remote commands are signed by its device key and encrypted
 * with the content key, and what a session says is decrypted with it. Each
 * runs the command itself, with --json, so a tool can't do more, or anything
 * else, than the command does.
 *
 * Commands with no tool: the ones for a person at a terminal (sf, fork,
 * attach), and the ones that set up this machine or decide who has access
 * (login, sync, daemon, remote, tokens, permission...).
 *
 * `sf mcp --manager` is for the manager session alone: it talks to
 * sf-api/mcp/manager, which adds the skill tools and the saved skills' names
 * to its instructions, and only then are the skill tools that write added
 * here. Other sessions never see the skills.
 *
 * `sf mcp --local` is the same on a running sf local, in place of a Supabase
 * project: this computer's sessions alone, with no account (localTools).
 *
 * Replies and alerts reach the chat by themselves where its agent can take
 * them, both extensions of MCP 2026-07-28 (mcp-push.ts): a command to another
 * machine answers as a task that ends with its reply, and the event
 * session.needs_you says when a session comes to need the user. The older
 * versions, and agents with neither, ask with replies and inbox.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Events, Tasks, type Need } from './mcp-push.js';
import { type Supabase } from './sync/supabase.js';
import { cliFile } from './util.js';

interface Input {
  type: 'string' | 'integer' | 'boolean';
  description: string;
  enum?: string[];
}
export interface Tool {
  description: string;
  /** The command's arguments, in order; every other input is a flag. */
  args?: string[];
  input: Record<string, Input>;
  required?: string[];
  /** Flags the tool always gives: what a person would be asked, the agent's own permission prompt asks. */
  always?: string[];
  /** An input that goes to the command on stdin, and what the command line has for it: an argument, or a flag. */
  stdin?: { input: string; as: string };
  /** It changes nothing, so a client may run it without asking. */
  readOnly?: boolean;
  manager?: boolean;
}

const id: Input = { type: 'string', description: 'The session: its id from any other tool, or a short id from sf ls.' };
const agent: Input = { type: 'string', description: 'Which agent.', enum: ['claude', 'codex'] };
const request: Input = { type: 'string', description: 'The request you showed the user: waiting.request in inbox, status or replies. Refused if the session waits on something else by now.' };
const on: Input = { type: 'string', description: `The machine (default: this one). For another it returns once queued; replies has what came of it.` };
const REPLY = 'Returns once queued; replies has what came of it.';

/** The commands that need this machine, as tools. */
export const TOOLS: Record<string, Tool> = {
  accounts: {
    description: "Every machine's Claude Code and Codex accounts, and whether each is signed in, as each machine last reported.",
    input: {},
    always: ['--all'],
    readOnly: true,
  },
  accounts_add: {
    description: `Makes a new agent account on another machine and starts its sign-in there. ${REPLY} The link in it is for the user to open. Only when the user asked for it.`,
    args: ['agent', 'name'],
    input: { agent, name: { type: 'string', description: 'The new account name.' }, on: { type: 'string', description: 'The machine.' } },
    required: ['agent', 'name', 'on'],
  },
  accounts_login: {
    description: `Starts the sign-in of an agent account on another machine. ${REPLY} The link in it is for the user to open. Claude's page then shows them a code: call this again with it to finish.`,
    args: ['agent', 'name'],
    input: {
      agent,
      name: { type: 'string', description: 'The account (default: the default one).' },
      on: { type: 'string', description: 'The machine.' },
      code: { type: 'string', description: 'Only to finish a Claude sign-in that waits: the code the user got from its page.' },
    },
    required: ['agent', 'on'],
    stdin: { input: 'code', as: '--code' },
  },
  accounts_rename: {
    description: 'Changes the name sf calls an agent account by.',
    args: ['agent', 'from', 'to'],
    input: { agent, from: { type: 'string', description: 'Its name now.' }, to: { type: 'string', description: 'The new name.' }, on },
    required: ['agent', 'from', 'to'],
  },
  accounts_rm: {
    description: "Takes an agent account off sf's list: its sessions are no longer listed or uploaded there. Its folder, sign-in and sessions stay. Only when the user asked for it.",
    args: ['agent', 'name'],
    input: { agent, name: { type: 'string', description: 'The account.' }, on },
    required: ['agent', 'name'],
  },
  new: {
    description: `Starts a session on a machine. ${REPLY} On a busy machine nothing starts: the answer has state "busy" and less busy machines to suggest to the user.`,
    args: ['agent', 'prompt'],
    input: {
      agent,
      prompt: { type: 'string', description: "What to do. It must stand alone: the session can't see this conversation." },
      on: { type: 'string', description: 'The machine.' },
      dir: { type: 'string', description: 'The folder there: a path, or the name of a folder that has sessions there.' },
      name: { type: 'string', description: 'Its title, after its topic: three to six words, such as "Fix Safari export button".' },
      account: { type: 'string', description: "One of that machine's accounts (default: the default one)." },
      yes: { type: 'boolean', description: 'Start it on a busy machine anyway, once the user said so.' },
    },
    required: ['agent', 'prompt', 'on', 'dir'],
  },
  send: {
    description: `Sends a message to a session on any machine; an idle one is resumed, a busy one reads it after its current step. ${REPLY}`,
    args: ['id', 'text'],
    input: {
      id,
      text: { type: 'string', description: 'The message.' },
      now: { type: 'boolean', description: 'Interrupt the turn it is in, like Esc; it then carries on with what it was doing.' },
      request: { type: 'string', description: "Only with the user's own answer to a question: the waiting.request of the one you showed them. Without it, a message answers no question." },
    },
    required: ['id', 'text'],
  },
  replies: {
    description: 'What came of the commands sent from this chat (send, new, approve, upgrade...): replies, approvals they wait on, errors. A finished one stays for an hour; new is true the first time.',
    input: { wait: { type: 'integer', description: 'Wait up to this many minutes for the next new one (default: answer at once).' } },
    readOnly: true,
  },
  unsend: {
    description: "Takes back a command sent from this chat (send, new, approve...) that its machine hasn't picked up: one that is offline, say. An error if it was too late; a note says when it may have started all the same.",
    args: ['message'],
    input: { message: { type: 'string', description: 'The message id that send, new or replies gave.' } },
    required: ['message'],
  },
  inbox: {
    description:
      "What is going on, on every machine. needs: the sessions that need the user (approvals, questions, errors, finished turns), with exactly what each wants and its request id. active: the sessions at work, with the steps done of the agent's own plan, or its latest step, since when, and when it last moved. online false: that machine is off, so this is as it left it. One call covers every session: to watch them, call this with wait, again and again, not status for each.",
    input: { wait: { type: 'integer', description: 'Wait up to this many minutes for the next session that needs the user (new: true), or answer at once if one came to since you last looked (default: answer at once).' } },
    readOnly: true,
  },
  approve: {
    description: `Allows what a session is waiting on. Only when the user said so: show them the command it wants to run first. ${REPLY}`,
    args: ['id'],
    input: { id, request, always: { type: 'boolean', description: 'Allow it for the rest of the session; only if the user asked for that.' } },
    required: ['id', 'request'],
  },
  deny: {
    description: `Refuses what a session is waiting on. ${REPLY}`,
    args: ['id', 'why'],
    input: { id, request, why: { type: 'string', description: 'What to tell the agent.' } },
    required: ['id', 'request'],
  },
  stop: { description: `Interrupts a session's current turn. ${REPLY}`, args: ['id'], input: { id }, required: ['id'] },
  rm: {
    description: 'Trashes a local file for 7 days or hides a cloud session until restored. Only when the user asked for it.',
    args: ['id'],
    input: { id },
    required: ['id'],
    always: ['--yes'],
  },
  restore: {
    description: 'Restores a local file or unhides a cloud session using its full id from trash.',
    args: ['id'],
    input: { id: { type: 'string', description: 'Its id, as trash gives it.' } },
    required: ['id'],
  },
  trash: { description: "Local trash and your hidden cloud sessions.", input: {}, readOnly: true },
  upgrade: {
    description: `Updates sf on another machine. Only when the user asked for it. ${REPLY}`,
    input: { on: { type: 'string', description: 'The machine.' } },
    required: ['on'],
  },
  skills_save: {
    manager: true,
    description:
      'Saves a skill in Supabase, where the manager session reads it on any machine (never write skills into a local skill folder): a SKILL.md with frontmatter (name: lowercase-with-hyphens, description: when to use it) and the steps. To change one, read it with skills_show and give its version as base, so a save another session made meanwhile is not lost. Secrets are redacted before it goes up.',
    input: {
      text: { type: 'string', description: 'The whole SKILL.md, starting with its --- frontmatter.' },
      base: { type: 'integer', description: 'The version you read and changed (from skills_show); 0 for a new skill. Leave out to overwrite.' },
    },
    required: ['text'],
    stdin: { input: 'text', as: '-' },
  },
  skills_rm: {
    manager: true,
    description: 'Removes a saved skill; skills_restore brings it back.',
    args: ['name'],
    input: { name: { type: 'string', description: 'The skill name.' } },
    required: ['name'],
  },
  skills_restore: {
    manager: true,
    description: 'Brings a removed skill back.',
    args: ['name'],
    input: { name: { type: 'string', description: 'The skill name.' } },
    required: ['name'],
  },
};

/** The tools under sf local (sf mcp --local), where there is one machine: none for looking after others, and new starts here. */
export function localTools(machine: string): Record<string, Tool> {
  const { accounts, accounts_add, accounts_login, accounts_rename, accounts_rm, upgrade, ...tools } = TOOLS;
  const { on, ...input } = tools.new.input;
  tools.new = { ...tools.new, input, required: tools.new.required!.filter((k) => k !== 'on'), always: [`--on=${machine}`] };
  return tools;
}

/** The command line of a tool call, or an error the agent can act on. */
export function commandLine(name: string, given: Record<string, unknown>, tools = TOOLS): { argv: string[]; stdin?: string } {
  const tool = tools[name];
  for (const k of Object.keys(given)) if (!Object.hasOwn(tool.input, k)) throw new Error(`${name} takes no ${k}. It takes: ${Object.keys(tool.input).join(', ') || 'nothing'}.`);
  const has = (k: string) => given[k] !== undefined && given[k] !== null && given[k] !== '';
  for (const k of tool.required ?? []) if (!has(k)) throw new Error(`${k} is required.`);
  const flags: string[] = [];
  const args: string[] = [];
  let stdin: string | undefined;
  for (const [k, f] of Object.entries(tool.input)) {
    if (!has(k)) continue;
    const v = given[k];
    if (f.type === 'integer' ? !Number.isInteger(v) : typeof v !== f.type) throw new Error(`${k} must be ${f.type === 'integer' ? 'a whole number' : f.type === 'boolean' ? 'true or false' : 'text'}.`);
    if (f.enum && !f.enum.includes(String(v))) throw new Error(`${k} must be one of: ${f.enum.join(', ')}.`);
    // Waiting no minutes is answering at once, which the command does without --wait and refuses with --wait=0.
    if (k === 'wait' && v === 0) continue;
    if (tool.stdin?.input === k) {
      stdin = String(v);
      (tool.stdin.as.startsWith('--') ? flags : args).push(tool.stdin.as);
    }
    else if (tool.args?.includes(k)) args[tool.args.indexOf(k)] = String(v);
    // One word, so a value that starts with a dash is still a value.
    else if (f.type !== 'boolean') flags.push(`--${k.replaceAll('_', '-')}=${v}`);
    else if (v) flags.push(`--${k.replaceAll('_', '-')}`);
  }
  // After --, a message that starts with a dash is text, not a flag.
  return { argv: [...name.split('_'), '--json', ...(tool.always ?? []), ...flags, '--', ...args], stdin };
}

/** Runs sf itself: what it printed as JSON (or its text), or throws with its reason. */
export function runCommand(argv: string[], stdin = ''): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliFile(), ...argv], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.stdin.on('error', () => undefined); // it may exit without reading
    child.stdin.end(stdin);
    child.on('error', reject);
    child.on('close', (code) => {
      // An answer in JSON is an answer whatever the exit code: a busy machine exits 3, a refused message 1.
      try {
        return resolve(JSON.parse(out));
      } catch {
        /* not JSON */
      }
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim().replace(/^sf: /, '') || out.trim() || `sf ${argv[0]} failed`));
    });
  });
}

/** What a command printed, as a tool's result. */
export function toolResult(out: unknown, isError?: boolean): object {
  const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
  // MCP takes only an object as structured content; a list goes as text.
  const structured = out && typeof out === 'object' && !Array.isArray(out);
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: out } : {}), ...(isError && { isError }) };
}

/** The version of MCP with no handshake: every request says its version and what the client can do. */
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const META = 'io.modelcontextprotocol/';

/** What the chat needs to know to run the others, after what sf-api says of the tools. */
const CHAT =
  "To run the user's sessions from this chat: inbox answers \"what is going on\". Start there, and look again whenever the user comes back with a new message, since not every agent is told by itself. " +
  'Before approve or deny, show the user the machine and the exact text of what it wants, and pass its request id. A question is theirs to answer too: show it, and send their answer with its request id. ' +
  'send, new, approve, deny, stop and upgrade return at once; the reply comes as the result of the task where your client takes tasks, else ask replies. ' +
  'When the user wants to hear as soon as a session needs them, subscribe to session.needs_you where your client takes MCP events, else call inbox with wait, and again after each answer. ' +
  'Never call status in a loop: one inbox covers every session, and each look counts against a monthly limit.';

const LOCAL = 'This is sf local: the sessions of this computer alone, with nothing in the cloud. A session open in a terminal can be read, not written to; the others can. ';

export interface BridgeOptions {
  manager?: boolean;
  /** Under sf local: the name of this machine, the one there is. */
  local?: string;
  input?: NodeJS.ReadableStream;
  write?: (s: string) => void;
  /** The id in Supabase of a session, by the short id sf shows it under here. sf-api would have to read every session to find it. */
  cloudIdOf?: (short: string) => string | undefined;
  /** Calls back each time a session comes to need the user, until the signal ends it. */
  watch?: (event: (n: Need) => void, signal: AbortSignal) => Promise<void>;
  /** For tests: the shortest time between an event stream's heartbeats. */
  heartbeatMs?: number;
}

export function mcpBridge(sb: Pick<Supabase, 'invoke'>, run: (argv: string[], stdin?: string) => Promise<unknown> = runCommand, opts: BridgeOptions = {}): Promise<void> {
  const { input = process.stdin, write = (s: string) => void process.stdout.write(s + '\n') } = opts;
  const fn = opts.manager ? 'sf-api/mcp/manager' : 'sf-api/mcp';
  const local = Object.fromEntries(Object.entries(opts.local ? localTools(opts.local) : TOOLS).filter(([, t]) => opts.manager || !t.manager));
  const chat = opts.local ? LOCAL + CHAT : CHAT;
  const send = (msg: object) => write(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const tasks = new Tasks(run);
  const events = new Events(opts.watch, send, opts.heartbeatMs);

  /** Runs a tool of this machine. `asTask`: the client takes a task for what answers later. */
  const call = async (name: string, given: Record<string, unknown>, asTask: boolean): Promise<object> => {
    try {
      const { argv, stdin } = commandLine(name, given, local);
      const out: any = await run(argv, stdin);
      if (asTask && out?.state === 'sent' && typeof out.message === 'string') return tasks.start(out.message, out.expect?.text);
      return toolResult(out);
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
    }
  };

  const answer = async (msg: any): Promise<object | undefined> => {
    const { _meta: meta, ...params } = msg.params ?? {};
    const version = meta?.[`${META}protocolVersion`];
    if (version === undefined) return older(msg);
    const fail = (code: number, message: string, data?: object) => ({ id: msg.id, error: { code, message, ...(data && { data }) } });
    const reply = (result: object) => ({ id: msg.id, result: { resultType: 'complete', ...result } });
    if (version !== MODERN) return fail(-32022, `Unsupported protocol version ${version}`, { supported: [MODERN], requested: version });
    if (msg.method === 'server/discover') {
      // The instructions, with the manager's skills in them, are sf-api's.
      const hello: any = await sb.invoke(fn, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY, capabilities: {} } });
      if (!hello?.result) return fail(-32603, hello?.error?.message ?? 'sf-api did not answer');
      return reply({
        supportedVersions: [MODERN],
        capabilities: { tools: {}, extensions: { [`${META}tasks`]: {}, ...(opts.watch && { [`${META}events`]: {} }) } },
        instructions: `${hello.result.instructions}\n\n${chat}`,
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { [`${META}serverInfo`]: hello.result.serverInfo },
      });
    }
    try {
      if (msg.method?.startsWith('tasks/')) return reply(tasks.handle(msg.method, params));
      if (msg.method?.startsWith('events/')) {
        const out = events.handle(msg.method, params, msg.id);
        return out && reply(out);
      }
    } catch (err) {
      return fail((err as { code?: number }).code ?? -32603, (err as Error).message);
    }
    if (msg.method === 'tools/call' && Object.hasOwn(local, String(params.name))) {
      const extensions = meta[`${META}clientCapabilities`]?.extensions ?? {};
      return reply(await call(params.name, params.arguments ?? {}, `${META}tasks` in extensions));
    }
    const out: any = await older({ ...msg, params });
    if (!out?.result) return out;
    return reply({ ...out.result, ...(msg.method === 'tools/list' && { ttlMs: 3600_000, cacheScope: 'private' }) });
  };

  /** The versions with a handshake: this machine's tools here, the rest from sf-api. */
  const older = async (msg: any): Promise<object | undefined> => {
    if (msg.method === 'tools/call' && Object.hasOwn(local, String(msg.params?.name))) return { id: msg.id, result: await call(msg.params.name, msg.params.arguments ?? {}, false) };
    const id = msg.method === 'tools/call' ? msg.params?.arguments?.id : undefined;
    const cloud = typeof id === 'string' ? opts.cloudIdOf?.(id.trim().toLowerCase()) : undefined;
    if (cloud) msg = { ...msg, params: { ...msg.params, arguments: { ...msg.params.arguments, id: cloud } } };
    const out: any = await sb.invoke(fn, msg);
    if (msg.method === 'initialize' && out?.result) out.result.instructions = `${out.result.instructions}\n\n${chat}`;
    if (msg.method === 'tools/list' && out?.result?.tools) {
      out.result.tools.push(
        ...Object.entries(local).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: { type: 'object', properties: t.input, required: t.required ?? [] },
          ...(t.readOnly && { annotations: { readOnlyHint: true } }),
        })),
      );
    }
    return out;
  };

  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return send({ id: null, error: { code: -32600, message: 'Not a request' } });
    if (msg.method === 'notifications/cancelled') return events.cancel(msg.params?.requestId);
    // Requests run side by side; answers carry their id, so their order doesn't matter.
    const p: Promise<void> = answer(msg)
      .then(
        (out) => void (out && send(out)),
        (err) => void (msg.id !== undefined && send({ id: msg.id, error: { code: -32603, message: (err as Error).message } })),
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  });
  return new Promise((done) =>
    lines.on('close', () => {
      events.close();
      tasks.close();
      void Promise.all(pending).then(() => done());
    }),
  );
}
