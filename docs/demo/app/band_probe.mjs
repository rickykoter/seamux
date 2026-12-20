#!/usr/bin/env node
// The band above a chat's composer (chat_band.ts) on the demo's long chat
// with a "You should know" note in it (?chat=long&band=1, mock.js): it sits
// in the dock's flow below the feed, never over a line of the thread; a
// digit from the empty composer presses the note's button; Learn more opens
// it up and the band grows while the feed gives way; Chat about it fills
// the composer and empties the band, whose room goes back to the feed; a
// digit with text in the composer stays text; Dismiss is the band's named
// close control.
//
//   node docs/demo/app/band_probe.mjs
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const { browser, page, errors } = await launch();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const sleep = (ms) => page.waitForTimeout(ms);

try {
  await page.goto(srv.url + "?chat=long&band=1");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
  const view = page.locator(".chat-view").first();
  await view.locator(".chat-feed").getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  const band = view.locator(".chat-band");
  await band.locator(":scope:not([hidden])").waitFor({ timeout: 5000 }).catch(() => {});
  await sleep(300);
  const geo = () => page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed").getBoundingClientRect();
    const b = document.querySelector(".chat-view .chat-band").getBoundingClientRect();
    return { feedBottom: f.bottom, feedH: f.height, bandTop: b.top, bandH: b.height };
  });
  check(await band.isVisible(), "the note shows in the band");
  check((await band.textContent()).includes("The coupon cache is kept per folder"), "the note's title");
  const g1 = await geo();
  check(g1.bandTop >= g1.feedBottom, "the band sits below the feed, covering none of it", g1);
  check((await band.getAttribute("aria-label") ?? "").startsWith("From a plugin: You should know"), "the band says what it is to a screen reader");
  const dismiss = band.locator("button.band-btn.dismiss");
  check((await dismiss.getAttribute("aria-label")) === "Dismiss", "Dismiss is the band's close control, named");

  // A digit with text in the composer is the person's typing.
  const box = view.locator(".chat-input");
  await box.fill("note ");
  await box.press("1");
  await sleep(250);
  check((await box.inputValue()) === "note 1", "a digit in a box with text stays text", await box.inputValue());
  check(!(await band.textContent()).includes("Chat about it"), "and presses nothing");
  await box.fill("");

  // From the empty composer, 1 is Learn more.
  await box.press("1");
  await band.getByText("Chat about it").waitFor({ timeout: 3000 });
  await sleep(250);
  const g2 = await geo();
  check(g2.bandH > g1.bandH && g2.feedH < g1.feedH, "the opened note takes more room, from the feed", { g1, g2 });
  check(g2.bandTop >= g2.feedBottom, "still covering nothing", g2);
  check((await box.inputValue()) === "", "the digit never reached the composer");

  // Chat about it: the plugin fills the composer, and the band empties.
  await band.getByText("Chat about it").click();
  await sleep(300);
  check((await box.inputValue()) === "Tell me more about how the coupon cache is kept per folder.", "the composer holds the plugin's text", await box.inputValue());
  check(await band.isHidden(), "the band is gone after the press");
  check(await box.evaluate((e) => e === document.activeElement), "the composer has the focus");
  const g3 = await geo();
  check(g3.feedH > g2.feedH, "the feed takes the band's room back", { g2, g3 });
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `band probe: ${bad} failed` : "band probe: all passed");
process.exit(bad ? 1 : 0);
