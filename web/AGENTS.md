# AGENTS.md

Guide for work on the web app. The repository's [AGENTS.md](../AGENTS.md) holds
here too (the security rules above all), except where this file differs.
[README.md](README.md) says how the app fits together.

- **It runs on one person's computer.** `npm install && npm start` must stay all it
  takes: no settings to fill in, no secret key, nothing to deploy.
- **No payment here.** sessionfoundry.ai is this app with plans, in a repository
  that copies this folder. What differs goes behind `edition/index.tsx`, which has the
  plain answer here and that repository's own answer there. Adding or changing an
  export there means changing both. Everything else is shared, so don't import
  anything of `edition/` but its index, and don't assume localhost outside `edition/` and `start.mjs`.
- **Its own package**, with its own `package.json` and lockfile. Run `npm install` and
  everything else in this folder. It is not an npm workspace, so that whoever
  installs `sf` from source doesn't download it. The rule against runtime
  dependencies is `sf`'s; here, still add one only for a good reason.
- **No code shared with `cli/`, and no provider known by name** (`cli/test/providers.test.ts`). Both ask the sf API
  (`lib/provider.ts`). Something the app needs from the provider is an operation there, not a copy
  of sf's code here. The one format both write is attach's (`lib/wire.ts`), which
  `cli/test/browser.test.ts` runs against sf's. `start.mjs` knows where sf keeps the provider's address, and only that.
- **The provider decides.** Every read runs with the signed-in person's own
  token. Never check here who may see what.
- **The sign-in stays on the server.** It is in cookies no script can read. A new route that changes something is behind
  `gate` (`lib/gate.ts`), which refuses what comes from another site; never give a page's script more than `lib/relay.ts` does.
- **A failed read leaves the open page alone.** Wrap a page that reads in `kept` (`components/dash.tsx`): what
  was typed there and its live screen stay, with a notice, until a read works again.
- **The local provider runs this app too** (`LOCAL` in `lib/local.ts`), for one machine and with no
  account: only Now, Sessions, a session's page and starting one (`IN_LOCAL` in `proxy.ts`), no Attach. What acts there
  (`components/here.tsx`) is an sf command run by that provider (`act` in `app/app/here.ts`), not a browser's sealed one (`lib/live.ts`). Its settings come when it starts, not from the build.
- **Look before you send.** `npm run demo` shows every page with sample data and no
  accounts. Keep it true for a new page (`lib/demo.ts`).
- Before a pull request: `npm test` and `npm run build`, which checks the types too.
- A new operation goes in the contract first (`api/openapi.json`), then in the providers. The operations no page can do
  without are `PAGES` in `lib/provider.ts`, which has the app say what brings the provider up to date.
