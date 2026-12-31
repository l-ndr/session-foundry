//! A service starts without what your login shell sets up, and
//! redaction needs the values of secret-looking variables set there. So the
//! login shell is asked for its environment, the way editors do, instead of
//! keeping a copy of it in a file.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::Duration;

const MARK: &str = "__sf_env__";
/// On a busy machine a shell that takes a second can take many.
const TIMEOUT: Duration = Duration::from_secs(60);

/// What `sf-check --print-env` prints, inside the login shell.
pub fn print_env() {
    let env: serde_json::Map<String, serde_json::Value> = vars().map(|(k, v)| (k, v.into())).collect();
    print!("{MARK}{}{MARK}", serde_json::Value::Object(env));
}

/// This process's variables, without any that aren't text (std::env::vars panics on those).
pub fn vars() -> impl Iterator<Item = (String, String)> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
}

fn login_shell() -> Option<String> {
    if let Some(s) = std::env::var("SHELL").ok().filter(|s| !s.is_empty()) {
        return Some(s);
    }
    // launchd doesn't set SHELL; ask the user database, as os.userInfo() does.
    let user = String::from_utf8(Command::new("id").arg("-un").output().ok()?.stdout).ok()?.trim().to_string();
    if cfg!(target_os = "macos") {
        let out = String::from_utf8(Command::new("dscl").args([".", "-read", &format!("/Users/{user}"), "UserShell"]).output().ok()?.stdout).ok()?;
        return out.split_whitespace().nth(1).map(String::from);
    }
    let out = String::from_utf8(Command::new("getent").args(["passwd", &user]).output().ok()?.stdout).ok()?;
    out.trim().rsplit(':').next().filter(|s| !s.is_empty()).map(String::from)
}

/// A failed lookup leaves the same gap in redaction as a shell that never answered.
fn read() -> Option<serde_json::Map<String, serde_json::Value>> {
    let shell = login_shell()?;
    ask(&shell, &std::env::current_exe().ok()?.to_string_lossy(), TIMEOUT)
}

/// `sf-check --shell-env`: the same for sf's Node side, as one JSON object (cli/src/sync/shellenv.ts).
pub fn serve() -> std::process::ExitCode {
    let Some(env) = read() else { return std::process::ExitCode::FAILURE };
    println!("{}", serde_json::Value::Object(env));
    std::process::ExitCode::SUCCESS
}

/// Says to the programs this one starts that the login shell's variables are there already
/// (loadShellEnv in cli/src/sync/shellenv.ts sets it too).
const LOADED: &str = "SF_SHELL_ENV";

/// Adds your shell's variables to this process. False when the shell gave none.
pub fn load() -> bool {
    use std::io::IsTerminal;
    // Someone at a terminal has them. The scheduler, cron and `ssh machine sf sync` start sf without.
    if cfg!(windows) || std::env::var_os(LOADED).is_some() || std::io::stdin().is_terminal() {
        return true;
    }
    let Some(env) = read() else { return false };
    for (k, v) in env {
        if let Some(v) = v.as_str() {
            if k == "PATH" || std::env::var_os(&k).is_none() {
                std::env::set_var(&k, v);
            }
        }
    }
    std::env::set_var(LOADED, "1");
    true
}

/// The variables the shell has after its start-up files, printed by `me`. Read only up to
/// the end mark: a program those files left running can hold the output open for good.
fn ask(shell: &str, me: &str, timeout: Duration) -> Option<serde_json::Map<String, serde_json::Value>> {
    let print = format!("'{}' --print-env", me.replace('\'', "'\\''"));
    let mut child = Command::new(shell).args(["-ilc", &print]).env("HOME", crate::paths::home()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let (mut all, mut buf) = (Vec::new(), [0u8; 8192]);
        while let Ok(n @ 1..) = stdout.read(&mut buf) {
            all.extend_from_slice(&buf[..n]);
            // Start-up files may print things of their own around it.
            let text = String::from_utf8_lossy(&all);
            let mut parts = text.split(MARK).skip(1);
            if let (Some(json), Some(_)) = (parts.next(), parts.next()) {
                let _ = tx.send(json.to_string());
                return;
            }
        }
    });
    let json = rx.recv_timeout(timeout);
    let _ = child.kill();
    let _ = child.wait();
    serde_json::from_str(&json.ok()?).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A stand-in shell: `body` runs in place of the start-up files and of --print-env.
    fn shell(name: &str, body: &str) -> String {
        let file = std::env::temp_dir().join(format!("sf-shell-{name}-{}", std::process::id())).to_string_lossy().into_owned();
        // Written by another program: a file this one has open to write is also open in whatever the other tests start
        // just then, and Linux doesn't run a program that is open to write.
        let write = r##"set -C; printf '#!/bin/sh\n%s\n' "$2" > "$1" && chmod 755 "$1""##;
        assert!(Command::new("/bin/sh").args(["-c", write, "sh", &file, body]).status().unwrap().success());
        file
    }

    #[test]
    fn the_program_path_can_contain_quotes_and_spaces() {
        let sh = shell("quoted", r#"exec /bin/sh -c "$2""#);
        let me = shell("it's here", r#"printf '__sf_env__{"OK":"yes"}__sf_env__'"#);
        let env = ask(&sh, &me, Duration::from_secs(15)).expect("its variables");
        assert_eq!(env["OK"], "yes");
        let _ = (std::fs::remove_file(sh), std::fs::remove_file(me));
    }

    #[test]
    fn a_program_left_running_by_the_shell_does_not_hold_it_up() {
        let sh = shell("held", "echo welcome\nsleep 20 &\nprintf '__sf_env__{\"A_TOKEN\":\"x y\"}__sf_env__'");
        let start = std::time::Instant::now();
        let env = ask(&sh, "me", Duration::from_secs(15)).expect("its variables");
        assert_eq!(env["A_TOKEN"], "x y");
        assert!(start.elapsed() < Duration::from_secs(10));
        let _ = std::fs::remove_file(sh);
    }

    #[test]
    fn a_shell_that_says_nothing_gives_none() {
        let quiet = shell("quiet", "echo hello");
        assert!(ask(&quiet, "me", Duration::from_secs(15)).is_none());
        let stuck = shell("stuck", "exec sleep 20");
        let start = std::time::Instant::now();
        assert!(ask(&stuck, "me", Duration::from_millis(300)).is_none());
        assert!(start.elapsed() < Duration::from_secs(10));
        let _ = (std::fs::remove_file(quiet), std::fs::remove_file(stuck));
    }
}
