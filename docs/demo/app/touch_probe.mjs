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
import { fileURLToPath } from "node:url";
import { startServer, launch } from "./shoot.mjs";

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
  } else console.log("touch: ok (setting, auto, reach, baseline, touch)");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
