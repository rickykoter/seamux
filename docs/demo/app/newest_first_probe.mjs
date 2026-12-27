#!/usr/bin/env node
// A long chat shows with its newest turns drawn and draws the rest behind
// them (?chat=swap, mock.js, with a made-up long chat): what is on screen
// stays put as they come, and search, the prompt outline, jumps and Home
// reach a turn that is not drawn yet. `--webkit` runs it in the app's kind
// of browser, where Playwright has one.
//
//   node docs/demo/app/newest_first_probe.mjs [--webkit]
import { createRequire } from "node:module";
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
let { browser, page, errors } = await launch();
if (process.argv.includes("--webkit")) {
  await browser.close();
  browser = await createRequire(new URL("../reel/package.json", import.meta.url))("playwright-core").webkit.launch();
  page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
}
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};

const TURNS = 80;
const SHORT = "coupons-ui";
const LONG = "search-index";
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
  await pick(SHORT);
  await view.locator(".chat-feed > *").first().waitFor({ timeout: 5000 });
  await page.waitForTimeout(500);

  // The next chat attached is the long one. Its older turns are drawn when
  // the probe says (`hold`), so each check meets a chat only partly drawn.
  await page.evaluate((turns) => {
    const T = window.__TAURI_INTERNALS__;
    const real = T.invoke;
    const S = (window.__long = { hold: true, waiting: [], extra: 0 });
    const events = [];
    let seq = 0;
    const p = (e) => events.push({ op: "event", event: { seq: seq++, ...e } });
    p({ kind: "init", session_id: "s-long", model: "claude-opus-5-6", cwd: "/work", permission_mode: "default", tools: [], slash_commands: [], terminal_slash_commands: [] });
    for (let i = 0; i < turns; i++) {
      p({ kind: "sent", id: `t${i}`, text: `Prompt number ${i}, please.`, sender: { name: "dock" } });
      p({ kind: "message_start", message_id: `m${i}`, at: Date.now() - (turns - i) * 60000 });
      p({ kind: "tool_call", id: `m${i}t`, name: "Bash", input: { command: `echo step${i}` }, message_id: `m${i}` });
      p({ kind: "tool_result", tool_use_id: `m${i}t`, content: `step${i}\nfoldedstep${i}x`, is_error: false });
      const chart = i === 10 ? ["chartroom add coupon-lookup v2/flow.html v2/sequence.html", "coupon-lookup v2: 2 panes"]
        : i === turns - 1 ? ["chartroom reply coupon-lookup t2 -- In front of the gateway", "coupon-lookup t2: replied"] : null;
      if (chart) {
        p({ kind: "tool_call", id: `m${i}c`, name: "Bash", input: { command: chart[0] }, message_id: `m${i}` });
        p({ kind: "tool_result", tool_use_id: `m${i}c`, content: chart[1], is_error: false });
      }
      p({ kind: "text", message_id: `m${i}`, index: 1, text: `Answer ${i} with word${i}x in it.\n\n${"A line of the reply. ".repeat(12)}\n\n- one\n- two` });
      p({ kind: "turn_end", status: "completed", reason: "completed", result: "", duration_ms: 1000, num_turns: 1 });
    }
    T.invoke = function (cmd, args, o) {
      if (cmd !== "chat_attach") return real.call(this, cmd, args, o);
      S.long ??= args.surfaceId;
      if (args.surfaceId !== S.long) return real.call(this, cmd, args, o);
      S.say = args.onEvent.onmessage;
      setTimeout(() => {
        S.say({ op: "hello", protocol: 3, model: 1, next_seq: seq, replay_from: 0, started: 1, session_id: "s-long", pending: [], queue: [], running: false });
        // A chart card is kept by its call's id: a new id each visit, so each
        // reads its chart again, and grows.
        S.visit = (S.visit ?? 0) + 1;
        S.say(JSON.parse(JSON.stringify(events).replaceAll('"m10c"', `"m10c-${S.visit}"`)));
      });
      return Promise.resolve(9000);
    };
    S.more = () => {
      S.say({ op: "event", event: { seq: seq++, kind: "sent", id: `x${S.extra}`, text: `A new prompt ${S.extra++}`, sender: { name: "dock" } } });
    };
    // chat.ts asks for each step with a timer of 220 or 16 ms: kept until let go.
    const later = window.setTimeout;
    window.setTimeout = (f, ms, ...a) => {
      if (S.hold && /drawOlder/.test(String(f))) {
        S.waiting.push(f);
        return -1;
      }
      return later(f, ms, ...a);
    };
    S.step = () => S.waiting.splice(0).forEach((f) => f());
    S.go = () => {
      S.hold = false;
      S.step();
    };
  }, TURNS);

  const state = () => page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
    return {
      turns: f.querySelectorAll(":scope > .chat-turn").length,
      busy: f.getAttribute("aria-busy") === "true",
      rail: getComputedStyle(document.querySelector(".chat-view .chat-map")).opacity,
      gap: Math.round(f.scrollHeight - f.scrollTop - f.clientHeight),
      first: f.querySelector(".chat-msg-u")?.textContent ?? "",
    };
  });
  const top = (word) => page.evaluate((w) => {
    const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
    const m = [...f.querySelectorAll(".chat-msg-u")].find((e) => e.textContent.includes(w));
    return m ? Math.round(m.getBoundingClientRect().top - f.getBoundingClientRect().top) : null;
  }, word);
  const again = async () => {
    await page.evaluate(() => Object.assign(window.__long, { hold: true, waiting: [] }));
    await pick(SHORT);
    await page.waitForTimeout(400);
    await pick(LONG);
    await page.waitForFunction(() => window.__long.waiting.length > 0, null, { timeout: 5000 });
    // The swap's own fade.
    await page.waitForTimeout(250);
  };
  const go = async () => {
    await page.evaluate(() => window.__long.go());
    await page.waitForFunction(() => !document.querySelector(".chat-feed-row.filling"), null, { timeout: 8000 });
  };

  await pick(LONG);
  await page.waitForFunction(() => window.__long.waiting.length > 0, null, { timeout: 5000 });
  let s = await state();
  check(s.turns >= 12 && s.turns < TURNS / 2, "a long chat shows with only its newest turns drawn", s);
  check(s.gap <= 1 && s.busy && s.rail === "0", "at its end, its waypoints held back until it is whole", s);

  // ---- it fills in behind, and nothing moves ----
  await page.evaluate(() => window.__long.step());
  const part = await state();
  check(part.turns > s.turns && part.turns < TURNS && part.gap <= 1, "older turns come a few at a time, the feed still at its end", part);
  const spot = `number ${TURNS - 6},`;
  await page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
    f.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
    f.scrollTop -= 400;
  });
  await page.waitForTimeout(400);
  const before = await top(spot);
  await page.evaluate(() => window.__long.step());
  await page.waitForTimeout(100);
  check(Math.abs((await top(spot)) - before) <= 1, "scrolled up, what is on screen stays where it is", [before, await top(spot)]);
  await go();
  await page.waitForTimeout(250);
  s = await state();
  check(s.turns === TURNS && !s.busy && s.rail === "1", "then every turn is drawn and the waypoints show", s);
  check(Math.abs((await top(spot)) - before) <= 1, "still in place once it is whole", [before, await top(spot)]);
  check(!/new/.test(await view.locator(".chat-latest").textContent()), "older turns are not counted as new messages", await view.locator(".chat-latest").textContent());
  const seen = await page.evaluate(() => [...document.querySelectorAll(".chat-view .chat-feed:not(.chat-feed-ghost) .chat-msg-u")].map((e) => Number(/number (\d+)/.exec(e.textContent)?.[1])));
  check(seen.length === TURNS && seen.every((n, i) => n === i), "each once, in order", seen);

  // ---- what reaches a turn not drawn yet ----
  const inView = async (word) => {
    await page.waitForTimeout(300);
    return page.evaluate((w) => {
      const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
      const r = f.getBoundingClientRect();
      const t = [...f.querySelectorAll(":scope > .chat-turn")].find((e) => e.textContent.includes(w));
      if (!t) return `no turn with ${w}`;
      const b = t.getBoundingClientRect();
      return b.bottom > r.top && b.top < r.bottom ? true : { top: b.top - r.top, bottom: b.bottom - r.top };
    }, word);
  };
  const box = view.locator(".chat-input");
  for (const [word, what] of [["word3x", "a reply"], ["foldedstep5x", "a step in a closed fold"]]) {
    await again();
    await box.focus();
    await page.keyboard.press("Meta+f");
    await page.keyboard.type(word);
    await page.waitForTimeout(400);
    check(/^1 of 1$|^1\/1$/.test((await view.locator(".chat-find [role=status]").textContent()).trim()), `search finds ${what} in a turn not drawn yet`, await view.locator(".chat-find [role=status]").textContent());
    await page.keyboard.press("Enter");
    const at = await inView(word.replace(/^foldedstep(\d+)x$/, "number $1,"));
    check(at === true, "and Enter goes to it", at);
    await page.keyboard.press("Escape");
  }

  // The bar left open over a swap: the count is the whole chat's, and a step
  // goes there.
  await page.keyboard.press("Meta+f");
  await page.keyboard.type("word2x");
  await again();
  await view.locator(".chat-find input").focus();
  await page.waitForTimeout(400);
  check((await state()).turns < TURNS, "search left open does not draw the next chat whole", await state());
  await page.keyboard.press("Enter");
  let at = await inView("word2x");
  check(at === true, "its next match goes to a turn not drawn yet", at);
  await page.keyboard.press("Escape");

  await again();
  await box.focus();
  await page.keyboard.press("Alt+Meta+KeyO");
  await page.keyboard.type("number 4,");
  await page.keyboard.press("Enter");
  at = await inView("number 4,");
  check(at === true, "the outline goes to a prompt not drawn yet", at);

  await again();
  await view.locator(".chat-feed:not(.chat-feed-ghost)").focus();
  await page.keyboard.press("Home");
  at = await inView("number 0,");
  check(at === true, "Home goes to the chat's first turn", at);

  for (const up of [0, 120]) {
    await again();
    if (up) {
      await page.evaluate((by) => {
        const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
        f.dispatchEvent(new WheelEvent("wheel", { deltaY: -by, bubbles: true }));
        f.scrollTop -= by;
      }, up);
      await page.waitForTimeout(400);
    }
    await view.locator('[data-k="ch-reply-show"]').click();
    await page.waitForTimeout(700);
    const row = await page.evaluate(() => {
      const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)").getBoundingClientRect();
      const r = document.querySelector(".chat-view .flow-chart .flow-threads .on")?.getBoundingClientRect();
      return r ? [Math.round(r.top - f.top), Math.round(r.bottom - f.top), Math.round(f.height)] : null;
    });
    check(!!row && row[1] > 0 && row[0] < row[2], `Show on a chart reply goes to the thread on a card not drawn yet${up ? ", from a feed scrolled up" : ""}`, row);
  }

  // ---- while it fills ----
  await again();
  await page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed:not(.chat-feed-ghost)");
    f.dispatchEvent(new WheelEvent("wheel", { deltaY: -900, bubbles: true }));
    f.scrollTop -= 900;
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    window.__long.more();
    window.__long.step();
  });
  await page.waitForTimeout(200);
  check(/^↓ 1 new$/.test(await view.locator(".chat-latest").textContent()), "scrolled up, a message that comes as older turns draw counts as new", await view.locator(".chat-latest").textContent());
  await again();
  await page.evaluate(() => window.__long.more());
  await page.waitForTimeout(300);
  s = await state();
  check(s.gap <= 1 && s.turns < TURNS, "a message that comes meanwhile is followed", s);
  await go();
  await page.waitForTimeout(250);
  s = await state();
  check(s.turns === TURNS + 1 && s.gap <= 1, "and the rest still comes, at the chat's end", s);
  await again();
  await pick(SHORT);
  await page.waitForTimeout(400);
  await page.evaluate(() => window.__long.go());
  await page.waitForTimeout(300);
  check(!/Prompt number/.test(await view.locator(".chat-feed:not(.chat-feed-ghost)").textContent()), "left while it fills, it draws nothing into the next chat");
  // A chart read into a chat on screen says this in WebKit: its frame is
  // fitted a frame later, and nothing is lost.
  const real = errors.filter((e) => !/ResizeObserver loop completed/.test(e));
  check(real.length === 0, "no page errors", real);
} catch (e) {
  check(false, `the probe ran to its end: ${e.message.split("\n")[0]}`);
} finally {
  await browser.close();
  await srv.close();
}
console.log(bad ? `newest-first probe: ${bad} failed` : "newest-first probe: all passed");
process.exitCode = bad ? 1 : 0;
