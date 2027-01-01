// node app/ui/chat_files_probe.ts — the @ menu as pure state
// (chat_files_model.ts): where it searches, what an @ word asks for, how a
// pick is written, and what the menu lists.
import {
  addPicked, artifactSections, centsText, claudeFiles, countText, failText, fileIcon, githubMatches, githubSections, homeOf, intoDir, isOnline, isPath, localMatches, mention, ONLINE_Q_MAX, pageSays, paidText, PLACES, putAt, readPicked, runs, sections, sessionSays, sessionSections, sessionWord, SLACK_WIDE, slackSections, step, stillWords, unfound, whenText, wordOf, wordRuns, FILES_ALONE, FILES_WITH, PICKED_DIRS, PICKED_EACH,
  type FileHit, type PageRef, type SessRef,
} from "./chat_files_model.ts";
import { pathSplit } from "./chat_paths.ts";
import type { Ref } from "./chat_turns_model.ts";

const page = (): PageRef => ({ kind: "notion", id: "1", title: "Launch", detail: "Product / Launches", text: "", url: "https://notion.so/1", edited: "2026-12-28T10:00:00Z", snippet: "" });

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
eq("place: on, round", (["worktree", "repos", "mac", "sessions", "github", "notion", "drive", "slack", "artifact"] as const).map((p) => step(p, 1)), ["repos", "mac", "sessions", "github", "notion", "drive", "slack", "artifact", "worktree"]);
eq("place: back, round", (["worktree", "sessions"] as const).map((p) => step(p, -1)), ["artifact", "mac"]);
eq("place: only the online ones cost", PLACES.filter((p) => isOnline(p.id)).map((p) => p.id), ["notion", "drive", "slack", "artifact"]);

// ---- online ----
eq("cost: cents", [0.0072, 0.0016, 0.0001, 0, 0.123, null].map(centsText), ["0.7¢", "0.2¢", "under 0.1¢", "nothing", "12¢", ""]);
eq("paid: what it took", paidText("notion", { hits: [page()], ms: 5100, cost: 0.0072, sent: true }), "1 result from Notion · 5.1 s · used 0.7¢");
eq("paid: not known is left out", paidText("drive", { hits: [], ms: 900, cost: null, sent: true }), "0 results from Google Drive · 0.9 s");
eq("fail: slow", failText("drive", { why: "slow", said: "", ms: 20012, cost: null, sent: true }), { head: "Google Drive did not answer in 20 seconds", rest: "The search stopped. What it used is not known, likely under 1¢. It will not try again by itself." });
eq("fail: in its words", failText("notion", { why: "said", said: "Notion said: no", ms: 900, cost: 0.004, sent: true }).rest, "The search stopped. It used 0.4¢. It will not try again by itself.");
eq("page: its row", [pageSays(page(), Date.parse("2026-12-28T10:10:00Z")), pageSays({ ...page(), edited: "?" }, 0)], ["Product / Launches · 10 min", "Product / Launches"]);

// ---- artifacts: this Mac's, then the search ----
const art = (id: string, title: string): PageRef => ({ kind: "artifact", id, title, detail: "Page · yours", text: "", url: `https://claude.ai/artifact/${id}`, edited: "", snippet: "" });
const mine = [art("a", "Coupon launch"), art("b", "Launch notes"), art("c", "Errors")];
const found = (hits: PageRef[]) => ({ hits, ms: 2100, cost: 0.004, sent: true });
const arts = (...a: Parameters<typeof artifactSections>) => artifactSections(...a).map((s) => `${s.title}: ${s.rows.map((r) => (r.k === "page" ? r.r.id : r.k === "ask" ? `[${r.title}]` : "?")).join()}${s.note ? ` / ${s.note}` : ""}`);
eq("artifacts: a match here is first, the search last", arts("launch", mine, null, "ready"), ["Published from this Mac: a,b", "The rest of your artifacts: [Search claude.ai for “launch”]"]);
eq("artifacts: every word, any order", localMatches(mine, "LAUNCH coup").map((r) => r.id), ["a"]);
eq("artifacts: none here leaves it to the pane", arts("zq", mine, null, "ready"), []);
eq("artifacts: nothing typed lists them, with no search", arts("", mine, null, "short"), ["Published from this Mac: a,b,c"]);
eq("artifacts: found online first, each once", arts("launch", mine, found([art("z", "Launch Q&A"), art("a", "Coupon launch")]), "ready"), ["2 results from claude.ai · 2.1 s · used 0.4¢: z,a", "Published from this Mac: b"]);
eq("artifacts: none online says so", arts("launch", mine, found([]), "ready"), ["Published from this Mac: a,b / claude.ai has none for “launch” · 2.1 s · used 0.4¢"]);
eq("artifacts: one with an old link is still one", unfound(mine, [{ ...art("new", "x"), slug: "b" }]).map((r) => r.id), ["a", "c"]);
eq("artifacts: a search that stopped short does not say none", arts("launch", mine, { ...found([]), more: true }, "ready")[0].includes("None found for “launch” · 2.1 s · used 0.4¢. This search may not"), true);
eq("artifacts: a failure waits for a press", arts("coupon", mine, { why: "said", said: "It broke", ms: 9, cost: 0.004, sent: true }, "ready"), ["Published from this Mac: a", "It broke: [Try again] / The search stopped. It used 0.4¢. It will not try again by itself."]);
eq("artifacts: while one is out, none to press", [arts("coupon", mine, null, "out"), arts("coupon", mine, null, "ready", "Notion")], [["Published from this Mac: a"], ["Published from this Mac: a / Notion is still being searched. One search runs at a time."]]);

// ---- Slack: public channels, then the private ones when pressed ----
const slack = (wide: boolean, hits: PageRef[]) => slackSections({ ...found(hits), wide }).map((s) => `${s.title}: ${s.rows.map((r) => (r.k === "ask" ? `[${r.title}]${r.wide ? " wide" : ""}` : r.k)).join()}`);
eq("slack: the private ones are a press of their own", slack(false, [page()]), ["1 result from Slack’s public channels · 2.1 s · used 0.4¢: page", `Not searched yet: [${SLACK_WIDE}] wide`]);
eq("slack: once they were searched, no more to press", slack(true, [page(), page()]), ["2 results from all of your Slack · 2.1 s · used 0.4¢: page,page"]);
eq("slack: nothing found, or nothing asked, is the pane's to say", [slack(false, []), slackSections(null)], [[], []]);

// ---- GitHub: the recent ones, then the search ----
const hubItem = (id: string, title: string, detail = "shop · PR · open · mina", snippet = ""): PageRef => ({ kind: "github", id, title, detail, text: "", url: "", edited: "", snippet });
const hubList = { items: [hubItem("o/shop#4120", "#4120 Coupon copy"), hubItem("o/shop#412", "#412 Coupons stack", "shop · PR · draft · mina", "dev/stack"), hubItem("o/api#9", "#9 Expired codes", "api · issue · open · theo")], branches: [hubItem("o/shop@dev/stack", "dev/stack", "shop · branch · Mina")], commits: [] as PageRef[], repos: 2, note: "" };
const hubSecs = (...a: Parameters<typeof githubSections>) => githubSections(...a).map((s) => `${s.title}: ${s.rows.map((r) => (r.k === "page" ? r.r.id : r.k === "ask" ? `[${r.title}]${r.free ? " free" : ""}` : "?")).join()}`);
eq("github: a number is that one first", [githubMatches(hubList.items, "412"), githubMatches(hubList.items, "#412")].map((l) => l.map((r) => r.id)), [["o/shop#412", "o/shop#4120"], ["o/shop#412", "o/shop#4120"]]);
eq("github: by repo, state, author or branch", ["shop draft", "theo", "dev/stack", "issue api"].map((q) => githubMatches(hubList.items, q).map((r) => r.id).join()), ["o/shop#412", "o/api#9", "o/shop#412", "o/api#9"]);
eq("github: nothing typed lists them, with no search", hubSecs("", hubList, null, false), ["Recent pull requests and issues: o/shop#4120,o/shop#412,o/api#9", "Branches, as last fetched: o/shop@dev/stack"]);
eq("github: the search is the last row", hubSecs("stack", hubList, null, false), ["Recent pull requests and issues: o/shop#412", "Branches, as last fetched: o/shop@dev/stack", "Older ones, and your other repos: [Search GitHub for “stack”] free"]);
eq("github: what it found is first, each once", hubSecs("stack", hubList, { hits: [hubItem("o/old#1", "#1 Stack"), hubItem("o/shop#412", "x")] }, false), ["2 found by searching GitHub: o/old#1,o/shop#412", "Branches, as last fetched: o/shop@dev/stack"]);
eq("github: none, out, and failed", [hubSecs("zq", hubList, { hits: [] }, false), hubSecs("zq", hubList, null, true), hubSecs("zq", hubList, { hits: [], error: "rate limited" }, false)], [["GitHub's search found nothing for “zq”: "], ["Searching GitHub for “zq”…: "], ["rate limited: [Try again] free"]]);
eq("github: with no gh the branches still list", hubSecs("", { ...hubList, items: [], note: "not signed in" }, null, false), ["Only branches and commits are listed: ", "Branches, as last fetched: o/shop@dev/stack"]);
const sha = "a4120e2b00a41c9e2b00a41c9e2b00a41c9e2b00";
const commits = [{ ...hubItem(`o/shop@${sha}`, "Stack coupons (#412)", "shop · commit a4120e2b0 · Mina"), url: `https://github.com/o/shop/commit/${sha}` }];
eq("github: commits are after the branches", hubSecs("stack", { ...hubList, commits }, { hits: [] }, false).slice(1, 3), ["Branches, as last fetched: o/shop@dev/stack", `Commits, as last fetched: o/shop@${sha}`]);
eq("github: a commit is found by its words, its repo and the start of its sha, not digits in it", ["coupons mina", "o/shop", "a4120e2", sha, "4120", "20e2b00", "a4120f2"].map((q) => githubMatches(commits, q).length), [1, 1, 1, 1, 0, 0, 0]);
eq("github: some repos not read says so", hubSecs("theo", { ...hubList, note: "timed out" }, null, false)[0], "Some repos’ pull requests and issues are missing: ");
eq("github: with no repo there, no search to press", hubSecs("coupon", { items: [], branches: [], commits: [], repos: 0, note: "" }, null, false), []);
eq("github: gh's reason is a line of its own", githubSections("", { ...hubList, note: "timed out" }, null, false)[0].note, "gh said: timed out");
eq("github: but words that name one can be searched", hubSecs("x repo:o/n", { items: [], branches: [], commits: [], repos: 0, note: "" }, null, false), ["Older ones, and your other repos: [Search GitHub for “x repo:o/n”] free"]);
eq("a page's home", ["github", "slack", "artifact"].map(homeOf), ["GitHub", "Slack", "claude.ai"]);

// ---- words with spaces, or the sentence going on ----
eq("words: a few may still be a search", ["coupon", "coupon field", "coupon ", "chat files model probe ts", "launch notes.md"].map((q) => stillWords(q, true)), [true, true, true, true, true]);
eq("words: a long one, or one past a clause, is a sentence", ["a b c d e f", "coupon, and then", "coupon. Then", "is it coupon? yes"].map((q) => stillWords(q, false)), [false, false, false, false]);
eq("words: a typed path, or a line, ends at its space", ["~/code/x ", "../a b", "chat.ts:12 ", "chat.ts#L4 and"].map((q) => stillWords(q, true)), [false, false, false, false]);
eq("words: a line still being typed does not", [stillWords("coupon chat.ts:12", true), stillWords("~/code notes", false)], [true, true]);

// ---- the sessions ----
eq("session word: spaces stay", sessionWord("ask @stack coupons", 4, 18), "stack coupons");
eq("session word: up to the caret", sessionWord("ask @stack coupons", 4, 10), "stack");
eq("session word: ended by a space first, a new line, or the caret leaving", [sessionWord("a @ b", 2, 5), sessionWord("@a\nb", 0, 4), sessionWord("@ab", 0, 0), sessionWord("xab", 0, 3)], [null, null, null, null]);
eq("online word: may be longer, up to what is sent", [sessionWord(`@${"a ".repeat(50)}`, 0, 101, ONLINE_Q_MAX)?.length, sessionWord(`@${"a".repeat(201)}`, 0, 202, ONLINE_Q_MAX)], [100, null]);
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
