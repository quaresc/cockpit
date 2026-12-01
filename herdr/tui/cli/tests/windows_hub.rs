#![cfg(windows)]

//! `cockpit hub start|ping|stop` on Windows, in an isolated home.

use std::process::{Command, Output};
use std::time::{Duration, Instant};

fn cockpit(home: &std::path::Path, args: &[&str]) -> Output {
    command(home, args).output().unwrap()
}

fn command(home: &std::path::Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_cockpit"));
    command
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("COCKPIT_FRONTEND", "tui")
        .env("COCKPIT_HUB_FEED", "off")
        .env("COCKPIT_PUBLISHED_URL", "off")
        .env("COCKPIT_EMBED", "off")
        .env("HERDR_BIN_PATH", home.join("herdr.cmd"))
        .env("HC_BIN", home.join("no-hc.exe"))
        .env("COCKPIT_HUB_MODELS", "off")
        .env_remove("HC_TERMINAL_ID")
        .env_remove("HC_TERMINAL_SOCKET")
        .env_remove("HC_SCOPE");
    command
}

fn start(home: &std::path::Path) -> u64 {
    let out = cockpit(home, &["hub", "start"]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap()["pid"].as_u64().unwrap()
}

#[test]
fn hub_stop_ends_the_hub_and_the_next_start_works() {
    let home = tempfile::tempdir().unwrap();
    let cache = home.path().join(".cache/cockpit");
    std::fs::create_dir_all(&cache).unwrap();
    let metadata = home.path().join("metadata.txt");
    std::fs::write(
        home.path().join("herdr.cmd"),
        format!(
            "@echo off\r\nif \"%~2\"==\"list\" (\r\necho {{\"result\":{{\"workspaces\":[{{\"workspace_id\":\"acme-inbox\",\"label\":\"acme  inbox\"}}]}}}}\r\n) else (\r\n>> \"{}\" echo %*\r\necho {{\"ok\":true}}\r\n)\r\n",
            metadata.display()
        ),
    )
    .unwrap();
    let now = cockpit_core::seen::now_ms();
    cockpit_core::files::write(
        &cache.join("limits.json"),
        &serde_json::json!({"at": now, "limits": [{"name": "5h", "percent": 64, "resetsAt": now + 3_600_000}]}),
    )
    .unwrap();
    let first = start(home.path());
    assert!(cockpit_core::platform::alive(first));
    assert!(cockpit(home.path(), &["hub", "ping"]).status.success());
    // cmd writes its console code page; only ASCII option names matter here.
    let reports = || std::fs::read(&metadata).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default();
    let started = Instant::now();
    while !(reports().contains("--token") && reports().contains("limits=")) && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(reports().contains("--token") && reports().contains("limits="), "the hub reports a sidebar token before stopping: {}", reports());

    assert!(cockpit(home.path(), &["hub", "stop"]).status.success());
    let started = Instant::now();
    while cockpit_core::platform::alive(first) && started.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!cockpit_core::platform::alive(first), "hub {first} still runs after hub stop");
    assert!(!home.path().join(".cache/cockpit/hub.json").exists(), "a graceful stop removes discovery and its authentication token");
    assert!(reports().contains("--clear-token limits"), "the hub clears its sidebar token before it leaves: {}", reports());

    let second = start(home.path());
    assert_ne!(first, second);
    cockpit(home.path(), &["hub", "stop"]);
}

#[test]
fn hub_stop_leaves_a_running_routine_run_to_finish() {
    let home = tempfile::tempdir().unwrap();
    let work = home.path().join("work");
    let routines = home.path().join(".config/cockpit/routines");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(&routines).unwrap();
    std::fs::write(home.path().join("herdr.cmd"), "@echo off\r\necho {\"ok\":true}\r\n").unwrap();
    let slashes = |path: &std::path::Path| path.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    let done = work.join("done");
    let body = format!("echo started > '{0}.started'; sleep 8; echo finished > '{0}'", slashes(&done));
    std::fs::write(routines.join("slow.md"), format!("---\nname: Slow\nrun: shell\ncwd: {}\n---\n{body}\n", slashes(&work))).unwrap();
    let hub = start(home.path());
    let mut waiting =
        command(home.path(), &["routine", "run", "slow"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
    let started = Instant::now();
    while !work.join("done.started").exists() {
        assert!(started.elapsed() < Duration::from_secs(20), "the routine run never started");
        std::thread::sleep(Duration::from_millis(50));
    }

    assert!(cockpit(home.path(), &["hub", "stop"]).status.success());
    assert!(!cockpit_core::platform::alive(hub), "hub {hub} still runs after hub stop");
    let started = Instant::now();
    while !done.exists() && started.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = waiting.kill();
    let _ = waiting.wait();
    assert!(done.exists(), "the routine run ended with the hub");
}
