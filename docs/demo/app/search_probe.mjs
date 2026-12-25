#!/usr/bin/env node
// Chat search on the demo's long chat (?chat=long, mock.js): the ⌘F find
// bar counts a word only a closed fold's tool output holds without opening
// it; Enter (coming round to the one hit) opens the fold, paints the hit
// and scrolls to it; steps with Enter, ⇧Enter and ⌘G;
// toggles regex, case and fuzzy; shows an invalid pattern; the results
// list; ticks; a search that runs again as the chat changes; Esc closing
// and giving focus back.
//
//   node docs/demo/app/search_probe.mjs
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
  await page.goto(srv.url + "?chat=long");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  // ?chat=long makes coupons-ui its chat: picking it shows the chat.
  const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
  const view = page.locator(".chat-view").first();
  await view.locator(".chat-feed").getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  await sleep(400);

  const bar = view.locator(".chat-find");
  const q = bar.locator(".chat-find-q");
  const count = bar.locator(".chat-find-n");
  const state = () => page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed");
    const cur = CSS.highlights?.get("chat-find-cur");
    const all = CSS.highlights?.get("chat-find");
    const r = cur && cur.size ? [...cur][0] : null;
    const rr = r?.getBoundingClientRect(), fr = f.getBoundingClientRect();
    return {
      cur: r ? r.toString() : "",
      all: all ? all.size : 0,
      inView: !!rr && rr.top >= fr.top && rr.bottom <= fr.bottom,
      atEnd: f.scrollHeight - f.scrollTop - f.clientHeight < 4,
      ticks: document.querySelectorAll(".chat-view .chat-find-ticks i").length,
      curTick: document.querySelectorAll(".chat-view .chat-find-ticks i.cur").length,
      focus: document.activeElement?.className ?? "",
    };
  });

  check(await bar.isHidden(), "the bar starts hidden");
  // A closed fold holds the only "prefer-const": its body is not drawn.
  const before = await page.evaluate(() => document.querySelector(".chat-view .chat-feed").textContent.includes("prefer-const"));
  check(!before, "the word is not drawn while its fold is closed");

  await view.locator(".chat-feed").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Meta+f");
  await bar.waitFor({ state: "visible", timeout: 2000 });
  check(await q.evaluate((e) => e === document.activeElement), "⌘F shows the bar and focuses its query");
  const order = await view.evaluate((v) => [...v.children].map((c) => c.className.split(" ")[0]));
  const at = order.indexOf("chat-find");
  check(order[at - 1] === "chat-top" && order[at + 1] === "chat-feed-row", "the bar sits between the rail and the feed", order);
  await view.hover();
  const covered = await page.evaluate(() => {
    // It shows only while the pane is shared: put it up to look.
    const bar = document.querySelector(".chat-view > .share-bar");
    if (!bar) return ["no share bar"];
    bar.hidden = false;
    const chip = bar.getBoundingClientRect();
    bar.hidden = true;
    if (!chip.width) return ["the share bar has no size"];
    return [...document.querySelectorAll(".chat-view .chat-find button")].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.left < chip.right && r.right > chip.left && r.top < chip.bottom && r.bottom > chip.top;
    }).map((b) => b.title);
  });
  check(!covered.length, "the share chip covers none of the bar's buttons", covered);

  await q.fill("prefer-const");
  await sleep(500);
  check((await count.textContent()) === "1 of 1", "one hit, in the folded lint output", await count.textContent());
  const shut = await page.evaluate(() => document.querySelectorAll(".chat-view details.chat-act[open], .chat-view details.chat-tool[open]").length);
  check(shut === 0, "counted while every fold stays shut: typing opens nothing", shut);
  await q.press("Enter");
  await sleep(500);
  let s = await state();
  check(s.cur === "prefer-const", "the hit is painted as the current one", s);
  check(s.inView, "Enter scrolled the hit into view", s);
  check(!s.atEnd, "the jump unpinned the feed from its end", s);
  const open = await page.evaluate(() => {
    const r = [...CSS.highlights.get("chat-find-cur")][0];
    const n = r.startContainer.parentElement;
    return { act: !!n.closest("details.chat-act[open]"), tool: !!n.closest("details.chat-tool[open]") };
  });
  check(open.act && open.tool, "its activity row and tool card opened", open);
  check(s.ticks === 1 && s.curTick === 1, "one tick, the current one", s);

  // Stepping.
  await q.fill("npm test");
  await sleep(500);
  check((await count.textContent()) === "1 of 3" || /of 3$/.test(await count.textContent()), "three runs of npm test", await count.textContent());
  const first = await count.textContent();
  await q.press("Enter");
  await sleep(300);
  const second = await count.textContent();
  await q.press("Shift+Enter");
  await sleep(300);
  check(second !== first && (await count.textContent()) === first, "the first Enter after typing steps on, and ⇧Enter steps back", [first, second, await count.textContent()]);
  await view.locator(".chat-feed").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Meta+g");
  await sleep(300);
  check((await count.textContent()) === second, "⌘G steps on from the feed while the bar is open", await count.textContent());
  s = await state();
  // The third run's fold was never opened: it is not drawn, so not painted.
  check(s.cur === "npm test" && s.all === 1 && s.ticks === 3, "drawn hits painted, one current, a tick for every hit", s);

  // Toggles: regex, an invalid one, case, fuzzy.
  await q.click();
  await q.fill("route\\.js:\\d+");
  await sleep(300);
  check((await count.textContent()) === "No results", "a pattern is literal without regex", await count.textContent());
  await q.press("Alt+r");
  await sleep(300);
  // route.js:17 and :9 in the greps' output, :18 in the lint's.
  check(/^\d of 3$/.test(await count.textContent()) && (await bar.locator('[data-o="r"]').getAttribute("aria-pressed")) === "true", "⌥R turns regex on and the pattern matches", await count.textContent());
  await q.fill("(unclosed");
  await sleep(300);
  check((await count.textContent()) === "invalid" && (await bar.locator(".chat-find-err").isVisible()), "an invalid pattern says so", await count.textContent());
  // Enter on a focused toggle presses it, and does not step.
  const rBtn = bar.locator('[data-o="r"]');
  await rBtn.focus();
  await page.keyboard.press("Enter");
  await sleep(300);
  check((await rBtn.getAttribute("aria-pressed")) === "false", "Enter on the regex toggle turns it off");
  await page.keyboard.press("Enter");
  await sleep(300);
  check((await rBtn.getAttribute("aria-pressed")) === "true", "and on again");
  await q.focus();
  await q.press("Alt+r");
  await q.fill("Route.js");
  await sleep(300);
  const anyCase = await count.textContent();
  await q.press("Alt+c");
  await sleep(300);
  check(anyCase !== "No results" && (await count.textContent()) === "No results", "⌥C matches case", [anyCase, await count.textContent()]);
  await q.press("Alt+c");
  await q.fill("auth");
  await sleep(300);
  const sub = Number((await count.textContent()).split(" of ")[1]);
  await q.press("Alt+w");
  await sleep(300);
  const whole = Number((await count.textContent()).split(" of ")[1]);
  check(whole < sub, "⌥W matches whole words: 'authorization' drops out", [sub, whole]);
  await q.press("Alt+w");
  await q.fill("rcpt rnd");
  await q.press("Alt+z");
  await sleep(300);
  check(/^1 of \d+$/.test(await count.textContent()), "⌥Z fuzzy finds a spread-out query", await count.textContent());
  await q.press("Alt+z");

  // The results list.
  await q.fill("auth");
  await sleep(300);
  await bar.locator(".chat-find-opt", { has: page.locator("svg") }).click();
  const rows = bar.locator(".chat-find-list li");
  check((await rows.count()) > 2, "the list shows a row per hit", await rows.count());
  const where = await rows.first().locator(".where").textContent();
  check(/^Turn \d+ · /.test(where), "a row says its turn and kind", where);
  await rows.nth(2).click();
  await sleep(300);
  check((await count.textContent()).startsWith("3 of"), "clicking a row goes to it", await count.textContent());
  check((await rows.nth(2).getAttribute("aria-selected")) === "true", "the row is marked current");
  await bar.locator(".chat-find-opt", { has: page.locator("svg") }).click();
  check(await bar.locator(".chat-find-list").isHidden(), "the list hides again");

  // Search types: chips and prefixes.
  const chip = (id) => bar.locator(`.chat-find-chip[data-chip="${id}"]`);
  const lit = async () => (await bar.locator('.chat-find-chip[aria-checked="true"]').getAttribute("data-chip"));
  await q.fill("auth");
  await sleep(300);
  check((await lit()) === "all" && (await bar.locator(".chat-find-chip").count()) === 8, "eight chips, All lit for a plain query");
  const allAuth = await count.textContent();
  await chip("you").click();
  await sleep(300);
  check((await q.inputValue()) === "you: auth" && (await lit()) === "you", "the You chip writes you: and lights", await q.inputValue());
  check((await count.textContent()) === "1 of 1", "only the prompt that says auth", await count.textContent());
  check(await q.evaluate((e) => e === document.activeElement), "focus stays in the query after a chip");
  await chip("claude").click();
  await sleep(300);
  check((await q.inputValue()) === "claude: auth" && /of 2$/.test(await count.textContent()), "Claude swaps the prefix: one reply says auth twice", [await q.inputValue(), await count.textContent()]);
  await chip("all").click();
  await sleep(300);
  check((await q.inputValue()) === "auth" && (await count.textContent()) === allAuth, "All takes the prefix away", await q.inputValue());
  await q.fill("file:route.js");
  await sleep(300);
  check((await lit()) === "tools" && /of 2$/.test(await count.textContent()), "file:route.js lights Tools and lists the two edits of it", [await lit(), await count.textContent()]);
  await q.fill("bash: npm test");
  await sleep(300);
  check((await lit()) === "tools" && /of 3$/.test(await count.textContent()), "bash: finds the three test runs", await count.textContent());
  await chip("errors").click();
  await sleep(400);
  check((await q.inputValue()) === "is:error npm test" && (await count.textContent()) === "1 of 1", "Errors keeps the words: the failed test run", [await q.inputValue(), await count.textContent()]);
  await q.fill("is:error");
  await sleep(400);
  const errs = await count.textContent();
  check(/of 2$/.test(errs), "is:error alone lists the failed lint and test", errs);
  s = await page.evaluate(() => ({ on: document.querySelectorAll(".chat-view .chat-find-on").length }));
  check(s.on === 1, "a listed entry is outlined, having no words to paint", s);
  await q.fill("thinking: half-cent");
  await sleep(400);
  check((await lit()) === "thinking" && (await count.textContent()) === "1 of 1", "thinking: finds the folded thought", await count.textContent());
  await chip("shell").click();
  await sleep(300);
  check((await count.textContent()) === "No results", "Shell: no command-mode runs in this chat", await count.textContent());
  await chip("all").click();

  // Esc closes, clears, and gives focus back.
  await q.press("Escape");
  await sleep(200);
  s = await state();
  check(await bar.isHidden(), "Esc closes the bar");
  check(s.all === 0 && s.cur === "" && s.ticks === 0, "and clears the marks", s);
  check(/chat-feed/.test(s.focus), "focus goes back to the feed", s.focus);
  const stillOpen = await page.evaluate(() => document.querySelectorAll(".chat-view details.chat-act[open]").length);
  check(stillOpen > 0, "folds the search opened stay open");

  // ---- waypoints: the minimap rail ----
  const feed = view.locator(".chat-feed");
  const rail = view.locator(".chat-map");
  const kinds = await rail.evaluate((r) => {
    const n = {};
    for (const m of r.querySelectorAll(".chat-map-mark")) n[m.dataset.kind] = (n[m.dataset.kind] ?? 0) + 1;
    return { n, on: r.classList.contains("on"), w: r.getBoundingClientRect().width };
  });
  check(kinds.on && kinds.w === 8, "the rail shows beside a feed that scrolls, 8px wide", kinds);
  check((kinds.n.prompt ?? 0) >= 6 && kinds.n.edit >= 1 && kinds.n.error >= 1 && kinds.n.compact === 1, "marks for prompts, edits, errors and the compaction", kinds.n);
  const lintMark = rail.locator(".chat-map-mark.error").first();
  await lintMark.hover();
  const tip = view.locator(".chat-map-tip");
  check((await tip.isVisible()) && /failed/.test(await tip.textContent()), "hovering a mark says what it is", await tip.textContent());
  await page.evaluate(() => {
    for (const d of document.querySelectorAll(".chat-view details.chat-act[open]")) d.open = false;
  });
  await sleep(300);
  await lintMark.click();
  await sleep(700);
  const landed = await page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed").getBoundingClientRect();
    const t = [...document.querySelectorAll(".chat-view details.chat-tool.bad")].find((d) => d.getBoundingClientRect().top >= f.top - 2 && d.getBoundingClientRect().top < f.top + f.height / 2);
    return { open: !!t?.open, act: !!t?.closest("details.chat-act[open]") };
  });
  check(landed.open && landed.act, "clicking the error mark opens its fold and brings the failed call to the top", landed);

  // ⌥↑ / ⌥↓ between prompts.
  const topPrompt = () => page.evaluate(() => {
    const f = document.querySelector(".chat-view .chat-feed").getBoundingClientRect();
    const near = [...document.querySelectorAll(".chat-view .chat-msg-u")].map((n) => ({ t: n.textContent.trim(), d: n.getBoundingClientRect().top - f.top })).filter((x) => Math.abs(x.d - 12) < 6);
    return near[0]?.t ?? "";
  });
  await feed.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+ArrowDown");
  await sleep(400);
  const p1 = await topPrompt();
  await page.keyboard.press("Alt+ArrowDown");
  await sleep(400);
  const p2 = await topPrompt();
  await page.keyboard.press("Alt+ArrowUp");
  await sleep(400);
  const p3 = await topPrompt();
  check(p1 && p2 && p1 !== p2 && p3 === p1, "⌥↓ and ⌥↑ step between prompts from the feed", [p1, p2, p3]);
  const composer = view.locator(".chat-input");
  await composer.fill("half a thought");
  await composer.press("Alt+ArrowUp");
  await sleep(400);
  check((await topPrompt()) === p1, "in a composer with text, ⌥↑ is the composer's", await topPrompt());
  await composer.fill("");
  await composer.press("Alt+ArrowUp");
  await sleep(400);
  const p4 = await topPrompt();
  check(p4 && p4 !== p1, "from an empty composer, ⌥↑ jumps", [p1, p4]);
  check(await composer.evaluate((e) => e === document.activeElement), "and focus stays in the composer");

  // Pins.
  const reply = feed.locator(".chat-msg-a", { hasText: "All ten tests pass." });
  await reply.scrollIntoViewIfNeeded();
  await reply.hover();
  const pinBtn = view.locator(".chat-pin-btn");
  await pinBtn.waitFor({ state: "visible", timeout: 2000 });
  check((await pinBtn.getAttribute("aria-pressed")) === "false", "hovering a reply shows its pin button");
  await pinBtn.click();
  await sleep(400);
  check(await reply.evaluate((n) => n.classList.contains("chat-pinned")), "a pinned reply wears its star");
  check((await rail.locator(".chat-map-mark.pin").count()) === 1, "and the rail has a pin mark");
  const kept = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("chat-pins:")).map((k) => [k, localStorage.getItem(k)]));
  check(kept.length === 1 && kept[0][1].includes("text:"), "the pin is kept under the session", kept);
  await page.reload();
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm2 = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm2.isVisible())) {
    await nm2.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm2.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm2.click();
  await view.locator(".chat-feed").getByText("PR #47 is open.").waitFor({ timeout: 15000 });
  await sleep(600);
  check(await view.locator(".chat-msg-a.chat-pinned", { hasText: "All ten tests pass." }).count() === 1, "the pin is there after a reload");
  const r2 = view.locator(".chat-msg-a", { hasText: "All ten tests pass." });
  await r2.scrollIntoViewIfNeeded();
  await r2.hover();
  await pinBtn.waitFor({ state: "visible", timeout: 2000 });
  check((await pinBtn.getAttribute("aria-pressed")) === "true", "its button says it is pinned");
  await pinBtn.click();
  await sleep(300);
  check(!(await r2.evaluate((n) => n.classList.contains("chat-pinned"))) && (await rail.locator(".chat-map-mark.pin").count()) === 0, "a second click unpins it");

  // ---- the prompt outline ----
  const outline = view.locator(".chat-outline");
  const oq = outline.locator(".chat-outline-q");
  const orows = outline.locator(".chat-outline-row");
  await feed.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+Meta+o");
  await sleep(300);
  check((await outline.isVisible()) && (await oq.evaluate((e) => e === document.activeElement)), "⌥⌘O opens the outline, focus in its filter");
  check((await orows.count()) === 12, "a row per prompt", await orows.count());
  const badges = await outline.evaluate((o) => ({
    edit: o.querySelectorAll(".chat-outline-row .b.edit").length,
    error: o.querySelectorAll(".chat-outline-row .b.error").length,
  }));
  check(badges.edit >= 1 && badges.error >= 1, "rows count their turn's edits and errors", badges);
  await oq.fill("tst");
  await sleep(200);
  const filtered = await orows.allTextContents();
  check(filtered.length < 12 && filtered.some((t) => t.includes("Run the tests.")) && !filtered.some((t) => t.includes("Open a PR.")), "the filter narrows the rows, fuzzily", filtered);
  check((await outline.locator(".chat-outline-row mark").count()) >= 1, "and marks the letters it matched");
  await oq.fill("receipt");
  await sleep(200);
  await oq.press("Enter");
  await sleep(700);
  check(await outline.isHidden(), "Enter closes the outline");
  check(/receipt round/.test(await topPrompt()), "and jumps to that prompt", await topPrompt());
  await feed.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+Meta+o");
  await sleep(300);
  await oq.press("ArrowDown");
  await oq.press("ArrowDown");
  const sel = await outline.locator('.chat-outline-row[aria-selected="true"]').textContent();
  await oq.press("Enter");
  await sleep(700);
  check(sel && (await topPrompt()) && sel.includes((await topPrompt()).slice(0, 20)), "↓ picks a row and Enter goes to it", [sel, await topPrompt()]);
  await feed.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Alt+Meta+o");
  await sleep(300);
  await oq.press("Escape");
  await sleep(300);
  check((await outline.isHidden()) && /chat-feed/.test(await page.evaluate(() => document.activeElement?.className ?? "")), "Esc closes it and gives focus back");
  await page.evaluate(() => document.activeElement?.blur());
  await view.locator(".chat-map-open").evaluate((b) => b.click());
  await sleep(300);
  await oq.press("Escape");
  await sleep(300);
  check(/chat-feed/.test(await page.evaluate(() => document.activeElement?.className ?? "")), "opened with nothing focused, Esc gives focus to the feed");
  await view.locator(".chat-map-open").click();
  await sleep(300);
  check(await outline.isVisible(), "the rail's button opens it");
  await outline.locator(".chat-outline-title").click();
  await page.keyboard.press("Escape");
  await sleep(300);
  check(await outline.isHidden(), "a press on its title leaves Esc working");
  await view.locator(".chat-map-open").click();
  await sleep(300);
  await feed.click({ position: { x: 40, y: 40 } });
  await sleep(300);
  check(await outline.isHidden(), "a press outside closes it");
  await page.keyboard.press("Meta+f");
  await sleep(300);
  await bar.locator(".chat-find-outline").click();
  await sleep(300);
  check((await outline.isVisible()) && (await oq.evaluate((e) => e === document.activeElement)), "the find bar's outline button opens it, focus in its filter");
  await page.keyboard.press("Escape");
  await sleep(300);
  check((await outline.isHidden()) && (await bar.isVisible()) && (await q.evaluate((e) => e === document.activeElement)), "Esc closes the outline only, focus back in the query");
  await bar.locator(".chat-find-outline").click();
  await sleep(300);
  await bar.locator(".chat-find-outline").click();
  await sleep(300);
  check(await outline.isHidden(), "and a second press closes it");
  await q.press("Escape");
  await sleep(300);
  await feed.click({ position: { x: 5, y: 5 } });
  const caught = await page.evaluate(() => {
    const e = new KeyboardEvent("keydown", { key: "O", code: "KeyO", metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
    document.querySelector(".chat-view .chat-feed").dispatchEvent(e);
    return e.defaultPrevented;
  });
  check(!caught && (await outline.isHidden()), "⌘⇧O is left to the sheet's other tabs");

  // Touch: every mark is a whole tap tall, none covered by another.
  const density = await page.evaluate(() => { const d = document.documentElement.dataset.density ?? null; document.documentElement.dataset.density = "touch"; return d; });
  await sleep(500);
  const reach = await page.evaluate(() => [...document.querySelectorAll(".chat-view .chat-map-mark")].map((m) => {
    const r = m.getBoundingClientRect(), x = r.left + 2;
    let n = 0;
    for (let y = Math.ceil(r.top); y < Math.floor(r.bottom); y++) if (m.contains(document.elementFromPoint(x, y))) n++;
    return n;
  }));
  check(reach.length > 2 && reach.every((n) => n >= 43), "in Touch every rail mark takes a full 44px of taps", reach);
  await page.evaluate((d) => { if (d === null) delete document.documentElement.dataset.density; else document.documentElement.dataset.density = d; }, density);
  await sleep(300);

  // The selection becomes the query.
  await page.evaluate(() => {
    document.querySelector(".chat-view .chat-feed").focus();
    const t = [...document.querySelectorAll(".chat-view .chat-msg-a")].find((n) => n.textContent.includes("All ten tests pass."));
    const r = document.createRange();
    r.selectNodeContents(t);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await page.keyboard.press("Meta+f");
  await sleep(300);
  check((await q.inputValue()) === "All ten tests pass.", "⌘F takes a one-line selection as the query", await q.inputValue());

  // The chat changes while the bar is open: the search runs again.
  await q.fill("chat-fixture");
  await sleep(300);
  check((await count.textContent()) === "No results", "nothing yet for the next turn's file");
  const box = view.locator(".chat-input");
  await box.fill("Make a fixture file.");
  await box.press("Enter");
  await view.locator(".chat-feed").getByText("touch chat-fixture.txt").first().waitFor({ timeout: 10000 });
  await sleep(900);
  check(/^1 of \d+$/.test(await count.textContent()), "the count follows the chat as it changes", await count.textContent());
  // The turn waits on its permission card: Esc in the bar closes the bar only.
  const running = () => view.locator(".chat-stop").isVisible();
  check(await running(), "the new turn is running, waiting on its card");
  await q.press("Escape");
  await sleep(400);
  check((await bar.isHidden()) && (await running()), "Esc in the bar never stops Claude's turn");

  // ---- what is running, on the rail (?live=1) ----
  await page.evaluate(() => (localStorage.clear(), sessionStorage.clear()));
  await page.goto(srv.url + "?chat=long&live=1");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm3 = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm3.isVisible())) {
    await nm3.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm3.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm3.click();
  const runs = rail.locator(".chat-map-mark.run");
  await runs.first().waitFor({ timeout: 15000 });
  await sleep(900);
  const live = await page.evaluate(() => {
    const y = (n) => n.getBoundingClientRect().top;
    const f = document.querySelector(".chat-view .chat-feed");
    const r = document.querySelector(".chat-view .chat-map").getBoundingClientRect();
    const spot = (n) => r.top + ((y(n) - f.getBoundingClientRect().top + f.scrollTop) / f.scrollHeight) * r.height;
    const block = document.querySelector(".chat-view .lanes");
    return {
      marks: [...document.querySelectorAll(".chat-map-mark.run")].map((m) => ({ y: y(m), run: m.dataset.run, label: m.getAttribute("aria-label"), anim: getComputedStyle(m.querySelector("i")).animationName })),
      block: block ? spot(block) : null,
    };
  });
  const said = live.marks.map((m) => m.label).join(" | ");
  check(["npm run dev", "Review the coupon flow", "npm run test:e2e"].every((w) => said.includes(w)), "the agent, the command and the background server each show on the rail", live);
  check(live.marks.every((m) => m.anim === "chat-map-breathe"), "and breathe", live);
  const agentMark = live.marks.find((m) => m.run === "spawn");
  check(agentMark && live.block !== null && Math.abs(agentMark.y - live.block) < 14, "the agent's mark sits at its lanes block, not at the prompt", live);
  await page.emulateMedia({ reducedMotion: "reduce" });
  check(await runs.first().evaluate((m) => getComputedStyle(m.querySelector("i")).animationName === "none" && getComputedStyle(m, "::before").animationName === "none"), "reduced motion holds them still");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
} finally {
  await browser.close();
  await srv.close();
}
check(!errors.length, "no page errors", errors);
console.log(bad ? `search probe: ${bad} failed` : "search probe: all passed");
process.exit(bad ? 1 : 0);
