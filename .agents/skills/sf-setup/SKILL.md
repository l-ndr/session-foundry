---
name: sf-setup
description: Install and set up Session Foundry (the `sf` CLI) on this machine, including Supabase sync, the background daemon and remote control, with the user doing only sign-ins and secrets. Use when the user asks to install, set up, configure or add a machine to Session Foundry / sf.
---

# Set up Session Foundry (`sf`)

This guide works in any coding agent (Claude Code, Codex, or any harness that
can run shell commands). You do the setup; the user only does what has to be
theirs: signing in, secrets, and yes or no to what changes their machine.

`sf` lists and continues coding agent sessions across accounts and machines,
and lets them control sessions on one machine from another.

If the user only wants to look at this machine's sessions in a browser, none of this is
needed: once sf is installed, `sf local` in their own terminal shows them, without an account, and lets
them start, answer, stop and delete them there. While it runs, `sf mcp --local` gives an agent the same.

## Who does what

| You | The user, in their own terminal or browser |
| --- | --- |
| Check Node and git, clone, build, link | Sign in to GitHub, Claude Code and Codex |
| Install the skill | First machine: create the Supabase project, and run `sf-setup` with an access token |
| Say what comes next | `sf login`: pairing code, or emailed code and passphrase; recovery code |
| Check that everything works | Say yes to remote control |

Ground rules:

- **Never** ask for the passphrase, recovery code, an access token, the
  pairing code or the emailed code in the chat, and never pass them as arguments or environment
  variables. `sf-setup` and `sf login` read them from a real terminal and
  refuse to run without one. Give the user the exact command, say what it will
  ask, and wait for them to say it's done.
- The project URL and the publishable (anon) key are not secret. Never fetch or
  use a secret or `service_role` key; `sf` refuses them.
- Ask your questions together, at the start (step 1), so the user isn't called
  back for each. Stop again only for their own steps.
- If a command fails, show the error and fix the cause. Don't work around a
  refusal, use sudo, or change settings this guide doesn't mention.

After step 2, `sf doctor --json` tells you where you are at any time: take the
first of its `checks` that isn't `ok`, do its `fix` if `who` is `agent`, hand it
over if it is `user`, and look again. The `optional` ones are for the user to
want. It is safe to stop and pick up later. `sf accounts --json` and `sf daemon
status --json` give more in a form you can read. Every `sf` command refuses flags it doesn't take, so an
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
   `sf machines add` there, which prints a message to paste here with all you
   need, and a pairing code that they keep to type themselves). If not, this is the **first** machine.
   If they use a website such as sessionfoundry.ai, there is no project to set up, first machine or not: skip step 3.
2. May their other machines start sessions here, message them and approve what
   they ask (remote control)? This includes sessions open in a terminal, and adds sf's hooks
   to Claude Code's and Codex's settings.
3. May you add the `sf-control` skill to their Claude Code and Codex skills
   folders, so any session here can control their machines?
4. First machine only: do they have a Supabase account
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
npm link           # puts `sf` and `sf-setup` on PATH
sf doctor
```

If `sf-setup` reports a missing, damaged or outdated redactor, run
`npm run native` in the checkout. For an unpublished version, use Rust
with `rustup target add wasm32-unknown-unknown`. The check runs before
the database changes. Give `--project` a ref or a plain project URL.
If PostgreSQL rolls back setup after a deadlock, sf-setup retries twice.
If it still fails, wait for active uploads to finish and run it again.

Don't skip `npm link`: without it `sf` is "command not found". A terminal
opened before it may not see `sf` either; the user opens a new one for their
own steps. If `sf` still isn't found, `npm prefix -g`, `which node` and
`echo $PATH` show where linked commands went and whether the shell looks
there.

If `npm link` fails with a permissions error, don't use sudo. Either set a
user prefix (`npm config set prefix ~/.local` and make sure `~/.local/bin` is
on PATH) and retry, or use `node <repo>/dist/cli/src/cli.js` wherever these steps
say `sf` (`dist/setup/src/cli.js` for `sf-setup`) and tell the user how to add an alias.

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
sf-setup --email <their email>
```

Use a dedicated project. If sf finds unrelated users or tables it requires the person
to type the project ref in a terminal. Explain that the email allowlist applies to
every new sign-up in that project. Never confirm on the person's behalf.

It asks for a Supabase access token from
https://supabase.com/dashboard/account/tokens (unless `SUPABASE_ACCESS_TOKEN`
or the Supabase CLI's login has one) and which project to use, and sets up the
database and the Edge Functions. It keeps the token only if the user says yes
(in the OS credential store). It is safe to run again. If the project already
belongs to a machine that is set up, this one should join instead (step 4).

It ends with the `sf login` command for this machine, filled in. **The user runs
that** in the same terminal. It asks for:

1. The 10-digit code emailed to them, which works for 10 minutes. On a
   free-tier project the email has a link instead: they copy it without opening
   it and paste it at the same prompt. Supabase's own email service only sends
   to members of their Supabase organization, a few emails an hour.
2. A passphrase of 12 or more characters, typed twice. It encrypts and signs
   remote control, which updates and sign-ins between machines use too.
   Session content itself is redacted and stored readable, so it can be
   searched.
3. A recovery code to save in their password manager. Without the passphrase
   and the recovery code, new machines can't join remote control.
4. Whether other machines may control sessions here.

Then it starts syncing in the background. Go to step 5.

If the user won't make an access token, docs/how-it-works.md ("Without an access
token") does the same by hand.

## 4. Another machine: join

**The user runs**, in their own terminal, the command from the pasted message:

```sh
sf login --url https://<ref>.supabase.co --anon-key <publishable key>
```

Give it with the real values from the pasted message, never made-up ones. It
first asks for the pairing code that `sf machines add` showed them on the
other machine (one use, 10 minutes; they type it, it never goes in the chat).
If the message has `sf login <website>` instead, they run that: it takes a code from the website's
Add a machine page or from `sf machines add`, and never an email. A code from a website, or from
Add a machine in their own web app, brings no key, so sf then asks for
their passphrase, or has them choose one on the first machine.
With a code from `sf machines add`, the machine is signed in and has the remote-control key: no email, no
passphrase. If the code is used up or too old, they run `sf machines add`
there again. If they have no code, they press Enter and it asks for
their email, the emailed code (if the email has a link, they copy it without
opening it and paste it) and their passphrase. Either way it then asks whether other machines may control
sessions here, and starts syncing in the background. If they forgot the passphrase,
`sf login --recovery` takes the recovery code and sets a new one. If the URL or
key is missing, get them from `sf machines add` on the other machine.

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
sf daemon install   # only if sf doctor shows it undone, or after allowing sf-check above
sf teach            # if the user said yes in step 1
sf doctor
```

Run `sf remote on` only if the user said yes to remote control and `sf doctor`
still shows it undone (it also lets other machines start sessions here;
`--no-start` leaves that out if the user wants). Updates and agent sign-ins
from the user's other machines need no consent: every signed-in machine takes
them. If it added hooks for Codex,
tell the user to type `/hooks` in Codex once per account and trust sf's.
Sessions already open get the hooks only once restarted; say so. A Codex
session open in a terminal or the Codex app can't be driven by sf at all while
it is open there (one program per session); with the hooks it reads messages
with the next prompt typed there.

The system's scheduler now runs a check every minute, and one small
`sf-check` (about 6 MB) stays to wait for commands on Supabase Realtime. The
first run uploads existing sessions newest first (what their
consoles showed, not whole transcripts), which can take a while. If the user wants every whole transcript in the cloud too,
`sf sync set transcripts on` does that (it costs Supabase storage; their call, not
yours). On Linux servers, `sf daemon install` may say to run
`loginctl enable-linger $USER` so it survives logout; pass that on. If
`systemctl --user` isn't available (containers, WSL without systemd), it fails
and nothing syncs by itself: tell the user the command it prints, to keep
running some other way.

With transcripts on, one over 100 MB stays on its machine; `sf sync` names
them. Uploading one in full (`sf sync allow <id>`) spends the user's Supabase
storage, so run it only for the ones they choose.

If `sf daemon status` says it is waiting because it could not read the shell's
environment, the service uploads nothing until it can (so secrets set only in
the shell aren't uploaded unredacted). Check that the login shell starts
without prompts (`$SHELL -ilc true`); `sf sync` in a terminal works meanwhile.

If sf cannot read an existing folder or its `.env` files, that session
waits. Check permissions and UTF-8 encoding without printing the contents.
Links to missing files are skipped. If the path itself looks sensitive,
check the variable named in the error, if any. Never print the path or the value.
Team permissions rely on that exact path. Retry with `sf sync` after fixing the issue.

If the daemon log says it can't read a folder to redact its `.env` values
(macOS), those sessions wait until the user lets the program the log names
(usually `sf-check`, at the path `sf doctor` prints) in under System Settings > Privacy &
Security > Files and Folders or Full Disk Access. That is the user's click;
tell them the exact path. It can be needed again after an update. If
`sf daemon status --json` shows `stuck` (a process id), a run hangs: stop it
with `kill <pid>`, then check the log.

If an sf command says the Supabase project is older than this sf, the user runs
`sf-setup` (see "Updating sf on a machine" below).

## 6. Check that the machines reach each other

`sf machines` should list this one as online (after the daemon's first run),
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
sf upgrade            # npm install -g (or for a checkout: git pull on main, npm ci, build, native program), hooks and daemon as they were
sf daemon status --json
sf doctor --json
```

Every other machine at once, from this one: `sf upgrade --all --json` (or
`--on <machine>`), then `sf replies --wait 15 --json` for how each went. It
returns at once; each machine updates when it picks the command up.

`sf upgrade` refuses a checkout with local changes or on another branch; say
so rather than stash or switch for the user. In a repo you are changing, use
the steps by hand instead (`git pull && npm install && npm run build`,
`npm run native`, `sf daemon install`, then `sf upgrade --no-update`).
`npm test` checks the build if you changed anything. If `sf daemon status
--json` shows `nativeCheck: false` after `npm run native`, the native program
doesn't match this sf, so nothing uploads; say so rather than work around it.

Some updates need a newer Supabase project too. `sf upgrade` and `sf doctor` say
so. Then **the user runs** `sf-setup` in their own terminal, once, on any machine
that is signed in: it finds the project itself, and asks for a Supabase access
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
2. Pairing check: `sf machines add` on a signed-in machine shows a pairing
   code. Don't run it yourself just to check unless the user agrees, since the
   code would land in your transcript; `sf machines add --no-code` prints only
   the text.

## Done

Tell the user: where the repo is, which accounts were found, whether sync,
remote control (and its passphrase) and the background check are on, and anything left
for them. For the next machine, they run `sf machines add` and paste the result
into Claude Code or Codex there. To control their machines, they ask any
session that has the `sf-control` skill.
