//! `sf-check --pty <cols> <rows> <program> [args...]`: runs a program in a
//! terminal of its own, for sf attach's real screen (cli/src/remote/screen.ts).
//! What the program draws comes out on stdout as it is. Stdin carries frames,
//! so the size can change too: one byte of kind (0 keys, 1 a new size), four
//! bytes of length (big-endian), then the bytes (for a size: cols and rows,
//! two bytes each). It ends with the program, and ends the program when stdin
//! closes. Node has no terminal of its own to give a program, hence this.

use std::process::ExitCode;

#[cfg(not(unix))]
pub fn main(_args: &[std::ffi::OsString]) -> ExitCode {
    eprintln!("sf-check --pty: not on this system");
    ExitCode::from(2)
}

#[cfg(unix)]
pub fn main(args: &[std::ffi::OsString]) -> ExitCode {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;

    let num = |i: usize| args.get(i).and_then(|a| a.to_str()).and_then(|a| a.parse::<u16>().ok());
    let (Some(cols), Some(rows), Some(program)) = (num(0), num(1), args.get(2)) else {
        eprintln!("usage: sf-check --pty <cols> <rows> <program> [args...]");
        return ExitCode::FAILURE;
    };
    let size = |cols: u16, rows: u16| libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    let (mut master, mut slave) = (-1, -1);
    let mut ws = size(cols, rows);
    // SAFETY: openpty writes two descriptors it opened; nothing else is passed in.
    #[allow(clippy::unnecessary_mut_passed)] // macOS declares the size as mutable
    if unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), &mut ws) } != 0 {
        eprintln!("sf-check --pty: no terminal: {}", std::io::Error::last_os_error());
        return ExitCode::FAILURE;
    }
    // SAFETY: both were just opened by openpty and are owned here alone.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    // The program gets the terminal as its stdin, stdout and stderr only. With the other end open in it too, it
    // would never learn that sf-check is gone.
    for fd in [&master, &slave] {
        // SAFETY: a flag on a descriptor owned here.
        unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    let io = |fd: &OwnedFd| fd.try_clone().map(std::process::Stdio::from);
    let mut cmd = std::process::Command::new(program);
    cmd.args(&args[3..]).env("TERM", std::env::var("TERM").unwrap_or_else(|_| "xterm-256color".into()));
    match (io(&slave), io(&slave), io(&slave)) {
        (Ok(a), Ok(b), Ok(c)) => cmd.stdin(a).stdout(b).stderr(c),
        _ => return ExitCode::FAILURE,
    };
    // SAFETY: only async-signal-safe calls between fork and exec: a new session, with this terminal as its own.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("sf-check --pty: could not start {}: {e}", program.to_string_lossy());
            return ExitCode::FAILURE;
        }
    };
    drop(slave);
    let fd = master.as_raw_fd();
    let mut reader = File::from(master.try_clone().expect("terminal"));
    let mut writer = File::from(master);
    // What the program draws, out as it comes.
    let (drawn, all_drawn) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let _drawn = drawn; // dropped once everything is out
        let mut out = std::io::stdout();
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || out.write_all(&buf[..n]).and_then(|_| out.flush()).is_err() {
                break;
            }
        }
    });
    // Keys and sizes in; when the other side goes, so does the program.
    let pid = child.id() as libc::pid_t;
    let (closing, closed) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut head = [0u8; 5];
        while input.read_exact(&mut head).is_ok() {
            let mut body = vec![0u8; u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize];
            if input.read_exact(&mut body).is_err() {
                break;
            }
            if head[0] == 1 && body.len() == 4 {
                let ws = size(u16::from_be_bytes([body[0], body[1]]), u16::from_be_bytes([body[2], body[3]]));
                // SAFETY: fd stays open while the writer lives; the kernel tells the program (SIGWINCH).
                unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
            } else if head[0] == 0 && writer.write_all(&body).is_err() {
                break;
            }
        }
        // The program and what it started there (npm's codex is a script that starts the real one):
        // asked to end, and made to if it doesn't.
        // SAFETY: plain signals to the group of the child this process started (setsid above).
        let group = |signal| unsafe { libc::kill(-pid, signal) } == 0;
        let _ = closing.send(());
        let mut left = group(libc::SIGHUP);
        for _ in 0..30 {
            if !left {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
            left = group(0);
        }
        if left {
            group(libc::SIGKILL);
        }
        let _ = closing.send(());
    });
    let ended = child.wait();
    // Its last words may still be on their way. Not for long: a program it left behind can keep the terminal open.
    let _ = all_drawn.recv_timeout(std::time::Duration::from_millis(500));
    if closed.try_recv().is_ok() {
        let _ = closed.recv(); // until nothing of it is left
    }
    match ended {
        Ok(s) => ExitCode::from(s.code().unwrap_or(1).clamp(0, 255) as u8),
        Err(_) => ExitCode::FAILURE,
    }
}
