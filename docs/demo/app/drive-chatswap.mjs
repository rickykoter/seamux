#!/usr/bin/env node
// Films swapping between two workspaces' chats (chat.ts show): the demo app
// with ?chat=swap, where search-index has a chat of its own and an attach
// replays a few events at a time, as a real relay does over its socket.
//
//   node docs/demo/app/drive-chatswap.mjs [--out DIR] [--name NAME]
//
// Writes NAME.webm (default chat-swap) to DIR (default ~/Movies/seamux-demo).
import { mkdirSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./shoot.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const require = createRequire(join(REPO, "docs", "demo", "reel", "package.json"));
const { chromium } = require("playwright-core");
const opt = (flag, d) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : d);
const out = resolve(opt("--out", join(homedir(), "Movies", "seamux-demo")));
const name = opt("--name", "chat-swap");
mkdirSync(out, { recursive: true });

const size = { width: 1440, height: 900 };
const srv = await startServer();
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: size, colorScheme: "dark", recordVideo: { dir: out, size } });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

/** Pick workspace `title` on the board, unfolding the family it is a
 *  child of (coupons-ui is under coupons-api). */
async function pick(title) {
  const nm = page.locator(".dock-board .row .nm").getByText(title, { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
}

await page.goto(srv.url + "?chat=swap");
await page.locator("#conn.good").waitFor({ timeout: 15000 });
// ?chat=swap makes both workspaces chat-only: picking one shows its chat.
await pick("coupons-ui");
await page.locator(".chat-view .chat-feed > *").first().waitFor({ timeout: 5000 });
await page.waitForTimeout(1500);
for (const title of ["search-index", "coupons-ui", "search-index", "coupons-ui"]) {
  await pick(title);
  await page.waitForTimeout(1800);
}
const video = page.video();
await ctx.close();
const file = join(out, `${name}.webm`);
renameSync(await video.path(), file);
await browser.close();
await srv.close();
console.log(file);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
