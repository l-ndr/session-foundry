---
name: sf-setup
description: Install and set up Session Foundry (the `sf` CLI) on this machine, including Supabase sync, background sync and remote control, with the user doing only sign-ins and secrets. Use when the user asks to install, set up, configure or add a machine to Session Foundry / sf.
---

# Set up Session Foundry (`sf`)

This guide works in any coding agent (Claude Code, Codex, or any harness that
can run shell commands). You do the setup; the user only does what has to be
theirs: signing in, secrets, and yes or no to what changes their machine.

`sf` brings the user's sessions, the context their agents need, together across
accounts and machines. It continues those of coding agents, also from another
machine, and add-ons bring in others, such as WhatsApp chats, to search and read.

If the user only wants to look at this machine's sessions in a browser, none of this is
needed: once sf is installed, `sf setup --provider local` in their own terminal shows them, without an account, and lets
them start, answer, stop and delete them there. While it runs, `sf mcp --local` gives an agent the same.

## Who does what

| You | The user, in their own terminal or browser |
| --- | --- |
| Check Node and git, clone, build, link | Sign in to GitHub, Claude Code and Codex |
| Give the user the exact command for their part | First machine: create the Supabase project, and run `sf setup --provider supabase` with an access token |
| Say what comes next | `sf login`: the one-time code, saving the recovery code, yes or no to remote control |
| Check that everything works | `sf trust`: letting anything in, or removing it |

Ground rules:

- **Never** ask for the recovery code, an access token, the
  one-time code or the emailed code in the chat, and never pass them as arguments or environment
  variables. `sf setup`, `sf login` and `sf trust machine` need a real terminal and
  stop without one. Give the user the exact command, say what it will
  ask, and wait for them to say it's done.
- Never fetch or use a secret or `service_role` key; `sf` refuses them.
- Ask your questions together, at the start (step 1), so the user isn't called
  back for each. Stop again only for their own steps.
- If a command fails, show the error and fix the cause. Don't work around a
  refusal, use sudo, or change settings this guide doesn't mention.

After step 2, `sf doctor --json` tells you where you are at any time: take the
first of its `checks` that isn't `ok`, do its `fix` if `who` is `agent`, hand it
over if it is `user`, and look again. The `optional` ones are for the user to
want. It is safe to stop and pick up later. `sf accounts --json` and `sf trust --json`
(who has access) give more in a form you can read. Every `sf` command refuses flags it doesn't take, so an
error about a flag means it would not have done what you meant.

## 1. Look around, then ask once

```sh
node --version     # needs v22 or newer
git --version
command -v claude codex cargo
```

If Node is missing or older than 22, tell the user and stop (suggest their
usual installer: Homebrew, nvm, fnm, winget, or their distro's packages).
At least one of Claude Code or Codex should be signed in.

Then ask the user, in one message, whatever they haven't told you already:

1. Is another machine already set up? If so, this one **joins** it (they can run
   `sf trust machine` there, which shows the command to sign in here, and a one-time code
   that they keep to type themselves). If not, this is the **first** machine.
   If they use a website such as sessionfoundry.ai, there is no project to set up, first machine or not: skip step 3.
2. May their other machines and their agents use sf here (remote control)? They can then start
   sessions here, and message and approve them, also ones open in a terminal. It adds sf's hooks
   and the `sf-control` skill to Claude Code and Codex. `sf login` asks this itself: tell
   them what the question means, and that yes is the usual answer.
3. First machine only: do they have a Supabase account
   (https://supabase.com/dashboard, the free tier is fine)?

## 2. Install sf

```sh
npm install -g session-foundry
sf doctor
```

If `sf --version` already works, skip this. If npm fails with a permissions
error, don't use sudo; set a user prefix (`npm config set prefix ~/.local`, with
`~/.local/bin` on PATH) and retry.

### From source instead

Only if the user asks for it, or you are already in a clone.

If you are already inside a clone of this repo (it has `AGENTS.md` and
`cli/src/cli.ts`), skip the clone.

```sh
git clone https://github.com/l-ndr/session-foundry && cd session-foundry
npm install
npm run build
npm run native     # sf's native program, which background sync needs; built with Rust, or downloaded
npm link           # puts `sf` on PATH
sf doctor
```

In a clone, `sf setup` makes a provider's package from the clone itself. If it says that files are
not there, or reports a missing, damaged or outdated redactor, run `npm run build` and
`npm run native` in the checkout. For an unpublished version, use Rust
with `rustup target add wasm32-unknown-unknown`. The check runs before
the database changes. Give `--project` a ref or a plain project URL.
If PostgreSQL rolls back setup after a deadlock, the setup retries twice.
If it still fails, wait for active uploads to finish and run it again.

Don't skip `npm link`: without it `sf` is "command not found". A terminal
opened before it may not see `sf` either; the user opens a new one for their
own steps. If `sf` still isn't found, `npm prefix -g`, `which node` and
`echo $PATH` show where linked commands went and whether the shell looks
there.

If `npm link` fails with a permissions error, don't use sudo. Either set a
user prefix (`npm config set prefix ~/.local` and make sure `~/.local/bin` is
on PATH) and retry, or use `node <repo>/dist/cli/src/cli.js` wherever these steps
say `sf` and tell the user how to add an alias.

`sf accounts --json` should list the user's Claude Code and Codex logins, each
with `state` `signed-in`. Agents they don't use can be missing. For one that is
`signed-out`, the user signs in (`sf accounts login <agent> <name>`, which runs
`claude auth login` or `codex login`). `sf accounts add <claude|codex> <name>`
adds a second account; the user runs it, because it opens the agent's own
login. Once remote control is on, an account on this machine can also be
signed in later from another machine (`sf accounts login ... --on`).

**Joining? Go to step 4.** Only the first machine needs a database.

## 3. First machine: the Supabase project

The user creates a project at https://supabase.com/dashboard/new, if they have
none for this. Then **the user runs**, in their own terminal:

```sh
sf setup --provider supabase --email <their email>
```

sf says which package that is and asks before it downloads and runs it: only the user can
answer that, and sf refuses to run it for an agent. A short name such as `supabase` runs only what sf's own repository built.

Use a dedicated project. If sf finds unrelated users or tables it requires the person
to type the project ref in a terminal. Explain that the email allowlist applies to
every new sign-up in that project. Never confirm on the person's behalf.

The setup then asks for a Supabase access token from
https://supabase.com/dashboard/account/tokens (unless `SUPABASE_ACCESS_TOKEN`
or the Supabase CLI's login has one) and which project to use, and sets up the
database and the Edge Functions. It keeps the token only if the user says yes
(in the OS credential store). It is safe to run again. If the project already
belongs to a machine that is set up, this one should join instead (step 4).

It ends with the `sf login` command for this machine and a one-time code (10 minutes;
`sf setup --provider supabase --email <their email>` again shows a new one). **The user runs
that** in the same terminal. It:

1. Asks for the code. They type it, it never goes in the chat.
2. Shows a recovery code, to save in their password manager. It lets a new machine in
   when they have none at hand to make a code. Any machine that is in makes a new
   one with `sf trust recovery`.
3. Asks whether their other machines and agents may use sf here.

Then it starts syncing in the background. Go to step 5.

If the user won't make an access token, docs/how-it-works.md ("Without an access
token") does the same by hand.

## 4. Another machine: join

**The user runs**, in their own terminal, the command that `sf trust machine` showed on the other machine:

```sh
sf login <project-ref>.supabase.co/functions/v1/sf-api     # or a website, such as sessionfoundry.ai
```

Give it with the real address they pasted, never a made-up one. It asks for the one-time code
that came with it (10 minutes; they type it, it never goes in the chat), then whether their
other machines and agents may use sf here. Then it starts syncing in the background.
If the code is used up or too old, they run `sf trust machine` there again.

A code from a website's Add a machine page, or from Add a machine in their own web app, works
too, but brings no key for remote control. So sf then asks for their recovery code, or shows
one to save on the first machine. If they lost it, `sf trust recovery` on a machine that is in
makes a new one, but a code from `sf trust machine` there needs none.

Someone they let into their own project with `sf setup --provider supabase --email <address>` can also sign in with
`sf login <project-ref>.supabase.co/functions/v1/sf-api --email <address>` and the code from the email. If the email has a link, they
copy it without opening it and paste it.

## 5. Finish

On a Mac, if the user's sessions live under `~/Documents`, `~/Desktop`,
`~/Downloads` or iCloud Drive, ask the user to add sf's native program,
`sf-check`, under System Settings > Privacy & Security > Full Disk Access (or
Files and Folders). Give them its full path, which `sf doctor` prints on the
line "Native program". The `node` binary
(`which node`) can need the same with remote control on (sessions sf hosts are
uploaded from Node's process); it is a broad grant, so say that, and leave it
until the log names it. Do any update first, since a new build can need
allowing again.

```sh
sf doctor --json
```

`sf login` has turned on all it could, and says what is left. Do what `sf doctor`
gives you: `sf sync on` if background sync is off, or again after `sf-check` was allowed
above; `sf remote on` only if the user said yes to remote control. Updates and agent sign-ins
from the user's other machines need no consent: every signed-in machine takes
them. If sf added hooks for Codex,
tell the user to type `/hooks` in Codex once per account and trust sf's.
Sessions already open get the hooks only once restarted; say so. A Codex
session open in a terminal or the Codex app can't be driven by sf at all while
it is open there (one program per session); with the hooks it reads messages
with the next prompt typed there.

The system's scheduler now runs a check every minute, and one small
`sf-check` (about 6 MB) stays to wait for commands on the provider's live updates. The
first run uploads existing sessions newest first (what their
consoles showed, not whole transcripts), which can take a while. If the user wants every whole transcript in the cloud too,
`sf sync set transcripts on` does that (it costs storage at their provider; their call, not
yours). On Linux servers, `sf sync on` may say to run
`loginctl enable-linger $USER` so it survives logout; pass that on. If
`systemctl --user` isn't available (containers, WSL without systemd), `sf sync on`
syncs from the terminal it runs in, for as long as it runs: start it in the background,
and tell the user to keep it running some other way.

With transcripts on, one over 100 MB stays on its machine; `sf sync` names
them. Uploading one in full (`sf sync allow <id>`) spends the user's storage
at the provider, so run it only for the ones they choose.

If `sf doctor` says it is waiting because it could not read the shell's
environment, the service uploads nothing until it can (so secrets set only in
the shell aren't uploaded unredacted). Check that the login shell starts
without prompts (`$SHELL -ilc true`); `sf sync` in a terminal works meanwhile.

If sf cannot read an existing folder or its `.env` files, that session
waits. Check permissions and UTF-8 encoding without printing the contents.
Links to missing files are skipped. If the path itself looks sensitive,
check the variable named in the error, if any. Never print the path or the value.
Team permissions rely on that exact path. Retry with `sf sync` after fixing the issue.

If `daemon.log` in sf's state folder says it can't read a folder to redact its `.env` values
(macOS), those sessions wait until the user lets the program the log names
(usually `sf-check`, at the path `sf doctor` prints) in under System Settings > Privacy &
Security > Files and Folders or Full Disk Access. That is the user's click;
tell them the exact path. It can be needed again after an update. If
the fix `sf doctor` gives for background sync is `kill <pid>`, a run hangs: do
that, then check the log.

If an sf command says the provider is older than this sf, the user runs
the command it names (see "Updating sf on a machine" below).

## 6. Check that the machines reach each other

`sf machines` should list this one as online (after the first check, within a minute),
and the others if this one joined. If the user wants a shorter name for
`--on`, `sf machines rename <name>` sets it (letters, digits, dots, dashes
and underscores). A machine listed by eight characters of its id runs an sf
from before machines signed their names: `sf upgrade --on <those characters>`
updates it. With
remote control on both ends, ask the user for a harmless test:

```sh
sf new claude --on <other machine> --dir <a folder there> --wait 10 "Reply with just: hello"
```

It can take up to about a minute to be picked up.

## Updating sf on a machine

Without asking again if the user asked for the update:

```sh
sf upgrade            # npm install -g (or for a checkout: git pull on main, npm ci, build, native program), and repairs hooks and background sync
sf doctor --json
```

Every other machine at once, from this one: `sf upgrade --all --json` (or
`--on <machine>`), then `sf replies --wait 15 --json` for how each went. It
returns at once; each machine updates when it picks the command up.

`sf upgrade` refuses a checkout with local changes or on another branch; say
so rather than stash or switch for the user. In a repo you are changing, use
the steps by hand instead (`git pull && npm install && npm run build`,
`npm run native`, `sf sync on`, and `sf remote on` if it was on).
`npm test` checks the build if you changed anything. If `sf doctor`
still says the native program is missing or out of date after `npm run native`,
nothing uploads; say so rather than work around it.

Some updates need a newer provider too. `sf upgrade` and `sf doctor` say
so, with the command. Then **the user runs** that in their own terminal, once, on any machine
that is signed in. For a Supabase project it is `sf setup --provider supabase`: it finds the project itself, and asks for a Supabase access
token unless `SUPABASE_ACCESS_TOKEN`, the Supabase CLI's login or the credential
store has one. Never ask for the token yourself.

If `sf doctor` cannot verify bucket privacy, ask the user to check that
the `sf-traces` bucket is private in Supabase. If the machine is missing,
the user runs `sf login` again. The existing sign-in stays in place until
the new registration succeeds.

## Check search and pairing (once per project)

1. `sf search "test" --json` should say `"mode": "hybrid"`; `keyword` with a
   `vectorNote` means the function isn't reachable yet. The job that gives
   messages their vectors takes an hour or so for a large history.
2. Pairing check: `sf trust machine` on a signed-in machine shows a one-time
   code to the user, in their own terminal. Run by you it stops and gives the line to
   pass on: the code is never yours to see.

## Done

Tell the user: where the repo is (if you made a clone), which accounts were found, whether sync,
remote control and background sync are on, and anything left
for them. For the next machine, they run `sf trust machine`, which says what to do there.
`sf trust` shows everything that has access. To control their machines, they ask any
session that has the `sf-control` skill.
