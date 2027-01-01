#!/usr/bin/env node
// ⌘K's places (palette_online.ts) on the demo: it opens on the sessions as
// before; Tab goes to GitHub, Notion and the rest with the words kept; only
// a press sends them; what is found opens in the browser; Escape stops a
// search before it closes; frames and clicks leave a list be; a narrow
// window puts the places in a row.
//
//   node docs/demo/app/palette_probe.mjs [--shots DIR]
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
const shoot = async (name) => {
  if (!shots) return;
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shots}/palette-${name}.png` });
};

try {
  await page.goto(srv.url);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const pal = page.locator(".palette-card");
  const q = pal.locator(".palette-q");
  const place = () => pal.locator('.at-place[aria-pressed="true"] span').innerText();
  const count = (p) => pal.locator(".at-place", { hasText: p }).locator("small").innerText();
  const rows = pal.locator(".at-row");
  const pane = pal.locator(".at-ask");
  const foot = () => pal.locator(".palette-foot").innerText();
  const asked = () => page.evaluate(() => (window.__onlineAsked ?? []).map((a) => `${a.place}: ${a.q}`));
  const hubAsked = () => page.evaluate(() => (window.__githubAsked ?? []).length);
  const opened = () => page.evaluate(() => window.__opened ?? []);
  const to = async (p) => {
    for (let i = 0; i < 7 && (await place()) !== p; i++) await page.keyboard.press("Tab");
    check((await place()) === p, `⇥ gets to ${p}`, await place());
  };
  const open = async () => {
    await page.keyboard.press("Meta+k");
    await pal.locator(".palette-row").first().waitFor();
  };
  page.setDefaultTimeout(6000);
  await page.evaluate(() => {
    window.__online = { ms: 400, says: 2100 };
    const was = window.__TAURI_INTERNALS__.invoke;
    window.__opened = [];
    window.__TAURI_INTERNALS__.invoke = (c, a, o) => (c === "open_url" ? (window.__opened.push(a.url), Promise.resolve()) : was(c, a, o));
  });

  // ---- the sessions, as before ----
  await open();
  check((await place()) === "Sessions" && (await pal.locator(".search-p-head").isVisible()), "it opens on the sessions, with the preview");
  check((await q.getAttribute("placeholder")).startsWith("Search sessions"), "and says so in the box");
  await shoot("sessions");
  await page.keyboard.press("ArrowRight");
  check(await page.evaluate(() => !!document.activeElement.closest(".search-preview")), "→ goes to the preview's links and panes, which Tab no longer does");
  await page.keyboard.press("Escape");
  check((await pal.isVisible()) && (await q.evaluate((e) => e === document.activeElement)), "Escape goes back to the box");
  await page.keyboard.press("Shift+Tab");
  check((await place()) === "Artifacts", "⇧⇥ goes round to the last place", await place());
  await page.keyboard.press("Tab");

  // ---- a first read of GitHub that fails ----
  await page.evaluate(() => {
    const was = window.__TAURI_INTERNALS__.invoke;
    let once = true;
    window.__TAURI_INTERNALS__.invoke = (c, a, o) => (c === "chat_github" && once ? ((once = false), Promise.reject("the read broke")) : was(c, a, o));
  });
  await to("GitHub");
  await pal.locator(".at-none", { hasText: "the read broke" }).waitFor();
  await q.pressSequentially("c");
  await rows.first().waitFor();
  check(true, "a read of GitHub that failed is tried again on the next letter");
  await to("Sessions");

  // ---- GitHub: free matches, then a press ----
  await q.fill("coupon");
  check(Number(await count("Sessions")) > 0, "the sessions that match are counted", await count("Sessions"));
  await to("GitHub");
  await rows.first().waitFor();
  check((await q.inputValue()) === "coupon", "the words come along");
  check((await rows.count()) > 2 && (await hubAsked()) === 0, "GitHub's recent ones are listed and no words were sent", await hubAsked());
  check(/open in browser/.test(await foot()) && !(await pal.locator(".search-strip").isVisible()), "the keys are this place's", await foot());
  await shoot("github");
  await page.keyboard.press("Alt+Enter");
  await page.waitForFunction(() => (window.__opened ?? []).length === 1);
  check((await pal.isVisible()) && /^https:\/\/github\.com\//.test((await opened())[0]), "⌥↵ opens the picked one and stays", await opened());
  await rows.last().click();
  await page.waitForFunction(() => (window.__githubAsked ?? []).length === 1);
  check(true, "the last row searches GitHub, once");
  await pal.getByText(/found by searching GitHub/).waitFor();

  await q.fill("z");
  check(/Nothing recent on GitHub matches “z”/.test(await pal.locator(".at-list").innerText()), "a letter that matches nothing says so, not that there are none", await pal.locator(".at-list").innerText());

  // ---- a page's Lookout review ----
  const lo = pal.locator(".pal-lo");
  const say = (t) => lo.getByText(t).first().waitFor();
  const lookout = () => page.evaluate(() => document.querySelector(".r-mhead")?.textContent ?? "");
  const again = async (words) => {
    await open();
    await q.fill(words);
    await to("GitHub");
    await rows.first().waitFor();
  };
  await q.fill("398");
  await say("1 minor open");
  check(/1 minor open · .*2 commits since/.test(await lo.innerText()) && /increment 1/.test(await lo.innerText()) && /1 older/.test(await lo.innerText()), "a pull request shows its reviews, newest first", await lo.innerText());
  check(/open its review/.test(await foot()), "and the foot says ⌘↵ opens it", await foot());
  await shoot("lookout-found");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await say("of PR #398, which this commit merged");
  check(true, "a squash commit shows the review of its pull request");
  await page.keyboard.press("Meta+Enter");
  await pal.waitFor({ state: "hidden" });
  await page.waitForFunction(() => /cart-round/.test(document.querySelector(".r-mhead")?.textContent ?? ""));
  check(true, "⌘↵ opens it in the Lookout tab, however old it is");

  await again("rounds main");
  await say("default branch");
  check((await lo.locator(".at-press").count()) === 0 && !/⌘/.test(await foot()), "the default branch offers none to start", await foot());
  await q.fill("88");
  await pal.locator(".at-look-h", { hasText: "#88" }).waitFor();
  await page.waitForTimeout(200);
  check((await lo.count()) === 0, "nor does an issue");
  await q.fill("412");
  await say("No Lookout review of this pull request");
  check(/uses your Claude usage/.test(await lo.innerText()) && /start a review/.test(await foot()), "with none, it says what starting one uses", await lo.innerText());
  check((await page.evaluate(() => window.__reviewOfAsked.at(-1).branch)) === "dev/coupon-stacking", "its branch is looked for too");
  await shoot("lookout-none");
  await page.evaluate(() => { window.__reviewStart = { fail: "gh is not signed in" }; });
  await page.keyboard.press("Meta+Enter");
  await say("gh is not signed in");
  check((await pal.isVisible()) && /Try again/.test(await lo.innerText()), "one that did not start says why, here", await lo.innerText());
  await page.waitForTimeout(200);
  await page.evaluate(() => { window.__reviewStart = {}; });
  await lo.locator(".at-press").click();
  await pal.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector(".r-item.on"));
  check(/Find it on GitHub|Asking GitHub/.test(await page.locator(".review").innerText()), "starting one opens it in the Lookout tab as it runs", (await page.locator(".review").innerText()).slice(0, 300));
  await shoot("lookout-started");
  await again("412");
  await say("Running now");
  await page.keyboard.press("Meta+Enter");
  await pal.waitFor({ state: "hidden" });
  check(/coupon|412|shop/.test(await lookout()), "and ⌘K goes back to it while it runs", await lookout());
  await again("yellow");
  await say("No Lookout review of this pull request");
  await page.evaluate(() => { window.__reviewStart = { ms: 500 }; });
  await page.keyboard.press("Meta+Enter");
  await say("Starting");
  await to("Sessions");
  await page.waitForTimeout(900);
  check(await pal.isVisible(), "a start that ends once the person went elsewhere leaves them there");
  await page.keyboard.press("Escape");
  await pal.waitFor({ state: "hidden" });
  await page.evaluate(() => { window.__reviewStart = {}; });
  await again("a41c9e2");
  await say("No Lookout review of this commit");
  check((await rows.first().innerText()).includes("Stack a coupon"), "a commit is found by its sha", await rows.first().innerText());
  await shoot("lookout-commit");

  // ---- Notion: nothing leaves until Enter ----
  await q.fill("coupon launch");
  await to("Notion");
  await pane.getByText("Nothing has been sent yet").waitFor();
  await page.waitForTimeout(300);
  check((await asked()).length === 0, "typing and opening Notion send nothing", await asked());
  await shoot("notion-ready");
  await page.keyboard.press("Enter");
  await pal.locator(".at-ask.out").waitFor();
  check(/stop/.test(await foot()), "a search shows how far it is, and that Escape stops it", await foot());
  await page.keyboard.press("Escape");
  check((await pal.isVisible()) && (await pane.getByText("Nothing has been sent yet").isVisible()), "Escape stops the search and leaves ⌘K open");
  await page.keyboard.press("Enter");
  await rows.first().waitFor();
  check((await asked()).join() === "notion: coupon launch,notion: coupon launch", "Enter searches, once a press", await asked());
  check((await count("Notion")) === String(await rows.count()), "the place counts what was found", await count("Notion"));
  await shoot("notion");

  // A hover and a frame leave the rows as they are, so a click lands.
  await rows.nth(1).evaluate((e) => { e.dataset.same = "1"; });
  await rows.nth(1).hover();
  await page.waitForTimeout(1500);
  check(await rows.nth(1).evaluate((e) => e.dataset.same === "1" && e.classList.contains("on")), "pointing at a row picks it without drawing the list again");

  // ---- opening one closes ⌘K, and its answer is kept ----
  await page.keyboard.press("Enter");
  await pal.waitFor({ state: "hidden" });
  check((await opened()).length === 2, "↵ opens the picked one and closes ⌘K", await opened());
  await open();
  check((await place()) === "Sessions" && (await q.inputValue()) === "", "it opens on the sessions again");
  await q.fill("coupon launch");
  await to("Notion");
  await rows.first().waitFor();
  check((await asked()).length === 2, "the same words show what they found, not paid for again", await asked());

  // ---- closing stops a search; Slack's private ones are their own press ----
  await to("Slack");
  await page.evaluate(() => { window.__online = { ms: 4000 }; });
  await page.keyboard.press("Enter");
  await pal.locator(".at-ask.out").waitFor();
  await page.keyboard.press("Meta+k");
  await pal.waitFor({ state: "hidden" });
  await page.evaluate(() => { window.__online = { ms: 30 }; });
  await open();
  await q.fill("coupon launch");
  await to("Slack");
  await pane.getByText("Private channels and DMs too").waitFor();
  check(true, "closing ⌘K stopped its search");
  const before = (await asked()).length;
  await page.keyboard.press("Meta+Enter");
  await rows.first().waitFor();
  check((await asked()).slice(before).join() === "slack-all: coupon launch", "⌘↵ searches the private channels too", (await asked()).slice(before));

  // ---- a sign-in, and a failure ----
  await page.evaluate(() => { window.__online = { ms: 30, fail: "slow" }; });
  await q.fill("gift cards");
  await to("Google Drive");
  await page.keyboard.press("Enter");
  await pal.locator(".at-ask.failed").waitFor();
  check(/will not try again by itself/.test(await pane.innerText()), "a failed search says so, and waits for a press", await pane.innerText());

  // ---- artifacts from this Mac are free ----
  await to("Artifacts");
  await q.fill("coupon");
  await rows.first().waitFor();
  check(/Published from this Mac/.test(await pal.locator(".at-list").innerText()), "artifacts from this Mac list for free");

  // ---- a narrow window ----
  await page.setViewportSize({ width: 560, height: 800 });
  await page.waitForTimeout(200);
  const over = await pal.evaluate((c) => c.scrollWidth - c.clientWidth);
  check(over <= 0 && (await pal.locator(".at-menu.pal.row").count()) === 1, "a narrow window puts the places in a row, with nothing cut off", over);
  await shoot("narrow");
  const gap = () => pal.evaluate((c) => Math.round(c.querySelector(".palette-foot").getBoundingClientRect().top - c.querySelector(".at-mid").getBoundingClientRect().bottom));
  check((await gap()) <= 1, "the list fills the card, in a narrow window", await gap());
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  check((await gap()) <= 1, "and a wide one", await gap());
  check(!errors.length, "no page errors", errors);
} catch (e) {
  bad++;
  console.log(`FAIL ${e.message}`);
  await shoot("broke");
} finally {
  await browser.close();
  await srv.close?.();
}
console.log(bad ? `palette probe: ${bad} failed` : "palette probe: all passed");
process.exit(bad ? 1 : 0);
