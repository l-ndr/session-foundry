//! credstore.ts (the OS credential store, through the same commands), and the
//! settings files sf keeps: provider.json, accounts.json and remote.json.

use crate::agents::Agent;
use crate::api::known;
use crate::paths::{self, is_dir, resolve, write_private};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;

const SERVICE: &str = "session-foundry";

#[derive(PartialEq, Clone, Copy)]
enum Backend {
    Keychain,
    SecretService,
    Dpapi,
    File,
}

fn runs(cmd: &str, args: &[&str]) -> bool {
    crate::check::command(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok()
}

fn backend() -> Backend {
    static B: std::sync::OnceLock<Backend> = std::sync::OnceLock::new();
    *B.get_or_init(|| {
        if std::env::var("SF_CREDSTORE").as_deref() == Ok("file") {
            Backend::File
        } else if cfg!(target_os = "macos") && runs("security", &["help"]) {
            Backend::Keychain
        } else if cfg!(windows) && runs("powershell", &["-NoProfile", "-Command", "exit 0"]) {
            Backend::Dpapi
        } else if cfg!(target_os = "linux") && runs("secret-tool", &["--version"]) && std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
            Backend::SecretService
        } else {
            Backend::File
        }
    })
}

fn file_for(name: &str) -> PathBuf {
    paths::state_dir().join("secrets").join(name)
}

/// Runs a command with `input` on stdin (never on the command line, where other processes could read it).
fn with_stdin(cmd: &str, args: &[&str], input: &str) -> Option<std::process::Output> {
    let mut child = crate::check::command(cmd).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    std::io::Write::write_all(child.stdin.as_mut()?, input.as_bytes()).ok()?;
    drop(child.stdin.take());
    child.wait_with_output().ok()
}

fn output(cmd: &str, args: &[&str]) -> Option<String> {
    let out = crate::check::command(cmd).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A file is there only when the credential store didn't take the newest value, so what that has is older.
pub fn get_secret(name: &str) -> Option<String> {
    read_file(name).or_else(|| read_store(name))
}

fn read_store(name: &str) -> Option<String> {
    let v = match backend() {
        Backend::Keychain => output("security", &["find-generic-password", "-s", SERVICE, "-a", name, "-w"]),
        Backend::SecretService => output("secret-tool", &["lookup", "service", SERVICE, "account", name]).filter(|v| !v.is_empty()),
        _ => None,
    }?;
    Some(v.strip_suffix('\n').unwrap_or(&v).to_string())
}

fn read_file(name: &str) -> Option<String> {
    let raw = std::fs::read_to_string(file_for(name)).ok()?;
    if let Some(sealed) = raw.strip_prefix("dpapi:") {
        let script = "Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))";
        let out = with_stdin("powershell", &["-NoProfile", "-Command", script], sealed)?;
        let s = String::from_utf8_lossy(&out.stdout);
        return out.status.success().then(|| s.strip_suffix('\n').map(|x| x.strip_suffix('\r').unwrap_or(x)).unwrap_or(&s).to_string());
    }
    Some(raw)
}

pub fn set_secret(name: &str, value: &str) {
    match backend() {
        Backend::Keychain => {
            // security -i reads commands from stdin; -X takes the value as hex.
            let cmd = format!("add-generic-password -U -s {SERVICE} -a {name} -X {}\n", crate::crypto::hex(value.as_bytes()));
            let _ = with_stdin("security", &["-i"], &cmd);
            if read_store(name).as_deref() == Some(value) {
                let _ = std::fs::remove_file(file_for(name));
                return;
            }
        }
        Backend::SecretService => {
            let label = format!("{SERVICE} {name}");
            if with_stdin("secret-tool", &["store", "--label", &label, "service", SERVICE, "account", name], value).is_some_and(|o| o.status.success()) {
                let _ = std::fs::remove_file(file_for(name));
                return;
            }
        }
        Backend::Dpapi => {
            let script = "Add-Type -AssemblyName System.Security; $s = [Console]::In.ReadToEnd(); $b = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s), $null, 'CurrentUser'); [Convert]::ToBase64String($b)";
            if let Some(out) = with_stdin("powershell", &["-NoProfile", "-Command", script], value) {
                let b64 = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if out.status.success() && !b64.is_empty() {
                    write_secret_file(name, &format!("dpapi:{b64}"));
                    return;
                }
            }
        }
        Backend::File => {}
    }
    write_secret_file(name, value);
}

fn write_secret_file(name: &str, value: &str) {
    paths::make_state_dir();
    let file = file_for(name);
    let _ = std::fs::create_dir_all(file.parent().unwrap());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file.parent().unwrap(), std::fs::Permissions::from_mode(0o700));
    }
    let _ = write_private(&file, value.as_bytes());
}

// ---- settings ----

pub struct Project {
    /// Where its provider is: discovery is under it (api.rs).
    pub address: String,
    pub machine_id: Option<String>,
    pub login_at: Option<String>,
    /// upload.allow: sessions whose whole transcript goes up whatever the settings and its size, by path (sf sync allow).
    pub allow: HashSet<String>,
    /// upload.transcripts "all" (sf sync set transcripts on): whole transcripts go up too.
    pub transcripts: bool,
    /// upload.files other than "off": documents sessions wrote go up too (files.rs).
    pub files: bool,
}

/// The saved project; for a machine that signed in before providers had addresses, the file from then.
pub fn config_file() -> PathBuf {
    Some(paths::state("provider.json")).filter(|f| f.exists()).unwrap_or_else(|| paths::state(known::get("settings")))
}

pub fn load_project() -> Option<Project> {
    let saved: Value = std::fs::read_to_string(config_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}));
    let s = |k: &str| saved.get(k).and_then(Value::as_str).map(String::from);
    let given = std::env::var("SF_PROVIDER").ok().filter(|v| !v.is_empty());
    let address = given.or_else(|| s("address")).or_else(|| s("url").map(|u| known::address(&u))).filter(|v| !v.is_empty())?;
    let upload = saved.get("upload");
    let allow = upload.and_then(|u| u.get("allow")).and_then(Value::as_array).map(|a| a.iter().filter_map(|p| p.as_str().map(String::from)).collect()).unwrap_or_default();
    Some(Project {
        address: address.trim_end_matches('/').into(),
        machine_id: s("machineId").filter(|v| !v.is_empty()),
        login_at: s("loginAt"),
        allow,
        transcripts: upload.and_then(|u| u.get("transcripts")).and_then(Value::as_str) == Some("all"),
        files: upload.and_then(|u| u.get("files")).and_then(Value::as_str) != Some("off"),
    })
}

pub fn policy_file() -> PathBuf {
    paths::state("remote.json")
}

#[derive(Clone)]
pub struct Account {
    pub agent: Agent,
    pub name: String,
    pub dir: PathBuf,
    /// Taken off with sf accounts rm: kept in the file, so that its folder isn't adopted again.
    pub removed: bool,
}

fn accounts_file() -> PathBuf {
    paths::state("accounts.json")
}

fn load_accounts() -> Vec<Account> {
    let Some(j) = std::fs::read_to_string(accounts_file()).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return vec![] };
    j.get("accounts").and_then(Value::as_array).map(|a| {
        a.iter().filter_map(|x| Some(Account { agent: Agent::from_name(x.get("agent")?.as_str()?).filter(|a| Agent::ALL.contains(a))?, name: x.get("name")?.as_str()?.into(), dir: PathBuf::from(x.get("dir")?.as_str()?), removed: x["removed"] == true })).collect()
    }).unwrap_or_default()
}

/// accounts.ts realDir: where a folder really is, links followed. Two names for one folder are one account.
fn real_dir(dir: &Path) -> PathBuf {
    let resolved = resolve(dir);
    std::fs::canonicalize(&resolved).unwrap_or(resolved)
}

/// accounts.ts discoverFolders: config folders on this machine that look like the agent's, the default one
/// first, then the others by name, and never one folder twice.
fn discover(agent: Agent) -> Vec<(PathBuf, String)> {
    let mut found: Vec<(PathBuf, String)> = Vec::new();
    let mut add = |dir: &Path, suggested: String| {
        let r = resolve(&paths::expand_home(&dir.to_string_lossy()));
        if is_dir(&r) && !found.iter().any(|(d, _)| real_dir(d) == real_dir(&r)) {
            found.push((r, suggested));
        }
    };
    add(&agent.default_dir(), "default".into());
    if let Some(from_env) = std::env::var_os(agent.env_var()).filter(|v| !v.is_empty()) {
        let p = PathBuf::from(&from_env);
        let base = p.file_name().map(|b| b.to_string_lossy().into_owned()).unwrap_or_default();
        let base = base.strip_prefix('.').unwrap_or(&base).replacen(&format!("{}-", agent.name()), "", 1);
        add(&p, if base.is_empty() { "env".into() } else { base });
    }
    let mut names: Vec<String> = std::fs::read_dir(paths::home()).map(|rd| rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect()).unwrap_or_default();
    names.sort();
    for n in names {
        let dir = paths::home().join(&n);
        let Some(suggested) = n.strip_prefix(agent.lookalike_prefix()) else { continue };
        if !n.ends_with(".bak") && agent.marks().iter().any(|m| dir.join(m).exists()) {
            add(&dir, suggested.to_string());
        }
    }
    found
}

fn unique_name(taken: &[Account], agent: Agent, wanted: &str) -> String {
    let lower = wanted.to_lowercase();
    let mut base = String::new();
    let mut dash = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '-') {
            if dash {
                base.push('-');
                dash = false;
            }
            base.push(c);
        } else {
            dash = true;
        }
    }
    if dash {
        base.push('-');
    }
    let base = base.trim_matches('-');
    let base = if base.is_empty() { "account" } else { base };
    let mut name = base.to_string();
    let mut i = 2;
    while taken.iter().any(|t| !t.removed && t.agent == agent && t.name == name) {
        name = format!("{base}-{i}");
        i += 1;
    }
    name
}

/// accounts.ts listAccounts: known accounts, adopting newly found folders under the same names Node would give them.
pub fn list_accounts() -> Vec<Account> {
    // One whose folder isn't there now (a disk not mounted) keeps its name in the file.
    let mut accounts = load_accounts();
    let mut changed = false;
    for agent in Agent::ALL {
        for (dir, suggested) in discover(agent) {
            if accounts.iter().any(|a| a.agent == agent && real_dir(&a.dir) == real_dir(&dir)) {
                continue;
            }
            let mut wanted = suggested;
            if wanted == "default" {
                if let Some(email) = agent.email(&dir).filter(|e| e.contains('@')) {
                    wanted = email.split('@').next().unwrap_or_default().to_string();
                }
            }
            let name = unique_name(&accounts, agent, &wanted);
            accounts.push(Account { agent, name, dir, removed: false });
            changed = true;
        }
    }
    if changed {
        let list: Vec<Value> = accounts.iter().map(|a| {
            let mut j = json!({ "agent": a.agent.name(), "name": a.name, "dir": a.dir.to_string_lossy() });
            if a.removed {
                j["removed"] = json!(true);
            }
            j
        }).collect();
        paths::make_state_dir();
        let text = serde_json::to_string_pretty(&json!({ "accounts": list })).unwrap() + "\n";
        let _ = write_private(&accounts_file(), text.as_bytes());
    }
    accounts.retain(|a| !a.removed && is_dir(&a.dir));
    accounts.extend(crate::addons::accounts());
    accounts
}
