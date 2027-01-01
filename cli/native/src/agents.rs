//! What the upload needs from cli/src/agents/claude.ts and codex.ts: where the
//! transcripts are, a session's title and dates, and which lines are the
//! person's input or the agent's reply. Keep in step with those files.

use crate::js::{len16, one_line, str_of, text_of, trim, truthy};
use regex::Regex;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Agent {
    Claude,
    Codex,
    /// No agent, but what an add-on of this name printed (addons.rs). It has no config folder to find, so ALL leaves it out.
    Addon(&'static str),
}

impl Agent {
    pub const ALL: [Agent; 2] = [Agent::Claude, Agent::Codex];
    pub fn name(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
            Agent::Addon(name) => name,
        }
    }
    pub fn from_name(s: &str) -> Option<Agent> {
        match s {
            "claude" => Some(Agent::Claude),
            "codex" => Some(Agent::Codex),
            _ => crate::addons::agent(s),
        }
    }
    pub fn env_var(self) -> &'static str {
        match self {
            Agent::Claude => "CLAUDE_CONFIG_DIR",
            Agent::Codex => "CODEX_HOME",
            Agent::Addon(_) => "",
        }
    }
    pub fn lookalike_prefix(self) -> &'static str {
        match self {
            Agent::Claude => ".claude-",
            Agent::Codex => ".codex-",
            Agent::Addon(_) => "",
        }
    }
    /// agents/index.ts marks: a lookalike folder is the agent's only with one of these in it.
    pub fn marks(self) -> &'static [&'static str] {
        match self {
            Agent::Claude => &[".claude.json", ".credentials.json", "projects"],
            Agent::Codex => &["auth.json", "config.toml", "sessions"],
            Agent::Addon(_) => &[],
        }
    }
    pub fn default_dir(self) -> PathBuf {
        crate::paths::home().join(match self {
            Agent::Claude => ".claude",
            Agent::Codex => ".codex",
            Agent::Addon(_) => "",
        })
    }
    pub fn roots(self, dir: &Path) -> Vec<(PathBuf, u32)> {
        match self {
            Agent::Claude => vec![(dir.join("projects"), 2)],
            Agent::Codex => vec![(dir.join("sessions"), 5), (dir.join("archived_sessions"), 5)],
            Agent::Addon(_) => vec![],
        }
    }
    pub fn files(self, dir: &Path) -> Vec<PathBuf> {
        match self {
            Agent::Claude => claude_files(dir),
            Agent::Codex => codex_files(dir),
            Agent::Addon(_) => crate::addons::files(dir),
        }
    }
    pub fn info(self, file: &Path, account: &str) -> Option<SessionInfo> {
        match self {
            Agent::Claude => claude_info(file, account),
            Agent::Codex => codex_info(file, account),
            Agent::Addon(_) => crate::addons::info(self, file, account),
        }
    }
    /// agents/index.ts credentialFiles: a change means the account signed in or out.
    pub fn credential_files(self, dir: &Path) -> Vec<PathBuf> {
        match self {
            Agent::Claude => vec![dir.join(".credentials.json")],
            Agent::Codex => vec![dir.join("auth.json")],
            Agent::Addon(_) => vec![],
        }
    }
    /// The files `titles` reads, so the scheduled check notices a rename.
    pub fn title_files(self, dir: &Path) -> Vec<PathBuf> {
        match self {
            Agent::Claude => vec![],
            Agent::Codex => vec![dir.join("session_index.jsonl")],
            Agent::Addon(_) => vec![],
        }
    }
    pub fn titles(self, dir: &Path) -> Option<HashMap<String, String>> {
        match self {
            Agent::Claude => None,
            Agent::Codex => Some(codex_titles(dir)),
            Agent::Addon(_) => None,
        }
    }
    pub fn said(self, line: &Value) -> Option<Said> {
        match self {
            Agent::Claude => claude_said(line),
            Agent::Codex => codex_said(line),
            Agent::Addon(_) => crate::addons::said(line),
        }
    }
    pub fn email(self, dir: &Path) -> Option<String> {
        match self {
            Agent::Claude => claude_email(dir),
            Agent::Codex => codex_email(dir),
            Agent::Addon(_) => None,
        }
    }
}

/// How much of a title, last message or step is kept before redaction. What is
/// shown is far shorter, but cut only once redacted: half a secret matches no rule.
pub const RAW_TEXT: usize = 1000;

/// A text cut at RAW_TEXT, without the piece of a word it was cut in, which may be half a secret.
pub fn whole_words(s: &str) -> Cow<'_, str> {
    match s.strip_suffix('…') {
        Some(kept) if len16(s) >= RAW_TEXT - 1 => {
            Cow::Owned(kept.trim_end_matches(|c: char| c.is_ascii() && !c.is_ascii_whitespace()).to_string() + "…")
        }
        _ => Cow::Borrowed(s),
    }
}

/// How long a title is shown.
pub const TITLE: usize = 80;

/// model.ts SessionInfo, as far as the upload uses it. Serialised the same way for index-cache.json.
#[derive(Clone, Debug, Default)]
pub struct SessionInfo {
    pub agent: Option<Agent>,
    pub native_id: String,
    pub account: String,
    pub path: String,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    pub title: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: String,
    pub last_message: Option<String>,
    pub size_bytes: u64,
    /// The transcript is a subagent's (or of another helper the agent started by itself): the id of the session
    /// it worked for, which is the one that is listed.
    pub part_of: Option<String>,
}

impl SessionInfo {
    /// A native id prefix works with sf show even if the title can't be
    /// redacted. Don't echo arbitrary text from a transcript filename.
    pub fn id_label(&self) -> Option<String> {
        self.native_id.get(..8).filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit())).map(String::from)
    }

    /// The title as this machine shows it, in its own logs and messages.
    pub fn short_title(&self) -> Option<String> {
        self.title.as_deref().map(|t| one_line(t, TITLE))
    }
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("agent".into(), self.agent.map_or("claude", Agent::name).into());
        m.insert("nativeId".into(), self.native_id.clone().into());
        m.insert("account".into(), self.account.clone().into());
        m.insert("path".into(), self.path.clone().into());
        let opt = |m: &mut Map<String, Value>, k: &str, v: &Option<String>| {
            if let Some(v) = v {
                m.insert(k.into(), v.clone().into());
            }
        };
        opt(&mut m, "cwd", &self.cwd);
        opt(&mut m, "gitBranch", &self.git_branch);
        opt(&mut m, "title", &self.title);
        opt(&mut m, "createdAt", &self.created_at);
        m.insert("updatedAt".into(), self.updated_at.clone().into());
        opt(&mut m, "lastMessage", &self.last_message);
        m.insert("sizeBytes".into(), self.size_bytes.into());
        opt(&mut m, "partOf", &self.part_of);
        Value::Object(m)
    }
    pub fn from_json(v: &Value) -> Option<SessionInfo> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(String::from);
        Some(SessionInfo {
            agent: Agent::from_name(v.get("agent")?.as_str()?),
            native_id: s("nativeId")?,
            account: s("account")?,
            path: s("path")?,
            cwd: s("cwd"),
            git_branch: s("gitBranch"),
            title: s("title"),
            created_at: s("createdAt"),
            updated_at: s("updatedAt").unwrap_or_default(),
            last_message: s("lastMessage"),
            size_bytes: v.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0),
            part_of: s("partOf"),
        })
    }
}

pub struct Said {
    pub role: &'static str,
    pub text: String,
    pub ts: Option<Value>,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(&pattern.replace(r"\s", &format!("[{}]", crate::js::WS))).unwrap())
}

// ---- shared helpers ----

/// A Codex command as one string. ["bash", "-lc", "<script>"] is how Codex wraps one: its script.
pub fn command_line(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) if a.len() == 3 && a[1].as_str().is_some_and(|f| f.starts_with('-') && f.ends_with('c')) => a[2].as_str().map(String::from),
        Value::Array(a) => Some(a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")),
        _ => None,
    }
}

fn readdir_sorted(dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    let mut names: Vec<String> = rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    names.sort();
    names
}

/// util.ts readHeadTail: up to `bytes` from each end.
fn head_tail(file: &Path, bytes: u64) -> Option<(String, String, u64)> {
    let mut f = fs::File::open(file).ok()?;
    let size = f.metadata().ok()?.len();
    let mut head = vec![0u8; size.min(bytes) as usize];
    f.read_exact(&mut head).ok()?;
    let head = String::from_utf8_lossy(&head).into_owned();
    if size <= bytes {
        return Some((head.clone(), head, size));
    }
    let mut tail = vec![0u8; bytes as usize];
    f.seek(SeekFrom::Start(size - bytes)).ok()?;
    f.read_exact(&mut tail).ok()?;
    Some((head, String::from_utf8_lossy(&tail).into_owned(), size))
}

/// util.ts parseLines: the lines of a chunk that are JSON.
fn parse_lines(chunk: &str) -> Vec<Value> {
    chunk.split('\n').filter(|l| !trim(l).is_empty()).filter_map(|l| serde_json::from_str(&crate::js::mend(l)).ok()).collect()
}

/// util.ts scanJsonl with a byte limit: complete JSON lines from the start, until `f` says stop.
fn scan_jsonl(file: &Path, max: u64, mut f: impl FnMut(&Value) -> bool) {
    let Ok(fh) = fs::File::open(file) else { return };
    let mut r = std::io::BufReader::with_capacity(1 << 20, fh.take(max));
    let mut line = Vec::new();
    loop {
        line.clear();
        match std::io::BufRead::read_until(&mut r, b'\n', &mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if line.last() != Some(&b'\n') {
            return;
        }
        let text = String::from_utf8_lossy(&line[..line.len() - 1]);
        if trim(&text).is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(&crate::js::mend(&text)) {
            if f(&v) {
                return;
            }
        }
    }
}

pub fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
}

/// Date.prototype.toISOString for a time in milliseconds.
pub fn iso(ms: f64) -> String {
    let ms = ms.floor() as i64;
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000)
}

// ---- Claude Code ----

const CLAUDE_HEAD: u64 = 64 * 1024;
const TITLE_SCAN: u64 = 16 * 1024 * 1024;

fn claude_files(dir: &Path) -> Vec<PathBuf> {
    let root = dir.join("projects");
    let mut out = Vec::new();
    for project in readdir_sorted(&root) {
        let d = root.join(project);
        for name in readdir_sorted(&d) {
            if name.ends_with(".jsonl") {
                out.push(d.join(name));
            }
        }
    }
    out
}

fn is_noise(text: &str) -> bool {
    static NOISE: OnceLock<Regex> = OnceLock::new();
    static STARTED: OnceLock<Regex> = OnceLock::new();
    re(&NOISE, r"^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>").is_match(text)
        // The prompt sf starts a background session with, whose message a hook adds (passed_on).
        || re(&STARTED, r"^\[sf [a-z0-9]{8,32}\] Message (from your user, )?sent with Session Foundry \(sf\); it follows below\.$").is_match(text)
        || text.starts_with("Caveat: The messages below were generated by the user while running local commands")
}

/// <ide_opened_file>, <ide_selection> and <system-reminder> blocks the IDE extensions add to a prompt.
fn strip_prompt_context(text: &str) -> String {
    static BLOCK: OnceLock<Regex> = OnceLock::new();
    re(&BLOCK, r"<ide_opened_file>[\s\S]*?</ide_opened_file>|<ide_selection>[\s\S]*?</ide_selection>|<system-reminder>[\s\S]*?</system-reminder>").replace_all(text, "").into_owned()
}

fn decode_entities(text: &str) -> String {
    static ENT: OnceLock<Regex> = OnceLock::new();
    re(&ENT, "&(lt|gt|quot|#34|apos|#39|amp);")
        .replace_all(text, |c: &regex::Captures| match &c[1] {
            "lt" => "<",
            "gt" => ">",
            "quot" | "#34" => "\"",
            "amp" => "&",
            _ => "'",
        })
        .into_owned()
}

/// claude.ts unwrapPrompt: the person's words inside a project-thread wake envelope.
pub fn unwrap_prompt(text: &str) -> String {
    static WAKE: OnceLock<Regex> = OnceLock::new();
    static MSG: OnceLock<Regex> = OnceLock::new();
    static TRIGGER: OnceLock<Regex> = OnceLock::new();
    if !re(&WAKE, r"^\s*<wake(?-u:\b)").is_match(text) {
        return text.to_string();
    }
    let msg = re(&MSG, r"<message(?-u:\b)([^>]*)>([\s\S]*?)</message>");
    let trig = re(&TRIGGER, r#"(?-u:\b)trigger="true""#);
    let all: Vec<regex::Captures> = msg.captures_iter(text).collect();
    match all.iter().find(|c| trig.is_match(&c[1])).or(all.first()) {
        Some(c) => trim(&decode_entities(&c[2])).to_string(),
        None => text.to_string(),
    }
}

fn has_tool_result(content: Option<&Value>) -> bool {
    content.and_then(Value::as_array).is_some_and(|a| a.iter().any(|b| str_of(b, "type") == Some("tool_result")))
}

fn filtered_text(content: Option<&Value>, types: &[&str]) -> String {
    let items: Vec<Value> = content.and_then(Value::as_array).map(|a| a.iter().filter(|b| str_of(b, "type").is_some_and(|t| types.contains(&t))).cloned().collect()).unwrap_or_default();
    text_of(&Value::Array(items))
}

fn prompt_title(e: &Value) -> Option<String> {
    if str_of(e, "type") != Some("user") || truthy(e.get("isMeta")) || truthy(e.get("isCompactSummary")) {
        return None;
    }
    let content = e.get("message").and_then(|m| m.get("content"));
    if has_tool_result(content) {
        return None;
    }
    let text = unwrap_prompt(trim(&strip_prompt_context(&text_of(content.unwrap_or(&Value::Null)))));
    (!text.is_empty() && !is_noise(&text)).then(|| one_line(&text, RAW_TEXT))
}

/// claude.ts passedOn: a message sent with sf that a hook passed on, as the message it is.
pub fn passed_on(e: &Value) -> Option<Value> {
    static PASSED_ON: OnceLock<Regex> = OnceLock::new();
    static WOKEN: OnceLock<Regex> = OnceLock::new();
    let said = match str_of(e, "type")? {
        "attachment" => e.get("attachment").filter(|a| str_of(a, "type") == Some("hook_additional_context")).and_then(|a| a.get("content")).map(text_of),
        "user" => e.get("message").and_then(|m| str_of(m, "content")).and_then(|t| {
            // Only this, so that what a command printed is never taken for a message.
            let woken = re(&WOKEN, r#"^<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "[^"\n]*": "#);
            woken.find(t).map(|m| t[m.end()..].to_string())
        }),
        _ => None,
    }?;
    let m = re(&PASSED_ON, r"^Message from ([^\n]+), sent with Session Foundry \(sf\):\n\n([\s\S]*?)\n\nAct on it, and reply here as usual; sf passes your reply on\.").captures(&said)?;
    let text = if m[1].starts_with("your user, ") { m[2].to_string() } else { format!("{}\n\n(Sent with Session Foundry (sf) by {}.)", &m[2], &m[1]) };
    let mut out = e.clone();
    out["type"] = "user".into();
    out["message"] = serde_json::json!({ "role": "user", "content": text });
    Some(out)
}

/// claude.ts NAMES: the lines Claude Code names a session in, the one it goes by (in `claude agents`) first.
const NAMES: [(&str, &str); 3] = [("agent-name", "agentName"), ("custom-title", "customTitle"), ("ai-title", "aiTitle")];

/// The id of the reply that ends a turn, on each of its lines. Claude Code can go on after one by itself, once
/// something it left running ends, and what it says then is another reply.
pub fn ends_turn(agent: Agent, line: &Value) -> Option<&str> {
    let m = replies(agent, line)?;
    (str_of(m, "stop_reason") == Some("end_turn")).then(|| str_of(m, "id")).flatten()
}

/// Whether this line is of a new reply, after the one that ended the turn.
pub fn goes_on(agent: Agent, line: &Value, ended: &str) -> bool {
    !ended.is_empty() && replies(agent, line).is_some_and(|m| str_of(m, "id") != Some(ended))
}

fn replies(agent: Agent, line: &Value) -> Option<&Value> {
    (agent == Agent::Claude && str_of(line, "type") == Some("assistant") && !truthy(line.get("isSidechain"))).then(|| line.get("message")).flatten()
}

fn is_message(e: &Value) -> bool {
    matches!(str_of(e, "type"), Some("user" | "assistant"))
}

fn claude_info(file: &Path, account: &str) -> Option<SessionInfo> {
    let meta = fs::metadata(file).ok()?;
    if !meta.is_file() {
        return None;
    }
    let (head, tail, size) = head_tail(file, CLAUDE_HEAD)?;
    static UNNAMED: OnceLock<Regex> = OnceLock::new();
    let read = |text: &str| parse_lines(text).into_iter().map(|e| passed_on(&e).unwrap_or(e)).collect::<Vec<_>>();
    let first = read(&head);
    let last = read(&tail);
    let msgs: Vec<&Value> = first.iter().filter(|e| is_message(e)).collect();
    if msgs.is_empty() && !last.iter().any(is_message) {
        return None;
    }
    let any_entry = msgs.first().copied().or_else(|| last.iter().find(|e| truthy(e.get("cwd"))));
    let mut names: [Option<String>; NAMES.len()] = Default::default();
    let mut root = None;
    for e in first.iter().chain(last.iter()) {
        if e.get("parentUuid") == Some(&Value::Null) && !truthy(e.get("isSidechain")) {
            root = prompt_title(e).or(root);
        }
        if let Some(i) = NAMES.iter().position(|(kind, _)| str_of(e, "type") == Some(kind)) {
            // What sf names a session to find it by, where its sender gave no name (bgStart in claude-bg.ts), is no title.
            if let Some(name) = str_of(e, NAMES[i].1).filter(|n| !n.is_empty() && !re(&UNNAMED, r"^sf-[0-9a-f]{8}$").is_match(n)) {
                names[i] = Some(name.into());
            }
        }
    }
    let mut title = names.into_iter().flatten().next().or(root).or_else(|| msgs.iter().find_map(|e| prompt_title(e)));
    if title.is_none() && size > CLAUDE_HEAD {
        scan_jsonl(file, TITLE_SCAN, |e| {
            title = prompt_title(passed_on(e).as_ref().unwrap_or(e));
            title.is_some()
        });
    }
    let (mut last_message, mut updated_at, mut git_branch) = (None, None, None);
    for e in last.iter().rev() {
        if updated_at.is_none() && truthy(e.get("timestamp")) {
            updated_at = e["timestamp"].as_str().map(String::from);
        }
        if git_branch.is_none() && truthy(e.get("gitBranch")) {
            git_branch = e["gitBranch"].as_str().map(String::from);
        }
        if last_message.is_none() && is_message(e) && !truthy(e.get("isMeta")) {
            let content = e.get("message").and_then(|m| m.get("content"));
            let raw = match content {
                Some(Value::String(s)) => s.clone(),
                _ => filtered_text(content, &["text"]),
            };
            let text = if str_of(e, "type") == Some("user") { unwrap_prompt(&raw) } else { raw };
            if !text.is_empty() && !is_noise(&text) {
                last_message = Some(one_line(&text, RAW_TEXT));
            }
        }
    }
    let native_id = file.file_name()?.to_str()?.strip_suffix(".jsonl").unwrap_or_default().to_string();
    // Claude Code keeps a subagent's transcript in its session's folder; older versions put it beside the session's.
    let part_of = msgs.first().filter(|e| native_id.starts_with("agent-") && truthy(e.get("isSidechain"))).map(|e| str_of(e, "sessionId").unwrap_or_default().to_string());
    Some(SessionInfo {
        agent: Some(Agent::Claude),
        native_id,
        account: account.into(),
        path: file.to_string_lossy().into_owned(),
        cwd: any_entry.and_then(|e| str_of(e, "cwd")).map(String::from),
        git_branch,
        title,
        created_at: msgs.first().and_then(|e| str_of(e, "timestamp")).map(String::from),
        updated_at: updated_at.unwrap_or_else(|| iso(mtime_ms(&meta))),
        last_message,
        size_bytes: size,
        part_of,
    })
}

fn claude_said(e: &Value) -> Option<Said> {
    let passed = passed_on(e);
    let e = passed.as_ref().unwrap_or(e);
    let ty = str_of(e, "type")?;
    if (ty != "user" && ty != "assistant") || truthy(e.get("isMeta")) || truthy(e.get("isSidechain")) || truthy(e.get("isCompactSummary")) {
        return None;
    }
    let content = e.get("message").and_then(|m| m.get("content"));
    if has_tool_result(content) {
        return None;
    }
    let raw = match content {
        Some(Value::String(s)) => s.clone(),
        _ => filtered_text(content, &["text", "image"]),
    };
    let ts = e.get("timestamp").cloned();
    if ty == "assistant" {
        return (!trim(&raw).is_empty()).then_some(Said { role: "assistant", text: raw, ts });
    }
    let text = unwrap_prompt(trim(&strip_prompt_context(&raw)));
    if text.is_empty() || is_noise(&text) {
        return None;
    }
    Some(Said { role: "user", text, ts })
}

fn claude_email(dir: &Path) -> Option<String> {
    let mut candidates = vec![dir.join(".claude.json")];
    if crate::paths::resolve(dir) == crate::paths::resolve(&Agent::Claude.default_dir()) {
        candidates.push(crate::paths::home().join(".claude.json"));
    }
    candidates.iter().find_map(|f| {
        let j: Value = serde_json::from_str(&fs::read_to_string(f).ok()?).ok()?;
        let email = j.get("oauthAccount")?.get("emailAddress")?;
        truthy(Some(email)).then(|| crate::js::string_of(email))
    })
}

// ---- Codex ----

const CODEX_HEAD: u64 = 256 * 1024;

fn codex_files(dir: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for name in readdir_sorted(dir) {
            let p = dir.join(&name);
            match fs::metadata(&p) {
                Ok(m) if m.is_dir() => walk(&p, out),
                Ok(_) => {
                    if name.contains("rollout-") && name.ends_with(".jsonl") {
                        out.push(p)
                    }
                }
                Err(_) => {}
            }
        }
    }
    let mut out = Vec::new();
    for sub in ["sessions", "archived_sessions"] {
        walk(&dir.join(sub), &mut out);
    }
    out
}

fn context_text(text: &str) -> bool {
    static CTX: OnceLock<Regex> = OnceLock::new();
    re(&CTX, r"^\s*(<(environment_context|user_instructions|permissions instructions|skills_instructions|apps_instructions|turn_aborted|user_shell_command|collaboration_mode|subagent_notification)(?-u:\b)|# AGENTS\.md instructions)").is_match(text)
}

fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// How much of an app's tag name is looked at. Theirs are far shorter; in a longer one every hyphen could end it.
const TAG_NAME: usize = 200;

/// Ends of the tag names `<external_[\w-]+\b` could match at `start`, longest first (the order a backtracking regex tries them).
fn external_names(b: &[u8], start: usize) -> Vec<usize> {
    let run = b[start + 10..].iter().take(TAG_NAME).take_while(|&&c| word(c) || c == b'-').count();
    (1..=run).rev().map(|len| start + 10 + len).filter(|&end| word(b[end - 1]) != b.get(end).is_some_and(|&c| word(c))).collect()
}

/// codex.ts dropAppContext: `<external_name ...>` to the first `</external_name>` after it.
/// Where each name's closing tags are is found once: a text full of opening tags is then read once, not once for each.
fn strip_app_context(text: &str) -> String {
    let b = text.as_bytes();
    let mut closes: HashMap<&str, Vec<usize>> = HashMap::new();
    for (at, _) in text.match_indices("</external_") {
        let len = b[at + 2..].iter().take_while(|&&c| word(c) || c == b'-').count();
        if b.get(at + 2 + len) == Some(&b'>') {
            closes.entry(&text[at + 2..at + 2 + len]).or_default().push(at);
        }
    }
    if closes.is_empty() {
        return text.to_string();
    }
    let mut out = String::new();
    let (mut last, mut from, mut gt) = (0, 0, 0);
    while let Some(off) = text[from..].find("<external_") {
        let start = from + off;
        // The `>` that ends the opening tag; no name has one in it.
        if gt <= start {
            let Some(at) = text[start..].find('>') else { break };
            gt = start + at;
        }
        let matched = external_names(b, start).into_iter().find_map(|name_end| {
            let name = &text[start + 1..name_end];
            let at = closes.get(name)?;
            at.get(at.partition_point(|&c| c <= gt)).map(|c| c + name.len() + 3)
        });
        match matched {
            Some(end) => {
                out.push_str(&text[last..start]);
                last = end;
                from = end;
            }
            None => from = start + 1,
        }
    }
    out.push_str(&text[last..]);
    out
}

/// The user and assistant messages among Codex response items, as codex.ts itemsToEvents makes them.
fn codex_messages<'a>(items: impl Iterator<Item = &'a Value>) -> Vec<(&'static str, String)> {
    let mut out = Vec::new();
    for p in items {
        if str_of(p, "type") != Some("message") {
            continue;
        }
        let role = match str_of(p, "role") {
            Some("user") => "user",
            Some("assistant") => "assistant",
            _ => continue,
        };
        let text = text_of(p.get("content").unwrap_or(&Value::Null));
        if trim(&text).is_empty() || (role == "user" && context_text(&text)) {
            continue;
        }
        out.push((role, text));
    }
    out
}

fn payloads(lines: &[Value]) -> impl Iterator<Item = &Value> {
    lines.iter().filter(|l| str_of(l, "type") == Some("response_item")).map(|l| l.get("payload").unwrap_or(&Value::Null))
}

fn title_text(role: &str, text: &str) -> Option<String> {
    if role != "user" {
        return None;
    }
    let t = strip_app_context(text);
    let t = trim(&t);
    let tagged = t.starts_with("<external_") && !external_names(t.as_bytes(), 0).is_empty();
    (!t.is_empty() && !tagged).then(|| one_line(t, RAW_TEXT))
}

fn first_title(lines: &[Value]) -> Option<String> {
    codex_messages(payloads(lines)).iter().find_map(|(r, t)| title_text(r, t))
}

/// codex.ts partOf: the session a subagent's rollout belongs to. Codex keeps one file for each of its subagents
/// and for each helper of its own (guardian reviews of approvals, /review, memory), beside the person's sessions.
fn codex_part_of(meta: &Value) -> Option<String> {
    let source = meta.get("source");
    let spawned = source.and_then(|s| s.get("subagent"));
    let helper = spawned.is_some() || source.is_some_and(|s| s.get("internal").is_some())
        || matches!(str_of(meta, "thread_source"), Some("subagent" | "guardian_review" | "memory_consolidation"));
    if !helper {
        return None;
    }
    // session_id is the first session's, however deep this one is; older versions name only the parent.
    let parent = spawned.and_then(|s| s.get("thread_spawn")).and_then(|s| str_of(s, "parent_thread_id"));
    let root = str_of(meta, "session_id").filter(|s| Some(*s) != str_of(meta, "id"));
    Some(root.or(str_of(meta, "parent_thread_id")).or(parent).unwrap_or_default().to_string())
}

fn codex_info(file: &Path, account: &str) -> Option<SessionInfo> {
    let meta_fs = fs::metadata(file).ok()?;
    let (head, tail, size) = head_tail(file, CODEX_HEAD)?;
    let first = parse_lines(&head);
    let meta = first.iter().find(|l| str_of(l, "type") == Some("session_meta")).and_then(|l| l.get("payload"));
    static ID: OnceLock<Regex> = OnceLock::new();
    let name = file.file_name()?.to_string_lossy().into_owned();
    let from_name = re(&ID, r"(?i)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$").captures(&name).map(|c| c[1].to_string());
    let native_id = match meta.and_then(|m| m.get("id")) {
        Some(Value::Null) | None => from_name?,
        Some(v) => crate::js::string_of(v),
    };
    let mut title = first_title(&first);
    if title.is_none() && size > CODEX_HEAD {
        scan_jsonl(file, TITLE_SCAN, |l| {
            if str_of(l, "type") == Some("response_item") {
                title = first_title(std::slice::from_ref(l));
            }
            title.is_some()
        });
    }
    let last = parse_lines(&tail);
    let last_msg = codex_messages(payloads(&last)).pop();
    let updated = last.iter().rev().find(|l| truthy(l.get("timestamp"))).and_then(|l| str_of(l, "timestamp")).map(String::from);
    if title.is_none() && last_msg.is_none() {
        return None;
    }
    let m = |k: &str| meta.and_then(|m| str_of(m, k)).map(String::from);
    Some(SessionInfo {
        agent: Some(Agent::Codex),
        native_id,
        account: account.into(),
        path: file.to_string_lossy().into_owned(),
        cwd: m("cwd"),
        git_branch: meta.and_then(|m| m.get("git")).and_then(|g| str_of(g, "branch")).map(String::from),
        title,
        created_at: m("timestamp"),
        updated_at: updated.unwrap_or_else(|| iso(mtime_ms(&meta_fs))),
        last_message: last_msg.map(|(_, t)| one_line(&t, RAW_TEXT)),
        size_bytes: size,
        part_of: meta.and_then(codex_part_of),
    })
}

fn codex_titles(dir: &Path) -> HashMap<String, String> {
    let mut titles = HashMap::new();
    scan_jsonl(&dir.join("session_index.jsonl"), u64::MAX, |l| {
        let name = l.get("thread_name").and_then(Value::as_str).map(|n| one_line(n, RAW_TEXT)).unwrap_or_default();
        if let Some(id) = str_of(l, "id") {
            if name.is_empty() {
                titles.remove(id);
            } else {
                titles.insert(id.to_string(), name);
            }
        }
        false
    });
    titles
}

/// What a subagent told the session that started it: who it was, and what it said. Codex writes it among the
/// messages (codex.ts heardFrom), Claude Code in a notice when one in the background is done.
pub fn heard_from(agent: Agent, line: &Value) -> Option<(String, String)> {
    static NOTICE: OnceLock<Regex> = OnceLock::new();
    static WHO: OnceLock<Regex> = OnceLock::new();
    if agent == Agent::Claude {
        let text = line.get("message").and_then(|m| str_of(m, "content")).filter(|t| str_of(line, "type") == Some("user") && t.starts_with("<task-notification>"))?;
        let said = re(&NOTICE, r"<result>([\s\S]*)</result>").captures(text)?;
        let who = re(&WHO, r#"<summary>Agent "([^\n]*)" [^\n"]*</summary>"#).captures(text).map_or(String::new(), |c| c[1].to_string());
        return Some((who, said[1].to_string()));
    }
    let p = line.get("payload").filter(|_| agent == Agent::Codex && str_of(line, "type") == Some("response_item"))?;
    let text = text_of(p.get("content").unwrap_or(&Value::Null));
    match str_of(p, "type")? {
        "agent_message" => {
            let said = text.split_once("\nPayload:\n").map_or(text.as_str(), |(_, s)| s);
            (!trim(said).is_empty()).then(|| (str_of(p, "author").unwrap_or_default().to_string(), said.to_string()))
        }
        "message" if str_of(p, "role") == Some("user") => {
            let body = trim(&text).strip_prefix("<subagent_notification>")?.strip_suffix("</subagent_notification>")?;
            let j: Value = serde_json::from_str(body).ok()?;
            let said = match &j["status"] {
                Value::Object(o) => o.values().next().map(crate::js::string_of)?,
                other => crate::js::string_of(other),
            };
            Some((str_of(&j, "agent_path").unwrap_or_default().to_string(), said))
        }
        _ => None,
    }
}

fn codex_said(line: &Value) -> Option<Said> {
    let p = line.get("payload")?;
    if str_of(line, "type") != Some("response_item") || str_of(p, "type") != Some("message") {
        return None;
    }
    let role = match str_of(p, "role") {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return None,
    };
    let mut text = text_of(p.get("content").unwrap_or(&Value::Null));
    if role == "user" {
        if context_text(&text) {
            return None;
        }
        text = trim(&strip_app_context(&text)).to_string();
    }
    (!trim(&text).is_empty()).then(|| Said { role, text, ts: line.get("timestamp").cloned() })
}

fn codex_email(dir: &Path) -> Option<String> {
    use base64::Engine;
    let auth: Value = serde_json::from_str(&fs::read_to_string(dir.join("auth.json")).ok()?).ok()?;
    if let Some(token) = auth.get("tokens").and_then(|t| str_of(t, "id_token")).filter(|t| !t.is_empty()) {
        let part = token.split('.').nth(1)?;
        let payload: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(part.trim_end_matches('=')).ok()?).ok()?;
        if truthy(payload.get("email")) {
            return Some(crate::js::string_of(&payload["email"]));
        }
    }
    truthy(auth.get("OPENAI_API_KEY")).then(|| "api-key".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_notice_is_no_title() {
        let said = |text: &str| serde_json::json!({ "type": "user", "message": { "role": "user", "content": text } });
        assert_eq!(prompt_title(&said("<task-notification>\n<task-id>b1</task-id>\n</task-notification>")), None);
        assert_eq!(prompt_title(&said("Carry on")).as_deref(), Some("Carry on"));
    }
    #[test]
    fn cut_at_a_word() {
        let words = "word ".repeat(195);
        let whole = one_line(&format!("{words}postgres://admin:x@db"), RAW_TEXT);
        assert_eq!(whole_words(&whole), whole);
        let cut = one_line(&format!("{words}postgres://admin:{}@db", "Tr0ub4dor".repeat(5)), RAW_TEXT);
        assert!(cut.contains("admin:Tr0ub4"), "{cut}");
        assert_eq!(whole_words(&cut), format!("{words}…"));
        assert_eq!(whole_words(&("語".repeat(999) + "…")), "語".repeat(999) + "…");
        assert_eq!(whole_words("short…"), "short…");
    }
    #[test]
    fn messages_hooks_pass_on() {
        let sent = |who: &str, text: &str| format!("Message from {who}, sent with Session Foundry (sf):\n\n{text}\n\nAct on it, and reply here as usual; sf passes your reply on.\n\nMore.");
        let added = |text: String| serde_json::json!({ "type": "attachment", "uuid": "u", "attachment": { "type": "hook_additional_context", "content": [text] } });
        let said = |e: &Value| claude_said(e).map(|s| (s.role.to_string(), s.text));
        let user = |text: &str| Some(("user".to_string(), text.to_string()));
        assert_eq!(said(&added(sent("your user, who typed it at a terminal on their machine \"a\"", "Do it.\n\nNow."))), user("Do it.\n\nNow."));
        assert_eq!(said(&added(sent("your user's teammate Ann", "Do it."))), user("Do it.\n\n(Sent with Session Foundry (sf) by your user's teammate Ann.)"));
        assert_eq!(said(&added(format!("Note. {}", sent("your user, x", "no")))), None);
        let note = |summary: &str| {
            let text = format!("<task-notification>\n<summary>{summary}</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command \"Stop\": {}\n</system-reminder>", sent("your user, x", "Wake up"));
            serde_json::json!({ "type": "user", "uuid": "u", "message": { "role": "user", "content": text } })
        };
        assert_eq!(said(&note("Stop hook feedback")), user("Wake up"));
        assert_ne!(said(&note("Background command done")), user("Wake up"));
        assert_eq!(said(&serde_json::json!({ "type": "user", "message": { "role": "user", "content": "[sf 0123456789abcdef] Message sent with Session Foundry (sf); it follows below." } })), None);
        // Kept in an upload as it is; what else a hook adds is not.
        assert_eq!(crate::slim::slim_line(true, &added(sent("your user, x", "keep")).to_string()), None);
        assert!(!crate::slim::slim_line(true, &added("secret of a hook".into()).to_string()).unwrap().contains("secret"));
    }
    #[test]
    fn app_context() {
        assert_eq!(strip_app_context("a<external_x y=1>hi</external_x>b"), "ab");
        assert_eq!(strip_app_context("<external_foo->z</external_foo>!"), "!");
        assert_eq!(strip_app_context("<external_q>open"), "<external_q>open");
        assert_eq!(strip_app_context("<external_a <external_a>1</external_a>2</external_a>"), "2</external_a>");
        assert_eq!(strip_app_context("<external_a</external_a>"), "<external_a</external_a>");
        assert_eq!(strip_app_context("</external_a><external_a>1<external_a-b>2</external_a-b>3</external_a>4"), "</external_a>4");
        // As long as a pasted log: read once, not once for each tag.
        let many = "<external_a-b-c-d-e-f-g>".repeat(100_000) + "</external_z>";
        let start = std::time::Instant::now();
        assert_eq!(strip_app_context(&many), many);
        assert!(start.elapsed().as_secs() < 20);
        assert_eq!(iso(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_765_819_200_123.9), "2025-12-15T17:20:00.123Z");
    }
}
