#!/usr/bin/env node
// Swapping to a chat that takes a while to load (?chat=swap, mock.js): what
// the chat before it had in the dock goes at the click and cannot be acted
// on, the box is the new chat's, and a message on its way when its chat is
// left neither comes back as a draft nor holds up the other chat's. With
// --shot PATH it saves a picture taken mid-swap.
//
//   node docs/demo/app/swap_probe.mjs
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const { browser, page, errors } = await launch();
const at = process.argv.indexOf("--shot");
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const same = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);

const A = "coupons-ui";
const B = "search-index";
const pick = async (title) => {
  const nm = page.locator(".dock-board .row .nm").getByText(title, { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
};

try {
  await page.goto(`${srv.url}?chat=swap`);
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const view = page.locator(".chat-view").first();
  const box = view.locator(".chat-input");
  const loading = view.locator(".chat-feed.loading");
  const shown = () => loading.waitFor({ state: "detached", timeout: 8000 });
  await pick(A);
  await view.locator(".chat-feed > *").first().waitFor({ timeout: 5000 });
  await pick(B);
  await page.waitForTimeout(600);
  await shown();

  // From here each chat's relay says what this gives it, `delay` ms late, and
  // the calls that act on a chat are kept here instead of played.
  await page.evaluate(() => {
    const T = window.__TAURI_INTERNALS__;
    const real = T.invoke;
    const S = (window.__swap = { delay: 0, after: 0, sendMs: 0, calls: [], hello: {}, seen: [] });
    T.invoke = function (cmd, args, o) {
      if (/^chat_(send|steer|answer|interrupt|set|remote)$/.test(cmd)) {
        S.calls.push([cmd, S.seen.indexOf(args.surfaceId), args.text ?? "", args.images?.length ?? 0]);
        return new Promise((r) => setTimeout(() => r(null), S.sendMs));
      }
      if (cmd !== "chat_attach") return real.call(this, cmd, args, o);
      if (!S.seen.includes(args.surfaceId)) S.seen.push(args.surfaceId);
      const n = S.seen.indexOf(args.surfaceId);
      const say = args.onEvent.onmessage;
      let line = Promise.resolve();
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const { delay, after } = S;
      line = pause(delay);
      args.onEvent.onmessage = (m) => {
        const l = m?.op === "hello" ? { ...m, ...(S.hello[n] ?? {}) } : m;
        line = line.then(() => say(l));
        if (l?.op === "hello" && after) line = line.then(() => pause(after));
      };
      return real.call(this, cmd, args, o);
    };
    const card = { kind: "question", request_id: "qA", questions: [{ question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "Unit", description: "u" }, { label: "Lint", description: "l" }] }], input: {} };
    // 0 is coupons-ui: a turn, a card, a queued message, an old relay. 1 runs.
    S.hello[0] = { running: true, protocol: 1, queue: [{ id: "q1", text: "A queued message", held: false }], pending: [{ seq: 0, ...card }] };
    S.hello[1] = { running: true };
  });
  const calls = () => page.evaluate(() => window.__swap.calls.splice(0));
  const set = (o) => page.evaluate((x) => Object.assign(window.__swap, x), o);

  await pick(A);
  await page.waitForTimeout(300);
  await shown();
  const old = [".chat-pin .chat-card", ".chat-old", ".chat-q"];
  for (const s of old) check(await view.locator(s).first().isVisible(), `${A} shows its ${s}`);
  await box.fill("a draft in A");

  // ---- mid-swap ----
  // Under the page's own limit for a relay that says nothing (SWAP_HOLD_MS).
  await set({ delay: 350 });
  await calls();
  await pick(B);
  await page.waitForTimeout(200);
  const mid = await view.evaluate((v, sel) => {
    const seen = (e) => !!e && e.checkVisibility({ visibilityProperty: true });
    return {
      loading: !!v.querySelector(".chat-feed.loading"),
      old: sel.filter((s) => seen(v.querySelector(s))),
      status: seen(v.querySelector(".chat-status")),
      rail: seen(v.querySelector(".chat-rail")),
      pills: !!v.querySelector(".chat-pills")?.inert,
      stop: !seen(v.querySelector(".chat-stop")) || v.querySelector(".chat-stop").disabled,
      box: v.querySelector(".chat-input").disabled ? "off" : v.querySelector(".chat-input").value,
    };
  }, old);
  if (at > 0) await page.screenshot({ path: process.argv[at + 1] });
  same(mid, { loading: true, old: [], status: false, rail: false, pills: true, stop: true, box: "" }, `while ${B} loads, nothing of ${A} is left to read or press, and the box is its own`);
  await shown();
  check(await view.locator(".chat-stop").isEnabled(), "Stop is back with the chat it stops");
  check(!(await view.locator(".chat-pills").evaluate((e) => e.inert)), "so are the pills");

  const swap = async (to, act) => {
    await calls();
    await pick(to);
    await page.waitForTimeout(60);
    await box.focus();
    await act();
    check((await loading.count()) === 1, "(still loading then)");
    await shown();
    await page.waitForTimeout(120);
    return calls();
  };
  // Esc once the new chat has said it runs, but before it shows.
  await pick(A);
  await page.waitForTimeout(100);
  await shown();
  await calls();
  await set({ delay: 0, after: 900 });
  await pick(B);
  await page.waitForTimeout(400);
  check((await loading.count()) === 1, "(still loading, its relay heard)");
  await box.focus();
  await page.keyboard.press("Escape");
  await page.keyboard.press("1");
  same(await calls(), [], "Esc and a digit mid-swap reach neither chat");
  await box.fill("");
  await shown();
  await page.evaluate(() => (window.__swap.hello[1] = { running: false }));
  await set({ delay: 350, after: 0 });
  await pick(A);
  await page.waitForTimeout(100);
  await shown();
  check((await box.inputValue()) === "a draft in A", "A's draft waited for it", await box.inputValue());

  same(await swap(B, async () => {
    await page.keyboard.type("hello B");
    await page.keyboard.press("Enter");
  }), [["chat_send", 1, "hello B", 0]], "Enter mid-swap goes once the chat shows, to that chat");
  check((await box.inputValue()) === "", "and leaves the box");

  same(await swap(A, async () => {
    await box.fill("not a command");
    await page.keyboard.press("Enter");
    await view.locator(".chat-cmdbtn").click();
  }), [], "Enter mid-swap is dropped when command mode changes before the chat shows");
  await view.locator(".chat-cmdbtn").click();
  await box.fill("");
  // A relay slower than the page's own limit: the chat shows before it is heard.
  await set({ delay: 900 });
  await calls();
  await pick(B);
  await box.fill("hello again");
  await page.keyboard.press("Enter");
  await shown();
  same(await calls(), [], "nor is one sent to a chat that shows with its relay unheard");
  await page.waitForTimeout(900);
  same(await calls(), [["chat_send", 1, "hello again", 0]], "it goes once the relay is heard");

  // ---- a send on its way when its chat is left ----
  await set({ delay: 0, sendMs: 900 });
  await box.fill("sent from B");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(50);
  await pick(A);
  await page.waitForTimeout(100);
  await shown();
  await page.evaluate(() => (window.__swap.sendMs = 0));
  await box.fill("sent from A");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  same(await calls(), [["chat_send", 1, "sent from B", 0], ["chat_send", 0, "sent from A", 0]], "one chat's send does not hold up another's");
  await page.waitForTimeout(900);
  await pick(B);
  await page.waitForTimeout(150);
  await shown();
  check((await box.inputValue()) === "", "a message sent as its chat was left is not back as a draft", await box.inputValue());

  // ---- an image added mid-swap ----
  await set({ delay: 350 });
  await swap(A, () => view.locator('input[type="file"]').setInputFiles({ name: "x.png", mimeType: "image/png", buffer: Buffer.from([137, 80, 78, 71]) }));
  check((await view.locator(".turn-chip.image").count()) === 1, "an image added mid-swap waits in the chat it was added to");
  await pick(B);
  await page.waitForTimeout(100);
  await shown();
  check((await view.locator(".turn-chip.image").count()) === 0, "and not in the one before it");
  same(errors, [], "no page errors");
} catch (e) {
  check(false, `the probe ran to its end: ${e.message.split("\n")[0]}`);
} finally {
  await browser.close();
  await srv.close();
}
console.log(bad ? `swap probe: ${bad} failed` : "swap probe: all passed");
process.exitCode = bad ? 1 : 0;
