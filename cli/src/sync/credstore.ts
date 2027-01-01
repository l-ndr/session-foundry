import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, sfStateDir, whileBusy, writePrivate } from '../util.js';

/**
 * Secrets (the token that renews the sign-in and the content key) live in the OS
 * credential store: Keychain on macOS, Secret Service on Linux, DPAPI on
 * Windows. Where none is available (a bare Linux server) they go in a file
 * only this user can read, and `sf doctor` says so.
 */

const SERVICE = 'session-foundry';

export type Backend = 'keychain' | 'secret-service' | 'dpapi' | 'file';

let cached: Backend | undefined;

export function backend(): Backend {
  if (cached) return cached;
  if (process.env.SF_CREDSTORE === 'file') return (cached = 'file');
  if (process.platform === 'darwin' && has('security', ['help'])) return (cached = 'keychain');
  if (process.platform === 'win32' && has('powershell', ['-NoProfile', '-Command', 'exit 0'])) return (cached = 'dpapi');
  if (process.platform === 'linux' && has('secret-tool', ['--version']) && process.env.DBUS_SESSION_BUS_ADDRESS) return (cached = 'secret-service');
  return (cached = 'file');
}

function has(cmd: string, args: string[]): boolean {
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 10_000 });
  return !r.error;
}

function fileFor(name: string) {
  return path.join(sfStateDir(), 'secrets', name);
}

export function setSecret(name: string, value: string): void {
  switch (backend()) {
    case 'keychain': {
      if (keychainStore(name, value)) return removeFileCopy(name);
      break;
    }
    case 'secret-service': {
      const r = spawnSync('secret-tool', ['store', '--label', `${SERVICE} ${name}`, 'service', SERVICE, 'account', name], { input: value, stdio: ['pipe', 'ignore', 'ignore'] });
      if (r.status === 0) return removeFileCopy(name);
      break;
    }
    case 'dpapi': {
      const script =
        `$s = [Console]::In.ReadToEnd(); ` +
        `$b = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s), $null, 'CurrentUser'); ` +
        `[Convert]::ToBase64String($b)`;
      const r = spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Security; ${script}`], { input: value, encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) return writeFileOnly(name, 'dpapi:' + r.stdout.trim());
      break;
    }
    case 'file':
      break;
  }
  writeFileOnly(name, value);
}

export function getSecret(name: string): string | undefined {
  // A file is there only when the credential store didn't take the newest value, so what that has is older.
  return readFile(name) ?? readStore(name);
}

function readStore(name: string): string | undefined {
  switch (backend()) {
    case 'keychain':
      return keychainRead(name);
    case 'secret-service': {
      const r = spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'account', name], { encoding: 'utf8' });
      return r.status === 0 && r.stdout ? r.stdout.replace(/\n$/, '') : undefined;
    }
    default:
      return undefined;
  }
}

function readFile(name: string): string | undefined {
  let raw: string;
  try {
    raw = whileBusy(() => readFileSync(fileFor(name), 'utf8'));
  } catch {
    return undefined;
  }
  if (raw.startsWith('dpapi:')) {
    const script =
      `Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ` +
      `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))`;
    const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { input: raw.slice(6), encoding: 'utf8' });
    return r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : undefined;
  }
  return raw;
}

export function deleteSecret(name: string): void {
  if (backend() === 'keychain') spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', name], { stdio: 'ignore' });
  if (backend() === 'secret-service') spawnSync('secret-tool', ['clear', 'service', SERVICE, 'account', name], { stdio: 'ignore' });
  rmSync(fileFor(name), { force: true });
}

/** A copy left in a file by an earlier fallback would outlive the one in the credential store. */
function removeFileCopy(name: string) {
  rmSync(fileFor(name), { force: true });
}

function keychainRead(name: string): string | undefined {
  const r = spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\n$/, '') : undefined;
}

/**
 * Stores a Keychain item without putting the secret on a command line, where
 * any process on the machine could see it (ps). `security -i` reads its
 * commands from stdin, and -X takes the value as hex, so nothing needs
 * quoting. The value is read back to be sure; where that fails, the caller
 * keeps it in a file only this user can read.
 */
function keychainStore(name: string, value: string): boolean {
  const cmd = `add-generic-password -U -s ${SERVICE} -a ${name} -X ${Buffer.from(value, 'utf8').toString('hex')}\n`;
  spawnSync('security', ['-i'], { input: cmd, stdio: ['pipe', 'ignore', 'ignore'] });
  return keychainRead(name) === value;
}

function writeFileOnly(name: string, value: string) {
  const file = fileFor(name);
  makeStateDir();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writePrivate(file, value);
}
