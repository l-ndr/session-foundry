//! Test hooks: each runs one piece of the upload on input from stdin, so the
//! tests in cli/test/native-sync.test.ts can check what it does to one line or file.
//! Nothing here touches the network or a credential store.

use crate::agents::Agent;
use crate::crypto::{plain_blob, plain_text};
use crate::redact::Redactor;
use crate::slim::slim_line;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::process::ExitCode;

pub fn run(args: &[String]) -> ExitCode {
    let kind = args.first().map(String::as_str).unwrap_or("");
    let stdin = std::io::stdin();
    let mut out = std::io::BufWriter::new(std::io::stdout());
    let lines = || stdin.lock().lines().map_while(Result::ok);
    match kind {
        // Each line: a transcript line. Prints what an upload stores for it, and what it says.
        "line" => {
            let agent = Agent::from_name(args.get(1).map_or("claude", String::as_str)).unwrap_or(Agent::Claude);
            let mut red = Redactor::new();
            if let Some(cwd) = args.iter().find_map(|a| a.strip_prefix("cwd=")) {
                if let Err(e) = red.add_repo(Some(cwd)) {
                    eprintln!("{e}");
                    return ExitCode::FAILURE;
                }
            }
            for line in lines() {
                let slimmed = slim_line(agent == Agent::Claude, &line);
                let s = slimmed.as_deref().unwrap_or(&line);
                let (clean, said) = match serde_json::from_str::<Value>(s) {
                    Ok(j) => {
                        let j = red.json(j);
                        let said = agent.said(&j).map(|m| json!({ "role": m.role, "text": m.text, "ts": m.ts }));
                        (j.to_string(), said)
                    }
                    Err(_) => (red.text(s), None),
                };
                let _ = writeln!(out, "{}", json!({ "clean": clean, "said": said }));
            }
        }
        // Each line: a transcript line. Prints how far the session is after it: what goes up (not redacted here) and when it moved.
        "progress" => {
            let agent = Agent::from_name(args.get(1).map_or("claude", String::as_str)).unwrap_or(Agent::Claude);
            let mut p = crate::progress::Progress::default();
            let says = |open| crate::progress::Says { open, ..Default::default() };
            for line in lines() {
                if let Ok(j) = serde_json::from_str::<Value>(&line) {
                    p.read(agent, &j);
                    p.settle(&says(false), j["timestamp"].as_str().unwrap_or_default());
                }
                let _ = writeln!(out, "{}", json!({ "shown": p.shown(&says(false), false), "moved": p.moved(), "open": p.shown(&says(true), false) }));
            }
        }
        // Each line: a transcript line. Prints it slimmed (nothing redacted), as an upload would keep it.
        "slim" => {
            let claude = args.get(1).map_or("claude", String::as_str) == "claude";
            for line in lines() {
                let _ = writeln!(out, "{}", slim_line(claude, &line).as_deref().unwrap_or(&line));
            }
        }
        // Each line: a JSON string. Prints a database record and a Storage file of it (base64).
        "seal" => {
            use base64::Engine;
            for line in lines() {
                let s: String = serde_json::from_str(&line).unwrap_or_default();
                let blob = plain_blob(s.as_bytes().to_vec());
                let _ = writeln!(out, "{}", json!({ "record": plain_text(&s), "blob": base64::engine::general_purpose::STANDARD.encode(blob) }));
            }
        }
        // Arguments: agent account file... Prints each file's session info, or null.
        "info" => {
            let agent = Agent::from_name(args.get(1).map_or("", String::as_str)).unwrap_or(Agent::Claude);
            let account = args.get(2).cloned().unwrap_or_default();
            for f in &args[3.min(args.len())..] {
                let info = agent.info(std::path::Path::new(f), &account);
                let _ = writeln!(out, "{}", info.map_or(Value::Null, |i| i.to_json()));
            }
        }
        // Prints the accounts, as listAccounts finds and names them.
        "accounts" => {
            let list: Vec<Value> = crate::store::list_accounts().iter().map(|a| json!({ "agent": a.agent.name(), "name": a.name, "dir": a.dir.to_string_lossy() })).collect();
            let _ = writeln!(out, "{}", Value::Array(list));
        }
        _ => {
            eprintln!("unknown probe {kind}");
            return ExitCode::FAILURE;
        }
    }
    ExitCode::SUCCESS
}
