# Providers

A provider is where your sessions sync to: a server at an address, which keeps them and passes
commands between your machines. sf asks all of them the same things, by one API, and knows none by
name. `sf login <address>` joins one.

## Set one up

```sh
sf setup --provider <name>
```

| Name | What it is |
| --- | --- |
| `supabase` | [A Supabase project of your own](../README.md#sync-your-machines): all your machines, search by meaning, live updates, teams. |
| `local` | [This computer alone](web-app.md#on-one-computer-without-an-account), without an account, as a web page and for agents. |

What follows the name is the provider's own: `sf setup --provider supabase --help` shows it. Run the same
command again to bring the provider up to date; `sf doctor` says when there is something newer.

The setup program is a package on npm, and runs as you. So you start it yourself, in a terminal, and sf asks before it
runs a new version. These two names run only what this repository built
([how sf checks that](../SECURITY.md#what-you-install)). Anyone else's provider goes by its full name or a folder, for you to trust or not:

```sh
sf setup --provider session-foundry-provider-example
sf setup --provider @example/sf-provider
sf setup --provider ./my-provider
```

A provider that someone else runs needs no setup: `sf login <address>`.

## Make one

A provider answers the sf API: [`api/openapi.json`](../api/openapi.json) says every operation, what it takes and answers,
and which are required. The others come in groups, such as teams or files; leave out a group, and sf says that the
provider doesn't have it. At `<address>/.well-known/session-foundry.json` it says what it is and
where its operations are.

`api/test/contract.ts` holds a provider to it. In a clone, against yours, with a JSON file that has its address and
four sign-ins to test with (`Provider` in that file):

```sh
npm install && npm run build
SF_API_PROVIDER=<file> node --test dist/api/test/contract.test.js
```

### The setup package

Only for a provider that people set up themselves. It is an npm package named `session-foundry-provider-<name>` or
`@<scope>/<name>`, whose `package.json` names the program to run:

```json
{
  "name": "session-foundry-provider-example",
  "version": "1.0.0",
  "type": "module",
  "session-foundry": { "setup": "setup.js" },
  "peerDependencies": { "session-foundry": ">=0.7.0" },
  "peerDependenciesMeta": { "session-foundry": { "optional": true } }
}
```

sf installs it with its dependencies in its state folder, runs none of its install scripts, and starts the program with Node and the
rest of the command line. `peerDependencies` says the oldest sf it works with. If the provider names the
package in its discovery, sf tells people when a newer version is out.

The program can use a few things of the sf that runs it:

```js
import { ask, confirm, setSecret } from 'session-foundry/provider';
```

| For | What there is |
| --- | --- |
| Talking to the person | `ask`, `askSecret` (nothing shows as they type), `confirm`, `bold`, `dim`; `byPerson` tells whether a person is at the terminal |
| Secrets, in this machine's credential store | `getSecret`, `setSecret`, `deleteSecret` |
| A first machine's one-time code | `newPairingCode`, and `pairingSecrets`, which makes the row's name and proof from it |
| Where this machine is | `loadProvider` (the provider it is signed in to), `homeDir` |
| A provider that runs on this computer | `enter` (a state folder of its own), `hold` (one at a time), `join` (signs this computer in), `machine` (uploads its sessions and runs commands), `machineName`, `sfStateDir`, `writePrivate`, `stripControl`, `redact` |

These keep their names and meaning. Anything else of sf's is its own and can change.
