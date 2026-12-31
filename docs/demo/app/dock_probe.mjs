#!/usr/bin/env node
// The Dock's board in the app's own page (headless Chromium, demo world):
// the unanswered section and its dismissals, the "Also" lines, the merged
// shelf and the window its Reclaim opens, and Next up by menu, by drag and
// across a reload.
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
  // The demo's own board, before any push of ours: what a person who opens it meets.
  const own = board.locator(".mrg"), mine = own.locator(".row", { hasText: "receipt-copy" });
  await own.waitFor();
  check(/^merged · 10$/i.test((await own.locator("summary").innerText()).trim()) && !(await mine.isVisible()), "the demo's board has a merged shelf, shut");
  await own.locator("summary").click();
  check(await mine.isVisible() && (await own.innerText()).includes("9 more have no workspace"), "with its settled workspace and the rest counted");
  await shot("0-demo-shelf");
  await own.locator(".lg.all").click();
  await page.waitForFunction(() => /10 worktrees checked/.test(document.querySelector(".many .rcm-at")?.textContent ?? ""));
  check((await page.locator(".reclaim.many .rcm-row", { hasText: "receipt-copy" }).innerText()).includes("workspace receipt-copy"), "its button opens the window on the same ten");
  await page.keyboard.press("Escape");
  await mine.locator('[data-a="reclaim"]').first().click();
  const one = page.locator(".reclaim:not(.many)", { hasText: "Reclaim sam/receipt-copy" });
  await one.getByRole("button", { name: "Reclaim 184M" }).waitFor();
  check((await one.innerText()).includes("PR #39"), "and its row's reclaim opens that one's checks");
  await page.keyboard.press("Escape");
  await own.locator("summary").click();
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
  const can = (has) => board.locator("#rows").evaluate((r, has) => r.setAttribute("data-app-can", r.getAttribute("data-app-can").replace(/ ?\breclaims\b/, "") + (has ? " reclaims" : "")), has);
  await can(false);
  check(!(await mrg.locator(".lg").isVisible()), "an app with no window for it shows no Reclaim button");
  await can(true);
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

  // The window for many, from the shelf's button.
  const runs = [];
  await page.exposeFunction("__ran", (a) => void runs.push(a));
  await page.evaluate(() => {
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__live = window.__most = 0;
    window.__TAURI_INTERNALS__.invoke = (cmd, args, o) => {
      if (cmd === "reclaim_run") void window.__ran(args);
      if (cmd === "reclaims_fetch" && window.__offline) return Promise.resolve(args.repos);
      const p = real(cmd, args, o);
      if (cmd !== "reclaim_check") return p;
      window.__most = Math.max(window.__most, ++window.__live);
      return Promise.resolve(p).then(async (r) => {
        // A guard that turns up between two checks, late.
        if (!window.__late || r.branch !== "sam/tax-rules") return r;
        await new Promise((d) => setTimeout(d, 500));
        window.__late = false;
        return { ...r, blockers: r.blockers + 1, checks: [...r.checks, { kind: "fail", id: "plan", text: "plan new is implementing", hint: null, forceable: "plan:new" }] };
      }).finally(() => window.__live--);
    };
  });
  await push(landed);
  await mrg.locator(".lg").click();
  const win = page.locator(".reclaim.many"), foot = win.locator(".rc-foot"), wiz = page.locator(".reclaim:not(.many)").first();
  const btn = (name) => foot.getByRole("button", { name, exact: true });
  const wrow = (b) => win.locator(".rcm-row", { hasText: b });
  const box = (b) => wrow(b).locator("input");
  const focused = () => page.evaluate(() => document.activeElement?.textContent ?? "");
  const winShot = async (name) => out && page.screenshot({ path: join(out, `${name}.png`) });
  const fits = () => win.evaluate((w) => { const c = w.querySelector(".reclaim-card"), b = c.getBoundingClientRect(), y = c.querySelector(".rc-body");
    return b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && y.scrollWidth <= y.clientWidth; });
  await page.waitForFunction(() => document.querySelector(".many .rcm-row"));
  check(/^Checked \d+ of 10$/.test(await win.locator(".rcm-at").innerText()), "the window fills in while it checks");
  await winShot("8-window-checking");
  await page.waitForFunction(() => /10 worktrees checked/.test(document.querySelector(".many .rcm-at")?.textContent ?? ""));
  check(await page.evaluate(() => window.__most <= 6 && window.__most > 1), "at most six are checked at once");
  check(/Ready · 6/.test(await win.innerText()) && /Needs a look · 4/.test(await win.innerText()), "ready ones and blocked ones are apart, each counted");
  check((await win.locator(".rcm-list").first().locator("input:checked").count()) === 6 && (await win.locator(".rcm-list").nth(1).locator("input:checked").count()) === 0, "ready ones are ticked, blocked ones are not");
  check((await wrow("env-notes").innerText()).includes("2 ignored file(s)"), "a blocked one says why");
  check(await box("live-preview").isDisabled(), "one nothing can force cannot be ticked");
  check((await focused()) === "Cancel" && await btn("Force…").isDisabled(), "Cancel has the focus, and Force… waits for a tick");
  check(await fits(), "nothing passes the window's edge");
  const lined = await win.evaluate((w) => { const x = (q) => w.querySelector(q).getBoundingClientRect(); return [x("label.rcm-sect input").left - x(".rcm-pick input").left, x("label.rcm-sect span").left - x(".rcm-name").left]; });
  check(lined.every((d) => Math.abs(d) < 1), `Ready's box and words line up with the rows' (${lined})`);
  await winShot("9-window");
  await box("footer-links").uncheck();
  check(await btn("Reclaim 5").isVisible() && await win.locator("label.rcm-sect input").evaluate((x) => x.indeterminate), "an untick changes the button's count and Ready's own box");
  await win.locator("label.rcm-sect input").check();
  await win.locator("label.rcm-sect input").uncheck();
  check(await btn("Reclaim").isDisabled(), "Ready's box clears them all");
  await box("footer-links").check();
  await box("cart-a11y").check();
  // A name opens the wizard over it; Esc closes only that.
  await wrow("tax-rules").locator(".rcm-name").click();
  await wiz.locator(".rc-verdict").waitFor();
  check(/3 blockers/.test(await wiz.innerText()) && !(await wiz.getByRole("button", { name: "Sort it out with Claude" }).count()), "a name opens its checks in the wizard, which offers no Claude where there is no workspace");
  await page.keyboard.press("Escape");
  check(!(await wiz.isVisible()) && await win.isVisible() && (await focused()) === "sam/tax-rules", "Esc closes the wizard alone and gives the name its focus back");
  await page.waitForTimeout(600);
  // Force: the confirm, and only the ticked blocked ones.
  await box("tax-rules").check();
  await btn("Force…").click();
  const asked = await win.innerText();
  check(["3 uncommitted changes go into a git stash", "plan tax-rules is delivery", "plan tax-rates is implementing", "the taxes family"].every((t) => asked.includes(t)), "the confirm says what is kept and names each plan and family");
  check((await focused()) === "Cancel" && /2 ready ones are not part of this/.test(asked) && runs.length === 0, "Cancel has the focus, and the ready ones are left out");
  await winShot("10-window-confirm");
  await page.keyboard.press("Escape");
  check(await box("tax-rules").isChecked() && await btn("Reclaim 2").isVisible(), "Esc goes back to the list as it was");
  // A check that ends while the confirm is open adds nothing to what it forces.
  await page.evaluate(() => (window.__late = true));
  await wrow("tax-rules").locator(".rcm-name").click();
  await page.keyboard.press("Escape");
  await btn("Force…").click();
  await page.waitForFunction(() => !window.__late);
  await page.waitForTimeout(100);
  check(!(await win.innerText()).includes("plan new"), "the confirm stays what was asked");
  await btn("Force 1").click();
  await win.getByText("Copies kept · 1").waitFor();
  check(runs.length === 1 && runs[0].force.join() === "dirty,plan:tax-rules,plan:tax-rates" && runs[0].ws === "" && /tax-rules$/.test(runs[0].path), `it forces exactly what the confirm named (${JSON.stringify(runs)})`);
  check(/Reclaimed 1 worktree/.test(await win.innerText()) && /~\/\.claude\/crew\/reclaimed\/sam-tax-rules/.test(await win.innerText()) && /1\.1 GB/.test(await win.innerText()), "the end says how many, the space and where the copy is");
  await winShot("11-window-done");
  await page.evaluate(() => (window.__offline = true));
  await btn("Check what is left").click();
  await page.waitForFunction(() => /9 worktrees checked/.test(document.querySelector(".many .rcm-at")?.textContent ?? ""));
  await box("late-fix").check();
  await btn("Force…").click();
  await btn("Cancel").click();
  check(await win.getByText("Couldn't fetch from GitHub").isVisible(), "a failed fetch is said, and still is after a look at the confirm");
  await page.evaluate(() => (window.__offline = false));
  // Reclaim, stopped after the first.
  await btn("Reclaim 6").click();
  await page.keyboard.press("Escape");
  check(await win.isVisible(), "Esc does not close it mid-run");
  const stopAt = await btn("Stop after this one").boundingBox();
  check(!(await win.locator(".rc-checks").isVisible()), "no empty log shows before the first one went");
  await win.locator(".rc-checks .rc-check").first().waitFor();
  const stopNow = await btn("Stop after this one").boundingBox();
  check(stopAt.y === stopNow.y && stopAt.x === stopNow.x, "Stop stays put as the log grows");
  await btn("Stop after this one").click();
  const begun = runs.length;
  await win.getByText("You stopped it").waitFor();
  const left = 6 - (begun - 1);
  check(left > 0 && runs.length === begun && (await win.innerText()).includes(`${left} ${left === 1 ? "was" : "were"} not started`) && runs[1].force.length === 0 && /^sam\//.test(runs[1].branch), "Stop after this one lets the one under way finish and starts no other");
  await btn("Check what is left").click();
  await page.waitForFunction((n) => document.querySelector(".many .rcm-at")?.textContent === `${n} worktrees checked`, left + 3);
  // At Touch, narrow, and light.
  await page.evaluate(() => (document.documentElement.dataset.density = "touch"));
  await page.setViewportSize({ width: 700, height: 800 });
  const tiny = await win.locator(".rcm-pick, .rcm-name, label.rcm-sect, .rc-foot button").evaluateAll((els) => els.filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => e.textContent));
  check(tiny.length === 0 && await fits(), `at Touch each control is 44px, and a narrow window still fits (${tiny})`);
  await winShot("12-window-touch");
  await page.evaluate(() => { document.documentElement.dataset.density = ""; document.documentElement.dataset.theme = "light"; });
  await page.emulateMedia({ colorScheme: "light" }); // as the app's window reports it
  await page.setViewportSize({ width: 1440, height: 900 });
  await winShot("13-window-light");
  await page.evaluate(() => (document.documentElement.dataset.theme = ""));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.keyboard.press("Escape");
  check(!(await win.isVisible()), "Esc closes the window");
  await push();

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
