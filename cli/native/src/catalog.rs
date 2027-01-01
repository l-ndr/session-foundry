//! catalog.ts listSessions: every session on this machine, newest first, with
//! the same index-cache.json the TypeScript side keeps, so neither re-reads
//! what the other has already read.

use crate::agents::{mtime_ms, SessionInfo};
use crate::paths;
use crate::store::Account;
use serde_json::{Map, Value};
use std::path::Path;

const CACHE: &str = "index-cache.json";
/// catalog.ts CACHE_FORMAT: raised with what is read of a session, so that each is read again.
const FORMAT: u64 = 3;

/// What a state file has of each session is under its transcript's path, and an agent moves one: Claude Code to another
/// project folder when its session goes into a worktree, Codex to its archive. Under a new path a session takes what was
/// written down under the old one, so that it isn't read and uploaded again from its start. Whoever reads an entry
/// still checks that it is this session's and that the file is the same up to there.
pub fn follow(state: &mut Map<String, Value>, sessions: &[SessionInfo]) {
    let moved: Vec<&SessionInfo> = sessions.iter().filter(|e| !state.contains_key(&e.path)).collect();
    if moved.is_empty() {
        return;
    }
    let name = |path: &str| Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned());
    let known: std::collections::HashMap<_, _> = state.keys().filter_map(|k| Some((name(k)?, k.clone()))).collect();
    for e in moved {
        let Some(was) = name(&e.path).and_then(|n| known.get(&n)).filter(|was| !Path::new(was).exists()) else { continue };
        if let Some(entry) = state.remove(was) {
            state.insert(e.path.clone(), entry);
        }
    }
}

pub fn list_sessions(accounts: &[Account]) -> Vec<SessionInfo> {
    list_all(accounts).0
}

/// The sessions, and the transcripts of subagents, which are part of one (SessionInfo::part_of).
pub fn list_all(accounts: &[Account]) -> (Vec<SessionInfo>, Vec<SessionInfo>) {
    let cache = paths::read_state(CACHE);
    let mut next = Map::new();
    let mut infos = Vec::new();
    for acct in accounts {
        let titles = acct.agent.titles(&acct.dir);
        for f in acct.agent.files(&acct.dir) {
            let Ok(st) = std::fs::metadata(&f) else { continue };
            let key = f.to_string_lossy().into_owned();
            let (mtime, size) = (mtime_ms(&st), st.len());
            let hit = cache.get(&key).filter(|h| {
                h.get("format").and_then(Value::as_u64) == Some(FORMAT) && h.get("mtimeMs").and_then(Value::as_f64) == Some(mtime) && h.get("size").and_then(Value::as_u64) == Some(size)
                    && h.get("session").is_some_and(|i| i == false || i.get("account").and_then(Value::as_str) == Some(acct.name.as_str()))
            });
            let info = match hit {
                Some(h) => h.get("session").and_then(SessionInfo::from_json),
                None => acct.agent.info(&f, &acct.name),
            };
            // One that can't be read now (no permission yet) isn't written down as none, or it would stay hidden.
            if info.is_none() && hit.is_none() && std::fs::File::open(&f).and_then(|mut f| std::io::Read::read(&mut f, &mut [0])).is_err() {
                continue;
            }
            let mut entry = Map::new();
            entry.insert("format".into(), FORMAT.into());
            entry.insert("mtimeMs".into(), mtime.into());
            entry.insert("size".into(), size.into());
            entry.insert("session".into(), info.as_ref().map_or(Value::Bool(false), SessionInfo::to_json));
            next.insert(key, Value::Object(entry));
            if let Some(mut info) = info {
                if let Some(t) = titles.as_ref().and_then(|t| t.get(&info.native_id)) {
                    info.title = Some(t.clone());
                }
                infos.push(info);
            }
        }
    }
    if next != cache {
        paths::write_state(CACHE, &next);
    }
    infos.sort_by(|x, y| y.updated_at.cmp(&x.updated_at));
    infos.into_iter().partition(|i| i.part_of.is_none())
}
