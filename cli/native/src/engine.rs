//! Uploads: sessions, as cli/src/sync/engine.ts reads them back. sync-state.json
//! holds how far each one went up, so the next run sends only what is new.

use crate::agents::{ends_turn, goes_on, mtime_ms, whole_words, Agent, Said, SessionInfo, TITLE};
use crate::crypto::{plain_blob, plain_text, random, sha256_hex};
use crate::js::{one_line, str_of, trim, truncate_middle, truthy};
use crate::redact::{Redactor, Redactors, REDACT_VERSION};
use crate::slim::{slim_line, SLIM_VERSION};
use crate::steps::{Steps, MAX_MESSAGE};
use crate::supabase::{is_timeout, Error, Supabase};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;

pub const BUCKET: &str = "sf-traces";
/// engine.ts MAX_MB: the transcript of a session bigger than this on disk goes up only once allowed.
pub const MAX_MB: f64 = 100.0;
/// Bytes of transcript per Storage file; about 0.7 MB once compressed.
const FILE_BYTES: usize = 4_000_000;
const TAIL_CHECK: u64 = 4096;
/// Sessions saved together: at most this many, or this much text. Saving takes six
/// requests however many there are, so a first upload isn't six round trips a session.
const BATCH_SESSIONS: usize = 50;
const BATCH_BYTES: usize = 2_000_000;
/// Messages replaced in one request: more than a batch has, unless one session alone is larger.
const REPLACE_BYTES: usize = 2 * BATCH_BYTES;

pub fn cloud_id(machine: &str, agent: Agent, account: &str, native_id: &str) -> String {
    sha256_hex(format!("{machine}:{}:{account}:{native_id}", agent.name()).as_bytes())[..32].to_string()
}

/// What stops the whole run (signed out, or a project an older sf set up), or only one session.
pub enum Failure {
    Fatal(Error),
    Session(String),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        if e.behind || [401, 402, 403].contains(&e.status) {
            Failure::Fatal(e)
        } else {
            Failure::Session(e.message)
        }
    }
}

pub struct PushResult {
    pub sessions: usize,
    pub lines: u64,
    /// Up to date (or left out); with dry_run, how much would go up.
    pub skipped: usize,
    pub pending: usize,
    pub pending_bytes: u64,
    pub failed: Vec<(Option<String>, String)>,
    /// The sessions among those, by path.
    pub failed_paths: Vec<String>,
    /// Sessions over the size limit, whose transcript stays here unless allowed, by path.
    pub held: Vec<String>,
    /// Documents sessions wrote that went up (files.rs); with dry_run, sessions with files to look at.
    pub files: usize,
}

impl PushResult {
    fn fail(&mut self, title: Option<String>, path: &str, why: String) {
        self.failed.push((title, why));
        self.failed_paths.push(path.into());
    }
}

/// How many are done, of how many, and the one that goes up now.
pub type OnSession<'a> = &'a dyn Fn(usize, usize, &SessionInfo);

#[derive(Clone)]
pub struct PushOptions<'a> {
    pub machine_id: &'a str,
    pub login_at: Option<&'a str>,
    pub dry_run: bool,
    pub budget_ms: Option<u128>,
    /// Sessions whose whole transcript goes up whatever its size, by path.
    pub allow: &'a HashSet<String>,
    /// Whole transcripts go up too, not only the allowed ones.
    pub transcripts: bool,
    /// Told before each session goes up (sf sync shows it).
    pub progress: Option<OnSession<'a>>,
    /// Also upload the documents sessions wrote (upload.files, on unless "off").
    pub files: bool,
}

impl<'a> PushOptions<'a> {
    /// What the project's saved settings say (sf sync set), for one full upload.
    pub fn saved(p: &'a crate::store::Project, machine_id: &'a str) -> Self {
        PushOptions {
            machine_id,
            login_at: p.login_at.as_deref(),
            dry_run: false,
            budget_ms: None,
            allow: &p.allow,
            transcripts: p.transcripts,
            progress: None,
            files: p.files,
        }
    }
}

/// Whether a session is over the size limit and not allowed, so that its
/// transcript stays here: one runaway session could fill the free plan's
/// storage for every machine. One uploaded in full before keeps syncing.
fn over_limit(e: &SessionInfo, state: &Map<String, Value>, o: &PushOptions) -> bool {
    // SF_MAX_MB is for the tests.
    let max = std::env::var("SF_MAX_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(MAX_MB) * 1e6;
    !o.allow.contains(&e.path)
        && std::fs::metadata(&e.path).is_ok_and(|m| m.len() as f64 > max)
        && !checkpoint(state, e, o.machine_id).is_some_and(|s| !is_local(Some(s)))
}

/// Whether a sync-state entry was uploaded without its transcript files.
fn is_local(s: Option<&Value>) -> bool {
    s.and_then(|s| s.get("local")).and_then(Value::as_bool).unwrap_or(false)
}

pub fn load_state() -> Map<String, Value> {
    crate::paths::read_state("sync-state.json")
}

fn save_state(s: &Map<String, Value>) {
    crate::paths::write_state("sync-state.json", s);
}

/// A short hash of the title for sync-state.json, "" for none.
fn title_hash(title: Option<&str>) -> String {
    title.filter(|t| !t.is_empty()).map(|t| sha256_hex(t.as_bytes())[..16].to_string()).unwrap_or_default()
}

fn checkpoint<'a>(state: &'a Map<String, Value>, e: &SessionInfo, machine: &str) -> Option<&'a Value> {
    let prev = state.get(&e.path)?;
    (prev["id"] == cloud_id(machine, e.agent.unwrap_or(Agent::Claude), &e.account, &e.native_id)).then_some(prev)
}

fn changed(e: &SessionInfo, prev: Option<&Value>, version: &str, local: bool) -> bool {
    let Ok(st) = std::fs::metadata(&e.path) else { return false };
    let Some(prev) = prev else { return true };
    if prev.get("version").and_then(Value::as_str) != Some(version) || is_local(Some(prev)) != local {
        return true;
    }
    // Renamed: only the record changes, since a Codex rename leaves the transcript as it was.
    if prev.get("titleHash").and_then(Value::as_str) != Some(title_hash(e.title.as_deref()).as_str()) {
        return true;
    }
    prev.get("size").and_then(Value::as_u64) != Some(st.len()) || prev.get("mtimeMs").and_then(Value::as_f64) != Some(mtime_ms(&st))
}

/// The setup of the project (SETUP_VERSION in setup/src/provision.ts) that keeps add-ons' sessions out of every team.
const SETUP_FOR_ADDONS: u64 = 22;

pub fn push(sb: &mut Supabase, entries: &[SessionInfo], o: &PushOptions) -> Result<PushResult, Error> {
    // A second uploader could retire the checkpoint's files while we scan.
    let _lock = if o.dry_run {
        None
    } else {
        Some(crate::work::Lock::take("sync.lock").ok_or_else(|| Error {
            message: "Another sync is already running on this machine.".into(), status: 0, behind: false,
        })?)
    };
    let mut state = load_state();
    let started = Instant::now();
    // Only Claude needs to rebuild conversations for edits of the first prompt.
    let steps = |n| format!("{SLIM_VERSION}@{}+{REDACT_VERSION}+s{n}:{}", o.machine_id, sb.project_id());
    let (codex, claude) = (steps(3), steps(4));
    let version = |e: &SessionInfo| if e.agent == Some(Agent::Codex) { codex.as_str() } else { claude.as_str() };
    let mut held = vec![];
    // Those held back go up without their transcript files.
    let mut todo: Vec<(&SessionInfo, bool)> = entries
        .iter()
        .filter_map(|e| {
            let large = o.transcripts && over_limit(e, &state, o);
            if large {
                held.push(e.path.clone());
            }
            let local = large || !(o.transcripts || o.allow.contains(&e.path));
            changed(e, checkpoint(&state, e, o.machine_id), version(e), local).then_some((e, local))
        })
        .collect();
    let mut result = PushResult { sessions: 0, lines: 0, skipped: entries.len() - todo.len(), pending: 0, pending_bytes: 0, failed: vec![], failed_paths: vec![], held, files: 0 };
    let file_entries = if o.files { entries } else { &[] };
    let files_pending = crate::files::pending(sb, file_entries, o.machine_id);
    if o.dry_run {
        result.pending = todo.len();
        result.pending_bytes = todo.iter().filter_map(|(e, _)| std::fs::metadata(&e.path).ok()).map(|m| m.len()).sum();
        result.files = files_pending;
        return Ok(result);
    }
    if todo.is_empty() && files_pending == 0 {
        return Ok(result);
    }
    clear_interrupted(sb, &mut state)?;
    // An older project would show an add-on's sessions to the team this machine is in.
    let read = |e: &SessionInfo| matches!(e.agent, Some(Agent::Addon(_)));
    if todo.iter().any(|(e, _)| read(e)) && sb.setup_version()? < SETUP_FOR_ADDONS {
        todo.retain(|(e, _)| {
            if read(e) {
                result.fail(e.id_label(), &e.path, "this Supabase project is too old for add-ons. Run sf-setup, once on any machine.".into());
            }
            !read(e)
        });
    }
    let mut redactors = Redactors::default();
    let mut batch: Vec<Ready> = Vec::new();
    for (i, &(e, local)) in todo.iter().enumerate() {
        if o.budget_ms.is_some_and(|b| started.elapsed().as_millis() > b) {
            result.pending = todo.len() - i;
            break;
        }
        crate::work::moving();
        // A title can contain the same secret as the folder. If we can't
        // redact safely, identify the session without echoing its title.
        let red = match redactors.of(e.cwd.as_deref()) {
            Ok(red) => red,
            Err(msg) => {
                result.fail(e.id_label(), &e.path, msg);
                continue;
            }
        };
        // The id names the session everywhere and resumes it, so it goes up as it is or not at all.
        if red.text(&e.native_id) != e.native_id {
            result.fail(e.id_label(), &e.path, "the transcript's file name looks like it contains a secret. Rename the file, then run sf sync.".into());
            continue;
        }
        if let Some(p) = o.progress {
            p(i, todo.len(), e);
        }
        match read_session(sb, e, o, version(e), &state, red, local) {
            Ok(None) => result.sessions += 1,
            Ok(Some(r)) => {
                // Two files of one session (Codex keeps a copy of an archived one): a request can't write a row twice.
                if batch.iter().any(|b| b.id == r.id) {
                    save(sb, &mut batch, &mut state, &mut result)?;
                }
                batch.push(r);
                if batch.len() >= BATCH_SESSIONS || batch.iter().map(|r| r.size).sum::<usize>() >= BATCH_BYTES {
                    save(sb, &mut batch, &mut state, &mut result)?;
                }
            }
            Err(Failure::Fatal(f)) => {
                // What was read before it still goes up, if it can.
                let _ = save(sb, &mut batch, &mut state, &mut result);
                return Err(f);
            }
            Err(Failure::Session(msg)) => result.fail(e.id_label(), &e.path, msg),
        }
    }
    save(sb, &mut batch, &mut state, &mut result)?;
    if files_pending > 0 && result.pending == 0 {
        // After the sessions: a file goes up only once its session's row is there.
        let ready = |e: &SessionInfo| checkpoint(&state, e, o.machine_id).is_some_and(|s| s["version"] == version(e));
        let r = crate::files::sync(sb, file_entries, o.machine_id, &ready)?;
        result.files = r.uploaded;
        result.failed.extend(r.failed);
    }
    Ok(result)
}

pub fn hash_before(file: &str, end: u64) -> Option<String> {
    let len = end.min(TAIL_CHECK);
    let mut f = std::fs::File::open(file).ok()?;
    f.seek(SeekFrom::Start(end - len)).ok()?;
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf).ok()?;
    Some(sha256_hex(&buf)[..16].to_string())
}

/// Complete lines from `from` to `to`, each with the offset just past it; `io` turns a read error into the caller's.
pub fn lines_between<E>(file: &str, from: u64, to: u64, io: impl Fn(std::io::Error) -> E, mut f: impl FnMut(String, u64) -> Result<(), E>) -> Result<(), E> {
    let mut fh = std::fs::File::open(file).map_err(&io)?;
    fh.seek(SeekFrom::Start(from)).map_err(&io)?;
    let mut r = std::io::BufReader::with_capacity(1 << 20, fh.take(to - from));
    let mut pos = from;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = r.read_until(b'\n', &mut line).map_err(&io)?;
        // A partial final line waits for the next append. An early EOF
        // means the file shrank during the scan: discard this snapshot.
        if n == 0 || line.last() != Some(&b'\n') {
            if pos + (n as u64) < to {
                return Err(io(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "transcript changed during sync, retry sf sync")));
            }
            return Ok(());
        }
        pos += n as u64;
        line.pop();
        // Moved, not copied: one line can be tens of megabytes.
        let text = match String::from_utf8(std::mem::take(&mut line)) {
            Ok(t) => t,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        };
        let mended = if let std::borrow::Cow::Owned(t) = crate::js::mend(&text) { Some(t) } else { None };
        let text = mended.unwrap_or(text);
        f(text, pos)?;
    }
}

fn session_io(e: std::io::Error) -> Failure {
    Failure::Session(e.to_string())
}

struct Prev {
    bytes: u64,
    lines: u64,
    files: Vec<String>,
    open_from: u64,
    open_lines: u64,
    turn: u64,
}

fn prev_state(v: Option<&Value>, version: &str, size: u64, path: &str, local: bool) -> Option<Prev> {
    let n = |k: &str| v?.get(k).and_then(Value::as_u64);
    let bytes = n("bytes")?;
    // Going from files to none carries on: the messages are the same, and the files already up stay.
    if is_local(v) && !local {
        return None;
    }
    let v = v?;
    if v.get("version").and_then(Value::as_str) != Some(version) || bytes > size {
        return None;
    }
    if v.get("tailHash").and_then(Value::as_str) != hash_before(path, bytes).as_deref() {
        return None;
    }
    let files = v.get("files")?.as_array()?.iter().filter_map(|f| f.as_str().map(String::from)).collect();
    Some(Prev { bytes, lines: n("lines")?, files, open_from: n("openFrom")?, open_lines: n("openLines")?, turn: n("turn").unwrap_or(0) })
}

/// A session read and redacted, its transcript files (if any) uploaded: what is left is its rows.
struct Ready {
    id: String,
    path: String,
    title: Option<String>,
    /// Its record, as it is once everything else is there.
    row: Value,
    /// Nothing of it was known to be up: what an earlier upload may have left is taken away.
    first: bool,
    messages: Vec<Value>,
    steps: Vec<Value>,
    /// How much text that is, about.
    size: usize,
    lines: u64,
    /// For sync-state.json, once it is saved.
    entry: Value,
    folder: String,
    /// Files this run added, deleted again if the rows can't be saved, and those they replace.
    uploaded: Vec<String>,
    replaced: Vec<String>,
}

/// Saves the sessions read so far and empties the list. If that fails, each is
/// tried alone, so one that Supabase refuses doesn't hold up the others.
fn save(sb: &mut Supabase, batch: &mut Vec<Ready>, state: &mut Map<String, Value>, result: &mut PushResult) -> Result<(), Error> {
    let ready = std::mem::take(batch);
    if ready.is_empty() {
        return Ok(());
    }
    // Written down before any row lets go of them, so that they are deleted later if this run ends in between.
    let replaced: Vec<String> = ready.iter().flat_map(|r| r.replaced.iter().map(|n| format!("{}/{n}", r.folder))).collect();
    if !replaced.is_empty() {
        unsettled(&replaced, true);
    }
    let mut saved: Vec<&Ready> = Vec::new();
    let mut fatal = None;
    match save_rows(sb, &ready.iter().collect::<Vec<_>>()) {
        Ok(()) => saved.extend(&ready),
        Err(Failure::Fatal(f)) => fatal = Some(f),
        Err(Failure::Session(msg)) if ready.len() == 1 => result.fail(ready[0].title.clone(), &ready[0].path, msg),
        Err(Failure::Session(_)) => {
            for r in &ready {
                match save_rows(sb, &[r]) {
                    Ok(()) => saved.push(r),
                    Err(Failure::Session(msg)) => result.fail(r.title.clone(), &r.path, msg),
                    Err(Failure::Fatal(f)) => {
                        fatal = Some(f);
                        break;
                    }
                }
            }
        }
    }
    if let Err(e) = retire_renamed(sb, &saved, state) {
        // Not written down as saved, so the next upload does both again.
        saved.clear();
        fatal = Some(e);
    }
    for r in &saved {
        state.insert(r.path.clone(), r.entry.clone());
        result.sessions += 1;
        result.lines += r.lines;
    }
    if !saved.is_empty() {
        save_state(state);
    }
    // A gateway may lose the acknowledgement after the database committed.
    // On failure retain anything still referenced or whose status we cannot check.
    let none = vec![];
    for r in &ready {
        let gone = if saved.iter().any(|s| std::ptr::eq(*s, r)) {
            &r.replaced
        } else {
            if r.uploaded.is_empty() { continue }
            let Ok(current) = manifest(sb, &r.id) else { continue };
            if r.uploaded.iter().any(|name| current.contains(name)) { &none } else { &r.uploaded }
        };
        let paths = |names: &[String]| names.iter().map(|n| format!("{}/{n}", r.folder)).collect::<Vec<_>>();
        if !std::ptr::eq(gone, &r.uploaded) {
            unsettled(&paths(&r.uploaded), false); // in use
        }
        discard(sb, &paths(gone));
    }
    fatal.map_or(Ok(()), Err)
}

/// Transcript files whose session may not say yet that it has them, or no longer: written down before each
/// goes up or is replaced, and crossed out once the session is saved or the file is gone.
fn unsettled(files: &[String], add: bool) {
    let at = crate::paths::state("uploading");
    let mut lines: Vec<String> = std::fs::read_to_string(&at).unwrap_or_default().lines().map(String::from).collect();
    let had = lines.len();
    lines.retain(|l| !files.contains(l));
    if add {
        lines.extend_from_slice(files);
    } else if lines.len() == had {
        return;
    }
    let _ = if lines.is_empty() { std::fs::remove_file(&at) } else { crate::paths::write_private(&at, (lines.join("\n") + "\n").as_bytes()) };
}

/// Deletes files no session has, or leaves them for clear_interrupted.
fn discard(sb: &mut Supabase, files: &[String]) {
    if !files.is_empty() {
        let failed = sb.delete_files(BUCKET, files).is_err();
        unsettled(files, failed);
    }
}

/// Deletes what an upload that was killed left in Storage, which no session has. One killed right after its
/// session was saved never wrote that down here: that session is read again whole, which replaces the files it
/// has now, not those it had before.
fn clear_interrupted(sb: &mut Supabase, state: &mut Map<String, Value>) -> Result<(), Error> {
    let left = std::fs::read_to_string(crate::paths::state("uploading")).unwrap_or_default();
    let mut sessions: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for file in left.lines() {
        let folder = file.rsplit_once('/').map_or("", |(f, _)| f);
        sessions.entry(folder).or_default().push(file.into());
    }
    let user = if sessions.is_empty() { return Ok(()) } else { sb.user_id()? };
    for (folder, files) in sessions {
        let Some((_, id)) = folder.split_once('/').filter(|(u, _)| *u == user) else {
            unsettled(&files, false); // another sign-in's, which this one can't touch
            continue;
        };
        // No record of it yet: left for the next upload, which makes one.
        let Ok(has) = manifest(sb, id) else { continue };
        let (kept, gone): (Vec<_>, Vec<_>) = files.into_iter().partition(|f| has.iter().any(|n| f.ends_with(&format!("/{n}"))));
        if !kept.is_empty() {
            state.retain(|_, s| s["id"] != id || s["files"] == json!(has));
        }
        unsettled(&kept, false);
        discard(sb, &gone);
    }
    Ok(())
}

/// A session's id in the cloud has its account's name in it, so after sf accounts rename its sessions go up as
/// new ones. Each takes the place of the one it was, which is hidden as sf rm does.
fn retire_renamed(sb: &mut Supabase, saved: &[&Ready], state: &Map<String, Value>) -> Result<(), Error> {
    let was: Vec<(&str, &Ready)> = saved.iter().filter_map(|r| Some((state.get(&r.path)?["id"].as_str().filter(|id| *id != r.id)?, *r))).collect();
    let Some((_, one)) = was.first() else { return Ok(()) };
    let olds: Vec<&str> = was.iter().map(|(id, _)| *id).collect();
    // Of this machine only: one that signed in again as a new machine leaves the old one's sessions as they are.
    let shown = format!("id=in.({})&machine_id=eq.{}&deleted_at=is.null", olds.join(","), one.row["machine_id"].as_str().unwrap_or_default());
    let rows = sb.select("sf_sessions", &format!("select=id&{shown}"))?;
    let back: Vec<&str> = was.iter().filter(|(id, _)| rows.iter().any(|x| x["id"] == *id)).map(|(_, r)| r.id.as_str()).collect();
    if back.is_empty() {
        return Ok(());
    }
    // Shown before the old one is hidden: under a name it had before, it was hidden itself.
    sb.update("sf_sessions", &format!("id=in.({})", back.join(",")), json!({ "deleted_at": null }))?;
    sb.update("sf_sessions", &shown, json!({ "deleted_at": "now" }))
}

fn manifest(sb: &mut Supabase, id: &str) -> Result<Vec<String>, Failure> {
    let rows = sb.select("sf_sessions", &format!("select=chunks&id=eq.{id}"))?;
    let Some(row) = rows.first() else { return Err(Failure::Session("Missing session record".into())) };
    if row["chunks"].is_null() { return Ok(vec![]) }
    let json = row["chunks"].as_str().and_then(|s| s.strip_prefix("p1.")).unwrap_or("");
    let names: Vec<String> = serde_json::from_str(json).map_err(|e| Failure::Session(e.to_string()))?;
    Ok(names.into_iter().filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).collect())
}

/// Removes the messages this session had before and has no more.
fn remove_other_messages(sb: &mut Supabase, r: &Ready) -> Result<(), Error> {
    let kept: HashSet<i64> = r.messages.iter().filter_map(|m| m["seq"].as_i64()).collect();
    let mut last = -1;
    loop {
        let page = sb.select("sf_messages", &format!("select=seq&session_id=eq.{}&seq=gt.{last}&order=seq.asc&limit=1000", r.id))?;
        let seqs: Vec<i64> = page.iter().filter_map(|m| m["seq"].as_i64()).collect();
        let Some(&end) = seqs.last() else { return Ok(()) };
        last = end;
        let gone: Vec<String> = seqs.iter().filter(|s| !kept.contains(s)).map(i64::to_string).collect();
        if !gone.is_empty() {
            sb.remove("sf_messages", &format!("session_id=eq.{}&seq=in.({})", r.id, gone.join(",")))?;
        }
    }
}

fn save_rows(sb: &mut Supabase, ready: &[&Ready]) -> Result<(), Failure> {
    let first: Vec<&&Ready> = ready.iter().filter(|r| r.first).collect();
    let all = |of: fn(&Ready) -> &Vec<Value>| ready.iter().flat_map(|r| of(r).iter().cloned()).collect::<Vec<_>>();
    // The record first: the other rows refer to it. Without line_count, it says that the rest isn't there yet.
    let records = first.iter().map(|r| without(&r.row, &["line_count", "chunks"])).collect();
    sb.ensure_sessions(records)?;
    sb.upsert("sf_messages", ready.iter().filter(|r| !r.first).flat_map(|r| r.messages.iter().cloned()).collect())?;
    if !first.is_empty() {
        let ids: Vec<&str> = first.iter().map(|r| r.id.as_str()).collect();
        let messages: Vec<&Value> = first.iter().flat_map(|r| &r.messages).collect();
        let size: usize = messages.iter().map(|m| m["body"].as_str().map_or(0, str::len)).sum();
        let sent = if size > REPLACE_BYTES { None } else { Some(sb.rpc("sf_replace_messages", json!({"sessions": ids, "items": messages}))) };
        match sent {
            Some(Err(e)) if !is_timeout(&e) => return Err(e.into()),
            Some(Ok(())) => {}
            // One long session can have more than a single request takes. What it had is removed
            // last: if this stops halfway, readers miss nothing that was there.
            _ => {
                sb.upsert("sf_messages", messages.iter().map(|m| (*m).clone()).collect())?;
                for r in &first {
                    remove_other_messages(sb, r)?;
                }
            }
        }
        sb.remove("sf_steps", &format!("session_id=in.({})", ids.join(",")))?;
    }
    sb.upsert("sf_steps", all(|r| &r.steps))?;
    // From here on readers use the new files. Rows sent together must have the same columns, and only some have files.
    let (with, without): (Vec<Value>, Vec<Value>) = ready.iter().map(|r| {
        let mut row = r.row.clone();
        row["synced_at"] = "now".into();
        row
    }).partition(|r| r.get("chunks").is_some());
    sb.upsert("sf_sessions", with)?;
    sb.upsert("sf_sessions", without)?;
    Ok(())
}

fn without(row: &Value, keys: &[&str]) -> Value {
    let mut row = row.clone();
    if let Some(o) = row.as_object_mut() {
        keys.iter().for_each(|k| drop(o.remove(*k)));
    }
    row
}

// Most appends extend one chain. Only a rewind needs the earlier links.
// As in activeChain in claude.ts, walk back from the last main message,
// keeping file order for trimmed transcripts with a broken parent link.
#[derive(Default)]
struct ClaudeCursor {
    last: Option<String>,
    calls: BTreeMap<String, String>,
}

fn claude_chain(path: &str, from: u64, to: u64, mut cursor: ClaudeCursor) -> Result<(ClaudeCursor, Option<HashSet<u64>>), Failure> {
    let mut links = std::collections::HashMap::new();
    let mut fork = false;
    let mut leaf = None;
    let mut count = 0;
    lines_between(path, from, to, session_io, |raw, end| {
        if !raw.contains("\"uuid\"") { return Ok(()) }
        let Ok(j) = serde_json::from_str::<Value>(&raw) else { return Ok(()) };
        let Some(id) = str_of(&j, "uuid") else { return Ok(()) };
        let mut parent = str_of(&j, "parentUuid");
        if j["subtype"] == "compact_boundary" {
            parent = str_of(&j, "logicalParentUuid").or(parent);
        }
        let message = matches!(str_of(&j, "type"), Some("assistant" | "user")) && !truthy(j.get("isSidechain"));
        if message {
            // Parallel results point to their own calls. Link those siblings
            // in file order so a later rewind keeps the whole tool turn.
            if let Some(blocks) = j["message"]["content"].as_array() {
                for b in blocks {
                    if b["type"] == "tool_use" {
                        if let Some(call) = str_of(b, "id") { cursor.calls.insert(call.into(), id.into()); }
                    } else if b["type"] == "tool_result" {
                        if let Some(call) = str_of(b, "tool_use_id") {
                            if cursor.calls.remove(call).is_some_and(|p| Some(p.as_str()) == parent) {
                                parent = cursor.last.as_deref();
                            }
                        }
                    }
                }
            }
            // Replacing the first prompt starts a new chain with an explicit null parent.
            if (parent.is_some() || j.get("parentUuid") == Some(&Value::Null)) && parent != cursor.last.as_deref() {
                fork = true;
            }
            leaf = Some(id.to_owned());
            count += 1;
        }
        // Only advance through a system entry if it continues the current branch.
        // Otherwise its next message must retrace the chain, even after a checkpoint.
        let advance = message || (!truthy(j.get("isSidechain")) && parent.is_some() && parent == cursor.last.as_deref());
        links.insert(id.to_owned(), (parent.map(String::from), end, message));
        if advance { cursor.last = Some(id.to_owned()) }
        Ok(())
    })?;
    if !fork { return Ok((cursor, None)) }
    if from > 0 {
        // The first new parent may be anywhere in the old transcript.
        return claude_chain(path, 0, to, ClaudeCursor::default());
    }
    let mut active = HashSet::new();
    while let Some(id) = leaf {
        let Some((parent, end, message)) = links.remove(&id) else {
            if active.len() * 2 < count { return Ok((cursor, None)) }
            break;
        };
        if message { active.insert(end); }
        leaf = parent;
    }
    Ok((cursor, Some(active)))
}

/// Reads what is new of a session and uploads its transcript files; with `local`
/// it has none. None when the transcript is gone.
fn read_session(
    sb: &mut Supabase,
    e: &SessionInfo,
    o: &PushOptions,
    version: &str,
    state: &Map<String, Value>,
    red: &Redactor,
    local: bool,
) -> Result<Option<Ready>, Failure> {
    let Ok(st) = std::fs::metadata(&e.path) else { return Ok(None) };
    let agent = e.agent.unwrap_or(Agent::Claude);
    let id = cloud_id(o.machine_id, agent, &e.account, &e.native_id);
    let folder = format!("{}/{id}", sb.user_id()?);
    let saved = checkpoint(state, e, o.machine_id);
    let mut prev = prev_state(saved, version, st.len(), &e.path, local);
    let (cursor, active) = if agent == Agent::Claude {
        let from = prev.as_ref().map_or(0, |p| p.bytes);
        let cursor = saved.filter(|_| from > 0).map(|v| ClaudeCursor {
            last: v["last"].as_str().map(String::from),
            calls: serde_json::from_value(v["calls"].clone()).unwrap_or_default(),
        }).unwrap_or_default();
        claude_chain(&e.path, from, st.len(), cursor)?
    } else { (ClaudeCursor::default(), None) };
    if active.is_some() { prev = None }

    let mut meta = Map::new();
    if let Some(t) = e.title.as_deref().filter(|t| !t.is_empty()) {
        meta.insert("title".into(), one_line(&red.text(&whole_words(t)), TITLE).into());
    }
    if let Some(c) = &e.cwd {
        // Redactor::for_upload has checked that this path can go up intact.
        meta.insert("cwd".into(), c.clone().into());
    }
    if let Some(b) = &e.git_branch {
        meta.insert("gitBranch".into(), red.text(b).into());
    }
    if let Some(m) = e.last_message.as_deref().filter(|m| !m.is_empty()) {
        meta.insert("lastMessage".into(), one_line(&red.text(&whole_words(m)), 100).into());
    }
    let file = Path::new(&e.path).file_name().unwrap_or_default().to_string_lossy();
    meta.insert("file".into(), red.text(&file).into());
    if let Some(icon) = matches!(agent, Agent::Addon(_)).then(|| crate::addons::icon(agent.name())).flatten() {
        meta.insert("icon".into(), icon.into());
    }
    if local {
        meta.insert("local".into(), true.into());
    }
    let imported = matches!((o.login_at, e.created_at.as_deref()), (Some(l), Some(c)) if !l.is_empty() && !c.is_empty() && c < l);
    let mut row = json!({
        "id": id,
        "machine_id": o.machine_id,
        "agent": agent.name(),
        "account": e.account,
        "native_id": e.native_id,
        "meta": plain_text(&Value::Object(meta.clone()).to_string()),
        "size_bytes": st.len(),
        "imported": imported,
        "created_at": e.created_at,
        "updated_at": e.updated_at,
    });
    if prev.is_none() && !local {
        // Storage takes files only for a session that is there.
        sb.ensure_sessions(vec![row.clone()])?;
    }

    let partial = prev.as_ref().is_some_and(|p| p.open_from < p.bytes);
    let mut files: Vec<String> = match &prev {
        Some(p) if partial => p.files[..p.files.len().saturating_sub(1)].to_vec(),
        Some(p) => p.files.clone(),
        None => vec![],
    };
    // Without files of its own it replaces none: the copy that was up stays, until sf sync prune.
    let mut replaced: Vec<String> = match &prev {
        Some(p) if partial && !local => p.files.last().cloned().into_iter().collect(),
        _ => vec![],
    };
    let prev_bytes = prev.as_ref().map_or(0, |p| p.bytes);
    let mut uploaded: Vec<String> = Vec::new();
    let mut messages: BTreeMap<u64, Said> = BTreeMap::new();
    let mut steps = Steps::default();
    if prev.is_some() {
        if let Some(v) = saved {
            steps.tools = serde_json::from_value(v["tools"].clone()).unwrap_or_default();
        }
    }
    let mut turn = prev.as_ref().map_or(0, |p| p.turn);
    // The reply that ended the last turn (ends_turn); empty while one runs.
    let mut ended = saved.filter(|_| prev.is_some()).and_then(|v| str_of(v, "ended")).unwrap_or_default().to_string();
    let mut bytes = prev.as_ref().map_or(0, |p| p.open_from);
    let mut lines = prev.as_ref().map_or(0, |p| p.lines - p.open_lines);
    let mut open_from = bytes;
    let mut open_lines = 0u64;
    let mut buf: Vec<u8> = Vec::with_capacity(FILE_BYTES + (1 << 20));

    let mut run = || -> Result<(), Failure> {
        // A full file is compressed and uploaded on a second thread
        // while the next one is redacted, so the two take turns on two cores
        // instead of one after the other. At most two files are in memory.
        std::thread::scope(|s| -> Result<(), Failure> {
            let (tx, rx) = std::sync::mpsc::sync_channel::<(String, Vec<u8>)>(0);
            // The upload thread says when it has finished a file, so a very long line
            // can wait for it instead of being held in memory at the same time.
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            let (sb, uploaded, folder) = (&mut *sb, &mut uploaded, &folder);
            let worker = s.spawn(move || -> Result<(), Failure> {
                for (name, buf) in rx {
                    let data = plain_blob(buf);
                    unsettled(&[format!("{folder}/{name}")], true);
                    sb.upload(BUCKET, &format!("{folder}/{name}"), data)?;
                    uploaded.push(name);
                    let _ = done_tx.send(());
                }
                Ok(())
            });
            let in_flight = std::cell::Cell::new(0usize);
            let send = |buf: &mut Vec<u8>, files: &mut Vec<String>| -> Result<(), Failure> {
                if buf.is_empty() {
                    return Ok(());
                }
                let index = files.len();
                let name = format!("{index:06}-{}", crate::crypto::hex(&random::<6>()));
                files.push(name.clone());
                let full = std::mem::replace(buf, Vec::with_capacity(FILE_BYTES + (1 << 20)));
                // Fails only when the upload thread stopped; its own error is the one returned.
                tx.send((name, full)).map_err(|_| Failure::Session("upload stopped".into()))?;
                in_flight.set(in_flight.get() + 1);
                Ok(())
            };
            let read = lines_between(&e.path, bytes, st.len(), session_io, |text, end| {
            if text.len() > FILE_BYTES {
                // Redacting a long line takes a few copies of it; don't also hold a file being compressed.
                while in_flight.get() > 0 && done_rx.recv().is_ok() {
                    in_flight.set(in_flight.get() - 1);
                }
            }
            if !trim(&text).is_empty() {
                let slim = match slim_line(agent == Agent::Claude, &text) {
                    Some(s) => {
                        drop(text);
                        s
                    }
                    None => text,
                };
                match serde_json::from_str::<Value>(&slim) {
                    Err(_) if local => {}
                    Err(_) => buf.extend_from_slice(red.text(&slim).as_bytes()),
                    // Redaction keeps a value's truthiness, so this is the same test as after it.
                    Ok(j) if truthy(Some(&j)) || j.is_array() || j.is_object() => {
                        let size = slim.len();
                        drop(slim);
                        // Room for the whole line up front: growing by doubling would copy it.
                        if !local {
                            buf.reserve(size + 4096);
                        }
                        let j = red.json(j);
                        if end > prev_bytes && active.as_ref().is_none_or(|a| a.contains(&end)) {
                            let said = agent.said(&j);
                            if matches!(agent, Agent::Addon(_)) {
                                turn = j["turn"].as_u64().unwrap_or(turn);
                            } else if said.as_ref().is_some_and(|s| s.role == "user") || goes_on(agent, &j, &ended) {
                                turn += 1;
                                ended.clear();
                            }
                            if let Some(id) = ends_turn(agent, &j) {
                                ended = id.into();
                            }
                            steps.read(agent, &j, said.as_ref(), lines, turn);
                            if let Some(said) = said {
                                messages.insert(turn * 2 + u64::from(said.role != "user"), said);
                            }
                        }
                        if !local {
                            serde_json::to_writer(&mut buf, &j).map_err(|e| Failure::Session(e.to_string()))?;
                        }
                    }
                    Ok(_) if local => {}
                    Ok(_) => buf.extend_from_slice(slim.as_bytes()),
                }
            }
            if !local {
                buf.push(b'\n');
            }
            bytes = end;
            lines += 1;
            open_lines += 1;
            if buf.len() >= FILE_BYTES {
                send(&mut buf, &mut files)?;
                open_from = bytes;
                open_lines = 0;
            }
            Ok(())
        });
            let read = read.and_then(|()| send(&mut buf, &mut files));
            // Without files there is no partly filled one to refill: the next run starts where this one ended.
            if local {
                open_from = bytes;
                open_lines = 0;
            }
            drop(tx);
            worker.join().unwrap_or_else(|_| Err(Failure::Session("the upload thread failed".into())))?;
            read
        })
    };
    if let Err(err) = run() {
        let gone: Vec<String> = uploaded.iter().map(|n| format!("{folder}/{n}")).collect();
        discard(sb, &gone);
        return Err(err);
    }

    let messages: Vec<Value> = messages
        .iter()
        .map(|(seq, m)| {
            let mut body = Map::new();
            body.insert("role".into(), m.role.into());
            body.insert("text".into(), truncate_middle(&m.text, MAX_MESSAGE).into());
            if let Some(ts) = &m.ts {
                body.insert("ts".into(), ts.clone());
            }
            json!({ "session_id": id, "seq": seq, "body": plain_text(&Value::Object(body).to_string()) })
        })
        .collect();
    let tools = std::mem::take(&mut steps.tools);
    let steps: Vec<Value> = std::mem::take(&mut steps.rows)
        .into_iter()
        .map(|r| json!({ "session_id": id, "seq": r.seq, "turn": r.turn, "body": plain_text(&Value::Array(r.steps).to_string()) }))
        .collect();
    row["line_count"] = lines.into();
    // Without files of its own, the session keeps whatever transcript was up before, until sf sync prune.
    if !local {
        row["chunks"] = plain_text(&json!(files).to_string()).into();
        if prev.is_none() {
            replaced = manifest(sb, &id).unwrap_or_default();
        }
    }
    let mut entry = json!({
        "size": st.len(),
        "mtimeMs": mtime_ms(&st),
        "id": id, "tools": tools, "last": cursor.last, "calls": cursor.calls,
        "version": version,
        "bytes": bytes,
        "lines": lines,
        "tailHash": hash_before(&e.path, bytes).unwrap_or_default(),
        "files": files,
        "openFrom": open_from,
        "openLines": open_lines,
        "turn": turn,
        "ended": ended,
        "titleHash": title_hash(e.title.as_deref()),
    });
    if local {
        entry["local"] = true.into();
    }
    Ok(Some(Ready {
        size: messages.iter().chain(&steps).filter_map(|r| r["body"].as_str()).map(str::len).sum(),
        id,
        path: e.path.clone(),
        title: meta.get("title").and_then(Value::as_str).map(String::from),
        row,
        first: prev.is_none(),
        messages,
        steps,
        lines: lines - prev.as_ref().map_or(0, |p| p.lines),
        entry,
        folder,
        uploaded,
        replaced,
    }))
}

#[cfg(test)]
mod tests {
    #[test]
    fn partial_lines_wait_but_truncated_reads_fail() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        let end = std::fs::metadata(path).unwrap().len();
        let scan = |to| super::lines_between(path, 0, to, |e| e.kind(), |_, _| Ok(()));
        assert_eq!(scan(2), Ok(()));
        assert_eq!(scan(end + 1), Err(std::io::ErrorKind::UnexpectedEof));
    }

    /// sync-state.json keeps file dates as fractional milliseconds and compares them
    /// exactly; reading one back a bit off made unchanged sessions upload every run.
    #[test]
    fn file_dates_read_back_exactly() {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..200_000 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            let ms = 1.6e12 + (x % 300_000_000_000) as f64 + (x % 1_000_000) as f64 / 1e6;
            let text = serde_json::json!({ "mtimeMs": ms }).to_string();
            let back: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(back["mtimeMs"].as_f64(), Some(ms), "{text}");
        }
    }
}
