// The app's other pages on the phone (plan phone-access): the Bosun, Lookout,
// Radar, Voyages, Connections and Doctor are the app's own views, made when
// first opened and kept. Where the Mac shows a list beside what is picked in
// it, the phone shows one of the two at a time: `data-at` on the view says
// which, phone.css hides the other, and the address keeps it, so back leads
// from the item to its list. Usage is a page of the Mac's (phone_pages.ts).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BosunPane } from "./bosun";
import { setOpeners } from "./openers";
import { phoneTransport } from "./phone_chat_transport";
import { button, el, icon, say as put, sheet } from "./phone_dom";
import { leads, pages, type Target } from "./phone_pages";
import type { Row as Kept } from "./wake";
import { PhoneTerminal } from "./phone_terminal";
import { outlineOf, phoneChat } from "./phone_workspace";
import { say } from "./tuck";
import type { ChatView } from "./chat";
import type { Place, SyncSession } from "./voyages_model";

type Name = "bosun" | "lookout" | "radar" | "voyages" | "connections" | "doctor";
/** One of the app's views, as this page shows it. */
type View = {
  root: HTMLElement;
  /** Its tools: in the window's top bar on the Mac, over the view here. */
  tools?: HTMLElement;
  show(on: boolean): void;
  /** What in its list opens an item, and how the item's page is called. */
  opens?: string;
  one?: string;
  /** Whether an item is open, when only the view knows. */
  has?: () => boolean;
  offline?: (away: boolean) => void;
  /** Its list shows again. */
  back?: () => void;
};

const TITLES: Record<Name, string> = { bosun: "Bosun", lookout: "Lookout", radar: "Radar", voyages: "Voyages", connections: "Connections", doctor: "Doctor" };
const LIST: { name: Name | "usage" | "phone"; title: string; about: string }[] = [
  { name: "radar", title: "Radar", about: "Who else is working on the same files" },
  { name: "voyages", title: "Voyages", about: "Your projects and what was made for them" },
  { name: "connections", title: "Connections", about: "Notion, Google Drive and your tickets" },
  { name: "usage", title: "Usage", about: "Your limits, and what has been spent" },
  { name: "doctor", title: "Doctor", about: "What is broken, and how to fix it" },
  { name: "phone", title: "This phone", about: "Its name, and how to unpair it" },
];
const PLACE = /^(bosun|lookout|more(?:\/(radar|voyages|connections|doctor|phone))?)(?:\/(answers))?(?:\/(one))?$/;

/** Whether an address is one of these pages, and whether the row of tabs
 *  shows with it: only at a tab's own page. */
export function placed(at: string): { tab: boolean } | null {
  return PLACE.test(at) ? { tab: ["bosun", "bosun/answers", "lookout", "more"].includes(at) } : null;
}

setOpeners({
  follow: (url) => phoneTransport.follow(url),
  openFile: (path) => phoneTransport.follow(`file://${path.split("/").map(encodeURIComponent).join("/")}`),
  openPage: (path, title) => phoneTransport.openPage(path, title),
  async openFramed(d, from) {
    const { url } = d as { url?: unknown };
    if (from !== pages.origin || typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
    const u = new URL(url);
    if (u.origin === pages.origin) await phoneTransport.openPage(u.pathname + u.search + u.hash, "");
    else await phoneTransport.follow(url);
    return true;
  },
  pages: async () => ({ origin: pages.origin || null, up: !!pages.origin, reason: "your Mac can't be reached" }),
  mac: false,
});

/** The Bosun's own chat or terminal, on the phone. */
class PhonePane implements BosunPane {
  readonly el = el("div", "body");
  private readonly term = new PhoneTerminal();
  private view: ChatView | null = null;
  private cwd = "";
  onTrouble: (bad: boolean) => void = () => {};
  onNote: (m: string) => void = () => {};
  onHandover: (command?: string) => void = () => {};

  show(surface: string, chat?: { cwd: string }): void {
    if (!chat) {
      this.view?.stop();
      this.put(this.term.el);
      return this.term.show(surface);
    }
    this.term.stop();
    this.cwd = chat.cwd;
    if (!this.view) {
      this.view = phoneChat(() => this.cwd);
      this.view.onTerminal = (c) => this.onHandover(c);
    }
    this.put(this.view.el);
    this.view.show(surface, chat.cwd);
  }
  private put(v: HTMLElement): void {
    if (v.parentElement !== this.el) this.el.replaceChildren(v);
  }
  stop(): void {
    this.view?.stop();
    this.term.stop();
  }
  offline(away: boolean): void {
    this.term.offline(away);
  }
  draft(text: string): void {
    this.view?.draft(text);
  }
  // A phone's keyboard comes up when the person taps the box, not before.
  focus(): void {}
  agentState(): void {}
}

export class PhoneMore {
  readonly el = el("section", "page more");
  private readonly title = el("h1");
  private readonly top = el("header", "top");
  /** Lookout's form for a new review, folded until it is wanted. */
  private readonly add = button("ic", "", () => this.adding(this.add.getAttribute("aria-expanded") !== "true"));
  /** The Bosun's few actions, by name: one of them restarts it. */
  private readonly acts = button("ic", "", () => this.bosunActs());
  private readonly back1 = button("ic", "", () => this.back());
  private readonly parts = el("div", "parts");
  private readonly picks: [string, HTMLButtonElement][] = [];
  private readonly tools = el("div", "view-tools");
  private readonly body = el("div", "body");
  private readonly views = new Map<Name, Promise<View>>();
  /** The view on the page, made already. */
  private shown: View | null = null;
  private at = "";
  private away = false;
  go: (to: string, over?: boolean) => void = () => {};
  back: () => void = () => {};
  /** This phone unpaired itself. */
  onOut: () => void = () => {};

  constructor() {
    this.back1.append(icon("back"));
    this.back1.setAttribute("aria-label", "Back");
    this.title.tabIndex = -1;
    this.parts.setAttribute("role", "group");
    this.parts.setAttribute("aria-label", "Show");
    for (const [at, label] of [["bosun", "Chat"], ["bosun/answers", "Answers"]]) {
      const b = button("", label, () => this.go(at, true));
      this.picks.push([at, b]);
      this.parts.append(b);
    }
    this.add.append(icon("plus"));
    this.add.setAttribute("aria-label", "New review");
    this.add.hidden = true;
    this.acts.append(icon("dots"));
    this.acts.setAttribute("aria-label", "Bosun actions");
    this.acts.hidden = true;
    this.top.append(this.back1, this.title, this.parts, this.add, this.acts);
    this.el.append(this.top, this.tools, this.body);
    // The app's own pages ask for one another this way (main.ts).
    window.addEventListener("seamux:bosun-asked", () => void this.to("bosun", "bosun").then((v) => (v as BosunPage).asked()));
    window.addEventListener("seamux:review-in-lookout", (e) => this.lookout((e as CustomEvent<{ id?: string }>).detail?.id, (v, id) => v.focus(id, "")));
    window.addEventListener("seamux:pr-open", (e) => {
      const d = (e as CustomEvent<{ cwd: string; url: string; stage?: "merge" }>).detail;
      this.lookout(d?.url, (v, url) => v.focusPr(d.cwd ?? "", url, d.stage));
    });
    window.addEventListener("seamux:land-open", (e) => {
      const d = (e as CustomEvent<{ cwd: string; merge: string }>).detail;
      this.lookout(d?.merge, (v, merge) => v.focusLanding(d.cwd ?? "", merge));
    });
    window.addEventListener("seamux:go-workspace", (e) => {
      const ws = (e as CustomEvent<{ ws?: string }>).detail?.ws;
      if (ws) this.go(`ws/${ws}`);
    });
  }

  /** Show the page at `at` (see PLACE). */
  async open(at: string): Promise<void> {
    const m = PLACE.exec(at)!, was = this.at, name = (m[1].startsWith("more") ? m[2] : m[1]) as Name | "phone" | undefined;
    this.at = at;
    const one = !!m[4];
    this.add.hidden = at !== "lookout";
    this.acts.hidden = at !== "bosun";
    // These two views' tools are short: they share the title's row.
    const beside = name === "bosun" || name === "lookout";
    if (beside) this.title.after(this.tools);
    else this.top.after(this.tools);
    this.top.dataset.of = name ?? "";
    this.back1.hidden = !!placed(at)?.tab;
    this.parts.hidden = m[1] !== "bosun" || one;
    for (const [p, b] of this.picks) b.setAttribute("aria-pressed", String(p === at));
    put(this.title, name ? (name === "phone" ? "This phone" : TITLES[name]) : "More");
    if (!name || name === "phone") {
      this.swap(null);
      this.body.replaceChildren(name ? this.phone() : this.menu());
      return this.title.focus({ preventScroll: true });
    }
    const known = this.shown && this.shown === (await this.views.get(name));
    if (!known) {
      this.swap(null);
      this.body.replaceChildren(el("p", "calm", "Loading…"));
    }
    let v: View;
    try {
      v = await this.view(name);
    } catch (e) {
      this.views.delete(name);
      if (this.at === at) this.body.replaceChildren(el("p", "calm", `This page did not load: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    if (this.at !== at) return;
    // Nothing is picked in a view that was only just made.
    if (one && v.has && !v.has()) return this.go(at.slice(0, -"/one".length), true);
    v.root.dataset.at = one ? "one" : at === "bosun" ? "chat" : "list";
    if (this.shown !== v) {
      this.swap(v);
      this.body.replaceChildren(v.root);
      if (v.tools) this.tools.append(v.tools);
      v.offline?.(this.away);
      v.show(true);
    }
    if (was.endsWith("/one") && !one) v.back?.();
    this.tools.hidden = !v.tools || (name === "bosun" && at !== "bosun") || (name === "lookout" && !one);
    if (one && v.one) put(this.title, (name === "voyages" && v.root.querySelector(".vy-title")?.textContent) || v.one);
    this.title.focus({ preventScroll: true });
  }

  /** Lookout's form for a new review, there or folded away. */
  private adding(on: boolean): void {
    this.add.setAttribute("aria-expanded", String(on));
    this.shown?.root.classList.toggle("adding", on);
    if (on) this.shown?.root.querySelector<HTMLElement>(".r-form .r-input")?.focus();
  }

  /** The Bosun's switch to chat or terminal, with what it does. */
  private bosunActs(): void {
    const b = this.tools.querySelector<HTMLButtonElement>(".bosun-view");
    if (!b) return;
    sheet("Bosun", (into, close) => {
      const act = button("act", "", () => {
        close();
        b.click();
      });
      // The button has no words until the Bosun's state is known.
      const known = !!b.textContent;
      act.append(el("b", "", b.textContent || "Switch to chat or terminal"), el("span", "", !known ? "Still asking your Mac how the Bosun runs" : b.disabled ? b.title : "Its Claude restarts, on the same conversation"));
      act.disabled = this.away || !known || b.disabled;
      into.append(act);
      const outline = outlineOf(this.body);
      if (!outline) return;
      const go = button("act", "", () => {
        close();
        outline.click();
      });
      go.append(el("b", "", "Outline"), el("span", "", "Go to a place in this chat"));
      into.append(go);
    });
  }

  leave(): void {
    this.at = "";
    this.swap(null);
  }

  offline(away: boolean): void {
    this.away = away;
    this.shown?.offline?.(away);
    for (const b of this.body.querySelectorAll<HTMLButtonElement>(".unpair")) b.disabled = away;
  }

  /** The view that shows stops its timers when another takes its place. */
  private swap(v: View | null): void {
    if (this.shown === v) return;
    this.shown?.show(false);
    this.shown = v;
    this.tools.replaceChildren();
    this.tools.hidden = true;
  }

  private view(name: Name): Promise<View> {
    let v = this.views.get(name);
    if (!v) {
      this.views.set(name, (v = this.make(name)));
      void v.then((made) => {
        if (!made.opens) return;
        // After the view's own: it has picked the item by then.
        made.root.addEventListener("click", (e) => {
          const b = (e.target as Element).closest?.(made.opens!);
          if (b && made.root.dataset.at === "list" && (!made.has || made.has())) this.go(`${this.at}/one`);
        });
      }, () => {});
    }
    return v;
  }

  /** Go to a view's page, and its view once it shows. */
  private async to(name: Name, at: string): Promise<View> {
    const v = await this.view(name);
    this.go(at);
    return v;
  }

  private lookout(what: string | undefined, run: (v: import("./review").ReviewView, what: string) => Promise<void>): void {
    if (what) void this.view("lookout").then(async (v) => {
      await run((v as LookoutPage).view, what);
      this.go("lookout/one");
    }, (e) => say(String(e), undefined, true));
  }

  private async make(name: Name): Promise<View> {
    const root = el("section", "panel app-view");
    root.id = name === "lookout" ? "review" : name;
    switch (name) {
      case "radar": {
        const [{ RadarView }] = await Promise.all([import("./radar"), import("./radar.css"), import("./bosun.css")]);
        const v = new RadarView(root);
        v.onJump = (ws) => this.go(`ws/${ws}`);
        return { root, tools: v.deck, show: (on) => v.setShown(on) };
      }
      case "doctor": {
        const [{ DoctorView }] = await Promise.all([import("./doctor"), import("./doctor.css"), import("./reclaim.css")]);
        const v = new DoctorView(root);
        return { root, show: (on) => void (on && v.shown()) };
      }
      case "connections": {
        const [{ ConnectionsView }] = await Promise.all([import("./connections"), import("./connections.css")]);
        const v = new ConnectionsView(root);
        const page: ConnectionsPage = { root, opens: ".cn-item", one: "Connection", view: v, show: (on) => void (on && v.shown()) };
        return page;
      }
      case "voyages": return this.voyages(root);
      case "lookout": {
        const [{ ReviewView }] = await Promise.all([import("./review"), import("./review.css"), import("./navbar.css"), import("./bosun.css")]);
        // The list beside an open review is the Mac's way: here it has a page.
        localStorage.setItem("seamux.lookout.list", "folded");
        const v = new ReviewView(root);
        root.classList.add("panel", "app-view"); // it names its root itself
        await v.begin();
        const page: LookoutPage = { root, tools: v.head, opens: ".r-item", one: "Review", view: v, has: () => root.classList.contains("folded"), show: (on) => v.setShown(on) };
        return page;
      }
      case "bosun": {
        const [{ BosunView }] = await Promise.all([import("./bosun"), import("./bosun.css")]);
        const pane = new PhonePane(), v = new BosunView(root, el("div"), pane, () => null);
        v.onRead = () => this.at === "bosun/answers/one" && this.go("bosun", true);
        const page: BosunPage = {
          root, tools: v.tabHead, opens: ".bosun-card-main", one: "Answer",
          has: () => !root.querySelector<HTMLElement>(".bosun-reader")!.hidden,
          show(on) {
            v.setShown(on);
            if (!on) pane.stop();
          },
          offline: (away) => pane.offline(away),
          back: () => v.closeReader(false),
          asked: () => v.afterAsk(),
        };
        return page;
      }
    }
  }

  private async voyages(root: HTMLElement): Promise<View> {
    const [{ VoyagesView }] = await Promise.all([import("./voyages"), import("./voyages.css")]);
    const v = new VoyagesView(root);
    v.onOpenPage = (p) => pages.open({ kind: "page", path: p.path, title: p.title });
    v.onOpenWeb = (url) => void phoneTransport.follow(url);
    v.onOpenItem = (it, sub) => {
      const to: Target | "web" | null = sub ? null : leads({ ...it, id: it.row_id!, state: it.gone ? "gone" : "" } as unknown as Kept);
      if (to === "web") window.open(it.url, "_blank", "noopener,noreferrer");
      else if (to) pages.open(to);
      else say("That opens on your Mac only.");
      return true;
    };
    v.onNotionSetup = () => void this.view("connections").then((c) => {
      (c as ConnectionsPage).view.choose("notion");
      this.go("more/connections/one");
    });
    // An open voyage's name is the page's title.
    new MutationObserver(() => {
      if (this.at === "more/voyages/one") put(this.title, root.querySelector(".vy-title")?.textContent || "Voyage");
    }).observe(root, { childList: true, subtree: true });
    // Its two sync sessions, as main.ts follows them.
    const follow = async (place: Place, event: string, cmd: string) => {
      const read = async () => {
        const s = await invoke<SyncSession>(cmd).catch(() => null);
        if (s) v.setSession(s, place);
      };
      await listen(event, () => void read());
      await read();
    };
    void follow("claude", "voyage:session", "voyage_session_state");
    void follow("notion", "voyage:notion", "notion_session_state");
    return { root, opens: ".vy-v, .vy-new", one: "Voyage", show: (on) => v.setShown(on) };
  }

  private menu(): HTMLElement {
    const box = el("div", "scroll");
    for (const p of LIST) {
      const b = button("pg", "", () => (p.name === "usage" ? pages.open({ kind: "page", path: "/usage", title: "Usage" }) : this.go(`more/${p.name}`)));
      const words = el("div");
      words.append(el("b", "", p.title), el("span", "", p.about));
      b.append(words, icon("right", 18));
      box.append(b);
    }
    return box;
  }

  /** This phone: what the Mac calls it, since when, and the way out. */
  private phone(): HTMLElement {
    const box = el("div", "scroll this-phone"), name = el("h2", "", "This phone"), about = el("p", "plan-about", "Asking your Mac…"), note = el("p", "note");
    note.setAttribute("role", "status");
    void fetch("/api/me", { cache: "no-store" }).then((r) => r.json()).then((me: { name: string; pairedAt: number | null }) => {
      put(name, me.name || "This phone");
      put(about, me.pairedAt ? `Paired on ${new Date(me.pairedAt * 1000).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}` : "Paired");
    }, () => put(about, "Your Mac can't be reached."));
    let sure = false;
    const out = button("act unpair", "", () => {
      if (!sure) {
        sure = true;
        put(words, "Unpair this phone for good?");
        put(what, "To come back it must pair again at your Mac.");
        return;
      }
      out.disabled = true;
      void fetch("/api/unpair", { method: "POST" }).then(async (r) => {
        // Out already when the Mac says so too.
        if (!r.ok && r.status !== 401) throw new Error(((await r.json()) as { error?: string }).error);
        this.onOut();
      }).catch((e: unknown) => {
        out.disabled = this.away;
        put(note, `It may still be paired: ${e instanceof Error ? e.message : String(e)}`);
      });
    });
    const words = el("b", "", "Unpair this phone"), what = el("span", "", "It loses access at once. You can also remove it on your Mac.");
    out.append(words, what);
    out.disabled = this.away;
    box.append(name, about, out, note, el("p", "plan-about", "To take the certificate off this phone as well, open Android's settings and look for user certificates."));
    return box;
  }
}

type ConnectionsPage = View & { view: import("./connections").ConnectionsView };
type LookoutPage = View & { view: import("./review").ReviewView };
type BosunPage = View & { asked: () => void };
