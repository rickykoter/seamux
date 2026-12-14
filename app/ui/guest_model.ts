// The guest page's model (plan share-session): which screen shows, from
// the invite link through the knock to being in and out again; each
// guest's initials and colour; the level badge. Pure, so guest_probe.ts
// runs it under Node.

export type Level = "read-write" | "read-only";
export type Person = { id: number; name: string; level: Level; typing: boolean };

/** What a share shows its guests: a terminal pane, or a chat pane's chat
 *  (plan chat-share). */
export type PaneKind = "terminal" | "chat";

/** Every screen the page can show. "in" is the shared pane (a terminal or
 *  a chat); the rest are a card over it. */
export type Screen =
  | { s: "nolink" }
  | { s: "name" }
  | { s: "knocking" }
  | { s: "waiting" }
  | { s: "in"; id: number; level: Level; name: string; title: string; kind: PaneKind }
  | { s: "out"; why: string };

/** What moves the page from one screen to the next: a message from the
 *  server, the person pressing Join, or the socket closing. */
export type Event =
  | { t: "join" }
  | { t: "waiting" }
  | { t: "admitted"; id: number; level: Level; name: string; title?: string; kind?: string }
  | { t: "denied"; why: string }
  | { t: "ended"; why: string }
  | { t: "closed" };

/** The first screen: a name to give, or a page opened without a link. */
export function first(token: string): Screen {
  return token ? { s: "name" } : { s: "nolink" };
}

/** The screen after `e`. A screen that is out stays out: a late close or
 *  message can't take the page back in. */
export function next(cur: Screen, e: Event): Screen {
  if (cur.s === "out" || cur.s === "nolink") return cur;
  switch (e.t) {
    case "join":
      return cur.s === "name" ? { s: "knocking" } : cur;
    case "waiting":
      return cur.s === "knocking" ? { s: "waiting" } : cur;
    case "admitted":
      return cur.s === "knocking" || cur.s === "waiting"
        ? { s: "in", id: e.id, level: e.level === "read-write" ? "read-write" : "read-only", name: e.name, title: e.title ?? "", kind: e.kind === "chat" ? "chat" : "terminal" }
        : cur;
    case "denied":
      return { s: "out", why: `denied:${e.why}` };
    case "ended":
      return { s: "out", why: e.why };
    case "closed":
      // A socket that closes with nothing said: the connection was lost.
      return { s: "out", why: cur.s === "in" ? "lost" : "unreachable" };
  }
}

/** What an "out" screen says: a title and a line. */
export function outText(why: string): { title: string; line: string } {
  switch (why) {
    case "denied:invite":
      return { title: "This link doesn't work", line: "It may be old: the host can make new links. Ask them for a fresh one." };
    case "denied:host":
      return { title: "The host said no", line: "You weren't let in this time." };
    case "denied:timeout":
      return { title: "No answer", line: "The host didn't answer in time. Try again when they're at their keyboard." };
    case "denied:busy":
      return { title: "Too many people waiting", line: "Try again in a minute." };
    case "denied:ended":
    case "stopped":
      return { title: "Sharing has stopped", line: "The host stopped sharing this pane." };
    case "kicked":
      return { title: "You were removed", line: "The host ended your session." };
    case "expired":
      return { title: "This share has ended", line: "Shares end after 12 hours." };
    case "exited":
      return { title: "The session ended", line: "The program you were watching exited." };
    case "slow":
      return { title: "Your connection couldn't keep up", line: "The screen changed faster than it could reach you. Rejoin to catch up." };
    case "lost":
      return { title: "Connection lost", line: "The link to the host dropped. Rejoin to carry on." };
    case "unreachable":
      return { title: "Couldn't reach the host", line: "The share may have stopped, or the link is out of date." };
    default:
      return { title: "You're out", line: why.startsWith("denied:") ? "You weren't let in." : "The session ended." };
  }
}

/** Whether rejoining makes sense from an "out" screen: not after a no. */
export function canRejoin(why: string): boolean {
  return ["lost", "slow", "unreachable", "denied:timeout", "denied:busy"].includes(why);
}

/** The invite token in a link's fragment ("#join=<token>"), or "". */
export function tokenOf(hash: string): string {
  const m = /(?:^#|&)join=([A-Za-z0-9_-]{16,128})(?:&|$)/.exec(hash);
  return m ? m[1] : "";
}

/** Up to two initials for a name: "Sam Lee" → "SL", "ana" → "A". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const pick = (w: string) => [...w][0]?.toUpperCase() ?? "";
  if (!words.length) return "?";
  return words.length === 1 ? pick(words[0]) : pick(words[0]) + pick(words[words.length - 1]);
}

/** The palette's hues for people, in order. */
export const HUES = ["var(--term-4)", "var(--term-5)", "var(--term-6)", "var(--term-3)", "var(--term-2)", "var(--term-1)"];

/** A person's colour: by id, so it holds for the session. */
export function hue(id: number): string {
  return HUES[Math.abs(id) % HUES.length];
}

/** The level badge. */
export function badge(level: Level): { text: string; title: string } {
  return level === "read-write"
    ? { text: "read-write", title: "You can type into this terminal. What you type runs on the host's machine." }
    : { text: "read-only", title: "You're watching. Your keyboard sends nothing." };
}

/** Whether keys go to the host. */
export function canType(sc: Screen): boolean {
  return sc.s === "in" && sc.level === "read-write";
}

/** People as the top bar shows them: you first, then by when they joined. */
export function people(all: Person[], me: number): Person[] {
  return [...all].sort((a, b) => (a.id === me ? -1 : b.id === me ? 1 : a.id - b.id));
}

// ------------------------------------------------------------ history
// A guest's own scrollback (plan share-guest-scroll): tmux scrolls a pane,
// not a client, so a guest's wheel never reaches it. The page fetches the
// pane's history rows from the share server and keeps them here.

/** Rows the first fetch asks for, and each append after it. */
export const HISTORY_FIRST = 2000;
export const HISTORY_TAIL = 200;
/** The fewest rows an overlap must match before it is trusted. */
export const MIN_OVERLAP = 3;
/** The row a join with no overlap leaves between what was had and what came. */
export const GAP_ROW = "\u001b[2m··· more output went by here ···\u001b[0m";

/** Rows to add after `have` from `fresh` (the newest rows of history): the
 *  rows of `fresh` past the longest stretch where `have`'s last rows are
 *  `fresh`'s first. A match shorter than MIN_OVERLAP is trusted only when
 *  it is all either side has. With nothing to match on, `fresh` follows a
 *  gap row, so nothing shows twice and a skip is visible, not hidden. */
export function joinHistory(have: string[], fresh: string[]): string[] {
  if (!fresh.length) return [];
  if (!have.length) return fresh;
  const max = Math.min(have.length, fresh.length);
  for (let j = max; j >= 1; j--) {
    if (j < MIN_OVERLAP && j < max) break;
    let same = true;
    for (let i = 0; i < j && same; i++) same = have[have.length - j + i] === fresh[i];
    if (same) return fresh.slice(j);
  }
  return [GAP_ROW, ...fresh];
}

/** Rows from a history reply's data (CRLF-joined). */
export function historyRows(data: string): string[] {
  return data ? data.split("\r\n") : [];
}

/** What can happen to the history view. */
export type ScrollEvent = "wheel-up" | "wheel-down-at-bottom" | "key" | "back";

/** Whether the history view is open after `e`: turning the wheel up opens
 *  it; a key, Back to live, or scrolling down past its bottom closes it. */
export function viewOpen(e: ScrollEvent): boolean {
  return e === "wheel-up";
}

/** Whether a key pressed with the view open goes on to the pane, as well as
 *  closing the view: a read-write guest's does, a read-only guest's doesn't. */
export function keyGoesOn(level: Level): boolean {
  return level === "read-write";
}

// ------------------------------------------------------------ pages
// The right pane's pages (plan share-guest-pages): what the share server
// lists for the workspace, in tabs by kind.

export type PageKind = "ask" | "plan" | "review" | "pr" | "chart" | "media" | "evidence" | "scenarios" | "artifacts" | "prompts";
/** A page as the server lists it. A chart pane also says which chart,
 *  version and pane it is, and whether it is the one the host picked. The
 *  judge's evidence says its scenario ("<slug>/<id>"), that group's heading,
 *  and a still's moment in the group's video, in seconds. */
export type Page = {
  kind: PageKind;
  id: string;
  label: string;
  state: string;
  stamp: string;
  chart?: string;
  version?: number;
  pane?: string;
  picked?: boolean;
  group?: string;
  groupLabel?: string;
  at?: number;
};
/** A tab; `count` is how many things it holds (charts, not their panes). */
export type Tab = { kind: PageKind; label: string; pages: Page[]; count: number };

/** The tabs in the order they show, and what each is called. */
export const TABS: [PageKind, string][] = [
  ["ask", "Question"],
  ["plan", "Plan"],
  ["review", "Review"],
  ["pr", "PR"],
  ["chart", "Charts"],
  ["media", "Pictures"],
  ["evidence", "Evidence"],
  ["scenarios", "Scenarios"],
  ["artifacts", "Artifacts"],
];

/** The tabs for `pages`: one per kind that has something, in TABS order,
 *  each holding its pages in the order the server listed them. A kind the
 *  page doesn't know is left out. */
export function tabsOf(pages: Page[]): Tab[] {
  return TABS.map(([kind, label]) => {
    const mine = pages.filter((p) => p.kind === kind);
    return { kind, label, pages: mine, count: kind === "chart" ? chartsOf(mine).length : mine.length };
  }).filter((t) => t.pages.length > 0);
}

/** A chart: its panes by version, oldest version first. */
export type Chart = { chart: string; label: string; versions: { n: number; panes: Page[] }[] };

/** The charts among `pages`, in the order first listed. A page without a
 *  chart id is a chart of its own, with one version. */
export function chartsOf(pages: Page[]): Chart[] {
  const out: Chart[] = [];
  const by = new Map<string, Chart>();
  for (const p of pages) {
    const key = p.chart || p.id;
    let c = by.get(key);
    if (!c) {
      c = { chart: key, label: p.label, versions: [] };
      by.set(key, c);
      out.push(c);
    }
    const n = p.version ?? 0;
    let v = c.versions.find((x) => x.n === n);
    if (!v) {
      v = { n, panes: [] };
      c.versions.push(v);
    }
    v.panes.push(p);
  }
  for (const c of out) c.versions.sort((a, b) => a.n - b.n);
  return out;
}

/** The pane a chart opens on: the host's pick, else its latest version's
 *  first pane. */
export function openingPane(c: Chart): string {
  for (const v of c.versions) for (const p of v.panes) if (p.picked) return p.id;
  return c.versions[c.versions.length - 1]?.panes[0]?.id ?? "";
}

/** Moving to version `n` from pane `from`: the pane of the same name in
 *  that version, else its first. */
export function paneIn(c: Chart, n: number, from: string): string {
  const name = c.versions.flatMap((v) => v.panes).find((p) => p.id === from)?.pane;
  const v = c.versions.find((x) => x.n === n);
  return (v?.panes.find((p) => p.pane === name) ?? v?.panes[0])?.id ?? "";
}

/** The chart and pane to show: the pane shown before while it is listed;
 *  else the chart shown before, on its opening pane; else the first
 *  chart's. */
export function pickChartPane(charts: Chart[], shown: string, chart: string): { chart: string; pane: string } {
  for (const c of charts) if (c.versions.some((v) => v.panes.some((p) => p.id === shown))) return { chart: c.chart, pane: shown };
  const c = charts.find((x) => x.chart === chart) ?? charts[0];
  return c ? { chart: c.chart, pane: openingPane(c) } : { chart: "", pane: "" };
}

/** The tab to show: the one shown before while it still has pages, else
 *  the first. A tab whose pages went away (the host's switch turned off)
 *  falls back. */
export function pickTab(tabs: Tab[], current: PageKind | ""): PageKind | "" {
  if (current && tabs.some((t) => t.kind === current)) return current;
  return tabs[0]?.kind ?? "";
}

/** The page to show within a tab: the one shown before while it is still
 *  listed, else the tab's first. */
export function pickPage(tab: Tab | undefined, current: string): string {
  if (!tab) return "";
  if (tab.pages.some((p) => p.id === current)) return current;
  return tab.pages[0]?.id ?? "";
}

/** Whether a tab draws a grid (pictures and evidence: images and video)
 *  rather than one page in a frame. */
export function isGrid(kind: PageKind | ""): boolean {
  return kind === "media" || kind === "evidence";
}

// ------------------------------------------------------------ evidence groups
// The judge's evidence in the Evidence tab (plan judge-video): one group per
// scenario, its video on top and its stills under it, a click on a still
// seeking the video to its moment.

/** An Evidence tab's group. */
export type EvidenceGroup = { group: string; label: string; video?: Page; stills: Page[] };

/** The tab's pages as loose ones (the browser checks' replays, drawn as
 *  the grid) and the judge's groups, each in the order listed. A group's
 *  video is its first recording; any later one is left in the grid. */
export function evidenceGroups(pages: Page[]): { loose: Page[]; groups: EvidenceGroup[] } {
  const loose: Page[] = [];
  const groups: EvidenceGroup[] = [];
  for (const p of pages) {
    if (!p.group) {
      loose.push(p);
      continue;
    }
    let g = groups.find((x) => x.group === p.group);
    if (!g) groups.push((g = { group: p.group, label: p.groupLabel || p.group, stills: [] }));
    if (p.state === "video") {
      if (!g.video) g.video = p;
      else loose.push(p);
    } else g.stills.push(p);
  }
  return { loose, groups };
}

/** A moment as m:ss. */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Whether a still seeks: it has a moment and its group a video. */
export function seeks(g: EvidenceGroup, still: Page): boolean {
  return !!g.video && typeof still.at === "number" && Number.isFinite(still.at) && still.at >= 0;
}

/** Where a mark for `at` sits on a timeline of `duration`, as a percentage
 *  from 0 to 100; null while the duration is unknown. */
export function markAt(at: number, duration: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return Math.min(100, Math.max(0, (at / duration) * 100));
}

/** The group a framed page asked to open (an evidence link posts
 *  { evidence: "<slug>/<id>" }), when the message came from the guest's
 *  own frame and names a group it lists; else "". */
export function evidenceAsked(data: unknown, fromFrame: boolean, groups: string[]): string {
  if (!fromFrame || !data || typeof data !== "object") return "";
  const g = (data as { evidence?: unknown }).evidence;
  return typeof g === "string" && groups.includes(g) ? g : "";
}

// ------------------------------------------------------------ prompts
// Whole prompts (plan multiplayer-prompts): a read-write guest writes one
// in the composer under the terminal and sends it; the share server queues
// it, logs who sent it, and delivers it to the pane as "[Name] text". Every
// guest sees the queue and the log in a Prompts tab.

export type PromptState = "queued" | "held" | "sent" | "dropped" | "failed";
/** A prompt as the server sends it. `why` says why it is held, dropped or
 *  failed, or how it was sent; `at` is when it last changed (ms). */
export type Prompt = { id: number; guest: number; name: string; text: string; state: PromptState; why: string; at: number };

// ------------------------------------------------------------ turns
// Raw keys go one guest at a time (plan multiplayer-prompts): the share
// server sends {t:"turn", holder} on each change; holder is null when free.

export type Holder = { id: number; name: string } | null;

/** Whether this guest holds the turn for raw keys. */
export function hasTurn(sc: Screen, holder: Holder): boolean {
  return sc.s === "in" && holder !== null && holder.id === sc.id;
}

/** The bar's turn button: none for a read-only guest. `take` says which
 *  message a press sends; a turn someone else holds can't be taken. */
export function turnButton(sc: Screen, holder: Holder): { show: boolean; text: string; title: string; take: boolean; disabled: boolean } {
  const none = { show: false, text: "", title: "", take: false, disabled: true };
  // A chat has no keys to take: guests act in the chat itself.
  if (sc.s !== "in" || sc.level !== "read-write" || sc.kind === "chat") return none;
  if (holder === null)
    return { show: true, text: "Take the keys", title: "Type straight into the terminal: Esc, menus and permission prompts. One guest at a time.", take: true, disabled: false };
  if (holder.id === sc.id)
    return { show: true, text: "Release", title: "Let someone else take the keys. They free up by themselves after 20 seconds without a key.", take: false, disabled: false };
  return { show: true, text: `${holder.name} has the keys`, title: `${holder.name} is typing into the terminal. The keys free up when they release them, or after 20 seconds without a key.`, take: true, disabled: true };
}

/** What a read-write guest is told when a key doesn't go: who has the
 *  keys, or how to take them. Prompts still go from the box below. */
export function turnNeededText(holder: Holder): string {
  return holder === null ? "Take the keys to type in the terminal. Prompts still go from the box below." : `${holder.name} has the keys. Prompts still go from the box below.`;
}

/** What a guest who held the keys is told when they go without their
 *  release, by the server's reason; "" for anything else. */
export function turnLostText(why: string): string {
  if (why === "cleared") return "The host took the keys back.";
  if (why === "lapsed") return "The keys went back after 20 seconds without a key.";
  return "";
}

/** Why a claim of the keys was refused. */
export function turnRefusedText(why: string, holder: Holder): string {
  if (why === "read-only") return "This link only lets you watch.";
  return holder ? `${holder.name} took the keys first.` : "Someone took the keys first.";
}

/** Whether this guest gets the composer under the terminal. A chat has
 *  its own composer, so a chat guest never gets this one. */
export function canPrompt(sc: Screen): boolean {
  return sc.s === "in" && sc.level === "read-write" && sc.kind !== "chat";
}

/** Whether the shared pane is a chat (plan chat-share). */
export function isChat(sc: Screen): boolean {
  return sc.s === "in" && sc.kind === "chat";
}

/** The line over a shared chat for a guest who can only watch; "" for
 *  one who can act, or anything but a chat. */
export function chatWatchText(sc: Screen): string {
  return isChat(sc) && sc.s === "in" && sc.level === "read-only" ? "You joined read-only: you can watch this chat, but not send or answer in it." : "";
}

/** What a key in the composer does: Enter sends, Shift+Enter (or Enter
 *  while an input method is composing) is the textarea's own, Escape gives
 *  the keyboard back to the terminal. */
export function composerKey(key: string, shift: boolean, composing: boolean): "send" | "terminal" | "own" {
  if (composing) return "own";
  if (key === "Enter" && !shift) return "send";
  if (key === "Escape") return "terminal";
  return "own";
}

/** Why a prompt is held, in words. */
export function holdText(why: string): string {
  switch (why) {
    case "asking":
      return "Claude is asking something";
    case "host-typing":
      return "the host is typing";
    case "not-claude":
      return "Claude isn't running in the pane";
    default:
      return why || "waiting";
  }
}

/** A prompt's state, as its chip and its log row say it. */
export function stateText(p: Prompt, me: number): string {
  switch (p.state) {
    case "queued":
      return "waiting";
    case "held":
      return `held: ${holdText(p.why)}`;
    case "sent":
      return "sent";
    case "dropped":
      if (p.why === "host") return "dropped by the host";
      if (p.why === "kicked" || p.why === "left") return `dropped: ${p.guest === me ? "you" : p.name} ${p.why === "kicked" ? "were removed" : "left"}`.replace(`${p.name} were`, `${p.name} was`);
      return p.guest === me ? "you dropped it" : "dropped";
    case "failed":
      return "didn't send";
  }
}

/** How long a finished prompt stays as a chip above the composer. */
export const CHIP_LINGER_MS = 8000;

/** The chips above the composer: this guest's waiting prompts, and those
 *  that finished in the last CHIP_LINGER_MS, oldest first. */
export function myChips(items: Prompt[], me: number, now: number): Prompt[] {
  return items.filter((p) => p.guest === me && (p.state === "queued" || p.state === "held" || now - p.at < CHIP_LINGER_MS));
}

/** What the composer says when the server refuses a prompt. */
/** The share server's limit on a prompt, in UTF-8 bytes (prompts.rs MAX_TEXT). */
export const MAX_PROMPT_BYTES = 8 * 1024;

/** Why `text` is too long to send, with its size, or "" when it fits.
 *  The box never cuts a paste short: it says so instead. */
export function tooLongText(text: string): string {
  const n = new TextEncoder().encode(text).length;
  return n > MAX_PROMPT_BYTES ? `That prompt is too long: 8 KB at most, and this is ${(n / 1024).toFixed(1)} KB.` : "";
}

export function refusedText(why: string): string {
  switch (why) {
    case "read-only":
      return "You're watching, so you can't send prompts.";
    case "too-many":
      return "You have 5 prompts waiting. Send more once one has gone.";
    case "too-long":
      return "That prompt is too long: 8 KB at most.";
    case "empty":
      return "Write something first.";
    case "not yours":
      return "That prompt isn't yours to drop.";
    case "already gone":
      return "That prompt has already gone.";
    case "sending":
      return "That prompt is already on its way to Claude.";
    default:
      return `The share refused it (${why}).`;
  }
}

/** The tabs with Prompts added last, once there are any. */
export function withPrompts(tabs: Tab[], count: number): Tab[] {
  return count > 0 ? [...tabs, { kind: "prompts", label: "Prompts", pages: [], count }] : tabs;
}

/** A log row's time: hours and minutes, local. */
export function hhmm(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
