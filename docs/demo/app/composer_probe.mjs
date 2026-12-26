#!/usr/bin/env node
// The composer's arrows and the queue's Edit (?chat=long, mock.js): in an
// empty box ↑ and ↓ walk the prompts sent before, an edited one keeps its
// arrows for the caret, and a queued message comes back into the box, before
// the draft there. Then a big chat near its cache's end (&compact=1): Compact
// sits by the context ring and sends /compact, and an image pasted into a
// question's Other field goes with the answer as a path. With --shot PATH it
// saves a picture of the queue, and PATH.compact.png and PATH.answer.png.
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
  const open = async (query) => {
    await page.goto(srv.url + query);
    await page.locator("#conn.good").waitFor({ timeout: 15000 });
    const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
    if (!(await nm.isVisible())) {
      await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
      await nm.waitFor({ state: "visible", timeout: 3000 });
    }
    await nm.click();
    await page.locator(".chat-view .chat-feed").first().getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  };
  const view = page.locator(".chat-view").first();
  await open("?chat=long");
  check(await view.locator(".chat-compact").isHidden(), "a small chat has no Compact");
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

  await page.evaluate(() => sessionStorage.clear());
  await open("?chat=long&compact=1");
  const offer = view.locator(".chat-compact");
  await offer.waitFor({ state: "visible", timeout: 5000 });
  check((await view.locator(".chat-compact-w").innerText()) === "cache cold in 8m", "Compact says how long is left", await offer.innerText());
  const geo = await page.evaluate(() => {
    const r = (q) => document.querySelector(`.chat-view ${q}`).getBoundingClientRect();
    const [b, row, g] = [r(".chat-compact-b"), r(".chat-status"), r(".chat-gauges")];
    return { inRow: b.top >= row.top - 1 && b.bottom <= row.bottom + 1, left: b.right <= g.left, near: g.left - b.right, right: Math.round(row.right - g.right) };
  });
  check(geo.inRow && geo.left && geo.near <= 16 && geo.right <= 12, "it sits just before the gauges, in the row", geo);
  if (at > 0) await view.screenshot({ path: `${process.argv[at + 1]}.compact.png` });
  await view.locator(".chat-compact-b").click();
  await view.locator(".chat-feed").getByText("/compact", { exact: true }).waitFor({ timeout: 5000 });
  check(await offer.isHidden(), "pressing it sends /compact, and the offer goes");

  // The next turn asks a question.
  await view.locator(".chat-stop").click();
  await view.locator(".chat-stop").waitFor({ state: "hidden", timeout: 5000 });
  await box.fill("Which one?");
  await box.press("Enter");
  await view.locator(".chat-other").first().waitFor({ timeout: 10000 });
  // Each option's key has its own column: made two digits, or a larger text
  // size, it still ends before the words start.
  const over = await view.evaluate((v) => {
    const opts = [...v.querySelectorAll(".chat-opt")];
    const bad = () => opts.filter((o) => o.querySelector("kbd").getBoundingClientRect().right > o.querySelector(".chat-choice-l").getBoundingClientRect().left).length;
    const got = [opts.length, bad()];
    const was = opts.map((o) => o.querySelector("kbd").textContent);
    for (const o of opts) { o.querySelector("kbd").textContent = "12"; o.querySelector("kbd").style.fontSize = "18px"; }
    got.push(bad());
    opts.forEach((o, i) => { o.querySelector("kbd").textContent = was[i]; o.querySelector("kbd").style.fontSize = ""; });
    return got;
  });
  check(over[0] > 0 && !over[1] && !over[2], "an option's number never overlaps its words", over);
  await view.locator(".chat-other").first().click();
  const words = view.locator(".chat-other-in").first();
  await words.fill("Like this");
  await words.evaluate((w) => {
    const d = new DataTransfer();
    d.items.add(new File([new Uint8Array([1])], "x.png", { type: "image/png" }));
    w.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
  });
  const file = view.locator(".chat-other-file");
  await file.waitFor({ timeout: 3000 });
  check((await file.innerText()) === "pasted-1.png", "a pasted image is a chip on the answer", await file.innerText());
  check((await view.locator(".turn-chip.image").count()) === 0, "and not on the composer");
  if (at > 0) await view.screenshot({ path: `${process.argv[at + 1]}.answer.png` });
  await words.press("Enter");
  await view.locator(".chat-feed").getByText("[attached file: /tmp/seamux-paste/pasted-1.png]").first().waitFor({ timeout: 5000 });
  check(true, "the answer carries its path");

  // A pick-any card, by keys alone: numbers pick, Enter submits.
  await page.evaluate(() => window.__seamuxDemo.chat([{ kind: "question", request_id: "pick-any", questions: [{ header: "Any", question: "Which tabs?", multiSelect: true, options: ["Dock", "Bosun", "Radar"].map((label) => ({ label, description: "" })) }] }]));
  await view.locator(".chat-opt.multi").first().waitFor({ timeout: 5000 });
  await box.focus();
  await box.press("1");
  await box.press("3");
  const submit = view.locator('[data-k="submit"]');
  check((await submit.innerText()) === "Submit (2)", "numbers pick, and Submit counts them", await submit.innerText());
  // A typed answer joins the ticks, shows on its button, and can be changed.
  const other = view.locator(".chat-other").last();
  for (const say of ["And Keys", "And Wake"]) {
    await other.click();
    await view.locator(".chat-other-in").last().fill(say);
    await view.locator(".chat-other-in").last().press("Enter");
    await view.locator(".chat-other", { hasText: `Other: ${say}` }).waitFor({ timeout: 3000 });
  }
  await other.click();
  await view.locator(".chat-other-in").last().fill("Dock");
  await view.locator(".chat-other-in").last().press("Enter");
  await view.locator(".chat-other-in").last().waitFor({ state: "detached", timeout: 3000 });
  check((await submit.innerText()) === "Submit (2)", "typing a ticked option doesn't answer it twice", await submit.innerText());
  await other.click();
  await view.locator(".chat-other-in").last().fill("And Wake");
  await view.locator(".chat-other-in").last().press("Enter");
  await view.locator(".chat-other", { hasText: "Other: And Wake" }).waitFor({ timeout: 3000 });
  check((await submit.innerText()) === "Submit (3)" && (await view.locator(".chat-opt.multi.on").count()) === 2, "a typed answer joins the ticks", await submit.innerText());
  await box.focus();
  await box.press("Enter");
  await submit.waitFor({ state: "detached", timeout: 5000 });
  await view.locator(".chat-feed").getByText("Dock, Radar, And Wake").first().waitFor({ timeout: 5000 });
  check(true, "Enter in the empty box submits the picks");
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `composer probe: ${bad} failed` : "composer probe: all passed");
process.exit(bad ? 1 : 0);
