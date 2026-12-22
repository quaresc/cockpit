#![cfg(windows)]

//! Automatic updates stay disabled on the Windows port.

use std::process::Command;

#[test]
fn update_entry_points_refuse_before_running_scripts() {
    let home = tempfile::tempdir().unwrap();
    let marker = home.path().join("ran-update");
    std::fs::write(home.path().join("update.sh"), format!("touch '{}'\n", marker.display())).unwrap();
    for args in [vec!["update"], vec!["focus", "update"]] {
        let out = Command::new(env!("CARGO_BIN_EXE_cockpit"))
            .args(args)
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("COCKPIT_HERDR_DIR", home.path())
            .env_remove("HC_TERMINAL_ID")
            .env_remove("HC_TERMINAL_SOCKET")
            .env_remove("HC_SCOPE")
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("Automatic update unavailable on the Windows build"));
        assert!(!marker.exists());
        assert!(!home.path().join(".cache/cockpit/update.log").exists());
    }
}
