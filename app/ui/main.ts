// First: the chat's transport is the app's before any chat module runs (plan chat-share).
import "./chat_transport_app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { DEFAULT_TAB, Tabs } from "./tabs";
import "./everforest.css";
import { DockView } from "./dock";
import "./dock.css";
import "./tray.css";
import "./newws.css";
import "./reclaim.css";
import "./wake.css";
import "./navbar.css";
import { ReviewView } from "./review";
import "./review.css";
import { RadarView } from "./radar";
import "./radar.css";
import { DoctorView } from "./doctor";
import "./doctor.css";
import { ConnectionsView } from "./connections";
import "./connections.css";
import { BosunView } from "./bosun";
import { BosunSide } from "./bosun_side";
import { TermSlot } from "./native";
import { setAside } from "./sheet";
import { setOpeners, type Pages } from "./openers";
import { follow, openFile, openFramed, openPage } from "./panelinks";
import { VoyagesView } from "./voyages";
import { SESSION_OFF, tabNote, type Place, type SyncSession } from "./voyages_model";
import "./voyages.css";
import "./bosun.css";
import { Palette } from "./palette";
import { appearanceButton } from "./appearance";
import { densityButton } from "./density";
import { phoneButton } from "./phone_setup";
import { KeysSheet } from "./keys";
import { onShown } from "./seen";

// Light, dark or the system's, and the density, before anything draws; their
// buttons sit just before the connection line, the density's first. The
// phone's is before them (phone_setup.ts).
document.getElementById("conn")!.before(phoneButton(), densityButton(), appearanceButton());

// The shape of `backend_status` in crates/seamux-app/src/main.rs.
type Workspace = { id: string; ref: string; title: string };
type Status =
  | { state: "connected"; backend: string; workspaces: Workspace[] }
  | { state: "failed"; kind: string; message: string };

const why: Record<string, string> = {
  app: "The app couldn't run its backend check.",
  backend: "The app's backend isn't available.",
};

function show(s: Status): void {
  const conn = document.getElementById("conn")!;
  if (s.state === "failed") {
    conn.className = "bad";
    conn.textContent = "backend unavailable";
    conn.title = `${why[s.kind] ?? why.backend} (${s.message})`;
    return;
  }
  const n = s.workspaces.length;
  conn.className = "good";
  conn.title = `The app's own ${s.backend} sessions`;
  conn.textContent = `${s.backend} · ${n} workspace${n === 1 ? "" : "s"}`;
}

setOpeners({ follow, openFile, openFramed, openPage, pages: () => invoke<Pages>("intent_server"), mac: true });

const dockEl = document.getElementById("dock")!;
const dockView = new DockView(dockEl);
const reviewEl = document.getElementById("review")!;
const reviewView = new ReviewView(reviewEl);
const radarEl = document.getElementById("radar")!;
const radarView = new RadarView(radarEl);
const doctorEl = document.getElementById("doctor")!;
const doctorView = new DoctorView(doctorEl);
const connectionsEl = document.getElementById("connections")!;
const connectionsView = new ConnectionsView(connectionsEl);
const voyagesEl = document.getElementById("voyages")!;
const voyagesView = new VoyagesView(voyagesEl);
// The Bosun: its ⌘5 tab, and the ⌘B drop-down it lays over the stage.
const bosunEl = document.getElementById("bosun")!;
const bosunView = new BosunView(bosunEl, document.getElementById("stage")!, new TermSlot({ workflow: false }), (focus, shown) => {
  const side = new BosunSide(focus);
  setAside(() => (shown() ? side : null));
  return side;
});
// One deck: each page's own header (its title, state and tools) sits in the
// window's top bar, after the tabs; index.html shows the one whose panel is up.
document.getElementById("deck")!.append(reviewView.head, radarView.deck, bosunView.tabHead);

const tabs = new Tabs(
  document.getElementById("strip")!,
  document.getElementById("stage")!,
  new Map([
    ["dock", dockEl],
    ["voyages", voyagesEl],
    ["review", reviewEl],
    ["radar", radarEl],
    ["connections", connectionsEl],
    ["doctor", doctorEl],
    ["bosun", bosunEl],
  ]),
);
tabs.onSelect = (id) => {
  if (id === "dock") dockView.shown();
  voyagesView.setShown(id === "voyages");
  reviewView.setShown(id === "review");
  radarView.setShown(id === "radar");
  if (id === "connections") connectionsView.shown();
  if (id === "doctor") doctorView.shown();
  bosunView.setShown(id === "bosun");
  if (id === "bosun") bosunView.focusMain();
  focusMain(id);
  // The focus log (focus_log.rs) names the tab each loss happened on.
  void invoke("focus_tab", { tab: id }).catch(() => {});
};

/** Each view's main area, which takes the keys when its tab is selected. */
const mains: Record<string, { focusMain(): boolean }> = { dock: dockView, voyages: voyagesView, review: reviewView, radar: radarView, connections: connectionsView, doctor: doctorView };
let focusGen = 0;
/** Keys to the selected tab's main area: now, or once the view has drawn it
 *  (Doctor and Lookout draw after a scan, the Dock's terminal after it
 *  attaches), for up to 3 s. A later select, or focus the person or a caller
 *  put anywhere but the tab strip, ends the wait: they win. */
function focusMain(id: string): void {
  const view = mains[id];
  if (!view) return;
  const gen = ++focusGen;
  const until = performance.now() + 3000;
  // Free: nowhere, on the strip, or on something the switch just hid (the
  // last tab's button, under ⌘1…⌘4).
  const free = () => {
    const a = document.activeElement;
    return !a || a === document.body || !!a.closest("#strip, .tuck-chip") || a.getClientRects().length === 0;
  };
  const attempt = () => {
    if (gen !== focusGen || tabs.current !== id || !free() || view.focusMain()) return;
    if (performance.now() < until) window.setTimeout(attempt, 100);
  };
  attempt();
}
// Session search (palette.ts): ⌘K, ⌥⇧Space from any app, or the Tucked chip
// at the end of the strip. Choosing a session shows it in the Dock.
const palette = new Palette();
// Search sits with the window's own tools on the right, apart from the pages.
document.getElementById("density")!.before(palette.chip);
palette.onJump = (ws, pane) => {
  tabs.select("dock");
  dockView.jump(ws, pane);
};
// A voyage's item opens where its Wake row would: the Dock's side column.
voyagesView.onOpenPage = (p) => {
  tabs.select("dock");
  dockView.openPage(p);
};
voyagesView.onOpenWeb = (url, dir) => {
  tabs.select("dock");
  dockView.openWeb(url, dir);
};
radarView.onJump = (ws, pane) => {
  tabs.select("dock");
  dockView.jump(ws, pane);
};
// The drop-down's Answers button: the Bosun's own tab (which puts the drop-down away).
bosunView.onAnswers = () => tabs.select("bosun");
tabs.select(DEFAULT_TAB);

// Every summon (the hotkey, the tray) lands on the Dock view.
void listen("app:summoned", () => tabs.select(DEFAULT_TAB));

// Window activity state ("active" | "inactive" | "hidden") from the host shell
// (shell.rs in Tauri, or a native Swift NSPanel host): pauses CSS animations
// and drops GPU surfaces whenever the window is hidden or behind another app.
let hostState: "active" | "inactive" | "hidden" | null = null;
const setAppState = (state: "active" | "inactive" | "hidden") => {
  if (document.documentElement.dataset.appState === state) return;
  document.documentElement.dataset.appState = state;
  window.dispatchEvent(new CustomEvent("seamux:app-activity", { detail: state }));
};
const syncAppState = () => {
  if (document.hidden || hostState === "hidden") setAppState("hidden");
  else if (hostState !== null) setAppState(hostState);
  else setAppState(document.hasFocus() ? "active" : "inactive");
};
syncAppState();
void listen<string>("app:activity", (e) => {
  if (e.payload === "active" || e.payload === "inactive" || e.payload === "hidden") {
    hostState = e.payload;
    syncAppState();
  }
});
document.addEventListener("visibilitychange", syncAppState);
window.addEventListener("focus", () => {
  if (hostState === null) syncAppState();
});
window.addEventListener("blur", () => {
  if (hostState !== null || document.activeElement?.tagName === "IFRAME") return;
  syncAppState();
});

// A click on a notification (crates/seamux-app/src/notify_app.rs) lands on
// its pane in the Dock.
// A seamux://focus link (ADR 0086) arrives the same way; one that launched
// the app came before this listened, so it is taken once listening starts.
// A link that arrives while listening comes both ways (open_link emits and
// keeps it): handling the event takes the kept one too, so it jumps once.
void listen<{ ws: string; pane: string }>("notify:jump", (e) => {
  tabs.select("dock");
  dockView.jump(e.payload.ws, e.payload.pane);
  void invoke("notify_take_link").catch(() => null);
}).then(async () => {
  const link = await invoke<{ ws: string; pane: string } | null>("notify_take_link").catch(() => null);
  if (link?.ws) {
    tabs.select("dock");
    dockView.jump(link.ws, link.pane);
  }
});

// A click on a PR banner (crates/seamux-app/src/pr_watch.rs) lands on its
// review in the Lookout tab, on the comment or the checks it names.
void listen<{ review: string; item: string }>("notify:review", (e) => {
  tabs.select("review");
  void reviewView.focus(e.payload.review, e.payload.item);
});

// A click on a Bosun report's banner (crew_core::bosun::reports, through
// notify_app.rs) lands on that run's card, open in the Bosun tab's reading pane.
void listen<{ entry: string }>("notify:bosun", (e) => {
  tabs.select("bosun");
  // No entry: the Bosun itself waits on the person, so its prompt takes the focus.
  if (e.payload.entry) void bosunView.openEntry(e.payload.entry);
  else bosunView.showPrompt();
});

// A sync session moved, claude.ai's (voyage_app.rs) or Notion's
// (voyage_notion_app.rs): a sync that waits for the person opens its card on
// its voyage and puts a dot on the tab. The event says only that it moved;
// the state is read, so two events never cross.
const syncs: Record<Place, SyncSession> = { claude: SESSION_OFF, notion: SESSION_OFF };
const syncMoved = (place: Place, command: string) => async () => {
  const s = await invoke<SyncSession>(command).catch(() => null);
  if (!s) return;
  syncs[place] = s;
  voyagesView.setSession(s, place);
  tabs.mark("voyages", tabNote(syncs.claude, syncs.notion));
};
const claudeMoved = syncMoved("claude", "voyage_session_state");
const notionMoved = syncMoved("notion", "notion_session_state");
void listen("voyage:session", () => void claudeMoved()).then(claudeMoved);
void listen("voyage:notion", () => void notionMoved()).then(notionMoved);
voyagesView.onNotionSetup = () => {
  connectionsView.choose("notion");
  tabs.select("connections");
};

// A click on its banner lands on that voyage's card.
void listen<{ slug: string }>("notify:voyage", (e) => {
  voyagesView.openAsk(e.payload.slug);
  tabs.select("voyages");
});

// Ask the Bosun from Radar or Lookout (bosun_ask.ts) queued a question: the
// Bosun drops down so the answer can be watched.
window.addEventListener("seamux:bosun-asked", () => bosunView.afterAsk());

// A pane's link opens its page in the Dock's side column (sheet.ts
// dockSheet), except one followed in the Bosun, which opens beside it: with
// another view up, the Dock comes forward first.
// The Bosun's drop-down goes away first, so what opened is in view.
window.addEventListener("seamux:show-dock", () => {
  if (bosunView.isDown()) bosunView.setDrop(false);
  if (tabs.current !== "dock") tabs.select("dock");
});
// A session picked to look at in a chat's @ menu: its workspace.
window.addEventListener("seamux:go-workspace", (e) => {
  const ws = (e as CustomEvent<{ ws?: string }>).detail?.ws;
  if (!ws) return;
  tabs.select("dock");
  dockView.jump(ws, "");
});
// A review's two homes: from the Dock's side column to the Lookout tab.
window.addEventListener("seamux:review-in-lookout", (e) => {
  const id = (e as CustomEvent<{ id?: string }>).detail?.id;
  if (!id) return;
  tabs.select("review");
  void reviewView.focus(id, "");
});

// A review ⌘K found or started (palette_lookout.ts): the Lookout tab, on it.
window.addEventListener("seamux:lookout-open", (e) => {
  const key = (e as CustomEvent<{ key?: string }>).detail?.key ?? "";
  if (bosunView.isDown()) bosunView.setDrop(false);
  tabs.select("review");
  if (key.startsWith("job:")) void reviewView.focusJob(key.slice(4));
  else void reviewView.focus(key.replace(/^other:/, ""), "");
});

// A landing's log (a Dock card's chip): the change in the Lookout tab, at its
// Land stage.
window.addEventListener("seamux:land-open", (e) => {
  const d = (e as CustomEvent<{ cwd: string; merge: string }>).detail;
  tabs.select("review");
  void reviewView.focusLanding(d?.cwd ?? "", d?.merge ?? "");
});

// A pull request (the Wake's Lookout button on its card): the change in the
// Lookout tab, at the stage it has reached.
window.addEventListener("seamux:pr-open", (e) => {
  // stage: where to open it (a chat's Ship surface asks for Merge), else at
  // the stage the PR has reached.
  const d = (e as CustomEvent<{ cwd: string; url: string; stage?: "merge" }>).detail;
  if (!d?.url) return;
  tabs.select("review");
  void reviewView.focusPr(d.cwd ?? "", d.url, d.stage);
});

// ⌘. (a shell.rs shortcut, so it works in a framed page too): on to the next
// workspace that needs you.
void listen<string>("sheet:key", (e) => {
  // ⌘B: the Bosun drops down over this view, or goes away again.
  if (e.payload === "bosun") return bosunView.key(tabs.current);
  if (e.payload === "back" || e.payload === "forward") return travel(e.payload === "back" ? -1 : 1);
  if (e.payload !== "attention") return;
  tabs.select("dock");
  dockView.nextAttention();
});

// Back and forward (⌘[ and ⌘], or a mouse's side buttons) in the view shown:
// the Dock's side column or the Lookout tab, whichever has the history.
function travel(by: 1 | -1): void {
  if (bosunView.isDown()) return;
  if (tabs.current === "dock") dockView.travel(by);
  else if (tabs.current === "review") reviewView.travel(by);
}
document.addEventListener("mouseup", (e) => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  travel(e.button === 3 ? -1 : 1);
});
// The same buttons over a framed page (crew-board's inject/nav.js).
window.addEventListener("message", (e) => {
  const d = e.data as { seamux?: unknown; by?: unknown } | null;
  if (!d || typeof d !== "object" || d.seamux !== "travel" || (d.by !== 1 && d.by !== -1)) return;
  const f = [...document.querySelectorAll("iframe")].find((x) => x.contentWindow === e.source);
  if (f && f.getClientRects().length && e.origin === new URL(f.src, location.href).origin) travel(d.by);
});

// Every shortcut on one sheet: ? in the app's bars, ⌘/ anywhere (keys.ts).
new KeysSheet();

// The window's own red button hides it too (shell.rs turns a close into a hide).
const hide = () => void invoke("hide_overlay");
document.addEventListener("keydown", (e) => {
  // Not an Escape something below already took: the Dock's terminal catches
  // a second Esc in a row (native.ts, so Claude's Rewind does not open) and
  // only blurs, but xterm lets the key it declined go on up to here.
  // With the Bosun dropped down, Escape puts it away instead; ⇧Esc is the
  // Bosun's own (bosun.ts lets it through to its terminal), so it leaves both alone.
  if (e.key === "Escape" && !e.defaultPrevented) {
    if (bosunView.isDown()) {
      if (!e.shiftKey) bosunView.setDrop(false);
    } else hide();
  }
  // ⌘1…⌘5 pick the views (Dock, Voyages, Lookout, Radar, Bosun), then More's,
  // while focus is in the shell rather than a framed page.
  if (e.metaKey && e.key >= "1" && e.key <= "9") {
    tabs.selectIndex(Number(e.key) - 1);
    e.preventDefault();
  }

});

// The count moves as workspaces come and go: asked again on a timer and on
// each summon, not only at launch.
const refreshStatus = () =>
  invoke<Status>("backend_status").then(show, (e) => show({ state: "failed", kind: "app", message: String(e) }));
void refreshStatus();
// Told, not polled: the hub says when workspaces come or go (hub:reg), and
// the window coming back asks again.
void listen("hub:reg", () => void refreshStatus());
onShown(() => void refreshStatus());
void listen("app:summoned", () => void refreshStatus());
dockView.start().catch((e) => console.error("dock", e));
reviewView.begin().catch((e) => console.error("review", e));
palette.start().catch((e) => console.error("palette", e));
