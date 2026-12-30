import { beforeEach, describe, expect, test, vi } from "vitest";
import { createPlugins, type Plugin } from "./plugins";

let box: HTMLElement;
let answer: () => Promise<Plugin[]>;
/** The commands picked, and what the pick and the refresh answer. */
let picked: string[];
let refused: string | null;
let refreshes: number;

const REVIEW: Plugin = {
  name: "review",
  marketplace: "market",
  version: "1.2.0",
  commands: [
    { name: "review:check", description: "Check the diff", kind: "command" },
    { name: "review:deep", description: "Every agent", kind: "skill" },
    { name: "review:scan", description: "Many agents", kind: "workflow" },
  ],
};
const EMPTY: Plugin = { name: "agents-only", marketplace: "market", version: "1.0.0", commands: [] };

const settle = () => new Promise((r) => setTimeout(r, 0));
const rows = () => [...box.querySelectorAll<HTMLElement>(".row")].filter((r) => !r.closest("[hidden]")).map((r) => r.querySelector(".name")!.textContent);
const plugin = (name: string) => [...box.querySelectorAll<HTMLButtonElement>("button.row")].find((r) => r.textContent === name)!;

beforeEach(() => {
  document.body.innerHTML = `<section id="plugins-box"><button class="refresh"></button><div class="body">
    <ul class="tree plugins"></ul><p class="hint" hidden></p><p class="error" role="alert" hidden></p></div></section>`;
  box = document.querySelector("#plugins-box")!;
  answer = () => Promise.resolve([REVIEW, EMPTY]);
  picked = [];
  refused = null;
  refreshes = 0;
});

function start() {
  return createPlugins({ box, list: () => answer(), errorText: (e) => String(e),
    onPick: async (text) => (picked.push(text), refused),
    onRefresh: async () => (refreshes++, refused),
  });
}

describe("the Plugins toolbox", () => {
  test("lists the enabled plugins, closed, and opening one shows its commands and skills", async () => {
    start();
    await settle();
    expect(rows()).toEqual(["review", "agents-only"]);
    expect(plugin("review").title).toBe("review@market 1.2.0");
    plugin("review").click();
    expect(rows()).toEqual(["review", ":check", ":deep", ":scan", "agents-only"]);
    const check = [...box.querySelectorAll<HTMLElement>(".row")].find((r) => r.querySelector(".name")!.textContent === ":check")!;
    expect(check.title).toBe("/review:check\nCheck the diff");
    expect(plugin("review").getAttribute("aria-expanded")).toBe("true");
    plugin("agents-only").click();
    expect(box.textContent).toContain("No commands, skills, agents or workflows");
    plugin("review").click();
    expect(rows()).toEqual(["review", "agents-only"]);
  });

  test("a command's description follows its name, when it has one", async () => {
    answer = () => Promise.resolve([{ ...REVIEW, commands: [REVIEW.commands[0], { name: "review:bare", description: "", kind: "skill" }] }]);
    start();
    await settle();
    plugin("review").click();
    const [check, bare] = box.querySelectorAll<HTMLElement>(".row.command");
    expect(check.querySelector(".description")!.textContent).toBe("Check the diff");
    expect(bare.querySelector(".description")).toBeNull();
    expect(bare.title).toBe("/review:bare");
  });

  test("each command, skill and workflow is marked as one", async () => {
    start();
    await settle();
    plugin("review").click();
    const kinds = [...box.querySelectorAll<HTMLElement>(".row.command .kind")].map((k) => [k.title, !!k.querySelector("svg")]);
    expect(kinds).toEqual([
      ["Command", true],
      ["Skill", true],
      ["Workflow", true],
    ]);
  });

  test("clicking a command types it by its full name, and shows why it could not be typed until a later one is", async () => {
    start();
    await settle();
    plugin("review").click();
    const deep = [...box.querySelectorAll<HTMLButtonElement>("button.row.command")][1];
    refused = "Claude is working";
    deep.click();
    await settle();
    const error = box.querySelector<HTMLElement>(".error")!;
    expect(picked).toEqual(["/review:deep "]);
    expect([error.hidden, error.textContent]).toEqual([false, "Claude is working"]);
    refused = null;
    deep.click();
    await settle();
    expect(error.hidden).toBe(true);
  });

  test("an agent is listed without a slash, and clicking it types a request to use it", async () => {
    answer = () => Promise.resolve([{ ...REVIEW, commands: [{ name: "review:helper", description: "Helps", kind: "agent" }] }]);
    start();
    await settle();
    plugin("review").click();
    const row = box.querySelector<HTMLButtonElement>("button.row.command")!;
    expect([row.querySelector(".name")!.textContent, row.title]).toEqual([":helper", "review:helper\nHelps"]);
    expect(row.querySelector<HTMLElement>(".kind")!.title).toBe("Agent");
    row.click();
    expect(picked).toEqual(["Use the review:helper agent to "]);
  });

  test("the refresh button has Claude reload its plugins and reads them again, even when Claude cannot", async () => {
    start();
    await settle();
    answer = () => Promise.resolve([EMPTY]);
    refused = "No Claude here";
    box.querySelector<HTMLButtonElement>(".refresh")!.click();
    await settle();
    expect(refreshes).toBe(1);
    expect(rows()).toEqual(["agents-only"]);
    expect(box.querySelector(".error")!.textContent).toBe("No Claude here");
  });

  test("a reload keeps open plugins open", async () => {
    const plugins = start();
    await settle();
    plugin("review").click();
    await plugins.reload();
    expect(rows()).toEqual(["review", ":check", ":deep", ":scan", "agents-only"]);
  });

  test("with no enabled plugins it says so", async () => {
    answer = () => Promise.resolve([]);
    start();
    await settle();
    const hint = box.querySelector<HTMLElement>(".hint")!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain("No plugins enabled");
  });

  test("a failed read says why and keeps what was shown", async () => {
    const plugins = start();
    await settle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    answer = () => Promise.reject("cannot read installed_plugins.json");
    await plugins.reload();
    const error = box.querySelector<HTMLElement>(".error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("cannot read installed_plugins.json");
    expect(rows()).toEqual(["review", "agents-only"]);
    expect(box.querySelector<HTMLElement>(".hint")!.hidden).toBe(true);
  });
});
