//! Where sf keeps things, as util.ts and accounts.ts decide it, and the small
//! files the TypeScript side writes that the upload reads.

use std::fs;
use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    if let Some(h) = std::env::var_os("SF_HOME_OVERRIDE").filter(|h| !h.is_empty()) {
        return PathBuf::from(h);
    }
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).map(PathBuf::from).unwrap_or_default()
}

/// Set from the command line: the check passes the state folder it was given.
static STATE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_state_dir(p: PathBuf) {
    let _ = STATE.set(p);
}

pub fn state_dir() -> PathBuf {
    STATE.get().cloned().unwrap_or_else(|| PathBuf::from(std::env::var_os("SF_STATE_DIR").unwrap_or_default()))
}

pub fn state(name: &str) -> PathBuf {
    state_dir().join(name)
}

/// path.resolve for the paths sf stores: absolute, with `.` and `..` worked out.
pub fn resolve(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

pub fn expand_home(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    match p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        Some(rest) => home().join(rest),
        None => PathBuf::from(p),
    }
}

pub fn is_dir(p: &Path) -> bool {
    fs::metadata(p).is_ok_and(|m| m.is_dir())
}

/// Writes a file only this user can read (mode 600), in one step, as writeJson in util.ts does.
pub fn write_private(file: &Path, data: &[u8]) -> std::io::Result<()> {
    // Written whole, then renamed over the old one: the check reads the schedule
    // while the work writes it, and a damaged sync state would upload everything again.
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut o = fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(&tmp)?, data)?;
    fs::rename(&tmp, file).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

/// A JSON object kept in the state folder, empty when missing or damaged.
pub fn read_state(name: &str) -> serde_json::Map<String, serde_json::Value> {
    fs::read_to_string(state(name)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// Saves a JSON object in the state folder, mode 600.
pub fn write_state(name: &str, value: &serde_json::Map<String, serde_json::Value>) {
    make_state_dir();
    let _ = serde_json::to_vec(value).map(|data| write_private(&state(name), &data));
}

/// A folder only this user can open (mode 700).
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

/// util.ts makeStateDir.
pub fn make_state_dir() {
    let _ = private_dir(&state_dir());
}
