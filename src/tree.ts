import { CLAUDE_ICON, icon } from "./icons";
import { folderLabel, WINDOWS } from "./paths";

/** Mirrors `files::Entry` in src-tauri/src/files.rs. */
export interface Entry {
  name: string;
  dir: boolean;
}

/** Mirrors `files::Listing` in src-tauri/src/files.rs. */
export interface Listing {
  /** The directory listed, with `~` expanded. */
  dir: string;
  entries: Entry[];
  truncated: boolean;
  /** Entries left out: hidden, not UTF-8, or unreadable. */
  skipped: number;
}

export interface TreeOptions {
  /** Lists one directory level; a rejection is shown in the tree. */
  list(dir: string): Promise<Listing>;
  /** The text shown for a rejected listing. */
  errorText(err: unknown): string;
  onPickFile(path: string): void;
  /** Opens Claude in a folder, from the Claude button on the folder's row. */
  onOpenClaude(dir: string): void;
}

export interface Tree {
  /** Roots the tree at `dir` unless it already is; a new root starts with its folders closed. */
  setRoot(dir: string): void;
  /**
   * Lists the root again, keeping open folders open. The tree shown, its scroll and focus
   * stay until every open folder is listed again (at most RELOAD_WAIT_MS); a reload while
   * one waits is ignored.
   */
  reload(): void;
  /** The root as listed, with `~` expanded; undefined until it has been listed. */
  listedRoot(): string | undefined;
}

/** How long a reload waits for its open folders before showing the ones still listing as loading. */
export const RELOAD_WAIT_MS = 2000;

/**
 * A lazily listed directory tree in `el`: each folder is listed when it is opened. A
 * reload keeps the scroll of `el`'s parent, which is taken to be what scrolls the tree.
 */
export function createTree(el: HTMLUListElement, opts: TreeOptions): Tree {
  let root: string | undefined;
  let listedRoot: string | undefined;
  /** Folders the user opened, by path; a reload opens them again. */
  const expanded = new Set<string>();
  /** Bumped by each render, so only the latest one is shown. */
  let generation = 0;
  /** Whether a reload is waiting to show its tree; `el` is marked busy meanwhile. */
  const reloading = () => el.hasAttribute("aria-busy");

  function note(text: string, depth: number, error = false): HTMLLIElement {
    const li = document.createElement("li");
    li.className = error ? "note error" : "note";
    li.style.paddingLeft = `${8 + depth * 12}px`;
    li.textContent = text;
    return li;
  }

  /**
   * Fills `ul` with one level of `dir`, opening the folders that were open before. A
   * tree replaced meanwhile only fills its own detached list. The listings of the
   * folders it opens are added to `pending`, when given.
   */
  async function fill(
    ul: HTMLUListElement,
    dir: string,
    depth: number,
    pending?: Promise<unknown>[],
  ): Promise<Listing | undefined> {
    // A folder opened again keeps its old entries until the new listing arrives.
    if (!ul.children.length) ul.replaceChildren(note("Loading…", depth));
    let listing: Listing;
    try {
      listing = await opts.list(dir);
    } catch (err) {
      console.error("misag: could not list", dir, err);
      ul.replaceChildren(note(opts.errorText(err), depth, true));
      return undefined;
    }
    const base = listing.dir.replace(/[\\/]+$/, "");
    const items = listing.entries.map((e) => item(`${base}${WINDOWS ? "\\" : "/"}${e.name}`, e, depth, pending));
    if (!items.length) items.push(note(listing.skipped ? `No visible entries (${listing.skipped} hidden)` : "Empty", depth));
    if (listing.truncated) items.push(note("More entries not shown", depth));
    ul.replaceChildren(...items);
    return listing;
  }

  /** `row` in a line with a button that opens Claude in `dir`, shown on hover or focus. */
  function withClaudeButton(row: HTMLElement, dir: string): HTMLDivElement {
    // Next to the row, not inside it: a button cannot hold another button.
    const claude = document.createElement("button");
    claude.className = "open-claude";
    claude.title = `Open Claude in ${dir}`;
    claude.innerHTML = CLAUDE_ICON;
    claude.onclick = () => opts.onOpenClaude(dir);
    const line = document.createElement("div");
    line.className = "line";
    line.append(row, claude);
    return line;
  }

  function item(path: string, entry: Entry, depth: number, pending?: Promise<unknown>[]): HTMLLIElement {
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.className = "row";
    row.title = path;
    row.style.paddingLeft = `${8 + depth * 12}px`;
    const chevron = document.createElement("span");
    chevron.className = "chevron";
    const kind = document.createElement("span");
    kind.className = "kind";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = entry.name;
    row.append(chevron, kind, name);
    if (!entry.dir) {
      li.append(row);
      kind.append(icon("file", 14));
      row.onclick = () => opts.onPickFile(path);
      return li;
    }
    li.append(withClaudeButton(row, path));
    const children = document.createElement("ul");
    li.append(children);
    const show = (open: boolean, pending?: Promise<unknown>[]) => {
      chevron.replaceChildren(icon(open ? "chevron-down" : "chevron-right", 14));
      kind.replaceChildren(icon(open ? "folder-open" : "folder", 14));
      children.hidden = !open;
      row.setAttribute("aria-expanded", String(open));
      // Listed each time it is opened, so a large tree costs nothing until it is explored.
      if (open) {
        const listed = fill(children, path, depth + 1, pending);
        pending?.push(listed);
      }
    };
    row.onclick = () => {
      const open = !expanded.has(path);
      if (open) expanded.add(path);
      else expanded.delete(path);
      show(open);
      // The waiting tree was built from the folders open before: build it again.
      if (reloading() && root !== undefined) void render(root, true);
    };
    show(expanded.has(path), pending);
    return li;
  }

  /**
   * Shows the tree of `dir`. With `keep`, the tree shown stays, marked busy, until every
   * open folder is listed again or RELOAD_WAIT_MS passes, and then is swapped in place,
   * so neither it, its scroll nor its focus jumps.
   */
  async function render(dir: string, keep = false) {
    const mine = ++generation;
    if (keep) el.setAttribute("aria-busy", "true");
    else el.removeAttribute("aria-busy");
    const head = document.createElement("li");
    const label = document.createElement("div");
    label.className = "row root";
    label.textContent = folderLabel(dir, null);
    label.title = dir;
    const children = document.createElement("ul");
    head.append(withClaudeButton(label, dir));
    if (!keep) el.replaceChildren(head, children);
    const pending: Promise<unknown>[] = [];
    const rootListed = fill(children, dir, 1, keep ? pending : undefined).then((listing) => {
      if (listing && mine === generation) listedRoot = listing.dir;
    });
    if (!keep) return;
    const allListed = (async () => {
      await rootListed;
      // Each folder adds the folders it opens before its own listing settles.
      while (pending.length) await pending.shift();
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Folders still listing after the wait fill in once their listing arrives.
    await Promise.race([allListed, new Promise((r) => (timer = setTimeout(r, RELOAD_WAIT_MS)))]);
    clearTimeout(timer);
    if (mine === generation) swap(head, children);
  }

  /** Replaces the tree shown, keeping its scroll and the row that has focus. */
  function swap(...nodes: HTMLElement[]) {
    const scroller = el.parentElement;
    const top = scroller?.scrollTop ?? 0;
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && el.contains(active) ? active : undefined;
    el.replaceChildren(...nodes);
    el.removeAttribute("aria-busy");
    if (scroller) scroller.scrollTop = top;
    if (focused) {
      const same = [...el.querySelectorAll<HTMLElement>("button")].find(
        (b) => b.className === focused.className && b.title === focused.title,
      );
      same?.focus({ preventScroll: true });
    }
  }

  return {
    setRoot(dir) {
      if (dir === root) return;
      root = dir;
      listedRoot = undefined;
      expanded.clear();
      void render(dir);
    },
    reload() {
      if (root !== undefined && !reloading()) void render(root, true);
    },
    listedRoot: () => listedRoot,
  };
}
