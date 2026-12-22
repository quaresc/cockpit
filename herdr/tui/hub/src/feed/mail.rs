//! My mail through the hub's own mail server (the config's `mail` section): the store's `mail` document, the new
//! unread messages worth a notification, and the threads read whole, kept a week in ~/.cache/cockpit/mail/.

use std::collections::HashSet;
use std::path::PathBuf;
use std::time::Duration;

use cockpit_connectors::mail;
use cockpit_connectors::tools::{Mapped, Tools};
use serde_json::{Value, json};

use crate::value::list;

/// A thread read whole is kept this long.
const KEEP_THREADS: Duration = Duration::from_secs(7 * 86_400);

/// The ids `notified` keeps, so a message that leaves the list and comes back is not announced again.
const KEEP_NOTIFIED: usize = 300;

/// How many threads one round reads ahead, so a full inbox fills over a few rounds without holding the feed up.
const READ_AHEAD: usize = 10;

/// My inbox through the mail server, with the dates kept by thread, and the threads of the listed messages read ahead
/// over the same connection, so opening one is instant; None when no server serves the `mail` section.
pub fn fetch(raw: &Value, config: &Value) -> Option<Result<(Vec<Value>, Value), String>> {
    let server = crate::feed::mcp::server(raw, config, "mail")?;
    let mapping = mail::mapping(&raw["mail"]);
    let dates = crate::store::global().get("mail")["dates"].clone();
    Some(crate::feed::mcp::with(&server, async |c| {
        let tools = Mapped { connection: c, section: &mapping };
        let (messages, dates) = mail::inbox(&tools, &mapping, &dates).await?;
        let ahead = if tools.has("get") { READ_AHEAD } else { 0 };
        for message in messages.iter().filter(|m| !kept_fresh(m)).take(ahead) {
            let id = message["id"].as_str().unwrap_or_default();
            if !id.is_empty() {
                keep_thread(id, mail::thread(&tools, &mapping, message).await);
            }
        }
        Ok((messages, dates))
    }))
}

/// Whether the message's thread is kept, read since the message's date: a reply landing makes it stale.
pub fn kept_fresh(message: &Value) -> bool {
    let Some(doc) = cockpit_core::files::load(&thread_path(message["id"].as_str().unwrap_or_default())) else { return false };
    let date = message["date"].as_str().and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok()).map_or(0, |d| d.timestamp_millis());
    doc["error"].is_null() && doc["at"].as_i64().unwrap_or(0) >= date
}

/// The `mail` document after a fetch: its messages but the ones archived a moment ago, the dates kept by thread, and
/// every unread one in `notified`; a failed fetch keeps the messages and says why.
pub fn merge(doc: &Value, fetched: Result<(Vec<Value>, Value), String>, now: u64) -> Value {
    match fetched {
        Ok((messages, dates)) => {
            let archived = mail::live_archived(&doc["archived"], now);
            let messages: Vec<Value> = messages.into_iter().filter(|m| !mail::is_archived(m, &archived)).collect();
            let unread: Vec<Value> = messages.iter().filter(|m| m["unread"] == true).map(|m| m["id"].clone()).collect();
            let fresh: HashSet<&Value> = unread.iter().collect();
            let kept = list(&doc["notified"]).iter().filter(|id| !fresh.contains(id)).cloned();
            let notified: Vec<Value> = unread.iter().cloned().chain(kept).take(KEEP_NOTIFIED).collect();
            let mut merged = json!({"at": now, "by": "hub", "messages": messages, "notified": notified, "dates": dates});
            if !archived.is_empty() {
                merged["archived"] = archived.into();
            }
            merged
        }
        Err(error) => {
            let mut doc = if doc.is_object() { doc.clone() } else { json!({"at": 0, "by": "hub", "messages": [], "notified": []}) };
            doc["error"] = json!(error);
            doc
        }
    }
}

/// The `mail` document with a message archived at `now`: out of the list, and kept out of the next listings.
pub fn archived(doc: &Value, message: &Value, now: u64) -> Value {
    let mut doc = doc.clone();
    let Some(messages) = doc.get_mut("messages").and_then(Value::as_array_mut) else { return doc };
    messages.retain(|m| m["id"] != message["id"]);
    let mut archived = mail::live_archived(&doc["archived"], now);
    archived.push(mail::archived_entry(message, now));
    doc["archived"] = archived.into();
    doc
}

/// The `mail` document with that message's archiving forgotten, so the next listing brings it back.
pub fn unarchived(doc: &Value, id: &str) -> Value {
    let mut doc = doc.clone();
    let Some(archived) = doc.get_mut("archived").and_then(Value::as_array_mut) else { return doc };
    archived.retain(|a| a["id"] != id);
    if archived.is_empty()
        && let Some(fields) = doc.as_object_mut()
    {
        fields.remove("archived");
    }
    doc
}

/// The unread messages new since the last fetch, as notifications (title, body, click); none on the first fetch, and
/// one summing them up past three.
pub fn news(before: &Value, after: &Value) -> Vec<(String, String, String)> {
    if !before.is_object() || before["at"].as_u64().unwrap_or(0) == 0 || after["error"].is_string() {
        return Vec::new();
    }
    let known: HashSet<&Value> = list(&before["notified"]).iter().collect();
    // Only mail newer than any listed before: a longer listing brings older unread mail in, which is not news.
    let stamp = |m: &Value| m["date"].as_str().and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok()).map_or(0, |d| d.timestamp_millis());
    let newest = list(&before["messages"]).iter().map(stamp).max().unwrap_or(0);
    let new: Vec<&Value> = list(&after["messages"]).iter().filter(|m| m["unread"] == true && !known.contains(&m["id"]) && stamp(m) > newest).collect();
    let text = |m: &Value, key: &str| m[key].as_str().unwrap_or_default().to_string();
    if new.len() > 3 {
        let lines: Vec<String> = new.iter().take(3).map(|m| format!("{}: {}", text(m, "fromName"), text(m, "subject"))).collect();
        return vec![(format!("✉️ {} new messages", new.len()), format!("{}\n…", lines.join("\n")), "space:mail".into())];
    }
    new.iter()
        .map(|m| {
            let subject = text(m, "subject");
            (format!("✉️ {}", text(m, "fromName")), if subject.is_empty() { text(m, "snippet") } else { subject }, format!("mail:{}", text(m, "id")))
        })
        .collect()
}

/// The folder of the threads read whole.
pub fn threads_dir() -> PathBuf {
    cockpit_core::files::cache().join("mail")
}

/// Where a message's thread is kept, as `{at, id, messages, error?}`.
pub fn thread_path(id: &str) -> PathBuf {
    threads_dir().join(format!("{}.json", mail::cache_name(id)))
}

/// Keeps a thread read whole, or why it could not be read.
pub fn keep_thread(id: &str, read: Result<Vec<Value>, String>) {
    let mut doc = json!({"at": super::now_ms(), "id": id, "messages": []});
    match read {
        Ok(messages) => doc["messages"] = Value::from(messages),
        Err(error) => doc["error"] = Value::from(error.chars().take(300).collect::<String>()),
    }
    let _ = cockpit_core::files::write(&thread_path(id), &doc);
}

/// The message as the `mail` document lists it, else its id alone (its thread then taken for its own).
pub fn listed(id: &str) -> Value {
    let doc = crate::store::global().get("mail");
    list(&doc["messages"]).iter().find(|m| m["id"] == id).cloned().unwrap_or_else(|| json!({"id": id, "threadId": id}))
}

/// Drops the threads, pages and marks older than a week.
pub fn prune_threads() {
    for entry in std::fs::read_dir(threads_dir()).into_iter().flatten().flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > KEEP_THREADS);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A message dated by its id's letter: a at 10:01, b at 10:02…
    fn message(id: &str, unread: bool) -> Value {
        let minute = id.bytes().next().map_or(0, |b| b - b'a' + 1);
        json!({"id": id, "fromName": "Ana", "subject": format!("About {id}"), "url": format!("https://mail/{id}"), "unread": unread,
               "date": format!("2026-11-04T10:{minute:02}:00Z")})
    }

    #[test]
    fn a_fetch_keeps_the_unread_ids_and_a_failure_keeps_the_messages() {
        let before = json!({"at": 5, "by": "hub", "messages": [message("a", true)], "notified": ["a", "gone"], "error": "Mail: old"});
        let dates = json!({"b": "2026-11-04T10:02:00Z"});
        let after = merge(&before, Ok((vec![message("b", true), message("c", false)], dates.clone())), 9);
        assert_eq!(after, json!({"at": 9, "by": "hub", "messages": [message("b", true), message("c", false)], "notified": ["b", "a", "gone"], "dates": dates}));
        let failed = merge(&after, Err("Mail: HTTP 502".into()), 12);
        assert_eq!((&failed["messages"], &failed["dates"], &failed["at"], &failed["error"]), (&after["messages"], &dates, &json!(9), &json!("Mail: HTTP 502")));
        assert_eq!(merge(&Value::Null, Err("x".into()), 1)["messages"], json!([]));
    }

    #[test]
    fn an_archived_message_stays_out_of_the_fetches_until_its_archiving_fails_or_ages() {
        let first = merge(&Value::Null, Ok((vec![message("b", true), message("a", true)], json!({}))), 1_000);
        let left = archived(&first, &message("b", true), 2_000);
        assert_eq!(left["messages"], json!([message("a", true)]));
        assert_eq!(left["archived"][0]["id"], "b");
        // The mail server lists it a while longer, under the id the move gave it.
        let mut moved = message("b", true);
        moved["id"] = "b-moved".into();
        let listing = || Ok((vec![moved.clone(), message("a", true)], json!({})));
        let second = merge(&left, listing(), 3_000);
        assert_eq!((&second["messages"], &second["notified"]), (&json!([message("a", true)]), &json!(["a", "b"])));
        assert_eq!(news(&left, &second), [], "what was archived is no news");
        assert_eq!(second["archived"], left["archived"]);
        let back = merge(&unarchived(&second, "b"), listing(), 4_000);
        assert_eq!(back["messages"], json!([moved, message("a", true)]), "a failed archive brings it back");
        assert!(back.get("archived").is_none());
        let later = merge(&second, listing(), 2_000 + 10 * 60_000);
        assert_eq!((later["messages"].as_array().unwrap().len(), later.get("archived")), (2, None));
        assert_eq!(archived(&Value::Null, &message("b", true), 5), Value::Null, "no mail yet: nothing to keep");
    }

    #[test]
    fn news_fires_for_a_new_unread_thread_dated_by_a_peek() {
        // A summary listing carries no dates: the thread's comes from the peek, as `dates` keeps it.
        let undated =
            |id: &str, unread: bool| json!({"id": id, "threadId": id, "fromName": "Maya", "subject": format!("About {id}"), "unread": unread, "date": ""});
        let first = merge(&Value::Null, Ok((vec![message("a", true), undated("x", false)], json!({"a": "2026-11-04T10:01:00Z"}))), 1);
        let second = merge(
            &first,
            Ok((vec![message("b", true), message("a", true), undated("x", false)], json!({"a": "2026-11-04T10:01:00Z", "b": "2026-11-04T10:02:00Z"}))),
            2,
        );
        assert_eq!(news(&first, &second), [("✉️ Ana".to_string(), "About b".to_string(), "mail:b".to_string())]);
    }

    #[test]
    fn news_is_the_unread_messages_not_announced_yet() {
        let first = merge(&Value::Null, Ok((vec![message("a", true)], json!({}))), 1);
        assert_eq!(news(&Value::Null, &first), [], "the first fetch announces nothing");
        let second = merge(&first, Ok((vec![message("b", true), message("c", false), message("a", true)], json!({}))), 2);
        assert_eq!(news(&first, &second), [("✉️ Ana".to_string(), "About b".to_string(), "mail:b".to_string())]);
        let many: Vec<Value> = ["d", "e", "f", "g"].iter().map(|id| message(id, true)).collect();
        let third = merge(&second, Ok((many, json!({}))), 3);
        let told = news(&second, &third);
        assert_eq!((told.len(), told[0].0.as_str(), told[0].2.as_str()), (1, "✉️ 4 new messages", "space:mail"));
        assert!(told[0].1.starts_with("Ana: About d\nAna: About e"));
        assert_eq!(news(&third, &merge(&third, Err("down".into()), 4)), []);
        let older = merge(&third, Ok((vec![message("c", true), message("g", true)], json!({}))), 5);
        assert_eq!(news(&third, &older), [], "an older unread message the listing brings in is no news");
    }
}
