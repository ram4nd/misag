import { age } from "./history";

/** Mirrors `git::Commit` in src-tauri/src/git.rs. */
export interface Commit {
  hash: string;
  /** The abbreviated hash git prints for it. */
  short: string;
  author: string;
  /** The author date, in unix milliseconds. */
  time: number;
  /** The first line of its message. */
  subject: string;
}

/** Mirrors `git::Log` in src-tauri/src/git.rs. */
export interface Log {
  /** The repository's top folder, or null when the folder is not in a repository. */
  repo: string | null;
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null;
  /** The commit HEAD points at, or null before the first commit. */
  head: string | null;
  /** HEAD is still the `known` commit asked about, so `commits` and `more` were not read again. */
  unchanged: boolean;
  commits: Commit[];
  /** There are older commits. */
  more: boolean;
}

/** Commits shown at first, and added by each Load more. */
const PAGE_SIZE = 20;

export interface GitLogOptions {
  /** The Git toolbox in the sidebar. */
  box: HTMLElement;
  /** The active tab's folder, or undefined when no tab is open or its folder is not known yet. */
  dir(): string | undefined;
  /** Lists the newest `limit` commits of the repository `dir` is in; not again while HEAD is still `known`. */
  list(dir: string, limit: number, known?: string): Promise<Log>;
  errorText(err: unknown): string;
  /** How the box names the repository's folder. */
  folderLabel(path: string): string;
}

export interface GitLog {
  /** Reads the commits again if the active tab's folder changed since the last read. */
  follow(): void;
  /** Reads the commits again. */
  reload(): Promise<void>;
  /** Reads the commits again, unless a read is still running (the timer's read). */
  poll(): void;
}

/** How a read ended: shown, failed (and shown as failed), or overtaken by a later read. */
type Read = "ok" | "failed" | "stale";

/** The Git toolbox: the newest commits of the repository the active tab's folder is in. */
export function createGitLog(opts: GitLogOptions): GitLog {
  const list = opts.box.querySelector<HTMLUListElement>(".commits")!;
  const repoEl = opts.box.querySelector<HTMLElement>(".repo")!;
  const hint = opts.box.querySelector<HTMLElement>(".hint")!;
  const error = opts.box.querySelector<HTMLElement>(".error")!;
  const loadMore = opts.box.querySelector<HTMLButtonElement>(".load-more")!;
  /** The folder last read (or being read), and what it gave. */
  let dir: string | undefined;
  let log: Log | null = null;
  /** The limit `log` was read with, so a poll at that limit can ask whether HEAD moved. */
  let readLimit = 0;
  let failure: string | null = null;
  let limit = PAGE_SIZE;
  /** What is on screen, so a read that changes nothing leaves the rows alone. */
  let rendered = "";
  /** Counts reads, so an answer overtaken by a later read is dropped. */
  let reads = 0;
  /** Reads still running. */
  let pending = 0;
  /** The failure last logged, so one that lasts is not logged on every poll. */
  let logged: string | null = null;

  const span = (className: string, textContent: string) => Object.assign(document.createElement("span"), { className, textContent });

  function row(c: Commit): HTMLLIElement {
    const li = document.createElement("li");
    li.title = `${c.subject}\n${c.hash}\n${c.author}, ${new Date(c.time).toLocaleString()}`;
    const meta = span("meta", "");
    meta.append(span("hash", c.short), span("author", c.author), span("age", age(c.time)));
    li.append(span("subject", c.subject), meta);
    return li;
  }

  function render() {
    const commits = log?.commits ?? [];
    // HEAD and the count stand for the commits; ages are included, so they stay current.
    const state = JSON.stringify([dir, log?.repo, log?.branch, log?.head, log?.more, commits.length, failure, commits.map((c) => age(c.time))]);
    if (state === rendered) return;
    rendered = state;
    list.replaceChildren(...commits.map(row));
    loadMore.hidden = !log?.more;
    repoEl.hidden = !log?.repo;
    if (log?.repo) repoEl.textContent = `${opts.folderLabel(log.repo)}${log.branch ? ` · ${log.branch}` : " (detached)"}`;
    repoEl.title = log?.repo ?? "";
    error.hidden = !failure;
    error.textContent = failure ?? "";
    const message =
      dir === undefined ? "Open a tab to see the commits of its folder."
      : !log ? ""
      : !log.repo ? `${opts.folderLabel(dir)} is not in a git repository.`
      : !commits.length ? "No commits yet."
      : "";
    hint.textContent = message;
    hint.hidden = !message || !error.hidden;
  }

  async function reload(): Promise<Read> {
    const read = ++reads;
    const next = opts.dir();
    if (next !== dir) {
      // Another folder: what was shown belongs to the last one.
      dir = next;
      log = null;
      failure = null;
      limit = PAGE_SIZE;
    }
    if (dir === undefined) {
      render();
      return "ok";
    }
    // Only a read of the same commits can be skipped while HEAD stays put.
    const known = log?.head && readLimit === limit ? log.head : undefined;
    const asked = limit;
    pending++;
    try {
      const got = await opts.list(dir, limit, known);
      if (read !== reads) return "stale";
      logged = null;
      log = got.unchanged && log ? { ...got, commits: log.commits, more: log.more } : got;
      readLimit = asked;
      failure = null;
      render();
      return "ok";
    } catch (err) {
      if (read !== reads) return "stale";
      const message = `Commits could not be read: ${opts.errorText(err)}. The reload button tries again.`;
      if (message !== logged) console.error("misag: could not read the git log", err);
      logged = message;
      failure = message;
      render();
      return "failed";
    } finally {
      pending--;
    }
  }

  loadMore.onclick = async () => {
    loadMore.disabled = true;
    limit += PAGE_SIZE;
    try {
      // A read overtaken by a later one (which asked for this page too) keeps it.
      if ((await reload()) === "failed") limit = Math.max(PAGE_SIZE, limit - PAGE_SIZE);
    } finally {
      loadMore.disabled = false;
    }
  };
  render();
  return {
    follow: () => {
      if (opts.dir() !== dir) void reload();
    },
    reload: async () => {
      await reload();
    },
    poll: () => {
      // A slow repository would otherwise pile up reads, one every poll.
      if (!pending) void reload();
    },
  };
}
