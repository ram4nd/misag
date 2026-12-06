//! Recent commits of the git repository a folder is in, for the sidebar's Git box.
//! Mirrored by `Log` and `Commit` in src/gitLog.ts.

use serde::Serialize;
use std::process::Command;

/// One commit, newest first in `Log::commits`.
#[derive(Serialize, Debug, PartialEq)]
pub struct Commit {
    pub hash: String,
    /// The abbreviated hash git prints for it.
    pub short: String,
    pub author: String,
    /// The author date, in unix milliseconds.
    pub time: i64,
    /// The first line of its message.
    pub subject: String,
}

/// What the Git box shows for a folder.
#[derive(Serialize, Debug, PartialEq)]
pub struct Log {
    /// The repository's top folder, or None when the folder is not in a repository.
    pub repo: Option<String>,
    /// The checked-out branch, or None when HEAD is detached (or outside a repository).
    pub branch: Option<String>,
    pub commits: Vec<Commit>,
    /// There are older commits.
    pub more: bool,
}

/// Separates the fields of one commit in `git log`'s output.
const SEP: char = '\u{1f}';

/// Runs git in `dir` with `args`: its output, or what it printed on failure.
fn git(dir: &str, args: &[&str]) -> Result<Result<String, String>, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    // Reading must not take the index lock that Claude's own git commands may need,
    // and messages are matched in English.
    cmd.env("GIT_OPTIONAL_LOCKS", "0").env("LC_ALL", "C");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "git was not found".to_string(),
        _ => format!("could not run git: {e}"),
    })?;
    if out.status.success() {
        Ok(Ok(String::from_utf8_lossy(&out.stdout).into_owned()))
    } else {
        Ok(Err(String::from_utf8_lossy(&out.stderr).trim().to_string()))
    }
}

/// The newest `limit` commits of the repository `dir` is in, reached from HEAD.
/// A folder outside any repository gives a `Log` with no `repo`; a missing folder,
/// or one git refuses to read (such as one owned by someone else), is an error.
pub fn log(dir: &str, limit: usize) -> Result<Log, String> {
    let dir = crate::session::expand_tilde(dir);
    if !std::path::Path::new(&dir).is_dir() {
        return Err(format!("{dir} is not a folder"));
    }
    let repo = match git(&dir, &["rev-parse", "--show-toplevel"])? {
        Ok(out) => out.trim_end_matches(['\n', '\r']).to_string(),
        Err(msg) if msg.contains("not a git repository") => {
            return Ok(Log { repo: None, branch: None, commits: Vec::new(), more: false });
        }
        Err(msg) => return Err(msg),
    };
    let branch = git(&dir, &["symbolic-ref", "--quiet", "--short", "HEAD"])?
        .ok()
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty());
    // A repository without commits yet has nothing to list.
    if git(&dir, &["rev-parse", "--verify", "--quiet", "HEAD"])?.is_err() {
        return Ok(Log { repo: Some(repo), branch, commits: Vec::new(), more: false });
    }
    let count = format!("--max-count={}", limit + 1);
    let format = format!("--format=%H{SEP}%h{SEP}%an{SEP}%at{SEP}%s");
    let out = git(&dir, &["log", "--no-color", "--no-show-signature", &count, &format, "HEAD", "--"])??;
    let mut commits: Vec<Commit> = out.lines().filter_map(parse).collect();
    let more = commits.len() > limit;
    commits.truncate(limit);
    Ok(Log { repo: Some(repo), branch, commits, more })
}

/// One line of `git log`'s output in the format `log` asks for.
fn parse(line: &str) -> Option<Commit> {
    let mut f = line.splitn(5, SEP);
    let (hash, short, author, time, subject) = (f.next()?, f.next()?, f.next()?, f.next()?, f.next()?);
    Some(Commit {
        hash: hash.into(),
        short: short.into(),
        author: author.into(),
        time: time.parse::<i64>().ok()? * 1000,
        subject: subject.into(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Runs git in `dir` as a fixed author, ignoring the user's own settings.
    fn run(dir: &std::path::Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", "1700000000 +0000")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo(name: &str) -> std::path::PathBuf {
        let dir = crate::test_support::temp_dir(name);
        run(&dir, &["init", "--quiet", "--initial-branch=main"]);
        dir
    }

    #[test]
    fn a_folder_outside_a_repository_has_no_repo() {
        let dir = crate::test_support::temp_dir("git-none");
        // The temp folder itself might sit in a repository on some machines.
        if git(dir.to_str().unwrap(), &["rev-parse", "--show-toplevel"]).unwrap().is_ok() {
            return;
        }
        let log = log(dir.to_str().unwrap(), 10).unwrap();
        assert_eq!(log, Log { repo: None, branch: None, commits: Vec::new(), more: false });
    }

    #[test]
    fn a_missing_folder_is_an_error() {
        let dir = crate::test_support::temp_dir("git-missing").join("gone");
        assert!(log(dir.to_str().unwrap(), 10).unwrap_err().contains("is not a folder"));
    }

    #[test]
    fn a_repository_without_commits_lists_none() {
        let dir = repo("git-empty");
        let log = log(dir.to_str().unwrap(), 10).unwrap();
        assert!(log.repo.is_some());
        assert_eq!(log.branch.as_deref(), Some("main"));
        assert!(log.commits.is_empty());
        assert!(!log.more);
    }

    #[test]
    fn lists_the_newest_commits_first_from_a_subfolder() {
        let dir = repo("git-log");
        for subject in ["First", "Second | with a bar", "Third"] {
            run(&dir, &["commit", "--quiet", "--allow-empty", "-m", subject, "-m", "Body"]);
        }
        std::fs::create_dir(dir.join("sub")).unwrap();
        let log = log(dir.join("sub").to_str().unwrap(), 2).unwrap();
        let top = std::fs::canonicalize(&dir).unwrap();
        assert_eq!(std::fs::canonicalize(log.repo.unwrap()).unwrap(), top);
        assert_eq!(log.branch.as_deref(), Some("main"));
        let subjects: Vec<_> = log.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, ["Third", "Second | with a bar"]);
        assert!(log.more);
        let c = &log.commits[0];
        assert_eq!((c.author.as_str(), c.time, c.hash.len()), ("Ada", 1_700_000_000_000, 40));
        assert!(c.hash.starts_with(&c.short));
    }

    #[test]
    fn a_detached_head_has_no_branch() {
        let dir = repo("git-detached");
        run(&dir, &["commit", "--quiet", "--allow-empty", "-m", "Only"]);
        run(&dir, &["checkout", "--quiet", "--detach"]);
        let log = log(dir.to_str().unwrap(), 10).unwrap();
        assert_eq!(log.branch, None);
        assert_eq!(log.commits.len(), 1);
        assert!(!log.more);
    }
}
