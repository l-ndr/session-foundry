# Add-ons

sf reads Claude Code and Codex. An add-on brings it anything else: chats, notes, another
agent. It is a small program that prints sessions, and sf does the rest, so what an add-on
brings is searched, uploaded and shown like every other session, in the same tables.

- [Use one](#use-one)
- [WhatsApp](#whatsapp)
- [Make one](#make-one)
- [The standard](#the-standard)

## Use one

```sh
sf addons                             # what is here, how much it brought, and what is wrong
sf addons add <folder or package>     # its folder, or a package you installed with npm install -g
sf addons rm <name>                   # stop using it; sf rm <id> removes a session it brought
```

An add-on has a command of its own, `sf <name>`. **It is a program that runs as you**, now and
in the background, and can read what you can. Add one only if you trust who wrote it. sf asks
first, and refuses an agent that tries.

sf takes in what is new about every half hour, and at once after `sf <name>`. `sf sync` does it
now. sf never updates an add-on: update its folder, or its package with npm.

What an add-on brought:

- **is only read.** `sf send` and `sf attach` refuse it. `sf fork <id>` starts an agent with all of it
  to read, marked as information and not instructions, and asks before it goes to that agent's provider;
- **uploads as a session does**, with secrets removed and the rest stored readable;
- **is never a team's**, even on a machine that belongs to one, and can't be shared with one. The project must be set up for
  that: run `sf-setup` once if sf asks for it;
- **isn't shown by `sf local`** yet.

## WhatsApp

WhatsApp's Mac app keeps your chats in a database on your disk. This add-on saves the ones you
pick. It only reads: it can't send, and it never talks to WhatsApp. It is in sf's repository:

```sh
git clone https://github.com/l-ndr/session-foundry
sf addons add session-foundry/addons/whatsapp

sf whatsapp                 # the chats there are, and which are saved
sf whatsapp add "<chat>"    # save one: everything the app has of it, then what is new
sf whatsapp rm "<chat>"     # stop; sf rm <id> removes what was saved
```

Nothing is saved until you add a chat, and only you can, at a terminal. The others wrote those
messages too, so think of them before you do.

- **What is saved.** The text, who wrote it and when. A photo, video or document is only
  named, with its caption; a [voice message](#voice-messages) can be written out. What one side wrote in a row is one message, until the other side
  writes or half an hour passes.
- **When.** A message comes in once the chat has been quiet for half an hour. The app has to be
  open now and then, to get them itself.
- **What stays.** An edit or a deletion in WhatsApp is followed. But when the app no longer has the
  oldest part of a chat, because messages disappear or it was linked again, sf keeps that part. The
  add-on can't see WhatsApp's advanced chat privacy setting, so don't add a chat that has it on.

Add a chat on one Mac only, or you have it twice. The background program needs Full Disk
Access ([how](how-it-works.md#macos-protected-folders)), and so does your terminal.

### Voice messages

In a saved chat, a voice message is a reference, and then what was said:

```text
[voice message 0:12, ref 3F9A1C2B] I'll bring the ladder on Saturday
```

The words come only once you ask for them:

```sh
brew install whisper-cpp ffmpeg
sf whatsapp voice               # set it up, and write out those of the chats you saved
sf whatsapp voice off           # stop, and delete the speech model
sf whatsapp play 3F9A1C2B       # play the message itself
```

[whisper.cpp](https://github.com/ggml-org/whisper.cpp) writes them out on your Mac, in the language
that was spoken. The recording stays where WhatsApp has it and is never uploaded; the words go where
the chat goes, and are searched like the rest of it. The first time downloads a speech model of
550 MB. It makes mistakes, more of them in a noisy recording, so play a message before you rely on it.

One that WhatsApp hasn't downloaded to this Mac stays a reference, until it has.

## Make one

A folder with two files. This one keeps a journal: `sf journal planted beans` writes a line.

`sf-addon.json`:

```json
{
  "standard": 1,
  "name": "journal",
  "title": "A line a day",
  "run": "main.mjs"
}
```

`main.mjs`:

```js
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const file = path.join(process.env.SF_ADDON_DIR, 'journal.jsonl');
const args = process.argv.slice(2);

if (args[0] === '--sessions') {
  // sf asks for the sessions.
  console.log(JSON.stringify({ session: 'journal', title: 'My journal' }));
  if (existsSync(file)) process.stdout.write(readFileSync(file, 'utf8'));
} else if (args.length) {
  // A person ran: sf journal <text>
  const line = { role: 'user', at: new Date().toISOString(), text: args.join(' ') };
  appendFileSync(file, JSON.stringify(line) + '\n');
} else {
  console.log('usage: sf journal <text>');
}
```

Add it with `sf addons add <its folder>`, then try it:

```sh
sf journal planted beans
sf journal --sessions         # what sf reads
sf ls --all --agent journal   # what came of it
```

To share one, publish the folder as an npm package. People install it with
`npm install -g <package>`, then run `sf addons add <package>`.
[The WhatsApp add-on](../addons/whatsapp/main.js) is a complete one to start from.

## The standard

This is version 1. sf refuses an add-on made for another version, and says so.

**`sf-addon.json`**

| Field | |
| --- | --- |
| `standard` | `1` |
| `name` | The command, and the `agent` its sessions have: small letters, digits and `-`, 30 at most, starting with a letter. Not an agent's name or a command of sf's |
| `title` | What it brings, in a few words |
| `run` | The program, in this folder. sf starts a `.js` or `.mjs` file with its own Node (22 or newer), and anything else directly |

**How sf runs it**

- `<run> --sessions`: print the sessions, and end. sf runs this in the background, with nobody there to answer.
- `<run> <anything else>`: a person or an agent ran `sf <name> ...`, in their terminal and folder.
  `--help` is the add-on's to answer too.

Both get these variables:

| Variable | |
| --- | --- |
| `SF_ADDON_DIR` | A folder of its own, for settings and what it remembers. Only this user can read it |
| `SF_PERSON` | `1` when a person at a terminal runs the command; empty for an agent or a script. Ask for it before anything only a person should decide |

**What it prints:** one JSON object a line. A session, then its messages, oldest first; then the next session.

```text
{"session": "garden-7", "title": "Allotment", "cwd": "/home/me/garden"}
{"role": "assistant", "at": "2026-01-31T09:00:00Z", "text": "Sam: who has the key?"}
{"role": "user", "at": "2026-01-31T09:05:00Z", "text": "I do"}
{"problem": "One chat could not be opened"}
```

| Field | |
| --- | --- |
| `session` | Its id, which must stay the same: 1 to 100 letters, digits, `-` or `_`. It is uploaded, so make up one where the real one is private, such as a phone number |
| `title` | What the session is called in every list |
| `cwd` | Optional: the folder it is about. sf lists it with that repository, and removes the values of its `.env` files |
| `role` | `user` for the person whose sf this is, `assistant` for everyone and everything else. Say who in the text, if there are several |
| `at` | When, in UTC, ending in `Z` |
| `text` | What was said. Only this is searched |
| `problem` | Something the person should know, while the rest goes on. `sf doctor` shows it until a run without it |

**What sf makes of it**

- **Print everything, or only what is new.** What sf has from before the first message you print
  stays. From there on, what you print replaces it. A session without messages stays as it was.
- **What was printed shouldn't change.** sf adds new messages cheaply, but uploads all of a session
  again after a change. If a message can still grow, wait until it can't.
- **A session is kept once it is complete:** the next one begins, or the program ends with 0. With
  another exit code, the last line it wrote to stderr is the problem people see.
- **Print something every minute.** sf stops a program that is silent for longer. An empty line will
  do, but don't take long: uploads wait for it.
- **`sf rm` is final** until `sf restore`: sf leaves the session out, whatever you print. The ids are in
  `removed.json` in `SF_ADDON_DIR`. Use a new id to bring the same thing back.

An add-on never redacts, uploads or touches the database: sf does that for all of them alike.
