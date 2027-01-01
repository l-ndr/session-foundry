// The tools that need a machine of the user's: what each is called, takes and is
// for. sf mcp runs them where it is (cli/src/mcp.ts). An app that connects to a
// provider from elsewhere (the Claude app) has the ones in APP_TOOLS, once a
// machine let it in: the provider passes each call on, and that machine runs the same
// command (cli/src/remote/service.ts). Only what both have here, with no imports, since
// a provider's server and sf both load it.

export interface Input {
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
  /** Also for an app that a machine let in (APP_TOOLS). */
  app?: boolean;
}

const id: Input = { type: 'string', description: 'The session: its id from any other tool, or a short id from sf ls.' };
const agent: Input = { type: 'string', description: 'Which agent.', enum: ['claude', 'codex'] };
const request: Input = { type: 'string', description: 'The request you showed the user: waiting.request in inbox, status or replies. Refused if the session waits on something else by now.' };
const on: Input = { type: 'string', description: `The machine (default: this one). For another it returns once queued; replies has what came of it.` };
const REPLY = 'Returns once queued; replies has what came of it.';

/** The commands that need this machine, as tools. */
export const TOOLS: Record<string, Tool> = {
  accounts: {
    app: true,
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
    app: true,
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
    app: true,
    description: `Sends a message to a session on any machine; an idle one is resumed, a busy one reads it after its current step. A Claude cloud session (its claude.ai/code link, or machine web) takes it as no approval, and its answer is only at that link. ${REPLY}`,
    args: ['id', 'text'],
    input: {
      id,
      text: { type: 'string', description: 'The message.' },
      now: { type: 'boolean', description: 'Interrupt the turn it is in, like Esc; it then carries on with what it was doing.' },
      request: { type: 'string', description: "Only with the user's own answer to a question: the waiting.request of the one you showed them. Without it, a message answers no question." },
      as_user: { type: 'boolean', description: "Write as the user, so the session takes a yes as their approval. Only for a decision the user made; show them what the session asked first. Refused while it is at work." },
    },
    required: ['id', 'text'],
  },
  replies: {
    app: true,
    description: 'What came of the commands sent from this chat (send, new, approve, upgrade...): replies, approvals they wait on, errors. A finished one stays for an hour; new is true the first time.',
    input: { wait: { type: 'integer', description: 'Wait up to this many minutes for the next new one (default: answer at once).' } },
    readOnly: true,
  },
  inbox: {
    app: true,
    description:
      "What is going on, on every machine. needs: the sessions that need the user (approvals, questions, errors, finished turns), with exactly what each wants and its request id. active: the sessions at work, with the steps done of the agent's own plan, or its latest step, since when, and when it last moved. online false: that machine is off, so this is as it left it. One call covers every session: to watch them, call this again and again, not status for each.",
    input: { wait: { type: 'integer', description: 'Wait up to this many minutes for the next session that needs the user (new: true), or answer at once if one came to since you last looked (default: answer at once). To watch them, wait each time.' } },
    readOnly: true,
  },
  approve: {
    app: true,
    description: `Allows what a session is waiting on. Only when the user said so: show them the command it wants to run first. ${REPLY}`,
    args: ['id'],
    input: { id, request, always: { type: 'boolean', description: 'Allow it for the rest of the session; only if the user asked for that.' } },
    required: ['id', 'request'],
  },
  deny: {
    app: true,
    description: `Refuses what a session is waiting on. ${REPLY}`,
    args: ['id', 'why'],
    input: { id, request, why: { type: 'string', description: 'What to tell the agent.' } },
    required: ['id', 'request'],
  },
  stop: {
    app: true,
    description: `Interrupts a session's current turn. ${REPLY} With the message id that send, new or replies gave, it takes back that message instead, at once, if its machine hasn't picked it up (one that is offline, say): an error if it was too late, and a note when it may have started all the same.`,
    args: ['id'],
    input: { id: { type: 'string', description: 'The session, or the message to take back.' } },
    required: ['id'],
  },
  rm: {
    app: true,
    description: 'Trashes a local file for 7 days or hides a cloud session until restored. Only when the user asked for it.',
    args: ['id'],
    input: { id },
    required: ['id'],
    always: ['--yes'],
  },
  restore: {
    app: true,
    description: 'Brings a session back from the trash. Without an id it only lists what is there: local files and hidden cloud sessions.',
    args: ['id'],
    input: { id: { type: 'string', description: 'Its full id, as the list gives it.' } },
  },
  trust: {
    description:
      "Everything that has access to the user's sessions: machines (full), browsers and apps they let in (control: they act on sessions), tokens (read) and the recovery code, with who let each in and when it was last used. Only the user lets something in or removes it, in their own terminal: sf trust --help has the commands to give them.",
    input: {},
    readOnly: true,
  },
  upgrade: {
    description: `Updates sf on another machine. Only when the user asked for it. ${REPLY}`,
    input: { on: { type: 'string', description: 'The machine.' } },
    required: ['on'],
  },
  skills_save: {
    manager: true,
    description:
      'Saves a skill in the cloud, where the manager session reads it on any machine (never write skills into a local skill folder): a SKILL.md with frontmatter (name: lowercase-with-hyphens, description: when to use it) and the steps. To change one, read it with skills_show and give its version as base, so a save another session made meanwhile is not lost. Secrets are redacted before it goes up.',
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
    description: 'Brings a removed skill back. Without a name it only lists the removed ones.',
    args: ['name'],
    input: { name: { type: 'string', description: 'The skill name.' } },
  },
};

/**
 * What an app may ask of the machine that let it in: the user's sessions, not the machines or accounts
 * themselves. That machine holds it to this list too. None waits for the next event (wait): a request
 * from the web doesn't last for minutes.
 */
export const APP_TOOLS: Record<string, Tool> = Object.fromEntries(
  Object.entries(TOOLS).filter(([, t]) => t.app).map(([name, t]) => {
    const { wait, ...input } = t.input;
    return [name, { ...t, input }];
  }),
);

/** What a tool gave, as MCP has it. Only an object goes as structured content; a list is text. */
export function toolResult(out: unknown, isError?: boolean): object {
  const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
  const structured = out && typeof out === 'object' && !Array.isArray(out);
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: out } : {}), ...(isError && { isError }) };
}

/** A tool's failure goes back to the agent as a result it can read and act on. */
export const toolFailure = (err: unknown) => toolResult((err as Error).message, true);

/** How an agent runs the user's sessions, wherever it is. */
export const RUNNING =
  "To run the user's sessions from this chat: inbox answers \"what is going on\". Start there, and look again whenever the user comes back with a new message, since not every agent is told by itself. " +
  'Before approve or deny, show the user the machine and the exact text of what it wants, and pass its request id. A question is theirs to answer too: show it, and send their answer with its request id.';

// ---- What a SKILL.md must be, for sf skills save and sf-api alike ----

/** Claude Code's rule for skill names: lowercase letters, digits and hyphens, at most 64. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL = 256 * 1024;
/** sf's own skills come with sf; a saved one of the same name would hide or replace them. */
const RESERVED = new Set(['sf-control', 'sf-setup', 'sf-peers']);

/** The frontmatter fields sf needs, from a SKILL.md: name and description (one line, or a folded/literal block). */
export function parseSkill(text: string): { name?: string; description?: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?(\n|$)/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
    } else if (/^(['"]).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    out[kv[1]] = value;
  }
  return out;
}

/** Checks a SKILL.md and returns its name and description, or throws saying what to fix. */
export function checkSkill(text: string, name?: string): { name: string; description: string } {
  const fm = parseSkill(text);
  const n = name ?? fm.name;
  if (!n) throw new Error('A skill starts with frontmatter that names it:\n---\nname: my-skill\ndescription: When to use it.\n---');
  if (fm.name && name && fm.name !== name) throw new Error(`The frontmatter says name: ${fm.name}, not ${name}.`);
  if (!SKILL_NAME.test(n)) throw new Error(`"${n}" can't be a skill name: use lowercase letters, digits and hyphens, at most 64.`);
  if (RESERVED.has(n)) throw new Error(`${n} is one of sf's own skills; pick another name.`);
  if (!fm.description) throw new Error('Give the skill a description in its frontmatter (description: when to use it); agents pick skills by it.');
  if (fm.description.length > 1024) throw new Error('The description is longer than 1,024 characters.');
  if (new TextEncoder().encode(text).length > MAX_SKILL) throw new Error(`The skill is larger than ${MAX_SKILL / 1024} KB.`);
  return { name: n, description: fm.description };
}
