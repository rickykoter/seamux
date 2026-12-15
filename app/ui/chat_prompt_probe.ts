// node app/ui/chat_prompt_probe.ts — pure model checks for the chat composer's
// prompt-engineer mindsets, guards, and undo state (chat_prompt.ts).
import { buttonTitle, canStartRewrite, canUndoRewrite, MINDSETS, mindsetById, shouldApplyRewrite } from "./chat_prompt.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

// ---- mindsets ----
{
  const ids = MINDSETS.map((m) => m.id);
  ok("mindsets: non-empty list", MINDSETS.length >= 6, MINDSETS.length);
  ok("mindsets: unique ids", new Set(ids).size === ids.length, ids);
  ok("mindsets: every mindset has label and blurb", MINDSETS.every((m) => m.label.trim().length > 0 && m.blurb.trim().length > 0));
  for (const want of ["prompt-engineer", "software-engineer", "frontend-developer", "designer", "product-manager", "game-developer"]) {
    ok(`mindsets: includes ${want}`, !!mindsetById(want));
  }
  ok("mindsets: unknown id returns undefined", mindsetById("not-a-mindset") === undefined);
}

// ---- guards ----
{
  ok("canStartRewrite: ready with text", canStartRewrite("add dark mode", false, false, false));
  ok("canStartRewrite: false when empty or whitespace", !canStartRewrite("   \n ", false, false, false));
  ok("canStartRewrite: false while busy", !canStartRewrite("add dark mode", true, false, false));
  ok("canStartRewrite: false when chat is off", !canStartRewrite("add dark mode", false, true, false));
  ok("canStartRewrite: false in command mode", !canStartRewrite("add dark mode", false, false, true));
}

// ---- undo state ----
{
  const h = { original: "fix login", rewritten: "Act as...", mindset: "software-engineer" };
  ok("canUndoRewrite: false with no history", !canUndoRewrite(null, "fix login"));
  ok("canUndoRewrite: true right after rewrite", canUndoRewrite(h, "Act as..."));
  ok("canUndoRewrite: true if edited slightly", canUndoRewrite(h, "Act as... plus tests"));
  ok("canUndoRewrite: false if text matches original again", !canUndoRewrite(h, "fix login"));
  ok("canUndoRewrite: false on empty composer", !canUndoRewrite(h, ""));
  ok("canUndoRewrite: false on whitespace-only composer", !canUndoRewrite(h, "  \n "));
}

// ---- anti-clobber guard ----
{
  ok("shouldApplyRewrite: applies when same surface, normal mode, and draft unchanged", shouldApplyRewrite(true, false, false, "fix login", "fix login"));
  ok("shouldApplyRewrite: skips if user edited draft while in flight", !shouldApplyRewrite(true, false, false, "fix login and signup", "fix login"));
  ok("shouldApplyRewrite: skips if draft was sent/cleared", !shouldApplyRewrite(true, false, false, "", "fix login"));
  ok("shouldApplyRewrite: skips if user switched to command mode", !shouldApplyRewrite(true, true, false, "fix login", "fix login"));
  ok("shouldApplyRewrite: skips if chat ended", !shouldApplyRewrite(true, false, true, "fix login", "fix login"));
  ok("shouldApplyRewrite: skips if user switched panes", !shouldApplyRewrite(false, false, false, "fix login", "fix login"));
}

// ---- tooltip ----
{
  ok("buttonTitle: busy names active mindset", buttonTitle(true, "game-developer", true).includes("Game Developer"));
  ok("buttonTitle: empty draft guides user", buttonTitle(false, "", false).toLowerCase().includes("type a prompt"));
  ok("buttonTitle: ready draft describes action", buttonTitle(false, "", true).toLowerCase().includes("mindset"));
}

console.log(`chat_prompt_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
