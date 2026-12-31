#!/usr/bin/env node
// The Connections page (More > Connections, connections.ts) on the demo:
// every control by mouse and by keyboard, what a redraw may not take, Notion
// set up, signed out and with its page gone, a refused address, a failed
// read, and its look in dark, light and Touch.
//
//   node docs/demo/app/connections_probe.mjs [--shots DIR]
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

/** The page, freshly loaded and opened from the More menu by mouse. */
async function open({ query = "", dark = true, touch = false, width = 1440, ready = ".cn-split:not([hidden])" } = {}) {
  const l = await launch({ dark, width });
  if (touch) await l.context.addInitScript(() => localStorage.setItem("seamux.density", "touch"));
  const { page } = l;
  await page.goto(srv.url + query);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  await page.locator("#strip .tab.more").click();
  await page.locator(".menu-item", { hasText: "Connections" }).click();
  await page.locator(`#connections ${ready}`).waitFor({ timeout: 5000 });
  // main.ts hands the keys over within 100 ms of the page being drawn.
  await page.waitForFunction(() => document.activeElement?.closest("#connections"), null, { timeout: 2000 }).catch(() => {});
  const item = (id) => page.locator(`#connections .cn-item[data-conn="${id}"]`);
  const side = (id) => page.locator(`#connections .cn-side[data-conn="${id}"]`);
  const until = (sel, re) => page.waitForFunction(([sel, re]) => new RegExp(re).test(document.querySelector(sel)?.textContent ?? ""), [sel, re], { timeout: 4000 }).then(() => true, () => false);
  return {
    ...l,
    item,
    side,
    pick: (id) => item(id).click(),
    said: (id) => side(id).locator(".cn-said").innerText(),
    says: (id, re) => until(`.cn-side[data-conn="${id}"] .cn-said`, re),
    lists: (id, re) => until(`.cn-item[data-conn="${id}"] small`, re),
    fails: (id, re) => until(`.cn-side[data-conn="${id}"] .cn-error:not([hidden])`, re),
    tells: (re) => until(".cn-live", re),
    btn: (id, name) => side(id).getByRole("button", { name, exact: true }),
    /** What has the keys: its connection and its words. */
    focus: () => page.evaluate(() => {
      const a = document.activeElement;
      return `${a?.closest("[data-conn]")?.dataset.conn ?? ""}:${a?.classList.contains("cn-item") ? "item" : a?.id || (a?.type === "checkbox" ? a.parentElement.textContent : a?.textContent?.slice(0, 40))}`;
    }),
    reshow: () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    shot: async (name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) })),
  };
}

// Each part has a browser of its own, so they run side by side.
const parts = [
  // The tickets, by mouse.
  async () => {
    const c = await open();
    const { page } = c;
    check((await c.focus()) === "notion:item", "opening the page gives the keys to the chosen connection", await c.focus());
    check((await page.locator(".cn-headline").innerText()) === "", "nothing needs a look");
    check((await page.locator(".cn-item").evaluateAll((all) => all.map((e) => e.dataset.conn).join())) === "claude,notion,drive,slack,jira,shortcut,github_issues,beads", "eight connections, places first");
    await c.pick("claude");
    check(/Ready Built in/.test(await c.said("claude")) && (await c.side("claude").getByRole("button").count()) === 0, "claude.ai is built in, with nothing to press", await c.said("claude"));
    await c.pick("jira");
    check((await page.locator(".cn-side:visible").count()) === 1 && (await page.locator("#cn-in-jira").inputValue()) === "demo-shop.atlassian.net", "Jira's side shows its address in the field");
    await c.shot("dark-jira");

    await c.pick("shortcut");
    check((await c.item("shortcut").getAttribute("aria-current")) === "true" && (await page.locator("[aria-current]:is(.cn-item)").count()) === 1, "the list marks the one shown");
    check(await c.btn("shortcut", "Turn off").isHidden(), "off has no Turn off");
    await c.btn("shortcut", "Save").click();
    check(await c.fails("shortcut", "Type your Shortcut workspace first"), "an empty Save says what to type");
    await page.locator("#cn-in-shortcut").pressSequentially("half typ");
    await c.reshow();
    await page.waitForTimeout(200);
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ" && (await c.focus()) === "shortcut:cn-in-shortcut", "a fresh read keeps the typed text and the keys");
    await c.pick("github_issues");
    await c.btn("github_issues", "Turn off").click();
    check(await c.lists("github_issues", "^Off$"), "GitHub issues turns off, and the list says so");
    await c.btn("github_issues", "Turn on").click();
    check(await c.says("github_issues", "^On"), "and on again");
    await c.pick("shortcut");
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ", "and what was typed waits in the other");
    await c.btn("shortcut", "Save").click();
    check(await c.fails("shortcut", "isn't a Shortcut workspace"), "a refused value says why");
    check((await page.locator("#cn-in-shortcut").inputValue()) === "half typ", "and stays to be fixed");
    await c.shot("dark-refused");
    await page.locator("#cn-in-shortcut").fill("https://app.shortcut.com/demo-shop/story/12");
    await c.btn("shortcut", "Save").click();
    check(await c.says("shortcut", "On demo-shop$"), "a pasted link is saved as its workspace", await c.said("shortcut"));
    check((await page.locator("#cn-in-shortcut").inputValue()) === "demo-shop", "and the field shows what was kept");
    check(await c.tells("^Shortcut is on\\.$"), "and a screen reader hears it");
    await c.btn("shortcut", "Turn off").click();
    check((await c.says("shortcut", "^Off")) && (await page.locator("#cn-in-shortcut").inputValue()) === "", "Turn off empties it");
    check((await c.focus()) === "shortcut:cn-in-shortcut", "and the keys stay on its side", await c.focus());
    await c.pick("beads");
    await c.btn("beads", "Turn off").click();
    check(await c.says("beads", "^Off"), "Beads turns off too");
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // By keyboard alone, from the More menu on.
  async () => {
    const c = await open();
    const { page } = c;
    const press = (k) => page.keyboard.press(k);
    for (let i = 0; i < 3; i++) await press("ArrowDown");
    check((await c.focus()) === "jira:item" && (await c.side("jira").isVisible()), "keys: arrows move down the list and show each one", await c.focus());
    for (let i = 0; i < 5; i++) await press("ArrowUp");
    check((await c.focus()) === "claude:item", "keys: and stop at its end", await c.focus());
    for (let i = 0; i < 4; i++) await press("Tab");
    await press("Enter");
    check((await c.side("jira").isVisible()) && (await c.focus()) === "jira:item", "keys: Tab and Enter choose too", await c.focus());
    const stops = [];
    for (let i = 0; i < 6; i++) {
      await press("Tab");
      stops.push(await c.focus());
    }
    check(stops.join() === "shortcut:item,github_issues:item,beads:item,jira:cn-in-jira,jira:Turn off,jira:Save", "keys: Tab reaches every control in order", stops);
    check(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle === "solid"), "keys: with a ring");
    await page.locator("#cn-in-jira").focus();
    await press("Meta+a");
    await page.keyboard.type("nope");
    await press("Escape");
    check((await page.locator("#cn-in-jira").inputValue()) === "demo-shop.atlassian.net" && (await page.locator("#connections").isVisible()), "keys: Escape puts the saved value back and leaves the page");
    await press("Meta+a");
    await page.keyboard.type("Acme.atlassian.net/browse/AB-1");
    await press("Enter");
    check(await c.says("jira", "On acme.atlassian.net$"), "keys: Enter saves", await c.said("jira"));
    check((await c.focus()) === "jira:cn-in-jira", "keys: and stays in the field", await c.focus());
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Notion set up already, by mouse.
  async () => {
    const c = await open();
    const { page } = c;
    const n = c.side("notion");
    const name = n.locator(".cn-page");
    check(/Ready Checked 2m ago/.test(await c.said("notion")), "Notion says it is ready and when it was checked", await c.said("notion"));
    check(/Acme Engineering/.test(await n.locator(".cn-value").innerText()) && (await name.innerText()) === "Engineering / Voyages", "with the account and the parent page");
    check((await n.locator("input:checked").count()) === 4, "and all four things going");
    check((await n.locator(".cn-made li").count()) === 2 && /made \(2\)/.test(await n.locator("h4").innerText()), "and the pages regatta made");
    check(await c.btn("notion", "Cancel").isHidden(), "nothing changed, nothing to cancel");
    await c.shot("dark");

    const change = c.btn("notion", "Change the page new pages go under");
    await change.click();
    check((await c.focus()) === "notion:cn-in-notion", "Change opens the finder, with the keys in it", await c.focus());
    await c.btn("notion", "Find").click();
    check(await c.fails("notion", "Type a page's name"), "an empty Find says what to type");
    await page.locator("#cn-in-notion").fill("voyages");
    await page.keyboard.press("Enter");
    await n.locator(".cn-hits li").first().waitFor();
    check((await n.locator(".cn-hits li").count()) === 2, "a name lists the pages that match");
    check((await c.focus()).startsWith("notion:Engineering / Voyages"), "with the keys on the first", await c.focus());
    await c.shot("dark-found");
    await c.btn("notion", "Save").click();
    check(await c.fails("notion", "Pick one of the pages found"), "Save waits for a pick");
    await n.locator(".cn-hit", { hasText: "archive" }).click();
    check((await name.innerText()) === "Voyages archive", "a pick becomes the page");
    await c.reshow();
    await page.waitForTimeout(200);
    check((await name.innerText()) === "Voyages archive", "a fresh read keeps an unsaved pick");
    await c.btn("notion", "Cancel").click();
    check((await name.innerText()) === "Engineering / Voyages", "Cancel puts the saved page back");

    await change.click();
    await page.locator("#cn-in-notion").fill("https://example.com/x");
    await c.btn("notion", "Find").click();
    check(await c.fails("notion", "isn't a Notion link"), "another site's link is refused");
    await page.locator("#cn-in-notion").fill("https://app.notion.com/p/Team-notes-443df6d96c598155937fd974bee68513?pvs=4");
    await c.btn("notion", "Find").click();
    await page.waitForFunction(() => document.querySelector(".cn-page")?.textContent === "Team notes", null, { timeout: 4000 });
    check(true, "a pasted link is its page at once");
    for (const b of await n.locator(".cn-check input").all()) await b.uncheck();
    await c.btn("notion", "Save").click();
    check(await c.fails("notion", "at least one thing"), "Save needs something to send");
    await n.getByLabel("Decisions").check();
    await c.btn("notion", "Save").click();
    check(await c.tells("^Notion is ready"), "Save opens the page and keeps it");
    check((await n.locator("input:checked").count()) === 1 && (await name.innerText()) === "Team notes" && /just now/.test(await c.said("notion")), "as chosen", await c.said("notion"));
    await c.btn("notion", "Check").click();
    check(await c.tells("^Notion: Ready"), "Check says how it stands");
    await c.btn("notion", "Disconnect").click();
    check(await c.says("notion", "^Off"), "Disconnect turns it off");
    check((await n.locator(".cn-made li").count()) === 2 && /Keep in sync is off/.test(await n.locator(".cn-made").innerText()), "its pages stay listed, with their syncs off");
    check((await page.locator(".cn-headline").innerText()) === "", "and off needs no look");
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Notion from nothing, by keyboard, in light.
  async () => {
    const c = await open({ query: "?notion=new", dark: false });
    const { page } = c;
    const press = (k) => page.keyboard.press(k);
    check(/^Off/.test(await c.said("notion")) && (await page.locator("#cn-in-notion").isVisible()), "keys: not set up shows the finder at once");
    check((await c.side("notion").getByRole("button", { name: /Disconnect|Check|Cancel/ }).count()) === 0, "keys: and no button that does nothing");
    await c.shot("light-new");
    for (let i = 0; i < 7; i++) await press("Tab");
    check((await c.focus()) === "notion:cn-in-notion", "keys: Tab goes from the list to the finder", await c.focus());
    await page.keyboard.type("nothing like it");
    await press("Enter");
    check(await c.fails("notion", "No page has that name"), "keys: no match says so");
    await press("Meta+a");
    await page.keyboard.type("team");
    await press("Enter");
    await c.side("notion").locator(".cn-hit").first().waitFor();
    await press("Enter");
    check((await c.focus()) === "notion:Change", "keys: Enter picks the page found", await c.focus());
    await press("Tab");
    await press("Space");
    check((await c.side("notion").locator("input:checked").count()) === 3, "keys: Space clears a box");
    for (let i = 0; i < 5; i++) await press("Tab");
    check((await c.focus()) === "notion:Save", "keys: Tab goes on to Save", await c.focus());
    await press("Enter");
    check(await c.says("notion", "^Ready"), "keys: Enter saves it");
    check((await c.focus()) === "notion:Save", "keys: and the keys stay", await c.focus());
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Not signed in, and back from signing in.
  async () => {
    const c = await open({ query: "?notion=out" });
    const { page } = c;
    check(/Not signed in/.test(await c.said("notion")) && /1 voyage waits/.test(await c.said("notion")), "signed out says so, and who waits", await c.said("notion"));
    check((await page.locator(".cn-headline").innerText()) === "1 needs a look", "and the heading counts it");
    check(await page.locator("#cn-in-notion").isHidden(), "the setup gives way to the fix");
    await c.shot("dark-out");
    await c.btn("notion", "Check").click();
    await c.tells("Not signed in");
    check(/Not signed in/.test(await c.said("notion")), "Check finds it still signed out");
    await c.btn("notion", "Sign in").click();
    await c.reshow();
    check(await c.says("notion", "^Ready"), "coming back from Sign in checks by itself", await c.said("notion"));
    check((await page.locator(".cn-headline").innerText()) === "", "and nothing needs a look");
    check(await c.side("notion").locator(".cn-page").isVisible(), "and the setup is back");
    check((await c.focus()).startsWith("notion:"), "with the keys still there", await c.focus());
    await c.browser.close();
  },

  // The browser beside the app: only the focus comes back. And a return by
  // way of another tab.
  async () => {
    for (const [how, back] of [
      ["the window's focus", (page) => page.evaluate(() => window.dispatchEvent(new Event("focus")))],
      ["another tab", async (page) => {
        await page.locator("#strip .tab", { hasText: "Voyages" }).first().click();
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator("#strip .tab.more").click();
        await page.locator(".menu-item", { hasText: "Connections" }).click();
      }],
    ]) {
      const c = await open({ query: "?notion=out" });
      await c.btn("notion", "Sign in").click();
      await back(c.page);
      check(await c.says("notion", "^Ready"), `coming back by ${how} checks by itself`, await c.said("notion"));
      await c.browser.close();
    }
  },

  // The page new ones go under is gone.
  async () => {
    const c = await open({ query: "?notion=gone", dark: false });
    const { page } = c;
    check(/can't open Engineering \/ Voyages/.test(await c.said("notion")), "a missing page is named", await c.said("notion"));
    await c.shot("light-gone");
    await c.btn("notion", "Pick a page").click();
    check((await c.focus()) === "notion:cn-in-notion", "Pick a page opens the finder", await c.focus());
    await page.keyboard.press("Escape");
    check((await page.locator("#cn-in-notion").isHidden()) && (await c.focus()) === "notion:Pick a page", "Escape goes back to the fix", await c.focus());
    await c.btn("notion", "Pick a page").click();
    await page.keyboard.type("eng");
    await page.keyboard.press("Enter");
    await c.side("notion").locator(".cn-hit").first().click();
    await c.btn("notion", "Save").click();
    check(await c.fails("notion", "can't open that page"), "a page that won't open is not saved");
    await c.btn("notion", "Change the page new pages go under").click();
    await page.keyboard.type("team");
    await page.keyboard.press("Enter");
    await c.side("notion").locator(".cn-hit").first().click();
    await c.btn("notion", "Save").click();
    check((await c.says("notion", "^Ready")) && (await page.locator(".cn-headline").innerText()) === "", "another page sets it right");
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Google Drive: ready, signed out, and back from signing in.
  async () => {
    const c = await open();
    const { page } = c;
    await c.pick("drive");
    check(await c.says("drive", "^Ready"), "Google Drive says Claude is signed in", await c.said("drive"));
    check(await c.btn("drive", "Sign in").isHidden(), "with no sign-in to press");
    check(/Nothing is sent until you press Enter/.test(await c.side("drive").innerText()), "and says what the @ menu does with it");
    await c.shot("dark-drive");
    await page.evaluate(() => { window.__online = { down: ["drive"] }; });
    await c.btn("drive", "Check").click();
    check((await c.says("drive", "^Didn't connect")) && (await c.btn("drive", "Sign in").isHidden()), "one that didn't connect is not called ready", await c.said("drive"));
    await page.evaluate(() => { window.__online = { signin: ["drive"] }; });
    await c.btn("drive", "Check").click();
    check(await c.lists("drive", "^Not signed in$"), "Check finds it signed out");
    check((await page.locator(".cn-headline").innerText()) === "", "which needs no look: nothing waits on it");
    await c.shot("dark-drive-out");
    await c.btn("drive", "Sign in").click();
    await page.evaluate(() => { window.__online = {}; window.dispatchEvent(new Event("focus")); });
    check(await c.says("drive", "^Ready"), "coming back from Sign in checks by itself", await c.said("drive"));
    check((await c.focus()) === "drive:Check", "with the keys still there", await c.focus());
    await c.pick("slack");
    check((await c.says("slack", "^Ready")) && /direct messages are searched only when you press/.test(await c.side("slack").innerText()), "Slack stands beside it, and says what is searched when", await c.said("slack"));
    await c.shot("dark-slack");
    await c.pick("notion");
    check(/type @ and pick Notion/.test(await c.side("notion").innerText()), "Notion says chats can search it");
    check(c.errors.length === 0, "no page errors", c.errors);
    await c.browser.close();
  },

  // Beads without bd, in light.
  async () => {
    const c = await open({ query: "?bd=missing", dark: false });
    check(await c.lists("beads", "Needs the bd command"), "the list says bd is missing");
    check((await c.page.locator(".cn-headline").innerText()) === "1 needs a look", "and the heading counts it");
    await c.pick("beads");
    await c.shot("light-bd");
    await c.btn("beads", "Check again").click();
    await c.page.waitForTimeout(200);
    check(/Needs the bd command/.test(await c.said("beads")) && (await c.focus()) === "beads:Check again", "Check again looks again", await c.focus());
    await c.btn("beads", "Turn off").click();
    check(await c.says("beads", "^Off"), "it can be turned off");
    check((await c.page.locator(".cn-headline").innerText()) === "", "and then needs nothing");
    check((await c.focus()) === "beads:Turn on", "the keys stay on its side", await c.focus());
    await c.browser.close();
  },

  // A read that fails, then works.
  async () => {
    const c = await open({ query: "?connections=broken", ready: ".cn-trouble button" });
    check(/couldn't be read/.test(await c.page.locator(".cn-trouble").innerText()), "a failed read says so");
    check((await c.focus()) === ":Try again", "with the keys on Try again", await c.focus());
    await c.shot("dark-broken");
    await c.page.keyboard.press("Enter");
    await c.item("jira").waitFor({ timeout: 3000 });
    check(await c.page.locator(".cn-trouble").isHidden(), "and Try again brings the list");
    check((await c.focus()) === "notion:item", "and the keys to it", await c.focus());
    await c.browser.close();
  },

  // Touch, and a narrow window.
  ...[{ touch: true }, { touch: true, width: 560 }, { width: 560 }, { width: 1000 }].map((o) => async () => {
    const c = await open(o);
    const name = `${o.touch ? "touch" : "dark"}-${o.width ?? 1440}`;
    await c.btn("notion", "Change the page new pages go under").click();
    await c.page.keyboard.type("voyages");
    await c.page.keyboard.press("Enter");
    await c.side("notion").locator(".cn-hit").first().waitFor();
    // A box counts with its label, which takes the press too.
    const small = await c.page.evaluate((tap) => [...document.querySelectorAll("#connections :is(button, input[type=text], .cn-check)")]
      .filter((e) => e.getClientRects().length)
      .map((e) => [e.textContent || e.id, e.getBoundingClientRect()])
      .filter(([, r]) => r.height < tap - 0.5 || r.width < tap - 0.5)
      .map(([n, r]) => `${n} ${Math.round(r.width)}x${Math.round(r.height)}`), o.touch ? 44 : 24);
    check(small.length === 0, `${name}: every control takes a finger or a pointer`, small);
    const wide = await c.page.evaluate(() => { const p = document.getElementById("connections"); return p.scrollWidth - p.clientWidth; });
    check(wide <= 0, `${name}: nothing runs past the side`, wide);
    await c.shot(name);
    await c.browser.close();
  }),
];

try {
  await Promise.all(parts.map((p) => p()));
} catch (e) {
  bad++;
  console.log(`FAIL ${e.stack}`);
} finally {
  await srv.close();
}
console.log(bad ? `connections_probe: ${bad} failed` : "connections_probe: all ok");
process.exit(bad ? 1 : 0);
