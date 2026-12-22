//! cockpit, the plugin's one binary: the space apps, the show view and the hub run as its subcommands, beside what the
//! plugin's scripts and herdr's events call.

mod act;
mod actions;
mod browse;
mod browser;
mod connect;
mod connector;
mod doctor;
mod find;
mod focus;
mod gui;
mod herdr_config;
mod home;
mod hub_env;
#[cfg(test)]
#[cfg(unix)]
mod hub_restart;
mod launch;
mod mapper;
mod mcp;
mod options;
mod proc;
mod queue;
mod routine;
mod session;
mod setup;
mod shots;
mod space;
mod store;
mod update;
mod usage;

/// mimalloc hands freed pages back to the system soon after: the system allocator kept the tens of megabytes a show
/// picture's draw frees, so an idle pane held them.
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use cockpit_core::platform;
#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::time::Duration;

const USAGE: &str = "cockpit: the spaces' apps, the hub they share and the agents' tools.

    cockpit inbox|runbook|todo|meetings|monitor|routines|review|mail
                                               a space's app (cockpit space adds cockpit-space, which update.sh looks for)
    cockpit space <app>                        keeps that app running in its space; ctrl+c twice in a row leaves it
    cockpit show <name>                        the view an agent session shows beside itself
    cockpit palette                            the launcher herdr opens as a popup (prefix+space); PALETTE_PANE is the pane below
    cockpit start-work [source]                the Start work form herdr opens as a popup (prefix+shift+s): a prompt, a
                                               ticket's key or a PR's URL becomes a worktree, a space and an agent
    cockpit agents [answer|recap|snooze|seen|stop|fork|week]  every agent terminal: who needs you, answered from here
    cockpit agents connect|disconnect [<agent>...]
                                               cockpit's tools (cockpit mcp) in each installed agent's MCP config
    cockpit agents connected                   which agents have them, as JSON
    cockpit usage [--json]                     every agent's limits with their reset, source and freshness, its account,
                                               and the last 7 days' tokens and estimated spend (a popup on a terminal)
    cockpit agent id|argv ...                  an agent's id, or its command line to start, run, resume or fork (cockpit agent for more)
    cockpit search <query>                     what the palette finds, as the hub's JSON: items, the week's events, past sessions
    cockpit mcp                                cockpit's agent tools (show, search, changes, report_step) as a stdio MCP server
    cockpit events [--since 30m|2h|1d|<epoch ms>] [--app inbox|monitor|routines]
                                               what changed in the shared data, newest first, as the hub's JSON (a day by default)
    cockpit hub                                the background process the apps share; the first app that needs it starts it
    cockpit hub ping                           exits 0 when the hub answers within 2 seconds
    cockpit hub start                          starts the hub when none runs, prints {port, token, pid} for the Herdr app
    cockpit hub stop                           stops the hub; nothing starts it again until cockpit hub start
    cockpit hub shown <view>                   the args of every drawn copy of a Herdr app view, as JSON
    cockpit hub view <name> [<args-json>]      a Herdr app view as the hub builds it now, as JSON (its time on stderr)
    cockpit hub act review send|walkthrough|stop_walkthrough <JSON args>
                                               a remote desk's review action, handed to this machine's hub
    cockpit app install|uninstall              the cockpit layout, mod and keys in the Herdr app (cockpit app for more)
    cockpit update                             updates every part of cockpit to the latest release, then restarts what runs it
    cockpit update-apps [herdr folder]         installs the release's binary for the plugin's version
    cockpit actions tab <cwd> <label> [key]   a tab in the actions space, its pane id printed
    cockpit actions sidebar                    the actions space's sessions listed under its sidebar row
    cockpit act <review|ci|rerun|plan|routine> <ref>
                                               what a notification's button does
    cockpit notify [--system] <title> <body> [action] [<label>=<action> ...]
                                               a notification (the Herdr app's toast when it follows the hub, else
                                               the system's; --system: the system's); a click or a button does its action
    cockpit focus <target>                     what a notification's click does (cockpit focus for more)
    cockpit setup-run <command> [args...]      start work's setup command, run as cockpit's own work: the hub takes
                                               nothing only a person does from it or what it starts
    cockpit setup                              picks the frontends, the default agent and the features, writes the config,
                                               wires herdr, the Herdr app and the other agents (/cockpit:setup in Claude Code)
    cockpit options [--json]                   every option section by section: its value, its default, what it takes
    cockpit options set <key> <value>          sets one in ~/.config/cockpit/config.json: on|off, one of a choice's
                                               values, a field's text or a number, checked first (a person at a terminal)
    cockpit options seen [<key>...]            marks options as seen (every one without a key), and the last update shown
    cockpit options new|ask                    what the last update brought, its new options with how to set them (ask:
                                               each one asked in turn, as herdr's popup after an update does)
    cockpit options pending                    exits 0 while the last update, with something to say, was not shown
    cockpit doctor [--all]                     checks every part of cockpit: what is wrong, or with --all every check
    cockpit doctor --json [--cached]           the same checks as data, with getting started and the agents (--cached:
                                               the last report when under ten minutes old)
    cockpit browse ...                         a page in the side browser beside a pane (cockpit browse for more)
    cockpit browser ...                        the Chromium side browser: install, status, profiles (cockpit browser for more)
    cockpit shots ...                          screenshots at phone, tablet and desktop sizes (cockpit shots for more)
    cockpit store ...                          the documents the hub keeps and its leases, for the mod (cockpit store for more)
    cockpit routine run <slug>                 a routine run now and waited for: how it went, what it called, its output
    cockpit resume [look|all|<terminal>|dismiss <terminal>]
                                               the agents a restart stopped, listed, or resumed where they were
                                               (look: notes what runs now first, as the hub does every minute)
    cockpit queue [list|add <terminal> <text>|send <terminal> [all|<id>]|clear <terminal>|pick [terminal]]
                                               an agent's prompt queue (terminal: app:t3 or a herdr pane id)";

type EnvPairs<'a> = Vec<(&'a str, &'a str)>;

/// Splits the leading `--env K=V` pairs off the arguments: the variables, then the command and its arguments.
fn take_env(args: &[String]) -> Result<(EnvPairs<'_>, &[String]), String> {
    let mut vars = Vec::new();
    let mut rest = args;
    while let [flag, pair, tail @ ..] = rest {
        if flag != "--env" {
            break;
        }
        let Some((key, value)) = pair.split_once('=').filter(|(k, _)| !k.is_empty()) else { return Err(format!("--env wants KEY=VALUE, got {pair:?}")) };
        vars.push((key, value));
        rest = tail;
    }
    if rest == ["--env"] {
        return Err("--env wants KEY=VALUE".to_string());
    }
    Ok((vars, rest))
}

fn main() {
    cockpit_core::answer_version("cockpit");
    let all: Vec<String> = std::env::args().skip(1).collect();
    // Applied first, while the process is still single-threaded: it lets a caller that cannot set an environment pass one.
    let args = match take_env(&all) {
        Ok((vars, rest)) => {
            for (key, value) in vars {
                // SAFETY: nothing has started a thread yet; main is still single-threaded here.
                unsafe { std::env::set_var(key, value) };
            }
            rest.to_vec()
        }
        Err(why) => proc::fail(&why),
    };
    let Some((command, rest)) = args.split_first() else { proc::fail(USAGE) };
    // Asking for help is not a mistake: it answers on stdout and exits 0, whole or for one command.
    if matches!(command.as_str(), "--help" | "-h" | "help") {
        println!("{USAGE}");
        return;
    }
    if rest.iter().any(|a| a == "--help" || a == "-h") {
        usage_of(command);
        return;
    }
    match command.as_str() {
        "inbox" => app(cockpit_inbox::run()),
        "start-work" => app(cockpit_inbox::start_work(&rest.join(" "))),
        "runbook" => app(cockpit_runbook::run()),
        "todo" => app(cockpit_todo::run()),
        "meetings" => app(cockpit_meetings::run()),
        "monitor" => app(cockpit_monitor::run()),
        "routines" => app(cockpit_routines::run()),
        "review" => app(cockpit_review::run()),
        "mail" => app(cockpit_mail::run()),
        "show" => app(cockpit_show::run(rest.first().map_or("show", String::as_str))),
        "palette" => app(cockpit_palette::run()),
        "agents" if rest.first().is_some_and(|c| ["connect", "disconnect", "connected"].contains(&c.as_str())) => connect::main(rest),
        "agents" => cockpit_agents::cli::main(rest),
        "session" => session::main(rest),
        "agent" => match launch::run(rest) {
            Ok(line) => println!("{line}"),
            Err(why) => proc::fail(&why),
        },
        "search" => find::search(rest),
        "mcp" => mcp::main(rest),
        "connector" => connector::main(rest),
        "events" => find::events(rest),
        "hub" if rest.is_empty() => gui::hub(),
        "hub" if rest == ["start"] => gui::hub_start(),
        "hub" if rest == ["stop"] => gui::hub_stop(),
        "hub" if rest.len() == 2 && rest[0] == "shown" => gui::hub_shown(&rest[1]),
        "hub" if rest.first().is_some_and(|a| a == "view") => gui::hub_view(&rest[1..]),
        "hub" if rest.first().is_some_and(|a| a == "act") => act::hub_act(&rest[1..]),
        "app" => gui::main(rest),
        "hub" if rest == ["ping"] => std::process::exit(if ping(Duration::from_secs(2)) { 0 } else { 1 }),
        "update" if rest.is_empty() => {
            if cfg!(windows) {
                proc::fail("Automatic update unavailable on the Windows build");
            }
            let script = cockpit_core::files::herdr_dir().join("update.sh");
            let status = platform::args(&mut std::process::Command::new(platform::shell()), [&script]).env("PATH", proc::path()).status();
            std::process::exit(status.ok().and_then(|s| s.code()).unwrap_or(1));
        }
        "update-apps" => update::main(rest),
        "actions" => actions::main(rest),
        "act" => act::main(rest),
        "notify" => notify(rest),
        "focus" => focus::main(rest),
        "setup-run" => setup_run(rest),
        "doctor" => doctor::main(rest),
        "setup" => setup::main(rest),
        "options" => options::main(rest),
        "space" => space::main(rest),
        "browse" => browse::main(rest),
        "browser" => browser::main(rest),
        "shots" => shots::main(rest),
        "store" => store::main(rest),
        "routine" => routine::main(rest),
        "resume" => resume(rest),
        "queue" => queue::main(rest),
        "usage" => usage::main(rest),
        _ => proc::fail(USAGE),
    }
}

/// What USAGE says about one command, on stdout; the whole of it when it names none.
fn usage_of(command: &str) {
    let head = format!("    cockpit {command}");
    let mut lines = Vec::new();
    for line in USAGE.lines() {
        let names = line.starts_with(&head) && line[head.len()..].starts_with([' ', '|']);
        // A command's text runs on over the indented lines under it.
        let continues = !lines.is_empty() && line.starts_with("     ") && !line.trim_start().starts_with("cockpit ");
        if names || continues {
            lines.push(line);
        } else if !lines.is_empty() && !line.trim().is_empty() {
            break;
        }
    }
    if lines.is_empty() {
        println!("{USAGE}");
        return;
    }
    // USAGE indents every line by four spaces; drop those so one command's help reads on its own.
    for line in lines {
        println!("{}", line.strip_prefix("    ").unwrap_or(line));
    }
}

/// The agents a restart stopped: listed as JSON, all resumed, one resumed, or one left stopped.
fn resume(args: &[String]) {
    use cockpit_core::resume;
    let done = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => {
            println!("{}", serde_json::Value::from(resume::lost()));
            return;
        }
        ["look"] => {
            let (record, newly) = resume::remember();
            println!("{}", serde_json::json!({"record": record, "newly_lost": newly}));
            return;
        }
        ["all"] => resume::resume_all(),
        ["dismiss", handle] => {
            resume::dismiss(handle);
            Ok(String::new())
        }
        [handle] => resume::resume(handle),
        _ => Err("cockpit resume [look|all|<terminal>|dismiss <terminal>]".into()),
    };
    match done {
        Ok(note) if !note.is_empty() => println!("{note}"),
        Ok(_) => {}
        Err(err) => proc::fail(&err),
    }
}

/// A system notification with the cockpit icon: a click does the action, each `<label>=<action>` button its own. Any
/// process may run this, so a button's act becomes the row it is about, where the person acts themselves.
fn notify(args: &[String]) {
    let system = args.first().is_some_and(|a| a == "--system");
    let args = if system { &args[1..] } else { args };
    let [title, body, rest @ ..] = args else { proc::fail("cockpit notify [--system] <title> <body> [action] [<label>=<action> ...]") };
    let action = no_act(rest.first().map_or("", String::as_str));
    let buttons: Vec<String> = rest
        .get(1..)
        .unwrap_or_default()
        .iter()
        .filter_map(|b| b.split_once('=').map(|(label, target)| (label, no_act(target))).filter(|(_, t)| !t.is_empty()).map(|(l, t)| format!("{l}={t}")))
        .collect();
    if system { cockpit_core::notify::post_system(title, body, &action, &buttons) } else { cockpit_core::notify::post(title, body, &action, &buttons) }
}

/// A target with its act, if any, turned into the row it is about: the hub runs an act only from a person's own click.
fn no_act(target: &str) -> String {
    let bare = target.strip_prefix(cockpit_core::notify::IN_APP).unwrap_or(target);
    if bare.starts_with("act:") { cockpit_core::notify::to_view(target) } else { target.to_string() }
}

/// Runs a start's setup command under this process and exits as it did: the hub reads the line of parents, so nothing
/// the command or its children ask for passes for the person's.
fn setup_run(args: &[String]) {
    let [program, rest @ ..] = args else { proc::fail("cockpit setup-run <command> [args...]") };
    let status = std::process::Command::new(program).args(rest).status();
    let code = match status {
        Ok(s) => {
            #[cfg(unix)]
            {
                s.code().unwrap_or_else(|| 128 + std::os::unix::process::ExitStatusExt::signal(&s).unwrap_or(1))
            }
            #[cfg(windows)]
            {
                s.code().unwrap_or(1)
            }
        }
        Err(e) => proc::fail(&format!("cockpit setup-run: {program}: {e}")),
    };
    std::process::exit(code);
}

/// An app's end: an error that stopped it is printed, and `cockpit space` starts it again.
fn app(ended: std::io::Result<()>) {
    if let Err(error) = ended {
        proc::fail(&format!("cockpit: {error}"));
    }
}

#[cfg(windows)]
fn ping(timeout: Duration) -> bool {
    cockpit_core::hub::request_if_running(&serde_json::json!({"op": "ping"}), timeout).is_ok_and(|answer| answer["ok"] == true)
}

/// Whether the hub answers a ping on its socket in time; one that is not running is not started.
#[cfg(unix)]
fn ping(timeout: Duration) -> bool {
    let Ok(mut stream) = UnixStream::connect(cockpit_core::hub::socket()) else { return false };
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    if writeln!(stream, "{{\"op\": \"ping\"}}").is_err() {
        return false;
    }
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).is_ok() && serde_json::from_str::<serde_json::Value>(&line).is_ok_and(|answer| answer["ok"] == true)
}

#[cfg(test)]
mod tests {
    use super::take_env;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn only_the_leading_env_pairs_are_taken() {
        let given = args(&["--env", "A=1", "--env", "B=/x y=z", "notify", "--env", "C=3"]);
        let (vars, rest) = take_env(&given).unwrap();
        assert_eq!(vars, [("A", "1"), ("B", "/x y=z")]);
        assert_eq!(rest, args(&["notify", "--env", "C=3"]));
        assert_eq!(take_env(&args(&["hub", "ping"])).unwrap(), (vec![], &args(&["hub", "ping"])[..]));
    }

    #[test]
    fn a_malformed_env_fails_clearly() {
        for bad in [&["--env", "X", "hub"][..], &["--env", "=1", "hub"], &["--env"]] {
            assert!(take_env(&args(bad)).unwrap_err().contains("--env wants KEY=VALUE"), "{bad:?}");
        }
    }
}
