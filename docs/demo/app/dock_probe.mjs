#!/usr/bin/env node
// The Dock's board in the app's own page (headless Chromium, demo world):
// the unanswered section and its dismissals, the "Also" lines, the merged
// shelf, and Next up by menu, by drag and across a reload.
//
//   node docs/demo/app/dock_probe.mjs [--out DIR]     DIR: screenshots too
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, openApp, startServer } from "./shoot.mjs";
import { WORKSPACES } from "./world.mjs";

const arg = process.argv.indexOf("--out");
const out = arg > 0 ? process.argv[arg + 1] : "";
if (out) mkdirSync(out, { recursive: true });
const srv = await startServer();
const { browser, page, errors } = await launch({ scale: out ? 2 : 1 });
let bad = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad++;
};
const H = 3600e3, NOW = Date.now();
const [c, a, u, s, d] = WORKSPACES;
const row = (w, kind, badge, extra = {}) => ({ id: w.id, name: w.title, ref: w.ref, cwd: "/w/" + w.id, color: w.color, kind, badge,
  said: "", chips: ["jump"], meta: "", frac: null, branch: w.branch, dirty: false, ...extra });
const held = (pane, h, reason) => ({ pane, at: NOW - h * H, reason, kind: "run", command: `${reason} --now`, lines: 1, run: true, chat: true });
const extra = (id, title) => ({ id, title, ref: id, color: "#283593", branch: `dev/${id}` });
const BOARD = {
  rows: [
    row(c, "attend", "asked you", { since: NOW - 19 * H, said: "Waiting on an answer.", dirty: true,
      landing: { status: "failed", stage: "install", recipe: "app", merge: "a".repeat(40), pr: 490, live: false },
      also: [{ kind: "attend", badge: "landing failed", said: "#490's {{app}} failed at {{install}}.", chips: ["retry land", "land log", "dismiss land"] },
        { kind: "wilt", badge: "ci failed", said: "Checks are red on `dev/checkout`.", chips: ["checks", "diff"] }] }),
    row(a, "running", "working", { said: "{{Apply the coupon at checkout}} in progress.", frac: 1 / 3, meta: "1/3 increments" }),
    row(u, "quiet", "idle", { unanswered: true, since: NOW - 5 * H, held: held(u.surface, 5, "git push --force"), chips: ["jump", "copy held", "dismiss held"] }),
    row(d, "done", "merged", { unanswered: true, since: NOW - 72 * H, held: held(d.surface, 72, "gh pr merge"), chips: ["reclaim", "jump"] }),
    row(s, "done", "merged", { said: "Merged. The worktree can be reclaimed.", chips: ["reclaim", "jump"], frac: 1 }),
    row(extra("q1", "notes-cleanup"), "quiet", "uncommitted", { active: NOW - 5 * H, dirty: true }),
    row(extra("q2", "local-video-image-with-a-long-name"), "quiet", "idle", { active: NOW - 11 * 24 * H }),
  ],
  quiet: "", src: "demo", stamp: "10:00:00", stale: false, notes: [],
};
const push = (b = BOARD) => page.evaluate((p) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "hub:board", payload: p }), b).then(() => page.waitForTimeout(250));
const board = page.locator(".dock-board");
const card = (w) => board.locator(`#rows .row[data-id="${w.id ?? w}"]`);
const order = () => board.locator("#rows .row").evaluateAll((rs) => rs.map((r) => r.getAttribute("data-id")));
const shot = async (name) => out && board.screenshot({ path: join(out, `${name}.png`) });
const menu = async (w, label) => {
  await card(w).locator(":scope > .top").hover();
  await card(w).locator(':scope > .top [data-a="tk"]').click();
  await card(w).locator(".tkm .tki", { hasText: label }).first().click();
  await page.waitForTimeout(350);
};
/** Every control in the board at least `px` tall and wide, by its own box. */
const small = (px, sel) => board.locator(sel).evaluateAll((els, px) => els.filter((e) => e.offsetParent).map((e) => {
  const b = e.getBoundingClientRect();
  return b.height < px - 0.5 || b.width < px - 0.5 ? `${e.textContent}: ${Math.round(b.width)}x${Math.round(b.height)}` : "";
}).filter(Boolean), px);

try {
  await openApp(page, "dock", { url: srv.url });
  // What the page asks held_act for, answered as the app answers it: the
  // third record is gone.
  await page.evaluate((gone) => {
    window.__acts = [];
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args, o) => {
      if (cmd !== "held_act") return real(cmd, args, o);
      window.__acts.push(args);
      return args.surface === gone ? Promise.reject("nothing is held in this pane now") : Promise.resolve(true);
    };
  }, "gone");
  await push();
  await shot("1-rest");
  check(await board.locator(".unans summary").innerText().then((t) => /unanswered · 2/i.test(t)), "two old holds are one shut section");
  check(!(await card(u).isVisible()), "its rows wait inside it");
  const also = card(c).locator(".also");
  check((await also.count()) === 2 && (await also.first().innerText()).includes("landing failed"), "the question's card names the failed landing and the red checks");
  check((await card(c).locator(":scope > .top .badge").innerText()).toLowerCase() === "needs you · 19h", "its badge says how long");
  const wide = await board.locator("#rows").evaluate((r) => r.scrollWidth - r.clientWidth);
  check(wide <= 0, `nothing runs past the board's edge (${wide})`);

  const line = await board.evaluate((b) => {
    const r = b.querySelector(".dock-board-host").shadowRoot, box = (q) => r.querySelector(q).getBoundingClientRect();
    const mid = (x) => x.top + x.height / 2, all = box(".lg.all"), next = box(".unans + .row");
    return { off: Math.abs(mid(all) - mid(box(".unans summary"))), clear: next.top - all.bottom };
  });
  check(line.off <= 2.5 && line.clear >= 0, `Dismiss all sits on the header's line, clear of the card below (${JSON.stringify(line)})`);
  await board.locator(".unans summary").click();
  await page.waitForTimeout(100);
  check((await board.locator(".unans .row.up, .unans .row.fresh, .unans .row.enter").count()) === 0, "opening it plays no ring on its rows");
  await push();
  check(await card(u).isVisible(), "opened, it stays open across a push");
  await shot("2-unanswered");
  check((await small(24, ".lg, .also .chip, .caret")).length === 0, `every new control is 24px or more (${await small(24, ".lg, .also .chip, .caret")})`);
  const here = await page.locator(".dock-board .row.appsel").getAttribute("data-id").catch(() => "");
  await card(u).locator(".lg").click();
  await page.waitForTimeout(150);
  let acts = await page.evaluate(() => window.__acts.splice(0));
  check(acts.length === 1 && acts[0].surface === u.surface && acts[0].act === "dismiss" && acts[0].at === BOARD.rows[2].held.at, "dismiss clears that record, by pane and time");
  check((await page.locator(".dock-board .row.appsel").getAttribute("data-id").catch(() => "")) === here, "and leaves the open workspace where it was");
  check((await page.locator(".tuck-note").innerText()).startsWith("Dismissed 1 held command"), "and says so");
  const more = structuredClone(BOARD);
  more.rows.push(row(extra("q3", "gone"), "quiet", "idle", { unanswered: true, since: NOW - 9 * H, held: held("gone", 9, "x") }));
  await push(more);
  await board.locator(".lg.all").click();
  await page.waitForTimeout(200);
  acts = await page.evaluate(() => window.__acts.splice(0));
  check(acts.length === 3, `Dismiss all sends each one (${acts.length})`);
  check(/Dismissed 2 held commands; 1 changed since and stayed/.test(await page.locator(".tuck-note").innerText()), "and counts what stayed");
  check(await board.locator(".lg.all").isEnabled(), "whose button works again");
  await push();
  await board.locator(".unans summary").click();

  // The merged shelf.
  const landed = structuredClone(BOARD);
  landed.rows.push(row(extra("m1", "coupon-copy"), "done", "merged", { chips: ["reclaim", "jump"], settled: true, merged: "/w/m1" }),
    row(extra("m2", "a-merged-worktree-with-a-long-name-of-its-own"), "done", "merged", { chips: ["reclaim", "jump"], settled: true, merged: "/w/m2" }),
    row(extra("h1", "put-away"), "quiet", "idle", { tuck: "tuck" }));
  landed.merged = { n: 151, none: 85 };
  await push(landed);
  const mrg = board.locator(".mrg");
  check(/^merged · 151$/i.test((await mrg.locator("summary").innerText()).trim()), "the merged shelf counts every landed worktree");
  check(!(await card("m1").isVisible()), "and is shut at first");
  check(!(await mrg.locator(".lg").isVisible()), "an app with no window for it shows no Reclaim button");
  await board.locator("#rows").evaluate((r) => r.setAttribute("data-app-can", r.getAttribute("data-app-can") + " reclaims"));
  check(await mrg.locator(".lg").isVisible(), "one that has it does");
  await shot("5-merged-shut");
  await mrg.locator("summary").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  await push(landed);
  check(await card("m1").isVisible(), "opened from the keyboard, it stays open across a push");
  check((await mrg.innerText()).includes("85 more have no workspace"), "and says how many have no workspace");
  const lay = await board.evaluate((b) => {
    const r = b.querySelector(".dock-board-host").shadowRoot, box = (q) => r.querySelector(q).getBoundingClientRect(), mid = (x) => x.top + x.height / 2;
    const rows = r.querySelector("#rows");
    return { off: Math.abs(mid(box(".mrg .lg")) - mid(box(".mrg summary"))), over: rows.scrollWidth - rows.clientWidth, above: box(".mrg").bottom <= box("#rows > details.away").top };
  });
  check(lay.off <= 2.5 && lay.over <= 0 && lay.above, `Reclaim sits on the header's line, above the hidden shelf, nothing past the edge (${JSON.stringify(lay)})`);
  check((await small(24, ".mrg .lg, .mrg summary")).length === 0, "its header and button are 24px or more");
  await shot("6-merged-open");
  await mrg.locator("summary").click();
  await push();
  check((await mrg.count()) === 0, "with none, there is no shelf");

  await menu(a, "Pin to top");
  await menu("q1", "Pin to top");
  await menu("q2", "Pin to top");
  check((await order()).slice(0, 3).join() === [a.id, "q1", "q2"].join(), "three pinned cards lead, in the order they were pinned");
  check((await order()).filter((x) => x === a.id).length === 1, "each card shows once");
  check((await board.locator("#rows .row.up").count()) === 0, "pinning is no climb: no ring on any card");
  await shot("3-pinned");
  await card(s).locator(":scope > .top").hover();
  await card(s).locator(':scope > .top [data-a="tk"]').click();
  check((await card(s).locator(".tkm .tki.off").innerText()) === "Pin to top", "a fourth is refused, in the menu");
  await shot("4-full");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 500);
  await menu("q2", "Move up");
  check((await order()).slice(0, 3).join() === [a.id, "q2", "q1"].join(), "Move up moves it up");

  // Drag the first below the last, with a push landing mid-drag.
  const from = await card(a).locator(":scope > .top .nm").boundingBox(), to = await card("q1").boundingBox();
  await page.mouse.move(from.x + 30, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 20, { steps: 4 });
  await push();
  // A second pointer lands on another card meanwhile: the drag keeps going.
  await card(s).evaluate((r) => r.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 77, button: 0, bubbles: true, composed: true })));
  await page.mouse.move(from.x + 32, to.y + to.height + 6, { steps: 6 });
  await shot("5-drag");
  await page.mouse.up();
  await page.waitForTimeout(350);
  check(await board.locator("#rows").evaluate((r) => !r.hasAttribute("data-pin-drag")), "a second pointer does not leave the board held");
  check((await order()).slice(0, 3).join() === ["q2", "q1", a.id].join(), "a drag puts a card where it is dropped, a push meanwhile or not");
  check((await page.locator(".dock-board .row.appsel").getAttribute("data-id").catch(() => "")) === here, "and is no click on the card");
  // A push between the press and the first move draws the card anew.
  const last = await card(a).locator(":scope > .top .nm").boundingBox(), mid = await card("q1").boundingBox();
  await page.mouse.move(last.x + 30, last.y + last.height / 2);
  await page.mouse.down();
  await card(a).evaluate((r) => (r.dataset.old = "1"));
  await push();
  check((await card(a).getAttribute("data-old")) === null, "the push drew the pressed card anew");
  await page.mouse.move(last.x + 32, mid.y + 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(350);
  check((await order()).slice(0, 3).join() === ["q2", a.id, "q1"].join(), `it still lands where it is dropped (${(await order()).slice(0, 3)})`);
  await menu(a.id, "Move down");
  await page.reload();
  await openApp(page, "dock", { url: srv.url });
  await push();
  check((await order()).slice(0, 3).join() === ["q2", "q1", a.id].join(), "pins hold across a reload");
  await menu("q2", "Unpin");
  check((await order())[0] === "q1" && (await order()).includes("q2"), "Unpin puts it back in its place");

  // Touch, then light.
  await page.evaluate(() => (document.documentElement.dataset.density = "touch"));
  await board.locator(".unans summary").click();
  await page.waitForTimeout(150);
  check((await small(44, ".lg, .also .chip, .unans summary")).length === 0, `at Touch each is 44px (${await small(44, ".lg, .also .chip, .unans summary")})`);
  await shot("6-touch");
  await page.evaluate(() => { document.documentElement.dataset.density = ""; document.documentElement.dataset.theme = "light"; });
  await page.waitForTimeout(150);
  await shot("7-light");
  check(errors.length === 0, `no page errors (${errors.join("; ")})`);
} catch (e) {
  bad++;
  console.log("FAIL", e);
}
await browser.close();
await srv.close();
console.log(`dock_probe: ${bad ? `${bad} failed` : "all ok"}`);
process.exit(bad ? 1 : 0);
