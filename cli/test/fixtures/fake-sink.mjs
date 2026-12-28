#!/usr/bin/env node
// Stands in for an agent in the host unit tests: says nothing on its own and
// writes every line sf sends it to $FAKE_SINK, so a test can feed the host the
// agent's side itself and check exactly what sf answered.
import fs from 'node:fs';
import readline from 'node:readline';

readline.createInterface({ input: process.stdin }).on('line', (line) => fs.appendFileSync(process.env.FAKE_SINK, line + '\n'));
