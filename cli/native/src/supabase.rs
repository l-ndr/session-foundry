//! The parts of supabase.ts the upload uses: refreshing the sign-in, PostgREST
//! and Storage. Same requests, same retries.

use crate::store::{get_secret, set_secret, Project};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug)]
pub struct Error {
    pub message: String,
    pub status: u16,
    /// The project lacks a table, column, function or bucket this sf uses: an
    /// older sf set it up. It stops the whole run, with the one message that says so.
    pub behind: bool,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

fn err(message: impl Into<String>, status: u16) -> Error {
    Error { message: message.into(), status, behind: false }
}

/// An error answer, or the project-is-behind one when that is what it means
/// (the same rule as isBehind in cli/src/sync/supabase.ts).
fn answer(what: String, status: u16, code: Option<&str>, msg: &str) -> Error {
    let behind = matches!(code, Some("PGRST202" | "PGRST204" | "PGRST205" | "42P01" | "42703" | "42883")) || msg.to_lowercase().contains("bucket not found");
    if behind {
        return Error { message: format!("Your Supabase project is older than this sf ({msg}): run sf-setup."), status, behind };
    }
    err(format!("{what}: {msg}"), status)
}

const UPSERT_ROWS: usize = 500;
const UPSERT_BYTES: usize = 1_000_000;

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

pub fn is_timeout(e: &Error) -> bool {
    let m = e.message.to_lowercase();
    m.contains("statement timeout") || m.contains("57014") || m.contains("timeout") || m.contains("timed out") || e.status == 504 || e.status == 408
}

/// supabase.ts secureUrl: https, or plain http to this machine only.
pub fn secure_url(url: &str) -> std::result::Result<(), String> {
    let (scheme, rest) = url.split_once("://").ok_or_else(|| format!("Not a valid Supabase URL: {url}"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return Err("The Supabase URL must not contain a user name or password.".into());
    }
    let host = if authority.starts_with('[') { authority.split(']').next().unwrap_or("").to_string() + "]" } else { authority.split(':').next().unwrap_or("").to_string() };
    let local = matches!(host.to_lowercase().as_str(), "localhost" | "127.0.0.1" | "[::1]");
    match scheme.to_lowercase().as_str() {
        "https" => Ok(()),
        "http" if local => Ok(()),
        s => Err(format!("The Supabase URL must start with https:// (got {s}://{authority}).")),
    }
}

pub struct Supabase {
    base: String,
    anon: String,
    agent: ureq::Agent,
    token: Option<(String, u64)>,
    user: Option<String>,
}

impl Supabase {
    pub fn new(p: &Project) -> std::result::Result<Self, String> {
        secure_url(&p.url)?;
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(60)).build();
        Ok(Supabase { base: p.url.trim_end_matches('/').to_string(), anon: p.anon_key.clone(), agent, token: None, user: None })
    }

    fn request(&self, method: &str, path: &str, token: Option<&str>, content_type: &str, extra: &[(&str, &str)]) -> ureq::Request {
        crate::work::moving();
        let mut r = self.agent.request(method, &format!("{}{}", self.base, path)).set("apikey", &self.anon).set("content-type", content_type);
        if let Some(t) = token {
            r = r.set("authorization", &format!("Bearer {t}"));
        }
        for (k, v) in extra {
            r = r.set(k, v);
        }
        r
    }

    /// One call: JSON in, JSON (or nothing) out, Supabase's message on failure.
    fn call(&mut self, method: &str, path: &str, body: Option<&Value>, extra: &[(&str, &str)], auth: bool) -> Result<Value> {
        match self.call_once(method, path, body, extra, auth) {
            // A saved access token that no longer works (signed out elsewhere): once more with a fresh one.
            Err(e) if auth && e.status == 401 && self.token.is_some() => {
                self.token = None;
                set_secret("access-token", "0 -"); // not empty, which the Keychain doesn't take
                self.call_once(method, path, body, extra, auth)
            }
            other => other,
        }
    }

    fn call_once(&mut self, method: &str, path: &str, body: Option<&Value>, extra: &[(&str, &str)], auth: bool) -> Result<Value> {
        let token = if auth { Some(self.access_token()?) } else { None };
        let req = self.request(method, path, token.as_deref(), "application/json", extra);
        let res = match body {
            Some(b) => req.send_string(&b.to_string()),
            None => req.call(),
        };
        let (status, text) = match res {
            Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
            Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
            Err(e) => return Err(err(format!("Supabase {method} {}: {e}", path.split('?').next().unwrap_or(path)), 0)),
        };
        let json: Option<Value> = serde_json::from_str(&text).ok();
        if !(200..300).contains(&status) {
            let msg = json
                .as_ref()
                .and_then(|j| ["msg", "message", "error_description", "error"].iter().find_map(|k| j.get(*k).filter(|v| crate::js::truthy(Some(v))).map(crate::js::string_of)))
                .unwrap_or_else(|| if text.is_empty() { status.to_string() } else { text.clone() });
            let code = json.as_ref().and_then(|j| j.get("code")).and_then(Value::as_str);
            return Err(answer(format!("Supabase {method} {}", path.split('?').next().unwrap_or(path)), status, code, &msg));
        }
        Ok(json.unwrap_or(Value::Null))
    }

    pub fn access_token(&mut self) -> Result<String> {
        if let Some((t, exp)) = &self.token {
            if exp.saturating_sub(60) > now_secs() {
                return Ok(t.clone());
            }
        }
        // The look for commands runs every minute: it uses the last access token while
        // it lasts (about an hour) instead of spending the one-time refresh token each time.
        if let Some((exp, t)) = get_secret("access-token").as_deref().and_then(|s| s.split_once(' ')).and_then(|(e, t)| Some((e.parse::<u64>().ok()?, t.to_string()))) {
            if exp.saturating_sub(60) > now_secs() && !t.is_empty() {
                self.token = Some((t.clone(), exp));
                return Ok(t);
            }
        }
        self.refresh()
    }

    /// When the access token in use runs out (seconds since 1970), 0 before the first.
    pub fn token_expires(&self) -> u64 {
        self.token.as_ref().map_or(0, |(_, exp)| *exp)
    }

    /// A new access token now, from the stored refresh token.
    pub fn refresh(&mut self) -> Result<String> {
        // The stored token first: each works once, and another sf process may have used ours since.
        let refresh = get_secret("refresh-token").ok_or_else(|| err("Not signed in. Run sf login.", 401))?;
        let s = self.call("POST", "/auth/v1/token?grant_type=refresh_token", Some(&json!({ "refresh_token": refresh })), &[], false)
            // Used, revoked or ended with the sign-in: SIGN_IN_ENDED in cli/src/sync/supabase.ts.
            .map_err(|e| if e.status == 400 { err("This machine's sign-in has ended. Run sf login.", 401) } else { e })?;
        let access = s.get("access_token").and_then(Value::as_str).ok_or_else(|| err("Supabase gave no access token", 401))?.to_string();
        if let Some(r) = s.get("refresh_token").and_then(Value::as_str) {
            set_secret("refresh-token", r);
        }
        let exp = s.get("expires_at").and_then(Value::as_u64).unwrap_or(now_secs() + 3000);
        self.user = s.get("user").and_then(|u| u.get("id")).and_then(Value::as_str).map(String::from);
        self.token = Some((access.clone(), exp));
        // Not a tab: the Keychain would give it back as hex (supabase.ts setSession).
        set_secret("access-token", &format!("{exp} {access}"));
        Ok(access)
    }

    /// Supabase Realtime's WebSocket address, as an http(s) URL (ws.rs takes those).
    pub fn realtime_url(&self) -> String {
        format!("{}/realtime/v1/websocket?apikey={}&vsn=1.0.0", self.base, self.anon)
    }

    pub fn user_id(&mut self) -> Result<String> {
        self.access_token()?;
        if let Some(u) = &self.user {
            return Ok(u.clone());
        }
        let u = self.call("GET", "/auth/v1/user", None, &[], true)?;
        let id = u.get("id").and_then(Value::as_str).ok_or_else(|| err("Supabase gave no user id", 401))?.to_string();
        self.user = Some(id.clone());
        Ok(id)
    }

    pub fn select(&mut self, table: &str, query: &str) -> Result<Vec<Value>> {
        Ok(self.call("GET", &format!("/rest/v1/{table}?{query}"), None, &[], true)?.as_array().cloned().unwrap_or_default())
    }

    /// A failed rebuild must leave the previously published metadata intact.
    pub fn ensure_sessions(&mut self, rows: Vec<Value>) -> Result<()> {
        if rows.is_empty() { return Ok(()) }
        self.call("POST", "/rest/v1/sf_sessions", Some(&Value::Array(rows)),
            &[("prefer", "resolution=ignore-duplicates,return=minimal")], true).map(|_| ())
    }

    pub fn project_id(&self) -> String {
        crate::crypto::sha256_hex(self.base.as_bytes())[..16].to_string()
    }

    pub fn rpc(&mut self, name: &str, args: Value) -> Result<()> {
        self.call("POST", &format!("/rest/v1/rpc/{name}"), Some(&args), &[], true).map(|_| ())
    }

    /// 0 for a project that was never set up.
    pub fn setup_version(&mut self) -> Result<u64> {
        let v = self.call("POST", "/rest/v1/rpc/sf_setup_version", Some(&serde_json::json!({})), &[], true)?;
        Ok(v.as_str().and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    pub fn upsert(&mut self, table: &str, rows: Vec<Value>) -> Result<()> {
        let mut batch = Vec::new();
        let mut bytes = 0;
        for row in rows {
            let size = row.to_string().len();
            if !batch.is_empty() && (batch.len() >= UPSERT_ROWS || bytes + size > UPSERT_BYTES) {
                self.upsert_batch(table, std::mem::take(&mut batch))?;
                bytes = 0;
            }
            batch.push(row);
            bytes += size;
        }
        if !batch.is_empty() {
            self.upsert_batch(table, batch)?;
        }
        Ok(())
    }

    fn upsert_batch(&mut self, table: &str, batch: Vec<Value>) -> Result<()> {
        match self.call("POST", &format!("/rest/v1/{table}"), Some(&Value::Array(batch.clone())), &[("prefer", "resolution=merge-duplicates,return=minimal")], true) {
            Ok(_) => Ok(()),
            Err(e) if batch.len() >= 2 && is_timeout(&e) => {
                let half = batch.len().div_ceil(2);
                self.upsert_batch(table, batch[..half].to_vec())?;
                self.upsert_batch(table, batch[half..].to_vec())
            }
            Err(e) => Err(e),
        }
    }

    pub fn update(&mut self, table: &str, query: &str, patch: Value) -> Result<()> {
        self.call("PATCH", &format!("/rest/v1/{table}?{query}"), Some(&patch), &[("prefer", "return=minimal")], true).map(|_| ())
    }

    pub fn remove(&mut self, table: &str, query: &str) -> Result<()> {
        self.call("DELETE", &format!("/rest/v1/{table}?{query}"), None, &[("prefer", "return=minimal")], true).map(|_| ())
    }

    /// A Storage call, tried three times on dropped connections and server errors.
    fn storage(&mut self, method: &str, path: &str, body: StorageBody) -> Result<Vec<u8>> {
        let mut attempt = 1;
        loop {
            let token = self.access_token()?;
            let binary = matches!(body, StorageBody::Bytes(_));
            let req = self.request(method, &format!("/storage/v1/object/{path}"), Some(&token), if binary { "application/octet-stream" } else { "application/json" }, &[]);
            let res = match &body {
                StorageBody::Bytes(b) => req.send_bytes(b),
                StorageBody::Json(j) => req.send_string(&j.to_string()),
            };
            let (status, data) = match res {
                Ok(r) => {
                    let mut buf = Vec::new();
                    std::io::Read::read_to_end(&mut r.into_reader(), &mut buf).map_err(|e| err(format!("Supabase Storage: {e}"), 0))?;
                    return Ok(buf);
                }
                Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
                Err(e) => {
                    if attempt >= 3 {
                        return Err(err(format!("Supabase Storage: {e}"), 0));
                    }
                    std::thread::sleep(Duration::from_secs(attempt));
                    attempt += 1;
                    continue;
                }
            };
            let json: Option<Value> = serde_json::from_str(&data).ok();
            // Storage often answers 400 and puts the real status in the body.
            let real = json.as_ref().and_then(|j| j.get("statusCode")).and_then(|s| s.as_u64().or_else(|| s.as_str()?.parse().ok())).map_or(status, |s| s as u16);
            if real >= 500 && attempt < 3 {
                std::thread::sleep(Duration::from_secs(attempt));
                attempt += 1;
                continue;
            }
            let msg = json.as_ref().and_then(|j| ["message", "error"].iter().find_map(|k| j.get(*k).filter(|v| crate::js::truthy(Some(v))).map(crate::js::string_of))).unwrap_or_else(|| data.chars().take(200).collect());
            return Err(answer("Supabase Storage".into(), real, None, &msg));
        }
    }

    pub fn upload(&mut self, bucket: &str, name: &str, data: Vec<u8>) -> Result<()> {
        match self.storage("POST", &format!("{bucket}/{name}"), StorageBody::Bytes(data)) {
            // Names are random for transcripts and content hashes for documents.
            // Either way an existing object is the same upload.
            Err(e) if e.status == 409 => Ok(()),
            other => other.map(|_| ()),
        }
    }

    pub fn delete_files(&mut self, bucket: &str, names: &[String]) -> Result<()> {
        for chunk in names.chunks(500) {
            self.storage("DELETE", bucket, StorageBody::Json(json!({ "prefixes": chunk })))?;
        }
        Ok(())
    }
}

enum StorageBody {
    Bytes(Vec<u8>),
    Json(Value),
}
