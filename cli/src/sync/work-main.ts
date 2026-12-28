import { work } from './work.js';

// Started by a check that isn't running in Node, or by the daemon loop.
await work();
