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
  /** Lists the newest `limit` commits of the repository `dir` is in. */
  list(dir: string, limit: number): Promise<Log>;
  errorText(err: unknown): string;
  /** How the box names the repository's folder. */
  folderLabel(path: string): string;
}

export interface GitLog {
  /** Reads the commits again if the active tab's folder changed since the last read. */
  follow(): void;
  /** Reads the commits again. */
  reload(): Promise<void>;
}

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
  let failure: string | null = null;
  let limit = PAGE_SIZE;
  /** What is on screen, so a read that changes nothing leaves the rows alone. */
  let rendered = "";
  /** Counts reads, so an answer overtaken by a later read is dropped. */
  let reads = 0;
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
    const state = JSON.stringify([dir, log, failure, commits.map((c) => age(c.time))]);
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

  async function reload(): Promise<boolean> {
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
      return true;
    }
    try {
      const got = await opts.list(dir, limit);
      if (read !== reads) return true;
      logged = null;
      log = got;
      failure = null;
      render();
      return true;
    } catch (err) {
      if (read !== reads) return false;
      const message = `Commits could not be read: ${opts.errorText(err)}. The reload button tries again.`;
      if (message !== logged) console.error("misag: could not read the git log", err);
      logged = message;
      failure = message;
      render();
      return false;
    }
  }

  loadMore.onclick = async () => {
    loadMore.disabled = true;
    limit += PAGE_SIZE;
    try {
      if (!(await reload())) limit = Math.max(PAGE_SIZE, limit - PAGE_SIZE);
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
  };
}
