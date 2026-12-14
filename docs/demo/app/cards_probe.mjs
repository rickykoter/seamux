#!/usr/bin/env node
// chat_cards.ts in the demo page: two chats' cards on one page (a Dock chat
// and the Bosun's) each shape only their own chart cards, and a chart card
// drawn before any settle draws whole or a line once, by the chat's entries.
//
//   node docs/demo/app/cards_probe.mjs
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
const { browser, page, errors } = await launch();
await page.goto(srv.url);
await page.locator("#conn.good").waitFor({ timeout: 15000 });
const out = await page.evaluate(async () => {
  const { ChatCards } = await import("/chat_cards.ts");
  const tool = (key, cmd) => ({ k: "tool", key, id: key, name: "Bash", input: { command: cmd }, result: { text: "ok", error: false }, hook: null, task: null, children: [], ended: false });
  const make = (items) => {
    const cards = new ChatCards({ draft() {}, openPage() {}, openWeb() {}, cwd: () => "/work", items: () => items });
    const feed = document.createElement("div");
    feed.className = "chat-feed";
    document.body.append(feed);
    return { cards, feed, items };
  };
  // Chat A mentions the chart twice: its first card is a line, its second whole.
  const a = make([tool("a1", "chartroom show coupon-lookup"), tool("a2", "chartroom show coupon-lookup")]);
  // Chat B mentions it once, earlier in its own feed than nothing: whole.
  const b = make([tool("b1", "chartroom threads coupon-lookup")]);
  const draw = (c) => c.items.map((it) => { const el = c.cards.card(it); if (el) c.feed.append(el); return el; });
  const [a1, a2] = draw(a);
  const flips = [];
  const watch = (name, el) => new MutationObserver(() => flips.push(`${name} ${el.classList.contains("old") ? "line" : "whole"}`)).observe(el, { attributes: true, attributeFilter: ["class"] });
  const shape = (el) => (el.classList.contains("old") ? "line" : "whole");
  const first = { a1: shape(a1), a2: shape(a2) };
  watch("a1", a1);
  watch("a2", a2);
  const [b1] = draw(b);
  watch("b1", b1);
  for (let i = 0; i < 4; i++) {
    a.cards.settle(a.items, `A\n${i}`);
    b.cards.settle(b.items, `B\n${i}`);
  }
  await new Promise((r) => setTimeout(r, 50));
  // A review card still reading its record counts as shown, so a turn whose
  // one step it is draws no step row first and drops it later.
  const c = make([tool("r1", "lookout open --id demo-review")]);
  const loading = c.cards.cardVisible(c.items[0]);
  return { first, after: { a1: shape(a1), a2: shape(a2), b1: shape(b1) }, flips, loading };
});
let bad = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad++;
};
check(out.first.a1 === "line" && out.first.a2 === "whole", `a chart card drawn before a settle is shaped by the chat's entries (${JSON.stringify(out.first)})`);
check(out.after.a1 === "line" && out.after.a2 === "whole" && out.after.b1 === "whole", `each chat keeps its own newest card whole (${JSON.stringify(out.after)})`);
check(out.flips.length === 0, `another chat's settle never flips a card (${out.flips.join(", ") || "none"})`);
check(out.loading === true, "a card still loading counts as shown for its turn's step row");
if (errors.length) console.error(errors.join("\n"));
await browser.close();
await srv.close();
process.exitCode = bad ? 1 : 0;
