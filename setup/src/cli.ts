#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setUp } from './setup.js';

/** sf-setup's entry: its arguments and its help. What it does is in setup.ts. */
const HELP = `sf-setup: makes your Supabase project ready for sf

  sf-setup                    set up a project (it lists yours to choose from), or, on a machine
                              that is signed in, bring its project up to date: the database, search
                              and the Edge Functions. Safe to run again. One machine does it for all
       [--project <ref>]      the project ref or https://<ref>.supabase.co
       [--email <you>]        let this email make an account (asked for in a new project)
       [--print-sql]          print the database setup instead, to run by hand
                              (docs/how-it-works.md, Without an access token)

Before changing the database, sf-setup checks the redactor built by npm run native.
If PostgreSQL reports a deadlock, sf-setup retries the schema update up to twice.
It needs a Supabase access token (https://supabase.com/dashboard/account/tokens), from
SUPABASE_ACCESS_TOKEN, the Supabase CLI's login, or asked for, and keeps it only if you say so.
It changes the project, never this machine: after it, sf login signs a machine in.
`;

try {
  const { values: v } = parseArgs({
    options: {
      project: { type: 'string' },
      email: { type: 'string' },
      'print-sql': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) process.stdout.write(HELP);
  else await setUp({ project: v.project, email: v.email, printSql: v['print-sql'] });
} catch (err) {
  process.stderr.write(`sf-setup: ${(err as Error).message}\n`);
  process.exitCode = 1;
}
