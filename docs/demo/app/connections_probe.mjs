#!/usr/bin/env node
// The Connections page (More > Connections, connections.ts) on the demo:
// every control by mouse and by keyboard, what a redraw may not take, a
// refused address, a failed read, and its look in dark, light and Touch.
//
//   node docs/demo/app/connections_probe.mjs [--shots DIR]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const at = process.argv.indexOf("--shots");
const shots = at > 0 ? process.argv[at + 1] : "";
if (shots) mkdirSync(shots, { recursive: true });
const srv = await startServer();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};

/** The page, freshly loaded and opened from the More menu by mouse. */
async function open({ query = "", dark = true, touch = false, width = 1440, ready = ".cn-row[data-conn=beads]" } = {}) {
  const l = await launch({ dark, width });
  if (touch) await l.context.addInitScript(() => localStorage.setItem("seamux.density", "touch"));
  const { page } = l;
  await page.goto(srv.url + query);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  await page.locator("#strip .tab.more").click();
  await page.locator(".menu-item", { hasText: "Connections" }).click();
  await page.locator(`#connections ${ready}`).waitFor({ timeout: 5000 });
  // main.ts hands the keys over within 100 ms of the rows being drawn.
  await page.waitForFunction(() => document.activeElement?.closest("#connections"), null, { timeout: 2000 }).catch(() => {});
  const row = (id) => page.locator(`#connections .cn-row[data-conn="${id}"]`);
  return {
    ...l,
    row,
    said: (id) => row(id).locator(".cn-said").innerText(),
    says: (id, re) => page.waitForFunction(([id, re]) => new RegExp(re).test(document.querySelector(`.cn-row[data-conn="${id}"] .cn-said`)?.textContent ?? ""), [id, re], { timeout: 3000 }).then(() => true, () => false),
    btn: (id, name) => row(id).getByRole("button", { name, exact: true }),
    /** What has the keys: its row and its words. */
    focus: () => page.evaluate(() => `${document.activeElement?.closest(".cn-row")?.dataset.conn ?? ""}:${document.activeElement?.id || document.activeElement?.textContent?.slice(0, 40)}`),
    invoke: (cmd, a) => page.evaluate(([cmd, a]) => window.__TAURI_INTERNALS__.invoke(cmd, a), [cmd, a]),
    reshow: () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    shot: async (name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) })),
  };
}

// Each part has a browser of its own, so they run side by side.
const parts = [
  // By mouse.
  async () => {
    const c = await open();
    const { page } = c;
    check(/Ready built in/.test(await c.said("claude")), "claude.ai is built in", await c.said("claude"));
    check((await c.row("claude").getByRole("button").count()) === 0, "and has nothing to press");
    check((await page.locator(".cn-headline").innerText()) === "", "nothing needs a look");
    check((await c.focus()) === "jira:Edit", "opening the page gives the keys to its first button", await c.focus());
    await c.shot("dark");

    await c.btn("shortcut", "Set up Shortcut").click();
    check((await c.focus()) === "shortcut:cn-in-shortcut", "Set up opens the field, with the keys in it", await c.focus());
    await c.shot("dark-open");
    await c.btn("shortcut", "Save").click();
    check(/Type your Shortcut workspace first/.test(await c.row("shortcut").locator(".cn-error").innerText()), "an empty Save says what to type");
    await page.keyboard.type("half typ");
    await c.reshow();
    await page.waitForTimeout(200);
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ" && (await c.focus()) === "shortcut:cn-in-shortcut", "a fresh read keeps the typed text and the keys");
    await c.btn("jira", "Edit Jira").click();
    check((await page.locator(".cn-more:visible").count()) === 1, "one row is open at a time");
    await c.btn("shortcut", "Set up Shortcut").click();
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ", "and what was typed waits in the other");
    await c.btn("shortcut", "Save").click();
    await c.row("shortcut").locator(".cn-error:not([hidden])").waitFor();
    check(/isn't a Shortcut workspace/.test(await c.row("shortcut").locator(".cn-error").innerText()), "a refused value says why");
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ", "and stays to be fixed");
    await c.shot("dark-refused");
    await page.locator("#cn-in-shortcut").fill("https://app.shortcut.com/demo-shop/story/12");
    await c.btn("shortcut", "Save").click();
    check(await c.says("shortcut", "On demo-shop$"), "a pasted link is saved as its workspace", await c.said("shortcut"));
    check(await page.locator("#cn-more-shortcut").isHidden(), "and the row closes");
    check((await page.locator(".cn-live").textContent()) === "Shortcut is on.", "and says so to a screen reader");

    await c.btn("shortcut", "Edit Shortcut").click();
    await page.locator("#cn-in-shortcut").fill("other");
    await c.btn("shortcut", "Cancel").click();
    await c.btn("shortcut", "Edit Shortcut").click();
    check((await page.locator("#cn-in-shortcut").inputValue()) === "demo-shop", "Cancel drops what was typed");
    await c.btn("shortcut", "Turn off").click();
    check(await c.says("shortcut", "^Off"), "Turn off, from the open row");
    check((await c.focus()) === "shortcut:Set up", "and the keys go back to the row's button", await c.focus());

    await c.btn("github_issues", "Turn off GitHub issues").click();
    check(await c.says("github_issues", "^Off"), "GitHub issues turns off from its row");
    await c.btn("github_issues", "Turn on GitHub issues").click();
    check(await c.says("github_issues", "^On"), "and on again");
    await c.btn("beads", "Turn off Beads").click();
    check(await c.says("beads", "^Off"), "Beads too");

    // Two at once: each keeps its own answer.
    await c.btn("github_issues", "Turn off GitHub issues").click();
    await c.btn("beads", "Turn on Beads").click();
    check((await c.says("github_issues", "^Off")) && (await c.says("beads", "^On")), "two changes at once both land");
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // By keyboard alone, from the More menu on.
  async () => {
    const c = await open();
    const { page } = c;
    const press = (k) => page.keyboard.press(k);
    check((await c.focus()) === "jira:Edit", "keys: start on Jira's Edit");
    await press("Enter");
    check((await c.focus()) === "jira:cn-in-jira", "keys: Enter opens the field");
    await press("Escape");
    check((await page.locator(".cn-more:visible").count()) === 0 && (await c.focus()) === "jira:Edit", "keys: Escape closes the row, back on its button", await c.focus());
    check(await page.locator("#connections").isVisible(), "keys: and leaves the page");
    await press("Enter");
    await press("Meta+a");
    await page.keyboard.type("Acme.atlassian.net/browse/AB-1");
    await press("Enter");
    check(await c.says("jira", "On acme.atlassian.net$"), "keys: Enter saves", await c.said("jira"));
    await page.waitForFunction(() => document.querySelector("#cn-more-jira").hidden);
    check((await c.focus()) === "jira:Edit", "keys: back on Edit after a save", await c.focus());
    const stops = [];
    await press("Enter");
    for (let i = 0; i < 6; i++) {
      await press("Tab");
      stops.push(await c.focus());
    }
    check(stops.join() === "jira:Turn off,jira:Cancel,jira:Save,shortcut:Set up,github_issues:Turn off,beads:Turn off", "keys: Tab reaches every control in order", stops);
    check(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle === "solid"), "keys: with a ring");
    await press("Shift+Tab");
    await press("Space");
    check(await c.says("github_issues", "^Off"), "keys: Space turns a row off");
    check((await c.focus()) === "github_issues:Turn on", "keys: and stays on its button", await c.focus());
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Beads without bd, in light.
  async () => {
    const c = await open({ query: "?bd=missing", dark: false });
    check(/Needs the bd command/.test(await c.said("beads")), "Beads says bd is missing");
    check((await c.page.locator(".cn-headline").innerText()) === "1 needs a look", "and the heading counts it");
    await c.shot("light-bd");
    await c.btn("beads", "Check again Beads").click();
    await c.page.waitForTimeout(200);
    check(/Needs the bd command/.test(await c.said("beads")) && (await c.focus()) === "beads:Check again", "Check again looks again", await c.focus());
    await c.btn("beads", "Turn off Beads").click();
    check(await c.says("beads", "^Off"), "it can be turned off");
    check((await c.page.locator(".cn-headline").innerText()) === "", "and then needs nothing");
    check((await c.focus()) === "beads:Turn on", "the keys stay in the row", await c.focus());
    await c.btn("jira", "Edit Jira").click();
    await c.shot("light-open");
    await c.browser.close();
  },

  // A read that fails, then works.
  async () => {
    const c = await open({ query: "?connections=broken", ready: ".cn-trouble button" });
    check(/couldn't be read/.test(await c.page.locator(".cn-trouble").innerText()), "a failed read says so");
    check((await c.focus()) === ":Try again", "with the keys on Try again", await c.focus());
    await c.shot("dark-broken");
    await c.page.keyboard.press("Enter");
    await c.row("jira").waitFor({ timeout: 3000 });
    check(await c.page.locator(".cn-trouble").isHidden(), "and Try again brings the rows");
    check((await c.focus()) === "jira:Edit", "and the keys to the first", await c.focus());
    await c.browser.close();
  },

  // Touch, and a narrow window.
  ...[{ touch: true }, { touch: true, width: 560 }, { width: 560 }].map((o) => async () => {
    const c = await open(o);
    const name = `${o.touch ? "touch" : "dark"}-${o.width ?? 1440}`;
    await c.btn("jira", "Edit Jira").click();
    const small = await c.page.evaluate((tap) => [...document.querySelectorAll("#connections :is(button, input)")]
      .filter((e) => e.getClientRects().length)
      .map((e) => [e.textContent || e.id, e.getBoundingClientRect()])
      .filter(([, r]) => r.height < tap - 0.5 || r.width < tap - 0.5)
      .map(([n, r]) => `${n} ${Math.round(r.width)}x${Math.round(r.height)}`), o.touch ? 44 : 24);
    check(small.length === 0, `${name}: every control takes a finger or a pointer`, small);
    const wide = await c.page.evaluate(() => { const p = document.getElementById("connections"); return p.scrollWidth - p.clientWidth; });
    check(wide <= 0, `${name}: nothing runs past the side`, wide);
    await c.shot(name);
    await c.browser.close();
  }),
];

try {
  await Promise.all(parts.map((p) => p()));
} catch (e) {
  bad++;
  console.log(`FAIL ${e.stack}`);
} finally {
  await srv.close();
}
console.log(bad ? `connections_probe: ${bad} failed` : "connections_probe: all ok");
process.exit(bad ? 1 : 0);
