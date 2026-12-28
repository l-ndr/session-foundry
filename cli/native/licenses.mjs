// npm run licenses: writes THIRD_PARTY_LICENSES.txt, the licences of what is
// compiled into sf-check and the redactor: the Rust crates, Rust's standard
// library, and musl in the Linux programs, which are static. Nearly all of them ask that
// their text goes along with a binary, so it ships in the npm package and with
// each native release. It fails on a licence not in ALLOWED, so that a new or
// updated crate can't bring one in unseen. Needs cargo.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ALLOWED = ['MIT', 'Apache-2.0', 'Apache-2.0 WITH LLVM-exception', 'BSD-3-Clause', 'ISC', 'Zlib', 'Unlicense', 'Unicode-3.0', 'CDLA-Permissive-2.0'];
/** An SPDX expression, or the older "MIT/Apache-2.0": one of the choices must be all allowed. */
const allowed = (expr) => expr.split(/ OR |\//).some((choice) => choice.split(' AND ').every((l) => ALLOWED.includes(l.replace(/[()]/g, '').trim())));

const crates = new Map();
for (const dir of ['.', 'redact']) {
  const r = spawnSync('cargo', ['metadata', '--locked', '--format-version', '1'], { cwd: path.join(here, dir), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`cargo metadata failed: ${r.error?.message ?? r.stderr}`);
  for (const p of JSON.parse(r.stdout).packages) if (p.source) crates.set(`${p.name} ${p.version}`, p);
}

const bad = [...crates].filter(([, p]) => !allowed(p.license ?? ''));
if (bad.length) {
  console.error(`Not a licence sf ships with (ALLOWED in cli/native/licenses.mjs): ${bad.map(([id, p]) => `${id} (${p.license ?? 'none given'})`).join(', ')}`);
  process.exit(1);
}

// Many crates carry the same text, so each text is printed once, under the crates it covers.
const texts = new Map();
const without = [];
for (const [id, p] of [...crates].sort(([a], [b]) => a.localeCompare(b))) {
  const dir = path.dirname(p.manifest_path);
  const files = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(f.name));
  if (!files.length) without.push(`${id}: ${p.license}, ${p.repository ?? 'no address given'}`);
  for (const f of files) {
    const text = readFileSync(path.join(dir, f.name), 'utf8').replace(/\r\n/g, '\n').trim();
    texts.set(text, [...(texts.get(text) ?? []), id]);
  }
}
/** What no crate stands for: cargo doesn't list them, so their notices are written out here. */
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const BUILT_IN = [
  [
    "Rust's standard library, in every program (https://github.com/rust-lang/rust, MIT OR Apache-2.0).\nIt includes parts of LLVM (compiler-rt and libunwind, https://llvm.org, Apache-2.0 WITH LLVM-exception).",
    `Copyright (c) The Rust Project Contributors\n\n${MIT}`,
  ],
  ['musl, the C library in the programs for Linux (https://musl.libc.org, MIT)', `Copyright © 2005-2020 Rich Felker, et al.\n\n${MIT}`],
];
const rule = '-'.repeat(80);
const out = [
  "sf's native program contains Rust's standard library, on Linux the C library musl, and Rust crates, under the licences below.",
  ...BUILT_IN.map(([what, text]) => `${rule}\n${what}\n${rule}\n\n${text}`),
  ...(without.length ? [`These name a licence but include no text of it:\n\n${without.join('\n')}`] : []),
  ...[...texts].map(([text, ids]) => `${rule}\n${[...new Set(ids)].join(', ')}\n${rule}\n\n${text}`),
].join('\n\n');
const file = path.join(here, 'THIRD_PARTY_LICENSES.txt');
writeFileSync(file, `${out}\n`);
console.log(`${file}: ${crates.size} crates`);
