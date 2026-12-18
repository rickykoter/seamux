#!/usr/bin/env node
// touch_probe — the density setting and what each density gives, on the demo.
//
//   node docs/demo/app/touch_probe.mjs
//
// mock_probe.mjs runs it too (the demo-mock recipe). The app is driven in
// headless Chromium on the demo mock, the way a person's fingers reach it on
// a Mac through mactouch: as mouse and wheel input, never as touch events.
//
//   setting   the density button cycles auto, compact, comfortable, touch
//             and back, saves each pick (seamux.density, gone at Auto), and
//             a pick survives a reload
//   auto      Auto gives Touch while the window is on a display whose name
//             has the panel's (MP161), Comfortable elsewhere; ⌥-click makes
//             the display the window is on the panel
//   reach     the board's shadow host carries the density
//   baseline  at Comfortable the top bar and the Dock band measure what they
//             did before densities (the audit in the touch-density plan)
//   touch     at Touch the top bar's controls and the band's are 44px to a
//             finger
//   reveal    at Touch the board card's ⋯, Radar's Open, the Share chip and a
//             code block's Copy show with no pointer near them; at
//             Comfortable they wait for it, as before
//   menu      a right click on a board card (mactouch's long press) opens
//             its ⋯ menu instead of the system's, at any density
//   swipe     a sideways wheel stroke on a board card (the touch panel's
//             one-finger stroke) slides it; leftward past 64px opens its ⋯
//             menu, rightward opens its workspace, and a short or steep
//             stroke springs back and does nothing
//   grips     a wheel stroke along a Dock splitter resizes it, and a double
//             click puts it back, for the board's grip and the chat's
//   keys      Tab walks the top bar left to right and then the Dock's band,
//             with a ring at every stop; ? in the bar opens the keys sheet
//             and Esc puts it away; ? typed in the terminal or the search
//             field goes there; ⌘/ (shell.rs's "keys") opens it from
//             anywhere; ⇧F10 on a card opens its ⋯ menu
//   targets   at Touch every control in each demo view takes a finger in
//             44px each way, apart from what KNOWN lists; and the top bar
//             keeps to one line in a window 1100px wide
import { fileURLToPath } from "node:url";
import { startServer, launch, openApp } from "./shoot.mjs";

/** Comfortable's sizes, as the app measured before densities: [selector,
 *  width or null for any, height]. */
export const BASELINE = [
  ["body > header", null, 44],
  ["#strip .tab", null, 27],
  ["#appearance", 26, 26],
  ["#density", 26, 26],
  [".tuck-chip", null, 24],
  [".dock-band", null, 44],
  [".dock-fold:not([hidden])", 26, 26],
  [".dock-new", null, 26],
];

/** The controls Touch makes 44px, in the top bar and the Dock band. */
export const TOUCH = ["#strip .tab", "#appearance", "#density", ".tuck-chip", ".dock-fold:not([hidden])", ".dock-new"];
const TAP = 44;

const WAIT = 5000;

/** The demo views whose every control is measured at Touch (shoot.mjs's). */
export const TARGET_VIEWS = ["dock", "wake", "lookout", "bosun", "palette", "newws", "radar"];

/** Controls still under 44px at Touch, each "where/class" with why. It may
 *  only shrink: a listed control that measures 44px now fails, so delete it. */
export const KNOWN = {
  "app/dock-grip": "the Dock's splitter: a 24px grip (the plan's width; wider would cover the terminal's first columns) that also takes a one-finger stroke",
  "app/sheet-divider": "the chat's splitter: a 24px grip, as the Dock's",
  "app/radar-label": "a folder's name drawn on Radar's scope, packed among the others; the same folder is a 44px row in the list beside it",
};

/** What counts as a control. */
const CONTROLS = "button, a[href], [role=button], [role=tab], [role=menuitem], input:not([type=hidden]), select, summary, [tabindex]:not([tabindex='-1'])";

/** Every visible control in the page and in each shadow root, with the hit
 *  area a finger gets on it: how far left, right, up and down of its centre a
 *  press still lands on it (or on the label that holds it). */
export const targets = (page) =>
  page.evaluate((SEL) => {
    const out = [];
    const walk = (root, where) => {
      for (const el of root.querySelectorAll(SEL)) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (!r.width || !r.height || cs.visibility === "hidden" || cs.display === "none" || cs.pointerEvents === "none") continue;
        // Only a control wholly in the window: one cut by its edge measures
        // short however big it is (a finger can't reach past the window).
        if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue;
        if (el.closest("[inert], [aria-hidden=true]") || el.classList.contains("xterm-helper-textarea")) continue;
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const doc = el.getRootNode();
        const on = (x, y) => {
          const t = (doc.elementFromPoint ? doc : document).elementFromPoint(x, y);
          return !!t && (t === el || el.contains(t) || !!t.closest?.("label")?.contains(el));
        };
        if (!on(cx, cy)) continue; // under something else (a dialog, a menu): not reachable here
        const reach = (dx, dy) => { let n = 0; while (n < 40 && on(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
        const cls = String(el.className?.baseVal ?? el.className ?? "").split(" ").filter(Boolean)[0] || el.tagName.toLowerCase();
        const name = (el.getAttribute("aria-label") || el.title || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40);
        out.push({ key: `${where}/${cls}`, name, w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1 });
      }
      for (const el of root.querySelectorAll("*")) if (el.shadowRoot) walk(el.shadowRoot, "board");
    };
    walk(document, "app");
    return out;
  }, CONTROLS);

/** How strongly each hover-only action shows with the pointer away from it:
 *  the board card's ⋯, Radar's Open, the Share chip, a code block's Copy. */
async function reveals(page, url) {
  const got = {};
  await show(page, url, "dock");
  await page.mouse.move(700, 20); // the top bar: near none of them
  await page.waitForTimeout(200);
  // The demo's cards all carry verbs, and a ⋯ with verbs always shows; one
  // without (the app's Hide menu alone) is what waits for hover.
  got.tk = await page.evaluate(() => {
    const tk = document.querySelector(".dock-board-host")?.shadowRoot?.querySelector(".row .tk");
    if (!tk) return null;
    const had = tk.classList.contains("tkv");
    tk.classList.remove("tkv");
    const r = tk.getBoundingClientRect();
    const o = r.width ? Number(getComputedStyle(tk).opacity) : 0;
    if (had) tk.classList.add("tkv");
    return o;
  });
  got.share = await page.evaluate(() => {
    const c = document.querySelector(".share-chip:not([hidden])");
    return c ? Number(getComputedStyle(c).opacity) : null;
  });
  // No demo view shows a reply with code, so one is drawn the way chat.ts draws it.
  got.copy = await page.evaluate(() => {
    const box = document.createElement("div");
    box.className = "chat-code-box";
    box.style.position = "relative";
    box.innerHTML = '<pre class="chat-code"><code>npm test</code></pre><span class="chat-code-lang">sh</span><button class="chat-copy" type="button">Copy</button>';
    document.body.append(box);
    const o = Number(getComputedStyle(box.querySelector(".chat-copy")).opacity);
    box.remove();
    return o;
  });
  await show(page, url, "radar");
  await page.mouse.move(700, 20); // the top bar: near none of them
  await page.waitForTimeout(200);
  got.open = await page.evaluate(() => {
    const o = document.querySelector(".radar-open:not(.keep)");
    return o ? Number(getComputedStyle(o).opacity) : null;
  });
  return got;
}

/** Send a stroke to the card for workspace `id`: wheel events, each moving
 *  the wheel by [dx, dy] (the fingers go the other way), a frame apart.
 *  Resolves to the card's slide once the last has landed. */
const stroke = (page, id, steps) =>
  page.evaluate(async ([id, steps]) => {
    const root = document.querySelector(".dock-board-host").shadowRoot;
    const row = root.querySelector(`#rows .row[data-id="${id}"]`);
    const at = row.querySelector(":scope > .top .nm") ?? row;
    for (const [dx, dy] of steps) {
      at.dispatchEvent(new WheelEvent("wheel", { deltaX: dx, deltaY: dy, bubbles: true, cancelable: true, composed: true }));
      await new Promise((r) => requestAnimationFrame(r));
    }
    return row.style.transform;
  }, [id, steps]);

/** The card for workspace `id`: its menu open, its slide, and whether it is
 *  the workspace the Dock shows. */
const emit = (page, event, payload) =>
  page.evaluate(([event, payload]) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event, payload }), [event, payload]);

const card = (page, id) =>
  page.evaluate((id) => {
    const row = document.querySelector(".dock-board-host").shadowRoot.querySelector(`#rows .row[data-id="${id}"]`);
    return { open: row.classList.contains("tkopen"), slide: row.style.transform, here: row.classList.contains("appsel") };
  }, id);

/** Show a view as touch_probe measures it. */
async function show(page, url, view) {
  if (view === "radar") {
    await openApp(page, "dock", { url });
    await page.locator('#strip .tab[data-tab="radar"]').click();
    await page.locator(".radar-card .radar-name").first().waitFor({ timeout: WAIT });
    await page.waitForTimeout(600);
  } else await openApp(page, view, { url });
}

/** Measure every view at Touch: each control class under 44px, with its
 *  smallest hit area and the views it showed in. */
export async function measure(url, page) {
  const small = new Map();
  for (const view of TARGET_VIEWS) {
    await show(page, url, view);
    for (const t of await targets(page)) {
      if (t.w >= TAP && t.h >= TAP) continue;
      const e = small.get(t.key) ?? { n: 0, w: 99, h: 99, name: t.name, views: new Set() };
      e.n++; e.w = Math.min(e.w, t.w); e.h = Math.min(e.h, t.h); e.views.add(view);
      small.set(t.key, e);
    }
  }
  return small;
}

/** The root's density, the button's choice, the saved value and the board host's. */
const state = (page) =>
  page.evaluate(() => ({
    density: document.documentElement.dataset.density ?? null,
    choice: document.getElementById("density")?.dataset.choice ?? null,
    saved: localStorage.getItem("seamux.density"),
    panel: localStorage.getItem("seamux.density.panel"),
    board: document.querySelector(".dock-board-host")?.dataset.density ?? null,
  }));

const waitDensity = (page, d) =>
  page
    .waitForFunction((d) => document.documentElement.dataset.density === d, d, { timeout: WAIT })
    .then(() => true, () => false);

/** Each match's box, as [width, height]. */
const boxes = (page, sel) =>
  page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect();
    return [Math.round(r.width), Math.round(r.height)];
  }), sel);

/** The hit area a finger gets on each match: how far up, down, left and right
 *  of its centre a press still lands on it, as [width, height]. */
const hits = (page, sel) =>
  page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
    const reach = (dx, dy) => { let n = 0; while (n < 60 && on(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
    return [reach(-1, 0) + reach(1, 0) + 1, reach(0, -1) + reach(0, 1) + 1];
  }), sel);

async function load(page, url) {
  await page.goto(url);
  await page.locator("#conn.good").waitFor({ timeout: 20000 });
  await page.locator(".dock-band").first().waitFor({ timeout: WAIT });
}

/** Run every check against the demo at url. Resolves to the failures. */
export async function touchChecks(url) {
  const fail = [];
  const { browser, page, errors } = await launch();
  try {
    await load(page, url);
    await page.evaluate(() => { localStorage.removeItem("seamux.density"); localStorage.removeItem("seamux.density.panel"); });
    await load(page, url);

    // setting
    let s = await state(page);
    if (s.choice !== "auto" || s.density !== "comfortable") fail.push(`setting: a fresh start on a laptop screen is ${s.choice}/${s.density}, not auto/comfortable`);
    if (s.board !== s.density) fail.push(`reach: the board's host says ${s.board} while the root says ${s.density}`);

    // baseline, before any pick
    for (const [sel, w, h] of BASELINE) {
      const got = await boxes(page, sel);
      if (!got.length) fail.push(`baseline: nothing matches ${sel}`);
      for (const [gw, gh] of got) {
        if (gh !== h || (w !== null && gw !== w)) fail.push(`baseline: ${sel} is ${gw}x${gh} at Comfortable, not ${w ?? "any"}x${h}`);
      }
    }

    for (const want of ["compact", "comfortable", "touch", "auto"]) {
      await page.locator("#density").click();
      s = await state(page);
      const density = want === "auto" ? "comfortable" : want;
      if (s.choice !== want) fail.push(`setting: a click went to ${s.choice}, not ${want}`);
      if (s.saved !== (want === "auto" ? null : want)) fail.push(`setting: at ${want} seamux.density holds ${JSON.stringify(s.saved)}`);
      if (!(await waitDensity(page, density))) fail.push(`setting: at ${want} the root's density is ${(await state(page)).density}, not ${density}`);
      if ((await state(page)).board !== density) fail.push(`reach: at ${want} the board's host does not say ${density}`);
      if (want === "touch") {
        await load(page, url);
        s = await state(page);
        if (s.choice !== "touch" || s.density !== "touch") fail.push(`setting: Touch did not survive a reload (${s.choice}/${s.density})`);
        // touch
        const head = await boxes(page, "body > header");
        if (head.some(([, h]) => h < TAP)) fail.push(`touch: the top bar is ${head[0]?.[1]}px tall, under ${TAP}px`);
        for (const sel of TOUCH) {
          for (const [w, h] of await hits(page, sel)) if (w < TAP || h < TAP) fail.push(`touch: ${sel} takes a finger in ${w}x${h}, under ${TAP}px`);
        }
      }
    }

    // auto
    await page.evaluate(() => window.__seamuxDemo.monitor("MSI MP161"));
    if (!(await waitDensity(page, "touch"))) fail.push(`auto: on a display named "MSI MP161" the density is ${(await state(page)).density}, not touch`);
    const title = await page.locator("#density").getAttribute("title");
    if (!title?.includes("MSI MP161")) fail.push(`auto: the button's tooltip does not name the display: ${title}`);
    await page.evaluate(() => window.__seamuxDemo.monitor("Built-in Retina Display"));
    if (!(await waitDensity(page, "comfortable"))) fail.push(`auto: back on the laptop's screen the density is ${(await state(page)).density}, not comfortable`);
    await page.evaluate(() => window.__seamuxDemo.monitor("DELL U2720Q"));
    await page.waitForFunction(() => document.getElementById("density")?.title.includes("DELL U2720Q"), null, { timeout: WAIT }).catch(() => {});
    await page.locator("#density").click({ modifiers: ["Alt"] });
    s = await state(page);
    if (s.panel !== "DELL U2720Q") fail.push(`auto: ⌥-click saved the panel as ${JSON.stringify(s.panel)}, not the display the window is on`);
    if (s.choice !== "auto") fail.push(`auto: ⌥-click moved the choice to ${s.choice}`);
    if (!(await waitDensity(page, "touch"))) fail.push(`auto: on the display just made the panel the density is ${(await state(page)).density}, not touch`);
    await page.evaluate(() => window.__seamuxDemo.monitor("MSI MP161"));
    if (!(await waitDensity(page, "comfortable"))) fail.push(`auto: with the panel set to another display, the MP161 still gives ${(await state(page)).density}`);
    await page.evaluate(() => localStorage.removeItem("seamux.density.panel"));

    // reveal
    for (const [d, shown] of [["comfortable", false], ["touch", true]]) {
      await page.evaluate((d) => localStorage.setItem("seamux.density", d), d);
      const got = await reveals(page, url);
      for (const [k, name] of [["tk", "the board card's ⋯"], ["open", "Radar's Open"], ["share", "the Share chip"], ["copy", "a code block's Copy"]]) {
        if (got[k] === null) { fail.push(`reveal: no ${name} to look at on the demo`); continue; }
        if (shown && got[k] !== 1) fail.push(`reveal: at Touch ${name} shows at ${got[k]} with no pointer near it, not 1`);
        if (!shown && got[k] >= 1) fail.push(`reveal: at Comfortable ${name} shows at full strength with no pointer near it; it should wait for hover`);
      }
    }

    // menu
    for (const d of ["comfortable", "touch"]) {
      await page.evaluate((d) => localStorage.setItem("seamux.density", d), d);
      await show(page, url, "dock");
      const res = await page.evaluate(() => {
        const root = document.querySelector(".dock-board-host")?.shadowRoot;
        const row = [...(root?.querySelectorAll("#rows .row") ?? [])].find((r) => r.querySelector(":scope > .top .tk"));
        if (!row) return null;
        const nm = row.querySelector(":scope > .top .nm") ?? row;
        const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2, clientX: 40, clientY: 40 });
        const went = nm.dispatchEvent(ev);
        return { open: row.classList.contains("tkopen"), prevented: !went };
      });
      if (!res) fail.push(`menu: no board card with a ⋯ at ${d}`);
      else {
        if (!res.open) fail.push(`menu: at ${d} a right click on a card did not open its ⋯ menu`);
        if (!res.prevented) fail.push(`menu: at ${d} a right click on a card let the system's menu open too`);
      }
    }

    // swipe
    await page.evaluate(() => localStorage.setItem("seamux.density", "touch"));
    await show(page, url, "dock");
    const ids = await page.evaluate(() =>
      [...document.querySelector(".dock-board-host").shadowRoot.querySelectorAll("#rows > .row[data-id]")]
        .filter((r) => r.querySelector(":scope > .top .tk")).map((r) => ({ id: r.dataset.id, here: r.classList.contains("appsel") })));
    const other = ids.find((r) => !r.here)?.id;
    if (!other) fail.push("swipe: no second card with a ⋯ on the demo board");
    else {
      const QUIET = 400;
      let mid = await stroke(page, other, [[6, 0], [6, 1], [6, 0]]);
      await page.waitForTimeout(QUIET);
      let c = await card(page, other);
      if (!mid) fail.push("swipe: a sideways stroke did not slide the card with the fingers");
      if (c.open || c.here || c.slide) fail.push(`swipe: an 18px stroke acted or stayed slid (${JSON.stringify(c)})`);
      await stroke(page, other, [[10, 30], [10, 30], [10, 30], [10, 30]]);
      await page.waitForTimeout(QUIET);
      c = await card(page, other);
      if (c.open || c.here || c.slide) fail.push(`swipe: a steep stroke (40 across, 120 down) acted or stayed slid (${JSON.stringify(c)})`);
      await stroke(page, other, [[20, 0], [20, 2], [20, 0], [20, 0]]);
      await page.waitForTimeout(QUIET);
      c = await card(page, other);
      if (!c.open) fail.push("swipe: an 80px leftward stroke did not open the card's ⋯ menu");
      if (c.here) fail.push("swipe: an 80px leftward stroke opened the workspace");
      if (c.slide) fail.push("swipe: the card stayed slid after the stroke ended");
      await stroke(page, other, [[-20, 0], [-20, 0], [-20, 2], [-20, 0]]);
      await page.waitForTimeout(QUIET + 400);
      c = await card(page, other);
      if (!c.here) fail.push("swipe: an 80px rightward stroke did not open the card's workspace");
      if (c.open) fail.push("swipe: an 80px rightward stroke opened the ⋯ menu");
      // A held pointer dragged sideways (mactouch's hold then drag): at
      // Touch it swipes; at Comfortable a mouse drag is left to select text.
      const drag = async (on = other) => {
        const at = await page.evaluate((id) => {
          const nm = document.querySelector(".dock-board-host").shadowRoot.querySelector(`#rows .row[data-id="${id}"] > .top .nm`);
          // The middle of the name's words, not of its box: the box runs on
          // past a short name, and a drag that starts on the words' very
          // end selects nothing.
          const words = document.createRange();
          words.selectNodeContents(nm);
          const r = words.getBoundingClientRect().width ? words.getBoundingClientRect() : nm.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, on);
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        for (let i = 1; i <= 8; i++) await page.mouse.move(at.x - i * 10, at.y);
        await page.mouse.up();
        await page.waitForTimeout(200);
        return card(page, on);
      };
      // A finger on a touch screen: the browser must leave the sideways move
      // to the card, or it cancels the pointer as the finger moves.
      const ta = await page.evaluate((id) => getComputedStyle(document.querySelector(".dock-board-host").shadowRoot.querySelector(`#rows .row[data-id="${id}"]`)).touchAction, other);
      if (/auto|pan-x|manipulation/.test(ta) || !/pan-y/.test(ta)) fail.push(`swipe: a card's touch-action is ${ta}, so a finger's sideways drag pans instead of swiping; it should be pan-y`);
      c = await drag();
      if (!c.open) fail.push("swipe: at Touch an 80px leftward pointer drag on a card did not open its ⋯ menu");
      if (c.slide) fail.push("swipe: the card stayed slid after the pointer drag");
      // Shut the menu as Escape does, so the next drag starts from none open.
      await page.evaluate(() => {
        const root = document.querySelector(".dock-board-host").shadowRoot;
        root.querySelectorAll(".row.tkopen").forEach((r) => r.classList.remove("tkopen", "tkup"));
        document.documentElement.dataset.density = "comfortable";
      });
      await page.waitForTimeout(100);
      // On a card that is not the one shown, so a jump would show.
      const away = ids.find((r) => r.id !== other)?.id ?? other;
      c = await drag(away);
      if (c.open || c.slide) fail.push(`swipe: at Comfortable a pointer drag on a card swiped it (${JSON.stringify(c)}); it should select text`);
      if (c.here) fail.push("swipe: at Comfortable a pointer drag across a card opened its workspace; the click that ends a text selection is not a click on the card");
      const picked = await page.evaluate(() => String(document.querySelector(".dock-board-host").shadowRoot.getSelection?.() ?? getSelection()));
      if (!picked.trim()) fail.push("swipe: at Comfortable a pointer drag across a card's name selected no text");
      await page.evaluate(() => { document.documentElement.dataset.density = "touch"; });
    }

    // grips
    for (const [sel, name] of [[".dockview > .dock-grip", "the board's grip"], [".sheet-divider", "the chat's divider"]]) {
      const grip = page.locator(sel).first();
      if (!(await grip.isVisible().catch(() => false))) { fail.push(`grips: ${name} is not on the Dock`); continue; }
      const now = async () => Number(await grip.getAttribute("aria-valuenow"));
      await grip.dblclick();
      const initial = await now();
      await grip.evaluate(async (g) => {
        for (let i = 0; i < 4; i++) {
          g.dispatchEvent(new WheelEvent("wheel", { deltaX: -10, deltaY: 1, bubbles: true, cancelable: true }));
          await new Promise((r) => requestAnimationFrame(r));
        }
      });
      const moved = await now();
      if (moved === initial) fail.push(`grips: a 40px stroke on ${name} did not resize it (${initial} stayed ${moved})`);
      await page.waitForTimeout(300);
      await grip.dblclick();
      if ((await now()) !== initial) fail.push(`grips: a double click on ${name} did not put it back (${await now()}, not ${initial})`);
      const width = await grip.evaluate((g) => Math.round(g.getBoundingClientRect().width));
      if (width !== 24) fail.push(`grips: at Touch ${name} is ${width}px wide, not 24`);
      const grabber = await grip.evaluate((g) => getComputedStyle(g, "::before").content);
      if (!grabber || grabber === "none") fail.push(`grips: at Touch ${name} shows no grabber at rest`);
    }

    // keys
    await page.evaluate(() => localStorage.removeItem("seamux.density"));
    await show(page, url, "dock");
    const sheetOpen = () => page.evaluate(() => !document.querySelector(".keys")?.hidden);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.mouse.click(700, 4);
    const stops = [];
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press("Tab");
      const at = await page.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return null;
        const where = a.closest("body > header") ? "bar" : a.closest(".dock-band") ? "band" : "other";
        const r = a.getBoundingClientRect();
        const cs = getComputedStyle(a);
        const ring = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2;
        return { where, x: Math.round(r.left), ring, name: (a.getAttribute("aria-label") || a.textContent || a.id || a.className).trim().slice(0, 30) };
      });
      if (!at || at.where === "other") break;
      stops.push(at);
    }
    const bar = stops.filter((t) => t.where === "bar"), band = stops.filter((t) => t.where === "band");
    if (bar.length < 5) fail.push(`keys: Tab stopped at ${bar.length} controls in the top bar (${stops.map((t) => t.name).join(", ")})`);
    if (!band.length) fail.push(`keys: Tab never reached the Dock's band after the top bar (${stops.map((t) => `${t.where}:${t.name}`).join(", ")})`);
    if (stops.findIndex((t) => t.where === "band") < stops.findLastIndex((t) => t.where === "bar")) fail.push("keys: Tab went to the band before the top bar was done");
    for (const run of [bar, band]) for (let i = 1; i < run.length; i++) {
      if (run[i].x < run[i - 1].x) fail.push(`keys: Tab went right to left, from ${run[i - 1].name} to ${run[i].name}`);
    }
    for (const t of stops) if (!t.ring) fail.push(`keys: ${t.name} shows no focus ring when Tab lands on it`);

    await page.locator("#strip .tab").first().focus();
    await page.keyboard.press("Shift+Slash");
    if (!(await sheetOpen())) fail.push("keys: ? with focus in the top bar did not open the keys sheet");
    else {
      const rows = await page.evaluate(() => document.querySelectorAll(".keys dt").length);
      if (rows < 20) fail.push(`keys: the sheet lists ${rows} shortcuts`);
      for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
      const inside = await page.evaluate(() => !!document.activeElement?.closest(".keys"));
      if (!inside) fail.push("keys: Tab left the keys sheet while it was up");
      await page.keyboard.press("Escape");
      if (await sheetOpen()) fail.push("keys: Esc did not put the keys sheet away");
      const back = await page.evaluate(() => document.activeElement?.classList.contains("tab"));
      if (!back) fail.push("keys: focus did not go back to the tab after the sheet closed");
    }
    const term = page.locator(".dockview .sheet .native-term .xterm-helper-textarea").first();
    await term.focus();
    await page.keyboard.press("Shift+Slash");
    if (await sheetOpen()) { fail.push("keys: a ? typed in the terminal opened the keys sheet"); await page.keyboard.press("Escape"); }
    await page.mouse.click(700, 4);
    await page.keyboard.press("Meta+k");
    const q = page.locator(".palette-q").first();
    if (await q.isVisible().catch(() => false)) {
      await q.focus();
      await page.keyboard.press("Shift+Slash");
      const typed = await q.inputValue();
      if (await sheetOpen()) fail.push("keys: a ? typed in the search field opened the keys sheet");
      if (!typed.includes("?")) fail.push("keys: a ? typed in the search field did not reach it");
      await page.keyboard.press("Escape");
    } else fail.push("keys: ⌘K showed no search field to type in");
    await emit(page, "sheet:key", "keys");
    if (!(await sheetOpen())) fail.push("keys: ⌘/ (the \"keys\" sheet:key) did not open the keys sheet");
    await emit(page, "sheet:key", "keys");
    if (await sheetOpen()) fail.push("keys: ⌘/ again did not put the keys sheet away");
    const f10 = await page.evaluate(() => {
      const root = document.querySelector(".dock-board-host").shadowRoot;
      root.querySelectorAll(".row.tkopen").forEach((r) => r.classList.remove("tkopen", "tkup"));
      const row = [...root.querySelectorAll("#rows > .row")].find((r) => r.querySelector(":scope > .top .tk"));
      if (!row) return null;
      row.querySelector(":scope > .top .tk").focus();
      return row.dataset.id;
    });
    if (!f10) fail.push("keys: no card with a ⋯ to press ⇧F10 on");
    else {
      await page.keyboard.press("Shift+F10");
      const c = await card(page, f10);
      if (!c.open) fail.push("keys: ⇧F10 on a focused card did not open its ⋯ menu");
    }

    // targets
    await page.evaluate(() => { localStorage.setItem("seamux.density", "touch"); });
    const small = await measure(url, page);
    for (const [key, e] of small) {
      if (!KNOWN[key]) fail.push(`targets: ${key} ("${e.name}") takes a finger in ${e.w}x${e.h} at Touch, under ${TAP}px (${[...e.views].join(", ")})`);
    }
    for (const key of Object.keys(KNOWN)) if (!small.has(key)) fail.push(`targets: ${key} takes 44px now: delete it from KNOWN in touch_probe.mjs`);
    await page.setViewportSize({ width: 1100, height: 800 });
    await load(page, url);
    for (const tab of ["Dock", "Voyages", "Lookout", "Radar", "Bosun"]) {
      const view = tab.toLowerCase();
      await page.locator("#strip .tab", { hasText: tab }).first().click();
      await page.waitForTimeout(800);
      const bar = await page.evaluate(() => {
        const h = document.querySelector("body > header");
        const kids = [...h.querySelectorAll("#strip .tab, #deck, .tuck-chip, #density, #appearance, #conn")].filter((e) => e.getClientRects().length);
        const mids = new Set(kids.map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
        const over = kids.filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className);
        const want = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bar-h"));
        return { h: Math.round(h.getBoundingClientRect().height), want, lines: mids.size, over, scroll: h.scrollWidth > h.clientWidth + 1 };
      });
      if (bar.h !== bar.want || bar.lines > 1 || bar.over.length || bar.scroll) fail.push(`targets: at 1100px on ${view} the top bar does not keep to one line (${JSON.stringify(bar)})`);
    }
    await page.evaluate(() => localStorage.removeItem("seamux.density"));

    for (const e of errors) fail.push(`page: ${e.split("\n")[0]}`);
  } finally {
    await browser.close();
  }
  return fail;
}

async function main() {
  const srv = await startServer();
  let fail;
  try {
    fail = await touchChecks(srv.url);
  } finally {
    await srv.close();
  }
  if (fail.length) {
    console.log(`touch: FAIL (${fail.length}):`);
    for (const f of fail) console.log(`  - ${f}`);
    process.exitCode = 1;
  } else console.log("touch: ok (setting, auto, reach, baseline, touch, reveal, menu, swipe, grips, keys, targets)");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
