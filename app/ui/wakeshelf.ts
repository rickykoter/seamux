// The Wake's shelves and turn cards, as one model both layouts draw from:
// which shelf each row, pull request, review and ask lands on, what needs the
// person, the reading order the keys walk, and each turn's name. A pure
// module (no imports), so `node app/ui/wakeshelf_probe.ts` runs it as is.

/** A Wake row, the fields this module reads (wake.ts's Row has them all). */
export type ShelfRow = {
  id: number;
  kind: string;
  title: string;
  path: string;
  url: string;
  sha: string;
  created_at: string;
  session_id: string;
  prompt: string;
  locator: string;
  state: "ok" | "risk" | "kept" | "gone";
};

export type ShelfChecks = { fail: number; run: number; pass: number; gate: number } | null;
/** A pull request with the group the Wake filed it in (prs.ts groupOf) and
 *  its landing when it merged (release.ts readLandings). */
export type ShelfPr = {
  n: number;
  url: string;
  title: string;
  state: string;
  group: string;
  review?: string;
  conflict?: boolean;
  checks: ShelfChecks;
  updatedAt?: string;
  merge?: { sha: string; at: string };
  landing?: { overall: { status: string; stage: string; recipe: string; live: boolean } } | null;
};

/** A review as `lookout list --json --root` reports it (lookout/lib/summary.mjs). */
export type ReviewSum = {
  id: string;
  title: string;
  plan: string;
  inc: number | "all" | null;
  updatedAt: string | null;
  reviewer: string;
  stage: "finding" | "claims" | "round" | "ask" | "fix" | "close" | "past";
  gate: { code: number; why: string };
  counts: { blocker: number; major: number; minor: number; nit: number };
  unaddressed: number;
  addressed: number;
  round: { sealed: number; pending: number; max: number; n: number };
  claims: { unchecked: number; broken: number };
  needsPerson: boolean;
  closeIds: string[];
  /** Findings the agent was unsure of and put to the person (lookout raise).
   *  Missing from an older lookout. */
  raised?: { id: string; severity: string }[];
  past: boolean;
  closedAt: string | null;
};

/** A plan row from `deep-plan status --json` (wake_plans). */
/** A plan's sealed scenarios as deep-plan status tells them: how many, the
 *  last run (titles and scores only) and revisions waiting on the person. */
export type ScenarioSum = {
  count: number;
  last: { at: string; pass: boolean; full: boolean; threshold: number; met: number; total: number; failing: { id: string; title: string; score: number }[] } | null;
  waiting: number;
  /** After an amend the writer proposed nothing new: the person confirms them as they are. */
  confirm?: boolean;
  /** The newest run's error (the judge did not answer, a harness did not come up), or "". */
  error?: string;
};

export type PlanRow = {
  slug: string;
  title?: string;
  phase?: string;
  progress?: { total: number; done: number };
  checksOutstanding?: { n: number; id: string; kind: string; status: string }[];
  scenarios?: ScenarioSum;
  /** Who gives each go: the plan's mode (and what runs between increments). */
  go?: { mode: "human" | "auto" | "parent"; between?: "commit" | "draft-pr" };
  /** The plan's lookout reviews, as its spec set them. */
  review?: { increments: number[]; delivery: boolean; reviewer: string; agentMayClose: boolean };
  /** Where the repo policy came from at the last render. */
  policy?: { why?: string };
  increments?: { n: number; title: string; status: string; authorizedAt?: number; doneAt?: number; go?: { by: GoBy; why: string }; level?: string }[];
};

/** Who gives an increment's go: a person, done's auto-go, or a family's parent agent. */
export type GoBy = "person" | "auto" | "parent";

/** "1", "1 and 2", "1, 2 and 3". */
const andList = (ns: number[]) => (ns.length < 2 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`);

/** A plan card's policy line: how its gos are given, the repo policy's
 *  level, and its reviews; [] for a plan from a deep-plan that predates them. */
export function planPolicy(p: PlanRow): string[] {
  const inc = p.increments ?? [];
  const out: string[] = [];
  if (p.go) {
    const stops = inc.filter((i) => i.go && i.go.by !== "auto").map((i) => i.n);
    out.push(p.go.mode === "parent" ? "go: the parent agent's"
      : p.go.mode === "auto" ? `go: auto, ${p.go.between === "draft-pr" ? "a draft PR" : "a commit"} between${stops.length ? ` · ${andList(stops)} wait${stops.length === 1 ? "s" : ""} for you` : ""}`
      : "go: yours, every increment");
  }
  const levels = [...new Set(inc.map((i) => i.level).filter((l): l is string => !!l))];
  if (levels.length) out.push(`policy: ${levels.join(", ")}`);
  const r = p.review;
  if (r) {
    const on = [r.increments.length ? andList(r.increments) : "", r.delivery ? "delivery" : ""].filter(Boolean).join(" + ");
    out.push(on ? `reviews: ${on} · ${r.reviewer === "panel" ? "panel" : "one reviewer"} · ${r.agentMayClose ? "agent may close" : "you close findings"}` : "no reviews");
  }
  return out;
}

/** Kinds the Wake never folds, caps or hides: few, and what the person
 *  navigates by. The store's read keeps them too (crew-board WAKE_KEEP). */
export const KEPT_KINDS = new Set(["review", "plan", "ask", "pr", "issue", "chart"]);

/** A chartroom chart's card, read live from its folder (wake_charts). */
export type ChartCard = {
  path: string;
  room: string;
  id: string;
  kind: string;
  title: string;
  purpose: string;
  status: string;
  decision: string;
  chosen: { version: number; key: string; label: string } | null;
  versions: number;
  panes: number;
  role: string;
  open: number;
  waiting: number;
  threads: number;
  published: string;
};

/** A chart card's line under its purpose: the pick, or how many options or
 *  views, then its version and its threads. */
export function chartSaid(c: ChartCard): string {
  const what = c.role === "view" ? "view" : "option";
  const first = c.chosen ? `picked ${c.chosen.key}${c.chosen.label ? ` · ${c.chosen.label}` : ""}`
    : c.panes ? `${c.panes} ${what}${c.panes === 1 ? "" : "s"}` : "no panes yet";
  const talk = c.open ? `${c.open} open${c.waiting ? `, ${c.waiting} wait${c.waiting === 1 ? "s" : ""} on Claude` : ""}`
    : c.threads ? "every thread resolved" : "no comments yet";
  return [first, c.versions ? `v${c.versions}` : "", talk].filter(Boolean).join(" · ");
}
export const kept = (r: { kind: string }) => KEPT_KINDS.has(r.kind);

/** A plan card's increment strip and status line, from deep-plan status. */
export function planState(p: PlanRow): { dots: { n: number; title: string; mark: string; go: GoBy | null }[]; said: string; now: number | null } {
  const inc = p.increments ?? [];
  const mark = (s: string) => (s === "done" ? "done" : s === "blocked" ? "blocked" : s === "working" || s === "authorized" ? "now" : "todo");
  const goSaid: Record<GoBy, string> = { person: "a person's go", auto: "goes by itself", parent: "the parent agent's go" };
  // `go`: who gives the go before the dot (null from a deep-plan that predates it).
  const dots = inc.map((i) => ({
    n: i.n,
    title: `${i.n}. ${i.title} · ${i.status}${i.go ? `\n${goSaid[i.go.by]}: ${i.go.why}` : ""}`,
    mark: mark(i.status),
    go: i.go?.by ?? null,
  }));
  const open = inc.find((i) => i.status === "working" || i.status === "authorized" || i.status === "blocked");
  const total = p.progress?.total ?? inc.length;
  const done = p.progress?.done ?? inc.filter((i) => i.status === "done").length;
  const out = (p.checksOutstanding ?? []).filter((c) => !open || c.n === open.n);
  const said = total && done === total ? "every increment done"
    : open ? `increment ${open.n} of ${total}${out.length ? ` · ${out.length} check${out.length === 1 ? "" : "s"} to go` : " · checks passed"}`
    : `${done} of ${total} done`;
  return { dots, said, now: open ? open.n : null };
}

/** `R` is the caller's own row type: the rows come back as given. */
export type Input<R extends ShelfRow = ShelfRow> = {
  /** The worktree shown. */
  ws: string;
  /** Newest first, as wake_data returns them. */
  rows: R[];
  prs: ShelfPr[];
  reviews: ReviewSum[];
  plans: PlanRow[];
};

export type Need =
  | { key: string; kind: "landing"; title: string; n: number; stage: string; recipe: string }
  | { key: string; kind: "pr"; title: string; n: number; why: string }
  | { key: string; kind: "review"; title: string; id: string; findings: number; why: string }
  | { key: string; kind: "plan"; title: string; slug: string; why: string };

export type LaneState = "done" | "now" | "needs" | "failed" | "none";
export type Lane = {
  key: string;
  pr: ShelfPr;
  /** review, checks, merged, landed */
  states: [LaneState, LaneState, LaneState, LaneState];
};

/** The shelves, in the order they show. Empty ones are left for the page to hide. */
export const SHELVES = ["needs", "reviews", "plans", "charts", "prs", "pictures", "files", "commits"] as const;
export type ShelfId = (typeof SHELVES)[number];
export const SHELF_SAID: Record<ShelfId, string> = {
  needs: "Needs you",
  reviews: "Reviews",
  plans: "Plans and asks",
  charts: "Charts",
  prs: "Pull requests and landings",
  pictures: "Pictures and recordings",
  files: "Files",
  commits: "Commits",
};

/** Which shelf a row's kind lands on. Pull request and review rows are drawn
 *  from their own sources (the lanes and lookout's reviews) on the shelves,
 *  and as rows only inside turn cards. */
export function shelfOf(kind: string): ShelfId {
  if (kind === "image" || kind === "video") return "pictures";
  if (kind === "commit" || kind === "turn") return "commits";
  if (kind === "plan" || kind === "ask" || kind === "issue") return "plans";
  if (kind === "review") return "reviews";
  if (kind === "chart") return "charts";
  if (kind === "pr") return "prs";
  return "files";
}

export type Shelves<R extends ShelfRow = ShelfRow> = {
  needs: Need[];
  reviews: { live: ReviewSum[]; past: ReviewSum[] };
  plans: R[];
  charts: R[];
  lanes: Lane[];
  pictures: R[];
  files: R[];
  commits: R[];
  /** Every item's key in the order j and k walk it. */
  order: string[];
};

export const rowKey = (r: ShelfRow) => `row:${r.id}`;
export const prKey = (p: ShelfPr) => `pr:${p.n}`;
export const reviewKey = (r: ReviewSum) => `review:${r.id}`;

/** Why a pull request in the "you" group needs the person. */
function prWhy(p: ShelfPr): string {
  if (p.checks && p.checks.fail > 0) return `${p.checks.fail} check${p.checks.fail === 1 ? "" : "s"} failing`;
  if (p.conflict) return "a merge conflict";
  if (p.review === "CHANGES_REQUESTED") return "changes requested";
  return "needs you";
}

/** Why a plan's scenarios need the person, or "" when they do not. */
export function scenariosWhy(sc: ScenarioSum | undefined): string {
  if (!sc) return "";
  const w = sc.waiting ?? 0;
  const err = (sc.error ?? "").trim();
  return [
    w > 0 ? `${w} scenario revision${w === 1 ? "" : "s"} to answer` : sc.confirm ? "scenarios to confirm after an amend" : "",
    err ? `the scenario judge hit an error: ${err.length > 120 ? `${err.slice(0, 119)}…` : err}` : "",
  ].filter(Boolean).join(" · ");
}

export function needsOf<R extends ShelfRow>(inp: Input<R>): Need[] {
  const out: Need[] = [];
  for (const p of inp.prs) {
    const o = p.landing?.overall;
    if (p.state === "merged" && o?.status === "awaiting")
      out.push({ key: `land:${p.n}`, kind: "landing", title: `#${p.n} landing: approve ${o.stage || "its next stage"}`, n: p.n, stage: o.stage, recipe: o.recipe });
  }
  for (const p of inp.prs) {
    if (p.group === "you" && p.state !== "merged" && p.state !== "closed")
      out.push({ key: `needpr:${p.n}`, kind: "pr", title: `#${p.n} ${p.title}`, n: p.n, why: prWhy(p) });
  }
  for (const r of inp.reviews) {
    // Two ways a review waits on the person: findings only they may close,
    // or fixes waiting after the re-review rounds are used up (their call).
    if (r.needsPerson)
      out.push({ key: `needreview:${r.id}`, kind: "review", title: reviewName(r), id: r.id,
        findings: r.stage === "ask" ? r.addressed : r.closeIds.length, why: stageSaid(r) });
  }
  // A plan whose scenarios wait on the person: the writer's revisions to
  // take or leave, a mark to confirm after an amend, or a judge run that hit
  // an error. Files at risk are not here: their rows say "at risk" on Files
  // and Pictures.
  for (const p of inp.plans) {
    const why = scenariosWhy(p.scenarios);
    if (why) out.push({ key: `needplan:${p.slug}`, kind: "plan", title: p.title || p.slug, slug: p.slug, why });
  }
  return out;
}

/** A pull request's four lane cells: review, checks, merged, landed. */
export function laneStates(p: ShelfPr): Lane["states"] {
  const c = p.checks;
  const review: LaneState = p.review === "APPROVED" ? "done" : p.review === "CHANGES_REQUESTED" ? "failed"
    : p.review === "REVIEW_REQUIRED" ? "now" : p.state === "merged" ? "done" : "none";
  const checks: LaneState = !c ? "none" : c.fail > 0 ? "failed" : c.run > 0 ? "now" : c.pass > 0 || c.gate > 0 ? "done" : "none";
  const merged: LaneState = p.state === "merged" ? "done" : "none";
  const o = p.landing?.overall;
  const landed: LaneState = p.state !== "merged" || !o ? "none"
    : o.status === "done" ? "done" : o.status === "awaiting" ? "needs" : o.status === "landing" ? "now"
    : o.status === "failed" || o.status === "stopped" ? "failed" : "none";
  return [review, checks, merged, landed];
}

/** Lane order: what needs the person first, then landings under way, then
 *  what waits on others, then open and draft, then the finished ones. */
function laneRank(p: ShelfPr): number {
  const o = p.landing?.overall?.status;
  if (p.state === "merged" && o === "awaiting") return 1;
  if (p.group === "you" && p.state !== "merged" && p.state !== "closed") return 0;
  if (p.state === "merged" && (o === "landing" || o === "failed" || o === "stopped")) return 2;
  if (p.group === "people") return 3;
  if (p.state === "open") return 4;
  if (p.state === "draft") return 5;
  return 6;
}

/** Every pull request's lane, what needs the person first. None is folded
 *  away: pull requests are one of the kinds the Wake always shows. */
export function lanesOf(prs: ShelfPr[]): Lane[] {
  const sorted = prs.map((p, i) => ({ p, i })).sort((a, b) => laneRank(a.p) - laneRank(b.p) || a.i - b.i);
  return sorted.map(({ p }) => ({ key: prKey(p), pr: p, states: laneStates(p) }));
}

/** At risk first, then what lasts, then what is gone; newest first within
 *  each. A shelf is where the person looks over what is about to be lost,
 *  row by row, before keeping it; the page folds the gone away. */
export function atRiskFirst<R extends ShelfRow>(rows: R[]): R[] {
  return [...rows.filter((r) => r.state === "risk"), ...rows.filter((r) => r.state !== "risk" && r.state !== "gone"), ...rows.filter((r) => r.state === "gone")];
}
function filesOf<R extends ShelfRow>(rows: R[]): R[] {
  return atRiskFirst(rows.filter((r) => shelfOf(r.kind) === "files"));
}

/** A review by what it reviewed: "<plan> · increment N" (or "· delivery")
 *  when lookout knows, else its own title. */
export function reviewName(r: ReviewSum): string {
  if (!r.plan || r.inc === null || r.inc === undefined) return r.title;
  return `${r.plan} · ${r.inc === "all" ? "delivery" : `increment ${r.inc}`}`;
}

/** A prompt Claude Code made from a background task's notification, not one
 *  the person typed: its ids, output path and the command's description. */
export function backgroundTask(prompt: string): string | null {
  const p = prompt.trim();
  if (!/^(<task-notification>|[a-z0-9]{6,12}\s+toolu_[A-Za-z0-9]+\s)/.test(p)) return null;
  const m = /Background command "([^"]+)"/.exec(p) ?? /<summary>([^<]+)<\/summary>/.exec(p);
  return m ? m[1] : "a background task";
}

export function shelves<R extends ShelfRow>(inp: Input<R>): Shelves<R> {
  const needs = needsOf(inp);
  const live = inp.reviews.filter((r) => !r.past);
  const past = inp.reviews.filter((r) => r.past).sort((a, b) => (b.closedAt || "").localeCompare(a.closedAt || ""));
  const plans = inp.rows.filter((r) => shelfOf(r.kind) === "plans");
  const charts = inp.rows.filter((r) => shelfOf(r.kind) === "charts");
  const lanes = lanesOf(inp.prs);
  const pictures = atRiskFirst(inp.rows.filter((r) => shelfOf(r.kind) === "pictures"));
  const files = filesOf(inp.rows);
  const commits = inp.rows.filter((r) => shelfOf(r.kind) === "commits");
  const order = [
    ...needs.map((n) => n.key),
    ...live.map(reviewKey),
    ...past.map(reviewKey),
    ...plans.map(rowKey),
    ...charts.map(rowKey),
    ...lanes.map((l) => l.key),
    ...pictures.map(rowKey),
    ...files.map(rowKey),
    ...commits.map(rowKey),
  ];
  return { needs, reviews: { live, past }, plans, charts, lanes, pictures, files, commits, order };
}

// ------------------------------------------------------------ turns

export type Section<R extends ShelfRow = ShelfRow> = { shelf: Exclude<ShelfId, "needs">; rows: R[] };
export type Turn<R extends ShelfRow = ShelfRow> = {
  key: string;
  /** The person's prompt; a turn only background tasks made has none. */
  prompt: string;
  /** Background tasks whose rows joined this turn, by their description. */
  background: string[];
  /** "<plan> · increment 2" when the turn falls in an increment's window:
   *  the name Needs you and Reviews give it too. */
  name: string | null;
  session: string;
  /** ms */
  start: number;
  end: number;
  /** Local day, YYYY-MM-DD. */
  day: string;
  /** Non-empty sections, in the shelves' order. */
  sections: Section<R>[];
};

const t = (iso: string) => {
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : 0;
};
const pad = (n: number) => (n < 10 ? "0" : "") + n;
export const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** The increment whose go window [authorizedAt, doneAt] holds `at`; when two
 *  plans' windows overlap, the one whose go came last. */
export function incrementAt(plans: PlanRow[], at: number): string | null {
  let best: { at: number; name: string } | null = null;
  for (const p of plans) {
    for (const i of p.increments || []) {
      const from = i.authorizedAt || 0;
      if (!from || at < from) continue;
      if (i.doneAt && at > i.doneAt) continue;
      if (!best || from > best.at) best = { at: from, name: `${p.slug} · increment ${i.n}` };
    }
  }
  return best ? best.name : null;
}

const SECTION_ORDER: Section["shelf"][] = ["reviews", "plans", "charts", "prs", "pictures", "files", "commits"];

/** One card per turn: a run of rows with the same session and prompt on the
 *  same day (the same prompt later in the day is a new card). Newest first.
 *  A background task's notification is a prompt Claude Code makes, not the
 *  person: its rows join the person's prompt before it in that session. */
export function turns<R extends ShelfRow>(inp: Input<R>): Turn<R>[] {
  const out: Turn<R>[] = [];
  let cur: { t: Turn<R>; rows: R[] } | null = null;
  // Each row's own prompt, or for a background task's row the person's
  // prompt it came after (rows are newest first: walk them oldest first).
  const said = new Map<R, string>();
  const task = new Map<R, string>();
  const lastHuman = new Map<string, string>();
  for (let i = inp.rows.length - 1; i >= 0; i--) {
    const r = inp.rows[i];
    const bg = backgroundTask(r.prompt);
    // By session and day: a task finishing the next morning does not take
    // the prompt typed the day before.
    const sd = `${r.session_id}|${dayOf(t(r.created_at))}`;
    if (bg === null) {
      said.set(r, r.prompt);
      if (r.prompt) lastHuman.set(sd, r.prompt);
    } else {
      said.set(r, lastHuman.get(sd) ?? "");
      task.set(r, bg);
    }
  }
  const promptOf = (r: R) => said.get(r) ?? r.prompt;
  const keyOf = (r: R) => `${dayOf(t(r.created_at))}|${r.session_id}|${promptOf(r)}|${promptOf(r) || task.has(r) ? "" : r.kind}`;
  let last = "";
  const close = () => {
    if (!cur) return;
    const rows = cur.rows;
    cur.t.sections = SECTION_ORDER.map((shelf) => ({
      shelf,
      rows: shelf === "files" ? filesOf(rows) : shelf === "pictures" ? atRiskFirst(rows.filter((r) => shelfOf(r.kind) === shelf)) : rows.filter((r) => shelfOf(r.kind) === shelf),
    })).filter((s) => s.rows.length);
    cur.t.background = [...new Set(rows.map((r) => task.get(r)).filter((x): x is string => !!x))];
    // Keyed by its oldest row: a new row joining the turn keeps its folds.
    cur.t.key = `turn:${rows[rows.length - 1].id}`;
    cur.t.name = incrementAt(inp.plans, cur.t.start);
    out.push(cur.t);
    cur = null;
  };
  for (const r of inp.rows) {
    const k = keyOf(r);
    const at = t(r.created_at);
    if (!cur || k !== last) {
      close();
      cur = { t: { key: `turn:${r.id}`, prompt: promptOf(r), background: [], name: null, session: r.session_id, start: at, end: at, day: dayOf(at), sections: [] }, rows: [] };
      last = k;
    }
    cur.rows.push(r);
    cur.t.start = Math.min(cur.t.start, at);
    cur.t.end = Math.max(cur.t.end, at);
  }
  close();
  return out;
}

/** Timeline's reading order: Needs you, then each card's sections in order. */
export function timelineOrder<R extends ShelfRow>(needs: Need[], cards: Turn<R>[]): string[] {
  return [...needs.map((n) => n.key), ...cards.flatMap((c) => c.sections.flatMap((s) => s.rows.map(rowKey)))];
}

/** The key after (`by` 1) or before (-1) `key` in `order`; the first one
 *  when nothing is selected, and `key` itself at either end. */
export function stepKey(order: string[], key: string | null, by: 1 | -1): string | null {
  if (!order.length) return null;
  const i = key === null ? -1 : order.indexOf(key);
  if (i < 0) return by > 0 ? order[0] : order[order.length - 1];
  const j = i + by;
  return j < 0 || j >= order.length ? key : order[j];
}

/** A review's one-line stage, as its row on the Reviews shelf says it. */
export function stageSaid(r: ReviewSum): string {
  // A raised finding waits on the person at any stage, so the stage's own
  // word ("fixing", "round 1 of 2") would say the agent is still on it.
  // At close and ask the person is already named.
  const raised = r.raised?.length ?? 0;
  if (raised && r.needsPerson && r.stage !== "close" && r.stage !== "ask")
    return `${raised} raised for you`;
  switch (r.stage) {
    case "finding": return r.reviewer === "panel" ? "panel · finding" : "finding";
    case "claims": return `${r.claims.unchecked} claim${r.claims.unchecked === 1 ? "" : "s"} unchecked`;
    case "round": return `round ${r.round.n} of ${r.round.max}`;
    case "ask": return `${r.round.sealed} rounds done: your call`;
    case "fix": return "fixing";
    case "close": return r.needsPerson ? "you close it" : "closing";
    default: return "past";
  }
}
