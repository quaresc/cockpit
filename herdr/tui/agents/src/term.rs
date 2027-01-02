//! The agent terminals of both frontends, and what is done to one: its screen read, keys pressed, text pasted; a handle
//! is `app:t3` for a Herdr app terminal, a herdr pane id (`w9:p1`) for the TUI. With COCKPIT_AGENTS_DEMO naming a JSON
//! file, the terminals are that file's made-up ones (the sandbox, the screenshots), answered in memory.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::channel;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use cockpit_core::agent::{self, Agent};
use cockpit_core::files;
use cockpit_core::frontend::{self, APP};
use cockpit_core::transcripts::{self, Transcripts, Turn};
use serde_json::{Value, json};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Live {
    pub handle: String,
    pub address: String,
    pub frontend: &'static str,
    pub space_id: String,
    pub space_name: String,
    pub tab_id: String,
    pub tab_name: String,
    pub title: String,
    pub program: String,
    /// Its agent's id in `cockpit_core::agent` (`claude`, `codex`), empty for a program cockpit does not know.
    pub agent: String,
    /// working | blocked | done | idle
    pub status: String,
    pub cwd: String,
    pub session: Option<String>,
    /// The session's transcript, when found.
    pub transcript: Option<String>,
    /// The process its agent runs under (the terminal's), when the frontend says.
    pub pid: Option<u32>,
    /// Every process its agent's tree starts at that the frontend names: the terminal's and its foreground's.
    pub roots: Vec<u32>,
    pub context: Option<f64>,
    /// When its status began, when the source knows (the demo).
    pub since: Option<u64>,
    /// What it left running in the background while its turn is closed ("1 shell still running"): it works on, without
    /// a turn under way.
    pub background: Option<String>,
}

/// A program's stdout when it exits 0 within `secs`, else None.
pub fn output(argv: &[String], secs: u64) -> Option<String> {
    // hc would tag what it sends with the terminal this runs in.
    let child =
        Command::new(&argv[0]).args(&argv[1..]).env_remove("HC_TERMINAL_ID").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let pid = child.id();
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let Ok(Ok(out)) = rx.recv_timeout(Duration::from_secs(secs)) else {
        cockpit_core::platform::kill(u64::from(pid));
        return None;
    };
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `hc <args>`'s stdout, 10 seconds at most.
pub fn hc_text(args: &[&str]) -> Option<String> {
    hc(args)
}

fn hc(args: &[&str]) -> Option<String> {
    let mut argv = vec![frontend::program("hc", "HC_BIN")];
    argv.extend(args.iter().map(|a| a.to_string()));
    output(&argv, 10)
}

fn herdr(args: &[&str]) -> Option<String> {
    let mut argv = vec![std::env::var("HERDR_BIN_PATH").unwrap_or_else(|_| "herdr".into())];
    argv.extend(args.iter().map(|a| a.to_string()));
    output(&argv, 10)
}

fn json_of(text: Option<String>) -> Value {
    text.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

// ---------------------------------------------------------------------------------------------------------------------
// Demo

pub fn demo_path() -> Option<PathBuf> {
    std::env::var_os("COCKPIT_AGENTS_DEMO").filter(|p| !p.is_empty()).map(PathBuf::from)
}

/// The demo's made-up world, read once and changed in memory by the actions.
pub fn demo() -> Option<MutexGuard<'static, Value>> {
    static DEMO: Mutex<Value> = Mutex::new(Value::Null);
    let path = demo_path()?;
    let mut world = DEMO.lock().unwrap_or_else(|e| e.into_inner());
    if world.is_null() {
        *world = files::load(&path).unwrap_or(json!({"agents": []}));
        // Ages are written in minutes before now, so the world looks the same whenever it starts.
        let now = cockpit_core::seen::now_ms();
        for a in world["agents"].as_array_mut().into_iter().flatten() {
            let mins = a["since_min"].as_f64().unwrap_or(1.0);
            a["since"] = json!(now.saturating_sub((mins * 60_000.0) as u64));
        }
    }
    Some(world)
}

fn demo_lives(world: &Value) -> Vec<Live> {
    world["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| {
            let s = |k: &str| a[k].as_str().unwrap_or_default().to_string();
            Live {
                handle: s("terminal"),
                address: s("terminal").trim_start_matches(APP).to_string(),
                frontend: "app",
                space_id: a["space"]["id"].as_str().unwrap_or_default().to_string(),
                space_name: a["space"]["name"].as_str().unwrap_or_default().to_string(),
                tab_id: a["tab"]["id"].as_str().unwrap_or_default().to_string(),
                tab_name: a["tab"]["name"].as_str().unwrap_or_default().to_string(),
                title: s("title"),
                program: a["program"].as_str().unwrap_or("claude").to_string(),
                agent: agent_id(a["program"].as_str().unwrap_or("claude")),
                status: s("status"),
                cwd: s("cwd"),
                session: a["session"].as_str().map(str::to_string),
                transcript: None,
                pid: None,
                roots: Vec::new(),
                context: a["context"].as_f64(),
                since: a["since"].as_u64(),
                background: a["background"].as_str().map(str::to_string),
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------------------------------
// Listing

/// Every agent terminal: the Herdr app's when it runs, herdr's panes when it runs, herdr-core's own when neither does (a
/// runner driven by a Herdr app on another machine), or the demo's alone.
pub fn list(only: Option<&str>) -> Vec<Live> {
    if let Some(world) = demo() {
        return demo_lives(&world);
    }
    // A socket file a closed Herdr window left behind refuses connections: herdr-core lists the agents then.
    #[cfg(unix)]
    let app = only != Some("tui") && std::os::unix::net::UnixStream::connect(frontend::app_home().join("herdr-app.sock")).is_ok();
    #[cfg(windows)]
    let app = only != Some("tui") && frontend::app_home().join("herdr-app.sock").exists();
    let tui = only != Some("app") && tui_running();
    let mut out = Vec::new();
    if app {
        out.extend(app_list());
    }
    if tui {
        out.extend(tui_list());
    }
    if !app && !tui && only != Some("tui") {
        out.extend(core_list());
    }
    out
}

/// Whether the herdr TUI runs on this machine.
pub fn tui_running() -> bool {
    // pgrep finds the herdr TUI, which Windows has none of: failing to spawn reads as "not running", which is right.
    Command::new("pgrep").args(["-x", "herdr"]).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// The space and tab a Herdr app terminal sits in, ids and names.
#[derive(Clone, Debug, Default)]
struct Place {
    space_id: String,
    space_name: String,
    tab_id: String,
    tab_name: String,
}

fn app_list() -> Vec<Live> {
    let ls = json_of(output(&[frontend::program("herdr-app", "HERDR_APP_BIN"), "ls".to_string()], 10));
    let core = json_of(hc(&["ls", "--json"]));
    let in_core = |t: &str| core["terminals"].as_array().into_iter().flatten().find(|x| x["address"] == t).cloned().unwrap_or(Value::Null);
    let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let mut out = Vec::new();
    for space in ls["spaces"].as_array().into_iter().flatten() {
        for tab in space["tabs"].as_array().into_iter().flatten() {
            for t in tab["terminals"].as_array().into_iter().flatten() {
                let place = Place { space_id: s(&space["id"]), space_name: s(&space["name"]), tab_id: s(&tab["id"]), tab_name: s(&tab["name"]) };
                out.extend(app_live(t, &in_core(t["terminal"].as_str().unwrap_or_default()), place));
            }
        }
    }
    out
}

/// The terminals a Herdr app placed in its spaces, from herdr-core alone: on a runner the app drives from another
/// machine, the core knows each one's agent, status and the `where` label the app gave it.
fn core_list() -> Vec<Live> {
    let core = json_of(hc(&["ls", "--json"]));
    let placed = core["terminals"].as_array().into_iter().flatten().filter(|t| t["where"].as_str().is_some_and(|w| !w.is_empty()));
    placed
        .filter_map(|t| app_live(&json!({"terminal": t["address"], "status": t["status"], "app": t["agent"], "name": t["name"]}), t, Place::default()))
        .collect()
}

/// One app terminal as the Herdr app lists it (`terminal`, `status`, `app`, `name`), with herdr-core's entry for it;
/// None when it runs no agent. A place the frontend left out comes from herdr-core's labels.
fn app_live(t: &Value, core: &Value, place: Place) -> Option<Live> {
    let address = t["terminal"].as_str().unwrap_or_default().to_string();
    let cwd = core["cwd"].as_str().unwrap_or_default().to_string();
    // herdr-core's own word for the agent it runs, reported or not.
    let detected = core["agent"].as_str().filter(|a| !a.is_empty());
    let reported = t["status"].as_str().filter(|s| !s.is_empty());
    let program = t["app"].as_str().filter(|a| !a.is_empty()).or(detected).unwrap_or("agent").to_string();
    let agent = agent::of_program(&program);
    let handle = format!("{APP}{address}");
    // A terminal that reports no status is looked at on every poll (its title may say it works); an agent's session is
    // looked for again every LOOK_AGAIN.
    let found = if reported.is_none() || agent.is_some() { app_session(&handle, &address, agent.as_ref(), &cwd, reported.is_none()) } else { Found::default() };
    if reported.is_none() && agent_left(detected, &found.got) {
        return None;
    }
    // A terminal the frontend names no agent for still runs one when it was started through a shell.
    let (agent, program) = match (agent, found.agent.clone()) {
        (None, Some(a)) => (Some(a.clone()), a.bin),
        (agent, _) => (agent, program),
    };
    // Herdr reports no status for a Claude Code session attached from the background (`claude --bg`, a job): its title's
    // spinner says whether it works. An agent with no Herdr status otherwise takes it from its transcript's last turn.
    let (status, title) = match reported {
        Some(status) => (status_word(status), t["name"].as_str().map(str::to_string).unwrap_or_default()),
        None => match attached_claude(&found.got) {
            Some(found) => found,
            None => (unreported(agent.as_ref(), &found)?, found.got["title"].as_str().unwrap_or_default().to_string()),
        },
    };
    let background = background(agent.as_ref(), found.transcript.as_deref(), &found.got, &status);
    let status = finished(agent.as_ref(), found.transcript.as_deref(), status);
    let or = |given: String, v: Option<&str>| if given.is_empty() { v.unwrap_or_default().to_string() } else { given };
    let labels = &found.got["labels"];
    // The app labels each terminal `Space / Tab`.
    let (space, tab) = core["where"].as_str().map(|w| w.rsplit_once(" / ").unwrap_or((w, ""))).unwrap_or_default();
    Some(Live {
        handle,
        cwd: or(cwd, found.got["cwd"].as_str()),
        address,
        frontend: "app",
        space_id: or(place.space_id, labels["herdr.space"].as_str()),
        space_name: or(place.space_name, Some(space)),
        tab_id: or(place.tab_id, labels["herdr.tab"].as_str()),
        tab_name: or(place.tab_name, Some(tab)),
        title,
        agent: agent_id(&program),
        program,
        status,
        context: context_of(agent.as_ref(), found.transcript.as_deref()),
        session: found.session,
        transcript: found.transcript,
        pid: found.got["pid"].as_u64().map(|p| p as u32),
        roots: [&found.got["pid"], &found.got["foreground"]["pid"]].iter().filter_map(|p| p.as_u64()).map(|p| p as u32).collect(),
        since: None,
        background,
    })
}

/// What is known of an app terminal's session, and the `hc get` it was found with.
#[derive(Clone, Debug, Default)]
struct Found {
    got: Value,
    session: Option<String>,
    transcript: Option<String>,
    /// The agent its foreground process runs, when the frontend named none.
    agent: Option<Agent>,
}

/// How long what a terminal holds is trusted before it is looked at again (a /clear or a resume starts another session).
const LOOK_AGAIN: Duration = Duration::from_secs(10);

/// An app terminal's `hc get` (again when `fresh`, else every LOOK_AGAIN) and its session, found again every
/// LOOK_AGAIN: Herdr app terminals report none.
fn app_session(handle: &str, address: &str, agent: Option<&Agent>, cwd: &str, fresh: bool) -> Found {
    static KNOWN: Mutex<Option<HashMap<String, (Instant, Found)>>> = Mutex::new(None);
    let cached = KNOWN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .get(handle)
        .filter(|(at, _)| at.elapsed() < LOOK_AGAIN)
        .map(|(_, f)| f.clone());
    if let Some(found) = &cached
        && !fresh
    {
        return found.clone();
    }
    let got = json_of(hc(&["get", address, "--json"]));
    if let Some(found) = cached {
        return Found { got, ..found };
    }
    let argv: Vec<String> = got["foreground"]["argv"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect();
    let pid = got["foreground"]["pid"].as_u64();
    let cwd = if cwd.is_empty() { got["cwd"].as_str().unwrap_or_default() } else { cwd };
    let reported = got["agent_session"].as_str().or(got["agent_session"]["value"].as_str());
    let agent = agent.cloned().or_else(|| foreground_agent(&got));
    let (session, transcript) = match &agent {
        Some(a) => which(a, reported, None, pid, &argv, cwd, got["created_ms"].as_u64().unwrap_or(0)),
        None => (None, None),
    };
    let found = Found { got, session, transcript, agent };
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let known = known.get_or_insert_with(HashMap::new);
    known.retain(|_, (at, _)| at.elapsed() < LOOK_AGAIN * 30);
    known.insert(handle.to_string(), (Instant::now(), found.clone()));
    found
}

/// Which session a terminal's agent holds, and its transcript: what Herdr reports (an id or the transcript's path),
/// else Claude Code's own registry by the agent's process, else a session id on its command line (`codex resume
/// <id>`), else the newest session the agent started in the terminal's folder since the terminal did.
pub fn which(
    agent: &Agent,
    reported: Option<&str>,
    path: Option<&str>,
    pid: Option<u64>,
    argv: &[String],
    cwd: &str,
    since: u64,
) -> (Option<String>, Option<String>) {
    let kind = agent.transcripts;
    let shown = |p: PathBuf| p.to_string_lossy().into_owned();
    if let Some(p) = path.filter(|p| Path::new(p).is_file()) {
        let id = reported.map(str::to_string).or_else(|| transcripts::id_of(transcripts::kind_of(Path::new(p)).unwrap_or(kind), Path::new(p)));
        return (id, Some(p.to_string()));
    }
    if kind == Transcripts::None {
        return (reported.map(str::to_string), None);
    }
    if let Some(id) = reported {
        return (Some(id.to_string()), transcripts::find(kind, id, cwd).map(shown));
    }
    if kind == Transcripts::Claude
        && let Some(id) = pid.and_then(claude_session_of)
    {
        let transcript = transcripts::find(kind, &id, cwd).map(shown);
        return (Some(id), transcript);
    }
    let ids = argv.iter().skip(1).filter(|a| a.len() >= 8 && a.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    if let Some((id, p)) = ids.into_iter().find_map(|id| Some((id.clone(), transcripts::find(kind, id, cwd)?))) {
        return (Some(id), Some(shown(p)));
    }
    if kind == Transcripts::Codex
        && let Some(id) = pid.and_then(|pid| codex_session_of(&process_files(pid)))
    {
        let transcript = transcripts::find(kind, &id, cwd).map(shown);
        return (Some(id), transcript);
    }
    // Without the terminal's start, the newest session in its folder could be any older one.
    match (since > 0).then(|| transcripts::latest(kind, cwd, since)).flatten() {
        Some(p) => (transcripts::id_of(kind, &p), Some(shown(p))),
        None => (None, None),
    }
}

/// The files a process holds open, as the system lists them; none where it lists none (Windows).
fn process_files(pid: u64) -> Vec<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir(format!("/proc/{pid}/fd")).into_iter().flatten().filter_map(|entry| std::fs::read_link(entry.ok()?.path()).ok()).collect()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let listed = cockpit_core::peer::lsof(&["-nP", "-p", &pid.to_string(), "-Fn"]).unwrap_or_default();
        listed.lines().filter_map(|line| line.strip_prefix('n').map(PathBuf::from)).collect()
    }
}

/// The session a Codex process holds: its open rollout, else the writer lock of one with no messages yet. None when its
/// files name none, or several.
fn codex_session_of(files: &[PathBuf]) -> Option<String> {
    // The system names files by their real path, which a linked CODEX_HOME is not.
    let real = |p: PathBuf| std::fs::canonicalize(&p).unwrap_or(p);
    let root = real(transcripts::root(Transcripts::Codex)?);
    let locks = root.parent()?.join("thread-writer-locks");
    let only = |mut ids: Vec<String>| {
        ids.sort();
        ids.dedup();
        if ids.len() == 1 { ids.pop() } else { None }
    };
    let rollouts: Vec<&PathBuf> = files.iter().filter(|f| f.starts_with(&root) && f.extension().is_some_and(|e| e == "jsonl")).collect();
    if !rollouts.is_empty() {
        return only(rollouts.into_iter().filter(|f| transcripts::codex_own(f)).filter_map(|f| transcripts::id_of(Transcripts::Codex, f)).collect());
    }
    let locked = files.iter().filter(|f| f.parent() == Some(locks.as_path()) && f.extension().is_some_and(|e| e == "lock"));
    only(locked.filter_map(|f| Some(f.file_stem()?.to_str()?.to_string())).collect())
}

/// The session Claude Code notes for one of its processes: `sessions/<pid>.json` in its account's folder.
fn claude_session_of(pid: u64) -> Option<String> {
    let v = files::load(&transcripts::claude_file(&format!("sessions/{pid}.json"))?)?;
    v["sessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn agent_id(program: &str) -> String {
    agent::of_program(program).map(|a| a.id).unwrap_or_default()
}

/// The agent a terminal's foreground process is, from its name: a frontend naming none still runs one when the agent
/// was started through a shell.
fn foreground_agent(got: &Value) -> Option<Agent> {
    agent::of_program(Path::new(got["foreground"]["name"].as_str()?).file_name()?.to_str()?)
}

fn agent_left(detected: Option<&str>, got: &Value) -> bool {
    detected.is_some_and(|d| agent::of_program(d).is_none()) && foreground_agent(got).is_none()
}

/// A resting agent that closed its turn is done until the person looks at it; only its transcript tells the two apart.
fn finished(agent: Option<&Agent>, transcript: Option<&str>, status: String) -> String {
    let ended = || Some(matches!(transcripts::turn(agent?.transcripts, Path::new(transcript?))?, Turn::Done | Turn::Interrupted));
    if status == "idle" && ended() == Some(true) { "done".into() } else { status }
}

/// What an agent that reports working only for what it left running works on (Claude Code says "1 shell still running"),
/// when its transcript closed its turn; None while a turn is under way or nothing is left running.
fn background(agent: Option<&Agent>, transcript: Option<&str>, got: &Value, status: &str) -> Option<String> {
    let msg = got["status"]["msg"].as_str().filter(|m| m.contains("still running"))?;
    let ended = || Some(transcripts::turn(agent?.transcripts, Path::new(transcript?))? == Turn::Done);
    (status == "working" && ended() == Some(true)).then(|| msg.to_string())
}

/// The status of an agent that reports none to Herdr, from its transcript's last turn; None when it cannot be told.
fn unreported(agent: Option<&Agent>, found: &Found) -> Option<String> {
    let agent = agent?;
    let path = found.transcript.as_deref()?;
    let word = match transcripts::turn(agent.transcripts, Path::new(path)) {
        Some(Turn::Working) => "working",
        Some(Turn::Blocked) => "blocked",
        Some(Turn::Done | Turn::Interrupted) => "done",
        None => "idle",
    };
    Some(word.to_string())
}

/// How full its context is, in percent, from its transcript where the format gives the window; read again only when
/// the file changed.
fn context_of(agent: Option<&Agent>, transcript: Option<&str>) -> Option<f64> {
    type Seen = HashMap<String, ((u64, std::time::SystemTime), Option<f64>)>;
    static SEEN: Mutex<Option<Seen>> = Mutex::new(None);
    let (agent, path) = (agent?, transcript?);
    let meta = std::fs::metadata(path).ok()?;
    let stamp = (meta.len(), meta.modified().ok()?);
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let seen = seen.get_or_insert_with(HashMap::new);
    if let Some((s, v)) = seen.get(path)
        && *s == stamp
    {
        return *v;
    }
    let v = transcripts::usage(agent.transcripts, Path::new(path)).and_then(|u| u.context_percent()).map(f64::round);
    if seen.len() > 200 {
        seen.clear();
    }
    seen.insert(path.to_string(), (stamp, v));
    v
}

/// A terminal whose foreground is Claude Code that Herdr does not track: working while its title spins (Claude puts ✳
/// there when it waits), with the title past the glyph.
fn attached_claude(t: &Value) -> Option<(String, String)> {
    let name = t["foreground"]["name"].as_str().unwrap_or_default();
    if !name.contains("claude") {
        return None;
    }
    let title = t["title"].as_str().unwrap_or_default().trim();
    let (glyph, rest) = title.split_once(' ').unwrap_or(("", title));
    let spins = !glyph.is_empty() && glyph.chars().all(|c| !c.is_alphanumeric()) && glyph != "✳";
    let shown = if glyph.chars().all(|c| !c.is_alphanumeric()) { rest } else { title };
    Some((if spins { "working".into() } else { "idle".into() }, shown.to_string()))
}

fn status_word(s: &str) -> String {
    match s {
        "error" | "failed" => "failed".into(),
        "working" | "blocked" | "done" | "idle" => s.into(),
        _ => "idle".into(),
    }
}

/// herdr's last pane and space listings, kept for the space rows to reuse; taken once per listing.
static TUI_LISTING: Mutex<Option<(Value, Value)>> = Mutex::new(None);

/// The spaces and panes the last look at herdr listed, when none took them since.
pub fn take_tui_listing() -> Option<(Value, Value)> {
    TUI_LISTING.lock().unwrap_or_else(|e| e.into_inner()).take()
}

fn tui_list() -> Vec<Live> {
    let panes = json_of(herdr(&["pane", "list"]));
    let spaces = json_of(herdr(&["workspace", "list"]));
    // A pane's tab label, which the person or another tool may have typed; none where it is not listed, never the
    // terminal's title, which the agent writes and which `title` carries.
    let tabs = json_of(herdr(&["tab", "list"]));
    let tab_label = |id: &str| -> Option<String> {
        tabs["result"]["tabs"].as_array()?.iter().find(|t| t["tab_id"] == id).and_then(|t| t["label"].as_str()).map(str::to_string)
    };
    if !panes.is_null() && !spaces.is_null() {
        *TUI_LISTING.lock().unwrap_or_else(|e| e.into_inner()) = Some((spaces.clone(), panes.clone()));
    }
    let label = |id: &str| -> String {
        let l = spaces["result"]["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|w| w["workspace_id"] == id)
            .and_then(|w| w["label"].as_str())
            .unwrap_or_default();
        match l.strip_prefix('[').and_then(|r| r.split_once(']')) {
            Some((n, rest)) if n.chars().all(|c| c.is_ascii_digit()) => rest.trim().to_string(),
            _ => l.to_string(),
        }
    };
    let mut out = Vec::new();
    for p in panes["result"]["panes"].as_array().into_iter().flatten() {
        let Some(agent) = p["agent"].as_str() else { continue };
        let s = |k: &str| p[k].as_str().unwrap_or_default().to_string();
        let context = p["tokens"].as_object().and_then(|t| ["ctx_ok", "ctx_warn", "ctx_hot"].iter().find_map(|k| t.get(*k)?.as_str())).and_then(percent_in);
        let cwd = p["foreground_cwd"].as_str().or(p["cwd"].as_str()).unwrap_or_default().to_string();
        let found = agent::of_program(agent);
        // Herdr's integrations report a session as its id or its transcript's path.
        let reported = &p["agent_session"];
        let path = reported["path"].as_str().or_else(|| (reported["kind"] == "path").then(|| reported["value"].as_str()).flatten());
        let id = (reported["kind"] != "path").then(|| reported["value"].as_str()).flatten();
        let pid = ["foreground_pid", "pid"].iter().find_map(|k| p[*k].as_u64());
        let (session, transcript) = match &found {
            Some(a) => tui_session(&s("pane_id"), a, id, path, pid, &cwd),
            None => (id.map(str::to_string), path.map(str::to_string)),
        };
        let status = finished(found.as_ref(), transcript.as_deref(), status_word(p["agent_status"].as_str().unwrap_or("idle")));
        out.push(Live {
            handle: s("pane_id"),
            address: s("pane_id"),
            frontend: "tui",
            space_name: label(p["workspace_id"].as_str().unwrap_or_default()),
            space_id: s("workspace_id"),
            tab_id: s("tab_id"),
            tab_name: tab_label(&s("tab_id")).unwrap_or_default(),
            title: s("terminal_title_stripped"),
            program: agent.to_string(),
            agent: found.as_ref().map(|a| a.id.clone()).unwrap_or_default(),
            status,
            context: context.or_else(|| context_of(found.as_ref(), transcript.as_deref())),
            cwd,
            session,
            transcript,
            pid: pid.map(|p| p as u32),
            roots: ["pid", "foreground_pid"].iter().filter_map(|k| p[*k].as_u64()).map(|p| p as u32).collect(),
            since: None,
            background: None,
        });
    }
    out
}

/// A pane's session as `which` finds it, found again when what Herdr reports changes or every LOOK_AGAIN.
fn tui_session(pane: &str, agent: &Agent, id: Option<&str>, path: Option<&str>, pid: Option<u64>, cwd: &str) -> (Option<String>, Option<String>) {
    type Known = HashMap<String, (Instant, String, (Option<String>, Option<String>))>;
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let key = format!("{}|{}|{cwd}", id.unwrap_or_default(), path.unwrap_or_default());
    let mut guard = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let known = guard.get_or_insert_with(HashMap::new);
    if let Some((at, k, found)) = known.get(pane)
        && *k == key
        && (at.elapsed() < LOOK_AGAIN || found.1.is_some())
    {
        return found.clone();
    }
    let found = which(agent, id, path, pid, &[], cwd, 0);
    known.insert(pane.to_string(), (Instant::now(), key, found.clone()));
    found
}

fn percent_in(text: &str) -> Option<f64> {
    text.split_whitespace().find_map(|w| w.strip_suffix('%')?.parse().ok())
}

// ---------------------------------------------------------------------------------------------------------------------
// Acting on one

/// Its screen as text, `lines` of history above it.
pub fn screen(handle: &str, lines: u32) -> Option<String> {
    if let Some(world) = demo() {
        // A demo agent with no screen stands for one whose screen could not be read.
        return world["agents"].as_array()?.iter().find(|a| a["terminal"] == handle).and_then(|a| a["screen"].as_str()).map(str::to_string);
    }
    let n = lines.to_string();
    match handle.strip_prefix(APP) {
        Some(t) => hc(&["read", t, "--lines", &n]),
        None => herdr(&["pane", "read", handle, "--source", "recent", "--lines", &(lines + 60).to_string()]),
    }
}

/// Presses named keys (enter, up, down, 1, esc).
pub fn keys(handle: &str, keys: &[String]) -> Result<(), String> {
    if keys.is_empty() {
        return Ok(());
    }
    if let Some(mut world) = demo() {
        demo_answered(&mut world, handle, keys.last().map(String::as_str) == Some("enter"));
        return Ok(());
    }
    let mut args: Vec<&str> = Vec::new();
    let ok = match handle.strip_prefix(APP) {
        Some(t) => {
            args.extend(["keys", t]);
            args.extend(keys.iter().map(String::as_str));
            hc(&args).is_some()
        }
        None => {
            args.extend(["pane", "send-keys", handle]);
            args.extend(keys.iter().map(String::as_str));
            herdr(&args).is_some()
        }
    };
    if ok { Ok(()) } else { Err(format!("could not press {} in {handle}", keys.join(" "))) }
}

/// Whether `type_text` can type all of it: an app terminal takes `hc keys`, which knows no key for `:`, `_`, an accent and
/// the like, and refuses the whole call over one of them.
pub fn typable(handle: &str, text: &str) -> bool {
    !handle.starts_with(APP) || text.chars().filter(|c| !c.is_control()).all(|c| c.is_ascii_alphanumeric() || " ',-./;=[\\]`".contains(c))
}

/// Types text into a terminal's box, one key per character, and presses nothing: what lands there stays typed.
pub fn type_text(handle: &str, text: &str) -> Result<(), String> {
    let keys: Vec<String> = text.chars().filter(|c| !c.is_control()).map(|c| if c == ' ' { "space".to_string() } else { c.to_string() }).collect();
    if keys.is_empty() {
        return Ok(());
    }
    if let Some(mut world) = demo() {
        demo_typed(&mut world, handle, text);
        return Ok(());
    }
    let ok = match handle.strip_prefix(APP) {
        // `--` ends hc's own switches, so a dash is a key.
        Some(t) => {
            let mut args = vec!["keys", t, "--"];
            args.extend(keys.iter().map(String::as_str));
            hc(&args).is_some()
        }
        None => herdr(&["pane", "send-text", handle, text]).is_some(),
    };
    if ok { Ok(()) } else { Err(format!("could not type into {handle}")) }
}

/// Pastes text and presses Enter (accents and all: key names cannot type them). `into_menu` types into a menu's own
/// field; otherwise a screen showing a menu refuses it, so words never land on a highlighted choice.
pub fn paste(handle: &str, text: &str, into_menu: bool) -> Result<(), String> {
    if let Some(mut world) = demo() {
        demo_answered(&mut world, handle, true);
        return Ok(());
    }
    // Words never go into a menu cockpit could not read, on either frontend: Enter would pick what its cursor is on.
    if !into_menu && screen(handle, 0).is_some_and(|s| crate::prompt::menu_shown(&s)) {
        return Err("it shows a menu cockpit cannot read: answer it in its terminal".into());
    }
    let ok = match handle.strip_prefix(APP) {
        // hc types into a waiting agent only when forced; cockpit has just looked at what its screen asks. Its switches end
        // at `--`, so words that start with a dash stay words.
        Some(t) => hc(&["send", "--force", "--", t, text]).is_some(),
        // herdr's CLI takes no `--`.
        None if cockpit_core::frontend::switch_like(text) => {
            return Err("herdr would read words that start with a dash as one of its options: start with another word".into());
        }
        None => herdr(&["pane", "send-text", handle, text]).is_some() && herdr(&["pane", "send-keys", handle, "enter"]).is_some(),
    };
    if ok { Ok(()) } else { Err(format!("could not type into {handle}")) }
}

/// A demo agent that got its answer goes back to work.
/// The demo agent's box shows what was typed into it, on its screen's input line.
fn demo_typed(world: &mut Value, handle: &str, text: &str) {
    for a in world["agents"].as_array_mut().into_iter().flatten() {
        if a["terminal"] != handle {
            continue;
        }
        let screen = a["screen"].as_str().unwrap_or_default();
        let kept: Vec<&str> = screen.lines().filter(|l| !l.trim_start().starts_with("❯ ")).collect();
        a["screen"] = json!(format!("{}\n❯ {text}", kept.join("\n")));
    }
}

fn demo_answered(world: &mut Value, handle: &str, done: bool) {
    let now = cockpit_core::seen::now_ms();
    for a in world["agents"].as_array_mut().into_iter().flatten() {
        if a["terminal"] == handle && done {
            a["status"] = json!("working");
            a["since"] = json!(now);
            a["screen"] = json!("⏺ Thanks: on it.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_terminal_types_only_what_hc_keys_can_press() {
        assert!(typable(&format!("{APP}t1"), "/review it-412, [x] = `a\\b`; ok."));
        for text in ["/postman:api-engineer", "/my_skill", "/what?", "/café"] {
            assert!(!typable(&format!("{APP}t1"), text), "{text}");
            assert!(typable("w1:p2", text), "herdr types {text} as text");
        }
    }

    fn rollout(dir: &Path, id: &str, cwd: &str, done: bool) -> PathBuf {
        let day = chrono::Local::now().format("%Y/%m/%d").to_string();
        let path = day.split('/').fold(dir.join("sessions"), |path, part| path.join(part)).join(format!("rollout-2026-11-03T10-00-00-{id}.jsonl"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut lines = vec![
            json!({"timestamp": "2026-11-03T10:00:00Z", "type": "session_meta", "payload": {"id": id, "cwd": cwd, "source": "cli", "git": {"branch": "me/eng-412-daily-quotas"}}}),
            json!({"timestamp": "2026-11-03T10:00:01Z", "type": "event_msg", "payload": {"type": "task_started", "model_context_window": 100_000}}),
            json!({"timestamp": "2026-11-03T10:00:02Z", "type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Enforce the daily quota"}]}}),
            json!({"timestamp": "2026-11-03T10:00:03Z", "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 9000, "output_tokens": 10}, "last_token_usage": {"total_tokens": 25_000}, "model_context_window": 100_000}}}),
        ];
        if done {
            lines.push(json!({"timestamp": "2026-11-03T10:00:04Z", "type": "event_msg", "payload": {"type": "task_complete"}}));
        }
        std::fs::write(&path, lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        path
    }

    #[test]
    fn a_codex_terminal_finds_its_session_status_and_context_without_herdr_saying() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("api");
        std::fs::create_dir_all(&work).unwrap();
        let cwd = work.to_string_lossy().into_owned();
        let codex = dir.path().join("codex");
        let (a, b) = ("0aa1b2c3-d4e5-7f60-8a9b-0c1d2e3f4a01", "0aa1b2c3-d4e5-7f60-8a9b-0c1d2e3f4a02");
        let old = rollout(&codex, a, &cwd, true);
        // SAFETY: the only test of this crate that reads CODEX_HOME.
        unsafe { std::env::set_var("CODEX_HOME", &codex) };
        let agent = agent::builtin().into_iter().find(|x| x.id == "codex").unwrap();
        let shown = |p: &Path| Some(p.to_string_lossy().into_owned());
        let started = std::fs::metadata(&old).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        assert_eq!(which(&agent, None, None, None, &[], &cwd, started - 1000), (Some(a.to_string()), shown(&old)), "the session it started there");
        assert_eq!(which(&agent, None, None, None, &[], &cwd, 0), (None, None), "no start time: no guess");
        let newer = rollout(&codex, b, &cwd, false);
        let real = std::fs::canonicalize(&codex).unwrap();
        let held = |p: &Path| real.join(p.strip_prefix(&codex).unwrap());
        let lock = |id: &str| real.join("thread-writer-locks").join(format!("{id}.lock"));
        assert_eq!(codex_session_of(&[held(&old), lock(a)]).as_deref(), Some(a), "the rollout its process holds, not the newest of the folder");
        let blank = "0aa1b2c3-d4e5-7f60-8a9b-0c1d2e3f4a60";
        assert_eq!(codex_session_of(&[lock(blank)]).as_deref(), Some(blank), "one with no messages yet");
        assert_eq!(codex_session_of(&[held(&old), held(&newer)]), None, "several: no guess");
        assert_eq!(codex_session_of(&[PathBuf::from("/dev/null")]), None);
        let spawned = rollout(&codex, "0aa1b2c3-d4e5-7f60-8a9b-0c1d2e3f4a03", &cwd, false);
        std::fs::write(&spawned, std::fs::read_to_string(&spawned).unwrap().replace("\"cli\"", "{\"subagent\":\"review\"}")).unwrap();
        assert_eq!(codex_session_of(&[held(&old), held(&spawned)]).as_deref(), Some(a), "a subagent's rollout beside it is not the terminal's");
        std::fs::remove_file(&spawned).unwrap();
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let open = std::fs::File::open(&old).unwrap();
            let mine = u64::from(std::process::id());
            let now = which(&agent, None, None, Some(mine), &[], &cwd, started - 1000);
            assert_eq!(now, (Some(a.to_string()), shown(&old)), "read off a live process");
            drop(open);
        }
        let resumed = ["codex".to_string(), "resume".to_string(), a.to_string()];
        assert_eq!(which(&agent, None, None, None, &resumed, &cwd, started - 1000), (Some(a.to_string()), shown(&old)), "the one it resumed");
        assert_eq!(which(&agent, Some(b), None, None, &[], "", 0), (Some(b.to_string()), shown(&newer)), "the one Herdr reports");
        assert_eq!(which(&agent, None, newer.to_str(), None, &[], "", 0), (Some(b.to_string()), shown(&newer)), "a path Herdr reports");
        let found = Found { got: Value::Null, session: Some(b.into()), transcript: shown(&newer), agent: None };
        assert_eq!(unreported(Some(&agent), &found).as_deref(), Some("working"));
        assert_eq!(unreported(Some(&agent), &Found { transcript: shown(&old), ..found.clone() }).as_deref(), Some("done"));
        assert_eq!(finished(Some(&agent), shown(&old).as_deref(), "idle".into()), "done", "a rested agent that closed its turn");
        assert_eq!(finished(Some(&agent), shown(&newer).as_deref(), "idle".into()), "idle", "one that never closed one");
        assert_eq!(finished(Some(&agent), shown(&old).as_deref(), "working".into()), "working", "a working one is left alone");
        assert_eq!(finished(None, shown(&old).as_deref(), "idle".into()), "idle", "no agent, nothing to read");
        assert_eq!(context_of(Some(&agent), newer.to_str()), Some(25.0));
        unsafe { std::env::remove_var("CODEX_HOME") };
    }

    #[test]
    fn a_shell_whose_agent_exited_runs_no_agent() {
        let runs = |name: &str| json!({"foreground": {"name": name}});
        assert!(agent_left(Some("bash"), &runs("bash")));
        assert!(agent_left(Some("bash"), &runs("python")), "another program in that shell");
        assert!(!agent_left(Some("claude-code"), &runs("claude")));
        assert!(!agent_left(Some("bash"), &runs("claude")), "one herdr-core does not name yet");
        assert!(!agent_left(None, &runs("bash")), "herdr-core names nothing");
    }

    #[test]
    #[cfg(unix)]
    fn a_runner_without_a_window_lists_the_agents_herdr_core_knows() {
        let dir = tempfile::tempdir().unwrap();
        let ls = json!({"terminals": [
            {"address": "t1", "agent": "claude-code", "cwd": "/home/maya/acme/api", "state": "live", "status": "done", "where": "acme/api / 1"},
            {"address": "t2", "agent": "codex", "cwd": "/home/maya/acme/web", "state": "live", "status": "working", "where": "acme/web"},
            {"address": "t3", "agent": "", "cwd": "/home/maya", "state": "live", "where": "acme/api / 2"},
            {"address": "t4", "agent": "claude", "cwd": "/home/maya", "name": "cockpit-fetch", "state": "live"},
        ]});
        let got = |t: &str, space: &str, tab: &str, program: &str| {
            json!({"address": t, "pid": 4242, "created_ms": 0, "foreground": {"name": program, "argv": [program], "pid": 4_000_000_001_u64},
                   "labels": {"herdr.space": space, "herdr.tab": tab}})
        };
        let gets = [("t1", got("t1", "sp1", "tb1", "claude")), ("t2", got("t2", "sp2", "tb2", "codex")), ("t3", got("t3", "sp1", "tb3", "bash"))];
        let mut script = format!("#!/bin/sh\ncase \"$1 $2\" in\n\"ls --json\") echo '{ls}' ;;\n");
        for (t, g) in &gets {
            script += &format!("\"get {t}\") echo '{g}' ;;\n");
        }
        script += "*) exit 1 ;;\nesac\n";
        let hc = dir.path().join("hc");
        std::fs::write(&hc, script).unwrap();
        cockpit_core::platform::set_mode(&hc, 0o755).unwrap();
        // SAFETY: the only test of this crate that reads HC_BIN.
        unsafe { std::env::set_var("HC_BIN", &hc) };
        let lives = core_list();
        unsafe { std::env::remove_var("HC_BIN") };
        let shown: Vec<_> = lives.iter().map(|l| (l.handle.as_str(), l.agent.as_str(), l.status.as_str(), l.cwd.as_str())).collect();
        assert_eq!(
            shown,
            [("app:t1", "claude", "done", "/home/maya/acme/api"), ("app:t2", "codex", "working", "/home/maya/acme/web")],
            "a shell and the hub's fetcher are no agents"
        );
        let place = |l: &Live| (l.space_id.clone(), l.space_name.clone(), l.tab_id.clone(), l.tab_name.clone());
        assert_eq!(place(&lives[0]), ("sp1".into(), "acme/api".into(), "tb1".into(), "1".into()), "the space and tab the app placed it in");
        assert_eq!(place(&lives[1]), ("sp2".into(), "acme/web".into(), "tb2".into(), String::new()), "a place without a tab");
        assert_eq!((lives[0].address.as_str(), lives[0].frontend, lives[0].pid), ("t1", "app", Some(4242)));
    }

    #[test]
    #[cfg(unix)]
    fn a_tui_tab_is_named_by_its_own_label_never_by_its_agent_s_terminal_title() {
        let dir = tempfile::tempdir().unwrap();
        let pane = |id: &str, tab: &str| {
            json!({"pane_id": id, "tab_id": tab, "workspace_id": "w1", "agent": "amp", "agent_status": "idle", "cwd": "/home/maya/acme/api",
                   "terminal_title_stripped": "✳ Amp"})
        };
        let panes = json!({"result": {"panes": [pane("w1:p1", "w1:t1"), pane("w1:p2", "w1:t2")]}});
        let spaces = json!({"result": {"workspaces": [{"workspace_id": "w1", "label": "acme/api"}]}});
        // Herdr 0.9.5 labels a new tab with its number; the second tab is not in this listing.
        let tabs = json!({"result": {"tabs": [{"tab_id": "w1:t1", "label": "2", "number": 2}]}});
        let script = format!(
            "#!/bin/sh\ncase \"$1 $2\" in\n\"pane list\") echo '{panes}' ;;\n\"workspace list\") echo '{spaces}' ;;\n\"tab list\") echo '{tabs}' ;;\n*) exit 1 ;;\nesac\n"
        );
        let herdr = dir.path().join("herdr");
        std::fs::write(&herdr, script).unwrap();
        cockpit_core::platform::set_mode(&herdr, 0o755).unwrap();
        // SAFETY: the only test of this crate that reads HERDR_BIN_PATH.
        unsafe { std::env::set_var("HERDR_BIN_PATH", &herdr) };
        let lives = tui_list();
        unsafe { std::env::remove_var("HERDR_BIN_PATH") };
        let tabs: Vec<(&str, &str, &str)> = lives.iter().map(|l| (l.handle.as_str(), l.tab_name.as_str(), l.title.as_str())).collect();
        assert_eq!(tabs, [("w1:p1", "2", "✳ Amp"), ("w1:p2", "", "✳ Amp")], "an unlisted tab has no label: the title stays the title");
        let amp = agent::builtin().into_iter().find(|a| a.id == "amp");
        let known = cockpit_core::names::agent_names("amp", amp.as_ref());
        let known: Vec<&str> = known.iter().map(String::as_str).collect();
        assert!(lives.iter().all(|l| cockpit_core::names::default_label(&l.tab_name, &known)));
    }

    #[test]
    fn a_claude_session_that_closed_its_turn_works_on_while_its_background_shells_run() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let lines = |last: &str| {
            [json!({"type": "user", "message": {"role": "user", "content": "Run the tests in the background"}}), serde_json::from_str(last).unwrap()]
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
        };
        let claude = agent::builtin().into_iter().find(|x| x.id == "claude").unwrap();
        let shells = json!({"status": {"app": "claude-code", "msg": "1 shell still running", "state": "working"}});
        let works_on = |got: &Value| background(Some(&claude), path.to_str(), got, "working");
        std::fs::write(&path, lines(r#"{"type": "system", "subtype": "turn_duration"}"#)).unwrap();
        assert_eq!(works_on(&shells).as_deref(), Some("1 shell still running"), "its turn closed: it works on what it left running");
        assert_eq!(works_on(&json!({"status": {"app": "claude-code", "state": "working"}})), None, "a /compact closes no turn yet says nothing more");
        assert_eq!(background(Some(&claude), path.to_str(), &shells, "blocked"), None, "only a working agent works in the background");
        std::fs::write(&path, lines(r#"{"type": "assistant", "message": {"role": "assistant", "content": "On it"}}"#)).unwrap();
        assert_eq!(works_on(&shells), None, "a turn under way is its own work, shells or not");
        assert_eq!(background(None, path.to_str(), &shells, "working"), None, "no agent, nothing to read");
    }

    #[test]
    fn a_claude_terminal_in_the_background_reads_its_title() {
        let t = json!({"foreground": {"name": "claude"}, "title": "⠂ Fixing quotas"});
        assert_eq!(attached_claude(&t), Some(("working".to_string(), "Fixing quotas".to_string())));
        assert_eq!(attached_claude(&json!({"foreground": {"name": "codex"}, "title": "⠂ x"})), None);
    }
}
