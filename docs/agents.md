# sf for agents

- [Run your sessions from one chat](#run-your-sessions-from-one-chat)
- [From the Claude app](#from-the-claude-app)
- [An agent on a machine without sf](#an-agent-on-a-machine-without-sf)
- [The API](#the-api)
- [Chats and cloud sessions](#chats-and-cloud-sessions)
- [Skills](#skills)
- [Keeping agents out of each other's way](#keeping-agents-out-of-each-others-way)

## Run your sessions from one chat

Connect sf's MCP server to Claude Code or Codex:

```sh
claude mcp add sf -- sf mcp
codex mcp add sf -- sf mcp
```

Without an account, for this computer only: keep [`sf setup --provider local`](web-app.md#on-one-computer-without-an-account)
running and add `sf mcp --local` instead.

Then ask that chat what is going on. It shows what each session wants and passes
on your messages, approvals and answers. It must name the question or the approval
it showed you, so nothing else is answered by it; any other message from an agent is
never taken for your answer, unless it says that it writes as you (`as_user`). Or run `sf remote on`, which teaches your agents to use the
`sf` command itself. You need only one of the two.

Your agent asks you before it uses a tool, unless you allowed it. Think twice
before you allow `approve`, `new` or `send` for good.

**The tools are the commands.** Each has the name of its `sf` command and takes
the same inputs:

| Command | The tool's input |
| --- | --- |
| `sf ls --on mini -n 5` | `{"on": "mini", "n": 5}` |
| `sf send k3f9 "hi" --now` | `{"id": "k3f9", "text": "hi", "now": true}` |

A command of two words is joined with an underscore: `sf accounts add` is
`accounts_add`. Commands made for a person at a terminal (`fork`, `attach`), or
that set up a machine or decide who has access (`login`, `team`, `trust machine`
and so on), have no tool. An agent can see who has access (`trust`), not change it.

**Hearing back by itself.** Newer versions of Claude Code can bring replies into
the chat without being asked:

- **Replies** (2.1.304 or newer): `send`, `new`, `approve` and the like go on in
  the background, and the answer appears when it is there.
- **Alerts** (2.1.345 or newer, a beta that is off by default): start Claude Code
  with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`, say "subscribe to
  session.needs_you", and approve. The chat hears as soon as a session needs you.

**Watching every session from any agent.** Say "watch my sessions and tell me when
one needs me". The agent calls `inbox` with `wait`: one call covers every session on
every machine, and it answers as soon as one needs you, with what the others are doing.
In a shell, `sf inbox --wait 10 --json` does the same, and `sf inbox --follow --json`
keeps going. An agent that calls `status` for each session in a loop uses up your
Supabase project's monthly egress instead.

## From the Claude app

An app that takes MCP servers by their address, such as the Claude app on your phone, can do the same if
your project is on [sessionfoundry.ai](https://sessionfoundry.ai): add `https://sessionfoundry.ai/mcp` there as a connector.
It asks you to sign in, and then it can read your sessions.

To let it act too, type a one-time code on the page that connects it. Make it on a
machine that stays on and has `sf remote on`:

```sh
sf trust app
```

The app can then start sessions, send messages, approve or deny, stop, and move
sessions to the trash and back, on all your machines. It asks that one machine each time, so when it
is off, the app only reads. It can't sign an agent in, update a machine or decide who has access. [What that
trusts](../SECURITY.md#the-api-mcp-and-tokens).

To take it away, disconnect the app in Settings. To let in an app that is connected already, connect it again with a code.

## An agent on a machine without sf

Give it a token:

```sh
sf trust token "laptop agent"     # shown once
claude mcp add --transport http sf https://<project-ref>.supabase.co/functions/v1/sf-api/mcp \
  --header "Authorization: Bearer <token>"
sf trust                          # everything with access, and when it was last used
sf trust rm "laptop agent"        # stops it at once
```

A token can read everything you can, and save a chat. It can't send, start or
approve anything. It stops working after 90 days without use. Removing a machine
ends every token too, with every other sign-in of yours: make new ones
afterwards. To let it read
less, see [Tokens that can do less](teams.md#tokens-that-can-do-less).

## The API

The tools that only read are also a JSON API, at your own Supabase project:

```sh
curl https://<project-ref>.supabase.co/functions/v1/sf-api            # what it can do, and the inputs
curl -X POST https://<project-ref>.supabase.co/functions/v1/sf-api/search \
  -H "authorization: Bearer <token>" -d '{"text": "login bug"}'
```

It has `ls`, `search`, `status`, `show`, `files`, `machines`, `skills` and
`skills_show`. Everything else needs a machine's keys, so it works only through
`sf`, `sf mcp`, or an app that [a machine let in](#from-the-claude-app).

If many people share your project, you can limit how often each may call it. Past
the limit, calls get a 429 until the next minute. There is no limit by default.
A search from a machine (`sf search`) counts as one call, for the model it
runs; past the limit it goes by keywords alone and says so.

```sh
npx supabase secrets set SF_CALLS_PER_MINUTE=300 --project-ref <project-ref>
```

## Chats and cloud sessions

Conversations that run on none of your machines can be kept in sf too. They are
listed under a machine called `web`, `sf search` finds them, and `sf fork` goes
on with one on your own machine. Secrets are removed in your Supabase project,
before anything is stored.

**A chat in the Claude or ChatGPT app.** Connect the app to sf with a token, and
say "save this chat to sf". Later messages are added to the same one. The model
writes the messages out itself, so a long chat takes a while and may not be kept
word for word.

**A Claude cloud session, such as a project's thread.** On a machine with Claude Code signed in to
the account that has it:

```sh
sf sync https://claude.ai/code/session_...   # copy it in; again adds what is new
sf send k3f9 "also update the docs"          # message it, by its id in sf or its link
```

Copying uses Claude Code's own `--teleport`, needs no checkout and none of your plan. Once Claude Code
has summarized a long session, it gives only what came after, so copy a long one in now and then; sf says
when something may be missing. A project's thread comes in under its own title, unless the summary
has taken that too: `--name` gives it one. The web app shows the threads of one Claude
project together, and `ls` in the API names it (`claude_project`); copy a thread in again if it was copied before sf kept that. `sf fork k3f9` goes on with the copy on your machine. Claude takes a message from `sf send` as sent by a program, so
it can't approve anything, and the answer stays in the cloud until you sync again. sf can't stop,
approve or attach to a cloud session. With several Claude accounts, add `--account <name>`.

**Every cloud session, by itself.** Do this once for each cloud environment:

1. Run `sf trust token cloud --action sf:SaveSession`. It prints a token that
   can only save, and some variables.
2. Add the variables to the environment's settings.
3. Allow your project's address in the environment's network access.

New sessions there then appear in sf by themselves, seconds after each turn. For
tools, sf hears only which ran and whether they failed. Claude Code sends the first
60 KB of a reply, and sf keeps the beginning and the end of a message over 50,000
characters. A project's thread posts its answers with a tool, and of those Claude
Code sends only the start: copy such a thread in instead, as above.

Everyone who uses the environment can read its variables. With this token they
could add sessions to your sf, but read nothing.

## Skills

If one session looks after all the others, it can save procedures it wants again
as skills. They are `SKILL.md` files, kept in your Supabase project, and no other
session sees them. Connect only that session with `--manager`:

```sh
# Claude Code, in the manager's folder
claude mcp add sf-manager --scope local -- sf mcp --manager
# Codex, when you start the manager
codex -c 'mcp_servers.sf.command="sf"' -c 'mcp_servers.sf.args=["mcp","--manager"]'
```

It sees every skill's name and description when it starts, reads one when a task
fits, and saves new ones. You can manage them too:

```sh
sf skills                       # the saved skills
sf skills show deploy           # one of them (sf skills show deploy 3: an older version)
sf skills save ./deploy         # save a SKILL.md, or the folder that has it
sf skills rm deploy             # remove it; sf skills restore deploy brings it back
```

The **Skills** page of the web app does the same, and lets you write one there. A
secret in the text is taken out before it is stored, as in everything sf uploads.

The last 20 versions of each are kept. If someone saved a newer version in the
meantime, a save on top of the older one is refused. With a token, the skills can be read at
`.../sf-api/mcp/manager`.

## Keeping agents out of each other's way

The `sf-peers` skill has an agent look at what your other sessions are doing
before it starts, branches or pushes. Copy `.agents/skills/sf-peers` from this
repository, or from `session-foundry` in the folder that `npm root -g` prints, into
your project, and commit it: to `.claude/skills/sf-peers` for Claude Code, and to
`.agents/skills/sf-peers` for Codex. It only reads; agents never message each other.
