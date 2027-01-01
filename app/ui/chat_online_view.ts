// How a page found off this machine, and a search for one, are drawn: the
// rows, the look at one, and the pane that says what a search sends and costs
// before it is pressed. The chat's @ menu and ⌘K both draw with these;
// what there is to draw is chat_online.ts's.
import {
  centsText, estimate, failText, homeOf, isOnline, MORE, ONLINE, pageSays, PLACES, secsText, SLACK_WIDE, whenText, wordRuns,
  type Online, type PageRef, type Place, type Row, type Run, type Section, type fileIcon,
} from "./chat_files_model";
import { answerOf, canWiden, isWarm, outNow, type Ask } from "./chat_online";
import "./chat_files.css";

const SVG = "http://www.w3.org/2000/svg";
export const ICONS: Record<ReturnType<typeof fileIcon>, string> = {
  dir: "M1.5 3h3l1 1.2h5v5.3h-9z",
  code: "M4 3.5 1.5 6 4 8.5M8 3.5 10.5 6 8 8.5",
  doc: "M3 1.5h6v9H3zM4.8 4h2.4M4.8 6h2.4M4.8 8h1.4",
  data: "M4.5 2C3 2 3.5 5 2 6c1.5 1 1 4 2.5 4M7.5 2C9 2 8.5 5 10 6c-1.5 1-1 4-2.5 4",
  image: "M1.5 2.5h9v7h-9zM1.5 8l3-3 2.5 2.5L8.5 6l2 2M8 4.2h.01",
  file: "M3 1.5h4l2 2v7H3zM7 1.5v2h2",
};
/** A session with someone to ask, and a past one. */
export const TALK = "M1.5 2.5h9v6H6L3.5 10.5v-2h-2z";
export const PAST = "M6 1.5a4.5 4.5 0 1 0 .1 0M6 3.5V6l2 1";
/** A pull request, and an issue. */
export const PULL = "M3 4.4v3.2M3 4.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M3 10.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M9 7.6V5c0-1.3-.7-2-2-2H6M7.4 1.6 6 3l1.4 1.4M9 10.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8";
/** A commit on its line. */
export const COMMIT = "M.8 6h3.2M8 6h3.2M6 4a2 2 0 1 0 .01 0";
export const ISSUE = "M6 1.5a4.5 4.5 0 1 0 .01 0M6 5.2a.8.8 0 1 0 .01 0";
/** Each place's icon. */
export const PLACE_ICONS: Record<Exclude<Place, Online>, string> = {
  worktree: "M3.5 1.5v6.2M3.5 10.5a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M8.5 4.3a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M8.5 4.3c0 2.2-5 1.4-5 3.4",
  repos: "M1.5 3h3l1 1.2h5v5.3h-9z",
  mac: "M1.5 2.5h9v5.5h-9zM4.5 10h3M6 8v2",
  sessions: TALK,
  github: PULL,
};
/** Goes out through Claude: its sparkle, and an arrow leaving. 16 wide. */
export const OUT_SPARK = "M6 4.2C6.5 7.6 7.9 9 11.3 9.5 7.9 10 6.5 11.4 6 14.8 5.5 11.4 4.1 10 .7 9.5 4.1 9 5.5 7.6 6 4.2z";
export const OUT_ARROW = "M10 6L14.6 1.4M10.8 1.4h3.8v3.8";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function icon(d: string, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `chat-ico ${cls}`);
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

export function outIcon(): SVGSVGElement {
  const svg = icon(OUT_SPARK, "at-i at-out");
  svg.setAttribute("viewBox", "0 0 16 16");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", OUT_ARROW);
  svg.append(p);
  return svg;
}

export const marked = (into: HTMLElement, list: Run[]) => {
  for (const r of list) into.append(r.hit ? el("mark", "", r.s) : r.s);
  return into;
};

/** The button of place `p`, and the count it shows. */
export function placeButton(p: (typeof PLACES)[number], go: () => void): { b: HTMLButtonElement; n: HTMLElement } {
  const b = el("button", "at-place");
  b.type = "button";
  b.tabIndex = -1;
  b.dataset.k = `at-place:${p.id}`;
  b.title = p.title;
  const n = el("small");
  b.append(isOnline(p.id) ? outIcon() : icon(PLACE_ICONS[p.id], "at-i"), el("span", "", p.name), n);
  b.addEventListener("click", go);
  return { b, n };
}

export const pageRow = (r: PageRef, q: string, added = false): Node[] => [
  icon(r.kind === "slack" ? TALK : r.kind === "github" ? (r.url.includes("/pull/") ? PULL : r.url.includes("/issues/") ? ISSUE : r.url.includes("/commit/") ? COMMIT : PLACE_ICONS.worktree) : ICONS[r.detail === "Folder" ? "dir" : /^(?:Sheet|Database)$/.test(r.detail) ? "data" : r.detail === "Image" ? "image" : "doc"], "at-i"),
  marked(el("span", "at-name"), wordRuns(r.title, q)),
  el("span", "at-dir", r.detail),
  el("span", "at-tag", whenText(Date.parse(r.edited) || 0, Date.now())),
  ...(added ? [el("span", "at-tag", "added")] : []),
];

export const askRow = ({ title, free }: Row & { k: "ask" }): Node[] => {
  if (free) return [icon(PULL, "at-i"), el("span", "at-name", title), el("span", "at-dir", "free")];
  const est = estimate(isWarm());
  return [outIcon(), el("span", "at-name", title), el("span", "at-dir", `${est.cost} · ${est.secs} s`)];
};

/** "Search again" over what was paid for. */
function againButton(does: () => void): HTMLButtonElement {
  const again = el("button", "at-again", "Search again");
  again.type = "button";
  again.tabIndex = -1;
  again.dataset.k = "at-again";
  again.title = `Sends the words again, ${estimate(isWarm()).cost} of Claude usage`;
  again.disabled = !!outNow();
  again.addEventListener("click", does);
  return again;
}

/** A section of a menu's list: its heading, `rows`, and what it says below
 *  them. `search` is what "Search again" does over what was paid for. */
export function sectionBox(s: Section, rows: Node[], search: () => void): HTMLElement {
  const g = el("div", "at-sec");
  g.setAttribute("role", "group");
  g.setAttribute("aria-label", s.title);
  const h = el("div", "at-h", s.title);
  h.setAttribute("aria-hidden", "true");
  if (s.paid) h.append(againButton(search));
  g.append(h, ...rows);
  if (s.more) g.append(el("div", "at-more", `${s.more.toLocaleString("en-US")} more: type on to narrow them`));
  if (s.note) g.append(el("div", "at-more", s.note));
  return g;
}

export function pressButton(label: string, key: string, does: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", `at-press ${cls}`.trim(), label);
  b.type = "button";
  b.tabIndex = -1;
  b.dataset.k = "at-press";
  b.append(el("kbd", "", key));
  b.addEventListener("click", does);
  return b;
}

/** The look at a row that sends a search. `chat`: what is found can go into
 *  a chat's message. */
export function askLook(r: Row & { k: "ask" }, chat: boolean): Node[] {
  const h = el("div", "at-look-h");
  h.append(el("b", "", r.title));
  const { cost } = estimate(isWarm());
  const [gives, says] = r.free
    ? ["Your gh sends these words to GitHub. Nothing has been sent yet.", "It looks in the titles, text and comments of every pull request and issue of the same owners. No Claude runs, so it costs nothing. is:open, author:name and repo:owner/name narrow it."]
    : r.wide
      ? ["Only public channels were searched. Nothing has been sent for the private ones yet.", `Claude sees the messages it finds.${chat ? " Only one you pick goes into this chat." : ""} It uses ${cost} of Claude usage.`]
      : ["Claude sends these words to claude.ai. Nothing has been sent yet.", `It looks in the titles and descriptions of all your artifacts, and those shared with you. It uses ${cost} of Claude usage.`];
  return [h, el("p", "at-look-gives", gives), el("p", "at-look-say", says)];
}

/** The look at a page, with the button that opens it on `key`. */
export function pageLook(r: PageRef, q: string, key: string, open: () => void): Node[] {
  const h = el("div", "at-look-h");
  h.append(el("b", "", r.title), pressButton(`Open in ${homeOf(r.kind)}`, key, open, "quiet"));
  return [h, el("p", "at-look-by", pageSays(r, Date.now())), ...(r.snippet ? [marked(el("p", "at-look-said"), wordRuns(r.snippet, q))] : [])];
}

/** The parts of the pane that the search's clock moves. */
export type Ticks = { one: HTMLElement; two: HTMLElement; bar: HTMLElement };
export type Press = { search(wide: boolean): void; halt(): void; signIn(): void };

/** What place `p` says of the words `words` itself, and what can be pressed. */
export function askParts(a: Ask, p: Online, words: string, act: Press): { parts: Node[]; ticks: Ticks | null } {
  const name = ONLINE[p];
  const q = words.trim();
  const out = outNow();
  const est = estimate(isWarm());
  const cost = `${est.cost} of Claude usage, about ${est.secs} seconds`;
  const press = (label: string, does: () => void, note = "", key = "↵", cls = "") => {
    const row = el("div", "at-ask-do");
    row.append(pressButton(label, key, does, cls), el("span", "", note));
    return row;
  };
  const parts: Node[] = [];
  if (a === "short") parts.push(el("b", "", p === "artifact" ? "Search your artifacts" : `Search ${name}`), el("p", "", "Type what to look for. Nothing is sent until you press Enter."));
  if (a === "ready") {
    parts.push(el("b", "", `Search ${name} for “${q}”?`), el("p", "", `Claude sends these words to ${name}. Nothing has been sent yet.${p === "artifact" ? " It looks in the titles and descriptions of your artifacts and those shared with you." : ""}`));
    if (out) parts.push(el("p", "", `${ONLINE[out.place]} is still being searched. One search runs at a time.`));
    else if (p === "slack") parts.push(press("Search public channels", () => act.search(false), cost), press("Private channels and DMs too", () => act.search(true), "Claude sees the messages it finds", "⌘↵", "quiet"));
    else parts.push(press(`Search ${name}`, () => act.search(false), cost));
  }
  if (a === "signin") {
    parts.push(el("b", "", `Claude is not signed in to ${name}`), el("p", "", `Sign in once in Claude’s connector settings. Then you can search ${name} here.`), press("Open connector settings", act.signIn));
  }
  if (a === "failed") {
    const f = failText(p, answerOf(p, q)!);
    parts.push(el("b", "", f.head), el("p", "", f.rest));
    if (!out) parts.push(press("Try again", () => act.search(!!answerOf(p, q)?.wide), cost));
  }
  if (a === "none") {
    const got = answerOf(p, q)!;
    parts.push(el("b", "", got.more ? `Found nothing for “${q}”` : `${p === "slack" && !got.wide ? "Slack’s public channels have" : `${name} has`} nothing for “${q}”`), el("p", "", [`Searched in ${secsText(got.ms)}`, got.cost === null ? "" : `used ${centsText(got.cost)}`].filter(Boolean).join(" · ")), el("p", "", got.more ? MORE : p === "slack" ? "Every word has to be in the message. from:name, in:channel and after:2026-12-01 narrow it." : "Change the words to search again."));
    if (canWiden(p, q)) parts.push(press(SLACK_WIDE, () => act.search(true), cost));
  }
  if (a === "out" && out) {
    const one = el("div", "at-step");
    const two = el("div", "at-step");
    const bar = el("i");
    const track = el("div", "at-bar");
    track.append(bar);
    const row = el("div", "at-ask-do");
    const first = estimate(out.warm);
    row.append(pressButton("Stop", "esc", act.halt, "quiet"), el("span", "", out.warm ? `About ${first.secs} seconds` : `Claude has to start first, so about ${first.secs} seconds`));
    parts.push(one, two, track, row);
    return { parts, ticks: { one, two, bar } };
  }
  return { parts, ticks: null };
}

/** Show how far the search that is out is. */
export function tick(t: Ticks | null): void {
  const out = outNow();
  if (!out || !t) return;
  const ms = performance.now() - out.from;
  const step = (into: HTMLElement, state: "done" | "now" | "next", text: string, t: string) => {
    into.className = `at-step ${state}`;
    into.replaceChildren(el("i"), el("span", "", text), el("small", "", t));
  };
  const { called } = out;
  step(t.one, called ? "done" : "now", called ? "Claude is ready" : out.warm ? "Claude is getting ready" : "Starting Claude", secsText(called || ms));
  step(t.two, called ? "now" : "next", `Searching ${ONLINE[out.place]} for “${out.q}”`, called ? secsText(Math.max(0, ms - called)) : "");
  t.bar.style.width = `${Math.min(95, (ms / (estimate(out.warm).secs * 1000)) * 90)}%`;
}

/** What a screen reader hears of the pane: not its clock. */
export const saysAsk = (a: Ask, p: Online, pane: HTMLElement): string =>
  a === "out" ? `Searching ${ONLINE[p]}` : [...pane.children].filter((e) => /^(?:B|P)$/.test(e.tagName)).map((e) => e.textContent).join(". ");
