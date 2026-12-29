/**
 * sf's commands: parses the arguments, refuses flags a command doesn't take,
 * and runs the command. What a command does lives with its kind in cli/src/cli/
 * (sessions, remote, machine); the reference people and agents read is in
 * help.ts.
 */
import { randomUUID } from 'node:crypto';
import { addAccount, findAccount } from './accounts.js';
import { ADAPTERS, readerOf } from './agents/index.js';
import { inRepo, listSessions, repoRoot } from './catalog.js';
import { run } from './fork.js';
import { pick } from './picker.js';
import { bold, cyan, dim, green, renderTranscript, sessionRows, shortPath, table, yellow } from './render.js';
import { listTrash, purgeTrash, restoreSession } from './trash.js';
import { LOG_SAYS_WHY, oldNode, oneLine as oneLineCut, relativeTime, stripControl as safe } from './util.js';
import { connect } from './sync/connect.js';
import { cloudTrash, machineName, markDeleted, nativePush, prune, remoteMessages, BUCKET, MAX_MB } from './sync/engine.js';
import { isOnline } from './sync/check.js';
import { projectBehind, signInEnded } from './sync/supabase.js';
import { progressLine, progressTime } from './sync/progress.js';
import { describeLoad, fetchLoads, loadJson, suggestInstead, type MachineLoad } from './load.js';
import { installService, nativeCheck, runDaemon, serviceStatus, uninstallService } from './sync/daemon.js';
import type { Entry } from './catalog.js';
import type { RemoteClient } from './remote/client.js';
import { isHidden, requestId } from './remote/protocol.js';
import { nextNeed, overview, planText, saw, Shown, unseen } from './overview.js';
import { chatId, forget, pendingSent, replies } from './remote/replies.js';
import { VERSION, OVERVIEW, commandHelp, flagsFor } from './help.js';
import { byPerson, parseCli, requireConnection, printJson, die, asAgent, confirm, countOf, onlyThere } from './cli/common.js';
import { sessionFilesCommand, search, fork, inCloud, findSession, sessionById, sessionsOf, shownCloudId, everySession, OVERVIEW_WAIT_MS, goingOn, materialize, sessionStatus, remove, refuseRunning, picked, knownNames } from './cli/sessions.js';
import { printEvent, remoteFor, dispatch, printReplies, busyStop, roomHere } from './cli/remote.js';
import { allowTranscripts, syncSettings, skillsCommand, reportHere, accountsList, accountsLoginOn, accountsChange, upgradeOn, revokeMachine } from './cli/machine.js';

const NO_SESSIONS = 'No sessions yet. Start Claude Code or Codex in any folder and they show up here. sf doctor checks this machine.\n';

/** What a session waits on, if it is still the request the user was shown (`asked`) and sf can answer it. */
async function shown(client: RemoteClient, e: Entry, asked: string | undefined, nothing: string) {
  const w = await client.waitingOn(client.target(e));
  if (!w) die(`${e.id} isn't waiting on anything${asked ? ' any more' : ''}.`);
  if (isHidden(w.request)) die(`That machine could not show this request: ${LOG_SAYS_WHY}. Look again with sf status ${e.id}, or interrupt the turn with sf stop ${e.id}.`);
  if (asked && asked !== requestId(w)) {
    die(`${nothing}: ${e.id} no longer waits on request ${asked}. Now it ${w.what === 'question' ? 'asks' : 'wants to run'}: ${safe(w.text)} (request ${requestId(w) ?? 'none: only the session itself can answer it'}). Show the user this one first.`);
  }
  if (!requestId(w)) die(`Open ${e.id} on its machine to answer this request.`);
  return w;
}

async function main(argv: string[]) {
  // An add-on's command: what comes after its name is its own to read, --help too.
  if (argv[0] && !flagsFor(argv) && (await import('./addons.js')).runAddon(argv[0], argv.slice(1))) return;
  const { flags: v, pos } = parseCli(argv);
  if (v.help) return void process.stdout.write(pos[0] ? commandHelp(pos[0]) : OVERVIEW + (await import('./addons.js')).addonLines());
  if (v.version) return void process.stdout.write(`${VERSION}\n`);
  purgeTrash();

  const [cmd, ...rest] = pos;
  // Without an id, show, status and fork use the latest local session in this repo.
  const session = async () => (rest[0] ? sessionById(rest[0]) : findSession(await everySession(false), rest[0]));
  switch (cmd) {
    case undefined: {
      // What needs you and what is running, asked for while the list loads; the list never waits long for it.
      const going = goingOn().catch(() => () => '');
      const all = await everySession(true);
      const above = await Promise.race([going.then((show) => show(all)).catch(() => ''), new Promise<string>((ok) => setTimeout(ok, OVERVIEW_WAIT_MS, '').unref())]);
      if (above) process.stdout.write(above + '\n\n');
      if (!all.length) return void process.stdout.write(NO_SESSIONS);
      const root = repoRoot();
      const here = all.filter((e) => inRepo(e, root) && !e.machine);
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stdout.write(sessionRows((here.length ? here : all).slice(0, 20), { showRepo: !here.length }) + '\n');
        return;
      }
      const r = await pick(here, all, above ? above.split('\n').length + 1 : 0);
      if (r.action === 'quit') return;
      if (r.action === 'show') {
        const { entry: e, saved } = await materialize(r.entry);
        return void process.stdout.write(renderTranscript(e, saved ?? readerOf(e.agent).read(e.path)) + '\n');
      }
      if (r.action === 'rm') {
        refuseRunning(r.entry);
        if (await confirm(`Move ${r.entry.id} "${safe(r.entry.title ?? '')}" to the trash?`)) await remove(r.entry);
        return;
      }
      const { entry, saved } = await materialize(r.entry);
      return fork(entry, { saved });
    }

    case 'ls': {
      if (rest.length) die('usage: sf ls [flags]. To find sessions by what was said: sf search <text>');
      const keep = picked(v);
      const limit = countOf(v.n, v.json ? Infinity : 30);
      let wide = Boolean(v.all || v.on);
      let entries = await everySession(wide);
      if (!wide) {
        const root = repoRoot();
        entries = entries.filter((e) => inRepo(e, root));
        if (!entries.length) {
          process.stderr.write(dim(`No sessions in ${shortPath(root)}; showing all. (sf ls --all)\n`));
          wide = true;
          entries = await everySession(true);
        }
      }
      await knownNames(v, entries);
      entries = entries.filter(keep);
      const shown = entries.slice(0, limit);
      if (v.json) return printJson(shown);
      if (!shown.length) return void process.stdout.write('No sessions found.\n');
      process.stdout.write(sessionRows(shown, { showRepo: wide }) + '\n');
      if (!connect() && wide) process.stderr.write(dim('(only this machine; sf login adds your other machines)\n'));
      if (entries.length > shown.length) process.stdout.write(dim(`… ${entries.length - shown.length} more (-n to show more)\n`));
      return;
    }

    case 'search':
      return search(rest.join(' '), v);

    case 'addons':
      if (rest.length > 2) die('usage: sf addons [add <folder or package> | rm <name>]');
      return (await import('./addons.js')).addonsCommand(rest[0], rest[1], v.json);

    case 'files':
      return sessionFilesCommand(rest, v);

    case 'show': {
      const found = await session();
      if (found.remoteId && !v.full && !v.json) {
        const conn = requireConnection();
        const brief = await remoteMessages(conn.sb, found);
        if (brief.events.length) {
          process.stdout.write(renderTranscript({ ...found, path: `on ${found.machine}` }, brief) + '\n');
          process.stdout.write(dim('Inputs and final replies only; --full prints every step.\n'));
          return;
        }
      }
      const { entry: e, saved } = await materialize(found);
      const s = saved ?? readerOf(e.agent).read(e.path);
      if (v.json) return printJson({ ...e, session: s });
      process.stdout.write(renderTranscript(e, s, { full: v.full }) + '\n');
      return;
    }

    case 'status': {
      const e = await session();
      const st = await sessionStatus(e);
      if (v.json) return printJson(st);
      const cut = (t: string) => safe(oneLineCut(t, 600));
      const where = e.machine ? `on ${e.machine}${st.online === false ? ' (offline)' : ''}` : 'here';
      process.stdout.write(`${bold(e.id)} ${e.agent}/${e.account} ${where}: ${st.state ?? 'idle'}, last active ${relativeTime(e.updatedAt)}\n`);
      if (e.title) process.stdout.write(dim(safe(e.title)) + '\n');
      if (st.lastInput) process.stdout.write(green('▶ you') + '  ' + cut(st.lastInput.text) + '\n');
      if (st.lastReply) process.stdout.write(cyan('◀ ' + e.agent) + '  ' + cut(st.lastReply.text) + '\n');
      if (st.waiting) process.stdout.write(bold(yellow(`? ${st.waiting.what === 'question' ? 'asks' : 'wants to run'}: `)) + safe(st.waiting.text) + '\n');
      if (st.progress) {
        const p = st.progress;
        if (st.state === 'running' && p.movedAt) process.stdout.write(`${safe(progressLine(p, 90))}  ${dim(progressTime({ ...p, movedAt: p.movedAt }))}\n`);
        else if (p.steps) process.stdout.write(`${p.steps.done} of ${p.steps.total} steps done\n`);
        if (p.plan) process.stdout.write(planText(p) + '\n');
      }
      if (e.remoteId) process.stdout.write(dim(st.asOf ? `Last synced ${relativeTime(st.asOf)}.\n` : 'Last sync time unknown.\n'));
      if (st.expect) process.stdout.write(dim(`To ask the session itself: sf send ${e.id} "...". ${st.expect.text}\n`));
      return;
    }

    case 'fork': {
      const { entry, saved } = await materialize(await session());
      return fork(entry, { saved, agent: asAgent(v.agent), account: v.account, prompt: v.prompt, handoff: v.handoff, yes: v.yes, print: v.print });
    }

    case 'new': {
      const agent = asAgent(rest[0]) ?? die('usage: sf new <agent> [--account <name>] ["prompt"]');
      const prompt = rest.slice(1).join(' ') || undefined;
      if (v.on) {
        if (!prompt || !v.dir) die('usage: sf new <agent> --on <machine> --dir <folder there> "prompt"');
        const conn = requireConnection();
        const client = await remoteFor(conn);
        // One of yours, or a team machine that takes new sessions from the team.
        const m = await client.anyMachine(v.on);
        if (!v.yes && !('owner' in m)) {
          const loads = await fetchLoads(conn.sb, conn.keys, client.self).catch(() => undefined);
          const target = loads?.find((x) => x.id === m.id);
          if (target?.busy.length) return busyStop(agent, target, suggestInstead(loads!, m.id, (x) => client.trusted.has(x.id)), v);
        }
        const sent = await client.start(m, { agent, account: v.account, dir: v.dir, text: prompt, name: v.name });
        if (!v.json) process.stdout.write(dim(`Asked ${m.name} to start ${agent} in ${v.dir}.\n`));
        return dispatch(client, { agent, machine: m.name }, sent, 'start', v, (s) => client.startedEntry(m, agent, s));
      }
      if (v.dir) die('--dir goes with --on <machine>; here the session starts in this folder.');
      onlyThere(v, 'here the agent opens in this terminal.');
      const acct = findAccount(agent, v.account);
      if (!v.yes && !(await roomHere(agent))) die('cancelled (use -y to skip the question)');
      if (v.name && agent === 'codex') process.stderr.write(dim('Codex takes no name when it starts here; name it with /rename in the session.\n'));
      process.exit(await run(ADAPTERS[agent].start(acct.dir, prompt, v.name)));
    }

    case 'rm': {
      if (!rest[0]) die('usage: sf rm <id>');
      const e = await session();
      refuseRunning(e);
      if (!v.yes && !(await confirm(`Move ${e.id} ${e.agent}/${e.account} "${safe(e.title ?? '')}" to the trash?`))) die('cancelled (use -y to skip the question)');
      return remove(e, v.json);
    }

    case 'restore': {
      if (!rest[0]) die('usage: sf restore <id>');
      const conn = connect();
      const id = rest[0];
      if (conn && !listTrash().some((t) => t.id.startsWith(id) || t.info.nativeId.startsWith(id))) {
        if ((await cloudTrash(conn.sb)).some((t) => t.id === id)) {
          await markDeleted(conn.sb, id, false);
          process.stdout.write(v.json ? JSON.stringify({ id, restored: true }) + '\n' : `Restored ${id} in the cloud.\n`);
          return;
        }
      }
      const t = restoreSession(id);
      if (conn) await markDeleted(conn.sb, inCloud(conn, t.info), false).catch(() =>
        process.stderr.write('Restored the local file, but the cloud update failed. Run sf trash and sf restore with its cloud id.\n'));
      process.stdout.write(v.json ? JSON.stringify({ id: t.id, path: t.info.path, restored: true }, null, 2) + '\n' : `Restored ${t.id} to ${t.info.path}\n`);
      return;
    }

    case 'trash': {
      const local = listTrash();
      const conn = connect();
      const remote = conn ? await cloudTrash(conn.sb).catch(() => {
        process.stderr.write('Could not list cloud trash. Run sf doctor to check your connection.\n');
        return [];
      }) : [];
      // Restoring a local slot unhides its cloud copy too.
      const paired = new Set(conn && local.map(({ info }) => inCloud(conn, info)));
      const items = [...local, ...remote.filter((t) => !paired.has(t.id))];
      if (v.json) return printJson(items.map((t) => ({ id: t.id, trashedAt: t.trashedAt, ...t.info })));
      if (!items.length) return void process.stdout.write('The trash is empty.\n');
      process.stdout.write(table(items.map((t) => [t.id, `${t.info.agent}/${t.info.account}`, `trashed ${relativeTime(t.trashedAt)}`, safe(t.info.title ?? '')])) + '\n');
      return;
    }

    case 'accounts': {
      const [sub, agentArg, name, to] = rest;
      if (!sub) return accountsList(v);
      if (!['add', 'login', 'rename', 'rm'].includes(sub)) die(`No sf accounts ${sub}. Run sf accounts --help.`);
      const agent = asAgent(agentArg) ?? die(`usage: sf accounts ${sub} <agent> <name>`);
      if (sub === 'add') {
        if (!name) die('usage: sf accounts add <agent> <name> [--dir <path> | --on <machine>]');
        if (v.on && v.dir) die('--dir is for an account here; on another machine sf picks the folder.');
        if (v.on) return accountsLoginOn(agent, name, v, true);
        onlyThere(v, 'here the sign-in opens in this terminal.');
        const acct = addAccount(agent, name, v.dir);
        process.stdout.write(`Created ${agent}/${name} in ${acct.dir}. Starting the ${agent} sign-in there…\n`);
        const code = await run(ADAPTERS[agent].login(acct.dir));
        // Where remote control is on, its sessions in a terminal can be reached too.
        const todo = (await import('./remote/switch.js')).refreshHooks();
        if (todo) process.stdout.write(todo + '\n');
        await reportHere();
        process.exit(code);
      }
      if (sub === 'login') {
        if (v.on) return accountsLoginOn(agent, name, v);
        if (v.code) die('--code goes with --on <machine>; here, run: sf accounts login <agent> <name>');
        onlyThere(v, 'here the sign-in opens in this terminal.');
        const acct = findAccount(agent, name);
        const code = await run(ADAPTERS[agent].login(acct.dir));
        await reportHere();
        process.exit(code);
      }
      // rename and rm, the ones left.
      if (!name || (sub === 'rename') !== Boolean(to)) die(`usage: sf accounts ${sub === 'rename' ? 'rename <agent> <from> <to>' : 'rm <agent> <name>'} [--on <machine>]`);
      return accountsChange(agent, name, to, v);
    }

    case 'doctor': {
      const { allOk, printChecks, runChecks } = await import('./doctor.js');
      const checks = await runChecks();
      const conn = connect();
      if (conn) {
        try {
          await conn.sb.userId();
          const m = await conn.sb.select<{ revoked_at: string | null }>('sf_machines', `select=revoked_at&id=eq.${conn.cfg.machineId}`);
          if (!m[0] || m[0].revoked_at) {
            checks.push({ ok: false, label: m[0] ? 'This machine was revoked' : 'This machine is missing from the project', fix: 'Run sf login to register it again.', who: 'user' });
          } else checks.push({ ok: true, label: 'Supabase reachable, session valid' });
          if (await projectBehind(conn.sb)) checks.push({ ok: false, label: 'Your Supabase project is older than this sf', fix: 'Run: sf-setup (once, on any machine)', who: 'user' });
          // The one setting that opens every file, whatever the policies say: a switch in Supabase's dashboard.
          checks.push((await conn.sb.isPublic(BUCKET)) ? { ok: false, label: `Files in Supabase can be downloaded by anyone: the ${BUCKET} bucket is public`, fix: `In Supabase, Storage > ${BUCKET} > Edit bucket, turn off "Public bucket".`, who: 'user' } : { ok: true, label: 'Files in Supabase are private' });
        } catch (err) {
          const ended = signInEnded(err);
          // "Signed in as" above is what this machine has saved; Supabase no longer takes it.
          const said = ended ? checks.findIndex((c) => c.label.startsWith('Signed in as ')) : -1;
          checks.splice(said < 0 ? checks.length : said, said < 0 ? 0 : 1, ended
            ? { ok: false, label: "This machine's sign-in has ended", fix: 'Run: sf login', who: 'user' }
            : { ok: false, label: `Supabase: ${(err as Error).message}`, fix: 'Check the network, or run sf login.', who: 'user' });
        }
      }
      if (v.json) {
        const ok = allOk(checks);
        printJson({ ok, checks });
        if (!ok) process.exitCode = 1;
        return;
      }
      if (!printChecks(checks)) process.exitCode = 1;
      return;
    }

    case 'upgrade':
      // Started by the daemon for another machine (sf upgrade --on), which reads the outcome.
      if (process.env.SF_UPGRADE_REPORT) return void (process.exitCode = await (await import('./remote/upgrade.js')).remoteUpgrade(process.env.SF_UPGRADE_REPORT));
      if (v.on || v.all) return upgradeOn(v);
      onlyThere(v, 'here sf upgrade says what it does as it goes.', '--on <machine> or --all');
      return (await import('./update.js')).upgrade({ noUpdate: v['no-update'] });

    case 'local':
      return (await import('../../local/src/local.js')).local();

    case 'login': {
      const { login, webLink } = await import('./sync/signin.js');
      if (v.web !== undefined) return void process.stdout.write(`${await webLink(v.web)}\n`);
      if (rest.length > 1) die('usage: sf login [<website>]');
      return login({ site: rest[0], url: v.url, anonKey: v['anon-key'], email: v.email, recovery: v.recovery });
    }

    case 'logout':
      return (await import('./sync/signin.js')).logout();

    case 'sync': {
      if (rest[0] === 'prune') {
        const conn = requireConnection();
        const found = await prune(conn.sb, true);
        if (v.json && (v['dry-run'] || !found.sessions)) return printJson({ ...found, removed: false });
        if (!found.sessions) return void process.stdout.write('No transcripts to remove: the cloud has none of the sessions that keep theirs on their machine.\n');
        const what = `${found.files} transcript files of ${found.sessions} sessions`;
        if (v['dry-run']) return void process.stdout.write(`Would remove ${what} from Supabase Storage. What their consoles showed stays, and so do the transcripts on their machines.\n`);
        if (!v.yes && !(await confirm(`Remove ${what} from Supabase Storage? What their consoles showed stays, and each machine keeps its transcripts.`))) die('cancelled (use -y to skip the question)');
        const done = await prune(conn.sb);
        if (v.json) return printJson({ ...done, removed: true });
        return void process.stdout.write(`Removed ${done.files} transcript files of ${done.sessions} sessions.\n`);
      }
      if (rest[0] === 'set') return syncSettings(rest[1], rest[2], v.json);
      if (rest[0] === 'allow') return allowTranscripts(rest.slice(1), v.remove);
      if (rest[0]) die('usage: sf sync [set | allow <id>... | prune]');
      const conn = requireConnection();
      // A sign-in that has ended is said here, once: the uploader would say it of every session, in Supabase's words.
      if (!v['dry-run']) await conn.sb.accessToken().catch((err) => signInEnded(err) && die((err as Error).message));
      // The upload is the native program's (the same one the daemon runs), with the settings of sf sync set.
      const r = await nativePush({
        dryRun: v['dry-run'],
        onProgress: process.stdout.isTTY ? (i, n, title) => process.stdout.write(`\r${dim(`[${i + 1}/${n}]`)} ${safe(title).slice(0, 60).padEnd(60)}`) : undefined,
      }).catch((err) => die((err as Error).message));
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K');
      const heldNote = () => {
        if (!r.held.length) return;
        process.stdout.write(yellow(`The whole transcript of these is over ${MAX_MB} MB, so it stays here; sf sync allow <id> uploads it anyway:\n`));
        for (const e of listSessions().filter((e) => r.held.includes(e.path))) process.stdout.write(`  ${e.id}  ${Math.round((e.sizeBytes ?? 0) / 1e6)} MB  ${oneLineCut(safe(e.title ?? ''), 60)}\n`);
      };
      if (v['dry-run']) {
        const mb = Math.round((r.pendingBytes ?? 0) / 1e6);
        process.stdout.write(`${r.pending} sessions (${mb} MB on disk) would upload; ${r.skipped} are up to date or out of range.\n`);
        if (r.files) process.stdout.write(`Would check ${r.files} ${r.files === 1 ? 'session' : 'sessions'} for documents (sf files).\n`);
        heldNote();
        return;
      }
      process.stdout.write(`Uploaded ${r.lines} lines from ${r.sessions} sessions. ${r.skipped} were already up to date.\n`);
      if (r.files) process.stdout.write(`Uploaded ${r.files} ${r.files === 1 ? 'document' : 'documents'} that sessions wrote (sf files lists them).\n`);
      heldNote();
      if (r.failed.length) {
        process.stdout.write(`${r.failed.length} sessions failed and will be tried again next time:\n`);
        for (const f of r.failed.slice(0, 10)) process.stdout.write(`  ${safe(f.title ?? '(untitled)').slice(0, 50)}: ${f.error.slice(0, 200)}\n`);
        process.exitCode = 1;
      }
      return;
    }

    case 'daemon': {
      const sub = rest[0] ?? 'status';
      if (sub === 'run') return void (process.exitCode = await runDaemon());
      if (sub === 'install') return void process.stdout.write([installService(), oldNode()].filter(Boolean).join('\n') + '\n');
      if (sub === 'uninstall') return void process.stdout.write(uninstallService() + '\n');
      if (sub === 'status') {
        const st = serviceStatus();
        if (v.json) return printJson({ ...st, nativeCheck: Boolean(nativeCheck()) });
        return void process.stdout.write(st.detail + '\n');
      }
      die('usage: sf daemon run|install|uninstall|status');
    }

    case 'teach': {
      const { installSkills, uninstallSkills } = await import('./skills.js');
      const paths = v.remove ? uninstallSkills() : installSkills();
      return void process.stdout.write(paths.length ? paths.map((p) => `${v.remove ? 'Removed' : 'Added'} ${p}\n`).join('') : 'Nothing to do: no Claude Code or Codex account here, or the skill is not there.\n');
    }

    case 'mcp': {
      if (v.local && v.manager) die('--manager looks after the sessions of all your machines, in your Supabase project; --local is this computer alone.');
      const here = v.local ? await import('../../local/src/reach.js') : undefined;
      here?.enter();
      const signedIn = here ? undefined : requireConnection();
      const reach = async () => signedIn ?? here!.reach();
      const { mcpBridge, runCommand } = await import('./mcp.js');
      // This server's chat, for what it sends (sf replies): the agent's session, or this process where the agent doesn't say.
      process.env.SF_CHAT = chatId() ?? `mcp-${randomUUID()}`;
      const invoke = async (fn: string, body: unknown) => (await reach()).sb.invoke(fn, body);
      return mcpBridge({ invoke }, async (argv, stdin) => (await reach(), runCommand(argv, stdin)), {
        manager: v.manager,
        local: v.local ? machineName() : undefined,
        cloudIdOf: shownCloudId,
        watch: async (event, signal) => {
          const conn = await reach();
          const client = await remoteFor(conn);
          await client.followInbox(
            async (it) => {
              // Read again each time: the session may have begun since.
              event(new Shown(client, await sessionsOf(conn, [it.session])).need(it));
            },
            { signal },
          );
        },
      });
    }

    case 'tokens': {
      const conn = requireConnection();
      const name = rest.slice(1).join(' ').trim();
      if (rest[0] === 'create') {
        if (!name) die('usage: sf tokens create <name> [--project <project,...>] [--action <sf:Action,...>]');
        const listed = (x: unknown) => (x === undefined ? undefined : String(x).split(',').map((y) => y.trim()).filter(Boolean));
        const actions = listed(v.action)?.map((a) => (a.startsWith('sf:') ? a : `sf:${a}`));
        const scope = v.project || v.action ? { ...(v.project && { projects: listed(v.project) }), ...(actions && { actions }) } : undefined;
        const made = await conn.sb.invoke<{ name: string; token: string }>('sf-api/tokens', { name, ...(scope && { scope }) });
        if (v.json) return printJson(made);
        const api = `${conn.cfg.url.replace(/\/$/, '')}/functions/v1/sf-api`;
        // One that may only save is for cloud sessions, which send their telemetry; it could read nothing for an agent.
        const use =
          actions?.join() === 'sf:SaveSession'
            ? `To have Claude Code's cloud sessions saved, add to the cloud environment's variables:\n${cloudVariables(api)}` +
              `and to its allowed domains: ${new URL(api).host}\n`
            : `To add it to an agent:\n  claude mcp add --transport http sf ${api}/mcp --header "Authorization: Bearer <token>"\n`;
        return void process.stdout.write(
          `${made.token}\n\nShown once; keep it like a password. ${use}` +
            `Revoke it with: sf tokens revoke "${made.name}"\n`,
        );
      }
      if (rest[0] === 'revoke') {
        if (!name) die('usage: sf tokens revoke <name>');
        const rows = await conn.sb.select<{ id: string }>('sf_tokens', `select=id&name=eq.${encodeURIComponent(name)}`);
        if (!rows.length) die(`No token "${name}". sf tokens lists them.`);
        await conn.sb.remove('sf_tokens', `name=eq.${encodeURIComponent(name)}`);
        return void process.stdout.write(`Revoked ${name}.\n`);
      }
      if (rest[0]) die('usage: sf tokens [create|revoke <name>]');
      type Token = { name: string; created_at: string; last_used_at: string | null; scope: { projects?: string[]; actions?: string[] } | null };
      const list = await conn.sb.selectAll<Token>('sf_tokens', 'select=name,created_at,last_used_at,scope&order=created_at.desc,id.asc');
      if (v.json) return printJson(list);
      if (!list.length) return void process.stdout.write('No tokens. sf tokens create <name> makes one.\n');
      for (const t of list) {
        const scope = t.scope ? `, only ${[t.scope.projects && `projects ${t.scope.projects.join(', ')}`, t.scope.actions && t.scope.actions.join(', ')].filter(Boolean).join('; ')}` : '';
        process.stdout.write(`${t.name}  made ${t.created_at.slice(0, 10)}, last used ${t.last_used_at?.slice(0, 16).replace('T', ' ') ?? 'never'}${scope}\n`);
      }
      return;
    }

    case 'permission': {
      const conn = requireConnection();
      return (await import('./permission.js')).permissionCommand(rest, v, conn, die, (q) => confirm(q));
    }

    case 'skills': {
      return skillsCommand(rest, v);
    }

    case 'machines': {
      if (rest[0] === 'add') {
        const show = (what: string, p: { code: string; expiresAt: string }, how: string, then: string) => {
          const until = new Date(p.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          process.stdout.write(`${what}: ${bold(p.code)}\n${dim(`${how} It works once, until ${until}${then}`)}\n`);
        };
        // Whoever has a code is let in, so it is only for the eyes of the person: an agent's chat is saved and uploaded.
        if (v.browser || v.app) {
          if (!byPerson()) die(`The code is only for the user to see. For them to run in their own terminal: sf machines add --${v.app ? 'app' : 'browser'}`);
          const conn = requireConnection();
          if (v.app && !(await import('./remote/policy.js')).loadPolicy().enabled) die('This machine would act for the app, so it has to take remote commands first. Run sf remote on.');
          const pairing = await (await import('./remote/browser.js')).createBrowserPairing(conn, v.app);
          if (v.app) return show('Code for the app', pairing, 'Type it yourself on the page that connects the app.', '. The app can then start, message, approve, stop and trash your sessions on every machine with sf remote on. This machine acts for it, so keep it on. Disconnect the app in the web app, in Settings.');
          return show('Code for the browser', pairing, "Type it yourself on the web app's page that asks for it.", '. That browser can then open your sessions and type in them, on every machine with sf remote on.');
        }
        process.stdout.write((await import('./invite.js')).inviteText());
        if (!byPerson()) return void process.stderr.write('\nThe pairing code is only for the user to see. For them to run in their own terminal: sf machines add\n');
        try {
          show('\nPairing code for the new machine', await (await import('./sync/signin.js')).createPairing(), 'Type it there yourself when sf login asks.', '; keep it out of chats.');
        } catch (err) {
          process.stdout.write(yellow(`\nNo pairing code: ${(err as Error).message}\n`) + 'The new machine can use a code from your web app instead (Add a machine), or an emailed one if you set the project up yourself.\n');
        }
        return;
      }
      const conn = requireConnection();
      if (rest[0] === 'rename') {
        if (!rest[1]) die('usage: sf machines rename <new name>');
        await (await import('./sync/signin.js')).setDeviceName(conn, rest[1]);
        return void process.stdout.write(`This machine is now "${rest[1]}".\n`);
      }
      if (rest[0] === 'revoke') return revokeMachine(conn, rest[1], v.yes);
      if (rest[0]) die('usage: sf machines [add | rename <name> | revoke <name>]');
      const machines = await fetchLoads(conn.sb, conn.keys, conn.cfg.machineId);
      if (v.json) return printJson(machines.map((m) => {
        const { name, platform, lastSeen, thisMachine, revoked } = m;
        const { machine: _, online, ...load } = loadJson(m);
        return { name, platform, online, lastSeen, thisMachine, revoked, ...load };
      }));
      const state = (m: MachineLoad) => (m.revoked ? dim('revoked') : m.online ? green('online') : yellow(`offline, last seen ${relativeTime(m.lastSeen)}`));
      const load = (m: MachineLoad) => (m.revoked || !m.loadAt ? '' : m.busy.length ? yellow(`busy: ${describeLoad(m)}`) : dim(describeLoad(m)));
      return void process.stdout.write(table(machines.map((m) => [m.name + (m.thisMachine ? ' (this one)' : ''), m.platform, state(m), load(m)])) + '\n');
    }

    case 'remote': {
      const sub = rest[0];
      const remote = await import('./remote/switch.js');
      if (sub === 'on') {
        const conn = requireConnection();
        await (await import('./remote/device.js')).ensureDeviceKey(conn.sb, conn.keys, conn.cfg);
        process.stdout.write(remote.remoteOn(!v['no-start']) + '\n');
        if (!serviceStatus().running) process.stdout.write('The daemon runs what they send; start it with: sf daemon install\n');
        return;
      }
      if (sub === 'off') return void process.stdout.write((await remote.remoteOff()) + '\n');
      if (sub) die('usage: sf remote [on [--no-start] | off]');
      const st = remote.remoteStatus();
      if (v.json) return printJson(st);
      return void process.stdout.write(remote.remoteText(st) + '\n');
    }

    case 'send': {
      const text = rest.slice(1).join(' ').trim();
      if (!rest[0]?.trim() || !text) die('usage: sf send <id> "text"');
      const e = await session();
      const client = await remoteFor();
      if (v.request) {
        // The user's own answer to a question, passed on: only to the one they were shown, as approve does.
        if (v.now) die('--request answers a question, and --now ends it: use one of them.');
        const w = await shown(client, e, v.request, 'Nothing was sent');
        if (w.what !== 'question') die(`${e.id} waits on an approval, not a question: sf approve or sf deny ${e.id} --request ${v.request}, when the user says so.`);
        const sent = await client.send(e, (ref) => ({ kind: 'answer', request: w.request, decision: 'allow', message: text, ...ref }));
        if (!v.json) process.stdout.write(dim(`Answering: ${safe(w.text)}\n`));
        return dispatch(client, e, sent, 'answer', v);
      }
      const sent = await client.send(e, (ref) => ({ kind: 'send', text, ...(v.now ? { now: true } : {}), ...ref }));
      if (!v.json) process.stdout.write(dim(`Sent to ${e.agent}/${e.account} ${e.id} on ${sent.machineName}${v.now ? ', to interrupt it' : ''}.\n`));
      return dispatch(client, e, sent, 'send', v);
    }

    case 'replies': {
      const conn = requireConnection();
      const client = await remoteFor(conn);
      const list = await replies(client, conn, { waitMs: v.waitMs ?? 0, log: (t) => !v.json && process.stderr.write(dim(`${t}\n`)) });
      return printReplies(list, v.json);
    }

    case 'unsend': {
      if (!rest[0]) die('usage: sf unsend <message>   (its id, from sf replies)');
      const client = await remoteFor();
      const rec = pendingSent().find((r) => r.command === rest[0]);
      if (!rec) die(`Nothing with the id ${safe(rest[0])} was sent from ${chatId() ? 'this chat' : 'here'}. sf replies lists what was.`);
      if (!(await client.takeBack(rec.command))) die(`Too late: ${safe(rec.machineName)} has it already. sf replies shows what came of it${rec.kind === 'send' || rec.kind === 'start' ? '; sf stop interrupts the session' : ''}.`);
      forget(rec.command);
      // A machine answers a command once it has run it, so one that is on may have been at it just then.
      const seen = client.lastSeen(rec.target);
      const off = rec.target !== client.self && seen && !isOnline(seen);
      const note = off ? undefined : `${safe(rec.machineName)} is on, so it may have started on it just before: sf status or sf ls shows whether it did.`;
      if (v.json) return printJson({ message: rec.command, machine: rec.machineName, state: 'unsent', note });
      return void process.stdout.write(`Taken back.${note ? ` ${note}` : ''}\n`);
    }

    case 'attach': {
      if (!rest[0]) die('usage: sf attach <id>');
      const e = await session();
      const conn = requireConnection();
      const client = await remoteFor(conn);
      const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      // Output comes while you type: clear the prompt line, print, and attach draws it again.
      const clear = () => tty && process.stdout.write('\r\x1b[2K');
      const note = (t: string) => process.stdout.write(dim(safe(t)) + '\n');
      // The session's own screen where it can be had (a terminal here, and the session where sf can reach it).
      if (tty && process.platform !== 'win32') {
        const { attachScreen } = await import('./remote/screen.js');
        const { which } = await import('./remote/claude-bg.js');
        const hold = (await import('./remote/attach.js')).holdWhile(client, e);
        const open = (move = false) => attachScreen(client, conn, e, { input: process.stdin, output: process.stdout, say: note, move, codex: e.agent === 'codex' ? which('codex') : undefined });
        let r: Awaited<ReturnType<typeof open>>;
        try {
          r = await open();
          if ('ask' in r) {
            note(`${e.id}: ${r.ask}. To type in it as yourself, it has to leave that terminal: Claude closes there (a line typed but not sent is lost), and the conversation goes on in the background, on its own screen here.`);
            if (await confirm('Move it?')) r = await open(true);
          }
        } finally {
          hold.leave();
        }
        if ('ended' in r) return note(`Left ${e.id} (${r.ended}); it keeps running.`);
        note(`Not its own screen (${'none' in r ? r.none : r.ask}): sf's view of it instead, replies and what needs you; Ctrl-O shows every step.`);
      } else note(`sf's view of it (its own screen needs ${tty ? 'macOS or Linux here' : 'a terminal'}): replies and what needs you; Ctrl-O shows every step.`);
      let folded = false;
      return (await import('./remote/attach.js')).attach(client, conn, e, {
        input: process.stdin,
        // A terminal: the line being typed is edited and kept there, and Esc interrupts.
        output: tty ? process.stdout : undefined,
        show: (ev) => {
          clear();
          folded = false;
          printEvent(e, ev);
        },
        say: (t) => {
          clear();
          folded = false;
          process.stdout.write(dim(safe(t)) + '\n');
        },
        // In a terminal the fold line is drawn again in place, over the one before it.
        fold: (t) => {
          if (!tty) return;
          clear();
          process.stdout.write((folded ? '\x1b[1A\x1b[2K' : '') + yellow('  ⚙ ') + dim(safe(t)) + '\n');
          folded = true;
        },
      });
    }

    case 'approve':
    case 'deny': {
      if (!rest[0]) die(`usage: sf ${cmd} <id>`);
      const e = await session();
      const client = await remoteFor();
      // A program answers what it was shown, not whatever waits by now; a person sees what they allow.
      if (!(byPerson() && !v.json) && !v.request) {
        die(`Say which request, with --request <id>: the id shown with what ${e.id} waits on (sf inbox --json, sf status ${e.id} --json).`);
      }
      const w = await shown(client, e, v.request, `Nothing was ${cmd === 'approve' ? 'allowed' : 'refused'}`);
      if (cmd === 'approve' && w.what === 'question') {
        die(chatId()
          ? `${e.id} asked a question. Show it to the user, and pass on what they answer: sf send ${e.id} "their answer" --request ${requestId(w)}`
          : `${e.id} asked a question; answer it with: sf send ${e.id} "your answer"`);
      }
      if (!v.json) process.stdout.write(dim(`${cmd === 'approve' ? 'Allowing' : 'Refusing'}: ${safe(w.text)}\n`));
      const message = cmd === 'deny' ? rest.slice(1).join(' ') || undefined : undefined;
      const sent = await client.send(e, (ref) => ({ kind: 'answer', request: w.request, decision: cmd === 'deny' ? 'deny' : v.always ? 'always' : 'allow', message, ...ref }));
      return dispatch(client, e, sent, 'answer', v);
    }

    case 'stop': {
      if (!rest[0]) die('usage: sf stop <id>');
      const e = await session();
      const client = await remoteFor();
      const sent = await client.send(e, (ref) => ({ kind: 'stop', ...ref }));
      if (!v.json) process.stdout.write(dim(`Asked ${sent.machineName} to stop ${e.id}.\n`));
      return dispatch(client, e, sent, 'stop', v);
    }

    case 'inbox': {
      const conn = requireConnection();
      const client = await remoteFor(conn);
      if (v.follow && v.waitMs) die('--follow goes on until stopped; --wait ends with the next session that needs you. Give one of them.');
      if (v.follow) {
        // One line per session that comes to need you, until stopped: what an agent's monitor reads.
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        process.once('SIGTERM', () => stop.abort());
        if (!v.json) process.stdout.write(dim('Following; a line for each session that needs you (Ctrl-C ends it).\n'));
        await client.followInbox(
          async (it) => {
            const shown = new Shown(client, await sessionsOf(conn, [it.session]));
            const n = shown.need(it);
            if (v.json) return void process.stdout.write(JSON.stringify(n) + '\n');
            process.stdout.write(`${new Date().toTimeString().slice(0, 5)} ${cyan(n.id ?? '?')} ${n.machine} ${shown.want(it)}${n.title ? ` ${dim(n.title)}` : ''}\n`);
          },
          { signal: stop.signal, log: (s) => process.stderr.write(dim(`${s}\n`)) },
        );
        return;
      }
      const o = v.waitMs ? await nextNeed(client, conn, v.waitMs) : await overview(client, conn);
      const fresh = unseen(o);
      const shown = new Shown(client, await sessionsOf(conn, [...o.needs, ...o.active].map((x) => x.session)));
      if (v.json) printJson(shown.json(o, fresh));
      saw(o);
      if (v.json) return;
      if (!o.needs.length && !o.active.length) return void process.stdout.write('Nothing needs you, and nothing is running.\n');
      process.stdout.write(shown.text(o) + '\n');
      const ways = [o.needs.some((n) => n.waiting?.what === 'approval') && 'sf approve|deny <id>', o.needs.length && 'sf send <id> "..."', 'sf status <id>: its plan', 'sf attach <id>: live'];
      return void process.stdout.write('\n' + dim(ways.filter(Boolean).join('   ')) + '\n');
    }

    default:
      die(`unknown command "${cmd}". Run sf --help.`);
  }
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

// Whoever read the output has seen enough (sf ls | head): end quietly, not with a stack trace.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
  process.exit();
});
main(process.argv.slice(2)).catch((err) => die(err instanceof Error ? err.message : String(err)));
