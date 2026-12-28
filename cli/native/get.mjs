// npm run native: puts sf's native program (sf-check: the check, the hooks and the upload) for this machine in cli/native/bin.
// In a checkout it builds it when Rust is installed; otherwise (and in an
// installed package, which has no Rust sources) it downloads the one GitHub
// built for this version, over https, or with gh for a fork that is private. It also puts the
// redactor for the sf-api Edge Function (redact/, WebAssembly) next to that function, for sf-setup to deploy. --if-missing: only what this version doesn't have yet.
// --all: the published programs for every system, for the npm package (prepack in package.json).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = process.platform === 'win32' ? '.exe' : '';
const target = `${process.platform}-${process.arch}`;
const bin = path.join(here, 'bin', target, `sf-check${exe}`);
/** The systems native.yml builds for, and so the npm package carries. */
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'];
const run = (cmd, args) => spawnSync(cmd, args, { cwd: here, stdio: 'inherit' });
const version = readFileSync(path.join(here, 'Cargo.toml'), 'utf8').match(/^version = "(.+)"/m)[1];
const WASM = 'wasm32-unknown-unknown';
const wasmJs = path.join(here, '..', '..', 'setup', 'supabase', 'functions', 'sf-api', 'redact.wasm.js');
// Use the same repository that the package advertises, including in a fork.
const pkg = JSON.parse(readFileSync(path.join(here, '../../package.json'), 'utf8'));
const REPO = new URL(pkg.repository.url).pathname.slice(1).replace(/\.git$/, '');

/**
 * Puts a new program in place while the old one may be running (the Realtime
 * listener always is). Copied next to it, then renamed over it: Unix keeps the
 * running one's file open; Windows can't replace or delete a running .exe but
 * can rename it, so it moves aside first and goes on the next install. The
 * listener sees the new file and ends, and the next check starts the new one.
 */
function place(from, file) {
  const next = `${file}.new`;
  copyFileSync(from, next);
  chmodSync(next, 0o755);
  if (process.platform === 'win32' && existsSync(file)) {
    let aside = `${file}.old`;
    try {
      rmSync(aside, { force: true });
    } catch {
      aside = `${file}.${Date.now()}.old`; // the one moved aside last time still runs
    }
    renameSync(file, aside);
  }
  renameSync(next, file);
}

/** The files of this version's release, checked against its SHA256SUMS, in a folder of their own; or why not. */
async function download(files) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-native-'));
  const all = [...files, 'SHA256SUMS'];
  try {
    for (const f of all) {
      const res = await fetch(`https://github.com/${REPO}/releases/download/native-v${version}/${f}`);
      if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
      writeFileSync(path.join(tmp, f), Buffer.from(await res.arrayBuffer()));
    }
  } catch (err) {
    const gh = spawnSync('gh', ['release', 'download', `native-v${version}`, '--repo', REPO, '--clobber', ...all.flatMap((f) => ['--pattern', f]), '--dir', tmp], { stdio: 'ignore' });
    if (gh.error || gh.status !== 0) {
      rmSync(tmp, { recursive: true, force: true });
      return { error: err.message };
    }
  }
  // The scheduler runs the program every minute and the redactor guards the cloud, so each must be whole, and the file this
  // release lists. Who built the release is another check: gh attestation verify (SECURITY.md), which release.yml runs.
  const sums = readFileSync(path.join(tmp, 'SHA256SUMS'), 'utf8');
  for (const name of files) {
    const want = sums.split('\n').map((l) => l.trim().split(/\s+\*?/)).find(([, n]) => n === name)?.[0];
    const got = createHash('sha256').update(readFileSync(path.join(tmp, name))).digest('hex');
    if (!want || want !== got) {
      rmSync(tmp, { recursive: true, force: true });
      return { error: `the downloaded ${name} does not match the release's SHA256SUMS` };
    }
  }
  return { tmp };
}

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
/** Whether cargo built it. Compile errors stop here, so a download never hides them. */
function build(dir, args = []) {
  if (!existsSync(path.join(dir, 'src'))) return false;
  const r = spawnSync('cargo', ['build', '--release', '--locked', ...args], { cwd: dir, stdio: 'inherit' });
  if (!r.error && r.status !== 0) fail('The build failed.');
  return !r.error;
}

async function program() {
  if (build(here)) {
    place(path.join(here, 'target', 'release', `sf-check${exe}`), bin);
    return;
  }
  const file = `sf-check-${target}${exe}`;
  const got = await download([file]);
  if (got.error && !TARGETS.includes(target)) {
    const clone = existsSync(path.join(here, 'src')) ? '' : ` and do this in a clone of https://github.com/${REPO}`;
    fail(`There is no native program to download for this system (${target}), only for ${TARGETS.join(', ')}. To build one, install Rust (https://rustup.rs)${clone}.`);
  }
  if (got.error) fail(`Could not build or download the native program (${got.error}). Try again, or install Rust (https://rustup.rs) to build it.`);
  place(path.join(got.tmp, file), bin);
  rmSync(got.tmp, { recursive: true, force: true });
}

function writeRedactor(from) {
  writeFileSync(wasmJs, `// ${version}, made by npm run native from cli/native/redact\nexport default '${readFileSync(from).toString('base64')}';\n`);
}

/** The same redactor for the sf-api Edge Function, as a module: base64, since a deployed function has no other files. */
async function redactor() {
  const dir = path.join(here, 'redact');
  // Rust alone can't build it: it needs the wasm target, which few have.
  const root = spawnSync('rustc', ['--print', 'target-libdir', '--target', WASM], { encoding: 'utf8' }).stdout?.trim();
  let from = path.join(dir, 'target', WASM, 'release', 'sf_redact.wasm');
  let tmp;
  if (!root || !existsSync(root) || !build(dir, ['--target', WASM])) {
    const got = await download(['sf-redact.wasm']);
    if (got.error) fail(`Could not build or download the redactor of sf-api (${got.error}). Run: rustup target add ${WASM}, then this again.`);
    tmp = got.tmp;
    from = path.join(tmp, 'sf-redact.wasm');
  }
  writeRedactor(from);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

/** Both the pull request rehearsal and prepack lay out the same files. Only
 * prepack downloads them, always from the release with verified checksums. */
const files = TARGETS.map((t) => `sf-check-${t}${t.startsWith('win32') ? '.exe' : ''}`);
function assemble(dir) {
  TARGETS.forEach((t, i) => {
    mkdirSync(path.join(here, 'bin', t), { recursive: true });
    place(path.join(dir, files[i]), path.join(here, 'bin', t, t.startsWith('win32') ? 'sf-check.exe' : 'sf-check'));
  });
  writeRedactor(path.join(dir, 'sf-redact.wasm'));
}

if (process.argv.includes('--all')) {
  const got = await download([...files, 'sf-redact.wasm']);
  if (got.error) fail(`Could not download the native programs of native-v${version} (${got.error}). Is that release published?`);
  try {
    assemble(got.tmp);
  } finally {
    rmSync(got.tmp, { recursive: true, force: true });
  }
  process.exit(0);
}

if (process.argv.includes('--from-build')) {
  assemble(path.join(here, 'out'));
  process.exit(0);
}

const ifMissing = process.argv.includes('--if-missing');
const has = {
  program: () => spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout?.trim() === version,
  redactor: () => existsSync(wasmJs) && readFileSync(wasmJs, 'utf8').startsWith(`// ${version},`),
};
mkdirSync(path.dirname(bin), { recursive: true });
if (!ifMissing || !has.program()) {
  await program();
  console.log(`${bin}\nRun "sf daemon install" to use it.`);
}
if (!ifMissing || !has.redactor()) await redactor();
