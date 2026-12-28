#!/usr/bin/env node
// The composer's @ menu (?chat=long, mock.js): files lead and plans follow, a
// pick goes into the sentence as @path, lines and folders and typed paths
// work, the places down its side change by key and by click, the search widens
// by itself, sessions are found by words and become chips, Enter pressed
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
  const place = () => menu.locator('.at-place[aria-pressed="true"] span').innerText({ timeout: 2000 }).catch(() => "");
  const n = (name) => menu.locator(".at-place", { hasText: name }).locator("small").innerText();
  /** A key, then its search. */
  const press = async (k) => {
    await box.press(k);
    await page.waitForTimeout(60);
    await still();
  };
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

  // A folder: → opens it, Enter adds it.
  await type("@styles");
  await press("ArrowRight");
  check((await v()) === "@web/styles/" && (await names()).join() === "checkout.css,coupon-field.css", "→ opens a folder", [await v(), await names()]);
  await type("@styles");
  await press("Tab");
  await press("ArrowRight");
  check((await names()).join() === "checkout.css,coupon-field.css" && (await place()) === "This worktree", "from All repos too, back in this worktree", [await names(), await place()]);
  await type("@designs");
  const foot = await menu.locator(".at-foot").innerText();
  check((await on()) === "my designs/" && !/open folder/.test(foot), "a folder with a space in its path is added, not opened", [await on(), foot]);
  await type("@styles");
  await box.press("ArrowLeft");
  await press("ArrowRight");
  check((await v()) === "@styles", "→ inside the word only moves the caret", await v());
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

  // Wider: by itself when the worktree has nothing, and by ⇥.
  await type("@refund");
  check(/other repos/.test(await menu.locator(".at-h").first().innerText()) && (await on()) === "", "nothing here: the other repos are searched, none picked for you", await names());
  await shoot("widened");
  await box.press("ArrowDown");
  await box.press("Enter");
  check((await v()) === "@~/code/shop-admin/src/reports/refund-export.ts ", "↓ and Enter take the first, named from home", await v());
  await type("@coupon");
  await press("Tab");
  check((await place()) === "All repos" && (await names()).includes("CouponTable.tsx"), "⇥ searches every repo", await names());
  await box.press("Tab");
  await page.waitForTimeout(100);
  check((await names()).includes("CouponTable.tsx"), "the repos answer while the Mac is searched", await names());
  await still();
  check((await names()).includes("Coupon launch brief.pdf"), "then the Mac's files join them", await names());
  await page.waitForTimeout(160);
  await shoot("mac");
  await menu.locator(".at-place", { hasText: "This worktree" }).click();
  await still();
  check(!(await names()).includes("CouponTable.tsx") && (await box.evaluate((b) => b === document.activeElement)), "a click on a place searches there and keeps the box", await names());

  // Enter takes the row that is lit, not one the Mac's answer would put there.
  await type("@refund");
  await press("Tab");
  await press("Tab");
  const top = await on();
  await box.fill("");
  await type("@refund");
  await press("Tab");
  await box.press("Tab");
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
  await type("@coupon");
  await press("Tab");
  await box.fill("");
  await type("@");
  await press("Tab");
  await box.pressSequentially("~/code/sh");
  await page.waitForTimeout(60);
  await still();
  await press("Tab");
  await press("Shift+Tab");
  await box.fill("@cou");
  await page.waitForTimeout(60);
  await still();
  check((await place()) === "All repos", "a typed path leaves the place as it was", await place());

  // Sessions: by any of their words, spaces and all; a pick is a chip.
  await type("ask @coupon");
  await page.waitForTimeout(500);
  check((await n("Sessions")) === "4" && (await n("This worktree")) !== "" && (await n("This Mac")) === "", "typing that rests counts the sessions, and not the Mac", [await n("Sessions"), await n("This worktree"), await n("This Mac")]);
  await press("Shift+Tab");
  check((await place()) === "Sessions" && (await menu.locator(".at-h").allInnerTexts()).join() === "Open sessions,Past sessions", "⇧⇥ goes round to the sessions", await place());
  check((await on()) === "coupon-admin" && /shop-admin · waiting for you, 4 min/.test(await menu.locator(".at-row.on").innerText()), "an open one says what it is doing", await menu.locator(".at-row.on").innerText());
  check(/default to this month/.test(await menu.locator(".at-look").innerText()), "and what it last said", await menu.locator(".at-look").innerText());
  await shoot("sessions");
  await box.pressSequentially(" stack");
  await page.waitForTimeout(100);
  await still();
  check((await names()).join() === "Stack coupons with sale prices", "words with a space between find a past one", await names());
  await shoot("session-past");
  await box.press("Enter");
  const chips = view.locator(".turn-chip.ref");
  check((await v()) === "ask " && (await chips.innerText()).includes("Stack coupons with sale prices"), "which becomes a chip", await v());
  check(/4d1720f1-de6f-498e-b58e-cc8b66b09021\.jsonl/.test((await chips.getAttribute("title")) ?? ""), "that names its transcript", await chips.getAttribute("title"));
  await view.locator(".turn-chip-x").first().click();
  await type("ask @");
  await press("Shift+Tab");
  await press("Meta+Enter");
  check((await v()) === "ask @" && (await place()) === "Sessions" && (await chips.count()) === 1, "⌘↵ adds one and is ready for another session", [await v(), await place()]);
  await box.press("Enter");
  check((await v()) === "ask " && (await chips.count()) === 1, "the same one twice is one chip", await chips.count());
  await view.locator(".turn-chip-x").first().click();
  await type("ask @");
  await press("Shift+Tab");
  await box.pressSequentially("coupon zq");
  await page.waitForTimeout(150);
  check(await menu.isHidden(), "words no session has are the sentence going on");
  await press("Backspace");
  await press("Backspace");
  check((await menu.isVisible()) && (await place()) === "Sessions", "taking them back goes on with the search");
  await box.pressSequentially("zq");
  await page.waitForTimeout(150);
  await box.press("Meta+a");
  await press("Backspace");
  await type("ask @coupon");
  check((await place()) === "This worktree", "an emptied box starts over in this worktree", await place());
  await box.press("Escape");
  await type("@coupon");
  await press("Shift+Tab");
  // The app loses the front to another one, and gets it back.
  await box.evaluate((b) => {
    document.hasFocus = () => false;
    b.dispatchEvent(new FocusEvent("blur"));
    delete document.hasFocus;
  });
  check(await menu.isVisible(), "another app in front leaves the menu be");
  await box.press("Escape");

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

  await box.fill('Why does @web/checkout/CouponField.js#L10-16 not do what @"docs/*new* #412 notes.md" says?');
  await box.press("Escape");
  await box.press("Enter");
  const mine = view.locator(".chat-msg-u").last();
  const chip = mine.locator(".chat-ref.r-file").first();
  await chip.waitFor({ timeout: 5000 });
  check((await chip.innerText()) === "web/checkout/CouponField.js:10-16", "a sent @path is a chip that opens the file", await chip.innerText());
  check((await mine.innerText()).includes('@"docs/*new* #412 notes.md"') && (await mine.locator("em, .r-gh").count()) === 0, "a quoted path is not cut up by its marks", await mine.innerText());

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

  // The plan page folded away: the places are at the side, the look under
  // the list with the width to itself.
  await page.setViewportSize({ width: 1900, height: 900 });
  await type("@CouponField.js:10-16");
  const at2 = await menu.evaluate((e) => ["rail", "list", "look"].map((c) => e.querySelector(`.at-${c}`).getBoundingClientRect()).map((r) => [r.left, r.top, r.right, r.bottom].map(Math.round)));
  check(at2[0][2] <= at2[1][0] && at2[1][3] <= at2[2][1] && at2[2][3] - at2[2][1] > 100, "a wide chat has the places at the side and the look under the list", at2);
  await shoot("wide");

  // Narrow: the look is below the list, and nothing sticks out.
  await page.setViewportSize({ width: 1100, height: 700 });
  await type("@coupon");
  const wide = await menu.evaluate((e) => ({ over: e.scrollWidth - e.clientWidth, w: e.clientWidth, top: e.getBoundingClientRect().top, beside: e.classList.contains("beside") }));
  check(wide.over <= 0 && wide.top >= 0 && !wide.beside, "a narrow pane fits the menu", wide);
  await shoot("narrow");

  // Last, since it leaves this chat: an open session's workspace.
  await type("@coupon");
  await press("Shift+Tab");
  await box.press("Alt+Enter");
  const gone = await box.waitFor({ state: "hidden", timeout: 5000 }).then(() => true, () => false);
  if (shots) await page.screenshot({ path: join(shots, "went.png") });
  // Its name is on its card, and in the title bar once it is the one shown.
  const there = await page.getByText("docs-copy", { exact: true }).nth(1).waitFor({ timeout: 5000 }).then(() => true, () => false);
  check(gone && there, "⌥↵ goes to an open session's workspace");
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
