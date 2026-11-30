//! Child processes: one run to its end with a timeout, or one left running in its own process group, reaped by a thread
//! so it never lingers as a zombie.

use cockpit_core::platform;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::channel;
use std::time::Duration;

pub struct Out {
    /// False when it could not start or ran out of time.
    pub started: bool,
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
}

/// Runs argv to its end; a failure to start or a timeout reads as exit code 1 with the reason on stderr.
pub fn run(argv: &[String], timeout: Duration, cwd: Option<&Path>) -> Out {
    run_as(argv, timeout, cwd, false, |_| {})
}

/// Runs argv to its end in a process group of its own, whose id `started` is told once it runs, so the group can be
/// ended from elsewhere; a timeout ends the whole group.
pub fn run_grouped(argv: &[String], timeout: Duration, cwd: Option<&Path>, started: impl FnOnce(u32)) -> Out {
    run_as(argv, timeout, cwd, true, started)
}

/// Ends a process group `run_grouped` started.
pub fn end_group(pgid: u32) {
    platform::signal_group(u64::from(pgid), true);
}

fn run_as(argv: &[String], timeout: Duration, cwd: Option<&Path>, grouped: bool, started: impl FnOnce(u32)) -> Out {
    let Some((program, args)) = argv.split_first() else {
        return Out { started: false, code: 1, stdout: String::new(), stderr: "no command".into() };
    };
    let mut command = platform::command(program, args);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if grouped {
        platform::new_group(&mut command);
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let child = match if grouped { platform::spawn_in_job(&mut command) } else { command.spawn() } {
        Ok(child) => child,
        Err(err) => {
            return Out { started: false, code: 1, stdout: String::new(), stderr: err.to_string() };
        }
    };
    let pid = child.id();
    started(pid);
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
        platform::release(u64::from(pid));
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(out)) => Out {
            started: true,
            code: out.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        },
        Ok(Err(err)) => Out { started: false, code: 1, stdout: String::new(), stderr: err.to_string() },
        Err(_) => {
            #[cfg(unix)]
            // SAFETY: kill only sends a signal to the child this function started and still owns, or to its group.
            unsafe {
                libc::kill(if grouped { -(pid as i32) } else { pid as i32 }, libc::SIGKILL)
            };
            #[cfg(windows)]
            if grouped {
                platform::signal_group(u64::from(pid), true);
            } else {
                platform::kill(u64::from(pid));
            }
            Out { started: false, code: 1, stdout: String::new(), stderr: format!("Command '{program}' timed out after {} seconds", timeout.as_secs()) }
        }
    }
}

/// Runs argv to its end, 15 seconds at most, like inbox.run.
pub fn run15(argv: &[String]) -> Out {
    run(argv, Duration::from_secs(15), None)
}

/// Starts argv in its own process group, its output to `log` or nowhere; `done` runs with its exit code once it ends.
pub fn spawn(argv: &[String], cwd: Option<&Path>, log: Option<std::fs::File>, done: impl FnOnce(i32) + Send + 'static) -> std::io::Result<u32> {
    let (program, args) = argv.split_first().ok_or_else(|| std::io::Error::other("no command"))?;
    let mut command = platform::command(program, args);
    platform::new_group(command.stdin(Stdio::null()));
    match log {
        Some(file) => {
            let err = file.try_clone()?;
            command.stdout(file).stderr(err);
        }
        None => {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = command.spawn()?;
    let pid = child.id();
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        done(code);
    });
    Ok(pid)
}

/// shutil.which: the program's path on PATH, if any.
pub fn which(name: &str) -> Option<PathBuf> {
    platform::which(name)
}

pub fn strings(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| w.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_reports_code_and_output() {
        let out = run(&strings(&["sh", "-c", "echo hi; echo no >&2; exit 3"]), Duration::from_secs(5), None);
        assert_eq!((out.code, out.stdout.trim(), out.stderr.trim()), (3, "hi", "no"));
    }

    #[test]
    fn run_times_out() {
        let out = run(&strings(&["sleep", "5"]), Duration::from_millis(200), None);
        assert_eq!(out.code, 1);
        assert!(out.stderr.contains("timed out"));
    }

    #[test]
    fn missing_program_is_a_failure() {
        assert_eq!(run(&strings(&["/nonexistent/x"]), Duration::from_secs(1), None).code, 1);
    }

    #[test]
    fn spawn_reports_the_exit_code() {
        let (tx, rx) = channel();
        spawn(&strings(&["sh", "-c", "exit 4"]), None, None, move |code| tx.send(code).unwrap()).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 4);
    }
}
