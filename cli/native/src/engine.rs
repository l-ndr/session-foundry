//! Uploads: sessions, as cli/src/sync/engine.ts reads them back. sync-state.json
//! holds how far each one went up, so the next run sends only what is new.

use crate::catalog::follow;
use crate::agents::{ends_turn, goes_on, mtime_ms, whole_words, Agent, Said, SessionInfo, TITLE};
use crate::crypto::{plain_blob, plain_text, random, sha256_hex};
use crate::js::{one_line, str_of, trim, truncate_middle, truthy};
use crate::redact::{Redactor, Redactors, REDACT_VERSION};
use crate::slim::{slim_line, SLIM_VERSION};
use crate::steps::{Steps, MAX_MESSAGE};
use crate::api::{Api, Code, Error, Link};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;

/// engine.ts MAX_MB: the transcript of a session bigger than this on disk goes up only once allowed.
pub const MAX_MB: f64 = 100.0;
/// Bytes of transcript per file; about 0.7 MB once compressed.
const FILE_BYTES: usize = 4_000_000;
const TAIL_CHECK: u64 = 4096;
/// Sessions saved together: at most this many, or this much text. A request has a session's record and all its
/// rows, so a first upload is one round trip for fifty sessions.
const BATCH_SESSIONS: usize = 50;
const BATCH_BYTES: usize = 1_500_000;
/// The contract takes 2 MB a request, and a provider may count it with other spaces than sf's.
const REQUEST_BYTES: usize = 1_700_000;
/// Links to put files are asked for this many at a time.
const LINKS_AT_ONCE: usize = 8;

pub fn cloud_id(machine: &str, agent: Agent, account: &str, native_id: &str) -> String {
    sha256_hex(format!("{machine}:{}:{account}:{native_id}", agent.name()).as_bytes())[..32].to_string()
}

/// What stops the whole run (signed out, an older provider, or no answer: but see alone_unanswered), or only one session.
pub enum Failure {
    Fatal(Error),
    Session(String),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        if e.passes() || matches!(e.code, Code::SignedOut | Code::Denied | Code::Unsupported | Code::Moved) {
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

/// `parts`: the subagents' transcripts, which are no sessions of their own (catalog.rs list_all).
pub fn push(sb: &mut Api, entries: &[SessionInfo], parts: &[SessionInfo], o: &PushOptions) -> Result<PushResult, Error> {
    // A second uploader could retire the checkpoint's files while we scan.
    let _lock = if o.dry_run {
        None
    } else {
        Some(crate::work::Lock::take("sync.lock").ok_or_else(|| Error::local("Another sync is already running on this machine."))?)
    };
    let mut state = load_state();
    follow(&mut state, entries);
    follow(&mut state, parts);
    let started = Instant::now();
    // What a session was last uploaded with. Raise the number after `s` when steps.rs makes something else of it.
    let version = format!("{SLIM_VERSION}@{}+{REDACT_VERSION}+s4:{}", o.machine_id, sb.project_id());
    // A provider can be without files: then it has the conversations, and the transcripts stay here.
    // A dry run asks nothing of it.
    let files = (o.files || o.transcripts || !o.allow.is_empty()) && (o.dry_run || sb.has("files_put"));
    let mut held = vec![];
    // Those held back go up without their transcript files.
    let todo: Vec<(&SessionInfo, bool)> = entries
        .iter()
        .filter_map(|e| {
            let large = files && o.transcripts && over_limit(e, &state, o);
            if large {
                held.push(e.path.clone());
            }
            let local = large || !files || !(o.transcripts || o.allow.contains(&e.path));
            changed(e, checkpoint(&state, e, o.machine_id), &version, local).then_some((e, local))
        })
        .collect();
    let mut result = PushResult { sessions: 0, lines: 0, skipped: entries.len() - todo.len(), pending: 0, pending_bytes: 0, failed: vec![], failed_paths: vec![], held, files: 0 };
    // A document that a subagent wrote is its session's.
    let owners: HashMap<_, _> = entries.iter().map(|e| ((e.agent.map(Agent::name), &e.account, &e.native_id), e)).collect();
    let file_entries: Vec<SessionInfo> = if o.files && files {
        let of = |p: &SessionInfo| owners.get(&(p.agent.map(Agent::name), &p.account, p.part_of.as_ref()?)).map(|e| SessionInfo { native_id: e.native_id.clone(), ..p.clone() });
        entries.iter().cloned().chain(parts.iter().filter_map(of)).collect()
    } else {
        vec![]
    };
    let files_pending = crate::files::pending(sb, &file_entries, o.machine_id);
    // Those an sf before 2.28 took for sessions.
    let strays: Vec<&SessionInfo> = parts.iter().filter(|p| state.contains_key(&p.path)).collect();
    if o.dry_run {
        result.pending = todo.len() + strays.len();
        result.pending_bytes = todo.iter().filter_map(|(e, _)| std::fs::metadata(&e.path).ok()).map(|m| m.len()).sum();
        result.files = files_pending;
        return Ok(result);
    }
    hide_strays(sb, &strays, o.machine_id, &mut state)?;
    if todo.is_empty() && files_pending == 0 {
        return Ok(result);
    }
    clear_interrupted(sb, &mut state)?;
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
        match read_session(sb, e, o, &version, &state, red, local) {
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
            Err(Failure::Fatal(f)) if sb.alone_unanswered(&f, false) => result.fail(e.id_label(), &e.path, f.message),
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
        let up = |e: &SessionInfo| checkpoint(&state, e, o.machine_id).is_some_and(|s| s["version"] == version);
        let ready = |e: &SessionInfo| up(e) || (e.part_of.is_some() && owners.get(&(e.agent.map(Agent::name), &e.account, &e.native_id)).is_some_and(|o| up(o)));
        let r = crate::files::sync(sb, &file_entries, o.machine_id, &ready)?;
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
    /// Without transcript files of its own.
    local: bool,
    messages: Vec<Value>,
    steps: Vec<Value>,
    /// How much text that is, about.
    size: usize,
    lines: u64,
    /// For sync-state.json, once it is saved.
    entry: Value,
    /// Files this run added, deleted again if the rows can't be saved, and those they replace.
    uploaded: Vec<String>,
    replaced: Vec<String>,
}

/// Saves the sessions read so far and empties the list. One that is refused doesn't hold up the others.
fn save(sb: &mut Api, batch: &mut Vec<Ready>, state: &mut Map<String, Value>, result: &mut PushResult) -> Result<(), Error> {
    let mut ready = std::mem::take(batch);
    if ready.is_empty() {
        return Ok(());
    }
    let mut fatal = None;
    // The files that sessions read whole had before: an earlier upload's, which this machine knows nothing of.
    let whole: Vec<String> = ready.iter().filter(|r| r.first && !r.local).map(|r| r.id.clone()).collect();
    if !whole.is_empty() {
        match manifests(sb, &whole) {
            Ok(mut had) => ready.iter_mut().filter(|r| r.first && !r.local).for_each(|r| r.replaced = had.remove(&r.id).unwrap_or_default()),
            Err(e) if matches!(Failure::from(e.clone()), Failure::Fatal(_)) => fatal = Some(e),
            Err(_) => {} // the old ones stay, which costs only room
        }
    }
    // Written down before any row lets go of them, so that they are deleted later if this run ends in between.
    let replaced: Vec<String> = ready.iter().flat_map(|r| paths(&r.id, &r.replaced)).collect();
    if !replaced.is_empty() {
        unsettled(&replaced, true);
    }
    let mut saved: Vec<&Ready> = Vec::new();
    if fatal.is_none() {
        fatal = save_rows(sb, &ready.iter().collect::<Vec<_>>(), &mut saved, result);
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
    for r in &ready {
        // The answer that it was saved may be what got lost, so the provider decides: it keeps what the session has.
        let ok = saved.iter().any(|s| std::ptr::eq(*s, r));
        if ok {
            unsettled(&paths(&r.id, &r.uploaded), false); // in use
        }
        discard(sb, &r.id, if ok { &r.replaced } else { &r.uploaded });
    }
    fatal.map_or(Ok(()), Err)
}

/// Files as `uploading` has them.
fn paths(id: &str, names: &[String]) -> Vec<String> {
    names.iter().map(|n| format!("{id}/{n}")).collect()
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

/// Deletes files their session doesn't have, or leaves them for clear_interrupted.
fn discard(sb: &mut Api, id: &str, names: &[String]) {
    if !names.is_empty() {
        let failed = sb.delete_files(id, "transcript", names).is_err();
        unsettled(&paths(id, names), failed);
    }
}

/// Deletes what an upload that was killed left behind, which no session has. One killed right after its
/// session was saved never wrote that down here: that session is read again whole, which replaces the files it
/// has now, not those it had before.
fn clear_interrupted(sb: &mut Api, state: &mut Map<String, Value>) -> Result<(), Error> {
    let left = std::fs::read_to_string(crate::paths::state("uploading")).unwrap_or_default();
    let mut sessions: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for file in left.lines() {
        // Written by an sf before 2.26, the person's id comes first.
        let mut parts = file.rsplit('/').skip(1);
        sessions.entry(parts.next().unwrap_or_default()).or_default().push(file);
    }
    for (id, files) in sessions {
        let names: Vec<String> = files.iter().filter_map(|f| f.rsplit('/').next()).map(String::from).collect();
        let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
        match sb.delete_files(id, "transcript", &names) {
            Ok(kept) => {
                if !kept.is_empty() {
                    let knows = |s: &Value| kept.iter().all(|k| s["files"].as_array().is_some_and(|f| f.iter().any(|n| n == k)));
                    state.retain(|_, s| s["id"] != id || knows(s));
                }
                unsettled(&files, false);
            }
            // Another sign-in's, which this one can't touch.
            Err(e) if matches!(e.code, Code::NotFound | Code::Invalid) => unsettled(&files, false),
            Err(e) if matches!(Failure::from(e.clone()), Failure::Fatal(_)) => return Err(e),
            Err(_) => {}
        }
    }
    Ok(())
}

/// Which of these sessions the cloud shows, of this machine only: one that signed in again as a new machine leaves
/// the old one's as they are.
fn shown_on(sb: &mut Api, machine: &str, ids: &[&str]) -> Result<Vec<String>, Error> {
    let r = sb.call("ls", &json!({ "ids": ids, "machines": [machine], "fields": ["id"] }))?;
    Ok(r["sessions"].as_array().into_iter().flatten().filter_map(|x| Some(x["id"].as_str()?.to_string())).collect())
}

/// A session's id in the cloud has its account's name in it, so after sf accounts rename its sessions go up as
/// new ones. Each takes the place of the one it was, which is hidden as sf rm does.
fn retire_renamed(sb: &mut Api, saved: &[&Ready], state: &Map<String, Value>) -> Result<(), Error> {
    let was: Vec<(&str, &Ready)> = saved.iter().filter_map(|r| Some((state.get(&r.path)?["id"].as_str().filter(|id| *id != r.id)?, *r))).collect();
    let Some((_, one)) = was.first() else { return Ok(()) };
    let olds: Vec<&str> = was.iter().map(|(id, _)| *id).collect();
    let shown = shown_on(sb, one.row["machine_id"].as_str().unwrap_or_default(), &olds)?;
    let back: Vec<&str> = was.iter().filter(|(id, _)| shown.iter().any(|s| s == id)).map(|(_, r)| r.id.as_str()).collect();
    if back.is_empty() {
        return Ok(());
    }
    // Shown before the old one is hidden: under a name it had before, it was hidden itself.
    sb.call("restore", &json!({ "ids": back }))?;
    sb.call("rm", &json!({ "ids": shown })).map(|_| ())
}

/// Hides the sessions that subagents' transcripts were saved as, the way sf rm does, so sf restore brings one back.
fn hide_strays(sb: &mut Api, strays: &[&SessionInfo], machine: &str, state: &mut Map<String, Value>) -> Result<(), Error> {
    for some in strays.chunks(500) {
        let ids: Vec<&str> = some.iter().filter_map(|p| state[&p.path]["id"].as_str()).collect();
        let shown = shown_on(sb, machine, &ids)?;
        if !shown.is_empty() {
            sb.call("rm", &json!({ "ids": shown }))?;
        }
        some.iter().for_each(|p| drop(state.remove(&p.path)));
        save_state(state);
    }
    Ok(())
}

/// The transcript files each of these sessions has.
fn manifests(sb: &mut Api, ids: &[String]) -> Result<HashMap<String, Vec<String>>, Error> {
    let mut had = HashMap::new();
    for deleted in [false, true] {
        let left: Vec<&String> = ids.iter().filter(|id| !had.contains_key(*id)).collect();
        if left.is_empty() { break }
        let r = sb.call("ls", &json!({ "ids": left, "fields": ["chunks"], "deleted": deleted }))?;
        for s in r["sessions"].as_array().into_iter().flatten() {
            let names = s["chunks"].as_str().and_then(|c| c.strip_prefix("p1.")).and_then(|c| serde_json::from_str(c).ok()).unwrap_or_default();
            had.insert(s["id"].as_str().unwrap_or_default().to_string(), names);
        }
    }
    Ok(had)
}

/// Saves these sessions, as many in a request as go in one. Those that are in go to `saved`, those that were
/// refused to `result`; what stops the run is given back.
fn save_rows<'a>(sb: &mut Api, ready: &[&'a Ready], saved: &mut Vec<&'a Ready>, result: &mut PushResult) -> Option<Error> {
    let mut rest = ready.iter().map(|r| (*r, parts(r))).peekable();
    while let Some((r, own)) = rest.next() {
        let mut together = vec![r];
        let mut body = own;
        // One that takes several requests has them to itself.
        if body.len() == 1 {
            let mut size = body[0].len();
            while let Some((_, next)) = rest.peek().filter(|(_, p)| p.len() == 1 && size + p[0].len() < REQUEST_BYTES) {
                size += next[0].len() + 1;
                let (r, mut next) = rest.next().unwrap();
                together.push(r);
                body[0].push(',');
                body[0].push_str(&next.remove(0));
            }
        }
        let sent = body.iter().try_fold(json!({}), |_, part| {
            let r = sb.call_text("store_write", &format!("{{\"sessions\":[{part}]}}"))?;
            // A part that was refused: what follows it would say that all of it is there.
            if together.len() == 1 && !r["failed"].as_array().is_none_or(Vec::is_empty) { Err(Stop::Refused(r)) } else { Ok(r) }
        });
        let answer = match sent {
            Ok(r) | Err(Stop::Refused(r)) => r,
            // It may be the size of the request that got no answer. Alone, each is as small as it gets.
            Err(Stop::Failed(e)) if e.passes() && together.len() > 1 => {
                for r in together {
                    if let Some(e) = save_rows(sb, &[r], saved, result) {
                        return Some(e);
                    }
                }
                continue;
            }
            Err(Stop::Failed(e)) if together.len() == 1 && sb.alone_unanswered(&e, true) => {
                result.fail(r.title.clone(), &r.path, e.message);
                continue;
            }
            Err(Stop::Failed(e)) => match Failure::from(e) {
                Failure::Fatal(e) => return Some(e),
                Failure::Session(why) => {
                    together.iter().for_each(|r| result.fail(r.title.clone(), &r.path, why.clone()));
                    continue;
                }
            },
        };
        sb.answered();
        let failed = answer["failed"].as_array().cloned().unwrap_or_default();
        for r in together {
            match failed.iter().find(|f| f["id"] == r.id.as_str()) {
                None => saved.push(r),
                // This machine was removed: so it is for all of them.
                Some(f) if f["code"] == "denied" => return Some(Error::of(f)),
                Some(f) => result.fail(r.title.clone(), &r.path, Error::of(f).message),
            }
        }
    }
    None
}

enum Stop {
    Failed(Error),
    Refused(Value),
}

impl From<Error> for Stop {
    fn from(e: Error) -> Self {
        Stop::Failed(e)
    }
}

/// A session as store_write takes it: whole, or in parts that each fit in a request. Each part of a first
/// upload says what the session has from its first row up to the next part's, so that whatever was there goes
/// without a moment in which readers miss something, and a part can be sent twice. Only the last says it is all there.
fn parts(r: &Ready) -> Vec<String> {
    let mut parts: Vec<Map<String, Value>> = vec![Map::new()];
    let record = r.row.to_string().len() + 200;
    let mut size = record;
    for (kind, rows) in [("messages", &r.messages), ("steps", &r.steps)] {
        let replace = |part: &mut Map<String, Value>, from: &Value| {
            if r.first {
                part.entry("replace").or_insert_with(|| json!({}))[kind] = json!({ "from": from });
            }
        };
        replace(parts.last_mut().unwrap(), &json!(0));
        for row in rows {
            let bytes = row.to_string().len() + 1;
            if size + bytes > REQUEST_BYTES && size > record {
                let was = parts.last_mut().unwrap();
                if r.first {
                    was["replace"][kind]["to"] = row["seq"].clone();
                }
                parts.push(Map::new());
                replace(parts.last_mut().unwrap(), &row["seq"]);
                size = record;
            }
            size += bytes;
            let list = parts.last_mut().unwrap().entry(kind).or_insert_with(|| json!([]));
            list.as_array_mut().unwrap().push(row.clone());
        }
    }
    let last = parts.len() - 1;
    parts.into_iter().enumerate().map(|(i, mut part)| {
        part.insert("record".into(), r.row.clone());
        if i < last {
            part.insert("partial".into(), true.into());
        }
        Value::Object(part).to_string()
    }).collect()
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
        links.insert(id.to_owned(), Some((parent.map(String::from), end, message)));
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
        let (parent, end, message) = match links.get_mut(&id).map(Option::take) {
            Some(Some(link)) => link,
            // A loop: lines written out of order, as in a copied cloud session. What is before it would be lost.
            Some(None) => return Ok((cursor, None)),
            None if active.len() * 2 < count => return Ok((cursor, None)),
            None => break,
        };
        if message { active.insert(end); }
        leaf = parent;
    }
    Ok((cursor, Some(active)))
}

/// Reads what is new of a session and uploads its transcript files; with `local`
/// it has none. None when the transcript is gone.
fn read_session(
    sb: &mut Api,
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
        // Files are taken only for a session that is there. One that is keeps its record until all of it is up.
        let r = sb.call("store_write", &json!({ "sessions": [{ "record": row, "partial": true }] }))?;
        if let Some(f) = r["failed"].get(0) {
            return Err(Error::of(f).into());
        }
    }

    let partial = prev.as_ref().is_some_and(|p| p.open_from < p.bytes);
    let mut files: Vec<String> = match &prev {
        Some(p) if partial => p.files[..p.files.len().saturating_sub(1)].to_vec(),
        Some(p) => p.files.clone(),
        None => vec![],
    };
    // Without files of its own it replaces none: the copy that was up stays, until sf sync prune.
    let replaced: Vec<String> = match &prev {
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

    // Named beforehand, so that where to put them is asked for together: as many as there can be, and a last one more.
    let names: Vec<String> = if local { vec![] } else {
        (files.len()..=files.len() + (st.len() - bytes) as usize / FILE_BYTES + 1).map(|i| format!("{i:06}-{}", crate::crypto::hex(&random::<6>()))).collect()
    };
    let had = files.len();

    let mut run = || -> Result<(), Failure> {
        // A full file is compressed and uploaded on a second thread
        // while the next one is redacted, so the two take turns on two cores
        // instead of one after the other. At most two files are in memory.
        std::thread::scope(|s| -> Result<(), Failure> {
            let (tx, rx) = std::sync::mpsc::sync_channel::<(String, Vec<u8>)>(0);
            // The upload thread says when it has finished a file, so a very long line
            // can wait for it instead of being held in memory at the same time.
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            let (sb, uploaded, id, names) = (&mut *sb, &mut uploaded, &id, &names);
            let mut links: Vec<Link> = Vec::new();
            let worker = s.spawn(move || -> Result<(), Failure> {
                for (name, buf) in rx {
                    let data = plain_blob(buf);
                    unsettled(&paths(id, &[name.clone()]), true);
                    // Asked for with those that come next, and again for one that waited until it was no longer good.
                    let mut link = links.iter().find(|l| l.name == name).cloned();
                    if link.is_none() {
                        let mut next: Vec<String> = names.iter().skip_while(|n| **n != name).take(LINKS_AT_ONCE).cloned().collect();
                        if next.is_empty() {
                            next.push(name.clone());
                        }
                        links = sb.links(id, "transcript", &next)?;
                        link = links.iter().find(|l| l.name == name).cloned();
                    }
                    let mut put = link.map_or(Ok(()), |l| sb.put(&l, &data));
                    if matches!(&put, Err(e) if !e.passes()) {
                        put = sb.links(id, "transcript", &[name.clone()])?.first().map_or(Ok(()), |l| sb.put(l, &data));
                    }
                    put?;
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
                // Redaction can make a transcript longer, though hardly by a whole file.
                let i = files.len();
                let name = names.get(i - had).cloned().unwrap_or_else(|| format!("{i:06}-{}", crate::crypto::hex(&random::<6>())));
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
        discard(sb, &id, &uploaded);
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
            json!({ "seq": seq, "body": plain_text(&Value::Object(body).to_string()) })
        })
        .collect();
    let tools = std::mem::take(&mut steps.tools);
    let steps: Vec<Value> = std::mem::take(&mut steps.rows)
        .into_iter()
        .map(|r| json!({ "seq": r.seq, "turn": r.turn, "body": plain_text(&Value::Array(r.steps).to_string()) }))
        .collect();
    row["line_count"] = lines.into();
    // Without files of its own, the session keeps whatever transcript was up before, until sf sync prune.
    if !local {
        row["chunks"] = plain_text(&json!(files).to_string()).into();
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
        local,
        messages,
        steps,
        lines: lines - prev.as_ref().map_or(0, |p| p.lines),
        entry,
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
