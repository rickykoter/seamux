#!/usr/bin/env node
// The composer's arrows and the queue's Edit (?chat=long, mock.js): in an
// empty box ↑ and ↓ walk the prompts sent before, an edited one keeps its
// arrows for the caret, and a queued message comes back into the box, before
// the draft there. With --shot PATH it saves a picture of the queue.
//
//   node docs/demo/app/composer_probe.mjs
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const { browser, page, errors } = await launch();
const at = process.argv.indexOf("--shot");
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};

try {
  await page.goto(srv.url + "?chat=long");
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
  const v = () => box.inputValue();

  await box.focus();
  await box.press("ArrowUp");
  const newest = await v();
  check(newest.length > 0, "↑ in an empty box brings back the newest prompt", newest);
  await box.press("ArrowUp");
  const older = await v();
  check(older.length > 0 && older !== newest, "↑ again is an earlier one", { newest, older });
  await box.press("ArrowDown");
  check((await v()) === newest, "↓ goes forward", await v());
  await box.press("ArrowDown");
  check((await v()) === "", "↓ past the newest empties the box", await v());
  await box.press("ArrowUp");
  await box.pressSequentially("!");
  await box.press("ArrowUp");
  check((await v()) === `${newest}!`, "an edited prompt stays put", await v());

  // A turn runs, so the next messages queue.
  await box.fill("Start on the tests");
  await box.press("Enter");
  await view.locator(".chat-stop").waitFor({ state: "visible", timeout: 5000 });
  await box.fill("Then tidy the READMEE");
  await box.press("Enter");
  const chip = view.locator(".chat-q").filter({ hasText: "READMEE" });
  await chip.waitFor({ timeout: 5000 });
  await box.fill("my draft");
  if (at > 0) await view.screenshot({ path: process.argv[at + 1] });
  const h = await chip.locator("button").evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect().height));
  check(h.length === 2 && h.every((x) => x >= 24), "Edit and take-out are full-size buttons", h);
  await chip.locator(".chat-q-edit").click();
  await chip.waitFor({ state: "detached", timeout: 3000 });
  check((await v()) === "Then tidy the READMEE\n\nmy draft", "Edit takes it back, before the draft", await v());
  check(await box.evaluate((b) => b === document.activeElement), "the box has the focus");
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `composer probe: ${bad} failed` : "composer probe: all passed");
process.exit(bad ? 1 : 0);
