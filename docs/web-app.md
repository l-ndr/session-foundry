# The web app

Your sessions in a browser, on your own computer: what needs you, what is
running, search, documents, machines and teams. What [add-ons](addons.md) bring, such as WhatsApp
chats, is there to read and search too, once you sync. It is free, and `sf` works
without it.

A session's page reads like the agent's own console: your messages, everything
the agent said, and between them what it did, folded into a line. What a command
printed is not there; Attach shows it. A message that another agent sent through
sf has a dashed outline and says who sent it. A session has the name that
`claude agents` or Codex shows for it.

| Beside a session | What it means |
| --- | --- |
| **Needs you** | It asked you something, or waits for you to allow a step. |
| **Working** | Its turn is running. |
| **In the background** | Its turn is over, but a command or a subagent it started still runs. It goes on by itself. |
| No word | Nothing of it runs. |

**Projects**, in the sidebar, groups your sessions by the folder they work in, by its name, on all your
machines; Claude Code's worktrees count as their repository. The threads of a
[Claude project](agents.md#chats-and-cloud-sessions) that you copied in are together under that project's
name. Open a project to read its sessions one after the other, with the list beside them. On a phone, it
is **By project** under Sessions.

## On one computer, without an account

```sh
sf setup --provider local
```

sf downloads this [provider](providers.md) the first time, and asks before it runs it.

This shows the sessions of this computer. Read them, search them by keyword, see what is
running and open the documents they wrote. Start a session, write to one, allow or refuse what
it asks, stop it, delete it, and bring a deleted one back for 7 days. There is no Supabase
project, no sign-in and nothing to fill in. It opens your browser, and Ctrl-C stops it.

- The first start takes a minute or two, while npm downloads the page's parts (about
  100 MB stay on disk) and the page is built. After that it starts in a second or two.
- While it runs, the database and the page use about 600 MB of memory.
- What a session you started here does shows within seconds. The others are read every 15 seconds.
- A session you start runs in the background, with that agent's own settings and permissions.
  It goes on when you stop it (open it with `claude agents` or `codex resume`), except on Windows.
- A session that is open in a terminal can be read here, not written to. Close it there, and
  a message here goes on with it.
- Deleting moves a session to sf's trash, the same one `sf rm` uses. Nothing else here changes your sessions.
- Everything is in the folder `local` in sf's state folder (`~/Library/Application Support/session-foundry`
  on a Mac, `~/.local/state/session-foundry` on Linux, `%LOCALAPPDATA%\session-foundry` on Windows).
  To start over, or to remove it, delete that folder while it is stopped.
- Secrets are removed before anything is stored there, as for a real project, and only you
  can open the page: its link signs your browser in.
- It is at port 4350, or the next free one. `PORT=5000 sf setup --provider local` chooses another.

**An agent can use it too.** While it runs, this gives Claude Code or Codex the same
sessions as tools, on this computer only:

```sh
claude mcp add sf-local -- sf mcp --local
codex mcp add sf-local -- sf mcp --local
```

Any other agent that takes MCP servers over stdio can start `sf mcp --local` itself. The tools are
those of [`sf mcp`](agents.md#run-your-sessions-from-one-chat), without the ones for other machines and accounts.

It doesn't touch a project this computer syncs with. For other machines, search by meaning,
Attach and teams, use your own Supabase project, below.

## With your Supabase project

You need `sf` signed in on this computer
([Sync your machines](../README.md#sync-your-machines)), git, and Node 22.18 or newer.

```sh
git clone https://github.com/l-ndr/session-foundry
cd session-foundry/web
npm install
npm start
```

The first start takes a minute, while it builds the app. Then it shows a link that
opens the app with you signed in. There is nothing to fill in: both the project and the
sign-in come from `sf`. Next time, http://127.0.0.1:3000 is enough. Ctrl-C stops it.

The link works once, for 10 minutes, or an hour if Supabase didn't let its setup shorten it.
For a new one, start the app again, or run
`sf login --web http://127.0.0.1:3000`. You can also sign in with a code by email.

To add another computer to your project, open **Machines**, **Add a machine**, and press **Get a code**.
The page has the command that asks for it. Or run `sf trust machine` on a computer that is in: its code
needs no recovery code.

Only this computer can open it, and your data stays in your own Supabase project.
On another computer, start it there the same way.

To look around first, without a project: `npm run demo` shows sample sessions.

## Answer a session here

Write in the box under a session, or on its card on Now, and the message goes to it, as
`sf send` does. If its machine is asleep, the message waits there for up to a day, and you can
take it back. What you write counts as typed by you, so a "yes" approves what it asked. When it wants permission for
a step, press **Allow** or **Refuse** above the box. For anything else, press **Attach**: its own screen
shows, live, and you type in it. It closes when you leave the page or stop using it, and the session keeps running.

The first time you do either, run `sf trust browser` on any of your machines and type the code
it shows. The session's machine needs `sf remote on`.
Commands copied from the dashboard use the full session ID so you can run them on
any machine signed in to the same project.
Upload gives the session a file, and the documents it writes can be downloaded beside it.
[More about attach](how-it-works.md#attach).

## Sign an agent in again

On **Machines**, open **Accounts** under a machine to see its Claude Code and Codex accounts and
whether each is signed in. **Sign in again** gives you the link to open. Claude then shows a code
to paste back here; for Codex you enter the code shown here on its page. The login itself stays on that machine.

The machine needs `sf remote on`, and this browser its code, as above. To add a new account, use
`sf accounts add` there.

## Update it

```sh
git pull && npm install && npm start
```

If `sf` runs from this same folder (you installed it from source), use
`sf upgrade` in place of `git pull`: it pulls too, and rebuilds `sf`.

If your provider lacks something the app needs, the page that needs it says so. `sf doctor` says what
updates the provider, for a Supabase project: `sf setup --provider supabase`.

## Let someone else in

Each person runs the app on their own computer. To let someone use your project:

```sh
sf setup --provider supabase --email <their email>
```

They see only their own sessions. To share some, make a [team](teams.md), on the
Team page or with `sf team`. Inviting someone to a team allows their email too.

## If something is wrong

| What you see | What to do |
| --- | --- |
| "sf is not signed in on this computer" | Run `sf login`, or `sf setup --provider supabase` first if you have no project yet. |
| "We could not send a code to that address" | Use an email the project allows: `sf setup --provider supabase --email <email>`. Supabase's own email service also sends only a few an hour. |
| No link when it starts | sf could not reach Supabase. Ask for an emailed code on the sign-in page, or start the app again. |
| "No more codes can be sent for now" | Supabase's own email service sends only a few an hour. Use the link instead. |
| The email has a link, not a code | That is Supabase's free plan. Copy it and paste it into the browser where you asked for it: it works in no other one, and only once. |
| The link opens the wrong address | In Supabase, under Authentication, URL Configuration, add `http://127.0.0.1:3000/auth/callback**` to the redirect URLs. Then ask for a new email. |
| Port 3000 is taken | `PORT=3001 npm start`. For links in emails, add that address to the redirect URLs too. |
| No sessions | Run `sf doctor` on a machine that should show up. |
