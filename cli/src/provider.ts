/**
 * session-foundry/provider: all that a provider's setup program can use of the sf that runs it (sf setup --provider,
 * provider-setup.ts). People build providers on it, as docs/providers.md lists it, so what is here keeps its name and its meaning; what is
 * not here is sf's own.
 */

// Talking to the person.
export { ask, askSecret, confirm } from './prompt.js';
export { bold, dim } from './render.js';
export { byPerson } from './cli/common.js';
// Secrets, in this machine's credential store.
export { deleteSecret, getSecret, setSecret } from './sync/credstore.js';
// A machine's first sign-in, with a one-time code.
export { newPairingCode, pairingSecrets } from './sync/crypto.js';
// Where this machine is signed in.
export { loadProvider } from './sync/provider.js';
export { homeDir } from './util.js';

// For a provider that runs on this computer, beside sf's own settings and with sf's own code (local.ts).
export { enter, hold, join, machine, type Machine } from './local.js';
export { machineName } from './sync/engine.js';
export { sfStateDir, stripControl, writePrivate } from './util.js';
export { redact } from './sync/redact.js';
