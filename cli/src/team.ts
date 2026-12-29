/**
 * `sf team`: teams, members, groups, roles, projects, single sessions,
 * guardrails, team machines and grants.
 * This is only a front end: every change and every check is a function in the
 * database (setup/supabase/schema.sql, sf_permission_*), which decides who may do
 * what, refuses escalation and self-service, and writes the audit log. sf
 * itself checks nothing, so the API, MCP and the web app get the same answers.
 *
 * One thing is not the database's to give: that a machine takes teammates'
 * commands. The database keeps what its owner offers the team; the machine
 * agrees itself (remote/policy.ts), which takes the owner's keys. So put
 * machine and rm machine, once the database has answered, write that here
 * when the machine is this one, and else send it there as a signed command.
 */
import { readFileSync } from 'node:fs';
import { countOf, printJson, type Flags } from './cli/common.js';
import type { Connection } from './sync/connect.js';
import { SupabaseError } from './sync/supabase.js';
import { loadPolicy, savePolicy, teamConsent, teamLets } from './remote/policy.js';
import { bold, cyan, dim, green, red, table, yellow } from './render.js';
import { isCloudId, stripControl as safe } from './util.js';

type Die = (msg: string) => never;

const PUTS = ['team', 'project', 'session', 'group', 'role', 'policy', 'machine'];
const KINDS = [...PUTS, 'member'];
const USAGE =
  'usage: sf team | put <team|project|session|group|role|policy|machine> <name> | invite <email> | join <team> | rm <kind> <name> | grant|revoke <who> <role> --on <scope> [--until <time>] | check <action> <resource> | log';

/** --until: a time (2027-01-31, or with a time of day), or a length from now (90m, 12h, 7d). */
export function untilTime(s: string, now = Date.now()): string | undefined {
  const m = /^(\d+)\s*(m|h|d)$/i.exec(s.trim());
  if (m) return new Date(now + Number(m[1]) * { m: 60_000, h: 3600_000, d: 86400_000 }[m[2].toLowerCase() as 'm' | 'h' | 'd']).toISOString();
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** on or off, for --commands and --start. Left out is off: put machine says the whole offer, so nothing set earlier comes with it unseen. */
function onOff(name: string, x: unknown, die: Die): boolean {
  if (x === undefined) return false;
  if (/^(on|yes|true)$/i.test(String(x))) return true;
  if (/^(off|no|false)$/i.test(String(x))) return false;
  die(`--${name} is on or off`);
}

export async function teamCommand(rest: string[], v: Flags, conn: Connection, die: Die, confirm: (q: string) => Promise<boolean>) {
  const [sub, ...args] = rest;
  const machine = conn.cfg.machineId;

  /** One database function; its refusals and errors become sf's own message. */
  const call = async (fn: string, body: Record<string, unknown>): Promise<any> => {
    let out: any;
    try {
      out = await conn.sb.rpc(fn, body);
    } catch (err) {
      if (!(err instanceof SupabaseError)) throw err;
      die(err.message.replace(/^Supabase \w+ \S+: /, '').replace(/^sf_(not_found|invalid|denied): /, ''));
    }
    if (out?.error) die(`${out.error} sf team --team shows who may grant it.`);
    return out;
  };
  /** --team, or the one team you're in. */
  const team = async (): Promise<string> => {
    if (v.team) return String(v.team);
    const mine = (await call('sf_permission_ls', {})).teams as { team: string }[];
    if (mine.length === 1) return mine[0].team;
    die(mine.length ? `You are in ${mine.length} teams (${mine.map((t) => t.team).join(', ')}): say which with --team.` : 'You are in no team. sf team put team <name> makes one.');
  };
  const list = (s: unknown) => (s === undefined || s === '' ? [] : String(s).split(',').map((x) => x.trim()).filter(Boolean));
  const done = (x: unknown, line: string) => (v.json ? printJson(x) : process.stdout.write(line + '\n'));

  switch (sub) {
    case undefined:
      return ls(v.team ? String(v.team) : undefined);

    case 'join':
      return join(args[0] ?? (v.team ? String(v.team) : die('usage: sf team join <team>')));

    case 'invite': {
      const email = args[0] ?? '';
      if (!email.includes('@')) die('usage: sf team invite <email> [--team <team>]');
      const t = await team();
      const out = await call('sf_permission_member', { team_name: t, who: email, machine });
      return done(
        out,
        `Invited ${out.invited} to ${t} until ${String(out.until).slice(0, 10)}. They can now make an account on this Supabase project (sf login with its URL and key), ` +
          `and join with: sf team join ${t}`,
      );
    }

    case 'put':
    case 'rm': {
      const [kind, name, file] = args;
      const kinds = sub === 'put' ? PUTS : KINDS;
      if (!kinds.includes(kind) || !name) die(`usage: sf team ${sub} <${kinds.join('|')}> <name>`);
      if (sub === 'put') return put(kind, name, file);
      return remove(kind, name);
    }

    case 'grant':
    case 'revoke': {
      const [who, role] = args;
      if (!who || !role || !v.on) die(`usage: sf team ${sub} <email|group:name> <role> --on <team|project:name|group:name>`);
      const t = await team();
      const broad = sub === 'grant' && (role === 'Owner' || role === 'Admin');
      if (broad && !v.yes && !(await confirm(`${role} can do everything in ${t}${role === 'Admin' ? ' but billing' : ''}, for ${who}. Grant it?`))) die('Nothing changed (--yes grants without asking).');
      const until = v.until === undefined ? null : (untilTime(String(v.until)) ?? die('--until is a time (2027-01-31T18:00) or a length from now (90m, 12h, 7d)'));
      const out = await call('sf_permission_grant', { team_name: t, who, role_name: role, on_scope: String(v.on), machine, undo: sub === 'revoke', until });
      const ends = out.until ? `, until ${String(out.until).slice(0, 16).replace('T', ' ')} UTC` : '';
      return done(out, sub === 'grant' ? `${who} now has ${role} on ${v.on} in ${t}${ends}.` : `${who} no longer has ${role} on ${v.on} in ${t}.`);
    }

    case 'check': {
      const [action, resource] = args;
      if (!action || !resource) die('usage: sf team check [--as <email>] <action> <resource>, such as sf:ReadTranscript session/<id>');
      const res = resource.startsWith('sfn:') ? resource : `sfn:${await team()}:${await sessionId(resource)}`;
      const out = await call('sf_permission_check', { act: action.startsWith('sf:') ? action : `sf:${action}`, res, as_email: v.as ?? null });
      if (v.json) return printJson(out);
      const colour = out.decision === 'ALLOW' ? green : out.decision === 'DENY' ? red : yellow;
      process.stdout.write(`${colour(out.decision)} ${out.action} on ${out.resource}${out.sid ? dim(` (from ${out.sid})`) : ''}\n`);
      if (out.decision === 'NOT_FOUND') process.stdout.write(dim('Not found: no such resource, or nothing lets you see it.\n'));
      if (out.decision !== 'ALLOW') process.exitCode = 1;
      return;
    }

    case 'log': {
      const t = await team();
      const n = countOf(v.n, 50);
      const rows = await call('sf_permission_log', { team_name: t, n });
      if (v.json) return printJson(rows);
      if (!rows.length) return void process.stdout.write('Nothing logged yet.\n');
      process.stdout.write(
        table(
          rows.map((r: any) => [
            dim(r.at.slice(0, 16).replace('T', ' ')),
            r.decision === 'ALLOW' ? green(r.decision) : red(r.decision),
            safe(r.actor ?? ''),
            r.action,
            r.resource,
            safe(describe(r.detail)),
          ]),
        ) + '\n',
      );
      return;
    }

    default:
      die(USAGE);
  }

  /** session/<short id> as sf ls shows it, made into the full id; anything else as given. */
  async function sessionId(resource: string): Promise<string> {
    const id = /^session\/([\w.:-]+)$/.exec(resource)?.[1];
    if (!id || isCloudId(id)) return resource;
    const { inCloud, sessionById } = await import('./cli/sessions.js');
    try {
      return `session/${inCloud(conn, await sessionById(id))}`;
    } catch {
      return resource; // the database says what it is, or that there is none
    }
  }

  /** Shares one of your sessions with the team, or ends that; and what to say of it. */
  async function share(t: string, id: string, on: boolean): Promise<[unknown, string]> {
    const out = await call('sf_permission_session', { team_name: t, session: (await sessionId(`session/${id}`)).slice('session/'.length), machine, share: on });
    if (on) return [out, `${id} is shared with ${t}: whoever has a role on ${out.project ? `project ${out.project} or ` : ''}the whole team can read all of it, later messages too. sf team rm session ${id} ends that.`];
    return [out, out.team ? `${id} is no longer shared by itself, but its folder or machine is ${out.team}'s, so the team still sees it.` : `${id} is yours alone again.`];
  }

  /** Accepts an invite: only the invited person can. */
  async function join(t: string) {
    const out = await call('sf_permission_member', { team_name: t, who: 'me', machine });
    return done(out, out.already ? `You are already in ${t}.` : `Joined ${t}. Your sessions in its shared folders are now the team's. sf team --team ${t} shows those folders, which its Owners and Admins choose.`);
  }

  async function put(kind: string, name: string, file?: string) {
    if (kind === 'team') {
      const out = await call('sf_permission_team', { team_name: name, machine, base: v.base ?? null, domain: v.domain ?? null });
      return done(
        out,
        out.created
          ? `Made ${name}; you are its Owner. Next: sf team invite <email> --team ${name}, then sf team put project <name> --repo <folder pattern> --team ${name}.`
          : `Changed ${name}.`,
      );
    }
    const t = await team();
    if (kind === 'group') {
      const out = await call('sf_permission_group', { team_name: t, group_name: name, machine, parent: v.parent ?? null, add_members: list(v.member), remove_members: [] });
      return done(out, `Group ${name} in ${t}${v.parent ? `, inside ${v.parent}` : ''}${v.member ? `; added ${list(v.member).join(', ')}` : ''}.`);
    }
    if (kind === 'role' || kind === 'policy') {
      const field = kind === 'role' ? 'Role' : 'Policy';
      const example =
        kind === 'role'
          ? '{"Role": "lead", "Extends": ["Member"], "Actions": ["sf:SendMessage"], "Statement": [{"Effect": "Deny", "Action": "sf:ReadTranscript", "Condition": {"StringLike": {"sf:Repo": "secret-*"}}}]}'
          : '{"Policy": "no-secrets", "Statement": [{"Effect": "Deny", "Action": "sf:ReadTranscript", "Condition": {"StringLike": {"sf:Repo": "secret-*"}}}]}';
      if (!file) die(`usage: sf team put ${kind} <name> <file.json, or - for stdin>`);
      let doc: any;
      try {
        doc = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
      } catch (err) {
        die(`Could not read the ${kind} from ${file}: ${(err as Error).message}. A ${kind} is JSON: ${example}`);
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) die(`A ${kind} is a JSON object, such as ${example}`);
      doc[field] ??= name;
      if (doc[field] !== name) die(`The file names the ${kind} ${doc[field]}, not ${name}.`);
      if (kind === 'policy') {
        const out = await call('sf_permission_policy', { team_name: t, doc, machine });
        return done(out, `Guardrail ${out.policy} in ${t} denies, for everyone in it: ${out.denies.join(', ')} (where its conditions hold).`);
      }
      const out = await call('sf_permission_role', { team_name: t, doc, machine });
      const does = [out.actions.length && `allows ${out.actions.length} ${out.actions.length === 1 ? 'action' : 'actions'}: ${out.actions.join(', ')}`, out.denies.length && `denies ${out.denies.join(', ')}`];
      return done(out, `Role ${out.role} in ${t} ${does.filter(Boolean).join('; and ')}.`);
    }
    if (kind === 'machine') {
      const out = await call('sf_permission_machine', { team_name: t, machine_name: name, machine, join_team: true, commands: onOff('commands', v.commands, die), start: onOff('start', v.start, die) });
      const lets = teamLets(out);
      const told = await agree(out);
      const head = `${out.machine} is ${t}'s now: its sessions (${out.sessions}) are the team's.`;
      if (!lets) return done({ ...out, ...told }, `${head} Teammates can't send to it (--commands on, --start on allow it).`);
      if (told.state === 'done') {
        // What this machine takes from anyone is its own switch's to say (sf remote on).
        const here = loadPolicy();
        const none = out.start && !here.start ? ' Other machines cannot start sessions here (sf remote on allows it).' : '';
        return done({ ...out, ...told }, `${head} Teammates with the grant may ${lets}${here.enabled ? `, while sf remote on stays on here.${none}` : ' once remote control is on here: sf remote on'}`);
      }
      if (told.state === 'sent') return done({ ...out, ...told }, `${head} Teammates with the grant may ${lets} once ${out.machine} has agreed, and while sf remote on stays on there. ${told.expect.text} Its answer: sf replies`);
      return done({ ...out, ...told }, `${head} Teammates can't ${lets} yet: ${told.next}`);
    }
    if (kind === 'session') return done(...(await share(t, name, true)));
    // project
    const repos = list(v.repo);
    const machines = list(v.machine);
    if (!repos.length && !machines.length) die('usage: sf team put project <name> --repo <folder pattern,...> [--machine <machine pattern,...>]');
    const out = await call('sf_permission_project', { team_name: t, project_name: name, machine, repos, machines });
    return done(out, `Project ${name} in ${t}: ${out.sessions} ${out.sessions === 1 ? 'session' : 'sessions'} of its members are in it now.`);
  }

  async function remove(kind: string, name: string) {
    if (kind === 'team') {
      if (!v.yes && !(await confirm(`Remove team ${name}? Its grants, groups, roles, projects and audit log go; its sessions become personal again.`))) die('Nothing changed (--yes removes without asking).');
      return done(await call('sf_permission_team_rm', { team_name: name, machine }), `Removed ${name}.`);
    }
    const t = await team();
    if (kind === 'member') {
      const out = await call('sf_permission_member_rm', { team_name: t, who: name, machine });
      return done(out, `${out.removed} is out of ${t}: their grants and groups are gone, and their sessions are personal again.`);
    }
    if (kind === 'group') {
      if (v.member) {
        const out = await call('sf_permission_group', { team_name: t, group_name: name, machine, parent: null, add_members: [], remove_members: list(v.member) });
        return done(out, `Took ${list(v.member).join(', ')} out of ${name}.`);
      }
      return done(await call('sf_permission_group_rm', { team_name: t, group_name: name, machine }), `Removed group ${name} and its grants.`);
    }
    if (kind === 'session') return done(...(await share(t, name, false)));
    if (kind === 'role') return done(await call('sf_permission_role_rm', { team_name: t, role_name: name, machine }), `Removed role ${name}.`);
    if (kind === 'policy') return done(await call('sf_permission_policy_rm', { team_name: t, policy_name: name, machine }), `Removed guardrail ${name}.`);
    if (kind === 'machine') {
      const out = await call('sf_permission_machine', { team_name: t, machine_name: name, machine, join_team: false });
      return done({ ...out, ...(await agree(out)) }, `${out.machine} is yours alone again; teammates can't send to it.`);
    }
    return done(await call('sf_permission_project_rm', { team_name: t, project_name: name, machine }), `Removed project ${name}; its sessions are personal again.`);
  }

  /**
   * Carries what the database now offers to the machine itself, which takes a
   * teammate's command only for an offer it agreed to. This machine writes it
   * down; another of this person's machines gets it as a command signed here,
   * and like every command to another machine this returns once it is queued.
   * Nothing to agree to (no commands, no new sessions, or out of the team) ends
   * an earlier yes the same two ways.
   */
  async function agree(out: any): Promise<{ state: 'done' } | { state: 'sent'; message: string; expect: { pickupSeconds: number | null; text: string } } | { state: 'not sent'; next: string }> {
    if (!out.machine_id) die('Your Supabase project is older than this sf: run sf-setup in a terminal, on one machine, then this command again.');
    const wanted = Boolean(out.commands || out.start);
    const team = wanted ? teamConsent({ id: out.team_id, name: out.team, offer: out.offer, commands: out.commands, start: out.start }) : undefined;
    if (wanted && !team) die('Your Supabase project is older than this sf: run sf-setup in a terminal, on one machine, then this command again.');
    if (out.machine_id === machine) {
      savePolicy({ team });
      return { state: 'done' };
    }
    const { pickup, remoteFor } = await import('./cli/remote.js');
    const { record, remember } = await import('./remote/replies.js');
    const client = await remoteFor(conn);
    const m = client.trusted.get(out.machine_id);
    // A machine that takes no commands holds no yes worth ending, and the database lets nobody through now.
    if (!m) return wanted ? { state: 'not sent', next: `${out.machine} takes no commands from your machines, so it could not be asked. Run sf remote on there, then this command again; or run this command there.` } : { state: 'done' };
    const sent = await client.toMachine(m, { kind: 'team', team });
    remember(record(sent, 'team', {}));
    return { state: 'sent', message: sent.row.id, expect: pickup(client, m, 'a day') };
  }

  async function ls(name?: string) {
    if (v.unused !== undefined) {
      const days = Number(v.unused);
      if (!Number.isInteger(days) || days < 1) die('--unused takes a number of days, such as 90');
      const t = name ?? (await team());
      const answer = await call('sf_permission_unused', { team_name: t, days });
      if (v.json) return printJson(answer);
      const rows = shown(answer);
      if (!rows.length) return void process.stdout.write(`Everyone with a grant in ${t} used sf in the last ${days} days.\n`);
      process.stdout.write(`Not used for ${days} days or more; take back what they don't need with sf team revoke:\n`);
      process.stdout.write(
        table(rows.map((r: any) => [r.email, dim(r.last_active ? `last ${String(r.last_active).slice(0, 10)}` : 'never'), (r.grants ?? []).map((g: any) => `${g.role} on ${g.on}`).join(', ')])) + '\n',
      );
      return;
    }
    if (!name) {
      const out = await call('sf_permission_ls', {});
      if (out.teams.length === 1 && !out.invites.length && !v.json) return ls(out.teams[0].team);
      if (v.json) return printJson(out);
      if (!out.teams.length && !out.invites.length) return void process.stdout.write('You are in no team; your sessions are yours alone. sf team put team <name> makes one.\n');
      for (const t of shown(out.teams)) process.stdout.write(`${bold(t.team)}  ${dim('you: ' + (t.roles ?? []).join(', '))}\n`);
      for (const i of shown(out.invites)) process.stdout.write(`${yellow('invited')} to ${bold(i.team)} until ${String(i.until).slice(0, 10)}: sf team join ${i.team}\n`);
      return;
    }
    const answer = await call('sf_permission_ls', { team_name: name });
    const kept = (answer.grants as any[]).filter((g) => (!v.who || g.who === who(v.who)) && (!v.on || g.on === v.on));
    if (v.json) return printJson({ ...answer, grants: kept });
    const { grants, ...t } = shown({ ...answer, grants: kept });
    const w = (s: string) => process.stdout.write(s + '\n');
    w(`${bold(t.team)}  ${dim(`base role ${t.base_role}${t.require_mfa ? '; managing it needs a second factor' : ''}; invites ${t.invite_domain ? '@' + t.invite_domain + ' only' : 'any address'}`)}`);
    if (t.members) {
      w(`\nMembers (${t.members.length})`);
      w(table(t.members.map((m: any) => [m.email, m.joined ? '' : yellow('invited'), dim((m.groups ?? []).join(', '))])));
    }
    if (t.groups?.length) w(`\nGroups\n${table(t.groups.map((g: any) => [g.name, dim(g.parent ? `in ${g.parent}` : '')]))}`);
    w(`\nRoles`);
    const statements = (st: any[] = []) => st.map((x) => `${x.Effect === 'Deny' ? 'deny' : 'allow'} ${[x.Action].flat().join(' ')}${x.Resource ? ` on ${[x.Resource].flat().join(' ')}` : ''}${x.Condition ? ' if ' + JSON.stringify(x.Condition) : ''}`);
    w(table(t.roles.map((r: any) => [r.builtin ? r.name : cyan(r.name), dim(r.description || ''), dim([...(r.extends ?? []).map((e: string) => `extends ${e}`), ...(r.actions ?? []), ...statements(r.statement)].join(', '))])));
    if (t.policies?.length) w(`\nGuardrails (deny for everyone)\n${table(t.policies.map((p: any) => [cyan(p.name), dim(p.description || ''), dim(statements(p.statement).join('; '))]))}`);
    if (t.machines?.length)
      w(`\nTeam machines\n${table(t.machines.map((m: any) => [m.name, dim(m.owner), [m.commands && 'offers commands', m.start && 'offers new sessions'].filter(Boolean).join(', ') || dim('sessions only')]))}`);
    if (t.projects.length)
      w(`\nProjects\n${table(t.projects.map((p: any) => [p.name, [...p.repos.map((r: string) => `folder ${r}`), ...p.machines.map((m: string) => `machine ${m}`)].join(', '), dim(`${p.sessions} sessions`)]))}`);
    else w(`\nNo projects yet, so no folder is the team's: sf team put project <name> --repo <folder pattern> --team ${t.team}`);
    if (t.shared?.length) w(`\nSessions you shared one by one\n${table(t.shared.map((s: any) => [s.session, s.title ?? '']))}`);
    w(`\nGrants${t.full ? '' : ' (yours)'}`);
    w(grants.length ? table(grants.map((g: any) => [g.who.replace(/^user:/, ''), g.role, dim(`on ${g.on}${g.until ? `, until ${String(g.until).slice(0, 16).replace('T', ' ')}` : ''}`)])) : dim('  none'));
  }
}

const who = (x: string) => (x.startsWith('group:') || x.startsWith('user:') ? x : `user:${x.toLowerCase()}`);

/**
 * An answer as a terminal may show it. Teammates wrote the descriptions, the
 * machine names and the folder patterns in it, so no text of it keeps a
 * control sequence. --json prints the answer as it is.
 */
export function shown<T>(x: T): T {
  if (typeof x === 'string') return safe(x) as T;
  if (Array.isArray(x)) return x.map(shown) as T;
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, shown(val)])) as T;
  return x;
}

/** An audit row's change in a few words. */
function describe(d: any): string {
  if (!d || typeof d !== 'object') return '';
  const parts = [d.change, d.member, d.who?.replace(/^user:/, ''), d.role && typeof d.role === 'string' ? d.role : d.role?.Role, d.why, d.sid].filter(Boolean);
  return parts.join(' ');
}
