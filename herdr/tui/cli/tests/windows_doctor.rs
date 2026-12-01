#![cfg(windows)]

//! Doctor checks use the Windows scripts directory on an isolated home.

use serde_json::Value;
use std::path::Path;
use std::process::Command;

fn report(home: &Path) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_cockpit"))
        .args(["doctor", "--json"])
        .env_clear()
        .env("SystemRoot", std::env::var_os("SystemRoot").unwrap())
        .env("PATH", home.join("bin"))
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("LOCALAPPDATA", home.join("local"))
        .env("APPDATA", home.join("roaming"))
        .env("COCKPIT_HERDR_DIR", home.join("scripts"))
        .env("COCKPIT_PUBLISHED_URL", "off")
        .env("HERDR_APP_HOME", home.join("app"))
        .output()
        .unwrap();
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("{e}: {} {}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

fn fixture() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    for dir in ["bin", "scripts", ".config/cockpit"] {
        std::fs::create_dir_all(home.path().join(dir)).unwrap();
    }
    std::fs::write(home.path().join("scripts/cockpit.sh"), "").unwrap();
    home
}

#[test]
fn app_install_fix_uses_the_real_scripts_directory() {
    let home = fixture();
    std::fs::copy(env!("CARGO_BIN_EXE_cockpit"), home.path().join("bin/herdr-app.exe")).unwrap();
    let report = report(home.path());
    let checks = report["checks"].as_array().unwrap();
    assert_eq!(checks.iter().find(|c| c["id"] == "install.link").unwrap()["status"], "pass");
    let fix = checks.iter().find(|c| c["id"] == "app.layout").unwrap()["fix"]["command"].as_str().unwrap();
    // The runner's temp dir can be an 8.3 short path; doctor reports the long one, so match the last two components only.
    let tail = format!("{}\\scripts", home.path().file_name().unwrap().to_string_lossy());
    assert!(fix.contains(&tail), "{fix}");
    assert!(fix.ends_with("/cockpit.sh app install"), "{fix}");
    assert!(!fix.contains(".config/cockpit/herdr"));
}
