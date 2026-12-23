#!/usr/bin/env node
// The divider between a chat and the page beside it (splitter.ts, sheet.ts)
// on a 16-inch Mac's window: it catches where the chat's reading column is
// full, holds until the pointer has pulled past, then catches up.
//
//   node docs/demo/app/split_probe.mjs
import { launch, openApp, startServer } from "./shoot.mjs";

const srv = await startServer();
const { browser, page, errors } = await launch({ width: 1728, height: 1000 });
let bad = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) bad++;
};
try {
  await openApp(page, "chat-plan", { url: srv.url });
  const grip = page.locator(".dockview .sheet-divider").first();
  const width = () => page.evaluate(() => document.querySelector(".dockview .sheet-chat").getBoundingClientRect().width);
  // The feed's own column: its width less the gutters.
  const column = () => page.evaluate(() => {
    const f = [...document.querySelectorAll(".dockview .chat-feed")].find((e) => e.clientWidth);
    const c = getComputedStyle(f);
    return { col: f.getBoundingClientRect().width - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight), gutter: parseFloat(c.paddingLeft) };
  });
  const fit = () => page.evaluate(() => parseFloat(document.querySelector(".dockview .sheet-body").style.getPropertyValue("--chat-fit")));
  const near = (a, b) => Math.abs(a - b) < 1.6; // a mouse lands on whole pixels
  const FIT = await fit();
  // Drag from where the grip is by each of `by` in turn; the width at each.
  const drag = async (by) => {
    const b = await grip.boundingBox();
    const x = b.x + b.width / 2, y = b.y + b.height / 2, out = [];
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const d of by) { await page.mouse.move(x + d, y); out.push(await width()); }
    await page.mouse.up();
    return out;
  };

  await grip.dblclick();
  const w0 = await width();
  const to = FIT - w0; // the pointer's way to the snap point
  const w = await drag([to - 100, to - 10, to, to + 20, to + 33, to + 60]);
  check(near(w[0], FIT - 100), `far from the snap the divider follows the pointer (${w[0]})`);
  check(near(w[1], FIT) && near(w[2], FIT) && near(w[3], FIT), `near it the divider catches and holds (${w.slice(1, 4)}; ${FIT})`);
  check(w[4] > FIT + 1 && w[4] < FIT + 33, `pulled past, it lets go behind the pointer (${w[4] - FIT} of 33)`);
  check(near(w[5], FIT + 60), `and has caught up (${w[5] - FIT} of 60)`);

  // Left just beside the snap, the next grab moves as little as the pointer does.
  await drag([-60, -30]);
  const by = await width();
  const [nudged] = await drag([1]);
  check(by > FIT + 5 && Math.abs(nudged - by) < 4, `grabbed beside the snap, it does not jump (${by} to ${nudged})`);
  await drag([-70, -30]);
  check(near(await width(), FIT), "it catches from the wide side too");
  const c = await column();
  await drag([120]);
  const wide = await column();
  await drag([-120]);
  check(near(c.col, wide.col) && near(c.gutter, 16) && wide.gutter > 60, `there the chat's column is as wide as it gets, with no spare gutter (${c.col} then ${wide.col}; ${c.gutter} then ${wide.gutter})`);
  // The page's tabs at the width that leaves it: no chip's words run over its count.
  const over = await page.evaluate(() => [...document.querySelectorAll(".dockview .sheet-grp .sheet-tab")].filter((t) => t.clientWidth && t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent));
  check(over.length === 0, `the page's tabs fit beside it (${over.join(", ") || "all"})`);
  await drag([12]);
  check(near(await width(), FIT), "a nudge leaves it caught");

  await page.setViewportSize({ width: 1600, height: 1000 });
  check(near(await width(), FIT), `a snapped chat keeps its width as the window narrows (${await width()})`);
  await page.setViewportSize({ width: 1512, height: 900 });
  check(near(await width(), FIT), `down to a 14-inch Mac's (${await width()})`);
  await page.setViewportSize({ width: 1280, height: 1000 });
  const share = await page.evaluate(() => document.querySelector(".dockview .sheet-chat").getBoundingClientRect().width / document.querySelector(".dockview .sheet-body").getBoundingClientRect().width);
  check(share < 0.701, `and never takes more than its 70% (${share})`);
  await page.setViewportSize({ width: 1728, height: 1000 });

  await grip.focus();
  await page.keyboard.press("ArrowLeft");
  const left = await width();
  await page.keyboard.press("ArrowRight");
  const back = await width();
  await page.keyboard.press("ArrowRight");
  check(left < FIT - 5 && near(back, FIT) && (await width()) > FIT + 5, `an arrow leaves it, and one that would pass it stops on it (${left}, ${back}, ${await width()})`);

  // A trackpad stroke of small steps adds up to pull it off.
  await page.keyboard.press("ArrowLeft");
  const stroke = (n, px = 5) => grip.evaluate(async (g, [n, px]) => {
    for (let i = 0; i < n; i++) {
      g.dispatchEvent(new WheelEvent("wheel", { deltaX: px, bubbles: true, cancelable: true }));
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, [n, px]);
  await stroke(3);
  const held = await width();
  await stroke(12);
  check(near(held, FIT) && near(await width(), FIT - 75), `a stroke is held, then pulls free (${held}, ${await width()})`);
  await page.waitForTimeout(300);

  // A 14-inch Mac: the most a drag gives lies just past the snap.
  await page.setViewportSize({ width: 1512, height: 900 });
  await drag([600]);
  const most = await width();
  await stroke(1, 2);
  check(most > FIT + 3 && most < FIT + 44 && (await width()) > FIT + 1 && (await width()) < most, `a small stroke from the most it may take does not jump to the snap (${most} to ${await width()})`);
  await page.waitForTimeout(300);
  await page.setViewportSize({ width: 1728, height: 1000 });

  const b = await width();
  await drag([FIT - b]);
  await openApp(page, "chat-plan", { url: srv.url });
  check(near(await width(), FIT), `the snap is kept across a reload (${await width()})`);
} finally {
  if (errors.length) console.error(errors.join("\n"));
  await browser.close();
  await srv.close();
}
process.exitCode = bad ? 1 : 0;
