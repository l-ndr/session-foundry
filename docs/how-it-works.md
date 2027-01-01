# How sf works

A session is the context an agent needs: what was said, decided and done. sf takes them from
the transcripts Claude Code and Codex write and from [add-ons](addons.md), such as WhatsApp chats, and
keeps them all in one form. What starts, messages or attaches to a session is for coding agents' only.

This page tells of a Supabase project of your own. With another [provider](providers.md), your sessions are kept there instead.

- [What goes up](#what-goes-up)
- [What runs in the background](#what-runs-in-the-background)
- [Search](#search)
- [Working on other machines](#working-on-other-machines)
- [Attach](#attach)
- [Sessions open in a terminal](#sessions-open-in-a-terminal)
- [Pairing a machine](#pairing-a-machine)
- [Security](#security)
- [Without an access token](#without-an-access-token)

## What goes up

| What | Uploaded | To change it |
| --- | --- | --- |
| What the agent's console shows: title, folder, branch, your messages, everything the agent says, its commands and edits, the first and last lines of their output | always | |
| Documents a session wrote (`sf files`) | by default | `sf sync set files off` |
| Whole transcripts, with all output | only if you ask | `sf sync set transcripts on`, or `sf sync allow <id>` for one session |

Secrets are removed on your machine before anything is uploaded. The agent's
thinking and the contents of files it reads are only in whole transcripts.

The first row is enough to list, read, search and fork a session from any
machine. A session at work is uploaded as it goes, at most every 5 minutes, and its
reply within about a minute of the end of its turn; only what is new.

**Whole transcripts** are compressed, without the parts nobody needs to read or
resume them. One over 100 MB stays on its machine, so that a runaway session
can't fill your storage. `sf sync` names those, and `sf sync allow <id>` uploads
one anyway. If you turn transcripts off again, `sf sync prune` removes the
copies that are no longer kept up to date.

**Subagents.** What a subagent does is part of the session that started it: that session shows that it was
started and what it answered, and has the documents it wrote. Codex keeps a file of its own for each subagent, and for
each helper it starts by itself, such as the "Guardian review" of an approval. sf lists and uploads none of these as a session. Their
steps in between stay on the machine, as Claude Code's do. Those that sf 0.7.1 and older saved as
sessions are hidden by the machine's next sync, the way `sf rm` does it (`sf restore`).

**Removing a session.** `sf rm` moves a local transcript, with the tool output and
subagents its agent keeps beside it, to the trash for seven days, unless its
session is still running: stop that first (`sf stop`). On a remote session it
hides your cloud copy until you restore it.
`sf restore` alone lists both. Use `sf restore <id>` with the full cloud id to unhide
a remote session. While a local file is in the trash, a single entry restores
both copies. After seven days, only the cloud entry remains. Restoring it
does not recreate a purged local file.

**Accounts.** Every account's sessions are listed and uploaded. `sf accounts rm` takes one off: its
sessions are no longer uploaded, and those already in Supabase stay. After `sf accounts rename`, the
next sync saves its sessions under the new name and hides the copies under the old one (`sf restore`).

**Documents** are Markdown, text, reStructuredText, AsciiDoc, Org, TeX, HTML and
CSV files, up to 1 MB each and 100 per session. Code stays in git. Some files
never go up: `.env*`, names like secret, token or password, and anything under
`.git`, `node_modules`, `.ssh`, `.aws` and similar.
sf looks for a successful write or edit result in the transcript and reads
the document from disk at sync time. Failed and pending calls do not count.
If a read times out or access is denied, sf uploads the other documents
and retries that file on the next sync. It skips deleted files. A later
successful edit can update the copy. Files already uploaded stay in Storage.

**Chats and cloud sessions** have no machine of yours to upload them. They can
come in through sf's API instead: see
[Chats and cloud sessions](agents.md#chats-and-cloud-sessions).

## What runs in the background

Your system's scheduler (launchd, systemd or Task Scheduler) starts `sf-check`,
a small native program, every minute. It looks at file dates and ends within a
few milliseconds. When something changed, it uploads it: at the end of a
turn, else at most every 5 minutes. It also reports every 5 minutes that the machine is on and how busy it
is. After 10 minutes without a report, `sf machines` shows the machine offline.
`sf status` dates the conversation by its last successful upload.

One process stays running. It takes about 6 MB, and waits for commands from
your other machines, so they arrive in a second or two. If it can't connect, the
machine asks once a minute instead.

Node starts only to run a command, to host a session, or for the hourly report
of which accounts are signed in. An [add-on](addons.md) runs about every half hour.

All of it connects to your Supabase project directly, on port 443. sf does not
use a proxy (`HTTPS_PROXY`), so a network that lets nothing out without one
needs an exception for your project's address.

`sf doctor` shows how it is doing. On a machine without a scheduler,
`sf sync on` does the same work from a terminal, and says where its log is. In a clone of the
repository, `npm run native` makes the native program first.

### When a session waits for redaction

Before uploading a session, sf reads its working folder's `.env` and `.env.*`
files. If the folder exists but cannot be listed, or a settings file cannot be
read as UTF-8, that session waits. Restore read access or correct the encoding
and run `sf sync`. A dangling link to a missing file is skipped. Other
folders can still sync. If the folder is gone, sf
can only use the secrets and patterns it knows without those files.

Team projects and permission rules match the exact working folder. An ordinary
setting like `NODE_ENV=development` or `GIT_AUTHOR_NAME` leaves that folder intact,
even though sf still redacts matching values in messages. If the folder itself looks like it contains
a secret, sf holds the upload to avoid changing who can read the session.
Check the variable named in the error, if any, and the path before retrying.
For example, a project name used as a development password in `DB_PASSWORD`
will block that folder until you change the password.

### macOS protected folders

macOS keeps background programs out of `~/Documents`, `~/Desktop`,
`~/Downloads`, iCloud Drive, other cloud storage folders and `/Volumes`. sf has
to look in a session's folder for `.env` files, to know which secrets to remove.
So sessions in those folders wait until you allow it, and nothing goes up
unredacted.

To allow it:

1. Open System Settings > Privacy & Security > Full Disk Access.
2. Add sf's native program, `sf-check`. `sf doctor` prints its path on the line
   "Native program". In the window that chooses the file, Cmd-Shift-G takes a path.
3. Run `sf sync on`.

macOS may ask again after an update, because `sf-check` isn't code-signed. Allow
Node only if sf's log names `node`: that permission covers every Node program.

## Search

`sf search` looks through what you asked and what the agents answered, on every
machine. It matches words and meaning together, best first. Text in quotes must
match exactly. The text can be 1,000 characters long; of a long one, the first
16 words are the ones looked up as words.

It all runs inside your Supabase project: Postgres full-text search for the
words, and vectors from Supabase's own `gte-small` model for the meaning. No
text goes to another service. New messages get their vectors within a minute or
so, from a job in the database. A first upload of a long history takes longer;
until then those messages are found by their words. To stop that job, run
`select cron.unschedule('sf-embed');` in the SQL editor.

## Working on other machines

### What `sf inbox` shows

A session is active while it is in the middle of a turn, whether sf started it
or you did. If the agent keeps a plan, you see how many of its steps are done.
If not, you see its latest step. `sf status <id>` shows the whole plan. Each
machine reads this from the transcript, so the agent is never interrupted.

A session can also be waiting for something it started, such as a build or a
subagent. sf then says `waiting for` it. A dev server left running looks the
same, because the agent doesn't tell the two apart.

Once nothing of it runs, the session is idle. Claude Code keeps a record of each
session it has open, so sf also sees within a minute that one was closed or
killed in the middle of a turn. Codex keeps none: such a turn counts as running
until it has been quiet for two hours.

`sf status` and the web app also say that a session needs you when its turn
ended in a question, when it stands at a prompt, or when Claude Code wrote down
what a session in the background needs. A question is one in the last lines of
the reply, so an offer such as "Shall I also ...?" counts. It ends with your
answer, or after a week. `sf inbox` lists the sessions that wait on a request
sf can answer.

`sf inbox --follow` keeps running and prints a line each time a session needs
you, fails or finishes. It is made for an agent to watch. `sf inbox --wait <minutes>`
ends with the first of them and shows both lists, for an agent that can only ask.

### Sending, and hearing back

`send`, `new --on`, `approve`, `deny` and `stop` return as soon as the command
is queued, and say how soon the session should get it. `sf replies` shows what
came of them. Each chat sees only the replies to what it sent, so two agents on
one machine don't take each other's. For a new remote session, use the full
ID from `sf replies` or `sf new --wait`. It works across machines even if
two sessions share a native ID.

- **`sf send`** is read after the current step. An idle session wakes up.
- **`sf send --now`** is like pressing Esc: the session handles your message
  first, then carries on.
- **`sf stop <id>`** makes it stop and wait.
- **`sf stop <message>`** takes back what the machine hasn't picked up yet, such as a message to one that is
  off, by the id `sf replies` shows. Once the machine has answered it, it is too late. A machine that is on takes a command within
  seconds, so sf then says to check whether it started.

A message that can't be delivered within 24 hours is dropped; an approval or a
stop, after 15 minutes.

### Approvals

The agent runs with its normal permissions, so what would ask you in a terminal
asks you through sf. The machine that sends can't loosen that.

An agent or script that approves or denies for you must name the request it
showed you (`--request`). Only an interactive terminal can omit it. If the session has moved on since, nothing is allowed, and sf
says what it wants now.

In the web app, a session that waits on a request shows it above the box, with **Allow**, **Allow for this
session** and **Refuse**. The page asks the session's machine for it, so the site and its database never have the words.

That works too for a Claude session you opened yourself, in a terminal or in the background, after `sf remote on`. It
asks in its own window as always, and the first answer counts, there or from elsewhere.
`sf status <id>` asks its machine what it wants, and `sf approve` and `sf deny` answer it. `sf inbox` lists only the requests of
sessions sf started.

When an agent in a terminal asks for several approvals at once, sf shows one at a
time. The next one appears after you answer.

A question the session asks is answered by what you type yourself after it
asked: `sf send`, `sf attach` or the web app. An agent passes your answer on with
`sf send --request`, naming the question it showed you, as for an approval. Any other
message from an agent, or one written before the question, is no answer. The session reads it as a message
once you have answered, and the sender is told so. A teammate's own message
answers only where they may approve (`sf:Approve`).

In sf's live view, an approval or refusal applies only to the prompt shown
when you pressed Enter. If it changes, review the new prompt before answering.
If the host cannot redact a prompt, it withholds the request ID, and `daemon.log`
in sf's state folder on that machine says why. It retries while the same
prompt is pending. Check `sf replies` again and review the prompt
before answering, or interrupt the turn with `sf stop <id>`.

sf redacts denial reasons
before sending them and redacts tool output before shortening it for display.
A request shows the tool and everything it was given, a line for each field, and
for a Codex patch its files and their changes. Long values are cut and say by how
much, after secrets were taken out; a very long command keeps both its ends.

### Where the session runs

- **Claude Code** runs as one of its own background sessions. On that machine,
  `claude agents` lists it and `claude attach <id>` opens it.
- **Codex** runs in its own app server, which sf starts if needed.

Both keep going if sf stops. On Windows, and where Claude Code has no background
sessions, the agent runs as part of sf instead.

A session that has been idle for 30 minutes closes, and your next message
brings it back. If it is waiting for something it started, it gets a day. When a
machine runs as many as it may, the one quiet for longest closes to make room.
`sf remote off` stops what they are doing, closes them and drops messages that haven't
been passed on; whoever sent them is told. That takes up to a minute. A session you have
open in a terminal goes on.

### Busy machines

`sf new` first checks how busy the machine is. Busy means a load of 0.9 or more
per CPU, or 10% or less of its memory free. sf then names up to three machines
with less to do. Here, it asks whether to go on. With `--on`, it starts nothing
and exits with code 3. `-y` starts the session anyway.

## Attach

`sf attach <id>` puts you at a session on any machine, as if you sat there. It is
for a person at a terminal; agents use `sf status` and `sf replies`.

**The session's own screen.** You see what `claude attach` or `codex resume`
would show there, and have the same control, permission prompts included. This
works for Codex sessions and for Claude Code's background sessions. What you type
is yours, as if you typed it there. Press Ctrl-] to leave, or quit Codex; the
session keeps running.

A Claude session that isn't in the background goes there first. A closed one just
opens. For one that is idle in a terminal window, sf asks you: if you say yes,
Claude closes in that window, and the conversation goes on in the background.
`claude attach` opens it there again.

**sf's own view.** A Claude session at work in a terminal window, one open in an
editor, and sessions on Windows have no screen to share. sf says so and shows the
conversation live, with the steps folded into one line. Claude takes what you type
here as a message that sf passes on, not as your own words, so it is
[not an approval](#sessions-open-in-a-terminal).

| Key or text | What it does |
| --- | --- |
| any line | sends it as a message |
| `y`, `a`, `n [why]` | allow, allow for the whole session, or refuse |
| Esc or `/stop` | interrupts |
| `/now <text>` | interrupts with a message |
| Ctrl-O | shows every step, or folds them again |
| Ctrl-D | leaves; the session keeps running |

Start a message with `//` if it should begin with a slash.

While you are attached, messages from anyone else wait until you leave. Every
machine with `sf remote on` allows attach from your own machines. Teammates never
get the session's own screen.

**In a browser.** Open a session in the [web app](web-app.md) and write to it, or press Attach.
The first time, it asks for a code: run `sf trust browser` on any of your machines and type
the code it shows. After that, this browser can message your sessions and open their own screens, and
asks you the same before it moves a session out of a terminal window. Where there is no
screen to share, a message may still reach it. To take the access away,
remove the browser in Settings. That is final: to let it in again, give it a new code.
A browser also goes when the machine that gave its code is removed (`sf trust rm`), or signed out (`sf logout`) and in again.

To give the session a file (up to 20 MB), press Upload, drop it on the screen or paste an image:
it is saved in a temporary folder on the session's machine and its path is typed into the prompt.
Selecting text in the agent's screen copies it, and pasting works as in any page.

The screen travels encrypted between the two machines and is never stored. What you type goes at
once, and what it draws comes straight back: for Claude that takes about as long as the way there
and back, and Codex drawn by your own Codex doesn't wait for it. While you only watch, the screen
moves once a second, because each update is a Supabase Realtime message sent and one received.
Watching for an hour uses about 9,000 of them, so the free plan's 2 million a month last about 200
hours. Typing uses more, up to 25 updates a second. A whole Codex attach from a terminal with Codex
on it uses about 60.

If the connection breaks, the screen opens again by itself. It tries for a minute, and stops there
if it breaks twice in that time; attach again then.

A screen doesn't stay open for nobody: it closes after 5 minutes without a key, the mouse or a
file, and in a browser when you leave the page or its tab is out of sight for a minute. One you
haven't used for 5 minutes, or in a tab that is out of sight, isn't opened again either. The session
keeps running, and you can attach again. Codex drawn by your own Codex stays open until you quit it.

## Sessions open in a terminal

`sf remote on` also reaches sessions you started yourself, in a terminal or the
VS Code extension. It adds sf's hooks to each account's Claude Code and Codex
settings, and changes nothing else there. `sf remote off` removes them. Sessions
you start afterwards get your messages like this:

| The session is | Claude Code | Codex |
| --- | --- | --- |
| working | after its current step; with `--now`, its next step is refused first | the same |
| finishing a turn | goes on with your message instead of stopping | the same |
| idle | wakes up and answers | reads it with the next prompt typed there, or sf resumes it once that terminal closes |

A long command isn't cut short: the message arrives when it ends.

Background sessions you started (`claude --bg`) work the same way. sf checks
Claude's running sessions before resuming one. If it finds an open session
without sf's hooks, it leaves it running and refuses the message. Run
`sf remote on` there before starting a new session, or use `sf attach` to type
directly into the existing one. If a session starts without reading your
message, `sf replies` says so.

In Codex, type `/hooks` once per account. Codex runs new hooks only after you
trust them.

**A "yes" sent this way is not an approval.** Claude Code tells the agent that
text from a hook doesn't count as your permission. The session acts on requests
such as "run the tests", but it still asks at its own terminal before what needs
your permission. Answer there, or on the session's own screen with `sf attach`.

**What you write in the web app, or with `sf send`, is your own word.** The machine types it on the session's own
screen, as you would after pressing Attach, so a "yes" in the chat approves what a Claude session asked for. That works
when the session has stopped and is in the background or closed. In two cases it still goes in through the
hooks, and the page says so under your message:

- The session is at work. It reads the message after its current step. Answer again once it has stopped.
- It is open in a terminal window. Press **Send it as my approval**: Claude closes in that window, and the session goes on in the
  background with your words. `sf send --as-user` does the same.

sf types only into an empty input box. If someone left a half-typed line there, or a dialog is open, it types nothing, and
your message goes in through the hooks. A message that starts with `/` or `!` is never typed, since Claude Code would run
it. An agent's message is typed as yours only when the agent says so, with `sf send --as-user`. A teammate's never is.

Every message says who wrote it: you, one of your agents, or a teammate.

## Pairing a machine

No part of the code from `sf trust machine` reaches Supabase. Each machine turns the
whole code into three values. One names what the first machine left in Supabase for it.
One proves that you know the code; Supabase keeps only a hash of
it. The last locks the key your machines share, so that only the new machine can
open it. A code works once, for 10 minutes, and one with a single character wrong finds nothing. A browser's
code (`sf trust browser`) works the same way, but brings that browser a key
of its own, never the one your machines share, and the signature of the machine that made the
code. Your machines check that signature before they take anything from the browser. So does an app's
(`sf trust app`), for the one machine that made it: that machine runs what the app asks for.

The web app makes codes too, on its **Add a machine** page, for whoever is signed in there. Such a
code signs a machine in, but brings no key, because the web app never has it: the new
machine asks for your recovery code, or shows you one to save if it is the first. The app's server makes the
code and shows it to you; Supabase gets the same name and hash as above. A new code ends the
one before, and signing out ends it as well. A code from `sf setup --provider supabase`, for the first machine of a
project, is one of this kind too, made for the email you gave.

`sf login <address>` takes the address of a [provider](providers.md), or a website that names one. sf reads
`/.well-known/session-foundry.json` there: a provider says where its operations are, which have to be on that same
site, and a website says which project it is for. Through a website sf always takes a code, never an email.

## Security

- **Session history** is stored readable in your Supabase project, with secrets
  removed, so that it can be searched there. Anyone who can read your project can
  read it.
- **Commands between machines** are encrypted, and signed by the machine that
  sends them. Your Supabase login alone is not enough to read or forge one, or
  to let a [teammate](teams.md#working-in-a-teammates-session) send one: a
  machine takes a team's commands only after you agreed to that on it, with your keys.
- **The key for that** is stored in Supabase only locked with your recovery code. Any
  machine that is in can make a new one (`sf trust recovery`). If you lose the code and
  every machine, no new machine can join remote control, but your history stays readable.
- **A machine you lose** is cut off with `sf trust rm <name>`, at once and
  for good. Supabase can't end one sign-in alone, so every other one of yours ends
  with it: your other machines, every API token and the web app. Run `sf login`
  again on the machines you keep, and make new tokens. The lost machine still has
  the key for commands: if whoever holds it can also sign in as you, only a new key
  would keep them out, and sf can't change the key yet.
- **A machine's name** is signed by that machine. One that hasn't signed its name
  yet, or whose name was changed in Supabase, goes by the first eight characters
  of its id, in every list and after `--on`.
- **Other users of the project** see nothing of yours, unless you share it with a
  [team](teams.md).

[SECURITY.md](../SECURITY.md) has the details, what sf can't protect against, and
how to report a problem.

### Checking a setup

`sf setup --provider supabase` checks that the redactor in its package is whole and
loads as WebAssembly before applying SQL. In a checkout, rebuild it with
`npm run native` if that check fails. If PostgreSQL rolls back the schema
because of a deadlock, setup retries it up to twice before stopping.
During `sf login`, the new credentials
stay in memory until this machine registers. Cancelling at the recovery code
prompt leaves the previous login in place.

`sf doctor` checks that the machine is registered and probes Storage without
credentials. If it cannot tell whether the bucket is private, check the
`sf-traces` bucket in Supabase and run `sf doctor` again.

## Without an access token

`sf setup --provider supabase` uses a Supabase access token to set up your project. You can do that
part by hand instead, the first time and when sf says the project is older than
it needs.

1. Have the setup write what it would do to a folder, and deploy the functions from there:

   ```sh
   sf setup --provider supabase --by-hand sf-setup-files --project <project-ref> --email <your email>
   cd sf-setup-files
   npx supabase login
   npx supabase functions deploy sf-embed --no-verify-jwt --project-ref <project-ref>
   npx supabase functions deploy sf-pair --no-verify-jwt --project-ref <project-ref>
   npx supabase functions deploy sf-api --no-verify-jwt --project-ref <project-ref>
   ```

   If the project has a [custom domain](https://supabase.com/docs/guides/platform/custom-domains) and you
   sign in at that address, tell the function, however you set the project up:

   ```sh
   npx supabase secrets set SF_URL=https://<your domain> --project-ref <project-ref>
   ```

2. Run `setup.sql` from that folder in the project's SQL editor. It ends by
   noting the version, so do it last.

3. Make the emailed sign-in code longer, as the setup does for a new project.
   In the dashboard, under Authentication, Sign In / Providers, Email, set
   "Email OTP length" to 10 and "Email OTP expiration" to 600 seconds. Supabase
   limits guesses at a code by the address they come from, not by the account,
   so the code's length is what protects it, and the link in the email with it.
   Then, under Authentication, Rate Limits, turn on "Enable IP address
   forwarding", or everyone's tries count as one person's.

4. On the first machine, sign in with an emailed code. On the free plan the email has a
   link instead: copy it without opening it, and paste it where sf asks.

   ```sh
   sf login <project-ref>.supabase.co/functions/v1/sf-api --email <your email>
   ```
