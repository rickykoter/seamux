#!/usr/bin/env node
// A chat asleep (?chat=long&asleep=1, mock.js): its status row says since
// when, on one line; the thread stays readable
// and the composer usable; a message wakes it and the line goes. With --shot
// PATH it saves a picture of the chat asleep.
//
//   node docs/demo/app/sleep_probe.mjs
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
  await page.goto(srv.url + "?chat=long&asleep=1");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
  const view = page.locator(".chat-view").first();
  await view.locator(".chat-feed").getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  const line = view.locator(".chat-asleep");
  await line.waitFor({ timeout: 5000 });
  check(/^Asleep since [A-Z][a-z]{2} \d\d:\d\d · send to wake$/.test(await line.innerText()), "the row says since when", await line.innerText());
  const geo = await page.evaluate(() => {
    const r = (s) => document.querySelector(`.chat-view ${s}`).getBoundingClientRect();
    const [l, row, zz] = [r(".chat-asleep"), r(".chat-status"), r(".chat-zz")];
    return { lineH: l.height, rowH: row.height, inRow: l.top >= row.top - 1 && l.bottom <= row.bottom + 1, zz: zz.width };
  });
  check(geo.lineH <= 20 && geo.inRow && geo.zz > 6 && geo.zz <= 16, "one line, inside the row, with its z's", geo);
  if (at > 0) await view.screenshot({ path: process.argv[at + 1] });
  const box = view.locator(".chat-input");
  check(await box.isEnabled(), "the composer takes a message");
  await box.fill("Are you there?");
  check(await line.isVisible(), "typing does not wake it");
  await box.press("Enter");
  await line.waitFor({ state: "hidden", timeout: 3000 });
  check(true, "a message wakes it, and the line goes");
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `sleep probe: ${bad} failed` : "sleep probe: all passed");
process.exit(bad ? 1 : 0);
