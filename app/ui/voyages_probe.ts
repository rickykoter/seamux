// node app/ui/voyages_probe.ts — the Voyages tab's model (voyages_model.ts)
// with no DOM: sections by kind, a plan's scenario verdict line and failing
// check, where each item came from, and the voyage's lines. Node runs this
// file as TypeScript.
import {
  ADDABLE, addSaid, feedSaid, findVoyage, listNote, recent, slugify, exportAsk, exportLine, mediaGroups, mediaByPlan, feedLine, blockedNote, sizeOf, pullLine, wantsPull, pulledSaid, replyBlocked, threadTags, type ExportPreview,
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

// ---- export: the ask before anything leaves -------------------------------
{
  const P = (more: Partial<ExportPreview> = {}): ExportPreview => ({ title: "X", url: "", items: 6, media: [], kept: [], bytes: 3000, key: "k", ...more });
  const a = exportAsk(P());
  ok("ask: new page, counts items", a.lead === "This sends 6 items to claude.ai as a new page.", a.lead);
  ok("ask: page alone, its size", a.going === "Going with it: the page (3 KB in all).", a.going);
  ok("ask: nothing kept says nothing", a.kept === "");
  ok("ask: private until shared", a.after.startsWith("Only you can see it on claude.ai until you share it there."));
  const m = exportAsk(P({ url: "https://claude.ai/artifact/abc", items: 1, bytes: 5 * 1024 * 1024,
    media: [{ name: "p/s1/1.png", bytes: 1, video: false }, { name: "p/s1/2.png", bytes: 1, video: false }, { name: "p/s1/c.mp4", bytes: 1, video: true }],
    kept: ["p s2: long.webm (22.0 MB), a recording, kept on the owner's machine", "p s3: c.webm (1 KB), a recording, kept on the owner's machine", "p s4: big.png (16.0 MB), kept on the owner's machine"], recordings: 2 }));
  ok("ask: update names the page", m.lead === "This sends 1 item to claude.ai and updates the page at https://claude.ai/artifact/abc.", m.lead);
  ok("ask: media counted by kind", m.going === "Going with it: the page, 2 screenshots and 1 recording (5.0 MB in all).", m.going);
  ok("ask: kept recordings and big files said apart", m.kept === "Staying on this machine: 2 recordings, which Claude can't look at; 1 file too large to send.", m.kept);
  ok("ask: only big files", exportAsk(P({ kept: ["p s4: big.png (16.0 MB), kept on the owner's machine"] })).kept === "Staying on this machine: 1 file too large to send.");
  ok("ask: says the publish runs in the background", a.after.endsWith("Claude looks at each screenshot first, then publishes in the background; it can take a few minutes."));
  const now = Date.parse("2026-12-18T12:00:00Z");
  ok("line: never sent", exportLine({ hub_url: "", exported_at: null }, now) === "Not exported. It stays on this machine.");
  ok("line: sent, link pending", exportLine({ hub_url: "", exported_at: "2026-12-18T11:58:00Z" }, now) === "Sent 2m ago; its link shows here once the publish finishes.");
  ok("line: on claude.ai", exportLine({ hub_url: "https://claude.ai/artifact/abc", exported_at: "2026-12-18T09:00:00Z" }, now) === "On claude.ai, last sent 3h ago.");
  ok("media: grouped by scenario", mediaGroups([{ name: "p/s1/shots/1.png", bytes: 1, video: false }, { name: "p/s1/shots/2.png", bytes: 1, video: false }, { name: "p/s1/c.webm", bytes: 1, video: true }, { name: "p/s2/1.png", bytes: 1, video: false }]).join(" | ") === "p s1: 2 screenshots and 1 recording | p s2: 1 screenshot");
  ok("size: KB and MB", sizeOf(1) === "1 KB" && sizeOf(1536 * 1024) === "1.5 MB");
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
  {
    const g = mediaByPlan([{ name: "demo/s1/a.png", video: false }, { name: "demo/s1/b.png", video: false }, { name: "demo/s2/c.webm", video: true }, { name: "other/s1/d.png", video: false }] as ExportPreview["media"]);
    ok("ask: media grouped by plan, a row a scenario", g.length === 2 && g[0].plan === "demo" && g[0].rows.map((r) => `${r.sc}=${r.count}`).join("|") === "s1=2 screenshots|s2=1 recording" && g[1].rows[0].count === "1 screenshot", JSON.stringify(g));
  }
  {
    const items = [{ kind: "plan", locator: "demo", title: "Take coupons", scenarios: { at: "", pass: true, full: true, threshold: 1, items: [{ id: "s1", title: "A code rounds down" }] } }] as unknown as Item[];
    const g = mediaByPlan([{ name: "demo/s1/a.png", video: false }, { name: "demo/s9/b.png", video: false }] as ExportPreview["media"], items);
    ok("ask: plans and scenarios by their titles, ids when unknown", g[0].plan === "Take coupons" && g[0].rows.map((r) => r.sc).join("|") === "A code rounds down|s9", JSON.stringify(g));
  }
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
