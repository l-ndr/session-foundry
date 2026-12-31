import { local } from './local.js';

/** What sf setup --provider local runs. */
const HELP = `sf setup --provider local: your sessions on this computer as a web page, without an account

It serves the page until Ctrl-C and opens it in the browser. What it keeps stays on this computer.
PORT chooses the page's port. For an agent: sf mcp --local.
`;

const [arg] = process.argv.slice(2);
try {
  if (arg === '--help' || arg === '-h') process.stdout.write(HELP);
  else if (arg !== undefined) throw new Error(`sf setup --provider local takes nothing more (got ${arg}).`);
  else await local();
} catch (err) {
  process.stderr.write(`sf: ${(err as Error).message}\n`);
  process.exitCode = 1;
}
