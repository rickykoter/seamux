// The phone's app (plan phone-access): one page at a time under a row of
// tabs. Where the person is lives in the address (#ws/<id>), so Android's
// back leaves a page as it does everywhere. The board stays built beneath
// the others and keeps its scroll, its focus and what was typed.
import { agoWords } from "./phone_board_model";
import { PhoneBoard } from "./phone_board";
import { button, el, icon, say, type Icon } from "./phone_dom";
import type { PhoneLink } from "./phone_ipc";

/** A connection that is back within this is not worth a banner. */
const GRACE_MS = 1500;

const TABS: { at: string; name: string; icon: Icon }[] = [
  { at: "", name: "Dock", icon: "dock" },
  { at: "bosun", name: "Bosun", icon: "bosun" },
  { at: "lookout", name: "Lookout", icon: "lookout" },
  { at: "more", name: "More", icon: "more" },
];

export async function openApp(root: HTMLElement, link: PhoneLink, news: string): Promise<void> {
  const board = new PhoneBoard();
  const main = el("main", "pages"), other = el("section", "page"), tabs = el("nav", "tabs");
  tabs.setAttribute("aria-label", "Pages");

  // ---- the Mac is away ----
  const off = el("div", "off"), offText = el("span"), why = el("div");
  let away = false, trying = false;
  const tell = () => {
    off.hidden = !away;
    if (away) say(offText, trying ? "Trying again." : `It may be asleep, or this phone left its network.${board.has ? ` This is ${agoWords(Date.now() - link.heardAt)}.` : ""}`);
    board.offline(away);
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
  const go = (to: string) => {
    if (to !== location.hash.slice(1)) location.hash = to;
  };
  board.go = go;
  let left: Element | null = null, top = 0, at: string | null = null;
  const scroller = board.el.querySelector(".scroll")!;
  const route = () => {
    const to = location.hash.slice(1), was = at;
    if (to === was) return;
    if (was === "") {
      left = document.activeElement;
      top = scroller.scrollTop;
    }
    at = to;
    const tab = TABS.find((t) => t.at === to);
    for (const m of marks) m.at === to ? m.b.setAttribute("aria-current", "page") : m.b.removeAttribute("aria-current");
    board.el.hidden = to !== "";
    other.hidden = to === "";
    tabs.hidden = !tab;
    if (to === "") {
      scroller.scrollTop = top;
      if (was !== null) ((left?.isConnected && board.el.contains(left) ? left : board.el.querySelector("h1")) as HTMLElement).focus({ preventScroll: true });
      return;
    }
    const bar = el("header", "top"), h = el("h1", "", tab?.name ?? (to === "new" ? "New workspace" : board.nameOf(to.replace(/^ws\//, ""))));
    h.tabIndex = -1;
    if (!tab) {
      // Back by history, so Android's own back is not left one page behind;
      // a page opened from a link has nothing to go back to.
      const back = button("ic", "", () => (was === null ? go("") : history.back()));
      back.setAttribute("aria-label", "Back");
      back.append(icon("back"));
      bar.append(back);
    }
    bar.append(h);
    other.replaceChildren(bar, el("p", "calm", "This isn't on the phone yet. Use your Mac for it."));
    h.focus({ preventScroll: true });
  };
  window.addEventListener("hashchange", route);

  main.append(board.el, other);
  root.append(off, main, tabs);
  root.hidden = false;
  if (news) board.say(news);
  await board.start();
  let grace: ReturnType<typeof setTimeout> | undefined;
  link.watch((s) => {
    clearTimeout(grace);
    if (s === "on") {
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
  route();
}
