// node app/ui/voyages_probe.ts — the Voyages tab's model (voyages_model.ts)
// with no DOM: sections by kind, a plan's scenario verdict line and failing
// check, where each item came from, and the voyage's lines. Node runs this
// file as TypeScript.
import {
  ADDABLE, addSaid, feedSaid, findVoyage, listNote, recent, slugify, publishAsk, livingLine, keepLine, syncedSaid, approveCard, sessionLine, tabNote, SESSION_OFF, notionAt, notionLine, notionTrouble, notionSession, notionAsk, type NotionVoyage, type SyncSession, feedLine, blockedNote, pullLine, wantsPull, pulledSaid, replyBlocked, threadTags, type PublishPreview,
  addsLine, ago, descLine, failingLine, fedCounts, feedLabel, itemMeta, mediaLine, pick, pills,
  scenarioCounts, sections, sourceLabel, verdictLine, type Feed, type Item, type Scenario, type Shown,
} from "./voyages_model.ts";

const checks: [string, boolean, string?][] = [];
const ok = (name: string, cond: boolean, detail = "") => checks.push([name, cond, detail]);

const NOW = Date.parse("2026-12-18T12:00:00Z");
let next = 1;
function item(kind: Item["kind"], title: string, more: Partial<Item> = {}): Item {
  return {
    id: next++, row_id: next, ws: "/code/shop", kind, locator: title.toLowerCase(), title, path: "", url: "", branch: "",
    session_id: "", created_at: "2026-12-18T09:00:00.000Z", updated_at: "", source: "wake", added_at: "", removed_at: null,
    gone: false, ...more,
  };
}
function sc(id: string, pass: boolean, more: Partial<Scenario> = {}): Scenario {
  return { id, title: id, score: pass ? 0.95 : 0.6, pass, met: null, of: null, failing: [], reason: "", video: false, shots: 0, ...more };
}

const failing = sc("find-in-long-chat", false, {
  met: 6, of: 7, video: true, shots: 3,
  failing: [{ label: "Waypoint tick lands on the matched turn", cause: "unbacked" }],
});
const passing = sc("waypoint-jump", true, { met: 7, of: 7, video: true, shots: 1 });
const plan = item("plan", "Chat search", { scenarios: { at: "2026-12-18T11:00:00Z", pass: false, full: true, threshold: 0.8, items: [failing, passing] } });
const items: Item[] = [
  item("chart", "Search layout", { chart: { status: "chosen", decision: "", chosen: "Docked bar", versions: 3 }, source: "feed:session:4f2a91c0-77" }),
  item("artifact", "Design notes", { url: "https://claude.ai/public/artifacts/x", source: "feed:session:4f2a91c0-77" }),
  plan,
  item("review", "chat-search inc 3", { source: "cli" }),
  item("plan", "Bare plan", { source: "wake" }),
];

// ---- sections ---------------------------------------------------------------
{
  const s = sections(items);
  ok("sections: in order, each with its kinds", s.map((x) => `${x.id}:${x.items.length}`).join() === "made:2,plans:3,scenarios:1", s.map((x) => `${x.id}:${x.items.length}`).join());
  ok("sections: a plan with no verdict is not under Scenarios", !s[2].items.some((i) => i.title === "Bare plan"));
  ok("sections: an empty one is left out", sections([items[0]]).map((x) => x.id).join() === "made");
  ok("sections: none for no items", sections([]).length === 0);
}
{
  const c = scenarioCounts(items);
  ok("scenario counts: total and failing", c.total === 2 && c.failing === 1, JSON.stringify(c));
  const p = pills(items).map((x) => x.label);
  ok("pills: All first, then each section", p.join("|") === "All 5|Charts and artifacts 2|Plans and reviews 3|Scenarios 2 · 1 failing", p.join("|"));
  const allPass = pills([item("plan", "P", { scenarios: { at: "", pass: true, full: true, threshold: 0.8, items: [passing] } })]);
  ok("pills: no failing count when all pass", allPass[allPass.length - 1].label === "Scenarios 1", allPass.map((x) => x.label).join("|"));
}

// ---- a plan's scenario verdicts ----------------------------------------------
ok("verdict: checks met of total", verdictLine(failing) === "fail · 6 of 7 checks", verdictLine(failing));
ok("verdict: a pass", verdictLine(passing) === "pass · 7 of 7 checks", verdictLine(passing));
ok("verdict: a free scenario shows its score", verdictLine(sc("free", true, { score: 0.9 })) === "pass · 0.90");
ok("verdict: no score, no checks", verdictLine(sc("x", false, { score: null })) === "fail");
ok("failing: label and the cause in words", failingLine(failing.failing[0]) === "Waypoint tick lands on the matched turn — claimed with no evidence kept", failingLine(failing.failing[0]));
ok("failing: no cause, the label alone", failingLine({ label: "The bar docks", cause: "" }) === "The bar docks");
ok("failing: an unknown cause is shown as given", failingLine({ label: "L", cause: "timed out" }) === "L — timed out");
ok("media: recording and shots", mediaLine(failing) === "recording · 3 shots", mediaLine(failing));
ok("media: one shot", mediaLine(sc("x", true, { shots: 1 })) === "1 shot");
ok("media: none", mediaLine(sc("x", true)) === "");

// ---- where items came from ---------------------------------------------------
ok("source: a session feed, shortened", sourceLabel("feed:session:4f2a91c0-77aa") === "session 4f2a91c0", sourceLabel("feed:session:4f2a91c0-77aa"));
ok("source: a workspace feed, by its name", sourceLabel("feed:workspace:/code/chat-search/") === "workspace chat-search", sourceLabel("feed:workspace:/code/chat-search/"));
ok("source: hand adds", ["wake", "chat", "tab", "cli"].map(sourceLabel).join("|") === "the Wake|a chat|this tab|the CLI");
ok("source: anything else as given", sourceLabel("bosun") === "bosun");
ok("adds: hand adds counted, feeds left out", addsLine(items) === "2 from the Wake · 1 from the CLI", addsLine(items));
ok("adds: none", addsLine(items.slice(0, 2)) === "");

const feeds: Feed[] = [
  { id: 1, kind: "session", value: "4f2a91c0-77", started_at: "", stopped_at: null },
  { id: 2, kind: "workspace", value: "/code/chat-search", started_at: "", stopped_at: "2026-12-18T10:00:00Z" },
];
{
  const n = fedCounts(feeds, items);
  ok("fed counts: by feed", n.get(1) === 2 && n.get(2) === 0, JSON.stringify([...n]));
  const f = feedLabel(feeds[1]);
  ok("feed label: a stopped workspace", f.what === "chat-search" && f.kind === "workspace" && !f.on, JSON.stringify(f));
  ok("feed label: a running session", feedLabel(feeds[0]).what === "4f2a91c0" && feedLabel(feeds[0]).on);
}
{
  const v: Shown = { slug: "s", title: "Chat search", about: "The Cmd-F bar.", created_at: "", updated_at: "", hub_url: "", exported_at: null, feeds, items };
  ok("desc: about, then the running feeds", descLine(v) === "The Cmd-F bar. Fed from session 4f2a91c0.", descLine(v));
  ok("desc: no about, no feeds", descLine({ ...v, about: "", feeds: [] }) === "");
}

// ---- an item's line -----------------------------------------------------------
ok("meta: a chart's pick, its age, its source", itemMeta(items[0], NOW) === "picked Docked bar · 3h ago · from session 4f2a91c0", itemMeta(items[0], NOW));
ok("meta: an artifact says claude.ai", itemMeta(items[1], NOW).startsWith("claude.ai · "), itemMeta(items[1], NOW));
ok("meta: a gone row says it shows from its snapshot", itemMeta({ ...items[3], gone: true }, NOW).endsWith("kept from its snapshot"), itemMeta({ ...items[3], gone: true }, NOW));
ok("ago: steps", [ago("2026-12-18T11:59:30Z", NOW), ago("2026-12-18T11:55:00Z", NOW), ago("2026-12-16T12:00:00Z", NOW), ago("", NOW), ago("junk", NOW)].join("|") === "just now|5m ago|2d ago||");

// ---- which voyage shows -------------------------------------------------------
{
  const list = [{ slug: "a" }, { slug: "b" }] as { slug: string }[] as never[];
  ok("pick: the one asked for", pick(list, "b") === "b");
  ok("pick: a gone one falls back to the first", pick(list, "zz") === "a");
  ok("pick: none", pick([], "a") === null);
}

// ---- adding: the picker, /voyage and Undo ---------------------------------
{
  const L = (slug: string, title: string, updated: string, items = 1) => ({ slug, title, about: "", created_at: "", updated_at: updated, hub_url: "", exported_at: null, items, feeds: 0 });
  const list = [L("chat-search", "Chat search", "2026-12-18T09:00:00Z", 12), L("bosun-btw", "Bosun /btw", "2026-12-18T11:00:00Z", 5), L("q4", "Q4 cleanup", "2026-12-17T09:00:00Z", 0)];
  ok("slugify: as voyage.rs makes them", [slugify("Chat search, round 2!"), slugify("  --  "), slugify("Bosun /btw")].join("|") === "chat-search-round-2|voyage|bosun-btw");
  ok("find: by slug", findVoyage(list, "bosun-btw")?.title === "Bosun /btw");
  ok("find: by title, case and spaces ignored", findVoyage(list, "  chat   SEARCH ")?.slug === "chat-search");
  ok("find: by the slug a name makes", findVoyage(list, "Bosun btw")?.slug === "bosun-btw");
  ok("find: none for a new name", findVoyage(list, "Release notes") === null);
  ok("find: none for nothing", findVoyage(list, "  ") === null);
  ok("recent: newest first, capped", recent(list, 2).map((v) => v.slug).join() === "bosun-btw,chat-search");
  ok("list note: names and counts", listNote(list) === "Voyages: Bosun /btw (5 items), Chat search (12 items), Q4 cleanup (0 items). /voyage <name> feeds one from this chat.", listNote(list));
  ok("list note: none yet", listNote([]).startsWith("No voyages yet."));
  ok("added: new has Undo", JSON.stringify(addSaid("X", { new: true, restored: false })) === '{"text":"Added to X","undo":true}');
  ok("added: put back has Undo", addSaid("X", { new: false, restored: true }).undo);
  ok("added: already there has none", !addSaid("X", { new: false, restored: false }).undo && addSaid("X", { new: false, restored: false }).text === "Already in X");
  ok("fed: made, fresh, already", [feedSaid("X", true, true).startsWith("Made voyage X."), feedSaid("X", false, true) === "This chat's session now feeds X.", feedSaid("X", false, false) === "This chat's session already feeds X."].every(Boolean));
  ok("addable kinds", ["artifact", "chart", "plan", "review"].every((k) => ADDABLE.has(k)) && !ADDABLE.has("doc") && !ADDABLE.has("pr"));
}

// ---- living page: the ask before anything leaves, and the box's lines ------
{
  const P = (more: Partial<PublishPreview> = {}): PublishPreview => ({ title: "X", url: "", rows: { plan: 2, decision: 1, review: 1 }, key: "k", ...more });
  const a = publishAsk(P());
  ok("ask: new page, counts rows", a.lead === "This publishes a living page with 4 rows to claude.ai.", a.lead);
  ok("ask: rows by kind", a.going === "Going: 2 plans, 1 open decision, 1 review, and the voyage's title and summary.", a.going);
  ok("ask: pictures stay, proof is a link", a.stays === "Staying here: screenshots, recordings and scenario text. A plan's proof is a link to its PR.");
  ok("ask: private until shared", a.after.startsWith("Only you can see it on claude.ai until you share it there."));
  ok("ask: says Keep in sync turns on", a.after.endsWith("Keep in sync turns on, so the page follows the voyage."));
  const m = publishAsk(P({ url: "https://claude.ai/artifact/abc", rows: { settled: 1 } }));
  ok("ask: update names the page", m.lead === "This updates the page at https://claude.ai/artifact/abc in place, as a living page with 1 row.", m.lead);
  ok("ask: no rows yet", publishAsk(P({ rows: {} })).going === "Going: the voyage's title and summary; it has no rows yet.");
  const now = Date.parse("2026-12-18T12:00:00Z");
  ok("line: not published", livingLine({ hub_url: "" }, now) === "Not published. It stays on this machine.");
  ok("line: an old export, never synced", livingLine({ hub_url: "u", synced_at: null }, now) === "On claude.ai, not synced yet.");
  ok("line: synced", livingLine({ hub_url: "u", synced_at: "2026-12-18T11:58:00Z" }, now) === "On claude.ai, synced 2m ago.");
  ok("keep: on and off say what happens", keepLine(true).startsWith("Finished work goes at once") && keepLine(false) === "Off: the page changes only when you press Sync now.");
  ok("synced: nothing, some, in part", syncedSaid({ written: 0, deleted: 0 }) === "The page was up to date"
    && syncedSaid({ written: 2, deleted: 1 }) === "Synced 3 changes to the page"
    && syncedSaid({ waiting: true }) === "The sync needs your OK first" && syncedSaid({ held: true }) === "Not synced: you said Not now"
    && syncedSaid({ queued: true, waiting: false }) === "Already syncing"
    && syncedSaid({ written: 1, deleted: 0, error: "1 of 2 writes did not land (rows/x: stale)" }) === "Synced in part: 1 of 2 writes did not land (rows/x: stale)");
}

// ---- the sync session: the Approve card, the box's line, the tab's dot ------
{
  const S = (state: SyncSession["state"], more: Partial<SyncSession> = {}): SyncSession => ({ ...SESSION_OFF, state, slug: "a", title: "Alpha", url: "https://claude.ai/artifact/x", rows: 3, text: "Claude wants to edit.", id: "r1", ...more });
  const c = approveCard(S("waiting"), "a");
  ok("card: names the page and how many go, in Claude Code's words", c?.lead === "3 changes to Alpha" && c.page === "claude.ai/artifact/x" && c.quote === "Claude wants to edit.", c?.lead);
  ok("card: one change", approveCard(S("waiting", { rows: 1 }), "a")!.lead.startsWith("1 change to"));
  ok("card: only on the voyage that asks, only while it asks", approveCard(S("waiting"), "b") === null && (["off", "running", "resting", "ready"] as const).every((x) => approveCard(S(x), "a") === null));
  ok("session line: another voyage's ask", sessionLine(S("waiting"), "b") === "Syncs wait: Alpha's page needs your OK first.");
  ok("session line: resting says what ends it, on every voyage", sessionLine(S("resting"), "b").endsWith("Sync now asks again."));
  ok("session line: running on its own voyage only", sessionLine(S("running"), "a").startsWith("Syncing") && sessionLine(S("running"), "b") === "" && sessionLine(S("ready"), "a") === "" && sessionLine(SESSION_OFF, "a") === "");
  ok("tab dot: only while waiting", tabNote(S("waiting")) === "a page waits for your OK" && tabNote(S("resting")) === "" && tabNote(S("running")) === "");
}

// ---- the voyage's Notion line ----------------------------------------------
{
  const now = Date.parse("2026-12-27T12:00:00Z");
  const N = (page: Partial<NotionVoyage["page"]> = {}, more: Partial<NotionVoyage> = {}): NotionVoyage => ({
    set_up: true, parent: "Team", error: "", ...more,
    page: { page_id: "", url: "", keep_sync: false, synced_at: null, sync_error: "", gone: false, making: null, ...page },
  });
  const there = { page_id: "p", synced_at: "2026-12-27T11:56:00Z" };
  const S = (state: SyncSession["state"], more: Partial<SyncSession> = {}): SyncSession => ({ ...SESSION_OFF, state, slug: "a", title: "Alpha", text: "It makes one page.", id: "r1", ...more });
  ok("notion: not sent, and where it goes", notionLine(N(), now) === "Not sent yet. Goes under Team.");
  ok("notion: a parent with no title", notionLine(N({}, { parent: "" }), now).endsWith("under the page you picked."));
  ok("notion: when it last synced", notionLine(N(there), now) === "In Notion, synced 4m ago." && notionLine(N({ page_id: "p" }), now) === "In Notion, not synced yet.");
  ok("notion: a page nobody answered for", notionAt(N({ making: "page" })) === "lost" && notionLine(N({ making: "page" }), now).includes("before you make another"));
  ok("notion: rows nobody answered for leave the page there", notionAt(N({ ...there, making: "rows" })) === "there");
  ok("notion: gone, whatever its page was", notionAt(N({ ...there, gone: true })) === "gone");
  ok("notion: a failure once, never beside gone or lost", notionTrouble(N({ ...there, sync_error: "x" })) === "Last sync failed: x" && notionTrouble(N({ ...there, sync_error: "x", gone: true })) === "" && notionTrouble(N({ making: "page", sync_error: "x" })) === "");
  ok("notion: signed out comes first", notionTrouble(N({ ...there, sync_error: "x" }, { error: "signed-out" })).includes("isn't signed in"));
  ok("notion: a missing parent stops only new pages", notionTrouble(N({}, { error: "missing" })) === "Notion can't open Team." && notionTrouble(N(there, { error: "missing" })) === "");
  const c = approveCard(S("waiting"), "a", "notion");
  ok("notion card: the app's words, how long it lasts, no quote", c?.lead === "It makes one page." && c.quote === "" && c.after.includes("until regatta restarts"));
  ok("notion session: a first send, and one held", notionSession(S("running"), "a", "new").startsWith("Sending") && notionSession(S("resting"), "b", "new").includes("Send to Notion asks again"));
  ok("notion session: a page that is there reads as claude.ai's does", notionSession(S("running"), "a", "there").startsWith("Syncing") && notionSession(S("resting"), "a", "there").includes("Sync now asks again") && notionSession(S("running"), "b", "new") === "");
  ok("notion session: another voyage's ask", notionSession(S("waiting"), "b", "new").startsWith("Syncs wait: Alpha"));
  const a = notionAsk({ title: "Alpha", parent: "Team", line: "", rows: { Plan: 2, "Pull request": 1 } });
  ok("notion ask: its page and rows", a.lead === "A new page, Alpha, under Team." && a.going === "Going: 2 plans, 1 pull request.", a.going);
  ok("notion ask: no rows", notionAsk({ title: "A", parent: "", line: "", rows: {} }).going.includes("no rows yet"));
  ok("tab dot: either session's", tabNote(SESSION_OFF, S("waiting")) !== "" && tabNote(S("waiting"), SESSION_OFF) !== "" && tabNote(SESSION_OFF, S("running")) === "");
}

// ---- came back: comments pulled from the page ------------------------------
{
  const now = Date.parse("2026-12-18T12:00:00Z");
  ok("pull line: no page, nothing", pullLine({ hub_url: "" }, now) === "");
  ok("pull line: not read", pullLine({ hub_url: "u", pulled_at: null }, now) === "Comments not read yet.");
  ok("pull line: read", pullLine({ hub_url: "u", pulled_at: "2026-12-18T11:50:00Z" }, now) === "Comments read 10m ago.");
  ok("auto pull: once after an export lands", wantsPull({ hub_url: "u", exported_at: "2026-12-18T11:00:00Z", pulled_at: null })
    && wantsPull({ hub_url: "u", exported_at: "2026-12-18T11:00:00Z", pulled_at: "2026-12-18T10:00:00Z" })
    && !wantsPull({ hub_url: "u", exported_at: "2026-12-18T11:00:00Z", pulled_at: "2026-12-18T11:01:00Z" })
    && !wantsPull({ hub_url: "", exported_at: "2026-12-18T11:00:00Z", pulled_at: null }));
  ok("pulled: counts", [pulledSaid(0), pulledSaid(1), pulledSaid(3)].join("|") === "No new comments|1 new comment|3 new comments");
  ok("reply: only on a thread sent to Claude", replyBlocked({ activated: true }) === "" && replyBlocked({ activated: false }).startsWith("Claude can answer only"));
  ok("tags", threadTags({ new: 2, activated: true, resolved: true }).join(", ") === "2 new, sent to Claude, resolved" && threadTags({ new: 0, activated: false, resolved: false }).length === 0);
  ok("feed: its line in words", feedLine(true, 3) === "feeding · brought 3" && feedLine(false, 0) === "stopped · nothing yet");
  ok("came back: one note for threads Claude can't answer", blockedNote([{ activated: true, resolved: false }]) === "" && blockedNote([{ activated: false, resolved: true }]) === ""
    && blockedNote([{ activated: false, resolved: false }]).startsWith("1 thread wasn't") && blockedNote([{ activated: false, resolved: false }, { activated: false, resolved: false }]).startsWith("2 threads weren't"));
}

let bad = 0;
for (const [name, pass, detail] of checks) {
  if (!pass) bad++;
  console.log(`${pass ? "ok  " : "FAIL"} ${name}${pass || !detail ? "" : ` — ${detail}`}`);
}
console.log(`\n${checks.length - bad}/${checks.length} passed`);
process.exit(bad ? 1 : 0);
