// The phone's app (plan phone-access): one page at a time under a row of
// tabs. Where the person is lives in the address (#ws/<id>), so Android's
// back leaves a page as it does everywhere. The board stays built beneath
// the others and keeps its scroll, its focus and what was typed.
import { agoWords } from "./phone_board_model";
import { PhoneBoard } from "./phone_board";
import { button, el, icon, say, type Icon } from "./phone_dom";
import { NewWorkspace } from "./newws";
import "./newws.css";
import type { PhoneLink } from "./phone_ipc";
import { PhoneMore, placed } from "./phone_more";
import { PhonePage, PhonePlan, pages, placeOf, type Target } from "./phone_pages";
import { phoneTransport } from "./phone_chat_transport";
import { PhoneWorkspace } from "./phone_workspace";

/** A connection that is back within this is not worth a banner. */
const GRACE_MS = 1500;
/** How long a step back may take before the next is tried. */
const STEP_MS = 250;
/** The workspace a place in the address belongs to: ws/<id>, plan/<id>/…,
 *  page/<id>/…. A page opened from none has NONE there. */
const NONE = "-";
const wsOf = (at: string): string => decodeURIComponent(/^(?:ws|plan|page)\/([^/]+)/.exec(at)?.[1] ?? "").replace(/^-$/, "");

/** Back within this, the phone opens on the workspace it was left in. */
const RETURN_MS = 5 * 60_000;
const LAST = "regatta.phone.last";

const TABS: { at: string; name: string; icon: Icon }[] = [
  { at: "", name: "Dock", icon: "dock" },
  { at: "bosun", name: "Bosun", icon: "bosun" },
  { at: "lookout", name: "Lookout", icon: "lookout" },
  { at: "more", name: "More", icon: "more" },
];

export async function openApp(root: HTMLElement, link: PhoneLink, news: string): Promise<void> {
  // The app's controls at their size for a finger (density.ts).
  document.documentElement.dataset.density = "touch";
  const board = new PhoneBoard(), work = new PhoneWorkspace(board), plan = new PhonePlan(board), page = new PhonePage(board), more = new PhoneMore(), form = new NewWorkspace();
  const main = el("main", "pages"), tabs = el("nav", "tabs");
  tabs.setAttribute("aria-label", "Pages");

  // What the app does on the Mac's own screen, done on this one.
  Object.assign(link.here, {
    open_url: ({ url }: { url: string }) => phoneTransport.follow(url),
    copy_text: ({ text }: { text: string }) => navigator.clipboard.writeText(text),
    notify_looking: () => null,
    notify_review_looking: () => null,
  });

  // ---- the Mac is away ----
  const off = el("div", "gone"), offText = el("span"), why = el("div");
  let away = false, trying = false;
  const tell = () => {
    off.hidden = !away;
    if (away) say(offText, trying ? "Trying again." : `It may be asleep, or this phone left its network.${board.has ? ` This is ${agoWords(Date.now() - link.heardAt)}.` : ""}`);
    board.offline(away);
    work.offline(away);
    plan.offline(away);
    more.offline(away);
  };
  why.append(el("b", "", "Can't reach your Mac"), offText);
  off.append(why, button("again", "Try again", () => {
    trying = true;
    tell();
    setTimeout(() => {
      trying = false;
      tell();
    }, 1200);
    link.poke();
  }));
  off.setAttribute("role", "status");
  off.hidden = true;
  setInterval(tell, 15_000);

  // ---- where the person is ----
  const marks = TABS.map((t) => {
    const b = button("", "", () => go(t.at));
    b.append(icon(t.icon), el("span", "", t.name));
    tabs.append(b);
    return { b, at: t.at };
  });
  const dock = marks[0].b, count = el("i", "n");
  count.hidden = true;
  dock.append(count);
  board.onNeed = (n) => {
    count.hidden = !n;
    say(count, String(n));
    dock.setAttribute("aria-label", n ? `Dock, ${n} need${n === 1 ? "s" : ""} you` : "Dock");
  };
  const here = () => location.hash.slice(1);
  /** `over`: in place of this one, so back still leads to the board. */
  const go = (to: string, over = false) => {
    if (to === here()) return;
    if (!over) return void (location.hash = to);
    history.replaceState(history.state, "", `#${to}`);
    const was = deep;
    route();
    if (to) deep = was;
  };
  // By history, so Android's own back is not left one page behind; a page
  // that was opened first has nothing to go back to.
  let deep = 0;
  const back = () => {
    const was = here();
    if (deep === 0) return go(/^(plan|page)\//.test(was) && wsOf(was) ? `ws/${wsOf(was)}` : /^more\/|\/one$/.test(was) ? was.replace(/\/[^/]+$/, "") : "", true);
    history.back();
    // A page moved about in its frame, and each of its moves is a step of the
    // same history: go on until this place is left.
    if (!was.startsWith("page/")) return;
    let left = 40;
    const t = setInterval(() => (here() !== was || !left-- ? clearInterval(t) : history.back()), STEP_MS);
  };
  board.go = work.go = plan.go = more.go = go;
  work.back = plan.back = page.back = more.back = back;
  // At the door, as a phone the Mac removed.
  more.onOut = () => {
    history.replaceState(null, "", location.pathname + location.search);
    location.reload();
  };
  page.follow = (url) => void phoneTransport.follow(url);
  pages.open = (t) => {
    go(placeOf(wsOf(here()) || NONE, t));
  };
  board.onDraw = () => {
    work.draw();
    plan.draw();
    page.draw();
  };
  form.onMade = (ws) => {
    made = true;
    go(`ws/${ws}`, true);
  };
  form.onClose = () => setTimeout(() => {
    // Made: its workspace has taken the form's place.
    if (!made && here() === "new") back();
    made = false;
  });
  let made = false;
  const keep = () => {
    const ws = wsOf(here());
    if (ws) localStorage.setItem(LAST, JSON.stringify({ ws, at: Date.now() }));
    else localStorage.removeItem(LAST);
  };
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && keep());
  let left: Element | null = null, top = 0, at: string | null = null;
  const scroller = board.el.querySelector(".scroll")!;
  const route = () => {
    const to = here(), was = at;
    if (to === was) return;
    // Every place but the board is one step from it.
    deep = to === "" || was === null ? 0 : 1;
    if (was === "") {
      left = document.activeElement;
      top = scroller.scrollTop;
    }
    at = to;
    const tab = to === "" ? "" : placed(to) ? to.split("/")[0] : null;
    for (const m of marks) m.at === tab ? m.b.setAttribute("aria-current", "page") : m.b.removeAttribute("aria-current");
    const [kind, , ...rest] = to.split("/"), of = wsOf(to), ws = kind === "ws" && of;
    const slug = kind === "plan" && of ? rest[0] : "";
    let shown: Target | null = null;
    if (kind === "page" && rest.length === 3) {
      const [k, title, path] = rest.map(decodeURIComponent);
      shown = { kind: k as Target["kind"], title, path };
    }
    // The form lies over the board.
    board.el.hidden = to !== "" && to !== "new";
    work.el.hidden = !ws;
    slug ? main.append(plan.el) : plan.el.remove();
    shown ? main.append(page.el) : page.el.remove();
    const extra = placed(to);
    more.el.hidden = !extra;
    tabs.hidden = to !== "" && !extra?.tab;
    keep();
    page.leave();
    plan.leave();
    if (!extra) more.leave();
    if (ws) return work.open(ws, wsOf(was ?? "") === ws);
    work.leave();
    if (slug) return plan.show(of, slug);
    if (shown) return page.show(of, shown);
    if (to === "new") return void form.open();
    form.close();
    if (to === "") {
      scroller.scrollTop = top;
      if (was !== null) ((left?.isConnected && board.el.contains(left) ? left : board.el.querySelector("h1")) as HTMLElement).focus({ preventScroll: true });
      return;
    }
    if (extra) return void more.open(to);
    go("", true);
  };
  window.addEventListener("hashchange", route);

  main.append(board.el, work.el, more.el);
  root.append(off, main, tabs);
  root.hidden = false;
  if (news) board.say(news);
  await board.start();
  let grace: ReturnType<typeof setTimeout> | undefined;
  link.watch((s) => {
    clearTimeout(grace);
    if (s === "on") {
      if (link.pages) pages.origin = `${location.protocol}//${location.hostname}:${link.pages}`;
      page.arrived();
      away = trying = false;
      tell();
      void board.load();
    } else if (!away) {
      grace = setTimeout(() => {
        away = true;
        tell();
      }, GRACE_MS);
    }
  });
  const last = JSON.parse(localStorage.getItem(LAST) ?? "null") as { ws: string; at: number } | null;
  if (!here() && last && Date.now() - last.at < RETURN_MS) {
    // The board first, so back leads to it.
    route();
    go(`ws/${last.ws}`);
  } else route();
}
