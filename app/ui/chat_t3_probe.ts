// node app/ui/chat_t3_probe.ts — chat-t3's extras as pure state
// (chat_t3_model.ts), and where chat_model.ts places a turn's snapshots: the
// turns from their checkpoint events, the diff card's picker and the
// arguments it sends, and git's unified diff split by file. A pure module,
// which Node runs as TypeScript.
import { apply, fresh, type Chat, type Ev, type ExtItem } from "./chat_model.ts";
import { diffArgs, parsePatch, reviewTitle, snapNote, snapOf, statLine, SCOPES } from "./chat_t3_model.ts";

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
  ok("diffArgs: the turn sends its two snapshots", JSON.stringify(diffArgs("/w", s, "turn", "")) === JSON.stringify({ cwd: "/w", scope: "turn", before: "aaaaaaa1", after: "bbbbbbb2", commit: null }));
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

console.log(`chat-t3 probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
