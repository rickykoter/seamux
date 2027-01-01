#!/usr/bin/env node
// Phone access on the demo: the Mac's setup sheet (phone_setup.ts) by mouse
// and by keyboard, what news from a phone may not take from the person, its
// look in dark, light and Touch; and the page a phone opens to pair
// (phone.ts), by touch at two widths, with the phone server's answers faked;
// and the app a paired phone gets (phone_shell.ts), with a stand-in for its
// Mac (phone_mac.mjs): each kind of ask answered, an answer that is lost on
// the way, the Mac answering first, and the Mac away; a workspace and its
// chat (phone_workspace.ts), the ways in and out of one, and a new one; and
// its terminal (phone_terminal.ts): keys, width, paste and a held command; and
// its pages (phone_pages.ts): a plan and its Go, a review, a chart, a file, and
// which messages a framed page is heard for; and the pages under Bosun, Lookout
// and More (phone_more.ts), the app's own views one column at a time, and the
// phone unpairing itself.
//
//   node docs/demo/app/phone_probe.mjs [--shots DIR]
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launch, startServer } from "./shoot.mjs";

const require = createRequire(new URL("../reel/package.json", import.meta.url));
const at = process.argv.indexOf("--shots");
const shots = at > 0 ? process.argv[at + 1] : "";
if (shots) mkdirSync(shots, { recursive: true });
const srv = await startServer();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const shot = async (page, name) => shots && (await page.screenshot({ path: join(shots, `${name}.png`) }));

/** The app, freshly loaded, with its phone button. */
async function mac({ dark = true, touch = false, width = 1440, height = 900 } = {}) {
  const l = await launch({ dark, width, height });
  if (touch) await l.context.addInitScript(() => localStorage.setItem("seamux.density", "touch"));
  const { page } = l;
  await page.goto(srv.url);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const sheet = page.locator(".phone-sheet");
  return {
    ...l,
    sheet,
    toggle: sheet.getByRole("switch", { name: "Phone access" }),
    btn: (name) => sheet.getByRole("button", { name, exact: true }),
    ask: (name) => page.evaluate((n) => window.__seamuxDemo.phone.ask(n), name),
    set: (part) => page.evaluate((p) => window.__seamuxDemo.phone.set(p), part),
    state: () => page.evaluate(() => window.__seamuxDemo.handlers.phone_state()),
    focus: () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || document.activeElement?.className),
  };
}

/** The phone's page on a phone's screen. `api` answers the phone server's
 *  routes: a value, or a function of the request's body. */
async function phone({ width = 390, height = 844, dark = true, calm = false, demo = false, api = {} }) {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: dark ? "dark" : "light", reducedMotion: calm ? "reduce" : "no-preference" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(/\/(api|pair)\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const a = typeof api[path] === "function" ? api[path](route.request().postDataJSON()) : api[path];
    if (a === undefined) return route.abort();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(a) });
  });
  await page.goto(new URL(`/phone.html${demo ? "?demo" : ""}`, srv.url).href);
  return { browser, context, page, errors, title: (t) => page.getByRole("heading", { name: t }).waitFor({ timeout: 5000 }).then(() => true, () => false) };
}

/** The app on a paired phone, its board loaded. */
async function board(o = {}) {
  const p = await phone({ ...o, demo: true });
  const { page } = p, card = page.locator(".askbox");
  await card.locator(".opt").first().waitFor({ timeout: 15000 });
  return {
    ...p, card,
    row: (name) => page.locator(".ws", { hasText: name }),
    opt: (name) => card.locator(".opt", { hasText: name }),
    send: card.locator(".go"),
    over: page.locator(".ans"),
    away: page.locator(".gone"),
    note: card.locator(".note"),
    /** Drive the Mac: a function of it, and what it needs from here. */
    mac: (fn, arg) => page.evaluate(`(${fn})(window.__seamuxDemo.mac, ${JSON.stringify(arg ?? null)})`),
    sent: (cmd) => page.evaluate((c) => window.__seamuxDemo.mac.calls.filter((x) => x.cmd === c).map((x) => x.args), cmd),
    says: (loc, re) => loc.filter({ hasText: re }).first().waitFor({ timeout: 5000 }).then(() => true, () => false),
  };
}

/** docs-copy's terminal, whose question needs the person. */
async function terminal(o) {
  const b = await board(o), { page } = b;
  await page.evaluate(() => { location.hash = `ws/${window.__seamuxDemo.handlers.board_state().rows.find((r) => r.name === "docs-copy").id}`; });
  const rows = page.locator(".term .xterm-rows");
  await rows.filter({ hasText: "coupon codes" }).waitFor({ timeout: 8000 });
  const shell = () => b.mac((m) => m.shell("docs-copy"));
  return {
    ...b, rows, shell,
    view: page.locator(".term-view"),
    line: page.getByRole("textbox", { name: "A line for the terminal" }),
    key: (name) => page.locator(".keys").getByRole("button", { name, exact: true }),
    /** Whether what its shell got comes to end in `text`. */
    async got(text) {
      for (let i = 0; i < 40; i++) {
        if ((await shell()).got.endsWith(text)) return true;
        await page.waitForTimeout(50);
      }
      return false;
    },
  };
}

/** What is too small to press, and how far the content runs past its box. */
const fits = (page, box, tap) => page.evaluate(([box, tap]) => {
  const b = document.querySelector(box);
  const small = [...b.querySelectorAll("button, summary, input")].filter((e) => e.getClientRects().length).flatMap((e) => {
    // A checkbox is pressed by its label too.
    const r = ((e.type === "checkbox" && e.closest("label")) || e).getBoundingClientRect();
    // The switch keeps its size and reaches further with its ::before.
    // All of a voyage's item opens it.
    if (e.matches(".vy-item .vy-open")) return e.closest(".vy-item").getBoundingClientRect().height < tap ? [e.textContent] : [];
    const more = e.getAttribute("role") === "switch" ? -2 * parseFloat(getComputedStyle(e, "::before").top) : 0;
    return r.height + more < tap - 0.5 || r.width < 24 ? [`${e.textContent || e.className} ${Math.round(r.width)}x${Math.round(r.height + more)}`] : [];
  });
  return { small, wide: b.scrollWidth - b.clientWidth };
}, [box, tap]);

const parts = [
  // By mouse: on, a phone pairs, a second is turned down, one is removed, off.
  async () => {
    const m = await mac();
    const { page, sheet } = m;
    await page.locator("#phone").click();
    check(await sheet.isVisible(), "the button opens the sheet");
    check((await m.toggle.getAttribute("aria-checked")) === "false" && await sheet.locator(".phone-add").isHidden(), "access starts off, with no code to scan");
    await shot(page, "mac-off");
    await m.toggle.click();
    await sheet.locator(".phone-qr path").first().waitFor();
    check((await m.toggle.getAttribute("aria-checked")) === "true" && /demo-mac\.local:7442/.test(await sheet.locator(".phone-url").innerText()), "turning it on shows the code and its address");
    const print = await sheet.locator(".phone-print").innerText();
    check(print.replace(/\n/g, ":") === (await m.state()).fingerprint && print.split("\n").length === 4, "the fingerprint is whole, in four rows", print);
    await m.btn("Page won't open? Use this Mac's address").click();
    check(/192\.168\.1\.20/.test(await sheet.locator(".phone-url").innerText()) && /192\.168/.test(await sheet.locator(".phone-qr").getAttribute("aria-label")), "the code can hold the Mac's address");
    await shot(page, "mac-on");
    await m.ask("Pixel 9");
    await sheet.locator(".phone-ask").waitFor();
    const code = (await m.state()).asks[0].code;
    check((await sheet.locator(".phone-code").innerText()).replace(/\s/g, "") === code, "an asking phone shows its name and code");
    await shot(page, "mac-ask");
    await m.btn("Allow").click();
    await sheet.locator(".phone-list li").waitFor();
    check((await sheet.locator(".phone-ask").count()) === 0 && /Pixel 9\s+Connected now/.test(await sheet.locator(".phone-list").innerText()), "Allow pairs it");
    check((await sheet.locator(".phone-add").getAttribute("open")) === null, "the steps fold away once a phone is paired");
    check(/1 connected/.test(await page.locator("#phone").getAttribute("aria-label")), "the button says a phone is connected");
    await m.ask("Unknown");
    await m.btn("Deny").click();
    check((await m.state()).phones.length === 1 && (await sheet.locator(".phone-ask").count()) === 0, "Deny pairs nothing");
    await shot(page, "mac-paired");
    await m.btn("Remove Pixel 9").click();
    check((await m.state()).phones.length === 1, "one press of Remove only asks");
    await m.btn("Remove Pixel 9 for good?").click();
    check((await m.state()).phones.length === 0 && await sheet.getByText("Your phones").isHidden(), "the second removes it");
    await m.toggle.click();
    check(!(await m.state()).on && await sheet.locator(".phone-add").isHidden(), "turning it off takes the code away");
    await page.mouse.click(5, 400);
    check(await sheet.isHidden(), "a press outside closes it");
    check(m.errors.length === 0, "no errors in the page", m.errors);
    await m.browser.close();
  },
  // By keyboard, with news from phones arriving meanwhile.
  async () => {
    const m = await mac();
    const { page, sheet } = m;
    await page.locator("#phone").focus();
    await page.keyboard.press("Enter");
    check((await m.toggle.evaluate((e) => e === document.activeElement)), "Enter opens it on the switch");
    await page.keyboard.press("Space");
    await sheet.locator(".phone-qr path").first().waitFor();
    check((await m.toggle.evaluate((e) => e === document.activeElement)), "the switch keeps the keyboard");
    await m.ask("Pixel 9");
    await page.keyboard.press("Tab");
    check((await m.focus()) === "Allow", "Tab goes on to Allow", await m.focus());
    await m.ask("Tablet");
    await m.set({ message: "phone.json could not be written." });
    check((await m.focus()) === "Allow" && /could not be written/.test(await sheet.locator(".phone-error").innerText()), "another phone and a warning leave the keyboard where it is", await m.focus());
    await m.set({ message: "" });
    check((await sheet.locator(".phone-error").innerText()) === "", "a warning that is over goes away");
    await page.keyboard.press("Enter");
    await sheet.locator(".phone-list li").waitFor();
    check((await m.toggle.evaluate((e) => e === document.activeElement)), "an answered ask hands the keyboard to the switch, not to nothing");
    await m.btn("Remove Pixel 9").focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => { const p = window.__seamuxDemo.phone; p.connect("p1", false); });
    check((await m.focus()) === "Remove Pixel 9 for good?", "news of the phone keeps a half-pressed Remove", await m.focus());
    await page.keyboard.press("Shift+Tab");
    check((await m.btn("Remove Pixel 9").count()) === 1, "leaving Remove takes the question back");
    await page.keyboard.press("Escape");
    check(await sheet.isHidden() && await page.locator("#phone").evaluate((e) => e === document.activeElement), "Escape closes it and gives the button the keyboard", await m.focus());
    // The page says it closed a moment after the sheet has gone.
    let s = await m.state();
    for (let i = 0; i < 40 && s.setup.length; i++) {
      await page.waitForTimeout(50);
      s = await m.state();
    }
    check(s.setup.length === 0 && s.asks.length === 0 && s.on, "closing ends pairing and leaves access on");
    await m.browser.close();
  },
  // The states a person meets when something is wrong.
  async () => {
    const m = await mac({ dark: false });
    const { page, sheet } = m;
    await page.locator("#phone").click();
    await m.set({ on: true, status: "starting" });
    check(/login password/.test(await sheet.locator(".phone-note").innerText()), "while it starts, it says macOS may ask for the password");
    await shot(page, "mac-starting");
    await m.set({ on: true, status: "error", message: "Port 7443 is in use by another program." });
    check(/7443/.test(await sheet.locator(".phone-note").innerText()) && /not running/.test(await page.locator("#phone").getAttribute("aria-label")), "a failed start says why, on the button too");
    await shot(page, "mac-error");
    check(await sheet.locator(".phone-outdated").isHidden(), "a new certificate is not offered where it would not help");
    await m.set({ on: true, status: "error", outdated: true, message: "The phone certificate saved in Keychain can't be read. Make a new one." });
    check(await m.btn("Make a new certificate").isVisible() && !/name changed/.test(await sheet.locator(".phone-outdated").innerText()), "one that can't be read can be made again");
    await m.set({ outdated: false });
    await m.toggle.click();
    await m.toggle.click();
    await m.set({ outdated: true });
    const before = (await m.state()).fingerprint;
    await m.btn("Make a new certificate").click();
    check((await m.state()).fingerprint !== before && await sheet.locator(".phone-outdated").isHidden(), "an old certificate is replaced from the sheet");
    await m.browser.close();
  },
  // Its look, and room for a pointer or a finger.
  ...[{ dark: false }, { touch: true }, { width: 760, height: 560 }].map((o) => async () => {
    const m = await mac(o);
    const name = `${o.touch ? "touch" : o.dark === false ? "light" : "dark"}-${o.width ?? 1440}`;
    await m.page.locator("#phone").click();
    await m.toggle.click();
    await m.ask("Pixel 9");
    await m.btn("Allow").click();
    await m.ask("Tablet in the kitchen with a long name");
    await m.sheet.locator("summary").click();
    const f = await fits(m.page, ".phone-sheet", o.touch ? 44 : 24);
    check(f.small.length === 0, `${name}: every control takes a finger or a pointer`, f.small);
    check(f.wide <= 0, `${name}: nothing runs past the sheet`, f.wide);
    const off = await m.page.evaluate(() => {
      const b = document.getElementById("phone"), i = b.querySelector("svg").getBoundingClientRect(), o = b.getBoundingClientRect(), d = getComputedStyle(b, "::after");
      return [o.left + parseFloat(d.left) - i.right, i.top - (o.top + parseFloat(d.top) + 6)].map(Math.round);
    });
    check(off.every((n) => n <= 0), `${name}: the connected dot touches the icon`, off);
    await shot(m.page, `mac-${name}`);
    await m.browser.close();
  }),
  // The phone: it asks, waits, and is let in.
  ...[{ width: 390 }, { width: 360, height: 640, dark: false }].map((o) => async () => {
    let paired = false, polls = 0, asked = null;
    const p = await phone({ ...o, api: {
      "/api/me": () => ({ paired, name: paired ? "Pixel 9" : "", pairing: true }),
      "/pair/ask": (b) => { asked = b; return { code: "204817", ticket: "t1", waitS: 120 }; },
      "/pair/wait": (b) => { if (b.ticket !== "t1") return { state: "gone" }; if (++polls < 3) return { state: "waiting" }; paired = true; return { state: "paired" }; },
    } });
    const { page } = p;
    const w = o.width;
    check(await p.title("Pair this phone"), `phone ${w}: an unpaired phone can ask`);
    check((await page.evaluate(() => typeof window.__seamuxDemo)) === "undefined", `phone ${w}: the page runs without the app's stand-in`);
    check(/on your Mac's screen/.test(await page.locator("#door-text").innerText()), `phone ${w}: opened by address, it says "your Mac"`);
    const f = await fits(page, "body", 48);
    check(f.small.length === 0 && f.wide <= 0, `phone ${w}: it fits, and a finger can press all of it`, f);
    await shot(page, `phone-${w}-pair`);
    await page.locator("#door-name").fill("Kitchen phone");
    await page.getByRole("button", { name: "Pair this phone" }).tap();
    check(await p.title("Compare the code") && (await page.locator("#door-code").innerText()) === "204 817" && asked?.name === "Kitchen phone", `phone ${w}: it shows the code the Mac shows`, asked);
    check(await page.locator("#door-title").evaluate((e) => e === document.activeElement), `phone ${w}: a screen reader is taken to what is new`);
    await shot(page, `phone-${w}-code`);
    check(await p.title("Regatta") && await page.locator("#door").isHidden(), `phone ${w}: once allowed, the app takes the door's place`);
    check(/This phone is paired with your Mac/.test(await page.locator(".ans[role=status]").innerText()), `phone ${w}: and it says the phone was let in`);
    await shot(page, `phone-${w}-paired`);
    check(p.errors.length === 0, `phone ${w}: no errors in the page`, p.errors);
    await p.browser.close();
  }),
  // The ways it does not work, each with a way on.
  async () => {
    let me = { paired: false, name: "", pairing: false }, ask = { error: "slow" }, wait = { state: "denied" };
    const p = await phone({ api: { "/api/me": () => me, "/pair/ask": () => ask, "/pair/wait": () => wait } });
    const { page } = p;
    const again = page.locator("#door-again");
    const press = () => page.getByRole("button", { name: "Pair this phone" }).tap();
    check(await p.title("Not paired yet"), "with the Mac's sheet closed, it says to open it");
    await shot(page, "phone-closed");
    me = { ...me, pairing: true };
    await again.tap();
    check(await p.title("Pair this phone"), "Try again looks again");
    await press();
    check(await p.title("Too many tries"), "too many asks says to wait");
    ask = { code: "111222", ticket: "t", waitS: 120 };
    await again.tap();
    await p.title("Pair this phone");
    await press();
    check(await p.title("Your Mac said no"), "a Deny is told");
    wait = { state: "gone" };
    await again.tap();
    await p.title("Pair this phone");
    await press();
    check(await p.title("That request ended"), "an unanswered ask is told");
    me = undefined;
    await again.tap();
    check(await p.title("Can't reach your Mac"), "a Mac that is away is told");
    check(p.errors.length === 0, "no errors on the way", p.errors);
    await p.browser.close();
  },
  // The board: every ask in turn, each answered from its card.
  ...[{ width: 390 }, { width: 360, height: 640, dark: false, calm: true }].map((o) => async () => {
    const b = await board(o), { page } = b, w = `board ${o.width}`;
    check(await b.title("4 need you") && /checkout-flow/.test(await b.card.locator(".who").innerText()), `${w}: the longest wait is open in place`);
    check((await page.locator(".tabs button").first().getAttribute("aria-label")) === "Dock, 4 need you", `${w}: the tab counts them`);
    const f = await fits(page, "#app", 40);
    check(f.small.length === 0 && f.wide <= 0, `${w}: it fits, and a finger can press all of it`, f);
    await shot(page, `${o.width}-board`);
    await b.send.tap({ force: true });
    check((await b.sent("chat_answer")).length === 0 && /Pick an answer/.test(await b.send.innerText()), `${w}: nothing is sent before an answer is picked`);
    await b.opt("400 Bad").tap();
    await b.opt("422 Unp").tap();
    check((await b.opt("422").getAttribute("aria-checked")) === "true" && (await b.opt("400").getAttribute("aria-checked")) === "false", `${w}: one pick replaces the other`);
    await shot(page, `${o.width}-picked`);
    await b.send.tap();
    check(await b.says(b.over, /checkout-flow: answered 422/), `${w}: it says what was answered`);
    const a = await b.sent("chat_answer");
    check(a.length === 1 && a[0].requestId.startsWith("ask-1") && a[0].by === "phone" && Object.values(a[0].response.updatedInput.answers)[0] === "422 Unprocessable Entity", `${w}: the chat got that answer, once`, a);
    check(await b.title("3 need you") && /receipt-email/.test(await b.card.locator(".who").innerText()), `${w}: the next one opens`);
    await shot(page, `${o.width}-permission`);
    check(/npm run build\nnode scripts\/send-receipt/.test(await b.card.locator(".cmd").innerText()), `${w}: a permission shows the whole command`);
    await page.waitForTimeout(400);
    await b.opt("Deny").tap();
    await b.card.locator(".own").fill("Not to that address");
    await shot(page, `${o.width}-deny`);
    await b.send.tap();
    check(await b.says(b.over, /receipt-email: Denied/), `${w}: a permission is denied with its reason`);
    check((await b.sent("chat_answer"))[1]?.response.message === "Not to that address", `${w}: Claude gets the reason`);
    // The terminal's question is only text here: it opens, and is not answered.
    check(/docs-copy/.test(await b.card.locator(".who").innerText()) && (await b.card.locator(".opt").count()) === 0, `${w}: a terminal's question has no choices here`);
    await page.waitForTimeout(400);
    await b.card.getByRole("button", { name: "Answer in its terminal" }).tap();
    check(await b.title("docs-copy") && await page.locator(".tabs").isHidden() && (await page.locator(".parts [aria-pressed=true]").getAttribute("aria-label")) === "Terminal", `${w}: it opens its workspace, on the terminal`);
    await page.goBack();
    check(await b.title("2 need you"), `${w}: Android's back returns to the board`);
    await b.row("coupons-ui").tap();
    check(await b.says(b.card.locator("h2"), /Start increment 1/) && await b.card.locator("h2").evaluate((e) => e === document.activeElement), `${w}: a row opens in place and takes the reader along`);
    await shot(page, `${o.width}-go`);
    await b.send.tap();
    check(await b.says(b.over, /coupons-ui: started increment 1/) && await b.title("1 needs you"), `${w}: Go starts the increment`);
    const g = await b.sent("board_act");
    check(g.length === 1 && g[0].action === "go" && g[0].extra === "1", `${w}: it is sent once`, g);
    // Nothing left: the board says so and stays calm.
    await b.mac((m) => m.set("docs-copy", { kind: "running", badge: "working", terminal: 0 }));
    check(await b.title("Nothing needs you") && await page.locator(".tabs .n").isHidden(), `${w}: with nothing left, it says so`);
    await shot(page, `${o.width}-calm`);
    if (o.calm) check(await page.evaluate(() => [...document.querySelectorAll("#app, #app *")].every((e) => { const s = getComputedStyle(e); return s.transitionDuration === "0s" && s.animationName === "none"; })), `${w}: with reduced motion, nothing moves`);
    check(b.errors.length === 0, `${w}: no errors in the page`, b.errors);
    await b.browser.close();
  }),
  // News while the person writes, and the Mac being first.
  async () => {
    const b = await board(), { page } = b;
    await b.card.getByRole("button", { name: "Answer in your own words" }).tap();
    const own = b.card.locator(".own");
    await own.fill("Use 410");
    await b.mac((m) => m.set("nightly-reindex", { kind: "attend", badge: "asked you", since: 1, said: "Rerun it?" }));
    check(await b.title("5 need you"), "a new ask arrives");
    check((await own.inputValue()) === "Use 410" && await own.evaluate((e) => e === document.activeElement), "what is being typed stays, with the keyboard");
    await b.mac((m) => m.ask("checkout-flow", [{ question: "Log it too?", header: "", multiSelect: false, options: [{ label: "Yes", description: "" }] }], "later"));
    await page.waitForTimeout(700);
    check((await own.inputValue()) === "Use 410", "a second question in the same chat waits its turn");
    await b.mac((m) => m.answer("checkout-flow", "400 Bad Request"));
    check(await b.says(b.over, /checkout-flow was answered on your Mac: 400 Bad Request/), "the Mac was first, and the phone says so");
    check(await b.says(b.card.locator("h2"), /Log it too/) && (await b.sent("chat_answer")).length === 0, "the next question comes up, and nothing was sent");
    await page.waitForTimeout(400);
    await b.card.getByRole("button", { name: "Answer in your own words" }).tap();
    await own.fill("Only the first");
    await b.send.tap();
    check(await b.says(b.over, /answered Only the first/), "an answer in one's own words is sent");
    await b.browser.close();
  },
  // The open ask folds away, to see the rest, and stays so; the switcher finds.
  async () => {
    const b = await board(), { page } = b, who = b.card.locator(".who");
    const tall = await page.evaluate(() => [...document.querySelectorAll(".go, .opt")].map((e) => e.getBoundingClientRect().height).filter(Boolean));
    check(tall.every((h) => h >= 44), "what answers is 44px tall", tall);
    check(/^(now|\d+[mhd])$/.test(await b.row("coupons-api").locator(".st").innerText()), "a working row says for how long", await b.row("coupons-api").locator(".st").innerText());
    await b.opt("422").tap();
    await who.tap();
    const row = b.row("checkout-flow");
    check(await b.card.count() === 0 && (await row.getAttribute("aria-expanded")) === "false" && await row.evaluate((e) => e === document.activeElement), "the open ask folds to its row, which keeps the focus");
    await b.mac((m) => m.set("nightly-reindex", { kind: "attend", badge: "asked you", said: "Rerun it?", since: Date.now() }));
    check(await b.title("5 need you") && await b.card.count() === 0, "a new ask opens nothing by itself then");
    await row.tap();
    check((await b.opt("422").getAttribute("aria-checked")) === "true", "opened again, it has what was picked");
    await b.send.tap();
    check(await b.says(b.over, /answered 422/) && await b.says(who, /receipt-email/), "answered, the next one opens as before");
    await b.row("coupons-api").tap();
    await page.locator(".nm").tap();
    const sheet = page.getByRole("dialog", { name: "Workspaces" });
    check(/asked you, \d+m/.test(await sheet.locator(".ws", { hasText: "docs-copy" }).innerText()), "the switcher says how long each has waited");
    const slid = () => sheet.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)).then(() => {}));
    await slid();
    const finder = sheet.getByRole("searchbox", { name: "Find a workspace" }), stood = await finder.boundingBox();
    check(!(await finder.evaluate((e) => e === document.activeElement)), "the switcher brings no keyboard up by itself");
    await finder.fill("search");
    check(JSON.stringify(await finder.boundingBox()) === JSON.stringify(stood), "its find box stays where it is while the list gets shorter");
    check((await sheet.locator(".ws:visible").count()) === 1, "and finds a workspace by its name");
    await sheet.locator(".ws:visible").tap();
    check(await b.title("search-index"), "which opens");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // In a chat, Allow and Deny are side by side, and what lasts is apart from them.
  async () => {
    const b = await board(), { page } = b;
    await b.row("receipt-email").tap();
    await b.card.getByRole("button", { name: "Open the chat" }).tap();
    const pin = page.locator(".chat-card.pinned"), at = (l) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
    await pin.locator(".chat-choice.primary").waitFor();
    const [yes, no, more] = [await at(pin.locator(".chat-choice.primary")), await at(pin.locator(".chat-choice.deny")), await at(pin.locator(".chat-choice", { hasText: "Always allow" }).first())];
    check(yes.top === no.top && yes.right < no.left && Math.min(yes.bottom - yes.top, no.bottom - no.top) >= 44 && more.top - yes.bottom >= 12, "Allow and Deny share a row, and Always allow is apart, under them", { yes, no, more });
    await b.browser.close();
  },
  // More than one lasting grant folds into a row, on the board and in the chat.
  async () => {
    const b = await board(), { page } = b, rule = (ruleContent) => ({ type: "addRules", rules: [{ toolName: "Bash", ruleContent }], behavior: "allow", destination: "localSettings" });
    await b.row("receipt-email").tap();
    await b.says(b.card.locator(".cmd"), /send-receipt/);
    await b.mac((m, s) => m.rival("receipt-email", "npm test", "ask-9", s), [rule("npm test"), rule("npm:*")]);
    await page.waitForTimeout(900);
    await b.mac((m) => m.answer("receipt-email"));
    check(await b.says(b.card.locator(".cmd"), /npm test/), "the ask with two lasting grants shows");
    const fold = b.card.getByRole("button", { name: /^Always allow… 2 choices/ }), grants = b.card.getByRole("radio", { name: /^Always allow/ });
    check(await fold.isVisible() && await grants.count() === 0 && await b.opt("Deny").isVisible(), "they are folded between Allow and Deny");
    await fold.tap();
    check(await grants.count() === 2 && await fold.count() === 0 && (await b.sent("chat_answer")).length === 0, "a tap shows both, and answers nothing");
    await b.card.getByRole("button", { name: "Open the chat" }).tap();
    await page.locator(".chips .chip").last().tap();
    const pin = page.locator(".chat-card.pinned", { hasText: "npm test" }), more = pin.locator(".chat-lasting"), always = pin.locator(".chat-choice:visible", { hasText: "Always allow Bash" });
    await more.waitFor({ timeout: 8000 });
    check(await always.count() === 0, "the chat folds them too");
    const spot = await more.boundingBox(), twice = [spot.x + 60, spot.y + spot.height / 2];
    await page.touchscreen.tap(...twice);
    await page.touchscreen.tap(...twice);
    check(await always.count() === 2 && await more.count() === 0 && (await b.sent("chat_answer")).length === 0, "and a tap shows them, answering nothing, even a double one");
    await page.waitForTimeout(450);
    await always.first().tap();
    const sent = await b.sent("chat_answer");
    check(sent.length === 1 && sent[0].response.updatedPermissions?.[0].rules[0].ruleContent === "npm test", "the one tapped is what is sent", sent);
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // What sends or approves is 44px in the app's own views too, a terminal has
  // an Enter, and a chat's outline is in the menu.
  async () => {
    const b = await board({ width: 360, height: 640 }), { page } = b, go = (to) => page.evaluate((to) => (location.hash = to), to);
    const tall = async (l, what) => {
      await l.first().waitFor({ timeout: 8000 });
      const h = (await l.first().boundingBox()).height;
      check(h >= 43.5, `${what} is 44px tall`, h);
    };
    await b.row("coupons-api").tap();
    await b.says(page.locator(".chat-view"), /The price now takes/);
    // Low enough that the talk scrolls: there is no outline of less.
    await page.setViewportSize({ width: 360, height: 400 });
    await page.locator(".chat-map-open:not([hidden])").waitFor({ state: "attached", timeout: 8000 });
    await page.getByRole("button", { name: "Workspace actions" }).tap();
    await page.getByRole("dialog").getByRole("button", { name: /^Outline/ }).tap({ timeout: 8000 });
    check(await page.getByRole("dialog", { name: "Prompts in this chat" }).isVisible(), "the menu opens the chat's outline");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 360, height: 640 });
    await go("bosun/answers");
    await tall(page.locator(".bosun-ob-send"), "the Bosun's Send");
    await go("lookout");
    await page.locator("#review .r-item").first().waitFor();
    check(await page.locator("#review .r-form").isHidden(), "Lookout's form for a new review is folded");
    await page.locator("#review .r-form .r-err").evaluate((e) => (e.textContent = "No profiles offered"));
    check(await page.locator("#review .r-err").isVisible() && await page.locator("#review .r-form .r-input").isHidden(), "and still says what went wrong");
    await page.locator("#review .r-form .r-err").evaluate((e) => (e.textContent = ""));
    await page.locator("#review .r-item", { hasText: "PR #41" }).tap();
    await tall(page.locator(".r-land-tools .r-btn.primary"), "Approve");
    await go("board");
    await b.row("docs-copy").tap();
    await b.card.getByRole("button", { name: "Answer in its terminal" }).tap();
    const enter = page.getByRole("button", { name: "Enter", exact: true }), box = await enter.boundingBox();
    check(box.x + box.width <= 360, "the terminal's Enter is on the screen, however narrow", box);
    await page.getByRole("button", { name: "Back to the board" }).tap();
    await page.getByRole("button", { name: "New workspace" }).tap();
    await tall(page.locator(".newws-go"), "Create");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // Two chats of one workspace ask under the same id: what the card shows is
  // what its button answers.
  async () => {
    const b = await board(), { page } = b;
    await b.row("receipt-email").tap();
    await b.says(b.card.locator(".cmd"), /send-receipt/);
    const rival = await b.mac((m) => m.rival("receipt-email", "rm -rf fixtures/old", "ask-2"));
    await page.waitForTimeout(900);
    check(rival.ids[0] && rival.ids[0] === rival.ids[1] && /send-receipt/.test(await b.card.innerText()), "a second chat's ask waits behind the first, under the same id", rival);
    await b.opt("Allow").first().tap();
    await b.mac((m) => m.answer("receipt-email"));
    check(await b.says(b.card, /rm -rf fixtures\/old/) && !/send-receipt/.test(await b.card.innerText()), "answered on the Mac, the card shows the other chat's command, though its id is the same", await b.card.innerText());
    check((await b.opt("Allow").first().getAttribute("aria-checked")) === "false" && (await b.send.getAttribute("aria-disabled")) === "true", "with nothing picked for it yet");
    await page.waitForTimeout(400);
    await b.opt("Deny").tap();
    await b.send.tap();
    await b.says(b.over, /Denied/);
    const s = await b.sent("chat_answer");
    check(s.length === 1 && s[0].surfaceId === rival.surface && s[0].response.behavior === "deny", "and the answer goes to that chat", s);
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // An answer is being written to one chat when another of its workspace asks.
  async () => {
    const b = await board(), { page } = b;
    await b.row("receipt-email").tap();
    await b.says(b.card.locator(".cmd"), /send-receipt/);
    await b.mac((m) => m.rival("receipt-email", "npm run seed", "ask-9"));
    await page.waitForTimeout(900);
    await b.mac((m) => m.answer("receipt-email"));
    check(await b.says(b.card, /npm run seed/), "the second chat's ask is up");
    await page.waitForTimeout(400);
    await b.opt("Deny").tap();
    const own = b.card.locator(".own");
    await own.fill("Keep the old data");
    await b.mac((m) => m.ask("receipt-email", [{ question: "Send it now?", header: "", multiSelect: false, options: [{ label: "Yes", description: "" }] }], "later"));
    await page.waitForTimeout(900);
    check(/npm run seed/.test(await b.card.innerText()) && (await own.inputValue()) === "Keep the old data", "the first chat asks again: the card and what is typed in it stay", await b.card.innerText());
    await b.send.tap();
    check(await b.says(b.card, /Send it now/) && (await b.sent("chat_answer")).length === 1, "once it is answered, the first chat's question comes up");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A chat no longer heard can come back counting its asks from the start.
  async () => {
    const b = await board(), { page } = b, again = /checkout-flow was answered on your Mac: 400 Bad Request/;
    await b.mac((m) => m.answer("checkout-flow", "400 Bad Request"));
    check(await b.says(b.over, again), "an answer on the Mac is told");
    for (let i = 0; i < 60 && !(await b.sent("chat_detach")).length; i++) await page.waitForTimeout(50);
    check((await b.sent("chat_detach")).length > 0, "with nothing asked, the chat is no longer heard");
    await b.mac((m) => m.answer("receipt-email"));
    check(await b.says(b.over, /receipt-email/), "another chat's answer takes its place");
    await b.mac((m) => m.ask("checkout-flow", [{ question: "And for an empty code?", header: "", multiSelect: false, options: [{ label: "400 Bad Request", description: "" }] }], "ask-1"));
    await page.waitForTimeout(1200);
    await b.mac((m) => m.answer("checkout-flow", "400 Bad Request"));
    check(await b.says(b.over, again), "the same answer to the same id is told again", await b.over.innerText());
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A chat starts again while the phone is away, and uses an id it had before.
  async () => {
    const b = await board(), { page } = b;
    const q = (question) => [{ question, header: "", multiSelect: false, options: [{ label: "Yes", description: "" }] }];
    await b.mac((m, q) => m.ask("checkout-flow", q, "later"), q("Log it too?"));
    await b.mac((m) => m.answer("checkout-flow", "400 Bad Request"));
    check(await b.says(b.card.locator("h2"), /Log it too/), "one ask is answered, the next is up");
    await b.mac((m) => m.away(true));
    await b.away.waitFor({ timeout: 5000 });
    await b.mac((m, q) => { m.restart("checkout-flow"); m.ask("checkout-flow", q, "first"); }, q("Start over?"));
    await b.mac((m) => m.away(false));
    await b.away.waitFor({ state: "hidden", timeout: 12000 });
    check(await b.says(b.card.locator("h2"), /Start over/), "back again, the card shows what the restarted chat asks");
    await b.mac((m, q) => m.ask("checkout-flow", q, "ask-1"), q("Drop the old table?"));
    await page.waitForTimeout(700);
    await b.mac((m) => m.answer("checkout-flow", "Yes"));
    check(await b.says(b.card.locator("h2"), /Drop the old table/), "an ask under an id that was answered before the restart still shows", await b.card.innerText());
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // The row in use goes to another section, behind one that waited longer.
  async () => {
    const b = await board(), { page } = b, focused = (l) => l.evaluate((e) => e === document.activeElement);
    await b.row("coupons-api").tap();
    await b.title("coupons-api");
    await page.locator(".work").getByRole("button", { name: "Back to the board" }).tap();
    check(await b.title("4 need you") && await focused(b.row("coupons-api")), "back on the board, the row that was left has the focus");
    await b.mac((m) => m.set("coupons-api", { kind: "attend", badge: "asked you", said: "Ship it?", since: Date.now() }));
    check(await b.title("5 need you") && await b.says(b.row("coupons-api"), /asked you/), "it asks, and moves up to what needs you");
    check(await focused(b.row("coupons-api")), "and keeps the focus");
    await b.mac((m) => m.set("nightly-reindex", { kind: "running", badge: "rerunning" }));
    check(await b.says(b.row("nightly-reindex"), /rerunning/), "the board goes on drawing");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // The connection goes: before the answer ran, after it ran, and for long.
  async () => {
    const b = await board(), { page } = b;
    await b.opt("422").tap();
    await b.mac((m) => m.lose("chat_answer", false));
    await b.send.tap();
    check(await b.says(b.note, /didn't arrive/), "an answer that was lost says so once the Mac is back");
    check((await b.opt("422").getAttribute("aria-checked")) === "true", "the pick is still there");
    await shot(page, "390-missed");
    await b.mac((m) => m.lose("chat_answer", true));
    await b.send.tap();
    check(await b.says(b.over, /checkout-flow: answered 422/), "one that arrived is told as answered, though nobody confirmed it");
    check((await b.sent("chat_answer")).length === 2, "the phone never sends twice by itself");
    await page.waitForTimeout(400);
    await b.mac((m) => m.away(true));
    check(await b.says(b.away, /Can't reach your Mac/) && /from moments ago/.test(await b.away.innerText()), "with the Mac away, it says so and how old the board is");
    check(await b.title("3 need you") && await b.opt("Allow").first().isDisabled() && /Can't send/.test(await b.send.innerText()), "the last board stays, and nothing can be sent");
    await shot(page, "390-away");
    await b.away.getByRole("button", { name: "Try again" }).tap();
    check(/Trying again/.test(await b.away.innerText()), "Try again tries");
    await b.mac((m) => { m.set("coupons-api", { kind: "done", badge: "done" }); m.away(false); });
    await b.away.waitFor({ state: "hidden", timeout: 12000 });
    await page.getByRole("button", { name: /^Finished and idle/ }).tap();
    check(await b.says(b.row("coupons-api"), /done/) && !(await b.opt("Allow").first().isDisabled()), "back again: what was missed is there, and answers can be sent");
    await b.mac((m) => m.unpair());
    check(await b.title("Not paired yet"), "a phone that was removed is back at the door");
    await b.browser.close();
  },
  // Finding a workspace, and the other tabs.
  async () => {
    const b = await board(), { page } = b;
    await page.getByRole("button", { name: "Find a workspace" }).tap();
    check(await b.card.count() === 0 && await b.row("checkout-flow").isVisible(), "finding shows every ask as a row");
    await page.getByRole("searchbox").fill("reindex");
    check((await page.locator(".ws:visible").count()) === 1 && await b.row("nightly-reindex").isVisible() && await b.title("4 need you"), "search leaves what matches, and the count as it was");
    await page.getByRole("searchbox").fill("zebra");
    check(await page.getByText("No workspace matches.").isVisible(), "nothing found is said");
    await page.keyboard.press("Escape");
    check(await b.card.isVisible() && await page.getByRole("searchbox").isHidden(), "Escape puts the board back");
    await b.opt("422").tap();
    await page.getByRole("button", { name: "Find a workspace" }).tap();
    await page.getByRole("button", { name: "Stop finding" }).tap();
    check((await b.opt("422").getAttribute("aria-checked")) === "true", "with what was picked in the open ask");
    await page.getByRole("button", { name: "Find a workspace" }).tap();
    await b.row("docs-copy").tap();
    check(await b.says(b.card.locator(".who"), /docs-copy/) && await page.getByRole("searchbox").isHidden(), "an ask that was found opens");
    for (const t of ["Bosun", "Lookout", "More"]) {
      await page.locator(".tabs button", { hasText: t }).tap();
      check(await b.title(t) && (await page.locator(".tabs [aria-current]").innerText()) === t, `the ${t} tab opens`);
    }
    await page.locator(".tabs button", { hasText: "Dock" }).tap();
    const rest = page.getByRole("button", { name: /^Finished and idle/ });
    check((await rest.getAttribute("aria-expanded")) === "false" && await b.row("search-index").isHidden(), "what is finished is folded to one line", await rest.innerText());
    await page.getByRole("button", { name: "Find a workspace" }).tap();
    await page.getByRole("searchbox").fill("search-index");
    check(await b.row("search-index").isVisible(), "but finding shows it");
    check(await rest.isDisabled(), "and its heading then folds nothing");
    await page.keyboard.press("Escape");
    await rest.tap();
    check(await b.row("search-index").isVisible(), "a tap opens it");
    await page.reload();
    check(await b.row("search-index").waitFor({ timeout: 10000 }).then(() => true, () => false), "and it stays open at the next visit");
    await b.row("search-index").tap();
    await b.title("search-index");
    await page.getByRole("button", { name: "Back to the board" }).tap();
    check(await b.title("4 need you") && await b.row("search-index").evaluate((e) => e === document.activeElement), "Back returns to the row that was left");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A workspace and its chat, at both widths.
  ...[{ width: 390 }, { width: 360, height: 640, dark: false, calm: true }].map((o) => async () => {
    const b = await board(o), { page } = b, w = `workspace ${o.width}`;
    const chat = page.locator(".chat-view"), box = chat.locator(".chat-input");
    const typing = () => box.evaluate((e) => e === document.activeElement);
    await b.row("coupons-api").tap();
    check(await b.title("coupons-api") && await b.says(chat, /The price now takes the coupon first/), `${w}: it opens on its chat, with what was said before`);
    check(!(await typing()), `${w}: the keyboard stays down until the box is tapped`);
    await page.waitForTimeout(400);
    const f = await fits(page, "#app", 40);
    check(f.wide <= 0 && f.small.length === 0, `${w}: it fits, and a finger can press all of it`, f);
    await shot(page, `${o.width}-chat`);
    await box.tap();
    await page.keyboard.type("Round down");
    await page.keyboard.press("Enter");
    await page.keyboard.type("go 2");
    check((await box.inputValue()) === "Round down\ngo 2" && (await b.sent("chat_send")).length === 0, `${w}: the keyboard's Enter is a new line`);
    await page.setViewportSize({ width: o.width, height: 430 });
    await page.waitForTimeout(300);
    const up = await box.boundingBox();
    check(up.y >= 0 && up.y + up.height <= 430 && await page.locator(".work .chat-pills").isHidden(), `${w}: with the keyboard up, the box is above it`, up);
    await shot(page, `${o.width}-keyboard`);
    await page.setViewportSize({ width: o.width, height: o.height ?? 844 });
    await chat.getByRole("button", { name: "Send", exact: true }).tap();
    check(await b.says(chat.locator(".chat-feed, .chat-scroll").first(), /Round down/), `${w}: the button sends it`);
    const s = await b.sent("chat_send");
    check(s.length === 1 && s[0].text === "Round down\ngo 2" && (await b.sent("board_act")).length === 0, `${w}: once, as a message and not a go`, s);
    await chat.getByRole("button", { name: "Queue", exact: true }).waitFor({ timeout: 5000 });
    await box.fill("Then the docs");
    await chat.getByRole("button", { name: "Queue", exact: true }).tap();
    check(await b.says(chat, /Then the docs/) && (await b.sent("chat_send")).length === 2, `${w}: a message during a turn waits in line`);
    await chat.getByRole("button", { name: /^Stop/ }).first().tap();
    await page.waitForTimeout(300);
    check((await b.sent("chat_interrupt")).length === 1, `${w}: Stop stops the turn`);
    // Another workspace from the name; back still leads to the board.
    await page.locator(".nm").tap();
    const sheet = page.getByRole("dialog", { name: "Workspaces" });
    check(await sheet.isVisible() && /checkout-flow/.test(await sheet.locator(".ws").first().innerText()) && (await sheet.locator("[aria-current]").innerText()).startsWith("coupons-api"), `${w}: the name lists the others, who waits first`);
    await shot(page, `${o.width}-switch`);
    await sheet.locator(".ws", { hasText: "receipt-email" }).tap();
    check(await b.title("receipt-email") && await sheet.count() === 0 && await b.says(chat, /send-receipt/), `${w}: it switches, and the card that waits is there`);
    await page.waitForTimeout(400);
    await shot(page, `${o.width}-card`);
    await chat.getByRole("button", { name: /Allow once|^.?1?\s*Allow|Yes/ }).first().tap();
    await page.waitForTimeout(300);
    const a = await b.sent("chat_answer");
    check(a.length === 1 && a[0].response.behavior === "allow" && !(await typing()), `${w}: a permission is answered in the chat`, a);
    await page.goBack();
    check(await b.title("3 need you"), `${w}: Android's back leads to the board, not to the workspace before`);
    if (o.calm) check(await page.evaluate(() => [...document.querySelectorAll("#app *")].every((e) => { const c = getComputedStyle(e); return c.transitionDuration === "0s" && c.animationName === "none"; })), `${w}: with reduced motion, nothing moves`);
    check(b.errors.length === 0, `${w}: no errors in the page`, b.errors);
    await b.browser.close();
  }),
  // Its Go, its menu, its other panes, and one that closes.
  async () => {
    const b = await board(), { page } = b, chat = page.locator(".chat-view");
    await page.evaluate(() => { location.hash = `ws/${window.__seamuxDemo.handlers.board_state().rows.find((r) => r.name === "coupons-ui").id}`; });
    const go = page.locator(".work .gobar .go");
    check(await b.says(page.locator(".work .gobar"), /Increment 1, Coupon field component/) && /Go on increment 1/.test(await go.innerText()), "a plan that waits has its Go under the chat");
    await shot(page, "390-gobar");
    await go.tap();
    await page.locator(".work .gobar").waitFor({ state: "hidden", timeout: 5000 });
    check((await b.sent("board_act")).length === 1, "Go starts it, once");
    await page.getByRole("button", { name: "Workspace actions" }).tap();
    await shot(page, "390-menu");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    check(await page.locator(".sheet").count() === 0 && await b.title("coupons-ui"), "Escape closes the sheet only");
    await page.getByRole("button", { name: "Workspace actions" }).tap();
    await page.getByRole("button", { name: /^Rename/ }).tap();
    await page.getByRole("textbox", { name: "Workspace name" }).fill("coupon-field");
    await page.getByRole("button", { name: /^Rename/ }).tap();
    check(await b.title("coupon-field"), "it is renamed");
    await page.getByRole("button", { name: "Workspace actions" }).tap();
    await page.getByRole("button", { name: /^Hide until it needs you/ }).tap();
    await page.waitForTimeout(200);
    check((await b.sent("tuck_set"))[0]?.level === "mute", "it can be hidden");
    for (const [t, said] of [["Terminal", /No terminal is open here/], ["Pages", /What this branch changes/]]) {
      await page.locator(".work .parts").getByRole("button", { name: t }).tap();
      check(await chat.count() === 0 && said.test(await page.locator(".work .body").innerText()), `${t} says what is there for now`);
    }
    await page.locator(".work .parts").getByRole("button", { name: "Chat" }).tap();
    const second = await b.mac((m) => m.beside("coupon-field", "Review", true));
    const chip = page.locator(".chips .chip", { hasText: "Review" });
    await chip.tap();
    check((await chip.getAttribute("aria-pressed")) === "true", "a second chat gets its own chip");
    await chat.locator(".chat-input").fill("For the reviewer");
    await chat.getByRole("button", { name: "Send", exact: true }).tap();
    await page.waitForTimeout(200);
    check((await b.sent("chat_send"))[0]?.surfaceId === second, "a message goes to the chat that shows");
    // A workspace with a terminal alone starts a chat.
    await page.goBack();
    await b.row("docs-copy").first().tap();
    await b.card.getByRole("button", { name: "Answer in its terminal" }).tap().catch(() => {});
    await b.title("docs-copy");
    await page.locator(".work .parts").getByRole("button", { name: "Chat" }).tap();
    await page.getByRole("button", { name: "Start a chat" }).tap();
    check(await b.says(chat, /./) && (await b.sent("chat_start"))[0]?.cwd === "~/code/docs-copy", "a workspace without a chat starts one");
    await b.mac((m) => m.shut("docs-copy"));
    check(await b.title("Closed workspace"), "one that closes on the Mac says so");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // Leaving the phone and coming back, and the Mac away meanwhile.
  async () => {
    const b = await board(), { page } = b, box = page.locator(".chat-input");
    await b.row("coupons-api").tap();
    await b.title("coupons-api");
    const url = new URL(page.url());
    await page.goto(`${url.origin}/phone.html?demo&again`);
    check(await b.title("coupons-api"), "back within minutes, it opens where it was left");
    await page.goBack();
    check(await b.title("4 need you"), "and back leads to the board");
    await page.goto(`${url.origin}/phone.html?demo&thrice`);
    check(await b.title("4 need you"), "left on the board, it opens on the board");
    await b.row("coupons-api").tap();
    await b.title("coupons-api");
    await page.evaluate(() => localStorage.setItem("regatta.phone.last", JSON.stringify({ ws: "x", at: Date.now() - 6 * 60_000 })));
    await b.says(page.locator(".chat-feed"), /coupon first/);
    await b.mac((m) => m.away(true));
    check(await b.says(b.away, /Can't reach your Mac/) && await b.title("coupons-api") && await b.says(page.locator(".chat-feed"), /coupon first/), "with the Mac away, the workspace stays and says so");
    await box.fill("Kept");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await page.waitForTimeout(400);
    check((await box.inputValue()) === "Kept" && /Kept/.test(await page.locator(".chat-feed").innerText()) === false && await b.says(page.locator(".tuck-note"), /This was not sent/), "a message that can't be sent stays in the box");
    await shot(page, "390-ws-away");
    await b.mac((m) => m.away(false));
    await b.away.waitFor({ state: "hidden", timeout: 12000 });
    check((await box.inputValue()) === "Kept", "what was typed is still there after it");
    await b.mac((m) => m.lose("chat_send", true));
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    check(await b.says(page.locator(".tuck-note"), /didn't confirm this/), "one that was lost on the way says so");
    await b.says(page.locator(".chat-feed"), /^[^]*Kept/);
    await shot(page, "390-ws-lost");
    check((await b.sent("chat_send")).length === 1 && (await page.locator(".chat-feed").getByText("Kept", { exact: true }).count()) === 1, "one that arrived unconfirmed is in the chat, and is not sent twice", [await b.sent("chat_send"), await box.inputValue()]);
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A new workspace, in the app's own form.
  async () => {
    const b = await board({ width: 360, height: 640 }), { page } = b, form = page.locator(".newws");
    await page.getByRole("button", { name: "New workspace" }).tap();
    await form.locator("select").first().waitFor();
    await page.waitForTimeout(400);
    const f = await fits(page, ".newws", 40);
    check(f.wide <= 0 && f.small.length === 0, "the form fits, and a finger can press all of it", f);
    await shot(page, "360-new");
    await page.goBack();
    check(await b.title("4 need you") && await form.isHidden(), "Android's back closes it");
    await page.getByRole("button", { name: "New workspace" }).tap();
    await form.getByRole("button", { name: /^Cancel/ }).tap();
    await page.waitForTimeout(200);
    check(await form.isHidden() && await page.evaluate(() => location.hash) === "", "so does Cancel");
    await page.getByRole("button", { name: "New workspace" }).tap();
    await form.getByPlaceholder("workspace name").fill("tax-rounding");
    await form.getByRole("button", { name: /^Create/ }).tap();
    check(await page.getByRole("heading", { name: "tax-rounding" }).waitFor({ timeout: 15000 }).then(() => true, () => false), "Create makes it and opens it");
    await page.goBack();
    check(await b.title("4 need you") && await b.row("tax-rounding").isVisible(), "back leads to the board, which has it");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A terminal, at both widths: the Mac's width, then this phone's.
  ...[{ width: 390 }, { width: 360, height: 640, dark: false, calm: true }].map((o) => async () => {
    const b = await terminal(o), { page, view, line, key } = b, w = `terminal ${o.width}`;
    check(await b.says(b.rows, /Which page should list the coupon codes/), `${w}: a terminal's question opens on its screen`);
    const wide = () => view.evaluate((e) => ({ over: e.scrollWidth - e.clientWidth, left: e.scrollLeft }));
    let sh = await b.shell();
    check(sh.fit === null && sh.size[0] === 118 && (await wide()).over > 200, `${w}: the Mac keeps its width, and the rest is a pan away`, [sh, await wide()]);
    await view.evaluate((e) => e.scrollBy(200, 0));
    check((await wide()).left === 200, `${w}: it pans sideways`);
    const f = await fits(page, "#app", 40);
    check(f.small.length === 0 && f.wide <= 0, `${w}: it fits, and a finger can press all of it`, f);
    await view.evaluate((e) => e.scrollTo(0, 0));
    await shot(page, `${o.width}-term`);
    for (const k of ["Escape", "Tab", "Up", "Down", "Left", "Right", "Shift Tab"]) await key(k).tap();
    check(await b.got("\x1b\t\x1b[A\x1b[B\x1b[D\x1b[C\x1b[Z"), `${w}: esc, tab and the arrows arrive in order`, await b.shell());
    // A line, then ctrl and c.
    await line.tap();
    await page.keyboard.type("npm test");
    await page.keyboard.press("Enter");
    check(await b.says(b.rows, /ran: npm test/) && (await line.inputValue()) === "", `${w}: a line is sent with its Enter`);
    await page.keyboard.type("half");
    const ctrl = key("Control, held for one key"), held = () => ctrl.getAttribute("aria-pressed");
    await ctrl.tap();
    check((await held()) === "true" && await line.evaluate((e) => e === document.activeElement), `${w}: ctrl shows that it is held, and the keyboard stays`);
    await shot(page, `${o.width}-ctrl`);
    await page.keyboard.type("c");
    check(await b.got("npm test\r\x03") && (await line.inputValue()) === "half" && (await held()) === "false", `${w}: ctrl then c interrupts, and ctrl lets go`, await b.shell());
    await page.keyboard.type("c");
    check((await line.inputValue()) === "halfc", `${w}: the next letter is a letter`);
    // A touch keyboard's letters come as a word it is still making.
    await line.fill("cat c");
    const ime = await page.context().newCDPSession(page), word = (text) => ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await word("lo");
    await ctrl.tap();
    await word("loc");
    check(await b.got("\x03\x03") && (await line.inputValue()) === "cat clo" && (await held()) === "false", `${w}: ctrl then c in the middle of a word takes that c, and no other`, [await line.inputValue(), await b.shell()]);
    await line.fill("");
    await ctrl.tap();
    await page.evaluate(() => document.execCommand("insertText", false, "main"));
    check((await line.inputValue()) === "main" && (await held()) === "false" && (await b.shell()).got.endsWith("\x03\x03"), `${w}: a word put in while ctrl is held stays in the line, and ctrl lets go`, [await line.inputValue(), await b.shell()]);
    await line.fill("");
    // Scrolled back on the Mac, it still takes keys.
    await b.mac((m) => m.scroll("docs-copy"));
    await key("Tab").tap();
    check(await b.got("\x03\x03\t"), `${w}: a key reaches a terminal the Mac scrolled back`, await b.shell());
    await ctrl.tap();
    await page.keyboard.type("c");
    await view.tap({ position: { x: 60, y: 60 } });
    await page.keyboard.type("ls");
    check(await b.got("\x03ls"), `${w}: a tap on the screen types straight into it`, await b.shell());
    await ctrl.tap();
    await key("Left").tap();
    check(await b.got("ls\x1b[1;5D"), `${w}: ctrl holds for an arrow too`, await b.shell());
    // Fit to phone, off again, and left on when leaving.
    const fit = page.getByRole("button", { name: "Fit to phone" });
    await page.evaluate(() => document.activeElement.blur());
    await fit.tap();
    await page.waitForTimeout(300);
    sh = await b.shell();
    check(sh.fit?.[0] > 30 && sh.fit[0] < 60 && (await wide()).over <= 0 && (await fit.getAttribute("aria-pressed")) === "true", `${w}: Fit to phone sets the width to this screen's`, [sh, await wide()]);
    await shot(page, `${o.width}-fit`);
    // The keyboard comes up over it: the window keeps its rows.
    const at = page.viewportSize(), rowsOf = async () => (await b.shell()).fit?.[1];
    const tall = await rowsOf();
    await line.tap();
    await page.setViewportSize({ width: at.width, height: at.height - 290 });
    await page.waitForTimeout(2300);
    check((await rowsOf()) === tall, `${w}: the keyboard does not change its rows`, [tall, await rowsOf()]);
    await page.setViewportSize(at);
    await page.evaluate(() => document.activeElement.blur());
    await fit.tap();
    await page.waitForTimeout(300);
    check((await b.shell()).fit === null && (await wide()).over > 200, `${w}: off, the Mac has its width back`);
    await b.mac((m) => m.resize("docs-copy", 140, 36));
    await page.waitForTimeout(2300);
    check((await wide()).over > 380, `${w}: when the Mac makes it wider, the phone follows`, await wide());
    await fit.tap();
    await page.waitForTimeout(200);
    await page.goBack();
    await b.title("4 need you");
    await page.waitForTimeout(200);
    check((await b.shell()).fit === null, `${w}: leaving gives the width back`);
    check(b.errors.length === 0, `${w}: no errors in the page`, b.errors);
    await b.browser.close();
  }),
  // Paste, looking back, a held command, and a lost connection.
  async () => {
    const b = await terminal({ width: 390 }), { page, line, key } = b;
    await b.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const copy = (t) => page.evaluate((t) => navigator.clipboard.writeText(t), t), paste = page.getByRole("button", { name: "paste", exact: true });
    await copy("git status");
    await paste.tap();
    check(await b.got("git status") && await page.locator(".sheet").count() === 0, "one line is pasted at once, and not run", await b.shell());
    await key("Control, held for one key").tap();
    await line.focus();
    await page.keyboard.press("ControlOrMeta+v");
    await page.waitForTimeout(200);
    check((await line.inputValue()) === "git status" && (await b.shell()).got === "git status", "pasted into the line while ctrl is held, it stays there", [await line.inputValue(), await b.shell()]);
    await line.fill("");
    await copy("cd /tmp\nnpm run build\n");
    await paste.tap();
    const ask = page.getByRole("dialog", { name: "Paste 2 lines?" });
    check(await ask.waitFor({ timeout: 5000 }).then(() => true, () => false) && /npm run build/.test(await ask.locator("pre").innerText()) && !/cd/.test((await b.shell()).got), "more than one line is shown, and asked about first");
    await shot(page, "390-paste");
    await ask.getByRole("button", { name: "Don't paste" }).tap();
    await page.waitForTimeout(200);
    check(!/cd/.test((await b.shell()).got), "Don't paste sends nothing");
    await line.evaluate((e) => {
      const d = new DataTransfer();
      d.setData("text/plain", "one\ntwo\nthree");
      e.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
    });
    await page.getByRole("button", { name: "Paste 3 lines" }).tap();
    check(await b.got("one\rtwo\rthree"), "the keyboard's own paste asks too, and then pastes it all", await b.shell());
    await page.getByRole("button", { name: "Look back" }).tap();
    const back = page.getByRole("dialog", { name: "Look back" });
    check(await b.says(back, /earlier line 1\n/) && /three/.test(await back.innerText()), "Look back has what scrolled away and what shows, as text");
    await shot(page, "390-back");
    await back.getByRole("button", { name: "Close" }).tap();
    // The connection goes while it is fitted.
    await page.getByRole("button", { name: "Fit to phone" }).tap();
    await page.waitForTimeout(200);
    await b.mac((m) => m.away(true));
    await b.away.waitFor({ timeout: 5000 });
    check((await b.shell()).fit === null && await key("Tab").isDisabled() && /three/.test(await b.rows.innerText()), "a lost connection gives the width back; what it showed stays, and no key can be pressed");
    await shot(page, "390-term-away");
    await b.mac((m) => m.hold("docs-copy", "npm publish"));
    await b.mac((m) => m.away(false));
    await b.away.waitFor({ state: "hidden", timeout: 12000 });
    const card = page.getByRole("alertdialog", { name: "bash-guard held a command" });
    check(await card.waitFor({ timeout: 5000 }).then(() => true, () => false), "a command held while it was away shows once it is back");
    check(await b.says(b.rows, /wants to publish/) && (await page.getByRole("button", { name: "Fit to phone" }).getAttribute("aria-pressed")) === "false", "back again, the terminal is there, at the Mac's width");
    await key("Tab").tap();
    check(await b.got("\t"), "and takes keys");
    // A held command is answered here.
    await card.getByRole("button", { name: /Show why/ }).tap();
    check(/publishing reaches everyone/.test(await card.innerText()), "a held command says what and why");
    await page.waitForTimeout(200);
    const f = await fits(page, ".term", 40);
    check(f.small.length === 0 && f.wide <= 0, "it fits, and a finger can press all of it", f);
    await shot(page, "390-held");
    await card.getByRole("button", { name: "Run in the shell" }).tap();
    await card.waitFor({ state: "hidden", timeout: 5000 });
    const ran = await b.sent("pty_shell_run"), act = await b.sent("held_act");
    check(ran.length === 1 && /npm publish$/.test(ran[0].cmd) && act.length === 1 && act[0].act === "ran", "Run runs it once", [ran, act]);
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // A workspace's pages: its plan and Go, a page in a frame, and the ways out.
  async () => {
    for (const width of [390, 360]) {
      const b = await board({ width }), { page } = b, w = String(width);
      const at = (name) => page.evaluate((n) => { location.hash = `ws/${window.__seamuxDemo.handlers.board_state().rows.find((r) => r.name === n).id}`; }, name);
      const pg = (name) => page.locator(".pages-list .pg", { hasText: name }).first();
      const back = page.locator("section:not([hidden]) > .top").getByRole("button", { name: "Back", exact: true });
      const part = (name) => page.locator(".work .parts").getByRole("button", { name });
      await at("coupons-ui");
      await part("Pages").tap();
      check(await b.says(page.locator(".pages-list .pg"), /^Plan.*coupons-ui/) && await pg("Diff").isVisible(), `${w}: Pages lists the workspace's plan and its diff`);
      await page.waitForTimeout(200);
      let f = await fits(page, ".pages-list", 40);
      check(f.small.length === 0 && f.wide <= 0, `${w}: the list fits, and a finger can press all of it`, f);
      await shot(page, `${w}-pages`);
      await pg("Plan").tap();
      const plan = page.locator(".plan"), step = plan.locator(".steps > li");
      await step.first().waitFor({ timeout: 5000 });
      check(/ready to start/.test(await step.first().innerText()) && /not started/.test(await step.nth(1).innerText()), `${w}: a plan shows its steps and how each stands`, await step.allInnerTexts());
      await step.first().locator("summary").tap();
      check(/coupon unit tests/.test(await step.first().innerText()), `${w}: a step's checks unfold`);
      const go = plan.locator(".go"), box = await go.boundingBox();
      check(/Go on increment 1/.test(await go.innerText()) && box.y + box.height <= 844 && box.y > 600, `${w}: its Go is pinned under the steps`, box);
      await page.waitForTimeout(200);
      f = await fits(page, ".plan", 40);
      check(f.small.length === 0 && f.wide <= 0, `${w}: the plan fits, and a finger can press all of it`, f);
      await shot(page, `${w}-plan`);
      await plan.getByRole("button", { name: "Open the whole plan" }).tap();
      const frame = page.locator(".framed iframe");
      check(await b.says(page.frameLocator(".framed iframe").locator("p"), /\/plan\/coupons-ui comes from/) && await frame.getAttribute("sandbox") === null, `${w}: the whole plan opens in a frame`);
      await shot(page, `${w}-framed`);
      await back.tap();
      await step.first().waitFor({ timeout: 3000 });
      await go.tap();
      check(await b.says(step.first(), /working/) && await go.waitFor({ state: "hidden", timeout: 5000 }).then(() => true, () => false), `${w}: Go starts the step, and the plan says so`);
      check((await b.sent("board_act")).length === 1, `${w}: one Go was sent`, await b.sent("board_act"));
      await back.tap();
      check(await pg("Plan").waitFor({ timeout: 3000 }).then(() => true, () => false) && (await part("Pages").getAttribute("aria-pressed")) === "true", `${w}: back leads to the workspace's pages`);
      check(b.errors.length === 0, `${w}: no errors in the page`, b.errors);
      await b.browser.close();
    }
  },
  // Other pages: a review and its links, a chart, a picture, a kept page, and
  // who a frame's message is taken from.
  async () => {
    const b = await board(), { page } = b;
    await page.evaluate(() => { location.hash = `ws/${window.__seamuxDemo.handlers.board_state().rows.find((r) => r.name === "coupons-api").id}`; });
    const pg = (name) => page.locator(".pages-list .pg", { hasText: name }).first(), back = page.locator("section:not([hidden]) > .top").getByRole("button", { name: "Back", exact: true });
    const inFrame = page.frameLocator(".framed iframe"), hash = () => page.evaluate(() => decodeURIComponent(location.hash));
    // The link in this chat is to a port that is not regatta's.
    await page.locator(".chat-feed a", { hasText: "Stripe" }).waitFor();
    await page.locator(".chat-feed a", { hasText: "the plan" }).tap();
    check(await b.says(page.locator(".tuck-note"), /your Mac's own/), "a page on another local port stays on the Mac");
    await page.locator(".work .parts").getByRole("button", { name: "Pages" }).tap();
    await pg("Review").tap();
    await inFrame.getByRole("link", { name: "Its plan" }).waitFor({ timeout: 5000 });
    // The page asked, the app answered, and its links come here.
    await page.waitForTimeout(200);
    const was = await hash();
    await page.evaluate(() => {
      const say = (data, origin, source) => window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
      const f = document.querySelector(".framed iframe"), good = new URL(f.src).origin, url = `${good}/plan/evil`;
      say({ seamux: "open", url }, location.origin, f.contentWindow);
      say({ seamux: "open", url }, "https://evil.example", f.contentWindow);
      say({ seamux: "open", url }, good, window);
      say({ seamux: "open", url: "javascript:alert(1)" }, good, f.contentWindow);
    });
    await page.waitForTimeout(150);
    check((await hash()) === was, "a message from another origin, or not from the framed page, is not heard");
    await page.evaluate(() => {
      const f = document.querySelector(".framed iframe");
      window.dispatchEvent(new MessageEvent("message", { data: { seamux: "open", url: "mailto:a@example.com" }, origin: new URL(f.src).origin, source: f.contentWindow }));
    });
    check(await b.says(page.locator(".tuck-note"), /opens on your Mac only/), "a link the phone does not open says so");
    await inFrame.getByRole("link", { name: "Its plan" }).tap();
    check(await b.says(inFrame.locator("p"), /demo-coupons comes from/) && /\/plan\/demo-coupons$/.test(await hash()), "a link to another page opens it here");
    // Moves inside the frame are steps of the same history.
    await inFrame.getByRole("link", { name: "proof.md" }).evaluate((a) => { location.hash = "one"; location.hash = "two"; });
    await back.tap();
    await inFrame.getByRole("link", { name: "Its plan" }).waitFor({ timeout: 6000 });
    check((await hash()) === was, "back leaves the page, however often it moved in its frame", await hash());
    await page.waitForTimeout(600);
    await back.tap();
    await pg("Coupon lookup flow").tap();
    check(await b.says(inFrame.locator("p"), /\/room\/r1\//), "a chart room opens");
    await back.tap();
    await pg("checkout-after.png").tap();
    const img = page.locator(".framed img");
    check(await img.evaluate(async (i) => { await i.decode(); return i.naturalWidth; }) === 640, "a kept picture shows");
    await shot(page, "390-picture");
    await back.tap();
    await pg("totals-report.html").tap();
    check(await b.says(inFrame.locator("body"), /Coupon totals/) && await page.locator(".framed iframe").getAttribute("sandbox") === "allow-scripts" && /null$/.test((await inFrame.locator("body").innerText()).trim()), "a page a session made has no origin of its own");
    await back.tap();
    await pg("Diff").tap();
    check(await b.says(inFrame.locator("p"), /\/review\/rv-coupons-inc1/), "Diff opens the review of the branch");
    await back.tap();
    await pg("Plan").waitFor();
    await shot(page, "390-pages-many");
    // Come back to, the list is read again: a session may have made more.
    const reads = async () => (await b.sent("wake_data")).length, before = await reads(), pagesOf = await hash();
    await page.getByRole("button", { name: "Back to the board" }).tap();
    await page.locator(".ws").first().waitFor();
    await page.evaluate((h) => { location.hash = h.slice(1); }, pagesOf);
    await pg("Plan").waitFor();
    check((await reads()) > before, "the list is read again when it is come back to");
    // Opened anew on a page, as Android does with a tab it dropped.
    await pg("Review").tap();
    await inFrame.getByRole("link", { name: "Its plan" }).waitFor({ timeout: 5000 });
    await page.reload();
    check(await inFrame.getByRole("link", { name: "Its plan" }).waitFor({ timeout: 8000 }).then(() => true, () => false), "a page the app opens on loads once the Mac answers");
    await back.tap();
    await page.locator(".work .parts").getByRole("button", { name: "Pages" }).tap();
    await pg("Plan").waitFor();
    // The Mac goes away on a page.
    await pg("Review").tap();
    await b.mac((m) => m.away(true));
    await b.away.waitFor({ timeout: 5000 });
    check(await page.locator(".framed iframe").count() === 1, "with the Mac away, the page that shows stays");
    await back.tap();
    await page.waitForTimeout(500);
    check(await pg("Review").isDisabled(), "and no other can be opened");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // Every page under Bosun, Lookout and More: it fits, a list opens one item
  // at a time, and back leads from the item to its list.
  ...[{ width: 390 }, { width: 360, height: 640, dark: false, calm: true }].map((o) => async () => {
    const b = await board(o), { page } = b, w = `more ${o.width}`;
    const hash = () => page.evaluate(() => location.hash), view = (id) => page.locator(`#${id}`);
    const back = page.locator(".more > .top").getByRole("button", { name: "Back", exact: true });
    const tab = (name) => page.locator(".tabs button", { hasText: name });
    /** It fits: nothing runs past the edge but what scrolls sideways. (A chat
     *  is measured in its workspace, above.) */
    const good = async (name) => {
      await page.waitForTimeout(300);
      const f = await fits(page, ".more", 40);
      const past = await page.evaluate(() => [...document.querySelectorAll(".more *")].filter((e) => {
        const r = e.getBoundingClientRect();
        if (!e.getClientRects().length || r.width < 1 || r.right <= innerWidth + 1 || e.closest("svg, .xterm, .chat-view")) return false;
        for (let p = e; p.matches(".more *"); p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return false;
        return true;
      }).slice(0, 4).map((e) => `${e.tagName}.${e.className}`));
      check(f.wide <= 0 && f.small.length === 0 && past.length === 0, `${w}: ${name} fits, and a finger can press all of it`, { ...f, past });
      await shot(page, `${o.width}-more-${name.replace(/\W+/g, "-")}`);
    };
    /** From a list to one of its items, and back. */
    const oneOf = async (name, list, item, one) => {
      const from = await hash();
      check(await list.isVisible() && !(await one.isVisible()), `${w}: ${name} opens on its list alone`);
      await item.tap();
      check(await one.waitFor({ timeout: 5000 }).then(() => true, () => false) && !(await list.isVisible()) && (await hash()) === `${from}/one`, `${w}: ${name} opens one item, in the list's place`, await hash());
      await good(`one of ${name}`);
      await back.tap();
      check(await list.waitFor({ timeout: 5000 }).then(() => true, () => false) && !(await one.isVisible()) && (await hash()) === from, `${w}: back leads to the list of ${name}`, await hash());
    };

    // The Bosun: its terminal or its chat, and its answers.
    await tab("Bosun").tap();
    await view("bosun").locator(".keys").waitFor({ timeout: 8000 });
    await page.getByRole("button", { name: "Bosun actions" }).tap();
    check(/restarts/.test(await page.getByRole("dialog", { name: "Bosun" }).innerText()), `${w}: the Bosun's switch says that it restarts`);
    await page.getByRole("button", { name: "Switch to chat" }).tap();
    const chat = view("bosun").locator(".chat-view"), box = chat.locator(".chat-input");
    check(await b.says(chat, /Two PRs merged in shop/), `${w}: the Bosun switches to its chat`);
    await good("the Bosun");
    await box.tap();
    await page.setViewportSize({ width: o.width, height: 430 });
    await page.waitForTimeout(300);
    const up = await box.boundingBox(), feed = await chat.locator(".chat-feed").boundingBox();
    check(up.y + up.height <= 430 && feed.height > 100, `${w}: with the keyboard up, the Bosun's box and what was said show`, { up, feed });
    await shot(page, `${o.width}-more-keyboard`);
    await page.setViewportSize({ width: o.width, height: o.height ?? 844 });
    await box.fill("What is open?");
    await chat.getByRole("button", { name: "Send", exact: true }).tap();
    check(await b.says(chat, /What is open\?/) && (await b.sent("chat_send")).length === 1, `${w}: the Bosun is asked once`, await b.sent("chat_send"));
    check(await b.says(chat.locator(".chat-feed"), /coupon/) && await page.locator(".tuck-note:visible").count() === 0, `${w}: and answers, with nothing gone wrong`, await page.locator(".tuck-note").allInnerTexts());
    await page.locator(".more .parts").getByRole("button", { name: "Answers" }).tap();
    await view("bosun").locator(".bosun-card-main").first().waitFor({ timeout: 5000 });
    await good("answers");
    await oneOf("answers", view("bosun").locator(".bosun-rail"), view("bosun").locator(".bosun-card-main").first(), view("bosun").locator(".bosun-reader"));

    // Lookout.
    await tab("Lookout").tap();
    await view("review").locator(".r-item").first().waitFor({ timeout: 8000 });
    await good("reviews");
    await oneOf("reviews", view("review").locator(".r-side"), view("review").locator(".r-item").nth(1), view("review").locator(".r-main"));
    await oneOf("reviews again", view("review").locator(".r-side"), view("review").locator(".r-item").nth(1), view("review").locator(".r-main"));

    // More, and each page in it.
    await tab("More").tap();
    const pg = (name) => page.locator(".more .pg", { hasText: name });
    await pg("This phone").waitFor({ timeout: 5000 });
    check((await page.locator(".more .pg b").allInnerTexts()).join() === "Radar,Voyages,Connections,Usage,Doctor,This phone", `${w}: More lists the rest of the app`);
    await good("More");
    await pg("Radar").tap();
    await b.says(view("radar"), /Who to talk to/);
    check(await page.locator(".tabs").isHidden(), `${w}: a page in More has the whole screen`);
    await good("radar");
    await back.tap();
    await pg("Voyages").tap();
    await view("voyages").locator(".vy-v").first().waitFor({ timeout: 8000 });
    await good("voyages");
    await oneOf("voyages", view("voyages").locator(".vy-rail"), view("voyages").locator(".vy-v").first(), view("voyages").locator(".vy-title"));
    await back.tap();
    await pg("Connections").tap();
    await view("connections").locator(".cn-item").first().waitFor({ timeout: 8000 });
    await good("connections");
    await oneOf("connections", view("connections").locator(".cn-list"), view("connections").locator(".cn-item", { hasText: "Notion" }), view("connections").locator('.cn-side[data-conn="notion"]'));
    await back.tap();
    await pg("Doctor").tap();
    await view("doctor").locator(".doc-ws").first().waitFor({ timeout: 8000 });
    await good("doctor");
    await back.tap();
    // Usage is the Mac's own page, in a frame.
    await pg("Usage").tap();
    check(await b.says(page.frameLocator(".framed iframe").locator("p"), /\/usage comes from/), `${w}: Usage opens in a frame`);
    await page.goBack();
    check(await pg("Usage").waitFor({ timeout: 5000 }).then(() => true, () => false), `${w}: Android's back leads to More`);
    if (o.calm) check(await page.evaluate(() => [...document.querySelectorAll(".more *")].every((e) => { const c = getComputedStyle(e); return c.transitionDuration === "0s" && c.animationName === "none"; })), `${w}: with reduced motion, nothing moves`);
    check(b.errors.length === 0, `${w}: no errors in the page`, b.errors);
    await b.browser.close();
  }),
  // What these pages open: links, a copy and a voyage's items stay on the
  // phone, and what only the Mac can do is not offered.
  async () => {
    const b = await board(), { page } = b, hash = () => page.evaluate(() => decodeURIComponent(location.hash));
    const go = (at) => page.evaluate((h) => { location.hash = h; }, at);
    const opened = () => page.context().waitForEvent("page", { timeout: 5000 }).then((p) => p.url(), () => "");
    await page.context().route("https://**", (r) => r.fulfill({ contentType: "text/html", body: "" }));
    await go("lookout");
    await page.locator("#review .r-item").nth(1).tap();
    await page.locator(".view-tools .r-more-btn").tap();
    const [web] = await Promise.all([opened(), page.locator(".view-tools").getByText("Open on GitHub").tap()]);
    check(/^https:\/\/github\.com\//.test(web), "a review's GitHub link opens on the phone", web);
    check((await b.sent("open_url")).length === 0, "and is not opened on the Mac");
    await go("more/voyages");
    await page.locator("#voyages .vy-v").first().tap();
    await page.locator("#voyages .vy-open", { hasText: "Take coupon" }).first().tap();
    check(await page.locator(".plan .steps, .framed iframe").first().waitFor({ timeout: 5000 }).then(() => true, () => false) && /plan/.test(await hash()), "a voyage's plan opens as a page here", await hash());
    await page.goBack();
    check(await page.locator("#voyages .vy-title").waitFor({ timeout: 5000 }).then(() => true, () => false), "and back leads to the voyage");
    check((await b.sent("wake_open")).length === 0, "the Mac was not asked to open it");
    await go("more/doctor");
    await page.locator("#doctor").getByRole("button", { name: /^Reclaim/ }).first().tap();
    await page.getByRole("button", { name: /^Reclaim 184/ }).waitFor({ timeout: 5000 });
    check(await page.getByRole("button", { name: "Open in VS Code" }).count() === 0, "the reclaim window offers no app of the Mac's");
    await page.getByRole("button", { name: "Cancel" }).last().tap();
    await go("more/radar");
    await page.locator("#radar button", { hasText: /^Open$/ }).first().tap();
    check(await page.locator(".work").waitFor({ timeout: 5000 }).then(() => true, () => false) && /^#ws\//.test(await hash()), "Radar opens a workspace on the phone", await hash());
    // Opened anew on an item, as Android does with a tab it dropped.
    await go("lookout");
    await page.locator("#review .r-item").nth(1).tap();
    await page.locator("#review .r-main").waitFor();
    await page.reload();
    check(await b.says(page.locator(".view-tools"), /PR #41/) && (await hash()) === "#lookout/one", "opened anew on a review, it is there again", await hash());
    await go("bosun/answers/one");
    await page.reload();
    check(await page.locator("#bosun .bosun-card-main").first().waitFor({ timeout: 8000 }).then(() => true, () => false) && (await hash()) === "#bosun/answers", "opened anew on an answer that is not open, the list shows", await hash());
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
  // This phone: its name, and unpairing it.
  async () => {
    const b = await board({ width: 360, height: 640 }), { page } = b, me = page.locator(".this-phone"), out = me.locator(".unpair");
    await page.evaluate(() => { location.hash = "more/phone"; });
    check(await b.says(me, /Pixel 9/) && await b.says(me, /Paired on .*2026/), "This phone shows its name and when it was paired");
    const f = await fits(page, ".more", 40);
    check(f.wide <= 0 && f.small.length === 0, "it fits, and a finger can press all of it", f);
    await shot(page, "360-this-phone");
    await b.mac((m) => m.away(true));
    await b.away.waitFor({ timeout: 5000 });
    check(await out.isDisabled(), "with the Mac away it can't unpair");
    await b.mac((m) => m.away(false));
    await b.away.waitFor({ state: "hidden", timeout: 12000 });
    await out.tap();
    check(/for good\?/.test(await out.innerText()) && await me.isVisible(), "Unpair asks first");
    await out.tap();
    check(await b.title("Not paired yet"), "the second press unpairs it, and it is back at the door");
    await page.reload();
    check(await b.title("Not paired yet") && (await page.evaluate(() => location.hash)) === "", "and stays there");
    check(b.errors.length === 0, "no errors in the page", b.errors);
    await b.browser.close();
  },
];

// Ten at a time: more pages than that loading at once overflow the queue of
// connections the demo's server can have waiting (128 on a Mac), and a page
// whose script is refused never starts.
const left = [...parts];
await Promise.all(Array.from({ length: 10 }, async () => {
  for (let p; (p = left.shift()); ) {
    try {
      await p();
    } catch (e) {
      // One that stops does not hide what the others find.
      bad++;
      console.log(`FAIL ${e?.stack ?? e}`);
    }
  }
}));
await srv.close();
console.log(bad ? `phone_probe: ${bad} failed` : "phone_probe: all ok");
process.exit(bad ? 1 : 0);
