// node app/ui/chat_turns_probe.ts — a chat pane's turn extras as pure state
// (chat_turns_model.ts), and where chat_model.ts places a turn's snapshots: the
// turns from their checkpoint events, the diff card's picker and the
// arguments it sends, and git's unified diff split by file. A pure module,
// which Node runs as TypeScript.
import { apply, fresh, type Chat, type Ev, type ExtItem } from "./chat_model.ts";
import { chipBlock, chipLabel, commentOn, diffArgs, parsePatch, rangeText, reviewTitle, snapNote, snapOf, statLine, withChips, SCOPES, type Chip } from "./chat_turns_model.ts";
import { effortName, imagesLine, imageWhyNot, pasteNeedsClip, pastePrefersImage, sizeText, stashKey, stashLabel, stashPush, stashRead, steerKey, EFFORTS, IMAGE_MAX, IMAGES_MAX, STASH_MAX } from "./chat_turns_model.ts";
import { atQuery, dropAt, refMatches, suggestKey, usageOfEvent, usageOfLimits, usageParts, REFS_SHOWN, USAGE_WARN, type Ref } from "./chat_turns_model.ts";
import { agentPath, chartNewsLine } from "./chat_turns_model.ts";
import { clampHeight, visualGone, visualHeight, visualOf, visualSlug, VISUAL_DEFAULT_H, VISUAL_MAX, VISUAL_TOOL } from "./chat_turns_model.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

let seq = 0;
const ev = (c: Chat, e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
const exts = (c: Chat) => c.items.filter((i): i is ExtItem => i.k === "ext");

// ---- a turn's snapshots become one entry, below the turn ----
{
  const c = fresh();
  ev(c, { kind: "sent", id: "m1", text: "fix it" });
  ev(c, { kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "before", commit: "aaaaaaa1" });
  ok("checkpoint: the before snapshot alone draws nothing", exts(c).length === 0);
  ok("checkpoint: it is not kept as raw", !c.items.some((i) => i.k === "raw"));
  ev(c, { kind: "text", message_id: "x", index: 0, text: "Done." });
  ev(c, { kind: "turn_end", status: "completed" });
  const ch = ev(c, { kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "after", commit: "bbbbbbb2" });
  const e = exts(c);
  ok("checkpoint: the after snapshot places the entry", e.length === 1 && e[0].kind === "checkpoint" && e[0].evs.length === 2, e);
  ok("checkpoint: below the turn's reply", c.items[c.items.length - 1].k === "ext" && c.items.findIndex((i) => i.k === "text") < c.items.length - 1);
  ok("checkpoint: the page redraws it", ch.items.has(e[0].key));
  const s = snapOf(e[0].evs);
  ok("snapOf: both commits and the turn", s.before === "aaaaaaa1" && s.after === "bbbbbbb2" && s.turn === "1700000000000-m1" && s.sentId === "m1", s);
  ok("snapNote: a good snapshot says nothing", snapNote(s) === "");
  // A second attach replays events the page has: their seqs are not new.
  const again = apply(c, { op: "event", event: { seq: c.last, kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "after", commit: "bbbbbbb2" } as Ev });
  ok("checkpoint: a replayed event changes nothing", again.items.size === 0 && exts(c).length === 1);
}

// ---- a turn claude died in: only its before snapshot ----
{
  const c = fresh();
  ev(c, { kind: "sent", id: "m2", text: "go" });
  ev(c, { kind: "checkpoint", turn: "1700000000001-m2", sent_id: "m2", phase: "before", commit: "ccccccc3" });
  apply(c, { op: "relay_gone" });
  const e = exts(c);
  ok("relay_gone: a held before snapshot gets its entry", e.length === 1 && e[0].evs.length === 1, e);
  const s = snapOf(e[0].evs);
  ok("relay_gone: it has no after, so the card asks against the worktree", s.after === "" && diffArgs("/w", s, "turn", "")?.after === null);
  ok("relay_gone: nothing is held after", c.extHeld.size === 0);
}

// ---- snapshot failures ----
{
  const outside = snapOf([
    { seq: 0, kind: "checkpoint", turn: "t", sent_id: "m", phase: "before", error: "not a git repository" },
    { seq: 1, kind: "checkpoint", turn: "t", sent_id: "m", phase: "after", error: "not a git repository" },
  ]);
  ok("snapNote: outside git the card says nothing", outside.before === "" && snapNote(outside) === "");
  const slow = snapOf([{ seq: 0, kind: "checkpoint", turn: "t", sent_id: "m", phase: "before", error: "git add took longer than 5s" }]);
  ok("snapNote: another failure is said", snapNote(slow).includes("took longer"), snapNote(slow));
  ok("diffArgs: no snapshot, nothing to ask", diffArgs("/w", slow, "uncommitted", "") === null);
}

// ---- the picker ----
{
  const s = snapOf([
    { seq: 0, kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "before", commit: "aaaaaaa1" },
    { seq: 1, kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "after", commit: "bbbbbbb2" },
  ]);
  ok("picker: four scopes, the turn first", SCOPES.map((x) => x.id).join() === "turn,uncommitted,branch,commit");
  ok("diffArgs: the turn sends its two snapshots", JSON.stringify(diffArgs("/w", s, "turn", "")) === JSON.stringify({ cwd: "/w", scope: "turn", before: "aaaaaaa1", after: "bbbbbbb2", commit: null, session: null, turn: null }));
  ok("diffArgs: uncommitted and branch send only the scope", diffArgs("/w", s, "branch", "")?.before === null && diffArgs("/w", s, "uncommitted", "")?.scope === "uncommitted");
  ok("diffArgs: a commit scope waits for a commit", diffArgs("/w", s, "commit", "") === null && diffArgs("/w", s, "commit", "abc1234")?.commit === "abc1234");
  ok("diffArgs: no folder, nothing to ask", diffArgs("", s, "turn", "") === null);
  ok("statLine: files and lines", statLine([{ path: "a", add: 3, del: 1, binary: false }, { path: "b", add: 9, del: 3, binary: false }]) === "2 files · +12 −4");
  ok("statLine: one file", statLine([{ path: "a", add: 1, del: 0, binary: false }]) === "1 file · +1 −0");
  ok("reviewTitle: a turn says when it started", reviewTitle("turn", s, undefined).startsWith("Chat turn, "));
  ok("reviewTitle: a commit says which", reviewTitle("commit", s, { sha: "0123456789abcdef", subject: "Fix the thing" }) === "Commit 01234567: Fix the thing");
  ok("reviewTitle: the branch", reviewTitle("branch", s, undefined) === "This branch");
}

// ---- git's unified diff, by file ----
{
  const patch = [
    "diff --git a/a.txt b/a.txt",
    "index 5626abf..f00c965 100644",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1,2 @@",
    " one",
    "+more",
    "\\ No newline at end of file",
    "diff --git a/old name.rs b/new name.rs",
    "similarity index 90%",
    "rename from old name.rs",
    "rename to new name.rs",
    "--- a/old name.rs\t",
    "+++ b/new name.rs\t",
    "@@ -2,2 +2,2 @@ fn x() {",
    "-    let a = 1;",
    "+    let a = 2;",
    "--- not a header inside a hunk",
    "diff --git a/logo.png b/logo.png",
    "index 1..2 100644",
    "Binary files a/logo.png and b/logo.png differ",
    "",
  ].join("\n");
  const f = parsePatch(patch);
  ok("parsePatch: three files", f.length === 3, f.map((x) => x.path));
  ok("parsePatch: a hunk's lines in order", f[0].lines.map((l) => l.t).join() === "hunk,ctx,add,meta", f[0].lines);
  ok("parsePatch: a rename keeps both names", f[1].path === "new name.rs" && f[1].from === "old name.rs");
  ok("parsePatch: a line starting --- inside a hunk is a removal", f[1].lines.filter((l) => l.t === "del").length === 2);
  ok("parsePatch: a binary file says so", f[2].binary && f[2].lines.length === 0);
  ok("parsePatch: nothing, nothing", parsePatch("").length === 0);
  // git quotes a name with a tab or a quote even with core.quotePath off,
  // and with it on writes other bytes as octal.
  const q = parsePatch([
    'diff --git "a/x\\ty.txt" "b/x\\ty.txt"',
    "--- \"a/x\\ty.txt\"",
    "+++ \"b/x\\ty.txt\"",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
    "@@ -0,0 +1 @@",
    "+c",
  ].join("\n"));
  ok("parsePatch: a quoted name is unquoted", q.length === 2 && q[0].path === "x\ty.txt" && q[0].lines.length === 3, q.map((x) => x.path));
  ok("parsePatch: octal bytes come back as UTF-8", q[1]?.path === "café.txt" && q[1].lines.length === 2, q[1]?.path);
  // A pure rename to a name git quotes: one side quoted, no +++ line.
  const r = parsePatch([
    'diff --git a/plain.txt "b/tab\\there.txt"',
    "similarity index 100%",
    "rename from plain.txt",
    'rename to "tab\\there.txt"',
    "diff --git a/x b/y b/x b/y",
    "@@ -1 +1 @@",
    "+z",
  ].join("\n"));
  ok("parsePatch: one name quoted, the other not", r.length === 2 && r[0].path === "tab\there.txt" && r[0].from === "plain.txt", r.map((x) => [x.from, x.path]));
  ok("parsePatch: a name holding ' b/' stays whole", r[1]?.path === "x b/y" && r[1].from === "", r[1]);
}

// ---- comments on lines, and the chips that carry them ----
{
  const [f] = parsePatch([
    "diff --git a/src/coupons.ts b/src/coupons.ts",
    "--- a/src/coupons.ts",
    "+++ b/src/coupons.ts",
    "@@ -12,3 +12,4 @@ export function applyCoupon() {",
    "   const coupon = get(code);",
    '-  if (!coupon) throw new Error("bad");',
    "+  if (!coupon) {",
    "+    return { ok: false };",
    "   return ok;",
  ].join("\n"));
  const nums = f.lines.map((l) => `${l.t}:${l.o ?? ""}/${l.n ?? ""}`).join(" ");
  ok("parsePatch: lines carry their old and new numbers", nums === "hunk:/ ctx:12/12 del:13/ add:/13 add:/14 ctx:14/15", nums);
  const c = commentOn(f.path, f.lines, 4, 2, "  return a result instead  ");
  ok("commentOn: either order, new numbers, the text trimmed", !!c && c.side === "new" && c.from === 13 && c.to === 14 && c.lines.length === 3 && c.text === "return a result instead", c);
  const old = commentOn(f.path, f.lines, 2, 2, "why?");
  ok("commentOn: a removed line counts by the old file", !!old && old.side === "old" && rangeText(old) === "13 (old)", old);
  ok("commentOn: a hunk header alone is no range", commentOn(f.path, f.lines, 0, 0, "x") === null);
  ok("rangeText: one line, or a span", rangeText({ ...c!, from: 5, to: 5 }) === "5" && rangeText(c!) === "13–14");
  const chips: Chip[] = [
    { id: "c0", k: "comment", c: c! },
    { id: "r", k: "revert", files: ["a.txt", "b/new.txt"], removed: ["b/new.txt"], undone: false },
  ];
  ok("chipLabel: a comment names its file and lines", chipLabel(chips[0]) === "src/coupons.ts:13–14");
  ok("chipLabel: a revert names its files", chipLabel(chips[1]) === "Reverted a.txt, new.txt" && chipLabel({ ...chips[1], undone: true } as Chip) === "Undid revert of a.txt, new.txt", chipLabel(chips[1]));
  ok("chipLabel: past two files, the rest are counted", chipLabel({ id: "r4", k: "revert", files: ["a/x.ts", "b/y.ts", "c.ts", "d.ts"], removed: [], undone: false }) === "Reverted x.ts, y.ts and 2 more");
  const block = chipBlock(chips);
  ok("chipBlock: path, lines, the selected code and the comment", block.includes("src/coupons.ts lines 13–14:\n```\n-  if (!coupon) throw new Error(\"bad\");\n+  if (!coupon) {\n+    return { ok: false };\n```\nreturn a result instead"), block);
  ok("chipBlock: the revert names its files and what it removed", block.includes("back as they were before that turn") && block.includes(": a.txt, b/new.txt.") && block.includes("created are gone: b/new.txt"), block);
  ok("withChips: the block, then the message", withChips(chips, "please fix").endsWith("\n\nplease fix") && withChips(chips, "please fix").startsWith("A comment on the changes:"));
  ok("withChips: no chips, the message as typed", withChips([], "hi") === "hi" && chipBlock([]) === "");
  const two = chipBlock([chips[0], { id: "c1", k: "comment", c: old! }]);
  ok("chipBlock: two comments say so", two.startsWith("2 comments on the changes:") && two.includes("src/coupons.ts line 13 (old):"), two);
  const s = snapOf([
    { seq: 0, kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "before", commit: "aaaaaaa1" },
    { seq: 1, kind: "checkpoint", turn: "1700000000000-m1", sent_id: "m1", phase: "after", commit: "bbbbbbb2" },
  ]);
  const a = diffArgs("/w", s, "turn", "", "sess-1");
  ok("diffArgs: the turn's scope names the session and turn, for its revert state", a?.session === "sess-1" && a?.turn === "1700000000000-m1");
  const md = commentOn("README.md", [{ t: "add", s: "````js", n: 3 }, { t: "add", s: "x = `y`", n: 4 }], 0, 1, "fix the fence");
  const fenced = chipBlock([{ id: "m", k: "comment", c: md! }]);
  ok("chipBlock: lines holding backticks get a longer fence", fenced.includes("README.md lines 3–4:\n`````\n+````js\n+x = `y`\n`````\nfix the fence"), fenced);
  ok("diffArgs: without a session, neither", diffArgs("/w", s, "turn", "")?.turn === null);
}

// ---- steer, the stash, images and effort (increment 4) ----
{
  const k = (key: string, m: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }> = {}) =>
    ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...m });
  ok("steerKey: Cmd+Enter steers a running turn", steerKey(k("Enter", { metaKey: true }), true) === "steer");
  ok("steerKey: Ctrl+Enter too", steerKey(k("Enter", { ctrlKey: true }), true) === "steer");
  ok("steerKey: with no turn running it sends", steerKey(k("Enter", { metaKey: true }), false) === "send");
  ok("steerKey: plain Enter, Shift or an IME is not a steer",
    steerKey(k("Enter"), true) === null && steerKey(k("Enter", { metaKey: true, shiftKey: true }), true) === null && steerKey(k("Enter", { metaKey: true, isComposing: true }), true) === null);
  ok("stashKey: Cmd+S and Ctrl+S, not Cmd+Shift+S or a plain s",
    stashKey(k("s", { metaKey: true })) && stashKey(k("S", { ctrlKey: true })) && !stashKey(k("s", { metaKey: true, shiftKey: true })) && !stashKey(k("s")));

  let st = stashPush([], "first draft", 1000);
  st = stashPush(st, "second\nwith more", 2000);
  st = stashPush(st, "first draft", 3000);
  ok("stashPush: newest first, the same draft once", st.length === 2 && st[0].text === "first draft" && st[0].at === 3000 && st[1].text.startsWith("second"), st);
  ok("stashPush: a blank draft is not kept", stashPush(st, "   ", 4000) === st);
  let many = st;
  for (let i = 0; i < 30; i++) many = stashPush(many, `d${i}`, 5000 + i);
  ok("stashPush: at most STASH_MAX", many.length === STASH_MAX && many[0].text === "d29");
  ok("stashRead: what was written comes back", JSON.stringify(stashRead(JSON.stringify(st))) === JSON.stringify(st));
  ok("stashRead: junk is an empty stash", stashRead("{nope").length === 0 && stashRead(null).length === 0 && stashRead('[{"text":1}]').length === 0);
  const l = stashLabel({ text: "  line one\nline two", at: 0 }, 90 * 60000);
  ok("stashLabel: the first line and its age", l.text === "line one" && l.age === "2 h ago", l);
  ok("stashLabel: just now, minutes, days",
    stashLabel({ text: "x", at: 0 }, 20000).age === "just now" && stashLabel({ text: "x", at: 0 }, 5 * 60000).age === "5 min ago" && stashLabel({ text: "x", at: 0 }, 3 * 86400000).age === "3 d ago");

  ok("imageWhyNot: a png under 5 MB goes", imageWhyNot("image/png", 70, 0) === "");
  ok("imageWhyNot: an svg is refused, naming the types", imageWhyNot("image/svg+xml", 70, 0).includes("PNG, JPEG, GIF or WebP"));
  ok("imageWhyNot: a video says video files aren't supported yet", imageWhyNot("video/mp4", 70, 0).toLowerCase().includes("video files"));
  ok("imageWhyNot: over 5 MB is refused", imageWhyNot("image/jpeg", IMAGE_MAX + 1, 0).includes("at most 5 MB"));
  ok("imageWhyNot: the 21st is refused", imageWhyNot("image/png", 10, IMAGES_MAX).includes(`At most ${IMAGES_MAX}`));
  ok("pasteNeedsClip: plain text stays native", !pasteNeedsClip(["text/plain"], [{ kind: "string", type: "text/plain" }], true));
  ok("pasteNeedsClip: Files or image item uses clip_read", pasteNeedsClip(["Files"], [], true) && pasteNeedsClip([], [{ kind: "file", type: "image/png" }], true));
  ok("pasteNeedsClip: empty text payload (e.g. TIFF screenshot) uses clip_read", pasteNeedsClip([], [], false));
  ok("pastePrefersImage: browser Copy Image URL prefers image, spreadsheet cells prefer text", pastePrefersImage("https://example.com/a.png", "<img src='a.png'>") && !pastePrefersImage("a\tb\n1\t2", "") && !pastePrefersImage("a", "<table><tr><td>a</td></tr></table>"));
  const vchip: Chip = { id: "v1", k: "video", path: "/tmp/demo.mov", name: "demo.mov", size: 2048, duration_s: 14.2, width: 1920, height: 1080 };
  ok("video chip: label shows name, duration, and size", chipLabel(vchip) === "demo.mov · 0:14 · 2 KB", chipLabel(vchip));
  ok("video chip: withChips emits Attached video path and meta", withChips([vchip], "check this") === "Attached video: /tmp/demo.mov (0:14, 1920x1080, 2 KB)\n\ncheck this" && withChips([vchip], "") === "Attached video: /tmp/demo.mov (0:14, 1920x1080, 2 KB)");
  ok("sizeText: bytes, KB, MB", sizeText(70) === "70 B" && sizeText(2048) === "2 KB" && sizeText(3 * 1024 * 1024) === "3.0 MB");
  ok("imagesLine: one, or a count with names", imagesLine([{ name: "a.png", size: 1 }]) === "With a.png" && imagesLine([{ name: "a.png", size: 1 }, { size: 2 }]) === "With 2 images: a.png, image");
  ok("effortName: each level has words", EFFORTS.map(effortName).join("|") === "Low effort|Medium effort|High effort|Extra high effort|Max effort" && effortName("") === "Default effort");

  // The model keeps what the relay says of a steer, images and effort.
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, running: true, effort: "high", queue: [{ id: "q1", text: "later", held: false, images: [{ media_type: "image/png", size: 70, name: "q.png" }] }] });
  ok("hello: the effort, and a queued message's images", c.effort === "high" && c.queue[0].images?.[0].name === "q.png", c.queue);
  ev(c, { kind: "sent", id: "m1", text: "look", images: [{ media_type: "image/png", size: 70, name: "dot.png" }] });
  ev(c, { kind: "sent", id: "s2", text: "go left", steer: true });
  const users = c.items.filter((i) => i.k === "user") as Extract<typeof c.items[number], { k: "user" }>[];
  ok("sent: a message's images and a steer are kept", users[0].images?.[0].name === "dot.png" && !users[0].steer && users[1].steer === true && !users[1].images, users);
  apply(c, { op: "hello", next_seq: 5, running: false });
  ok("hello: no effort said is unknown", c.effort === "");
  // The relay reads the level claude applies (settings, a model's own) and says when it moves.
  apply(c, { op: "event", event: { seq: c.last + 1, kind: "effort", level: "medium" } });
  ok("effort event: the pill shows the level claude applies", c.effort === "medium");
  ev(c, { kind: "turn_end", status: "completed" });
  ok("turn_end: idle", !c.running);
  const before = c.items.length;
  ev(c, { kind: "command", command_uuid: "u1", state: "started" });
  ok("command started with no turn running: a steer's own turn runs", c.running && c.items.length === before, c.items.length - before);
  ev(c, { kind: "command", command_uuid: "u1", state: "completed" });
  ok("command: draws nothing", c.items.length === before && !c.items.some((i) => i.k === "raw"));
}

// ---- increment 5: the suggestion's keys, the @ menu, the usage chip ----
{
  const k = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }> = {}) =>
    ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...mods });
  ok("suggestion: Tab on an empty box takes it", suggestKey(k("Tab"), true, true) === "take");
  ok("suggestion: the right arrow takes it", suggestKey(k("ArrowRight"), true, true) === "take");
  ok("suggestion: Escape drops it", suggestKey(k("Escape"), true, true) === "drop");
  ok("suggestion: a box with text keeps Tab, arrows and Escape their own", suggestKey(k("Tab"), false, true) === null && suggestKey(k("Escape"), false, true) === null);
  ok("suggestion: none shown, no key is taken", suggestKey(k("Tab"), true, false) === null);
  ok("suggestion: Shift+Tab and Cmd+arrow are not taken", suggestKey(k("Tab", { shiftKey: true }), true, true) === null && suggestKey(k("ArrowRight", { metaKey: true }), true, true) === null);
  ok("suggestion: other keys pass", suggestKey(k("a"), true, true) === null && suggestKey(k("Enter"), true, true) === null);

  ok("@: at the start", JSON.stringify(atQuery("@pla", 4)) === JSON.stringify({ from: 0, q: "pla" }));
  ok("@: after a space, the caret's word", JSON.stringify(atQuery("look at @rev now", 12)) === JSON.stringify({ from: 8, q: "rev" }));
  ok("@: a bare @ opens with an empty query", atQuery("hi @", 4)?.q === "");
  ok("@: an email address is no @ word", atQuery("mail a@b.c", 10) === null);
  ok("@: a space after it closes it", atQuery("@plan x", 7) === null);
  const refs: Ref[] = [
    { kind: "plan", id: "coupon-stacking", title: "Coupons stack with sales", detail: "implementing", text: "Plan coupon-stacking: read it with `deep-plan status coupon-stacking`." },
    { kind: "review", id: "coupon-stacking-inc2", title: "Coupon rules, increment 2", detail: "2 open findings", text: "Lookout review coupon-stacking-inc2: `lookout findings list coupon-stacking-inc2`." },
    { kind: "pr", id: "412", title: "#412 Coupons stack with sales", detail: "draft", text: "Pull request #412: `gh pr view 412`." },
    { kind: "session", id: "ws-2", title: "payments-retry", detail: "~/x", text: "The session in workspace payments-retry." },
  ];
  ok("@: an empty query lists everything, in order", refMatches(refs, "").map((r) => r.id).join() === "coupon-stacking,coupon-stacking-inc2,412,ws-2");
  ok("@: a kind's name matches (PR)", refMatches(refs, "pr").map((r) => r.id).join() === "412");
  ok("@: a title's start comes first", refMatches(refs, "payments")[0]?.id === "ws-2");
  ok("@: case aside, every word must match", refMatches(refs, "COUPON/rules").map((r) => r.id).join() === "coupon-stacking-inc2");
  ok("@: an id's start leads", refMatches(refs, "412")[0]?.id === "412");
  ok("@: no match, no rows", refMatches(refs, "zebra").length === 0);
  const many = Array.from({ length: 20 }, (_, i) => ({ ...refs[0], id: `p${i}` }));
  ok("@: at most REFS_SHOWN rows", refMatches(many, "").length === REFS_SHOWN);
  const d = (v: string, f: number, c: number) => JSON.stringify(dropAt(v, f, c));
  ok("@: the pick takes the @ word out, the caret where it was", d("see @cou and more", 4, 8) === JSON.stringify({ value: "see and more", caret: 4 }), d("see @cou and more", 4, 8));
  ok("@: at the end, a space stays so typing goes on", d("fix @pl", 4, 7) === JSON.stringify({ value: "fix ", caret: 4 }) && d("@cou", 0, 4) === JSON.stringify({ value: "", caret: 0 }));
  const refChip: Chip = { id: "c9", k: "ref", r: refs[2] };
  ok("@: a ref chip's label", chipLabel(refChip) === "@PR #412 Coupons stack with sales", chipLabel(refChip));
  ok("@: the message carries the line that says how to read it", withChips([refChip], "is it ready?") === "Pull request #412: `gh pr view 412`.\n\nis it ready?", withChips([refChip], "is it ready?"));

  const info = { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.18, resetsAt: 10_000 }, seven_day: { utilization: 0.66, resetsAt: 99_999 } } };
  const u = usageOfEvent(info);
  ok("usage: a rate_limit event's five-hour window, as a percent", u?.pct === 18 && u?.resets === 10_000, u);
  ok("usage: no five-hour window, none", usageOfEvent({ status: "allowed" }) === null && usageOfEvent(null) === null);
  ok("usage: limits.json's window", JSON.stringify(usageOfLimits({ used_percentage: 97, resets_at: 5000 })) === JSON.stringify({ pct: 97, resets: 5000 }));
  ok("usage: no limits, none", usageOfLimits(null) === null && usageOfLimits({ used_percentage: "x" }) === null);
  ok("usage: hours and minutes to the reset", JSON.stringify(usageParts({ pct: 18, resets: 10_000 }, 10_000 - (2 * 3600 + 10 * 60))) === JSON.stringify({ pct: 18, left: "2h 10m" }), usageParts({ pct: 18, resets: 10_000 }, 10_000 - 7800));
  ok("usage: under an hour, minutes (rounded up)", usageParts({ pct: 80.4, resets: 1000 }, 1000 - 125)?.left === "3m");
  ok("usage: past the reset, nothing", usageParts({ pct: 50, resets: 1000 }, 1000) === null);
  ok("usage: amber from 80%", USAGE_WARN === 80);
  ok("usage: a percent is kept within 0-100", usageParts({ pct: 104, resets: 100 }, 0)?.pct === 100);

  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, running: false });
  const n = c.items.length;
  apply(c, { op: "event", event: { seq: 0, kind: "suggestion", text: "Run the tests" } as Ev });
  apply(c, { op: "event", event: { seq: 1, kind: "rate_limit", status: "allowed", info } as Ev });
  ok("chat_model: a suggestion and a rate_limit draw nothing", c.items.length === n && !c.items.some((i) => i.k === "raw"));
}

// ---- visual replies: a show call becomes a visual ----
{
  const html = "<!doctype html><svg width=60 height=20></svg>";
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, running: true });
  ev(c, { kind: "tool_call", id: "tv1", name: VISUAL_TOOL, input: { html, title: "Bars", height: 140 }, message_id: "m1" });
  const t = c.items.find((i) => i.k === "tool" && i.name === VISUAL_TOOL);
  ok("visual: chat_model keeps the show call a tool entry", !!t && t.k === "tool", c.items.map((i) => i.k));
  if (t && t.k === "tool") {
    const v = visualOf(t);
    ok("visual: a show call becomes a visual, drawing until its result", v?.state === "drawing" && v.html === html && v.title === "Bars" && v.height === 140, v);
    ev(c, { kind: "tool_result", tool_use_id: "tv1", content: "shown", is_error: false });
    ok("visual: shown once the tool answers", visualOf(t)?.state === "shown", visualOf(t));
  }
  ok("visual: any other tool is no visual", visualOf({ name: "Bash", input: { html }, result: null }) === null);
  ok("visual: no title, 'Visual'", visualOf({ name: VISUAL_TOOL, input: { html }, result: null })?.title === "Visual");
  ok("visual: the height is clamped to 80-2000", clampHeight(10) === 80 && clampHeight(5000) === 2000 && clampHeight(333.4) === 333, [clampHeight(10), clampHeight(5000)]);
  ok("visual: no height, the default", clampHeight(undefined) === VISUAL_DEFAULT_H && clampHeight("200") === VISUAL_DEFAULT_H && clampHeight(NaN) === VISUAL_DEFAULT_H);
  ok("visual: an asked height is clamped too", visualOf({ name: VISUAL_TOOL, input: { html, height: 9000 }, result: null })?.height === 2000);
  const big = visualOf({ name: VISUAL_TOOL, input: { html: "x".repeat(VISUAL_MAX + 1) }, result: null });
  ok("visual: an oversized one is refused, and its HTML dropped", big?.state === "refused" && big.html === "" && big.why.includes("512,000"), big && { ...big, html: big.html.length });
  ok("visual: exactly the limit is drawn", visualOf({ name: VISUAL_TOOL, input: { html: "x".repeat(VISUAL_MAX) }, result: null })?.state === "drawing");
  ok("visual: no HTML is refused", visualOf({ name: VISUAL_TOOL, input: { title: "t" }, result: null })?.state === "refused");
  const err = visualOf({ name: VISUAL_TOOL, input: { html }, result: { text: "too big", error: true } });
  ok("visual: the tool's refusal is the card's", err?.state === "refused" && err.why === "too big", err);
  ok("visual: the frame's height message, clamped", visualHeight({ regattaVisual: 1, h: 412 }) === 412 && visualHeight({ regattaVisual: 1, h: 4 }) === 80 && visualHeight({ regattaVisual: 1, h: 1e6 }) === 2000);
  ok("visual: the tab's name from the title", visualSlug("Checkout time, by step!") === "checkout-time-by-step" && visualSlug("??") === "visual" && visualSlug("x".repeat(80)).length === 48, visualSlug("Checkout time, by step!"));
  ok("visual: a gone page's message", visualGone({ regattaVisual: 1, gone: true }) && !visualGone({ regattaVisual: 1, h: 3 }) && !visualGone({ gone: true }) && !visualGone(null));
  ok("visual: any other message is no height", visualHeight({ h: 400 }) === null && visualHeight("x") === null && visualHeight(null) === null && visualHeight({ regattaVisual: 1, h: "9" }) === null);
}

// ---- subagent tabs: an Agent call's transcript page ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, running: true, session_id: "3f6c1e2a-8b4d" });
  ev(c, { kind: "tool_call", id: "tu1", name: "Agent", input: { prompt: "p", description: "Run echo" }, message_id: "m1" });
  ok("agent tab: no page until a task names the call", agentPath(c.session, c.tasks, { name: "Agent", id: "tu1" }) === "");
  ev(c, { kind: "task", phase: "started", task_id: "ad8f0ab5bab474a5d", tool_use_id: "tu1", description: "Run echo" });
  ok("agent tab: the task's page under the chat's session", agentPath(c.session, c.tasks, { name: "Agent", id: "tu1" }) === "/agent/3f6c1e2a-8b4d/ad8f0ab5bab474a5d", agentPath(c.session, c.tasks, { name: "Agent", id: "tu1" }));
  ok("agent tab: Task, the old name, too", agentPath("s1", { t9: "tu9" }, { name: "Task", id: "tu9" }) === "/agent/s1/t9");
  ok("agent tab: another tool gets none", agentPath(c.session, c.tasks, { name: "Bash", id: "tu1" }) === "");
  ok("agent tab: no session, none", agentPath("", c.tasks, { name: "Agent", id: "tu1" }) === "");
  ok("agent tab: an id a page cannot carry, none", agentPath("s1", { "../x": "tu2" }, { name: "Agent", id: "tu2" }) === "" && agentPath("s/1", { a: "tu3" }, { name: "Agent", id: "tu3" }) === "");
}

// ---- the Send to Claude chip's line ----
{
  const c = (id: string, title: string, count: number) => ({ id, title, count });
  ok("news line: nothing new is no line", chartNewsLine(null) === "" && chartNewsLine({ total: 0, charts: [] }) === "");
  ok("news line: one chart", chartNewsLine({ total: 2, charts: [c("checkout", "Checkout layout", 2)] }) === "2 new from you in the studio: Checkout layout");
  ok("news line: two charts", chartNewsLine({ total: 3, charts: [c("a", "Checkout", 2), c("b", "", 1)] }) === "3 new from you in the studio: Checkout and b");
  ok("news line: more", chartNewsLine({ total: 5, charts: [c("a", "A", 2), c("b", "B", 2), c("c", "C", 1)] }) === "5 new from you in the studio: A and 2 other charts");
}

console.log(`chat turns probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
