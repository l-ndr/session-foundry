# AGENTS.md

Guide for coding agents (and humans) working on this repo. This is the single
source of truth: `CLAUDE.md` and `GEMINI.md` only point here. Update this file
rather than adding instructions to those.

## What this is

`sf` (Session Foundry) is a CLI that brings every session on every machine
together. A session is the context an agent needs: what was said, decided and
done, whether in a coding agent (Claude Code, Codex) or in what an add-on brings,
such as a WhatsApp chat. All of them are listed, searched and given to an agent to
read. A coding agent's can also be continued: in the same agent, under another
account, on another machine, or in a different agent. sf reads the transcripts the
agents already write, and what add-ons print. Optional sync goes through a
provider, a server that answers the sf API (`api/`), such as a Supabase project the user owns, with content redacted on the
machine before upload. See `README.md` for the user-facing view and
`docs/` for how it works.

Asked to *use* sf rather than change it (install it, set up a machine, check
on sessions, send work to another machine)? Follow the skills below instead
of reading the code: `sf-setup` to install and set up, `sf-control` to drive
sessions. `sf --help` and `sf <command> --help` are the command reference.

## Commands

```sh
npm install                 # dev deps only: TypeScript, Node's types, and PGlite with pgvector (the local provider's database, for its tests), and marked (the documentation site)
npm run build               # tsc -> dist/
npm test                    # build (the native program too, if this version is missing) + all unit tests
node --test dist/cli/test/sync.test.js        # one file, after a build
node --test --test-name-pattern "redact" dist/cli/test/sync.test.js
node cli/test/e2e/run.mjs       # end-to-end, after a build (see below)
npm run sf -- ls --all      # run the built CLI without npm link
npm run docs                # the documentation site, in dist/site/; fails on a broken link
```

- Node 22+. ESM only (`"type": "module"`, `NodeNext`), so relative imports end
  in `.js` even in `.ts` files.
- Tests import from `../src/...` and run from `dist/`, so always rebuild
  before running a single test file. `npm test` does this for you.
- The e2e test runs the real `claude` and `codex` CLIs in a throwaway `HOME`
  against a local fake model server (`cli/test/e2e/fake-llm.mjs`). It needs both
  binaries on PATH (or `CLAUDE_BIN` / `CODEX_BIN`) and uses no accounts. The agents
  also call their makers by themselves (updates, feature flags); the test points their
  proxy at a closed local port, so those calls fail on the machine instead of going
  out. Run it whenever you touch an adapter, `translate.ts`,
  `fork.ts`, `cli/src/remote/host.ts` or the hooks (`cli/src/remote/hook.ts`,
  `cli/src/hooks.ts`); unit tests alone don't prove the agents accept what we
  write.
- CI: `ci.yml` runs the tests of the parts a change touches;
  `native.yml` builds the native program for each system and publishes it from main;
  `e2e.yml` runs the e2e test, weekly too; `full-ci.yml` starts those three when a pull request
  gets the `full-ci` label, and is the only one that listens for labels (a run that a label starts
  and then skips counts as passed); `release.yml` stages a version on npm, for a maintainer to approve there, from a version
  tag, `addon.yml` an add-on from its own, and `provider.yml` a provider from its own (`docs/releasing.md`); `docs.yml` publishes the documentation site from main, with no release. Actions are pinned to a commit, with the version in a comment.
- **Packages are built only for a release**: a pull request that raises the version in `package.json` also runs
  `native.yml` and installs the npm package, and one that raises an add-on's or a provider's version tries its package (`addon.yml`, `provider.yml`).
  The others only test. After a change to the scheduler or other platform code, start `native.yml` by hand on the branch:
  only it installs the background service for real, and otherwise main is the first to try.
- **A pull request here is tested on every system**: Linux, macOS and Windows, and the e2e
  test, at no cost, because the repository is public. A private copy pays for its minutes, so there a
  pull request gets one Linux job, and the `full-ci` label adds the rest. Run the tests on your own
  machine before you push, and push once rather than often.
- There is no linter or formatter config. Match the existing style: 2 spaces,
  single quotes, semicolons, ~120 columns.

## Skills

Task guides for agents live in `.agents/skills/<name>/SKILL.md` (the folder
Codex scans; `.claude/skills/` symlinks to the same files for Claude Code).
Harnesses without skill support can read the file directly.

- `sf-setup`: install `sf` on a machine and set up sync, the daemon and remote
  control, leaving only sign-ins and secrets to the user. Use it when asked to
  install or set up Session Foundry.
- `sf-control`: drive sessions on all the user's machines with `sf`. `sf remote on` adds
  it to every session, and `sf remote off` takes it out.
- `sf-peers`: before starting, branching or pushing, the agent uses existing
  sf commands to find the active sessions and works out overlaps itself.
  Users copy it into any project's `.claude/skills/` and `.agents/skills/`.

Keep skills in step with the CLI: if you change `sf setup`, `login`, `trust`,
`sync on` or `doctor` behaviour, update `sf-setup` too; for the remote commands
and their `--json` output, `sf-control`.

Adding a machine is described in three places that must agree: `README.md`
(Install and "Every other machine"), the `sf-setup` skill, and `inviteText()` in
`cli/src/invite.ts` (what `sf trust machine` prints). Write them with placeholders
only (`<project-ref>`, `<your email>`), never a real
project, key, email or machine name. All three say: install with npm; then the user runs
`sf login <address>` (a website, or `<project-ref>.supabase.co/functions/v1/sf-api`) in their own terminal and types the one-time code
there. README and the skill also say: from a clone, `npm link`
puts `sf` on the PATH, in a new terminal, or it is "command not found"; on macOS, Full Disk Access for `sf-check`; `/hooks` in Codex once
per account after `sf remote on`.

## Layout

The repository has a folder per part:

- `api/`: the sf API, what sf asks of a provider: `openapi.json` is the contract, `types.ts` sf's own types for it,
  `groups.ts` which operations are required. Change the contract and the types together (`api/test/types.test.ts` holds one to the
  other); an operation's meaning never changes, so something new is a new optional field or operation. `api/test/contract.ts` is what
  every provider has to pass; it runs against the fake one there, and against any address with `SF_API_PROVIDER`.
- `cli/`: the `sf` command (`src/`), its native program (`native/`) and their tests (`test/`).
- `providers/`: sf's own providers, each what `sf setup --provider <name>` installs and runs, an npm package released by itself
  (`provider.yml`). `providers/supabase/` sets up a Supabase project: its program (`src/`), the database (`schema.sql`,
  `auto-embed.sql`) and the Edge Functions (`functions/`). `providers/local/` is the web app on this machine's sessions with no
  account: a database inside Node that runs the same `schema.sql`, and the sf API on it.
- `web/`: the web app, which people start on their own computer (`docs/web-app.md`). It has its own dependencies and its own guide, `web/AGENTS.md`. sessionfoundry.ai is the same app with plans, in a repository of its own that copies this folder.

- `addons/`: add-ons for sf (`docs/addons.md`), each a whole of its own: program, guide, tests and npm package. Only its tests use anything of sf's. It is released by itself (`addon.yml`).

`package.json` at the top is sf's npm package, which has nothing of `providers/` or `web/`. The build keeps the folders: `cli/src/cli.ts`
becomes `dist/cli/src/cli.js`. `providers/pack.mjs` makes a provider's package from the `files` in its own `package.json`, with the same
folders again (`providers/root.ts`), so its files find each other in both; the local one has `web/` as source, and builds it on the user's machine.

They meet only in the sf API. A provider's setup changes the provider; `sf` changes the machine and never the provider. Nothing in `cli/` or
`web/` names a provider or asks it in its own way (`cli/test/providers.test.ts`; `known.json` is what is left from before), and nothing in `cli/` imports
from `providers/`. A provider uses of `cli/` only `session-foundry/provider` (`cli/src/provider.ts`): other people's build on it too, so keep it
small, keep what is there as it is, and list it in `docs/providers.md`. The Supabase project keeps a whole number, `SETUP_VERSION`
(`providers/supabase/src/provision.ts`). Raise it with a change to its database or functions, and with it the package's version. sf and the web app know no number: an operation the provider lacks
says what updates it, and `sf upgrade` and `sf doctor` ask npm about the package the provider's discovery names (`providerUpdate` in `cli/src/update.ts`).
With a security fix, the version before it is marked deprecated on npm with the reason, which sf then shows.
The database goes first: a change there must work with the sf and the web app people still run.

Each module starts with a comment on what it does and why; this is the map.

| Path | What it does |
| --- | --- |
| `cli/src/cli.ts`, `cli/src/commands.ts`, `cli/src/help.ts`, `cli/src/cli/` | Entry (Node's compile cache, then the rest); `commands.ts` parses the arguments and runs each command, loading what only some commands need when they run; `help.ts` has `OVERVIEW` (`sf --help`, one screen), `HELP` (the command reference), `COMMAND_FLAGS`, `SUBCOMMAND_FLAGS` and `OPTIONS`; `cli/` the commands' parts by kind: `sessions.ts` (ls, search, show, status, fork, rm), `remote.ts` (queuing, `expect`, `--wait`, replies), `trust.ts` (who has access, letting something in, removing it: for a person at a terminal only), `machine.ts` (accounts, upgrade --on, sync settings, skills), `common.ts` (`die`, prompts). |
| `cli/src/model.ts` | The shared session format (`SfSession`, `SfEvent`, `SessionInfo`). |
| `cli/src/agents/` | One adapter per agent (`claude.ts`, `codex.ts`) implementing `AgentAdapter` in `index.ts`: find, read, write, fork, resume, start, login. |
| `cli/src/addons.ts`, `cli/src/agents/addon.ts`, `cli/native/src/addons.rs`, `addons/` | `sf addons` and `sf <name>`: programs that bring what is no coding agent's, by the standard in `docs/addons.md`. `addons.rs` runs each one and keeps what it prints as transcripts in the state folder's `addons/`, which upload like an agent's; so redaction, the schema and the uploader are the same for all. Their sessions are only read (`isAgent` in `model.ts`, `readerOf` in `agents/index.ts`) and never a team's (`sf_place_session` in the schema). Only a person at a terminal adds one; there is no MCP tool for it, on purpose. `addons/whatsapp/` is the first, in plain JavaScript and with a package of its own: sf's package doesn't have it. |
| `cli/src/agents/claude-cloud.ts` | Claude's cloud sessions (a project's threads): `sf send` to one and `sf sync <link>`, through Claude Code's `--cloud` and `--teleport`, saved with the API's `telemetry`. |
| `cli/src/translate.ts`, `cli/src/fork.ts` | `sf fork`: always a new session (fork, translation into the other agent, or handoff), never the original continued (`sf send` and `sf attach` do that). |
| `cli/src/catalog.ts`, `cli/src/accounts.ts` | Sessions across accounts, short ids, local search; accounts = agent config folders (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), adopted in place. |
| `cli/src/auth.ts` | Whether each account is signed in (the agents' own status commands); the encrypted report on `sf_machines.accounts`, hourly and after sign-ins. |
| `cli/src/update.ts` | `sf upgrade` updating sf itself: npm, or `git pull --ff-only` on a clean `main` and a rebuild; then the new build repairs the hooks and the skill, says whether the provider needs an update, and restarts background sync only if it changed or doesn't run. The two command lines it does that with (`HANDOVER` there) are what released versions run on the new build, so they stay as they are, though no one types them. |
| `cli/src/invite.ts`, `cli/src/skills.ts` | The text of `sf trust machine`; the `sf-control` skill that `sf remote on` puts in each agent. |
| `cli/src/overview.ts`, `cli/src/sync/progress.ts`, `cli/native/src/progress.rs` | What is going on (`sf inbox`, plain `sf`, the plan in `sf status`): `progress.rs` reads each transcript's plan or latest step, the question its turn ended in, and Claude Code's `sessions/<pid>.json` and `jobs/<id>/state.json` for sessions that wait on something they left running or on their person (`needs`), and writes `sf_sessions.progress` at most once a minute; `progress.ts` reads it back. |
| `cli/src/program.ts` | How to start claude or codex without a shell; on Windows, what npm's `.cmd` starts. Start an agent only through it: arguments can be anyone's text. |
| `cli/src/trash.ts`, `picker.ts`, `render.ts`, `prompt.ts`, `doctor.ts`, `util.ts` | `sf rm` / `restore` (7-day trash), terminal UI, prompts, `sf doctor` (its sync part is `sync/status.ts`), helpers. |
| `cli/src/sync/` | `api.ts` (the client for the sf API: discovery, the sign-in and its renewal, retries, lists page by page, files by links), `provider.ts` (the provider's address and this machine's settings, `provider.json`, and what a typed address is; `known.json` is all that sf knows of one provider by name), `crypto.ts` (key wrap, remote-control encryption, readable `p1.`/`c0.` content), `redact.ts` (Node's way to the native redactor), `engine.ts` (`nativePush`; pull, readers, prune), `daemon.ts` (the schedulers; `NATIVE_VERSION`), `connect.ts` (the signed-in provider and its keys), `status.ts` (what `sf doctor` says of sync), `check.ts`, `work.ts` + `work-main.ts` (Node's part of the background work: commands and the hourly account report), `signin.ts` (`login`, which makes the key on the first machine / `logout` / pairing), `credstore.ts`, `shellenv.ts` (the login shell's variables, through `sf-check --shell-env`), `http.ts`. |
| `cli/native/` | `sf-check`, the one native program (Rust). `check.rs` is the per-minute check; `--sync` (`work.rs`) the work it starts: upload (`engine.rs`, `steps.rs` for what the console shows, `slim.rs` for what a transcript line leaves out, `files.rs`), the one `beat` (heartbeat, progress, whether commands wait) and the listener for live updates (`listen.rs`, `ws.rs`). Also `--push` (every upload), `--hook` and `--wait` (terminal hooks), `--pty` (a terminal for sf attach's real screen, `pty.rs`), `--redact` and `--shell-env` (for Node), `--probe` (tests). `api.rs` is its client for the sf API: discovery (kept for a day in `provider-answers.json`), retries, refusals. `catalog.rs`, `crypto.rs`, `paths.rs` and `store.rs` do what the TypeScript of the same part does, with the same files and formats. `redact/` compiles `redact.rs` to WebAssembly for sf-api (`bin/redact.wasm.js`, not committed). `npm run native` builds or downloads both; `.github/workflows/native.yml` publishes it from main. |
| `cli/src/remote/` | Remote control: `device.ts` (Ed25519 device keys, X25519 seal keys, trust list, the machines' signed names), `protocol.ts` (signed, encrypted commands and live events; teammates' sealed to the target's key), `service.ts` (the machine side), `client.ts` (the sender side), `browser.ts` (the web app's Attach: a key per browser, its few commands), `host.ts` (Codex app-server; Claude stream-json on Windows), `codex-server.ts`, `claude-bg.ts` (`claude --bg`), `login.ts`, `replies.ts` (`sf replies`, one list per chat), `states.ts` (the hosted sessions' states, for `sf ls`), `realtime.ts` (Node's side of the provider's live updates), `attach.ts` + `follow.ts` (sf's own view), `type-in.ts` (a message typed on that screen as the person's own turn), `screen.ts` (the agent's own screen: `claude attach` in `sf-check --pty`, `cli/native/src/pty.rs`, or the viewer's Codex through `codex app-server proxy` there, over an encrypted channel of the provider's live updates), `policy.ts`, `upgrade.ts`, and `terminal.ts` + `hook.ts` + `hook-main.ts` (sessions open in a terminal, through the agents' hooks and files in the state folder). |
| `providers/supabase/functions/sf-api/`, `cli/src/mcp.ts`, `cli/src/mcp-push.ts` | The API and MCP server: one list of operations (`OPS`, which only read, but for `save` and the web app's `skills_save`, `skills_rm` and `skills_restore`) behind `POST /sf-api/<operation>` and `POST /sf-api/mcp`, run with the caller's token so RLS applies; long-lived tokens (`sf trust`). `sf mcp` pipes to it with the machine's sign-in and adds the tools that need the machine (`TOOLS` in `api/tools.ts`), MCP 2026-07-28 tasks and the `session.needs_you` event. A new read operation goes in `OPS` only. It also takes the sessions no machine uploads: `save` for chats, `POST /sf-api/telemetry` for Claude Code's cloud sessions; both redact with `cli/native/redact` and store through `sf_save` in the schema. Tested in `cli/test/api.test.ts`. |
| `providers/supabase/functions/sf-api/v1.ts` | The sf API (`api/openapi.json`) on Supabase, under `sf-api/v1`, and its discovery: signing in, ending sign-ins, the vector of a search, a new machine's one-time code, the agents' door (`mcp`, `save`, `telemetry`: the same code as in `index.ts`), and every operation a long-lived token may ask (`FOR_TOKENS`: what it reads through `OPS`, no more and no less). The others sf calls in the database by themselves (`DIRECT`), so an operation that also needs Supabase Auth must not be listed there. Tested in `cli/test/api-v1.test.ts`, and with the database in `cli/test/api-functions.test.ts`. |
| `providers/supabase/functions/sf-pair/` | Pairing: spends a one-time code (`sf_pair_claim`) and signs the new machine in with a magic-link token hash; the code itself never leaves the machines (`pairingSecrets`), or the web app's server for one from Add a machine (`web/lib/machine-code.ts`, `app_pair_create`), which brings no key. |
| `cli/src/sync/search.ts`, `providers/supabase/functions/sf-embed/` | `sf search`: `sf_hybrid_search` (Postgres full text + pgvector, reciprocal rank fusion) and vectors from Supabase's `gte-small`; full text in `sf_chunks`; `providers/supabase/auto-embed.sql` has pg_cron embed new messages. |
| `cli/src/sync/files.ts` | `sf files`: documents sessions wrote, uploaded by `files.rs` (document types only, redacted). |
| `cli/src/team.ts` | `sf team` (teams, IAM-style). A front end only: every check and change is an operation of the provider's, on Supabase a database function in `providers/supabase/schema.sql` (`sf_authorize_for`, `sf_compile`, `sf_team_command`, `sf_audit`). Tested in Postgres by `cli/test/teams.test.ts` (`cli/test/pg.ts`; skipped without Postgres + pgvector, or as root). The one thing it does itself: `put machine` and `rm machine` carry the machine's own yes to teammates' commands to that machine (`remote.json` here, or a signed `team` command to another of the person's machines). |
| `cli/src/load.ts` | How busy each machine is (`cli/native/src/load.rs` with the heartbeat), the busy rule and suggestions for `sf new`. |
| `cli/src/sync/skills.ts` | `sf skills`: the manager session's SKILL.md files, in the cloud only (`sf_skill_save` on Supabase, last 20 versions); of the agents only `sf mcp --manager` sees them. The web app's Skills page writes them through sf-api, for someone signed in and never with a token. What a SKILL.md must be (`checkSkill`) is in `tools.ts`, for both. |
| `cli/src/remote/switch.ts`, `cli/src/hooks.ts` | `sf remote on/off`: the policy, and sf's hooks in each account's Claude `settings.json` / Codex `hooks.json`, touching only sf's entries. |
| `providers/local/src/` | `sf setup --provider local`: `cli.ts` (help), `local.ts` (what it does, in order), `install.ts` (npm ci and `next build` of `web/` into the state folder, once per version, from its lockfile), `db.ts` (PGlite with the real `schema.sql`), `rest.ts` (the PostgREST requests sf-api makes, as SQL under RLS; it only reads), `api.ts` (the sf API: each operation is the database function of its name), `server.ts` (sign-in, files in a folder, sf-api itself for agents, and `sf-local/<command>` for the page's buttons). sf's side is `cli/src/local.ts` (its state folder, and how `sf mcp --local` gets there: `SF_LOCAL` in the environment) and `cli/src/remote/here.ts` (this computer as its one machine: the remote-control service on that provider). The app knows it by `web/lib/local.ts`. |
| `cli/src/provider-setup.ts`, `cli/src/provenance.ts`, `cli/src/npm.ts` | `sf setup --provider`: which package a name is, installing it in the state folder's `providers/`, the question before a new version runs, and for a short name the proof that this repository's `provider.yml` built it. |
| `providers/supabase/src/` | `sf setup --provider supabase`: `cli.ts` (arguments, help), `setup.ts` (what it does, in order), `provision.ts` (the Management API: SQL, Edge Functions, the version, the access token). |
| `providers/supabase/schema.sql` | The whole database and the `sf-traces` bucket, idempotent, RLS on every table. A change to it or a function that sf or the web app needs raises `SETUP_VERSION`. What only the web app calls is at the end and starts with `app_` (tested in `providers/supabase/test/database.test.ts`). Before it, one `sf_api_<operation>(jsonb)` for each operation of the API that needs only the database: they run as the caller, start with `sf_call_start` and end with `sf_call_failed`. `cli/test/api-functions.test.ts` holds them to the contract, in Postgres and in PGlite, and `cli/test/api-teams.test.ts` tests what teammates and tokens reach through them and how many rows each reads. |
| `cli/test/` | Unit tests, fixtures (one Claude and one Codex transcript), fakes (`fake-supabase.ts`, `fake-api.ts`: the sf API on the same rows, holding each request to the contract; `pg.ts`), the e2e harness. |

## Conventions

- **No runtime dependencies.** The local provider alone has some (`providers/local/package.json`, and `web/package.json` when it first runs), never sf's own package. Use Node built-ins only (`node:crypto`,
  `node:test`, global `fetch` for HTTP). Adding a dependency needs a
  strong reason; say why in the PR.
- **Adapters own their format.** Agent-specific knowledge stays in
  `cli/src/agents/<agent>.ts`; everything else works on `SfSession`. A new agent
  (e.g. Gemini) means a new adapter plus an entry in `AgentName`/`AGENTS` and
  `ADAPTERS`.
- **The core reads Claude Code and Codex; everything else is an add-on.** So what people read says "session", and
  "coding agent" only where it is true of those alone (starting, sending, attaching, accounts).
  An add-on follows `docs/addons.md`, and nothing in
  `cli/`, `providers/` or `web/` knows one by name. What add-ons need more goes in the standard, for all of them. People
  build on it, so a change that breaks an add-on raises `standard` (`STANDARD` in `addons.ts` and `addons.rs`).
- **A subagent is part of its session.** Agents keep a subagent's transcript in a file of its own, Codex among the
  sessions. The adapter says whose it is (`partOf` in `SessionInfo`, `part_of` in `agents.rs`), and then it is no session:
  not listed, not uploaded. What it answered is in its session's steps (`heard_from`), its documents are its session's, and `sf rm` takes it along.
- **Never modify a user's original transcript.** Forking or translating a
  session writes a new file (new native id); `sf rm` moves to the trash.
- **Written transcripts must resume.** Rules:
  - Claude: every `tool_use` is answered in the next message; avoid
    consecutive assistant entries; messages sf writes use model `<synthetic>`.
  - Codex: write legacy rollout lines (`{timestamp, type, payload}` with
    `session_meta` + `response_item`). Codex refuses to resume if
    `session_meta.model_provider` differs from the target's `config.toml`, so
    sf stamps the target account's provider. sf reads only `response_item`,
    `session_meta`, `turn_context` and `compacted` lines and ignores the rest,
    but for `progress.rs`, which also reads when a turn starts and ends (`event_msg`).
- **Session content is readable in Supabase.** The native upload writes it readable
  (`p1.`, `c0.`) so the database can search it, and Node reads only those
  (`readText` / `readBlob`). Redaction is the only thing between a secret and the
  cloud. Remote control (`sf_commands`, `sf_live`, `sf_machines.accounts`)
  stays encrypted and signed with the content key.
- **Sync storage.** The database holds only what a person reads (record,
  inputs, final replies in `sf_messages`; the steps in between, shortened as the
  agents' consoles do, in `sf_steps`, kept apart so search and embeddings stay
  small), and every session has it. Whole transcripts go to Storage as
  compressed files only when the user chose `sf sync set transcripts on` or
  `sf sync allow`. Reading another machine's session (`materialize` in
  `cli/sessions.ts`) uses the cloud alone and never asks that machine: the
  transcript if it is kept up to date there, else the saved conversation. A push
  without files leaves the row's `chunks` as they were (an older copy stays
  until `sf sync prune`, unread), and the upload marks such sessions
  `local` in meta. Files are never overwritten: upload new ones, point the session row
  (`chunks`) at them, then delete the replaced ones. Policies on tables with
  many rows use a subquery that runs once per statement, not a function per
  row, which times out.
- **Fast however many share the project.** What a person waits for must cost what
  *their* sessions cost, not everyone's:
  - Row-level security: one `sf_read` policy a table, starting with `owner_id = any (...)`
    so the owner's index is used, and separate policies for insert, update and delete. A
    `for all` policy, or a second one for reading, is ORed in and makes every read
    scan the whole table. `cli/test/teams.test.ts` checks the plans.
  - Under those policies Postgres won't use a text index (`@@` isn't leakproof), so
    `sf_search_hits` finds the rows as a security-definer function that applies the same rules
    itself, and returns only ids and ranks; `sf_hybrid_search` reads the text as the caller.
    A change to who may read goes in both.
  - The uploader saves up to 50 sessions in one `store_write` (`engine.rs`), and writes
    its state file once for them: that file lists every session, so writing it per session
    makes a first upload quadratic.
  - An answer has at most 1000 rows, whatever `limit` says: page with
    `Api.all` (`Caller.all` in sf-api).
- **Ask the provider only for what is shown.** Agents run sf again and again, and each byte counts against the project's
  egress (5 GB a month on the free plan). The list of every session is about half a megabyte per thousand, so only
  `sf ls`, plain `sf` and an id nobody has seen yet take it (`everySession(true)`). A command about a session
  uses `sessionById`, and one that names a few uses `sessionsOf`. `cli/test/cloud.test.ts` checks what each asks for.
- **Nothing stays running.** A check runs every minute on every machine, so
  `cli/native/src/check.rs` must stay tiny: no settings, keys or network. Besides the
  schedule it looks only at file names and dates in the state folder's
  `terminals/`, `inbox/` and `outbox/` (`look_is_due`), to look for commands every
  minute while a terminal session with sf's hooks is open, and at the
  schedule's `peek` time (`peek_is_due`), when the work asks the provider whether
  commands wait. The one exception to nothing running, made so that
  any command reaches an idle machine in a second: the work then waits on
  the provider's live updates (`cli/native/src/listen.rs`, about 6 MB, no Node, no content
  key) in place of the scheduled run, runs the check itself every minute with
  `SF_LISTENING=1`, and ends only when the connection drops or stops answering
  heartbeats, or its program file changes (an update; `cli/native/get.mjs` renames
  the new one over it, which Windows allows for a running .exe); the next
  check starts it again. Without live updates it asks once
  (`peek`). Keep it that small. Everything it needs is in the `schedule` file
  that `work.rs` writes.
  Raise the version in `cli/native/Cargo.toml` (and `cli/native/redact/Cargo.toml`) with any change to `cli/native/`, since
  each version is published once, and `NATIVE_VERSION` in `daemon.ts` with it:
  sf uses only the program it was written for, so a binary left over from
  before an update never uploads with older rules (`cli/test/native-sync.test.ts`
  checks the two agree). Don't call the global `fetch` in `work.ts`; its first
  use loads over 20 MB.
- **The service runs at normal priority.** Every session sf starts, and every
  build or test it runs, inherits the scheduler's class from the service, so
  never put the service in a background or low-priority class (launchd
  `ProcessType` other than `Interactive`, `Nice`, `LowPriorityIO`; systemd
  `Nice=`, `CPUWeight=`, `IOSchedulingClass=`; Task Scheduler `Priority` 7 or
  more, its default). In a background launchd agent those sessions run
  about 10x slower. To keep sf's own work light, make the work small
  instead. `cli/test/daemon.test.ts` checks the service files, `cli/native/try-service.mjs`
  asks the real schedulers (`serviceThrottle`), and `sf doctor` warns.
- **Never block on a protected folder.** On macOS, listing a folder under
  `~/Documents`, `~/Desktop`, iCloud and the like can wait forever in a
  background process (TCC), and launchd starts no new check while a run hangs.
  `add_repo` (`cli/native/src/redact.rs`) lists those with a time limit and fails the
  session (closed) when it can't; the native work also stops itself after 10 minutes
  without progress. Read session folders only through it.
- **One uploader.** Every upload is the native program's (`cli/native/src/engine.rs`),
  for the daemon, `sf sync` and remote requests alike; Node only reads what it
  wrote. There is one redactor too, `cli/native/src/redact.rs`; Node uses it
  through `sf-check --redact` (`redact` in `cli/src/sync/redact.ts`). Its rules
  are JavaScript's (lookbehind, `\s`, `\w`,
  non-unicode `/i`, UTF-16 lengths; `redact.rs` and `js.rs`), so changing that
  means raising `REDACT_VERSION`, which uploads every session again. `sync-state.json`
  dates are compared exactly, so serde_json keeps `float_roundtrip`. Its crates
  are listed in `SECURITY.md`; adding one needs the same strong reason as a
  Node dependency.
- **CLI flags are per command** (`COMMAND_FLAGS` in `help.ts`, `SUBCOMMAND_FLAGS`
  where its subcommands differ): add a new flag
  there for each command that takes it, and give read-only commands `--json`.
- **One job, one command; one command, one endpoint.** Before adding a command
  or flag, look for the one that does it already, and give no command a second
  name. Renaming one removes the old name from everything: no alias, no hint. An API
  operation (`OPS` in sf-api) or MCP tool (`TOOLS` in `api/tools.ts`) has its
  command's name (`sf skills show` is `skills_show`) and takes its arguments
  and flags by their names. What only reads the cloud goes in `OPS`; what needs
  a machine's keys goes in `TOOLS`, which runs the command itself. Commands for a person at a terminal, and those that set up a
  machine or decide access, have neither (`sf trust` alone, the list, has a tool that only reads). The one endpoint without a command
  is `save` (`app` in `OPS`), since only an app's chat can save itself. `cli/test/commands.test.ts` checks it.
- **`sf --help` stays on one screen** (`OVERVIEW` in `help.ts`: a line a command);
  everything else is in `HELP`, the command reference, for people and agents.
  `sf <command> --help` prints that command's lines from it (a line starting
  `  sf <command>`, plus the lines indented under it, plus a two-space note
  whose first line names the command) and its flags from `COMMAND_FLAGS`.
  So every command needs an entry, and every flag it takes must appear in
  it; `cli/test/help.test.ts` checks both.
- **Nothing waits for another machine.** Commands that reach another machine
  return once the command is queued, with `expect` (how soon it gets there) in
  `--json`; `sf replies` collects what came of it, and `--wait` is the only
  way to block. Keep new remote commands the same, and keep `sf-control`'s
  answer-now-then-ask flow true.
- **Messages say what to do next.** An error or warning names the command
  that fixes it (`Run sf login`, `sf remote on, there`), in plain words, and
  `die()` in `cli/common.ts` exits non-zero. Not being signed in is `NOT_SIGNED_IN`.
- **Environment overrides for tests:** `SF_STATE_DIR` (sf state),
  `SF_HOME_OVERRIDE` (home dir), `SF_CREDSTORE=file` (skip OS keychain),
  `SF_PROVIDER` (the address of the provider),
  `SF_RETRY_MS` (its first wait before it asks again), `SF_MAX_MB` (the size a
  transcript stays local above). Tests must never touch the real
  `~/.claude`, `~/.codex` or OS credential store; set these before importing.
- **Comments explain why**, in plain sentences, at the top of a module or
  above non-obvious code. Keep CLI output short and in plain language.
- **Few settings.** Pick the behaviour that is right for nearly everyone and
  leave out the flag. A new option needs a person who needs it.
- Update `README.md` (what a new user needs, kept short) or `docs/` (how it
  works, agents, teams), which are also the documentation site (`docs/site/build.mjs`; a new page goes in `PAGES` there), when user-visible behaviour or commands change, and
  `cli/src/help.ts` with it.

## Security rules

Transcripts contain whatever tools printed: keys, `.env` files, tokens,
private code. Treat them as secret.

- Never commit secrets, real transcripts, real emails, machine names or
  Supabase URLs/keys. Fixtures are hand-written and fake. Build fake tokens at
  runtime in tests (see `cli/test/sync.test.ts`) so secret scanners don't flag the
  repo. `.env*` files are gitignored; keep it that way.
- Don't read the user's real transcripts or agent login files (`~/.claude*`,
  `~/.codex*`) unless asked; reproduce format questions with fixtures or the
  e2e harness instead.
- Everything uploaded passes through the redactor (`cli/native/src/redact.rs`):
  session content, then `plain_text` / `plain_blob`; saved skills through
  `redactText` in `saveSkill` (`cli/src/sync/skills.ts`), or in the web app through `env.redact` in `skills_save` (`sf-api`); remote-control text through
  `redact` (`cli/src/sync/redact.ts`, which runs `sf-check --redact` and fails
  closed), then `encryptText` (`cli/src/sync/crypto.ts`); chats and cloud sessions
  through `env.redact` in `save` (`sf-api`), the same `redact.rs`. Don't add an upload path
  that skips redaction: content is stored readable, so a secret it misses is in
  the cloud. Redact first and shorten after: half a secret matches no rule
  (`RAW_TEXT` in `agents.rs`). If you add a secret format to redact, add a test for it, and raise
  `REDACT_VERSION` in `redact.rs` (and in `sf-api`, so it is deployed again) so sessions already uploaded are uploaded again.
- The service uploads only after it has read the login shell's variables
  (`shellenv.rs`, and `loadShellEnv` before Node runs `sf-check --push` for a
  hosted session); without them, secrets set only there would go up
  unredacted. Keep it failing closed.
- Remote control rows (`sf_commands`, `sf_live`, `accounts`) read only with
  `decryptText`, which refuses plain records with a key loaded; the
  keyring can't be emptied or deleted through the API. Keep both: a
  stolen Supabase login must not be able to forge a command.
- Secrets never go on a command line (other processes can read it); pass
  them on stdin, as `credstore.ts` does. State goes through `makeStateDir()`
  (mode 700) and files with secrets are written mode 600.
- A Supabase access token (Management API: it can change everything in the
  user's Supabase account) is used only by `sf setup --provider supabase`
  (`providers/supabase/src/provision.ts`). It comes from `SUPABASE_ACCESS_TOKEN`, the Supabase CLI's
  login file, sf's credential store (`credstore.ts`, only after the user said
  yes), or a prompt in a terminal; never a command line, and never logged.
- A provider is reached only over https (`siteOf` in `provider.ts`), plain http only to
  loopback, and the token goes only to the address's own site.
- Session content (meta, messages, steps, transcript files) is stored
  readable after redaction, on purpose, so search can run in the
  database. Anything else with user content (remote control, account
  reports) must be encrypted.
- Every table in `providers/supabase/schema.sql` has row-level security scoped to the
  owner (the team tables, `sf_allowed_emails`, `sf_calls`, `sf_pairings` and `sf_private.embed`, the automatic vectors'
  secret, have no policies at all, so the API can't reach them). New tables need the same: add them to the RLS loop in the schema,
  and keep the schema safe to re-run. The file describes only the database as it is now. `schema.sql` must
  apply over the database of every released version: what it does to a table that exists stays in the file, written so that it can run again
  (`alter table ... add column if not exists`, a constraint added only where it is missing), and `providers/supabase/test/database.test.ts` applies the
  `schema.sql` of the newest `v*` tag, then this one. The one widening is teams: the read policy
  of each session table (`sf_read`) looks up `sf_grants` once per
  statement. Every team decision is in the database (`sf_authorize_for`);
  never check a permission in sf, the API or the app instead (a machine's own yes to
  teammates' commands, under remote commands below, comes on top of it, never in its place), and give any new
  security-definer function or sf-api operation that reaches someone else's
  data a test in `cli/test/teams.test.ts`. Self-maintenance reads (prune, trusted
  machines, account reports, load, inbox) filter `owner_id` to the caller,
  since team members' rows come back from plain reads too.
- A sign-in that was ended is refused from that moment, though Supabase would take its access token for up to
  an hour more: every table the API reaches has the restrictive policy `sf_signed_in`, which asks `sf_session_live()`
  once per statement, and the `sf-traces` bucket and the Realtime topics ask too. The loop that makes it covers every
  `sf_` table with a policy, so a new one has it. A security-definer function runs without the policies: one that reads
  or writes for its caller asks `sf_session_live()` itself, as `sf_check_machine` does. Nothing in the database can tell
  which machine is asking, so "the row's machine isn't revoked" keeps no machine out: ending its sign-in does, which is
  why `sf trust rm` ends every other one. A revoked machine's row is never deleted through the API, nor changed
  but in its team settings, and no other row takes its key (`sf_keep_revoked`).
- A machine's name is believed only when that machine signed it: `name_tag` on its row, made with the content key
  over the id and the name (`nameTag` in `cli/src/remote/device.ts`), as `device_key_tag` vouches for its key. Take a
  name only from `ownName`, `teamName` or `machineNames` there, which give the start of the id for one that doesn't
  check out, and never print or match `sf_machines.name` itself: it goes onto terminals, into agents' prompts and
  after `--on`. A teammate's can't be checked (no shared key), so it is held only to what a name may be made of,
  which the database enforces too (`sf_machines_name_safe`). The machine writes its name from its own settings
  (`ensureDeviceKey`, `setDeviceName`), never from the row.
- The content key is only ever stored wrapped (recovery code) in
  Supabase, and in the OS credential store or a 0600 file locally. Never log
  keys, recovery codes, access tokens or decrypted content.
- Remote/destructive operations (revoke, delete, remote send) must be
  explicit commands, never side effects.
- Only a person at a terminal sets up a provider (`provider-setup.ts`: it is a program, which then runs as them), and lets something in or removes it (`byPerson` in `cli/src/cli/common.ts`): an agent gets
  the line to pass on. A code or token printed in an agent's chat would be saved and uploaded with it.
- An agent approves only what it showed: `sf approve` and `sf deny` with `--json`
  or run in an agent's chat (`chatId`) need `--request` (`requestId` in
  `protocol.ts`), and refuse when the session
  waits on something else. Keep it required for every way in but a person at a
  terminal, who sees what they allow.
- A browser is let in only with a code from a machine (`sf trust browser`), and gets a
  key of its own (`browserKey`), never the content key. Keep its commands to `BROWSER_KINDS`, all of which need
  `sf remote on` there, the sign-ins (`login`, `login-code`) too, though they are in `MANAGE`. Its half of
  the format is `web/lib/wire.ts`; change both together. That machine signs the browser's id with its
  device key, and a machine takes a browser's command only while a machine in `trustedMachines()` signed
  for it (`letInBy` in `browser.ts`): the content key and a sign-in must not be enough to let one in.
  Its row (`sf_browsers`) is never deleted: removing sets `removed_at`, for good (`app_browser_remove`), and
  the read policy shows only rows without it, so whatever lists or trusts browsers finds a removed one gone.
- An app (the Claude app, over sf-api's MCP) acts only once a machine let it in (`sf trust app`), the same
  way but with a kind of its own: its code, key and signature pass for no browser's, nor a browser's for its. It sends one
  kind of command, `tool`, only to the machine that let it in, which runs the sf command itself (`askedByApp` in
  `service.ts`) and only one marked `app` in `tools.ts`. Mark none that signs an agent in, updates a machine or decides
  access. Its key is on its token's row, locked with the token (`tokenLock` in sf-api), of which
  there is only a hash: never store or log it any other way. The app goes with its token (`sf_token_gone`). What it sends counts
  as an agent's, so `approve` and `deny` need `request`.
- No character of a pairing code is stored or sent. The name of its row, the proof and the wrapping key
  all come from the slow function over the whole code (`pairingSecrets`, `browserPairingSecrets`, and
  `codeRow` in `web/lib/machine-code.ts` and `codeSecrets` in `web/lib/wire.ts`, which must agree), so a code wrong anywhere finds no row.
- Remote commands: every row in `sf_commands` and `sf_live` is encrypted with
  the content key and signed with the sender's device key (a browser's: with its own key). The receiver
  checks the signature against `trustedMachines()` (tag from the content
  key, not revoked) before decrypting. Policy (`remote.json`) stays local,
  never in Supabase, and that includes which team's members a machine takes
  commands from (`team` in the policy). The database decides every team
  question and keeps what the machine's owner offers the team (`team_commands`,
  `team_start` on `sf_machines`, changed only by `sf_permission_machine`), but
  that is an offer, which a sign-in alone can make: the machine takes a
  teammate's command only when its own policy agrees to that team, that kind and
  the offer its row holds now (`team_offer`, new with every change;
  `agreed` in `service.ts`), and it still needs `sf remote on`. Only the owner's
  keys write that yes: `sf team put machine` on the machine itself, or a
  `team` command from another of their machines, which is never a teammate's or
  a browser's to send. Write it nowhere else: what the database says is an offer, never a yes. A teammate's command has
  no content key behind it: its body is sealed to the machine's seal key and
  signed by the sender's device key, whose identity comes from the database
  (`sf_command_sender`), and only `TEAM_KINDS` are taken. Never let a remote command pick a permission mode, and
  never type into a session sf doesn't host, except through the agents' own
  hooks once the user ran `sf remote on`, or the agent's own screen: in `sf attach`
  (`screen` in `protocol.ts`, full keyboard control, allowed by `sf remote on`,
  never to teammates), or for a message that is the person's own word (`type-in.ts`, `own` in
  `service.ts`: what they wrote, or an agent's with `sf send --as-user`, never a teammate's; only into an empty box, never at a dialog) (its own consent, `terminals` in the
  policy, checked by the daemon and by the hooks). A new kind of command that
  reaches sessions needs its own consent in the policy, off for machines that
  agreed before it existed. A Claude background session sf started
  (`SF_OWNED=1`) takes messages through its hooks without `terminals`: the
  send and start consent that would have had sf host it covers it. Looking after the machine itself (`MANAGE` in
  `protocol.ts`: `upgrade`, `login`, `login-code`) needs none, on
  purpose: one machine keeps every other one updated and signed in, so the
  signature from a trusted machine is the whole check (SECURITY.md). Keep
  `MANAGE` that narrow, with no arguments that choose what runs: `upgrade`
  runs the same `sf upgrade` a person would, with no prompts
  (`GIT_TERMINAL_PROMPT=0`, a Supabase token only if one is saved). In remote
  sign-ins the agent's tokens are written by the agent into its own folder and
  never pass through sf or Supabase; only the link and one-time code travel,
  in signed, encrypted commands, and a code is read from stdin, never the
  command line.

## Known gaps

Not built yet (see the open issues before starting one):
`sf fork --on` (move a session to another machine), waking an idle
Codex session open in a terminal (Codex hooks can't), cutting short a command
already running in a terminal session (`--now` stops it before the next step
only), desktop notifications, git state
travelling with a session, `sf key rotate`, browser OAuth login (login is an
emailed code, or a one-time code from the web app or a machine that is set up), a Gemini adapter.

`sf trust rm` ends every other sign-in too (Supabase can't end one
machine's session): the other machines, every API token and the web app, so
the kept machines run `sf login` again and tokens are made again. The revoked
machine keeps the content key, so if whoever holds it can also sign in to the
account, only a new key would keep them out (`sf key rotate`, above).

Sync and remote control have unit tests against a fake Supabase (remote
control also runs the real claude and codex in the e2e test), and run every
day across several real machines.

## Pull requests

- Keep PRs focused; describe what changed and how it was tested (unit, e2e).
- `npm test` must pass. Run the e2e test for adapter or translation changes
  and say in the PR whether you did.
- Don't commit `dist/`, `node_modules/` or anything from a real agent config
  folder.
