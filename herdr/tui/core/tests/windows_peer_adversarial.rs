#![cfg(windows)]

//! Adversarial checks of Windows caller attribution through real loopback connections: a sender cockpit cannot name
//! stays unknown, and an ambiguous or vanished owner never becomes another process.

use cockpit_core::{peer, platform};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use windows_sys::Win32::Networking::WinSock::{SOCK_STREAM, SOCKADDR, SOCKET, bind, closesocket, connect, getsockname, socket};

const AF_INET: i32 = 2;
const AF_INET6: i32 = 23;
const IPPROTO_TCP: i32 = 6;

fn v4(port: u16) -> [u8; 16] {
    let mut a = [0u8; 16];
    a[..2].copy_from_slice(&(AF_INET as u16).to_le_bytes());
    a[2..4].copy_from_slice(&port.to_be_bytes());
    a[4..8].copy_from_slice(&[127, 0, 0, 1]);
    a
}

fn v6(port: u16) -> [u8; 28] {
    let mut a = [0u8; 28];
    a[..2].copy_from_slice(&(AF_INET6 as u16).to_le_bytes());
    a[2..4].copy_from_slice(&port.to_be_bytes());
    a[23] = 1;
    a
}

fn spawn_child(role: &str, envs: &[(&str, String)]) -> Child {
    let mut c = Command::new(std::env::current_exe().unwrap());
    c.args(["--exact", role, "--nocapture"]).stdin(Stdio::piped()).stdout(Stdio::piped());
    for (k, v) in envs {
        c.env(k, v);
    }
    c.spawn().unwrap()
}

fn wait_for(reader: &mut impl BufRead, word: &str) {
    let mut line = String::new();
    loop {
        line.clear();
        assert!(reader.read_line(&mut line).unwrap() > 0, "child ended before saying {word}");
        if line.contains(word) {
            return;
        }
    }
}

fn accept(hub: &TcpListener) -> TcpStream {
    hub.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match hub.accept() {
            Ok((s, _)) => {
                s.set_nonblocking(false).unwrap();
                return s;
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Err(e) => panic!("no connection: {e}"),
        }
    }
}

/// The child of the ambiguity test: one process holding an IPv4 and an IPv6 connection from the same source port.
#[test]
fn dual_child() {
    let Ok(hub) = std::env::var("COCKPIT_ADV_HUB") else { return };
    let hub: u16 = hub.parse().unwrap();
    let _ = std::net::UdpSocket::bind("127.0.0.1:0"); // starts WinSock
    // SAFETY: raw sockets and sockaddr byte buffers of their documented sizes, all live through each call.
    unsafe {
        for _ in 0..50 {
            let s4: SOCKET = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
            assert_eq!(bind(s4, v4(0).as_ptr().cast::<SOCKADDR>(), 16), 0, "bind v4");
            let mut got = [0u8; 16];
            let mut len = 16;
            getsockname(s4, got.as_mut_ptr().cast::<SOCKADDR>(), &mut len);
            let port = u16::from_be_bytes([got[2], got[3]]);
            let s6: SOCKET = socket(AF_INET6, SOCK_STREAM, IPPROTO_TCP);
            if bind(s6, v6(port).as_ptr().cast::<SOCKADDR>(), 28) != 0 {
                closesocket(s4);
                closesocket(s6);
                continue;
            }
            assert_eq!(connect(s4, v4(hub).as_ptr().cast::<SOCKADDR>(), 16), 0);
            assert_eq!(connect(s6, v6(hub).as_ptr().cast::<SOCKADDR>(), 28), 0);
            println!("connected");
            std::io::stdout().flush().unwrap();
            let mut line = String::new();
            std::io::stdin().read_line(&mut line).unwrap();
            closesocket(s6);
            println!("closed6");
            std::io::stdout().flush().unwrap();
            line.clear();
            std::io::stdin().read_line(&mut line).unwrap();
            return;
        }
    }
    panic!("no common source port");
}

/// The child of the other tests: one plain connection.
#[test]
fn plain_child() {
    let Ok(address) = std::env::var("COCKPIT_ADV_ADDR") else { return };
    let _stream = TcpStream::connect(address).unwrap();
    println!("connected");
    std::io::stdout().flush().unwrap();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
}

#[test]
fn two_connections_with_the_same_ports_name_no_one_and_the_one_left_is_named_again() {
    let (v4_hub, v6_hub) = (0..20)
        .find_map(|_| {
            let a = TcpListener::bind("127.0.0.1:0").ok()?;
            let b = TcpListener::bind(("::1", a.local_addr().ok()?.port())).ok()?;
            Some((a, b))
        })
        .expect("the same hub port on both families");
    let hub = v4_hub.local_addr().unwrap().port();
    let mut child = spawn_child("dual_child", &[("COCKPIT_ADV_HUB", hub.to_string())]);
    let mut out = BufReader::new(child.stdout.take().unwrap());
    wait_for(&mut out, "connected");
    let (a, b) = (accept(&v4_hub), accept(&v6_hub));
    let from = a.peer_addr().unwrap().port();
    assert_eq!(b.peer_addr().unwrap().port(), from, "both connections share a source port");
    let ambiguous = platform::tcp_pid(from, hub);
    peer::set_tcp(from, hub);
    let sender = peer::current();
    let mut stdin = child.stdin.take().unwrap();
    writeln!(stdin, "go").unwrap();
    wait_for(&mut out, "closed6");
    std::thread::sleep(Duration::from_millis(200));
    let single = platform::tcp_pid(from, hub);
    writeln!(stdin, "end").unwrap();
    let _ = child.wait();
    assert_eq!(ambiguous, None, "two rows for the same ports are two candidates: nobody");
    assert_eq!(sender, peer::Sender::Unknown);
    assert_eq!(single, Some(child.id()), "with one row left the owner is named");
}

#[test]
fn a_connection_from_this_very_process_names_no_one() {
    let hub = TcpListener::bind("127.0.0.1:0").unwrap();
    let hub_port = hub.local_addr().unwrap().port();
    let client = TcpStream::connect(hub.local_addr().unwrap()).unwrap();
    let _server = accept(&hub);
    let from = client.local_addr().unwrap().port();
    assert_eq!(platform::tcp_pid(from, hub_port), None, "the hub's own pid is never a sender");
    peer::set_tcp(from, hub_port);
    assert_eq!(peer::current(), peer::Sender::Unknown);
    assert!(peer::person("refused").is_err(), "an unknown sender is refused a person-only action");
}

#[test]
fn a_swapped_port_pair_or_port_zero_names_no_one() {
    let hub = TcpListener::bind("127.0.0.1:0").unwrap();
    let hub_port = hub.local_addr().unwrap().port();
    let mut child = spawn_child("plain_child", &[("COCKPIT_ADV_ADDR", hub.local_addr().unwrap().to_string())]);
    let mut out = BufReader::new(child.stdout.take().unwrap());
    wait_for(&mut out, "connected");
    let stream = accept(&hub);
    let from = stream.peer_addr().unwrap().port();
    let right = platform::tcp_pid(from, hub_port);
    let swapped = platform::tcp_pid(hub_port, from);
    let zero_hub = platform::tcp_pid(from, 0);
    let both_zero = platform::tcp_pid(0, 0);
    writeln!(child.stdin.take().unwrap(), "done").unwrap();
    let _ = child.wait();
    assert_eq!(right, Some(child.id()));
    assert_eq!(swapped, None);
    assert_eq!(zero_hub, None);
    assert_eq!(both_zero, None);
}

#[test]
fn a_client_that_exited_before_the_lookup_is_not_taken_for_any_other_process() {
    let hub = TcpListener::bind("127.0.0.1:0").unwrap();
    let hub_port = hub.local_addr().unwrap().port();
    let mut child = spawn_child("plain_child", &[("COCKPIT_ADV_ADDR", hub.local_addr().unwrap().to_string())]);
    let mut out = BufReader::new(child.stdout.take().unwrap());
    wait_for(&mut out, "connected");
    let stream = accept(&hub);
    let from = stream.peer_addr().unwrap().port();
    let dead = child.id();
    child.kill().unwrap();
    child.wait().unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let found = platform::tcp_pid(from, hub_port);
    peer::set_tcp(from, hub_port);
    let sender = peer::current();
    assert_eq!(found, None, "the exited client's row is gone");
    assert_eq!(sender, peer::Sender::Unknown);
    assert!(!platform::processes().iter().any(|p| p.pid == dead), "the table no longer lists it");
    drop(stream);
}

#[test]
fn a_lookup_with_no_peer_or_no_pid_is_refused_a_person_only_action() {
    peer::set(None);
    assert_eq!(peer::current(), peer::Sender::Unknown);
    assert!(peer::person("refused").is_err());
    assert!(matches!(peer::who(), peer::Who::Unplaced(_)));
    // A thread that served nothing and said nothing is unknown too.
    std::thread::spawn(|| {
        assert_eq!(peer::current(), peer::Sender::Unknown);
        assert!(peer::person("refused").is_err());
    })
    .join()
    .unwrap();
}

#[test]
fn the_chromium_browser_is_unavailable_on_windows() {
    assert!(cockpit_core::browser::connect().is_none());
    let err = cockpit_core::browser::request(&serde_json::json!({"cmd": "status"}), Duration::from_secs(1)).unwrap_err();
    assert_eq!(err, cockpit_core::browser::MAC_ONLY);
}

#[test]
fn what_runs_in_a_folder_is_unknown_on_windows_so_cleanup_keeps_it() {
    assert!(cockpit_core::cleanup::processes().is_none(), "no working-directory inspection: cleanup keeps the worktree");
}
