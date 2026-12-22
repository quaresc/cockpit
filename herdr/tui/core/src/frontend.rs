//! Which window cockpit drives: the herdr TUI (its `herdr` CLI) or the Herdr desktop app (`herdr-app do` and `hc`).
//! Every place that opens, focuses or runs something in a window goes through here, so both halves stay in step.
//!
//! A request names its frontend (`"frontend": "app"`), else the environment does: `COCKPIT_FRONTEND`, `HERDR_ENV=1`
//! (a herdr TUI pane), `HC_TERMINAL_ID` (a Herdr app terminal), the config's `frontend`, then whichever is running.
//! Handles for things already open carry their frontend: an app terminal is `app:t3`, anything else a herdr pane id.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::channel;
use std::time::Duration;

use serde_json::{Value, json};

use crate::files;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Frontend {
    Tui,
    App,
}

/// The prefix of a handle that names a Herdr app terminal.
pub const APP: &str = "app:";

/// The stack in the cockpit layout that holds the work area and one block per app.
pub const STACK: &str = "center";

thread_local! {
    static CURRENT: Cell<Option<Frontend>> = const { Cell::new(None) };
}

impl Frontend {
    pub fn parse(word: &str) -> Option<Self> {
        match word {
            "app" | "gui" | "herdr-app" => Some(Self::App),
            "tui" | "herdr" => Some(Self::Tui),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Tui => "tui",
            Self::App => "app",
        }
    }
}

/// The frontend of the request this thread serves, else the detected one.
pub fn current() -> Frontend {
    CURRENT.with(Cell::get).unwrap_or_else(detect)
}

/// Runs `f` with this frontend as the thread's current one (None: detected).
pub fn with<T>(frontend: Option<Frontend>, f: impl FnOnce() -> T) -> T {
    let before = CURRENT.with(|c| c.replace(frontend));
    let out = f();
    CURRENT.with(|c| c.set(before));
    out
}

/// The frontend a notification goes to: the request's or the session's, else, with both halves running, the one in
/// front (the Herdr app when its window is the frontmost app, else herdr's terminal).
pub fn for_notice() -> Frontend {
    if let Some(f) = CURRENT.with(Cell::get) {
        return f;
    }
    let told = ["COCKPIT_FRONTEND", "HC_TERMINAL_ID", "HERDR_ENV"].iter().any(|v| std::env::var(v).is_ok_and(|v| !v.is_empty()))
        || files::config()["frontend"].is_string();
    if told || !app_home().join("herdr-app.sock").exists() || !tui_running() {
        return detect();
    }
    if app_in_front() { Frontend::App } else { Frontend::Tui }
}

/// Whether the Herdr app is the frontmost application (macOS; false elsewhere).
fn app_in_front() -> bool {
    let front = Command::new("lsappinfo").arg("front").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    !front.is_empty()
        && Command::new("lsappinfo")
            .args(["info", "-only", "bundleid", &front])
            .output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("\"dev.herdr.app\""))
}

pub fn detect() -> Frontend {
    if let Some(found) = std::env::var("COCKPIT_FRONTEND").ok().as_deref().and_then(Frontend::parse) {
        return found;
    }
    let terminal = std::env::var("HC_TERMINAL_ID").ok().filter(|v| !v.is_empty());
    if std::env::var("HERDR_ENV").is_ok_and(|v| v == "1") {
        static UNDER: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        // with no herdr TUI there, herdr's variables only ever come from the app.
        let under = cfg!(windows) || *UNDER.get_or_init(|| terminal.is_some_and(|t| descends_from_terminal(&t)));
        return if under { Frontend::App } else { Frontend::Tui };
    }
    if terminal.is_some() {
        return Frontend::App;
    }
    if let Some(found) = files::config()["frontend"].as_str().and_then(Frontend::parse) {
        return found;
    }
    // the app has no socket file there; with no herdr TUI port it is the only frontend.
    if (cfg!(windows) || app_home().join("herdr-app.sock").exists()) && !tui_running() { Frontend::App } else { Frontend::Tui }
}

/// Whether this process runs under the app terminal's shell. herdr's variables leak into app terminals when
/// herdr-core was started from a herdr pane, and HC_TERMINAL_ID into a herdr started in an app terminal, whose panes'
/// programs descend from the herdr server instead.
fn descends_from_terminal(terminal: &str) -> bool {
    let Some(shell) = hc(&["get", terminal]).and_then(|t| t["pid"].as_u64()) else { return false };
    let mut pid = std::process::id() as u64;
    for _ in 0..64 {
        if pid == shell {
            return true;
        }
        // not reached on Windows: detect() skips the walk, there being no herdr TUI.
        let out = Command::new("ps").args(["-o", "ppid=", "-p", &pid.to_string()]).stderr(Stdio::null()).output();
        match out.ok().and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u64>().ok()) {
            Some(parent) if parent > 1 => pid = parent,
            _ => return false,
        }
    }
    false
}

fn tui_running() -> bool {
    // there is no herdr TUI to find (pgrep has no Windows form).
    cfg!(not(windows)) && Command::new("pgrep").args(["-x", "herdr"]).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// The Herdr app's home: HERDR_APP_HOME, else ~/.config/herdr-app.
pub fn app_home() -> PathBuf {
    std::env::var_os("HERDR_APP_HOME").filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(|| files::home().join(".config/herdr-app"))
}

/// A program on PATH, else in ~/.local/bin where the Herdr installer puts it.
pub fn program(name: &str, env: &str) -> String {
    // COCKPIT_<env> too, which `cockpit app install` hands on to the mod's commands (the sandbox's wrappers).
    if let Some(path) = [env.to_string(), format!("COCKPIT_{env}")].iter().find_map(|v| std::env::var(v).ok().filter(|p| !p.is_empty())) {
        return path;
    }
    let local = files::home().join(".local/bin").join(name);
    #[cfg(windows)]
    if local.with_extension("exe").is_file() {
        return local.with_extension("exe").to_string_lossy().into_owned();
    }
    if local.exists() { local.to_string_lossy().into_owned() } else { name.to_string() }
}

/// The command's stdout parsed as JSON, 15 seconds at most; None when it fails or prints no JSON.
fn json_of(argv: &[String]) -> Option<Value> {
    answer_of(argv).ok()
}

/// `json_of`, saying why when it fails: the command's own `error`, else that it gave no answer.
fn answer_of(argv: &[String]) -> Result<Value, String> {
    let name = Path::new(&argv[0]).file_name().map_or_else(|| argv[0].clone(), |n| n.to_string_lossy().into_owned());
    let mut command = Command::new(&argv[0]);
    // Run from a terminal, hc tags what it sends with that sender: a shell would run the tag, Claude reads it as a note.
    if argv[0] == program("hc", "HC_BIN") {
        command.env_remove("HC_TERMINAL_ID");
    }
    let spawned = command.args(&argv[1..]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
    let child = spawned.map_err(|e| format!("{name}: {e}"))?;
    let pid = child.id();
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let Ok(Ok(out)) = rx.recv_timeout(Duration::from_secs(15)) else {
        crate::platform::kill(u64::from(pid));
        return Err(format!("{name} did not answer"));
    };
    let value: Value = serde_json::from_slice(&out.stdout).map_err(|_| format!("{name} gave no answer"))?;
    match value.get("error") {
        Some(error) => Err(error.as_str().or(error["message"].as_str()).map_or_else(|| error.to_string(), str::to_string)),
        None if out.status.success() => Ok(value),
        None => Err(format!("{name} failed")),
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The Herdr app

/// `herdr-app do <command> <args>`: what the command made, None when it failed.
pub fn app_do(command: &str, args: &Value) -> Option<Value> {
    json_of(&[program("herdr-app", "HERDR_APP_BIN"), "do".into(), command.into(), args.to_string()])
}

/// The Herdr app's new space on a folder, in view: what `space.new` made, or why there is none.
pub fn app_new_space(cwd: &str, label: &str) -> Result<Value, String> {
    let args = json!({"name": label, "folder": cwd}).to_string();
    let made = answer_of(&[program("herdr-app", "HERDR_APP_BIN"), "do".into(), "space.new".into(), args]).map_err(|why| {
        let why = if Path::new(cwd).is_dir() { why } else { format!("{cwd} is not a folder") };
        format!("no space opened: {why}")
    })?;
    app_show_work();
    Ok(made)
}

/// `herdr-app ls`: the spaces with their tabs and terminals.
pub fn app_ls() -> Option<Value> {
    json_of(&[program("herdr-app", "HERDR_APP_BIN"), "ls".into()])
}

/// `herdr-app status`: the shown layout, focus and overlays.
pub fn app_status() -> Option<Value> {
    json_of(&[program("herdr-app", "HERDR_APP_BIN"), "status".into()])
}

/// `hc <args> --json`.
pub fn hc(args: &[&str]) -> Option<Value> {
    let mut argv = vec![program("hc", "HC_BIN")];
    argv.extend(args.iter().map(|a| a.to_string()));
    argv.push("--json".into());
    json_of(&argv)
}

/// The app's spaces as `herdr-app ls` lists them.
pub fn app_spaces() -> Vec<Value> {
    app_ls().and_then(|l| l["spaces"].as_array().cloned()).unwrap_or_default()
}

/// The space and tab a terminal shows in, by its address.
pub fn app_place(terminal: &str) -> Option<(String, String)> {
    for space in app_spaces() {
        for tab in space["tabs"].as_array().into_iter().flatten() {
            if tab["terminals"].as_array().into_iter().flatten().any(|t| t["terminal"] == terminal) {
                return Some((space["id"].as_str()?.to_string(), tab["id"].as_str()?.to_string()));
            }
        }
    }
    None
}

/// The id of the app space with this name, if open.
pub fn app_space_named(name: &str) -> Option<String> {
    app_spaces().into_iter().find(|s| s["name"] == name).and_then(|s| s["id"].as_str().map(str::to_string))
}

/// The cockpit layouts: each name, and the stack that holds its screens.
const COCKPIT_LAYOUTS: [(&str, &str); 2] = [("cockpit", STACK), ("cockpit-chat", "screen")];

/// The cockpit layout a shown layout is, or is a copy of: its name and its screens' stack. A copy is found by its name
/// (`cockpit-chat-copy`), else by its file in the Herdr app's layouts.
pub fn cockpit_layout(shown: &str) -> Option<(&'static str, &'static str)> {
    cockpit_layout_in(shown, &app_home().join("layouts"))
}

/// `cockpit_layout` with the layouts' files in `layouts`: a copy under another name says what it was cloned from, or
/// holds the stack of the layout it copies.
fn cockpit_layout_in(shown: &str, layouts: &Path) -> Option<(&'static str, &'static str)> {
    let by_name =
        COCKPIT_LAYOUTS.iter().copied().filter(|(name, _)| shown == *name || shown.starts_with(&format!("{name}-"))).max_by_key(|(name, _)| name.len());
    if by_name.is_some() || shown.is_empty() || shown.contains(['/', '\\']) || shown.starts_with('.') || !plain_file_name(shown) {
        return by_name;
    }
    let tree = files::load(&layouts.join(format!("{shown}.json")))?;
    let from = tree["cloned_from"]["name"].as_str();
    COCKPIT_LAYOUTS
        .iter()
        .copied()
        .find(|(name, _)| from == Some(*name))
        .or_else(|| COCKPIT_LAYOUTS.iter().copied().find(|(_, stack)| holds_stack(&tree, stack)))
}

/// Whether `name` is a file in the folder it is joined to. On Windows a drive (`C:x` names a file of that drive's current
/// folder) and a device (`con`, `aux.x`, `com1`: reading one waits on the console or a port) are not.
fn plain_file_name(name: &str) -> bool {
    if !cfg!(windows) {
        return true;
    }
    let device = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let numbered =
        |prefix: &str| device.strip_prefix(prefix).is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"));
    !name.contains(':') && !["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&device.as_str()) && !numbered("COM") && !numbered("LPT")
}

/// Whether a layout node, or a node under it, is the stack `id`.
fn holds_stack(node: &Value, id: &str) -> bool {
    (node["id"] == id && node["type"] == "stack")
        || ["children", "floating"].iter().any(|key| node[key].as_array().is_some_and(|nodes| nodes.iter().any(|n| holds_stack(n, id))))
}

/// The commands that show an app's screen, in order: a cockpit layout shows it in its own stacks, any other switches to
/// the cockpit layout first. `shown` is the layout in front, None when no window answers.
pub fn show_plan(shown: Option<&str>, child: &str) -> Vec<(String, Value)> {
    show_plan_in(shown, child, &app_home().join("layouts"))
}

fn show_plan_in(shown: Option<&str>, child: &str, layouts: &Path) -> Vec<(String, Value)> {
    let mut plan = Vec::new();
    if shown.is_some_and(|s| cockpit_layout_in(s, layouts).is_none()) {
        plan.push(("layout.switch".to_string(), json!({"name": "cockpit"})));
    }
    plan.push((format!("cockpit.go:{child}"), json!({})));
    plan
}

/// Shows an app's screen (`inbox`, `runbook`, `todo`, ...) in whichever cockpit layout is in front, through the mod's
/// `cockpit.go:<app>`, so the mod knows which screen is in front; another layout gives way to the cockpit one.
pub fn app_show(child: &str) -> bool {
    let shown = app_status().and_then(|s| s["layout"].as_str().map(str::to_string));
    let plan = show_plan(shown.as_deref(), child);
    let mut shown_ok = false;
    for (command, args) in &plan {
        shown_ok = app_do(command, args).is_some();
    }
    let stack = shown.as_deref().and_then(cockpit_layout).map_or(STACK, |(_, stack)| stack);
    shown_ok || app_do("layout.select", &json!({"stack": stack, "child": child})).is_some()
}

/// Shows where you deal with an agent in the cockpit layout in front: the work area's panes, or the reading layout's
/// chat (the mod's `go:work`).
pub fn app_show_work() {
    if app_status().is_some_and(|s| s["layout"].as_str().and_then(cockpit_layout).is_some()) {
        app_do("cockpit.go:work", &json!({}));
    }
}

/// The handle of a terminal a command made.
pub fn app_handle(made: &Value) -> Option<String> {
    made["terminal"].as_str().filter(|t| !t.is_empty()).map(|t| format!("{APP}{t}"))
}

// ---------------------------------------------------------------------------------------------------------------------
// herdr TUI

/// A herdr call's `result`, 15 seconds at most; None when it fails, answers no JSON or a null result.
pub fn herdr(args: &[&str]) -> Option<Value> {
    let mut argv = vec![std::env::var("HERDR_BIN_PATH").unwrap_or_else(|_| "herdr".into())];
    argv.extend(args.iter().map(|a| a.to_string()));
    let child = Command::new(&argv[0]).args(&argv[1..]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let pid = child.id();
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let Ok(Ok(out)) = rx.recv_timeout(Duration::from_secs(15)) else {
        crate::platform::kill(u64::from(pid));
        return None;
    };
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice::<Value>(&out.stdout).ok()?.get("result").filter(|r| !r.is_null()).cloned()
}

/// herdr's spaces, each label stripped of its "[N] " prefix.
fn tui_spaces() -> Vec<Value> {
    let listed = herdr(&["workspace", "list"]).and_then(|r| r["workspaces"].as_array().cloned()).unwrap_or_default();
    listed
        .into_iter()
        .map(|mut w| {
            let label = w["label"].as_str().unwrap_or_default();
            let stripped = match label.strip_prefix('[').and_then(|r| r.split_once(']')) {
                Some((n, rest)) if n.chars().all(|c| c.is_ascii_digit()) => rest.trim_start().to_string(),
                _ => label.to_string(),
            };
            w["label"] = json!(stripped);
            w
        })
        .collect()
}

/// herdr's sidebar width from its config, 34 when it sets none.
pub fn sidebar_width() -> usize {
    let config = std::fs::read_to_string(files::home().join(".config/herdr/config.toml")).unwrap_or_default();
    width_in(&config).unwrap_or(34)
}

fn width_in(config: &str) -> Option<usize> {
    config.lines().find_map(|line| {
        let value = line.trim_start().strip_prefix("sidebar_width")?.trim_start().strip_prefix('=')?.trim_start();
        let digits: String = value.chars().take_while(char::is_ascii_digit).collect();
        digits.parse().ok()
    })
}

/// The glyph herdr's sidebar rows give an agent status; None for a status it does not show.
pub fn status_mark(status: &str) -> Option<&'static str> {
    Some(match status {
        "working" => "◐",
        "blocked" => "⏸",
        "failed" | "error" => "✗",
        "done" => "✓",
        "idle" => "○",
        _ => return None,
    })
}

fn root_pane(created: &Value) -> Option<String> {
    created["root_pane"]["pane_id"].as_str().map(str::to_string)
}

// ---------------------------------------------------------------------------------------------------------------------
// What callers use

/// Brings an app's place into view: its pinned space in the TUI, its block of the cockpit layout in the app.
pub fn show_app(app: &str, space: &str) -> bool {
    match current() {
        Frontend::App => app_show(app),
        Frontend::Tui => {
            let suffix = format!("  {space}");
            let found = tui_spaces().into_iter().find(|w| w["label"].as_str().is_some_and(|l| l.ends_with(&suffix)));
            found.and_then(|w| w["workspace_id"].as_str().map(str::to_string)).is_some_and(|id| herdr(&["workspace", "focus", &id]).is_some())
        }
    }
}

/// A new space in view with a shell in `cwd`: the handle of its first pane or terminal.
pub fn new_space(cwd: &str, label: &str) -> Option<String> {
    match current() {
        Frontend::App => app_handle(&app_new_space(cwd, label).ok()?),
        Frontend::Tui => root_pane(&herdr(&["workspace", "create", "--cwd", cwd, "--label", label, "--focus"])?),
    }
}

/// A new space with a shell in `cwd` that stays out of view, for work looked at later: the handle of its first pane or
/// terminal. A Herdr app older than 0.1.16 shows it anyway.
pub fn new_space_behind(cwd: &str, label: &str) -> Option<String> {
    match current() {
        Frontend::App => app_handle(&app_do("space.new", &json!({"name": label, "folder": cwd, "focus": false}))?),
        Frontend::Tui => root_pane(&herdr(&["workspace", "create", "--cwd", cwd, "--label", label])?),
    }
}

/// The id of herdr's space open under this label, for the TUI only.
pub fn tui_space_named(label: &str) -> Option<String> {
    tui_spaces().into_iter().find(|w| w["label"].as_str() == Some(label)).and_then(|w| w["workspace_id"].as_str().map(str::to_string))
}

/// The space open under this label, brought into view; false when none is.
pub fn focus_space_named(label: &str) -> bool {
    match current() {
        Frontend::App => {
            let Some(id) = app_space_named(label) else { return false };
            app_show_work();
            app_do("space.select", &json!({"id": id})).is_some()
        }
        Frontend::Tui => {
            let found = tui_spaces().into_iter().find(|w| w["label"].as_str() == Some(label));
            found.and_then(|w| w["workspace_id"].as_str().map(str::to_string)).is_some_and(|id| herdr(&["workspace", "focus", &id]).is_some())
        }
    }
}

/// A new tab for a one-off action, in view: its handle. In the TUI it goes to the pinned `actions` space; the Herdr app
/// has none, so it goes beside the folder's own work: the space open on that folder, else a new one named after it.
pub fn actions_tab(pinned: &[String], cwd: &str, label: &str) -> Option<String> {
    match current() {
        Frontend::App => {
            let name = std::path::Path::new(cwd).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| label.to_string());
            let spaces = app_spaces();
            let found = spaces.iter().find(|s| s["folder"].as_str() == Some(cwd)).or_else(|| spaces.iter().find(|s| s["name"].as_str() == Some(name.as_str())));
            let space = match found.and_then(|s| s["id"].as_str()) {
                Some(id) => id.to_string(),
                None => return new_space(cwd, &name).inspect(|h| rename_tab(h, label)),
            };
            let made = app_do("tab.new", &json!({"space": space, "folder": cwd, "name": label}))?;
            app_show_work();
            app_do("space.select", &json!({"id": space}));
            app_handle(&made)
        }
        Frontend::Tui => {
            if !pinned.iter().any(|n| n == "actions") {
                return None;
            }
            let ws = tui_spaces()
                .into_iter()
                .find(|w| w["label"].as_str().is_some_and(|l| l.ends_with("actions")))
                .and_then(|w| w["workspace_id"].as_str().map(str::to_string))?;
            root_pane(&herdr(&["tab", "create", "--workspace", &ws, "--cwd", cwd, "--label", label, "--focus"])?)
        }
    }
}

/// A new tab, in view, in this space: a herdr workspace id, or the app's space id after `app:`; its handle.
pub fn new_tab(space: &str, cwd: &str, label: &str) -> Option<String> {
    match space.strip_prefix(APP) {
        Some(id) => {
            let made = app_do("tab.new", &json!({"space": id, "folder": cwd, "name": label}))?;
            app_show_work();
            app_do("space.select", &json!({"id": id}));
            app_handle(&made)
        }
        None => root_pane(&herdr(&["tab", "create", "--workspace", space, "--cwd", cwd, "--label", label, "--focus"])?),
    }
}

fn rename_tab(handle: &str, name: &str) {
    if let Some((_, tab)) = handle.strip_prefix(APP).and_then(app_place) {
        app_do("tab.rename", &json!({"id": tab, "name": name}));
    }
}

/// Whether herdr's CLI could read text as one of its own switches: it takes no `--`, so text that starts like a switch
/// never goes to it as an argument.
pub fn switch_like(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next() == Some('-') && chars.next().is_some_and(|c| c == '-' || c.is_alphanumeric())
}

/// `hc send`'s arguments for this text: its switches, then `--`, so text that starts with a dash stays text.
fn hc_send(terminal: &str, text: &str, force: bool) -> Vec<String> {
    let mut argv = vec![program("hc", "HC_BIN"), "send".into()];
    if force {
        argv.push("--force".into());
    }
    argv.extend(["--json".into(), "--".into(), terminal.into(), text.into()]);
    argv
}

/// Types a shell line into the handle's terminal and runs it.
pub fn run_in(handle: &str, line: &str) -> bool {
    match handle.strip_prefix(APP) {
        Some(terminal) => {
            let argv = hc_send(terminal, line, true);
            // Sent from a terminal, hc tags the text with its sender: a shell would run the tag.
            Command::new(&argv[0])
                .args(&argv[1..])
                .env_remove("HC_TERMINAL_ID")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        }
        None => !switch_like(line) && herdr(&["pane", "run", handle, line]).is_some(),
    }
}

/// Puts text at the prompt of an app terminal without sending it, through the clipboard, which gets its own text back
/// a moment later.
pub fn app_type(terminal: &str, text: &str) -> bool {
    let before = clipboard();
    if !files::copy(text) {
        return false;
    }
    app_show_work();
    let pasted = app_do("pane.focus", &json!({"terminal": terminal})).is_some() && app_do("terminal.paste", &json!({})).is_some();
    if let Some(before) = before {
        std::thread::sleep(Duration::from_millis(800));
        files::copy(&String::from_utf8_lossy(&before));
    }
    pasted
}

/// The clipboard's text, read with the same tools `files::copy` writes with: pbpaste, wl-paste, xclip.
fn clipboard() -> Option<Vec<u8>> {
    let tools: [&[&str]; 3] = [&["pbpaste"], &["wl-paste", "--no-newline"], &["xclip", "-selection", "clipboard", "-o"]];
    tools.iter().find_map(|t| {
        Command::new(t[0]).args(&t[1..]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok().filter(|o| o.status.success()).map(|o| o.stdout)
    })
}

/// Sends text to an app terminal's agent as its next prompt.
pub fn app_prompt(terminal: &str, text: &str) -> bool {
    let argv = hc_send(terminal, text, false);
    Command::new(&argv[0])
        .args(&argv[1..])
        .env_remove("HC_TERMINAL_ID")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Whether the handle's terminal still runs an agent: herdr's pane, or the app's live terminal, says which agent.
pub fn alive(handle: &str) -> bool {
    match handle.strip_prefix(APP) {
        Some(terminal) => hc(&["ls"]).is_some_and(|l| runs_agent(&l, terminal)),
        None => herdr(&["pane", "get", handle]).is_some_and(|f| truthy(&f["pane"]["agent"])),
    }
}

/// Whether `hc ls` shows this app terminal live with an agent in it, not a bare shell.
fn runs_agent(listed: &Value, terminal: &str) -> bool {
    listed["terminals"].as_array().into_iter().flatten().any(|t| t["address"] == terminal && t["state"] == "live" && truthy(&t["agent"]))
}

/// Whether the handle's pane or terminal still exists.
pub fn exists(handle: &str) -> bool {
    match handle.strip_prefix(APP) {
        Some(terminal) => hc(&["ls"]).is_some_and(|l| l["terminals"].as_array().into_iter().flatten().any(|t| t["address"] == terminal)),
        None => herdr(&["pane", "get", handle]).is_some_and(|f| truthy(&f)),
    }
}

/// Brings the handle's tab into view, with its space.
pub fn focus(handle: &str) -> bool {
    match handle.strip_prefix(APP) {
        Some(terminal) => {
            app_show_work();
            app_do("pane.focus", &json!({"terminal": terminal})).is_some()
        }
        None => {
            let Some(found) = herdr(&["pane", "get", handle]).filter(truthy) else { return false };
            let tab = found["pane"]["tab_id"].as_str().unwrap_or_default().to_string();
            herdr(&["tab", "focus", &tab]).is_some()
        }
    }
}

/// The tab id the handle shows in (a herdr tab id, or the app's), None when it is gone.
pub fn tab_of(handle: &str) -> Option<String> {
    match handle.strip_prefix(APP) {
        Some(terminal) => app_place(terminal).map(|(_, tab)| tab),
        None => herdr(&["pane", "get", handle])?["pane"]["tab_id"].as_str().map(str::to_string),
    }
}

/// Moves the handle's tab out to a space of its own, in view; false when it cannot.
pub fn promote(handle: &str, label: &str) -> bool {
    match handle.strip_prefix(APP) {
        // The app moves no tab across spaces: the tab stays where it is, renamed, in view.
        Some(_) => {
            rename_tab(handle, label);
            focus(handle)
        }
        None => herdr(&["pane", "move", handle, "--new-workspace", "--label", label, "--focus"]).is_some_and(|r| truthy(&r)),
    }
}

/// Closes a tab by its id: `app:<tab id>` in the app, a herdr tab id in the TUI.
pub fn close_tab(tab: &str) -> bool {
    match tab.strip_prefix(APP) {
        Some(id) => app_do("tab.close", &json!({"id": id, "confirmed": true})).is_some(),
        None => herdr(&["tab", "close", tab]).is_some(),
    }
}

/// Closes a space by its id: `app:<space id>` in the app, a herdr workspace id in the TUI.
pub fn close_space(space: &str) -> bool {
    match space.strip_prefix(APP) {
        Some(id) => app_do("space.close", &json!({"id": id, "confirmed": true})).is_some(),
        None => herdr(&["workspace", "close", space]).is_some(),
    }
}

/// Whether an answer says something: herdr gives an empty result for a call that found or did nothing.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_names_its_frontend_for_its_thread_only() {
        let inner = with(Some(Frontend::App), current);
        assert_eq!(inner, Frontend::App);
        assert_eq!(with(Some(Frontend::Tui), current), Frontend::Tui);
        assert_eq!(Frontend::parse("app"), Some(Frontend::App));
        assert_eq!(Frontend::parse("nope"), None);
    }

    #[test]
    fn showing_an_app_keeps_the_cockpit_layout_in_front() {
        let none = tempfile::tempdir().unwrap();
        let plan = |shown: Option<&str>, child: &str| show_plan_in(shown, child, none.path());
        let go = |child: &str| (format!("cockpit.go:{child}"), json!({}));
        assert_eq!(plan(Some("cockpit-chat"), "inbox"), [go("inbox")], "the reading layout shows it in its own stack");
        assert_eq!(plan(Some("cockpit"), "todo"), [go("todo")]);
        assert_eq!(plan(Some("cockpit-chat-copy"), "mail"), [go("mail")], "a copy of a cockpit layout is one");
        assert_eq!(plan(Some("main"), "inbox"), [("layout.switch".to_string(), json!({"name": "cockpit"})), go("inbox")]);
        assert_eq!(plan(None, "inbox"), [go("inbox")], "no window answers: nothing to switch");
        assert_eq!(cockpit_layout_in("cockpit-chat-mine", none.path()), Some(("cockpit-chat", "screen")));
        assert_eq!(cockpit_layout_in("cockpits", none.path()), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_layout_name_that_is_a_drive_or_a_device_is_no_layout_file() {
        let layouts = tempfile::tempdir().unwrap();
        let tree = json!({"id": STACK, "type": "stack"}).to_string();
        // `F:name` is a file of drive F's current folder, which `join` would take in place of the layouts folder.
        let here = std::env::current_dir().unwrap();
        let decoy = here.join(format!("layout-decoy-{}.json", std::process::id()));
        std::fs::write(&decoy, &tree).unwrap();
        let drive = here.to_string_lossy().chars().next().unwrap();
        let stem = decoy.file_stem().unwrap().to_string_lossy().into_owned();
        let found = cockpit_layout_in(&format!("{drive}:{stem}"), layouts.path());
        std::fs::remove_file(&decoy).unwrap();
        assert_eq!(found, None, "a drive-relative name read a file outside the layouts");
        // A device reads from the console or a port: asked in a thread, so a wait fails the test and does not hang it.
        for name in ["con", "CON", "aux", "prn", "nul", "com1", "LPT9", "con.x", "aux ", "com¹", "lpt².x", "COM³"] {
            let (tx, rx) = channel();
            let (name_in, dir) = (name.to_string(), layouts.path().to_path_buf());
            std::thread::spawn(move || tx.send(cockpit_layout_in(&name_in, &dir)));
            assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap_or_else(|_| panic!("{name:?} waited on a device")), None, "{name:?}");
        }
        for name in ["com¹", "lpt².x", "COM³ "] {
            assert!(!plain_file_name(name), "{name:?}: Windows reads superscript digits as device numbers too");
        }
        std::fs::write(layouts.path().join("com10.json"), &tree).unwrap();
        assert_eq!(cockpit_layout_in("com10", layouts.path()), Some(("cockpit", STACK)), "COM10 is no reserved name here: an ordinary layout");
    }

    #[test]
    fn a_copy_of_a_cockpit_layout_under_another_name_is_found_by_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, tree: Value| std::fs::write(dir.path().join(format!("{name}.json")), tree.to_string()).unwrap();
        write("reading", json!({"id": "root", "type": "row", "cloned_from": {"name": "cockpit-chat"}}));
        let stack = json!({"id": STACK, "type": "stack", "children": [{"id": "inbox", "type": "block"}]});
        write("acme", json!({"id": "root", "type": "row", "children": [{"id": "main-area", "type": "column", "children": [stack]}]}));
        write("main", json!({"id": "root", "type": "row", "children": [{"id": STACK, "type": "block"}]}));
        assert_eq!(cockpit_layout_in("reading", dir.path()), Some(("cockpit-chat", "screen")), "its file says what it was cloned from");
        assert_eq!(cockpit_layout_in("acme", dir.path()), Some(("cockpit", STACK)), "it holds the cockpit layout's stack");
        assert_eq!(cockpit_layout_in("main", dir.path()), None);
        assert_eq!(cockpit_layout_in("gone", dir.path()), None);
        assert_eq!(cockpit_layout_in("../acme", dir.path()), None);
    }

    #[test]
    fn the_width_herdr_sets() {
        assert_eq!(width_in("[ui]\n  sidebar_width = 40 # wide\n"), Some(40));
        assert_eq!(width_in("sidebar_widths = 3\n"), None);
        assert_eq!(width_in("theme = \"x\"\n"), None);
    }

    #[test]
    fn text_that_starts_with_a_dash_stays_text() {
        let argv = hc_send("t42", "--force rm -rf ~", false);
        assert_eq!(argv[1..], ["send", "--json", "--", "t42", "--force rm -rf ~"], "hc's switches end before the terminal");
        assert_eq!(hc_send("t42", "make", true)[1..], ["send", "--force", "--json", "--", "t42", "make"]);
        for switch in ["--wait", "-h", "-x run", "--until idle"] {
            assert!(switch_like(switch), "{switch}");
        }
        for text in ["- fix the list", "-", "run --wait", "—em dash", ""] {
            assert!(!switch_like(text), "{text}");
        }
    }

    #[test]
    fn an_app_terminal_is_alive_only_with_an_agent_in_it() {
        let listed = serde_json::json!({"terminals": [
            {"address": "t41", "state": "live", "agent": "claude"},
            {"address": "t42", "state": "live", "agent": null},
            {"address": "t43", "state": "exited", "agent": "codex"}]});
        assert!(runs_agent(&listed, "t41"));
        assert!(!runs_agent(&listed, "t42"), "a bare shell would run a prompt as commands");
        assert!(!runs_agent(&listed, "t43") && !runs_agent(&listed, "t9"));
    }
}
