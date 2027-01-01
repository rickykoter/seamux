#!/usr/bin/env node
// The composer's @ menu (?chat=long, mock.js): files lead and plans follow, a
// pick goes into the sentence as @path, lines and folders and typed paths
// work, the places down its side change by key and by click, the search widens
// by itself, sessions are found by words and become chips, Enter pressed
// before the answer still takes it, a sent @path is a chip, an online place
// sends nothing until it is pressed, and words with spaces are searched for
// until they match nothing. With
// --shot DIR it saves pictures of the menu.
//
//   node docs/demo/app/files_probe.mjs
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const at = process.argv.indexOf("--shot");
const { browser, page, errors } = await launch({ scale: at > 0 ? 2 : 1 });
page.setDefaultTimeout(8000);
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
  const idle = async () => (await menu.isVisible()) && menu.evaluate((e) => e.classList.contains("idle"));
  const shoot = async (name) => {
    if (!shots) return;
    const b = await view.boundingBox();
    const m = await menu.boundingBox();
    const y = Math.max(b.y, m.y - 40);
    await page.screenshot({ path: join(shots, `${name}.png`), clip: { x: b.x, y, width: b.width, height: b.y + b.height - y } });
  };

  /** ⇧⇥ from the first place, over Artifacts, Slack, Google Drive, Notion and GitHub. */
  const sessions = async () => {
    for (let i = 0; i < 6; i++) await press("Shift+Tab");
  };

  /** The end of the chat and the composer, with no menu open. */
  const shoot2 = async (name) => {
    if (!shots) return;
    const b = await view.boundingBox();
    await page.screenshot({ path: join(shots, `${name}.png`), clip: { x: b.x, y: b.y + b.height - 260, width: b.width, height: 260 } });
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

  // Several words: each somewhere in the path, in any order.
  await type("fix @field coupon");
  check((await names())[0] === "CouponField.js" && (await menu.locator(".at-row.on mark").count()) > 0, "words in any order find a file", await names());
  await shoot("words");
  await box.press("Enter");
  check((await v()) === "fix @web/checkout/CouponField.js ", "and Enter takes it, words and all", await v());
  await type("fix @coupon please");
  check((await idle()) && (await names()).length === 0, "words no file has leave only the places", await names());
  await shoot("words-none");
  await box.press("ArrowLeft");
  check(await box.evaluate((b) => b.selectionStart === b.value.length - 1), "and the arrows are the box's again");
  await box.press("ArrowRight");
  await press("Tab");
  check((await place()) === "This Mac" && (await v()) === "fix @coupon please", "⇥ takes the words on, past the repos already looked in", await place());
  await press("Escape");
  check(await menu.isHidden(), "and Escape closes it");
  await type("fix @coupon please do. Then");
  check(await menu.isHidden(), "a sentence going on closes it");
  await type("open @web/checkout/route.js ");
  check(await menu.isHidden(), "a whole path and a space is done with");
  await type("open @route.js:12 ");
  check(await menu.isHidden(), "so is one with a line");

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

  // GitHub's first read is slow: letters and Enter meanwhile wait for it.
  await page.evaluate(() => { window.__github = { ms: 700 }; });
  await type("see @");
  await menu.locator(".at-place", { hasText: "GitHub" }).click();
  await box.pressSequentially("zebra");
  await box.press("Enter");
  await still();
  const hubDid = await page.evaluate(() => [window.__githubReads, (window.__githubAsked ?? []).length]);
  check(hubDid.join() === "1,0" && (await names()).join() === "Search GitHub for “zebra”", "letters and Enter before GitHub's list is here make one read, and send nothing", [hubDid, await names()]);
  await box.press("Escape");
  await page.evaluate(() => { window.__github = {}; });

  // Sessions: by any of their words, spaces and all; a pick is a chip.
  await type("ask @coupon");
  await page.waitForTimeout(500);
  check((await n("Sessions")) === "4" && (await n("This worktree")) !== "" && (await n("This Mac")) === "", "typing that rests counts the sessions, and not the Mac", [await n("Sessions"), await n("This worktree"), await n("This Mac")]);
  await sessions();
  check((await place()) === "Sessions" && (await menu.locator(".at-h").allInnerTexts()).join() === "Open sessions,Past sessions", "⇧⇥ goes round to the sessions, past the online places", await place());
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
  await sessions();
  await press("Meta+Enter");
  check((await v()) === "ask @" && (await place()) === "Sessions" && (await chips.count()) === 1, "⌘↵ adds one and is ready for another session", [await v(), await place()]);
  await box.press("Enter");
  check((await v()) === "ask " && (await chips.count()) === 1, "the same one twice is one chip", await chips.count());
  await view.locator(".turn-chip-x").first().click();
  await type("ask @");
  await sessions();
  await box.pressSequentially("coupon zq");
  await page.waitForTimeout(150);
  check((await idle()) && /Nothing matches “coupon zq”/.test(await menu.innerText()), "words no session has leave only the places", await menu.innerText());
  await press("Backspace");
  await press("Backspace");
  check(!(await idle()) && (await place()) === "Sessions" && (await names()).length > 0, "taking them back goes on with the search");
  await box.pressSequentially("zq");
  await page.waitForTimeout(150);
  await box.press("Meta+a");
  await press("Backspace");
  await type("ask @coupon");
  check((await place()) === "This worktree", "an emptied box starts over in this worktree", await place());
  await box.press("Escape");
  await type("@coupon");
  await sessions();
  // The app loses the front to another one, and gets it back.
  await box.evaluate((b) => {
    document.hasFocus = () => false;
    b.dispatchEvent(new FocusEvent("blur"));
    delete document.hasFocus;
  });
  check(await menu.isVisible(), "another app in front leaves the menu be");
  await box.press("Escape");

  // Online: nothing goes until it is pressed.
  const ask = menu.locator(".at-ask");
  const asked = () => page.evaluate(() => (window.__onlineAsked ?? []).map((a) => `${a.place}: ${a.q}`));
  const online = async (p, set = {}) => {
    await page.evaluate((s) => { window.__online = s; }, set);
    await menu.locator(".at-place", { hasText: p }).click();
    await page.waitForTimeout(60);
  };
  const opened = () => page.evaluate(() => window.__opened ?? []);
  await page.evaluate(() => {
    const was = window.__TAURI_INTERNALS__.invoke;
    window.__opened = [];
    window.__TAURI_INTERNALS__.invoke = (c, a, o) => (c === "open_url" ? (window.__opened.push(a.url), Promise.resolve()) : was(c, a, o));
  });
  await type("see @");
  await online("Notion", { ms: 400, says: 5100 });
  check(/^Search Notion\n/.test(await ask.innerText()), "a bare @ in Notion asks for words", await ask.innerText());
  await press("Enter");
  check((await v()) === "see @" && !(await asked()).length, "and Enter sends nothing there", await asked());
  await box.pressSequentially("coupon launch");
  await page.waitForTimeout(500);
  check(/Search Notion for “coupon launch”\?/.test(await ask.innerText()) && /Nothing has been sent yet/.test(await ask.innerText()) && /about 1¢/.test(await ask.innerText()), "words wait for a press, which says what it costs", await ask.innerText());
  check(!(await asked()).length && (await n("Notion")) === "", "typing sent nothing", await asked());
  await shoot("online-ready");
  await box.press("Enter");
  await page.waitForTimeout(150);
  check(/Starting Claude/.test(await ask.innerText()) && (await ask.locator(".at-press").innerText()).startsWith("Stop"), "Enter starts it, and says so", await ask.innerText());
  await ask.getByText("Claude is ready").waitFor({ timeout: 3000 });
  await shoot("online-searching");
  await menu.locator(".at-row").first().waitFor({ timeout: 3000 });
  await page.waitForTimeout(100);
  check((await names()).length === 4 && /^4 results from Notion · 5\.1 s · used 0\.7¢/.test(await menu.locator(".at-h").innerText()), "the results say what they took and cost", await menu.locator(".at-h").innerText());
  check((await n("Notion")) === "4" && (await asked()).join() === "notion: coupon launch", "one search was made", await asked());
  check(await menu.locator(".at-again").isEnabled(), "and can be asked for again");
  await shoot("online-results");
  await box.press("Alt+Enter");
  await menu.locator(".at-look .at-press").click();
  check((await opened()).length === 2 && /^https:\/\/app\.notion\.com\/p\//.test((await opened())[0]) && (await menu.isVisible()), "⌥↵ and the look's button open it in the browser, and the menu stays", await opened());
  await box.press("Meta+Enter");
  await box.press("ArrowDown");
  check((await chips.count()) === 1 && (await names()).length === 4 && (await menu.locator(".at-row").first().innerText()).includes("added"), "⌘↵ adds one and keeps the results", await chips.count());
  await box.press("Enter");
  check((await v()) === "see " && (await chips.count()) === 2 && (await menu.isHidden()), "Enter adds another and closes", await v());
  await chips.first().locator(".turn-chip-l").click();
  check((await opened()).length === 3, "a chip's name opens its page", await opened());
  await shoot2("online-chips");
  await type("see @");
  await online("Notion");
  await box.pressSequentially("coupon launch");
  await page.waitForTimeout(60);
  check((await names()).length === 4 && (await asked()).length === 1, "the same words again show what was found, with no new search", await asked());
  await box.press("Meta+Enter");
  await box.press("Escape");
  check((await v()) === "see " && (await menu.isHidden()), "Escape after ⌘↵ takes the search's words away", await v());
  await type("see @");
  await online("Notion", { ms: 300 });
  await box.pressSequentially("coupon launch");
  await page.waitForTimeout(60);
  await menu.locator(".at-again").click();
  await page.waitForTimeout(60);
  await box.press("Escape");
  check((await names()).length === 4, "stopping a second search keeps what the first one found", await names());
  await menu.locator(".at-again").click();
  await page.waitForTimeout(900);
  await box.press("Meta+Enter");
  await box.evaluate((b) => b.blur());
  check((await v()) === "see " && (await menu.isHidden()), "leaving the box after ⌘↵ takes them away too", await v());
  while (await view.locator(".turn-chip-x").count()) await view.locator(".turn-chip-x").first().click();

  await type("@budget");
  await online("Google Drive", { ms: 400 });
  check(/under 1¢/.test(await ask.innerText()), "once Claude is up a search costs less", await ask.innerText());
  await box.press("Enter");
  await page.waitForTimeout(100);
  await online("Notion", { ms: 400 });
  check(/Google Drive is still being searched/.test(await ask.innerText()) && (await ask.locator(".at-press").count()) === 0, "one search at a time", await ask.innerText());
  await box.press("Shift+Tab");
  await press("Tab");
  await press("Tab");
  await box.press("Escape");
  check((await menu.isVisible()) && /Search Google Drive for “budget”\?/.test(await ask.innerText()), "Escape stops the search and leaves the menu", await ask.innerText());
  await page.waitForTimeout(900);
  check((await names()).length === 0 && /Search Google Drive/.test(await ask.innerText()), "and nothing comes of it later", await names());
  await box.press("Enter");
  await page.waitForTimeout(100);
  await box.fill("");
  await page.waitForTimeout(900);
  await type("@budget");
  await online("Google Drive", { ms: 30, fail: "slow" });
  check(/Search Google Drive for/.test(await ask.innerText()), "a menu that closes stops its search", await ask.innerText());
  await box.press("Enter");
  await page.waitForTimeout(200);
  check(/did not answer in 20 seconds/.test(await ask.innerText()) && /not known/.test(await ask.innerText()) && /Try again/.test(await ask.innerText()), "a slow one says so, and waits for a press", await ask.innerText());
  await shoot("online-slow");
  const tries = (await asked()).length;
  await page.waitForTimeout(600);
  check((await asked()).length === tries, "it does not try again by itself");
  await page.evaluate(() => { window.__online = { ms: 30, signin: ["drive"] }; });
  await box.press("Enter");
  await page.waitForTimeout(200);
  check(/not signed in to Google Drive/.test(await ask.innerText()) && (await n("Google Drive")) === "sign in", "signed out says where to sign in", await ask.innerText());
  await shoot("online-signin");
  await box.press("Enter");
  check((await opened()).at(-1) === "https://claude.ai/settings/connectors", "and Enter opens it", await opened());
  await page.evaluate(() => { window.__online = { ms: 30 }; window.dispatchEvent(new Event("focus")); });
  await page.waitForTimeout(250);
  check(/Search Google Drive for/.test(await ask.innerText()), "back from signing in, it is looked at again", await ask.innerText());
  await box.pressSequentially(" zq");
  await box.press("Enter");
  await page.waitForTimeout(250);
  check(/Google Drive has nothing for “budget zq”/.test(await ask.innerText()), "nothing found says so", await ask.innerText());
  await box.press("Escape");
  await box.fill("");
  // Sent: the chip's page is a link in the message.
  await type("@");
  await online("Notion");
  await box.pressSequentially("coupon launch");
  await page.waitForTimeout(60);
  await box.press("Enter");
  await box.pressSequentially("Is this still right?");
  await box.press("Enter");
  const told = view.locator(".chat-msg-u").last();
  await told.getByText("Is this still right?").waitFor({ timeout: 5000 });
  check((await told.locator('a[href^="https://app.notion.com/p/"]').count()) === 1, "a sent page is a link in the message", await told.innerHTML());
  await shoot2("online-sent");

  // GitHub: the recent ones for free, and a search of the rest by a press.
  while (await view.locator(".turn-chip-x").count()) await view.locator(".turn-chip-x").first().click();
  const hubAsked = () => page.evaluate(() => window.__githubAsked ?? []);
  await type("see @");
  await online("GitHub");
  await still();
  check((await names()).length === 9 && (await names())[0] === "#412 Coupons stack with sales" && (await names()).at(-1) === "Cart total rounds down (#398)", "GitHub lists recent PRs and issues, then branches, then commits", await names());
  await shoot("github");
  await box.pressSequentially("coupon shop");
  await page.waitForTimeout(80);
  check((await names()).join() === "#412 Coupons stack with sales,#88 Coupon table forgets its month,dev/coupon-stacking,Stack a coupon after the sale price,Search GitHub for “coupon shop”" && (await n("GitHub")) === "4", "words match titles, repos, branches and commits", [await names(), await n("GitHub")]);
  await box.press("Backspace");
  for (let i = 0; i < 4; i++) await box.press("Backspace");
  await page.waitForTimeout(80);
  await shoot("github-typed");
  await box.press("Enter");
  check((await v()) === "see " && (await chips.innerText()).includes("#412") && !(await hubAsked()).length, "Enter takes the match and searches nothing", await hubAsked());
  check((await chips.first().locator(".turn-chip-l").getAttribute("title")) === "Open in GitHub", "its chip opens it in GitHub");
  await view.locator(".turn-chip-x").first().click();
  await type("see @");
  await online("GitHub");
  await still();
  await box.pressSequentially("coupon");
  await page.waitForTimeout(80);
  await box.press("ArrowUp");
  check(/costs nothing/.test(await menu.locator(".at-look").innerText()) && !(await hubAsked()).length, "the last row says a search is free", await menu.locator(".at-look").innerText());
  await box.press("Enter");
  await page.waitForTimeout(450);
  check((await hubAsked()).join() === "coupon" && /^4 found by searching GitHub/.test(await menu.locator(".at-h").first().innerText()) && (await names()).includes("#7 Coupon codes are case sensitive"), "Enter on it finds older ones, and repos not here", [await hubAsked(), await names()]);
  check((await names()).filter((x) => x.startsWith("#412")).length === 1, "each once", await names());
  await shoot("github-found");
  await box.press("Alt+Enter");
  check(/^https:\/\/github\.com\/acme\//.test((await opened()).at(-1)), "⌥↵ opens it", (await opened()).at(-1));
  await box.press("Escape");
  await page.evaluate(() => { window.__github = { fail: "API rate limit exceeded" }; });
  await type("see @");
  await online("GitHub");
  await still();
  await box.pressSequentially("zebra");
  await page.waitForTimeout(80);
  await box.press("Enter");
  await page.waitForTimeout(450);
  check(/rate limit exceeded/.test(await menu.locator(".at-list").innerText()) && (await names()).join() === "Try again", "a search that failed says why, and waits", await names());
  await box.press("Escape");
  await page.evaluate(() => { window.__github = {}; });
  await box.fill("");

  // Slack: public channels by Enter, the private ones by a press of their own.
  while (await view.locator(".turn-chip-x").count()) await view.locator(".turn-chip-x").first().click();
  await type("see @coupon launch");
  check(await idle(), "words from a file search");
  await online("Slack", { ms: 200, says: 3100 });
  check(/Search Slack for “coupon launch”\?/.test(await ask.innerText()) && (await ask.locator(".at-press").allInnerTexts()).map((t) => t.replace(/\s+/g, " ")).join() === "Search public channels ↵,Private channels and DMs too ⌘↵", "go on to Slack, which has a press for each", await ask.innerText());
  await shoot("slack-ready");
  await box.press("Enter");
  await page.waitForTimeout(700);
  check((await asked()).at(-1) === "slack: coupon launch" && (await names()).length === 4 && (await names()).at(-1) === "Search private channels and DMs too", "Enter searches the public ones", [await asked(), await names()]);
  check(/^3 results from Slack’s public channels · 3\.1 s/.test(await menu.locator(".at-h").first().innerText()), "and says so", await menu.locator(".at-h").first().innerText());
  await shoot("slack-public");
  const asks = (await asked()).length;
  await box.press("ArrowUp");
  check((await asked()).length === asks && /Nothing has been sent for the private ones/.test(await menu.locator(".at-look").innerText()), "its last row says what it would search", await menu.locator(".at-look").innerText());
  await box.press("Meta+Enter");
  await page.waitForTimeout(700);
  check((await asked()).at(-1) === "slack-all: coupon launch" && (await names()).length === 4 && /^4 results from all of your Slack/.test(await menu.locator(".at-h").first().innerText()), "and ⌘↵ on it, as in the pane, searches them", [await asked(), await names()]);
  await box.press("Alt+Enter");
  check(/^https:\/\/shop\.slack\.com\/archives\//.test((await opened()).at(-1)), "⌥↵ opens the message in Slack", (await opened()).at(-1));
  await box.press("Enter");
  check((await v()) === "see " && (await chips.count()) === 1, "Enter makes it a chip", await v());
  await view.locator(".turn-chip-x").first().click();
  await type("see @");
  await online("Slack", { ms: 30 });
  await box.pressSequentially("budget");
  await box.press("Enter");
  await page.waitForTimeout(200);
  check(/Slack’s public channels have nothing for “budget”/.test(await ask.innerText()) && (await ask.locator(".at-press").count()) === 1, "none in public offers the private ones", await ask.innerText());
  await shoot("slack-none");
  await box.press("Enter");
  await page.waitForTimeout(200);
  check((await names()).length === 1 && (await asked()).at(-1) === "slack-all: budget", "which has one", await names());
  await box.press("Escape");
  await type("see @");
  await online("Slack", { ms: 30 });
  await box.pressSequentially("signed off");
  await box.press("Meta+Enter");
  await page.waitForTimeout(200);
  check((await asked()).at(-1) === "slack-all: signed off" && (await names()).length === 1, "⌘↵ searches them all at once", await asked());
  await box.press("Escape");
  await box.fill("");

  // Artifacts: this Mac's are free and come first; the search is its own row.
  while (await view.locator(".turn-chip-x").count()) await view.locator(".turn-chip-x").first().click();
  const before = (await asked()).length;
  const heads2 = () => menu.locator(".at-h").allInnerTexts();
  await type("see @");
  await online("Artifacts", { ms: 400 });
  await still();
  check((await names()).length === 3 && (await ask.isHidden()), "Artifacts lists what this Mac published, before anything is typed", await names());
  await box.pressSequentially("coupon");
  await page.waitForTimeout(60);
  check((await names()).join() === "Coupon launch dashboard,Coupon field, three layouts,Search claude.ai for “coupon”" && (await on()) === "Coupon launch dashboard", "a match here is lit, and the search is the last row", await names());
  check((await n("Artifacts")) === "2" && /under 1¢/.test(await menu.locator(".at-row").last().innerText()), "the row says what it costs", await menu.locator(".at-row").last().innerText());
  await shoot("artifacts-ready");
  await box.press("Enter");
  check((await chips.count()) === 1 && (await v()) === "see " && (await asked()).length === before, "Enter takes the match and sends nothing", await asked());
  check((await chips.first().locator(".turn-chip-l").getAttribute("title")) === "Open in claude.ai", "its chip opens it in claude.ai");
  await type("see @");
  await online("Artifacts", { ms: 400 });
  await box.pressSequentially("coupon");
  await page.waitForTimeout(60);
  await box.press("ArrowUp");
  check(/Nothing has been sent yet/.test(await menu.locator(".at-look").innerText()), "↑ goes to the search, and the look says what it sends", await menu.locator(".at-look").innerText());
  await box.press("Meta+Enter");
  check((await asked()).length === before, "⌘↵ on it sends nothing");
  await box.press("Enter");
  await page.waitForTimeout(150);
  check((await asked()).at(-1) === "artifact: coupon" && (await ask.isVisible()) && (await names()).length === 2, "Enter on it searches, and what was found here stays", await names());
  await shoot("artifacts-searching");
  await box.press("Escape");
  check((await menu.isVisible()) && (await names()).length === 3, "Escape stops it", await names());
  await page.evaluate(() => { window.__online = { ms: 30, fail: "It broke" }; });
  await menu.locator(".at-row").last().click();
  await page.waitForTimeout(250);
  check((await names()).at(-1) === "Try again" && (await heads2()).includes("It broke") && /not try again by itself/.test(await menu.locator(".at-list").innerText()), "one that failed says so and waits", await names());
  await page.evaluate(() => { window.__online = { ms: 200, says: 2600 }; });
  await menu.locator(".at-row").last().click();
  await box.press("ArrowDown");
  const kept = await on();
  await page.waitForTimeout(700);
  check((await names()).length === 4 && /^4 results from claude\.ai · 2\.6 s/.test((await heads2())[0]), "what it finds comes first, each once", [await names(), await heads2()]);
  check((await on()) === kept, "and the row moved to stays lit", [await on(), kept]);
  await shoot("artifacts-found");
  await box.press("Alt+Enter");
  check(/^https:\/\/claude\.ai\/artifact\//.test((await opened()).at(-1)), "⌥↵ opens it", (await opened()).at(-1));
  await box.press("Escape");
  await type("@errors");
  await online("Artifacts", { ms: 30 });
  await box.press("ArrowUp");
  await box.press("Enter");
  await page.waitForTimeout(250);
  await box.fill("");
  await type("@zebra");
  await online("Artifacts", { ms: 30 });
  check(/Search claude\.ai for “zebra”\?/.test(await ask.innerText()), "with none here, the pane asks as the others do", await ask.innerText());
  await box.press("Escape");
  await box.fill("");
  while (await view.locator(".turn-chip-x").count()) await view.locator(".turn-chip-x").first().click();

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

  // Enter before the answer to a finished path still sends.
  await box.fill("");
  await box.pressSequentially("read @web/checkout/route.js ");
  await box.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".chat-input")].every((b) => !b.value), null, { timeout: 3000 }).then(() => check(true, "Enter right after a finished path sends"), () => check(false, "Enter right after a finished path sends"));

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
  await sessions();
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
