//! The main checkouts in the repos folder, and the folder of a repo.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The main checkouts right in `dir`. A linked worktree or a submodule has a `.git` file, not a folder, so it is not one.
fn right_in(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.join(".git").is_dir()).collect()
}

fn name(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// Each main checkout by its folder's name: those right in `repos`, and those right inside another one that is not
/// hidden. The nearest has a name several share, and none has it when two are as near.
pub fn all(repos: &Path) -> BTreeMap<String, PathBuf> {
    let mut found: BTreeMap<String, Option<PathBuf>> = BTreeMap::new();
    let mut level = right_in(repos);
    while !level.is_empty() {
        let mut named = BTreeMap::new();
        for path in &level {
            named.entry(name(path)).and_modify(|p| *p = None).or_insert_with(|| Some(path.clone()));
        }
        for (name, path) in named {
            found.entry(name).or_insert(path);
        }
        // Links are left out: one can lead back to a checkout already found.
        let searched = level.iter().filter(|p| !name(p).starts_with('.') && !p.is_symlink());
        level = searched.flat_map(|p| right_in(p)).filter(|p| !p.is_symlink()).collect();
    }
    found.into_iter().filter_map(|(name, path)| Some((name, path?))).collect()
}

/// The folder of `repo`: the checkout or worktree of that name right in `repos`, else the one `all` has, else a plain
/// folder right in `repos`; None without any.
pub fn find(repos: &Path, repo: &str) -> Option<PathBuf> {
    let beside = PathBuf::from(format!("{}/{repo}", repos.display()));
    if beside.join(".git").exists() {
        return Some(beside);
    }
    all(repos).remove(repo).or_else(|| beside.is_dir().then_some(beside))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A repos folder with these checkouts, the parents of each made too.
    fn repos(checkouts: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for path in checkouts {
            std::fs::create_dir_all(dir.path().join(path).join(".git")).unwrap();
        }
        dir
    }

    fn listed(dir: &Path) -> Vec<(String, String)> {
        let relative = |p: PathBuf| p.strip_prefix(dir).unwrap().to_string_lossy().replace('\\', "/");
        all(dir).into_iter().map(|(name, path)| (name, relative(path))).collect()
    }

    fn pairs(of: &[(&str, &str)]) -> Vec<(String, String)> {
        of.iter().map(|(name, path)| (name.to_string(), path.to_string())).collect()
    }

    #[test]
    fn checkouts_inside_checkouts_are_found_and_plain_folders_are_not_searched() {
        let dir = repos(&["api", "platform", "platform/web", "platform/web/design", "clients/site"]);
        assert_eq!(listed(dir.path()), pairs(&[("api", "api"), ("design", "platform/web/design"), ("platform", "platform"), ("web", "platform/web")]));
    }

    #[test]
    fn the_nearest_checkout_wins_a_shared_name() {
        let dir = repos(&["platform", "platform/web", "web"]);
        assert_eq!(listed(dir.path()), pairs(&[("platform", "platform"), ("web", "web")]));
    }

    #[test]
    fn a_name_two_checkouts_share_equally_near_is_neither_s() {
        let dir = repos(&["platform", "platform/docs", "tools", "tools/docs", "tools/docs/docs"]);
        assert_eq!(listed(dir.path()), pairs(&[("platform", "platform"), ("tools", "tools")]));
        assert_eq!(find(dir.path(), "docs"), None);
    }

    #[test]
    fn a_hidden_checkout_is_not_searched() {
        let dir = repos(&[".config", ".config/editor", "api"]);
        assert_eq!(listed(dir.path()), pairs(&[(".config", ".config"), ("api", "api")]));
    }

    #[test]
    fn a_submodule_or_linked_worktree_inside_a_checkout_is_not_one() {
        let dir = repos(&["platform"]);
        std::fs::create_dir_all(dir.path().join("platform/vendored")).unwrap();
        std::fs::write(dir.path().join("platform/vendored/.git"), "gitdir: ../.git/modules/vendored\n").unwrap();
        assert_eq!(listed(dir.path()), pairs(&[("platform", "platform")]));
        assert_eq!(find(dir.path(), "vendored"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_checkout_is_not_searched_nor_one_linked_from_inside_another() {
        let dir = repos(&["platform", "platform/web"]);
        std::os::unix::fs::symlink(dir.path().join("platform"), dir.path().join("platform/self")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("platform"), dir.path().join("linked")).unwrap();
        assert_eq!(listed(dir.path()), pairs(&[("linked", "linked"), ("platform", "platform"), ("web", "platform/web")]));
    }

    #[test]
    fn a_folder_right_in_the_repos_folder_wins_unless_it_is_no_checkout() {
        let dir = repos(&["platform", "platform/web"]);
        let web = dir.path().join("web");
        std::fs::create_dir_all(&web).unwrap();
        assert_eq!(find(dir.path(), "web"), Some(dir.path().join("platform/web")));
        std::fs::write(web.join(".git"), "gitdir: ../web.git/worktrees/web\n").unwrap();
        assert_eq!(find(dir.path(), "web"), Some(web), "a worktree of a bare clone");
        std::fs::create_dir_all(dir.path().join("docs")).unwrap();
        assert_eq!(find(dir.path(), "docs"), Some(dir.path().join("docs")), "a plain folder, with no checkout of that name");
        assert_eq!(find(dir.path(), "billing"), None);
    }
}
