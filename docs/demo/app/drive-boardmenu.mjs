#!/usr/bin/env node
// Drives a board row's ⋯ menu in WebKit (the app's engine) and Chromium:
// with the menu open over the idle row below, every item is on top. A row
// that makes its own stacking context (a muted row's filter, a new row's
// isolation) once held its menu under the next row.
//
//   node docs/demo/app/drive-boardmenu.mjs [--out DIR]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, openApp } from "./shoot.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pw = createRequire(join(REPO, "docs", "demo", "reel", "package.json"))("playwright-core");
const at = process.argv.indexOf("--out");
const out = at > 0 ? process.argv[at + 1] : "";
if (out) mkdirSync(out, { recursive: true });
// The menu of a row with a worktree: long enough to reach the idle row.
const ITEMS = ["Hide until it needs you", "Hide for 1 hour", "Hide for 3 hours", "Hide until tomorrow 9 AM", "Park: close it, resume on return"];

const srv = await startServer();
let bad = 0;
for (const engine of ["webkit", "chromium"]) {
  for (const cls of [[], ["muted"], ["fresh"], ["muted", "fresh"]]) {
    const browser = await pw[engine].launch();
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" })).newPage();
    await openApp(page, "dock", { url: srv.url });
    const row = page.locator(".dock-board .row:visible", { hasText: "search-index" }).first();
    await row.waitFor();
    for (const c of cls) await row.evaluate((r, c) => r.classList.add(c), c);
    await row.locator(":scope > .top").hover();
    await row.locator(':scope > .top [data-a="tk"]').click();
    await page.waitForTimeout(300);
    await row.evaluate((r, items) => {
      const m = r.querySelector(".tkm");
      for (const t of items) {
        const i = document.createElement("span");
        i.className = "tki";
        i.textContent = t;
        m.append(i);
      }
    }, ITEMS);
    await page.waitForTimeout(100);
    const covered = await row.evaluate((r) => {
      const root = r.getRootNode();
      return [...r.querySelectorAll(".tkm .tki")].filter((it) => {
        const b = it.getBoundingClientRect();
        const hit = root.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return !(hit && (hit === it || it.contains(hit)));
      }).map((it) => it.textContent);
    });
    const name = `${engine}${cls.length ? " " + cls.join("+") : ""}`;
    if (out) await page.screenshot({ path: join(out, `boardmenu-${name.replace(/[ +]/g, "-")}.png`), clip: { x: 0, y: 140, width: 340, height: 320 } });
    if (covered.length) bad++;
    console.log(`${covered.length ? "FAIL" : "ok  "} ${name}: the open menu is over the row below${covered.length ? `; covered: ${covered.join(" | ")}` : ""}`);
    await browser.close();
  }
}
await srv.close();
console.log(`drive-boardmenu: ${bad ? `${bad} failed` : "all ok"}`);
process.exit(bad ? 1 : 0);
