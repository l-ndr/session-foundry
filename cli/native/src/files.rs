//! Documents a session wrote (specs, reports, notes), so they can be read from
//! any machine with `sf files`. The paths come from the transcript: Claude's
//! Write, Edit, MultiEdit and NotebookEdit calls and Codex's apply_patch
//! headers. Only document types go up (DOC_TYPES), each at most MAX_FILE, at
//! most MAX_PER_SESSION per session, redacted like everything else and
//! compressed, each under its hash, and are then listed with the session. Code
//! stays in git; secrets, binaries and big files stay here.
//!
//! It runs with every upload, after the sessions: a transcript that hasn't
//! changed since its last look costs one stat. files-state.json remembers how
//! far each transcript was read and what each file was when it went up.

use crate::agents::{mtime_ms, Agent, SessionInfo};
use crate::crypto::{plain_blob, sha256_hex};
use crate::engine::Failure;
use crate::js::str_of;
use crate::redact::{Redactors, REDACT_VERSION};
use crate::api::{Api, Error};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// Raised when what is uploaded or how changes, so every session is read again.
const FILES_VERSION: &str = "f3";
/// Bigger files are not documents someone reads; they stay on the machine.
pub const MAX_FILE: u64 = 1_000_000;
/// Files kept per session; the first ones written win.
pub const MAX_PER_SESSION: usize = 100;
/// The types that go up: written to be read by a person.
pub const DOC_TYPES: &[&str] = &["md", "markdown", "mdx", "txt", "rst", "adoc", "asciidoc", "org", "tex", "html", "htm", "csv", "tsv"];
/// Folders whose files never go up, whatever their type.
const PRIVATE_DIRS: &[&str] = &[".git", "node_modules", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".password-store"];
/// Words in a file name that mean it holds secrets.
const SECRET_NAMES: &[&str] = &["secret", "credential", "password", "passwd", "token", "private", "apikey", "api-key", "api_key"];
/// How long reading a file in a macOS-protected folder may take.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

// A request can fail, be denied or still be running at the checkpoint.
// Only a matching successful result makes a path eligible in this scan.
type Pending = std::collections::HashMap<String, Vec<String>>;

// Accept standalone apply_patch invocations only. Quoting a patch in a shell
// command (for example, writing a tutorial) doesn't mean it ran.
fn shell_patch(args: &Value) -> Option<&str> {
    let script = if let Some(argv) = args["command"].as_array() {
        match argv.as_slice() {
            [cmd, patch] if cmd == "apply_patch" => return patch.as_str(),
            [shell, flag, script] if matches!(Path::new(shell.as_str()?).file_name()?.to_str()?, "sh" | "bash" | "zsh")
                && (flag == "-c" || flag == "-lc") => script.as_str()?,
            _ => return None,
        }
    } else {
        str_of(args, "cmd").or_else(|| str_of(args, "command"))?
    };
    let (header, body) = script.trim().split_once('\n')?;
    let marker = header.strip_prefix("apply_patch")?.trim().strip_prefix("<<")?.trim();
    let marker = marker.trim_matches(['\'', '"']);
    let (patch, end) = body.rsplit_once('\n')?;
    (marker == end && !marker.is_empty() && !patch.lines().any(|l| l == marker)).then_some(patch)
}

fn patch_succeeded(text: &str) -> bool {
    if text.starts_with('{') {
        return serde_json::from_str::<Value>(text).is_ok_and(|r| r["metadata"]["exit_code"] == 0);
    }
    // exec_command adds a timing header around the patch tool's own output.
    // Check only the header: a failure can quote a success in its diagnostic.
    let mut lines = text.lines();
    let mut first = lines.next();
    if first.is_some_and(|s| s.starts_with("Wall time: ")) && lines.next() == Some("Output:") {
        first = lines.next();
    }
    matches!(first, Some("Exit code: 0" | "Success. Updated the following files:"))
}

fn written(agent: Agent, line: &Value, pending: &mut Pending) -> Vec<String> {
    let mut out = vec![];
    match agent {
        Agent::Claude => {
            let Some(blocks) = line["message"]["content"].as_array() else { return out };
            for b in blocks {
                match (str_of(line, "type"), str_of(b, "type")) {
                    (Some("assistant"), Some("tool_use")) => {
                        let Some(id) = str_of(b, "id") else { continue };
                        let path = match str_of(b, "name") {
                            Some("Write" | "Edit" | "MultiEdit") => str_of(&b["input"], "file_path"),
                            Some("NotebookEdit") => str_of(&b["input"], "notebook_path"),
                            _ => None,
                        };
                        if let Some(path) = path {
                            pending.insert(id.into(), vec![path.into()]);
                        }
                    }
                    (Some("user"), Some("tool_result")) => {
                        let Some(id) = str_of(b, "tool_use_id") else { continue };
                        if let Some(paths) = pending.remove(id) {
                            if !crate::js::truthy(b.get("is_error")) {
                                out.extend(paths);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        Agent::Codex if str_of(line, "type") == Some("response_item") => {
            let p = &line["payload"];
            let Some(id) = str_of(p, "call_id") else { return out };
            match str_of(p, "type") {
                Some("custom_tool_call" | "function_call") => {
                    let args = str_of(p, "arguments").and_then(|a| serde_json::from_str::<Value>(a).ok()).unwrap_or_default();
                    let patch = match str_of(p, "name") {
                        Some("apply_patch") => str_of(p, "input").or_else(|| str_of(&args, "patch")),
                        Some("exec_command" | "shell" | "shell_command") => shell_patch(&args),
                        _ => None,
                    };
                    let Some(patch) = patch.map(str::trim) else { return out };
                    if !patch.starts_with("*** Begin Patch") || !patch.ends_with("*** End Patch") { return out }
                    let mut paths = vec![];
                    for l in patch.lines() {
                        if let Some(path) = l.strip_prefix("*** Add File: ").or_else(|| l.strip_prefix("*** Update File: ")) {
                            paths.push(path.trim().to_string());
                        } else if let (Some(path), Some(last)) = (l.strip_prefix("*** Move to: "), paths.last_mut()) {
                            *last = path.trim().to_string();
                        }
                    }
                    if let Some(dir) = str_of(&args, "workdir").or_else(|| str_of(&args, "cwd")) {
                        for path in &mut paths {
                            *path = Path::new(dir).join(&*path).to_string_lossy().into_owned();
                        }
                    }
                    if !paths.is_empty() { pending.insert(id.into(), paths); }
                }
                Some("custom_tool_call_output" | "function_call_output") => {
                    let Some(paths) = pending.remove(id) else { return out };
                    let Some(text) = str_of(p, "output") else { return out };
                    if patch_succeeded(text) {
                        out = paths;
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
    out
}

/// Whether a file of this name and place may go up at all: a document type, not
/// in a private folder, and not named like a secret.
pub fn is_document(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    let lower = name.to_lowercase();
    if lower.starts_with(".env") || SECRET_NAMES.iter().any(|w| lower.contains(w)) {
        return false;
    }
    if path.components().any(|c| matches!(c, Component::Normal(s) if PRIVATE_DIRS.iter().any(|d| s == *d))) {
        return false;
    }
    let ext = lower.rsplit_once('.').map_or("", |(_, e)| e);
    DOC_TYPES.contains(&ext)
}

/// The absolute path, with `.` and `..` worked out without asking the disk
/// (a stat in a protected folder can wait forever).
fn absolute(path: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let p = Path::new(path);
    let joined = if p.is_absolute() { p.to_path_buf() } else { Path::new(cwd?).join(p) };
    // Not resolve() for one that stays relative: it would start from this program's folder.
    joined.is_absolute().then(|| crate::paths::resolve(&joined))
}

/// How sf files shows a path: relative to the session's folder when inside it,
/// else from ~, else as it is.
pub fn shown(path: &Path, cwd: Option<&str>) -> String {
    if let Some(rel) = cwd.and_then(|c| path.strip_prefix(c).ok()).filter(|r| !r.as_os_str().is_empty()) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    let home = crate::paths::home();
    if let Ok(rel) = path.strip_prefix(&home) {
        return format!("~/{}", rel.to_string_lossy().replace('\\', "/"));
    }
    path.to_string_lossy().into_owned()
}

fn load_state(entries: &[SessionInfo]) -> Map<String, Value> {
    let mut state = crate::paths::read_state("files-state.json");
    crate::catalog::follow(&mut state, entries);
    state
}

fn save_state(s: &Map<String, Value>) {
    crate::paths::write_state("files-state.json", s);
}

/// With the machine: signed in as another one (revoked, or in another project), its files aren't there yet.
fn version(sb: &Api, machine_id: &str) -> String {
    format!("{FILES_VERSION}@{machine_id}+{REDACT_VERSION}:{}", sb.project_id())
}

fn destination(e: &SessionInfo, machine: &str) -> String {
    crate::engine::cloud_id(machine, e.agent.unwrap_or(Agent::Claude), &e.account, &e.native_id)
}

/// A new write or an earlier read failure can leave documents to upload.
fn needs_look(e: &SessionInfo, state: &Map<String, Value>, machine: &str, version: &str) -> bool {
    let Ok(st) = std::fs::metadata(&e.path) else { return false };
    let Some(prev) = state.get(&e.path) else { return true };
    prev.get("retry").is_some()
        || prev["session"] != destination(e, machine)
        || prev.get("v").and_then(Value::as_str) != Some(version)
        || prev.get("size").and_then(Value::as_u64) != Some(st.len())
        || prev.get("mtimeMs").and_then(Value::as_f64) != Some(mtime_ms(&st))
}

/// How many sessions have files to look at (for a dry run).
pub fn pending(sb: &Api, entries: &[SessionInfo], machine_id: &str) -> usize {
    let (state, version) = (load_state(entries), version(sb, machine_id));
    entries.iter().filter(|e| needs_look(e, &state, machine_id, &version)).count()
}

pub struct FilesResult {
    pub uploaded: usize,
    pub failed: Vec<(Option<String>, String)>,
}

/// Upload new and changed documents once the session's row exists in the cloud.
pub fn sync(sb: &mut Api, entries: &[SessionInfo], machine_id: &str, ready: &dyn Fn(&SessionInfo) -> bool) -> Result<FilesResult, Error> {
    let mut state = load_state(entries);
    let version = version(sb, machine_id);
    let project = sb.project_id();
    let mut out = FilesResult { uploaded: 0, failed: vec![] };
    let mut redactors = Redactors::default();
    let mut blocked: Vec<String> = Vec::new();
    let mut unsaved = 0;
    for e in entries {
        if !needs_look(e, &state, machine_id, &version) || !ready(e) {
            continue;
        }
        crate::work::moving();
        let Ok(st) = std::fs::metadata(&e.path) else { continue };
        let entry = state.get(&e.path).cloned().unwrap_or_else(|| json!({}));
        let session = destination(e, machine_id);
        let same = entry["session"] == session && entry["project"] == project;
        let from = entry["scanned"].as_u64().filter(|&b| same && entry["v"] == version && b <= st.len()
            && entry["tail"] == crate::engine::hash_before(&e.path, b).unwrap_or_default()).unwrap_or(0);
        let mut paths = if same { entry["paths"].as_object().cloned().unwrap_or_default() } else { Map::new() };
        let mut pending = if from == 0 {
            paths.values_mut().for_each(|v| *v = json!({ "name": v.get("name") }));
            Pending::new()
        } else {
            serde_json::from_value(entry["pending"].clone()).unwrap_or_default()
        };
        let mut changed = BTreeSet::new();
        let mut consider = |p: String| {
            let Some(abs) = absolute(&p, e.cwd.as_deref()) else { return };
            let key = abs.to_string_lossy().into_owned();
            if (paths.len() < MAX_PER_SESSION || paths.contains_key(&key)) && is_document(&abs) {
                paths.entry(key.clone()).or_insert_with(|| json!({}));
                changed.insert(key);
            }
        };
        // A retry belongs to this branch only. On a rewrite, scan for successful edits again.
        if let Some(retry) = entry["retry"].as_array().filter(|_| from > 0) {
            for path in retry.iter().filter_map(Value::as_str) {
                consider(path.to_owned());
            }
        }
        let agent = e.agent.unwrap_or(Agent::Claude);
        let scanned = match scan(&e.path, from, st.len(), agent, &mut pending, consider) {
            Ok(n) => n,
            Err(err) => {
                out.failed.push((e.id_label(), err));
                continue;
            }
        };
        let (n, retry) = match upload_session(sb, e, machine_id, changed, &mut paths, &mut redactors, &mut blocked) {
            Ok(result) => result,
            Err(Failure::Fatal(err)) if sb.alone_unanswered(&err, false) => {
                out.failed.push((e.id_label(), err.message));
                continue;
            }
            Err(Failure::Fatal(err)) => {
                save_state(&state);
                return Err(err);
            }
            Err(Failure::Session(msg)) => {
                // No checkpoint on upload failure. The next run finds any copies already stored.
                out.failed.push((e.id_label(), msg));
                continue;
            }
        };
        sb.answered();
        out.uploaded += n;
        let mut next = json!({
            "v": version, "session": session, "project": project, "size": st.len(), "mtimeMs": mtime_ms(&st),
            "scanned": scanned, "tail": crate::engine::hash_before(&e.path, scanned),
            "paths": paths, "pending": pending,
        });
        if !retry.is_empty() {
            out.failed.push((e.id_label(), "sf-check could not read some documents. Check file permissions and run sf sync again.".into()));
            next["retry"] = json!(retry);
        }
        state.insert(e.path.clone(), next);
        unsaved += 1;
        if unsaved == 50 {
            unsaved = 0;
            save_state(&state);
        }
    }
    if unsaved > 0 {
        save_state(&state);
    }
    Ok(out)
}

/// Save only complete lines, including requests whose results will arrive later.
fn scan(file: &str, from: u64, to: u64, agent: Agent, pending: &mut Pending, mut add: impl FnMut(String)) -> Result<u64, String> {
    let mut pos = from;
    crate::engine::lines_between(file, from, to, |e| e.to_string(), |raw, end| {
        pos = end;
        if raw.contains("tool_use") || raw.contains("call_id") {
            if let Ok(j) = serde_json::from_str::<Value>(&raw) {
                written(agent, &j, pending).into_iter().for_each(&mut add);
            }
        }
        Ok(())
    })?;
    Ok(pos)
}

/// Metadata and bytes, omitting the bytes of an oversized file.
type Document = (std::fs::Metadata, Option<Vec<u8>>);

fn read(path: &Path, previous: &Value, blocked: &mut Vec<String>) -> io::Result<Option<Document>> {
    let size = previous["size"].as_u64();
    let time = previous["mtimeMs"].as_f64();
    let get = move |p: PathBuf| -> io::Result<Option<Document>> {
        // Not followed: a link could point anywhere.
        let m = std::fs::symlink_metadata(&p)?;
        if !m.is_file() || (size == Some(m.len()) && time == Some(mtime_ms(&m))) {
            return Ok(None);
        }
        let data = if m.len() <= MAX_FILE { Some(std::fs::read(&p)?) } else { None };
        Ok(Some((m, data)))
    };
    let home = crate::paths::home().to_string_lossy().into_owned();
    let Some(root) = crate::redact::protected_root(&path.to_string_lossy(), &home, cfg!(target_os = "macos")) else { return get(path.to_path_buf()) };
    if blocked.contains(&root) {
        return Err(io::ErrorKind::TimedOut.into());
    }
    let p = path.to_path_buf();
    match crate::redact::list_within(move || get(p), READ_TIMEOUT) {
        Some(r) => r,
        None => {
            blocked.push(root);
            Err(io::ErrorKind::TimedOut.into())
        }
    }
}

fn upload_session(
    sb: &mut Api,
    e: &SessionInfo,
    machine_id: &str,
    keys: BTreeSet<String>,
    paths: &mut Map<String, Value>,
    redactors: &mut Redactors,
    blocked: &mut Vec<String>,
) -> Result<(usize, Vec<String>), Failure> {
    if keys.is_empty() { return Ok((0, vec![])) }
    let mut retry = Vec::new();
    let session = destination(e, machine_id);
    let mut rows = Vec::new();
    // By name: each distinct document goes up once.
    let mut copies: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut replaced = HashSet::new();
    for key in keys {
        let rec = paths.get(&key).cloned().unwrap_or_else(|| json!({}));
        let abs = PathBuf::from(&key);
        // Gone (or deleted by the agent): what went up before stays, as the session left it.
        let (m, data) = match read(&abs, &rec, blocked) {
            Ok(Some(doc)) => doc,
            Ok(None) => continue,
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => continue,
            Err(_) => {
                retry.push(key);
                continue;
            }
        };
        let (size, mtime) = (m.len(), mtime_ms(&m));
        let mut next = json!({ "size": size, "mtimeMs": mtime });
        // The copy in the cloud, kept track of while the file is too big or binary: the next one that goes up replaces it.
        let old = rec.get("name").and_then(Value::as_str).map(String::from);
        if let Some(old) = &old {
            next["name"] = old.clone().into();
        }
        let text = match data.map(String::from_utf8) {
            None => {
                next["skip"] = "large".into();
                paths.insert(key, next);
                continue;
            }
            Some(Ok(t)) if !t.contains('\0') => t,
            Some(_) => {
                next["skip"] = "binary".into();
                paths.insert(key, next);
                continue;
            }
        };
        let red = redactors.of(e.cwd.as_deref()).map_err(Failure::Session)?;
        let clean = red.text(&text);
        drop(text);
        let name = sha256_hex(clean.as_bytes())[..32].to_string();
        copies.entry(name.clone()).or_insert_with(|| plain_blob(clean.into_bytes()));
        let path = red.text(&shown(&abs, e.cwd.as_deref()));
        rows.push(json!({
            "id": sha256_hex(format!("{session}:{key}").as_bytes())[..32].to_string(),
            "session_id": session,
            "machine_id": machine_id,
            "path": path,
            "name": name,
            "size_bytes": size,
            "updated_at": crate::agents::iso(mtime),
        }));
        if let Some(old) = old.filter(|o| *o != name) {
            replaced.insert(old);
        }
        next["name"] = name.into();
        paths.insert(key, next);
    }
    let count = rows.len();
    if count == 0 { return Ok((0, retry)) }
    // The provider says which of them it lacks: a run that ended before it wrote its state may have sent some.
    let names: Vec<String> = copies.keys().cloned().collect();
    for link in sb.links(&session, "documents", &names)? {
        if let Some(data) = copies.get(&link.name) {
            sb.put(&link, data)?;
        }
    }
    sb.call("files_put", &json!({ "session_id": session, "what": "documents", "documents": rows }))?;
    // Those they replace, but for one that another document still is: the provider keeps that.
    if !replaced.is_empty() {
        let _ = sb.delete_files(&session, "documents", &replaced.into_iter().collect::<Vec<_>>());
    }
    Ok((count, retry))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_successful_patches_count() {
        let mut pending = Pending::new();
        let mut item = |p| written(Agent::Codex, &json!({"type":"response_item","payload":p}), &mut pending);
        let patch = "*** Begin Patch\n*** Update File: a.md\n*** Move to: b.md\n*** Delete File: c.md\n*** End Patch";
        for (name, code) in [("shell", 0), ("apply_patch", 1), ("apply_patch", 0)] {
            assert!(item(json!({"type":"custom_tool_call","call_id":"1","name":name,"input":patch})).is_empty());
            let output = json!({"metadata":{"exit_code":code}}).to_string();
            let got = item(json!({"type":"custom_tool_call_output","call_id":"1","output":output}));
            assert_eq!(got, if code == 0 && name == "apply_patch" { vec!["b.md"] } else { vec![] });
        }
    }

    #[test]
    fn codex_shell_patches_require_success() {
        let patch = "*** Begin Patch\n*** Add File: notes.md\n+draft\n*** End Patch";
        let script = format!("apply_patch <<'EOF'\n{patch}\nEOF");
        for (name, args, valid) in [
            ("exec_command", json!({"cmd":script}), true),
            ("shell", json!({"command":["apply_patch",patch]}), true),
            ("shell", json!({"command":["bash","-lc",script]}), true),
            ("exec_command", json!({"cmd":format!("echo {script}")}), false),
            ("exec_command", json!({"cmd":format!("{script}\ntrue")}), false),
        ] {
            for code in [0, 1] {
                let mut pending = Pending::new();
                let mut item = |p| written(Agent::Codex, &json!({"type":"response_item","payload":p}), &mut pending);
                item(json!({"type":"function_call","call_id":"x","name":name,"arguments":args.to_string()}));
                let output = format!("Exit code: {code}\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA notes.md");
                let got = item(json!({"type":"function_call_output","call_id":"x","output":output}));
                assert_eq!(got, if valid && code == 0 { vec!["notes.md"] } else { vec![] });
            }
        }
    }

    #[test]
    fn only_documents_outside_private_places() {
        for ok in ["/w/docs/spec.md", "/w/REPORT.TXT", "/w/a/b.html", "/h/.claude/plans/p.md"] {
            assert!(is_document(Path::new(ok)), "{ok}");
        }
        for no in ["/w/src/a.ts", "/w/.env", "/w/.env.md", "/w/secrets.md", "/w/api_token.txt", "/w/.git/COMMIT_EDITMSG.txt", "/w/node_modules/x/README.md", "/h/.ssh/notes.txt", "/w/image.png", "/w/Makefile"] {
            assert!(!is_document(Path::new(no)), "{no}");
        }
    }

    #[test]
    fn paths_resolve_without_the_disk() {
        // An absolute path needs a drive on Windows, so "/w/app" alone is not one there.
        let root = if cfg!(windows) { r"C:\" } else { "/" };
        let p = |s: &str| format!("{root}{}", s.replace('/', std::path::MAIN_SEPARATOR_STR));
        let app = p("w/app");
        assert_eq!(absolute("docs/../spec.md", Some(&app)), Some(PathBuf::from(p("w/app/spec.md"))));
        assert_eq!(absolute(&p("abs/x.md"), None), Some(PathBuf::from(p("abs/x.md"))));
        assert_eq!(absolute("rel.md", None), None);
        assert_eq!(shown(Path::new(&p("w/app/docs/spec.md")), Some(&app)), "docs/spec.md");
        assert_eq!(shown(Path::new(&p("elsewhere/x.md")), Some(&app)), p("elsewhere/x.md"));
    }
}
