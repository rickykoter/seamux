// A workspace's pages on the phone (plan phone-access, ADR 0165): the list of
// them, a plan's steps with its Go, and one page at a time, full screen, from
// the Mac's pages port. That port is another origin, so a page there cannot
// reach the app; it is heard only when the message is its own.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { goOf } from "./phone_board_model";
import { GoBar, type PhoneBoard } from "./phone_board";
import { arrange, button, el, icon, say as put } from "./phone_dom";
import { mediaOf } from "./wakeview";
import type { Row as Kept } from "./wake";
import { say } from "./tuck";

/** A page to show: a path on the pages port. A visual is a session's own
 *  HTML, and gets no origin; a picture or video is drawn by itself. */
export type Target = { kind: "page" | "visual" | "image" | "video"; path: string; title: string };

/** The pages port's origin, once the Mac said it, and how to show a page. */
export const pages: { origin: string; open: (t: Target) => void } = { origin: "", open: () => {} };

export const pageUrl = (path: string): string => pages.origin + path;

/** Where a page is in the phone's address. */
export const placeOf = (ws: string, t: Target): string => ["page", ws, t.kind, t.title || " ", t.path].map(encodeURIComponent).join("/");

type Now = { ws: string; kind: string; path: string; label: string; state: string; waiting: boolean };
type Check = { id: string; name: string; status: string };
type Plan = { slug: string; title: string; phase: string; increments: { n: number; title: string; status: string; checks: Check[] }[]; quiz: unknown[] };

const KINDS: Record<string, string> = { plan: "Plan", review: "Review", ask: "Question" };
/** The workspace's older pages and files, at most this many. */
const EARLIER = 30;
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a plan's page in the Mac's list opens here: its steps, or for the
 *  alignment check the page itself. */
const slugOf = (path: string): string | null => /^\/plan\/([\w-]+)$/.exec(path)?.[1] ?? null;

/** Where a kept row leads on the phone, or null when nowhere. */
export function leads(r: Kept): Target | "web" | null {
  if (r.kind === "chart") {
    const [room, id] = r.locator.split("/");
    return room && id ? { kind: "page", path: `/room/${room}/#${id}`, title: r.title } : null;
  }
  if (["plan", "review", "ask"].includes(r.kind)) return r.locator ? { kind: "page", path: `/${r.kind}/${r.locator}`, title: r.title || r.locator } : null;
  const media = r.path && r.state !== "gone" && !["commit", "artifact"].includes(r.kind) ? mediaOf(r.path) : null;
  if (media === "image" || media === "video") return { kind: media, path: `/kept/${r.id}`, title: r.title };
  if (media === "html" || (r.path && r.state !== "gone" && /\.(md|markdown)$/i.test(r.path))) return { kind: "visual", path: `/kept/${r.id}`, title: r.title };
  return /^https:\/\//.test(r.url) ? "web" : null;
}
const WORDS: Record<string, string> = { chart: "Chart", artifact: "Artifact", pr: "Pull request", issue: "Issue", commit: "Commit", image: "Picture", video: "Video", plan: "Plan", review: "Review", ask: "Question" };

/** A row that opens something. */
class Item {
  readonly el = el("button", "pg");
  private readonly name = el("b");
  private readonly about = el("span");
  press: () => void = () => {};
  constructor() {
    const words = el("div");
    words.append(this.name, this.about);
    this.el.type = "button";
    this.el.append(words, icon("right", 18));
    this.el.addEventListener("click", () => this.press());
  }
  set(name: string, about: string, waits: boolean, press: () => void): HTMLElement {
    put(this.name, name);
    put(this.about, about);
    this.about.classList.toggle("waits", waits);
    this.press = press;
    return this.el;
  }
}

/** The Pages part of a workspace. */
export class PagesList {
  readonly el = el("div", "scroll pages-list");
  private readonly nowBox = el("div");
  private readonly oldHead = el("h2", "sec", "Earlier");
  private readonly oldBox = el("div");
  private readonly note = el("p", "note");
  private readonly items = new Map<string, Item>();
  private now: Now[] = [];
  private kept: Kept[] = [];
  private ws = "";
  private dir = "";
  private away = false;
  /** Whose rows `kept` holds. */
  private keptOf = "";
  /** Read again at the next show: the list was not on the page since. */
  private stale = true;
  private readonly diffing = new Set<string>();
  go: (to: string) => void = () => {};

  constructor() {
    this.note.setAttribute("role", "status");
    this.el.append(this.note, this.nowBox, this.oldHead, this.oldBox);
    void listen<{ pages?: Now[] }>("views:frame", (e) => this.heard(e.payload.pages ?? []));
  }

  private heard(now: Now[]): void {
    this.now = now;
    this.draw();
  }

  show(ws: string, dir: string, away: boolean): void {
    const other = this.stale || ws !== this.ws || dir !== this.dir || (this.away && !away);
    [this.ws, this.dir, this.away, this.stale] = [ws, dir, away, false];
    if (other) {
      if (!away) void this.load();
      put(this.note, "");
    }
    this.draw();
  }

  leave(): void {
    this.stale = true;
  }

  private async load(): Promise<void> {
    const { ws, dir } = this;
    try {
      const [v, w] = await Promise.all([invoke<{ pages?: Now[] }>("views_frame"), dir ? invoke<{ ws: string; rows: Kept[] }>("wake_data", { ws: dir, q: "", dirs: [] }) : { ws: "", rows: [] }]);
      if (ws !== this.ws || dir !== this.dir) return;
      // The answer names the folder as the rows do: a pane may be in it by a link.
      this.kept = w.rows.filter((r) => r.ws === w.ws);
      this.keptOf = ws;
      this.heard(v.pages ?? []);
    } catch (e) {
      if (ws === this.ws && dir === this.dir) put(this.note, `The list may not be whole: ${why(e)}`);
    }
  }

  private open(t: Target): void {
    const slug = t.kind === "page" ? slugOf(t.path) : null;
    this.go(slug ? `plan/${encodeURIComponent(this.ws)}/${slug}` : placeOf(this.ws, t));
  }

  private item(key: string): Item {
    let i = this.items.get(key);
    if (!i) this.items.set(key, (i = new Item()));
    return i;
  }

  private draw(): void {
    const now = this.now.filter((p) => p.ws === this.ws && KINDS[p.kind]);
    arrange(this.nowBox, [
      ...now.map((p) => this.item(p.path).set(KINDS[p.kind], [p.label, p.state].filter(Boolean).join(", "), p.waiting, () => this.open({ kind: "page", path: p.path, title: p.label }))),
      this.item("diff").set("Diff", this.diffing.has(this.ws) ? "Your Mac is reading the changes…" : "What this branch changes, as a review", false, () => void this.diff()),
    ]);
    const had = new Set(now.map((p) => p.path));
    const old = (this.keptOf === this.ws ? this.kept : []).flatMap((r) => {
      const to = leads(r);
      return to && (to === "web" || !had.has(to.path)) ? [{ r, to }] : [];
    }).slice(0, EARLIER);
    this.oldHead.hidden = !old.length;
    arrange(this.oldBox, old.map(({ r, to }) =>
      this.item(`row ${r.id}`).set(r.title || r.locator, WORDS[r.kind] ?? "File", false, () => (to === "web" ? void window.open(r.url, "_blank", "noopener,noreferrer") : this.open(to)))));
    for (const b of this.el.querySelectorAll("button")) b.disabled = this.away;
  }

  private async diff(): Promise<void> {
    const ws = this.ws;
    if (this.diffing.has(ws)) return;
    this.diffing.add(ws);
    put(this.note, "");
    this.draw();
    try {
      const id = await invoke<string>("board_diff", { ws });
      // The person may have gone elsewhere meanwhile.
      if (ws === this.ws && this.el.isConnected && this.el.getClientRects().length) this.open({ kind: "page", path: `/review/${id}`, title: "Diff" });
    } catch (e) {
      if (ws === this.ws) put(this.note, `The diff did not open: ${why(e)}`);
    } finally {
      this.diffing.delete(ws);
      this.draw();
    }
  }
}

function header(back: () => void): { top: HTMLElement; set: (color: string, name: string, about: string) => void; title: HTMLElement } {
  const top = el("header", "top"), b = button("ic", "", back), flag = el("i", "flag"), h = el("h1"), name = el("b"), about = el("span"), words = el("span", "nm-w");
  b.append(icon("back"));
  b.setAttribute("aria-label", "Back");
  h.tabIndex = -1;
  words.append(name, about);
  h.className = "nm";
  h.append(flag, words);
  top.append(b, h);
  return {
    top, title: h,
    set(color, n, a) {
      flag.style.setProperty("--w", color || "var(--role-edge)");
      put(name, n);
      put(about, a);
    },
  };
}

/** How an increment stands, in a few words, and the colour it has. */
function stands(i: Plan["increments"][number], ready: boolean): [string, string] {
  switch (i.status) {
    case "done": return ["done", "done"];
    case "working": case "authorized": return ["working", "running"];
    case "blocked": return ["blocked: its checks failed", "wilt"];
    default: return ready ? ["ready to start", "attend"] : ["not started", "quiet"];
  }
}

function checksOf(cs: Check[]): string {
  if (!cs.length) return "No checks";
  const bad = cs.filter((c) => c.status === "fail").length, ok = cs.filter((c) => c.status === "pass").length;
  return `${cs.length} check${cs.length === 1 ? "" : "s"}${bad ? `, ${bad} failed` : ok ? `, ${ok} passed` : ""}`;
}
const CHECK: Record<string, string> = { pass: "passed", fail: "failed", running: "running", pending: "not run yet" };

/** A plan in the phone's own layout: its steps, their checks, and its Go. */
export class PhonePlan {
  readonly el = el("section", "page plan");
  private readonly head = header(() => this.back());
  private readonly title = el("h2");
  private readonly about = el("p", "plan-about");
  private readonly steps = el("ol", "steps");
  private readonly note = el("p", "note");
  private readonly whole = button("txt", "Open the whole plan", () => this.slug && this.go(placeOf(this.ws, { kind: "page", path: this.wants ? `/plan/${this.slug}.review.html` : `/plan/${this.slug}`, title: this.slug })));
  private readonly bar: GoBar;
  private readonly open = new Set<number>();
  private plan: Plan | null = null;
  private ws = "";
  private slug = "";
  private wants = false;
  private away = false;
  private reads = 0;
  private drawn = "";
  go: (to: string) => void = () => {};
  back: () => void = () => {};

  constructor(private readonly board: PhoneBoard) {
    this.bar = new GoBar(board);
    this.note.setAttribute("role", "status");
    const box = el("div", "scroll");
    box.append(this.title, this.about, this.steps, this.note, this.whole);
    this.el.append(this.head.top, box, this.bar.el);
    // The Mac tells of a plan's changes with its views.
    void listen("views:frame", () => this.slug && !this.away && void this.read());
  }

  show(ws: string, slug: string): void {
    [this.ws, this.slug, this.plan, this.drawn] = [ws, slug, null, ""];
    this.open.clear();
    put(this.note, "");
    this.draw();
    void this.read();
    this.head.title.focus({ preventScroll: true });
  }

  leave(): void {
    this.slug = "";
  }

  offline(away: boolean): void {
    const back = this.away && !away;
    this.away = away;
    if (this.slug) this.draw();
    if (this.slug && back) void this.read();
  }

  private async read(): Promise<void> {
    const slug = this.slug, n = ++this.reads;
    try {
      const p = await invoke<Plan>("flow_plan", { slug });
      if (slug !== this.slug || n !== this.reads) return;
      this.plan = p;
      put(this.note, "");
    } catch (e) {
      if (slug !== this.slug || n !== this.reads) return;
      put(this.note, `Your Mac could not read this plan: ${why(e)}`);
    }
    this.draw();
  }

  draw(): void {
    if (!this.slug) return;
    const r = this.board.row(this.ws), p = this.plan;
    this.head.set(r?.color ?? "", r?.name ?? "Closed workspace", "Plan");
    // The Go is the workspace's, and only for the plan it is about.
    const mine = r && (!r.slug || r.slug === this.slug) ? r : null, ready = mine?.kind === "attend" ? Number(goOf(mine)) : 0;
    this.bar.draw(mine, this.away);
    put(this.title, p?.title ?? this.slug);
    this.steps.hidden = !p;
    const done = p?.increments.filter((i) => i.status === "done").length ?? 0;
    this.wants = p?.phase === "review" && p.quiz.length > 0;
    put(this.about, !p ? (this.note.textContent ? "" : "Asking your Mac…") : this.wants ? "It waits for your alignment check. Answer it on the whole plan." : `${done} of ${p.increments.length} done`);
    put(this.whole, this.wants ? "Open the alignment check" : "Open the whole plan");
    this.whole.disabled = this.away;
    const now = JSON.stringify([p?.increments, ready]);
    if (now === this.drawn || !p) return;
    this.drawn = now;
    const at = this.steps.contains(document.activeElement) ? document.activeElement!.closest("li")?.dataset.n : "";
    this.steps.replaceChildren(...p.increments.map((i) => {
      const li = el("li"), [words, kind] = stands(i, i.n === ready), st = el("span", "st", words), more = el("details"), sum = el("summary"), both = el("div"), list = el("ul");
      li.dataset.n = String(i.n);
      st.dataset.kind = kind;
      for (const c of i.checks) {
        const x = el("li"), s = el("span", "st", CHECK[c.status] ?? c.status);
        s.dataset.kind = c.status === "fail" ? "wilt" : c.status === "pass" ? "done" : "quiet";
        x.append(el("span", "", c.name), s);
        list.append(x);
      }
      // Its name, then how it stands; its checks are behind both.
      const under = el("div", "under");
      under.append(st);
      if (i.checks.length) under.append(el("span", "", checksOf(i.checks)));
      both.append(el("b", "", `${i.n}. ${i.title}`), under);
      sum.append(both);
      more.append(sum, list);
      more.open = this.open.has(i.n);
      more.addEventListener("toggle", () => (more.open ? this.open.add(i.n) : this.open.delete(i.n)));
      li.append(i.checks.length ? more : both);
      return li;
    }));
    if (at) this.steps.querySelector<HTMLElement>(`li[data-n="${at}"] summary`)?.focus({ preventScroll: true });
  }
}

/** One page of the Mac's, full screen. */
export class PhonePage {
  readonly el = el("section", "page framed");
  private readonly head = header(() => this.back());
  private readonly body = el("div", "body");
  private ws = "";
  private at: Target | null = null;
  back: () => void = () => {};
  /** A link in the page to somewhere that is not a page here. */
  follow: (url: string) => void = () => {};

  constructor(private readonly board: PhoneBoard) {
    const again = button("ic", "", () => this.load());
    again.append(icon("again"));
    again.setAttribute("aria-label", "Load the page again");
    this.head.top.append(again);
    this.el.append(this.head.top, this.body);
    window.addEventListener("message", (e) => this.hear(e));
  }

  /** What the page asks of whoever frames it (crew-board's nav.js). */
  private hear(e: MessageEvent): void {
    const f = this.body.querySelector("iframe");
    if (!f || !pages.origin || e.origin !== pages.origin || e.source !== f.contentWindow || this.at?.kind !== "page") return;
    const m = e.data as { seamux?: string; url?: unknown; load?: unknown } | null;
    // Its links to other pages come here from now on.
    if (m?.seamux === "at" && m.load) f.contentWindow!.postMessage({ seamux: "tabs" }, pages.origin);
    if (m?.seamux !== "open" || typeof m.url !== "string") return;
    let u: URL;
    try {
      u = new URL(m.url);
    } catch {
      return;
    }
    if (u.origin === pages.origin) pages.open({ kind: "page", path: u.pathname + u.search + u.hash, title: titleOf(u.pathname) });
    else if (/^https?:$/.test(u.protocol)) this.follow(u.href);
    else say("That link opens on your Mac only.");
  }

  show(ws: string, t: Target): void {
    [this.ws, this.at] = [ws, t];
    this.draw();
    this.load();
    this.head.title.focus({ preventScroll: true });
  }

  /** The Mac named the pages' port: a page that waited for it loads. */
  arrived(): void {
    if (this.at && !this.body.querySelector("iframe, img, video")) this.load();
  }

  leave(): void {
    this.at = null;
    // Its scripts and its streams end with it.
    this.body.replaceChildren();
  }

  draw(): void {
    if (!this.at) return;
    const r = this.board.row(this.ws);
    const title = this.at.title.trim() || titleOf(this.at.path), name = r?.name ?? "";
    // A plan is often named as its workspace is: say what the page is, not the name twice.
    this.head.set(r?.color ?? "", title === name ? KINDS[this.at.path.split("/")[1]] ?? title : title, name);
  }

  private load(): void {
    const t = this.at;
    if (!t) return;
    // A path only: never another host, whatever the address says.
    if (!/^\/[^/\\]/.test(t.path)) return this.body.replaceChildren(el("p", "calm", "This page can't be shown. Go back and open it again."));
    const wait = el("p", "calm", "Loading from your Mac…");
    // The app opened on this page: the Mac has yet to name the port (arrived).
    if (!pages.origin) return this.body.replaceChildren(wait);
    const url = pageUrl(t.path);
    const lost = () => put(wait, "It did not load. It may no longer be there, or your Mac can't be reached.");
    let v: HTMLElement;
    if (t.kind === "image") {
      const i = (v = el("img"));
      i.alt = t.title;
      i.onload = () => wait.remove();
      i.onerror = lost;
      i.src = url;
    } else if (t.kind === "video") {
      const m = (v = el("video"));
      m.controls = m.playsInline = true;
      m.onloadedmetadata = () => wait.remove();
      m.onerror = lost;
      m.src = url;
    } else {
      const f = (v = el("iframe"));
      f.title = t.title.trim() || titleOf(t.path);
      if (t.kind === "visual") f.setAttribute("sandbox", "allow-scripts");
      f.setAttribute("referrerpolicy", "no-referrer");
      f.onload = () => wait.remove();
      f.src = url;
    }
    this.body.replaceChildren(wait, v);
  }
}

/** A page's title from its path: the plan, the review, the run. */
export function titleOf(path: string): string {
  const s = path.split(/[?#]/)[0].split("/").map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  });
  return s[1] === "room" ? "Charts" : s[1] === "runs" ? "Background work" : (s[1] === "agent" || s[1] === "run") && s[3] ? `${s[1]} ${s[3]}` : s[2] || "Page";
}
