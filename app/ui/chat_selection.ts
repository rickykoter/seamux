// Pure helpers for chat text selection: normalizing highlighted text,
// formatting Markdown blockquotes for the composer, and positioning the
// floating selection hover menu inside the viewport.

export type Rect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type Size = {
  width: number;
  height: number;
};

export type MenuPosition = {
  left: number;
  top: number;
  placement: "above" | "below";
};

const MENU_GAP = 8;
const VIEWPORT_PAD = 8;

/** Normalize line endings in selected text while preserving content. */
export function normalizeSelectedText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

/** Whether a selection string has non-whitespace content worth acting on. */
export function hasSelectionText(raw: string): boolean {
  return normalizeSelectedText(raw).trim().length > 0;
}

/** Format highlighted chat text as a Markdown blockquote ready for the
 *  composer, ending with a blank line so the person can type right below it. */
export function formatQuote(raw: string): string {
  const clean = normalizeSelectedText(raw).trim();
  if (!clean) return "";
  const lines = clean.split("\n").map((line) => (line.trim().length > 0 ? `> ${line}` : ">"));
  return `${lines.join("\n")}\n\n`;
}

/** Whether a selection rect intersects the visible bounds of its scroll container. */
export function isRectVisibleIn(rect: Rect, bounds: Rect): boolean {
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right;
}

/** Place the floating selection menu centered horizontally on `selRect` and
 *  above it (never covering selected text), flipping below when there is not
 *  enough room above, and clamping within `viewport` (and optional `bounds`). */
export function computeMenuPosition(
  selRect: Rect,
  menuSize: Size,
  viewport: Size,
  bounds?: Rect,
): MenuPosition {
  const minLeft = Math.max(VIEWPORT_PAD, bounds ? bounds.left + VIEWPORT_PAD : VIEWPORT_PAD);
  const maxRight = Math.min(viewport.width - VIEWPORT_PAD, bounds ? bounds.right - VIEWPORT_PAD : viewport.width - VIEWPORT_PAD);
  const maxLeft = Math.max(minLeft, maxRight - menuSize.width);

  const centerX = selRect.left + selRect.width / 2 - menuSize.width / 2;
  const left = Math.round(Math.min(maxLeft, Math.max(minLeft, centerX)));

  const minTop = Math.max(VIEWPORT_PAD, bounds ? bounds.top + VIEWPORT_PAD : VIEWPORT_PAD);
  const maxBottom = Math.min(viewport.height - VIEWPORT_PAD, bounds ? bounds.bottom - VIEWPORT_PAD : viewport.height - VIEWPORT_PAD);
  const maxTop = Math.max(minTop, maxBottom - menuSize.height);

  const aboveTop = selRect.top - menuSize.height - MENU_GAP;
  if (aboveTop >= minTop) {
    return { left, top: Math.round(Math.min(maxTop, aboveTop)), placement: "above" };
  }

  const belowTop = selRect.bottom + MENU_GAP;
  return {
    left,
    top: Math.round(Math.min(maxTop, Math.max(minTop, belowTop))),
    placement: "below",
  };
}
