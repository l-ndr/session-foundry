/**
 * The command reference: OVERVIEW (what sf --help prints), HELP (every
 * command in full, cut up by sf <command> --help), the flags each command
 * takes (COMMAND_FLAGS, SUBCOMMAND_FLAGS, OPTIONS) and commandHelp, which cuts one command's
 * lines out of HELP for sf <command> --help. cli/test/help.test.ts checks that
 * every command has an entry naming every flag it takes.
 */
import { TRASH_DAYS } from './trash.js';

export const VERSION = '0.3.0';

/** What sf --help prints: every command in one line, on one screen. */
export const OVERVIEW = `sf: every coding agent session (Claude Code, Codex) on every machine, in one place

Every day:
  sf                      what needs you, what is running, and a list to pick a session from
  sf ls                   list sessions (--all: every repo and machine)
  sf search <text>        find sessions by what was said ("in quotes": those exact words)
  sf status [id]          where a session stands, without interrupting it
  sf show [id]            read a session
  sf files [id]           documents sessions wrote
  sf new <agent>          start a session, here or on another machine (--on)
  sf fork [id]            start a new session from an old one, in any agent or account
  sf send <id> "text"     message a session, on whichever machine it is
  sf attach <id>          sit at a session on any machine
  sf inbox                what needs you and what is running, on every machine
  sf replies              what came of what you sent
  sf unsend <message>     take back what its machine hasn't picked up
  sf approve|deny <id>    answer what a session asks to run
  sf stop <id>            interrupt a session
  sf rm|restore <id>      move a session to the trash, or bring it back (sf trash lists it)
  sf local                your sessions as a web page, on this computer only: no account, no setup

Set up:
  sf login                sync this machine, through a website or your Supabase project (sf logout leaves).
                          No project yet? Run sf-setup first
  sf remote on|off        let your other machines use the sessions here, or not
  sf accounts             Claude Code and Codex accounts, on any machine
  sf machines             your machines; add, rename or revoke one
  sf upgrade              update sf, here or everywhere (--all)
  sf doctor               what is set up here, whether it works, and what is left
  sf addons               programs that bring sf more than coding agents' sessions, such as chats
  sf teach                let Claude Code and Codex here run sf for you
  sf sync                 what goes to Supabase, and upload now
  sf daemon               the background sync

More:
  sf mcp                  sf as tools for an agent
  sf tokens               access to the API without sf
  sf skills               procedures your manager session keeps
  sf permission           teams: who may see and use whose sessions

sf <command> --help explains one with all its flags; sf --version says which sf this is. Ids are
short (k3f9); leaving out [id] means the latest session in this repo. Commands that read take
--json, and nothing waits for another machine unless you pass --wait.
`;

/** The reference: each command's lines are what sf <command> --help prints. */
const HELP = `
Find and read sessions:
  sf                          what needs you and what is running (sf inbox), then a list to pick a
                              session from: this repo's (a: all repos)
  sf ls [--all] [--agent codex] [--account work] [--on <machine>] [-n 20] [--json]
                              list sessions, newest first: this repo's on this machine, or with
                              --all every repo's on every machine, or with --on one machine's
  sf search <text> [--agent codex] [--account work] [--on <machine>] [-n 20] [--json]
                              find sessions on every machine by what you asked and what the agents
                              answered, best first, with the message that matched, by keywords and
                              meaning. With "a phrase in quotes": exactly these words instead, all of
                              them (or, -word work too). The text: 1,000 characters at most
       [--local]              look through this machine's whole transcripts instead, tool output
                              too: every word must be there ("a phrase", or, -word work too), newest
                              first
  sf status [id] [--json]     where a session stands, at once: its state, your last message, its last
                              reply, its plan with a tick for each step done, how old that is, and
                              how soon a message would reach it. Never interrupts the session
  sf show [id] [--full] [--json]
                              print a session: your messages and its replies (--full: every step;
                              from another machine, long output is shortened, as its console did,
                              unless its whole transcript is in the cloud)
  sf files [id] [-n 30] [--json]
                              documents sessions wrote (specs, reports, notes), from any machine:
                              no id, the latest of every session; with an id, that session's
  sf files <id> <path> [--json]
                              print one of them (a path, or the end of one, as sf files lists it)
  sf local                    the sessions of this machine as a web page: read and search them, open
                              the documents they wrote, start new ones, write to them, allow what
                              they ask, stop and delete them. It needs no account and no sf-setup: a
                              database and the page run here while it does, in about 600 MB of memory,
                              and send nothing anywhere. The first time takes a minute or two, and
                              downloads the page's parts with npm. It shows a link and opens it;
                              Ctrl-C stops it. PORT=5000 sf local puts it at another port. For an
                              agent: sf mcp --local

Start and remove sessions:
  sf new <agent> [--account work] [--name "topic"] ["prompt"] [-y]
                              start a session here, in this folder. --name titles it in sf and in
                              the agent's own lists (Codex here: use /rename in the session)
       [--on <machine> --dir <folder there>]
                              start it on another machine instead (a path, or the name of a folder
                              that has sessions there); the prompt is then required. Without --name
                              a Claude background session is listed as sf-<id>. Returns at once; sf replies
                              shows the answer and the full session id. Use the whole id for follow-ups.
                              On a busy machine sf names less busy ones, and here asks whether to
                              go on. With --on it starts nothing and exits 3 (--json: "state":
                              "busy" and "suggest"). -y starts it anyway
  sf fork [id] [--agent codex] [--account work] [-p "prompt"] [--handoff] [--print] [-y]
                              start a new session here from an existing one, with its history, under
                              the same agent and account or others. The original is never continued
                              or changed (sf send and sf attach carry on in the original). One from
                              another machine comes from Supabase alone, so that machine can be off:
                              its whole transcript if that is there, else its conversation as the
                              console showed it, long output shortened. A damaged record stops
                              a same-agent fork. A last line still being written is skipped
                              (--print prepares it and prints the command instead of running it,
                              as a line for a POSIX shell: on Windows, Git Bash;
                              --handoff starts fresh with a summary instead of the history;
                              -y: yes to sending the history to another agent, asked once)
  sf rm <id> [-y] [--json]    trash a local file (${TRASH_DAYS} days) or hide a cloud session. Not a session
                              here that is running: stop it first (sf stop)
  sf restore <id> [--json]    bring it back using the id from sf trash (full id for cloud)
  sf trash [--json]           what sf rm moved to the trash

Work with running sessions (on any of your machines, through Supabase):
  sf inbox [--json]           what is going on, on every machine, whoever started it. NEEDS YOU:
                              approvals, questions, errors, finished turns. ACTIVE: sessions at work,
                              with the steps done of the agent's own plan (or its latest step), for
                              how long, and when it last moved; each machine reports once a minute
       [--follow]             only what needs you, and keep going: one line each time a session
                              comes to need you (through Supabase Realtime): for an agent to watch,
                              e.g. with Claude Code's Monitor tool; --json then prints one JSON
                              object per line
       [--wait <minutes>]     wait for the next session that needs you, then show the same lists;
                              at once if one came to since this chat last looked (--json: "new")
  sf send <id> "text"         send a message and return at once; an idle session is resumed on
                              its machine, a busy one reads it after its current step. A running
                              Claude background session needs sf's hooks to receive messages
       [--now]                interrupt the turn it is in, like Esc: it handles this first, then
                              carries on with what it was doing (sf stop: it stops and waits)
       [--request <request>]  the text is the user's own answer to the question they were shown,
                              by its id (sf status, sf replies): how an agent passes it on.
                              Refused if the session waits on something else by now
  sf replies [--json]         what came of the commands sent from this chat (send, new --on,
                              approve...); in a terminal, from terminals here. A finished one stays
                              listed for an hour (--json: "new" is false once it was shown).
                              Exits 1 when a new one failed
       [--wait <minutes>]     wait for the next new one (through Supabase Realtime, listening only
                              while it waits)
  sf unsend <message> [--json]
                              take back a command sent from this chat (send, new --on, approve...)
                              that its machine hasn't picked up, by the id sf replies shows
  sf attach <id>              sit at a session on any machine: its own screen, live (Codex in your
                              own Codex, typing here; Ctrl-] or quitting Codex leaves it running).
                              A Claude session idle in a terminal there moves to the background for
                              it, if you say yes. Where there is no such screen (a Claude session at
                              work in a terminal or open in an editor there, Windows), sf's view,
                              live as Claude Code shows it: replies and what needs you, the steps
                              folded into one line (Ctrl-O shows every step with its output and
                              diff), type messages (y/a/n answer an approval, Esc or /stop
                              interrupts, /now <text>; Ctrl-D leaves). Messages from anyone else
                              wait until you leave. For a person at a terminal, not for a program
  sf approve <id> [--always] [--request <request>]
                              allow what the session is waiting on (--always: for this session, what
                              the request lists as "--always allows").
                              --request: only if it still waits on this one, by the id that sf
                              inbox, status and replies --json show. Required for agents,
                              --json and commands run without an interactive terminal.
                              If that machine could not redact the request, its daemon.log says
                              why. sf shows it once it can. sf stop interrupts the turn
  sf deny <id> ["why"] [--request <request>]
                              refuse it, optionally telling the agent why (--request as above).
                              sf redacts the reason before sending it
  sf stop <id>                interrupt the current turn (a Claude background session sf started:
                              stop it; claude attach there, or the next message, brings it back)

  send, new --on, approve, deny and stop return once the command is queued; sf replies
  shows what came of it. With --json they print the outcome (with "expect": how soon the
  session should have it); --wait <minutes> follows the session here for that long instead.

This machine:
  sf accounts [--json]        Claude Code and Codex accounts here, and whether each is signed in
       [--all]                every machine's accounts, as each last reported (hourly, and
                              after a sign-in), with how old that is
  sf accounts add <agent> <name> [--dir <path> | --on <machine>]
                              make a separate login folder and sign in (--dir: which folder)
  sf accounts login <agent> [<name>]
                              sign an account in again (no name: the default account)
       [--on <machine>]       add or sign in on another machine. The agent there starts its own
                              sign-in, and sf replies shows the link, to open on any device.
                              Returns at once (--wait <minutes>: wait for the link)
       [--code]               with login --on, for Claude: send the code its sign-in page showed
                              (asked for, or read from stdin; never on the command line)
  sf accounts rename <agent> <from> <to> [--on <machine>] [--json]
                              change the name sf calls an account by
  sf accounts rm <agent> <name> [--on <machine>] [--json]
                              take an account off sf's list: its sessions are no longer listed or
                              uploaded there. Its folder stays, with its sign-in and its sessions, and
                              so does what is in Supabase. sf accounts add with the same name (and
                              --dir, if it was another folder) brings it back
                              With --on, rename and rm need sf remote on there and return at once;
                              sf replies shows what came of it (--wait <minutes>: wait for that)
  sf doctor [--json]          what is set up on this machine, whether it works, and how to fix or
                              finish the rest (--json: "who" says whether an agent may do it or
                              it is the user's; see the sf-setup skill)
                              Checks machine registration and whether Storage is private.
  sf addons [--json]          the add-ons here, how many sessions each brought, and what is wrong with one.
                              An add-on is a program that brings sf more than coding agents' sessions,
                              such as your WhatsApp chats. They are found by ls, search and show, and
                              upload like the others (never to a team); they are only read, and an agent
                              can work from one with sf fork
  sf addons add <folder or package>
                              add one: its folder, or a package you installed with npm install -g. It
                              then has a command of its own, sf <name>, and sf runs it about every half
                              hour. It asks first, and is for a person at a terminal, not for an agent
  sf addons rm <name>         stop using it. Its sessions stay: sf rm <id> removes one
  sf teach [--remove]         let Claude Code and Codex here run sf for you: adds the sf-control
                              skill to their skills folders (--remove takes it out)
  sf remote [on | off | --json]
                              let your other machines send to sessions here and start them, or not.
                              It also reaches sessions open in a terminal, through hooks it adds to
                              Claude Code's and Codex's settings (off takes them out). A busy session
                              reads a message after its current step; an idle Claude session wakes
                              up, an idle Codex one waits for the next prompt. Your own machines can
                              always update sf here and sign agents in, on or off. Without on or off
                              it says how it stands, and which team's members this machine lets in
                              (sf permission put machine), who need it on too
       [--no-start]           on, but only for sessions that exist here

Sync across machines (Supabase):
  sf login <website>          sign this machine in through a website, such as sessionfoundry.ai: type
                              the one-time code from its Add a machine page, or from sf machines
                              add. No email. Then it syncs in the background. The first machine
                              chooses a passphrase, which protects remote control; the others type
                              it once, unless the code is from sf machines add
  sf login [--url <project url>] [--anon-key <publishable key>] [--email <you>]
                              the same with your own Supabase project (an agent's own sign-in is
                              sf accounts login). sf-setup makes the project ready and prints this
                              command filled in.
                              Your existing login stays in use until registration succeeds.
                              First machine: an emailed code, then you choose a passphrase, which
                              protects remote control (sessions are stored readable). The others:
                              the pairing code from sf machines add, or a code from Add a machine
                              in the web app and your passphrase; without one, press Enter or
                              give --email, for an emailed code and your passphrase
       [--recovery]           forgot the passphrase: use the recovery code and set a new one
       [--web <address>]      instead, on a machine that is signed in: print a link that signs you in
                              to the web app on this computer (http://127.0.0.1:3000), once, with no
                              emailed code. npm start in web/ does this for you
  sf upgrade                  update sf here (from npm, or a git checkout from main), with its hooks
                              and daemon. It says when the update also needs a newer Supabase
                              project: then run sf-setup, once, on any machine
       [--no-update]          leave sf as it is; only put its hooks back, look at the project and
                              sign this machine's name
       [--on <machine>]       update sf on another of your machines instead; it needs no consent
                              there and asks nobody. Returns at once; sf replies shows how it went
                              (--wait <minutes>, --json)
       [--all]                every other machine, then this one
  sf logout                   leave: sign out here and remove this machine's keys, stop the background
                              sync, turn remote control off, and take sf's hooks and skill out of
                              Claude Code and Codex. Your history stays in Supabase
  sf machines [--json]        list machines, online or offline, and how busy each is (each checks
                              in every 5 minutes with its CPU load and free memory). Each signs
                              its own name; one that hasn't yet (it needs this sf: sf upgrade --on),
                              or whose name was changed in Supabase, goes by the start of its id,
                              here and after --on
  sf machines rename <name>   give this machine a shorter name for --on: letters, digits, dots,
                              dashes and underscores, 63 at most
  sf machines add             print what to paste into Claude Code or Codex on a new machine,
                              and a one-time pairing code for its sf login (10 minutes, one use).
                              Codes are shown only to you, in a terminal: an agent gets the text
       [--browser]            instead, a one-time code that lets a browser open your sessions from
                              the web app and type in them; you remove it there, in Settings
       [--app]                instead, a one-time code for the page that connects an app (the Claude
                              app): the app can then start, message, approve, stop and trash your
                              sessions. This machine acts for it, so run it on one that stays on
  sf machines revoke <name> [-y]
                              cut a machine off for good, at once. Every other sign-in of yours
                              ends with it: run sf login again on the machines you keep, make new
                              API tokens (sf tokens create), and sign in to the web app again.
                              It keeps the content key it had (SECURITY.md says what that means)
  sf sync [--dry-run]         upload this machine's sessions now, as their consoles show them: your
                              messages, the agent's, commands, edits and shortened output (the
                              daemon does it by itself, also while a session is working).
                              Sessions wait if sf cannot read their .env files or detects
                              a secret in the working folder's path. Check the variable
                              named in the error, if any, then run sf sync again.
  sf sync set [transcripts|files on|off] [--json]
                              what every upload from this machine includes; alone: the settings now
                                transcripts    whole transcripts as well, with all output (off unless
                                               you turn it on; one over 100 MB stays here)
                                files          documents sessions write (sf files): text types only,
                                               up to 1 MB each. If sf cannot read a document,
                                               it tries again on the next sync
  sf sync allow <id>... [--remove]
                              upload the whole transcript of these, whatever the settings and its
                              size (--remove: no longer)
  sf sync prune [--dry-run] [-y] [--json]
                              remove transcripts from the cloud that their sessions keep on their
                              machine (copies from when transcripts were on)
  sf daemon install|uninstall|status|run [--json]
                              keep syncing in the background (status --json for a program;
                              run: a loop in the foreground, for machines without a scheduler)

For agents and scripts:
  sf mcp [--manager | --local] MCP server for agents here, over stdio, with this machine's sign-in
                              (claude mcp add sf -- sf mcp; codex mcp add sf -- sf mcp). Each tool
                              is the sf command of the same name, with the same inputs: ls, search,
                              show, status, files, machines, accounts, new, send, replies, unsend, inbox,
                              approve, deny, stop... The ones that only read are the sf-api Edge
                              Function's too, for scripts (docs/agents.md)
       --manager              for the manager session only: also your saved skills, their names and
                              descriptions when it starts, and the skills tools. Other sessions
                              never see them (docs/agents.md)
       --local                this computer's sessions alone, with no account, while sf local runs in
                              a terminal here (claude mcp add sf-local -- sf mcp --local)
  sf skills [--json]          skills the manager session saved in Supabase, for it on any machine
       [--removed]            the removed ones (sf skills restore <name> brings one back)
  sf skills show <name> [<version>] [--json]
                              print one's SKILL.md (with a version: an older one; the last 20 are kept)
  sf skills save <path|-> [--base <version>] [--json]
                              save a SKILL.md (or the folder that has it, or stdin), redacted; again to
                              update it (--base: refuse if someone saved a newer version than this)
  sf skills rm|restore <name> [--json]
                              remove one, or bring it back
  sf tokens [--json]          long-lived tokens for the API and MCP, for agents on machines without sf
  sf tokens create <name> [--project <project,...>] [--action <sf:Action,...>] [--json]
                              make one; it is shown once, with how to add it to an agent. It reads
                              everything you can read and saves chats, but can't send, start or
                              approve anything. --project (team projects) and --action narrow that,
                              your own sessions included. Machines, skills and saving are in no
                              project: a narrowed one has them only by --action (sf:ListMachines,
                              sf:ReadSkill, sf:SaveSession). --action sf:SaveSession alone: it can
                              only save, for cloud sessions (docs/agents.md). You can have 50
  sf tokens revoke <name>     delete one; it stops working at once (as does one unused for 90 days)

Teams (who may see whose sessions; every check is in Supabase, commands also need the machine's yes; docs/teams.md):
  sf permission [ls] [--team <team>] [--who <email|group:name>] [--on <scope>] [--unused <days>] [--json]
                              your teams and invites; for a team: members, groups, roles, guardrails,
                              projects, team machines, grants; --unused: who hasn't used theirs in days
  sf permission put team <team> [--base <role|none>] [--domain <domain>]
                              make a team (you are its Owner), or change its settings
  sf permission put member <email> [--team <team>]
                              invite someone (7 days); they join with sf permission join
  sf permission join <team>   accept an invite: your sessions in its projects become the team's
  sf permission put group <group> [--parent <group>] [--member <email,...>] [--team <team>]
  sf permission put role <role> <file.json|-> [--team <team>]
                              your own role: {"Role", "Description", "Extends": [roles], "Actions": ["sf:..."],
                              "Statement": [{"Effect": "Allow|Deny", "Action", "Resource", "Condition"}]}
  sf permission put project <project> --repo <folder pattern,...> [--machine <pattern,...>] [--team <team>]
                              members' sessions in matching folders (and machines) become the team's
  sf permission put policy <policy> <file.json|-> [--team <team>]
                              a guardrail: {"Policy", "Statement": [Deny statements]}, for everyone in the team
  sf permission put machine <machine> [--commands on|off] [--start on|off] [--team <team>]
                              one of your machines joins the team (its sessions are the team's); --commands
                              lets teammates with the grant send, approve, stop and attach there, --start
                              start sessions; one left out is off. It takes Owner or Admin in the team
                              (sf:ManageMachine), sf remote on there, and the machine's own yes, which
                              only your keys give: run this on that machine, or on another of yours,
                              which asks it (sf replies has its answer). Changing it in the web app
                              ends that yes until you run this again. If two machines have the same
                              name, run sf machines rename <name> on one of them first
  sf permission rm team|member|group|role|project|policy|machine <name> [--team <team>] [--member <email,...>] [--yes]
                              rm member takes everything they had at once; rm group --member takes
                              people out of a group; rm machine makes it yours alone again
  sf permission grant|revoke <email|group:name> <role> --on <team|project:name|group:name> [--until <time|7d>] [--team <team>] [--yes]
                              --until: the grant ends by itself then (2027-01-31T18:00, or 90m, 12h, 7d)
  sf permission check [--as <email>] <action> <resource> [--team <team>] [--json]
                              ALLOW, DENY or NOT_FOUND, and the grant it came from
                              (resource: session/<id>, project/<name>, group/<name>, team, or sfn:...)
  sf permission log [--team <team>] [-n 50] [--json]
                              the team's audit log: every change and every refusal

For coding agents and scripts: commands that read take --json, every command refuses flags
it doesn't take, and nothing waits for another machine unless you pass --wait. The sf-control
skill (sf teach) and the sf-setup skill say how to use sf from an agent.
`;

const REMOTE_WAIT = ['json', 'wait'];
const PERMISSION_LS = ['team', 'who', 'on', 'unused', 'json'];

/**
 * The flags of commands that have subcommands, for each one ('' is the command
 * alone). One that is ignored could do harm: sf sync allow --dry-run must not
 * allow anything.
 */
const SUBCOMMAND_FLAGS: Record<string, Record<string, string[]>> = {
  accounts: { '': ['json', 'all'], add: ['dir', 'on', ...REMOTE_WAIT], login: ['on', 'code', ...REMOTE_WAIT], rename: ['on', ...REMOTE_WAIT], rm: ['on', ...REMOTE_WAIT] },
  sync: { '': ['dry-run'], set: ['json'], allow: ['remove'], prune: ['dry-run', 'yes', 'json'] },
  daemon: { '': ['json'], status: ['json'], install: [], uninstall: [], run: [] },
  skills: { '': ['json', 'removed'], show: ['json'], save: ['json', 'base'], rm: ['json'], restore: ['json'] },
  tokens: { '': ['json'], create: ['json', 'project', 'action'], revoke: [] },
  machines: { '': ['json'], add: ['browser', 'app'], rename: [], revoke: ['yes'] },
  addons: { '': ['json'], add: [], rm: [] },
  remote: { '': ['json'], on: ['no-start'], off: [] },
  permission: {
    '': PERMISSION_LS,
    ls: PERMISSION_LS,
    'put team': ['base', 'domain', 'json'],
    'put member': ['team', 'json'],
    'put group': ['parent', 'member', 'team', 'json'],
    'put role': ['team', 'json'],
    'put project': ['repo', 'machine', 'team', 'json'],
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
  fork: ['agent', 'account', 'prompt', 'handoff', 'yes', 'print'],
  new: ['account', 'name', 'on', 'dir', 'yes', ...REMOTE_WAIT],
  rm: ['yes', 'json'],
  restore: ['json'],
  trash: ['json'],
  local: [],
  doctor: ['json'],
  teach: ['remove'],
  upgrade: ['json', 'no-update', 'on', 'all', 'wait'],
  login: ['url', 'anon-key', 'email', 'recovery', 'web'],
  logout: [],
  status: ['json'],
  mcp: ['manager', 'local'],
  send: ['now', 'request', ...REMOTE_WAIT],
  replies: REMOTE_WAIT,
  unsend: ['json'],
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
  prompt: { type: 'string', short: 'p' },
  handoff: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  print: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  dir: { type: 'string' },
  name: { type: 'string' },
  on: { type: 'string' },
  url: { type: 'string' },
  'anon-key': { type: 'string' },
  email: { type: 'string' },
  recovery: { type: 'boolean' },
  local: { type: 'boolean' },
  remove: { type: 'boolean' },
  removed: { type: 'boolean' },
  manager: { type: 'boolean' },
  always: { type: 'boolean' },
  now: { type: 'boolean' },
  wait: { type: 'string' },
  request: { type: 'string' },
  'no-start': { type: 'boolean' },
  browser: { type: 'boolean' },
  app: { type: 'boolean' },
  web: { type: 'string' },
  code: { type: 'boolean' },
  'no-update': { type: 'boolean' },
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
