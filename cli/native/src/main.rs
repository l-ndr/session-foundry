//! sf-check: Session Foundry's one native program. The system's scheduler runs
//! it every minute as the check (check.rs: file dates only, then exits), the
//! agents run it as sf's hooks, and the check starts it again with --sync when
//! there is work: the upload, heartbeat and look for commands (work.rs),
//! without starting Node. It reads and writes the same files as the
//! TypeScript side; see cli/src/sync/work.ts and cli/src/sync/engine.ts.
//!
//!   sf-check <state folder>               the scheduled check; see check.rs for its other modes
//!   sf-check --sync [--node=<node> --work=<work-main.js> --node-flag=<flag>...] <state folder>
//!   sf-check --push [...] <state folder>   an upload now, for sf sync and hosted sessions; see work::push_command
//!   sf-check --print-env                  used through the login shell
//!   sf-check --version                    what sf checks before using it (cli/native/Cargo.toml's)
//!   sf-check --redact [<folder>]          redacts what sf's Node side sends (redact.rs)
//!   sf-check --shell-env                  the login shell's variables, for sf's Node side (shellenv.rs)
//!   sf-check --addon <name> <state folder>  brings what an add-on reads up to date (addons.rs)
//!   sf-check --probe <kind> [args]        for tests: run one piece on stdin lines
//!   sf-check --pty <cols> <rows> <program> [args]  a program in a terminal of its own, for sf attach (pty.rs)

// Without this Windows would flash a console window every minute.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod addons;
mod agents;
mod check;
mod catalog;
mod crypto;
mod engine;
mod files;
mod js;
mod listen;
mod load;
mod paths;
mod probe;
mod progress;
mod pty;
mod redact;
mod shellenv;
mod slim;
mod steps;
mod store;
mod supabase;
mod work;
mod ws;

use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    let raw: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if raw.first().is_some_and(|a| a == "--pty") {
        return pty::main(&raw[1..]);
    }
    let upload = ["--sync", "--push", "--print-env", "--shell-env", "--version", "--probe", "--redact", "--addon"];
    if !raw.iter().any(|a| upload.iter().any(|u| a == u)) {
        return check::main(raw);
    }
    let args: Vec<String> = raw.iter().map(|a| a.to_string_lossy().into_owned()).filter(|a| a != "--sync").collect();
    if args.iter().any(|a| a == "--push") {
        let Some(state) = args.iter().rfind(|a| !a.starts_with("--")) else {
            eprintln!("usage: sf-check --push [options] <state folder>");
            return ExitCode::FAILURE;
        };
        paths::set_state_dir(PathBuf::from(state));
        return work::push_command(&args);
    }
    if args.first().map(String::as_str) == Some("--print-env") {
        shellenv::print_env();
        return ExitCode::SUCCESS;
    }
    if args.first().map(String::as_str) == Some("--shell-env") {
        return shellenv::serve();
    }
    if args.first().map(String::as_str) == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    if args.first().map(String::as_str) == Some("--redact") {
        return redact::serve(args.get(1).map(String::as_str));
    }
    if let [Some("--addon"), Some(name), Some(state)] = [0, 1, 2].map(|i| args.get(i).map(String::as_str)) {
        paths::set_state_dir(PathBuf::from(state));
        addons::refresh(Some(name), false);
        return ExitCode::SUCCESS;
    }
    if args.first().map(String::as_str) == Some("--probe") {
        return probe::run(&args[1..]);
    }
    let mut handoff = work::Handoff { node: None, script: None, flags: vec![] };
    let mut state = None;
    for a in args {
        if let Some(v) = a.strip_prefix("--node=") {
            handoff.node = Some(v.into());
        } else if let Some(v) = a.strip_prefix("--work=") {
            handoff.script = Some(v.into());
        } else if let Some(v) = a.strip_prefix("--node-flag=") {
            handoff.flags.push(v.into());
        } else if !a.starts_with("--") {
            state = Some(PathBuf::from(a));
        }
    }
    let Some(state) = state else {
        eprintln!("usage: sf-check --sync <state folder>");
        return ExitCode::FAILURE;
    };
    paths::set_state_dir(state);
    work::run(handoff);
    ExitCode::SUCCESS
}
