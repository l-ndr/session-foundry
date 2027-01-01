//! What the agent's console shows between a person's message and the last reply:
//! the text on the way, each command and edit, and the output cut as the console
//! cuts it (sf_steps). It is read from lines the redactor has already cleaned.
//! Thinking stays out, and so does what a sub-agent does (only its answer shows).

use crate::agents::{heard_from, Agent, Said};
use crate::js::{len16, str_of, text_of, truncate_middle, truthy};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// The longest text kept whole, as for sf_messages.
pub const MAX_MESSAGE: usize = 50_000;
/// Commands, edits and plans are what the console shows in full, so they keep the most.
const MAX_CODE: usize = 4_000;
const MAX_WRITTEN: usize = 1_000;
const MAX_INPUT: usize = 500;
const MAX_ITEMS: usize = 20;
/// Output: its first and last lines.
const HEAD: usize = 3;
const TAIL: usize = 7;
const MAX_OUTPUT: usize = 1_000;
/// Bytes of steps in one row; a long turn takes several.
const ROW: usize = 64_000;

/// Gathers steps into rows of `sf_steps`: one per turn, or more for a long one.
/// A row is named by the transcript line its first step is on, so an upload
/// that is tried again writes the same rows.
#[derive(Default)]
pub struct Steps {
    pub rows: Vec<Row>,
    /// The tools of calls still to be answered, by call id.
    pub tools: HashMap<String, String>,
    /// The next step starts a new row.
    full: bool,
}

pub struct Row {
    pub seq: u64,
    pub turn: u64,
    pub steps: Vec<Value>,
    bytes: usize,
}

impl Steps {
    /// `said` is what the line says to the person, if anything (Agent::said).
    pub fn read(&mut self, agent: Agent, j: &Value, said: Option<&Said>, line: u64, turn: u64) {
        let mut found = Vec::new();
        if let Some(s) = said.filter(|s| s.role == "assistant") {
            found.push(json!({ "kind": "message", "role": "assistant", "text": truncate_middle(&s.text, MAX_MESSAGE), "ts": s.ts }));
        }
        if let Some((who, text)) = heard_from(agent, j) {
            // As a call and its answer, which is what it is to the agent, and what every reader of steps knows.
            let (id, ts) = (format!("subagent_{line}"), j.get("timestamp"));
            self.call(Some(&json!(id)), "subagent", json!({ "description": short_input("", &json!(who)) }), ts, &mut found);
            self.result(Some(&json!(id)), &text, false, ts, &mut found);
        }
        match agent {
            Agent::Claude => self.claude(j, &mut found),
            Agent::Codex => self.codex(j, &mut found),
            Agent::Addon(_) => {}
        }
        if found.is_empty() {
            return;
        }
        if self.full || self.rows.last().is_none_or(|r| r.turn != turn) {
            self.rows.push(Row { seq: line, turn, steps: Vec::new(), bytes: 0 });
        }
        let row = self.rows.last_mut().expect("just added");
        row.bytes += found.iter().map(|s| s.to_string().len()).sum::<usize>();
        row.steps.extend(found);
        self.full = row.bytes >= ROW;
    }

    fn claude(&mut self, e: &Value, out: &mut Vec<Value>) {
        if truthy(e.get("isMeta")) || truthy(e.get("isSidechain")) || truthy(e.get("isCompactSummary")) {
            return;
        }
        let ts = e.get("timestamp");
        let blocks = e.get("message").and_then(|m| m.get("content")).and_then(Value::as_array);
        for b in blocks.into_iter().flatten() {
            match str_of(b, "type") {
                Some("tool_use") => {
                    let name = str_of(b, "name").unwrap_or("tool");
                    let input = b.get("input").unwrap_or(&Value::Null);
                    match str_of(input, "command").filter(|_| name == "Bash") {
                        Some(command) => self.call(b.get("id"), "shell", json!({ "command": truncate_middle(command, MAX_CODE) }), ts, out),
                        None => self.call(b.get("id"), name, short_input("", input), ts, out),
                    }
                }
                Some("tool_result") => {
                    let output = text_of(b.get("content").unwrap_or(&Value::Null));
                    self.result(b.get("tool_use_id"), &output, truthy(b.get("is_error")), ts, out);
                }
                _ => {}
            }
        }
    }

    fn codex(&mut self, line: &Value, out: &mut Vec<Value>) {
        if str_of(line, "type") != Some("response_item") {
            return;
        }
        let Some(p) = line.get("payload") else { return };
        let ts = line.get("timestamp");
        let id = p.get("call_id").or(p.get("id"));
        match str_of(p, "type") {
            Some("local_shell_call") => {
                let command = p.get("action").and_then(|a| crate::agents::command_line(a.get("command"))).unwrap_or_default();
                self.call(id, "shell", json!({ "command": truncate_middle(&command, MAX_CODE) }), ts, out);
            }
            Some(kind @ ("function_call" | "custom_tool_call")) => {
                let name = str_of(p, "name").unwrap_or("tool");
                let raw = p.get(if kind == "function_call" { "arguments" } else { "input" }).unwrap_or(&Value::Null);
                let args = raw.as_str().and_then(|a| serde_json::from_str(a).ok()).unwrap_or_else(|| raw.clone());
                let shell = matches!(name, "exec_command" | "shell" | "container.exec" | "local_shell" | "shell_command");
                match crate::agents::command_line(args.get("cmd").or(args.get("command"))).filter(|_| shell) {
                    Some(command) => self.call(id, "shell", json!({ "command": truncate_middle(&command, MAX_CODE) }), ts, out),
                    // A tool that takes plain text takes a patch or a script.
                    None => self.call(id, name, short_input(if args.is_string() { "patch" } else { "" }, &args), ts, out),
                }
            }
            Some("function_call_output" | "custom_tool_call_output" | "local_shell_call_output") => {
                let o = p.get("output").unwrap_or(&Value::Null);
                self.result(id, &text_of(o.get("content").unwrap_or(o)), false, ts, out);
            }
            _ => {}
        }
    }

    fn call(&mut self, id: Option<&Value>, name: &str, input: Value, ts: Option<&Value>, out: &mut Vec<Value>) {
        let id = id.and_then(Value::as_str).unwrap_or("");
        if !id.is_empty() { self.tools.insert(id.into(), name.into()); }
        out.push(json!({ "kind": "tool_call", "id": id, "name": name, "input": input, "ts": ts }));
    }

    fn result(&mut self, id: Option<&Value>, output: &str, error: bool, ts: Option<&Value>, out: &mut Vec<Value>) {
        let id = id.and_then(Value::as_str).unwrap_or("");
        let Some(tool) = self.tools.remove(id) else { return };
        // The console says only how much was read; the file itself is there to read again.
        let output = if tool == "Read" && !error && output != "[image]" {
            format!("[{} lines]", output.lines().count())
        } else {
            short_output(output)
        };
        let mut step = json!({ "kind": "tool_result", "callId": id, "output": output, "ts": ts });
        if error {
            step["isError"] = true.into();
        }
        out.push(step);
    }
}

/// A tool's input with its long strings and lists cut; `key` is the field it is in.
fn short_input(key: &str, v: &Value) -> Value {
    match v {
        Value::String(s) => {
            let max = match key {
                "command" | "old_string" | "new_string" | "patch" | "plan" | "input" => MAX_CODE,
                "content" => MAX_WRITTEN,
                _ => MAX_INPUT,
            };
            truncate_middle(s, max).into()
        }
        Value::Array(a) => a.iter().take(MAX_ITEMS).map(|x| short_input(key, x)).collect(),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), short_input(k, x))).collect::<Map<_, _>>()),
        other => other.clone(),
    }
}

fn short_output(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    let cut = lines.len().saturating_sub(HEAD + TAIL);
    // Hiding a line or two saves nothing.
    let text = if cut > 2 {
        format!("{}\n… +{cut} lines\n{}", lines[..HEAD].join("\n"), lines[HEAD + cut..].join("\n"))
    } else {
        lines.join("\n")
    };
    if len16(&text) > MAX_OUTPUT { truncate_middle(&text, MAX_OUTPUT) } else { text }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn steps(agent: Agent, lines: &[Value]) -> Steps {
        let mut s = Steps::default();
        for (i, j) in lines.iter().enumerate() {
            s.read(agent, j, agent.said(j).as_ref(), i as u64, 1);
        }
        s
    }

    #[test]
    fn output_keeps_its_ends() {
        assert_eq!(short_output("a\nb\n"), "a\nb");
        let long = (1..=100).map(|n| n.to_string()).collect::<Vec<_>>().join("\n");
        assert_eq!(short_output(&long), "1\n2\n3\n… +90 lines\n94\n95\n96\n97\n98\n99\n100");
        assert!(len16(&short_output(&"x".repeat(9_000))) <= MAX_OUTPUT);
    }

    #[test]
    fn claude_as_the_console_shows_it() {
        let s = steps(Agent::Claude, &[
            json!({ "type": "assistant", "message": { "content": [{ "type": "thinking", "thinking": "hm" }, { "type": "text", "text": "Looking." }, { "type": "tool_use", "id": "a", "name": "Read", "input": { "file_path": "x.ts" } }] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "a", "content": "1\n2\n3" }] } }),
            json!({ "type": "assistant", "isSidechain": true, "message": { "content": [{ "type": "tool_use", "id": "b", "name": "Bash", "input": { "command": "ls" } }] } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "c", "name": "Bash", "input": { "command": "npm test", "description": "Run tests" } }] } }),
        ]);
        assert_eq!(s.rows.len(), 1);
        let got: Vec<String> = s.rows[0].steps.iter().map(|x| format!("{} {}", x["kind"], if x["output"].is_null() { if x["text"].is_null() { &x["input"] } else { &x["text"] } } else { &x["output"] })).collect();
        assert_eq!(got, [r#""message" "Looking.""#, r#""tool_call" {"file_path":"x.ts"}"#, r#""tool_result" "[3 lines]""#, r#""tool_call" {"command":"npm test"}"#]);
    }

    #[test]
    fn what_a_background_subagent_answered() {
        let notice = |rest: &str| json!({ "type": "user", "message": { "role": "user", "content": format!("<task-notification>\n<task-id>a1</task-id>\n{rest}\n</task-notification>") } });
        let s = steps(Agent::Claude, &[notice("<summary>Agent \"look in src\" finished</summary>\n<result>It is in\nthe parser.</result>"), notice("<summary>Background command \"build\" completed</summary>")]);
        let found: Vec<&Value> = s.rows.iter().flat_map(|r| &r.steps).collect();
        assert_eq!(found.len(), 2);
        assert_eq!((found[0]["name"].as_str(), found[0]["input"]["description"].as_str()), (Some("subagent"), Some("look in src")));
        assert_eq!(found[1]["output"], "It is in\nthe parser.");
    }

    #[test]
    fn codex_commands_and_patches() {
        let item = |p: Value| json!({ "type": "response_item", "payload": p });
        let s = steps(Agent::Codex, &[
            item(json!({ "type": "reasoning", "summary": [{ "text": "hm" }] })),
            item(json!({ "type": "function_call", "name": "exec_command", "call_id": "a", "arguments": "{\"cmd\":\"ls\"}" })),
            item(json!({ "type": "function_call_output", "call_id": "a", "output": "x" })),
            item(json!({ "type": "function_call", "name": "shell", "call_id": "b", "arguments": "{\"command\":[\"bash\",\"-lc\",\"pwd\"]}" })),
            item(json!({ "type": "custom_tool_call", "name": "apply_patch", "call_id": "c", "input": "*** Begin Patch" })),
        ]);
        let steps = &s.rows[0].steps;
        assert_eq!(steps.len(), 4);
        assert_eq!((&steps[0]["name"], &steps[0]["input"]["command"]), (&json!("shell"), &json!("ls")));
        assert_eq!(steps[1]["output"], "x");
        assert_eq!(steps[2]["input"]["command"], "pwd");
        assert_eq!(steps[3]["input"], "*** Begin Patch");
    }

    #[test]
    fn a_long_turn_takes_several_rows() {
        let line = json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "x".repeat(40_000) }] } });
        let s = steps(Agent::Claude, &[line.clone(), line.clone(), line]);
        assert_eq!(s.rows.iter().map(|r| (r.seq, r.steps.len())).collect::<Vec<_>>(), [(0, 2), (2, 1)]);
    }
}
