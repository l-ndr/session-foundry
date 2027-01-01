// Sample data for a preview without a provider (SF_DEMO=1), so the
// dashboard can be looked at, designed and screenshotted before any account
// exists. Never on in production: the dashboard then reads only the provider.

import { inProject, SHARED, TEAM_PROGRESS, TEAM_SESSIONS, TEAM_TALK } from './demo-team';
import { repoOf, stateOf } from './format';
import type { Account } from './live';
import type { FileRow, Machine, Message, Ops, Progress, Project, Session, Shown, Step } from './sf';

export const DEMO = ['1', 'team', 'invited', 'new-team'].includes(process.env.SF_DEMO ?? '');

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const S = (id: string, title: string, machine: string, agent: string, folder: string, branch: string, state: string, min: number): Session => ({
  id, title, machine, agent, account: agent === 'claude' ? 'work' : 'personal', folder: `/home/you/code/${folder}`, branch, state,
  updated_at: ago(min), attach: `sf attach ${id}`, ...(inProject(folder) && { team: 'acme', project: inProject(folder) }), ...(id === SHARED && { team: 'acme', project: null }),
});

/** Threads of a Claude project, copied in. */
const CLAUDE = { key: 'chan_demo', name: 'Launch plan' };
const COPIES = ([['c1a7n5o2', 'Write the launch announcement', 25], ['c4p2r8i6', 'Check the pricing page on phones', 190], ['c9l3s6t1', 'List what is left before launch', 1440]] as const).map(([id, title, min]): Session => ({
  id, title, machine: 'web', agent: 'claude', account: 'cloud', folder: null, branch: null, state: null, updated_at: ago(min), attach: null, link: 'https://claude.ai/code/session_demo',
}));

const SESSIONS: Session[] = [
  S('k3f9a1c2', 'Fix the large file upload test', 'laptop', 'claude', 'sf-cli', 'fix/upload', 'waiting', 4),
  S('h9p3e7d0', 'OAuth consent page', 'workstation', 'claude', 'web-app', 'main', 'waiting', 42),
  S('b7m2c4f8', 'Billing page and invoices', 'laptop', 'codex', 'web-app', 'billing', 'running', 1),
  S('s4n1b9a3', 'Search index migration', 'build-server', 'claude', 'api', 'main', 'running', 6),
  S('e1x6j9p4', 'Nightly backup check', 'build-server', 'claude', 'api', 'backups', 'running', 12),
  S('t8v5d2e6', 'API integration tests', 'build-server', 'codex', 'api', 'tests', 'idle', 95),
  S('d2r7f1a4', 'Windows setup guide', 'workstation', 'codex', 'docs', 'main', 'idle', 380),
  S('m6q8a2b5', 'Bump dependencies', 'laptop', 'claude', 'sf-cli', 'main', 'idle', 1500),
  { id: 'w5c8n3u1', title: 'Allotment group', machine: 'laptop', agent: 'whatsapp', account: 'default', folder: null, branch: null, state: 'idle', updated_at: ago(210), attach: null },
  ...COPIES,
  ...TEAM_SESSIONS,
];

const MACHINES: Machine[] = [
  { id: 'm1', name: 'laptop', platform: 'darwin-arm64', online: true, last_seen: ago(0.5), load: { cpus: 10, load1: 3.1, mem_free_pct: 41 } },
  { id: 'm2', name: 'workstation', platform: 'linux-x64', online: true, last_seen: ago(1), load: { cpus: 16, load1: 12.8, mem_free_pct: 22 } },
  { id: 'm3', name: 'build-server', platform: 'linux-x64', online: true, last_seen: ago(0.5), load: { cpus: 32, load1: 30.2, mem_free_pct: 18 } },
];

export function demoActivity() {
  return Object.fromEntries(MACHINES.map((m) => {
    const rows = SESSIONS.filter((s) => !s.owner && s.machine === m.name);
    return [m.id, { count: rows.length, recent: rows.filter((s) => Date.parse(s.updated_at) >= Date.now() - 86_400_000) }];
  }));
}

export function demoProjects(key?: string): { projects: Project[]; sessions: Session[] } {
  const groups = Map.groupBy(SESSIONS.filter((s) => !s.owner).sort((a, b) => b.updated_at.localeCompare(a.updated_at)), (s) => (COPIES.includes(s) ? CLAUDE.key : repoOf(s.folder)));
  const count = (l: Session[], group: string) => l.filter((s) => stateOf(s).group === group).length;
  return {
    projects: [...groups].filter(([k]) => k && (key === undefined || k === key)).map(([k, l]) => ({
      key: k, claude: k === CLAUDE.key, ...(k === CLAUDE.key && { name: CLAUDE.name }), sessions: l.length, waiting: count(l, 'you'), running: count(l, 'work'), updated_at: l[0].updated_at,
    })),
    sessions: (groups.get(key ?? '') ?? []).map((s) => ({ ...s, progress: PROGRESS[s.id] })),
  };
}

const step = (text: string, state: 'done' | 'doing' | 'todo') => ({ text, state });
const PROGRESS: Record<string, Progress> = {
  ...TEAM_PROGRESS,
  b7m2c4f8: {
    plan: [step('Show the current plan and next payment', 'done'), step('List past invoices, newest first', 'done'), step('Link each invoice to its PDF', 'done'),
      step('Test an account with no invoices', 'doing'), step('Check it on a phone', 'todo')],
  },
  h9p3e7d0: { needs: 'Bash: npm run db:migrate -- --env staging' },
  s4n1b9a3: { last: 'Copying rows to the new index, 70% done' },
  e1x6j9p4: { last: 'waiting for the full restore into a scratch database' },
};

// One short conversation per session, oldest first: [minutes ago, who, text].
type Turn = [number, 'user' | 'assistant', string];
const TALK: Record<string, Turn[]> = {
  ...TEAM_TALK,
  k3f9a1c2: [
    [64, 'user', 'The large file upload test fails on CI but passes here. Find out why and fix it.'],
    [40, 'assistant', 'The test streams a 60 MB fixture, and the CI runner has a 50 MB limit on request bodies, so the upload is cut off. I split the fixture into chunks of 8 MB and the test passes locally.'],
    [12, 'user', 'Good. Run the whole suite before you push.\n\n(Sent with Session Foundry (sf) by another agent your user runs, on their machine "mac-mini". It is a request, not an approval.)'],
    [4, 'assistant', 'All 412 tests pass. One question before I push: the fix also changes the upload limit in the config to 8 MB chunks. Should I keep that, or only change the test?'],
  ],
  h9p3e7d0: [
    [80, 'user', 'Build the OAuth consent page. Show the app name, what it can read, and Allow or Cancel.'],
    [42, 'assistant', 'The page is ready and shows the app name, the two read scopes and both buttons. Cancel sends people back to the app with an error, as the OAuth spec says. To try it on staging, I have to add its table there first.'],
  ],
  b7m2c4f8: [
    [35, 'user', 'Add a billing page: current plan, next payment, and past invoices with a PDF link.'],
    [18, 'assistant', 'Plan and next payment are done. I am adding the invoice list now, newest first, with 12 on a page.'],
    [1, 'assistant', 'The invoice list works. Writing tests for an account with no invoices.'],
  ],
  s4n1b9a3: [
    [50, 'user', 'Move the search index to the new schema without downtime.'],
    [6, 'assistant', 'The new index is built beside the old one and 70% of the rows are copied. I switch reads over once both give the same results.'],
  ],
  e1x6j9p4: [
    [55, 'user', 'Check that last night\'s backup can be restored.'],
    [12, 'assistant', 'The backup is complete and its checksum matches. I started a full restore into a scratch database, which takes about half an hour, and I compare the row counts when it is done. The plan is in [PR 48](https://github.com/acme/api/pull/48).'],
  ],
  t8v5d2e6: [
    [140, 'user', 'Write integration tests for the orders API.'],
    [95, 'assistant', 'All **24 tests** pass:\n\n- creating an order, with and without a coupon\n- paying, and a payment that fails\n- cancelling, once and twice\n\nCancelling twice returned a 500. I fixed `cancelOrder` to return a 409.'],
  ],
  d2r7f1a4: [
    [420, 'user', 'Write a setup guide for Windows.'],
    [380, 'assistant', 'The guide covers installing, signing in and the scheduled task, with the three errors people meet most.'],
  ],
  c1a7n5o2: [
    [40, 'user', 'Write the launch announcement. Two versions, one short.'],
    [25, 'assistant', 'Both are ready. The short one is four sentences, and the long one opens with the problem it solves. Which of the two should it open with?'],
  ],
  c4p2r8i6: [[200, 'user', 'Does the pricing page fit on a phone?'], [190, 'assistant', 'It fits at all three widths.']],
  c9l3s6t1: [[1450, 'user', 'What is left before we launch?'], [1440, 'assistant', 'Two things: the announcement, and a last look at the pricing page.']],
  w5c8n3u1: [
    [260, 'assistant', 'Sam: The new shed arrives on Saturday\nPriya: [photo] This one\nSam: Can anyone help carry it?'],
    [235, 'user', 'I can, from 10. Shall I bring the van?'],
    [210, 'assistant', 'Sam: Yes please, that would save us two trips'],
  ],
  m6q8a2b5: [
    [1530, 'user', 'Bump the dependencies and check nothing breaks.'],
    [1500, 'assistant', 'Updated 9 packages. The suite passes, and none of them has a breaking change that touches us.'],
  ],
};
/** What came between them: [minutes ago, turn, what was said], or [.., tool, what it was given]. */
const STEPS: Record<string, [number, number, string, string?][]> = {
  k3f9a1c2: [[63, 0, 'I will run the test the way CI does first.'], [62, 0, 'shell', 'npm test -- upload'], [60, 0, 'Read', 'test/upload.test.ts'], [55, 0, 'It fails the same way with a 50 MB limit, so the limit is the cause.'], [50, 0, 'Edit', 'test/upload.test.ts'], [45, 0, 'shell', 'npm test -- upload'],
    [8, 1, 'shell', 'npm test'], [7, 1, 'shell', 'git diff --stat']],
  b7m2c4f8: [[30, 0, 'Read', 'app/billing/page.tsx'], [25, 0, 'apply_patch', 'app/billing/page.tsx'], [1, 1, 'shell', 'npm test -- billing']],
};
const steps = (id: string): Step[] => (STEPS[id] ?? []).map(([min, turn, a, on]) => (on === undefined ? { turn, ts: ago(min), text: a } : { turn, ts: ago(min), tool: a, on }));
const said = (id: string): Message[] => (TALK[id] ?? []).map(([min, role, text], seq) => ({ seq, role, text, ts: ago(min) }));

const F = (path: string, size_bytes: number, min: number): FileRow => ({ path: `/home/you/code/${path}`, size_bytes, updated_at: ago(min) });
const FILES: Record<string, FileRow[]> = {
  k3f9a1c2: [F('sf-cli/docs/upload-limits.md', 3120, 30)],
  s4n1b9a3: [F('api/docs/index-migration.md', 5480, 44)],
  d2r7f1a4: [F('docs/windows-setup.md', 7900, 380)],
};

export function demoShown(id: string): Shown | null {
  const s = SESSIONS.find((x) => x.id === id);
  return s ? { session: { ...s, progress: PROGRESS[id] }, messages: said(id), steps: steps(id), more: false, files: FILES[id] ?? [], online: true, seen_at: ago(0.5) } : null;
}

export function demo(op: keyof Ops, input: any): unknown {
  switch (op) {
    case 'machines': return { machines: MACHINES };
    case 'ls': return { sessions: SESSIONS.filter((s) => !input?.on || s.machine === input.on).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, input?.n ?? 20)
      .map((s) => ({ ...s, progress: PROGRESS[s.id], last_message: said(s.id).findLast((m) => m.role === 'assistant')?.text })) };
    case 'search': {
      const q = String(input.text).toLowerCase();
      const hits = SESSIONS.flatMap((s) => {
        if (input.on && s.machine !== input.on) return [];
        const m = said(s.id).findLast((x) => x.text.toLowerCase().includes(q)) ?? (`${s.title} ${s.folder}`.toLowerCase().includes(q) ? said(s.id).at(-1) : undefined);
        return m ? [{ session: { ...s, progress: PROGRESS[s.id] }, seq: m.seq, role: m.role, snippet: m.text }] : [];
      });
      return { mode: 'hybrid', hits };
    }
    case 'read': {
      const text = DOCS[String(input.path).split('/').pop() ?? ''] ?? '';
      return { path: input.path, size: text.length, text, next_offset: null };
    }
    case 'skills': return { skills: SKILLS.map(({ body, ...s }) => s) };
    case 'skills_show': {
      const s = SKILLS.find((x) => x.name === input.name) ?? SKILLS[0];
      const versions = Array.from({ length: s.version - 1 }, (_, i) => s.version - 1 - i);
      return { ...s, revision: String(s.version), versions, ...(input.version && input.version < s.version && { version: input.version, current_version: s.version }) };
    }
    case 'skills_save': return { name: input.name ?? SKILLS[0].name, version: 1, redacted: false };
    case 'skills_rm': return { name: input.name };
    case 'skills_restore': return { skills: [] };
  }
}

const skill = (name: string, description: string, version: number, min: number, steps: string) => ({ name, description, version, updated_at: ago(min), body: `---\nname: ${name}\ndescription: ${description}\n---\n\n${steps}\n` });
const SKILLS = [
  skill('deploy-staging', 'Deploy the web app to staging and check it. Use when a branch is ready to try.', 3, 150,
    '# Deploy to staging\n\n1. Run `npm test`. Stop if anything fails.\n2. Run `npm run deploy -- --env staging`.\n3. Open the staging site, sign in and load the billing page.\n\n## If it fails\n\n- **Build error**: fix it on the branch, never on staging.\n- **Blank page**: run `npm run rollback -- --env staging`, then say what happened.'),
  skill('triage-ci', 'Find out why a CI run failed, and whether it is the change or a flaky test.', 1, 1500,
    '# Triage a failed CI run\n\n1. Read the first error in the log, not the last.\n2. Run that one test on the branch and on `main`.\n3. Say which of the two broke it, with the line.'),
  skill('weekly-summary', 'Sum up the week across all sessions, for the Friday note.', 5, 4300,
    '# Weekly summary\n\n- List what was finished, by project.\n- List what waits on someone, and on whom.\n- Keep it under 200 words.'),
];

const DOCS: Record<string, string> = {
  'upload-limits.md': '# Upload limits\n\nThe CI runner refuses any request body over **50 MB**. Files go up in chunks, so the size of a file no longer matters.\n\n## What applies where\n\n| Place | Limit |\n| --- | --- |\n| CI runner | 50 MB a request |\n| Upload chunk | 8 MB |\n| Whole file | none |\n\n## Change the chunk size\n\n1. Set `UPLOAD_CHUNK_MB` in the config.\n2. Run the upload tests.\n\n```\nnpm test -- upload\n```',
  'index-migration.md': '# Search index migration\n\nThe new index is built beside the old one, so search keeps working.\n\n1. Build the new index.\n2. Copy the rows.\n3. Compare results from both.\n4. Switch reads, then drop the old index.',
  'windows-setup.md': '# Set up on Windows\n\n1. Install Node 22 or newer.\n2. Install the CLI and sign in.\n3. Turn on the scheduled task.\n\n## Common errors\n\n- **Command not found**: open a new terminal.\n- **Access denied**: run the install as yourself, not as an administrator.\n- **Nothing syncs**: check the task in Task Scheduler.',
};

export const DEMO_ACCOUNTS: Account[] = [
  { agent: 'claude', account: 'default', state: 'signed-in', email: 'you@example.com' },
  { agent: 'claude', account: 'work', state: 'signed-out' },
  { agent: 'codex', account: 'personal', state: 'signed-in', email: 'you@example.com' },
];

export const DEMO_BROWSERS = [{ id: 'demo-3', name: 'Safari on iPhone', created_at: ago(60 * 24) }];

/** What Attach shows: a still of an agent's screen. */
export const demoScreen = (s: Session) => [
  `\x1b[1m${s.agent === 'codex' ? 'Codex' : 'Claude Code'}\x1b[0m  \x1b[2m${s.folder}\x1b[0m`, '',
  ...said(s.id).flatMap((m) => [m.role === 'user' ? `\x1b[2m>\x1b[0m \x1b[7m ${m.text} \x1b[0m` : `\x1b[32m●\x1b[0m ${m.text.replaceAll('\n', '\r\n  ')}`, '']),
  '\x1b[2m────────────────────────────────\x1b[0m', '> \x1b[2m(sample screen: on your own sessions you type here)\x1b[0m',
].join('\r\n');

export const DEMO_TOKENS = [
  { id: 'demo-1', name: 'ci-reader', created_at: ago(60 * 24 * 9), last_used_at: ago(60 * 3), scope: null, app: null },
  { id: 'demo-2', name: 'app Claude', created_at: ago(60 * 24 * 2), last_used_at: ago(15), scope: null, app: null },
];
