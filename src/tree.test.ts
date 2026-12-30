import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTree, RELOAD_WAIT_MS, type Listing, type Tree } from "./tree";

/** What each directory lists; any other directory fails. */
let fs: Record<string, { name: string; dir: boolean }[]>;
/** A listing waits for its directory's promise here, so a test can hold it back. */
let gates: Record<string, Promise<void>>;
let body: HTMLDivElement;
let el: HTMLUListElement;
let tree: Tree;

/** The scroller's scroll, which a browser clamps to 0 while the tree is replaced. */
let scroll = 0;

function list(dir: string): Promise<Listing> {
  return (gates[dir] ?? Promise.resolve()).then(() => {
    if (!(dir in fs)) throw new Error(`cannot read ${dir}`);
    return { dir, entries: fs[dir], truncated: false, skipped: 0 };
  });
}

function gate(dir: string): () => void {
  let release!: () => void;
  gates[dir] = new Promise((r) => (release = r));
  return release;
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const rows = () => [...el.querySelectorAll<HTMLElement>(".row")].map((r) => r.textContent);
const row = (name: string) => [...el.querySelectorAll<HTMLButtonElement>("button.row")].find((r) => r.textContent === name)!;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fs = {
    "/p": [
      { name: "a", dir: true },
      { name: "b", dir: true },
      { name: "f.txt", dir: false },
    ],
    "/p/a": [{ name: "deep", dir: true }],
    "/p/a/deep": [{ name: "x.ts", dir: false }],
    "/p/b": [{ name: "y.ts", dir: false }],
    "/q": [{ name: "q.txt", dir: false }],
  };
  gates = {};
  body = document.createElement("div");
  el = document.createElement("ul");
  body.append(el);
  document.body.append(body);
  scroll = 0;
  Object.defineProperty(body, "scrollTop", { get: () => scroll, set: (v: number) => (scroll = v), configurable: true });
  const replace = el.replaceChildren.bind(el);
  el.replaceChildren = (...nodes) => {
    scroll = 0;
    replace(...nodes);
  };
  tree = createTree(el, { list, errorText: (err) => String(err), onPickFile: () => {}, onOpenClaude: () => {} });
  tree.setRoot("/p");
  await settle();
});

afterEach(() => {
  body.remove();
  vi.useRealTimers();
});

describe("reload", () => {
  test("a listing that cannot be shown says so, and does not stop later reloads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const good = fs["/p"];
    fs["/p"] = null as unknown as typeof good;
    tree.reload();
    await settle();
    expect(el.hasAttribute("aria-busy")).toBe(false);
    expect(el.querySelector(".note.error")).not.toBeNull();
    fs["/p"] = good;
    tree.reload();
    await settle();
    expect(rows()).toContain("f.txt");
    vi.restoreAllMocks();
  });

  test("keeps the tree, busy, until every open folder is listed again, then puts the scroll back", async () => {
    row("a").click();
    await settle();
    row("deep").click();
    await settle();
    fs["/p/a/deep"].push({ name: "new.ts", dir: false });
    const release = gate("/p/a/deep");
    const shown = el.innerHTML;
    scroll = 40;
    tree.reload();
    await settle();
    expect(el.innerHTML).toBe(shown);
    expect(el.getAttribute("aria-busy")).toBe("true");
    scroll = 70;
    release();
    await settle();
    expect(rows()).toEqual(["p", "a", "deep", "x.ts", "new.ts", "b", "f.txt"]);
    expect(el.hasAttribute("aria-busy")).toBe(false);
    expect(scroll).toBe(70);
  });

  test("a folder opened or closed while it waits is shown that way after it", async () => {
    row("a").click();
    await settle();
    const release = gate("/p/a");
    tree.reload();
    await settle();
    row("b").click();
    row("a").click();
    await settle();
    release();
    await settle();
    expect(rows()).toEqual(["p", "a", "b", "y.ts", "f.txt"]);
    expect(row("a").getAttribute("aria-expanded")).toBe("false");
    expect(row("b").getAttribute("aria-expanded")).toBe("true");
    row("b").click();
    expect(row("b").getAttribute("aria-expanded")).toBe("false");
  });

  test("a folder that is slow to list is shown loading once the wait is over", async () => {
    row("a").click();
    await settle();
    fs["/p"].push({ name: "g.txt", dir: false });
    const release = gate("/p/a");
    tree.reload();
    await vi.advanceTimersByTimeAsync(RELOAD_WAIT_MS - 1);
    expect(rows()).not.toContain("g.txt");
    await vi.advanceTimersByTimeAsync(1);
    expect(rows()).toContain("g.txt");
    expect(el.textContent).toContain("Loading…");
    expect(el.hasAttribute("aria-busy")).toBe(false);
    release();
    await settle();
    expect(rows()).toEqual(["p", "a", "deep", "b", "f.txt", "g.txt"]);
  });

  test("a second reload while one waits is ignored", async () => {
    const calls = vi.fn(list);
    tree = createTree(el, { list: calls, errorText: String, onPickFile: () => {}, onOpenClaude: () => {} });
    tree.setRoot("/p");
    await settle();
    row("a").click();
    await settle();
    const release = gate("/p/a");
    calls.mockClear();
    tree.reload();
    tree.reload();
    await settle();
    expect(calls.mock.calls.map((c) => c[0])).toEqual(["/p", "/p/a"]);
    release();
    await settle();
  });

  test("a new root while it waits is not replaced by the old one", async () => {
    row("a").click();
    await settle();
    const release = gate("/p/a");
    tree.reload();
    await settle();
    tree.setRoot("/q");
    await settle();
    release();
    await vi.advanceTimersByTimeAsync(RELOAD_WAIT_MS);
    expect(rows()).toEqual(["q", "q.txt"]);
    expect(tree.listedRoot()).toBe("/q");
    expect(el.hasAttribute("aria-busy")).toBe(false);
  });

  test("an open folder that can no longer be read shows its error", async () => {
    row("b").click();
    await settle();
    delete fs["/p/b"];
    tree.reload();
    await settle();
    expect(el.textContent).toContain("cannot read /p/b");
    expect(el.hasAttribute("aria-busy")).toBe(false);
  });

  test("keeps keyboard focus on the same row", async () => {
    row("b").focus();
    tree.reload();
    await settle();
    expect(document.activeElement).toBe(row("b"));
  });
});
