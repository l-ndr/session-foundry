import type { Check } from '../doctor.js';
import { stripControl } from '../util.js';
import { remoteStatus } from '../remote/switch.js';
import { backend } from './credstore.js';
import { connect } from './connect.js';
import { serviceStatus } from './daemon.js';
import { missing, REQUIRED } from '../../../api/groups.js';
import { installedProviders } from '../provider-setup.js';
import { providerUpdate } from '../update.js';
import { signInEnded } from './api.js';
import { loadProvider, setupCommand } from './provider.js';

/** What `sf doctor` says of sync from this machine alone. `ended`: the provider no longer takes the sign-in saved here (cloudStatus). */
export function syncStatus(ended = false): Check[] {
  return [...signedIn(ended), ...installedProviders().map((p) => ({ ok: true, label: `Set up a provider with ${stripControl(`${p.package} ${p.version} (${p.integrity}), from ${p.from}`)}` }))];
}

function signedIn(ended: boolean): Check[] {
  const cfg = loadProvider();
  if (!cfg) return [{ ok: false, label: 'Sync with your other machines: not set up', fix: 'Run sf trust machine on a machine that is set up: it shows a code and the sf login command. First machine: sf login sessionfoundry.ai, or sf setup for a provider of your own.', who: 'user', optional: true }];
  const checks: Check[] = [{ ok: true, label: `Signed in to ${new URL(cfg.address).hostname}` }];
  const conn = connect();
  checks.push(
    ended
      ? { ok: false, label: "This machine's sign-in has ended", fix: 'Run: sf login', who: 'user' }
      : conn
        ? { ok: true, label: `Signed in as ${cfg.email ?? 'you'} on machine "${cfg.machineName}", remote control key loaded` }
        : { ok: false, label: 'Not signed in on this machine', fix: 'Run: sf login', who: 'user' },
  );
  const b = backend();
  checks.push(
    b === 'file'
      ? { ok: true, label: 'Secrets are kept in a file only you can read (no OS credential store found)' }
      : { ok: true, label: `Secrets are kept in the OS credential store (${b})` },
  );
  if (conn) {
    const { enabled, start, terminals, missingHooks, skill } = remoteStatus();
    const all = start && terminals && !missingHooks.length && skill;
    checks.push({
      ok: all,
      label: all ? 'Remote control: on' : enabled ? 'Remote control: on, but not for everything (starting sessions, those open in a terminal, or your agents here)' : 'Remote control: off',
      fix: "Run: sf remote on (your other machines can then start and message sessions here, those open in a terminal too, and your agents here can run sf for you; it adds sf's skill and hooks to Claude Code and Codex)",
      who: 'user',
      optional: true,
    });
  }
  const svc = serviceStatus();
  const fix = svc.stuck ? `Run: kill ${svc.stuck}` : 'Run: sf sync on';
  checks.push(svc.running ? { ok: true, label: `Background sync: ${svc.detail}` } : { ok: false, label: `Background sync: ${svc.detail}`, fix, who: 'agent' });
  return checks;
}

/** What the provider itself says for `sf doctor`; nothing when not signed in, undefined when it no longer takes this sign-in. */
export async function cloudStatus(): Promise<Check[] | undefined> {
  const conn = connect();
  const checks: Check[] = [];
  if (!conn) return checks;
  const { host } = conn.api;
  try {
    const from = performance.now();
    const about = await conn.api.about();
    const { provider, version, operations } = about;
    checks.push({ ok: true, label: `${host} answers in ${Math.round(performance.now() - from)} ms (${stripControl(provider)} ${stripControl(version)})` });
    const lacks = missing(operations);
    // A group that is left out whole is the provider's choice; one it has in part is an older version of it.
    const without = lacks.filter((l) => l.none).map((l) => l.group);
    if (without.length) checks.push({ ok: true, label: `${host} has no ${without.join(', ')}` });
    const [{ machines: [me] }, { warnings }] = await Promise.all([
      conn.api.call('machines', { ids: [conn.cfg.machineId], fields: ['revoked_at'] }),
      operations.includes('doctor') ? conn.api.call('doctor', {}) : { warnings: [] },
    ]);
    checks.push(
      me && !me.revoked_at
        ? { ok: true, label: 'This machine is registered, and its sign-in works' }
        : { ok: false, label: me ? 'This machine was revoked' : 'The provider does not know this machine', fix: 'Run sf login to register it again.', who: 'user' },
    );
    const old = lacks.length > without.length || REQUIRED.some((o) => !operations.includes(o));
    const update = await providerUpdate(about);
    if (update) checks.push({ ok: false, ...update, who: 'user' });
    else if (old) checks.push({ ok: false, label: `${host} is older than this sf`, fix: about.package ? `Run ${setupCommand(about.package)} in a terminal, on one machine` : 'Whoever runs it has to update it.', who: 'user' });
    for (const w of warnings) checks.push({ ok: false, label: stripControl(w), who: 'user' });
  } catch (err) {
    if (signInEnded(err)) return undefined;
    const { message } = err as Error;
    checks.push({ ok: false, label: message.startsWith(host) ? message : `${host}: ${message}`, fix: 'Check the network, or run sf login.', who: 'user' });
  }
  return checks;
}
