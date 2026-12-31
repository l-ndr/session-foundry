/**
 * Makes a provider's npm package from this checkout, after a build: node providers/pack.mjs <name> writes the folder
 * dist/packages/<name>, for npm pack. The package has the folders of this repository, so its files find each
 * other in both (root.ts), and its `files` say which. sf itself comes from the sf that runs it (cli/src/provider-setup.ts, which
 * calls this in a clone).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

export function pack(name, out = path.join(ROOT, 'dist', 'packages', name)) {
  const own = path.join(ROOT, 'providers', name);
  const { files } = JSON.parse(readFileSync(path.join(own, 'package.json'), 'utf8'));
  const missing = files.filter((f) => !existsSync(path.join(ROOT, f)));
  if (missing.length) throw new Error(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not here. Run npm run build and npm run native in ${ROOT}.`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of files) cpSync(path.join(ROOT, f), path.join(out, f), { recursive: true });
  for (const f of ['package.json', 'npm-shrinkwrap.json', 'README.md']) if (existsSync(path.join(own, f))) cpSync(path.join(own, f), path.join(out, f));
  cpSync(path.join(ROOT, 'LICENSE'), path.join(out, 'LICENSE'));
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.stdout.write(`${pack(process.argv[2])}\n`);
