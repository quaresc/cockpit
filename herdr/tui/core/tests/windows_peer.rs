#![cfg(windows)]

use cockpit_core::{peer, platform};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};

#[test]
fn client() {
    let Ok(address) = std::env::var("COCKPIT_TEST_TCP_CLIENT") else { return };
    let _stream = TcpStream::connect(address).unwrap();
    println!("connected");
    std::io::stdout().flush().unwrap();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
}

#[test]
fn native_tcp_ownership_names_the_child_for_ipv4_and_ipv6_and_unknown_stays_unknown() {
    for address in ["127.0.0.1:0", "[::1]:0"] {
        let hub = TcpListener::bind(address).unwrap();
        hub.set_nonblocking(true).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "client", "--nocapture"])
            .env("COCKPIT_TEST_TCP_CLIENT", hub.local_addr().unwrap().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let (stream, from) = loop {
            match hub.accept() {
                Ok(found) => break found,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(10))
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("client did not connect: {e}");
                }
            }
        };
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        while !line.contains("connected") {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
        }
        let port = hub.local_addr().unwrap().port();
        let pid = child.id();
        let owner = platform::tcp_pid(from.port(), port);
        peer::set_tcp(from.port(), port);
        let sender = peer::current();
        let unknown = platform::tcp_pid(0, port);
        let args = platform::process_args(pid);
        let found = platform::processes().into_iter().find(|p| p.pid == pid);
        writeln!(child.stdin.take().unwrap(), "done").unwrap();
        let status = child.wait().unwrap();
        drop(stream);
        assert!(status.success());
        assert_eq!(owner, Some(pid));
        assert_eq!(sender, peer::Sender::Process(pid));
        assert_eq!(unknown, None);
        peer::set_tcp(0, port);
        assert_eq!(peer::current(), peer::Sender::Unknown);
        assert!(args.unwrap().windows(2).any(|w| w == ["--exact", "client"]));
        assert_eq!(found.unwrap().ppid, std::process::id());
    }
}
