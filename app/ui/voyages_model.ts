// The Voyages tab's logic, with no DOM: the shapes voyage_list and
// voyage_show answer (crates/seamux-app/src/voyage_app.rs over
// crew_store::voyage), the sections a voyage's items fall into, a plan's
// scenario verdict line, and where each item came from. voyages_probe.ts
// runs it in Node.

/** One voyage in the rail (voyage_list). */
export type Listed = {
  slug: string;
  title: string;
  about: string;
  created_at: string;
  updated_at: string;
  hub_url: string;
  exported_at: string | null;
  pulled_at?: string | null;
  items: number;
  feeds: number;
};

/** One scenario of a plan's last verdict (voyage_app.rs scenarios_in). */
export type Scenario = {
  id: string;
  title: string;
  score: number | null;
  pass: boolean;
  met: number | null;
  of: number | null;
  failing: { label: string; cause: string }[];
  reason: string;
  video: boolean;
  shots: number;
};

export type Scenarios = { at: string; pass: boolean; full: boolean; threshold: number; items: Scenario[] };

export type Kind = "artifact" | "chart" | "plan" | "review";

/** One item (crew_store::voyage::Item::to_json, with what voyage_app adds). */
export type Item = {
  id: number;
  /** The store row's id while it is still there; null once it is gone. */
  row_id: number | null;
  ws: string;
  kind: Kind;
  locator: string;
  title: string;
  path: string;
  url: string;
  branch: string;
  session_id: string;
  created_at: string;
  updated_at: string;
  source: string;
  added_at: string;
  removed_at: string | null;
  /** The row is gone: the item shows from its snapshot. */
  gone: boolean;
  scenarios?: Scenarios;
  chart?: { status: string; decision: string; chosen: string | null; versions: number };
};

export type Feed = { id: number; kind: "session" | "workspace"; value: string; started_at: string; stopped_at: string | null };

export type Shown = Omit<Listed, "items" | "feeds"> & { feeds: Feed[]; items: Item[] };

export type SectionId = "made" | "plans" | "scenarios";
export type Section = { id: SectionId; title: string; items: Item[] };

/** The page's sections, in order: Charts and artifacts, Plans and reviews,
 *  and Scenarios (each plan whose last verdict has scores). An empty
 *  section is left out. A plan with scenarios shows in both: its row under
 *  Plans and reviews, its verdicts under Scenarios. */
export function sections(items: Item[]): Section[] {
  const made = items.filter((i) => i.kind === "chart" || i.kind === "artifact");
  const plans = items.filter((i) => i.kind === "plan" || i.kind === "review");
  const scen = items.filter((i) => i.kind === "plan" && (i.scenarios?.items.length ?? 0) > 0);
  const out: Section[] = [
    { id: "made", title: "Charts and artifacts", items: made },
    { id: "plans", title: "Plans and reviews", items: plans },
    { id: "scenarios", title: "Scenarios", items: scen },
  ];
  return out.filter((s) => s.items.length > 0);
}

/** How many scenarios across a voyage's plans, and how many fail. */
export function scenarioCounts(items: Item[]): { total: number; failing: number } {
  let total = 0, failing = 0;
  for (const i of items) {
    for (const s of i.scenarios?.items ?? []) {
      total++;
      if (!s.pass) failing++;
    }
  }
  return { total, failing };
}

/** The filter pills' words: "All 12", "Charts and artifacts 5", ..., "Scenarios 4 · 1 failing". */
export function pills(items: Item[]): { id: "all" | SectionId; label: string }[] {
  const out: { id: "all" | SectionId; label: string }[] = [{ id: "all", label: `All ${items.length}` }];
  for (const s of sections(items)) {
    if (s.id === "scenarios") {
      const c = scenarioCounts(items);
      out.push({ id: s.id, label: `Scenarios ${c.total}${c.failing ? ` · ${c.failing} failing` : ""}` });
    } else out.push({ id: s.id, label: `${s.title} ${s.items.length}` });
  }
  return out;
}

/** "pass · 7 of 7 checks", "fail · 6 of 7 checks", or a free scenario's
 *  score: "pass · 0.92". */
export function verdictLine(s: Scenario): string {
  const word = s.pass ? "pass" : "fail";
  if (s.of != null && s.of > 0 && s.met != null) return `${word} · ${s.met} of ${s.of} checks`;
  if (s.score != null) return `${word} · ${s.score.toFixed(2)}`;
  return word;
}

const CAUSES: Record<string, string> = {
  unscored: "the judge did not score it",
  unbacked: "claimed with no evidence kept",
};

/** A failing check as one line: its label, then why, when the judge said. */
export function failingLine(f: { label: string; cause: string }): string {
  const why = CAUSES[f.cause] ?? f.cause;
  return why ? `${f.label} — ${why}` : f.label;
}

/** The media a scenario's run kept, in words: "recording · 3 shots". */
export function mediaLine(s: Scenario): string {
  const parts: string[] = [];
  if (s.video) parts.push("recording");
  if (s.shots > 0) parts.push(`${s.shots} shot${s.shots === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** A path's last part: a workspace's name. */
export function base(p: string): string {
  const t = p.replace(/\/+$/, "");
  return t.slice(t.lastIndexOf("/") + 1) || t;
}

/** A session id short enough to read: its first 8 characters. */
export const shortSession = (id: string) => (id.length > 8 ? id.slice(0, 8) : id);

/** Where an item came from, in words. A feed's source is
 *  "feed:<kind>:<value>"; a hand add's is where it was made. */
export function sourceLabel(source: string): string {
  const m = /^feed:(session|workspace):(.*)$/.exec(source);
  if (m) return m[1] === "session" ? `session ${shortSession(m[2])}` : `workspace ${base(m[2])}`;
  switch (source) {
    case "wake": return "the Wake";
    case "chat": return "a chat";
    case "tab": return "this tab";
    case "cli": return "the CLI";
    case "": return "unknown";
    default: return source;
  }
}

/** The side rail's adds line: hand adds counted by where they were made,
 *  "2 from the Wake · 1 from the CLI". Feeds are listed apart. */
export function addsLine(items: Item[]): string {
  const n = new Map<string, number>();
  for (const i of items) {
    if (i.source.startsWith("feed:")) continue;
    const k = sourceLabel(i.source);
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, c]) => `${c} from ${k}`).join(" · ");
}

/** A feed in words: "session 4f2a91c0" or "workspace chat-search", and whether it still runs. */
export function feedLabel(f: Feed): { what: string; kind: string; on: boolean } {
  return { what: f.kind === "session" ? shortSession(f.value) : base(f.value), kind: f.kind, on: !f.stopped_at };
}

/** A feed's second line in words: "feeding · brought 3", "stopped · brought 1". */
export function feedLine(on: boolean, brought: number): string {
  return `${on ? "feeding" : "stopped"} · ${brought ? `brought ${brought}` : "nothing yet"}`;
}

/** How many items each feed brought, keyed by feed id. */
export function fedCounts(feeds: Feed[], items: Item[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const f of feeds) out.set(f.id, items.filter((i) => i.source === `feed:${f.kind}:${f.value}`).length);
  return out;
}

/** The voyage's description line under its title: its about text, then
 *  where it is fed from. */
export function descLine(v: Shown): string {
  const on = v.feeds.filter((f) => !f.stopped_at).map((f) => (f.kind === "session" ? `session ${shortSession(f.value)}` : `workspace ${base(f.value)}`));
  const fed = on.length ? `Fed from ${on.join(" and ")}.` : "";
  return [v.about.trim(), fed].filter(Boolean).join(" ");
}

/** An item's second line: where it came from, how old it is, and what
 *  says it is gone. */
export function itemMeta(i: Item, now: number): string {
  const parts: string[] = [];
  if (i.kind === "chart" && i.chart?.chosen) parts.push(`picked ${i.chart.chosen}`);
  else if (i.kind === "chart" && i.chart?.status) parts.push(i.chart.status);
  if (i.kind === "artifact") parts.push("claude.ai");
  if (i.branch) parts.push(i.branch);
  const t = ago(i.updated_at || i.created_at, now);
  if (t) parts.push(t);
  parts.push(`from ${sourceLabel(i.source)}`);
  if (i.gone) parts.push("kept from its snapshot");
  return parts.join(" · ");
}

/** "just now", "5m ago", "3h ago", "2d ago", or "" for no time. */
export function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!iso || Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The kind's word on an item's tag. */
export const KIND_WORD: Record<Kind, string> = { artifact: "artifact", chart: "chart", plan: "plan", review: "review" };

/** Which voyage the tab shows: the one asked for while it exists, else the
 *  first in the list (the most recently changed), else none. */
export function pick(list: Listed[], want: string | null): string | null {
  if (want && list.some((v) => v.slug === want)) return want;
  return list[0]?.slug ?? null;
}

/** The Wake rows a voyage holds: the kinds the store's voyages take. */
export const ADDABLE = new Set<string>(["artifact", "chart", "plan", "review"]);

/** A slug as crew-store makes one from a title (voyage.rs slugify). */
export function slugify(title: string): string {
  let s = "";
  for (const c of title.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) s += c;
    else if (s && !s.endsWith("-")) s += "-";
  }
  s = s.replace(/-+$/, "").slice(0, 48).replace(/-+$/, "");
  return s || "voyage";
}

/** The voyage a name means: its slug, its title (case and spacing
 *  ignored), or the slug the name would make. null when none: /voyage
 *  makes one. */
export function findVoyage(list: Listed[], name: string): Listed | null {
  const n = name.trim().replace(/\s+/g, " ").toLowerCase();
  if (!n) return null;
  return list.find((v) => v.slug === n) ?? list.find((v) => v.title.trim().replace(/\s+/g, " ").toLowerCase() === n)
    ?? list.find((v) => v.slug === slugify(n)) ?? null;
}

/** The picker's voyages: the most recently changed first, at most `max`. */
export function recent(list: Listed[], max = 8): Listed[] {
  return [...list].sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0)).slice(0, max);
}

/** What /voyage with no name says: the voyages, and how to feed one. */
export function listNote(list: Listed[]): string {
  if (!list.length) return "No voyages yet. /voyage <name> makes one, fed from this chat.";
  const names = recent(list, 6).map((v) => `${v.title} (${v.items} item${v.items === 1 ? "" : "s"})`);
  const more = list.length > 6 ? `, and ${list.length - 6} more` : "";
  return `Voyages: ${names.join(", ")}${more}. /voyage <name> feeds one from this chat.`;
}

/** What an add says, and whether it has an Undo: a new item or one put
 *  back can be undone; one already there cannot. */
export function addSaid(title: string, a: { new: boolean; restored: boolean }): { text: string; undo: boolean } {
  if (a.new) return { text: `Added to ${title}`, undo: true };
  if (a.restored) return { text: `Put back in ${title}`, undo: true };
  return { text: `Already in ${title}`, undo: false };
}

/** What /voyage <name> says once the chat feeds it. */
export function feedSaid(title: string, made: boolean, fresh: boolean): string {
  if (made) return `Made voyage ${title}. This chat's session feeds it: what it makes joins the voyage.`;
  return fresh ? `This chat's session now feeds ${title}.` : `This chat's session already feeds ${title}.`;
}

/** What an export would send (voyage_app.rs voyage_export_preview). */
export type ExportPreview = {
  title: string;
  url: string;
  items: number;
  media: { name: string; bytes: number; video: boolean }[];
  kept: string[];
  /** How many of `kept` are recordings, which never go. */
  recordings?: number;
  bytes: number;
  /** This page and media set: Send passes it back, so what leaves is what was shown. */
  key: string;
};

/** A size as the hub page writes it: KB under a megabyte, else MB. */
export function sizeOf(b: number): string {
  return b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`;
}

/** The ask before an export: where it goes, what leaves, what stays. */
export function exportAsk(p: ExportPreview): { lead: string; going: string; kept: string; after: string } {
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const shots = p.media.filter((m) => !m.video).length;
  const clips = p.media.length - shots;
  const lead = p.url
    ? `This sends ${n(p.items, "item")} to claude.ai and updates the page at ${p.url}.`
    : `This sends ${n(p.items, "item")} to claude.ai as a new page.`;
  const parts = [shots ? n(shots, "screenshot") : "", clips ? n(clips, "recording") : ""].filter(Boolean);
  const going = `Going with it: the page${parts.length ? `, ${parts.join(" and ")}` : ""} (${sizeOf(p.bytes)} in all).`;
  // Recordings never go: Claude publishes only what it has looked at.
  const recs = Math.min(p.recordings ?? 0, p.kept.length);
  const big = p.kept.length - recs;
  const stay = [recs ? `${n(recs, "recording")}, which Claude can't look at` : "", big ? `${n(big, "file")} too large to send` : ""].filter(Boolean);
  const kept = stay.length ? `Staying on this machine: ${stay.join("; ")}.` : "";
  const after = "Only you can see it on claude.ai until you share it there. Claude looks at each screenshot first, then publishes in the background; it can take a few minutes.";
  return { lead, going, kept, after };
}

/** The Export box's line: never sent, sent and waiting for its link, or its page. */
export function exportLine(v: { hub_url: string; exported_at: string | null }, now: number): string {
  if (v.hub_url) return `On claude.ai${v.exported_at ? `, last sent ${ago(v.exported_at, now)}` : ""}.`;
  if (v.exported_at) return `Sent ${ago(v.exported_at, now)}; its link shows here once the publish finishes.`;
  return "Not exported. It stays on this machine.";
}

/** The ask's media, a line a scenario: "demo-coupons s1: 3 screenshots and
 *  1 recording", in the order they come. A name is <plan>/<scenario>/<file>. */
export function mediaGroups(media: ExportPreview["media"]): string[] {
  const groups = new Map<string, { shots: number; clips: number }>();
  for (const m of media) {
    const [plan = "", sc = ""] = m.name.split("/");
    const k = sc ? `${plan} ${sc}` : plan;
    const g = groups.get(k) ?? { shots: 0, clips: 0 };
    if (m.video) g.clips++;
    else g.shots++;
    groups.set(k, g);
  }
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  return [...groups].map(([k, g]) => `${k}: ${[g.shots ? n(g.shots, "screenshot") : "", g.clips ? n(g.clips, "recording") : ""].filter(Boolean).join(" and ")}`);
}

/** The ask's media grouped by plan, for a list a person can scan: each
 *  plan once, then a row a scenario with its count. */
export function mediaByPlan(media: ExportPreview["media"], items: Pick<Item, "kind" | "locator" | "title" | "scenarios">[] = []): { plan: string; rows: { sc: string; count: string }[] }[] {
  // The page names a plan and its scenarios by title: so does the ask.
  const plan = (slug: string) => items.find((i) => i.kind === "plan" && i.locator === slug);
  const scTitle = (slug: string, id: string) => plan(slug)?.scenarios?.items.find((s) => s.id === id)?.title || id;
  const plans = new Map<string, Map<string, { shots: number; clips: number }>>();
  for (const m of media) {
    const [plan = "", sc = ""] = m.name.split("/");
    const p = plans.get(plan) ?? new Map();
    const g = p.get(sc) ?? { shots: 0, clips: 0 };
    if (m.video) g.clips++;
    else g.shots++;
    p.set(sc, g);
    plans.set(plan, p);
  }
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  return [...plans].map(([slug, p]) => ({
    plan: plan(slug)?.title || slug,
    rows: [...p].map(([sc, g]) => ({ sc: sc ? scTitle(slug, sc) : plan(slug)?.title || slug, count: [g.shots ? n(g.shots, "screenshot") : "", g.clips ? n(g.clips, "recording") : ""].filter(Boolean).join(", ") })),
  }));
}

/** A thread pulled from the hub page (crew_store::voyage::Thread). Its
 *  comments are other people's words: shown as text, never as markup. */
export type Thread = {
  id: string;
  anchor: string;
  activated: boolean;
  resolved: boolean;
  new: number;
  reply: string;
  reply_sent_at: string | null;
  comments: { id: string; author: string; at: string; body: string }[];
};

/** The Came back box's line: when the page's comments were last read. */
export function pullLine(v: { hub_url: string; pulled_at?: string | null }, now: number): string {
  if (!v.hub_url) return "";
  return v.pulled_at ? `Comments read ${ago(v.pulled_at, now)}.` : "Comments not read yet.";
}

/** Pull once on its own after an export's page lands: the page is there
 *  and nothing was read since that export. */
export function wantsPull(v: { hub_url: string; exported_at: string | null; pulled_at?: string | null }): boolean {
  return !!v.hub_url && !!v.exported_at && (!v.pulled_at || v.pulled_at < v.exported_at);
}

/** What a pull says when it is done. */
export function pulledSaid(n: number): string {
  return n === 0 ? "No new comments" : n === 1 ? "1 new comment" : `${n} new comments`;
}

/** Why a thread has no Reply, or "" when it has one. */
export function replyBlocked(t: Pick<Thread, "activated">): string {
  return t.activated ? "" : "Claude can answer only a thread someone sent to Claude. Reply on claude.ai, or ask them to send it.";
}

/** Came back's one note for every thread Claude can't answer, or "". */
export function blockedNote(threads: Pick<Thread, "activated" | "resolved">[]): string {
  const k = threads.filter((t) => !t.activated && !t.resolved).length;
  if (!k) return "";
  return `${k === 1 ? "1 thread wasn't" : `${k} threads weren't`} sent to Claude, so only you can answer ${k === 1 ? "it" : "them"}, on claude.ai. Someone there can send a thread to Claude to let it reply here.`;
}

/** A thread's tags: how many comments are new, sent to Claude, resolved. */
export function threadTags(t: Pick<Thread, "new" | "activated" | "resolved">): string[] {
  return [t.new ? `${t.new} new` : "", t.activated ? "sent to Claude" : "", t.resolved ? "resolved" : ""].filter(Boolean);
}
