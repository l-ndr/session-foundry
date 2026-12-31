# The web app

Your sessions in a browser: the dashboard for [Session Foundry](../README.md)
(`sf`). It runs on your own computer and reads from the provider your `sf` is signed in to.

**To use it, see [The web app](../docs/web-app.md).** This page is for working on it.

## Develop

In this folder, which has dependencies of its own:

```sh
npm install
npm run demo          # sample sessions, no accounts
npm run dev           # your own sessions, from the provider sf is signed in to
npm test              # unit tests
npm run typecheck
```

`SF_DEMO=team`, `invited` or `new-team` before `npm run demo` shows it as someone in a
team, invited to one, or about to make one.

`SIGN_IN_WITH=google,github` in `.env.local` adds those buttons to the sign-in
page, once each is switched on at the provider.

## How it fits together

- **Starting**: `start.mjs` finds the provider's address in sf's own file, builds when
  something changed, and listens on this computer only.
- **One API.** Everything it reads and changes is an operation of the [sf API](../api/openapi.json) (`lib/provider.ts`), asked
  by this app's server with the signed-in person's token, so the dashboard sees exactly what `sf` and
  agents see. The pages that stay open are one operation each
  (`app_now`, `app_session`, `app_activity`, in `components/dash.tsx`); the rest are in `lib/sf.ts`.
- **What a page's scripts ask** goes to this app's server too, which passes on the few operations they need
  (`app/ask`, `lib/relay.ts`), and only for a page of its own. The one thing a script gets of a sign-in is the ticket
  for live updates, which it keeps in memory (`lib/channel.ts`).
- **Open pages follow along**: the provider says when a session moves (`live`), and the page reads again. While
  they keep moving it reads every 4 s when it is the open session, every 10 s on Now and Team, and every
  30 s elsewhere; when nothing moves, every 5 minutes, and never in a tab that is hidden (`components/refresh.tsx`).
- **A link fetches its page when it is followed**, not before (`components/link.tsx`), and times count on by themselves (`components/ago.tsx`).
- **Messages** to a session go the way of `sf send`: an encrypted command (`commands_send`)
  (`components/chat.tsx`). One the machine has taken shows here until the transcript has it.
- **Attach** goes from the browser to the session's machine: an encrypted command,
  then a private channel of the provider's live updates (`lib/live.ts`, `lib/wire.ts`,
  `components/attach.tsx`). The browser's key comes from `sf trust browser` and stays in
  its IndexedDB. The machine's side is `cli/src/remote/browser.ts`; the two change together.
- **Sign-in** is the provider's: an emailed code, or an account in `SIGN_IN_WITH`. What it gives is kept in cookies
  that no script can read (`lib/session.ts`), and a form or request from another site is refused (`lib/gate.ts`).
- **Team** pages ask the same operations as `sf team`
  (`lib/team.ts`), which make every decision. Access draws who can reach what,
  from `team` with `access`, which asks the provider's own check about each person and folder.

## sessionfoundry.ai

The service at sessionfoundry.ai is this app plus what a paid, public service
needs: plans, a home page, and a public address for web agents. That is in a
repository of its own, which copies this folder and replaces `edition/`,
`proxy.ts` and the settings files with its own. So a page that must differ between the two
asks `edition/` (`edition/index.tsx`), and nothing else here knows about plans.
