# Session Foundry

[![npm](https://img.shields.io/npm/v/session-foundry)](https://www.npmjs.com/package/session-foundry)
[![CI](https://github.com/l-ndr/session-foundry/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/l-ndr/session-foundry/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`sf` lists every coding agent session on every machine in one place, and
continues any of them wherever you are: in the same agent, under another
account, on another machine, or in a different agent.

It reads the transcripts Claude Code and Codex already write, so you keep
running `claude`, `codex` or the VS Code extension as usual. Sync goes through
a Supabase project you own. Secrets are removed on your machine before anything
is uploaded. Your sessions are then stored readable in your project, so you can
search them, and commands between your machines are encrypted and signed.

> Status: early. Used every day across several machines. Runs on macOS, Linux and
> Windows; Windows has had the least use.

## Install

You need Node 22 or newer.

```sh
npm install -g session-foundry
```

That is enough to use sf on one machine. It has no dependencies and runs no
install scripts. If npm fails with a permissions error, don't use sudo; run
`npm config set prefix ~/.local`, put `~/.local/bin` on your PATH, and try again.

The package brings sf's background program, which sync needs, for macOS and
Linux on arm64 and x64, and for Windows on x64. On another system, install from
source, with Rust.

Salesforce's CLI is called `sf` too. If you have it, npm stops with `EEXIST`
rather than replace it; only one of the two can have the name.

**From source**, use Git and a network connection. For another system, or a
version without a native release, install [Rust](https://rustup.rs) and run
`rustup target add wasm32-unknown-unknown` first.

```sh
git clone https://github.com/l-ndr/session-foundry && cd session-foundry
npm install && npm run build
npm run native      # builds sf's small background program, or downloads it
npm link            # puts `sf` and `sf-setup` on your PATH; then open a new terminal
```

Or open Claude Code or Codex in the clone and say "set up Session Foundry": it
does everything except your sign-ins. If `sf` is "command not found", run
`npm link` and open a new terminal. On Windows, git may write the links in
`.claude/skills` as plain files, and Claude Code then finds no skill: tell it to
follow `.agents/skills/sf-setup/SKILL.md`.

## Use

```sh
sf                          # what needs you, what is running, and a list to pick from
sf ls [--all]               # this repo's sessions; --all: every repo and machine
sf search login bug         # find sessions by what was said; "in quotes": those exact words
sf status [id]              # where one stands: its plan, your last message, its last reply
sf show [id]                # read it
sf fork [id]                # start a new session from it, with its history
sf fork [id] --agent codex  # the same, in the other agent; --account work: another account
sf new claude "fix the flaky test"
sf rm <id>                  # trash a local file for 7 days or hide a cloud session
sf trash                    # use the listed id with sf restore <id>
```

**In a browser.** `sf local` opens the same sessions as a web page: read and
search them, start new ones, write to them, allow what they ask, stop and delete
them. It needs no account: a database runs on your computer while it does, in
about 600 MB of memory, and sends nothing anywhere. An agent can do the same
through it: `claude mcp add sf-local -- sf mcp --local`, or `codex mcp add` with the rest.
[More about it](docs/web-app.md#on-one-computer-without-an-account).

Ids are short (`k3f9`); leaving one out means the latest session in this repo.
`sf --help` lists every command on one screen, and `sf <command> --help`
explains one. `sf doctor` says what is set up, whether it works, and what is left.

`sf fork` never changes the original. In the other agent, shell commands stay
tool calls, other tool calls become text, and hidden reasoning is left out. sf
asks once before it sends your history to another provider.

**Accounts.** An account is a name for an agent's config folder
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). sf finds the ones you have.
`sf accounts add claude work` makes another and signs it in;
`sf accounts` shows whether each is signed in. The sessions of all of them are listed
and synced, unless you take one off with `sf accounts rm`. If you start one with an alias,
such as `alias claude-me='CLAUDE_CONFIG_DIR=~/.claude-me claude'`, sf finds that folder and calls the account `me`.
For a folder elsewhere: `sf accounts add claude me --dir <folder>`.

**WhatsApp.** On a Mac with WhatsApp's own app, `sf whatsapp` lists your chats and
`sf whatsapp add <chat>` saves one beside your sessions, to read, search and give to an
agent. None is saved until you add it. [How it works](docs/how-it-works.md#whatsapp-chats).

## Sync your machines

**Through [sessionfoundry.ai](https://sessionfoundry.ai)**, by invitation for now, there is no project to set up:
[install](#install) sf, press **Get a code** on the site's **Add a machine** page, run
`sf login sessionfoundry.ai` and type the code. The rest of this section is for a
project of your own.

**First machine.** Create a dedicated [Supabase](https://supabase.com/dashboard) project
(the free plan is fine). The sign-up allowlist applies to the entire project. Run

```sh
sf-setup
```

It asks for a Supabase [access token](https://supabase.com/dashboard/account/tokens),
which project to use and your email, and sets the project up so that only you can
use it. Then it prints the `sf login` command that signs this machine in. There
you choose a passphrase, which protects control of your machines, and save a
recovery code. After that, the machine syncs in the background.

On the free plan the sign-in email has a link instead of a code: copy the link
without opening it, and paste it where sf asks. That email only goes to
members of your Supabase organization, so use the address you signed up with.

**Every other machine.**

1. On a machine that is set up, run `sf machines add`. It prints a message and
   a pairing code (one use, 10 minutes).
2. Paste the message into Claude Code or Codex on the new machine; it installs
   sf. By hand: [install](#install) sf there.
3. Sign in there, in your own terminal, and type the pairing code:

   ```sh
   sf login --url https://<project-ref>.supabase.co --anon-key <publishable key>
   ```

   A code from **Add a machine** in the [web app](docs/web-app.md) works too, with your
   passphrase. Without a code, press Enter: it asks for your email, the emailed code and
   your passphrase (`sf login --recovery` if you forgot it).

It then starts syncing, and asks whether your other machines may use the
sessions there. If you say yes, type `/hooks` in Codex once per account, so that
Codex trusts sf's hooks. `sf machines` should show the machine online within a
minute.

**On a Mac,** sessions under `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud
Drive wait until you give sf's background program, `sf-check`, Full Disk Access.
[Here is how](docs/how-it-works.md#macos-protected-folders).

**What goes up** is what you see in the agent's console, with secrets removed,
and documents the agent wrote. That is enough to read, search and fork any
session from any machine, even when the other one is off.
[You can send more or less](docs/how-it-works.md#what-goes-up).

**Update** with `sf upgrade` here, or `sf upgrade --all` for every machine
(`sf replies --wait 15` shows how each went). When an update also needs a newer
Supabase project, sf says so: run `sf-setup` again, once, on any machine.

## Work on other machines

```sh
sf inbox                   # what needs you and what is running, on every machine
sf new claude --on studio --dir shop --name "Update dependencies" "update the dependencies"
sf send k3f9 "run the tests and fix what fails"
sf send k3f9 --now "stop, use the staging db"      # interrupts, then it carries on
sf replies --wait 10       # wait for the next answer to anything you sent
sf unsend <message>        # take back what its machine hasn't picked up yet
sf approve k3f9            # allow what it asks to run
sf deny k3f9 "not on main" # refuse, and say why
sf attach k3f9             # its own screen, live, to watch and type in
sf stop k3f9               # interrupt it
```

```text
NEEDS YOU
  k3f9  Fix login      mini    wants to run: npm publish
  p7x2  Search docs    studio  finished 3m ago: tests pass

ACTIVE
  a8c4  Team invites   mini    3 of 5 · now: write the tests    24 min, moved 1 min ago
```

`sf remote on` lets your other machines do this to the sessions here, including
those open in a terminal. `sf remote off` stops it. Agents keep their normal
permission prompts, and no other machine can loosen them. Commands return at
once; add `--wait` to wait for the answer.

`sf inbox` shows an agent's plan only if the agent keeps one. For sessions you
open yourself, turn that on once per machine:

```sh
# Claude Code, in ~/.claude/settings.json
{ "env": { "CLAUDE_CODE_ENABLE_TODO_TOOLS": "1" } }
# Codex, in ~/.codex/config.toml
[tools.update_plan]
enabled = true
```

**Sign an agent in on another machine** with
`sf accounts login claude work --on mini`. `sf replies` shows the link, which you
can open on any device. Claude then shows a code: send it back with the same
command and `--code`. Or use Accounts on the Machines page of the [web app](docs/web-app.md).
The login itself never leaves that machine.

**From one chat.** `sf teach` teaches Claude Code and Codex here to run
sf for you, so you can ask any session what the others are doing.

## Remove sf

On each machine, undo what sf set up before you uninstall it. The hooks, the
background check and the skill all point into the package.

```sh
sf remote off              # takes sf's hooks out of Claude Code's and Codex's settings
sf daemon uninstall        # stops the background check
sf teach --remove          # takes the skill out
sf logout                  # signs this machine out and removes its keys
npm uninstall -g session-foundry
```

If you uninstalled first, install it again, run these, and uninstall. If you
connected `sf mcp` to an agent, run `claude mcp remove sf` or `codex mcp remove sf` too (`sf-local` for `sf mcp --local`).

Your sessions are not touched. What you uploaded stays in your Supabase project,
and the machine stays in `sf machines`, offline. sf's own folder stays too:
`~/Library/Application Support/session-foundry` on a Mac,
`~/.local/state/session-foundry` on Linux, `%LOCALAPPDATA%\session-foundry` on
Windows. If you let `sf-setup` keep your Supabase access token, revoke it
[in Supabase](https://supabase.com/dashboard/account/tokens).

## More

All of this is on the [documentation site](https://l-ndr.github.io/session-foundry/) too, with every command.

- [How sf works](docs/how-it-works.md): what goes up, what runs in the
  background, search, and working on other machines.
- [sf for agents](docs/agents.md): the MCP server, the API, and saving chats and
  cloud sessions.
- [Teams](docs/teams.md): sharing sessions with others.
- [The web app](docs/web-app.md): your sessions in a browser, on your own computer: read them, write to them, and attach to them.
- [Security](SECURITY.md): what sf protects, against whom, and what it doesn't.

## Development

```sh
npm test                    # build and unit tests
node cli/test/e2e/run.mjs   # the real claude and codex CLIs against a local fake model
```

[CONTRIBUTING.md](CONTRIBUTING.md) says how to send a change, and
[AGENTS.md](AGENTS.md) has the layout and conventions. The web app is in [web/](web/README.md).

## License

[MIT](LICENSE). The Rust crates inside the native program keep their own
licences, listed in `cli/native/THIRD_PARTY_LICENSES.txt` in the npm package.

Session Foundry is an independent project, not made or endorsed by Anthropic,
OpenAI or Supabase. Claude, Codex and Supabase are their owners' trademarks.
