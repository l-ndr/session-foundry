//! work.ts for the scheduled run: upload what changed, write down when to run
//! next, and exit. Hosting sessions for other machines stays in Node: when
//! a command waits, or the hourly account report is due, this hands over to Node.

use crate::agents::iso;
use crate::catalog::list_all;
use crate::engine::{push, PushOptions};
use crate::paths::{self, write_private};
use crate::progress;
use crate::store::{config_file, get_secret, list_accounts, load_project, policy_file};
use crate::api::{Api, Error};
use serde_json::json;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::check::{BEAT_EVERY_MS, PEEK_EVERY_MS, WORK_EVERY_MS};

const IDLE_EVERY_MS: f64 = 3_600_000.0;
const ADDONS_EVERY_MS: f64 = 1_800_000.0;
const PART_MS: u128 = 60_000;
/// The contract's most for one request.
const SESSIONS_AT_ONCE: usize = 50;
/// Parts in a row in which every session failed, before an upload gives up for now.
const STUCK_PARTS: usize = 5;
/// A run that has sent nothing and started no session for this long is stuck: it stops.
const STALL_MS: u64 = 10 * 60_000;
/// How often a run that goes on dates its locks.
const DATE_EVERY_MS: u64 = 30_000;

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

pub fn log(s: &str) {
    println!("{} {s}", iso(now_ms()));
}

fn status(state: &str) {
    let text = json!({ "pid": std::process::id(), "at": iso(now_ms()), "state": state }).to_string();
    let _ = std::fs::write(paths::state("daemon.json"), text);
}

fn mark_checked() {
    let _ = std::fs::write(paths::state("checked"), format!("{}", now_ms() as u64));
}

/// engine.ts lock(): one process at a time, by a file holding the pid. The number of a run that was
/// killed can belong to another program by now, so a run dates its locks while it goes on (`moving`).
pub struct Lock(PathBuf);

/// The locks this run holds, or its parent for it.
static HELD: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

fn held() -> std::sync::MutexGuard<'static, Vec<PathBuf>> {
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

impl Lock {
    pub fn take(name: &str) -> Option<Lock> {
        let file = paths::state(name);
        paths::make_state_dir();
        for tries in 0..2 {
            let mut o = std::fs::OpenOptions::new();
            o.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
            match o.open(&file) {
                Ok(mut f) => {
                    let lock = Lock(file);
                    std::io::Write::write_all(&mut f, std::process::id().to_string().as_bytes()).ok()?;
                    held().push(lock.0.clone());
                    return Some(lock);
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return None,
            }
            let pid: u32 = std::fs::read_to_string(&file).ok()?.trim().parse().unwrap_or(0);
            // Creation and writing the PID are separate. Give the writer time
            // to finish before treating an empty file as an abandoned lock.
            let modified = crate::agents::mtime_ms(&std::fs::metadata(&file).ok()?);
            let age = now_ms() - modified;
            let busy = if pid == 0 {
                age < 60_000.0
            } else {
                // After a restart the same number can belong to some other program.
                age < STALL_MS as f64 && boot_ms().is_none_or(|b| modified > b) && alive(pid)
            };
            if tries > 0 || busy {
                return None;
            }
            // Left behind by a run that was killed. Moved aside first, which only one of two that
            // saw it can do: if the other was quicker, this is its new lock, and goes back.
            let aside = paths::state(&format!("{name}.{}", std::process::id()));
            std::fs::rename(&file, &aside).ok()?;
            if std::fs::read_to_string(&aside).ok()?.trim().parse().unwrap_or(0) != pid {
                let _ = std::fs::rename(&aside, &file);
                return None;
            }
            let _ = std::fs::remove_file(&aside);
        }
        None
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        held().retain(|f| *f != self.0);
        // Another's by now, if this run stood still for so long that it counted as gone.
        if std::fs::read_to_string(&self.0).is_ok_and(|t| t.is_empty() || t.trim() == std::process::id().to_string()) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn boot_ms() -> Option<f64> {
    if cfg!(target_os = "linux") {
        let up: f64 = std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse().ok()?;
        return Some(now_ms() - up * 1000.0);
    }
    if cfg!(target_os = "macos") {
        // { sec = 1734282000, usec = 0 } Sun Dec 15 ...
        let out = std::process::Command::new("sysctl").args(["-n", "kern.boottime"]).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let sec: f64 = text.split("sec = ").nth(1)?.split(',').next()?.trim().parse().ok()?;
        return Some(sec * 1000.0);
    }
    None
}

// Minimal Linux images may have no standalone kill program. Signal zero
// only checks existence and permission. Only ESRCH proves the owner is gone.
#[cfg(unix)]
pub fn alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH))
}

#[cfg(windows)]
pub fn alive(pid: u32) -> bool {
    let out = crate::check::command("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output();
    out.map_or(true, |o| !o.status.success() || String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
}

/// Writes the schedule check.rs reads. `beat` is 0 when signed out: there is no one to tell;
/// `progress` is when how far sessions are was last sent; it and `peek` are 0 when the machine is not signed in with the content key.
fn write_schedule(since: f64, soon: f64, late: f64, beat: f64, peek: f64, progress: f64) {
    let mut lines = vec![
        format!("since\t{}", since as u64),
        format!("soon\t{}", soon as u64),
        format!("late\t{}", late as u64),
        format!("beat\t{}", beat as u64),
        format!("peek\t{}", peek as u64),
        format!("progress\t{}", progress as u64),
    ];
    let accounts = list_accounts();
    // A rename only touches the agent's title file, not the transcript.
    let titles = accounts.iter().flat_map(|a| a.agent.title_files(&a.dir));
    for f in [config_file(), policy_file()].into_iter().chain(titles) {
        lines.push(format!("config\t{}", f.to_string_lossy()));
    }
    for a in accounts {
        for (dir, depth) in a.agent.roots(&a.dir) {
            lines.push(format!("root\t{depth}\t{}", dir.to_string_lossy()));
        }
    }
    let text = lines.into_iter().filter(|l| !l.contains('\n')).collect::<Vec<_>>().join("\n") + "\n";
    let _ = write_private(&paths::state("schedule"), text.as_bytes());
}

/// When the run last got anywhere: a request to the provider or the next session.
static PROGRESS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn moving() {
    static DATED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    use std::sync::atomic::Ordering::Relaxed;
    let now = now_ms() as u64;
    PROGRESS.store(now, Relaxed);
    if now.abs_diff(DATED.load(Relaxed)) >= DATE_EVERY_MS {
        DATED.store(now, Relaxed);
        for f in held().iter() {
            let _ = std::fs::OpenOptions::new().write(true).open(f).and_then(|f| f.set_modified(SystemTime::now()));
        }
    }
}

/// Stops the run if it stops moving. launchd doesn't start a job again while it
/// runs, so one stuck run would stop the uploads, the heartbeat and remote
/// commands until a restart. Its locks hold a pid that is gone, so the next run
/// takes them. Handing over to Node (exec) ends this watch with the rest.
fn watch() {
    moving();
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(30));
        let idle = (now_ms() as u64).saturating_sub(PROGRESS.load(std::sync::atomic::Ordering::Relaxed));
        if idle >= STALL_MS {
            log(&format!("no progress for {} minutes, so this run stops; the next check starts a new one", idle / 60_000));
            status("error: a run got stuck and was stopped; see the log");
            std::process::exit(1);
        }
    });
}

pub struct Handoff {
    pub node: Option<String>,
    pub script: Option<String>,
    pub flags: Vec<String>,
}

/// work.lock, unless sf's Node work started this run while it hosts sessions
/// (SF_UNDER_NODE=1): it holds the lock and waits for this run, which then only
/// uploads and never hands over to another Node.
fn work_lock() -> Option<Option<Lock>> {
    if std::env::var("SF_UNDER_NODE").as_deref() == Ok("1") {
        held().push(paths::state("work.lock"));
        return Some(None);
    }
    Lock::take("work.lock").map(Some)
}

/// What came of telling the provider.
struct Told {
    /// Whether a command waits for this machine; None when nothing was asked.
    waiting: Result<Option<bool>, Error>,
    outcome: progress::Outcome,
}

/// The one call a quiet machine makes, `beat`: that it was `seen` and how busy it is, what its sessions are at,
/// and, in the answer, whether a command waits. No content key, and once only: the next minute asks again.
fn tell(api: &mut Api, machine: &str, seen: bool, look: Option<progress::Look>) -> Told {
    let mut waiting = Ok(None);
    // The heartbeat goes with the first of them, or alone.
    let changes = look.as_ref().map_or(&[][..], |l| &l.changes);
    let mut parts: Vec<&[serde_json::Value]> = changes.chunks(SESSIONS_AT_ONCE).collect();
    if seen && parts.is_empty() {
        parts.push(&[]);
    }
    for (i, part) in parts.into_iter().enumerate() {
        let mut body = json!({ "machine": machine, "progress": part });
        if seen && i == 0 {
            body["load"] = crate::load::measure();
        }
        waiting = api.once("beat", &body).map(|r| r["waiting"].as_bool());
        if waiting.is_err() {
            break;
        }
    }
    let sent = waiting.as_ref().map(|_| ()).map_err(|e| e.message.clone());
    Told { outcome: look.map_or(progress::Outcome::Done, |l| l.told(sent)), waiting }
}

/// Moves one time in the schedule on, leaving the rest.
/// No schedule: the next check runs the whole work, which writes one.
fn next_at(key: &str, at: f64) {
    let file = paths::state("schedule");
    if let Ok(text) = std::fs::read_to_string(&file) {
        let mut kept: String = text.lines().filter(|l| !l.starts_with(&format!("{key}\t"))).map(|l| format!("{l}\n")).collect();
        kept.push_str(&format!("{key}\t{}\n", at as u64));
        let _ = write_private(&file, kept.as_bytes());
    }
}

/// Asks whether a command waits for this machine, unless `waiting` says so already, and starts Node to run it
/// only if one does. It reads no transcripts and needs no content key, so a quiet machine answers within about a
/// minute without anything staying in memory.
pub fn peek(h: Handoff, waiting: Option<bool>) {
    next_at("peek", now_ms() + PEEK_EVERY_MS);
    let Some(project) = load_project().filter(|p| p.machine_id.is_some()) else { return };
    let ask = || Api::new(&project)?.once("beat", &json!({ "machine": project.machine_id })).map_err(|e| e.message);
    match waiting.map_or_else(|| ask().map(|r| r["waiting"] == true), Ok) {
        Ok(true) => exec(node_work(&h, true)),
        Ok(false) => {}
        Err(e) => log(&format!("remote: {e}")),
    }
}

pub fn run(handoff: Handoff) {
    paths::make_state_dir();
    crate::addons::use_node(handoff.node.as_deref());
    watch();
    // Set by the check when only the heartbeat is due, and (SF_LOOK) when only
    // commands for sessions open in a terminal are to be looked for, which Node does.
    // SF_PEEK when it is time to ask whether commands wait.
    let look = std::env::var("SF_LOOK").as_deref() == Ok("1");
    let peeking = std::env::var("SF_PEEK").as_deref() == Ok("1");
    let progressing = std::env::var("SF_PROGRESS").as_deref() == Ok("1");
    // A listener runs this check, and starts Node for commands itself.
    let listening = std::env::var("SF_LISTENING").as_deref() == Ok("1");
    let beating = std::env::var("SF_BEAT").as_deref() == Ok("1");
    for k in ["SF_LOOK", "SF_PEEK", "SF_LISTENING", "SF_PROGRESS", "SF_BEAT"] {
        std::env::remove_var(k);
    }
    let (mut waiting, mut ended) = (None, false);
    if beating || progressing {
        // A run that is on does the heartbeat itself.
        let lock = if beating { work_lock() } else { None };
        let seen = lock.is_some();
        let mut outcome = progress::Outcome::Done;
        if let Some(project) = load_project().filter(|p| p.machine_id.is_some() && (seen || progressing)) {
            let at = now_ms();
            // Between uploads the heartbeat reads transcripts only while a session is at work, to say so again
            // or that it no longer is.
            let sessions = if progressing || progress::any_at_work() { progress::look() } else { None };
            match Api::new(&project) {
                Err(e) => log(&format!("heartbeat: {e}")),
                Ok(mut api) => {
                    let told = tell(&mut api, project.machine_id.as_deref().unwrap_or_default(), seen, sessions);
                    outcome = told.outcome;
                    match told.waiting {
                        Ok(w) => waiting = w,
                        Err(e) if seen => log(&format!("heartbeat: {e}")),
                        Err(_) => {} // progress.rs says it, once
                    }
                    if progressing && outcome == progress::Outcome::Done {
                        next_at("progress", at);
                    }
                }
            }
        }
        if seen {
            next_at("beat", now_ms() + BEAT_EVERY_MS);
        }
        drop(lock);
        // A session that just began goes up now, so it shows as active within a minute or two, and so does a reply.
        ended = outcome == progress::Outcome::TurnEnded;
        if !look && !peeking && !ended && !(progressing && outcome == progress::Outcome::NewSession) {
            if waiting == Some(true) && !listening {
                peek(handoff, waiting);
            }
            return;
        }
    }
    // After a turn that ended, its reply goes up first (below); the next minute listens for commands.
    if (look || peeking) && !ended {
        // Wait for commands through live updates from now on; where it can't, listen
        // falls back to what was asked for once: Node's look, or one request (peek).
        return crate::listen::run(handoff, peeking, waiting);
    }
    let Some(lock) = work_lock() else {
        let pid = std::fs::read_to_string(paths::state("work.lock")).unwrap_or_default();
        return log(&format!("an earlier run (process {}) is still at it, so this one did nothing", pid.trim()));
    };
    let project = load_project().filter(|p| p.machine_id.is_some());
    let stored = project.as_ref().and_then(|_| get_secret("content-key"));
    let (Some(project), Some(stored)) = (project, stored) else {
        status("not signed in");
        write_schedule(now_ms(), now_ms() + WORK_EVERY_MS, now_ms() + IDLE_EVERY_MS, 0.0, 0.0, 0.0);
        return;
    };
    // A key that doesn't read must stop the upload: the machine signs in again.
    if !content_key_ok(&stored) {
        log("the saved content key is damaged, so nothing was uploaded; run sf login again");
        status("error: the saved content key is damaged; run sf login again");
        write_schedule(now_ms(), now_ms() + WORK_EVERY_MS, now_ms() + IDLE_EVERY_MS, 0.0, 0.0, 0.0);
        return;
    }
    // Every signed-in machine asks, remote control on or off: upgrades and
    // agent sign-ins from your other machines always reach it.
    let since = now_ms();
    let ok = match Api::new(&project) {
        Err(e) => {
            log(&format!("error: {e}"));
            status(&format!("error: {e}"));
            false
        }
        Ok(mut sb) => {
            let machine = project.machine_id.clone().unwrap_or_default();
            // Before the upload, which can take long after a while offline.
            let told = tell(&mut sb, &machine, true, progress::look());
            let new = told.outcome == progress::Outcome::NewSession;
            let done = match told.waiting.and_then(|_| upload(&mut sb, &project, &machine)) {
                Ok(ok) => ok,
                Err(e) => {
                    log(&format!("error: {e}"));
                    status(&format!("error: {e}"));
                    false
                }
            };
            if new {
                tell(&mut sb, &machine, false, progress::look());
            }
            done
        }
    };
    let soon = now_ms() + WORK_EVERY_MS;
    // Commands are looked for every minute (peek), so the work needn't come back sooner for them.
    // No file here changes when an add-on has something new, so with one it looks more often.
    let idle = if crate::addons::any() { ADDONS_EVERY_MS } else { IDLE_EVERY_MS };
    write_schedule(since, soon, if ok { now_ms() + idle } else { soon }, now_ms() + BEAT_EVERY_MS, now_ms() + PEEK_EVERY_MS, since);
    // A command that the look before a reply's upload was told of.
    if waiting == Some(true) && !listening {
        drop(lock);
        return peek(handoff, waiting);
    }
    // Node (~60 MB) only for what needs it: the hourly report of which accounts are
    // signed in. Commands come through peek, which starts Node itself when one waits.
    if lock.is_some() && report_due() {
        drop(lock);
        exec(node_work(&handoff, false));
    }
}

/// auth.ts reportIsDue, by dates alone: an hour since the last report, or an
/// account's login file changed since (signed in or out).
fn report_due() -> bool {
    let at = paths::read_state("accounts-reported.json").get("at").and_then(serde_json::Value::as_f64);
    let Some(at) = at else { return true };
    if now_ms() - at >= REPORT_EVERY_MS {
        return true;
    }
    list_accounts().iter().flat_map(|a| a.agent.credential_files(&a.dir)).any(|f| crate::check::modified_ms(&f) > at)
}

/// auth.ts REPORT_EVERY_MS.
const REPORT_EVERY_MS: f64 = 3_600_000.0;

/// Whether the stored content key is 32 bytes in base64. Uploads don't use it
/// (session content goes up readable), but remote control needs it, and a damaged
/// one means the machine must sign in again, as in connect.ts loadKeys.
pub fn content_key_ok(stored: &str) -> bool {
    use base64::Engine;
    matches!(base64::engine::general_purpose::STANDARD.decode(stored.trim()), Ok(b) if b.len() == 32)
}

fn upload(sb: &mut Api, p: &crate::store::Project, machine: &str) -> Result<bool, Error> {
    crate::addons::refresh(None, true);
    let full = PushOptions { budget_ms: Some(PART_MS), ..PushOptions::saved(p, machine) };
    let look = PushOptions { dry_run: true, ..PushOptions::saved(p, machine) };
    let (sessions, parts) = list_all(&list_accounts());
    let changed = push(sb, &sessions, &parts, &look)?;
    // Without your shell's variables, a secret set only there would go up unredacted.
    if changed.pending == 0 && changed.files == 0 {
        said_failures(&[]);
        status(&("up to date".to_string() + &held_note(changed.held.len())));
        return Ok(true);
    }
    if !crate::shellenv::load() {
        log("could not read your shell's environment, so nothing was uploaded this time (secrets set only there would not be redacted)");
        status("waiting: could not read your shell's environment; run sf sync in a terminal, or see the log");
        return Ok(false);
    }
    // One that fails isn't tried again in this run: failing slowly, it would use up every part.
    let mut failed: Vec<String> = Vec::new();
    let mut stuck = 0;
    // What fails each time is logged once, not every five minutes for good.
    let said = std::fs::read_to_string(failures_file()).unwrap_or_default();
    let mut failures: Vec<String> = Vec::new();
    loop {
        let (mut sessions, parts) = list_all(&list_accounts());
        sessions.retain(|e| !failed.contains(&e.path));
        let r = push(sb, &sessions, &parts, &full)?;
        if r.sessions > 0 {
            log(&format!("pushed {} lines from {} sessions{}", r.lines, r.sessions, if r.pending > 0 { format!(", {} to go", r.pending) } else { String::new() }));
        }
        if r.files > 0 {
            log(&format!("uploaded {} {} that sessions wrote", r.files, if r.files == 1 { "document" } else { "documents" }));
        }
        for (title, error) in &r.failed {
            let t: String = title.clone().unwrap_or_default().chars().take(50).collect();
            let failure = format!("could not upload \"{t}\": {}", crate::js::one_line(error, 300));
            if !said.lines().chain(failures.iter().map(String::as_str)).any(|s| s == failure) {
                log(&failure);
            }
            failures.push(failure);
        }
        let files_failed = r.failed.len() - r.failed_paths.len();
        failed.extend(r.failed_paths);
        stuck = if r.sessions > 0 { 0 } else { stuck + 1 };
        // Nothing went up for a while, so it isn't the sessions: the next run tries them all again.
        if r.pending == 0 || stuck >= STUCK_PARTS {
            said_failures(&failures);
            let n = failed.len() + files_failed;
            let done = if n == 0 { "up to date".to_string() } else { format!("{n} sessions could not be uploaded (see the log)") };
            status(&(done + &held_note(r.held.len())));
            return Ok(n == 0);
        }
        // A first upload can take hours, and the machine is on all that time.
        tell(sb, machine, true, None);
        mark_checked();
        status(&format!("importing, {} sessions to go", r.pending));
    }
}

/// What could not be uploaded the last time, as the log has it.
fn failures_file() -> PathBuf {
    paths::state("upload-failures")
}

fn said_failures(failures: &[String]) {
    let _ = if failures.is_empty() { std::fs::remove_file(failures_file()) } else { write_private(&failures_file(), failures.join("\n").as_bytes()) };
}

/// Shown in the status while large sessions' transcripts stay on this machine.
fn held_note(n: usize) -> String {
    match n {
        0 => String::new(),
        1 => "; 1 large session synced without the transcript (sf sync --dry-run names them)".into(),
        n => format!("; {n} large sessions synced without the transcript (sf sync --dry-run names them)"),
    }
}

/// sf's Node work, for what needs Node: the account report, and commands from
/// other machines. With `look` for commands alone (SF_LOOK): it runs those
/// waiting, hosts the sessions they start and passes messages to and from
/// sessions open in a terminal.
pub fn node_work(h: &Handoff, look: bool) -> Option<std::process::Command> {
    let (Some(node), Some(script)) = (&h.node, &h.script) else {
        log("this check doesn't know where Node is; run sf sync on");
        return None;
    };
    let mut cmd = crate::check::command(node);
    cmd.args(&h.flags).arg(script).env("SF_STATE_DIR", crate::paths::state_dir());
    if look {
        cmd.env("SF_LOOK", "1");
    }
    Some(cmd)
}

/// Becomes that command (unix), or runs it and waits.
pub fn exec(cmd: Option<std::process::Command>) {
    let Some(mut cmd) = cmd else { return };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        log(&format!("could not start sf's Node work: {err}"));
    }
    #[cfg(not(unix))]
    if let Err(err) = cmd.status() {
        log(&format!("could not start sf's Node work: {err}"));
    }
}

/// One upload now, for sf's Node code: `sf sync` in a terminal, or a session
/// sf hosts. The scheduled upload above is the same push; this is the only other way sessions go up.
///
///   sf-check --push [--dry-run] [--only=<path>]... <state folder>
///
/// Prints one JSON line on stdout: the result, or {"error"}; with
/// `--progress`, a JSON line on stderr before each session.
pub fn push_command(args: &[String]) -> std::process::ExitCode {
    let flag = |k: &str| args.iter().any(|a| a == k);
    let only: Vec<&str> = args.iter().filter_map(|a| a.strip_prefix("--only=")).collect();
    let reply = |v: serde_json::Value| {
        println!("{v}");
        std::process::ExitCode::SUCCESS
    };
    let Some(project) = load_project().filter(|p| p.machine_id.is_some()) else {
        return reply(json!({ "error": "Not signed in. Run sf login." }));
    };
    // Without your shell's variables, a secret set only there would go up unredacted.
    if !flag("--dry-run") && !crate::shellenv::load() {
        return reply(json!({ "error": "Could not read your login shell's variables, so nothing was uploaded: secrets set only there would not be redacted. Run sf sync in a terminal." }));
    }
    let machine = project.machine_id.clone().unwrap_or_default();
    let mut sb = match Api::new(&project) {
        Ok(sb) => sb,
        Err(e) => return reply(json!({ "error": e })),
    };
    crate::addons::refresh(None, false);
    let (entries, parts) = list_all(&list_accounts());
    let entries: Vec<_> = entries
        .into_iter()
        .filter(|e| only.is_empty() || only.contains(&e.path.as_str()))
        .collect();
    let show = |i: usize, n: usize, e: &crate::agents::SessionInfo| {
        eprintln!("{}", json!({ "i": i, "n": n, "agent": e.agent.map_or("claude", crate::agents::Agent::name), "account": e.account, "title": e.short_title() }));
    };
    let o = PushOptions {
        dry_run: flag("--dry-run"),
        progress: flag("--progress").then_some(&show as &dyn Fn(usize, usize, &crate::agents::SessionInfo)),
        ..PushOptions::saved(&project, &machine)
    };
    match push(&mut sb, &entries, &parts, &o) {
        Err(f) => reply(json!({ "error": f.message })),
        Ok(r) => reply(json!({
            "sessions": r.sessions,
            "lines": r.lines,
            "skipped": r.skipped,
            "pending": r.pending,
            "pendingBytes": r.pending_bytes,
            "held": r.held,
            "files": r.files,
            "failed": r.failed.iter().map(|(t, e)| json!({ "title": t, "error": e })).collect::<Vec<_>>(),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::content_key_ok;

    #[cfg(unix)]
    #[test]
    fn detects_live_and_exited_processes() {
        assert!(super::alive(std::process::id()));
        assert!(!super::alive(0));
        assert!(!super::alive(u32::MAX));
        let mut child = std::process::Command::new("/bin/sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!super::alive(pid));
    }

    /// A damaged key must stop the upload.
    #[test]
    fn damaged_content_key_is_an_error() {
        assert!(!content_key_ok("plain"));
        assert!(!content_key_ok(""));
        assert!(!content_key_ok("not base64!!"));
        assert!(!content_key_ok("AAAAAAAAAAAAAAAAAAAAAA==")); // 16 bytes
        assert!(content_key_ok("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=\n"));
    }
}
