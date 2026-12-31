// A terminal's rows as text, for what reads the screen: links, `!` commands and
// Claude's prompt.
import type { IBufferLine, Terminal } from "@xterm/xterm";

/** A row's text with, per character, its column (1-based), its colour (as
 *  a key), and the offset from which everything shown is dim (a
 *  placeholder's), or -1. */
export function rowCells(line: IBufferLine, cols: number): { text: string; col: number[]; style: string[]; dimFrom: number } {
  let text = "";
  const col: number[] = [];
  const style: string[] = [];
  let dimFrom = -1;
  for (let x = 0; x < cols; x++) {
    const c = line.getCell(x);
    if (!c || c.getWidth() === 0) continue;
    const ch = c.getChars() || " ";
    const key = `${c.getFgColorMode()}:${c.getFgColor()}`;
    if (ch !== " ") {
      if (c.isDim()) {
        if (dimFrom < 0) dimFrom = text.length;
      } else dimFrom = -1;
    }
    for (let i = 0; i < ch.length; i++) {
      col.push(x + 1);
      style.push(key);
    }
    text += ch;
  }
  return { text, col, style, dimFrom };
}

/** Rows `from` to `to` (0-based buffer lines) as text, with their dim offsets. */
export function screenRows(term: Terminal, from: number, to: number): { rows: string[]; dim: number[] } {
  const rows: string[] = [];
  const dim: number[] = [];
  for (let y = from; y < to; y++) {
    const line = term.buffer.active.getLine(y);
    const r = line ? rowCells(line, term.cols) : { text: "", dimFrom: -1 };
    rows.push(r.text);
    dim.push(r.dimFrom);
  }
  return { rows, dim };
}
