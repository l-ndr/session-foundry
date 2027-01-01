import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { alive, homeDir, makeStateDir, nodePath, oldNode, PACKAGE_ROOT, sfStateDir } from '../util.js';
import { CHECK_EVERY_MS, checkedFile } from './check.js';
import { loadProvider } from './provider.js';

/**
 * Has the system's own scheduler start a check every minute (check.ts): a
 * launchd agent on macOS, a systemd user timer on Linux, a scheduled task on
 * Windows. It runs as you, so it can read the agents' folders, and it only
 * talks to the provider.
 *
 * The check is sf's native program (cli/native/, sf-check), built or downloaded
 * for this machine by npm run native. It also uploads (sf-check --sync), so
 * background sync needs it; Node runs only for what needs Node (commands from
 * other machines, the hourly account report).
 */

const LABEL = 'dev.sessionfoundry.sf';

export function serviceStatus(): { running: boolean; detail: string; stuck?: number } {
  let age: number;
  try {
    age = Date.now() - statSync(checkedFile()).mtimeMs;
  } catch {
    return { running: false, detail: 'not running' };
  }
  // Generous: timers run late, and a first import can be busy with one large session for a while.
  if (age > 6 * 60_000) {
    // The scheduler doesn't start a check while the last run is still going, so a run that hangs stops everything.
    const run = stuckRun();
    if (run) {
      return {
        running: false,
        stuck: run.pid,
        detail: `stuck: a run (process ${run.pid}) started ${run.minutes} minutes ago and hasn't finished; stop it with "kill ${run.pid}" and see the log`,
      };
    }
    return { running: false, detail: `not running, last checked ${Math.round(age / 60_000)} minutes ago` };
  }
  let state = 'starting';
  try {
    state = JSON.parse(readFileSync(path.join(sfStateDir(), 'daemon.json'), 'utf8')).state;
  } catch {
    /* first run */
  }
  return { running: true, detail: `running, ${state}` };
}

/** The process holding the work or sync lock, if it is still alive. */
function stuckRun(): { pid: number; minutes: number } | undefined {
  for (const name of ['work.lock', 'sync.lock']) {
    const file = path.join(sfStateDir(), name);
    try {
      const pid = Number(readFileSync(file, 'utf8')) || 0;
      if (pid && alive(pid)) return { pid, minutes: Math.round((Date.now() - statSync(file).mtimeMs) / 60_000) };
    } catch {
      /* no lock */
    }
  }
  return undefined;
}

function script(name: string): string {
  return path.join(PACKAGE_ROOT, 'dist', 'cli', 'src', 'sync', name);
}

/**
 * Node flags for sf's Node work (commands from other machines, hosted
 * sessions, the account report): a smaller young generation and more eager
 * collection keep its memory down at no cost in time.
 */
export const WORK_NODE_FLAGS = ['--max-semi-space-size=2', '--optimize-for-size'];

function nativeBin(name: string): string | undefined {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const file = path.join(PACKAGE_ROOT, 'cli', 'native', 'bin', `${process.platform}-${process.arch}`, exe);
  return existsSync(file) ? file : undefined;
}

/**
 * The version of cli/native/Cargo.toml this sf was written for. A program left
 * over from before an update counts as missing until npm run native, so it
 * never uploads with older rules. cli/test/native-sync.test.ts keeps the two equal.
 */
export const NATIVE_VERSION = '2.28.2';

let found: string | undefined;

/** sf's native program for this machine (npm run native), if it is there and current. */
export function nativeCheck(): string | undefined {
  if (found) return found;
  const bin = nativeBin('sf-check');
  // Milliseconds, but for the first start of a new file, which macOS checks first: on a busy machine that took over 10 s.
  const r = bin ? spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 60_000 }) : undefined;
  return (found = r?.status === 0 && r.stdout.trim() === NATIVE_VERSION ? bin : undefined);
}

/**
 * What to do when the native program is missing or out of date. An npm package has no Rust sources, so on a
 * system it brings no program for (TARGETS in cli/native/get.mjs), only a clone helps.
 */
export function needsNative(target = `${process.platform}-${process.arch}`, sources = existsSync(path.join(PACKAGE_ROOT, 'cli', 'native', 'src'))): string {
  if (sources || ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'].includes(target)) {
    return `This needs sf's native program for this machine (missing or out of date). Run: npm --prefix "${PACKAGE_ROOT}" run native`;
  }
  return `sf has no native program for this machine (${target}), only for macOS and Linux on arm64 and x64, and Windows on x64. To build one, install Rust (https://rustup.rs) and set sf up from a clone: https://github.com/l-ndr/session-foundry#install`;
}

export const NEEDS_NATIVE = needsNative();

/**
 * The runner file: what the check starts when there is work, the program and
 * then its arguments, one a line. The upload runs natively and hands over to
 * Node (named here) only for what needs Node.
 */
export function runnerLines(bin = nativeCheck()!): string[] {
  const work = script('work-main.js');
  return [bin, '--sync', sfStateDir(), `--node=${nodePath()}`, `--work=${work}`, ...WORK_NODE_FLAGS.map((f) => `--node-flag=${f}`)];
}

/** What installing the service writes, for the check to start. */
export const runnerFile = () => path.join(sfStateDir(), 'runner');

/**
 * What is wrong with the Node the service starts, if anything. It keeps the one
 * it was installed with, which can be older than the terminal's, or gone.
 */
export function serviceNode(): string | undefined {
  const node = /^--node=(.+)$/m.exec(readOr(runnerFile()))?.[1];
  if (!node) return undefined;
  const r = spawnSync(node, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) return `its Node doesn't start (${node})`;
  const version = r.stdout.trim().replace(/^v/, '');
  return oldNode(version) && `it runs on Node ${version}, and sf needs 22 or newer`;
}

/*
 * Every process the service starts inherits its scheduling class: the hosted
 * sessions, Claude background sessions, Codex app-servers, and the builds and
 * test suites they run. So the service must run at the priority of a program
 * the user opened, never in a background class. In macOS launchd's Background
 * type (band 4, CPU and disk throttled) they run around 10x slower than the
 * same work in a terminal; Task Scheduler's default priority, 7, is below
 * normal too. The per-minute check is tiny, so it costs nothing to run it at
 * normal priority.
 * cli/test/daemon.test.ts checks the files, and cli/native/try-service.mjs asks each
 * real scheduler what it applied (serviceThrottle).
 */

/** Task Scheduler's normal priority class (its default, 7, is below normal). */
const TASK_PRIORITY = 5;

/**
 * The launchd agent. Interactive is the type with no resource limits, the one
 * apps and so terminal shells get; Standard, like leaving the key out, still
 * throttles CPU and disk lightly (launchd.plist(5)).
 */
export function launchdPlist(command: string[], logFile: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${command.map((c) => `<string>${xml(c)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>SF_SERVICE</key><string>1</string><key>PATH</key><string>${xml(process.env.PATH ?? '')}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${CHECK_EVERY_MS / 1000}</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`;
}

/** A word of a systemd command line, taken as it is written: no escapes, `%h` or `${NAME}` in it. */
const systemdWord = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

/**
 * The systemd service the timer starts: no Nice, CPU or IO scheduling keys, so it runs like a login shell.
 * The agents' own servers and background sessions go on after the run that started them, so systemd stops
 * only the run (KillMode=process) and not, as it would, everything it left. The run passes a stop on to
 * the work (pass_stop_to in check.rs). A shell becomes it, since systemd refuses a program with a quote in its path.
 */
export function systemdService(command: string[], logFile: string): string {
  return `[Unit]
Description=Session Foundry sync
After=network-online.target

[Service]
Type=oneshot
KillMode=process
Environment=SF_SERVICE=1 "PATH=${(process.env.PATH ?? '').replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"
ExecStart=/bin/sh -c ${['exec "$0" "$@"', ...command].map(systemdWord).join(' ')}
StandardOutput=append:${logFile.replace(/%/g, '%%')}
StandardError=inherit
`;
}

/**
 * What the installed scheduler does to the priority of what it starts, if it
 * slows it down; undefined when it doesn't, or when it can't be told.
 */
export function serviceThrottle(): string | undefined {
  const ask = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000 });
    return r.status === 0 ? r.stdout : '';
  };
  if (process.platform === 'darwin') {
    const uid = process.getuid?.() ?? 0;
    const type = /spawn type = (\w+)/.exec(ask('launchctl', ['print', `gui/${uid}/${LABEL}`]))?.[1];
    return type && type !== 'interactive' ? `launchd starts it as "${type}", which throttles every session sf starts` : undefined;
  }
  if (process.platform === 'linux') {
    const out = ask('systemctl', ['--user', 'show', 'session-foundry.service', '-p', 'Nice', '-p', 'CPUSchedulingPolicy']);
    const nice = Number(/^Nice=(-?\d+)/m.exec(out)?.[1] ?? 0);
    const policy = Number(/^CPUSchedulingPolicy=(\d+)/m.exec(out)?.[1] ?? 0);
    if (nice > 0) return `systemd starts it with Nice=${nice}, which slows every session sf starts`;
    if (policy === 3 || policy === 5) return `systemd starts it with the ${policy === 3 ? 'batch' : 'idle'} CPU policy, which slows every session sf starts`;
    return undefined;
  }
  if (process.platform === 'win32') {
    const out = ask('schtasks', ['/Query', '/TN', 'SessionFoundry', '/XML']);
    if (!out) return undefined;
    const priority = Number(/<Priority>(\d+)<\/Priority>/.exec(out)?.[1] ?? 7);
    return priority > 6 ? `Task Scheduler starts it at priority ${priority} (below normal), which slows every session sf starts` : undefined;
  }
  return undefined;
}

/** A Task Scheduler task. Written out because schtasks' own options leave tasks off on battery power. */
export function windowsTask(command: string, args: string): string {
  // From the next minute on, in local time, the form Task Scheduler wants.
  const t = new Date(Date.now() + CHECK_EVERY_MS);
  const start = new Date(t.getTime() - t.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <StartBoundary>${start}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>${TASK_PRIORITY}</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xml(command)}</Command><Arguments>${xml(args)}</Arguments></Exec></Actions>
</Task>
`;
}

function xml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function systemdUnit(kind: 'service' | 'timer'): string {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config'), 'systemd', 'user', `session-foundry.${kind}`);
}

/** Writes down what the check starts when there is work. */
function writeRunner(native: string) {
  makeStateDir();
  writeFileSync(runnerFile(), runnerLines(native).join('\n') + '\n', { mode: 0o600 });
}

/** This machine has no scheduler that sf can use. */
class NoScheduler extends Error {}

/** `sf sync on`: through the system's scheduler, or where there is none in this process, until it is stopped. Resolves with the exit code. */
export async function syncOn(): Promise<number> {
  const say = (s?: string) => s && process.stdout.write(`${s}\n`);
  try {
    say(installService());
    say(oldNode());
    if (!loadProvider()?.machineId) say('Nothing uploads until this machine is signed in: sf login');
    return 0;
  } catch (err) {
    if (!(err instanceof NoScheduler)) throw err;
    say('This machine has no scheduler sf can use, so sync keeps running here. Ctrl-C ends it.');
    return runDaemon();
  }
}

/**
 * The same checks in a process that stays open, for machines
 * without a scheduler sf can use (containers, for example). The native program
 * runs the check every minute itself (sf-check --loop).
 */
function runDaemon(): Promise<number> {
  const native = nativeCheck();
  if (!native) throw new Error(NEEDS_NATIVE);
  writeRunner(native);
  const logFile = path.join(sfStateDir(), 'daemon.log');
  process.stdout.write(`Logs: ${logFile}\n`);
  const log = openSync(logFile, 'a', 0o600);
  const child = spawn(native, ['--loop', sfStateDir()], { stdio: ['ignore', log, log], env: { ...process.env, SF_SERVICE: '1' } });
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => child.kill(sig));
  return new Promise((resolve) => child.on('close', (code) => resolve(code ?? 0)));
}

const UNCHANGED = 'Background sync is set up already; nothing changed.';

function readOr(file: string, encoding: BufferEncoding = 'utf8'): string {
  try {
    return readFileSync(file, encoding);
  } catch {
    return '';
  }
}

/**
 * With SF_INSTALL_IF_CHANGED (sf upgrade): true when the service's files are
 * already what this install would write, and it runs. Reloading the service ends the run in
 * progress, with any session it hosts and the update that asked, for nothing.
 */
function unchanged(files: [string, string][], encoding: BufferEncoding = 'utf8'): boolean {
  if (process.env.SF_INSTALL_IF_CHANGED !== '1') return false;
  return files.every(([f, text]) => readOr(f, encoding) === text) && serviceStatus().running;
}

export function installService(): string {
  const native = nativeCheck();
  if (!native) throw new Error(NEEDS_NATIVE);
  const logFile = path.join(sfStateDir(), 'daemon.log');
  writeRunner(native);
  // The scheduler creates the log with the default, readable-by-all mode; one that exists keeps its own.
  closeSync(openSync(logFile, 'a', 0o600));
  if (process.platform !== 'win32') chmodSync(logFile, 0o600);
  const command = [native, sfStateDir()];
  if (process.platform === 'darwin') {
    const plist = path.join(homeDir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    mkdirSync(path.dirname(plist), { recursive: true });
    const text = launchdPlist(command, logFile);
    if (unchanged([[plist, text]])) return UNCHANGED;
    writeFileSync(plist, text);
    spawnSync('launchctl', ['unload', plist], { stdio: 'ignore' });
    const r = spawnSync('launchctl', ['load', '-w', plist], { encoding: 'utf8' });
    if (r.status !== 0) {
      rmSync(plist, { force: true }); // so the next sf upgrade tries again
      throw new Error(`launchctl load failed: ${r.stderr}`);
    }
    return `Installed launchd agent ${plist}. It checks every minute and exits. Logs: ${logFile}`;
  }
  if (process.platform === 'linux') {
    const unit = systemdUnit('service');
    mkdirSync(path.dirname(unit), { recursive: true });
    const service = systemdService(command, logFile);
    const timer = `[Unit]
Description=Session Foundry sync, every minute

[Timer]
OnActiveSec=1s
OnUnitInactiveSec=${CHECK_EVERY_MS / 1000}s
AccuracySec=15s

[Install]
WantedBy=timers.target
`;
    if (unchanged([[unit, service], [systemdUnit('timer'), timer]])) return UNCHANGED;
    const before = existsSync(unit);
    writeFileSync(unit, service);
    writeFileSync(systemdUnit('timer'), timer);
    const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
    if (reload.error || reload.status !== 0) {
      const why = "systemctl --user isn't available here, so nothing starts sf every minute. Run sf sync on and leave it running";
      if (process.env.SF_INSTALL_IF_CHANGED === '1') return why; // an sf upgrade: that is how it runs here already
      // One set up earlier may only be out of reach from here (su, cron).
      if (before) throw new Error("systemctl --user can't be reached from here. Run this in a terminal you are signed in to on this machine.");
      for (const kind of ['service', 'timer'] as const) rmSync(systemdUnit(kind), { force: true });
      throw new NoScheduler(why);
    }
    const r = spawnSync('systemctl', ['--user', 'enable', '--now', 'session-foundry.timer'], { encoding: 'utf8' });
    if (r.status !== 0) {
      rmSync(systemdUnit('timer'), { force: true }); // so the next sf upgrade tries again
      throw new Error(`systemctl enable failed: ${r.stderr}`);
    }
    return (
      `Installed systemd user timer ${systemdUnit('timer')}. It checks every minute and exits. Logs: ${logFile}\n` +
      `On a server, also run "loginctl enable-linger $USER" so it keeps running when you're logged out.`
    );
  }
  if (process.platform === 'win32') {
    // Kept after it is registered, to tell whether the next install changes anything.
    const file = path.join(sfStateDir(), 'task.xml');
    const task = '\ufeff' + windowsTask(native, `"${sfStateDir()}"`);
    if (unchanged([[file, task]], 'utf16le')) return UNCHANGED;
    // Task Scheduler reads UTF-16.
    writeFileSync(file, task, 'utf16le');
    spawnSync('schtasks', ['/End', '/TN', 'SessionFoundry'], { stdio: 'ignore' }); // a run still on would keep the new one from starting
    const r = spawnSync('schtasks', ['/Create', '/F', '/TN', 'SessionFoundry', '/XML', file], { encoding: 'utf8' });
    if (r.status !== 0) {
      rmSync(file, { force: true }); // so the next sf upgrade tries again
      throw new Error(`schtasks failed: ${r.stderr || r.stdout}`);
    }
    spawnSync('schtasks', ['/Run', '/TN', 'SessionFoundry'], { stdio: 'ignore' });
    return `Installed scheduled task "SessionFoundry". It checks every minute and exits. Logs: ${logFile}`;
  }
  throw new NoScheduler(`sf can't use this system's scheduler (${process.platform}). Run sf sync on and leave it running`);
}

export function uninstallService(): string {
  const said = removeService();
  rmSync(checkedFile(), { force: true }); // the last check says it runs, for minutes yet (serviceStatus)
  return said;
}

function removeService(): string {
  // It says that the service is set up here, and sf upgrade sets up again what is.
  rmSync(runnerFile(), { force: true });
  if (process.platform === 'darwin') {
    const plist = path.join(homeDir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    spawnSync('launchctl', ['unload', '-w', plist], { stdio: 'ignore' });
    rmSync(plist, { force: true });
    return 'Removed the launchd agent.';
  }
  if (process.platform === 'linux') {
    for (const kind of ['timer', 'service'] as const) {
      spawnSync('systemctl', ['--user', 'disable', '--now', `session-foundry.${kind}`], { stdio: 'ignore' });
      rmSync(systemdUnit(kind), { force: true });
    }
    return 'Removed the systemd user timer.';
  }
  if (process.platform === 'win32') {
    spawnSync('schtasks', ['/End', '/TN', 'SessionFoundry'], { stdio: 'ignore' });
    spawnSync('schtasks', ['/Delete', '/F', '/TN', 'SessionFoundry'], { stdio: 'ignore' });
    rmSync(path.join(sfStateDir(), 'task.xml'), { force: true });
    return 'Removed the scheduled task.';
  }
  return 'Nothing to remove.';
}
