import type { WTerm } from "@wterm/dom";

type Screen = Pick<NonNullable<WTerm["bridge"]>, "getRows" | "getCols"> & {
  getCell(row: number, col: number): { char: number; chars?: string; width?: number };
};

/** The text of the terminal's live screen, by row. */
export function screenRows(screen: Screen): string[] {
  return Array.from({ length: screen.getRows() }, (_, row) => {
    let text = "";
    for (let col = 0; col < screen.getCols(); col++) {
      const cell = screen.getCell(row, col);
      // The second half of a wide character.
      if (cell.width === 0) continue;
      text += cell.chars ?? String.fromCodePoint(cell.char || 32);
    }
    return text.trimEnd();
  });
}

/**
 * Whether Claude's screen shows a question with numbered answers, such as a permission
 * prompt, where an Enter would pick one. Claude's title looks idle then. The lowest `❯`
 * marks the selected answer; in the input it stands right under a line, and a draft
 * there may start with a number too.
 */
export function asksQuestion(rows: string[]): boolean {
  const at = rows.map((row) => /^\s*❯/.test(row)).lastIndexOf(true);
  return at >= 0 && /^\s*❯\s*\d+\./.test(rows[at]) && !rows[at - 1]?.startsWith("─");
}
