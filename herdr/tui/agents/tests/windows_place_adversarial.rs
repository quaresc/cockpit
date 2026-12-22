#![cfg(windows)]

//! Adversarial checks of where a Windows process stands: an agent anywhere above a sender wins over a terminal higher
//! up, a look-alike executable in a user-writable folder is no front, and every gap in what the system says leaves the
//! sender unplaced rather than the person.

use cockpit_agents::place::{Look, System, Walk, walk};
use cockpit_core::{peer, platform};
use std::collections::HashMap;
use std::io::Read;
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const HOME: &str = r"C:\Users\acme";
const TERMINAL: &str = r"C:\Program Files\WindowsTerminal\WindowsTerminal.exe";

#[derive(Default)]
struct Fake {
    exes: HashMap<u32, String>,
    args: HashMap<u32, Vec<String>>,
}

impl Fake {
    fn with_exe(mut self, pid: u32, path: &str) -> Self {
        self.exes.insert(pid, path.into());
        self
    }
    fn with_args(mut self, pid: u32, args: &[&str]) -> Self {
        self.args.insert(pid, args.iter().map(|a| a.to_string()).collect());
        self
    }
}

impl Look for Fake {
    fn exe(&self, pid: u32) -> Option<PathBuf> {
        self.exes.get(&pid).map(PathBuf::from)
    }
    fn args(&self, pid: u32) -> Vec<String> {
        self.args.get(&pid).cloned().unwrap_or_default()
    }
    fn ssh_from(&self, _pid: u32) -> Option<IpAddr> {
        None
    }
    fn home(&self) -> Option<PathBuf> {
        Some(HOME.into())
    }
    fn gone(&self, _pid: u32, _listed: &str) -> bool {
        false
    }
}

type Table = HashMap<u32, (u32, String)>;

fn table(rows: &[(u32, u32, &str)]) -> Table {
    rows.iter().map(|(pid, parent, name)| (*pid, (*parent, name.to_string()))).collect()
}

fn programs() -> Vec<String> {
    vec!["claude".into(), "codex".into()]
}

#[test]
fn an_agent_between_the_sender_and_a_trusted_terminal_places_it_as_the_agents() {
    for agent in ["claude.exe", "CLAUDE.EXE", "codex.exe"] {
        let t = table(&[(40, 30, "client.exe"), (30, 20, agent), (20, 10, "cmd.exe"), (10, 1, "WindowsTerminal.exe")]);
        let look = Fake::default()
            .with_exe(10, TERMINAL)
            .with_exe(20, r"C:\Windows\System32\cmd.exe")
            .with_exe(30, r"C:\acme\bin\agent.exe")
            .with_exe(40, r"C:\acme\bin\client.exe");
        let found = walk(40, &t, &[], &programs(), 99, &look);
        assert!(matches!(found, Walk::Unwatched(_)), "{agent}: {found:?}");
    }
}

#[test]
fn an_agent_run_through_node_is_still_an_agent_above_a_terminal() {
    let t = table(&[(40, 30, "client.exe"), (30, 10, "node.exe"), (10, 1, "WindowsTerminal.exe")]);
    let look = Fake::default()
        .with_exe(10, TERMINAL)
        .with_exe(30, r"C:\Program Files\nodejs\node.exe")
        .with_args(30, &["node.exe", r"C:\acme\npm\node_modules\codex\bin\codex.js"]);
    assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Unwatched("codex".into()));
}

#[test]
fn a_watched_agent_root_wins_over_a_terminal_above_and_below_it() {
    let t = table(&[(40, 30, "client.exe"), (30, 20, "shell.exe"), (20, 10, "WindowsTerminal.exe"), (10, 1, "x.exe")]);
    let look = Fake::default().with_exe(30, TERMINAL).with_exe(10, TERMINAL);
    assert_eq!(walk(40, &t, &[("app:t-acme".into(), 20)], &programs(), 99, &look), Walk::Agent("app:t-acme".into()));
}

#[test]
fn control_the_same_chain_without_an_agent_is_the_person() {
    let t = table(&[(40, 20, "client.exe"), (20, 10, "cmd.exe"), (10, 1, "WindowsTerminal.exe")]);
    let look = Fake::default().with_exe(10, TERMINAL).with_exe(20, r"C:\Windows\System32\cmd.exe");
    assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Front);
}

#[test]
fn a_front_named_executable_in_a_writable_folder_is_no_front() {
    let fakes = [
        r"C:\Users\acme\AppData\Local\Temp\herdr-app.exe",
        r"C:\Users\acme\AppData\Local\Temp\WindowsTerminal.exe",
        r"C:\Users\acme\Downloads\herdr-core.exe",
        r"C:\Windows\Temp\cmd.exe",
        r"C:\Temp\powershell.exe",
        r"C:\Users\acme\AppData\Local\Temp\Program Files\herdr.exe",
        r"C:\Program Files Evil\herdr.exe",
        r"C:\Windows\System32.evil\cmd.exe",
        r"C:\Windows\System32\spool\drivers\color\WindowsTerminal.exe",
        r"D:\work\repo\target\debug\alacritty.exe",
    ];
    for path in fakes {
        assert!(!platform::terminal(std::path::Path::new(path), Some(std::path::Path::new(HOME))), "{path} was taken for a front");
        let t = table(&[(40, 10, "client.exe"), (10, 1, "herdr-app.exe")]);
        let look = Fake::default().with_exe(10, path);
        assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Detached, "{path}");
    }
}

#[test]
fn an_orphaned_shell_is_detached_not_the_person() {
    for shell in ["cmd", "powershell", "pwsh", "conhost"] {
        let path = format!(r"C:\Windows\System32\{shell}.exe");
        let t = table(&[(40, 10, "client.exe"), (10, 0, &format!("{shell}.exe"))]);
        let look = Fake::default().with_exe(10, &path);
        assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Detached, "{shell}");
        assert!(!platform::terminal(std::path::Path::new(&path), None), "{shell}");
    }
}

/// Known gap, not reachable today: `terminal` compares path text and does not resolve `..`; the image paths Windows
/// reports are already canonical.
#[test]
fn a_dotdot_path_out_of_program_files_is_no_front() {
    let path = r"C:\Program Files\..\Users\acme\AppData\Local\Temp\herdr-app.exe";
    assert!(!platform::terminal(std::path::Path::new(path), Some(std::path::Path::new(HOME))));
}

#[test]
fn the_installed_fronts_are_still_fronts() {
    let home = Some(std::path::Path::new(HOME));
    for path in [TERMINAL, r"C:\Users\acme\.local\bin\herdr.exe", r"c:\program files\herdr\HERDR-APP.EXE"] {
        assert!(platform::terminal(std::path::Path::new(path), home), "{path}");
    }
}

#[test]
fn the_installed_herdr_app_is_a_front_in_the_windows_walk() {
    let t = table(&[(40, 10, "client.exe"), (10, 1, "herdr-app.exe")]);
    for path in [r"C:\Program Files\Herdr\herdr-app.exe", r"C:\Users\acme\AppData\Local\Programs\herdr-app\herdr-app.exe"] {
        let look = Fake::default().with_exe(10, path);
        assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Front, "{path}");
    }
}

#[test]
fn a_name_in_the_process_table_alone_makes_no_front() {
    let t = table(&[(40, 10, "client.exe"), (10, 1, "WindowsTerminal.exe")]);
    // The system would not say the executable (a protected process): never taken for a front.
    assert_eq!(walk(40, &t, &[], &programs(), 99, &Fake::default()), Walk::Detached);
}

#[test]
fn a_sender_missing_from_the_table_is_unlisted() {
    let t = table(&[(40, 10, "client.exe")]);
    let look = Fake::default().with_exe(10, TERMINAL);
    assert_eq!(walk(77, &t, &[], &programs(), 99, &look), Walk::Unlisted, "a process that exited before the lookup");
}

/// Known gap: Windows keeps the parent pid a process had at creation, and pids are reused, so an orphan whose parent
/// (an agent, say) is gone appears to sit under whatever process took that pid. The table lists no start times to tell.
#[test]
fn an_orphan_whose_parent_pid_was_reused_by_a_terminal_is_not_the_person() {
    // The child started first; pid 10 was handed to the terminal later.
    let row = |pid, ppid, created| platform::Process { pid, ppid, cpu: 0.0, rss_kb: 0, command_line: Some(String::new()), created };
    let mut rows = vec![row(40, 10, 100), row(10, 1, 200)];
    platform::sever_stale_parents(&mut rows);
    let t: Table = rows.iter().map(|p| (p.pid, (p.ppid, if p.pid == 10 { "WindowsTerminal.exe" } else { "client.exe" }.to_string()))).collect();
    let look = Fake::default().with_exe(10, TERMINAL);
    assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Detached);
}

#[test]
fn a_loop_of_parents_or_a_terminal_too_far_up_ends_unplaced() {
    let cycle = table(&[(40, 41, "client.exe"), (41, 40, "client.exe")]);
    assert_eq!(walk(40, &cycle, &[], &programs(), 99, &Fake::default().with_exe(41, TERMINAL)), Walk::Front, "a loop still reads what is on it");
    let mut rows: Vec<(u32, u32, String)> = (100..180).map(|p| (p, p + 1, "x.exe".to_string())).collect();
    rows.push((180, 1, "WindowsTerminal.exe".into()));
    let deep: Table = rows.into_iter().map(|(p, q, n)| (p, (q, n))).collect();
    assert_eq!(walk(100, &deep, &[], &programs(), 99, &Fake::default().with_exe(180, TERMINAL)), Walk::Detached, "past 64 parents nothing is read");
}

#[test]
fn work_cockpit_runs_for_someone_is_never_the_person_even_under_a_terminal() {
    let t = table(&[(40, 20, "client.exe"), (20, 10, "cockpit.exe"), (10, 1, "WindowsTerminal.exe")]);
    for word in ["setup-run", "hub", "show"] {
        let look = Fake::default().with_exe(10, TERMINAL).with_exe(20, r"C:\acme\bin\cockpit.exe").with_args(20, &[r"C:\acme\bin\cockpit.exe", word]);
        assert_eq!(walk(40, &t, &[], &programs(), 99, &look), Walk::Cockpit, "{word}");
    }
}

/// The child of the real-process test: a connecting client under a copy named like an agent.
#[test]
fn role() {
    let Ok(role) = std::env::var("COCKPIT_ADV_ROLE") else { return };
    let address = std::env::var("COCKPIT_ADV_ADDR").unwrap();
    if role == "mid" {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "role", "--nocapture"])
            .env("COCKPIT_ADV_ROLE", "client")
            .env("COCKPIT_ADV_ADDR", address)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let _ = child.wait();
    } else {
        let mut stream = TcpStream::connect(address).unwrap();
        // Lives until the hub's side closes.
        let _ = stream.read(&mut [0u8; 1]);
    }
}

/// Everything real except one made-up fact: the test's own process is a trusted terminal, so one sits above the chain.
struct Real {
    system: System,
    terminal: u32,
}

impl Look for Real {
    fn exe(&self, pid: u32) -> Option<PathBuf> {
        if pid == self.terminal { Some(TERMINAL.into()) } else { self.system.exe(pid) }
    }
    fn args(&self, pid: u32) -> Vec<String> {
        self.system.args(pid)
    }
    fn prefetch(&self, pids: &[u32]) {
        self.system.prefetch(pids)
    }
    fn ssh_from(&self, pid: u32) -> Option<IpAddr> {
        self.system.ssh_from(pid)
    }
    fn home(&self) -> Option<PathBuf> {
        self.system.home()
    }
    fn gone(&self, pid: u32, listed: &str) -> bool {
        self.system.gone(pid, listed)
    }
}

#[test]
fn a_real_loopback_client_under_a_process_named_claude_is_the_agents_not_the_person() {
    let dir = tempfile::tempdir().unwrap();
    let fake_agent = dir.path().join("claude.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &fake_agent).unwrap();
    let hub = TcpListener::bind("127.0.0.1:0").unwrap();
    hub.set_nonblocking(true).unwrap();
    let hub_port = hub.local_addr().unwrap().port();
    let mut mid = Command::new(&fake_agent)
        .args(["--exact", "role", "--nocapture"])
        .env("COCKPIT_ADV_ROLE", "mid")
        .env("COCKPIT_ADV_ADDR", hub.local_addr().unwrap().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let (stream, from) = loop {
        match hub.accept() {
            Ok(found) => break found,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => {
                let _ = mid.kill();
                panic!("the client never connected: {e}");
            }
        }
    };
    let client = platform::tcp_pid(from.port(), hub_port);
    let table = cockpit_agents::place::table();
    let me = std::process::id();
    let look = Real { system: System::default(), terminal: me };
    let with_agent = client.map(|pid| walk(pid, &table, &[], &programs(), me.wrapping_add(1), &look));
    let without_agent = client.map(|pid| walk(pid, &table, &[], &[], me.wrapping_add(1), &look));
    drop(stream);
    let _ = mid.kill();
    let _ = mid.wait();
    assert!(client.is_some(), "the client was named by its connection");
    assert_eq!(with_agent, Some(Walk::Unwatched("claude".into())));
    // Control: with no agent program known, the terminal above is what the walk reaches, so the test did put one there.
    assert_eq!(without_agent, Some(Walk::Front));
}

#[test]
fn a_sender_the_connection_does_not_name_is_refused_even_with_a_place_registered() {
    peer::on_place(|_| peer::Who::Person);
    peer::set_tcp(1, 2);
    assert_eq!(peer::current(), peer::Sender::Unknown);
    assert!(peer::person("refused").is_err());
    assert!(peer::may_touch("app:t-acme").is_err());
}
