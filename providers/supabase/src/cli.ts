import { parseArgs } from 'node:util';
import { setUp } from './setup.js';

/** What sf setup --provider supabase runs: its arguments and its help. What it does is in setup.ts. */
const HELP = `sf setup --provider supabase: makes your Supabase project ready for sf

  sf setup --provider supabase  set up a project (it lists yours to choose from), or, on a machine
                              that is signed in, bring its project up to date: the database, search
                              and the Edge Functions. Safe to run again. One machine does it for all
       [--project <ref>]      the project ref or https://<ref>.supabase.co
       [--email <you>]        let this email make an account (asked for in a new project)
       [--by-hand <folder>]   write what it would set up to this folder instead, to do it by hand
                              (docs/how-it-works.md, Without an access token)

It needs a Supabase access token (https://supabase.com/dashboard/account/tokens), from
SUPABASE_ACCESS_TOKEN, the Supabase CLI's login, or asked for, and keeps it only if you say so.
It changes the project, never this machine: after it, sf login signs a machine in.
`;

try {
  const { values: v } = parseArgs({
    options: {
      project: { type: 'string' },
      email: { type: 'string' },
      'by-hand': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) process.stdout.write(HELP);
  else await setUp({ project: v.project, email: v.email, byHand: v['by-hand'] });
} catch (err) {
  process.stderr.write(`sf: ${(err as Error).message}\n`);
  process.exitCode = 1;
}
