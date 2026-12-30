import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type PanelWidth = typeof import("./panelWidth");
let mod: PanelWidth;
let workspace: HTMLElement;
let handle: HTMLElement;

const shown = () => document.documentElement.style.getPropertyValue("--flow-panel-width");
const setWindowWidth = (px: number) => Object.defineProperty(window, "innerWidth", { value: px, configurable: true, writable: true });
/** Gives the editor's workspace a laid-out width (jsdom lays nothing out). */
const setWorkspaceWidth = (px: number) => Object.defineProperty(workspace, "clientWidth", { value: px, configurable: true });
const pointer = (type: string, clientX: number) =>
  handle.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX }));

beforeEach(async () => {
  localStorage.clear();
  document.documentElement.style.removeProperty("--flow-panel-width");
  setWindowWidth(1600);
  // The panel's width is shared by every editor, so each test starts from a fresh module.
  vi.resetModules();
  mod = await import("./panelWidth");
  workspace = document.createElement("div");
  workspace.className = "flow-editor";
  workspace.innerHTML = `<div class="workspace"><div class="canvas"></div><div class="side-resizer"></div><aside class="side"></aside></div>`;
  document.body.append(workspace);
  handle = workspace.querySelector(".side-resizer")!;
  workspace = workspace.querySelector(".workspace")!;
});

afterEach(() => document.body.replaceChildren());

describe("flow panel width", () => {
  test("starts at the default width, then the remembered one", async () => {
    mod.makeFlowPanelResizable(handle);
    expect(shown()).toBe(`${mod.FLOW_PANEL_WIDTH}px`);
    pointer("pointerdown", 1000);
    pointer("pointerup", 800);
    expect(localStorage.getItem(mod.FLOW_PANEL_WIDTH_KEY)).toBe(String(mod.FLOW_PANEL_WIDTH + 200));
    vi.resetModules();
    document.documentElement.style.removeProperty("--flow-panel-width");
    (await import("./panelWidth")).makeFlowPanelResizable(handle);
    expect(shown()).toBe(`${mod.FLOW_PANEL_WIDTH + 200}px`);
  });

  test("leaves the canvas its narrowest within the editor, not the window, which the sidebar shares", () => {
    setWorkspaceWidth(900);
    mod.makeFlowPanelResizable(handle);
    pointer("pointerdown", 1000);
    pointer("pointerup", -5000);
    expect(shown()).toBe("660px");
    expect(handle.getAttribute("aria-valuemax")).toBe("660");
  });

  test("measures against the window while no editor is laid out", () => {
    mod.makeFlowPanelResizable(handle);
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(shown()).toBe(`${1600 - 240}px`);
  });

  test("fits the chosen width into a smaller window, and gives it back when the window grows", () => {
    localStorage.setItem(mod.FLOW_PANEL_WIDTH_KEY, "800");
    setWorkspaceWidth(1400);
    const app = new AbortController();
    mod.watchFlowPanelRoom(app.signal);
    mod.makeFlowPanelResizable(handle);
    expect(shown()).toBe("800px");
    setWorkspaceWidth(700);
    window.dispatchEvent(new Event("resize"));
    expect(shown()).toBe("460px");
    setWorkspaceWidth(1400);
    window.dispatchEvent(new Event("resize"));
    expect(shown()).toBe("800px");
    // Once the app is disposed, the window's size is no longer followed.
    app.abort();
    setWorkspaceWidth(700);
    window.dispatchEvent(new Event("resize"));
    expect(shown()).toBe("800px");
  });

  test("refits when an editor is shown, as the sidebar may have changed meanwhile", () => {
    localStorage.setItem(mod.FLOW_PANEL_WIDTH_KEY, "800");
    mod.makeFlowPanelResizable(handle);
    setWorkspaceWidth(700);
    mod.refitFlowPanel();
    expect(shown()).toBe("460px");
  });

  test("every editor's handle follows the shared width", () => {
    const other = workspace.cloneNode(true) as HTMLElement;
    document.body.append(Object.assign(document.createElement("div"), { className: "flow-editor" }));
    document.body.lastElementChild!.append(other);
    const otherHandle = other.querySelector<HTMLElement>(".side-resizer")!;
    mod.makeFlowPanelResizable(handle);
    mod.makeFlowPanelResizable(otherHandle);
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(otherHandle.getAttribute("aria-valuenow")).toBe(String(mod.FLOW_PANEL_WIDTH + 16));
  });
});
