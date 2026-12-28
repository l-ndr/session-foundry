#!/usr/bin/env node
// Prints what `claude auth login|status` and `codex login [--device-auth|status]`
// print, closely enough for the sign-in tests, and keeps "signed in" as a file
// in the account's folder. Claude accepts the code "good-code".
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const claude = args[0] === 'auth';
const home = process.env.SF_HOME_OVERRIDE ?? process.env.HOME;
const dir = (claude ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME) ?? path.join(home, claude ? '.claude' : '.codex');
const flag = path.join(dir, 'fake-signed-in');
const signedIn = () => fs.existsSync(flag);
const signIn = () => fs.writeFileSync(flag, 'user@example.test');

if (claude && args[1] === 'status') {
  process.stdout.write(JSON.stringify(signedIn() ? { loggedIn: true, authMethod: 'claude.ai', email: fs.readFileSync(flag, 'utf8') } : { loggedIn: false, authMethod: 'none' }, null, 2) + '\n');
  process.exit(signedIn() ? 0 : 1);
}
if (claude && args[1] === 'login') {
  if (process.env.BROWSER !== 'true') process.stdout.write('BROWSER was not turned off\n');
  process.stdout.write("Opening browser to sign in…\nIf the browser didn't open, visit:\n");
  // The link arrives in two pieces, as it can through a pipe.
  process.stdout.write('https://claude.ai/oauth/authorize?code=true&sta');
  setTimeout(() => process.stdout.write('te=abc123\nPaste code here if prompted > '), 50);
  readline.createInterface({ input: process.stdin }).once('line', (code) => {
    if (code.trim() === 'good-code') {
      signIn();
      process.stdout.write('Login successful.\n');
      process.exit(0);
    }
    process.stdout.write(`Couldn't log in: That code wasn't accepted. Input was ${code}\n`);
    process.exit(1);
  });
} else if (!claude && args[0] === 'login' && args[1] === 'status') {
  process.stderr.write(signedIn() ? 'Logged in using ChatGPT\n' : 'Not logged in\n');
  process.exit(signedIn() ? 0 : 1);
} else if (!claude && args[0] === 'login' && args[1] === '--device-auth') {
  const B = '\x1b[94m', G = '\x1b[90m', R = '\x1b[0m';
  process.stdout.write(`\nWelcome to Codex [v${G}0.178.0${R}]\n${G}OpenAI's command-line coding agent${R}\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   ${B}https://auth.openai.com/codex/device${R}\n\n2. Enter this one-time code ${G}(expires in 15 minutes)${R}\n   ${B}ABCD-1234${R}\n\n${G}Continue only if you started this login in Codex.${R}\n\n`);
  setTimeout(() => {
    signIn();
    process.stderr.write('Successfully logged in\n');
    process.exit(0);
  }, Number(process.env.FAKE_LOGIN_MS ?? 300));
} else {
  process.stderr.write(`fake-login: unexpected ${args.join(' ')}\n`);
  process.exit(2);
}
