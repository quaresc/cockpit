//! A plan an agent leaves in a file for the person to review: on its row while it rests, numbered per rewrite.

use cockpit_agents::gui::driven_row;
use serde_json::{Value, json};

const SESSION: &str = "9d2e0000-0000-4000-8000-000000000412";

#[test]
fn a_plan_left_for_review_is_on_the_row_until_the_person_answers_it() {
    let home = tempfile::tempdir().unwrap();
    // SAFETY: the only test of this binary.
    unsafe {
        std::env::set_var("HOME", home.path());
        std::env::remove_var("CLAUDE_CONFIG_DIR");
        std::env::remove_var("XDG_CACHE_HOME");
    }
    let folder = home.path().join(".claude/projects/-w-api");
    std::fs::create_dir_all(&folder).unwrap();
    let file = home.path().join("drafts/plan-for-review.md");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let human = |text: &str| json!({"type": "user", "cwd": "/w/api", "origin": {"kind": "human"}, "message": {"content": text}});
    let mut lines = vec![human("Plan: daily quotas")];
    let row = |lines: &[Value], working: bool| {
        std::fs::write(folder.join(format!("{SESSION}.jsonl")), lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        let summary =
            json!({"key": "claude:demo-412", "agent": "claude", "cwd": "/w/api", "session": SESSION, "working": working, "pending": [], "started": 1});
        driven_row(&summary, None, &Value::Null, &Value::Null, None, &Value::Null)["plan"].clone()
    };
    let plan = |lines: &mut Vec<Value>, words: &str| {
        std::fs::write(&file, words).unwrap();
        let input = json!({"file_path": file, "content": words});
        lines.push(json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "tool_use", "id": "t", "name": "Write", "input": input}]}}));
    };
    assert_eq!(row(&lines, false), Value::Null, "no plan yet");
    plan(&mut lines, "# Daily quotas\n\n1. Add the column");
    assert_eq!(row(&lines, true), Value::Null, "it is still at work");
    assert_eq!(row(&lines, false), json!({"view": "plan-9d2e0000-1", "title": "Daily quotas"}));
    lines.push(human("On the plan: per account"));
    assert_eq!(row(&lines, false), Value::Null);
    plan(&mut lines, "# Daily quotas per account");
    assert_eq!(row(&lines, false), json!({"view": "plan-9d2e0000-2", "title": "Daily quotas per account"}));
    lines.push(human("Start the plan"));
    assert_eq!(row(&lines, false), Value::Null);
}
