# Contributing

Thanks for helping. Bug reports, fixes and support for more agents and add-ons are
all welcome. For anything larger than a fix, open an issue first, so nobody
builds something that doesn't fit: sf stays small, and says no to most options.

- **A bug or an idea:** open an [issue](https://github.com/l-ndr/session-foundry/issues).
- **A question:** ask in [discussions](https://github.com/l-ndr/session-foundry/discussions).
- **A security problem:** report it privately, as [SECURITY.md](SECURITY.md) says.

## Make a change

You need Node 22 or newer, and [Rust](https://rustup.rs) for changes in `cli/native/`.
To build a version before its native release is available, install Rust with
rustup and run `rustup target add wasm32-unknown-unknown` once. This lets
`npm test` build the uploader and the Edge Function redactor from source.

```sh
git clone https://github.com/<you>/session-foundry && cd session-foundry
npm install
npm test                    # builds, then runs the unit tests
npm run sf -- ls --all      # runs your build
```

[AGENTS.md](AGENTS.md) is the guide for people as much as for coding agents: the
layout, the conventions, and the security rules. The ones that catch most
people out:

- No runtime dependencies in Node, and a very good reason for a new Rust crate.
- Never put real transcripts, keys, emails or machine names in code, tests, issues or
  pull requests. Fixtures are made up.
- A change in `cli/native/` needs a new version there (AGENTS.md says where).
- The web app is a package of its own: work in `web/`, and read `web/AGENTS.md` first.
- If you changed how sessions are read, written, forked or hooked, run
  `node cli/test/e2e/run.mjs` too. It uses the real `claude` and `codex` with a fake
  model, and no account.
- Some tests of teams need Postgres with pgvector, and are skipped without it. CI runs them.

Then open a pull request that does one thing, and says what changed and how you
tested it. "CI passed" has to be green.

## Coding agents

Much of sf was written with coding agents, and you may use them. You are
responsible for what you send: read it, understand it, test it, and answer
review questions yourself.

## License

Your contribution is under the project's [MIT license](LICENSE). By taking part you
agree to the [code of conduct](CODE_OF_CONDUCT.md).
