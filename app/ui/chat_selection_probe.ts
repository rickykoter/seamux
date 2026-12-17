// node app/ui/chat_selection_probe.ts — pure model checks for chat text
// selection normalization, Markdown quote formatting, and hover-menu geometry.
import {
  computeMenuPosition,
  formatQuote,
  hasSelectionText,
  isRectVisibleIn,
  normalizeSelectedText,
  type Rect,
} from "./chat_selection.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

// ---- normalization & guards ----
{
  ok("normalize: CRLF and CR become LF", normalizeSelectedText("a\r\nb\rc") === "a\nb\nc");
  ok("hasSelectionText: true for non-whitespace", hasSelectionText("  hello  "));
  ok("hasSelectionText: false for empty", !hasSelectionText(""));
  ok("hasSelectionText: false for whitespace only", !hasSelectionText("  \n\t\r\n "));
}

// ---- quote formatting ----
{
  ok("formatQuote: single line", formatQuote("hello world") === "> hello world\n\n");
  ok("formatQuote: trims outer whitespace", formatQuote("  hello world \n ") === "> hello world\n\n");
  ok(
    "formatQuote: multi-line preserves blank lines without trailing space",
    formatQuote("first line\n\nsecond line\r\nthird line") === "> first line\n>\n> second line\n> third line\n\n",
  );
  ok("formatQuote: empty input returns empty string", formatQuote("   \n  ") === "");
}

// ---- visibility ----
{
  const feed: Rect = { left: 100, top: 50, right: 700, bottom: 550, width: 600, height: 500 };
  ok("isRectVisibleIn: inside feed", isRectVisibleIn({ left: 150, top: 200, right: 300, bottom: 220, width: 150, height: 20 }, feed));
  ok("isRectVisibleIn: scrolled above feed", !isRectVisibleIn({ left: 150, top: 10, right: 300, bottom: 40, width: 150, height: 30 }, feed));
  ok("isRectVisibleIn: scrolled below feed", !isRectVisibleIn({ left: 150, top: 560, right: 300, bottom: 580, width: 150, height: 20 }, feed));
  ok("isRectVisibleIn: zero-size rect is not visible", !isRectVisibleIn({ left: 200, top: 200, right: 200, bottom: 200, width: 0, height: 0 }, feed));
}

// ---- menu positioning ----
{
  const vp = { width: 1000, height: 800 };
  const menu = { width: 150, height: 34 };
  const bounds: Rect = { left: 100, top: 40, right: 900, bottom: 720, width: 800, height: 680 };

  // Normal placement: centered above selection.
  const mid = computeMenuPosition({ left: 400, top: 200, right: 500, bottom: 220, width: 100, height: 20 }, menu, vp, bounds);
  ok("position: prefers above selection", mid.placement === "above", mid);
  ok("position: centered horizontally", mid.left === 375, mid);
  ok("position: 8px gap above selection", mid.top === 200 - 34 - 8, mid);

  // Near top edge: flips below selection.
  const topEdge = computeMenuPosition({ left: 400, top: 52, right: 500, bottom: 72, width: 100, height: 20 }, menu, vp, bounds);
  ok("position: flips below near top edge", topEdge.placement === "below", topEdge);
  ok("position: 8px gap below selection", topEdge.top === 72 + 8, topEdge);

  // Near left edge: clamped inside bounds + pad.
  const leftEdge = computeMenuPosition({ left: 105, top: 200, right: 125, bottom: 220, width: 20, height: 20 }, menu, vp, bounds);
  ok("position: clamps left edge to bounds + pad", leftEdge.left === 108, leftEdge);

  // Near right edge: clamped inside bounds - pad.
  const rightEdge = computeMenuPosition({ left: 870, top: 200, right: 895, bottom: 220, width: 25, height: 20 }, menu, vp, bounds);
  ok("position: clamps right edge to bounds - pad", rightEdge.left === 900 - 8 - 150, rightEdge);
}

console.log(`chat_selection_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
