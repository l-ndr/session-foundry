//! Add-ons (sf addons, docs/addons.md): programs that read what is no coding agent's, such as WhatsApp's
//! chats, and print it as sessions. This starts each one that is added, reads what it prints, and keeps every
//! session as a transcript in sf's state folder, which the upload then takes like an agent's. So an add-on
//! needs to know nothing of redaction, uploads or the database, and can't do them wrong.
//!
//!   <state folder>/addons.json             each add-on's name and folder (cli/src/addons.ts writes it)
//!   <state folder>/addons/<name>/data/     the add-on's own; removed.json there has the ids sf rm took away
//!   <state folder>/addons/<name>/sessions/ the transcripts, one <id>.jsonl a session
//!   <state folder>/addons/<name>/problem   why the last run failed, for sf doctor
//!
//! A transcript is made anew each time and only added to where what it had is unchanged. Otherwise it is
//! replaced, with a new generation ("g") on every line, so the upload sees by the end of the file that it must
//! read all of it again. What is older than the first message an add-on prints stays: it may have less than before.

use crate::agents::{Agent, Said, SessionInfo};
use crate::js::{one_line, str_of};
use crate::paths;
use crate::store::Account;
use serde_json::{json, Value};
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// The add-on standard this sf speaks (docs/addons.md).
const STANDARD: u64 = 1;
/// An add-on that prints nothing for this long is stopped: a question macOS asks about another app's files
/// holds it until someone answers.
const QUIET: Duration = Duration::from_secs(60);

/// sf's Node, for add-ons that are scripts: from the schedule, or from the sf that started this program.
static NODE: OnceLock<String> = OnceLock::new();

pub fn use_node(node: Option<&str>) {
    if let Some(n) = node {
        let _ = NODE.set(n.into());
    }
}

/// isSource in cli/src/model.ts.
fn is_name(s: &str) -> bool {
    s.len() <= 30 && s.starts_with(|c: char| c.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The agent a name stands for where it is no coding agent's. There are only ever a few, so each is kept for good.
pub fn agent(name: &str) -> Option<Agent> {
    static NAMES: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());
    is_name(name).then_some(())?;
    let mut names = NAMES.lock().unwrap_or_else(|e| e.into_inner());
    let known = names.iter().copied().find(|n| *n == name);
    Some(Agent::Addon(known.unwrap_or_else(|| {
        let n: &'static str = Box::leak(name.to_string().into_boxed_str());
        names.push(n);
        n
    })))
}

fn added() -> Vec<(String, PathBuf)> {
    paths::read_state("addons.json").iter().filter(|(k, _)| is_name(k)).filter_map(|(k, v)| Some((k.clone(), PathBuf::from(v.as_str()?)))).collect()
}

pub fn any() -> bool {
    !added().is_empty()
}

fn home(name: &str) -> PathBuf {
    paths::state("addons").join(name)
}

/// Every folder of transcripts, also of an add-on that is gone: its sessions stay until sf rm.
pub fn accounts() -> Vec<Account> {
    let mut names: Vec<String> = std::fs::read_dir(paths::state("addons")).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    names.iter().filter_map(|n| {
        let dir = home(n).join("sessions");
        Some(Account { agent: agent(n).filter(|_| paths::is_dir(&dir))?, name: "default".into(), dir, removed: false })
    }).collect()
}

/// A time in UTC as sf writes them, to the millisecond, so that they sort as text.
fn utc(at: &str) -> Option<String> {
    let (day, rest) = at.strip_suffix('Z')?.split_once('T')?;
    let (time, part) = rest.split_once('.').unwrap_or((rest, "0"));
    let shaped = |s: &str, like: &str| s.len() == like.len() && s.bytes().zip(like.bytes()).all(|(b, l)| if l == b'0' { b.is_ascii_digit() } else { b == l });
    let sound = shaped(day, "0000-00-00") && ("01".."13").contains(&&day[5..7]) && ("01".."32").contains(&&day[8..])
        && shaped(time, "00:00:00") && &time[..2] < "24" && &time[3..5] < "60" && &time[6..] < "61";
    (sound && !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())).then(|| format!("{day}T{time}.{:0<3}Z", &part[..part.len().min(3)]))
}

struct Message {
    role: &'static str,
    at: String,
    text: String,
}

/// A session an add-on is printing.
struct Session {
    id: String,
    title: Option<String>,
    cwd: Option<String>,
    messages: Vec<Message>,
}

/// One line of what an add-on prints: a session begins, or a message of the one that began last. Gives back a session that ended.
fn take(line: &str, now: &mut Option<Session>) -> Result<Option<Session>, String> {
    let v: Value = serde_json::from_str(line).map_err(|_| "is no JSON")?;
    if let Some(id) = v.get("session") {
        // It names a file.
        let id = id.as_str().filter(|s| (1..=100).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
            .ok_or("has a session id that is not 1 to 100 letters, digits, - or _")?;
        let title = str_of(&v, "title").map(|t| one_line(t, crate::agents::RAW_TEXT)).filter(|t| !t.is_empty());
        let next = Session { id: id.into(), title, cwd: str_of(&v, "cwd").map(String::from), messages: vec![] };
        return Ok(now.replace(next));
    }
    let s = now.as_mut().ok_or("comes before any session")?;
    let role = match str_of(&v, "role") {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return Err("has a role that is neither user nor assistant".into()),
    };
    let at = str_of(&v, "at").and_then(utc).ok_or("has no time (at) like 2026-01-31T09:00:00Z, in UTC")?;
    let text = str_of(&v, "text").map(str::trim).filter(|t| !t.is_empty()).ok_or("has no text")?;
    if s.messages.last().is_some_and(|m| m.at > at) {
        return Err("is older than the message before it".into());
    }
    s.messages.push(Message { role, at, text: text.into() });
    Ok(None)
}

/// The transcript: `old` is what the file has now. None when that is right as it is.
fn transcript(old: &str, s: &Session) -> Option<String> {
    let since = &s.messages.first()?.at;
    let had: Vec<Value> = old.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let g = had.first().map_or(0, |h| h["g"].as_u64().unwrap_or(0));
    let kept: Vec<&Value> = had.iter().filter(|l| l["type"] == "message" && str_of(l, "timestamp").is_some_and(|t| t < since.as_str())).collect();
    let make = |g: u64| {
        let mut out = json!({ "type": "session", "g": g, "title": s.title, "cwd": s.cwd }).to_string() + "\n";
        let mut turn = 0;
        let mut last = "assistant";
        let mut add = |role: &'static str, text: &str, at: &str| {
            // sf_messages has one of each side a turn, the person's first.
            if role == "user" || last == "assistant" {
                turn += 1;
            }
            last = role;
            out += &(json!({ "type": "message", "g": g, "turn": turn, "role": role, "text": text, "timestamp": at }).to_string() + "\n");
        };
        for l in &kept {
            add(if l["role"] == "user" { "user" } else { "assistant" }, str_of(l, "text").unwrap_or(""), str_of(l, "timestamp").unwrap_or(""));
        }
        for m in &s.messages {
            add(m.role, &m.text, &m.at);
        }
        out
    };
    let next = make(g);
    if next == old {
        return None;
    }
    Some(if next.starts_with(old) { next } else { make(g + 1) })
}

fn keep(dir: &Path, removed: &[Value], s: &Session) -> Result<(), String> {
    if removed.iter().any(|r| r == s.id.as_str()) {
        return Ok(());
    }
    let file = dir.join(format!("{}.jsonl", s.id));
    let old = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    transcript(&old, s).map_or(Ok(()), |t| paths::write_private(&file, t.as_bytes()).map_err(|e| e.to_string()))
}

/// The add-on's program with `--sessions`, as docs/addons.md says it is started.
fn program(name: &str, folder: &Path) -> Result<std::process::Command, String> {
    let manifest = std::fs::read_to_string(folder.join("sf-addon.json")).map_err(|e| format!("could not read sf-addon.json in {}: {e}", folder.display()))?;
    let m: Value = serde_json::from_str(&manifest).map_err(|e| format!("sf-addon.json is no JSON: {e}"))?;
    if m["standard"].as_u64() != Some(STANDARD) {
        return Err("it was made for another version of sf. Run sf upgrade, or get the add-on's newest version".into());
    }
    let run = folder.join(str_of(&m, "run").ok_or("sf-addon.json names no program (run)")?);
    let script = run.extension().is_some_and(|x| x == "js" || x == "mjs");
    let mut cmd = if script {
        let node = NODE.get().cloned().or_else(|| std::env::var("SF_NODE").ok()).ok_or("sf doesn't know where Node is. Run sf sync on")?;
        let mut c = crate::check::command(node);
        c.arg(run);
        c
    } else {
        crate::check::command(run)
    };
    cmd.arg("--sessions").env("SF_ADDON_DIR", home(name).join("data"));
    Ok(cmd)
}

/// What the web app shows an add-on's sessions with, if it brings a sound one. The shape of an SVG path and nothing
/// else, since it is someone else's and goes into a web page. ICON in cli/src/addons.ts is the same, and says what is wrong.
pub fn icon(name: &str) -> Option<String> {
    let (_, folder) = added().into_iter().find(|(n, _)| n == name)?;
    let m: Value = serde_json::from_str(&std::fs::read_to_string(folder.join("sf-addon.json")).ok()?).ok()?;
    str_of(&m, "icon").filter(|d| is_icon(d)).map(String::from)
}

fn is_icon(d: &str) -> bool {
    (2..=2000).contains(&d.len()) && d.starts_with(['M', 'm']) && d.bytes().all(|b| b.is_ascii_digit() || b"MmZzLlHhVvCcSsQqTtAaEe+-., ".contains(&b))
}

fn private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Runs one add-on and keeps what it prints. A session is kept once all of it is there: the next one began, or the
/// add-on ended well.
fn read(name: &str, folder: &Path) -> Result<(), String> {
    let mut cmd = program(name, folder)?;
    let (sessions, data) = (home(name).join("sessions"), home(name).join("data"));
    private_dir(&sessions)?;
    private_dir(&data)?;
    let removed: Vec<Value> = std::fs::read_to_string(data.join("removed.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("could not start it: {e}"))?;
    let (out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(out).lines() {
            let bad = line.is_err();
            if tx.send(line.map_err(|e| e.to_string())).is_err() || bad {
                break;
            }
        }
    });
    let (said, says) = channel();
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = err.read_to_end(&mut text);
        let _ = said.send(String::from_utf8_lossy(&text).into_owned());
    });
    let mut now = None;
    let mut n = 0;
    let mut problem = None;
    let read = loop {
        crate::work::moving();
        match rx.recv_timeout(QUIET) {
            Err(RecvTimeoutError::Disconnected) => break Ok(()),
            Err(RecvTimeoutError::Timeout) => {
                break Err(format!("it printed nothing for a minute, so sf stopped it{}",
                    if cfg!(target_os = "macos") { ". If it reads another app's files, give sf-check Full Disk Access (System Settings > Privacy & Security)" } else { "" }))
            }
            Ok(Err(e)) => break Err(e),
            Ok(Ok(line)) => {
                n += 1;
                if line.trim().is_empty() {
                    continue;
                }
                if let Some(p) = serde_json::from_str::<Value>(&line).ok().as_ref().and_then(|v| str_of(v, "problem")) {
                    problem = Some(one_line(p, 400));
                    continue;
                }
                match take(&line, &mut now) {
                    Ok(None) => {}
                    Ok(Some(done)) => {
                        if let Err(e) = keep(&sessions, &removed, &done) {
                            break Err(e);
                        }
                    }
                    Err(e) => break Err(format!("line {n} of what it printed {e}")),
                }
            }
        }
    };
    if read.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return read;
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        // Not for ever: something it started may still hold its stderr.
        let text = says.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
        let why = text.lines().rev().map(str::trim).find(|l| !l.is_empty()).map(|l| one_line(l, 400));
        return Err(why.unwrap_or_else(|| format!("it ended with {status}")));
    }
    now.map_or(Ok(()), |s| keep(&sessions, &removed, &s))?;
    problem.map_or(Ok(()), Err)
}

/// Before sessions are listed for an upload: what is new in every add-on, or in the one `only` names. One that
/// fails stops nothing else. `log`: say so, once and not at every run; without it stdout is for the caller's answer.
pub fn refresh(only: Option<&str>, log: bool) {
    let all: Vec<_> = added().into_iter().filter(|(n, _)| only.is_none_or(|o| o == n)).collect();
    if all.is_empty() {
        return;
    }
    paths::make_state_dir();
    // sf in a terminal and the background work can come at once; the other one is doing it.
    let Some(_lock) = crate::work::Lock::take("addons.lock") else { return };
    for (name, folder) in all {
        let file = home(&name).join("problem");
        match read(&name, &folder) {
            Ok(()) => drop(std::fs::remove_file(file)),
            Err(e) => {
                if std::fs::read_to_string(&file).ok().as_deref() != Some(&e) {
                    if log {
                        crate::work::log(&format!("{name}: {e}"));
                    }
                    let _ = private_dir(&home(&name)).map(|()| paths::write_private(&file, e.as_bytes()));
                }
            }
        }
    }
}

// ---- the transcripts, as agents.rs reads an agent's ----

pub fn files(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect();
    out.sort();
    out
}

pub fn info(agent: Agent, file: &Path, account: &str) -> Option<SessionInfo> {
    let text = std::fs::read_to_string(file).ok()?;
    let mut lines = text.lines();
    let head: Value = serde_json::from_str(lines.next()?).ok()?;
    let first: Value = serde_json::from_str(lines.next()?).ok()?;
    let last: Value = text.lines().last().and_then(|l| serde_json::from_str(l).ok())?;
    Some(SessionInfo {
        agent: Some(agent),
        native_id: file.file_stem()?.to_str()?.into(),
        account: account.into(),
        path: file.to_string_lossy().into_owned(),
        title: str_of(&head, "title").map(String::from),
        cwd: str_of(&head, "cwd").map(String::from),
        created_at: str_of(&first, "timestamp").map(String::from),
        updated_at: str_of(&last, "timestamp")?.into(),
        last_message: str_of(&last, "text").map(|t| one_line(t.lines().last().unwrap_or(""), crate::agents::RAW_TEXT)),
        size_bytes: text.len() as u64,
        ..SessionInfo::default()
    })
}

pub fn said(line: &Value) -> Option<Said> {
    (line["type"] == "message").then_some(())?;
    let role = if line["role"] == "user" { "user" } else { "assistant" };
    Some(Said { role, text: str_of(line, "text")?.into(), ts: line.get("timestamp").cloned() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(messages: &[(&'static str, &str, &str)]) -> Session {
        let mut now = None;
        take(r#"{"session":"a","title":"Ana"}"#, &mut now).unwrap();
        for (role, at, text) in messages {
            take(&json!({ "role": role, "at": at, "text": text }).to_string(), &mut now).unwrap();
        }
        now.unwrap()
    }
    const A: (&str, &str, &str) = ("assistant", "2026-01-01T09:00:00Z", "a");
    const B: (&str, &str, &str) = ("user", "2026-01-01T09:01:00Z", "b");

    #[test]
    fn each_side_has_one_message_a_turn() {
        let t = transcript("", &of(&[A, ("assistant", "2026-01-01T09:00:30Z", "a2"), B, ("assistant", "2026-01-01T09:02:00Z", "c"), ("user", "2026-01-01T09:03:00Z", "d"), ("user", "2026-01-01T09:04:00Z", "e")])).unwrap();
        let turns: Vec<_> = t.lines().skip(1).map(|l| { let v: Value = serde_json::from_str(l).unwrap(); (v["turn"].as_u64().unwrap(), v["role"] == "user") }).collect();
        assert_eq!(turns, [(1, false), (2, false), (3, true), (3, false), (4, true), (5, true)]);
    }

    #[test]
    fn a_transcript_grows_and_is_replaced_after_a_change() {
        let one = transcript("", &of(&[A, B])).unwrap();
        assert!(transcript(&one, &of(&[A, B])).is_none());
        let two = transcript(&one, &of(&[A, B, ("assistant", "2026-01-01T09:02:00.5Z", "c")])).unwrap();
        assert!(two.starts_with(&one) && two.contains("09:02:00.500Z"));
        let three = transcript(&two, &of(&[("assistant", A.1, "edited"), B])).unwrap();
        assert!(three.lines().all(|l| l.contains("\"g\":1")) && !three.contains("\"a\""));
        // One that prints only what is new: the rest stays.
        let four = transcript(&three, &of(&[("assistant", "2026-01-02T09:00:00Z", "new")])).unwrap();
        assert!(four.starts_with(&three) && four.contains("new"));
        assert!(transcript(&four, &of(&[])).is_none());
    }

    #[test]
    fn an_icon_is_the_shape_of_a_path_and_nothing_else() {
        assert!(is_icon("M5 27l1.8-6A11 11 0 1 1 11 25.4z"));
        for bad in ["", "M", "5 27", "M0 0\"/><script>", "M0 0 url(x)", "<svg/>", &format!("M{}", "1".repeat(2000))] {
            assert!(!is_icon(bad), "{bad}");
        }
    }

    #[test]
    fn a_line_that_is_not_the_standard_says_what_is_wrong() {
        let wrong = |line: &str| take(line, &mut Some(of(&[B]))).err().unwrap_or_default();
        assert!(take(r#"{"role":"user","at":"2026-01-01T09:00:00Z","text":"x"}"#, &mut None).is_err());
        for (line, why) in [
            ("hello", "no JSON"), (r#"{"role":"user","at":"2026-13-01T09:02:00Z","text":"x"}"#, "no time"), (r#"{"session":"../x"}"#, "session id"), (r#"{"role":"system"}"#, "role"), (r#"{"role":"user","at":"yesterday","text":"x"}"#, "no time"),
            (r#"{"role":"user","at":"2026-01-01T09:02:00Z","text":" "}"#, "no text"), (r#"{"role":"user","at":"2026-01-01T09:00:00Z","text":"x"}"#, "older"),
        ] {
            assert!(wrong(line).contains(why), "{line}: {}", wrong(line));
        }
    }
}
