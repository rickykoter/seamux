// The demo world the app runs against: repo "shop", five workspaces,
// Sam Rivera at the keyboard. Nothing here reads a real session, plan or path.
//
// Shared by mock.js (in the page: every Tauri command's answer) and board.mjs
// (in Node: the Dock's board, built from crew/board with this cast).

export const HOME = "/home/demo";
export const REPO = `${HOME}/code/shop`;
export const TREES = `${HOME}/code/shop.worktrees`;
export const GH = "demo-shop/shop";
export const USER = "Sam Rivera";

/** The subagent the chat pane's opening turn ran (the chat fixture
 *  subagent.events.jsonl, its task id as mock.js numbers it for turn 1):
 *  a row on coupons-ui's card, and its transcript page on the stand-in
 *  intent server (vite.config.mjs). */
export const CHAT_AGENT = {
  session: "00000000-0000-4000-8000-000000000001",
  id: "ad8f0ab5bab474a5d-t1",
  label: "Run echo from-sub",
  model: "claude-haiku-5-5",
};

/** The five workspaces, in the Dock's order. */
export const WORKSPACES = [
  {
    key: "checkout",
    id: "A1C3E5F7-0B2D-4F61-8A93-5C7E9B1D3F01",
    ref: "workspace:1",
    title: "checkout-flow",
    color: "#dfa000",
    branch: "sam/checkout-flow",
    surface: "5A0E1C77-63B2-4D0B-9E1A-0C3D5E7F9A11",
    agent: "claude",
    state: "needs_input",
    sinceMin: 4,
    plan: { slug: "checkout-errors", title: "Clear errors for bad coupon codes", phase: "working", done: 1, total: 4, n: 2, open: true },
  },
  {
    key: "api",
    id: "B2D4F6A8-1C3E-4A72-9B04-6D8FA2C4E502",
    ref: "workspace:2",
    title: "coupons-api",
    color: "#7fbbb3",
    branch: "sam/coupons-api",
    surface: "6B1F2D88-74C3-4E1C-8F2B-1D4E6F8A0B22",
    agent: "claude",
    state: "working",
    sinceMin: 7,
    plan: { slug: "demo-coupons", title: "Take coupon codes at checkout", phase: "working", done: 1, total: 3, n: 2, open: true },
    // A second pane: the test watcher beside Claude.
    shell: { surface: "6B1F2D88-74C3-4E1C-8F2B-1D4E6F8A0B23", label: "npm test", running: "npm test -- --watch" },
  },
  {
    key: "ui",
    id: "C3E5A7B9-2D4F-4B83-8C15-7E9AB3D5F603",
    ref: "workspace:3",
    title: "coupons-ui",
    color: "#d699b6",
    branch: "sam/coupons-ui",
    surface: "7C2A3E99-85D4-4F2D-9A3C-2E5F7A9B1C33",
    agent: "claude",
    state: "working",
    sinceMin: 2,
    plan: { slug: "coupons-ui", title: "Coupon field on the checkout form", phase: "working", done: 0, total: 2, n: 1, open: true },
    // A chat pane beside Claude's terminal: Claude headless, drawn as a feed.
    chat: { surface: "7C2A3E99-85D4-4F2D-9A3C-2E5F7A9B1C34" },
  },
  {
    key: "search",
    id: "D4F6B8CA-3E5A-4C94-9D26-8FABC4E6A704",
    ref: "workspace:4",
    title: "search-index",
    color: "#83c092",
    branch: "sam/search-index",
    surface: "8D3B4FAA-96E5-4A3E-8B4D-3F6A8B0C2D44",
    agent: "claude",
    state: "idle",
    sinceMin: 41,
    plan: { slug: "search-index", title: "Reindex search when a product is renamed", phase: "done", done: 3, total: 3, n: 0, open: false },
    pr: 41,
  },
  {
    key: "docs",
    id: "E5A7C9DB-4F6B-4DA5-8E37-9ABCD5F7B805",
    ref: "workspace:5",
    title: "docs-copy",
    color: "#e69875",
    branch: "sam/docs-copy",
    surface: "9E4C5ABB-A7F6-4B4F-9C5E-4A7B9C1D3E55",
    agent: "claude",
    state: "idle",
    sinceMin: 25,
    plan: { slug: "docs-copy", title: "Coupon codes in the help pages", phase: "done", done: 1, total: 1, n: 0, open: false },
    pr: 45,
  },
];

export const byKey = Object.fromEntries(WORKSPACES.map((w) => [w.key, w]));
export const treeOf = (w) => `${TREES}/${w.title}`;

/** The demo's voyages (plan voyages), as the Voyages tab reads them. Items
 *  name the Wake rows mock.js numbers; a feed names a workspace by key, and
 *  brings that workspace's plans, reviews, charts and artifacts. `removed`
 *  rows a feed brought and the person took out stay out. `kept` is an item
 *  whose row is gone: it shows from its snapshot. */
export const VOYAGES = [
  {
    slug: "coupon-codes",
    title: "Coupon codes at checkout",
    about: "Taking coupon codes at checkout, from the API to the error copy.",
    createdMin: 120,
    feeds: [{ kind: "session", key: "api", min: 118 }],
    hand: [{ row: 8, source: "wake", min: 50 }],
    removed: [24],
    kept: [{
      kind: "artifact", key: "api", min: 100, source: "chat",
      title: "How checkout takes a coupon code", locator: "https://claude.ai/public/artifacts/demo-coupon-explainer",
    }],
  },
  {
    slug: "search-reindex",
    title: "Search reindex",
    about: "",
    createdMin: 60 * 21,
    feeds: [{ kind: "workspace", key: "search", min: 60 * 21 }],
    hand: [],
    removed: [],
    kept: [],
  },
];

/** The question checkout-flow's agent is waiting on. */
export const QUESTION = {
  question: "Should expired codes return 422 or 400?",
  header: "Expired codes",
  multiSelect: false,
  options: [
    { label: "422 Unprocessable Entity", description: "The body parsed; the code just can't be applied. The form shows \"expired\" under the field." },
    { label: "400 Bad Request", description: "The same status as any malformed body. The client can't tell expired from garbage." },
  ],
};

/** The command bash-guard holds in the coupons-ui pane, measured before it
 *  refused it (guard_measure.sh's effect). The pane's banner (mock.js
 *  pane_held) and the board's card (boardCast) both draw it, and a card's
 *  run or copy names it by its time, so the time is fixed here: the board
 *  runs in its own process, with its own clock. */
export const HELD_UI = {
  reason: "git checkout/restore -- (discards uncommitted changes)",
  command: "git checkout -- .",
  at: 1764424800000,
  effect: {
    summary: "discard uncommitted changes in 2 files",
    lines: [" M src/checkout/form.html", " M src/checkout/route.js"],
    more: 0,
    note: "2 files changed, 9 insertions(+), 1 deletion(-). Uncommitted changes are not in git, so nothing brings them back.",
  },
};

/** The merge bash-guard holds in the docs-copy pane, with Claude idle at its
 *  prompt. Fixed in time for the same reason as HELD_UI. */
export const HELD_DOCS = {
  reason: "gh pr merge",
  command: "gh pr merge 45 --squash",
  at: 1764424860000,
};

/** The board's cast (crew/board render.js rows), keyed by workspace id so a
 *  click selects that workspace in the app. */
export function boardCast(nowSec) {
  const [c, a, u, s, d] = WORKSPACES;
  const sig = (t, col, h, act) => (act ? { t, c: col, h, a: act } : { t, c: col, h });
  const row = (o) => ({ said: "", chips: [], meta: "", frac: null, ...o });
  return {
    rows: [
      row({
        id: c.id, kind: "attend", name: c.title, badge: "asked you", ref: c.ref, slug: c.plan.slug,
        said: "Should expired codes return 422 or 400? The {{plan}} leaves it open.",
        frac: 0.25, branch: c.branch, dirty: true, cost: 1.84, chips: ["jump"], meta: "1/4 increments", color: c.color,
      }),
      row({
        id: a.id, kind: "running", name: a.title, badge: "working", ref: a.ref, slug: a.plan.slug,
        said: "{{Apply the coupon at checkout}} in progress.", frac: 1 / 3, branch: a.branch, dirty: true,
        cost: 3.1, chips: ["diff", "jump"], meta: "1/3 increments", color: a.color,
        family: "demo-coupons", famrole: "parent", famtier: "running", famkid: false,
        signals: [sig("● lookout", "#F5A524", "A lookout review of this branch is running")],
      }),
      // bash-guard holds a command in this pane, mid-turn: the card needs you
      // (as rank.rs ranks a held record) and carries the held row with what
      // the command would have done.
      row({
        id: u.id, kind: "attend", name: u.title, badge: "held", ref: u.ref, slug: u.plan.slug,
        said: `bash-guard held a command: {{${HELD_UI.reason}}}.`, frac: 0, branch: u.branch, dirty: true, cost: 0.92,
        chips: ["run held", "copy held", "dismiss held", "jump"], meta: "0/2 increments", color: u.color,
        family: "demo-coupons", famrole: "child", famtier: "attend", famkid: true,
        held: { pane: u.surface, at: HELD_UI.at, reason: HELD_UI.reason, kind: "run", command: HELD_UI.command,
          clipped: false, lines: 1, run: true, chat: true, effect: HELD_UI.effect },
        // Its terminal and its chat pane; under the chat, the subagent its
        // opening turn ran, finished a few minutes ago (chat turns).
        panes: [
          { surface: u.surface, kind: "claude", state: "working", since: 0 },
          { surface: u.chat.surface, kind: "claude", state: "idle", since: nowSec * 1000 - 4 * 60_000 },
        ],
        agents: [{
          id: CHAT_AGENT.id, kind: "agent", surface: u.chat.surface, session: CHAT_AGENT.session, state: "done",
          label: CHAT_AGENT.label, model: CHAT_AGENT.model, start: nowSec * 1000 - 6 * 60_000, end: nowSec * 1000 - 5 * 60_000,
        }],
      }),
      row({
        id: s.id, kind: "done", name: s.title, badge: "merged", ref: s.ref, slug: s.plan.slug,
        said: "Merged. The worktree can be reclaimed.", frac: 1, branch: s.branch, pr: `#${s.pr}`, cost: 2.37,
        chips: ["reclaim", "jump"], meta: "3/3 increments", color: s.color,
      }),
      // Its merge is held for the person, Claude idle at its prompt: the
      // card needs you, as coupons-ui's does, not a quiet idle row.
      row({
        id: d.id, kind: "attend", name: d.title, badge: "held", ref: d.ref, slug: d.plan.slug,
        said: `bash-guard held a command: {{${HELD_DOCS.reason}}}.`, frac: 1, branch: d.branch, pr: `#${d.pr}`, cost: 0.41,
        chips: ["run held", "copy held", "dismiss held", "jump"], meta: "1/1 increments", color: d.color,
        held: { pane: d.surface, at: HELD_DOCS.at, reason: HELD_DOCS.reason, kind: "run", command: HELD_DOCS.command,
          clipped: false, lines: 1, run: true, chat: true, effect: null },
      }),
    ],
    quiet: "",
    src: "demo",
    stamp: new Date(nowSec * 1000).toTimeString().slice(0, 8),
    stale: false,
    notes: [
      { at: nowSec * 1000 - 120000, ws: byKey.checkout.id, pane: "", kind: "waiting", title: "checkout-flow · needs you",
        body: "Capture the coupon at checkout or at order?", shown: true, why: "", source: "app" },
      { at: nowSec * 1000 - 540000, ws: byKey.api.id, pane: "", kind: "finished", title: "coupons-api · done",
        body: "Finished its turn · changes to review", shown: false, why: "on screen", source: "app" },
      { at: nowSec * 1000 - 1500000, ws: byKey.search.id, pane: "", kind: "finished", title: "search-index · done",
        body: "Finished its turn · nothing new to review", shown: true, why: "", source: "app" },
    ],
  };
}
