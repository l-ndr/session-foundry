//! The check that the system's scheduler starts every minute: is there
//! anything for sf to do? It only compares file dates. When there is work it
//! starts what the runner file names (this program with --sync, see work.rs).
//! work.rs writes the schedule file read here (write_schedule).
//!
//!   sf-check <state folder>              run one check
//!   sf-check --due|--look|--peek|--progress <state folder> <ms>
//!                                        print yes or no (--due: or beat): is that due then? (tests)
//!   sf-check --hook <state folder> <node> <hook-main.js> <claude|codex> <event>
//!                                        sf's hooks on every tool call; see hook() below
//!   sf-check --loop <state folder>       the check every minute, for sf sync on where there is no scheduler
//!   sf-check --wait <state folder> <node> <hook-main.js>
//!                                        Claude Code's waiting hook (sf remote on); see wait() below

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Uploads while there is activity; the work itself writes when each run is next due.
pub const WORK_EVERY_MS: f64 = 5.0 * 60_000.0;
/// The heartbeat: one small update of last_seen (check.ts BEAT_EVERY_MS, for readers).
pub const BEAT_EVERY_MS: f64 = 5.0 * 60_000.0;
/// How far active sessions are goes up at most this often, a little under the check's minute.
pub const PROGRESS_EVERY_MS: f64 = 55_000.0;
/// How often a machine with remote control on asks whether commands wait.
pub const PEEK_EVERY_MS: f64 = 60_000.0;
/// A first message no session took for this long is lost (terminal.ts START_LOST_MS).
const START_LOST_MS: f64 = 2.0 * 60_000.0;
/// A terminal session whose hooks ran this recently has its commands looked for every minute.
pub const LOOK_WITHIN_MS: f64 = 10.0 * 60_000.0;

#[derive(Default)]
struct Schedule {
    since: f64,
    soon: f64,
    late: f64,
    beat: f64,
    peek: f64,
    progress: f64,
    config: Vec<PathBuf>,
    roots: Vec<(u32, PathBuf)>,
}

fn read_schedule(state: &Path) -> Option<Schedule> {
    let text = fs::read_to_string(state.join("schedule")).ok()?;
    let mut s = Schedule::default();
    for line in text.lines() {
        let mut it = line.splitn(3, '\t');
        let (key, a, b) = (it.next().unwrap_or(""), it.next().unwrap_or(""), it.next().unwrap_or(""));
        match key {
            "since" => s.since = a.parse().unwrap_or(0.0),
            "soon" => s.soon = a.parse().unwrap_or(0.0),
            "late" => s.late = a.parse().unwrap_or(0.0),
            "beat" => s.beat = a.parse().unwrap_or(0.0),
            "peek" => s.peek = a.parse().unwrap_or(0.0),
            "progress" => s.progress = a.parse().unwrap_or(0.0),
            "config" => s.config.push(PathBuf::from(a)),
            "root" => s.roots.push((a.parse().unwrap_or(0), PathBuf::from(b))),
            _ => {}
        }
    }
    Some(s)
}

fn ms(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

fn newer(file: &Path, since: f64) -> bool {
    modified_ms(file) > since
}

fn any_newer(dir: &Path, depth: u32, since: f64) -> bool {
    let Ok(entries) = fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            return depth > 1 && any_newer(&e.path(), depth - 1, since);
        }
        e.file_name().to_string_lossy().ends_with(".jsonl") && newer(&e.path(), since)
    })
}

#[derive(PartialEq)]
enum Due {
    Work,
    Beat,
}

fn is_due(state: &Path, now: f64) -> Option<Due> {
    let Some(s) = read_schedule(state) else { return Some(Due::Work) };
    if now >= s.late {
        return Some(Due::Work);
    }
    // The clock was set back, or the file is damaged.
    if s.soon > now + 2.0 * WORK_EVERY_MS {
        return Some(Due::Work);
    }
    if s.config.iter().any(|f| newer(f, s.since)) {
        return Some(Due::Work);
    }
    if now >= s.soon && s.roots.iter().any(|(depth, dir)| any_newer(dir, *depth, s.since)) {
        return Some(Due::Work);
    }
    // A beat of 0 (not signed in) means no heartbeat.
    if s.beat > 0.0 && (now >= s.beat || s.beat > now + 2.0 * BEAT_EVERY_MS) {
        return Some(Due::Beat);
    }
    None
}

/// A transcript changed since how far sessions are was last sent (progress.rs). Once the next
/// upload is due, is_due looks at the same files, and that work sends it too: not looked at twice.
fn progress_is_due(state: &Path, now: f64) -> bool {
    read_schedule(state).is_some_and(|s| s.progress > 0.0 && now >= s.progress + PROGRESS_EVERY_MS && now < s.soon && s.roots.iter().any(|(depth, dir)| any_newer(dir, *depth, s.progress)))
}

/// A file's date, 0 when it isn't there.
pub fn modified_ms(file: &Path) -> f64 {
    fs::metadata(file).and_then(|m| m.modified()).map_or(0.0, ms)
}

/// A program to start. On Windows this one has no console, so a program that wants one
/// (node, powershell) would open a window each time without this.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

fn names(dir: &Path) -> Vec<String> {
    fs::read_dir(dir).map_or(vec![], |d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
}

/// Look for remote commands between uploads, for sessions open in a terminal
/// with sf's hooks (cli/src/remote/terminal.ts has the folders).
fn look_is_due(state: &Path, now: f64) -> bool {
    left_behind(state) || open_terminals(state).iter().any(|n| newer(&state.join("terminals").join(n), now - LOOK_WITHIN_MS))
}

/// Sessions open in a terminal: their presence files, but for those a crash left behind
/// (openInTerminal in terminal.ts, with its times).
fn open_terminals(state: &Path) -> Vec<String> {
    let dir = state.join("terminals");
    let now = ms(SystemTime::now());
    names(&dir).into_iter().filter(|n| !n.contains('.') && now - modified_ms(&dir.join(n)) < if n.starts_with("claude-") { 300_000.0 } else { 86_400_000.0 }).collect()
}

/// Something only Node can pass on: a reply in the outbox, messages for a session that
/// closed, sessions that went on in their agent's own server while sf was away
/// (detached.json, cli/src/remote/service.ts), which Node follows again at once,
/// messages it held while someone was attached (held.json), or answers to commands that
/// the provider has not taken yet (unsent.json).
pub fn left_behind(state: &Path) -> bool {
    if names(&state.join("outbox")).iter().any(|n| n.ends_with(".json")) || ["detached.json", "held.json", "unsent.json"].iter().any(|f| state.join(f).exists()) {
        return true;
    }
    let open = open_terminals(state);
    let inbox = state.join("inbox");
    let lost = ms(SystemTime::now()) - START_LOST_MS;
    names(&inbox).iter().any(|n| stranded(n, &open) || (n.starts_with("start-") && !n.contains('.') && (1.0..lost).contains(&modified_ms(&inbox.join(n)))))
}

/// Messages for a session that closed before its hooks took them (terminal.ts
/// strandedInboxes). `start-<token>` is the first message of a background
/// session still starting, which its own prompt hook takes: not one to look for,
/// until it is so old (START_LOST_MS) that Node tells its sender it was never read.
fn stranded(name: &str, open: &[String]) -> bool {
    !name.contains('.') && !name.starts_with("start-") && !open.iter().any(|o| o == name)
}

/// Time to wait for commands again: the work joins the live updates (listen.rs) and stays,
/// or, where it can't, asks the provider once with one small request.
fn peek_is_due(state: &Path, now: f64) -> bool {
    read_schedule(state).is_some_and(|s| s.peek > 0.0 && (now >= s.peek || s.peek > now + 2.0 * PEEK_EVERY_MS))
}

/// Starts the work as `sf sync on` wrote it in the runner file: the program, then
/// its arguments, one a line. On Windows its output goes to a log.
/// With `beat` it asks for the heartbeat alone (SF_BEAT=1), which reads no transcripts,
/// with `progress` for how far active sessions are (SF_PROGRESS=1),
/// with `look` for commands alone (SF_LOOK=1), and with `peek` to ask whether any wait (SF_PEEK=1).
fn start_work(state: &Path, beat: bool, progress: bool, look: bool, peek: bool) -> std::io::Result<()> {
    private(state)?;
    private(&state.join("runner"))?;
    let text = fs::read_to_string(state.join("runner"))?;
    let mut lines = text.lines();
    let mut cmd = command(lines.next().unwrap_or(""));
    cmd.args(lines);
    if beat {
        cmd.env("SF_BEAT", "1");
    }
    if progress {
        cmd.env("SF_PROGRESS", "1");
    }
    if look {
        cmd.env("SF_LOOK", "1");
    }
    if peek {
        cmd.env("SF_PEEK", "1");
    }
    cmd.env_remove("SF_LISTENING");
    run(cmd, state)
}

/// The runner file names the program this starts, so neither it nor its folder
/// may be writable by anyone else; sf creates both that way.
#[cfg(unix)]
fn private(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if fs::metadata(p)?.permissions().mode() & 0o022 != 0 {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, format!("{} is writable by others; run sf sync on", p.display())));
    }
    Ok(())
}

#[cfg(windows)]
fn private(_p: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Becomes the work, so the scheduler sees one program, and stopping it stops the work.
#[cfg(unix)]
fn run(mut cmd: Command, _state: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    Err(cmd.exec())
}

/// Waits for it, so the scheduler doesn't start a second one meanwhile.
#[cfg(windows)]
fn run(mut cmd: Command, state: &Path) -> std::io::Result<()> {
    let log = fs::OpenOptions::new().create(true).append(true).open(state.join("daemon.log"))?;
    cmd.stdout(log.try_clone()?).stderr(log);
    cmd.status().map(|_| ())
}

/// A stop meant for this run (SIGTERM, SIGINT) goes to `child` as well: the scheduler stops the one program it
/// started (KillMode=process in daemon.ts) and the work must end with it, whichever process does it.
#[cfg(unix)]
pub fn pass_stop_to(child: Option<&std::process::Child>) {
    use std::sync::atomic::{AtomicI32, Ordering::SeqCst};
    static CHILD: AtomicI32 = AtomicI32::new(0);
    extern "C" fn stopped(signal: libc::c_int) {
        let child = CHILD.load(SeqCst);
        // SAFETY: kill, signal and raise may be called in a signal handler. This run then ends as it would have.
        unsafe {
            if child > 0 {
                libc::kill(child, signal);
            }
            libc::signal(signal, libc::SIG_DFL);
            libc::raise(signal);
        }
    }
    if CHILD.swap(child.map_or(0, |c| c.id() as i32), SeqCst) == 0 && child.is_some() {
        for signal in [libc::SIGTERM, libc::SIGINT] {
            // SAFETY: the handler only does what a handler may.
            unsafe { libc::signal(signal, stopped as *const () as libc::sighandler_t) };
        }
    }
}

/// Task Scheduler ends the whole tree of what it started.
#[cfg(windows)]
pub fn pass_stop_to(_child: Option<&std::process::Child>) {}

/// The string value of `"key":"..."` in one line of JSON, for a session id (no escapes in those).
fn json_str<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let at = text.find(&format!("\"{key}\""))? + key.len() + 2;
    let rest = text[at..].trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    Some(&rest[..rest.find('"')?])
}

/// The session a hook is about, as sf names its files; empty when the input names none.
fn session_id(input: &str) -> String {
    json_str(input, "session_id").unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect()
}

fn squeezed(file: &Path) -> Option<String> {
    fs::read_to_string(file).ok().map(|t| t.chars().filter(|c| !c.is_whitespace()).collect())
}

/// Remote control on, and either messages to terminals allowed or a session sf started itself, as runHook decides.
fn consented(policy: &str, owned: bool) -> bool {
    policy.contains("\"enabled\":true") && (owned || policy.contains("\"terminals\":true"))
}

/// Claude Code's waiting hook, the same as `wait` in cli/src/remote/hook.ts but
/// without Node, so an open session costs a megabyte or two instead of ~45 MB.
/// It runs in the background (asyncRewake) while the session is open; when the
/// session is idle and a message is in its inbox, it hands over to Node's hook
/// (`wake`), which takes the message, and passes on its stderr and exit code:
/// 2 wakes the session with the message.
fn wait(state: &Path, node: &str, script: &str) -> ExitCode {
    const POLL: Duration = Duration::from_secs(1);
    const SETTLE: Duration = Duration::from_millis(1500);
    const TOUCH: Duration = Duration::from_secs(60);
    const MAX: Duration = Duration::from_secs(23 * 3600);
    let var = |k: &str| std::env::var(k).ok();
    // Hosted by sf itself, or a run that ends with its turn (claude -p waits for this hook to end). Nobody
    // attends a background session (claude --bg) either, but it stays open: its entrypoint is cli, not sdk-cli.
    let owned = var("SF_OWNED").as_deref() == Some("1");
    if var("SF_HOSTED").as_deref() == Some("1") || (!owned && var("CLAUDE_CODE_SESSION_ATTENDED").as_deref() == Some("0") && var("CLAUDE_CODE_ENTRYPOINT").as_deref() != Some("cli")) {
        return ExitCode::SUCCESS;
    }
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let id = session_id(&input);
    let policy = squeezed(&state.join("remote.json")).unwrap_or_default();
    if id.is_empty() || !consented(&policy, owned) {
        return ExitCode::SUCCESS;
    }
    let key = format!("claude-{id}");
    let presence = state.join("terminals").join(&key);
    let inbox = state.join("inbox").join(&key);
    let mine = state.join("terminals").join(format!("{key}.waiter"));
    let me = format!("{}-{}", std::process::id(), ms(SystemTime::now()));
    if fs::write(&mine, &me).is_err() {
        return ExitCode::SUCCESS;
    }
    #[cfg(unix)]
    let parent = std::os::unix::process::parent_id();
    let start = Instant::now();
    let mut touched = Instant::now();
    let mut idle_since: Option<Instant> = None;
    while start.elapsed() < MAX {
        // Closed (the end hook removed it), or a newer waiter took over.
        let Some(p) = squeezed(&presence) else { return ExitCode::SUCCESS };
        if fs::read_to_string(&mine).ok().as_deref() != Some(me.as_str()) {
            return ExitCode::SUCCESS;
        }
        // Claude Code is gone and the system took us over.
        #[cfg(unix)]
        if std::os::unix::process::parent_id() != parent {
            return ExitCode::SUCCESS;
        }
        idle_since = if p.contains("\"state\":\"idle\"") { idle_since.or(Some(Instant::now())) } else { None };
        if idle_since.is_some_and(|t| t.elapsed() >= SETTLE) && inbox.exists() {
            if let Some(code) = wake(node, script, state, &input) {
                return code;
            }
        }
        if touched.elapsed() >= TOUCH {
            touch(&presence);
            touched = Instant::now();
        }
        std::thread::sleep(POLL);
    }
    ExitCode::SUCCESS
}

/// The hooks that run on every tool call (sf remote on), without Node: the same
/// as runHook in cli/src/remote/hook.ts while no message waits, which is nearly
/// always. Node starts in ~40 ms and ~40 MB, twice for every tool call; this
/// takes a few milliseconds. When there is something to say (a message waits,
/// a reply goes back, the session ends) it hands the same input over to Node's
/// hook, which does that and answers the agent.
fn hook(state: &Path, node: &str, script: &str, agent: &str, event: &str) -> ExitCode {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let node_hook = || -> ExitCode {
        let Ok(mut child) = command(node).arg(script).arg(agent).arg(event).arg(state).stdin(Stdio::piped()).spawn() else {
            return ExitCode::SUCCESS;
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes());
        }
        // stdout and stderr are the agent's own, so Node answers it directly.
        child.wait().ok().and_then(|s| s.code()).map_or(ExitCode::SUCCESS, |c| ExitCode::from(c as u8))
    };
    // A session sf hosts itself gets its messages directly.
    if std::env::var("SF_HOSTED").as_deref() == Ok("1") {
        return ExitCode::SUCCESS;
    }
    let id = session_id(&input);
    if id.is_empty() {
        return ExitCode::SUCCESS;
    }
    // Ending tells the sender and clears up; once a session, so Node does it.
    if event == "end" {
        return node_hook();
    }
    let owned = std::env::var("SF_OWNED").as_deref() == Ok("1");
    let policy = squeezed(&state.join("remote.json")).unwrap_or_default();
    if !consented(&policy, owned) {
        return ExitCode::SUCCESS;
    }
    let key = format!("{}-{id}", agent.chars().filter(|c| c.is_ascii_lowercase()).collect::<String>());
    let kept = |what: &str| state.join("terminals").join(format!("{key}.{what}")).exists();
    // A message sf started or resumed a background session with, named in the prompt: Node takes it.
    // In a session sf started or resumed itself, Node also reports each turn's end and what it waits on
    // (a scheduled wake-up, say), without which sf would close it as quiet.
    if (event == "prompt" && input.contains("[sf ")) || (event == "stop" && kept("sf")) || (owned && (event == "stop" || event == "notify")) {
        return node_hook();
    }
    if event == "notify" {
        return ExitCode::SUCCESS;
    }
    // When a session sf started or resumed last did something: without it, one opened again with claude attach
    // still counts as quiet since long ago, and sf stops it at once (closeIdle in service.ts).
    touch(&state.join("terminals").join(format!("{key}.sf")));
    let inbox = state.join("inbox").join(&key);
    // Before a step only a message sent with --now is taken; at the start none is.
    let mail = match event {
        "start" => false,
        "pre" => fs::read_to_string(&inbox).is_ok_and(|t| t.contains("\"now\":true")),
        _ => inbox.exists(),
    };
    let presence = state.join("terminals").join(&key);
    let was = squeezed(&presence);
    let reply_to = was.as_deref().and_then(|p| json_str(p, "replyTo")).map(String::from);
    // A reply goes back to whoever sent the last message.
    if mail || (event == "stop" && reply_to.is_some()) {
        return node_hook();
    }
    let state_now = if event == "start" || event == "stop" { "idle" } else { "working" };
    let same = was.as_deref().is_some_and(|p| p.contains(&format!("\"state\":\"{state_now}\"")));
    if same && event != "stop" {
        touch(&presence);
        return ExitCode::SUCCESS;
    }
    // A background task woke up. Let the hook preserve the command ids
    // alongside replyTo so its final answer reaches the original senders.
    if reply_to.is_some() {
        return node_hook();
    }
    let text = format!("{{\"state\":\"{state_now}\"}}");
    let _ = write_with_folder(&presence, &text);
    ExitCode::SUCCESS
}

/// Dates a file now, if it is there.
fn touch(file: &Path) {
    let _ = fs::OpenOptions::new().write(true).open(file).and_then(|f| f.set_modified(SystemTime::now()));
}

/// Writes a file and makes its folder, for this user only.
fn write_with_folder(file: &Path, text: &str) -> std::io::Result<()> {
    let dir = file.parent().unwrap_or(Path::new("."));
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir)?;
    crate::paths::write_private(file, text.as_bytes())
}

/// Node's hook takes the messages; its exit code 2 and stderr wake the session. None: nothing was taken.
fn wake(node: &str, script: &str, state: &Path, input: &str) -> Option<ExitCode> {
    let mut child = command(node).arg(script).arg("claude").arg("wake").arg(state).stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let _ = child.stdin.take()?.write_all(input.as_bytes());
    let out = child.wait_with_output().ok()?;
    if out.status.code() != Some(2) {
        return None;
    }
    let _ = std::io::stderr().write_all(&out.stderr);
    Some(ExitCode::from(2))
}

fn usage() -> ExitCode {
    eprintln!("usage: sf-check <state folder>");
    ExitCode::FAILURE
}

/// The check and the hooks; main.rs sends everything else to the upload.
pub fn main(args: Vec<std::ffi::OsString>) -> ExitCode {
    if let [what, state, now] = &args[..] {
        let (state, now) = (Path::new(state), now.to_string_lossy().parse().unwrap_or(0.0));
        let yes = |due: bool| if due { "yes" } else { "no" };
        println!(
            "{}",
            match what.to_string_lossy().as_ref() {
                "--due" if is_due(state, now) == Some(Due::Beat) => "beat",
                "--due" => yes(is_due(state, now).is_some()),
                "--look" => yes(look_is_due(state, now)),
                "--peek" => yes(peek_is_due(state, now)),
                "--progress" => yes(progress_is_due(state, now)),
                _ => return usage(),
            }
        );
        return ExitCode::SUCCESS;
    }
    if args.len() == 6 && args[0] == "--hook" {
        let s = |i: usize| args[i].to_string_lossy().into_owned();
        return hook(Path::new(&args[1]), &s(2), &s(3), &s(4), &s(5));
    }
    // sf sync on, where there is no scheduler sf can use: the same checks from a process that stays.
    if args.len() == 2 && args[0] == "--loop" {
        let me = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("sf-check"));
        loop {
            match Command::new(&me).arg(&args[1]).spawn() {
                Ok(mut child) => {
                    pass_stop_to(Some(&child));
                    let _ = child.wait();
                    pass_stop_to(None);
                }
                Err(err) => eprintln!("could not run the check: {err}"),
            }
            std::thread::sleep(Duration::from_secs(60));
        }
    }
    if args.len() == 4 && args[0] == "--wait" {
        return wait(Path::new(&args[1]), &args[2].to_string_lossy(), &args[3].to_string_lossy());
    }
    let [state] = &args[..] else { return usage() };
    let state = Path::new(state);
    // Its date is how sf doctor knows that checks run.
    // Not empty: Windows leaves the date alone when an empty file stays empty.
    let now = ms(SystemTime::now());
    let _ = fs::write(state.join("checked"), format!("{now:.0}"));
    let due = is_due(state, now);
    // The whole work looks for commands anyway, and so does a run waiting for
    // them through live updates (listen.rs), which starts this check itself.
    let listening = std::env::var_os("SF_LISTENING").is_some_and(|v| v == "1");
    let look = !listening && due != Some(Due::Work) && look_is_due(state, now);
    let peek = !listening && due != Some(Due::Work) && !look && peek_is_due(state, now);
    let progress = due != Some(Due::Work) && progress_is_due(state, now);
    if due.is_some() || progress || look || peek {
        if let Err(err) = start_work(state, due == Some(Due::Beat), progress, look, peek) {
            eprintln!("could not start sf: {err}");
            return ExitCode::FAILURE;
        }
    }
    ExitCode::SUCCESS
}
