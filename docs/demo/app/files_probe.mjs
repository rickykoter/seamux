#!/usr/bin/env node
// The composer's @ menu as a file finder (?chat=long, mock.js): files lead
// and plans follow, a pick goes into the sentence as @path, lines and folders
// and typed paths work, the search widens by key and by itself, Enter pressed
// before the answer still takes it, and a sent @path is a chip. With
// --shot DIR it saves pictures of the menu.
//
//   node docs/demo/app/files_probe.mjs
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const at = process.argv.indexOf("--shot");
const { browser, page, errors } = await launch({ scale: at > 0 ? 2 : 1 });
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const shots = at > 0 ? process.argv[at + 1] : "";
if (shots) mkdirSync(shots, { recursive: true });

try {
  await page.goto(`${srv.url}?chat=long`);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
  const view = page.locator(".chat-view").first();
  await view.locator(".chat-feed").getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  const box = view.locator(".chat-input");
  const menu = view.locator(".at-menu");
  const v = () => box.inputValue();
  const names = () => menu.locator(".at-row .at-name").allInnerTexts();
  const on = () => menu.locator(".at-row.on .at-name").innerText({ timeout: 2000 }).catch(() => "");
  const still = () => page.waitForFunction(() => ![...document.querySelectorAll('.at-list')].some((l) => l.getAttribute("aria-busy") === "true"), null, { timeout: 5000 });
  const type = async (text) => {
    await box.fill("");
    await box.pressSequentially(text);
    await page.waitForTimeout(60);
    await still();
    await page.waitForTimeout(160);
  };
  const shoot = async (name) => {
    if (!shots) return;
    const b = await view.boundingBox();
    const m = await menu.boundingBox();
    const y = Math.max(b.y, m.y - 40);
    await page.screenshot({ path: join(shots, `${name}.png`), clip: { x: b.x, y, width: b.width, height: b.y + b.height - y } });
  };

  await type("@");
  const heads = await menu.locator(".at-h").allInnerTexts();
  check(heads.length === 2 && /changed/i.test(heads[0]) && /^Plans/.test(heads[1]), "a bare @ has near files, then plans and PRs", heads);
  check((await names())[0] === "CouponField.js" || (await names())[0] === "route.js", "what Claude used or changed leads", await names());
  await shoot("start");

  await type("why does @coupon");
  check((await on()).startsWith("CouponField"), "a name's start is first", await names());
  check((await menu.locator(".at-row.on mark").first().innerText()).toLowerCase() === "coupon", "the letters that matched are marked");
  await menu.locator(".at-code").waitFor({ timeout: 3000 });
  await shoot("search");
  const up = await v();
  await box.press("ArrowDown");
  const second = await on();
  check(second !== "" && (await v()) === up, "↓ moves the pick, not the caret", second);
  await box.press("ArrowUp");
  await box.press("Enter");
  check((await v()) === "why does @web/checkout/CouponField.js ", "Enter puts the path in the sentence", await v());
  check(await menu.isHidden(), "and the menu closes");

  await type("look at @CouponField.js:10-16");
  check((await menu.locator(".at-code .on").count()) === 7, "lines are lit in the look", await menu.locator(".at-code .on").count());
  await shoot("lines");
  await box.press("Enter");
  check((await v()) === "look at @web/checkout/CouponField.js#L10-16 ", "and go with the path", await v());

  await type("@launch");
  await box.press("Enter");
  check((await v()) === '@"docs/launch notes.md" ', "a path with a space is quoted", await v());

  // A folder: Tab opens it, Enter adds it.
  await type("@styles");
  await box.press("Tab");
  await still();
  await page.waitForTimeout(100);
  check((await v()) === "@web/styles/" && (await names()).join() === "checkout.css,coupon-field.css", "Tab opens a folder", [await v(), await names()]);
  await type("@styles");
  await box.press("Shift+Tab");
  await still();
  await box.press("Tab");
  await page.waitForTimeout(60);
  await still();
  check((await names()).join() === "checkout.css,coupon-field.css" && (await menu.locator('.at-scope[aria-pressed="true"]').innerText()) === "This worktree", "from All repos too, back in this worktree", await names());
  await type("@styles");
  await box.press("Enter");
  check((await v()) === "@web/styles/ ", "Enter adds the folder", await v());

  // ⌘↵ adds and goes on.
  await type("compare @route");
  await box.press("Meta+Enter");
  await still();
  check((await v()) === "compare @web/checkout/route.js @" && (await menu.isVisible()), "⌘↵ adds it and is ready for the next", await v());
  await box.pressSequentially("cart-total");
  // Before the search has answered.
  await box.press("Enter");
  await page.waitForTimeout(400);
  check((await v()) === "compare @web/checkout/route.js @web/cart/cart-total.js ", "Enter before the answer takes what was meant", await v());

  // Wider: by itself when the worktree has nothing, and by ⇧⇥.
  await type("@refund");
  check(/other repos/.test(await menu.locator(".at-h").first().innerText()) && (await on()) === "", "nothing here: the other repos are searched, none picked for you", await names());
  await shoot("widened");
  await box.press("Tab");
  check((await v()) === "@~/code/shop-admin/src/reports/refund-export.ts ", "Tab takes the first, named from home", await v());
  await type("@coupon");
  await box.press("Shift+Tab");
  await still();
  check((await menu.locator('.at-scope[aria-pressed="true"]').innerText()) === "All repos" && (await names()).includes("CouponTable.tsx"), "⇧⇥ searches every repo", await names());
  await box.press("Shift+Tab");
  await page.waitForTimeout(100);
  check((await names()).includes("CouponTable.tsx"), "the repos answer while the Mac is searched", await names());
  await still();
  check((await names()).includes("Coupon launch brief.pdf"), "then the Mac's files join them", await names());
  await page.waitForTimeout(160);
  await shoot("mac");
  await menu.locator(".at-scope", { hasText: "This worktree" }).click();
  await still();
  check(!(await names()).includes("CouponTable.tsx") && (await box.evaluate((b) => b === document.activeElement)), "a click on a scope searches there and keeps the box", await names());

  // Enter takes the row that is lit, not one the Mac's answer would put there.
  await type("@refund");
  await box.press("Shift+Tab");
  await still();
  await box.press("Shift+Tab");
  await still();
  const top = await on();
  await box.fill("");
  await type("@refund");
  await box.press("Shift+Tab");
  await still();
  await box.press("Shift+Tab");
  await page.waitForTimeout(150);
  const lit = await on();
  await box.press("Enter");
  await page.waitForTimeout(700);
  check(top === "refund.pdf" && lit === "refund-export.ts" && (await v()) === "@~/code/shop-admin/src/reports/refund-export.ts ", "Enter while the Mac is searched takes the row that is lit", [top, lit, await v()]);

  await type("@~/code/sh");
  check((await names()).join() === "shop/,shop-admin/", "a typed path lists its folder", await names());
  await box.press("Tab");
  await still();
  check((await v()) === "@~/code/shop/", "and Tab goes on into it", await v());

  // Escape stays closed for that word.
  await type("use @coupon");
  await box.press("Escape");
  await box.pressSequentially("s");
  await page.waitForTimeout(200);
  check((await menu.isHidden()) && (await v()) === "use @coupons", "Escape closes it for the rest of the word", await v());
  await box.pressSequentially(" @c");
  await still();
  check(await menu.isVisible(), "the next @ opens it again");

  // A PR named outright, as before: a chip.
  await type("@412");
  await box.press("Enter");
  check((await v()) === "" && (await view.locator(".turn-chip.ref").innerText()).includes("#412"), "a PR is still a chip", await v());
  await view.locator(".turn-chip-x").first().click();

  // Nothing at all: Enter is still send.
  await type("@zzzzqq");
  check((await menu.locator(".at-none").count()) === 1, "no match says so");
  await box.fill("");

  await box.fill("Why does @web/checkout/CouponField.js#L10-16 swallow the reason?");
  await box.press("Escape");
  await box.press("Enter");
  const chip = view.locator(".chat-msg-u .chat-ref.r-file").last();
  await chip.waitFor({ timeout: 5000 });
  check((await chip.innerText()) === "web/checkout/CouponField.js:10-16", "a sent @path is a chip that opens the file", await chip.innerText());

  // Sent with the menu closed by Escape: the next message's @ opens it.
  await type("@coupon");
  await box.press("Escape");
  await box.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".chat-input")].every((b) => !b.value), null, { timeout: 5000 });
  await box.pressSequentially("@c");
  await still();
  check(await menu.isVisible(), "after a send, an @ in the same place opens it");

  // A shell command's @ is its own.
  await box.fill("");
  await view.locator(".chat-cmdbtn").click();
  await type("npm ls @web/styles");
  check((await menu.isHidden()) && (await v()) === "npm ls @web/styles", "no menu in command mode", await v());
  await box.fill("");
  await view.locator(".chat-cmdbtn").click();

  // The plan page folded away: the look is beside the list.
  await page.setViewportSize({ width: 1900, height: 900 });
  await type("@CouponField.js:10-16");
  check(await menu.evaluate((e) => e.classList.contains("beside")), "a wide chat has the look beside the list");
  await shoot("wide");

  // Narrow: the look is below the list, and nothing sticks out.
  await page.setViewportSize({ width: 1100, height: 700 });
  await type("@coupon");
  const wide = await menu.evaluate((e) => ({ over: e.scrollWidth - e.clientWidth, w: e.clientWidth, top: e.getBoundingClientRect().top, beside: e.classList.contains("beside") }));
  check(wide.over <= 0 && wide.top >= 0 && wide.beside === wide.w >= 620, "a narrow pane fits the menu", wide);
  await shoot("narrow");
} catch (e) {
  check(false, "the walk finished", e.message);
  if (shots) await page.screenshot({ path: join(shots, "failed.png") });
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `files probe: ${bad} failed` : "files probe: all passed");
process.exit(bad ? 1 : 0);
