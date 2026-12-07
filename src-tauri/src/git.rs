//! Recent commits of the git repository a folder is in, for the sidebar's Git box.
//! Mirrored by `Log` and `Commit` in src/gitLog.ts.

use serde::Serialize;
use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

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
    /// The commit HEAD points at, or None before the first commit (or outside a repository).
    pub head: Option<String>,
    /// HEAD is still the `known` commit the caller passed, so `commits` and `more`
    /// were not read again: the caller keeps the ones it has.
    pub unchanged: bool,
    pub commits: Vec<Commit>,
    /// There are older commits.
    pub more: bool,
}

impl Log {
    fn outside() -> Log {
        Log { repo: None, branch: None, head: None, unchanged: false, commits: Vec::new(), more: false }
    }
}

/// The most commits one call lists, so a limit from the page cannot overflow or ask for everything.
pub const MAX_LIMIT: usize = 1000;
/// How long one git command may run before it is stopped, so a hung repository
/// (a dead network mount, say) cannot hold a worker thread.
const DEADLINE: Duration = Duration::from_secs(10);
/// Git's message for a folder outside any repository (in the C locale).
const NOT_A_REPO: &str = "fatal: not a git repository";
/// Separates the fields of one commit in `git log`'s output.
const SEP: char = '\u{1f}';
/// Variables that would point git at another repository than the folder's.
const REPO_VARS: [&str; 6] = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY"];

/// Runs `cmd` to the end, or stops it once it has run for `deadline`.
fn output_within(mut cmd: Command, deadline: Duration) -> Result<Output, String> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "git was not found".to_string(),
        _ => format!("could not run git: {e}"),
    })?;
    // Read on threads, so a full pipe cannot stall the command while it is waited on.
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        })
    };
    let stdout = read(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let stderr = read(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git took longer than {} seconds, so it was stopped", deadline.as_secs_f32()));
            }
            Err(e) => return Err(format!("could not wait for git: {e}")),
        }
    };
    Ok(Output { status, stdout: stdout.join().unwrap_or_default(), stderr: stderr.join().unwrap_or_default() })
}

/// What a git command did: printed `out` and succeeded, or failed with `code` (None if
/// stopped by a signal) and its message.
enum Ran {
    Ok(String),
    Failed { code: Option<i32>, message: String },
}

/// Runs git in `dir` with `args`. Err only when git could not be run (or ran too long).
fn git(dir: &str, args: &[&str]) -> Result<Ran, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    // Messages are matched in English, and git never refreshes the index (which takes a
    // lock Claude's own git commands may need) while reading.
    cmd.env("GIT_OPTIONAL_LOCKS", "0").env("LC_ALL", "C");
    for var in REPO_VARS {
        cmd.env_remove(var);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = output_within(cmd, DEADLINE)?;
    if out.status.success() {
        return Ok(Ran::Ok(String::from_utf8_lossy(&out.stdout).into_owned()));
    }
    let printed = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let message = if printed.is_empty() { format!("git {} failed ({})", args[0], out.status) } else { printed };
    Ok(Ran::Failed { code: out.status.code(), message })
}

/// The output of a git command that must succeed.
fn must(ran: Ran) -> Result<String, String> {
    match ran {
        Ran::Ok(out) => Ok(out),
        Ran::Failed { message, .. } => Err(message),
    }
}

/// The newest `limit` (at most `MAX_LIMIT`) commits of the repository `dir` is in,
/// reached from HEAD; a leading `~` in `dir` is the home folder. When HEAD is still
/// `known`, the commits are not read again (see `Log::unchanged`). A folder outside
/// any repository gives a `Log` with no `repo`; a missing folder, or one git refuses
/// to read (such as one owned by someone else, or the inside of `.git`), is an error.
pub fn log(dir: &str, limit: usize, known: Option<&str>) -> Result<Log, String> {
    let dir = crate::session::expand_tilde(dir);
    if !std::path::Path::new(&dir).is_dir() {
        return Err(format!("{dir} is not a folder"));
    }
    let repo = match git(&dir, &["rev-parse", "--show-toplevel"])? {
        Ran::Ok(out) => out.trim_end_matches(['\n', '\r']).to_string(),
        Ran::Failed { message, .. } if message.starts_with(NOT_A_REPO) => return Ok(Log::outside()),
        Ran::Failed { message, .. } => return Err(message),
    };
    // With --quiet, a detached HEAD fails with code 1 and says nothing; anything else is a failure.
    let branch = match git(&dir, &["symbolic-ref", "--quiet", "--short", "HEAD"])? {
        Ran::Ok(out) => Some(out.trim().to_string()).filter(|b| !b.is_empty()),
        Ran::Failed { code: Some(1), message } if !message.starts_with("fatal:") && !message.starts_with("error:") => None,
        Ran::Failed { message, .. } => return Err(message),
    };
    let head = match git(&dir, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])? {
        Ran::Ok(out) => out.trim().to_string(),
        // A branch with no commits yet; a detached HEAD always names a commit.
        Ran::Failed { code: Some(1), .. } if branch.is_some() => {
            return Ok(Log { repo: Some(repo), branch, ..Log::outside() });
        }
        Ran::Failed { message, .. } => return Err(message),
    };
    if known == Some(head.as_str()) {
        return Ok(Log { repo: Some(repo), branch, head: Some(head), unchanged: true, ..Log::outside() });
    }
    let limit = limit.clamp(1, MAX_LIMIT);
    let count = format!("--max-count={}", limit + 1);
    let format = format!("--format=%H{SEP}%h{SEP}%an{SEP}%at{SEP}%s");
    let out = must(git(&dir, &["log", "--no-color", "--no-show-signature", &count, &format, &head, "--"])?)?;
    let mut commits = out.lines().filter(|l| !l.is_empty()).map(parse).collect::<Result<Vec<_>, _>>()?;
    let more = commits.len() > limit;
    commits.truncate(limit);
    Ok(Log { repo: Some(repo), branch, head: Some(head), unchanged: false, commits, more })
}

/// One line of `git log`'s output in the format `log` asks for. The subject is the
/// rest of the line, so a separator inside it stays part of it.
fn parse(line: &str) -> Result<Commit, String> {
    let bad = || format!("git log printed a line misag cannot read: {line:?}");
    let mut f = line.splitn(5, SEP);
    let mut next = || f.next().ok_or_else(bad);
    let (hash, short, author, time, subject) = (next()?, next()?, next()?, next()?, next()?);
    Ok(Commit {
        hash: hash.into(),
        short: short.into(),
        author: author.into(),
        time: time.parse::<i64>().map_err(|_| bad())? * 1000,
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
        if matches!(git(dir.to_str().unwrap(), &["rev-parse", "--show-toplevel"]).unwrap(), Ran::Ok(_)) {
            return;
        }
        let log = log(dir.to_str().unwrap(), 10, None).unwrap();
        assert_eq!(log, Log::outside());
    }

    #[test]
    fn a_missing_folder_is_an_error() {
        let dir = crate::test_support::temp_dir("git-missing").join("gone");
        assert!(log(dir.to_str().unwrap(), 10, None).unwrap_err().contains("is not a folder"));
    }

    #[test]
    fn a_repository_without_commits_lists_none() {
        let dir = repo("git-empty");
        let log = log(dir.to_str().unwrap(), 10, None).unwrap();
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
        let log = log(dir.join("sub").to_str().unwrap(), 2, None).unwrap();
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
    fn exactly_limit_commits_have_no_more() {
        let dir = repo("git-exact");
        for subject in ["One", "Two"] {
            run(&dir, &["commit", "--quiet", "--allow-empty", "-m", subject]);
        }
        let log = log(dir.to_str().unwrap(), 2, None).unwrap();
        assert_eq!(log.commits.len(), 2);
        assert!(!log.more);
    }

    #[test]
    fn a_huge_limit_is_capped_instead_of_overflowing() {
        let dir = repo("git-huge");
        run(&dir, &["commit", "--quiet", "--allow-empty", "-m", "Only"]);
        let log = log(dir.to_str().unwrap(), usize::MAX, None).unwrap();
        assert_eq!(log.commits.len(), 1);
    }

    #[test]
    fn a_failure_other_than_no_repository_is_an_error() {
        let dir = repo("git-inside-git");
        // Inside .git there is no work tree, which git refuses with its own message.
        let err = log(dir.join(".git").to_str().unwrap(), 10, None).unwrap_err();
        assert!(!err.is_empty());
        assert!(!err.contains("not a git repository"), "{err}");
    }

    #[test]
    fn a_known_head_skips_reading_the_commits_again() {
        let dir = repo("git-known");
        run(&dir, &["commit", "--quiet", "--allow-empty", "-m", "Only"]);
        let first = log(dir.to_str().unwrap(), 10, None).unwrap();
        let head = first.head.clone().unwrap();
        assert_eq!(head, first.commits[0].hash);
        let again = log(dir.to_str().unwrap(), 10, Some(&head)).unwrap();
        assert!(again.unchanged);
        assert!(again.commits.is_empty());
        run(&dir, &["commit", "--quiet", "--allow-empty", "-m", "Next"]);
        let moved = log(dir.to_str().unwrap(), 10, Some(&head)).unwrap();
        assert!(!moved.unchanged);
        assert_eq!(moved.commits.len(), 2);
    }

    #[test]
    fn a_line_that_does_not_parse_is_an_error() {
        assert!(parse("abc").is_err());
        assert!(parse(&format!("h{SEP}s{SEP}a{SEP}soon{SEP}subject")).is_err());
        let c = parse(&format!("h{SEP}s{SEP}a{SEP}12{SEP}a{SEP}b")).unwrap();
        assert_eq!((c.time, c.subject.as_str()), (12_000, "a\u{1f}b"));
    }

    #[test]
    fn a_command_past_its_deadline_is_stopped() {
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        let started = std::time::Instant::now();
        let err = output_within(cmd, std::time::Duration::from_millis(200)).unwrap_err();
        assert!(err.contains("took longer than"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
    }

    #[test]
    fn a_detached_head_has_no_branch() {
        let dir = repo("git-detached");
        run(&dir, &["commit", "--quiet", "--allow-empty", "-m", "Only"]);
        run(&dir, &["checkout", "--quiet", "--detach"]);
        let log = log(dir.to_str().unwrap(), 10, None).unwrap();
        assert_eq!(log.branch, None);
        assert_eq!(log.commits.len(), 1);
        assert!(!log.more);
    }
}
