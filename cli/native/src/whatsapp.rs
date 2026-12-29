//! WhatsApp chats as sessions (sf whatsapp). WhatsApp's Mac app keeps every chat in a plain SQLite
//! database; this reads it, read-only, and writes each chat the person chose to a transcript in sf's state
//! folder, which the upload then takes like an agent's. macOS brings `sqlite3`, so there is no crate for it.
//!
//! A chat has no turns of its own, and sf keeps one message of each side a turn (sf_messages, which search
//! looks in). So what one side wrote in a row is one message, until the other side writes, half an hour
//! passes or it gets long. The last one is written only once it can no longer grow.
//!
//! The file is made anew each time and only added to where what it had is unchanged. After an edit or a
//! deletion in WhatsApp it is replaced, with a new generation ("g") on every line, so the upload sees by the
//! end of the file that it must read all of it again. What is older than all WhatsApp has now stays:
//! an app linked again starts with less.

use crate::agents::{iso, Agent, Said, SessionInfo};
use crate::js::{len16, one_line, str_of};
use crate::paths;
use crate::store::Account;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

/// This long without a word ends a message.
const QUIET_MS: f64 = 30.0 * 60_000.0;
/// Under what sf_messages keeps whole (steps.rs MAX_MESSAGE).
const LONG: usize = 40_000;
/// A question macOS asks about the database's folder holds the read until someone answers.
const READ_FOR: Duration = Duration::from_secs(60);
/// Core Data counts seconds from 2001.
const EPOCH: f64 = 978_307_200.0;

pub struct Chat {
    /// The session's id: random, since WhatsApp's own is a phone number.
    pub id: String,
    pub jid: String,
    pub off: bool,
}

/// The chats chosen with sf whatsapp add (cli/src/whatsapp.ts writes the file).
fn chosen() -> Vec<Chat> {
    let saved = paths::read_state("whatsapp.json");
    saved.get("chats").and_then(Value::as_array).into_iter().flatten().filter_map(|c| {
        let id = str_of(c, "id")?;
        // It names a file.
        (id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(())?;
        Some(Chat { id: id.into(), jid: str_of(c, "jid")?.into(), off: c["off"] == true })
    }).collect()
}

pub fn on() -> bool {
    chosen().iter().any(|c| !c.off)
}

/// Where the transcripts are, as the one account WhatsApp has here; None before the first chat.
pub fn account() -> Option<Account> {
    let dir = paths::state("whatsapp");
    paths::is_dir(&dir).then(|| Account { agent: Agent::Whatsapp, name: "chats".into(), dir, removed: false })
}

fn database() -> Option<PathBuf> {
    // For the tests, on any system.
    if let Some(p) = std::env::var_os("SF_WHATSAPP_DB").filter(|p| !p.is_empty()) {
        return Some(p.into());
    }
    cfg!(target_os = "macos").then(|| paths::home().join("Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite"))
}

fn query(sql: &str) -> Result<Vec<Value>, String> {
    let db = database().ok_or("WhatsApp chats can be read only on a Mac")?;
    // -init: without the person's own ~/.sqliterc, which can change what is printed.
    let mut child = crate::check::command("sqlite3")
        .args(["-init", if cfg!(windows) { "NUL" } else { "/dev/null" }, "-batch", "-readonly", "-json", "-cmd", ".timeout 5000"])
        .arg(&db).arg(sql).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()
        .map_err(|e| format!("could not start sqlite3: {e}"))?;
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let read = out.read_to_end(&mut text);
        let mut said = String::new();
        let _ = err.read_to_string(&mut said);
        let _ = tx.send((read.is_ok(), text, said));
    });
    let Ok((read, text, said)) = rx.recv_timeout(READ_FOR) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("macOS did not let sf read WhatsApp's chats in time. Give sf-check Full Disk Access (System Settings > Privacy & Security)".into());
    };
    let ok = child.wait().is_ok_and(|s| s.success());
    if !ok || !read {
        let why = one_line(said.trim(), 200);
        return Err(if why.contains("no such column") || why.contains("no such table") {
            format!("WhatsApp changed how it keeps chats, and this sf can't read them: {why}. Run sf upgrade")
        } else if !db.exists() {
            "WhatsApp's Mac app has no chats here. Install it from whatsapp.com/download and link it to your phone".into()
        } else {
            format!("could not read WhatsApp's chats: {why}. In System Settings > Privacy & Security > Full Disk Access, allow sf-check, and your terminal for sf whatsapp")
        });
    }
    if text.iter().all(u8::is_ascii_whitespace) {
        return Ok(vec![]); // sqlite3 prints nothing at all for no rows
    }
    serde_json::from_slice(&text).map_err(|e| format!("could not read what sqlite3 printed: {e}"))
}

fn text(v: &Value, key: &str) -> String {
    str_of(v, key).unwrap_or("").trim().to_string()
}

/// People and groups, not broadcast lists and statuses.
fn chats() -> Result<Vec<Value>, String> {
    query("select s.ZCONTACTJID jid, s.ZPARTNERNAME name, s.ZSESSIONTYPE type, s.ZLASTMESSAGEDATE at, \
        (select count(*) from ZWAMESSAGE m where m.ZCHATSESSION = s.Z_PK) messages \
        from ZWACHATSESSION s where s.ZSESSIONTYPE in (0, 1) and s.ZCONTACTJID is not null order by s.ZLASTMESSAGEDATE desc")
}

/// What to call someone whose name isn't known: the end of the number, not all of it.
fn stranger(jid: &str) -> String {
    let n: Vec<char> = jid.split('@').next().unwrap_or("").chars().collect();
    format!("Someone (…{})", n[n.len().saturating_sub(4)..].iter().collect::<String>())
}

/// Names by WhatsApp's id: as in the person's contacts, else as they call themselves.
fn names(chats: &[Value]) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    for r in query("select ZJID jid, ZPUSHNAME name from ZWAPROFILEPUSHNAME where ZJID is not null")?.iter().chain(chats) {
        let name = one_line(&text(r, "name"), 80);
        if !name.is_empty() {
            out.insert(text(r, "jid"), name);
        }
    }
    Ok(out)
}

/// What a message says, or None for what is none (someone joined, a missed call, a deleted one).
fn body(kind: i64, text: String, caption: String) -> Option<String> {
    let mark = match kind {
        0 | 7 => return (!text.is_empty()).then_some(text),
        1 => "[photo]",
        2 => "[video]",
        3 => "[voice message]",
        4 => "[contact]",
        5 => "[location]",
        8 => "[document]",
        11 => "[GIF]",
        15 => "[sticker]",
        46 => "[poll]",
        6 | 10 | 14 => return None,
        _ => return (!text.is_empty()).then_some(text),
    };
    let said = if caption.is_empty() { text } else { caption };
    Some(if said.is_empty() { mark.into() } else { format!("{mark} {said}") })
}

struct Message {
    role: &'static str,
    at: f64,
    until: f64,
    text: String,
}

fn messages(rows: &[Value], names: &HashMap<String, String>, chat: &str, now: f64) -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    for r in rows {
        let at = (r["at"].as_f64().unwrap_or(0.0) + EPOCH) * 1000.0;
        let Some(said) = body(r["type"].as_i64().unwrap_or(-1), text(r, "text"), text(r, "caption")) else { continue };
        let mine = r["mine"] == 1;
        let said = if mine {
            said
        } else {
            let who = Some(text(r, "member")).filter(|m| !m.is_empty()).unwrap_or_else(|| chat.to_string());
            format!("{}: {said}", names.get(&who).cloned().unwrap_or_else(|| stranger(&who)))
        };
        let role = if mine { "user" } else { "assistant" };
        match out.last_mut() {
            Some(m) if m.role == role && at - m.until < QUIET_MS && len16(&m.text) + len16(&said) < LONG => {
                m.text.push('\n');
                m.text.push_str(&said);
                m.until = at;
            }
            _ => out.push(Message { role, at, until: at, text: said }),
        }
    }
    // More may still come to the last one.
    if out.last().is_some_and(|m| now - m.until < QUIET_MS) {
        out.pop();
    }
    out
}

/// The transcript: `old` is what the file has now. None when that is right as it is.
fn transcript(old: &str, title: &str, new: &[Message]) -> Option<String> {
    let first = new.first()?;
    let since = iso(first.at);
    let had: Vec<Value> = old.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let g = had.first().map_or(0, |h| h["g"].as_u64().unwrap_or(0));
    let kept: Vec<&Value> = had.iter().filter(|l| l["type"] == "message" && str_of(l, "until").is_some_and(|u| u < since.as_str())).collect();
    let make = |g: u64| {
        let mut out = json!({ "type": "chat", "g": g, "title": title }).to_string() + "\n";
        let mut turn = 0;
        let mut last = "assistant";
        let mut add = |role: &'static str, text: &str, ts: &str, until: &str| {
            // One of each side a turn, the person's first.
            if role == "user" || last == "assistant" {
                turn += 1;
            }
            last = role;
            out += &(json!({ "type": "message", "g": g, "turn": turn, "role": role, "text": text, "timestamp": ts, "until": until }).to_string() + "\n");
        };
        for l in &kept {
            add(if l["role"] == "user" { "user" } else { "assistant" }, str_of(l, "text").unwrap_or(""), str_of(l, "timestamp").unwrap_or(""), str_of(l, "until").unwrap_or(""));
        }
        for m in new {
            add(m.role, &m.text, &iso(m.at), &iso(m.until));
        }
        out
    };
    let next = make(g);
    if next == old {
        return None;
    }
    Some(if next.starts_with(old) { next } else { make(g + 1) })
}

fn write(chat: &Chat, title: &str, names: &HashMap<String, String>, now: f64) -> Result<(), String> {
    let jid = chat.jid.replace('\'', "''");
    let rows = query(&format!(
        "select m.ZISFROMME mine, m.ZMESSAGETYPE type, m.ZMESSAGEDATE at, m.ZTEXT text, i.ZTITLE caption, g.ZMEMBERJID member \
        from ZWAMESSAGE m left join ZWAMEDIAITEM i on i.Z_PK = m.ZMEDIAITEM left join ZWAGROUPMEMBER g on g.Z_PK = m.ZGROUPMEMBER \
        where m.ZCHATSESSION in (select Z_PK from ZWACHATSESSION where ZCONTACTJID = '{jid}') order by m.ZMESSAGEDATE, m.Z_PK"
    ))?;
    let file = paths::state("whatsapp").join(format!("{}.jsonl", chat.id));
    let old = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    match transcript(&old, title, &messages(&rows, names, &chat.jid, now)) {
        Some(t) => paths::write_private(&file, t.as_bytes()).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Brings the chosen chats' transcripts up to date.
pub fn refresh() -> Result<(), String> {
    let chosen: Vec<Chat> = chosen().into_iter().filter(|c| !c.off).collect();
    if chosen.is_empty() {
        return Ok(());
    }
    // sf whatsapp and the background work can come at once; the other one is doing it.
    let Some(_lock) = crate::work::Lock::take("whatsapp.lock") else { return Ok(()) };
    refresh_now(&chosen, &chats()?)
}

fn refresh_now(chosen: &[Chat], chats: &[Value]) -> Result<(), String> {
    let names = names(chats)?;
    let dir = paths::state("whatsapp");
    paths::make_state_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(|e| e.to_string())?;
    let now = crate::work::now_ms();
    let mut gone = 0;
    for c in chosen {
        crate::work::moving();
        // One that left WhatsApp keeps what it had here.
        if !chats.iter().any(|x| str_of(x, "jid") == Some(&c.jid)) {
            gone += 1;
            continue;
        }
        let title = names.get(&c.jid).cloned().unwrap_or_else(|| stranger(&c.jid));
        write(c, &title, &names, now)?;
    }
    if gone > 0 {
        return Err(format!("{gone} of the saved chats {} no longer in WhatsApp here; sf whatsapp lists what is", if gone == 1 { "is" } else { "are" }));
    }
    Ok(())
}

/// sf-check --whatsapp: the chats there are, for sf whatsapp and sf doctor, and why a saved one is not up to date.
pub fn list() -> std::process::ExitCode {
    let out = match chats() {
        Err(e) => json!({ "error": e }),
        Ok(found) => {
            let problem = refresh().err();
            let list: Vec<Value> = found.iter().map(|c| {
                let jid = text(c, "jid");
                let name = one_line(&text(c, "name"), 80);
                json!({
                    "jid": jid, "name": if name.is_empty() { stranger(&jid) } else { name }, "group": c["type"] == 1, "messages": c["messages"],
                    "updatedAt": c["at"].as_f64().map(|s| iso((s + EPOCH) * 1000.0)),
                })
            }).collect();
            json!({ "chats": list, "problem": problem })
        }
    };
    println!("{out}");
    std::process::ExitCode::SUCCESS
}

// ---- its transcripts, as agents.rs reads an agent's ----

pub fn files(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect();
    out.sort();
    out
}

pub fn info(file: &Path, account: &str) -> Option<SessionInfo> {
    let text = std::fs::read_to_string(file).ok()?;
    let mut lines = text.lines();
    let head: Value = serde_json::from_str(lines.next()?).ok()?;
    let first: Value = serde_json::from_str(lines.next()?).ok()?;
    let last: Value = text.lines().last().and_then(|l| serde_json::from_str(l).ok())?;
    Some(SessionInfo {
        agent: Some(Agent::Whatsapp),
        native_id: file.file_stem()?.to_str()?.into(),
        account: account.into(),
        path: file.to_string_lossy().into_owned(),
        title: str_of(&head, "title").map(String::from),
        created_at: str_of(&first, "timestamp").map(String::from),
        updated_at: str_of(&last, "until")?.into(),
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

    const MIN: f64 = 60_000.0;
    fn row(mine: bool, minute: f64, said: &str) -> Value {
        json!({ "mine": i64::from(mine), "type": 0, "at": minute * 60.0 - EPOCH, "text": said, "caption": null, "member": null })
    }
    fn of(rows: &[Value], now: f64) -> Vec<Message> {
        messages(rows, &HashMap::from([("a@x".to_string(), "Ana".to_string())]), "a@x", now * MIN)
    }

    #[test]
    fn what_one_side_wrote_in_a_row_is_one_message() {
        let rows = [row(false, 0.0, "hi"), row(false, 1.0, "there?"), row(true, 2.0, "yes"), row(false, 3.0, "good"), row(false, 40.0, "later")];
        let m = of(&rows, 100.0);
        let said: Vec<_> = m.iter().map(|m| (m.role, m.text.as_str())).collect();
        assert_eq!(said, [("assistant", "Ana: hi\nAna: there?"), ("user", "yes"), ("assistant", "Ana: good"), ("assistant", "Ana: later")]);
        // The last can still grow.
        assert_eq!(of(&rows, 41.0).len(), 3);
    }

    #[test]
    fn each_side_has_one_message_a_turn() {
        let t = transcript("", "Ana", &of(&[row(false, 0.0, "a"), row(false, 40.0, "b"), row(true, 41.0, "c"), row(false, 42.0, "d"), row(true, 43.0, "e"), row(true, 99.0, "f")], 200.0)).unwrap();
        let turns: Vec<_> = t.lines().skip(1).map(|l| { let v: Value = serde_json::from_str(l).unwrap(); (v["turn"].as_u64().unwrap(), v["role"] == "user") }).collect();
        assert_eq!(turns, [(1, false), (2, false), (3, true), (3, false), (4, true), (5, true)]);
    }

    #[test]
    fn a_transcript_grows_and_is_replaced_after_an_edit() {
        let mut rows = vec![row(false, 0.0, "a"), row(true, 1.0, "b")];
        let one = transcript("", "Ana", &of(&rows, 100.0)).unwrap();
        assert!(transcript(&one, "Ana", &of(&rows, 100.0)).is_none());
        rows.push(row(false, 2.0, "c"));
        let two = transcript(&one, "Ana", &of(&rows, 100.0)).unwrap();
        assert!(two.starts_with(&one));
        rows[0] = row(false, 0.0, "edited");
        let three = transcript(&two, "Ana", &of(&rows, 100.0)).unwrap();
        assert!(three.lines().all(|l| l.contains("\"g\":1")) && !three.contains("Ana: a\""));
        // An app linked again has only the newest: the rest stays.
        let four = transcript(&three, "Ana", &of(&[row(false, 500.0, "new")], 900.0)).unwrap();
        assert!(four.starts_with(&three) && four.contains("Ana: new"));
        assert!(transcript(&four, "Ana", &[]).is_none());
    }

    #[test]
    fn what_is_no_text_is_named() {
        assert_eq!(body(1, String::new(), "us".into()).as_deref(), Some("[photo] us"));
        assert_eq!(body(3, String::new(), String::new()).as_deref(), Some("[voice message]"));
        assert_eq!(body(14, String::new(), "gone".into()), None);
        assert_eq!(stranger("447700900123@s.whatsapp.net"), "Someone (…0123)");
    }
}
