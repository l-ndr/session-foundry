// The team half of the sample data: SF_DEMO=team is someone in a team,
// SF_DEMO=invited someone with an invite and no team yet, SF_DEMO=new-team
// someone testing Team who hasn't made one.

import type { Progress, Session } from './sf';

const MODE = process.env.SF_DEMO;
export const DEMO_TEAM = MODE === 'team';

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const later = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();
const T = (id: string, title: string, owner: string, machine: string, agent: string, folder: string, branch: string, state: string, min: number): Session => ({
  id, title, machine, agent, account: 'work', folder: `/home/${owner}/code/${folder}`, branch, state, updated_at: ago(min), attach: null,
  owner: `${owner}@example.com`, team: 'acme', project: folder === 'api' ? 'api' : 'web',
});

export const TEAM_SESSIONS: Session[] = !DEMO_TEAM ? [] : [
  T('a4e1c7b2', 'Checkout redesign', 'alice', 'alice-mac', 'claude', 'web-app', 'checkout', 'running', 2),
  T('c6r2p9k1', 'Refund emails', 'ben', 'ben-desk', 'codex', 'web-app', 'billing', 'running', 3),
  T('f1x8n5d3', 'Rate limits for the public API', 'ben', 'ben-desk', 'claude', 'api', 'rate-limits', 'waiting', 14),
  T('g7w3y6q4', 'Faster product search', 'carol', 'carol-mac', 'claude', 'api', 'search-speed', 'idle', 130),
  T('j2z5v8h6', 'Fix the cart badge count', 'alice', 'alice-mac', 'codex', 'web-app', 'main', 'idle', 210),
];
/** Which of the person's own sample sessions the team's projects take in. */
export const inProject = (folder: string | null) => (DEMO_TEAM ? ({ 'web-app': 'web', api: 'api' } as Record<string, string>)[folder?.split('/').pop() ?? ''] : undefined);

/** A session of your own that you shared one by one. */
export const SHARED = DEMO_TEAM ? 'd2r7f1a4' : undefined;

const step = (text: string, state: 'done' | 'doing' | 'todo') => ({ text, state });
export const TEAM_PROGRESS: Record<string, Progress> = {
  a4e1c7b2: { plan: [step('One page instead of three', 'done'), step('Address and card forms', 'done'), step('Show delivery cost as you type', 'doing'), step('Test on a phone', 'todo')] },
  c6r2p9k1: { plan: [step('Write the email', 'done'), step('Send it when an invoice is refunded', 'doing'), step('Test with a partial refund', 'todo')] },
};
export const TEAM_TALK: Record<string, [number, 'user' | 'assistant', string][]> = {
  a4e1c7b2: [[70, 'user', 'Turn checkout into one page.'], [2, 'assistant', 'Address and card are on one page now. I am adding the delivery cost, updated as you type.']],
  c6r2p9k1: [[30, 'user', 'Email people when their invoice is refunded.'], [3, 'assistant', 'The email is written. I am hooking it to the refund step in the billing code.']],
  f1x8n5d3: [[60, 'user', 'Add rate limits to the public API.'], [14, 'assistant', 'Limits work per key. Should a blocked call wait and retry, or fail at once with a 429?']],
  g7w3y6q4: [[300, 'user', 'Product search takes two seconds. Make it fast.'], [130, 'assistant', 'Search now takes 90 ms. The slow part was a missing index on the product name.']],
  j2z5v8h6: [[240, 'user', 'The cart badge shows the wrong number after removing an item.'], [210, 'assistant', 'Fixed. The badge now counts items after each change, not only when one is added.']],
};

const ROLES = [
  ['Owner', 'Everything, including billing and the team itself'], ['Admin', 'Everything but billing'], ['GroupAdmin', ''], ['Billing', 'Billing only'],
  ['Member', 'Viewer, plus transcripts and files'], ['Viewer', 'Sees sessions, their messages and machines, and searches them'],
].map(([name, description]) => ({ name, description, builtin: true }));

const ACME = {
  team: 'acme', base_role: 'Viewer', invite_domain: null, full: true, roles: ROLES,
  members: [
    { email: 'alice@example.com', joined: ago(9000), groups: null }, { email: 'ben@example.com', joined: ago(8000), groups: ['backend'] },
    { email: 'carol@example.com', joined: ago(7000), groups: ['backend'] }, { email: 'dan@example.com', joined: null, groups: null },
    { email: 'erin@example.com', joined: ago(6000), groups: ['payments'] }, { email: 'finn@example.com', joined: ago(5000), groups: null },
    { email: 'you@example.com', joined: ago(9900), groups: null },
  ],
  groups: [{ name: 'backend', parent: null }, { name: 'payments', parent: 'backend' }],
  machines: [
    { name: 'build-server', owner: 'you@example.com', commands: true, start: false }, { name: 'ben-desk', owner: 'ben@example.com', commands: true, start: true },
  ],
  projects: [{ name: 'api', repos: ['api'], machines: [], sessions: 14 }, { name: 'web', repos: ['web-*'], machines: [], sessions: 31 }],
  shared: [{ session: 'd2r7f1a4', title: 'Windows setup guide' }],
  grants: [
    { who: 'user:you@example.com', role: 'Owner', on: 'team' }, { who: 'user:alice@example.com', role: 'Admin', on: 'team' }, { who: 'user:ben@example.com', role: 'Member', on: 'team' },
    { who: 'user:carol@example.com', role: 'Member', on: 'project:api', until: later(7) }, { who: 'user:carol@example.com', role: 'GroupAdmin', on: 'group:backend' }, { who: 'group:payments', role: 'Member', on: 'project:api' },
  ],
};

// Who may do what, as app_team_access answers it for the team above.
const FOLDERS = { api: 'api', 'web-app': 'web', 'web-docs': 'web', infra: null } as const;
type F = keyof typeof FOLDERS;
const may = (who: string, as: string, can: string[], on: F[]) => on.map((folder) => ({ who: `${who}@example.com`, project: FOLDERS[folder], folder, can, as }));
const has = (folder: F, owners: [string, number][]) => ({ project: FOLDERS[folder], folder, owners: owners.map(([who, sessions]) => ({ owner: `${who}@example.com`, sessions })) });
const ALL: F[] = ['api', 'web-app', 'web-docs', 'infra'];
const ACCESS = {
  depends: false, more: 0,
  folders: [has('api', [['carol', 6], ['ben', 5], ['you', 3]]), has('web-app', [['alice', 11], ['ben', 8], ['you', 4]]), has('web-docs', [['you', 5], ['alice', 3]]), has('infra', [['you', 7]])],
  access: [
    ...may('you', 'Owner', ['see', 'read', 'steer'], ['api', 'web-app']), ...may('you', 'Owner', ['see', 'read'], ['web-docs', 'infra']),
    ...may('alice', 'Admin', ['see', 'read', 'steer'], ALL), ...may('ben', 'Member', ['see', 'read'], ALL),
    ...may('carol', 'Member', ['see', 'read'], ['api']), ...may('carol', 'base', ['see'], ['web-app', 'web-docs', 'infra']),
    ...may('erin', 'Member', ['see', 'read'], ['api']), ...may('erin', 'base', ['see'], ['web-app', 'web-docs', 'infra']), ...may('finn', 'base', ['see'], ALL),
  ],
};

export function demoTeam(fn: string, args: Record<string, unknown>): unknown {
  switch (fn) {
    case 'sf_permission_ls':
      if (args.team_name) return ACME;
      return { teams: DEMO_TEAM ? [{ team: 'acme', roles: ['Owner'] }] : [], invites: MODE === 'invited' ? [{ team: 'acme', until: later(6) }] : [] };
    case 'app_team_access': return ACCESS;
    case 'sf_permission_check': return { decision: 'ALLOW' };
    case 'machines': return ['laptop', 'workstation', 'build-server'].map((name) => ({ id: name, name, team_id: DEMO_TEAM && name === 'build-server' ? 'acme' : null, team_commands: name === 'build-server', team_start: false }));
    default: return {};
  }
}
