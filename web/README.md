# The web app

Your sessions in a browser: the dashboard for [Session Foundry](../README.md)
(`sf`). It runs on your own computer and reads your own Supabase project.

**To use it, see [The web app](../docs/web-app.md).** This page is for working on it.

## Develop

In this folder, which has dependencies of its own:

```sh
npm install
npm run demo          # sample sessions, no accounts
npm run dev           # your own sessions, from the project sf is signed in to
npm test              # unit tests
npm run typecheck
```

`SF_DEMO=team`, `invited` or `new-team` before `npm run demo` shows it as someone in a
team, invited to one, or about to make one.

`SIGN_IN_WITH=google,github` in `.env.local` adds those buttons to the sign-in
page, once each is switched on in Supabase Auth.

## How it fits together

- **Starting**: `start.mjs` finds the project in sf's own file, builds when
  something changed, and listens on this computer only.
- **Reads** run with the signed-in person's token, so the dashboard sees exactly what `sf` and
  agents see, under row-level security. The pages that stay open are one database function each
  (`app_now`, `app_session`, `app_machine_activity`, in `components/dash.tsx`); the rest goes through sf's
  `sf-api` Edge Function, where operations have their sf command's name (`lib/sf.ts`).
- **Open pages follow along**: a trigger in the database (`app_session_moved`)
  nudges the person's Realtime channel when a session moves, and the page reads again. While
  they keep moving it reads every 4 s when it is the open session, every 10 s on Now and Team, and every
  30 s elsewhere; when nothing moves, every 5 minutes, and never in a tab that is hidden (`components/refresh.tsx`).
- **A link fetches its page when it is followed**, not before (`components/link.tsx`), and times count on by themselves (`components/ago.tsx`).
- **Messages** to a session go the way of `sf send`: an encrypted command in `sf_commands`
  (`components/chat.tsx`). One the machine has taken shows here until the transcript has it.
- **Attach** goes from the browser to the session's machine: an encrypted command in
  `sf_commands`, then a private Realtime channel (`lib/live.ts`, `lib/wire.ts`,
  `components/attach.tsx`). The browser's key comes from `sf trust browser` and stays in
  its IndexedDB. The machine's side is `cli/src/remote/browser.ts`; the two change together.
- **Sign-in** is Supabase Auth: an emailed code, or a provider in `SIGN_IN_WITH`.
  Only an address in `sf_allowed_emails` can make an account.
- **Team** pages call the same database functions as `sf team`
  (`lib/team.ts`), which make every decision. Access draws who can reach what,
  from `app_team_access`, which asks sf's own check about each person and folder.
- **The database** functions only this app calls are at the end of
  `setup/supabase/schema.sql`, and start with `app_`.

## sessionfoundry.ai

The service at sessionfoundry.ai is this app plus what a paid, public service
needs: plans, a home page, and a public address for web agents. That is in a
repository of its own, which copies this folder and replaces `edition/`,
`proxy.ts` and the settings files with its own. So a page that must differ between the two
asks `edition/` (`edition/index.tsx`), and nothing else here knows about plans.
