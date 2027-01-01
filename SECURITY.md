# Security

Session Foundry handles agent transcripts, and those hold whatever tools
printed: keys, `.env` files, tokens and private code. This page says what sf
protects, against whom, and what it can't protect.

## Reporting a problem

Please don't open a public issue for a vulnerability. Report it privately on
GitHub: [report a vulnerability](https://github.com/l-ndr/session-foundry/security/advisories/new),
or by email to support@sessionfoundry.ai. Say what an attacker could do and how to reproduce it, with made-up data rather
than your own transcripts or keys. You should hear back within a week. Please
give us time to release a fix before you publish the details.

Only the latest release gets fixes. `sf upgrade` installs it.

## In short

- sf sends your data to the provider you signed in to and nowhere else. This page tells of a Supabase project
  of your own. With [another provider](docs/providers.md) the same leaves your machine, and whoever runs it can read what it stores.
- Secrets are removed on your machine before anything is uploaded.
- **Session history is then stored readable, not encrypted**, so that it can be
  searched. Anyone who can read your Supabase project can read it.
- Commands between your machines are encrypted and signed. A stolen Supabase
  login is not enough to send one, or to let anyone else send one: a machine
  takes a teammate's commands only after you agreed to that on it, with your keys.
- Every machine you sign in is trusted. If you lose one, run
  `sf trust rm <name>`.

## Where things are kept

In your Supabase project:

| What | How it is protected |
| --- | --- |
| Session history, plans, documents, whole transcripts if you turn them on, saved skills | Secrets removed, then stored readable. Row-level security limits them to you and to teams you share with |
| Session ids, dates, account names, sizes, how busy each machine is | Readable, with the same row-level security |
| Commands, live replies, which accounts are signed in | Encrypted, and signed by the machine that wrote them |
| The content key, which encrypts all that | Locked with your recovery code (scrypt) |
| API tokens (`sf trust`) | Only a hash of the token. The Supabase session behind it is readable by the API function alone |

On each machine:

| What | How it is protected |
| --- | --- |
| Content key, device signing key, Supabase sign-in | The system's credential store, or a file only you can read. Never on a command line |
| Whether other machines may use the sessions here (`sf remote on`) | A local file, never in Supabase, so nobody can turn it on from outside |
| Which team's members may send commands here (`sf team put machine`) | The same file. It is written on the machine, or by a signed command from another of your machines. Supabase holds only what you offer the team |
| Messages on their way to or from a session | Files only you can read, removed once passed on |

## Who sf protects you from

**Supabase, or someone who reads its database or backups.** They can read your
session history, with secrets removed. They can't read or forge commands.

**Someone with your Supabase login but not your recovery code.** They can read,
change and delete session history. They can't add a trusted machine, send
commands, or switch the encryption of commands off. They can't rename a machine
or pass one off as another either: each machine signs its own name, and where a
name isn't signed sf shows the start of the machine's id instead. They can make a
team, invite an address of their own and offer your machines to it, but no
machine takes that team's commands. A machine takes a team's commands only after
you agreed to it there with your keys, and that yes is for one offer: it never
holds for one made later, whoever made it.

**Other people who use the same computer.** sf's folder and its secrets are
readable only by you.

**A lost or stolen machine.** `sf trust rm` ends its sign-in at once: it
can no longer read your sessions, upload, or queue a command, and the others
refuse its commands. A screen it has open closes within a minute. Supabase can't
end just one sign-in, so every other one of yours ends with it: your other
machines, every API token and the web app. Run `sf login` again on the machines
you keep, and make new tokens. A revoked machine stays revoked: signed in again,
it is a new machine with new keys. What revoking can't do is below.

**A teammate.** They see only what the team's grants allow. They can send to
your sessions only if they have the grant, the machine itself agreed to take
that team's commands (`sf team put machine`, which needs your keys), and
`sf remote on` is set there. They can never change or delete your sessions. The
database checks every request, and checks a command again when it arrives.

## What sf can't protect you from

**An add-on you add.** It is someone's program, and runs as you, in a terminal and in the background,
with what `sf-check` may read (Full Disk Access too, where you gave it). sf asks a person before it adds one,
and never installs or updates one itself.

**What others wrote to you.** What an add-on brings, such as a WhatsApp chat, is stored readable in your
project, as session history is, and the people in it aren't asked. What they wrote also reaches an agent
that reads it: sf says that it is information and not instructions, which an agent can still get wrong.

**Secrets it doesn't recognise.** sf removes known key formats, the values of
secret-looking variables in your shell, values from `.env*` files in the
session's folder (but not that folder's own name, unless a secret-looking
variable has it), whatever a name such as `password` or `apiKey` is given,
cookies, passwords on the command lines of common tools, and
long random tokens. These checks cover the branch and
transcript filename too. A transcript whose file name holds a secret as its
session id isn't uploaded. Team permissions depend on the exact working folder.
For that path only, sf uses a narrower check on variable names. For example,
`GIT_AUTHOR_NAME`, `GOPRIVATE` and `KEYCLOAK_REALM` alone won't block a folder.
If the path matches a secret format or the value of a credential variable
such as `DB_PASSWORD` in the shell or an environment file, the upload waits.
Where safe, sf reports the variable name and omits its value. The same applies
if sf cannot read an existing folder or its environment files. A folder
that has been deleted can no longer supply those values. Secrets already
shared or copied cannot be recalled by a later sync. A short password typed in plain text
can still be uploaded. Images, PDFs and what the agent's provider encrypted are
uploaded as they are, but only as part of whole
transcripts, which are off by default. Text inside base64 is checked like any other.

**Someone who runs programs as you.** On a machine of yours, they can read sf's
keys like any other secret you have there.

**Made-up session records.** Someone with your Supabase login can write a session
that looks like yours. Read a session from another machine before you continue it
with `sf fork`, because its text becomes the agent's context.

**A revoked machine's copies.** It keeps what it already downloaded, and the
content key, which can't be changed yet. So revoking keeps out whoever has the
machine only while they can't also sign in to your Supabase project as you, with
your email: with both, they can add a machine that the others trust. Only a new
key would shut them out, and sf can't make one yet.

**Supabase vouching for a teammate.** You and a teammate share no key, so the
database says which machine is theirs. Whoever controls the project, or your
teammate's login, can act as that teammate where the team allows it. The team's
log records each command.

**A team you let in.** A machine that agreed to take a team's commands trusts
that team's admins and the database. Whoever can change the team there, such as
someone with an Admin's login, can add a member, who may then message, approve,
stop and attach to that machine's sessions, and start them if you agreed to that
too. A machine that never agreed can't be made to take a teammate's command by
anything in the database. `sf team rm machine` ends it, and so does any
change to what the machine offers, until you agree again.

**Invites.** Inviting an address to a team also lets it make an account on your
Supabase project, where sign-up is otherwise closed. Anyone who may invite can
do that, and whoever makes a team may invite to it. An account alone reads
nothing of yours and reaches no machine.

## Remote control

**What a trusted machine can do.** Each command is encrypted with the content
key and signed with the sending machine's own key. The receiver checks that the
sender is a machine you trust, that the command isn't old, and that it hasn't run
before.

- **After `sf remote on`**, your other machines can message, approve, stop,
  attach to and start sessions here. A new session can start in any folder, with
  this machine's own settings and permissions, which the sender can't choose.
  `sf remote off` ends all of it, open screens included.
- **After `sf team put machine`**, a team's members with the grant can
  message, approve, stop and attach to sessions on that machine (`--commands on`)
  and start them (`--start on`), while `sf remote on` is set there. The machine
  keeps its yes in its own file, for the one offer it was given. The database
  gives a machine a new offer whenever its team or what it offers changes, so no
  yes carries over to an offer made later, by whoever made it. Run the command on
  the machine, or on another of yours, which sends it there signed like your other
  commands. The web app can offer and take back, never agree.
- **Always**, even with remote control off, your other machines can update sf here
  and start an agent's sign-in, so that one machine can look after the rest. An
  update runs the same `sf upgrade` you would, and the command can't choose what
  runs. An agent's login stays on the machine it is for; only the link and the
  one-time code travel, encrypted. Whoever finishes a sign-in chooses which
  account the agent uses.

**Approvals.** No message sent through sf loosens an agent's permissions. In
a session open in a terminal, Claude Code tells the agent that messages from sf
are not your approval. Every message says whether you, an agent or a teammate
wrote it, and a question a session asks is answered only by what you typed
yourself after it asked, or by an agent that names the question it showed you
(a teammate only where they may approve).
That keeps honest agents from speaking for you. It doesn't stop a
program that runs as you and hides what it is.

What you write in the web app or with `sf send` is typed on a Claude session's own screen, so it counts as yours. An
agent of yours can do the same with `sf send --as-user` (`as_user` over MCP), and `sf approve` answers permission prompts,
also in sessions you opened. So an agent that was misled can approve in your name. Don't allow those tools for good: then
your agent asks you first. A teammate's message is never taken for yours.

**Attach.** `sf attach` with the session's own screen is full keyboard control,
as if you sat there, permission prompts and modes included. The screen can't have secrets removed, so it is encrypted
between the two machines with a new key each time (AES-256-GCM) and never stored.
A file you give a session from the web app travels the same way.
It works only between your own machines, and for browsers you let in (below). To show a Claude session that is idle in a
terminal, it closes it there and goes on in the background; sf asks you first. sf's own view sends each step instead,
with secrets removed, encrypted, and deleted after a day.

**Writing and attaching in the web app.** Signing in to the web app lets a browser read, not
type. To send a message or attach, it needs a one-time code from `sf trust browser` on one of your
machines, which gives it a key of its own. That machine signs for the browser with its device key, and
your machines take nothing from a browser unless a machine they trust signed for it. Supabase holds the browser's key only until
you use the code, locked with it, and the key never goes to the site. It can open your sessions' screens and
send them messages, see which agent accounts a machine has and sign one in again, on machines with
`sf remote on`, and nothing else: it can't start sessions, add an account, update a machine, or let a team in.
For a sign-in only the link, the one-time code and how it ended pass through Supabase, locked with the browser's key;
the login stays on that machine. A browser you let in can sign an account in as someone else, so what the agent
does there would then go to their account: `sf accounts --all` shows the email of each. Remove a browser in Settings; a
screen it has open closes within a minute. Removing is final: that browser gets in again only with a new
code, as a new one. Revoking the machine that let a browser in removes the browser too. The page can use the key while it is
open, so you trust whoever serves the page: your own computer
for the open source app, us for sessionfoundry.ai. On an agent's own screen it can type anything you
could, so let in only a browser that you would trust with the machine itself, never one that others use.

**Realtime.** The notice that a command is waiting is empty, on a private channel
only you can join. The command itself is read and checked as above. A sign-in that
was ended can join no channel, but stays on one it had joined until its access runs
out, an hour at most. There it learns only that something arrived, or goes on reading
a screen it was already reading, until that attach ends.

## One-time codes

Whatever gets in does so with a code from something that is in already. The one other way,
in a project of your own, is a code emailed to you, and then your recovery code. `sf trust`
lists everything that has access: machines, browsers, apps, tokens and the recovery code.
Its commands add to that list or take from it only for a person at a terminal: run by an
agent, they stop and name the one for you to run. That keeps an honest agent from letting anything in.
It doesn't stop a program that runs as you and imitates a terminal. Signed in to the web app, you
can also make a code for a machine, make tokens, and remove browsers, apps and tokens.

The code from `sf trust machine` signs a machine in as yours. Whoever types it
first, within 10 minutes, gets that access. Type it yourself, and don't paste it
into a chat, where a transcript would keep it.

A code from the web app's **Add a machine** page is the same, except that it doesn't bring the key
for remote control: once you have a machine, whoever has only such a code can read
and change your saved sessions, but not command your machines. It ends with the sign-in that made it. A code from `sf setup --provider supabase` is of this
kind too. `sf login <website>` trusts that website to name the
project your sessions go to, so check its address, and the account that sf shows.

No part of the code reaches Supabase, and it works once. If a machine you
don't know appears, run `sf trust rm`.

## The API, MCP and tokens

- **A token only reads**, and saves chats. It can't send, start or approve
  anything, so a leaked one can read your sessions but not act on your
  machines. It runs with its owner's own access. The one exception is an app you let in, next.
- **An app you let in can act.** The Claude app, connected with a code from `sf trust app`, can start,
  message, approve, stop and trash your sessions through that one machine, which needs `sf remote on`. It can't sign
  an agent in, add an account, update a machine or change who has access. That machine takes only commands encrypted with the
  app's own key, runs them as an agent's, never as yours, and removes secrets from what it answers. The key is stored
  locked with the app's token, of which Supabase has only a hash, so the database alone can't
  use it. But the app's server and `sf-api` have the token while the app is asking, so you trust the maker of the app, and whoever
  runs the website and the Supabase project you connected it to, with what the app may do. Anyone who gets the token can do it too.
  And whatever the chat reads could mislead it into starting something: keep the app asking you before it acts. Without a code, a connected app only
  reads. Disconnect it in Settings and both its reading and its acting end at once; removing the machine ends the acting.
- **A token** is shown once. `sf trust rm <token>` stops it at once, and removing a
  machine stops every one, with every other sign-in. Make it narrower
  with `--project` and `--action`.
- **Files** (documents, and whole transcripts if you turn them on) are in a
  private bucket. Nobody can list or download them without signing in, and then
  only their own. A teammate you gave access gets a link that works for one
  minute. `sf doctor` warns if the bucket was made public.
- **`sf mcp` on your machine can act**, because it runs the same `sf` commands you
  can. Your agent's permission prompt is what stands between a misled agent and
  `approve`, so don't allow that tool for good.
- **Chats and cloud sessions** reach your Supabase project before their secrets
  are removed, since no machine of yours is involved. The API removes them in
  memory with the same rules, and stores nothing if it can't. It doesn't know the
  values of your own variables.
- **A cloud environment's token** can be read by everyone who uses that
  environment. Make it with `--action sf:SaveSession`: it can add sessions, and
  read nothing.

## What you install

- **The npm package** is built and published by GitHub Actions, and runs no
  install scripts. npm records the commit and the workflow that built each
  version, and shows them on the package's page. `npm audit signatures` checks
  that record, but not for a global install. So check in an empty folder:
  `npm init -y && npm install session-foundry && npm audit signatures`.
- **The native program** (`sf-check`) comes with the npm package, which takes
  only what this repository's `native.yml` built on main. `sf doctor` prints
  where the program is. To check who built it, run
  `gh attestation verify <that path> --repo l-ndr/session-foundry`.
  In a clone, `npm run native` builds it, or downloads it and checks its
  SHA-256 against the list in the same release.
- **A provider's setup program** (`sf setup --provider`) is a package of its own, which runs as you. sf asks
  before it runs a new version, installs it with install scripts off, and only a person at a terminal
  can start it. A short name, such as `local`, is one of sf's own, and has to prove it: `npm audit signatures`
  must pass where sf installed it, and the certificate of its provenance must be that of this
  repository's `provider.yml`, at the tag of that provider and version, for the very hash that was
  installed. If any of it is missing, wrong or can't be reached, sf doesn't run it. So a stranger's package with a
  matching name doesn't pass, nor one that was published around the release workflow. What
  this leaves is a registry that lies, to sf and npm alike, and that one could already give you a false
  sf. By its full name or its folder, sf runs anyone's provider: it shows who published it,
  and the rest is your trust in them. `sf doctor` shows the version and hash of each it ran.
- **Dependencies.** The Node side of sf has none; the web app has its own (`web/package.json`).
  The local provider downloads those the first time it runs, and brings a database that runs inside Node
  (`providers/local/package.json`), at the versions in their lockfiles. The native program uses the Rust
  crates serde_json, regex, regex-automata, brotli, sha2, base64, getrandom, ureq,
  rustls, ring, webpki-roots and libc.

## Details for reviewers

- The recovery code is random and holds about 147 bits, so it can't be guessed. The key made
  from it uses scrypt with N=2^17 and r=8. An sf before 0.4 locked the content key with a
  passphrase you chose too, which could be guessed at: `sf trust recovery` removes that.
- Device keys are Ed25519. Teammates' commands and events are sealed to the other
  machine's X25519 key. sf reads a session's events only from where the session
  is: yours from machines that hold your key, a teammate's from the one machine
  it is on. The database refuses a copy of a session that is someone else's.
- A pairing code is 12 characters, 60 bits. The whole code goes through scrypt
  (N=2^15, r=8), or PBKDF2-SHA256 with 600,000 rounds for a browser's code, since
  browsers have no scrypt. HKDF-SHA256 cuts the result into the name of the code's
  row, the proof (stored as its SHA-256) and the key that locks what the code
  brings. So whoever reads the row has all 60 bits left to guess, at that cost for
  each guess, and a code with one character wrong finds no row. A row is deleted
  when it is used, or within the hour once its 10 minutes are over.
- What lets a browser in is a device key's signature over the machine's id and the
  browser's, kept on the browser's row. That row is never deleted, only marked
  removed, so the same browser can't be let in a second time.
- A provider is reached only over https, but for one on this same computer. sf sends its sign-in to the site of
  the address you gave, whatever that says of itself, and follows no redirect.
- If sf can't read your login shell's variables, it can't recognise the secrets
  in them, so it uploads nothing. A damaged content key stops uploads too.
- sf uses only the native program made for its version, so an old one never
  uploads with old rules. When the rules for secrets change, every session is
  uploaded again once.
- Session ids and file names written by a teammate's machine become parts of
  paths. The database, the API and the machine that saves a copy each refuse one
  with a slash or `..`.
- The API and the job that makes search vectors check their callers themselves.
  The job's secret is in a private schema that no API can reach. Database admins
  can see it in `pg_net`'s queue while a request waits.
