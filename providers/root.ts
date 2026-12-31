import path from 'node:path';

/** The folder everything is found from: a provider's package, where it is installed, and the repository, which has the same folders (pack.mjs). */
export const ROOT = path.resolve(import.meta.dirname, '..', '..');
