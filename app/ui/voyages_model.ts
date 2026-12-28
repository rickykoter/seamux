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
  /** The living page (crew_store::voyage): Keep in sync, the last sync
   *  that landed, and the last failure ("" when the last one landed). */
  keep_sync?: boolean;
  synced_at?: string | null;
  sync_error?: string;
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

/** What a publish would send (voyage_app.rs voyage_publish_preview). */
export type PublishPreview = {
  title: string;
  /** The page it updates in place; "" for a new page. */
  url: string;
  /** The page's rows by kind (plan, decision, settled, review, page, quiz). */
  rows: Record<string, number>;
  /** These rows on this page: Send passes it back, so what leaves is what was shown. */
  key: string;
};

const ROW_NAMES: [string, string, string][] = [
  ["plan", "plan", "plans"], ["decision", "open decision", "open decisions"], ["settled", "settled decision", "settled decisions"],
  ["review", "review", "reviews"], ["page", "page", "pages"], ["quiz", "quiz question", "quiz questions"],
];

/** The ask before a publish: where it goes, what leaves, what stays. */
export function publishAsk(p: PublishPreview): { lead: string; going: string; stays: string; after: string } {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const total = Object.values(p.rows).reduce((a, b) => a + b, 0);
  const lead = p.url
    ? `This updates the page at ${p.url} in place, as a living page with ${n(total, "row", "rows")}.`
    : `This publishes a living page with ${n(total, "row", "rows")} to claude.ai.`;
  const parts = ROW_NAMES.filter(([k]) => p.rows[k]).map(([k, one, many]) => n(p.rows[k], one, many));
  const going = parts.length ? `Going: ${parts.join(", ")}, and the voyage's title and summary.` : "Going: the voyage's title and summary; it has no rows yet.";
  const stays = "Staying here: screenshots, recordings and scenario text. A plan's proof is a link to its PR.";
  const after = "Only you can see it on claude.ai until you share it there. Claude publishes in the background, then writes the rows; it can take a few minutes. The first write since the app started waits for your OK here. Keep in sync turns on, so the page follows the voyage.";
  return { lead, going, stays, after };
}

/** The Living page box's line: not published, published and never synced
 *  (an export from before), or when the last sync landed. */
export function livingLine(v: { hub_url: string; synced_at?: string | null }, now: number): string {
  if (!v.hub_url) return "Not published. It stays on this machine.";
  if (!v.synced_at) return "On claude.ai, not synced yet.";
  return `On claude.ai, synced ${ago(v.synced_at, now)}.`;
}

/** What Keep in sync does, said under its switch. */
export function keepLine(on: boolean): string {
  return on
    ? "Finished work goes at once, the rest two minutes after it settles."
    : "Off: the page changes only when you press Sync now.";
}

/** The one claude session that writes every voyage's page, as voyage_session_state
 *  and the voyage:session event say it (seamux_app::voyage_session). Waiting: it
 *  asks the person, `text` in Claude Code's own words, `id` what an answer names.
 *  Resting: they said Not now, and nothing syncs until Sync now. */
export type SyncSession = {
  state: "off" | "running" | "waiting" | "resting" | "ready";
  slug: string; title: string; url: string; rows: number; text: string; id: string;
};
export const SESSION_OFF: SyncSession = { state: "off", slug: "", title: "", url: "", rows: 0, text: "", id: "" };

/** Where a voyage's page can live, each with a session and an OK of its own. */
export type Place = "claude" | "notion";

/** The Approve card for voyage `slug`: null unless its own sync asks. The box
 *  is narrow, so each part is one short line. On claude.ai the quote is
 *  Claude Code's; Notion's words are the app's (voyage_notion_app.rs). */
export function approveCard(s: SyncSession, slug: string, place: Place = "claude"): { head: string; lead: string; page: string; quote: string; after: string } | null {
  if (s.state !== "waiting" || s.slug !== slug) return null;
  if (place === "notion") return { head: "Let Claude write to Notion?", lead: s.text, page: "", quote: "", after: "Covers later syncs until regatta restarts." };
  return {
    head: "Let Claude update this page?",
    lead: `${s.rows} ${s.rows === 1 ? "change" : "changes"} to ${s.title}`,
    page: s.url.replace(/^https:\/\//, ""),
    quote: s.text,
    after: "Until restart, covers every page not shared outside your org.",
  };
}

/** What the session means for voyage `slug`'s box, "" when nothing: another
 *  voyage's sync asks (this one's waits behind it), a rest, or its own sync. */
export function sessionLine(s: SyncSession, slug: string): string {
  if (s.state === "waiting") return s.slug === slug ? "Waiting for your OK." : `Syncs wait: ${s.title}'s page needs your OK first.`;
  if (s.state === "resting") return "This page waits on you: you said Not now. Sync now asks again.";
  if (s.state === "running" && s.slug === slug) return "Syncing: Claude writes what changed.";
  return "";
}

/** The Voyages tab's dot, in words; "" for none. */
export function tabNote(...all: SyncSession[]): string {
  return all.some((s) => s.state === "waiting") ? "a page waits for your OK" : "";
}

/** A voyage's Notion line, as notion_voyage answers it. `error` is the
 *  setup's: "signed-out", "missing" (the page new ones go under) or words. */
export type NotionVoyage = {
  set_up: boolean; parent: string; error: string;
  page: { page_id: string; url: string; keep_sync: boolean; synced_at: string | null; sync_error: string; gone: boolean; making: "page" | "table" | "rows" | null };
};

/** Where a voyage stands in Notion: not sent; sent with no word on whether
 *  the page was made; its page gone; or there. */
export function notionAt(n: NotionVoyage): "new" | "lost" | "gone" | "there" {
  return n.page.gone ? "gone" : n.page.page_id ? "there" : n.page.making === "page" ? "lost" : "new";
}

export function notionLine(n: NotionVoyage, now: number): string {
  const under = n.parent || "the page you picked";
  switch (notionAt(n)) {
    case "new": return `Not sent yet. Goes under ${under}.`;
    case "lost": return `Notion never said whether it made the page. Look under ${under} before you make another.`;
    case "gone": return "Its page is gone from Notion, or closed to you, so syncing stopped.";
    case "there": return n.page.synced_at ? `In Notion, synced ${ago(n.page.synced_at, now)}.` : "In Notion, not synced yet.";
  }
}

/** What keeps this voyage from going to Notion, or its last sync's failure;
 *  "" for neither. A page already there needs no parent page. */
export function notionTrouble(n: NotionVoyage): string {
  const at = notionAt(n);
  if (n.error === "signed-out") return "Claude isn't signed in to Notion.";
  if (n.error === "missing" && at !== "there") return `Notion can't open ${n.parent || "the page you picked"}.`;
  if (n.page.sync_error && (at === "new" || at === "there")) return `Last sync failed: ${n.page.sync_error}`;
  return "";
}

/** What the session means for the voyage's Notion line; "" for nothing. */
export function notionSession(s: SyncSession, slug: string, at: ReturnType<typeof notionAt>): string {
  if (s.state === "resting" && at !== "there") return at === "new" ? "Not sent: you said Not now. Send to Notion asks again." : "";
  if (s.state === "running" && s.slug === slug && at !== "there") return "Sending: Claude makes the page.";
  return sessionLine(s, slug);
}

/** What notion_preview answers: a first send's page and rows by kind. */
export type NotionPreview = { title: string; parent: string; line: string; rows: Record<string, number> };

export function notionAsk(p: NotionPreview): { lead: string; going: string; stays: string } {
  const parts = Object.entries(p.rows).map(([k, n]) => `${n} ${k.toLowerCase()}${n === 1 ? "" : "s"}`);
  return {
    lead: `A new page, ${p.title}, under ${p.parent || "the page you picked"}.`,
    going: parts.length ? `Going: ${parts.join(", ")}.` : "Going: its title only. It has no rows yet.",
    stays: "Staying here: quizzes, screenshots, recordings and scenario text.",
  };
}

/** What a sync says when it is done, or why it isn't yet (voyage_sync_now's answer). */
export function syncedSaid(r: { written?: number; deleted?: number; error?: string | null; waiting?: boolean; queued?: boolean; held?: boolean }): string {
  if (r.waiting) return "The sync needs your OK first";
  if (r.queued) return "Already syncing";
  if (r.held) return "Not synced: you said Not now";
  if (r.error) return `Synced in part: ${r.error}`;
  const n = (r.written ?? 0) + (r.deleted ?? 0);
  if (!n) return "The page was up to date";
  return `Synced ${n} ${n === 1 ? "change" : "changes"} to the page`;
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
