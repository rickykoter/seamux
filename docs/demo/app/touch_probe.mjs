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
  "app/dock-grip": "the Dock's splitter: the plan's splitter step widens it to a 24px grip that also takes a one-finger stroke",
  "app/sheet-divider": "the chat's splitter: the same step as the Dock's",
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
        if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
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

    // targets
    await page.evaluate(() => { localStorage.setItem("seamux.density", "touch"); });
    const small = await measure(url, page);
    for (const [key, e] of small) {
      if (!KNOWN[key]) fail.push(`targets: ${key} ("${e.name}") takes a finger in ${e.w}x${e.h} at Touch, under ${TAP}px (${[...e.views].join(", ")})`);
    }
    for (const key of Object.keys(KNOWN)) if (!small.has(key)) fail.push(`targets: ${key} takes 44px now: delete it from KNOWN in touch_probe.mjs`);
    await page.setViewportSize({ width: 1100, height: 800 });
    await load(page, url);
    for (const tab of ["Dock", "Lookout", "Radar", "Bosun"]) {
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
  } else console.log("touch: ok (setting, auto, reach, baseline, touch, reveal, menu, targets)");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
