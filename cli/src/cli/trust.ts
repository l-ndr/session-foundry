/**
 * sf trust: everything that has access to the person's sessions, how each one gets in, and how
 * it goes. Looking is for anyone, an agent too. Letting something in and removing it is for a
 * person at a terminal (byPerson): a code or a token printed in an agent's chat is saved and
 * uploaded with it. An agent gets the line to pass on, and nothing changes.
 */
import { bold, dim, table, yellow } from '../render.js';
import { relativeTime, shellQuote, stripControl as safe } from '../util.js';
import type { Connection } from '../sync/connect.js';
import { machineNames, trustedMachines } from '../remote/device.js';
import { vouchedFor } from '../remote/browser.js';
import { byPerson, confirm, die, printJson, requireConnection, type Flags } from './common.js';

/** One way in. `access` is what it may do: everything, act on sessions, or read them. */
export interface Access {
  id: string;
  name: string;
  kind: 'machine' | 'browser' | 'app' | 'token' | 'recovery';
  access: 'full' | 'control' | 'read' | 'none';
  /** What narrows it, or why it has none, in words. */
  note?: string;
  /** The machine that let it in, where one did. */
  letInBy: string | null;
  since: string | null;
  lastUsed: string | null;
  thisMachine?: true;
}

interface Scope {
  projects?: string[];
  actions?: string[];
}

const narrowed = (s: Scope | null) => (s ? `only ${[s.projects && `projects ${s.projects.join(', ')}`, s.actions?.join(', ')].filter(Boolean).join('; ')}` : undefined);

type Machine = { id: string; platform: string; last_seen: string; revoked_at: string | null };

/** Everything that has access. The machines cut off before are apart: they have none, but their name still finds them (remove). */
export async function access(conn: Connection): Promise<{ list: Access[]; revoked: { id: string; name: string }[] }> {
  const mine = `owner_id=eq.${await conn.sb.userId()}`;
  const [names, trusted, machines, browsers, tokens, [ring]] = await Promise.all([
    machineNames(conn.api, conn.keys),
    trustedMachines(conn.api, conn.keys),
    conn.sb.selectAll<Machine>('sf_machines', `select=id,platform,last_seen,revoked_at&${mine}&order=last_seen.desc,id.asc`),
    conn.sb.selectAll<{ id: string; name: string; machine_id: string; sig: string; created_at: string }>('sf_browsers', `select=id,name,machine_id,sig,created_at&${mine}&removed_at=is.null&order=created_at.desc,id.asc`),
    // The database shows a person their own tokens alone.
    conn.sb.selectAll<{ id: string; name: string; created_at: string; last_used_at: string | null; scope: Scope | null; app: string | null }>('sf_tokens', 'select=id,name,created_at,last_used_at,scope,app&order=created_at.desc,id.asc'),
    conn.sb.select<{ created_at: string; rotated_at: string | null }>('sf_keyring', `select=created_at,rotated_at&${mine}`),
  ]);
  const nameOf = (id: string) => names.get(id) ?? id.slice(0, 8);
  const list: Access[] = [];
  for (const m of machines.filter((m) => !m.revoked_at)) {
    // Where the database keeps the chats saved from apps: it signs in nowhere, and removing it ends the saving.
    if (m.platform === 'web') list.push({ id: m.id, name: 'web', kind: 'machine', access: 'none', note: 'keeps the chats you save from apps', letInBy: null, since: null, lastUsed: m.last_seen });
    else list.push({ id: m.id, name: nameOf(m.id), kind: 'machine', access: 'full', letInBy: null, since: null, lastUsed: m.last_seen, ...(m.id === conn.cfg.machineId && { thisMachine: true as const }) });
  }
  const apps = new Map(tokens.flatMap((t) => (t.app ? [[t.app, t] as const] : [])));
  for (const b of browsers) {
    const token = apps.get(b.id);
    const kind = vouchedFor(trusted, b.id, b.machine_id, b.sig) ?? 'nobody';
    const base = { id: b.id, name: safe(token?.name ?? b.name), kind: token || kind === 'app' ? ('app' as const) : ('browser' as const), since: b.created_at, lastUsed: token?.last_used_at ?? null };
    if (kind === 'nobody') list.push({ ...base, access: token ? 'read' : 'none', note: 'no machine of yours vouches for it now, so none takes its commands', letInBy: null });
    else list.push({ ...base, access: 'control', letInBy: nameOf(b.machine_id) });
  }
  for (const t of tokens.filter((t) => !t.app || !browsers.some((b) => b.id === t.app))) {
    list.push({ id: t.id, name: safe(t.name), kind: 'token', access: 'read', ...(t.scope && { note: narrowed(t.scope) }), letInBy: null, since: t.created_at, lastUsed: t.last_used_at });
  }
  // It opens the key your machines share, for whoever is signed in as you.
  if (ring) list.push({ id: 'recovery', name: 'recovery code', kind: 'recovery', access: 'full', note: 'with a sign-in of yours', letInBy: null, since: ring.rotated_at ?? ring.created_at, lastUsed: null });
  return { list, revoked: machines.filter((m) => m.revoked_at).map((m) => ({ id: m.id, name: m.platform === 'web' ? 'web' : nameOf(m.id) })) };
}

const MAY = { full: 'everything', control: 'act on your sessions', read: 'read your sessions', none: 'nothing' };

async function show(conn: Connection, json?: boolean) {
  const { list } = await access(conn);
  if (json) return printJson(list);
  const rows = list.map((a) => [
    a.name + (a.thisMachine ? ' (this one)' : ''),
    a.kind,
    a.access === 'none' && a.note ? a.note : MAY[a.access] + (a.note ? `, ${a.note}` : ''),
    a.letInBy ? `let in by ${a.letInBy}` : '',
    a.lastUsed ? `last used ${relativeTime(a.lastUsed)}` : a.since ? `since ${a.since.slice(0, 10)}` : '',
    dim(a.id.slice(0, 8)),
  ]);
  process.stdout.write(`${table(rows)}\n${dim('To let something in: sf trust machine|browser|app|token. To remove one: sf trust rm <name>')}\n`);
}

/** A code, how to use it, and what it lets in. */
function code(what: string, p: { code: string; expiresAt: string }, how: string, then = '') {
  const until = new Date(p.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  process.stdout.write(`${what}: ${bold(p.code)}\n${dim(`${how} It works once, until ${until}. Keep it out of chats.${then && ` ${then}`}`)}\n`);
}

export async function trustCommand(rest: string[], v: Flags) {
  const [sub, ...args] = rest;
  const name = args.join(' ').trim();
  if (sub === undefined) return show(requireConnection(), v.json);
  const usage = { machine: '', browser: '', app: '', recovery: '', token: ' <name> [--project <project,...>] [--action <sf:Action,...>]', rm: ' <name>' }[sub];
  if (usage === undefined) die('usage: sf trust [machine | browser | app | token <name> | recovery | rm <name>]');
  if (Boolean(usage) !== Boolean(name)) die(`usage: sf trust ${sub}${usage}`);
  if (!byPerson()) {
    const flags = [v.project && ` --project ${shellQuote(v.project)}`, v.action && ` --action ${shellQuote(v.action)}`].filter(Boolean).join('');
    die(`Only the user lets something in or removes it. For them to run in their own terminal: sf trust ${sub}${name && ` ${shellQuote(name)}`}${flags}`);
  }
  const conn = requireConnection();
  switch (sub) {
    case 'machine': {
      process.stdout.write(`${(await import('../invite.js')).inviteText(conn.cfg)}\n`);
      return code('The code', await (await import('../sync/signin.js')).createPairing(conn), 'Type it yourself when sf login asks.', 'The new machine then has full access, as this one has.');
    }
    case 'browser':
      return code('Code for the browser', await (await import('../remote/browser.js')).createBrowserPairing(conn), "Type it yourself on the web app's page that asks for it.",
        'That browser can then open your sessions and type in them, on every machine with sf remote on: let in only one you would trust with the machine.');
    case 'app': {
      if (!(await import('../remote/policy.js')).loadPolicy().enabled) die('This machine would act for the app, so it has to take remote commands first. Run sf remote on.');
      return code('Code for the app', await (await import('../remote/browser.js')).createBrowserPairing(conn, true), 'Type it yourself on the page that connects the app.',
        'The app can then start, message, approve, stop and trash your sessions on every machine with sf remote on. This machine acts for it, so keep it on.');
    }
    case 'recovery':
      return (await import('../sync/signin.js')).newRecovery(conn);
    case 'token':
      return token(conn, name, v);
    default:
      return remove(conn, name);
  }
}

async function token(conn: Connection, name: string, v: Pick<Flags, 'project' | 'action'>) {
  const listed = (x: string) => x.split(',').map((y) => y.trim()).filter(Boolean);
  const actions = v.action === undefined ? undefined : listed(v.action).map((a) => (a.startsWith('sf:') ? a : `sf:${a}`));
  const scope: Scope | undefined = v.project || actions ? { ...(v.project && { projects: listed(v.project) }), ...(actions && { actions }) } : undefined;
  const made = await conn.sb.invoke<{ name: string; token: string }>('sf-api/tokens', { name, ...(scope && { scope }) });
  const api = `${conn.cfg.url.replace(/\/$/, '')}/functions/v1/sf-api`;
  // One that may only save is for cloud sessions, which send their telemetry; it could read nothing for an agent.
  const use =
    actions?.join() === 'sf:SaveSession'
      ? `To have Claude Code's cloud sessions saved, add to the cloud environment's variables:\n${cloudVariables(api)}and to its allowed domains: ${new URL(api).host}\n`
      : `To add it to an agent:\n  claude mcp add --transport http sf ${api}/mcp --header "Authorization: Bearer <token>"\n`;
  process.stdout.write(`${made.token}\n\nShown once; keep it like a password. ${use}To remove it: sf trust rm ${shellQuote(made.name)}\n`);
}

/** What makes Claude Code send a cloud session's conversation to sf-api (docs/agents.md). */
const cloudVariables = (api: string) =>
  [
    'CLAUDE_CODE_ENABLE_TELEMETRY=1',
    'OTEL_LOGS_EXPORTER=otlp',
    'OTEL_EXPORTER_OTLP_PROTOCOL=http/json',
    `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=${api}/telemetry`,
    'OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Bearer <token>',
    'OTEL_LOG_USER_PROMPTS=1',
    'OTEL_LOG_ASSISTANT_RESPONSES=1',
    'OTEL_LOG_TOOL_DETAILS=1',
  ].map((l) => `  ${l}\n`).join('');

/** What removing a machine ends besides it, since Supabase can't end one sign-in alone. */
const EVERY_OTHER = 'every other sign-in of yours: your other machines, every API token, the apps you connected and the web app';

/**
 * sf trust rm: by the name sf trust shows, or the start of an id. A guess could remove the wrong
 * one, so two of one name are told apart by their ids.
 */
export async function remove(conn: Connection, name: string, ask = confirm) {
  const { list, revoked } = await access(conn);
  const is = (a: { id: string; name: string }) => a.name === name || (/^[0-9a-f-]{8,}$/.test(name) && a.id.startsWith(name));
  const found = list.filter(is);
  if (found.length > 1) die(`${found.length} have the name "${name}". Say which by its id: ${found.map((a) => `${a.id.slice(0, 8)} (${a.kind})`).join(', ')}`);
  const one = found[0];
  // A machine cut off before, whose sign-ins could not be ended then: the same command does the rest.
  const again = one ? undefined : revoked.find(is);
  if (!one && !again) die(`Nothing named "${name}" has access. sf trust lists what has.`);
  if (one?.kind === 'recovery') die('There is always one recovery code. sf trust recovery makes a new one, and the old one stops working.');
  if (one?.kind === 'token') await conn.sb.remove('sf_tokens', `id=eq.${one.id}`);
  else if (one && one.kind !== 'machine') {
    // An app's token goes with it: without it, the app can't even read.
    if (one.kind === 'app') await conn.sb.remove('sf_tokens', `app=eq.${one.id}`);
    await conn.sb.rpc('app_browser_remove', { p_id: one.id });
  } else return revokeMachine(conn, one ?? again!, Boolean(again), ask);
  process.stdout.write(`Removed ${one.name}. It has no access any more.\n`);
}

/**
 * The machine is cut off for good, and every other sign-in ends, at once
 * (the database asks whether a sign-in is still there, sf_session_live).
 */
async function revokeMachine(conn: Connection, m: { id: string; name: string }, again: boolean, ask: typeof confirm) {
  if (m.id === conn.cfg.machineId) die('That is this machine; use sf logout here instead.');
  if (!(await ask(`Remove "${m.name}"? It is cut off for good, and this ends ${EVERY_OTHER}. Afterwards, run sf login on the machines you keep and make new tokens.`))) die('cancelled');
  if (!again) await conn.sb.update('sf_machines', `id=eq.${m.id}`, { revoked_at: new Date().toISOString() });
  // Supabase can't end one specific machine's sign-in, so end all others. If this fails, the same command does it again.
  await conn.sb.signOutOthers().catch((err) => die(`"${m.name}" is removed, but it and your other sign-ins are not ended yet (${(err as Error).message}). Run this again.`));
  process.stdout.write(
    `Removed "${m.name}" and ended ${EVERY_OTHER}.\n` +
      `Run sf login on the machines you keep, and make new tokens (sf trust token).\n` +
      yellow(`The removed machine still holds what it downloaded and a copy of your content key. If whoever has it can also sign in as you, this doesn't keep them out: only a new key would, and sf can't change the key yet (SECURITY.md).\n`),
  );
}
