//! A background job an agent left running in its terminal: found by the file it writes what it prints to, and ended
//! there, since no stream reaches a terminal's agent.

use std::path::Path;

/// The processes whose output or errors go to `output`, each with the group it is in, as `(pid, pgid)`. None when this
/// machine cannot say.
#[cfg(target_os = "linux")]
pub fn writers(output: &Path) -> Option<Vec<(u32, u32)>> {
    let want = std::fs::canonicalize(output).unwrap_or_else(|_| output.to_path_buf());
    let mut found = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let writes = ["1", "2"].iter().any(|fd| std::fs::read_link(entry.path().join("fd").join(fd)).is_ok_and(|to| to == want));
        if let (true, Some(pgid)) = (writes, group_of(pid)) {
            found.push((pid, pgid));
        }
    }
    Some(found)
}

/// The same from `lsof`, which names each process holding the file as its output and that process's group.
#[cfg(all(unix, not(target_os = "linux")))]
pub fn writers(output: &Path) -> Option<Vec<(u32, u32)>> {
    let want = std::fs::canonicalize(output).unwrap_or_else(|_| output.to_path_buf());
    let text = cockpit_core::peer::lsof(&["-a", "-d", "1,2", "-Fpg", "--", want.to_str()?])?;
    Some(parse_lsof(&text))
}

/// `lsof -Fpg` output (`p<pid>` then `g<pgid>` lines, others between) as `(pid, pgid)`.
#[cfg(all(unix, not(target_os = "linux")))]
fn parse_lsof(text: &str) -> Vec<(u32, u32)> {
    let (mut at, mut found) = (None, Vec::new());
    for line in text.lines() {
        if let Some(pid) = line.strip_prefix('p') {
            at = pid.parse::<u32>().ok();
        } else if let (Some(pgid), Some(pid)) = (line.strip_prefix('g').and_then(|g| g.parse::<u32>().ok()), at.take()) {
            found.push((pid, pgid));
        }
    }
    found
}

/// The process group `pid` is in; None once it is gone.
#[cfg(unix)]
fn group_of(pid: u32) -> Option<u32> {
    let raw = libc::pid_t::try_from(pid).ok()?;
    // SAFETY: getpgid only reads the process's group.
    u32::try_from(unsafe { libc::getpgid(raw) }).ok()
}

/// Ends the job writing to `output`: each process found is told to stop, with its whole group when it leads one, and
/// killed if it has not after the grace. Says "it had already ended" when nothing writes there.
#[cfg(unix)]
pub fn stop(output: &Path) -> Result<String, String> {
    let mut found = writers(output).ok_or("cockpit cannot look for its process on this machine: stop it in its terminal")?;
    let own = std::process::id();
    let ours = group_of(own);
    // Leaders first: a process whose group was ended with its leader is not signalled again.
    found.sort_by_key(|(pid, pgid)| pid != pgid);
    let mut groups: Vec<u32> = Vec::new();
    let mut ended = 0;
    for (pid, pgid) in found {
        if pid <= 1 || pid == own || groups.contains(&pgid) {
            continue;
        }
        let Ok(raw) = libc::pid_t::try_from(pid) else { continue };
        if pid == pgid && Some(pgid) != ours {
            groups.push(pgid);
            // SAFETY: killpg only signals the group this job's own shell leads; a group that is gone answers ESRCH.
            crate::session::stop_then_kill(move |sig| unsafe { libc::killpg(raw, sig) } == 0, false);
        } else {
            // SAFETY: kill signals this one process, which writes to the job's file.
            crate::session::stop_then_kill(move |sig| unsafe { libc::kill(raw, sig) } == 0, false);
        }
        ended += 1;
    }
    Ok(if ended == 0 { "it had already ended" } else { "stopped" }.to_string())
}

/// No process can be found by its file here.
#[cfg(not(unix))]
pub fn stop(_output: &Path) -> Result<String, String> {
    Err("stop it in its terminal".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn lsof_names_each_writer_and_its_group() {
        assert_eq!(parse_lsof("p4242\ng4242\nf1\nf2\np4250\ng4242\nf1\n"), [(4242, 4242), (4250, 4242)]);
        assert_eq!(parse_lsof(""), []);
    }

    #[test]
    fn a_job_is_found_by_the_file_it_writes_to_and_ended_with_its_group() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("b7k2m9xq1.output");
        let file = std::fs::File::create(&output).unwrap();
        // A shell leading its own group, with a child that prints elsewhere: the group goes with its leader.
        let mut job = Command::new("sh")
            .args(["-c", "sleep 60 >/dev/null 2>&1 & wait"])
            .stdin(Stdio::null())
            .stdout(file.try_clone().unwrap())
            .stderr(file)
            .process_group(0)
            .spawn()
            .unwrap();
        // A machine that cannot say who writes to a file has nothing to check here.
        let Some(found) = writers(&output) else {
            let _ = job.kill();
            let _ = job.wait();
            return;
        };
        assert!(found.contains(&(job.id(), job.id())), "the shell writes to the file and leads its group: {found:?}");

        assert_eq!(stop(&output).as_deref(), Ok("stopped"));
        let status = job.wait().unwrap();
        assert!(!status.success(), "the shell was told to stop");
        // SAFETY: killpg with signal 0 only asks whether the group still has a process.
        let gone = || unsafe { libc::killpg(job.id() as libc::pid_t, 0) } != 0;
        let started = std::time::Instant::now();
        while !gone() && started.elapsed() < std::time::Duration::from_secs(5) {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(gone(), "its child went with it");
        assert_eq!(stop(&output).as_deref(), Ok("it had already ended"));
    }
}
