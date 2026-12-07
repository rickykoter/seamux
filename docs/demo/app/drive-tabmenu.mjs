#!/usr/bin/env node
// Drives the side column's group list (a chip's "2/3" list of its pages) in
// WebKit, the app's engine, and in Chromium: a click on a page in the list
// shows it, and the keyboard still picks. WebKit does not focus a button it
// clicks, which once closed the list before the click landed.
//
//   node docs/demo/app/drive-tabmenu.mjs [--shot FILE]
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, openApp } from "./shoot.mjs";
import { byKey, treeOf } from "./world.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const at = process.argv.indexOf("--shot");
const out = at > 0 ? process.argv[at + 1] : "";
const require = createRequire(join(REPO, "docs", "demo", "reel", "package.json"));
const pw = require("playwright-core");
const srv = await startServer();
let bad = 0;
for (const engine of ["webkit", "chromium"]) {
  const browser = await pw[engine].launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  const page = await ctx.newPage();
  await openApp(page, "wake", { url: srv.url });
  const wake = page.locator(".dockview .sheet .sheet-wake");
  // Three plans' pages, one from each workspace's Wake: one Plan chip, a list of three.
  for (const k of ["checkout", "api", "search"]) {
    await page.locator(".dockview .sheet .sheet-grp.wake .sheet-tab").click();
    await wake.locator(".w-ws").selectOption(treeOf(byKey[k]));
    const chip = wake.locator('.w-shelf[data-shelf="plans"] .w-plan .w-chip', { hasText: "Plan" }).first();
    await chip.waitFor({ timeout: 10000 });
    await chip.click();
    await page.waitForTimeout(600);
  }
  const grp = page.locator(".dockview .sheet .sheet-grp", { has: page.locator(".sheet-tab-more") }).first();
  await grp.waitFor({ timeout: 10000 });
  const kind = await grp.getAttribute("data-kind");
  // On the chip shown now, a click on it lists its pages.
  const more = grp.locator(".sheet-tab-more");
  await more.click();
  const menu = page.locator(".sheet-tabmenu");
  await menu.waitFor({ state: "visible", timeout: 3000 });
  const items = menu.locator(".sheet-tabmenu-item");
  const n = await items.count();
  const before = await menu.locator(".sheet-tabmenu-item.on .sheet-tab-name").textContent();
  let pick = 0;
  for (let i = 0; i < n; i++) if (!(await items.nth(i).evaluate((e) => e.classList.contains("on")))) { pick = i; break; }
  const want = await items.nth(pick).locator(".sheet-tab-name").textContent();
  if (out && engine === "webkit") await page.screenshot({ path: out, clip: { x: 880, y: 40, width: 560, height: 260 } });
  await items.nth(pick).click();
  await page.waitForTimeout(500);
  const shown = await grp.locator(".sheet-tab .sheet-tab-name").textContent().catch(() => "");
  const ok = shown === want && (await menu.isHidden());
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${engine}: ${kind} list of ${n}, ${before} -> clicked ${want}, chip shows ${shown}, list hidden ${await menu.isHidden()}`);
  // Keyboard still picks: open with the caret, ArrowDown, Enter.
  await more.click();
  await menu.waitFor({ state: "visible", timeout: 3000 });
  await page.keyboard.press("ArrowDown");
  const kwant = await page.evaluate(() => document.activeElement?.querySelector(".sheet-tab-name")?.textContent);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  const kshown = await grp.locator(".sheet-tab .sheet-tab-name").textContent().catch(() => "");
  const kok = kshown === kwant && (await menu.isHidden());
  if (!kok) bad++;
  console.log(`${kok ? "ok  " : "FAIL"} ${engine}: keyboard picks ${kwant}, chip shows ${kshown}`);
  await browser.close();
}
await srv.close();
process.exit(bad ? 1 : 0);
