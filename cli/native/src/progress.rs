//! How far each active session is, for sf inbox and sf status on any machine:
//! the agent's own plan or to-do list, else its latest step, since when the
//! turn runs, and when it last moved. Read from the transcripts, so it works
//! for a session opened by hand in a terminal as well as for one sf started,
//! and never interrupts the agent.
//!
//! The check (check.rs) asks for it once a minute while a transcript changes.
//! Each run reads only what was added since the last one (progress-state.json
//! holds how far), and tells the provider only what is new: the redacted plan
//! or step in `progress` when it changed, else just `progress_at`, when the
//! session last moved. `progress_at` is null while no turn runs.
//!
//! A transcript alone can't tell a session that waits from one that does
//! nothing: a long command writes nothing until it ends, and a turn that left
//! a build or a subagent running has ended, though Claude Code goes on by
//! itself once that does. So Claude Code's own record of each open session
//! (`sessions/<pid>.json`) is read too: while it says the session is at work,
//! so do we, and `progress_at` is moved on now and then, with when it really
//! last moved in the text. And once it says otherwise, or has no such record of the
//! session, no turn runs: a session closed or killed in the middle of one just stops writing.
//!
//! A session also waits for its person when its turn ended in a question. Claude
//! Code writes down what a session in the background needs (`jobs/<id>/state.json`),
//! and that one waits on a prompt (`sessions/<pid>.json`); elsewhere the reply's own
//! last lines say it. It goes up as `needs`, with when it asked in `moved`, and
//! readers then take the session as waiting (app_state in schema.sql).

use crate::agents::{iso, mtime_ms, Agent, SessionInfo, whole_words, RAW_TEXT};
use crate::catalog::{follow, list_sessions};
use crate::crypto::{plain_text, sha256_hex};
use crate::engine::{cloud_id, lines_between};
use crate::js::{one_line, str_of, text_of, truthy};
use crate::redact::Redactor;
use crate::store::{list_accounts, load_project, Account};
use crate::work::{alive, log, now_ms, Lock};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

const STATE: &str = "progress-state.json";
/// A session seen for the first time is read from this far before its end.
const FIRST_READ: u64 = 8_000_000;
/// With no earlier run to go by, only sessions written this recently are looked at.
const RECENT_MS: f64 = 10.0 * 60_000.0;
/// What was read of a session is forgotten this long after it last changed, unless it waits for its person.
const FORGET_MS: f64 = 2.0 * 86_400_000.0;
/// While its agent says it is at work, a session that writes nothing is said to be so again this often:
/// well within the two hours after which readers take it for closed (progress.ts ACTIVE_WITHIN_MS).
const CONFIRM_MS: f64 = 3_600_000.0;
const MAX_STEPS: usize = 50;
/// The calls kept to name what a session waits on.
const MAX_CALLS: usize = 20;
const MAX_TEXT: usize = 120;
/// A question is shown in full where it can be: it is what the person answers.
const MAX_NEEDS: usize = 400;
/// The lines at the end of a reply that a question is looked for in: a note may follow it.
const ASK_LINES: usize = 3;

#[derive(Clone, Default)]
pub struct Step {
    /// Claude's task number; empty where the agent rewrites the whole list each time.
    id: String,
    text: String,
    /// done, doing or todo.
    state: &'static str,
}

#[derive(Clone, Default)]
struct Call {
    id: String,
    /// What it does.
    what: String,
    /// When it began.
    at: String,
    /// Once it was left running: its number as a task, and when it stops by itself.
    task: Option<String>,
    until: Option<String>,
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
    /// Claude's calls that run, or were left running in the background.
    calls: Vec<Call>,
    /// The question the latest reply ends in, if any.
    asks: String,
}

/// The line near the end of a reply that asks something.
fn question(text: &str) -> String {
    let asks = |l: &&str| l.trim_end_matches(['*', '_', '"', '\'', ')', ']', '`']).ends_with(['?', '？', '؟']);
    text.lines().rev().map(str::trim).filter(|l| !l.is_empty()).take(ASK_LINES).find(asks).map(short).unwrap_or_default()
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

/// Every text of what is shown, cut to `max`.
fn cut(v: Value, max: usize) -> Value {
    match v {
        Value::String(s) => one_line(&s, max).into(),
        Value::Array(a) => a.into_iter().map(|v| cut(v, max)).collect(),
        Value::Object(o) => o.into_iter().map(|(k, v)| { let max = if k == "needs" { MAX_NEEDS } else { max }; (k, cut(v, max)) }).collect(),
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
            self.asks.clear();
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
                    self.calls.retain(|c| !text.contains(&format!("<tool-use-id>{}</tool-use-id>", c.id)));
                }
            }
            Some("system") if str_of(line, "subtype") == Some("turn_duration") => self.active = false,
            Some("user") => {
                // A result ends its call, unless it says that the work goes on in the background: a command, a subagent, a monitor.
                let result = line.get("toolUseResult").unwrap_or(&Value::Null);
                let lasts = result.get("timeoutMs").and_then(Value::as_f64);
                let task = str_of(result, "backgroundTaskId").or(str_of(result, "agentId").filter(|_| truthy(result.get("isAsync")))).or(str_of(result, "taskId").filter(|_| lasts.is_some()));
                for id in blocks().filter_map(|b| str_of(b, "tool_use_id")) {
                    match (task, self.calls.iter_mut().find(|c| c.id == id)) {
                        (Some(task), Some(call)) => {
                            call.task = Some(task.into());
                            // Nothing in the transcript says for sure that a monitor's time was up.
                            call.until = lasts.filter(|ms| *ms > 0.0).zip(ts.and_then(crate::api::seconds)).map(|(ms, s)| iso(s as f64 * 1000.0 + ms));
                        }
                        (None, Some(_)) => self.calls.retain(|c| c.id != id),
                        _ => {}
                    }
                }
                // The agent stopped one itself, of which it isn't told.
                if let Some(task) = str_of(result, "task_id") {
                    self.calls.retain(|c| c.task.as_deref() != Some(task));
                }
                // TaskCreate's number comes with its result.
                if let Some(task) = result.get("task") {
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
                        self.asks.clear();
                    } else {
                        self.begin(ts);
                    }
                }
            }
            Some("assistant") => {
                let (mut called, mut text) = (false, false);
                for b in blocks() {
                    match str_of(b, "type") {
                        Some("text") => {
                            text = true;
                            self.asks = question(str_of(b, "text").unwrap_or(""));
                        }
                        Some("tool_use") => {
                            called = true;
                            self.claude_call(str_of(b, "name").unwrap_or("a tool"), b.get("input").unwrap_or(&Value::Null));
                            if let (Some(id), Some("Bash" | "PowerShell" | "Monitor" | "Agent" | "Task")) = (str_of(b, "id"), str_of(b, "name")) {
                                self.calls.push(Call { id: id.into(), what: self.last.clone(), at: ts.unwrap_or_default().into(), ..Call::default() });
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
                    self.asks.clear(); // it didn't wait for the answer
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
                Some("assistant") => {
                    self.asks = question(&text_of(p.get("content").unwrap_or(&Value::Null)));
                    self.active &= self.marked;
                }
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

    /// What its agent knows better than the transcript, which says nothing of a session that was closed or killed.
    /// `now`: when the agent said it. A turn that moved after that has begun since.
    pub fn settle(&mut self, says: &Says, now: &str) {
        self.calls.retain(|c| c.until.as_deref().is_none_or(|t| t > now) && says.started.as_ref().is_none_or(|t| c.at >= *t));
        if says.quiet && self.moved.as_deref().is_none_or(|t| t <= now) {
            if self.active {
                self.asks.clear(); // said on the way, not at the end
            }
            self.active = false;
            if !says.open {
                self.calls.clear();
            }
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
            [one] => format!("waiting for {}", one.what),
            [first, rest @ ..] => format!("waiting for {} and {} more", first.what, rest.len()),
        }
    }

    /// What it waits on its person for. In the middle of a turn only its agent can say that it does.
    fn needs(&self, says: &Says) -> Option<String> {
        // Written down before the turn it is in, or was last in, began: that was answered since.
        let told = says.needs.as_ref().filter(|(_, at)| self.since.as_ref().is_none_or(|since| at >= since)).map(|(n, _)| short(n)).filter(|n| !n.is_empty());
        if says.prompt {
            return Some(told.unwrap_or_else(|| if self.last.is_empty() { "an answer".into() } else { self.last.clone() }));
        }
        told.or_else(|| Some(self.asks.clone()).filter(|a| !a.is_empty())).filter(|_| !self.active)
    }

    /// What readers get, before redaction: {"plan": [{"text", "state"}], "last", "since", "moved", "needs"}, or nothing to say.
    /// `confirmed`: `progress_at` says when its agent last said it is at work, not when it last moved.
    pub fn shown(&self, says: &Says, confirmed: bool) -> Option<Value> {
        let at_work = self.active || says.open;
        let needs = self.needs(says);
        if self.plan.is_empty() && !at_work && needs.is_none() {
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
        if needs.is_some() || (at_work && confirmed) {
            v.insert("moved".into(), json!(self.moved));
        }
        if let Some(needs) = needs {
            v.insert("needs".into(), needs.into());
        }
        Some(Value::Object(v))
    }

    fn to_json(&self) -> Value {
        json!({
            "active": self.active, "since": self.since, "moved": self.moved, "last": self.last, "marked": self.marked,
            "plan": self.plan.iter().map(|s| json!([s.id, s.text, s.state])).collect::<Vec<_>>(),
            "calls": self.calls.iter().map(|c| json!([c.id, c.what, c.at, c.task, c.until])).collect::<Vec<_>>(), "asks": self.asks,
        })
    }

    fn from_json(v: &Value) -> Progress {
        let s = |k: &str| str_of(v, k).map(String::from);
        let step = |i: &Value| Some(Step { id: i.get(0)?.as_str()?.into(), text: i.get(1)?.as_str()?.into(), state: step_state(i.get(2)?.as_str()) });
        let call = |i: &Value| {
            let s = |k: usize| i.get(k).and_then(Value::as_str).map(String::from);
            Some(Call { id: s(0)?, what: s(1)?, at: s(2)?, task: s(3), until: s(4) })
        };
        Progress {
            active: truthy(v.get("active")),
            since: s("since"),
            moved: s("moved"),
            last: s("last").unwrap_or_default(),
            plan: v.get("plan").and_then(Value::as_array).map(|a| a.iter().filter_map(step).collect()).unwrap_or_default(),
            marked: truthy(v.get("marked")),
            asks: s("asks").unwrap_or_default(),
            calls: v.get("calls").and_then(Value::as_array).map(|a| a.iter().filter_map(call).collect()).unwrap_or_default(),
        }
    }
}

/// What Claude Code itself says of a session. Not there for Codex.
#[derive(Clone, Default)]
pub struct Says {
    /// No turn runs: it is idle, only has something left running, or nobody has it open.
    pub quiet: bool,
    /// When it was opened. What it had left running before that ended with it.
    pub started: Option<String>,
    /// It is open and at work: `busy` in a turn or with a subagent at work, `shell` with a command or a monitor left running.
    pub open: bool,
    /// It is open and waits on a prompt: a permission, or a question with choices.
    pub prompt: bool,
    /// What it needs of its person, for one in the background, and when that was written down. Stays once the session is stopped.
    pub needs: Option<(String, String)>,
}

/// Of every Claude session on this machine that Claude Code has something to say of, by its id. And the accounts
/// where it keeps such records: there, a session without one is not open.
fn agent_says(accounts: &[Account]) -> (HashMap<String, Says>, HashSet<&str>) {
    let mut out: HashMap<String, Says> = HashMap::new();
    let closed = || Says { quiet: true, ..Says::default() };
    let mut kept = HashSet::new();
    let files = |dir: std::path::PathBuf| std::fs::read_dir(dir).into_iter().flatten().flatten().map(|f| f.path());
    let read = |f: std::path::PathBuf| std::fs::read_to_string(f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    for a in accounts.iter().filter(|a| a.agent == Agent::Claude) {
        if a.dir.join("sessions").is_dir() {
            kept.insert(a.name.as_str());
        }
        for s in files(a.dir.join("sessions")).filter(|f| f.extension().is_some_and(|x| x == "json")).filter_map(read) {
            let (Some(id), Some(pid)) = (str_of(&s, "sessionId"), s.get("pid").and_then(Value::as_u64)) else { continue };
            // Left behind by a crash: nobody is there.
            if alive(pid as u32) {
                let status = str_of(&s, "status").unwrap_or_default();
                let says = out.entry(id.into()).or_insert_with(closed);
                says.prompt |= status == "waiting";
                says.open |= matches!(status, "busy" | "shell");
                says.quiet &= matches!(status, "idle" | "shell");
                says.started = s.get("startedAt").and_then(Value::as_f64).map(iso).into_iter().chain(says.started.take()).min();
            }
        }
        for s in files(a.dir.join("jobs")).map(|d| d.join("state.json")).filter_map(read) {
            let needs = str_of(&s, "needs").or_else(|| s.get("needsAsk").and_then(|n| str_of(n, "text"))).filter(|n| !n.is_empty());
            if let (Some(id), Some(needs)) = (str_of(&s, "sessionId"), needs) {
                out.entry(id.into()).or_insert_with(closed).needs = Some((needs.into(), str_of(&s, "updatedAt").unwrap_or_default().into()));
            }
        }
    }
    (out, kept)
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

/// One session's new progress and its row's changes, if any. `says` is what its agent says
/// of it (agent_says), and `now` when that was read; `loaded` says whether
/// your shell's variables are here, asked for only when there is text to redact.
fn changes(e: &SessionInfo, was: Option<&Value>, says: &Says, now: &str, loaded: &mut dyn FnMut() -> bool) -> Result<(Value, Option<Value>), String> {
    let st = std::fs::metadata(&e.path).map_err(|x| x.to_string())?;
    let read = was.and_then(|w| w.get("bytes")).and_then(Value::as_u64).filter(|b| *b <= st.len());
    let mut p = was.filter(|_| read.is_some()).map(Progress::from_json).unwrap_or_default();
    let from = read.unwrap_or(st.len().saturating_sub(FIRST_READ));
    let bytes = catch_up(&mut p, e.agent.unwrap_or(Agent::Claude), &e.path, from, st.len()).map_err(|x| x.to_string())?;
    p.settle(says, now);
    let sent = |k: &str| was.and_then(|w| str_of(w, k));
    // When it last moved; or, once that is long ago and its agent still has it at work, when that was last confirmed.
    let long_ago = |ms: f64| now_ms() - ms >= CONFIRM_MS;
    let open = says.open;
    let quiet = open && long_ago(mtime_ms(&st));
    let confirmed = quiet.then(|| was.and_then(|w| w.get("confirmedMs")).and_then(Value::as_f64).filter(|c| !long_ago(*c)).unwrap_or_else(now_ms));
    let at = match confirmed {
        Some(ms) => Some(iso(ms)),
        None => p.moved.clone().filter(|_| p.active || open),
    };
    let shown = p.shown(says, quiet);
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
                plain_text(&cut(red.json(s), MAX_TEXT).to_string()).into()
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
    next["said"] = json!(says.needs.as_ref().map(|(n, _)| n));
    next["prompt"] = says.prompt.into();
    next["waits"] = p.needs(says).is_some().into(); // for sf ls here (waitsHere in progress.ts)
    next["confirmedMs"] = json!(confirmed);
    Ok((next, (!patch.is_empty()).then_some(Value::Object(patch))))
}

#[derive(PartialEq, Debug)]
pub enum Outcome {
    Done,
    /// An active session isn't with the provider yet: the whole work uploads it first.
    NewSession,
    /// A turn ended: its reply goes up now, not with the next upload, up to 5 minutes later.
    TurnEnded,
    Failed,
}

/// Whether a session was at work at the last look, by its transcript or its agent.
fn at_work(s: &Value) -> bool {
    truthy(s.get("active")) || truthy(s.get("open"))
}

/// Whether any was, or ended only now: then the heartbeat looks again. One that waits writes nothing that would
/// call for it, and what a session needs is written down a moment after its last reply.
pub fn any_at_work() -> bool {
    let ended = |s: &Value| s.get("mtimeMs").and_then(Value::as_f64).is_some_and(|m| now_ms() - m < RECENT_MS);
    crate::paths::read_state(STATE).get("sessions").and_then(Value::as_object).is_some_and(|s| s.values().any(|s| at_work(s) || ended(s)))
}

/// What the sessions here are at, before the provider was told: `changes` is what it doesn't know yet.
pub struct Look {
    pub changes: Vec<Value>,
    /// By path, what is written down of a session once it was told. With whether it is in `changes`.
    seen: Vec<(String, Value, bool)>,
    state: Map<String, Value>,
    machine: String,
    since: f64,
    started: f64,
    new: bool,
    ended: bool,
    failure: Option<String>,
    _lock: Lock,
}

/// None when a run that is on looks at the same sessions, or nobody is signed in.
pub fn look() -> Option<Look> {
    let _lock = Lock::take("progress.lock")?;
    let machine = load_project()?.machine_id?;
    let started = now_ms();
    let mut state = crate::paths::read_state(STATE);
    if state.get("machine").and_then(Value::as_str) != Some(machine.as_str()) {
        state.clear(); // what was sent, was sent as another machine: its rows aren't this one's
    }
    let since = state.get("at").and_then(Value::as_f64).unwrap_or(started - RECENT_MS);
    let mut uploaded = crate::engine::load_state();
    let mut env: Option<bool> = None;
    let mut look = Look { changes: vec![], seen: vec![], state, machine, since, started, new: false, ended: false, failure: None, _lock };
    let accounts = list_accounts();
    let (says, kept) = agent_says(&accounts);
    let (nothing, closed) = (Says::default(), Says { quiet: true, ..Says::default() });
    let now = iso(started);
    let sessions = list_sessions(&accounts);
    follow(&mut uploaded, &sessions);
    if let Some(seen) = look.state.get_mut("sessions").and_then(Value::as_object_mut) {
        follow(seen, &sessions);
    }
    for e in sessions {
        // What an add-on read is never at work.
        if matches!(e.agent, Some(Agent::Addon(_))) {
            continue;
        }
        let Ok(st) = std::fs::metadata(&e.path) else { continue };
        let was = look.state.get("sessions").and_then(|s| s.get(&e.path));
        let mtime = mtime_ms(&st);
        let says = match e.agent {
            Some(Agent::Claude) => says.get(&e.native_id).unwrap_or(if kept.contains(e.account.as_str()) { &closed } else { &nothing }),
            _ => &nothing,
        };
        let told = was.and_then(|w| str_of(w, "said")) != says.needs.as_ref().map(|(n, _)| n.as_str()) || was.is_some_and(|w| truthy(w.get("prompt"))) != says.prompt;
        // Seen as it is, or from before the first look. One at work is looked at again although it wrote nothing,
        // and so is one its agent says something new of.
        let same = was.map_or(mtime < since, |w| w.get("mtimeMs").and_then(Value::as_f64) == Some(mtime));
        if same && !says.open && !told && !was.is_some_and(at_work) {
            continue;
        }
        crate::work::moving();
        if !uploaded.contains_key(&e.path) {
            // Only one that just began: another can't be uploaded, which asking every minute won't change.
            look.new |= e.created_at.as_deref().is_some_and(|c| c >= iso(started - RECENT_MS).as_str());
            continue;
        }
        match changes(&e, was, says, &now, &mut || *env.get_or_insert_with(crate::shellenv::load)) {
            Ok((next, patch)) => {
                look.ended |= !at_work(&next) && (!same || was.is_some_and(at_work));
                look.seen.push((e.path.clone(), next, patch.is_some()));
                if let Some(mut patch) = patch {
                    patch["id"] = cloud_id(&look.machine, e.agent.unwrap_or(Agent::Claude), &e.account, &e.native_id).into();
                    look.changes.push(patch);
                }
            }
            Err(x) => look.failure = Some(x),
        }
    }
    Some(look)
}

impl Look {
    /// Writes down what was told, so that the next look tells only what is new. What failed is looked at again.
    pub fn told(self, sent: Result<(), String>) -> Outcome {
        let Look { seen, mut state, machine, since, started, new, ended, .. } = self;
        let failure = self.failure.or(sent.as_ref().err().filter(|_| !self.changes.is_empty()).cloned());
        let mut sessions = state.get("sessions").and_then(Value::as_object).cloned().unwrap_or_default();
        sessions.extend(seen.into_iter().filter(|(_, _, changed)| !changed || sent.is_ok()).map(|(path, next, _)| (path, next)));
        // One that waits, or whose agent wrote down what it needs, is kept: forgotten, it would be read and sent again every time.
        let asked = |s: &Value| truthy(s.get("waits")) || truthy(s.get("said"));
        sessions.retain(|path, s| {
            s.get("mtimeMs").and_then(Value::as_f64).is_some_and(|m| started - m < FORGET_MS) || (asked(s) && std::path::Path::new(path).exists())
        });
        // The same failure every minute is one line in the log.
        if let Some(f) = failure.as_ref().filter(|f| state.get("error").and_then(Value::as_str) != Some(f)) {
            log(&format!("progress: {f}"));
        }
        let out = if new { Outcome::NewSession } else if failure.is_some() { Outcome::Failed } else if ended { Outcome::TurnEnded } else { Outcome::Done };
        // What failed or waits for its upload is looked at again: the time to look from stays.
        state.insert("at".into(), (if matches!(out, Outcome::Done | Outcome::TurnEnded) { started } else { since }).into());
        state.insert("machine".into(), machine.into());
        state.insert("error".into(), json!(failure));
        state.insert("sessions".into(), sessions.into());
        crate::paths::write_state(STATE, &state);
        out
    }
}
