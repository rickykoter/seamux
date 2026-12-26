#!/usr/bin/env node
// Links followed in the Bosun (bosun_side.ts), on the demo's chat Bosun:
// local pages open in a column beside the chat, the Bosun tab
// stays, and the drop-down stays down; Esc closes the column and nothing
// else; Open in the Dock moves a page there. A terminal-only command and
// Switch to terminal answer rather than doing nothing.
//
//   node docs/demo/app/bosun_side_probe.mjs [--shots DIR]
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const at = process.argv.indexOf("--shots");
const shots = at > 0 ? process.argv[at + 1] : "";
const srv = await startServer();
const { browser, page, errors } = await launch();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const sleep = (ms) => page.waitForTimeout(ms);
const shot = async (name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) }));
const tab = () => page.evaluate(() => document.querySelector("#strip .tab.on, #strip .tab[aria-selected=true]")?.dataset.tab);
// ⌘B is the app menu's (shell.rs): the page hears it as this event.
const cmdB = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "sheet:key", payload: "bosun" }));
const box = (sel) => page.locator(sel).first().boundingBox();

try {
  await page.route("http://localhost:8099/**", (r) => r.fulfill({ contentType: "text/html", body: "<h1>Coupons preview</h1><input id=t>" }));
  await page.goto(srv.url + "?backend=tmux");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("bosun_view_set", { view: "chat" }));
  await page.locator('#strip .tab[data-tab="bosun"]').click();
  const feed = page.locator(".panel.bosun .chat-feed");
  const side = page.locator(".bosun-side");
  await feed.getByText("release notes").waitFor({ timeout: 10000 });
  check(await side.isHidden(), "no column until a link is followed");

  await feed.getByText("release notes").click();
  await side.waitFor({ timeout: 4000 });
  check((await tab()) === "bosun", "the Bosun tab stays in view", await tab());
  const [c, s] = [await box(".panel.bosun .bosun-host"), await box(".bosun-side")];
  check(c.x + c.width <= s.x + 1 && c.width >= 300, "the page is beside the chat, not over it", { c, s });
  check(/localhost:8099\/releases/.test(await side.locator(".bosun-side-tab.on").textContent()), "its tab names the page");

  await feed.getByText("the preview").click();
  await side.frameLocator(".sheet-pane:not([hidden]) iframe").getByText("Coupons preview").waitFor({ timeout: 4000 });
  check((await side.locator(".bosun-side-tab").count()) === 2, "a second link is a second tab");
  await sleep(300);
  await shot("tab");

  // An answer's reading pane goes over the chat, and leaves the column alone.
  await page.locator(".panel.bosun .bosun-card-main").first().click();
  await sleep(200);
  const [r, s2] = [await box(".bosun-reader"), await box(".bosun-side")];
  check(r.x + r.width <= s2.x + 1, "the reading pane sits beside the column too", { r, s2 });
  await shot("reader");
  await page.locator(".bosun-back").first().click();

  // The grip's keys resize it, and the Bosun keeps its room.
  await page.locator(".bosun-side-grip").focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowLeft");
  const [c3, s3] = [await box(".panel.bosun .bosun-host"), await box(".bosun-side")];
  check(s3.width > s.width && c3.width >= 300, "resized as wide as it goes, the chat still fits", { c3, s3 });
  await page.locator(".bosun-side-grip").dblclick();

  await side.locator(".bosun-side-name").first().click();
  await page.keyboard.press("Escape");
  check(await side.isHidden(), "Esc closes the column");
  check((await tab()) === "bosun" && (await page.locator(".panel.bosun").isVisible()), "and leaves the Bosun");

  // A terminal-only command stays in the composer, and says where it runs.
  const input = page.locator(".panel.bosun .chat-input");
  await input.fill("/hooks");
  await input.press("Enter");
  await page.locator(".tuck-note.on").waitFor({ timeout: 3000 }).catch(() => {});
  check(/\/hooks runs only in a terminal/.test((await page.locator(".tuck-note").textContent().catch(() => "")) ?? ""), "a terminal-only command says so", await page.locator(".tuck-note").allTextContents());
  check((await input.inputValue()) === "/hooks", "and is not lost", await input.inputValue());
  await shot("command");
  await input.fill("");

  // The drop-down, over the Dock.
  await page.locator('#strip .tab[data-tab="dock"]').click();
  await cmdB();
  const drop = page.locator(".bosun-drop.down");
  await drop.waitFor({ timeout: 3000 });
  await drop.locator(".chat-feed").getByText("release notes").click();
  await drop.locator(".bosun-side").waitFor({ timeout: 4000 });
  await sleep(300);
  check(await drop.isVisible(), "the drop-down stays down for a link");
  await shot("drop");
  await drop.locator(".bosun-side-name").first().click();
  await page.keyboard.press("Escape");
  check((await side.isHidden()) && (await drop.isVisible()), "Esc in the column closes it, not the drop-down");

  // What is typed in a page is there after the Bosun moves to its tab.
  await drop.locator(".chat-feed").getByText("release notes").click();
  const typed = page.frameLocator(".bosun-side .sheet-pane:not([hidden]) iframe").locator("#t");
  await typed.fill("half a note");
  await page.locator(".bosun-drop").getByRole("button", { name: /answers/i }).click();
  await sleep(400);
  check((await side.isVisible()) && (await typed.inputValue()) === "half a note", "a page moved to the tab keeps what was typed in it");

  // A link in one seamux page to another opens as a tab of its own: the
  // column answers nav.js's first word with "tabs".
  const nav = `<a id=go href="/review/b">b</a><script>
    onmessage = (e) => { if (e.data.seamux === "tabs") document.body.dataset.tabs = "1"; };
    go.onclick = (e) => { if (!document.body.dataset.tabs) return; e.preventDefault(); parent.postMessage({ seamux: "open", url: go.href }, "*"); };
    parent.postMessage({ seamux: "at", path: location.pathname, load: true, y: 0 }, "*");</script>`;
  await page.route(/\/(plan\/coupons-ui|review\/b)$/, (r) => r.fulfill({ contentType: "text/html", body: nav }));
  await feed.getByText("the plan", { exact: true }).click();
  const inner = page.frameLocator(".bosun-side .sheet-pane:not([hidden]) iframe");
  await inner.locator("body[data-tabs]").waitFor({ timeout: 4000 });
  const n = await side.locator(".bosun-side-tab").count();
  await inner.locator("#go").click();
  await sleep(400);
  check((await side.locator(".bosun-side-tab").count()) === n + 1, "a seamux page's link to another opens as its own tab");
  await side.getByRole("button", { name: /^Close the side column/ }).click();

  // The notifier hears which pane is in view, in the order it happens.
  await page.evaluate(() => {
    window.__looked = [];
    window.__seamuxDemo.handlers.notify_looking = ({ pane }) => (window.__looked.push(pane), null);
  });
  await page.locator('#strip .tab[data-tab="dock"]').click();
  await page.locator(".dockview .xterm-helper-textarea").first().focus();
  const last = () => page.evaluate(() => window.__looked.at(-1));
  const dockPane = await last();
  await cmdB();
  await sleep(600);
  check((await last()) === "B05C0000-0000-4000-8000-000000000001", "dropped down, the Bosun is what is looked at", await page.evaluate(() => window.__looked));
  await page.keyboard.press("Escape");
  await sleep(400);
  check(!!dockPane && (await last()) === dockPane, "put away, the Dock's terminal is again", await page.evaluate(() => window.__looked));

  await cmdB();
  await drop.waitFor({ timeout: 3000 });
  await drop.locator(".chat-feed").getByText("the preview").click();
  await drop.getByRole("button", { name: "Open in the Dock" }).click();
  await sleep(400);
  check((await tab()) === "dock" && !(await page.locator(".bosun-drop.down").count()), "Open in the Dock goes there", await tab());
  check(await page.locator(".dockview .sheet .sheet-pane:not([hidden]) iframe[title='localhost:8099/coupons']").isVisible(), "and the page is in its side column");
  await shot("dock");

  // The share popover in the drop-down has the keyboard to itself.
  await page.locator('#strip .tab[data-tab="dock"]').click();
  await cmdB();
  await drop.locator(".bosun-share").waitFor({ timeout: 4000 });
  await sleep(300);
  await drop.locator(".bosun-share").click();
  const pop = drop.locator(".share-pop");
  await pop.getByText("Start sharing").click();
  await pop.getByText("Stop sharing").waitFor({ timeout: 6000 });
  await page.evaluate(() => window.__seamuxDemo.guestsPrompting());
  const kick = pop.locator('.sp-kick[data-k^="kick:"]');
  await kick.nth(1).waitFor({ timeout: 4000 });
  await kick.first().focus();
  const onKey = () => page.evaluate(() => document.activeElement?.dataset?.k ?? "");
  const mine = await onKey();
  await sleep(1300);
  check(mine && (await onKey()) === mine, "a redraw keeps the focus on the same guest", [mine, await onKey()]);
  await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("share_kick", { id: Number(id) }), mine.split(":")[1]);
  await sleep(1300);
  check((await kick.count()) === 1 && (await pop.evaluate((p) => p === document.activeElement)), "a guest who left hands nobody else's Kick the focus", [await kick.count(), await onKey()]);
  await page.keyboard.press("Escape");
  await sleep(300);
  check((await pop.isHidden()) && (await drop.isVisible()), "Escape closes the popover, not the Bosun");
  check(await page.evaluate(() => document.activeElement?.classList.contains("bosun-share")), "and the focus goes back to Share");
} catch (e) {
  check(false, `it ran to the end: ${e.message.split("\n").slice(0, 3).join(" ")}`);
  await shot("failed");
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `bosun side probe: ${bad} failed` : "bosun side probe: all passed");
process.exit(bad ? 1 : 0);
