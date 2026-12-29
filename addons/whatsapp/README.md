# WhatsApp for Session Foundry

An [add-on](https://github.com/l-ndr/session-foundry/blob/main/docs/addons.md) for
[Session Foundry](https://github.com/l-ndr/session-foundry) (`sf`) 0.5.0 or newer, on a Mac. WhatsApp's
Mac app keeps your chats in a database on your disk. This saves the ones you pick beside your
coding agent sessions, where you and your agents can search them. It only reads: it can't
send, and it never talks to WhatsApp. It isn't made by WhatsApp or connected with it.

```sh
npm install -g session-foundry-whatsapp
sf addons add session-foundry-whatsapp

sf whatsapp                 # the chats there are, and which are saved
sf whatsapp add "<chat>"    # save one: everything the app has of it, then what is new
sf whatsapp rm "<chat>"     # stop; sf rm <id> removes what was saved
```

The first line again updates it. Nothing else needs an update with it.

Nothing is saved until you add a chat, and only you can, at a terminal. The others wrote those
messages too, so think of them before you do.

- **What is saved.** The text, who wrote it and when. A photo, video or document is only
  named, with its caption; a [voice message](#voice-messages) can be written out. What one side
  wrote in a row is one message, until the other side writes or half an hour passes.
- **When.** A message comes in once the chat has been quiet for half an hour. The app has to be
  open now and then, to get them itself.
- **What stays.** An edit or a deletion in WhatsApp is followed. But when the app no longer has the
  oldest part of a chat, because messages disappear or it was linked again, sf keeps that part. The
  add-on can't see WhatsApp's advanced chat privacy setting, so don't add a chat that has it on.

Add a chat on one Mac only, or you have it twice. The background program needs Full Disk
Access ([how](https://github.com/l-ndr/session-foundry/blob/main/docs/how-it-works.md#macos-protected-folders)), and so does your terminal.

## Voice messages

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
