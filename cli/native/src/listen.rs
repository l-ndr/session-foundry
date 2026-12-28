//! Waiting for commands. Without this, the check would ask Supabase once a
//! minute and a command could take that long to arrive.
//!
//! Here it joins this machine's private Supabase Realtime channel
//! (`sf:<machine id>`); setup/supabase/schema.sql sends an empty nudge on it when a
//! command is queued for this machine. On a nudge, or when a hook leaves a
//! reply in the outbox, it starts Node's look for commands (SF_LOOK) at once,
//! which does the work: Realtime only says when to look. The nudge
//! carries nothing, so no content goes through Realtime.
//!
//! It is the one thing sf keeps running, on every signed-in machine, so any
//! command (sf attach, sf send, an update) reaches an idle machine in about a
//! second. It sleeps on the socket: one wake a second, a heartbeat every 25 s,
//! no Node and no content key. It runs in place of the scheduled run, so the
//! scheduler starts no check meanwhile: it runs the check (sf-check) itself once
//! a minute, for uploads and the heartbeat. It ends only when the connection
//! drops, the sign-in can't be renewed, or sf-check is updated (the next check
//! starts it again, so an update takes over within a couple of minutes). If
//! the channel can't be joined (the schema is older than this sf, or Realtime is
//! off) it does once what the check asked for, and doesn't try again for
//! REALTIME_RETRY_MS.

use crate::check;
use crate::paths;
use crate::store::load_project;
use crate::supabase::Supabase;
use crate::work::{log, moving, node_work, now_ms, peek, Handoff, Lock};
use crate::ws::{self, Socket};
use serde_json::{json, Value};
use std::process::Child;
use std::time::{Duration, Instant, SystemTime};

const CHECK_EVERY_MS: u64 = 60_000;
/// Realtime closes a connection that sends nothing for a while; supabase-js beats every 25 s.
const HEARTBEAT_EVERY_MS: u64 = 25_000;
const JOIN_TIMEOUT: Duration = Duration::from_secs(10);
/// After a failed join, the next looks go straight to Node for this long.
const REALTIME_RETRY_MS: f64 = 30.0 * 60_000.0;
/// The same when the network was down, or answered nothing.
const NETWORK_RETRY_MS: f64 = 2.0 * 60_000.0;
/// Replies left by a hook are sent on at most this often, so a reply Node can't send yet isn't retried every second.
const LOCAL_EVERY: Duration = Duration::from_secs(3);
/// Work Node left where it was (it couldn't read the shell's variables, or reach
/// Supabase) is looked at less often each time, down to once a minute as the check
/// does, so it doesn't start Node every few seconds until it can.
const LOCAL_MAX: Duration = Duration::from_secs(60);

fn realtime_off_lately() -> bool {
    let at = check::modified_ms(&paths::state("realtime-off"));
    at > 0.0 && now_ms() - at < REALTIME_RETRY_MS
}

/// Tests shorten the intervals (SF_LISTEN_CHECK_MS, SF_LISTEN_BEAT_MS).
fn every(var: &str, ms: u64) -> Duration {
    Duration::from_millis(std::env::var(var).ok().and_then(|v| v.parse().ok()).unwrap_or(ms))
}

struct Channel {
    socket: Socket,
    topic: String,
    refs: u64,
}

impl Channel {
    fn push(&mut self, topic: &str, event: &str, payload: Value) -> std::io::Result<()> {
        self.refs += 1;
        let msg = json!({ "topic": topic, "event": event, "payload": payload, "ref": self.refs.to_string(), "join_ref": "1" });
        self.socket.send_text(&msg.to_string())
    }
}

/// Why a channel can't be joined, and for how long to leave it.
struct Refused(String, f64);

/// Connects and joins `realtime:sf:<machine>` as a private channel, which
/// Realtime allows only if schema.sql's policy lets this login read it.
fn join(sb: &mut Supabase, machine: &str) -> Result<Channel, Refused> {
    let network = |why: String| Refused(why, NETWORK_RETRY_MS);
    let token = sb.access_token().map_err(|e| network(e.to_string()))?;
    let socket = ws::connect(&sb.realtime_url(), JOIN_TIMEOUT).map_err(|e| {
        let answered = e.kind() == std::io::ErrorKind::InvalidData;
        Refused(format!("could not reach Supabase Realtime: {e}"), if answered { REALTIME_RETRY_MS } else { NETWORK_RETRY_MS })
    })?;
    let topic = format!("realtime:sf:{machine}");
    let mut ch = Channel { socket, topic: topic.clone(), refs: 0 };
    let config = json!({
        "broadcast": { "ack": false, "self": false },
        "presence": { "key": "", "enabled": false },
        "postgres_changes": [],
        "private": true,
    });
    ch.push(&topic, "phx_join", json!({ "config": config, "access_token": token })).map_err(|e| network(e.to_string()))?;
    let join_ref = ch.refs.to_string();
    let deadline = Instant::now() + JOIN_TIMEOUT;
    while Instant::now() < deadline {
        let Some(text) = ch.socket.recv().map_err(|e| network(e.to_string()))? else { continue };
        let msg: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if msg["event"] != "phx_reply" || msg["ref"] != join_ref.as_str() {
            continue;
        }
        if msg["payload"]["status"] == "ok" {
            return Ok(ch);
        }
        let why = &msg["payload"]["response"]["reason"];
        return Err(Refused(format!("Supabase Realtime refused the channel: {}", why.as_str().map_or_else(|| msg["payload"].to_string(), String::from)), REALTIME_RETRY_MS));
    }
    Err(network("Supabase Realtime didn't answer".into()))
}

#[derive(PartialEq)]
enum Kind {
    Look,
    Check,
}

/// sf-check next to this program, for the once-a-minute check.
fn check_command() -> Option<std::process::Command> {
    let name = if cfg!(windows) { "sf-check.exe" } else { "sf-check" };
    let exe = std::env::current_exe().ok()?.with_file_name(name);
    let mut cmd = std::process::Command::new(exe);
    // The check leaves commands to this listener; it uploads and beats as usual.
    cmd.arg(paths::state_dir()).env("SF_LISTENING", "1");
    Some(cmd)
}

/// This program's file as it is now: an update (sf upgrade, npm run native)
/// puts a new file there, and a listener that runs on would keep the old code
/// until its connection dropped, which can be days.
fn binary_stamp() -> Option<(SystemTime, u64)> {
    let m = std::fs::metadata(std::env::current_exe().ok()?).ok()?;
    Some((m.modified().ok()?, m.len()))
}

fn start(cmd: Option<std::process::Command>, kind: Kind) -> Option<(Kind, Child)> {
    let mut cmd = cmd?;
    match cmd.stdin(std::process::Stdio::null()).spawn() {
        Ok(c) => Some((kind, c)),
        Err(e) => {
            log(&format!("remote: could not start {}: {e}", if kind == Kind::Look { "sf's Node work" } else { "sf-check" }));
            None
        }
    }
}

/// `peeking`: the check asked for one request whether commands wait (the
/// fallback); otherwise for Node's look (a terminal session's hooks ran lately).
pub fn run(h: Handoff, peeking: bool) {
    let fallback = |h: Handoff| if peeking { peek(h) } else { crate::work::exec(node_work(&h, true)) };
    if realtime_off_lately() {
        return fallback(h);
    }
    let Some(project) = load_project().filter(|p| p.machine_id.is_some()) else { return fallback(h) };
    let machine = project.machine_id.clone().unwrap_or_default();
    // The scheduler starts one run at a time; this is for sf run by hand meanwhile.
    let Some(lock) = Lock::take("listen.lock") else { return fallback(h) };
    let mut sb = match Supabase::new(&project) {
        Ok(sb) => sb,
        Err(e) => {
            log(&format!("remote: {e}"));
            drop(lock);
            return fallback(h);
        }
    };
    let mut ch = match join(&mut sb, &machine) {
        Ok(ch) => ch,
        Err(Refused(e, retry)) => {
            log(&format!("remote: {e}; looking for commands once a minute instead"));
            let off = paths::state("realtime-off");
            let _ = paths::write_private(&off, e.as_bytes());
            // Its date says how long is left of REALTIME_RETRY_MS (also to realtimeRefused in terminal.ts).
            let since = SystemTime::now() - Duration::from_millis((REALTIME_RETRY_MS - retry) as u64);
            let _ = std::fs::OpenOptions::new().write(true).open(&off).and_then(|f| f.set_modified(since));
            drop(lock);
            return fallback(h);
        }
    };
    let _ = std::fs::remove_file(paths::state("realtime-off"));
    log("remote: waiting for commands through Supabase Realtime");
    // Look once at the start, for anything queued before the channel was joined.
    let mut pending = true;
    let mut child: Option<(Kind, Child)> = None;
    // Since when a look waits for another run to let go of the work lock.
    let mut behind: Option<Instant> = None;
    let mut beat = Instant::now();
    // Anything heard, a heartbeat's answer included: a connection that a sleep or a
    // network change killed quietly stops answering, and this run must not stay deaf.
    let mut heard = Instant::now();
    let mut checked = Instant::now();
    let mut local = Instant::now() - LOCAL_EVERY;
    let mut local_wait = LOCAL_EVERY;
    let mut local_seen = false;
    let mut ended: Option<String> = None;
    let stamp = binary_stamp();
    let (check_every, beat_every) = (every("SF_LISTEN_CHECK_MS", CHECK_EVERY_MS), every("SF_LISTEN_BEAT_MS", HEARTBEAT_EVERY_MS));
    loop {
        moving();
        check::pass_stop_to(child.as_ref().map(|(_, c)| c));
        match ch.socket.recv() {
            Ok(Some(text)) => {
                heard = Instant::now();
                let msg: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if msg["topic"] == ch.topic.as_str() {
                    match msg["event"].as_str() {
                        Some("broadcast") => pending = true,
                        Some("phx_error") | Some("phx_close") => ended = Some("Realtime closed the channel".into()),
                        Some("system") if msg["payload"]["status"] == "error" => ended = Some(format!("Realtime: {}", msg["payload"]["message"].as_str().unwrap_or("error"))),
                        _ => {}
                    }
                }
            }
            Ok(None) => {}
            Err(e) => ended = Some(format!("Realtime connection: {e}")),
        }
        if let Some((kind, c)) = &mut child {
            if !matches!(c.try_wait(), Ok(None)) {
                // A look that found another run holding the work lock did nothing; look again after it.
                if *kind == Kind::Look && paths::state("work.lock").exists() {
                    pending = true;
                    behind = Some(Instant::now());
                }
                child = None;
                check::pass_stop_to(None);
            }
        }
        if ended.is_some() {
            break;
        }
        if child.is_none() && local.elapsed() >= local_wait {
            local = Instant::now();
            let found = check::left_behind(&paths::state_dir());
            // Still there after a look: Node couldn't pass it on yet, so wait longer before the next.
            local_wait = if found && local_seen { (local_wait * 2).min(LOCAL_MAX) } else { LOCAL_EVERY };
            local_seen = found;
            pending |= found;
        }
        // Not while another run holds the lock, but for once a minute, in case it was killed.
        if child.is_none() && pending && behind.is_none_or(|t| t.elapsed() >= LOCAL_MAX || !paths::state("work.lock").exists()) {
            pending = false;
            behind = None;
            child = start(node_work(&h, true), Kind::Look);
        }
        if child.is_none() && checked.elapsed() >= check_every {
            checked = Instant::now();
            // Updated: end, so the next scheduled check starts the new program, within a minute.
            if stamp.is_some() && binary_stamp() != stamp {
                ended = Some("sf-check was updated; the next check starts the new one".into());
                break;
            }
            child = start(check_command(), Kind::Check);
        }
        if heard.elapsed() >= beat_every * 2 + Duration::from_secs(10) {
            ended = Some("Realtime stopped answering".into());
        }
        if beat.elapsed() >= beat_every {
            beat = Instant::now();
            let topic = ch.topic.clone();
            // A fresh access token for the channel before the one it joined with runs out.
            if sb.token_expires() < crate::supabase::now_secs() + 300 {
                match sb.refresh() {
                    Ok(t) => {
                        let _ = ch.push(&topic, "access_token", json!({ "access_token": t }));
                    }
                    Err(e) => ended = Some(format!("could not renew the sign-in: {e}")),
                }
            }
            if let Err(e) = ch.push("phoenix", "heartbeat", json!({})) {
                ended = Some(format!("Realtime connection: {e}"));
            }
        }
    }
    log(&format!("remote: stopped waiting for commands ({})", ended.unwrap_or_default()));
    // Children are in this run's process group, which the scheduler may stop when the run ends.
    if let Some((_, mut c)) = child {
        // It may host a session for hours, which is not this run being stuck: it says that it
        // goes on by dating its lock every minute (work.ts).
        let lock = paths::state("work.lock");
        let recent = || std::fs::metadata(&lock).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().map_or(true, |d| d < Duration::from_secs(180)));
        while matches!(c.try_wait(), Ok(None)) {
            if recent() {
                crate::work::moving();
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
    ch.socket.close();
    drop(lock);
}
