---
name: sf-peers
description: Before starting coding work in this repository, and before branching, committing or pushing, use Session Foundry (`sf`) to find the other active Claude Code and Codex sessions on the user's machines and what they are doing, so you don't duplicate their work or collide with it.
---

# Check what other agents are doing, with `sf`

The user runs several coding agents at once, on several machines. You don't
talk to them, but `sf` sees every session: where it runs, what it was asked,
its last reply, and how recently it was active.

Before you start, and again before you branch, commit or push, use `sf` to
find the sessions that are active now and work out for yourself whether any
of them overlap with yours: the same task, the same repository and branch,
the same files. `sf --help` lists the commands; `sf ls --all --json`,
`sf search "<your task>" --json`, `sf status <id> --json` and `sf show <id>`
are the usual ones. Pass `--json` and read the JSON.

Then stay out of their way, and tell the user in a line or two only what
matters: who is doing what, and what you did about it. Name sessions by their
title and machine, not their id. If another session is
already doing your task, ask the user before doing it twice.

This only reads. Don't message, approve or stop other sessions for this. If
`sf` is missing or not signed in, say so in one line and carry on.
