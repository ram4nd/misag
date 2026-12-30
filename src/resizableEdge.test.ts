import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createResizableEdge, type EdgeOptions } from "./resizableEdge";

const KEY = "test.edgeWidth";
let handle: HTMLElement;
let shown: number | null;
let room: number;

/** A pointer event at `clientX` (with the mouse's pointer id, the only one jsdom lets an element capture). */
const pointer = (type: string, clientX: number, init: MouseEventInit = {}) =>
  handle.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX, ...init }));
const key = (k: string) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  handle.dispatchEvent(e);
  return e;
};

function edge(opts: Partial<EdgeOptions> = {}) {
  const e = createResizableEdge({
    key: KEY,
    initial: 300,
    min: 200,
    max: 800,
    room: () => room,
    grows: -1,
    dragClass: "resizing-test",
    show: (px) => (shown = px),
    handles: () => [handle],
    ...opts,
  });
  e.attach(handle);
  return e;
}

beforeEach(() => {
  localStorage.clear();
  shown = null;
  room = 1000;
  handle = document.createElement("div");
  document.body.append(handle);
});

afterEach(() => {
  handle.remove();
  vi.restoreAllMocks();
});

describe("resizable edge", () => {
  test("refuses limits that leave no width, or an initial width outside them", () => {
    expect(() => edge({ min: 500, max: 400 })).toThrow(RangeError);
    expect(() => edge({ initial: 100 })).toThrow(RangeError);
    expect(() => edge({ initial: 900 })).toThrow(RangeError);
  });

  test("shows the default width with its limits on the handle", () => {
    edge();
    expect(shown).toBe(300);
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(handle.getAttribute("aria-valuetext")).toBe("300 pixels");
    expect(handle.getAttribute("aria-valuemin")).toBe("200");
    expect(handle.getAttribute("aria-valuemax")).toBe("800");
  });

  test("a box right of its edge widens as the edge is dragged left, and is remembered once let go", () => {
    edge();
    pointer("pointerdown", 1000);
    pointer("pointermove", 900);
    expect(shown).toBe(400);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(document.body.classList.contains("resizing-test")).toBe(true);
    pointer("pointerup", 850);
    expect(shown).toBe(450);
    expect(localStorage.getItem(KEY)).toBe("450");
    expect(document.body.classList.contains("resizing-test")).toBe(false);
    pointer("pointermove", 500);
    expect(shown).toBe(450);
  });

  test("a box left of its edge widens as the edge is dragged right", () => {
    edge({ grows: 1 });
    pointer("pointerdown", 300);
    pointer("pointerup", 350);
    expect(shown).toBe(350);
  });

  test.each(["pointercancel", "lostpointercapture"])("a drag ends on %s, keeping the width it had", (type) => {
    const dragged = vi.fn();
    edge({ dragged });
    pointer("pointerdown", 1000);
    pointer("pointermove", 950);
    pointer(type, 0);
    expect(shown).toBe(350);
    expect(localStorage.getItem(KEY)).toBe("350");
    expect(document.body.classList.contains("resizing-test")).toBe(false);
    expect(dragged).toHaveBeenCalledTimes(1);
    pointer("pointermove", 500);
    expect(shown).toBe(350);
  });

  test("a drag ends when the window loses focus", () => {
    edge();
    pointer("pointerdown", 1000);
    pointer("pointermove", 960);
    window.dispatchEvent(new Event("blur"));
    pointer("pointermove", 500);
    expect(shown).toBe(340);
    expect(localStorage.getItem(KEY)).toBe("340");
  });

  test("a drag ends once, however many of its end events come", () => {
    const dragged = vi.fn();
    edge({ dragged });
    pointer("pointerdown", 1000);
    pointer("pointerup", 1000);
    pointer("lostpointercapture", 0);
    window.dispatchEvent(new Event("blur"));
    expect(dragged).toHaveBeenCalledTimes(1);
  });

  test("only the primary button drags the edge", () => {
    edge();
    pointer("pointerdown", 1000, { button: 2 });
    pointer("pointermove", 900);
    expect(shown).toBe(300);
    expect(document.body.classList.contains("resizing-test")).toBe(false);
  });

  test("captures the pointer when it can, so the drag goes on outside the handle", () => {
    const capture = vi.fn();
    (handle as unknown as { setPointerCapture: (id: number) => void }).setPointerCapture = capture;
    edge();
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 0 });
    Object.defineProperty(down, "pointerId", { value: 7 });
    handle.dispatchEvent(down);
    expect(capture).toHaveBeenCalledWith(7);
  });

  test("the width stays between the narrowest and the room there is", () => {
    edge();
    pointer("pointerdown", 1000);
    pointer("pointerup", 5000);
    expect(shown).toBe(200);
    pointer("pointerdown", 1000);
    pointer("pointerup", -5000);
    expect(shown).toBe(800);
    room = 500;
    pointer("pointerdown", 1000);
    pointer("pointerup", 0);
    expect(shown).toBe(500);
    expect(handle.getAttribute("aria-valuemax")).toBe("500");
  });

  test("with less room than its narrowest, the box keeps its narrowest", () => {
    room = 50;
    edge();
    expect(shown).toBe(200);
    expect(handle.getAttribute("aria-valuemax")).toBe("200");
  });

  test("refresh fits the chosen width into the room there is now, and gives it back when there is room again", () => {
    localStorage.setItem(KEY, "700");
    const e = edge();
    expect(shown).toBe(700);
    room = 400;
    e.refresh();
    expect(shown).toBe(400);
    expect(localStorage.getItem(KEY)).toBe("700");
    room = 1000;
    e.refresh();
    expect(shown).toBe(700);
  });

  test("Left, Right, Home and End move the edge and are remembered; other keys are left alone", () => {
    edge();
    key("ArrowLeft");
    expect(shown).toBe(316);
    expect(localStorage.getItem(KEY)).toBe("316");
    key("ArrowRight");
    key("ArrowRight");
    expect(shown).toBe(284);
    key("End");
    expect(shown).toBe(800);
    key("Home");
    expect(shown).toBe(200);
    expect(key("Tab").defaultPrevented).toBe(false);
    expect(key("a").defaultPrevented).toBe(false);
    expect(shown).toBe(200);
  });

  test("a double-click, or reset, goes back to the default and forgets the width", () => {
    const e = edge();
    key("End");
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(shown).toBe(300);
    expect(localStorage.getItem(KEY)).toBeNull();
    key("End");
    e.reset();
    expect(shown).toBe(300);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  test.each([
    ["wide", 300],
    ["", 300],
    [" ", 300],
    ["9999", 800],
    ["10", 200],
    ["450", 450],
  ])("a stored width of %j shows %i", (value, expected) => {
    localStorage.setItem(KEY, value);
    edge();
    expect(shown).toBe(expected);
  });

  test("works when storage throws", () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    edge();
    expect(shown).toBe(300);
    key("ArrowLeft");
    expect(shown).toBe(316);
  });

  test("every handle shows the width, including ones attached later", () => {
    const other = document.createElement("div");
    const e = edge({ handles: () => [handle, other] });
    e.attach(other);
    expect(other.getAttribute("aria-valuenow")).toBe("300");
    key("ArrowLeft");
    expect(other.getAttribute("aria-valuenow")).toBe("316");
  });
});
