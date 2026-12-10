#![cfg(windows)]

//! App commands retain the environment supplied by an isolated window.

use std::process::Command;

#[test]
fn app_commands_keep_the_given_window_home_and_return_the_pane() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("acme's window");
    std::fs::create_dir(&home).unwrap();
    let app = root.path().join("herdr-app.cmd");
    std::fs::write(&app, "@echo off\r\nif not \"%~1\"==\"do\" exit /b 3\r\nif not \"%~2\"==\"pane.split\" exit /b 4\r\n> \"%HERDR_APP_HOME%\\called\" echo called\r\necho {\"pane\":\"acme-pane\"}\r\n").unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_cockpit"))
        .args(["--env", &format!("HERDR_APP_HOME={}", home.display()), "app", "do", "pane.split", r#"{"direction":"right"}"#])
        .env("HERDR_APP_BIN", &app)
        .env_remove("HC_TERMINAL_ID")
        .env_remove("HC_TERMINAL_SOCKET")
        .env_remove("HC_SCOPE")
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap(), serde_json::json!({"pane":"acme-pane"}));
    assert!(home.join("called").is_file());
}

#[test]
fn an_invalid_app_command_is_refused_before_it_reaches_herdr() {
    let out = Command::new(env!("CARGO_BIN_EXE_cockpit"))
        .args(["app", "do", "pane.split", "not json"])
        .env("HERDR_APP_BIN", "no-such-acme-program")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("invalid JSON"));
}

#[test]
fn app_command_and_json_reach_herdr_as_arguments_never_as_shell_text() {
    let root = tempfile::tempdir().unwrap();
    let app = root.path().join("herdr-app.cmd");
    let seen = root.path().join("seen");
    std::fs::write(&app, format!("@echo off\r\n> \"{}\" echo \"%~2\"\r\necho {{\"pane\":\"acme-pane\"}}\r\n", seen.display())).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_cockpit"))
        .current_dir(root.path())
        .args(["app", "do", "pane.split & echo pwned > pwned.txt", r#"{"folder":"C:/acme/a b & echo x > pwned.txt"}"#])
        .env("HERDR_APP_BIN", &app)
        .env_remove("HC_TERMINAL_ID")
        .env_remove("HC_TERMINAL_SOCKET")
        .env_remove("HC_SCOPE")
        .output()
        .unwrap();
    assert!(!root.path().join("pwned.txt").exists(), "a command or a JSON body is never run as shell text");
    // Either herdr got the whole text as one argument, or Rust refused to start the batch file with it.
    if out.status.success() {
        assert_eq!(std::fs::read_to_string(&seen).unwrap().trim(), "\"pane.split & echo pwned > pwned.txt\"");
    } else {
        eprintln!("refused: {}", String::from_utf8_lossy(&out.stderr));
    }
}
