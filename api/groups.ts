/**
 * Which operations a provider has to answer, and the groups it may leave out, each whole. sf reads a provider's
 * list (Discovery.operations) with these and says in words what is missing ("This provider has no teams").
 */
import type { ApiError, Operation } from './types.js';

export const API = 1;
/** The 24 operations every provider has. */
export const REQUIRED = [
  'login_start', 'login_finish', 'login_renew', 'logout', 'keyring_show', 'keyring_save',
  'machines', 'machines_save', 'machines_rm', 'beat',
  'ls', 'sessions_save', 'rm', 'restore', 'sync_prune', 'access',
  'store_write', 'store_read', 'store_search',
  'commands_send', 'commands_take', 'commands_done', 'live_send', 'replies',
] as const satisfies Operation[];

/** By the words sf uses for the group: "This provider has no …". */
export const OPTIONAL = {
  'one-time codes': ['pair_create', 'pair_claim'],
  files: ['files', 'files_put', 'files_get', 'files_rm'],
  'live updates': ['live'],
  'checks of its own': ['doctor'],
  'access for browsers, apps and tokens': ['trust', 'trust_token', 'trust_browser', 'trust_app', 'trust_rm'],
  teams: [
    'team', 'team_invite', 'team_join', 'team_put_team', 'team_put_project', 'team_put_session', 'team_put_group', 'team_put_role',
    'team_put_policy', 'team_put_machine', 'team_grant', 'team_rm_team', 'team_rm_member', 'team_rm_group', 'team_rm_role',
    'team_rm_project', 'team_rm_policy', 'team_check', 'team_log',
  ],
  skills: ['skills', 'skills_show', 'skills_save', 'skills_rm', 'skills_restore'],
  'pages for the web app': ['app_now', 'app_session', 'app_activity'],
  'tools for agents': ['mcp', 'save', 'telemetry'],
} as const satisfies Record<string, Operation[]>;

/** What a caller who is not signed in may ask. */
export const OPEN: readonly Operation[] = ['login_start', 'login_finish', 'login_renew', 'pair_claim'];

/** The status that goes with each code. busy may be 503 too. Any other answer counts as none. */
export const STATUS: Record<ApiError['code'], number> = {
  invalid: 400, signed_out: 401, denied: 403, not_found: 404, conflict: 409, too_large: 413, moved: 421, busy: 429, unsupported: 501,
};

/**
 * What an answer that is no success says, or undefined where it says nothing and counts as none. What stands in
 * front of a provider (a gateway that finds a token expired) answers in its own words, often with a `code`
 * too: then the status alone counts, and there is no message, since that one tells no person what to do.
 */
export function refusalOf(status: number, body: unknown): { code: ApiError['code']; message?: string } | undefined {
  const said = body as Partial<ApiError> | null | undefined;
  if (said?.code && Object.hasOwn(STATUS, said.code) && typeof said.message === 'string') return { code: said.code, message: said.message };
  if (status === 503) return { code: 'busy' };
  const code = (['signed_out', 'denied', 'not_found', 'conflict', 'too_large', 'busy'] as const).find((c) => STATUS[c] === status);
  return code && { code };
}

export const MAX_REQUEST = 2_000_000;
export const MAX_ANSWER = 1_000_000;
export const MAX_ROWS = 1000;
export const MAX_SESSIONS = 50;
export const MAX_SEARCH = 1000;

/** The groups a provider answers only part of, or none of: by name, whether it is none. */
export function missing(operations: readonly string[]): { group: string; none: boolean }[] {
  const has = new Set(operations);
  return Object.entries(OPTIONAL).flatMap(([group, ops]) => {
    const n = ops.filter((o) => has.has(o)).length;
    return n === ops.length ? [] : [{ group, none: n === 0 }];
  });
}
