import { describe, expect, it, vi } from "vitest";
// wterm does not export its input handler, so the test loads it from the package files.
import { InputHandler } from "../node_modules/@wterm/dom/dist/input.js";

describe("the patched wterm", () => {
  it("sends focus reports without scrolling the terminal to its input", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const onData = vi.fn();
    const input = new InputHandler(el, onData, () => ({ focusEvents: () => true }) as unknown as ReturnType<ConstructorParameters<typeof InputHandler>[2]>);
    const textarea = el.querySelector("textarea")!;
    textarea.dispatchEvent(new FocusEvent("focus"));
    textarea.dispatchEvent(new FocusEvent("blur"));
    expect(onData.mock.calls).toEqual([
      ["\x1b[I", true],
      ["\x1b[O", true],
    ]);
    input.destroy();
    el.remove();
  });
});
