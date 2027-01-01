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
import { LOG_SAYS_WHY, oneLine as oneLineCut, relativeTime, stripControl as safe } from './util.js';
import { connect, type Connection } from './sync/connect.js';
import { cloudTrash, machineName, markDeleted, nativePush, prune, remoteMessages, MAX_MB } from './sync/engine.js';
import { isOnline } from './sync/check.js';
import { signInEnded } from './sync/api.js';
import { progressLine, progressTime } from './sync/progress.js';
import { describeLoad, fetchLoads, loadJson, suggestInstead, type MachineLoad } from './load.js';
import { installService, serviceStatus, syncOn, uninstallService } from './sync/daemon.js';
import type { Entry } from './catalog.js';
import type { RemoteClient } from './remote/client.js';
import { isHidden, requestId } from './remote/protocol.js';
import { nextNeed, overview, planText, saw, Shown, unseen } from './overview.js';
import { chatId, forget, pendingSent, replies, type SentRecord } from './remote/replies.js';
import { VERSION, OVERVIEW, commandHelp, flagsFor } from './help.js';
import { byPerson, parseCli, requireConnection, printJson, die, asAgent, confirm, countOf, onlyThere } from './cli/common.js';
import { cloudThread, tellCloud } from './agents/claude-cloud.js';
import { sessionFilesCommand, search, fork, inCloud, findSession, sessionById, sessionsOf, shownCloudId, everySession, OVERVIEW_WAIT_MS, goingOn, withQuestions, materialize, sessionStatus, remove, refuseRunning, picked, knownNames, syncCloud } from './cli/sessions.js';
import { printEvent, remoteFor, dispatch, printReplies, busyStop, roomHere } from './cli/remote.js';
import { allowTranscripts, syncSettings, skillsCommand, reportHere, accountsList, accountsLoginOn, accountsChange, upgradeOn } from './cli/machine.js';

const NO_SESSIONS = 'No sessions yet. Start Claude Code or Codex in any folder and they show up here. sf doctor checks this machine.\n';

/** What a session waits on, if it is still the request the user was shown (`asked`) and sf can answer it. */
async function shown(client: RemoteClient, e: Entry, asked: string | undefined, nothing: string) {
  const w = (await client.waitingOn(client.target(e))) ?? (await client.asks(e));
  if (!w) die(`${e.id} isn't waiting on anything${asked ? ' any more' : ''}.`);
  if (isHidden(w.request)) die(`That machine could not show this request: ${LOG_SAYS_WHY}. Look again with sf status ${e.id}, or interrupt the turn with sf stop ${e.id}.`);
  if (asked && asked !== requestId(w)) {
    die(`${nothing}: ${e.id} no longer waits on request ${asked}. Now it ${w.what === 'question' ? 'asks' : 'wants to run'}: ${safe(w.text)} (request ${requestId(w) ?? 'none: only the session itself can answer it'}). Show the user this one first.`);
  }
  if (!requestId(w)) die(`Open ${e.id} on its machine to answer this request.`);
  return w;
}

/** sf restore alone: what it can bring back, here and in the cloud. */
async function trashList(conn: Connection | undefined, json?: boolean) {
  const local = listTrash();
  const remote = conn ? await cloudTrash(conn.api).catch(() => {
    process.stderr.write('Could not list cloud trash. Run sf doctor to check your connection.\n');
    return [];
  }) : [];
  // Restoring a local slot unhides its cloud copy too.
  const paired = new Set(conn && local.map(({ info }) => inCloud(conn, info)));
  const items = [...local, ...remote.filter((t) => !paired.has(t.id))];
  if (json) return printJson(items.map((t) => ({ id: t.id, trashedAt: t.trashedAt, ...t.info })));
  if (!items.length) return void process.stdout.write('The trash is empty.\n');
  process.stdout.write(table(items.map((t) => [t.id, `${t.info.agent}/${t.info.account}`, `trashed ${relativeTime(t.trashedAt)}`, safe(t.info.title ?? '')])) + '\n');
}

/** sf stop <message>: takes back what its machine hasn't picked up. */
async function takeBack(rec: SentRecord, json?: boolean) {
  const client = await remoteFor();
  if (!(await client.takeBack(rec.command))) die(`Too late: ${safe(rec.machineName)} has it already. sf replies shows what came of it${rec.kind === 'send' || rec.kind === 'start' ? '; sf stop with the session\'s id interrupts it' : ''}.`);
  forget(rec.command);
  // A machine answers a command once it has run it, so one that is on may have been at it just then.
  const seen = client.lastSeen(rec.target);
  const off = rec.target !== client.self && seen && !isOnline(seen);
  const note = off ? undefined : `${safe(rec.machineName)} is on, so it may have started on it just before: sf status or sf ls shows whether it did.`;
  if (json) return printJson({ message: rec.command, machine: rec.machineName, state: 'taken back', note });
  process.stdout.write(`Taken back.${note ? ` ${note}` : ''}\n`);
}

async function main(argv: string[]) {
  // Not for people: what sf upgrade runs on the build it has just installed (HANDOVER in update.ts).
  if (argv.join(' ') === 'upgrade --no-update') return (await import('./update.js')).finish();
  if (argv.join(' ') === 'daemon install' && process.env.SF_INSTALL_IF_CHANGED) return void process.stdout.write(`${installService()}\n`);
  // An add-on's command: what comes after its name is its own to read, --help too.
  if (argv[0] && !flagsFor(argv) && (await import('./addons.js')).runAddon(argv[0], argv.slice(1))) return;
  // A provider's setup program reads what comes after the provider, --help too.
  const setup = argv[0] === 'setup' ? /^--provider(?:=(.*))?$/s.exec(argv[1] ?? '') : null;
  if (setup) return (await import('./provider-setup.js')).setUpProvider(setup[1] === undefined ? argv.slice(2) : [setup[1], ...argv.slice(2)]);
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
      const shown = await withQuestions(entries.slice(0, limit));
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
        const brief = await remoteMessages(conn.api, found);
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
      // One word is a session's id; text with a space in it, first, is the prompt for the latest session.
      const prompt = rest.splice(/\s/.test(rest[0]?.trim() ?? '') ? 0 : 1).join(' ').trim() || undefined;
      const { entry, saved } = await materialize(await session());
      return fork(entry, { saved, agent: asAgent(v.agent), account: v.account, prompt, handoff: v.handoff, yes: v.yes, print: v.print });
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
          const loads = await fetchLoads(conn.api, conn.keys, client.self).catch(() => undefined);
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
      const conn = connect();
      const id = rest[0];
      if (id === undefined) return trashList(conn, v.json);
      if (conn && !listTrash().some((t) => t.id.startsWith(id) || t.info.nativeId.startsWith(id))) {
        if ((await conn.api.call('ls', { ids: [id], deleted: true, whose: 'mine', fields: ['id'] })).sessions.length) {
          await markDeleted(conn.api, id, false);
          if (v.json) printJson({ id, restored: true });
          else process.stdout.write(`Restored ${id} in the cloud.\n`);
          return;
        }
      }
      const t = restoreSession(id);
      if (conn) await markDeleted(conn.api, inCloud(conn, t.info), false).catch(() =>
        process.stderr.write('Restored the local file, but the cloud update failed. Run sf restore, then sf restore with its cloud id.\n'));
      if (v.json) printJson({ id: t.id, path: t.info.path, restored: true });
      else process.stdout.write(`Restored ${t.id} to ${t.info.path}\n`);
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
        const todo = (await import('./remote/switch.js')).refreshAgents();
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
      return (await import('./update.js')).upgrade();

    case 'setup':
      die('usage: sf setup --provider <name, package or folder>');

    case 'login': {
      const { login, webLink } = await import('./sync/signin.js');
      if (v.web !== undefined) return void process.stdout.write(`${await webLink(requireConnection(), v.web)}\n`);
      if (rest.length > 1) die('usage: sf login [<address>]');
      return login({ address: rest[0], email: v.email });
    }

    case 'logout':
      return (await import('./sync/signin.js')).logout();

    case 'sync': {
      if (rest[0] === 'prune') {
        const conn = requireConnection();
        const found = await prune(conn.api, true);
        if (v.json && (v['dry-run'] || !found.sessions)) return printJson({ ...found, removed: false });
        if (!found.sessions) return void process.stdout.write('No transcripts to remove: the cloud has none of the sessions that keep theirs on their machine.\n');
        const what = `${found.files} transcript files of ${found.sessions} sessions`;
        if (v['dry-run']) return void process.stdout.write(`Would remove ${what} from the cloud. What their consoles showed stays, and so do the transcripts on their machines.\n`);
        if (!v.yes && !(await confirm(`Remove ${what} from the cloud? What their consoles showed stays, and each machine keeps its transcripts.`))) die('cancelled (use -y to skip the question)');
        const done = await prune(conn.api);
        if (v.json) return printJson({ ...done, removed: true });
        return void process.stdout.write(`Removed ${done.files} transcript files of ${done.sessions} sessions.\n`);
      }
      if (rest[0] === 'set') return syncSettings(rest[1], rest[2], v.json);
      if (rest[0] === 'allow') return allowTranscripts(rest.slice(1), v.remove);
      if (rest[0] === 'on') return void (process.exitCode = await syncOn());
      if (rest[0] === 'off') return void process.stdout.write(`${uninstallService()}\nThis machine no longer syncs in the background, and takes no commands from your others (sf sync on starts it again).\n`);
      if (rest[0]) {
        if (rest.length > 1) die('usage: sf sync <claude.ai/code link or id>');
        if (v['dry-run']) die("--dry-run doesn't go with a cloud session.");
        return syncCloud(rest[0], v);
      }
      if (v.account || v.name || v.json) die(`--${v.account ? 'account' : v.name ? 'name' : 'json'} goes with a cloud session: sf sync <claude.ai/code link or id>.`);
      const conn = requireConnection();
      // A sign-in that has ended is said here, once: the uploader would say it of every session, in the provider's words.
      if (!v['dry-run']) await conn.api.accessToken().catch((err) => signInEnded(err) && die((err as Error).message));
      // The upload is the native program's (the same one that runs in the background), with the settings of sf sync set.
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

    case 'mcp': {
      if (v.local && v.manager) die('--manager looks after the sessions of all your machines; --local is this computer alone.');
      const here = v.local ? await import('./local.js') : undefined;
      here?.enter();
      const signedIn = here ? undefined : requireConnection();
      const reach = async () => signedIn ?? here!.reach();
      const { mcpBridge, runCommand } = await import('./mcp.js');
      // This server's chat, for what it sends (sf replies): the agent's session, or this process where the agent doesn't say.
      process.env.SF_CHAT = chatId() ?? `mcp-${randomUUID()}`;
      return mcpBridge({ call: async (op, body) => (await reach()).api.call(op, body) }, async (argv, stdin) => (await reach(), runCommand(argv, stdin)), {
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

    case 'trust':
      return (await import('./cli/trust.js')).trustCommand(rest, v);

    case 'team': {
      const conn = requireConnection();
      return (await import('./team.js')).teamCommand(rest, v, conn, die, confirm);
    }

    case 'skills':
      return skillsCommand(rest, v);

    case 'machines': {
      const conn = requireConnection();
      if (rest[0] === 'rename') {
        if (!rest[1]) die('usage: sf machines rename <new name>');
        await (await import('./sync/signin.js')).setDeviceName(conn, rest[1]);
        return void process.stdout.write(`This machine is now "${rest[1]}".\n`);
      }
      if (rest[0]) die('usage: sf machines [rename <name>]   (to add or remove one: sf trust)');
      const machines = await fetchLoads(conn.api, conn.keys, conn.cfg.machineId);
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
        await (await import('./remote/device.js')).ensureDeviceKey(conn.api, conn.keys, conn.cfg);
        const { said, left } = remote.remoteOn();
        process.stdout.write(`${said}\n${left ? `${left}\n` : ''}`);
        if (!serviceStatus().running) process.stdout.write('Background sync runs what they send, and it is off: sf sync on\n');
        return;
      }
      if (sub === 'off') return void process.stdout.write((await remote.remoteOff()) + '\n');
      if (sub) die('usage: sf remote [on | off]');
      const st = remote.remoteStatus();
      if (v.json) return printJson(st);
      return void process.stdout.write(remote.remoteText(st) + '\n');
    }

    case 'send': {
      const text = rest.slice(1).join(' ').trim();
      if (!rest[0]?.trim() || !text) die('usage: sf send <id> "text"');
      const link = cloudThread(rest[0]);
      const found = link ? undefined : await session();
      const thread = link ?? cloudThread(found!.nativeId);
      if (thread) {
        // Claude Code's own command takes it there, and has nothing to interrupt, answer or wait with.
        for (const flag of ['now', 'request', 'as-user', 'waitMs'] as const) if (v[flag]) die(`--${flag === 'waitMs' ? 'wait' : flag} doesn't work with a cloud session, which only takes messages.`);
        const url = tellCloud(findAccount('claude', v.account), thread, text);
        const next = `Its answer is at ${url}, or here after: sf sync ${found?.id ?? url}`;
        if (v.json) return printJson({ id: found?.id ?? null, thread, state: 'sent', url, note: next });
        return void process.stdout.write(dim(`Sent to the cloud session. ${next}\n`));
      }
      if (v.account) die('--account is for a cloud session (a claude.ai/code link); any other answers under its own account.');
      const e = found!;
      const client = await remoteFor();
      if (v['as-user'] && (v.request || v.now)) die('--as-user is a message of its own: leave out --request and --now.');
      if (v.request) {
        // The user's own answer to a question, passed on: only to the one they were shown, as approve does.
        if (v.now) die('--request answers a question, and --now ends it: use one of them.');
        const w = await shown(client, e, v.request, 'Nothing was sent');
        if (w.what !== 'question') die(`${e.id} waits on an approval, not a question: sf approve or sf deny ${e.id} --request ${v.request}, when the user says so.`);
        const sent = await client.send(e, (ref) => ({ kind: 'answer', request: w.request, decision: 'allow', message: text, ...ref }));
        if (!v.json) process.stdout.write(dim(`Answering: ${safe(w.text)}\n`));
        return dispatch(client, e, sent, 'answer', v);
      }
      const sent = await client.send(e, (ref) => ({ kind: 'send', text, ...(v.now ? { now: true } : {}), ...(v['as-user'] ? { by: 'user', move: true } : {}), ...ref }));
      if (!v.json) process.stdout.write(dim(`Sent to ${e.agent}/${e.account} ${e.id} on ${sent.machineName}${v.now ? ', to interrupt it' : ''}.\n`));
      return dispatch(client, e, sent, 'send', v);
    }

    case 'replies': {
      const conn = requireConnection();
      const client = await remoteFor(conn);
      const list = await replies(client, conn, { waitMs: v.waitMs ?? 0, log: (t) => !v.json && process.stderr.write(dim(`${t}\n`)) });
      return printReplies(list, v.json);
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
      // A message's id is whole and never a session's, so it can be nothing else.
      const rec = pendingSent().find((r) => r.command === rest[0]);
      if (rec) return takeBack(rec, v.json);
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

// Whoever read the output has seen enough (sf ls | head): end quietly, not with a stack trace.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
  process.exit();
});
main(process.argv.slice(2)).catch((err) => die(err instanceof Error ? err.message : String(err)));
