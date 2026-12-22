#![cfg(unix)]

//! The hub's feed against a fake GitHub (and Linear) served on a local port: the inbox and CI caches it writes, what it
//! keeps of the mod's, its notifications, a rate limit it waits out, and how fresh it says each source is.

mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{Hub, Sandbox};
use serde_json::{Value, json};

const TOKEN: &str = "ghp_feedtest";
const LINEAR_TOKEN: &str = "lin_api_feedtest";

/// A request the fake API received: method, path and Authorization header.
type Seen = Arc<Mutex<Vec<(String, String, String)>>>;
type Route = dyn Fn(&str, &str, &str) -> (u16, Vec<(String, String)>, String) + Send + Sync;

/// Serves each request with `route`, one per connection, and returns its base URL; status 0 hangs up.
fn serve(route: Box<Route>) -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Seen = Arc::default();
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut parts = line.split_whitespace();
            let (method, path) = (parts.next().unwrap_or_default().to_string(), parts.next().unwrap_or_default().to_string());
            let (mut auth, mut length) = (String::new(), 0);
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                let header = header.trim_end();
                if header.is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap_or_default();
                match name.to_ascii_lowercase().as_str() {
                    "authorization" => auth = value.trim().to_string(),
                    "content-length" => length = value.trim().parse().unwrap_or(0),
                    _ => {}
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let (status, headers, answer) = route(&method, &path, &auth);
            log.lock().unwrap().push((method, path, auth));
            // Status 0 hangs up without an answer, as a network that drops the connection.
            if status == 0 {
                continue;
            }
            let mut stream = stream;
            let extra: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{answer}",
                answer.len()
            );
        }
    });
    (base, seen)
}

fn fixture(name: &str) -> String {
    std::fs::read_to_string(common::fixtures().join("feed").join(name)).unwrap()
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap_or_default()).unwrap_or(Value::Null)
}

/// Waits for a cache file to hold what `ready` looks for.
fn wait_for(path: &Path, ready: impl Fn(&Value) -> bool) -> Value {
    let start = Instant::now();
    loop {
        let value = read(path);
        if ready(&value) {
            return value;
        }
        assert!(start.elapsed() < Duration::from_secs(15), "{} never got ready: {value}", path.display());
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn edit(path: &Path, change: impl FnOnce(&mut Value)) {
    let mut value = read(path);
    change(&mut value);
    std::fs::write(path, value.to_string()).unwrap();
}

#[test]
fn github_and_linear_land_in_the_caches_beside_the_mods_fields() {
    let (base, seen) = serve(Box::new(|method, path, auth| match (method, path, auth) {
        ("POST", "/graphql", a) if a == format!("bearer {TOKEN}") => (200, vec![], fixture("github.json")),
        ("POST", "/graphql", LINEAR_TOKEN) => (200, vec![], fixture("linear.json")),
        ("GET", "/repos/acme/api/actions/jobs/111", _) => (200, vec![], json!({"steps": [{"name": "Run clippy", "conclusion": "failure"}]}).to_string()),
        _ => (404, vec![], json!({"message": "Not Found"}).to_string()),
    }));
    let sandbox = Sandbox::new(
        &json!({}),
        &json!({"ci": {"enabled": true, "name": "GitHub", "server": "", "imageJob": "docker_build"},
        "tickets": {"enabled": true, "name": "Linear", "server": "claude.ai Linear", "token": LINEAR_TOKEN}}),
    );
    let cache = sandbox.home().join(".cache/cockpit");
    // The mod's last fetch: no direct review request yet, and the run of my PR still going.
    edit(&cache.join("inbox.json"), |inbox| inbox["direct"] = json!([]));
    std::fs::write(
        cache.join("ci.json"),
        json!({"version": 3, "at": 1, "runs": [{"repo": "api", "branch": "me/eng-401-login", "runId": "c0ffee4", "isRunning": true, "outcome": "running",
            "createdAt": "2026-10-27T15:50:00Z", "done": 1, "total": 4}]})
        .to_string(),
    )
    .unwrap();
    let hub = Hub::start(&sandbox, &[("COCKPIT_HUB_FEED", "on"), ("GH_TOKEN", TOKEN), ("COCKPIT_GITHUB_API", &base), ("COCKPIT_LINEAR_API", &base)]);
    hub.request(&json!({"op": "ping"}));

    let inbox = wait_for(&cache.join("inbox.json"), |v| v["hub"]["github"].is_number() && v["hub"]["tickets"].is_number());
    assert_eq!(inbox["version"], 1);
    assert_eq!(inbox["direct"][0]["url"], "https://github.com/acme/web/pull/9");
    assert_eq!(inbox["team"][0]["url"], "https://github.com/acme/docs/pull/3");
    assert_eq!(inbox["botRepos"], json!(["api"]));
    assert_eq!(inbox["botPrs"].as_array().map(Vec::len), Some(1), "the bot's request is kept as a PR the Review section lists");
    assert_eq!(inbox["botPrs"][0]["repo"], "api");
    assert_eq!(inbox["mine"][0]["failedChecks"], json!(["lint", "ci/circleci: test"]));
    assert_eq!(inbox["merged"][0]["mergeSha"], "abc123");
    assert_eq!(inbox["tickets"].as_array().unwrap().len(), 4);
    assert_eq!(inbox["deploys"]["ENG-401"][0]["tag"], "v1.2", "the mod's fields stay");
    assert_eq!(inbox["errors"], json!([]));

    let ci = wait_for(&cache.join("ci.json"), |v| v["by"] == "hub");
    assert_eq!(ci["runs"][0]["failed"]["step"], "Run clippy");
    assert_eq!(ci["runs"][0]["dockerTag"], "succeeded");

    let calls = sandbox.calls();
    let notified: Vec<&str> = calls.iter().filter(|c| c["cmd"] == "notify").filter_map(|c| c["args"][1].as_str()).collect();
    assert!(notified.contains(&"👀 Review requested: web#9 Dark mode"), "{notified:?}");
    assert!(notified.contains(&"🔴 CI failed: api me/eng-401-login · lint"), "{notified:?}");
    assert!(notified.contains(&"🎫 Assigned: ENG-405 Deploy SSO"), "{notified:?}");
    assert!(!calls.iter().any(|c| c["cmd"] == "gh"), "a token in the env needs no gh");

    // Asked again, it fetches again at once, well before its minute.
    let before = seen.lock().unwrap().len();
    std::fs::write(cache.join("refresh-request"), "1").unwrap();
    let start = Instant::now();
    while seen.lock().unwrap().len() == before {
        assert!(start.elapsed() < Duration::from_secs(10), "no fetch after a refresh request");
        std::thread::sleep(Duration::from_millis(100));
    }
    for file in ["inbox.json", "ci.json", "config.json"] {
        let text = std::fs::read_to_string(cache.join(file)).unwrap_or_default();
        assert!(!text.contains(TOKEN) && !text.contains(LINEAR_TOKEN), "a token leaked into {file}");
    }
}

#[test]
fn a_rate_limit_is_said_and_waited_out_even_when_asked() {
    let reset = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 3600).to_string();
    let (base, seen) = serve(Box::new(move |_, _, _| {
        let headers = vec![("x-ratelimit-remaining".to_string(), "0".to_string()), ("x-ratelimit-reset".to_string(), reset.clone())];
        (403, headers, json!({"message": "API rate limit exceeded"}).to_string())
    }));
    let sandbox = Sandbox::new(&json!({}), &json!({}));
    let cache = sandbox.home().join(".cache/cockpit");
    let hub = Hub::start(&sandbox, &[("COCKPIT_HUB_FEED", "on"), ("GH_TOKEN", TOKEN), ("COCKPIT_GITHUB_API", &base)]);
    hub.request(&json!({"op": "ping"}));
    let inbox = wait_for(&cache.join("inbox.json"), |v| v["hub"]["errors"].as_array().is_some_and(|e| !e.is_empty()));
    let line = inbox["errors"][0].as_str().unwrap();
    assert!(line.starts_with("GitHub: rate limited, next try at "), "{line}");
    assert!(inbox["hub"].get("github").is_none());
    assert_eq!(inbox["mine"][0]["url"], "https://github.com/acme/api/pull/4", "the last data stays");
    std::fs::write(cache.join("refresh-request"), "1").unwrap();
    std::thread::sleep(Duration::from_secs(5));
    assert_eq!(seen.lock().unwrap().len(), 1, "no call before the reset");
}

#[test]
fn the_calendar_address_fills_meetings_json_and_keeps_what_was_notified() {
    let day = |days: i64| (chrono::Utc::now() + chrono::Duration::days(days)).format("%Y%m%d").to_string();
    let (series_start, today, tomorrow) = (day(-21), day(0), day(1));
    let ics = format!(
        "BEGIN:VCALENDAR\r\nX-WR-CALNAME:me@acme.example\r\n\
         BEGIN:VEVENT\r\nUID:weekly@google.com\r\nDTSTART:{series_start}T080000Z\r\nDTEND:{series_start}T083000Z\r\n\
         RRULE:FREQ=WEEKLY\r\nSUMMARY:Ledger weekly\r\n\
         ATTENDEE;PARTSTAT=ACCEPTED;CN=Maya Lopez:mailto:maya@acme.example\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:me@acme.example\r\nEND:VEVENT\r\n\
         BEGIN:VEVENT\r\nUID:review@google.com\r\nDTSTART:{tomorrow}T130000Z\r\nDTEND:{tomorrow}T140000Z\r\nSUMMARY:Design review\r\n\
         ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@acme.example\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    );
    let (base, seen) = serve(Box::new(move |method, path, _| match (method, path) {
        ("GET", "/calendar/ical/me%40acme.example/private-feedtest/basic.ics") => (200, vec![], ics.clone()),
        _ => (404, vec![], String::new()),
    }));
    let address = format!("{base}/calendar/ical/me%40acme.example/private-feedtest/basic.ics");
    let sandbox = Sandbox::new(&json!({}), &json!({"github": {"enabled": false}, "calendar": {"enabled": true, "ics": address}}));
    let cache = sandbox.home().join(".cache/cockpit");
    let live = format!("weekly_{today}T080000Z");
    edit(&cache.join("meetings.json"), |doc| doc["notified"] = json!(["ev1_20261028T084500Z", live]));
    let hub = Hub::start(&sandbox, &[("COCKPIT_HUB_FEED", "on")]);
    hub.request(&json!({"op": "ping"}));

    let doc = wait_for(&cache.join("meetings.json"), |v| v["by"] == "hub");
    let ids: Vec<&str> = doc["meetings"].as_array().unwrap().iter().filter_map(|m| m["id"].as_str()).collect();
    assert!(ids.contains(&live.as_str()) && ids.contains(&"review"), "{ids:?}");
    assert_eq!(doc["notified"], json!([live]), "a notification sent stays sent; one of a meeting gone goes");
    let review = doc["meetings"].as_array().unwrap().iter().find(|m| m["id"] == "review").unwrap();
    assert_eq!((&review["response"], &review["briefable"]), (&json!("needsAction"), &json!(false)));
    assert!(doc.get("error").is_none());
    assert_eq!(seen.lock().unwrap().len(), 1);
    let text = std::fs::read_to_string(cache.join("meetings.json")).unwrap();
    assert!(!text.contains("private-feedtest"), "the secret address leaked into meetings.json");
}

#[test]
fn each_source_says_how_fresh_it_is_and_recovers_without_a_restart() {
    let mode = Arc::new(Mutex::new("ok"));
    let shared = mode.clone();
    let (base, _) = serve(Box::new(move |method, path, auth| {
        let mode = *shared.lock().unwrap();
        let answer = |status: u16, message: &str| (status, vec![], json!({"message": message}).to_string());
        match (mode, method, path) {
            (_, "POST", "/graphql") if auth == LINEAR_TOKEN => answer(401, "Bad credentials"),
            ("ok", "POST", "/graphql") => (200, vec![], fixture("github.json")),
            ("ok", "GET", _) => (200, vec![], json!({"steps": []}).to_string()),
            ("offline", ..) => (0, vec![], String::new()),
            ("missing", ..) => answer(404, "Not Found"),
            ("down", ..) => answer(502, "Bad Gateway"),
            ("limited", ..) => (429, vec![("retry-after".to_string(), "3600".to_string())], json!({"message": "slow down"}).to_string()),
            _ => answer(404, "Not Found"),
        }
    }));
    let sandbox = Sandbox::new(
        &json!({}),
        &json!({"ci": {"enabled": true, "name": "GitHub", "server": "", "imageJob": "docker_build"},
        "tickets": {"enabled": true, "name": "Linear", "server": "claude.ai Linear", "token": LINEAR_TOKEN}}),
    );
    let cache = sandbox.home().join(".cache/cockpit");
    let hub = Hub::start(&sandbox, &[("COCKPIT_HUB_FEED", "on"), ("GH_TOKEN", TOKEN), ("COCKPIT_GITHUB_API", &base), ("COCKPIT_LINEAR_API", &base)]);
    hub.request(&json!({"op": "ping"}));
    let fresh = |doc: &Value, source: &str| doc["hub"]["fresh"][source].clone();
    let kind = |doc: &Value, source: &str| doc["hub"]["fresh"][source]["error"]["kind"].as_str().unwrap_or("").to_string();

    // GitHub answers, Linear refuses its token: one fresh, one to sign in again.
    let inbox = wait_for(&cache.join("inbox.json"), |v| fresh(v, "github")["state"] == "fresh" && kind(v, "tickets") == "auth");
    let github = fresh(&inbox, "github");
    assert_eq!((&github["label"], &github["every"]), (&json!("GitHub"), &json!(30_000)));
    assert_eq!(github["login"], "cockpit reads GitHub with GH_TOKEN: replace that token where it is set, then refresh", "gh's login is not what it reads");
    assert!(github["next"].as_u64() > github["at"].as_u64(), "{github}");
    let tickets = fresh(&inbox, "tickets");
    assert_eq!(
        (&tickets["label"], &tickets["error"]["message"], &tickets["login"]),
        (&json!("Linear"), &json!("HTTP 401: token refused"), &json!("cockpit setup"))
    );
    let ci = wait_for(&cache.join("ci.json"), |v| fresh(v, "ci")["state"] == "fresh");
    assert_eq!(fresh(&ci, "ci")["label"], "CI", "GitHub's checks are read with it");

    // Offline, a missing page, a server error, then a rate limit with its reset: each its own kind, recovered in place.
    let ask = || std::fs::write(cache.join("refresh-request"), "1").unwrap();
    for (now, expected) in [("offline", "network"), ("missing", "not_found"), ("down", "server"), ("ok", ""), ("limited", "rate")] {
        *mode.lock().unwrap() = now;
        ask();
        let inbox = wait_for(&cache.join("inbox.json"), |v| kind(v, "github") == expected && (expected.is_empty() == (fresh(v, "github")["state"] == "fresh")));
        if expected == "network" {
            let ci = wait_for(&cache.join("ci.json"), |v| kind(v, "ci") == "network");
            assert!(ci["error"].is_string(), "the runs stay, with their error: {ci}");
            assert!(fresh(&inbox, "github")["error"]["message"].as_str().unwrap().starts_with("unreachable:"), "{inbox}");
        }
        if expected.is_empty() {
            assert_eq!(fresh(&inbox, "github")["error"], Value::Null, "recovered without a restart");
            assert!(!inbox["errors"].as_array().unwrap().iter().any(|e| e.as_str().unwrap().starts_with("GitHub")), "{inbox}");
            wait_for(&cache.join("ci.json"), |v| fresh(v, "ci")["state"] == "fresh");
        }
        if expected == "rate" {
            let next = fresh(&inbox, "github")["next"].as_u64().unwrap();
            let in_an_hour = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 3_590_000;
            assert!(next > in_an_hour, "the next read waits for the reset: {next}");
        }
    }
    assert_eq!(kind(&read(&cache.join("inbox.json")), "tickets"), "auth", "Linear still refuses");

    // The config stops reading tickets: their chip and error line leave the inbox with no restart.
    let config = sandbox.home().join(".config/cockpit/config.json");
    edit(&config, |c| c["tickets"]["enabled"] = json!(false));
    ask();
    let inbox = wait_for(&cache.join("inbox.json"), |v| v["hub"]["fresh"].get("tickets").is_none() && v["hub"]["fresh"].get("github").is_some());
    let linear = |list: &Value| list.as_array().unwrap().iter().any(|e| e.as_str().unwrap().starts_with("Linear"));
    assert!(!linear(&inbox["hub"]["errors"]) && !linear(&inbox["errors"]), "{inbox}");
    assert!(inbox["errors"].as_array().unwrap().iter().any(|e| e.as_str().unwrap().starts_with("GitHub")), "the other source's line stays: {inbox}");

    // Rate limited, CI keeps its runs with an error; once the config stops reading CI, its document drops the error too.
    wait_for(&cache.join("ci.json"), |v| kind(v, "ci") == "rate" && v["error"].is_string());
    edit(&config, |c| c["ci"]["enabled"] = json!(false));
    ask();
    let ci = wait_for(&cache.join("ci.json"), |v| v["hub"]["fresh"].get("ci").is_none());
    assert_eq!(ci["error"], Value::Null, "{ci}");
    let inbox = read(&cache.join("inbox.json"));
    assert!(!inbox["errors"].as_array().unwrap().iter().any(|e| e.as_str().unwrap().starts_with("CI")), "{inbox}");
}
