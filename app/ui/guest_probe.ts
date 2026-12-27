// node app/ui/guest_probe.ts — the guest page's model (guest_model.ts), a
// pure module, which Node runs as TypeScript.
import { canPrompt, chatWatchText, isChat, composerKey, hasTurn, MAX_PROMPT_BYTES, tooLongText, turnLostText, holdText, hhmm, myChips, refusedText, stateText, turnButton, turnNeededText, turnRefusedText, withPrompts, CHIP_LINGER_MS, type Prompt } from "./guest_model.ts";
import { badge, canRejoin, canType, chartsOf, first, GAP_ROW, historyRows, hue, HUES, initials, isGrid, joinHistory, keyGoesOn, next, openingPane, outText, paneIn, people, pickChartPane, pickPage, pickTab, tabsOf, tokenOf, type Page, type Screen, clock, evidenceAsked, evidenceGroups, markAt, seeks } from "./guest_model.ts";
import { altArrow } from "./altarrow.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

// The invite link.
ok("a link's token is read from the fragment", tokenOf(`#join=${TOKEN}`) === TOKEN);
ok("…among other fragment parts", tokenOf(`#x=1&join=${TOKEN}`) === TOKEN);
ok("no fragment, no token", tokenOf("") === "" && tokenOf("#") === "");
ok("a short or odd token is not one", tokenOf("#join=abc") === "" && tokenOf(`#join=${TOKEN}<script>`) === "");
ok("no token: the no-link screen", first("").s === "nolink");
ok("a token: the name screen", first(TOKEN).s === "name");

// The screens, in order.
let s: Screen = first(TOKEN);
s = next(s, { t: "join" });
ok("join knocks", s.s === "knocking");
s = next(s, { t: "waiting" });
ok("waiting waits", s.s === "waiting");
s = next(s, { t: "admitted", id: 3, level: "read-write", name: "Sam", title: "seamux · dev" });
ok("admitted is in, with the level and title", s.s === "in" && s.level === "read-write" && s.title === "seamux · dev", s);
ok("a read-write guest types", canType(s));
const inside = s;
s = next(s, { t: "ended", why: "kicked" });
ok("kicked is out", s.s === "out" && s.why === "kicked");
ok("a guest who is out types nothing", !canType(s));
ok("out stays out on a late admit", next(s, { t: "admitted", id: 9, level: "read-write", name: "x" }).s === "out");
ok("out stays out on a close", next(s, { t: "closed" }) === s);
ok("admitted straight from knocking (no wait) is in", next({ s: "knocking" }, { t: "admitted", id: 1, level: "read-only", name: "A" }).s === "in");
ok("an admit before Join changes nothing", next({ s: "name" }, { t: "admitted", id: 1, level: "read-write", name: "A" }).s === "name");
ok("an unknown level is read-only", (() => {
  const x = next({ s: "waiting" }, { t: "admitted", id: 1, level: "admin" as never, name: "A" });
  return x.s === "in" && x.level === "read-only";
})());
const ro = next({ s: "waiting" }, { t: "admitted", id: 2, level: "read-only", name: "Ana" });
ok("a read-only guest's keyboard sends nothing", !canType(ro));
ok("a denial is out with its reason", (() => {
  const x = next({ s: "waiting" }, { t: "denied", why: "host" });
  return x.s === "out" && x.why === "denied:host";
})());
ok("a close while in is a lost connection", (() => {
  const x = next(inside, { t: "closed" });
  return x.s === "out" && x.why === "lost";
})());
ok("a close before admit is unreachable", (() => {
  const x = next({ s: "knocking" }, { t: "closed" });
  return x.s === "out" && x.why === "unreachable";
})());
ok("no link stays no link", next({ s: "nolink" }, { t: "join" }).s === "nolink");

// What the out screens say.
for (const why of ["denied:invite", "denied:host", "denied:timeout", "denied:busy", "denied:ended", "stopped", "kicked", "expired", "exited", "slow", "lost", "unreachable"]) {
  const t = outText(why);
  ok(`out text for ${why}`, t.title.length > 0 && t.line.length > 0 && t.title !== "You're out", t);
}
ok("an unknown reason still reads", outText("weird").title === "You're out");
ok("no rejoin after a no or a kick", !canRejoin("denied:host") && !canRejoin("kicked") && !canRejoin("denied:invite"));
ok("rejoin after a dropped connection or a timeout", canRejoin("lost") && canRejoin("denied:timeout") && canRejoin("slow"));

// Initials and colours.
ok("two words, two initials", initials("Sam Lee") === "SL");
ok("one word, one initial", initials("ana") === "A");
ok("first and last of many", initials("Mary Jo Kim") === "MK");
ok("blank is a question mark", initials("   ") === "?");
ok("an emoji-led name keeps its first character whole", initials("Émile Zola") === "ÉZ");
ok("a person keeps their colour", hue(7) === hue(7) && hue(7) === HUES[7 % HUES.length]);
ok("neighbours differ", hue(1) !== hue(2));

// The badge.
ok("read-write badge warns it runs on the host", badge("read-write").text === "read-write" && badge("read-write").title.includes("host's machine"));
ok("read-only badge says keys send nothing", badge("read-only").text === "read-only" && badge("read-only").title.includes("sends nothing"));

// The top bar's order.
const ps = [
  { id: 5, name: "Bo", level: "read-only" as const, typing: false },
  { id: 2, name: "Sam", level: "read-write" as const, typing: true },
  { id: 9, name: "Me", level: "read-only" as const, typing: false },
];
ok("you first, then by join", people(ps, 9).map((p) => p.name).join() === "Me,Sam,Bo", people(ps, 9).map((p) => p.name));

// History: joining the newest rows on by their overlap.
const rows = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => `r${a + i}`);
ok("history: nothing had, all fresh rows", joinHistory([], rows(1, 5)).join() === rows(1, 5).join());
ok("history: nothing fresh, nothing added", joinHistory(rows(1, 5), []).length === 0);
ok("history: no new rows, nothing added", joinHistory(rows(1, 300), rows(101, 300)).length === 0);
ok("history: new rows past the overlap are added", joinHistory(rows(1, 300), rows(111, 310)).join() === rows(301, 310).join(), joinHistory(rows(1, 300), rows(111, 310)));
ok("history: more went by than the tail holds: a gap row, then the fresh rows", (() => {
  const j = joinHistory(rows(1, 300), rows(600, 799));
  return j[0] === GAP_ROW && j.length === 201 && j[1] === "r600";
})());
ok("history: repeated rows don't duplicate", joinHistory([...rows(1, 10), "same", "same", "same"], ["same", "same", "same", "new1"]).join() === "new1");
ok("history: a one-row match isn't trusted when more rows could match", joinHistory(["a", "b", "x"], ["x", "c", "d"])[0] === GAP_ROW);
ok("history: a short history matches what it has", joinHistory(["a", "b"], ["a", "b", "c"]).join() === "c");
ok("history: rows split on CRLF, none for empty", historyRows("a\r\nb").length === 2 && historyRows("").length === 0);

// History: the view's state.
ok("view: a read-write guest's key goes on, a read-only guest's doesn't", keyGoesOn("read-write") && !keyGoesOn("read-only"));

// The right pane's tabs.
const pg = (kind: Page["kind"], id: string): Page => ({ kind, id, label: id, state: "", stamp: "" });
const listed = [pg("media", "m2"), pg("plan", "alpha"), pg("pr", "card"), pg("media", "m1"), pg("ask", "q1"), pg("review", "r1"), pg("plan", "beta"), { ...pg("plan", "x"), kind: "unknown" as never }];
const tabs = tabsOf(listed);
ok("tabs: one per kind with pages, in the fixed order", tabs.map((t) => t.label).join() === "Question,Plan,Review,PR,Pictures", tabs.map((t) => t.label));
ok("tabs: a tab keeps the server's order", tabs.find((t) => t.kind === "media")!.pages.map((p) => p.id).join() === "m2,m1");
ok("tabs: a kind the page doesn't know is left out", !tabs.some((t) => (t.kind as string) === "unknown"));
ok("tabs: the chosen tab survives a refresh", pickTab(tabs, "pr") === "pr");
ok("tabs: a vanished tab falls back to the first", pickTab(tabsOf(listed.filter((p) => p.kind !== "media")), "media") === "ask");
ok("tabs: none at all is none", pickTab([], "plan") === "");
ok("pages: the chosen page survives, a gone one falls back", pickPage(tabs[1], "beta") === "beta" && pickPage(tabs[1], "gone") === "alpha" && pickPage(undefined, "x") === "");
ok("grid: pictures and evidence draw as a grid, the rest in a frame", isGrid("media") && isGrid("evidence") && !isGrid("plan") && !isGrid("pr") && !isGrid(""));

// The judge's evidence, grouped by scenario (plan judge-video).
const ev = (id: string, extra: Partial<Page> = {}): Page => ({ kind: "evidence", id, label: id, state: "image", stamp: "1", ...extra });
const evPages: Page[] = [
  ev("replay"),
  ev("v1", { state: "video", group: "p/s1", groupLabel: "p · s1 · Save (0.92)" }),
  ev("a1", { group: "p/s1", groupLabel: "p · s1 · Save (0.92)", at: 2.5 }),
  ev("a2", { group: "p/s1", groupLabel: "p · s1 · Save (0.92)" }),
  ev("v1b", { state: "video", group: "p/s1" }),
  ev("b1", { group: "p/s2", groupLabel: "p · s2 · Undo (0.85)", at: 1 }),
];
const eg = evidenceGroups(evPages);
ok("evidence: pages without a group stay loose, a second recording too; groups keep the listed order",
  eg.loose.map((p) => p.id).join() === "replay,v1b" && eg.groups.map((g) => g.group).join() === "p/s1,p/s2", eg);
ok("evidence: a group has its video and its stills in order, and its heading", eg.groups[0].video?.id === "v1" && eg.groups[0].stills.map((p) => p.id).join() === "a1,a2" && eg.groups[0].label === "p · s1 · Save (0.92)" && !eg.groups[1].video, eg.groups);
ok("evidence: only a timed still in a group with a video seeks", seeks(eg.groups[0], eg.groups[0].stills[0]) && !seeks(eg.groups[0], eg.groups[0].stills[1]) && !seeks(eg.groups[1], eg.groups[1].stills[0]));
ok("evidence: times read m:ss", clock(0) === "0:00" && clock(7.9) === "0:07" && clock(72) === "1:12" && clock(-3) === "0:00");
ok("evidence: a mark sits at its share of the duration, none while it is unknown", markAt(5, 20) === 25 && markAt(30, 20) === 100 && markAt(1, Infinity) === null && markAt(1, 0) === null);
ok("evidence: a link opens only from the guest's own frame and only a listed group",
  evidenceAsked({ evidence: "p/s1" }, true, ["p/s1"]) === "p/s1" && evidenceAsked({ evidence: "p/s1" }, false, ["p/s1"]) === "" &&
  evidenceAsked({ evidence: "p/s9" }, true, ["p/s1"]) === "" && evidenceAsked("p/s1", true, ["p/s1"]) === "" && evidenceAsked({ evidence: 1 }, true, ["1"]) === "");

// Charts: every version, each pane a page.
const cp = (id: string, chart: string, version: number, pane: string, picked = false): Page => ({ kind: "chart", id, label: chart.toUpperCase(), state: "", stamp: "", chart, version, pane, picked });
const chartPages = [cp("a1", "a", 1, "Option A"), cp("a2", "a", 2, "Option A"), cp("a2b", "a", 2, "Option B"), cp("b1", "b", 1, "context"), cp("a3", "a", 3, "Option A"), cp("a3b", "a", 3, "Option B")];
const charts = chartsOf(chartPages);
ok("charts: grouped by chart, in listed order", charts.map((c) => c.chart).join() === "a,b");
ok("charts: versions oldest first, panes in order", charts[0].versions.map((v) => `${v.n}:${v.panes.map((p) => p.id).join("+")}`).join() === "1:a1,2:a2+a2b,3:a3+a3b");
ok("charts: the Charts tab counts charts, not panes", tabsOf(chartPages).find((t) => t.kind === "chart")!.count === 2);
ok("charts: no pick opens on the latest version's first pane", openingPane(charts[0]) === "a3");
const pickedCharts = chartsOf(chartPages.map((p) => (p.id === "a2b" ? { ...p, picked: true } : p)));
ok("charts: the host's pick opens first, even in an older version", openingPane(pickedCharts[0]) === "a2b");
ok("charts: a version change keeps the pane's name", paneIn(charts[0], 2, "a3b") === "a2b");
ok("charts: a version without that pane opens its first", paneIn(charts[0], 1, "a3b") === "a1");
ok("charts: the pane shown survives a refresh", pickChartPane(charts, "a2", "a").pane === "a2");
ok("charts: a gone pane falls back to its chart's opening pane", JSON.stringify(pickChartPane(charts, "gone", "b")) === JSON.stringify({ chart: "b", pane: "b1" }));
ok("charts: nothing shown yet opens the first chart", pickChartPane(charts, "", "").pane === "a3" && pickChartPane([], "", "").pane === "");
ok("charts: a page with no chart id is a chart of its own", chartsOf([pg("chart", "x"), pg("chart", "y")]).length === 2);

// Whole prompts (plan multiplayer-prompts).
{
  const rw: Screen = { s: "in", id: 3, level: "read-write", name: "Sam", title: "", kind: "terminal" };
  const ro: Screen = { s: "in", id: 4, level: "read-only", name: "Ana", title: "", kind: "terminal" };
  ok("prompts: a read-write guest gets the composer", canPrompt(rw));
  ok("prompts: a read-only guest doesn't", !canPrompt(ro));
  ok("prompts: nobody outside does", !canPrompt({ s: "waiting" }) && !canPrompt({ s: "out", why: "kicked" }));
  ok("prompts: Enter sends", composerKey("Enter", false, false) === "send");
  ok("prompts: Shift+Enter is a new line", composerKey("Enter", true, false) === "own");
  ok("prompts: Enter while composing (an input method) is the method's", composerKey("Enter", false, true) === "own");
  ok("prompts: Escape gives the keys back to the terminal", composerKey("Escape", false, false) === "terminal");
  ok("prompts: other keys are the textarea's", composerKey("a", false, false) === "own");
  const P = (id: number, guest: number, state: Prompt["state"], at: number, why = ""): Prompt => ({ id, guest, name: guest === 3 ? "Sam" : "Rin", text: `t${id}`, state, why, at });
  ok("prompts: a held prompt says why", stateText(P(1, 3, "held", 0, "asking"), 3) === "held: Claude is asking something");
  ok("prompts: every hold reason has words", ["asking", "host-typing", "not-claude"].every((w) => holdText(w) !== w) && holdText("") === "waiting" && holdText("odd") === "odd");
  ok("prompts: dropped by the host or by you", stateText(P(1, 3, "dropped", 0, "host"), 3) === "dropped by the host" && stateText(P(1, 3, "dropped", 0, "sender"), 3) === "you dropped it" && stateText(P(1, 5, "dropped", 0, "sender"), 3) === "dropped");
  ok("prompts: a kicked or departed guest's prompts say so", stateText(P(1, 5, "dropped", 0, "kicked"), 3) === "dropped: Rin was removed" && stateText(P(1, 5, "dropped", 0, "left"), 3) === "dropped: Rin left" && stateText(P(1, 3, "dropped", 0, "left"), 3) === "dropped: you left");
  ok("prompts: waiting, sent and failed", stateText(P(1, 3, "queued", 0), 3) === "waiting" && stateText(P(1, 3, "sent", 0, "paste"), 3) === "sent" && stateText(P(1, 3, "failed", 0, "x"), 3) === "didn't send");
  const now = 100000;
  const items = [P(1, 3, "sent", now - CHIP_LINGER_MS - 1), P(2, 3, "sent", now - 100), P(3, 3, "queued", 0), P(4, 5, "queued", now), P(5, 3, "held", 0, "asking")];
  ok("prompts: chips are your waiting ones and your just-finished ones", JSON.stringify(myChips(items, 3, now).map((p) => p.id)) === "[2,3,5]", myChips(items, 3, now));
  ok("prompts: every refusal has words", ["read-only", "too-many", "too-long", "empty", "not yours", "already gone", "sending"].every((w) => !refusedText(w).startsWith("The share refused")));
  ok("prompts: an unknown refusal is named", refusedText("odd").includes("odd"));
  const tabs = tabsOf([pg("plan", "p")]);
  ok("prompts: no Prompts tab before any prompt", withPrompts(tabs, 0).length === 1);
  ok("prompts: the Prompts tab comes last, counted", withPrompts(tabs, 2).at(-1)?.kind === "prompts" && withPrompts(tabs, 2).at(-1)?.count === 2);
  ok("prompts: Prompts alone when there are no pages", pickTab(withPrompts([], 1), "") === "prompts");
  ok("prompts: a time is hours and minutes", /^\d\d:\d\d$/.test(hhmm(Date.UTC(2026, 11, 8, 9, 5))));
}

{
  const rw: Screen = { s: "in", id: 3, level: "read-write", name: "Sam", title: "", kind: "terminal" };
  const ro: Screen = { s: "in", id: 4, level: "read-only", name: "Ana", title: "", kind: "terminal" };
  const mine = { id: 3, name: "Sam" };
  const rins = { id: 9, name: "Rin" };
  ok("long: a prompt at the limit fits", tooLongText("x".repeat(MAX_PROMPT_BYTES)) === "");
  ok("long: one byte over says how long it is", tooLongText("x".repeat(MAX_PROMPT_BYTES + 1)).startsWith("That prompt is too long: 8 KB at most, and this is 8.0 KB"));
  ok("long: bytes, not characters, as the server counts", tooLongText("\u00e9".repeat(5000)) !== "");
  ok("turn: free keys offer Take", turnButton(rw, null).show && turnButton(rw, null).take && !turnButton(rw, null).disabled && turnButton(rw, null).text === "Take the keys");
  ok("turn: holding them offers Release", turnButton(rw, mine).text === "Release" && !turnButton(rw, mine).take && hasTurn(rw, mine));
  ok("turn: someone else's keys can't be taken", turnButton(rw, rins).disabled && turnButton(rw, rins).text === "Rin has the keys" && !hasTurn(rw, rins));
  ok("turn: a read-only guest never gets the button", !turnButton(ro, null).show && !turnButton(ro, rins).show && !turnButton({ s: "joining" } as Screen, null).show);
  ok("turn: nobody holding means no turn", !hasTurn(rw, null) && !hasTurn({ s: "joining" } as Screen, mine));
  ok("turn: a key without the turn names the holder and keeps the box", turnNeededText(rins).startsWith("Rin has the keys") && turnNeededText(null).startsWith("Take the keys") && turnNeededText(null).includes("box below"));
  ok("turn: losing the keys says why", turnLostText("cleared") === "The host took the keys back." && turnLostText("lapsed").includes("20 seconds") && turnLostText("released") === "");
  ok("turn: a refused claim says why", turnRefusedText("held", rins) === "Rin took the keys first." && turnRefusedText("read-only", null).includes("watch"));
}

// A shared chat (plan chat-share): the chat has its own composer and no
// keys to take; a read-only guest is told they can only watch.
{
  const admitted = (kind?: string, level: "read-write" | "read-only" = "read-write") => next({ s: "waiting" }, { t: "admitted", id: 5, level, name: "Cy", kind });
  const chat = admitted("chat");
  const term = admitted(undefined);
  ok("chat: admitted with kind chat is a chat", chat.s === "in" && chat.kind === "chat" && isChat(chat), chat);
  ok("chat: no kind is a terminal, as before", term.s === "in" && term.kind === "terminal" && !isChat(term), term);
  ok("chat: an unknown kind is a terminal", isChat(admitted("other")) === false);
  ok("chat: no prompt composer under it", !canPrompt(chat) && canPrompt(term));
  ok("chat: no turn button, even read-write", !turnButton(chat, null).show && turnButton(term, null).show);
  ok("chat: a watcher is told", chatWatchText(admitted("chat", "read-only")).includes("watch"));
  ok("chat: one who can act is told nothing", chatWatchText(chat) === "" && chatWatchText(admitted(undefined, "read-only")) === "");
}

// Option with an arrow, in both terminals.
{
  const k = (key: string, more = {}) => ({ key, altKey: true, shiftKey: false, ctrlKey: false, metaKey: false, ...more });
  ok("alt arrow: a word back and on, on a Mac", altArrow(k("ArrowLeft"), true) === "\x1bb" && altArrow(k("ArrowRight"), true) === "\x1bf");
  ok("alt arrow: up and down are xterm's on a Mac", altArrow(k("ArrowUp"), true) === null && altArrow(k("ArrowDown"), true) === null);
  ok("alt arrow: Ctrl's arrow elsewhere", altArrow(k("ArrowLeft"), false) === "\x1b[1;5D" && altArrow(k("ArrowUp"), false) === "\x1b[1;5A");
  ok("alt arrow: no other key", altArrow(k("b"), true) === null && altArrow(k("ArrowLeft", { shiftKey: true }), true) === null && altArrow(k("ArrowLeft", { altKey: false }), true) === null);
}

console.log(`guest_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
