import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// sf and the web app ask whatever provider there is, by the sf API alone (api/openapi.json). One that they knew
// by name would be asked in its own way sooner or later, and then the others would lack something.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** What sf still knows of one, from before providers had addresses (its "why" says until when). */
const EXEMPT = path.join('cli', 'src', 'sync', 'known.json');
const SKIP = new Set(['node_modules', '.next', 'target', 'bin', 'test', 'package-lock.json', 'tsconfig.tsbuildinfo', 'next-env.d.ts']);

/** Each file of these folders but the tests, whose stand-ins are of a real provider's own ways. */
function* files(dir: string): Generator<string> {
  for (const f of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (SKIP.has(f.name)) continue;
    const at = path.join(dir, f.name);
    if (f.isDirectory()) yield* files(at);
    else if (f.isFile() && /\.(ts|tsx|js|mjs|json|rs|toml|css|md)$/.test(f.name)) yield at;
  }
}

test('nothing in sf or the web app names a provider or its own ways', () => {
  const found: string[] = [];
  let seen = 0;
  for (const file of [...files('cli'), ...files('web')]) {
    seen++;
    if (file === EXEMPT) continue;
    readFileSync(path.join(root, file), 'utf8').split('\n').forEach((line, i) => {
      // The redactor knows many services' keys by their shape, and says of what it removed whose it was.
      if (/plain\("supabase_key"/.test(line)) return;
      if (/supabase|postgrest|\/rest\/v1|\/functions\/v1|\/storage\/v1|\/auth\/v1|sf-api\b|sf-setup --/i.test(line)) found.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.ok(seen > 100, `${seen} files`);
  assert.deepEqual(found, []);
});
