//! A unified diff read into files and lines (`git_diff`, `new_file` and `parse_patch`), then painted: each
//! line in its file type's syntax colours, the words a changed line changed marked against the line it replaced.

use std::io::Read;
use std::ops::Range;
use std::process::Command;
use std::sync::LazyLock;

use ratatui::style::Style;
use regex::Regex;
use similar::{Algorithm, ChangeTag};

use cockpit_core::theme::{BLUE, dim, fg};

use crate::highlight::{Grammars, token_for_path};

static HUNK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap());
/// Past this many lines a diff stays plain: painting it would take seconds.
const PAINTED_LINES: usize = 20_000;
/// Longer lines are not compared word by word.
const COMPARED_BYTES: usize = 2_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Hunk,
    Add,
    Del,
    Same,
    Note,
}

pub struct Line {
    pub kind: Kind,
    pub old: Option<usize>,
    pub new: Option<usize>,
    pub text: String,
    /// The text in coloured pieces, each true when the word-level diff says it changed.
    pub paint: Vec<(String, Style, bool)>,
}

pub struct File {
    pub path: String,
    /// The path it had before, when git says it was renamed.
    pub old_path: Option<String>,
    /// Git compares it as bytes: it has no lines to show.
    pub binary: bool,
    /// Its size in bytes as the working tree has it, when it is binary and there: `with_sizes` fills it.
    pub size: Option<u64>,
    pub added: usize,
    pub removed: usize,
    pub lines: Vec<Line>,
}

impl File {
    fn push(&mut self, kind: Kind, old: Option<usize>, new: Option<usize>, text: &str) {
        self.lines.push(Line { kind, old, new, text: text.to_string(), paint: Vec::new() });
    }
}

/// Files of a unified diff: their path (and the old one of a rename), counts and lines, or that they are binary. A hunk's
/// own counts say where it ends, so a removed `-- x` or an added `++ x` line is not taken for a file header.
pub fn parse_patch(patch: &str) -> Vec<File> {
    let (mut files, mut old, mut new): (Vec<File>, usize, usize) = (Vec::new(), 0, 0);
    let (mut old_left, mut new_left) = (0usize, 0usize);
    const SKIPPED: [&str; 10] = ["index ", "new file", "deleted file", "similarity", "dissimilarity", "rename ", "copy ", "old mode", "new mode", "--- "];
    for raw in patch.lines() {
        if old_left > 0 || new_left > 0 {
            let Some(current) = files.last_mut() else { break };
            if let Some(text) = raw.strip_prefix('+') {
                current.added += 1;
                current.push(Kind::Add, None, Some(new), text);
                (new, new_left) = (new + 1, new_left.saturating_sub(1));
            } else if let Some(text) = raw.strip_prefix('-') {
                current.removed += 1;
                current.push(Kind::Del, Some(old), None, text);
                (old, old_left) = (old + 1, old_left.saturating_sub(1));
            } else if raw.starts_with('\\') {
                current.push(Kind::Note, None, None, raw);
            } else {
                current.push(Kind::Same, Some(old), Some(new), raw.get(1..).unwrap_or(""));
                (old, new, old_left, new_left) = (old + 1, new + 1, old_left.saturating_sub(1), new_left.saturating_sub(1));
            }
            continue;
        }
        if let Some(rest) = raw.strip_prefix("diff --git ") {
            let path = rest.split_once(" b/").map_or(rest, |(_, b)| b).to_string();
            files.push(File { path, old_path: None, binary: false, size: None, added: 0, removed: 0, lines: Vec::new() });
            continue;
        }
        // A plain `diff -u` has no `diff --git` line: its `--- ` starts the file.
        if raw.starts_with("--- ") && files.last().is_none_or(|f| !f.lines.is_empty()) {
            let path = raw[4..].split('\t').next().unwrap_or_default();
            let path = path.strip_prefix("a/").unwrap_or(path).to_string();
            files.push(File { path, old_path: None, binary: false, size: None, added: 0, removed: 0, lines: Vec::new() });
            continue;
        }
        if raw.starts_with('\\') {
            if let Some(current) = files.last_mut() {
                current.push(Kind::Note, None, None, raw);
            }
            continue;
        }
        let Some(current) = files.last_mut() else { continue };
        if let Some(path) = raw.strip_prefix("+++ ").map(|p| p.split('\t').next().unwrap_or_default()) {
            if path != "/dev/null" {
                current.path = path.strip_prefix("b/").unwrap_or(path).to_string();
            }
        } else if let Some(m) = HUNK.captures(raw) {
            let number = |i: usize, default: usize| m.get(i).map_or(default, |g| g.as_str().parse().unwrap_or(0));
            (old, old_left, new, new_left) = (number(1, 0), number(2, 1), number(3, 0), number(4, 1));
            current.push(Kind::Hunk, None, None, raw);
        } else if let Some(path) = raw.strip_prefix("rename from ").or_else(|| raw.strip_prefix("copy from ")) {
            current.old_path = Some(path.to_string());
        } else if raw.starts_with("Binary files ") && raw.ends_with(" differ") {
            current.binary = true;
        } else if !raw.is_empty() && !SKIPPED.iter().any(|s| raw.starts_with(s)) {
            current.push(Kind::Note, None, None, raw);
        }
    }
    files
}

/// The binary files' sizes, read from the repo's working tree.
pub fn with_sizes(mut files: Vec<File>, repo: &str) -> Vec<File> {
    for file in files.iter_mut().filter(|f| f.binary) {
        file.size = std::fs::metadata(std::path::Path::new(repo).join(&file.path)).ok().map(|m| m.len());
    }
    files
}

/// The byte ranges of a removed and an added line that changed.
type Changed = (Vec<Range<usize>>, Vec<Range<usize>>);

/// The byte ranges of `old` and `new` the word-level diff says changed; None when the lines share too little for word
/// marks to help.
fn changed(old: &str, new: &str) -> Option<Changed> {
    if old.len() > COMPARED_BYTES || new.len() > COMPARED_BYTES {
        return None;
    }
    let (mut o, mut n, mut same) = (0, 0, 0);
    let (mut gone, mut came) = (Vec::new(), Vec::new());
    for (tag, piece) in similar::utils::diff_unicode_words(Algorithm::Myers, old, new) {
        let len = piece.len();
        match tag {
            ChangeTag::Equal => {
                same += piece.trim().len();
                (o, n) = (o + len, n + len);
            }
            ChangeTag::Delete => {
                gone.push(o..o + len);
                o += len;
            }
            ChangeTag::Insert => {
                came.push(n..n + len);
                n += len;
            }
        }
    }
    let longest = old.trim().len().max(new.trim().len());
    (same * 5 >= longest * 2).then_some((gone, came))
}

/// Pieces split where the ranges start and end, the pieces inside them marked.
fn mark(pieces: Vec<(String, Style, bool)>, ranges: &[Range<usize>]) -> Vec<(String, Style, bool)> {
    let mut out = Vec::new();
    let mut at = 0;
    for (text, style, _) in pieces {
        let end = at + text.len();
        let mut cuts: Vec<usize> = ranges.iter().flat_map(|r| [r.start, r.end]).filter(|c| *c > at && *c < end).collect();
        cuts.sort_unstable();
        cuts.dedup();
        let mut from = at;
        for cut in cuts.into_iter().chain([end]) {
            if cut > from && text.is_char_boundary(from - at) && text.is_char_boundary(cut - at) {
                let inside = ranges.iter().any(|r| r.start <= from && cut <= r.end);
                out.push((text[from - at..cut - at].to_string(), style, inside));
                from = cut;
            }
        }
        at = end;
    }
    out
}

fn expand(text: &str) -> String {
    text.replace('\t', "    ")
}

/// Colours every line for its file's type, each side of a hunk painted as one text, then marks changed words.
fn paint_file(file: &mut File, mut grammars: Option<&mut Grammars>) {
    let token = token_for_path(&file.path);
    let mut start = 0;
    while start < file.lines.len() {
        let end = file.lines[start + 1..].iter().position(|l| l.kind == Kind::Hunk).map_or(file.lines.len(), |at| start + 1 + at);
        for old in [true, false] {
            let side: Vec<usize> =
                (start..end).filter(|&i| matches!((file.lines[i].kind, old), (Kind::Same, _) | (Kind::Del, true) | (Kind::Add, false))).collect();
            let texts: Vec<String> = side.iter().map(|&i| expand(&file.lines[i].text)).collect();
            let painted = match grammars.as_deref_mut() {
                Some(grammars) => grammars.paint(&token, &texts),
                None => texts.into_iter().map(|t| vec![(t, Style::new())]).collect(),
            };
            for (i, pieces) in side.into_iter().zip(painted) {
                // A line both sides share takes the new side's colours.
                if old && file.lines[i].kind == Kind::Same {
                    continue;
                }
                file.lines[i].paint = pieces.into_iter().map(|(t, s)| (t, s, false)).collect();
            }
        }
        start = end;
    }
    for line in &mut file.lines {
        match line.kind {
            Kind::Hunk => line.paint = vec![(expand(&line.text), fg(BLUE), false)],
            Kind::Note => line.paint = vec![(expand(&line.text), dim(), false)],
            _ => {}
        }
    }
    // A run of removed lines followed by added ones: each pair compared word by word.
    let mut i = 0;
    while i < file.lines.len() {
        let dels = file.lines[i..].iter().take_while(|l| l.kind == Kind::Del).count();
        let adds = file.lines[i + dels..].iter().take_while(|l| l.kind == Kind::Add).count();
        for k in 0..dels.min(adds) {
            let (a, b) = (i + k, i + dels + k);
            if let Some((gone, came)) = changed(&expand(&file.lines[a].text), &expand(&file.lines[b].text)) {
                file.lines[a].paint = mark(std::mem::take(&mut file.lines[a].paint), &gone);
                file.lines[b].paint = mark(std::mem::take(&mut file.lines[b].paint), &came);
            }
        }
        i += (dels + adds).max(1);
    }
}

/// The patch read and painted, ready to draw.
pub fn prepare(patch: &str) -> Vec<File> {
    let mut files = parse_patch(patch);
    let colour = files.iter().map(|f| f.lines.len()).sum::<usize>() <= PAINTED_LINES;
    let mut grammars = (colour && !files.is_empty()).then(Grammars::default);
    for file in &mut files {
        paint_file(file, grammars.as_mut());
    }
    files
}

/// An untracked file as git would show it added, read here rather than by one git process per file.
fn new_file(repo: &str, path: &str) -> String {
    let head = format!("diff --git a/{path} b/{path}\nnew file mode 100644\n");
    let mut raw = Vec::new();
    let Ok(file) = std::fs::File::open(std::path::Path::new(repo).join(path)) else { return String::new() };
    if file.take(1_000_000).read_to_end(&mut raw).is_err() {
        return String::new();
    }
    if raw.is_empty() {
        return head;
    }
    if raw.contains(&0) {
        return format!("{head}Binary files /dev/null and b/{path} differ\n");
    }
    let text = String::from_utf8_lossy(&raw);
    let mut lines: Vec<&str> = text.split('\n').collect();
    let ends_cleanly = lines.last() == Some(&"");
    if ends_cleanly {
        lines.pop();
    }
    let body: String = lines.iter().map(|l| format!("+{l}\n")).collect::<String>() + if ends_cleanly { "" } else { "\\ No newline at end of file\n" };
    let count = if lines.len() != 1 { format!("1,{}", lines.len()) } else { "1".into() };
    format!("{head}--- /dev/null\n+++ b/{path}\n@@ -0,0 +{count} @@\n{body}")
}

/// What `git diff` prints for `revs` in the repo, or why it failed.
fn diff(repo: &str, revs: &[&str]) -> Result<String, String> {
    let out = Command::new("git").arg("-C").arg(repo).arg("diff").args(revs).arg("--").output().map_err(|err| format!("git did not answer: {err}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() { format!("git diff {} failed", revs.join(" ")) } else { err })
}

/// The repo's working tree against `base`, untracked files included as new ones.
pub fn git_diff(repo: &str, base: Option<&str>) -> Result<String, String> {
    let patch = diff(repo, &[base.unwrap_or("HEAD")])?;
    let untracked = Command::new("git").arg("-C").arg(repo).args(["ls-files", "--others", "--exclude-standard"]).output();
    let untracked = untracked.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    let extra: String = untracked.lines().filter(|f| !f.is_empty()).take(30).map(|f| new_file(repo, f)).collect();
    Ok(patch + &extra)
}

/// The committed changes from `from` to `to`, two revisions: a branch that is not checked out has no working tree to add.
pub fn git_diff_range(repo: &str, from: &str, to: &str) -> Result<String, String> {
    diff(repo, &[from, to])
}

/// The patch of one side of the working tree, or of a commit, limited to `paths` when some are named: `staged` the
/// index against HEAD, `unstaged` the working tree against the index (untracked files among `paths` as new ones), and a
/// commit against its first parent (a root commit against nothing).
pub fn git_diff_part(repo: &str, part: &str, commit: Option<&str>, paths: &[String]) -> Result<String, String> {
    let mut args: Vec<String> = match (part, commit) {
        ("staged", _) => vec!["diff".into(), "--cached".into()],
        ("commit", Some(sha)) => ["diff-tree", "-p", "--root", "-m", "--first-parent", "--no-commit-id", sha].map(str::to_string).to_vec(),
        ("commit", None) => return Err("no commit named".into()),
        _ => vec!["diff".into()],
    };
    args.extend(["--no-color", "--no-ext-diff", "--"].map(str::to_string));
    args.extend(paths.iter().cloned());
    let out = Command::new("git").arg("-C").arg(repo).args(&args).output().map_err(|err| format!("git did not answer: {err}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("git {} failed", args[0]) } else { err });
    }
    let mut patch = String::from_utf8_lossy(&out.stdout).into_owned();
    if part == "unstaged" {
        let mut ls = Command::new("git");
        ls.arg("-C").arg(repo).args(["ls-files", "--others", "--exclude-standard", "--"]).args(paths);
        let untracked = ls.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        patch.extend(untracked.lines().filter(|f| !f.is_empty()).take(30).map(|f| new_file(repo, f)));
    }
    Ok(patch)
}

/// About 1 MB of diff: 30 files of 10 hunks, then one file of 1500 small hunks.
#[cfg(test)]
pub(crate) fn large_patch() -> String {
    let mut out = String::new();
    for f in 0..30 {
        out += &format!("diff --git a/src/mod_{f}.py b/src/mod_{f}.py\n--- a/src/mod_{f}.py\n+++ b/src/mod_{f}.py\n");
        for h in 0..10 {
            let at = 1 + h * 100;
            out += &format!("@@ -{at},36 +{at},40 @@ def quota_{h}(plan):\n");
            for k in 0..32 {
                out += &format!(" ctx_{k} = compute_daily_limit(plan, used, grace={k}) + remaining_calls_{h}\n");
            }
            for k in 0..4 {
                out += &format!("-    old_limit_{k} = limits[plan] * {k} + offset_for(plan, {h})\n");
                out += &format!("+    new_limit_{k} = limits[plan] * {k} + offset_for(plan, {h}) + GRACE\n");
            }
            for k in 0..4 {
                out += &format!("+    extra_{k} = audit(plan, used, {k})\n");
            }
        }
    }
    out += "diff --git a/src/big.py b/src/big.py\n--- a/src/big.py\n+++ b/src/big.py\n";
    for h in 0..1500 {
        let at = 1 + h * 20;
        out += &format!("@@ -{at},5 +{at},5 @@\n a = {h}\n b = {h}\n-c = old_value_{h}\n+c = new_value_{h}\n d = {h}\n e = {h}\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use ratatui::style::Color;

    const PATCH: &str = "diff --git a/src/a.rs b/src/a.rs\nindex 1..2 100644\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,3 @@\n fn main() {\n-    let x = 1;\n+    let x = 2;\n }\n";

    #[test]
    fn counts_and_numbers() {
        let files = parse_patch(PATCH);
        assert_eq!((files.len(), files[0].path.as_str(), files[0].added, files[0].removed), (1, "src/a.rs", 1, 1));
        let numbers: Vec<(Option<usize>, Option<usize>)> = files[0].lines.iter().map(|l| (l.old, l.new)).collect();
        assert_eq!(numbers, vec![(None, None), (Some(1), Some(1)), (Some(2), None), (None, Some(2)), (Some(3), Some(3))]);
    }

    #[test]
    fn a_rename_keeps_its_old_path_and_a_binary_file_has_no_lines() {
        let patch = "diff --git a/docs/quotas.md b/docs/limits.md\nsimilarity index 100%\nrename from docs/quotas.md\nrename to docs/limits.md\ndiff --git a/logo.png b/logo.png\nnew file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and b/logo.png differ\n";
        let files = parse_patch(patch);
        assert_eq!((files[0].path.as_str(), files[0].old_path.as_deref(), files[0].binary), ("docs/limits.md", Some("docs/quotas.md"), false));
        assert_eq!((files[1].path.as_str(), files[1].binary, files[1].lines.len()), ("logo.png", true, 0));
        let copied = parse_patch("diff --git a/lib/quota.ex b/lib/limit.ex\nsimilarity index 90%\ncopy from lib/quota.ex\ncopy to lib/limit.ex\n");
        assert_eq!((copied[0].path.as_str(), copied[0].old_path.as_deref()), ("lib/limit.ex", Some("lib/quota.ex")), "a copy names where it came from");
    }

    #[test]
    fn marks_the_changed_word_only() {
        let files = prepare(PATCH);
        let marked = |l: &Line| l.paint.iter().filter(|p| p.2).map(|p| p.0.clone()).collect::<String>();
        assert_eq!((marked(&files[0].lines[2]), marked(&files[0].lines[3])), ("1".to_string(), "2".to_string()));
        let text = |l: &Line| l.paint.iter().map(|p| p.0.clone()).collect::<String>();
        assert_eq!(text(&files[0].lines[3]), "    let x = 2;");
    }

    #[test]
    fn a_typescript_diff_keeps_its_colours_and_changed_words() {
        let patch = "diff --git a/q.ts b/q.ts\n--- a/q.ts\n+++ b/q.ts\n@@ -1,3 +1,3 @@\n /** The\n  quota. */\n-const limit = 100;\n+const limit = 200;\n";
        let files = prepare(patch);
        let piece = |l: usize, text: &str| files[0].lines[l].paint.iter().find(|p| p.0 == text).map(|p| (p.1.fg, p.2));
        assert_eq!(piece(2, " quota. */"), Some((Some(Color::Rgb(110, 110, 116)), false)));
        assert_eq!(piece(4, "const"), Some((Some(Color::Rgb(160, 160, 160)), false)));
        assert_eq!(piece(4, "200"), Some((Some(Color::Rgb(255, 199, 153)), true)));
    }

    /// A parsed line by kind, numbers and text.
    type Seen = (Kind, Option<usize>, Option<usize>, String);

    /// Path, counts and lines, the parts of a parsed file git's own diff must agree on.
    fn summary(files: &[File]) -> Vec<(String, usize, usize, Vec<Seen>)> {
        files.iter().map(|f| (f.path.clone(), f.added, f.removed, f.lines.iter().map(|l| (l.kind, l.old, l.new, l.text.clone())).collect())).collect()
    }

    #[test]
    fn a_new_file_reads_like_git_shows_it() {
        let dir = std::env::temp_dir().join(format!("cockpit-show-new-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();
        assert!(Command::new("git").args(["init", "-q", &repo]).status().unwrap().success());
        let files: [(&str, &[u8]); 4] = [("lines.txt", b"a\nb\n"), ("no-newline.txt", b"a"), ("binary.bin", b"\0\x01"), ("empty.txt", b"")];
        for (name, body) in files {
            std::fs::write(dir.join(name), body).unwrap();
        }
        for (name, _) in files {
            let git = Command::new("git").args(["-C", &repo, "diff", "--no-index", "--", "/dev/null", name]).output().unwrap();
            let git = String::from_utf8_lossy(&git.stdout).into_owned();
            assert_eq!(summary(&parse_patch(&new_file(&repo, name))), summary(&parse_patch(&git)), "{name}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    proptest! {
        /// Whatever the patch, parsing ends, every count matches the lines kept, and painting keeps the text.
        #[test]
        fn any_patch_parses(lines in prop::collection::vec(prop_oneof![
            Just("diff --git a/x.rs b/x.rs".to_string()),
            Just("--- a/x.rs".to_string()),
            Just("+++ b/x.rs".to_string()),
            (0usize..9, 0usize..4, 0usize..9, 0usize..4).prop_map(|(a, b, c, d)| format!("@@ -{a},{b} +{c},{d} @@")),
            "[-+ \\\\]?[ -~\t]{0,20}",
            "\\PC{0,12}",
        ], 0..40)) {
            let patch = lines.join("\n");
            let files = prepare(&patch);
            for file in &files {
                prop_assert_eq!(file.added, file.lines.iter().filter(|l| l.kind == Kind::Add).count());
                prop_assert_eq!(file.removed, file.lines.iter().filter(|l| l.kind == Kind::Del).count());
                for line in &file.lines {
                    let painted: String = line.paint.iter().map(|p| p.0.as_str()).collect();
                    prop_assert_eq!(painted, expand(&line.text));
                }
            }
        }
    }
}
