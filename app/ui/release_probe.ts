// node app/ui/release_probe.ts — the Lookout tab's rail from review to
// release (release.ts): each stage's state, where a change opens, and a
// list row's chip, with no DOM. Node runs this file as TypeScript.
import { asksShip, chipFor, refusedAt, shipItOffer, shipItSaid, shipSummary, stageFor, stagesOf, took, watchCard, watchLine, watchStopOffer, watchStopSaid, type Landing, type PrRow, type ShipView, type WatchRecord } from "./release.ts";

const checks: [string, boolean, string?][] = [];
const ok = (name: string, cond: boolean, detail = "") => checks.push([name, cond, detail]);

const pr = (extra: Partial<PrRow> = {}): PrRow => ({ n: 231, url: "https://github.com/o/r/pull/231", title: "landing", state: "open",
  checks: { fail: 0, run: 0, pass: 3, gate: 0, unseen: 0 }, cwd: "/w", ws: "W", ws_title: "w", ...extra });
const merged = (extra: Partial<PrRow> = {}) => pr({ state: "merged", checks: null, merge: { sha: "a".repeat(40), at: "2026-11-15T09:00:00Z", base: "main" }, ...extra });
const land = (status: string, stage = "", live = false): Landing => ({ state: { merge: "a".repeat(40), recipes: {} }, overall: { status, stage, recipe: "seamux", live } });

// ---- the rail's stages ----------------------------------------------------
{
  const s = stagesOf(true, pr(), null);
  ok("rail: an open green PR with a review is reviewed, at PR, not merged, not landed",
    s.review === "done" && s.pr === "now" && s.merge === "none" && s.land === "none", JSON.stringify(s));
  ok("rail: a red PR is failed at PR", stagesOf(true, pr({ checks: { fail: 2, run: 0, pass: 1, gate: 0, unseen: 0 } }), null).pr === "failed");
  ok("rail: a conflict is failed at PR too", stagesOf(false, pr({ conflict: true }), null).pr === "failed");
  ok("rail: no review, the Review stage is none", stagesOf(false, pr(), null).review === "none");
  const m = stagesOf(true, merged(), land("landing", "install"));
  ok("rail: merged and landing", m.pr === "done" && m.merge === "done" && m.land === "now", JSON.stringify(m));
  ok("rail: a landing waiting on you needs you", stagesOf(true, merged(), land("awaiting", "notebook")).land === "needs");
  ok("rail: failed and stopped both read failed", stagesOf(true, merged(), land("failed")).land === "failed" && stagesOf(true, merged(), land("stopped")).land === "failed");
  ok("rail: landed is done", stagesOf(true, merged(), land("done", "", true)).land === "done");
}

// ---- where a change opens ---------------------------------------------------
ok("open: a reviewed open PR opens at Review", stageFor(true, pr(), null) === "review");
ok("open: an open PR with no review opens at PR", stageFor(false, pr(), null) === "pr");
ok("open: a merged PR with a landing opens at Land", stageFor(true, merged(), land("landing")) === "land");
ok("open: a merged PR with no landing opens at Merge", stageFor(true, merged(), null) === "merge");

// ---- a row's chip -----------------------------------------------------------
{
  const t = (p: PrRow | null, l: Landing | null) => chipFor(p, l)?.text ?? "";
  ok("chip: none without a PR", chipFor(null, null) === null);
  ok("chip: an open PR, red, running and green", t(pr({ checks: { fail: 2, run: 0, pass: 0, gate: 0, unseen: 0 } }), null) === "PR · ✗2" &&
    t(pr({ checks: { fail: 0, run: 3, pass: 0, gate: 0, unseen: 0 } }), null) === "PR · 3 running" && t(pr(), null) === "PR open");
  ok("chip: a draft says so", t(pr({ state: "draft" }), null) === "draft PR");
  ok("chip: merged with no landing", t(merged(), null) === "merged");
  ok("chip: landing names its stage", t(merged(), land("landing", "install")) === "landing · install");
  ok("chip: waiting, failed, stopped", t(merged(), land("awaiting")) === "landing needs you" && t(merged(), land("failed")) === "landing failed" &&
    t(merged(), land("stopped")) === "landing stopped");
  ok("chip: live only when the version matched", t(merged(), land("done", "", true)) === "live ✓" && t(merged(), land("done", "", false)) === "landed");
  ok("chip: its class says how it reads", chipFor(merged(), land("awaiting"))?.cls === "needs" && chipFor(merged(), land("failed"))?.cls === "failed");
}

// ---- the Merge stage's word from deep-plan ship ----------------------------------
{
  const v = (o: Partial<ShipView> = {}): ShipView => ({ plan: "p", level: "auto-merge", levelBy: "docs/a.md: docs/**",
    policy: { source: "base", ref: "origin/main", why: "origin/main:.seamux/policy.json" }, gates: [], action: "merge-when-green", waits: [], ...o });
  ok("ship: the level and the path that set it", shipSummary(v()).level === "Policy level: auto-merge (docs/a.md: docs/**).");
  ok("ship: at auto-merge with checks running, ship merges once green", /merges it once its checks are green/.test(shipSummary(v()).next));
  ok("ship: waiting names what it waits on", shipSummary(v({ action: "wait", waits: ["push it", "a scenarios check has not passed"] })).next ===
    "deep-plan ship merges it once these are met: push it; a scenarios check has not passed.");
  ok("ship: auto-pr is a person's merge", shipSummary(v({ level: "auto-pr", action: "none" })).next === "At this level ship opens the PR; a person merges it.");
  ok("ship: a policy change in the branch is capped and says so",
    shipSummary(v({ level: "auto-pr", capped: "the branch changes .seamux/policy.json, so a person merges it" })).next === "The branch changes .seamux/policy.json, so a person merges it.");
  ok("ship: a worktree with no plan promises no ship merge", /ship does not act on it/.test(shipSummary(v({ plan: null, action: "wait" })).next));
  ok("ship: no policy reads as before", /no repo policy, so as before/.test(shipSummary(v({ level: "auto-go", policy: { source: "none", ref: "", why: "" } })).level));
  ok("ship: ship's waits show below auto-merge too (ne6be8da8)",
    shipSummary(v({ level: "auto-pr", action: "wait", waits: ["this branch is stacked on parent-plan, which lands first"] })).next ===
    "At this level ship opens the PR; a person merges it. Ship's gates wait on: this branch is stacked on parent-plan, which lands first.");
  ok("ship: an observed level says what ship would have done",
    shipSummary(v({ level: "auto-pr", action: "none", observe: { level: "auto-merge", by: "docs/a.md: docs/**", action: "merge", would: "would merge", waits: [] } })).observe ===
    "Observed at auto-merge (docs/a.md: docs/**): ship would merge." && shipSummary(v()).observe === undefined);
  ok("ship: below auto-merge the checks ship read and a token's gap show as lines",
    JSON.stringify(shipSummary(v({ level: "auto-go", action: "none", gates: [
      { gate: "token", ok: true, warn: true, why: "the token lacks checks=read" },
      { gate: "ci", ok: true, info: true, why: "3 passed, 0 running, 0 failed, read from the head's Actions runs" }] })).reads) ===
    JSON.stringify(["Token: the token lacks checks=read.", "Checks: 3 passed, 0 running, 0 failed, read from the head's Actions runs."]));
  const open = { number: 7, url: "https://github.com/o/r/pull/7", state: "OPEN" };
  ok("ship it: offered below auto-merge with an open PR, ready when ship's gates pass",
    shipItOffer(v({ level: "auto-pr", action: "none", pr: open })).show && shipItOffer(v({ level: "auto-pr", action: "none", pr: open })).ready);
  ok("ship it: waiting gates show it disabled, saying why",
    (() => { const o = shipItOffer(v({ level: "auto-go", action: "none", waits: ["the plan is implementing"], pr: open })); return o.show && !o.ready && /the plan is implementing/.test(o.why); })());
  ok("ship it: not at auto-merge, not without a plan, not without an open PR",
    !shipItOffer(v({ pr: open })).show && !shipItOffer(v({ level: "auto-pr", plan: null, pr: open })).show &&
    !shipItOffer(v({ level: "auto-pr" })).show && !shipItOffer(v({ level: "auto-pr", pr: { ...open, state: "MERGED" } })).show &&
    shipItOffer(v({ capped: "the branch changes .seamux/policy.json", pr: open })).show);
  ok("ship it: the answer says what ship did or waits on",
    shipItSaid({ ...v({ action: "merge" }), result: { ok: true, note: "merged PR #7 on your ship --merge; its landing runs from the app" } }) === "Merged PR #7 on your ship --merge; its landing runs from the app." &&
    shipItSaid({ ...v({ action: "wait", waits: ["1 PR check(s) failed: CI / probes"] }), result: { ok: true, note: "" } }) === "Ship waits on: 1 PR check(s) failed: CI / probes.");

  // The plan's watch (ship-watch): its line, the Stop offer, and the answer.
  const rec = (o: Partial<WatchRecord> = {}): WatchRecord => ({ status: "running", why: "", pr: 7, level: "fix", rounds: 1, maxRounds: 3,
    spend: "16,773 of 2,000,000 tokens", startedAt: "2026-11-27T17:00:00Z", last: "pushed round 1 (6dc76531): the probe asserted the old text", ...o });
  const wv = (r: WatchRecord | null) => v({ watch: { level: "fix", ask: "fix", cap: "fix", capBy: "src/a.js: no fix set", record: r } });
  ok("watch: a running watch's line says its level, rounds, spend and last act, and shipSummary carries it",
    watchLine(wv(rec())) === "Watch on PR #7: running at fix, 1 of 3 rounds, 16,773 of 2,000,000 tokens. Last: pushed round 1 (6dc76531): the probe asserted the old text." &&
    shipSummary(wv(rec())).watch === watchLine(wv(rec())));
  ok("watch: an ended watch says how it ended and why",
    watchLine(wv(rec({ status: "bound", why: "3 fix rounds are pushed, and a fourth would pass the bound" }))) === "Watch on PR #7 stopped at a bound: 3 fix rounds are pushed, and a fourth would pass the bound." &&
    watchLine(wv(rec({ status: "unlanded", why: "the landing never went live" }))) === "Watch on PR #7 saw the landing never go live: the landing never went live.");
  ok("watch: no watch, no line", watchLine(v()) === undefined && watchLine(wv(null)) === undefined && shipSummary(v()).watch === undefined);
  ok("watch: the Merge stage's line is only for the panel's own PR, as Stop is (f9)",
    watchLine(wv(rec()), 7) === watchLine(wv(rec())) && watchLine(wv(rec()), 8) === undefined && watchLine(wv(rec({ status: "bound", why: "x" })), 8) === undefined &&
    shipSummary(wv(rec()), 7).watch === watchLine(wv(rec()), 7) && shipSummary(wv(rec()), 8).watch === undefined);
  ok("watch: Stop is offered only for a running watch on this PR, and never to start one",
    watchStopOffer(wv(rec()), 7) && !watchStopOffer(wv(rec()), 8) && !watchStopOffer(wv(rec({ status: "stopped" })), 7) && !watchStopOffer(wv(null), 7) && !watchStopOffer(null, 7));
  ok("watch: the Stop answer says what happened",
    watchStopSaid({ status: "stopped", why: "stopped by the person" }) === "Watch stopped: stopped by the person." &&
    watchStopSaid({ status: "none" }) === "There was no watch to stop." && watchStopSaid({ status: "done", why: "PR #7 was closed" }) === "The watch had already ended (done: PR #7 was closed).");
  // The card the Merge stage draws of it, and what bash-guard refused it.
  const NOW = new Date(2026, 10, 27, 14, 30).getTime(), at = (h: number, m: number, d = 27) => new Date(2026, 10, d, h, m).getTime();
  const held = (n: number, count = n) => ({ count, last: Array.from({ length: Math.min(n, 3) }, (_, i) => ({ at: at(14, 2 - i), reason: i ? "a push in a watch to anything but origin's dev/x" : "a curl, wget, httpie or xh write to GitHub's API in a watch other than a rerun or a comment on its PR", command: `cmd ${i}` })) });
  const card = (o: Partial<WatchRecord> = {}, merged = false) => watchCard(wv(rec(o)), 7, merged, NOW);
  {
    const c = card();
    ok("card: a running watch says Running, its level and PR, its rounds and spend, and its last act", !!c && c.running && c.word === "Running" &&
      c.title === "at fix \u00b7 Watch on PR #7" && c.lines.join("|") === "1 of 3 rounds \u00b7 16,773 of 2,000,000 tokens|Last: pushed round 1 (6dc76531): the probe asserted the old text.", JSON.stringify(c));
    ok("card: no spend, no last act, no line for them", card({ spend: "", last: "" })!.lines.join("|") === "1 of 3 rounds");
    ok("card: on a merged PR a running watch watches the landing", card({}, true)!.title === "at fix \u00b7 Watch on PR #7 \u00b7 watching the landing");
    const e = card({ status: "bound", why: "3 fix rounds are pushed." }, true)!;
    ok("card: an ended watch says how it ended, why, and that it pushes nothing more", !e.running && e.word === "Stopped at a bound" && e.title === "\u00b7 Watch on PR #7" &&
      e.lines.join("|") === "3 fix rounds are pushed: it pushes nothing more. 1 of 3 rounds \u00b7 16,773 of 2,000,000 tokens.", JSON.stringify(e));
    ok("card: a word for every end, and a reason when none was recorded", card({ status: "stopped" })!.word === "Stopped" && card({ status: "done" })!.word === "Ended" &&
      card({ status: "red" })!.word === "Found a red signal after the landing" && card({ status: "new" })!.word === "New" && /^No reason recorded: /.test(card({ status: "stopped" })!.lines[0]));
    ok("card: only for a watch on this PR, as its line is (f9)", watchCard(wv(rec()), 8) === undefined && watchCard(wv(null), 7) === undefined && watchCard(null, 7) === undefined && watchCard(v(), 7) === undefined);
    ok("card: nothing refused, or a deep-plan that does not say, shows no list", card()!.refused === null && card({ refused: { count: 0, last: [] } })!.refused === null);
    const one = card({ refused: held(1) })!.refused!, two = card({ refused: held(2) })!.refused!;
    ok("card: the folded line counts the refusals and says the last one, its reason cut short, and when",
      one.summary === "1 command refused by bash-guard \u00b7 last: a curl, wget, httpie or xh write to GitHub's API at 14:02" && two.summary.startsWith("2 commands refused by bash-guard \u00b7 last: a curl"), one.summary);
    ok("card: the list has each one's time, whole reason and command", two.rows.length === 2 && two.rest === "" && two.rows[1].at === "14:01" && two.rows[1].reason === "a push in a watch to anything but origin's dev/x" && two.rows[1].command === "cmd 1");
    ok("card: past three, it says how many of how many", card({ refused: held(3, 12) })!.refused!.rest === "The newest 3 of 12." && card({ refused: held(3) })!.refused!.rest === "");
    const many = card({ refused: held(3, 50) })!.refused!;
    ok("card: 50 is 50 or more, in both places", many.summary.startsWith("50+ commands refused") && many.rest === "The newest 3 of 50+.", JSON.stringify(many));
    ok("card: a refusal of another day says the day", refusedAt(at(9, 5), NOW) === "09:05" && /26/.test(refusedAt(at(23, 59, 26), NOW)) && refusedAt(at(23, 59, 26), NOW).endsWith(" 23:59"));
    ok("card: an ended watch still lists what was refused", card({ status: "stopped", why: "x", refused: held(2) })!.refused!.rows.length === 2);
  }
  ok("watch: a merged PR still asks for ship's verdict, so the watch on its landing shows and can be stopped; a closed one or a row with no worktree does not",
    asksShip(pr()) && asksShip(merged()) && !asksShip(pr({ state: "closed" })) && !asksShip(pr({ cwd: "" })));
}

// ---- a stage's time -------------------------------------------------------------
ok("took: seconds, then minutes and seconds", took(9_400) === "9s" && took(192_000) === "3m12s" && took(-5) === "0s");

let bad = 0;
for (const [name, pass, detail] of checks) {
  if (!pass) bad++;
  console.log(`${pass ? "ok  " : "FAIL"} ${name}${pass || !detail ? "" : ` — ${detail}`}`);
}
console.log(`\n${checks.length - bad}/${checks.length} passed`);
process.exit(bad ? 1 : 0);
