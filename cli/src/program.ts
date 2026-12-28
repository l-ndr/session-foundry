import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * How to start claude or codex, for spawn without a shell: [program, arguments].
 *
 * On Windows npm installs them as claude.cmd, a script for the Windows shell,
 * and Node starts those only through that shell, where a message with spaces
 * falls apart and one with "&" in it runs a command. What such a script starts
 * is written in it, so sf starts that itself.
 */
export function program(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (process.platform !== 'win32') return [command, args];
  const file = find(command, env);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return [file ?? command, args];
  const starts = target(readFileSync(file, 'utf8'));
  if (!starts) throw new Error(`sf can't start ${file} safely: it isn't a script npm made. Install ${path.parse(file).name} with npm install -g, or its own installer.`);
  const real = path.join(path.dirname(file), starts);
  return /\.exe$/i.test(real) ? [real, args] : [process.execPath, [real, ...args]];
}

/** What npm's (or pnpm's) .cmd starts, relative to it: "%dp0%\node_modules\...\codex.js" %* */
export function target(script: string): string | undefined {
  return /"%(?:dp0%|~dp0)\\?([^"%]+)"\s+%\*/.exec(script)?.[1].replace(/\\/g, path.sep);
}

/** Windows looks for a name on PATH with each of these endings. */
function find(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const names = path.extname(command) ? [command] : ['.exe', '.cmd', '.bat'].map((e) => command + e);
  if (/[\\/]/.test(command)) return names.find((n) => existsSync(n));
  // Spelled Path there, and a copy of process.env keeps the spelling.
  const dirs = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of dirs.split(path.delimiter).filter(Boolean)) {
    const found = names.map((n) => path.join(dir, n)).find((f) => existsSync(f));
    if (found) return found;
  }
  return undefined;
}
