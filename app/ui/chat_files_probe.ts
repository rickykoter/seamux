// node app/ui/chat_files_probe.ts — the @ menu as pure state
// (chat_files_model.ts): where it searches, what an @ word asks for, how a
// pick is written, and what the menu lists.
import {
  addPicked, claudeFiles, countText, fileIcon, intoDir, isPath, mention, putAt, readPicked, runs, sections, sessionSays, sessionSections, sessionWord, step, whenText, wordOf, wordRuns, FILES_ALONE, FILES_WITH, PICKED_DIRS, PICKED_EACH,
  type FileHit, type SessRef,
} from "./chat_files_model.ts";
import { pathSplit } from "./chat_paths.ts";
import type { Ref } from "./chat_turns_model.ts";

let pass = 0;
let fail = 0;
function eq(name: string, got: unknown, want: unknown): void {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a === b) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${a}\n  want ${b}`);
  }
}

// ---- the word ----
eq("word: plain", wordOf("chat.ts"), { q: "chat.ts", lines: null });
eq("word: a line", wordOf("chat.ts:12"), { q: "chat.ts", lines: { from: 12, to: 12 } });
eq("word: a range", wordOf("ui/chat.ts:12-40"), { q: "ui/chat.ts", lines: { from: 12, to: 40 } });
eq("word: a range on its way", wordOf("chat.ts:12-"), { q: "chat.ts", lines: { from: 12, to: 12 } });
eq("word: a colon on its way", wordOf("chat.ts:"), { q: "chat.ts", lines: null });
eq("word: backwards", wordOf("a:9-3"), { q: "a", lines: { from: 3, to: 9 } });
eq("word: as Claude Code writes it", wordOf("chat.ts#L4-L6"), { q: "chat.ts", lines: { from: 4, to: 6 } });
eq("word: a PR's number is no line", wordOf("#412"), { q: "#412", lines: null });
eq("word: empty", wordOf(""), { q: "", lines: null });
eq("path: typed ones", ["~", "~/x", "/etc", "./a", "../b", ".."].map(isPath), [true, true, true, true, true, true]);
eq("path: words are not", ["", ".github", "src/x", "~x", "..."].map(isPath), [false, false, false, false, false]);

// ---- the pick ----
eq("mention: plain", mention("app/ui/chat.ts", null), "@app/ui/chat.ts");
eq("mention: lines", mention("a.ts", { from: 4, to: 9 }), "@a.ts#L4-9");
eq("mention: one line", mention("a.ts", { from: 4, to: 4 }), "@a.ts#L4");
eq("mention: a space is quoted, lines inside", mention("my notes/a.md", { from: 2, to: 3 }), '@"my notes/a.md#L2-3"');
eq("mention: brackets are quoted", mention("app/[id]/page.tsx", null), '@"app/[id]/page.tsx"');
eq("mention: letters past ASCII are quoted", mention("docs/café.md", null), '@"docs/café.md"');
eq("mention: a first mark is quoted", ["+page.svelte", "@types/", "-x"].map((p) => mention(p, null)), ['@"+page.svelte"', '@"@types/"', '@"-x"']);
eq("mention: rooted ones are not", ["~/a/b.ts", "/etc/hosts", ".env", ".", "web/", "a/+page.ts"].map((p) => mention(p, null)), ["@~/a/b.ts", "@/etc/hosts", "@.env", "@.", "@web/", "@a/+page.ts"]);
for (const p of ["docs/café.md", "+page.svelte", "my notes/a.md", "a/@types/x.d.ts", "~/x/y.rs", "app/[id]/p.tsx"]) {
  const said = mention(p, { from: 2, to: 5 });
  eq(`mention: the sent message reads ${p} back whole`, pathSplit(`see ${said}, then`), ["see ", { raw: said, label: said }, ", then"]);
}
const put = (v: string, m = "@x.ts", more = false) => {
  const caret = v.indexOf("|");
  const s = v.replace("|", "");
  const r = putAt(s, s.lastIndexOf("@", caret - 1), caret, m, more);
  return `${r.value.slice(0, r.caret)}|${r.value.slice(r.caret)}`;
};
eq("put: at the end", put("fix @cha|"), "fix @x.ts |");
eq("put: in a sentence", put("why does @cha| redraw"), "why does @x.ts |redraw");
eq("put: the rest of a path goes", put("see @app/u|i/chat.ts now"), "see @x.ts |now");
eq("put: a word after a new @ stays", put("see @|now"), "see @x.ts |now");
eq("put: another @ is ready", put("fix @cha|", "@x.ts", true), "fix @x.ts @|");
eq("put: another @, before more words", put("fix @cha| and go", "@x.ts", true), "fix @x.ts @| and go");
eq("put: a line break stays", put("@cha|\nnext"), "@x.ts |\nnext");
eq("dir: opened in place", intoDir("in @app", 3, 7, "app/ui/"), { value: "in @app/ui/", caret: 11 });
eq("dir: one with a space is not typed on", intoDir("@my", 0, 3, "my dir/"), null);

// ---- the list ----
const hit = (path: string, o: Partial<FileHit> = {}): FileHit => ({ abs: `/r/${path}`, path, insert: path, kind: "file", at: [], ...o });
const pr: Ref = { kind: "pr", id: "412", title: "#412 Coupons", detail: "draft", text: "" };
const plan: Ref = { kind: "plan", id: "coupon-stack", title: "Coupons stack", detail: "", text: "" };
const many = Array.from({ length: 60 }, (_, i) => hit(`f${i}.ts`));
const said = (s: ReturnType<typeof sections>) => s.map((x) => `${x.title}: ${x.rows.length}+${x.more}`);
eq("sections: files, then the rest", said(sections("cou", "worktree", { hits: [hit("web/Coupon.js")], total: 1 }, [plan], false)), ["Files: 1+0", "Plans, reviews, charts, PRs, sessions: 1+0"]);
eq("sections: a PR named outright leads", sections("412", "worktree", { hits: [hit("a/x412.ts")], total: 1 }, [pr], false)[0].rows[0].k, "ref");
eq("sections: not over a file of that name", sections("coup", "worktree", { hits: [hit("coupon.ts")], total: 1 }, [plan], false)[0].rows[0].k, "file");
eq("sections: files make room", said(sections("f", "worktree", { hits: many, total: 90 }, [pr], false))[0], `Files: ${FILES_WITH}+${90 - FILES_WITH}`);
eq("sections: files alone", said(sections("f", "worktree", { hits: many, total: 60 }, [], false)), [`Files: ${FILES_ALONE}+${60 - FILES_ALONE}`]);
eq("sections: a wider search is for files", said(sections("f", "repos", { hits: [hit("f")], total: 1 }, [pr], false)), ["Files: 1+0"]);
eq("sections: a bare @ has both, and no count of more", said(sections("", "worktree", { hits: [hit("f")], total: 900 }, [pr, plan], false)), ["Recent and changed files: 1+0", "Plans, reviews, charts, PRs, sessions: 2+0"]);
eq("sections: looked wider", sections("zed", "worktree", { hits: [hit("zed")], total: 1 }, [], true)[0].title, "Not in this worktree. In your other repos");
eq("sections: a folder by its name", sections("~/c", "worktree", { hits: [hit("code", { kind: "dir" })], total: 1, dir: "~" }, [], false)[0].title, "~");
eq("sections: no files, the rest still lists", said(sections("", "worktree", null, [pr], false)), ["Plans, reviews, charts, PRs, sessions: 1+0"]);
eq("place: on, round", (["worktree", "repos", "mac", "sessions"] as const).map((p) => step(p, 1)), ["repos", "mac", "sessions", "worktree"]);
eq("place: back, round", (["worktree", "sessions"] as const).map((p) => step(p, -1)), ["sessions", "mac"]);

// ---- the sessions ----
eq("session word: spaces stay", sessionWord("ask @stack coupons", 4, 18), "stack coupons");
eq("session word: up to the caret", sessionWord("ask @stack coupons", 4, 10), "stack");
eq("session word: ended by a space first, a new line, or the caret leaving", [sessionWord("a @ b", 2, 5), sessionWord("@a\nb", 0, 4), sessionWord("@ab", 0, 0), sessionWord("xab", 0, 3)], [null, null, null, null]);
eq("session word: a sentence is no name", sessionWord(`@${"a ".repeat(50)}`, 0, 100), null);
const NOW = new Date(2026, 11, 27, 12, 0).getTime();
const min = 60_000;
eq("when: near and far", [NOW, NOW - 4 * min, NOW - 180 * min, NOW - 13 * 60 * min, NOW - 8 * 1440 * min, new Date(2025, 2, 4, 9).getTime(), 0].map((t) => whenText(t, NOW)), ["just now", "4 min", "3 h", "yesterday", "Dec 19", "Mar 4, 2025", ""]);
const sess = (o: Partial<SessRef>): SessRef => ({ kind: "session", id: "s", title: "t", detail: "shop", text: "", state: "idle", at: NOW - 4 * min, said: "", ...o });
eq("session: what it is doing", [sess({ state: "working" }), sess({ state: "waiting" }), sess({}), sess({ state: "past" }), sess({ at: 0 }), sess({ state: "asleep" })].map((s) => sessionSays(s, NOW)), ["shop · working now", "shop · waiting for you, 4 min", "shop · idle, 4 min", "shop · 4 min", "shop · idle", "shop · asleep, 4 min"]);
eq("sessions: open, then past with how many more", said(sessionSections({ open: [sess({})], past: [sess({}), sess({})], total: 40 })), ["Open sessions: 1+0", "Past sessions: 2+37"]);
eq("sessions: an empty kind has no heading", said(sessionSections({ open: [], past: [sess({})], total: 1 })), ["Past sessions: 1+0"]);
eq("marks: every word, any case", wordRuns("Stack coupons", "COUP st").filter((r) => r.hit).map((r) => r.s), ["St", "coup"]);
eq("marks: a letter that grows in lower case marks nothing", wordRuns("İstanbul", "stan").length, 1);
eq("runs: name and folder", runs("app/chat.ts", [0, 4, 5]), { name: [{ s: "ch", hit: true }, { s: "at.ts", hit: false }], dir: [{ s: "a", hit: true }, { s: "pp", hit: false }] });
eq("runs: at the top", runs("a.ts", []), { name: [{ s: "a.ts", hit: false }], dir: [] });
eq("icon: by kind", [fileIcon("a.rs", "file"), fileIcon("ui", "dir"), fileIcon("a.md", "file"), fileIcon("a.json", "file"), fileIcon("a.PNG", "file"), fileIcon("Makefile", "file")], ["code", "dir", "doc", "data", "image", "file"]);
eq("count: matches", countText("x", { hits: [], total: 1288, files: 4000, repos: 12 }), "1,288 matches in 12 checkouts");
eq("count: one", countText("x", { hits: [], total: 1, cut: false }), "1 match");
eq("count: at rest", countText("", { hits: [], total: 9, files: 1394 }), "1,394 files");

// ---- what is near ----
const tool = (name: string, file_path: string, children: unknown[] = []) => ({ k: "tool", name, input: { file_path }, children });
eq("claude: newest first, once, a subagent's too", claudeFiles([tool("Read", "/a"), { k: "text" }, tool("Edit", "/b"), tool("Task", "", [tool("Write", "/c")]), tool("Read", "/a"), tool("Bash", "/no")]), ["/a", "/c", "/b"]);
let p = readPicked("nonsense");
eq("picked: unreadable is none", p, {});
eq("picked: only lists of paths", readPicked('{"/a":["x"],"/b":[1],"/c":"no"}'), { "/a": ["x"] });
for (const x of ["1", "2", "1"]) p = addPicked(p, "/w", x);
eq("picked: newest first, once", p["/w"], ["1", "2"]);
for (let i = 0; i < 60; i++) p = addPicked(p, "/w", `f${i}`);
for (let i = 0; i < 60; i++) p = addPicked(p, `/w${i}`, "x");
eq("picked: bounded", [addPicked(p, "/z", "y")["/z"].length, Object.keys(p).length, Math.max(...Object.values(p).map((l) => l.length)) <= PICKED_EACH], [1, PICKED_DIRS, true]);

console.log(`chat_files_probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
