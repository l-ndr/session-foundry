//! How far each active session is, for sf inbox and sf status on any machine:
//! the agent's own plan or to-do list, else its latest step, since when the
//! turn runs, and when it last moved. Read from the transcripts, so it works
//! for a session opened by hand in a terminal as well as for one sf started,
//! and never interrupts the agent.
//!
//! The check (check.rs) asks for it once a minute while a transcript changes.
//! Each run reads only what was added since the last one (progress-state.json
//! holds how far), and writes to Supabase only what is new: the redacted plan
//! or step in `progress` when it changed, else just `progress_at`, when the
//! session last moved. `progress_at` is null while no turn runs.
//!
//! A transcript alone can't tell a session that waits from one that does
//! nothing: a long command writes nothing until it ends, and a turn that left
//! a build or a subagent running has ended, though Claude Code goes on by
//! itself once that does. So Claude Code's own record of each open session
//! (`sessions/<pid>.json`) is read too: while it says the session is at work,
//! so do we, and `progress_at` is moved on now and then, with when it really
//! last moved in the text.

use crate::agents::{mtime_ms, Agent, SessionInfo, whole_words, RAW_TEXT};
use crate::catalog::list_sessions;
use crate::crypto::{plain_text, sha256_hex};
use crate::engine::{cloud_id, lines_between};
use crate::js::{one_line, str_of, truthy};
use crate::redact::Redactor;
use crate::store::{list_accounts, load_project, Account};
use crate::supabase::Supabase;
use crate::work::{alive, log, now_ms, Lock};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const STATE: &str = "progress-state.json";
/// A session seen for the first time is read from this far before its end.
const FIRST_READ: u64 = 8_000_000;
/// With no earlier run to go by, only sessions written this recently are looked at.
const RECENT_MS: f64 = 10.0 * 60_000.0;
/// What was read of a session is forgotten this long after it last changed.
const FORGET_MS: f64 = 2.0 * 86_400_000.0;
/// While its agent says it is at work, a session that writes nothing is said to be so again this often:
/// well within the two hours after which readers take it for closed (progress.ts ACTIVE_WITHIN_MS).
const CONFIRM_MS: f64 = 3_600_000.0;
const MAX_STEPS: usize = 50;
/// The calls kept to name what a session waits on.
const MAX_CALLS: usize = 20;
const MAX_TEXT: usize = 120;

#[derive(Clone, Default)]
pub struct Step {
    /// Claude's task number; empty where the agent rewrites the whole list each time.
    id: String,
    text: String,
    /// done, doing or todo.
    state: &'static str,
}

#[derive(Clone, Default)]
pub struct Progress {
    /// A turn runs: the agent works, or waits for an answer in the middle of one.
    active: bool,
    since: Option<String>,
    moved: Option<String>,
    last: String,
    plan: Vec<Step>,
    /// Codex wrote that a turn began, so it also writes when it ends, and a reply alone doesn't end it.
    marked: bool,
    /// Claude's calls that run, or were left running in the background: the call's id, and what it does.
    calls: Vec<(String, String)>,
}

fn step_state(s: Option<&str>) -> &'static str {
    match s {
        Some("completed" | "done") => "done",
        Some("in_progress" | "doing") => "doing",
        _ => "todo",
    }
}

/// One line of it, still long: it is cut to MAX_TEXT once redacted (`cut`).
fn short(s: &str) -> String {
    whole_words(&one_line(s, RAW_TEXT)).into_owned()
}

/// Every text of what is shown, cut to MAX_TEXT.
fn cut(v: Value) -> Value {
    match v {
        Value::String(s) => one_line(&s, MAX_TEXT).into(),
        Value::Array(a) => a.into_iter().map(cut).collect(),
        Value::Object(o) => o.into_iter().map(|(k, v)| (k, cut(v))).collect(),
        other => other,
    }
}

fn base(path: &str) -> String {
    short(path.rsplit(['/', '\\']).next().unwrap_or(path))
}

impl Progress {
    fn begin(&mut self, ts: Option<&str>) {
        if !self.active {
            self.since = ts.map(String::from);
            self.last.clear();
            // A list that was finished belongs to the turn before.
            if self.plan.iter().all(|s| s.state == "done") {
                self.plan.clear();
            }
        }
        self.active = true;
    }

    /// A step after what looked like the end: the turn went on.
    fn go_on(&mut self, ts: Option<&str>) {
        self.active = true;
        if self.since.is_none() {
            self.since = ts.map(String::from);
        }
    }

    fn replace_plan(&mut self, items: Option<&Value>, text: &str) {
        let Some(items) = items.and_then(Value::as_array) else { return };
        self.plan = items
            .iter()
            .filter_map(|i| Some(Step { id: String::new(), text: short(str_of(i, text)?), state: step_state(str_of(i, "status")) }))
            .take(MAX_STEPS)
            .collect();
    }

    /// Takes one transcript line.
    pub fn read(&mut self, agent: Agent, line: &Value) {
        if truthy(line.get("isSidechain")) {
            return; // a subagent's own steps
        }
        if let Some(ts) = str_of(line, "timestamp") {
            self.moved = Some(ts.into());
        }
        match agent {
            Agent::Claude => self.claude(line),
            Agent::Codex => self.codex(line),
            Agent::Addon(_) => {}
        }
    }

    fn claude(&mut self, line: &Value) {
        let ts = str_of(line, "timestamp");
        let message = line.get("message");
        let blocks = || message.and_then(|m| m.get("content")).and_then(Value::as_array).into_iter().flatten();
        match str_of(line, "type") {
            // Something left running ended. A monitor's events come the same way, without a status.
            Some("queue-operation") => {
                if let Some(text) = str_of(line, "content").filter(|t| t.starts_with("<task-notification>") && t.contains("<status>")) {
                    self.calls.retain(|(id, _)| !text.contains(&format!("<tool-use-id>{id}</tool-use-id>")));
                }
            }
            Some("system") if str_of(line, "subtype") == Some("turn_duration") => self.active = false,
            Some("user") => {
                // A result ends its call, unless it says that the work goes on in the background: a command, a monitor, a subagent.
                let result = line.get("toolUseResult");
                let has = |k: &str| result.is_some_and(|r| truthy(r.get(k)));
                if !(has("backgroundTaskId") || has("isAsync") || (has("taskId") && result.is_some_and(|r| r.get("timeoutMs").is_some()))) {
                    for id in blocks().filter_map(|b| str_of(b, "tool_use_id")) {
                        self.calls.retain(|(c, _)| c != id);
                    }
                }
                // TaskCreate's number comes with its result.
                if let Some(task) = line.get("toolUseResult").and_then(|r| r.get("task")) {
                    if let (Some(id), Some(subject)) = (str_of(task, "id"), str_of(task, "subject")) {
                        if self.plan.iter().all(|s| s.state == "done") {
                            self.plan.clear();
                        }
                        if self.plan.len() < MAX_STEPS && self.plan.iter().all(|s| s.id != id) {
                            self.plan.push(Step { id: id.into(), text: short(subject), state: "todo" });
                        }
                    }
                }
                if let Some(said) = agent_said(Agent::Claude, line) {
                    if said.starts_with("[Request interrupted by user") {
                        self.active = false;
                    } else {
                        self.begin(ts);
                    }
                }
            }
            Some("assistant") => {
                let (mut called, mut text) = (false, false);
                for b in blocks() {
                    match str_of(b, "type") {
                        Some("text") => text = true,
                        Some("tool_use") => {
                            called = true;
                            self.claude_call(str_of(b, "name").unwrap_or("a tool"), b.get("input").unwrap_or(&Value::Null));
                            if let (Some(id), Some("Bash" | "PowerShell" | "Monitor" | "Agent" | "Task")) = (str_of(b, "id"), str_of(b, "name")) {
                                self.calls.push((id.into(), self.last.clone()));
                                if self.calls.len() > MAX_CALLS {
                                    self.calls.remove(0);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let stop = message.and_then(|m| str_of(m, "stop_reason"));
                if called {
                    self.go_on(ts);
                } else if text && stop != Some("tool_use") {
                    // Older versions wrote no reason: then the reply ends the turn until another step follows.
                    self.active = false;
                }
            }
            _ => {}
        }
    }

    fn claude_call(&mut self, name: &str, input: &Value) {
        let get = |k: &str| str_of(input, k).filter(|s| !s.is_empty());
        self.last = match name {
            "TodoWrite" => return self.replace_plan(input.get("todos"), "content"),
            "TaskUpdate" => {
                let id = get("taskId").unwrap_or("");
                if get("status") == Some("deleted") {
                    self.plan.retain(|s| s.id != id);
                } else if let Some(s) = self.plan.iter_mut().find(|s| s.id == id) {
                    if let Some(st) = get("status") {
                        s.state = step_state(Some(st));
                    }
                    if let Some(t) = get("subject") {
                        s.text = short(t);
                    }
                }
                return;
            }
            "TaskCreate" | "TaskGet" | "TaskList" | "ToolSearch" => return,
            "Bash" | "PowerShell" | "Monitor" => short(get("description").or(get("command")).unwrap_or("a command")),
            "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => format!("editing {}", base(get("file_path").or(get("notebook_path")).unwrap_or("a file"))),
            "Read" => format!("reading {}", base(get("file_path").unwrap_or("a file"))),
            "Grep" | "Glob" => format!("searching for {}", short(get("pattern").unwrap_or("something"))),
            "WebSearch" => format!("searching the web for {}", short(get("query").unwrap_or("something"))),
            "WebFetch" => format!("reading {}", short(get("url").unwrap_or("a web page"))),
            "Agent" | "Task" => format!("a subagent: {}", short(get("description").unwrap_or("working"))),
            "AskUserQuestion" => format!("asks: {}", short(input.get("questions").and_then(|q| q.get(0)).and_then(|q| str_of(q, "question")).unwrap_or("a question"))),
            "ExitPlanMode" => "asks you to approve its plan".into(),
            // mcp__github__create_issue
            n => short(&n.strip_prefix("mcp__").unwrap_or(n).replace("__", " ").replace('_', " ")),
        };
    }

    fn codex(&mut self, line: &Value) {
        let ts = str_of(line, "timestamp");
        let Some(p) = line.get("payload") else { return };
        match (str_of(line, "type"), str_of(p, "type")) {
            (Some("event_msg"), Some("task_started")) => {
                self.begin(ts);
                self.marked = true;
            }
            (Some("event_msg"), Some("task_complete" | "turn_aborted")) => self.active = false,
            (Some("response_item"), Some("message")) => match str_of(p, "role") {
                Some("user") if agent_said(Agent::Codex, line).is_some() => self.begin(ts),
                Some("assistant") if !self.marked => self.active = false,
                _ => {}
            },
            (Some("response_item"), Some("function_call" | "custom_tool_call" | "local_shell_call")) => {
                self.go_on(ts);
                self.codex_call(p);
            }
            _ => {}
        }
    }

    fn codex_call(&mut self, p: &Value) {
        let args: Value = str_of(p, "arguments").and_then(|a| serde_json::from_str(a).ok()).unwrap_or(Value::Null);
        let patch = |text: &str| {
            let file = text.lines().find_map(|l| l.strip_prefix("*** Update File: ").or(l.strip_prefix("*** Add File: ")).or(l.strip_prefix("*** Delete File: ")));
            format!("editing {}", base(file.unwrap_or("a file").trim()))
        };
        let name = str_of(p, "name").unwrap_or("");
        if name == "update_plan" {
            return self.replace_plan(args.get("plan"), "step");
        }
        if name == "apply_patch" {
            self.last = patch(str_of(p, "input").or(str_of(&args, "input")).unwrap_or(""));
            return;
        }
        let command = [args.get("cmd"), args.get("command"), p.get("action").and_then(|a| a.get("command"))].into_iter().find_map(crate::agents::command_line);
        match command {
            Some(c) if c.contains("*** Begin Patch") => self.last = patch(&c),
            Some(c) => self.last = short(&c),
            None if name == "write_stdin" => {} // the same command goes on
            None => self.last = short(&name.replace('_', " ")),
        }
    }

    /// When it last moved in the turn it is in.
    pub fn moved(&self) -> Option<&str> {
        self.active.then_some(self.moved.as_deref()).flatten()
    }

    /// What it waits on between turns, as far as the transcript names it.
    fn waits_on(&self) -> String {
        match self.calls.as_slice() {
            [] => "waiting for something it left running".into(),
            [(_, one)] => format!("waiting for {one}"),
            [(_, first), rest @ ..] => format!("waiting for {first} and {} more", rest.len()),
        }
    }

    /// What readers get, before redaction: {"plan": [{"text", "state"}], "last", "since", "moved"}, or nothing to say.
    /// `open`: its agent says it is at work. `confirmed`: `progress_at` says when that was, not when it last moved.
    pub fn shown(&self, open: bool, confirmed: bool) -> Option<Value> {
        let at_work = self.active || open;
        if self.plan.is_empty() && !at_work {
            return None;
        }
        let mut v = Map::new();
        if !self.plan.is_empty() {
            v.insert("plan".into(), self.plan.iter().map(|s| json!({ "text": s.text, "state": s.state })).collect());
        }
        // The plan already says what it is at, so the latest step goes up only without one being worked on.
        let last = if self.active { self.last.clone() } else { self.waits_on() };
        if at_work && !last.is_empty() && !self.plan.iter().any(|s| s.state == "doing") {
            v.insert("last".into(), last.into());
        }
        if at_work {
            v.insert("since".into(), json!(self.since));
        }
        if at_work && confirmed {
            v.insert("moved".into(), json!(self.moved));
        }
        Some(Value::Object(v))
    }

    fn to_json(&self) -> Value {
        json!({
            "active": self.active, "since": self.since, "moved": self.moved, "last": self.last, "marked": self.marked,
            "plan": self.plan.iter().map(|s| json!([s.id, s.text, s.state])).collect::<Vec<_>>(),
            "calls": self.calls,
        })
    }

    fn from_json(v: &Value) -> Progress {
        let s = |k: &str| str_of(v, k).map(String::from);
        let step = |i: &Value| Some(Step { id: i.get(0)?.as_str()?.into(), text: i.get(1)?.as_str()?.into(), state: step_state(i.get(2)?.as_str()) });
        Progress {
            active: truthy(v.get("active")),
            since: s("since"),
            moved: s("moved"),
            last: s("last").unwrap_or_default(),
            plan: v.get("plan").and_then(Value::as_array).map(|a| a.iter().filter_map(step).collect()).unwrap_or_default(),
            marked: truthy(v.get("marked")),
            calls: v.get("calls").and_then(|c| serde_json::from_value(c.clone()).ok()).unwrap_or_default(),
        }
    }
}

/// The Claude sessions open on this machine that are at work, as Claude Code itself says in
/// `sessions/<pid>.json`: `busy` in a turn or with a subagent at work, `shell` with a command
/// or a monitor left running. Not there in older versions, for `claude -p`, or for Codex.
fn open_at_work(accounts: &[Account]) -> HashSet<String> {
    let mut out = HashSet::new();
    for a in accounts.iter().filter(|a| a.agent == Agent::Claude) {
        for f in std::fs::read_dir(a.dir.join("sessions")).into_iter().flatten().flatten() {
            if f.path().extension().is_none_or(|x| x != "json") {
                continue;
            }
            let Some(s) = std::fs::read_to_string(f.path()).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
            let (Some("busy" | "shell"), Some(id), Some(pid)) = (str_of(&s, "status"), str_of(&s, "sessionId"), s.get("pid").and_then(Value::as_u64)) else { continue };
            // Left behind by a crash: nobody is there.
            if alive(pid as u32) {
                out.insert(id.to_string());
            }
        }
    }
    out
}

fn agent_said(agent: Agent, line: &Value) -> Option<String> {
    agent.said(line).filter(|s| s.role == "user").map(|s| s.text)
}

/// Reads what was added to a transcript since `from`; returns how far it got.
fn catch_up(p: &mut Progress, agent: Agent, path: &str, from: u64, size: u64) -> std::io::Result<u64> {
    let mut at = from;
    lines_between(path, from, size, |e| e, |text, end| {
        // The first line may start in the middle, when reading began there: it doesn't parse.
        if let Ok(v) = serde_json::from_str(&text) {
            p.read(agent, &v);
        }
        at = end;
        Ok(())
    })?;
    Ok(at)
}

/// One session's new progress and its row's changes, if any. `open` says whether its agent
/// has it open and at work (open_at_work), `loaded` says whether
/// your shell's variables are here, asked for only when there is text to redact.
fn changes(e: &SessionInfo, was: Option<&Value>, open: bool, loaded: &mut dyn FnMut() -> bool) -> Result<(Value, Option<Value>), String> {
    let st = std::fs::metadata(&e.path).map_err(|x| x.to_string())?;
    let read = was.and_then(|w| w.get("bytes")).and_then(Value::as_u64).filter(|b| *b <= st.len());
    let mut p = was.filter(|_| read.is_some()).map(Progress::from_json).unwrap_or_default();
    let from = read.unwrap_or(st.len().saturating_sub(FIRST_READ));
    let bytes = catch_up(&mut p, e.agent.unwrap_or(Agent::Claude), &e.path, from, st.len()).map_err(|x| x.to_string())?;
    let sent = |k: &str| was.and_then(|w| str_of(w, k));
    // When it last moved; or, once that is long ago and its agent still has it at work, when that was last confirmed.
    let long_ago = |ms: f64| now_ms() - ms >= CONFIRM_MS;
    let quiet = open && long_ago(mtime_ms(&st));
    let confirmed = quiet.then(|| was.and_then(|w| w.get("confirmedMs")).and_then(Value::as_f64).filter(|c| !long_ago(*c)).unwrap_or_else(now_ms));
    let at = match confirmed {
        Some(ms) => Some(crate::agents::iso(ms)),
        None => p.moved.clone().filter(|_| p.active || open),
    };
    let shown = p.shown(open, quiet);
    let hash = shown.as_ref().map(|s| sha256_hex(s.to_string().as_bytes())[..16].to_string());
    let mut patch = Map::new();
    if hash.as_deref() != sent("sent") {
        let text = match shown {
            None => Value::Null,
            Some(s) => {
                // Without your shell's variables, a secret set only there would go up unredacted.
                if !loaded() {
                    return Err("could not read your shell's environment, so its progress was not sent".into());
                }
                let red = Redactor::for_upload(e.cwd.as_deref())?;
                plain_text(&cut(red.json(s)).to_string()).into()
            }
        };
        patch.insert("progress".into(), text);
    }
    if at.as_deref() != sent("sentMoved") {
        patch.insert("progress_at".into(), json!(at));
    }
    let mut next = p.to_json();
    next["bytes"] = bytes.into();
    next["mtimeMs"] = mtime_ms(&st).into();
    next["sent"] = json!(hash);
    next["sentMoved"] = json!(at);
    next["open"] = open.into();
    next["confirmedMs"] = json!(confirmed);
    Ok((next, (!patch.is_empty()).then_some(Value::Object(patch))))
}

#[derive(PartialEq, Debug)]
pub enum Outcome {
    Done,
    /// An active session isn't in Supabase yet: the whole work uploads it first.
    NewSession,
    Failed,
}

/// Whether a session was at work at the last look, by its transcript or its agent.
fn at_work(s: &Value) -> bool {
    truthy(s.get("active")) || truthy(s.get("open"))
}

/// Whether any was: then the heartbeat looks again, since one that waits writes nothing that would call for it.
pub fn any_at_work() -> bool {
    crate::paths::read_state(STATE).get("sessions").and_then(Value::as_object).is_some_and(|s| s.values().any(at_work))
}

pub fn report() -> Outcome {
    // A run that is on reports the same sessions.
    let Some(_lock) = Lock::take("progress.lock") else { return Outcome::Done };
    let Some(project) = load_project().filter(|p| p.machine_id.is_some()) else { return Outcome::Done };
    let machine = project.machine_id.clone().unwrap_or_default();
    let started = now_ms();
    let mut state = crate::paths::read_state(STATE);
    if state.get("machine").and_then(Value::as_str) != Some(machine.as_str()) {
        state.clear(); // what was sent, was sent as another machine: its rows aren't this one's
    }
    let since = state.get("at").and_then(Value::as_f64).unwrap_or(started - RECENT_MS);
    let mut sessions = state.get("sessions").and_then(Value::as_object).cloned().unwrap_or_default();
    let uploaded = crate::engine::load_state();
    let mut sb: Option<Supabase> = None;
    let mut env: Option<bool> = None;
    let mut out = Outcome::Done;
    let mut failure: Option<String> = None;
    let accounts = list_accounts();
    let open = open_at_work(&accounts);
    for e in list_sessions(&accounts) {
        // What an add-on read is never at work.
        if matches!(e.agent, Some(Agent::Addon(_))) {
            continue;
        }
        let Ok(st) = std::fs::metadata(&e.path) else { continue };
        let was = sessions.get(&e.path);
        let mtime = mtime_ms(&st);
        let is_open = e.agent == Some(Agent::Claude) && open.contains(&e.native_id);
        // Seen as it is, or from before the first look. One at work is looked at again although it wrote nothing.
        let same = was.map_or(mtime < since, |w| w.get("mtimeMs").and_then(Value::as_f64) == Some(mtime));
        if same && !is_open && !was.is_some_and(at_work) {
            continue;
        }
        crate::work::moving();
        if !uploaded.contains_key(&e.path) {
            // Only one that just began: another can't be uploaded, which asking every minute won't change.
            if e.created_at.as_deref().is_some_and(|c| c >= crate::agents::iso(started - RECENT_MS).as_str()) {
                out = Outcome::NewSession;
            }
            continue;
        }
        let sent = changes(&e, was, is_open, &mut || *env.get_or_insert_with(crate::shellenv::load)).and_then(|(next, patch)| {
            if let Some(patch) = patch {
                if sb.is_none() {
                    sb = Some(Supabase::new(&project)?);
                }
                let id = cloud_id(&machine, e.agent.unwrap_or(Agent::Claude), &e.account, &e.native_id);
                sb.as_mut().unwrap().update("sf_sessions", &format!("id=eq.{id}"), patch).map_err(|x| x.message)?;
            }
            Ok(next)
        });
        match sent {
            Ok(next) => {
                sessions.insert(e.path.clone(), next);
            }
            Err(x) => failure = Some(x),
        }
    }
    sessions.retain(|_, s| s.get("mtimeMs").and_then(Value::as_f64).is_some_and(|m| started - m < FORGET_MS));
    // The same failure every minute is one line in the log.
    if let Some(f) = failure.as_ref().filter(|f| state.get("error").and_then(Value::as_str) != Some(f)) {
        log(&format!("progress: {f}"));
    }
    if failure.is_some() && out == Outcome::Done {
        out = Outcome::Failed;
    }
    // What failed or waits for its upload is looked at again: the time to look from stays.
    state.insert("at".into(), (if out == Outcome::Done { started } else { since }).into());
    state.insert("machine".into(), machine.into());
    state.insert("error".into(), json!(failure));
    state.insert("sessions".into(), sessions.into());
    crate::paths::write_state(STATE, &state);
    out
}
