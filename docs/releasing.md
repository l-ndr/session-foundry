# Releasing sf

For maintainers. Two things are published, each once per version:

| What | Tag | When |
| --- | --- | --- |
| The npm package `session-foundry` | `v0.2.0` | You push the tag (`release.yml`) |
| The native program `sf-check` | `native-v2.21.1` | A new version in `cli/native/Cargo.toml` reaches main (`native.yml`) |

The npm package brings the native program from its own release, so that one comes first.
A run of the native builds anywhere but on main has a `package` job. It rehearses the
installation with all five programs and the WebAssembly module from the same run,
with the same archive checks as the release workflow, and publishes nothing.
To recheck a platform after a fix, start the CI workflow manually on the
branch and select that system. This runs its Node 22 job only, and its check is named
after the system, so it never counts as "CI passed".

## A release

1. In a pull request: `npm version minor --no-git-tag-version` (or `patch`), which changes
   `package.json` and `package-lock.json`. Put the same version in `VERSION` in
   `cli/src/help.ts`: CI fails when it differs. Merge it.
   Before 1.0, a change that breaks how people use sf is a minor version.
2. If `cli/native/` changed, wait until its release is there.
3. Tag main:

   ```sh
   git switch main && git pull
   tag="v$(node -p 'require("./package.json").version')"
   git tag "$tag" && git push origin "$tag"
   ```

4. Approve the run when GitHub asks: the `npm` environment waits for you.

`release.yml` checks the tag, builds the package, checks that the native programs in it
are the ones `native.yml` built on main, tries it, makes the GitHub
release with notes from the merged pull requests, and publishes to npm.
`v0.2.0-beta.1` goes to npm's `next` tag instead, so nobody gets it by accident. To
rehearse without publishing, run the workflow by hand and download its package.
A manual run only builds and tests the package, even when you select a tag.
Only a pushed version tag can publish.

A published version can't be changed. If one is bad, release a fix, and
`npm deprecate session-foundry@<version> "use <version>"`.

## The documentation site

https://l-ndr.github.io/session-foundry/ is README.md, SECURITY.md, the files in `docs/` (but
this one) and `sf <command> --help`. `docs.yml` publishes it when a change to them reaches main, so it needs
no new version of sf. It describes main, which may be ahead of the version on npm: when a
document tells of something that isn't released yet, release soon after.
`npm run docs` makes it on your machine, in `dist/site/`.

## The first time

The first version, in this order. Each step needs the one before.

1. **Take the names on npm, before anything is public.** README, the skill and
   `sf upgrade` all install `session-foundry`, and until it exists anyone can take the
   name. npm also lets a workflow publish only a package that exists. So publish an
   empty version by hand, from an npm account whose email address may be public: npm
   shows it with the package.

   ```sh
   mkdir first && cd first
   echo '{ "name": "session-foundry", "version": "0.0.0", "description": "Not released yet." }' > package.json
   npm login
   npm publish --access public
   ```

   Do the same with the name `sf-setup`. It is a command of this package, never a
   package of its own, but `npx sf-setup` would run whatever has that name, and
   `sf-setup` is given a Supabase access token.
2. **Make the repository public and set it up** as [Repository settings](#repository-settings)
   says. The settings protect only releases made after them. Check that
   `package.json` (`repository`, `homepage`, `bugs`) and the documents name this
   repository. `git grep -n github.com/` lists every place. `npm run native` downloads
   from the repository in `package.json`, and npm takes a package from a workflow only
   if `repository.url` is exactly it. Check too that the address in SECURITY.md and
   CODE_OF_CONDUCT.md receives mail.
3. **Build the native program there.** Raise the native version (AGENTS.md says where)
   and merge that to main. "native check" then publishes `native-v<version>` with a proof of
   who built it, which only a public repository gets. A release made while the
   repository is private has none, and `release.yml` refuses it.
4. **Rehearse.** Start "CI" and "agents" by hand on main. They test every system and the
   newest claude and codex, at no cost in a public repository. When both have passed, start "release" by hand on main. It builds the package,
   checks that proof and tries the package. Nothing is published.
5. **Let npm trust the workflow.** On npmjs.com, in the settings of `session-foundry`,
   add a trusted publisher: GitHub Actions, the organization, the repository, workflow
   `release.yml`, environment `npm`, allowed to run `npm publish`. Every field must
   match exactly, capitals too. A trusted publisher that has not published within two
   days expires, so add it when the rehearsal has passed. One that expired has to be
   deleted and added again.
6. **Tag `v0.1.0`** as in [A release](#a-release), and approve the run. On npmjs.com the
   version then shows the commit and the workflow that built it. If npm refuses the
   package, correct the trusted publisher and run the failed job again. The tag stays.
7. **Close the other ways in.** In the settings of both packages, under Publishing
   access, choose "Require two-factor authentication and disallow tokens". Then run
   `npm deprecate session-foundry@0.0.0 "use 0.1.0 or later"`.

## Repository settings

GitHub keeps these outside the files, so a new repository has none of them. All are
under Settings.

- **General, Features: Discussions.** CONTRIBUTING.md and the issue form send questions there.
- **General, Releases: Enable release immutability.** The files and the tag of a release
  can then never be changed. `npm run native` checks a download against the list in the
  same release, so this is what keeps both as the workflow made them.
- **Advanced Security: Private vulnerability reporting.** SECURITY.md and the issue form
  send reports there. On the same page, **Dependabot alerts** and **Dependabot security
  updates**, which are all that `.github/dependabot.yml` asks for in `cli/native/` and `web/`.
- **Environments: `npm`,** with yourself as a required reviewer, and under "Deployment
  branches and tags" only the tag pattern `v*`. npm trusts the name of the workflow file
  and this environment, and a pushed tag runs the `release.yml` of its own commit. So
  your approval is what stands between a tag and a publish. Leave "Prevent self-review"
  off if you are the only maintainer.
- **Pages: Source, "GitHub Actions".** `docs.yml` publishes the documentation site. It makes the
  environment `github-pages`, which takes deployments from main only.
- **Actions, General.** Allow GitHub's own actions and `Swatinem/rust-cache@*`, and require a full commit
  id. Give workflows a read-only token, don't let them approve pull requests, and require
  approval to run workflows for every contributor from outside.
- **Advanced Security: secret scanning with push protection, and CodeQL's default setup.**
- **Rules, Rulesets: two for tags.** For `v*`: restrict creations, updates and deletions,
  and block force pushes, with organization admins on the bypass list. Then only the owner
  can start a release. For `native-v*`: restrict updates and deletions and block force
  pushes, with nobody on the bypass list. Leave its creations open, since `native.yml`
  makes those tags.
- **Rules, Rulesets: two for main.** One with nobody on the bypass list: restrict deletions,
  block force pushes, and require a pull request and the status check `CI passed`. Only in a public
  repository: a private one skips that check, and GitHub counts a skipped check as passed.
  The other requires one approval, from a code owner (`.github/CODEOWNERS`), again after each
  push. GitHub doesn't let anyone approve their own pull request, so organization admins
  are on its bypass list, for pull requests only: the owner merges their own once CI has passed.
