// A change from review to release, as the Lookout tab draws it (plan
// landing): a rail of four stages (Review, PR, Merge, Land) over the
// selected change, and the panel for each stage past Review. The PR and its
// merge come from the workspace's PR list (crew-sync), the landing from
// land_watch.rs (landing_get). Merge is read-only. What can be done at Land
// (approve, skip, retry) goes back through land_act. release_probe.ts checks
// the pure parts under node.

/** A workspace's PR, as landing_prs gives it. */
export type PrRow = {
  n: number;
  url: string;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  review?: string;
  conflict?: boolean;
  checks?: { fail: number; run: number; pass: number; gate: number; unseen: number } | null;
  failing?: { name: string; url: string }[];
  gating?: { name: string; url: string }[];
  merge?: { sha: string; at: string; base: string };
  cwd: string;
  ws: string;
  ws_title: string;
};

export type Stage = "review" | "pr" | "merge" | "land";
export const STAGES: Stage[] = ["review", "pr", "merge", "land"];
const NAMES: Record<Stage, string> = { review: "Review", pr: "PR", merge: "Merge", land: "Land" };

export type LandStage = { name: string; status: string; start?: number; end?: number };
export type LandRecipe = {
  key: string;
  name?: string;
  status: string;
  stages: LandStage[];
  version?: { expect: string; live: string; match: boolean };
  links?: { label: string; url: string }[];
  error?: string;
  tail?: string;
};
export type Landing = {
  state: { pr?: string; merge: string; recipes: Record<string, LandRecipe> };
  overall: { status: string; stage: string; recipe: string; live: boolean };
};

/** Each stage's state for a change: done, now (where it is), waiting,
 *  needs (the person), failed, or none (not reached). */
export type StageState = "done" | "now" | "needs" | "failed" | "none";

export function stagesOf(hasReview: boolean, pr: PrRow | null, land: Landing | null, reviewing = false): Record<Stage, StageState> {
  const merged = pr?.state === "merged";
  const red = (pr?.checks?.fail ?? 0) > 0 || !!pr?.conflict;
  const o = land?.overall.status ?? "";
  return {
    // A review still running is where the change is, not a stage it has passed.
    review: reviewing ? "now" : hasReview ? "done" : "none",
    pr: !pr ? "none" : merged || pr.state === "closed" ? "done" : red ? "failed" : "now",
    merge: merged ? "done" : "none",
    land: !merged ? "none" : o === "done" ? "done" : o === "awaiting" ? "needs" : o === "failed" || o === "stopped" ? "failed" : o === "landing" ? "now" : "none",
  };
}

/** The stage a change opens at: where it is now. */
export function stageFor(hasReview: boolean, pr: PrRow | null, land: Landing | null): Stage {
  if (pr?.state === "merged" && land) return "land";
  if (pr?.state === "merged") return "merge";
  return hasReview ? "review" : "pr";
}

/** A side-list row's few words for where the change is. */
export function chipFor(pr: PrRow | null, land: Landing | null): { text: string; cls: string } | null {
  if (!pr) return null;
  if (pr.state === "merged") {
    const o = land?.overall;
    if (!o) return { text: "merged", cls: "done" };
    if (o.status === "landing") return { text: o.stage ? `landing · ${o.stage}` : "landing", cls: "now" };
    if (o.status === "awaiting") return { text: "landing needs you", cls: "needs" };
    if (o.status === "failed" || o.status === "stopped") return { text: `landing ${o.status}`, cls: "failed" };
    if (o.status === "done") return { text: o.live ? "live ✓" : "landed", cls: "done" };
    return { text: "merged", cls: "done" };
  }
  if (pr.state === "closed") return { text: "closed", cls: "none" };
  const c = pr.checks;
  if (c?.fail) return { text: `PR · ✗${c.fail}`, cls: "failed" };
  if (c?.run) return { text: `PR · ${c.run} running`, cls: "now" };
  return { text: pr.state === "draft" ? "draft PR" : "PR open", cls: "now" };
}

/** "3m12s", "9s". */
export function took(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, title: string, go: () => void, cls = "r-btn quiet"): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", go);
  return b;
}

/** The rail: four stages, each a button with its state; the current one pressed. */
export function railEl(states: Record<Stage, StageState>, current: Stage, pick: (s: Stage) => void, can: Record<Stage, boolean>): HTMLElement {
  const rail = el("nav", "r-rail");
  rail.setAttribute("aria-label", "From review to release");
  STAGES.forEach((s, i) => {
    if (i) rail.append(el("span", "r-rail-sep", "──"));
    const b = el("button", `r-rail-stage ${states[s]}${s === current ? " on" : ""}`);
    b.type = "button";
    b.disabled = !can[s];
    b.setAttribute("aria-pressed", String(s === current));
    const mark = { done: "✓", now: "●", needs: "!", failed: "✗", none: "○" }[states[s]];
    b.append(el("span", "r-rail-mark", mark), el("span", "", NAMES[s]));
    b.addEventListener("click", () => pick(s));
    rail.append(b);
  });
  return rail;
}

/** The PR stage: its state, review and checks, and its red and gating checks. */
export function prPanel(pr: PrRow, open: (url: string) => void): HTMLElement {
  const box = el("div", "r-stage-panel");
  const c = pr.checks;
  const head = el("p", "r-detail", `PR #${pr.n} is ${pr.state}${pr.review ? ` · review ${pr.review.toLowerCase().replace(/_/g, " ")}` : ""}${pr.conflict ? " · has conflicts" : ""}.`);
  box.append(head);
  if (c) box.append(el("p", "r-detail", `Checks: ${c.fail} failed, ${c.run} running, ${c.pass} passed${c.gate ? `, ${c.gate} waiting on a person` : ""}${c.unseen ? `, ${c.unseen} more not read` : ""}.`));
  for (const [label, list] of [["Failed", pr.failing ?? []], ["Waiting on a person", pr.gating ?? []]] as const) {
    if (!list.length) continue;
    const ul = el("ul", "r-stage-list");
    for (const f of list) {
      const li = el("li", "");
      if (/^https:\/\//.test(f.url)) li.append(button(f.name, `Open ${f.name} in the browser`, () => open(f.url), "r-link"));
      else li.textContent = f.name;
      ul.append(li);
    }
    box.append(el("h4", "r-stage-h", label), ul);
  }
  box.append(button("Open on GitHub", "Open the pull request in the browser", () => open(pr.url)));
  return box;
}

/** What `deep-plan ship --dry-run --json` says of the worktree: the
 *  change's level on the repo policy, its gates, and the one act ship would
 *  take (ship_view in land_watch.rs). */
export type ShipView = {
  plan: string | null;
  level: "supervised" | "auto-go" | "auto-pr" | "auto-merge" | string;
  levelBy: string;
  capped?: string;
  policy: { source: string; ref: string; why: string };
  gates: { gate: string; ok: boolean; why: string; warn?: boolean; info?: boolean; missing?: string[] }[];
  action: "none" | "wait" | "push" | "open" | "ready" | "merge" | "merge-when-green" | string;
  waits: string[];
  say?: string;
  /** The branch's PR as ship read it, at every level. */
  pr?: { number: number; url: string; state: string; draft?: boolean } | null;
  /** What ship would have done at the policy's observe level, acting on none of it. */
  observe?: { level: string; by: string; action: string; would: string; waits: string[]; capped?: string } | null;
  /** "ship --merge" on the person's merge through ship. */
  lever?: string | null;
  /** The level a watch starts at, and the plan's watch as its record says. */
  watch?: { level: string; ask: string; cap: string; capBy: string; record?: WatchRecord | null } | null;
};

/** A plan's PR watch, as `deep-plan watch` keeps it (watchView in
 *  deep-plan/lib/watch.mjs): its state, level, rounds, its spend at the last
 *  look, and its last act in words. */
export type WatchRecord = {
  status: "running" | "stopped" | "bound" | "done" | "red" | "unlanded" | string;
  why: string;
  pr: number;
  level: string;
  rounds: number;
  maxRounds: number;
  spend: string;
  startedAt: string;
  last: string;
  /** What bash-guard refused it since it began (none before watchView had
   *  it): the newest three, newest first, at in ms. It keeps the last 50. */
  refused?: { count: number; last: { at: number; reason: string; command: string }[] };
};

/** What the Merge stage's watch card shows. */
export type WatchCard = {
  running: boolean;
  pr: number;
  word: string;
  title: string;
  lines: string[];
  refused: { summary: string; rows: { at: string; reason: string; command: string }[]; rest: string } | null;
};

/** What `deep-plan watch stop --from person --json` answered the person's
 *  Stop watch (ship_watch_stop in land_watch.rs). */
export type WatchStopped = { status: string; why?: string; pr?: number };

/** What `deep-plan ship --merge --json` answered the person's Ship it
 *  (ship_merge in land_watch.rs): the verdict it acted on, and what it did. */
export type ShipMerged = ShipView & { result?: { ok: boolean; note: string } };

type Summary = { level: string; next: string; observe?: string; reads?: string[]; watch?: string };

/** The Merge stage's lines from ship's verdict: the level and where it came
 *  from, who merges and what ship waits on, and the plan's watch when it has
 *  one. Pure, for the probe. */
export function shipSummary(v: ShipView, prNumber: number | null = null): Summary {
  const s = shipLines(v);
  const w = watchLine(v, prNumber);
  return w ? { ...s, watch: w } : s;
}

const WATCH_ENDED: Record<string, string> = { stopped: "stopped", bound: "stopped at a bound", done: "ended",
  red: "found a red signal after the landing", unlanded: "saw the landing never go live" };

/** The watch's line: where it stands, and its last act. With prNumber, only
 *  for a watch on that PR: the verdict is cached per worktree, and one
 *  worktree can list a merged PR and a newer one (f9). Pure, for the probe. */
export function watchLine(v: ShipView | null, prNumber: number | null = null): string | undefined {
  const w = v?.watch?.record;
  if (!w || (prNumber !== null && w.pr !== prNumber)) return undefined;
  if (w.status !== "running") return `Watch on PR #${w.pr} ${WATCH_ENDED[w.status] ?? w.status}: ${w.why || "no reason recorded"}.`;
  const spend = w.spend ? `, ${w.spend}` : "";
  return `Watch on PR #${w.pr}: running at ${w.level}, ${w.rounds} of ${w.maxRounds} rounds${spend}.${w.last ? ` Last: ${w.last}.` : ""}`;
}

/** What bash-guard keeps of a watch's refusals: a count of it is "or more". */
const HELD_MAX = 50;

/** A refusal's time: the hour and minute, with the day when it is not now's. */
export function refusedAt(at: number, now = Date.now()): string {
  const d = new Date(at);
  const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? t : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${t}`;
}

/** The watch's card: only for a watch on this PR, as its line is (f9). merged:
 *  the PR is in, so a running watch is on its landing. Pure, for the probe. */
export function watchCard(v: ShipView | null, prNumber: number | null = null, merged = false, now = Date.now()): WatchCard | undefined {
  const w = v?.watch?.record;
  if (!w || (prNumber !== null && w.pr !== prNumber)) return undefined;
  const running = w.status === "running";
  const cap = (t: string) => (t ? t[0].toUpperCase() + t.slice(1) : t);
  const spent = `${w.rounds} of ${w.maxRounds} rounds${w.spend ? ` \u00b7 ${w.spend}` : ""}`;
  const why = cap((w.why || "no reason recorded").replace(/\.$/, ""));
  const r = w.refused;
  const n = r ? (r.count >= HELD_MAX ? `${HELD_MAX}+` : String(r.count)) : "";
  return {
    running, pr: w.pr,
    word: running ? "Running" : cap(WATCH_ENDED[w.status] ?? w.status),
    title: running ? `at ${w.level} \u00b7 Watch on PR #${w.pr}${merged ? " \u00b7 watching the landing" : ""}` : `\u00b7 Watch on PR #${w.pr}`,
    lines: running ? [spent, ...(w.last ? [`Last: ${w.last.replace(/\.$/, "")}.`] : [])] : [`${why}: it pushes nothing more. ${spent}.`],
    refused: r && r.count && r.last.length ? {
      // The reason up to " in a watch": the rest of it is in the list.
      summary: `${n} command${r.count === 1 ? "" : "s"} refused by bash-guard \u00b7 last: ${r.last[0].reason.replace(/ in a watch\b.*$/, "")} at ${refusedAt(r.last[0].at, now)}`,
      rows: r.last.map((x) => ({ at: refusedAt(x.at, now), reason: x.reason, command: x.command })),
      rest: r.count > r.last.length ? `The newest ${r.last.length} of ${n}.` : "",
    } : null,
  };
}

/** Whether the Merge stage asks deep-plan ship for its verdict: for an open
 *  PR, and for a merged one too, since the watch goes on watching the
 *  landing and its line and Stop watch come from that verdict. Not for a
 *  closed PR, nor a row with no worktree. Pure, for the probe. */
export function asksShip(pr: PrRow): boolean {
  return pr.state !== "closed" && !!pr.cwd;
}

/** Whether the Merge stage offers Stop watch: only for a running watch on
 *  this PR. The app never offers to start one. Pure, for the probe. */
export function watchStopOffer(v: ShipView | null, prNumber: number | null): boolean {
  const w = v?.watch?.record;
  return !!w && w.status === "running" && (prNumber === null || w.pr === prNumber);
}

/** What the Stop watch answer says, in a line. Pure, for the probe. */
export function watchStopSaid(r: WatchStopped): string {
  if (r.status === "stopped") return `Watch stopped: ${r.why || "stopped by the person"}.`;
  if (r.status === "none") return "There was no watch to stop.";
  return `The watch had already ended (${r.status}${r.why ? `: ${r.why}` : ""}).`;
}

function shipLines(v: ShipView): Summary {
  const from = v.policy.source === "none" ? "no repo policy, so as before" : v.policy.source === "unreadable" ? `the policy could not be read: ${v.policy.why}` : v.levelBy;
  const level = `Policy level: ${v.level} (${from}).`;
  if (!v.plan) return { level, next: "No deep-plan plan is at this worktree, so ship does not act on it: a person opens and merges the PR." };
  // What ship read of the PR's checks below auto-merge, and a token that
  // could not read them: lines that hold nothing.
  const reads = v.gates.filter((g) => (g.gate === "ci" && g.info) || (g.gate === "token" && g.warn))
    .map((g) => `${g.gate === "ci" ? "Checks" : "Token"}: ${g.why}.`);
  const o = v.observe;
  const observe = o ? `Observed at ${o.level} (${o.by}): ship ${o.would}${o.waits.length ? `, once these are met: ${o.waits.join("; ")}` : ""}.` : undefined;
  if (v.level !== "auto-merge" || v.capped) {
    const who = v.level === "auto-pr" ? "ship opens the PR; a person merges it" : "a person opens the PR and merges it";
    // Ship's own gates hold a person's merge too (seamux/ship), so they show
    // at every level (note ne6be8da8).
    const waits = v.waits.length ? ` Ship's gates wait on: ${v.waits.join("; ")}.` : "";
    return { level, next: (v.capped ? `${v.capped[0].toUpperCase()}${v.capped.slice(1)}.` : `At this level ${who}.`) + waits,
      ...(observe ? { observe } : {}), ...(reads.length ? { reads } : {}) };
  }
  if (v.action === "merge") return { level, next: "Every gate has passed: deep-plan ship merges it." };
  if (v.action === "merge-when-green") return { level, next: "deep-plan ship merges it once its checks are green." };
  if (v.action === "open" || v.action === "ready") return { level, next: "deep-plan ship opens it for review, then merges it once every gate passes." };
  if (v.action === "wait") return { level, next: `deep-plan ship merges it once these are met: ${v.waits.join("; ")}.` };
  return { level, next: v.say ? `${v.say[0].toUpperCase()}${v.say.slice(1)}.` : "Nothing for ship to do." };
}

/** Whether the Merge stage offers the person's Ship it, and if not why:
 *  below auto-merge (or capped there), with ship's verdict on a plan and an
 *  open PR. Ship's own gates must pass first; checks still running are
 *  ship's to wait out. Pure, for the probe. */
export function shipItOffer(v: ShipView | null): { show: boolean; ready: boolean; why: string } {
  const none = { show: false, ready: false, why: "" };
  if (!v || !v.plan || !v.pr || v.pr.state !== "OPEN") return none;
  if (v.level === "auto-merge" && !v.capped) return none;
  if (v.waits.length) return { show: true, ready: false, why: `Ship's gates wait on: ${v.waits.join("; ")}` };
  return { show: true, ready: true, why: `Merge PR #${v.pr.number} through deep-plan ship: every gate still holds it, and it merges once the checks are green` };
}

/** What the Ship it answer says, in a line. Pure, for the probe. */
export function shipItSaid(r: ShipMerged): string {
  const note = r.result?.note ?? "";
  if (r.action === "wait") return `Ship waits on: ${r.waits.join("; ") || note}.`;
  if (r.result && !r.result.ok) return `Ship could not: ${note}`;
  return note ? `${note[0].toUpperCase()}${note.slice(1)}.` : "Done.";
}

/** The Merge stage: merged when and into what, or what stands between the
 *  PR and a merge, and (with ship's verdict) the policy's level, what ship
 *  waits on, what an observed level would do, and the person's Ship it.
 *  Merging is ship's at auto-merge, else the person's: on GitHub, or here. */
export function mergePanel(pr: PrRow, open: (url: string) => void, ship: ShipView | null = null,
  shipIt: (() => Promise<ShipMerged>) | null = null, stopWatch: (() => Promise<WatchStopped>) | null = null): HTMLElement {
  const box = el("div", "r-stage-panel");
  if (pr.state === "merged") {
    const m = pr.merge;
    box.append(el("p", "r-detail", m ? `Merged into ${m.base || "its base"} as ${m.sha.slice(0, 7)}${m.at ? ` at ${new Date(m.at).toLocaleString()}` : ""}.` : "Merged."));
  } else if (pr.state === "closed") {
    box.append(el("p", "r-detail", "Closed without a merge."));
  } else {
    const holds: string[] = [];
    if (pr.state === "draft") holds.push("it is a draft");
    if (pr.conflict) holds.push("it has conflicts with its base");
    if (pr.checks?.fail) holds.push(`${pr.checks.fail} check${pr.checks.fail === 1 ? "" : "s"} failed`);
    if (pr.checks?.run) holds.push(`${pr.checks.run} check${pr.checks.run === 1 ? " is" : "s are"} still running`);
    if (pr.gating?.length) holds.push(`${pr.gating.length} wait${pr.gating.length === 1 ? "s" : ""} on a person`);
    if (pr.review && pr.review !== "APPROVED") holds.push(`review is ${pr.review.toLowerCase().replace(/_/g, " ")}`);
    box.append(el("p", "r-detail", holds.length ? `Not ready to merge: ${holds.join(", ")}.` : "Nothing seen stands in the way of a merge."));
    if (ship) {
      const s = shipSummary(ship, pr.n);
      box.append(el("p", "r-detail", s.level), el("p", "r-detail", s.next));
      for (const r of s.reads ?? []) box.append(el("p", "r-detail", r));
      if (s.observe) box.append(el("p", "r-detail r-observe", s.observe));
    }
    const offer = shipItOffer(ship);
    if (offer.show && shipIt) box.append(shipItButton(ship!, offer, shipIt));
    box.append(el("p", "r-note", ship && ship.level === "auto-merge" && !ship.capped
      ? "Land approvals stay yours; regatta lands the merge once it is in."
      : offer.show ? "Merge here with Ship it, or on GitHub; regatta lands the merge once it is in."
      : "Merging happens on GitHub; regatta lands the merge once it is in."));
  }
  // The watch goes on after the merge (it watches the landing), so its card
  // shows at every state.
  const wc = watchCard(ship, pr.n, pr.state === "merged");
  if (wc) box.append(watchCardEl(wc, pr.url, watchStopOffer(ship, pr.n) ? stopWatch : null));
  box.append(button("Open on GitHub", "Open the pull request in the browser", () => open(pr.url)));
  return box;
}

/** What the person has open or under way on a PR's watch card. The stage is
 *  built again on every redraw (the PR list's is every 30 s), so this
 *  outlives the card: the refused list open, Stop armed, Stop under way. */
type CardUi = { open: boolean; ask: boolean; stopping: boolean };
const cardUi = new Map<string, CardUi>();

const SVG_NS = "http://www.w3.org/2000/svg";
function icon(cls: string, box: number, shapes: [string, Record<string, string>][]): SVGSVGElement {
  const s = document.createElementNS(SVG_NS, "svg");
  s.setAttribute("class", cls);
  s.setAttribute("viewBox", `0 0 ${box} ${box}`);
  s.setAttribute("aria-hidden", "true");
  for (const [tag, at] of shapes) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(at)) e.setAttribute(k, v);
    s.append(e);
  }
  return s;
}
const stopIcon = () => icon("rw-ico", 10, [["rect", { x: "1", y: "1", width: "8", height: "8", rx: "1.5" }]]);
const heldIcon = () => icon("rw-ico line", 12, [["path", { d: "M6 1.2 10.2 3v3c0 2.4-1.8 4.3-4.2 4.9C3.6 10.3 1.8 8.4 1.8 6V3Z" }], ["path", { d: "M4.4 6h3.2" }]]);
const chevIcon = () => icon("rw-ico line rw-chev", 12, [["path", { d: "M4.5 3 7.5 6 4.5 9" }]]);

/** The watch's card on the Merge stage (chartroom chart watch-block's Watch
 *  card, version 2): where it stands, Stop watch, rounds and spend, its last
 *  act, and what bash-guard refused it, folded. */
function watchCardEl(c: WatchCard, key: string, stop: (() => Promise<WatchStopped>) | null): HTMLElement {
  const ui = cardUi.get(key) ?? { open: false, ask: false, stopping: false };
  cardUi.set(key, ui);
  const card = el("section", `rw-card${c.running ? "" : " ended"}`);
  card.setAttribute("aria-label", `The watch on PR #${c.pr}`);
  const head = el("div", "rw-head");
  head.append(el("span", `r-dot${c.running ? " running" : ""}`), el("span", `rw-word${c.running ? " running" : ""}`, c.word), el("span", "rw-title", c.title));
  card.append(head);
  if (stop && c.running) {
    const said = el("p", "rw-said");
    said.setAttribute("aria-live", "polite");
    head.append(stopWatchButton(c.pr, ui, said, stop));
    card.append(said);
  }
  for (const l of c.lines) card.append(el("p", "r-detail", l));
  const r = c.refused;
  if (r) {
    const d = el("details", "rw-held");
    d.open = ui.open;
    d.addEventListener("toggle", () => { if (d.isConnected) ui.open = d.open; });
    const sum = el("summary", "rw-refused");
    sum.append(heldIcon(), el("span", "", r.summary), chevIcon());
    const ul = el("ul", "rw-held-list");
    for (const row of r.rows) {
      const li = el("li", "rw-held-row");
      li.append(el("span", "rw-held-at", row.at), el("span", "rw-held-why", row.reason), el("code", "rw-held-cmd", row.command));
      ul.append(li);
    }
    d.append(sum, ul);
    if (r.rest) d.append(el("p", "rw-held-rest", r.rest));
    card.append(d);
  }
  return card;
}

/** Stop watch, in two clicks, as Ship it: the first asks, the second stops.
 *  It takes no focus when drawn (L12). Armed, it takes focus itself (WebKit
 *  gives a clicked button none), so Esc reaches it and cancels instead of
 *  hiding the window; a click elsewhere, or focus moving on, cancels too.
 *  One width at rest and armed, so the second click lands where the first
 *  did. said is where it says what it asks and what the watch answered. */
function stopWatchButton(n: number, ui: CardUi, said: HTMLElement, go: () => Promise<WatchStopped>): HTMLElement {
  const b = el("button", "rw-stop");
  b.type = "button";
  const label = el("span", "");
  b.append(stopIcon(), label);
  const draw = () => {
    if (ui.ask) b.dataset.ask = "1"; else delete b.dataset.ask;
    b.disabled = ui.stopping;
    label.textContent = ui.stopping ? "Stopping\u2026" : ui.ask ? `Stop the watch on PR #${n}?` : "Stop watch";
    b.title = ui.ask ? "Click again to stop it" : `Stop the watch on PR #${n}: it pushes nothing more and says so on the PR`;
    said.className = `rw-said${ui.ask ? " ask" : ""}`;
    said.textContent = ui.stopping ? `Stopping the watch on PR #${n}\u2026`
      : ui.ask ? "Click again to stop it: the watch pushes nothing more and says so on the PR. Esc or clicking elsewhere cancels." : "";
  };
  const cancel = () => { if (ui.ask) { ui.ask = false; draw(); } };
  // A click elsewhere cancels once it is over: the hint going takes a line
  // out of the card, and on the way down that would move what is under the
  // pointer and lose the click.
  let pressing = false;
  const over = () => window.setTimeout(() => { pressing = false; if (b.isConnected) cancel(); }, 0);
  const elsewhere = (e: Event) => {
    if (b.isConnected && ui.ask && b.contains(e.target as Node)) return;
    document.removeEventListener("pointerdown", elsewhere, true);
    if (!b.isConnected || !ui.ask) return;
    pressing = true;
    for (const up of ["pointerup", "pointercancel"]) document.addEventListener(up, over, { capture: true, once: true });
  };
  const armed = () => { document.addEventListener("pointerdown", elsewhere, true); b.focus({ preventScroll: true }); };
  b.addEventListener("click", () => {
    if (!ui.ask) {
      ui.ask = true;
      draw();
      armed();
      return;
    }
    ui.ask = false;
    ui.stopping = true;
    draw();
    void go().then(
      (r) => { ui.stopping = false; draw(); b.disabled = true; said.textContent = watchStopSaid(r); },
      (e) => { ui.stopping = false; draw(); said.className = "rw-said bad"; said.textContent = `Could not stop the watch: ${e}`; });
  });
  // WebKit takes the focus from a button the mouse goes down on: armed, that
  // would cancel the ask before the second click lands.
  b.addEventListener("mousedown", (e) => { if (ui.ask) e.preventDefault(); });
  b.addEventListener("keydown", (e) => {
    // A held Enter must not ask and answer in one press.
    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
    if (e.key !== "Escape" || !ui.ask) return;
    // Not the document's Escape, which hides the whole window.
    e.stopPropagation();
    e.preventDefault();
    cancel();
  });
  // A redraw takes the armed button away and draws another: that is no blur
  // of the person's, so it is looked at once the page has settled.
  b.addEventListener("blur", () => window.setTimeout(() => { if (b.isConnected && !pressing && document.activeElement !== b) cancel(); }, 0));
  draw();
  if (ui.ask) window.setTimeout(() => { if (b.isConnected && ui.ask) armed(); }, 0);
  return b;
}

/** Ship it, in two clicks: the first asks, the second merges. It takes no
 *  focus when drawn (L12), and says what ship answered under it. */
function shipItButton(v: ShipView, offer: { ready: boolean; why: string }, go: () => Promise<ShipMerged>): HTMLElement {
  const wrap = el("div", "r-shipit");
  const said = el("p", "r-detail");
  const n = v.pr?.number;
  const b = button("Ship it", offer.why, () => {
    if (b.dataset.ask !== "1") {
      b.dataset.ask = "1";
      b.textContent = `Merge PR #${n} now`;
      b.title = "Click again to merge it through deep-plan ship";
      return;
    }
    b.disabled = true;
    b.textContent = "Shipping…";
    void go().then(
      (r) => {
        const merged = r.action === "merge" && r.result?.ok !== false;
        said.textContent = shipItSaid(r); b.textContent = merged ? "Merged" : "Ship it"; b.disabled = merged; delete b.dataset.ask;
      },
      (e) => { said.textContent = `Ship could not: ${e}`; b.textContent = "Ship it"; b.disabled = false; delete b.dataset.ask; });
  }, "r-btn primary");
  if (!offer.ready) b.disabled = true;
  wrap.append(b, said);
  return wrap;
}

export type LandActs = {
  act: (recipe: string, what: "approve" | "skip" | "retry" | "dismiss") => void;
  log: (recipe: string) => Promise<string>;
  open: (url: string) => void;
};

/** The Land stage: one line per recipe, its stages with their times, the
 *  live version against the merge, its links and log, and what the person
 *  can do when it waits or failed. */
export function landPanel(land: Landing | null, merged: boolean, acts: LandActs): HTMLElement {
  const box = el("div", "r-stage-panel");
  if (!merged) {
    box.append(el("p", "r-detail", "Lands once the PR merges."));
    return box;
  }
  if (!land) {
    box.append(el("p", "r-detail", "Nothing has landed for this merge: no land recipe covers what it changed, or it merged before regatta watched for it."));
    return box;
  }
  const recipes = Object.values(land.state.recipes);
  if (!recipes.length) box.append(el("p", "r-detail", "Its landing has not started a recipe yet."));
  if (land.overall.status === "failed" || land.overall.status === "stopped") {
    const first = recipes[0]?.key ?? "";
    box.append(button("Dismiss", "Take this landing off the Dock card: you have seen to it", () => acts.act(first, "dismiss")));
  }
  for (const r of recipes) {
    const row = el("div", `r-land ${r.status}`);
    const head = el("div", "r-land-head");
    head.append(el("span", "r-land-name", r.name || r.key), el("span", `r-land-status ${r.status}`, r.status));
    const stages = el("div", "r-land-stages");
    r.stages.forEach((s, i) => {
      if (i) stages.append(el("span", "r-land-sep", "│"));
      const t = s.start && s.end ? ` ${took(s.end - s.start)}` : s.status === "running" ? " …" : "";
      stages.append(el("span", `r-land-stage ${s.status}`, `${s.name}${t}`));
    });
    row.append(head, stages);
    if (r.version && (r.version.expect || r.version.live)) {
      const v = r.version;
      row.append(el("p", `r-land-version ${v.match ? "match" : "differs"}`,
        `live ${v.live || "unknown"} ${v.match ? "=" : "≠"} ${v.expect || "?"}${v.match ? " ✓" : ""}`));
    }
    const tools = el("div", "r-land-tools");
    for (const l of r.links ?? []) if (/^https?:\/\//.test(l.url)) tools.append(button(`${l.label} ↗`, l.url, () => acts.open(l.url), "r-btn quiet"));
    if (r.status === "awaiting") {
      tools.append(button("Approve", "Approve this recipe's writing steps as it is now, and let it go on", () => acts.act(r.key, "approve"), "r-btn primary"));
      tools.append(button("Skip", "Skip this recipe for this merge", () => acts.act(r.key, "skip")));
    }
    // Retry only a recipe that has not finished: a done one is not landed
    // again from here, and its writing steps never run twice.
    const unfinished = r.status === "failed" || (land.overall.status === "stopped" && !["done", "skipped"].includes(r.status));
    if (unfinished) tools.append(button("Retry", "Run it again from the stage that stopped", () => acts.act(r.key, "retry"), "r-btn primary"));
    const logBox = el("pre", "r-land-log");
    logBox.hidden = true;
    tools.append(button("Log", "Show the end of this recipe's log", () => {
      if (!logBox.hidden) { logBox.hidden = true; return; }
      void acts.log(r.key).then((t) => { logBox.textContent = t || "(empty)"; logBox.hidden = false; }, (e) => { logBox.textContent = String(e); logBox.hidden = false; });
    }));
    row.append(tools);
    if (r.error) row.append(el("p", "r-land-error", r.error));
    if (r.tail && r.status === "failed") row.append(el("pre", "r-land-log", r.tail));
    row.append(logBox);
    box.append(row);
  }
  return box;
}

/** Read each merged PR's landing into `into` (by merge commit), through
 *  `get` (landing_get). Whether any changed. The Lookout tab and the Wake
 *  both read landings this way. */
export async function readLandings(prs: { cwd: string; merge?: { sha: string } }[], into: Map<string, Landing | null>,
                                   get: (cwd: string, merge: string) => Promise<Landing | null>): Promise<boolean> {
  let moved = false;
  await Promise.all(prs.filter((p) => p.merge).map(async (p) => {
    const sha = p.merge!.sha;
    const got = await get(p.cwd, sha).catch(() => undefined);
    if (got === undefined) return;
    if (JSON.stringify(got) !== JSON.stringify(into.get(sha) ?? null)) moved = true;
    into.set(sha, got);
  }));
  return moved;
}
