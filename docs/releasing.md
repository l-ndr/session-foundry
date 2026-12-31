# Releasing sf

For maintainers. Four things are published, each once per version:

| What | Tag | When |
| --- | --- | --- |
| The npm package `session-foundry` | `v0.4.0` | You push the tag (`release.yml`) |
| An add-on, such as `session-foundry-whatsapp` | `whatsapp-v0.1.1` | You push the tag (`addon.yml`) |
| A provider, such as `session-foundry-provider-supabase` | `provider-supabase-v0.1.0` | You push the tag (`provider.yml`) |
| The native program `sf-check` | `native-v2.21.2` | A new version in `cli/native/Cargo.toml` reaches main (`native.yml`) |

The npm package brings the native program from its own release, so that one comes first.
A pull request that raises the version in `package.json` runs the native builds, and no other does.
A run of them anywhere but on main has a `package` job. It rehearses the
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
5. Approve the version on npmjs.com, in the package's **Staged Packages** tab, with your second factor.
   Until then nobody can install it.

**When a provider changes with it**, that goes first, since people run its setup again before the new sf works with it:

1. The pull request also raises the provider's version. Where the provider needs this sf, `peerDependencies` names it:
   an older sf then says to upgrade.
2. After the merge, wait for the native program's release, then [release the provider](#a-provider).
3. Bring the projects you run for others up to date. The sf and the web app that people have keep working with them.
4. Release sf.

`release.yml` checks the tag, builds the package, checks that the native programs in it
are the ones `native.yml` built on main, tries it, makes the GitHub
release with notes from the merged pull requests, and hands the package to npm (`npm stage publish`).
`v0.5.0-beta.1` goes to npm's `next` tag instead, so nobody gets it by accident. To
rehearse without publishing, run the workflow by hand and download its package.
A manual run only builds and tests the package, even when you select a tag.
Only a pushed version tag can publish.

A published version can't be changed. If one is bad, release a fix, and
`npm deprecate session-foundry@<version> "use <version>"`.

## An add-on

An add-on in `addons/` has its own version and its own package, and needs no release of sf:

1. In a pull request: `cd addons/<name> && npm version patch --no-git-tag-version` (or `minor`). Merge it.
2. Tag main, and approve the run, then the version on npmjs.com, as for sf:

   ```sh
   git switch main && git pull
   tag="<name>-v$(node -p 'require("./addons/<name>/package.json").version')"
   git tag "$tag" && git push origin "$tag"
   ```

`addon.yml` checks the tag, tries the package with the sf that is on npm, makes the GitHub release
and hands the package to npm. A pull request that raises an add-on's version rehearses that, and publishes nothing.

One that needs more than the [standard](addons.md#the-standard) has waits for an sf release that brings it.

The first version of a new add-on goes up by hand, since npm trusts a workflow only for a package
that exists. On main (`npm trust` needs npm 11.15, newer than some Node versions bring, so npx gets it):

```sh
cd addons/<name>
npm login && npm publish --access public
npx -y npm@11.21 trust github session-foundry-<name> --file addon.yml --repo l-ndr/session-foundry --env npm --allow-stage-publish
```

Then allow the tags `<name>-v*` in the `npm` environment, and add them to the ruleset for `v*`
(both under Repository settings, below). On npmjs.com, set the package's publishing access as sf's.

## A provider

A provider in `providers/` has its own version and package too, and can be released without sf. As for an add-on:

1. In a pull request: `cd providers/<name> && npm version patch --no-git-tag-version` (or `minor`). Merge it.
2. Tag main, and approve the run, then the version on npmjs.com:

   ```sh
   git switch main && git pull
   tag="provider-<name>-v$(node -p 'require("./providers/<name>/package.json").version')"
   git tag "$tag" && git push origin "$tag"
   ```

`provider.yml` checks the tag, makes the package (`node providers/pack.mjs <name>`), tries it, makes the GitHub
release and hands the package to npm. The redactor in a package comes from the native program's release, so that one goes first.
A security fix is a new version, and the one before is marked with the reason, which `sf doctor` then shows:
`npm deprecate session-foundry-provider-<name>@<version> "<reason>"`.

**The short name runs only what this workflow built** at that tag, so a version published by hand can't be used by it. The
package has to exist before npm trusts the workflow, so put an empty version there by hand first, and then
release the real one with a tag:

```sh
mkdir /tmp/empty && cd /tmp/empty && npm init -y && npm pkg set name=session-foundry-provider-<name> version=0.0.0
npm login && npm publish --access public
npx -y npm@11.21 trust github session-foundry-provider-<name> --file provider.yml --repo l-ndr/session-foundry --env npm --allow-stage-publish
```

Then allow the tags `provider-*` in the `npm` environment, and add them to the ruleset for `v*`. Set the package's publishing access as sf's.

One that uses something new of `session-foundry/provider` waits for the sf release that has it, and
raises `peerDependencies` to that version: an older sf then says to upgrade.

## The documentation site

https://l-ndr.github.io/session-foundry/ is README.md, SECURITY.md, the files in `docs/` (but
this one) and `sf <command> --help`. `docs.yml` publishes it when a change to them reaches main, so it needs
no new version of sf. It describes main, which may be ahead of the version on npm: when a
document tells of something that isn't released yet, release soon after.
`npm run docs` makes it on your machine, in `dist/site/`.

## Settings on npm

On npmjs.com, in the settings of `session-foundry`:

- **Trusted publisher:** GitHub Actions, this organization and repository, workflow `release.yml`,
  environment `npm`. Every field must match exactly, capitals too, and so must `repository.url` in
  `package.json`. If npm refuses a release, correct this and run the failed job again. The tag stays.
  Leave "Allow npm publish" off, so that the workflow can only stage a version and npm asks you before it is public.
- **Publishing access:** "Require two-factor authentication and disallow tokens", so that no token can publish.

The name `sf-setup`, a command of this package until 0.6, is taken on npm with an
empty version, because `npx sf-setup` would run whatever has it, and it was given a Supabase
access token. Keep it, with the same publishing access.

## Repository settings

GitHub keeps these outside the files. All are under Settings.

- **General, Features: Discussions.** CONTRIBUTING.md and the issue form send questions there.
- **General, Releases: Enable release immutability.** The files and the tag of a release
  can then never be changed. `npm run native` checks a download against the list in the
  same release, so this is what keeps both as the workflow made them.
- **Advanced Security: Private vulnerability reporting.** SECURITY.md and the issue form
  send reports there. On the same page, **Dependabot alerts** and **Dependabot security
  updates**, which are all that `.github/dependabot.yml` asks for in `cli/native/` and `web/`.
- **Environments: `npm`,** with yourself as a required reviewer, and under "Deployment
  branches and tags" only the tag patterns `v*` `provider-*` and, for each add-on, `<name>-v*`. npm trusts the name of the workflow file
  and this environment, and a pushed tag runs the `release.yml` of its own commit. So
  your approval is what stands between a tag and npm, where a version waits for you once more. Leave "Prevent self-review"
  off if you are the only maintainer.
- **Pages: Source, "GitHub Actions".** `docs.yml` publishes the documentation site. It makes the
  environment `github-pages`, which takes deployments from main only.
- **Actions, General.** Allow GitHub's own actions and `Swatinem/rust-cache@*`, and require a full commit
  id. Give workflows a read-only token, don't let them approve pull requests, and require
  approval to run workflows for every contributor from outside.
- **Advanced Security: secret scanning with push protection, and CodeQL's default setup.**
- **Rules, Rulesets: two for tags.** For `v*`, `provider-*` and each add-on's `<name>-v*`: restrict creations, updates and deletions,
  and block force pushes, with organization admins on the bypass list. Then only the owner
  can start a release. For `native-v*`: restrict updates and deletions and block force
  pushes, with nobody on the bypass list. Leave its creations open, since `native.yml`
  makes those tags.
- **Rules, Rulesets: two for main.** One with nobody on the bypass list: restrict deletions,
  block force pushes, and require a pull request and the status check `CI passed`.
  The other requires one approval, from a code owner (`.github/CODEOWNERS`), again after each
  push. GitHub doesn't let anyone approve their own pull request, so organization admins
  are on its bypass list, for pull requests only: the owner merges their own once CI has passed.
