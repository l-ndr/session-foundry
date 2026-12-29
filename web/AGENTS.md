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
- **No code shared with `cli/`.** Both read the same Supabase project, through
  `sf-api` and the `sf_` database functions (`lib/sf.ts`, `lib/team.ts`). Something
  the app needs from the database is an operation or function there, not a copy
  of sf's code here. The one format both write is attach's (`lib/wire.ts`), which
  `cli/test/browser.test.ts` runs against sf's. `start.mjs` knows where sf keeps its project file, and only that.
- **The database decides.** Every read runs with the signed-in person's own
  token under row-level security. Never check here who may see what.
- **A failed read leaves the open page alone.** Wrap a page that reads in `kept` (`components/dash.tsx`): what
  was typed there and its live screen stay, with a notice, until a read works again.
- **`sf local` runs this app too** (`LOCAL` in `lib/local.ts`), for one machine and with no
  Supabase project: only Now, Sessions, a session's page and starting one (`IN_LOCAL` in `proxy.ts`), no Attach. What acts there
  (`components/here.tsx`) is an sf command run by sf local (`act` in `app/app/here.ts`), not a browser's sealed one (`lib/live.ts`). Its settings come when it starts, not from the build.
- **Look before you send.** `npm run demo` shows every page with sample data and no
  accounts. Keep it true for a new page (`lib/demo.ts`).
- Before a pull request: `npm test` and `npm run build`, which checks the types too.
- New SQL goes at the end of `setup/supabase/schema.sql`, and raises `SETUP_VERSION`
  (`setup/src/provision.ts`) and `NEEDS_SETUP` here (`lib/setup.ts`).
