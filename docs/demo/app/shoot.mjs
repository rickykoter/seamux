#!/usr/bin/env node
// shoot — screenshots of the seamux app against the demo world (no Tauri, no tmux).
//
//   node docs/demo/app/shoot.mjs                      every view, to docs/demo/media
//   node docs/demo/app/shoot.mjs --out DIR            somewhere else
//   node docs/demo/app/shoot.mjs dock wake            just these
//   node docs/demo/app/shoot.mjs --intent http://127.0.0.1:PORT
//                         frame plans, reviews and asks from that intent server
//   node docs/demo/app/shoot.mjs --scale 2            2x pixels (2880x1800)
//   node docs/demo/app/shoot.mjs --serve              just run the server, print its URL
//
// Needs app/node_modules (cd app && npm ci) and docs/demo/reel/node_modules
// (playwright-core). A recorder reuses the same pieces:
//
//   import { startServer, launch, openApp, VIEWS } from "./shoot.mjs";
//   const srv = await startServer();
//   const { browser, page } = await launch({ url: srv.url });
//   await openApp(page, "dock", { url: srv.url });     // ...film it...
//   await browser.close(); await srv.close();
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { byKey } from "./world.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const require = createRequire(join(REPO, "docs", "demo", "reel", "package.json"));

/** Start Vite on app/ui with the demo mock. Resolves to { url, close }. */
export async function startServer({ port } = {}) {
  if (port) process.env.DEMO_PORT = String(port);
  const { createServer } = await import(pathToFileURL(join(REPO, "app", "node_modules", "vite", "dist", "node", "index.js")).href);
  const server = await createServer({ configFile: join(HERE, "vite.config.mjs") });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  return { url, server, close: () => server.close() };
}

/** Headless Chromium at 1440x900, dark. Resolves to { browser, context, page, errors }. */
export async function launch({ width = 1440, height = 900, scale = 1, dark = true } = {}) {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: dark ? "dark" : "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  return { browser, context, page, errors };
}

const settle = (page, ms = 900) => page.waitForTimeout(ms);
const tab = (page, label) => page.locator("#strip .tab", { hasText: label }).first().click();

/** Load the app afresh (every view starts from the same world). */
async function load(page, url, query = "") {
  await page.goto(url + query);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
}

/** Each view: how to get there from a fresh load. */
export const VIEWS = {
  async dock(page) {
    await page.locator(".dockview .sheet .native-term .xterm-screen").first().waitFor();
    // The board frame, rendered.
    await page.locator(".dock-board").locator("#rows .row").first().waitFor();
    await settle(page, 1500);
  },
  async newws(page) {
    await VIEWS.dock(page);
    await page.locator(".dock-new").click();
    await page.locator(".newws-card select option").first().waitFor({ state: "attached" });
    await page.locator(".newws-prompt").fill("Show the coupon's discount on the receipt, under the total.");
    await page.locator(".newws-branch").focus();
    await settle(page, 500);
  },
  async reclaim(page) {
    await VIEWS.dock(page);
    // search-index merged: in the app its verbs sit in the card's ⋯ menu.
    const row = page.locator(".dock-board").locator(`.row[data-id="${byKey.search.id}"]`);
    await row.hover();
    await row.locator('[data-a="tk"]').first().click();
    await row.locator('.tki[data-v="reclaim"]').first().click();
    await page.locator(".reclaim .rc-foot button + button").waitFor();
    await settle(page, 600);
  },
  // The Wake has no view of its own: it is the Dock's side column (⌘E,
  // here the app's own sheet:key event, as the shortcut sends it).
  async wake(page) {
    await VIEWS.dock(page);
    // ⌘E only while the Wake is not up already (a press there goes back).
    if (!(await page.locator(".dockview .sheet .sheet-wake .w-list li").first().isVisible().catch(() => false))) {
      await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "sheet:key", payload: "wake" }));
    }
    await page.locator(".dockview .sheet .sheet-wake .w-list li").first().waitFor();
    await settle(page);
  },
  async wakeview(page) {
    // The picture is coupons-api's: its board row, then its Wake.
    await VIEWS.dock(page);
    await page.locator(".dock-board").locator(`.row[data-id="${byKey.api.id}"]`).first().click({ position: { x: 40, y: 12 } });
    await settle(page);
    // ⌘E only while the Wake is not up already (a press there goes back).
    if (!(await page.locator(".dockview .sheet .sheet-wake .w-list li").first().isVisible().catch(() => false))) {
      await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "sheet:key", payload: "wake" }));
    }
    await page.locator(".dockview .sheet .sheet-wake .w-list li").first().waitFor();
    // On the Shelves, a picture is a thumbnail on Pictures and recordings.
    await page.locator(".dockview .sheet .sheet-wake :is(.w-thumb, .w-row)", { hasText: "checkout-after.png" }).first().click();
    await page.locator(".dockview .sheet .sheet-wake .wv-img").waitFor();
    await settle(page);
  },
  async lookout(page) {
    await tab(page, "Lookout");
    await page.locator(".r-item", { hasText: "PR #41" }).click();
    await page.locator(".r-btn.pickbtn:not([disabled])").click();
    await page.locator(".r-findings li").first().waitFor();
    await settle(page);
  },
  // The Bosun lives on the app's tmux backend: reload there, open its tab
  // and the morning report's card.
  async bosun(page) {
    const u = new URL(page.url());
    u.searchParams.set("backend", "tmux");
    await page.goto(u.href);
    await page.locator("#conn.good").waitFor({ timeout: 15000 });
    await tab(page, "Bosun");
    await page.locator(".panel.bosun .bosun-card.report .bosun-card-main").first().click();
    await settle(page, 1200);
  },
  async palette(page) {
    await VIEWS.dock(page);
    await page.keyboard.press("Meta+k");
    await page.locator(".palette-row").first().waitFor();
    await settle(page, 500);
  },
};

// The chat views. Each opens its own demo story (mock.js ?chat=...), so a
// view loads its own query first: openApp calls `VIEWS[v].query` when a view
// has one (see `queries`).
const queries = { "chat-plan": "chat=plan", "chat-peer": "chat=plan", "chat-lanes": "chat=workflow", "chat-ship": "chat=ship", "terminal-pair": "chat=plan", "chat-drawer": "chat=plan" };

/** Pick workspace `title` on the board, unfolding the family it is under. */
async function pick(page, title) {
  const nm = page.locator(".dock-board .row .nm").getByText(title, { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
}
/** coupons-ui's pane: a Claude Code terminal with a Chat tab beside it. */
async function chatTab(page) {
  await pick(page, "coupons-ui");
  await settle(page, 1500);
  if (!(await page.locator("textarea.chat-input").isVisible().catch(() => false))) for (const el of await page.getByText(/^Chat\b/).all()) {
      const b = await el.boundingBox();
      if (b && b.y > 50 && b.y < 80 && b.x > 340 && b.x < 900) { await el.click(); break; }
    }
  await page.locator("textarea.chat-input").waitFor({ timeout: 8000 });
}
/** Send the next scripted turn of ?chat=plan and let it play. */
async function say(page, text) {
  await page.locator("textarea.chat-input").fill(text);
  await page.keyboard.press("Enter");
  await settle(page, 3500);
}
Object.assign(VIEWS, {
  // The plan has rendered: its checks card, the gate's refusal and bash-guard's block, as cards.
  async "chat-plan"(page) {
    await chatTab(page);
    await say(page, "Plan a coupon field on the checkout form.");
    await say(page, "Render it.");
  },
  // Four turns in: a review's findings, a chart's new version, a peer session's note and the Bosun's answer.
  async "chat-peer"(page) {
    await chatTab(page);
    for (const t of ["Plan a coupon field on the checkout form.", "Render it.", "Start increment 1 and review it.", "Anything from the other sessions?"]) await say(page, t);
    // The review page needs lookout on the intent server; show the plan beside the chat instead.
    for (const el of await page.getByText(/^Plan\b/).all()) {
      const b = await el.boundingBox();
      if (b && b.y > 50 && b.y < 80 && b.x > 900) { await el.click(); break; }
    }
    await settle(page, 1200);
  },
  // A Workflow run: its agents as lanes.
  async "chat-lanes"(page) {
    await chatTab(page);
    await page.getByText("Allow", { exact: true }).locator("visible=true").first().click(); // the run's lanes play
    await settle(page, 12000);
  },
  // A delivered plan with its pull request.
  async "chat-ship"(page) {
    await chatTab(page);
    await say(page, "Ship it.");
  },
  // The same session as a Claude Code terminal: the tab beside Chat.
  async "terminal-pair"(page) {
    await pick(page, "coupons-ui");
    await settle(page, 2500);
  },
  // The Split terminal button (⌘J): the chat's companion shell under the feed.
  async "chat-drawer"(page) {
    await chatTab(page);
    await page.getByText("Split terminal", { exact: true }).locator("visible=true").first().click();
    await settle(page, 2000);
  },
  // The new-session form with More open: the first prompt, Beads' ready work, and Open as chat.
  async "newws-chat"(page) {
    await VIEWS.dock(page);
    await page.locator(".dock-new").click();
    await page.locator(".newws-card select option").first().waitFor({ state: "attached" });
    await page.locator(".newws-prompt").fill("Add coupon codes at checkout. Plan it with deep-plan first.");
    const card = page.locator(".newws-card");
    if (!(await card.getByText("Open as chat").isVisible().catch(() => false))) await card.getByText("More", { exact: false }).first().click();
    await card.locator("input[type=checkbox]").first().check(); // Open as chat
    await settle(page, 600);
  },
});

/** Show `view` (a VIEWS key) in `page`, freshly loaded from `url`. */
export async function openApp(page, view, { url, intent = "" } = {}) {
  const go = VIEWS[view];
  if (!go) throw new Error(`no view ${view}; one of ${Object.keys(VIEWS).join(", ")}`);
  // A demo chat outlives a reload in sessionStorage; each view starts clean.
  await page.evaluate(() => sessionStorage.clear()).catch(() => {});
  const q = [queries[view], intent ? `intent=${encodeURIComponent(intent)}` : ""].filter(Boolean).join("&");
  await load(page, url, q ? `?${q}` : "");
  await go(page);
}

async function main(argv) {
  const opt = (flag, d) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : d);
  const out = resolve(opt("--out", join(REPO, "docs", "demo", "media")));
  const intent = opt("--intent", "");
  const scale = Number(opt("--scale", 1));
  const valued = new Set(["--out", "--intent", "--scale"]);
  const wanted = argv.filter((a, i) => !a.startsWith("--") && !valued.has(argv[i - 1]));
  const srv = await startServer();
  if (argv.includes("--serve")) {
    console.log(`demo app at ${srv.url}  (?intent=http://127.0.0.1:PORT to frame a real intent server)`);
    return;
  }
  mkdirSync(out, { recursive: true });
  const { browser, page, errors } = await launch({ scale });
  let bad = 0;
  try {
    for (const view of wanted.length ? wanted : Object.keys(VIEWS)) {
      errors.length = 0;
      const file = join(out, `app-${view}.png`);
      try {
        await openApp(page, view, { url: srv.url, intent });
        await page.screenshot({ path: file });
        console.log(`${view.padEnd(9)} ${file}`);
      } catch (e) {
        bad++;
        console.log(`${view.padEnd(9)} FAILED: ${e.message.split("\n")[0]}`);
        await page.screenshot({ path: file.replace(/\.png$/, ".failed.png") }).catch(() => {});
      }
      for (const e of errors) console.log(`          ${e}`);
    }
  } finally {
    await browser.close();
    await srv.close();
  }
  process.exitCode = bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
