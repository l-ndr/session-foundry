/**
 * The command reference: OVERVIEW (what sf --help prints), HELP (every
 * command in full, cut up by sf <command> --help), the flags each command
 * takes (COMMAND_FLAGS, SUBCOMMAND_FLAGS, OPTIONS) and commandHelp, which cuts one command's
 * lines out of HELP for sf <command> --help. cli/test/help.test.ts checks that
 * every command has an entry naming every flag it takes.
 */
import { TRASH_DAYS } from './trash.js';

export const VERSION = '0.7.2';

/** What sf --help prints: every command in one line, on one screen. */
export const OVERVIEW = `sf: every session on every machine, in one place: Claude Code, Codex and what add-ons bring

Find, start and remove sessions:
  sf                      what needs you, what is running, and a list to pick a session from
  sf ls                   list sessions (--all: every repo and machine)
  sf search <text>        find sessions by what was said ("in quotes": those exact words)
  sf show [id]            read a session
  sf status [id]          where one session stands, without interrupting it
  sf files [id]           documents sessions wrote
  sf new <agent>          start a session, here or on another machine (--on)
  sf fork [id]            start a new session from an old one, in any agent or account
  sf rm <id>              move a session to the trash
  sf restore [id]         bring it back; alone, list the trash

Work with running sessions, on any machine:
  sf inbox                what needs you and what is running
  sf send <id> "text"     message a session
  sf replies              what came of what you sent
  sf approve|deny <id>    answer what a session asks to run
  sf stop <id>            interrupt a session, or take back a message not picked up yet
  sf attach <id>          sit at a session

This machine:
  sf setup                set up a provider, where your sessions sync to, or --provider local: your
                          sessions as a web page on this computer only, with no account
  sf login <address>      join a provider, and start syncing. No address yet? Run sf setup first
  sf logout               leave, and undo everything sf set up here
  sf remote on|off        let your other machines and your agents use sf here, or not
  sf sync                 upload now; on|off for the background
  sf upgrade              update sf, here or everywhere (--all), and repair it
  sf doctor               what works, and what is left to do
  sf addons               programs that bring in other sessions, such as WhatsApp chats

Across your machines:
  sf machines             your machines and how busy they are; rename this one
  sf accounts             Claude Code and Codex accounts
  sf trust                who has access: machines, browsers, apps, tokens
  sf team                 people you share sessions with

For agents:
  sf mcp                  sf as tools for an agent
  sf skills               procedures your manager session keeps

sf <command> --help explains one with all its flags; sf --version says which sf this is. Ids are
short (k3f9); leaving out [id] means the latest session in this repo. Commands that read take
--json, and nothing waits for another machine unless you pass --wait.
`;

/** The reference: each command's lines are what sf <command> --help prints. */
const HELP = `
Find and read sessions:
  sf                          what needs you and what is running, then a list to pick a session from
  sf ls [--all] [--on <machine>] [--agent codex] [--account work] [-n 20] [--json]
                              list this repository's sessions on this machine, newest first.
                              --all: every repository and machine. --on: one machine's
  sf search <text> [--on <machine>] [--agent codex] [--account work] [-n 20] [--json]
                              find sessions on every machine by what was said, by keywords and
                              meaning, best first, with the message that matched. "In quotes": exactly
                              these words (or, -word work too). The text: 1,000 characters at most
       [--local]              look through this machine's whole transcripts instead, tool output too;
                              every word must be there, newest first
  sf show [id] [--full] [--json]
                              print a session: your messages and the agent's replies. --full: every
                              step (from another machine, long output is shortened, unless its whole
                              transcript is in the cloud)
  sf status [id] [--json]     where one session stands: its state, your last message, its last reply,
                              how far its plan is, how old that is, and how soon a message would
                              reach it. Never interrupts the session
  sf files [id] [-n 30] [--json]
                              documents sessions wrote, such as specs and reports: the latest from
                              every session, or with an id that session's
  sf files <id> <path> [--json]
                              print one of them (a path, or the end of one, as sf files lists it)

Start and remove sessions:
  sf new <agent> [--account work] [--name "topic"] ["prompt"] [-y]
                              start a Claude Code or Codex session in this folder. --name titles it
                              (Codex here: use /rename in the session). On a busy machine it asks
                              first; -y skips that
  sf new <agent> --on <machine> --dir <folder there> "prompt" [--wait <minutes>] [--json]
                              start it on another machine, and return at once: sf replies has the
                              answer and the session's id. The folder: a path, or the name of one that
                              has sessions there. On a busy machine it starts nothing, suggests others
                              and exits 3 (--json: "state": "busy" and "suggest"), unless you add -y
  sf fork [id] ["prompt"] [--agent codex] [--account work] [--handoff] [--print] [-y]
                              start a new session here from an old one, with its history, under the
                              same agent and account or others. The original never changes (sf send and
                              sf attach carry on in it). One from another machine comes from the
                              cloud, so that machine can be off.
                              --handoff: start with a summary instead of the history. --print: only
                              print the command, for a POSIX shell (on Windows, Git Bash). -y: yes to
                              sending the history to another agent, which is asked once
  sf rm <id> [-y] [--json]    move a session to the trash for ${TRASH_DAYS} days, or hide one that is only in the
                              cloud. Stop a running one first (sf stop). -y skips the question
  sf restore [id] [--json]    bring a session back. Without an id: list what is in the trash

Work with running sessions, on any machine:
  sf inbox [--json]           what needs you (approvals, questions, errors, finished turns) and what is
                              running, on every machine, with the steps done of each agent's own plan;
                              each machine reports once a minute
       [--follow]             only what needs you, and keep going: a line each time a session comes to
                              need you, for an agent to watch (--json: one JSON object a line)
       [--wait <minutes>]     wait for the next session that needs you, then show both; at once if one
                              came to since this chat last looked (--json: "new")
  sf send <id> "text" [--wait <minutes>] [--json]
                              message a session. An idle one starts again on its machine; a busy one
                              reads it after its current step
       [--now]                interrupt the turn it is in first, like Esc; it then carries on with what
                              it was doing
       [--request <request>]  answer the question you were shown, by its id (sf status, sf replies):
                              how an agent passes on the user's own answer. Refused if the session waits
                              on something else by now
       [--as-user]            as your own word, so a "yes" approves what a Claude session asked for, also
                              when an agent sends it. Refused while the session is at work. One idle in
                              a terminal closes there and goes on in the background
       [--account <name>]     a Claude cloud session (its claude.ai/code link, or its id here) gets the
                              message through this Claude account (without it: the usual one). It
                              takes messages only: no --now, --request, --as-user or --wait
  sf replies [--json]         what came of what you sent from this chat or terminal. A finished one
                              stays listed for an hour (--json: "new" is false once it was shown).
                              Exits 1 when a new one failed
       [--wait <minutes>]     wait for the next new one
  sf approve <id> [--always] [--request <request>] [--wait <minutes>] [--json]
                              allow what a session is waiting to do. --always: for the rest of that
                              session, what the request lists as "--always allows". --request: only the
                              request you were shown, by the id that sf inbox, status and replies --json
                              give; agents and programs must give it. If that machine could not redact
                              the request, its daemon.log says why
  sf deny <id> ["why"] [--request <request>] [--wait <minutes>] [--json]
                              refuse it, and tell the agent why if you like (--request as above)
  sf stop <id> [--wait <minutes>] [--json]
                              interrupt a session's current turn. With a message's id from sf replies:
                              take back that message, if its machine hasn't picked it up
  sf attach <id>              sit at a session's own screen, live, on whichever machine it runs; Ctrl-]
                              leaves it running, and so does not using it for 5 minutes. A Claude
                              session idle in a terminal there moves to the background for it, if you
                              say yes. Where there is no such screen (Windows, or a session at work in
                              a terminal or an editor), sf's view of it: replies and what needs you
                              (Ctrl-O shows every step; y/a/n answer an approval; Esc or /stop
                              interrupts; /now <text>; Ctrl-D leaves). For a person at a terminal

  send, new --on, approve, deny and stop return at once; sf replies says what came of them.
  With --json they print the outcome, with how soon the session should have it ("expect").
  --wait <minutes> waits for the outcome instead.

This machine:
  sf setup --provider <name, package or folder> [its own flags]
                              set up a provider, or bring it up to date: sf installs its package with
                              npm, asks before it runs a new version, and gives it the rest of the line
                              (--help shows what it takes). A short name is one of sf's own, listed in
                              docs/providers.md, and runs only if sf's repository built it. Anyone
                              else's goes by its package's full name, or its folder. For a person at a
                              terminal
       --provider local       this computer's sessions as a web page, where you can also start, answer,
                              stop and delete them. It needs no account and sends nothing anywhere: a
                              database and the page run here, in about 600 MB of memory, until Ctrl-C.
                              The first time takes a minute or two, and downloads the page's parts with
                              npm. PORT=5000 in front of it chooses the port. For an agent:
                              sf mcp --local
  sf login <address> [--email <you>]
                              join this machine: sessionfoundry.ai, or the address that
                              sf setup printed. It asks for a one-time code, from sf trust machine on a
                              machine that is in, from the website's Add a machine page, or from sf setup,
                              and whether your other machines and your agents may use sf here. Then it
                              starts background sync and lists what is left to do. The first machine shows
                              a recovery code to save; after that, only a code from sf trust machine works
                              without it. --email, or Enter in place of a code, signs in with an emailed
                              code, at a provider of your own
       [--web <address>]      instead, on a machine that is in: print a link that signs you in to the web
                              app on this computer, once (npm start in web/ does this for you)
  sf logout                   leave: stop background sync, turn remote control off, take sf's skill and
                              hooks out of Claude Code and Codex, sign out and delete this machine's
                              keys. Your history stays in the cloud
  sf remote [--json]          whether your other machines and your agents may use sf here, and which
                              team's members this machine lets in
  sf remote on|off            allow it, or not. On adds sf's skill to Claude Code and Codex, so that they
                              can run sf for you, and its hooks, so that messages reach sessions open in
                              a terminal; off takes both out. Your machines can always update sf here
                              and sign agents in
  sf sync [--dry-run]         upload this machine's sessions now, with secrets taken out (--dry-run: say
                              what would upload). A session waits if sf can't read its folder's .env
                              files, or sees a secret in the folder's path
  sf sync <link or id> [--account <name>] [--name <title>] [--json]
                              copy a Claude cloud session in, such as a project's thread, by its
                              claude.ai/code link; again adds what is new. It uses Claude Code here,
                              signed in to the account that has it, and none of your plan. Of a
                              long one that Claude Code summarized, it gets only what came after,
                              and not its title: --name gives it one
  sf sync on|off              keep syncing in the background, or stop. Remote control needs it. On a
                              machine with no scheduler, on keeps running in the terminal
  sf sync set [transcripts|files on|off] [--json]
                              what every upload from this machine includes; alone: the settings now
                                transcripts    whole transcripts as well, with all output (off unless
                                               you turn it on; one over 100 MB stays here)
                                files          documents sessions write (sf files): text types only,
                                               up to 1 MB each
  sf sync allow <id>... [--remove]
                              upload the whole transcript of these, whatever the settings and its size
                              (--remove: no longer)
  sf sync prune [--dry-run] [-y] [--json]
                              remove whole transcripts from the cloud that their own machines still have
                              (--dry-run: only say how many. -y skips the question)
  sf upgrade                  update sf here, and repair its hooks and background sync. It says when the
                              provider needs an update too, and how
       [--on <machine>]       update another of your machines instead; sf replies says how it went
       [--all]                every other machine, then this one (--wait <minutes>, --json)
  sf doctor [--json]          check this machine, and give the fix for anything that doesn't work or is
                              left to do. --json: "who" says whether an agent may do it or you must
  sf addons [--json]          the add-ons here, how many sessions each brought, and what is wrong with one.
                              An add-on is a program that brings in sessions from anywhere else,
                              such as your WhatsApp chats. They are found by ls, search and show, and
                              upload like the others (never to a team); they are only read, and an agent
                              can work from one with sf fork
  sf addons add <folder or package>
                              add one: its folder, or a package you installed with npm install -g. It
                              then has a command of its own, sf <name>, and sf runs it about every half
                              hour. It asks first, and is for a person at a terminal, not for an agent
  sf addons rm <name>         stop using it. Its sessions stay: sf rm <id> removes one

Across your machines:
  sf machines [--json]        your machines, whether each is online, and how busy it is. One whose name
                              can't be checked goes by the start of its id, here and after --on
  sf machines rename <name>   give this machine a shorter name for --on: letters, digits, dots, dashes
                              and underscores, 63 at most
  sf accounts [--json]        the Claude Code and Codex accounts here, and whether each is signed in
       [--all]                every machine's, as each last reported (hourly, and after a sign-in)
  sf accounts add <agent> <name> [--dir <path> | --on <machine>]
                              add an account and sign it in. --dir: a folder you already have
  sf accounts login <agent> [<name>]
                              sign an account in again (no name: the default account)
       [--on <machine>]       add one or sign it in on another machine: sf replies shows the link, to open
                              on any device
       [--code]               with login --on, for Claude: send back the code its page gave (asked for,
                              or read from stdin; never on the command line)
  sf accounts rename <agent> <from> <to> [--on <machine>]
                              change the name sf uses for an account
  sf accounts rm <agent> <name> [--on <machine>]
                              take an account off sf's list. Its folder, sign-in and sessions stay, and
                              sf accounts add with the same name brings it back
                              With --on these return at once (--wait <minutes>, --json); rename and rm
                              need sf remote on there

Who has access (only a person at a terminal changes it; type a code yourself, and keep it out of chats):
  sf trust [--json]           everything with access: what it may do, who let it in, and when it was last
                              used
  sf trust machine            show a one-time code for a new machine, and what to run there. A machine has
                              full access. Codes work once, for 10 minutes
  sf trust browser            show a code that lets a browser open your sessions and type in them, from the
                              web app
  sf trust app                show a code that lets an app, such as the Claude app, act on your sessions
                              through this machine. Run it on one that stays on, with sf remote on
  sf trust token <name> [--project <project,...>] [--action <sf:Action,...>]
                              make a token for a script, or for an agent on a machine without sf; it is
                              shown once. It can read your sessions and save chats, but can't act on a
                              session. --project (team projects) and --action limit it (docs/teams.md).
                              One unused for 90 days stops working
  sf trust recovery           make a new recovery code, which lets a new machine in when you have none at
                              hand. The old one stops working
  sf trust rm <name>          remove one at once, by its name or id. Removing a machine also ends every other
                              sign-in: your other machines run sf login again, and tokens are made again

Teams, to share sessions (docs/teams.md; all take --json, and --team <team> when you are in more than one):
  sf team [--team <team>] [--who <email|group:name>] [--on <scope>] [--unused <days>] [--json]
                              your teams and invites. For one team: its members, groups, roles, projects,
                              machines and grants (--who and --on narrow those). --unused: who hasn't used
                              their access in that many days
  sf team put team <team> [--base <role|none>] [--domain <domain>]
                              make a team, which you then own, or change its settings: what new members
                              get, and their email domain
  sf team invite <email>      invite someone, for 7 days
  sf team join <team>         accept an invite: your sessions in its projects become the team's
  sf team put project <project> --repo <folder pattern,...> [--machine <pattern,...>]
                              share members' sessions in matching folders (and machines) with the team
  sf team put session <id>    share one session of yours with everyone who has a role on the whole team, to read
                              and fork; rm session ends it. It needs no role. A session is in one team at a time
  sf team put group <group> [--member <email,...>] [--parent <group>]
                              make a group of people who get the same access, or add people to it
  sf team put role <role> <file.json|->
                              your own role: {"Role", "Description", "Extends": [roles], "Actions": ["sf:..."],
                              "Statement": [{"Effect": "Allow|Deny", "Action", "Resource", "Condition"}]}
  sf team put policy <policy> <file.json|->
                              a limit for everyone in the team: {"Policy", "Statement": [Deny statements]}
  sf team put machine <machine> [--commands on|off] [--start on|off]
                              share one of your machines: its sessions are the team's. --commands lets
                              teammates with the right role work in them, --start lets them start new ones;
                              one left out is off. It needs sf remote on there, and to be run on that
                              machine or another of yours (sf replies has its answer), again after each
                              change in the web app
  sf team grant|revoke <email|group:name> <role> --on <team|project:name|group:name> [--until <time|7d>] [--yes]
                              give a role, or take it away. --until: it ends by itself then
                              (2027-01-31T18:00, or 90m, 12h, 7d)
  sf team rm team|member|group|role|project|session|policy|machine <name> [--member <email,...>] [--yes]
                              remove one. A member loses everything they had at once; rm group --member
                              takes people out of a group; a machine or session is yours alone again
  sf team check [--as <email>] <action> <resource>
                              whether something is allowed, and which grant allows it
                              (resource: session/<id>, project/<name>, group/<name>, team, or sfn:...)
  sf team log [-n 50]         every change and every refusal

For agents:
  sf mcp [--manager | --local]
                              give an agent here sf's commands as tools, over stdio, with this machine's
                              sign-in (claude mcp add sf -- sf mcp; codex mcp add sf -- sf mcp). Each tool
                              is the command of the same name, with the same inputs. The ones that only
                              read are the provider's too, for scripts (docs/agents.md)
       --manager              also the saved skills, for the one session that manages the others
       --local                this computer's sessions alone, with no account, while
                              sf setup --provider local runs
                              (claude mcp add sf-local -- sf mcp --local)
  sf skills [--json]          the procedures your manager session saved, for it on any machine
  sf skills show <name> [<version>] [--json]
                              print one (the last 20 versions are kept)
  sf skills save <path|-> [--base <version>] [--json]
                              save or update one: a SKILL.md, the folder that has it, or stdin, with secrets
                              taken out (--base: refuse if someone saved a newer version than this)
  sf skills rm <name> [--json]
                              remove one
  sf skills restore [<name>] [--json]
                              bring one back. Without a name: list the removed ones
`;

const REMOTE_WAIT = ['json', 'wait'];
const TEAM_LS = ['team', 'who', 'on', 'unused', 'json'];

/**
 * The flags of commands that have subcommands, for each one ('' is the command
 * alone). One that is ignored could do harm: sf sync allow --dry-run must not
 * allow anything.
 */
const SUBCOMMAND_FLAGS: Record<string, Record<string, string[]>> = {
  accounts: { '': ['json', 'all'], add: ['dir', 'on', ...REMOTE_WAIT], login: ['on', 'code', ...REMOTE_WAIT], rename: ['on', ...REMOTE_WAIT], rm: ['on', ...REMOTE_WAIT] },
  sync: { '': ['dry-run', 'account', 'name', 'json'], on: [], off: [], set: ['json'], allow: ['remove'], prune: ['dry-run', 'yes', 'json'] },
  skills: { '': ['json'], show: ['json'], save: ['json', 'base'], rm: ['json'], restore: ['json'] },
  trust: { '': ['json'], machine: [], browser: [], app: [], token: ['project', 'action'], recovery: [], rm: [] },
  addons: { '': ['json'], add: [], rm: [] },
  machines: { '': ['json'], rename: [] },
  remote: { '': ['json'], on: [], off: [] },
  team: {
    '': TEAM_LS,
    'put team': ['base', 'domain', 'json'],
    invite: ['team', 'json'],
    'put group': ['parent', 'member', 'team', 'json'],
    'put role': ['team', 'json'],
    'put project': ['repo', 'machine', 'team', 'json'],
    'put session': ['team', 'json'],
    'put policy': ['team', 'json'],
    'put machine': ['commands', 'start', 'team', 'json'],
    join: ['team', 'json'],
    rm: ['team', 'yes', 'json'],
    'rm group': ['team', 'member', 'yes', 'json'],
    grant: ['on', 'until', 'team', 'yes', 'json'],
    revoke: ['on', 'team', 'yes', 'json'],
    check: ['as', 'team', 'json'],
    log: ['team', 'n', 'json'],
  },
};

/** The flags each command takes. */
export const COMMAND_FLAGS: Record<string, string[]> = {
  '': [],
  ls: ['all', 'agent', 'account', 'json', 'n', 'on'],
  search: ['agent', 'account', 'on', 'n', 'json', 'local'],
  show: ['full', 'json'],
  files: ['n', 'json'],
  fork: ['agent', 'account', 'handoff', 'yes', 'print'],
  new: ['account', 'name', 'on', 'dir', 'yes', ...REMOTE_WAIT],
  rm: ['yes', 'json'],
  restore: ['json'],
  setup: ['provider'],
  doctor: ['json'],
  upgrade: ['json', 'on', 'all', 'wait'],
  login: ['email', 'web'],
  logout: [],
  status: ['json'],
  mcp: ['manager', 'local'],
  send: ['now', 'request', 'as-user', 'account', ...REMOTE_WAIT],
  replies: REMOTE_WAIT,
  attach: [],
  approve: ['always', 'request', ...REMOTE_WAIT],
  deny: ['request', ...REMOTE_WAIT],
  stop: REMOTE_WAIT,
  inbox: ['json', 'follow', 'wait'],
  ...Object.fromEntries(Object.entries(SUBCOMMAND_FLAGS).map(([cmd, subs]) => [cmd, [...new Set(Object.values(subs).flat())]])),
};

/** What a command line's flags may be, and the name it goes by in an error; undefined for no such command. */
export function flagsFor(words: string[]): { name: string; flags: string[] } | undefined {
  const [cmd = '', sub = '', kind = ''] = words;
  const subs = Object.hasOwn(SUBCOMMAND_FLAGS, cmd) ? SUBCOMMAND_FLAGS[cmd] : undefined;
  for (const s of [`${sub} ${kind}`, sub]) if (subs && Object.hasOwn(subs, s)) return { name: `sf ${cmd} ${s}`.trim(), flags: subs[s] };
  return Object.hasOwn(COMMAND_FLAGS, cmd) ? { name: `sf ${cmd}`.trim(), flags: COMMAND_FLAGS[cmd] } : undefined;
}

export const OPTIONS = {
  all: { type: 'boolean', short: 'a' },
  agent: { type: 'string' },
  account: { type: 'string' },
  json: { type: 'boolean' },
  follow: { type: 'boolean' },
  full: { type: 'boolean' },
  n: { type: 'string', short: 'n' },
  handoff: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  print: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  dir: { type: 'string' },
  name: { type: 'string' },
  on: { type: 'string' },
  email: { type: 'string' },
  local: { type: 'boolean' },
  provider: { type: 'string' },
  remove: { type: 'boolean' },
  manager: { type: 'boolean' },
  always: { type: 'boolean' },
  now: { type: 'boolean' },
  'as-user': { type: 'boolean' },
  wait: { type: 'string' },
  request: { type: 'string' },
  web: { type: 'string' },
  code: { type: 'boolean' },
  team: { type: 'string' },
  base: { type: 'string' },
  domain: { type: 'string' },
  parent: { type: 'string' },
  member: { type: 'string' },
  repo: { type: 'string' },
  machine: { type: 'string' },
  who: { type: 'string' },
  as: { type: 'string' },
  until: { type: 'string' },
  unused: { type: 'string' },
  commands: { type: 'string' },
  start: { type: 'string' },
  project: { type: 'string' },
  action: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

/** Every command's own lines from HELP and the flags it takes, so `sf send --help` answers just that. */
export function commandHelp(cmd: string): string {
  // Any word can be asked about; only a command's goes into the search below.
  if (!Object.hasOwn(COMMAND_FLAGS, cmd)) return OVERVIEW;
  const lines = HELP.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^  sf (\S+)/.exec(lines[i]);
    if (!m || m[1].replace(/\|.*/, '') !== cmd) continue;
    out.push(lines[i]);
    // Continuation lines are indented further than a command.
    while (i + 1 < lines.length && /^ {5,}\S/.test(lines[i + 1])) out.push(lines[++i]);
  }
  // A note under a section (two spaces, not a command) belongs to the commands its first line names.
  for (let i = 0; i < lines.length; i++) {
    if (!/^ {2}(?!sf )\S/.test(lines[i]) || /^ {2}\S/.test(lines[i - 1] ?? '') || !new RegExp(`\\b${cmd}\\b`).test(lines[i])) continue;
    out.push('');
    while (i < lines.length && /^ {2}(?!sf )\S/.test(lines[i])) out.push(lines[i++]);
  }
  if (!out.length) return OVERVIEW;
  const flags = (COMMAND_FLAGS[cmd] ?? []).map((f) => {
    const o = OPTIONS[f as keyof typeof OPTIONS] as { type: string; short?: string };
    const name = (o.short === f ? `-${f}` : o.short ? `-${o.short}, --${f}` : `--${f}`) + (o.type === 'string' ? ' <value>' : '');
    return name;
  });
  return out.join('\n') + '\n\n' + (flags.length ? `Flags: ${flags.join('  ')}\n` : 'No flags.\n') + 'Every command: sf --help\n';
}
