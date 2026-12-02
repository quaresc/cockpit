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

#[test]
fn restore_screen_uses_the_roaming_config_directory() {
    let home = fixture();
    for name in ["herdr-app.exe", "hc.exe"] {
        std::fs::copy(env!("CARGO_BIN_EXE_cockpit"), home.path().join("bin").join(name)).unwrap();
    }
    for rel in ["app/layouts/cockpit.json", "app/mods/cockpit/main.js"] {
        let path = home.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "{}").unwrap();
    }
    let core = home.path().join("roaming/herdr-core");
    std::fs::create_dir_all(&core).unwrap();
    std::fs::write(core.join("config.toml"), "restore_screen = true\n").unwrap();
    let got = report(home.path());
    let check = got["checks"].as_array().unwrap().iter().find(|c| c["id"] == "app.restoreScreen").unwrap();
    assert_eq!(check["message"], "herdr-core shows each terminal's last screen after a reboot");
}

#[test]
fn restore_screen_ignores_a_unix_style_config_under_home() {
    let home = fixture();
    for name in ["herdr-app.exe", "hc.exe"] {
        std::fs::copy(env!("CARGO_BIN_EXE_cockpit"), home.path().join("bin").join(name)).unwrap();
    }
    for rel in ["app/layouts/cockpit.json", "app/mods/cockpit/main.js"] {
        let path = home.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "{}").unwrap();
    }
    let core = home.path().join(".config/herdr-core");
    std::fs::create_dir_all(&core).unwrap();
    std::fs::write(core.join("config.toml"), "restore_screen = true\n").unwrap();
    let got = report(home.path());
    let check = got["checks"].as_array().unwrap().iter().find(|c| c["id"] == "app.restoreScreen").unwrap();
    assert_ne!(check["message"], "herdr-core shows each terminal's last screen after a reboot");
}
