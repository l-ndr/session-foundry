import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * A script from cli/test/fixtures as a program sf can start in place of an agent.
 * Unix runs it by its first line; on Windows it gets the .cmd npm would write
 * for it, which is how the real claude and codex are found there.
 */
export function fakeBin(name: string): string {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures', name);
  return process.platform === 'win32' ? npmCmd(file) : file;
}

/** npm's .cmd for a script (cmd-shim), next to a file that loads it, since the .cmd names a file relative to itself. */
export function npmCmd(file: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-fake-'));
  writeFileSync(path.join(dir, 'start.mjs'), `await import(${JSON.stringify(pathToFileURL(file).href)});\n`);
  const cmd = path.join(dir, `${path.parse(file).name}.cmd`);
  const lines = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\start.mjs" %*', '',
  ];
  writeFileSync(cmd, lines.join('\r\n'));
  return cmd;
}
