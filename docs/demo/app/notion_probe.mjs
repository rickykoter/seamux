#!/usr/bin/env node
// Notion in a voyage's Living page box (voyages.ts) on the demo: the preview,
// a first send, its Approve card by mouse and by keyboard, Not now, Keep in
// sync, a page that is gone or was never answered for, signed out, both
// places asking at once, and its look in dark, light and Touch.
//
//   node docs/demo/app/notion_probe.mjs [--shots DIR]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const at = process.argv.indexOf("--shots");
const shots = at > 0 ? process.argv[at + 1] : "";
if (shots) mkdirSync(shots, { recursive: true });
const srv = await startServer();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};

/** The Voyages page, on "Coupon codes at checkout". */
async function open({ query = "", dark = true, touch = false, width = 1440 } = {}) {
  const l = await launch({ dark, width });
  if (touch) await l.context.addInitScript(() => localStorage.setItem("seamux.density", "touch"));
  const { page } = l;
  await page.goto(srv.url + query);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  await page.locator("#strip .tab", { hasText: "Voyages" }).first().click();
  const go = async (name) => {
    await page.locator(".vy-v", { hasText: name }).click();
    await page.waitForFunction((n) => document.querySelector(".vy-v.on")?.textContent.includes(n) && document.querySelector(".vy-export"), name, { timeout: 5000 });
  };
  await page.locator(".vy-v").first().waitFor({ timeout: 5000 });
  await go("Coupon codes");
  const box = page.locator(".vy-notion");
  return {
    ...l,
    go,
    box,
    btn: (name) => box.getByRole("button", { name, exact: true }),
    card: box.locator(".vy-ok"),
    says: (re) => page.waitForFunction((re) => new RegExp(re).test(document.querySelector(".vy-notion")?.textContent ?? ""), re, { timeout: 5000 }).then(() => true, () => false),
    has: async (t) => (await box.innerText()).includes(t),
    focus: () => page.evaluate(() => document.activeElement?.dataset?.fk ?? ""),
    focused: (key) => page.waitForFunction((k) => document.activeElement?.dataset?.fk === k, key, { timeout: 3000 }).then(() => true, () => false),
    dot: () => page.evaluate(() => [...document.querySelectorAll("#strip .tab")].some((t) => /waits for your OK/.test(t.outerHTML))),
    shot: async (name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) })),
  };
}

const parts = [
  async function firstSend() {
    const p = await open({ query: "?notion=unsent" });
    check(await p.says("Not sent yet\\. Goes under Engineering / Voyages\\."), "before a send: where the page would go", await p.box.innerText());
    check((await p.box.getByRole("switch").count()) === 0, "before a send: no Keep in sync to turn on");
    await p.shot("new");
    await p.btn("Preview").click();
    check(await p.says("A new page, Coupon codes at checkout, under Engineering / Voyages"), "preview: the page and where", await p.box.innerText());
    check(await p.says("Going: .*\\d (plan|decision|review)") && (await p.says("Staying here")), "preview: rows by kind, and what stays", await p.box.innerText());
    check(!(await p.has("Not sent yet")), "preview: the box says where the page goes once");
    check(await p.focused("n:cancel"), "preview: Cancel has the keys", await p.focus());
    await p.shot("preview");
    await p.page.keyboard.press("Escape");
    check((await p.focused("n:look")) && (await p.says("Not sent yet")), "Escape closes the preview and nothing went", await p.focus());
    await p.btn("Preview").click();
    await p.btn("Send to Notion").click();
    await p.card.waitFor({ timeout: 4000 });
    const card = await p.card.innerText();
    check(/one page for each voyage you send, under Engineering \/ Voyages/.test(card) && /Covers later syncs until regatta restarts/.test(card), "the card names the parent page and how long an OK lasts", card);
    check(await p.focused("nk:no"), "the card gives Not now the keys", await p.focus());
    check((await p.btn("Send to Notion").count()) === 0, "while the card asks, nothing else offers to send");
    check(await p.dot(), "the tab has its dot");
    await p.shot("card");
    await p.page.keyboard.press("Escape");
    check(await p.says("Not sent: you said Not now"), "Escape is Not now, and says so", await p.box.innerText());
    check((await p.focused("n:send")) && !(await p.dot()), "then the keys are on Send to Notion, and the dot is gone", await p.focus());
    await p.page.keyboard.press("Enter");
    await p.card.waitFor({ timeout: 4000 });
    const yes = p.card.getByRole("button", { name: "Approve" });
    check(await yes.isDisabled(), "Approve is off as the card opens");
    await yes.click();
    check(await p.says("In Notion, synced"), "Approve sends it", await p.box.innerText());
    check(await p.box.getByRole("switch").isChecked(), "a page made keeps itself in sync");
    check((await p.focus()) !== "", "the keys stay in the box", await p.focus());
    await p.shot("there");
    await p.go("Search reindex");
    await p.btn("Send to Notion").click();
    check((await p.says("In Notion, synced")) && (await p.card.count()) === 0, "the next voyage goes with no second card", await p.box.innerText());
    await p.browser.close();
  },
  async function there() {
    const p = await open();
    check(await p.says("In Notion, synced 4m ago"), "a page that is there says when it synced", await p.box.innerText());
    check((await p.page.locator(".vy-export .vy-place").allInnerTexts()).join() === "claude.ai,Notion", "each place is named");
    const keep = p.box.getByRole("switch");
    await keep.focus();
    await p.page.keyboard.press("Space");
    await p.page.waitForFunction(() => !document.querySelector(".vy-notion [role=switch]")?.checked, null, { timeout: 3000 });
    check((await p.focused("n:keep")) && !(await keep.isChecked()), "Keep in sync turns off by keyboard and keeps the keys", await p.focus());
    await p.btn("Notion setup").click();
    check(await p.page.waitForFunction(() => document.querySelector('.cn-side[data-conn="notion"]:not([hidden])')?.offsetParent, null, { timeout: 4000 }).then(() => true, () => false), "Notion setup opens Connections at Notion");
    await p.browser.close();
  },
  async function gone() {
    const p = await open({ query: "?notion=deleted" });
    check((await p.says("gone from Notion.*syncing stopped")) && (await p.btn("Sync now").count()) === 0, "a page that is gone says so, with nothing to sync", await p.box.innerText());
    await p.shot("gone");
    await p.btn("Make a new page").click();
    await p.card.getByRole("button", { name: "Approve" }).click();
    check(await p.says("In Notion, synced"), "Make a new page makes one", await p.box.innerText());
    await p.browser.close();
    const q = await open({ query: "?notion=lost" });
    check((await q.says("never said whether it made the page")) && (await q.btn("Send to Notion").count()) === 0, "a page nobody answered for is not sent twice by itself", await q.box.innerText());
    await q.browser.close();
  },
  async function troubles() {
    const p = await open({ query: "?notion=new" });
    check((await p.box.count()) === 0 && (await p.page.locator(".vy-export .vy-place").count()) === 0, "with Notion not set up the box is as it was");
    await p.browser.close();
    const q = await open({ query: "?notion=out" });
    check(await q.says("isn't signed in to Notion"), "signed out says so", await q.box.innerText());
    await q.btn("Sync now").click();
    check(await q.page.waitForFunction(() => /Not synced: Claude isn't signed in/.test(document.body.textContent), null, { timeout: 4000 }).then(() => true, () => false), "a sync signed out says why");
    check(await q.focused("n:sync"), "and leaves the keys on Sync now", await q.focus());
    await q.browser.close();
  },
  async function both() {
    const p = await open({ query: "?notion=slow" });
    // Notion waits on one voyage while another is open.
    await p.btn("Send to Notion").click();
    await p.card.waitFor({ timeout: 4000 });
    await p.go("Search reindex");
    check(await p.says("Syncs wait: Coupon codes at checkout"), "another voyage says whose OK it waits for", await p.box.innerText());
    check(await p.page.locator(".vy-v.asks", { hasText: "Coupon codes" }).count() === 1, "the list marks the voyage that asks");
    await p.btn("See Coupon codes at checkout").click();
    check(await p.focused("nk:no"), "See takes them to the card", await p.focus());
    // claude.ai asks too: two cards, each with its own answer.
    await p.page.locator('[data-fk="x:ask"]').click();
    await p.page.locator('[data-fk="x:send"]').click();
    await p.page.locator('[data-fk="k:no"]').waitFor({ timeout: 8000 });
    check((await p.page.locator(".vy-ok").count()) === 2, "both places can ask at once");
    await p.shot("both");
    await p.page.locator('[data-fk="k:no"]').click();
    check((await p.card.count()) === 1 && (await p.dot()), "answering one leaves the other, and the dot");
    await p.card.getByRole("button", { name: "Approve" }).click();
    check(await p.says("Sending: Claude makes the page"), "a send under way says so", await p.box.innerText());
    check(await p.says("In Notion, synced"), "and lands", await p.box.innerText());
    await p.browser.close();
  },
  async function looks() {
    for (const [name, o] of [["light", { dark: false }], ["touch", { touch: true }], ["narrow", { width: 1100 }]]) {
      const p = await open({ ...o, query: "?notion=unsent" });
      await p.btn("Send to Notion").click();
      await p.card.waitFor({ timeout: 4000 });
      const over = await p.page.evaluate(() => {
        const b = document.querySelector(".vy-export");
        return [...b.querySelectorAll("button, p, h4")].filter((e) => e.offsetParent && e.getBoundingClientRect().right > b.getBoundingClientRect().right + 1).map((e) => e.textContent);
      });
      check(!over.length, `${name}: nothing runs out of the box`, over);
      if (o.touch) {
        const small = await p.page.evaluate(() => [...document.querySelectorAll(".vy-notion button")].filter((b) => b.getBoundingClientRect().height < 40).map((b) => b.textContent));
        check(!small.length, "touch: every button is big enough", small);
      }
      await p.shot(name);
      await p.browser.close();
    }
  },
];
const done = await Promise.allSettled(parts.map((f) => f()));
for (const [i, r] of done.entries()) if (r.status === "rejected") check(false, parts[i].name, String(r.reason).slice(0, 400));
await srv.close();
console.log(bad ? `\n${bad} failed` : "\nall ok");
process.exit(bad ? 1 : 0);
