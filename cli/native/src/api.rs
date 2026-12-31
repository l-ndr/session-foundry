//! sf's one way to its provider, for the native program: the sf API (api/openapi.json). A provider is an
//! address. What it says of itself there (discovery) names the place each operation is answered, and is kept
//! in the state folder for a day, so that a quiet machine's heartbeat is one request.
//!
//! The sign-in goes to the address's own site and nowhere else, over https, and no redirect is followed.
//! A refusal is one of the contract's codes. Anything else is no answer, which stops nothing on this machine:
//! uploads wait for the next run. Every operation can be asked again with the same words and change nothing
//! more, so a call that got no answer is.

use crate::store::{get_secret, set_secret, Project};
use serde_json::{json, Map, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Code {
    Invalid,
    SignedOut,
    Denied,
    NotFound,
    Conflict,
    TooLarge,
    Moved,
    Busy,
    /// It lacks what this sf asks for: an older one, until it is set up again.
    Unsupported,
    /// Nothing, or nothing that means anything in the contract.
    NoAnswer,
}

#[derive(Debug, Clone)]
pub struct Error {
    pub code: Code,
    pub message: String,
    /// How long the provider asked to be left alone.
    after: Option<Duration>,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

fn err(code: Code, message: impl Into<String>) -> Error {
    Error { code, message: message.into(), after: None }
}

impl Error {
    /// Said by sf itself.
    pub fn local(message: impl Into<String>) -> Self {
        err(Code::NoAnswer, message)
    }
    /// One session's refusal, in an answer about several.
    pub fn of(failed: &Value) -> Self {
        let code = if failed["code"] == "denied" { Code::Denied } else { Code::Invalid };
        err(code, failed["message"].as_str().unwrap_or("The provider refused it."))
    }
    /// Asking again could go otherwise.
    pub fn passes(&self) -> bool {
        matches!(self.code, Code::Busy | Code::NoAnswer)
    }
}

const TRIES: u32 = 4;
/// Longer than this isn't waited for in a run: the next one asks again.
const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// Nobody waits longer than this, whatever the provider says.
const MAX_WAIT: Duration = Duration::from_secs(300);
const DISCOVERY: &str = "/.well-known/session-foundry.json";
const DISCOVERED: &str = "provider-answers.json";
const DISCOVERED_FOR: u64 = 86_400;
const BUSY: &str = "provider-busy";
const ENDED: &str = "This machine's sign-in has ended. Run sf login.";

/// The address sf had before it asked for one, in a file of its own: known.json says why.
pub mod known {
    use serde_json::Value;
    fn all() -> &'static Value {
        static KNOWN: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        KNOWN.get_or_init(|| serde_json::from_str(include_str!("../../src/sync/known.json")).expect("known.json"))
    }
    pub fn get(key: &str) -> &'static str {
        all()[key].as_str().unwrap_or_default()
    }
    /// A project's address from the URL saved before.
    pub fn address(url: &str) -> String {
        format!("{}{}", url.trim_end_matches('/'), get("path"))
    }
    /// What sets the provider at `address` up again.
    pub fn setup(address: &str) -> String {
        if address.ends_with(get("path")) { format!("run {}", get("setup")) } else { "update it".into() }
    }
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Seconds since 1970 of an RFC 3339 time in UTC, as the contract has them.
pub fn seconds(time: &str) -> Option<u64> {
    let n = |a: usize, b: usize| time.get(a..b)?.parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    // Days from the civil date (Howard Hinnant's algorithm): March first, so that the leap day is last.
    let y = if m <= 2 { y - 1 } else { y };
    let day = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = y * 365 + y / 4 - y / 100 + y / 400 + day - 719_468;
    u64::try_from(days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?).ok()
}

/// `https://host:port` of a URL, if sf may go there: https, or plain http to this machine alone.
pub fn site(url: &str) -> std::result::Result<String, String> {
    let (scheme, rest) = url.split_once("://").ok_or_else(|| format!("Not a web address: {url}"))?;
    let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or("").to_lowercase();
    if authority.contains('@') {
        return Err("The provider's address must not contain a user name or password.".into());
    }
    let host = if authority.starts_with('[') { authority.split(']').next().unwrap_or("").to_string() + "]" } else { authority.split(':').next().unwrap_or("").to_string() };
    let local = matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    // A WebSocket's address is the same site under another name.
    match scheme.to_lowercase().as_str() {
        "https" | "wss" => Ok(format!("https://{authority}")),
        "http" | "ws" if local => Ok(format!("http://{authority}")),
        s => Err(format!("The provider's address must start with https:// (got {s}://{authority}).")),
    }
}

/// How long until the next try: longer each time, and never the same for two machines.
fn wait(tries: u32) -> Duration {
    // Tests shorten it.
    let first: u64 = std::env::var("SF_RETRY_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
    let part = 0.5 + f64::from(crate::crypto::random::<1>()[0]) / 255.0;
    Duration::from_millis((first as f64 * f64::from(1u32 << (tries - 1)) * part) as u64).min(MAX_WAIT)
}

/// The refusal in an answer, as refusalOf in api/groups.ts has it: words that aren't the contract's go by the
/// status alone, and are never shown.
fn refusal(host: &str, op: &str, status: u16, body: Option<&Value>) -> Error {
    let named = body.and_then(|b| Some((b["code"].as_str()?, b["message"].as_str()?))).and_then(|(code, message)| {
        let code = match code {
            "invalid" => Code::Invalid,
            "signed_out" => Code::SignedOut,
            "denied" => Code::Denied,
            "not_found" => Code::NotFound,
            "conflict" => Code::Conflict,
            "too_large" => Code::TooLarge,
            "moved" => Code::Moved,
            "busy" => Code::Busy,
            "unsupported" => Code::Unsupported,
            _ => return None,
        };
        Some(err(code, message))
    });
    named.unwrap_or_else(|| match status {
        401 => err(Code::SignedOut, ENDED),
        403 => err(Code::Denied, format!("{host} does not allow this ({op}).")),
        404 => err(Code::NotFound, format!("{host} has nothing there ({op}).")),
        409 => err(Code::Conflict, format!("It was changed in the meantime ({op}).")),
        413 => err(Code::TooLarge, format!("That is too much for {host} at once ({op}).")),
        429 | 503 => err(Code::Busy, format!("{host} is busy. sf tries again.")),
        _ => err(Code::NoAnswer, format!("{host} did not answer ({op}: HTTP {status}).")),
    })
}

/// Where a file goes, or comes from: good for a while and by itself.
#[derive(Clone)]
pub struct Link {
    pub name: String,
    url: String,
    headers: Vec<(String, String)>,
}

pub struct Api {
    address: String,
    site: String,
    agent: ureq::Agent,
    token: Option<(String, u64)>,
    found: Option<Value>,
    /// Asked in this run, so asking again would say the same.
    fresh: bool,
    /// The session before got no answer (alone_unanswered).
    unanswered: bool,
}

impl Api {
    pub fn new(p: &Project) -> std::result::Result<Self, String> {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(60)).redirects(0).build();
        Ok(Api { address: p.address.clone(), site: site(&p.address)?, agent, token: None, found: None, fresh: false, unanswered: false })
    }

    fn host(&self) -> &str {
        self.site.split_once("://").map_or("", |(_, h)| h)
    }

    /// Names the provider in what says how far sessions went up. Of the address as sf had it before, or every
    /// session would go up again.
    pub fn project_id(&self) -> String {
        let was = self.address.strip_suffix(known::get("path")).unwrap_or(&self.address);
        crate::crypto::sha256_hex(was.as_bytes())[..16].to_string()
    }

    // ---- discovery ----

    fn discovery(&mut self) -> Result<&Value> {
        if self.found.is_none() {
            let saved = Value::Object(crate::paths::read_state(DISCOVERED));
            if saved["address"] == self.address.as_str() && saved["at"].as_u64().is_some_and(|at| now_secs().abs_diff(at) < DISCOVERED_FOR) {
                self.found = Some(saved);
            } else {
                self.discover()?;
            }
        }
        Ok(self.found.as_ref().unwrap())
    }

    fn discover(&mut self) -> Result<()> {
        let (status, body, after) = self.send(self.agent.get(&format!("{}{DISCOVERY}", self.address)), None)?;
        let body = match body {
            Some(b) if status == 200 && b["base"].is_string() => b,
            // It is there and knows no such address: one from before there was an API.
            _ if (400..500).contains(&status) && ![408, 429].contains(&status) => return Err(self.behind()),
            b => return Err(Error { after, ..refusal(self.host(), "discovery", status, b.as_ref()) }),
        };
        if body["api"] != 1 {
            return Err(err(Code::Unsupported, format!("{} speaks a newer language than this sf. Run sf upgrade.", self.host())));
        }
        let routes = body["routes"].as_array().cloned().unwrap_or_default();
        for base in routes.iter().chain([&body]).map(|r| r["base"].as_str().unwrap_or_default()) {
            if site(base).as_deref() != Ok(&self.site) {
                return Err(err(Code::NoAnswer, format!("{} says its operations are on another site, and sf sends its sign-in nowhere else.", self.host())));
            }
        }
        let mut keep = Map::new();
        for k in ["base", "operations", "routes"] {
            keep.insert(k.into(), body[k].clone());
        }
        keep.insert("address".into(), self.address.clone().into());
        keep.insert("at".into(), now_secs().into());
        crate::paths::write_state(DISCOVERED, &keep);
        self.found = Some(keep.into());
        self.fresh = true;
        Ok(())
    }

    fn behind(&self) -> Error {
        err(Code::Unsupported, format!("{} is older than this sf: {}.", self.host(), known::setup(&self.address)))
    }

    /// Where an operation is answered, and what goes with it there.
    fn route(&mut self, op: &str) -> Result<Option<(String, Vec<(String, String)>)>> {
        let d = self.discovery()?;
        let lists = |v: &Value| v["operations"].as_array().is_some_and(|o| o.iter().any(|x| x == op));
        let route = d["routes"].as_array().and_then(|r| r.iter().find(|r| lists(r))).or_else(|| lists(d).then_some(d));
        Ok(route.map(|r| (format!("{}{op}", r["base"].as_str().unwrap_or_default()), pairs(&r["headers"]))))
    }

    /// Whether the provider has it: the optional ones it can be without. One that doesn't answer isn't said to lack anything.
    pub fn has(&mut self, op: &str) -> bool {
        self.route(op).map_or(true, |r| r.is_some())
    }

    // ---- calls ----

    /// One request: its status, its JSON, and how long it asked to wait.
    fn send(&self, req: ureq::Request, body: Option<&str>) -> Result<(u16, Option<Value>, Option<Duration>)> {
        crate::work::moving();
        let trace = format!("00-{}-{}-01", crate::crypto::hex(&crate::crypto::random::<16>()), crate::crypto::hex(&crate::crypto::random::<8>()));
        let req = req.set("traceparent", &trace);
        let res = match body {
            Some(b) => req.set("content-type", "application/json").send_string(b),
            None => req.call(),
        };
        let r = match res {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => return Err(err(Code::NoAnswer, format!("No answer from {}: {}", self.host(), why(&e)))),
        };
        let after = r.header("retry-after").and_then(|v| v.trim().parse().ok()).map(Duration::from_secs);
        let status = r.status();
        let text = r.into_string().map_err(|e| err(Code::NoAnswer, format!("No answer from {}: {e}", self.host())))?;
        Ok((status, serde_json::from_str(&text).ok(), after))
    }

    fn ask(&mut self, op: &str, body: &str, token: Option<&str>) -> Result<Value> {
        let Some((url, headers)) = self.route(op)? else { return Err(self.behind()) };
        let mut req = self.agent.post(&url);
        for (k, v) in &headers {
            req = req.set(k, v);
        }
        if let Some(t) = token {
            req = req.set("authorization", &format!("Bearer {t}"));
        }
        match self.send(req, Some(body))? {
            (200..=299, Some(v), _) => Ok(v),
            (status, body, after) => Err(Error { after, ..refusal(self.host(), op, status, body.as_ref()) }),
        }
    }

    /// One call, once: for what is asked again soon anyway.
    pub fn once(&mut self, op: &str, body: &Value) -> Result<Value> {
        let until = std::fs::read_to_string(crate::paths::state(BUSY)).ok().and_then(|t| t.trim().parse::<u64>().ok()).unwrap_or(0);
        if until > now_secs() && until <= now_secs() + MAX_WAIT.as_secs() {
            return Err(err(Code::Busy, format!("{} is busy and asked sf to wait.", self.host())));
        }
        self.said(op, &body.to_string())
    }

    fn said(&mut self, op: &str, body: &str) -> Result<Value> {
        let token = self.access_token(60)?;
        let mut out = self.ask(op, body, Some(&token));
        if matches!(&out, Err(e) if e.code == Code::SignedOut) {
            // A saved token that no longer works (signed out elsewhere): once more with a fresh one.
            self.token = None;
            set_secret("access-token", "0 -"); // not empty, which the Keychain doesn't take
            let token = self.renew()?;
            out = self.ask(op, body, Some(&token));
        }
        if !self.fresh && matches!(&out, Err(e) if matches!(e.code, Code::Moved | Code::Unsupported)) {
            // It may have been set up again since it said where things are.
            self.discover()?;
            let token = self.access_token(60)?;
            out = self.ask(op, body, Some(&token));
        }
        if matches!(&out, Err(e) if e.code == Code::Unsupported) {
            return Err(self.behind());
        }
        out
    }

    /// One call, asked again while it gets no answer.
    pub fn call(&mut self, op: &str, body: &Value) -> Result<Value> {
        self.call_text(op, &body.to_string())
    }

    pub fn call_text(&mut self, op: &str, body: &str) -> Result<Value> {
        self.patiently(|api| api.said(op, body))
    }

    /// Whether an error is only that this one session got no answer, so that the others go on: one that never gets
    /// any must not keep back all that come after it. The second in a row is the provider's, and stops the run;
    /// with `ask`, unless it answers a small question, for two such sessions can follow each other.
    pub fn alone_unanswered(&mut self, e: &Error, ask: bool) -> bool {
        // Told to wait for long, it has answered.
        if !e.passes() || e.after.is_some_and(|a| a > LONGEST_WAIT) {
            return false;
        }
        !std::mem::replace(&mut self.unanswered, true) || ask && self.once("ls", &json!({ "ids": [] })).is_ok()
    }

    /// A session went up.
    pub fn answered(&mut self) {
        self.unanswered = false;
    }

    fn patiently<T>(&mut self, mut ask: impl FnMut(&mut Self) -> Result<T>) -> Result<T> {
        for tries in 1.. {
            let e = match ask(self) {
                Err(e) if e.passes() => e,
                other => return other,
            };
            let pause = e.after.unwrap_or_default().min(MAX_WAIT).max(wait(tries));
            if pause > LONGEST_WAIT {
                let _ = std::fs::write(crate::paths::state(BUSY), (now_secs() + pause.as_secs()).to_string());
            }
            if tries >= TRIES || pause > LONGEST_WAIT {
                return Err(e);
            }
            std::thread::sleep(pause);
        }
        unreachable!()
    }

    // ---- the sign-in ----

    /// A token good for at least `left` seconds.
    fn access_token(&mut self, left: u64) -> Result<String> {
        if let Some((t, _)) = self.token.as_ref().filter(|(_, exp)| exp.saturating_sub(left) > now_secs()) {
            return Ok(t.clone());
        }
        // Kept while it lasts (about an hour), so that a run every minute doesn't spend the one-time token for a new one.
        let saved = get_secret("access-token");
        let saved = saved.as_deref().and_then(|s| s.split_once(' ')).and_then(|(e, t)| Some((t.to_string(), e.parse::<u64>().ok()?)));
        if let Some((t, exp)) = saved.filter(|(t, exp)| exp.saturating_sub(left) > now_secs() && !t.is_empty()) {
            self.token = Some((t.clone(), exp));
            return Ok(t);
        }
        self.renew()
    }

    fn renew(&mut self) -> Result<String> {
        // The stored token first: each works once, and another sf process may have used ours since.
        let renew = get_secret("refresh-token").ok_or_else(|| err(Code::SignedOut, "Not signed in. Run sf login."))?;
        let s = self.ask("login_renew", &json!({ "renew_token": renew }).to_string(), None)
            .map_err(|e| if e.code == Code::SignedOut { err(e.code, ENDED) } else { e })?;
        let (Some(access), Some(next)) = (s["access_token"].as_str(), s["renew_token"].as_str()) else {
            return Err(err(Code::NoAnswer, format!("{} gave no sign-in.", self.host())));
        };
        set_secret("refresh-token", next);
        let exp = s["expires"].as_str().and_then(seconds).unwrap_or(now_secs() + 3000);
        self.token = Some((access.to_string(), exp));
        // Not a tab: the Keychain would give it back as hex.
        set_secret("access-token", &format!("{exp} {access}"));
        Ok(access.to_string())
    }

    /// What lets this machine wait on the provider's live updates, good for a while yet.
    pub fn live(&mut self, machine: &str) -> Result<Value> {
        // The ticket may be the sign-in itself, and last no longer.
        self.access_token(600)?;
        self.once("live", &json!({ "machine": machine }))
    }

    // ---- files ----

    /// Where to put these files of a session; none for one that is there already.
    pub fn links(&mut self, session: &str, what: &str, names: &[String]) -> Result<Vec<Link>> {
        let r = self.call("files_put", &json!({ "session_id": session, "what": what, "names": names }))?;
        Ok(r["links"].as_array().into_iter().flatten().filter_map(|l| {
            Some(Link { name: l["name"].as_str()?.into(), url: l["url"].as_str()?.into(), headers: pairs(&l["headers"]) })
        }).collect())
    }

    /// Puts a file where its link says, without the sign-in.
    pub fn put(&mut self, link: &Link, data: &[u8]) -> Result<()> {
        site(&link.url).map_err(Error::local)?;
        self.patiently(|api| {
            crate::work::moving();
            let mut req = api.agent.put(&link.url);
            for (k, v) in &link.headers {
                req = req.set(k, v);
            }
            match req.send_bytes(data) {
                Ok(r) if (200..300).contains(&r.status()) => Ok(()),
                Ok(r) | Err(ureq::Error::Status(_, r)) => Err(refusal(api.host(), "a file", r.status(), None)),
                Err(e) => Err(err(Code::NoAnswer, format!("No answer while a file went up: {}", why(&e)))),
            }
        })
    }

    /// Deletes files of a session but for those it still has, which are what this gives back.
    pub fn delete_files(&mut self, session: &str, what: &str, names: &[String]) -> Result<Vec<String>> {
        let mut kept = Vec::new();
        for names in names.chunks(500) {
            let r = self.call("files_rm", &json!({ "session_id": session, "what": what, "names": names }))?;
            kept.extend(r["kept"].as_array().into_iter().flatten().filter_map(|n| n.as_str().map(String::from)));
        }
        Ok(kept)
    }
}

/// Without the URL, which can be a link that lets its holder in.
fn why(e: &ureq::Error) -> String {
    match e {
        ureq::Error::Transport(t) => t.message().map_or_else(|| t.kind().to_string(), |m| format!("{}: {m}", t.kind())),
        e => e.kind().to_string(),
    }
}

fn pairs(v: &Value) -> Vec<(String, String)> {
    v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_read_as_they_were_written() {
        for (text, secs) in [("1970-01-01T00:00:00Z", 0), ("2000-02-29T12:00:00.123Z", 951_825_600), ("2033-05-18T03:33:20.000Z", 2_000_000_000)] {
            assert_eq!(seconds(text), Some(secs), "{text}");
        }
        assert_eq!(seconds("soon"), None);
    }

    #[test]
    fn only_https_or_this_machine() {
        assert_eq!(site("https://Sf.Example/api/v1/").as_deref(), Ok("https://sf.example"));
        assert_eq!(site("http://127.0.0.1:80/x").as_deref(), Ok("http://127.0.0.1:80"));
        for bad in ["http://sf.example", "https://me:pw@sf.example", "ftp://x", "sf.example", "http://localhost.example/", "http://sf.example\\@127.0.0.1/"] {
            assert!(site(bad).is_err(), "{bad}");
        }
        assert_ne!(site("https://sf.example.evil/"), site("https://sf.example/"));
    }

    #[test]
    fn another_ones_words_are_never_shown() {
        let e = refusal("h", "ls", 403, Some(&json!({ "code": "42501", "message": "policy secret" })));
        assert_eq!((e.code, e.message.contains("secret")), (Code::Denied, false));
        let e = refusal("h", "ls", 500, Some(&json!({ "code": "conflict", "message": "Read it again." })));
        assert_eq!((e.code, e.message.as_str()), (Code::Conflict, "Read it again."));
        assert_eq!(refusal("h", "ls", 402, None).code, Code::NoAnswer);
    }
}
