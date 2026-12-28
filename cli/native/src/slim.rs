//! What an upload leaves out of each transcript line.

use serde_json::{Map, Value};

/// Changes when what is kept changes, so sessions are uploaded again.
pub const SLIM_VERSION: &str = "4";

const ATTACHMENT_KEYS: [&str; 10] = ["parentUuid", "isSidechain", "type", "uuid", "timestamp", "sessionId", "cwd", "version", "gitBranch", "userType"];
const RECORDING_KEYS: [&str; 7] = ["type", "sessionId", "timestamp", "version", "id", "hash", "shapeHash"];

fn claude_hint(line: &str) -> bool {
    ["\"attachment\"", "\"toolUseResult\"", "\"data-flow-records\""].iter().any(|h| line.contains(h)) || {
        // "api-request[a-z-]*"
        line.match_indices("\"api-request").any(|(i, m)| line[i + m.len()..].trim_start_matches(|c: char| c.is_ascii_lowercase() || c == '-').starts_with('"'))
    }
}

fn is_recording(ty: &str) -> bool {
    matches!(ty, "api-request" | "api-request-blob" | "api-request-shape" | "data-flow-records")
}

fn pick(j: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for k in keys {
        if let Some(v) = j.get(*k) {
            out.insert((*k).to_string(), v.clone());
        }
    }
    out
}

/// One line, possibly re-serialised; `None` when it is kept exactly as it was.
pub fn slim_line(claude: bool, line: &str) -> Option<String> {
    if !claude || !claude_hint(line) {
        return None;
    }
    let mut j: Value = serde_json::from_str(line).ok()?;
    // What a hook added stays only where it is a message sent with sf, which the conversation shows.
    if j.get("type").is_some_and(|t| t == "attachment") && crate::agents::passed_on(&j).is_some() {
        return None;
    }
    if let Value::Object(m) = &mut j {
        let ty = m.get("type").map(crate::js::string_of).unwrap_or_else(|| "undefined".into());
        if is_recording(&ty) {
            return Some(Value::Object(pick(m, &RECORDING_KEYS)).to_string());
        }
        if ty == "attachment" {
            let mut keep = pick(m, &ATTACHMENT_KEYS);
            let mut att = Map::new();
            if let Some(t) = m.get("attachment").and_then(|a| a.get("type")) {
                att.insert("type".into(), t.clone());
            }
            keep.insert("attachment".into(), Value::Object(att));
            return Some(Value::Object(keep).to_string());
        }
        if ty == "user" {
            m.shift_remove("toolUseResult");
        }
    }
    (j.is_object() || j.is_array()).then(|| j.to_string())
}
