# Session Foundry

[![npm](https://img.shields.io/npm/v/session-foundry)](https://www.npmjs.com/package/session-foundry)
[![CI](https://github.com/l-ndr/session-foundry/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/l-ndr/session-foundry/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Sessions hold the context your agents need: what was said, decided and done.
`sf` brings them together from every machine in one place, where you and your
agents can search them. It continues any coding session wherever you are: in the
same agent, under another account, on another machine, or in a different agent.
[Add-ons](docs/addons.md) bring in other conversations for an agent to read, such
as the WhatsApp chats you pick.

It reads the transcripts Claude Code and Codex already write, so you keep
running `claude`, `codex` or the VS Code extension as usual. Sync goes through
a [provider](docs/providers.md), such as a Supabase project you own. Secrets are removed on your machine
before anything is uploaded. Your sessions are then stored readable there, so you can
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
npm link            # puts `sf` on your PATH; then open a new terminal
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
sf fork [id] ["prompt"]     # start a new session from it, with its history
sf fork [id] --agent codex  # the same, in the other agent; --account work: another account
sf new claude "fix the flaky test"
sf rm <id>                  # trash a local file for 7 days or hide a cloud session
sf restore [id]             # bring it back; alone, it lists the trash
```

**In a browser.** `sf setup --provider local` opens the same sessions as a web page: read and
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

**Add-ons** bring in sessions from anywhere else, to search and give to an agent
as context. The first saves the WhatsApp chats you pick, on a Mac. [Use one, or make one](docs/addons.md).

## Sync your machines

**Through [sessionfoundry.ai](https://sessionfoundry.ai)**, by invitation for now, there is no project to set up:
[install](#install) sf, press **Get a code** on the site's **Add a machine** page, run
`sf login sessionfoundry.ai` and type the code. The rest of this section is for a
project of your own.

**First machine.** sf syncs through a provider: a server at an address, which keeps your sessions.
This one is a database of your own; [others](docs/providers.md) work the same way. Create a dedicated [Supabase](https://supabase.com/dashboard) project
(the free plan is fine). The sign-up allowlist applies to the entire project. Run

```sh
sf setup --provider supabase
```

sf downloads that provider's setup program, and asks before it runs it. The program asks for a Supabase [access token](https://supabase.com/dashboard/account/tokens),
which project to use and your email, and sets the project up so that only you can
use it. Then it shows the `sf login` command that signs this machine in, and a
one-time code for it. `sf login` shows a recovery code: save it. You need it only
to add a machine when you have none at hand.

**Every other machine.**

1. On a machine that is set up, run `sf trust machine`. It shows a one-time code
   (10 minutes) and the two commands for the new machine.
2. On the new machine, run them, in your own terminal, and type the code:

   ```sh
   npm install -g session-foundry
   sf login <project-ref>.supabase.co/functions/v1/sf-api
   ```

   Or paste the line it also prints into Claude Code or Codex there, which does
   everything but the sign-in.

`sf login` asks one more thing: whether your other machines and your agents may
use sf there. Then it starts syncing and lists what is left for you, such as
typing `/hooks` in Codex once per account, so that Codex trusts sf's hooks.
`sf machines` should show the machine online within a minute.

A code from **Add a machine** in the [web app](docs/web-app.md) works too, with your
recovery code. Lost that? `sf trust recovery` on any machine that is in makes a new one.

**Who has access.** `sf trust` lists every machine, browser, app and token that can
reach your sessions. `sf trust rm <name>` removes one, such as a machine you lost.

**On a Mac,** sessions under `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud
Drive wait until you give sf's background program, `sf-check`, Full Disk Access.
[Here is how](docs/how-it-works.md#macos-protected-folders).

**What goes up** is what you see in the agent's console, with secrets removed,
and documents the agent wrote. That is enough to read, search and fork any
session from any machine, even when the other one is off.
[You can send more or less](docs/how-it-works.md#what-goes-up).

**Update** with `sf upgrade` here, which also repairs sf's hooks and background sync, or `sf upgrade --all` for every machine
(`sf replies --wait 15` shows how each went). When your provider needs an update
too, sf says so, with the command: run it once, on any machine.

## Work on other machines

```sh
sf inbox                   # what needs you and what is running, on every machine
sf new claude --on studio --dir shop --name "Update dependencies" "update the dependencies"
sf send k3f9 "run the tests and fix what fails"
sf send k3f9 --now "stop, use the staging db"      # interrupts, then it carries on
sf replies --wait 10       # wait for the next answer to anything you sent
sf stop <message>          # take back what its machine hasn't picked up yet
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

`sf login` asks whether your other machines may do this to the sessions here, including
those open in a terminal. `sf remote on` and `sf remote off` change it later. Agents keep their normal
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

**From one chat.** With remote control on, Claude Code and Codex here know how to run
sf for you, so you can ask any session what the others are doing.

## Remove sf

On each machine, run `sf logout` before you uninstall sf. It signs the machine
out and removes its keys, stops the background sync, and takes sf's hooks and
skill out of Claude Code and Codex, which all point into the package.

```sh
sf logout
npm uninstall -g session-foundry
```

If you uninstalled first, install it again, run these, and uninstall. If you
connected `sf mcp` to an agent, run `claude mcp remove sf` or `codex mcp remove sf` too (`sf-local` for `sf mcp --local`).

Your sessions are not touched. What you uploaded stays in your Supabase project,
and the machine stays in `sf machines`, offline. sf's own folder stays too:
`~/Library/Application Support/session-foundry` on a Mac,
`~/.local/state/session-foundry` on Linux, `%LOCALAPPDATA%\session-foundry` on
Windows. If you let the setup keep your Supabase access token, revoke it
[in Supabase](https://supabase.com/dashboard/account/tokens).

## More

All of this is on the [documentation site](https://l-ndr.github.io/session-foundry/) too, with every command.

- [How sf works](docs/how-it-works.md): what goes up, what runs in the
  background, search, and working on other machines.
- [Providers](docs/providers.md): where your sessions sync to, and how to make a provider of your own.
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
