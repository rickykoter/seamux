// Option with an arrow moves by a word. xterm.js sends the plain modified
// arrow for it (`ESC [1;3D`), which a shell and Claude's prompt don't take as
// a word move, so the terminals send what xterm.js 5 did: on a Mac `ESC b`
// and `ESC f`; elsewhere (a guest's browser) Alt's arrow as Ctrl's.

const MAC = /^Mac/.test(navigator.platform);

/** What Option (Alt) alone with an arrow sends, or null for any other key. */
export function altArrow(e: { key: string; altKey: boolean; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, mac = MAC): string | null {
  if (!e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return null;
  if (mac) return e.key === "ArrowLeft" ? "\x1bb" : e.key === "ArrowRight" ? "\x1bf" : null;
  const end = ({ ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D" } as Record<string, string>)[e.key];
  return end ? `\x1b[1;5${end}` : null;
}
