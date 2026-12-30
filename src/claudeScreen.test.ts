import { describe, expect, test } from "vitest";
import { asksQuestion, screenRows } from "./claudeScreen";

const RULE = "─".repeat(40);

describe("whether Claude's screen shows a question", () => {
  // The rows Claude Code 2.1.358 draws.
  test.each([
    ["a permission prompt", ["❯ run it", RULE, " Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " esc to cancel"], true],
    ["a later option selected", [" Do you want to proceed?", "   1. Yes", " ❯ 2. No"], true],
    ["an empty input", ["● ok", RULE, "❯ ", RULE], false],
    ["a draft that starts with a number", [RULE, "❯ 1. draft text", RULE], false],
    ["a sent message that starts with a number", ["❯ 1. do this", "● ok", RULE, "❯ ", RULE], false],
    ["no Claude", ["$ ls"], false],
    ["nothing", [], false],
  ])("%s", (_, rows, asks) => expect(asksQuestion(rows)).toBe(asks));

  test("rows are read from the terminal's cells, wide characters once", () => {
    const cells = [
      { char: 0x276f, width: 1 },
      { char: 0, width: 1 },
      { char: 0x4e2d, width: 2 },
      { char: 0, width: 0 },
      { char: 0x65, chars: "e\u0301", width: 1 },
    ];
    expect(screenRows({ getRows: () => 1, getCols: () => cells.length, getCell: (_r, c) => cells[c] })).toEqual(["❯ 中e\u0301"]);
  });
});
