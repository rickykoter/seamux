#!/usr/bin/env node
// The sea behind a chat's status row (chat_sea.ts) on the demo's live chat
// (?chat=long&live=1, mock.js): it takes no room of its own and no click;
// each step of a turn plays its scene, a flurry of quick calls plays a
// steady one, and a redraw restarts nothing; the turn's end comes into port
// and then stops all motion; the quiet look, picked in the pane's menu, shows
// one small scene instead and is kept; the words and the gauges stay readable on
// every sky in every theme and clear of the boat; and with reduced motion
// each scene is a still picture. After about six seconds everything that runs
// holds still, in a look of its own, until the next news. What loops is a transform or an opacity on a
// box of its own, in every scene: anything else, or a part inside an SVG, has
// WebKit draw the whole page again on every frame (app/ui/layers.ts).
//
//   node docs/demo/app/sea_probe.mjs [part ...]     (rests, quiet, still, ...)
import { launch, startServer } from "./shoot.mjs";

const srv = await startServer();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};

/** The live chat, open; `end` closes the test run it has going. */
async function open({ width = 1440, still = false, quiet = false } = {}) {
  const { browser, page, errors } = await launch({ width });
  if (quiet) await page.addInitScript(() => localStorage.setItem("seamux.sea", "quiet"));
  if (still) await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(srv.url + "?chat=long&live=1");
  await page.locator("#conn.good").waitFor({ timeout: 15000 });
  const nm = page.locator(".dock-board .row .nm").getByText("coupons-ui", { exact: true }).first();
  if (!(await nm.isVisible())) {
    await nm.evaluate((e) => e.closest(".kids")?.closest(".row")?.querySelector(":scope > .top .caret")?.click());
    await nm.waitFor({ state: "visible", timeout: 3000 });
  }
  await nm.click();
  await page.locator('.chat-view .chat-sea[data-scene="run"]').first().waitFor({ state: "attached", timeout: 15000 });
  const send = (events) => page.evaluate((e) => window.__seamuxDemo.chat(e), events);
  let last = "lv-t";
  let n = 0;
  const done = () => (last ? [{ kind: "tool_result", tool_use_id: last, content: "", is_error: false }] : []);
  return {
    browser, page, errors, send,
    wait: (ms) => page.waitForTimeout(ms),
    /** The running call returns; `name`, when given, is the next one. */
    tool: async (name) => {
      const ev = done();
      last = name ? `sea${n++}` : "";
      if (name) ev.push({ kind: "tool_call", id: last, name, input: { command: "x", file_path: "a.ts", pattern: "x" }, message_id: "q" });
      await send(ev);
    },
    /** A scene comes once the one before has ended its story. */
    scene: (s, timeout = 14000) => page.locator(`.chat-view .chat-sea[data-scene="${s}"]`).first().waitFor({ state: "attached", timeout }).then(() => true, () => false),
    word: () => page.evaluate(() => document.querySelector(".chat-view .chat-word:not(.gone)")?.textContent ?? ""),
    heights: () => page.evaluate(() => ["chat-feed", "chat-dock"].map((c) => document.querySelector(`.chat-view .${c}`).getBoundingClientRect().height)),
    end: (status = "completed") => send([...done(), { kind: "turn_end", status, reason: status, result: "", duration_ms: 72300, num_turns: 1 }]),
  };
}

/** The chat's longer animations the page must redraw for, frame by frame. */
const costly = (page) => page.evaluate(() => {
  const free = new Set(["transform", "translate", "rotate", "scale", "opacity", "offset", "computedOffset", "easing", "composite"]);
  const out = new Set();
  for (const a of document.getAnimations()) {
    const t = a.effect?.target;
    if (a.playState !== "running" || a.effect.getComputedTiming().activeDuration < 2000 || a.animationName === "lane-pulse" || !t?.closest(".chat-view")) continue;
    const props = a.effect.getKeyframes().flatMap((k) => Object.keys(k)).filter((k) => !free.has(k));
    if (t.ownerSVGElement || props.length) out.add(`${a.animationName}${t.ownerSVGElement ? " in an SVG" : ""}${props.length ? ` moves ${[...new Set(props)].join(", ")}` : ""}`);
  }
  return [...out];
});
const cheap = async (o, what) => {
  const c = await costly(o.page);
  check(c.length === 0, `${what}: nothing that loops redraws the page`, c);
};

// ---- a whole turn, moving ----
async function moving() {
  const o = await open();
  const { page } = o;
  const h0 = await o.heights();
  const strip = await page.evaluate(() => {
    const s = document.querySelector(".chat-view .chat-sea").getBoundingClientRect();
    const v = document.querySelector(".chat-view .chat-dock").getBoundingClientRect();
    const hit = document.elementFromPoint(s.left + s.width / 2, s.top + 12);
    return { h: s.height, edge: s.left === v.left && s.right === v.right, hit: hit?.closest(".chat-sea, .pane-cat-box") ? "sea" : "row", hidden: document.querySelector(".chat-view .chat-sea").getAttribute("aria-hidden"), said: document.querySelector(".chat-view .chat-lead .chat-sr").textContent };
  });
  check(strip.h === 25 && strip.edge, "the strip is 25px, edge to edge", strip);
  check(strip.hit === "row", "it takes no click", strip);
  check(strip.hidden === "true" && strip.said === "Working", "a reader hears one word, not the art", strip);
  check(await page.evaluate(() => !!document.querySelector(".chat-view .lanes.live .lane-ring-halo")), "an agent's lane is live beside it");
  // Pushed out of the feed's view, the block's motion and times stop; back in view they go on.
  const lanes = (gone) => page.evaluate(async (gone) => {
    const b = document.querySelector(".chat-view .lanes.live");
    b.style.marginTop = gone ? "20000px" : "";
    // Its six seconds from the start again.
    b.classList.remove("live");
    void b.offsetWidth;
    b.classList.add("live");
    const f = b.closest(".chat-feed");
    const at = f.scrollTop;
    if (gone) f.scrollTop = 0;
    for (let i = 0; i < 40 && b.classList.contains("unseen") !== gone; i++) await new Promise((r) => setTimeout(r, 25));
    const states = b.getAnimations({ subtree: true }).filter((a) => a.animationName.startsWith("lanes-drift")).map((a) => a.playState);
    if (gone) f.scrollTop = at;
    return { n: states.length, running: states.filter((x) => x === "running").length };
  }, gone);
  const away = await lanes(true);
  check(away.n > 0 && away.running === 0, "a live block out of view holds still", away);
  const back = await lanes(false);
  check(back.n > 0 && back.running === back.n, "and moves again in view", back);
  await cheap(o, "Bash");
  check(await page.evaluate(() => document.querySelectorAll(".chat-view .sea-mate.out").length === 1 && !!document.querySelector(".chat-view .sea-buoy.out")), "the agent out has a boat, the dev server a buoy");

  for (const [name, scene, word] of [["Grep", "search", "Sweeping the light…"], ["Edit", "edit", "Shaping the hull…"], ["Write", "write", "Laying planks…"], ["Read", "sail", "Reading the charts…"]]) {
    await o.tool(name);
    check(await o.scene(scene), `${name} plays ${scene}`);
    check((await o.word()) === word, `and says "${word}"`, await o.word());
    await cheap(o, name);
  }
  // A redraw of the row (a gauge moves) restarts nothing.
  const ride = () => page.evaluate(() => { const a = document.querySelector(".chat-view .sea-ride").getAnimations()[0]; return a.startTime; });
  const t0 = await ride();
  await o.send([{ kind: "background", count: 3 }]);
  await o.wait(150);
  check((await ride()) === t0, "a redraw keeps the boat's ride going");

  // A flurry: five calls in under a second, each over as the next begins.
  await page.evaluate(() => {
    window.__scenes = [];
    new MutationObserver((r) => r.forEach(() => window.__scenes.push(document.querySelector(".chat-view .chat-sea").dataset.scene))).observe(document.querySelector(".chat-view .chat-sea"), { attributeFilter: ["data-scene"] });
  });
  for (const t of ["Grep", "Edit", "Read", "Grep", "Bash"]) {
    await o.tool(t);
    await o.wait(150);
  }
  check(await o.scene("run"), "a flurry settles on the last call");
  const seen = await page.evaluate(() => window.__scenes);
  // The call returns and a short thought follows: the work goes on.
  await o.tool("");
  await o.send([{ kind: "thinking_delta", message_id: "t0", index: 0, text: "hm" }]);
  await o.wait(1500);
  await o.send([{ kind: "thinking", message_id: "t0", index: 0, text: "hm" }]);
  await o.tool("Bash");
  await o.wait(3600);
  check((await page.evaluate(() => document.querySelector(".chat-view .chat-sea").dataset.scene)) === "run" && (await page.evaluate(() => window.__scenes)).length === seen.length, "a pause between calls does not end a scene");
  check(seen.length <= 2, "and does not flicker through the rest", seen);

  // A thought, then a card: news cuts in at once.
  await o.tool("");
  await o.send([{ kind: "thinking_delta", message_id: "th", index: 0, text: "hm" }]);
  check(await o.scene("think"), "a thought plots a course");
  await cheap(o, "a thought");
  await o.send([{ kind: "thinking", message_id: "th", index: 0, text: "hm" }, { kind: "permission", request_id: "pp", tool: "Bash", input: { command: "touch x" } }]);
  check(await o.scene("needs", 400), "a card cuts in at once");
  await cheap(o, "a card");
  await o.wait(400);
  const cat = await page.evaluate(() => {
    const up = [...document.querySelectorAll(".pane-cat")].filter((c) => c.dataset.at === "peek" && c.checkVisibility() && !c.closest("[hidden]"));
    const c = document.querySelector(".chat-seabox .pane-cat").getBoundingClientRect();
    const g = document.querySelector(".chat-view .chat-gauges").getBoundingClientRect();
    const said = document.querySelector(".chat-view .chat-lead .chat-sr").textContent;
    return { at: document.querySelector(".chat-seabox .pane-cat").dataset.at, clear: c.right <= g.left, said, up: up.map((x) => x.parentElement.parentElement.className) };
  });
  check(cat.at === "peek" && cat.clear, "the cat peeks beside the gauges, not on them", cat);
  check(cat.said === "Waiting for you", "and the reader hears it waits", cat);
  check(cat.up.length === 1, "one cat", cat);
  await o.send([{ kind: "answered", request_id: "pp", response: { behavior: "allow" } }]);

  await o.end();
  check(await o.scene("port", 400), "the turn's end comes into port");
  await cheap(o, "port");
  check((await o.word()) === "Made port · 1m 12s", "with the time it took", await o.word());
  await o.wait(1750);
  check(await page.evaluate(() => ["up", "air"].includes(document.querySelector(".chat-seabox .pane-cat").dataset.at)), "the cat hops when a long turn lands");
  await page.locator(".chat-view .chat-sea").first().waitFor({ state: "hidden", timeout: 8000 });
  const rest = await page.evaluate(() => ({ word: document.querySelector(".chat-view .chat-words").textContent, moving: document.getAnimations().filter((a) => a.effect?.target?.closest?.(".chat-seabox") && a.playState === "running").length }));
  check(rest.word === "" && rest.moving === 0, "then the row is quiet, and nothing moves", rest);
  const h1 = await o.heights();
  check(h0[1] === h1[1], "the dock kept its height all through", { h0, h1 });

  // Stopped, a turn makes no port.
  await o.send([{ kind: "sent", id: "again", text: "Go on" }]);
  check(await o.scene("sail"), "the next turn sets sail");
  await o.end("interrupted");
  await o.wait(400);
  check(await page.evaluate(() => document.querySelector(".chat-view .chat-sea").hidden), "a stopped turn makes no port");

  // One claude died in has no end of its own: not the last good turn's.
  await o.send([{ kind: "sent", id: "good", text: "Go on" }]);
  await o.scene("sail");
  await o.end();
  check(await o.scene("port", 400), "a turn that completes does");
  await o.send([{ kind: "sent", id: "doomed", text: "And on" }]);
  await o.scene("sail");
  await page.evaluate(() => window.__seamuxDemo.chat.dies());
  await o.wait(400);
  check(await page.evaluate(() => document.querySelector(".chat-view .chat-sea").hidden), "nor does one claude died in, after a good one", await o.word());
  check(!o.errors.length, "no page errors", o.errors);
  await o.browser.close();
}

// ---- the words, on every sky, and clear of the boat ----
async function words() {
  const o = await open();
  const { page } = o;
  const clear = async (what) => {
    await o.wait(1100);
    const r = await page.evaluate(() => {
      const box = (s) => document.querySelector(`.chat-view ${s}`).getBoundingClientRect();
      const ship = document.querySelector(".chat-view .sea-ship");
      const shown = ship.checkVisibility() && getComputedStyle(ship).opacity !== "0";
      return { word: box(".chat-word:not(.gone)").right, gauges: box(".chat-gauges").left, ship: shown ? box(".sea-ride svg").left : null, bow: shown ? box(".sea-ride svg").left + 112 : null };
    });
    check(r.ship === null || (r.word <= r.ship && r.bow <= r.gauges), `${what}: the boat keeps clear of the words and the gauges`, r);
  };
  // The strip's top and both ends are the page's own colour: a bar with edges
  // sits out of line with the Dock's shelf beside it.
  const edgeless = async (what) => {
    const clip = await page.locator(".chat-view .chat-sea").first().boundingBox();
    const png = (await page.screenshot({ clip })).toString("base64");
    const off = await page.evaluate(async (png) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const cv = document.createElement("canvas");
      cv.width = img.width;
      cv.height = img.height;
      const g = cv.getContext("2d");
      const dock = document.querySelector(".chat-view .chat-dock");
      g.fillStyle = getComputedStyle(dock).backgroundColor;
      g.fillRect(0, 0, 1, 1);
      const bg = g.getImageData(0, 0, 1, 1).data;
      g.drawImage(img, 0, 0);
      const most = (x, y, w, h) => g.getImageData(x, y, w, h).data.reduce((m, v, i) => Math.max(m, Math.abs(v - bg[i % 4])), 0);
      return { top: most(0, 0, cv.width, 1), left: most(0, 0, 1, cv.height), right: most(cv.width - 1, 0, 1, cv.height), line: getComputedStyle(dock).borderTopColor };
    }, png);
    check(Math.max(off.top, off.left, off.right) <= 12 && off.line === "rgba(0, 0, 0, 0)", `${what}: the strip has no edge`, off);
  };
  await o.tool("Read");
  for (const width of [2100, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await clear(`reading, ${width} wide`);
    await edgeless(`reading, ${width} wide`);
  }
  await page.setViewportSize({ width: 2100, height: 900 });
  await o.send([{ kind: "status", status: "retrying · attempt 2 of 10" }]);
  check(await o.scene("squall", 600), "a retry is a squall, at once");
  await cheap(o, "a retry");
  await clear("a retry");
  await o.send([{ kind: "status", status: "" }]);
  await o.scene("sail");
  await o.wait(500);

  // The worst pixel behind each text, against the text's own colour.
  const rects = await page.evaluate(() => [".chat-word:not(.gone)", ".chat-gauges"].map((s) => { const r = document.querySelector(`.chat-view ${s}`).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }));
  const worst = [];
  for (const theme of ["dark", "light", "daylight"]) {
    for (const sky of ["dawn", "day", "dusk", "night"]) {
      const inks = await page.evaluate(([theme, sky]) => {
        const root = document.documentElement;
        root.dataset.theme = theme === "dark" ? "dark" : "light";
        if (theme === "daylight") root.dataset.daylight = "";
        else delete root.dataset.daylight;
        document.querySelector(".chat-view .chat-sea").dataset.sky = sky;
        const row = document.querySelector(".chat-view .chat-status");
        row.style.visibility = "";
        const ask = document.createElement("i");
        ask.style.color = "var(--role-attend-t)";
        row.append(ask);
        const c = (e) => getComputedStyle(e).color;
        const out = { words: [c(row.querySelector(".chat-word:not(.gone)")), c(ask)], gauges: [c(row.querySelector(".chat-gauges"))] };
        ask.remove();
        row.style.visibility = "hidden";
        return out;
      }, [theme, sky]);
      for (const [i, colors] of [inks.words, inks.gauges].entries()) {
        const png = (await page.screenshot({ clip: rects[i] })).toString("base64");
        worst.push(...await page.evaluate(async ([png, colors, tag]) => {
          const img = new Image();
          img.src = `data:image/png;base64,${png}`;
          await img.decode();
          const cv = document.createElement("canvas");
          cv.width = img.width;
          cv.height = img.height;
          const g = cv.getContext("2d");
          const lum = (r, g, b) => { const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
          g.fillStyle = colors[0];
          const ink = colors.map((c) => { g.fillStyle = c; g.fillRect(0, 0, 1, 1); return lum(...g.getImageData(0, 0, 1, 1).data); });
          g.drawImage(img, 0, 0);
          const d = g.getImageData(0, 0, cv.width, cv.height).data;
          return ink.map((l, k) => {
            let min = 99;
            for (let p = 0; p < d.length; p += 4) { const b = lum(d[p], d[p + 1], d[p + 2]); min = Math.min(min, (Math.max(l, b) + 0.05) / (Math.min(l, b) + 0.05)); }
            return { at: `${tag}${k ? " waiting" : ""}`, ratio: +min.toFixed(2) };
          });
        }, [png, colors, `${theme} ${sky} ${i ? "gauges" : "words"}`]));
      }
    }
  }
  worst.sort((a, b) => a.ratio - b.ratio);
  check(worst[0].ratio >= 4.5, "the words and the gauges read on every sky in every theme (4.5:1)", worst.filter((w) => w.ratio < 4.5));
  console.log(`     closest: ${worst[0].at} ${worst[0].ratio}:1`);
  check(!o.errors.length, "no page errors", o.errors);
  await o.browser.close();
}

// ---- the quiet look: one small scene beside the word ----
async function quiet() {
  const o = await open();
  const { page } = o;
  const pick = async () => {
    await page.locator(".sheet-chat-more").first().click();
    await page.getByRole("menuitemcheckbox", { name: "Quiet sea" }).click();
    await o.wait(700);
  };
  const look = () => page.evaluate(() => {
    const seen = (e) => !!e && e.checkVisibility({ opacityProperty: true });
    const v = document.querySelector(".chat-view .sea-vig");
    const row = document.querySelector(".chat-view .chat-status").getBoundingClientRect();
    const box = v.getBoundingClientRect();
    const word = document.querySelector(".chat-view .chat-word:not(.gone)")?.getBoundingClientRect();
    const moving = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.target?.closest?.(".chat-seabox"));
    return {
      strip: seen(document.querySelector(".chat-view .sea-ship")), vig: seen(v), gap: word ? Math.round(word.left - box.right) : null, left: box.left - row.left,
      parts: [...v.querySelectorAll(".vig-part, .vig-boat")].filter(seen).map((e) => e.classList[e.classList.length - 1]).sort().join(" "),
      outside: moving.filter((a) => !a.effect.target.closest(".sea-vig, .chat-word")).length, letters: moving.filter((a) => a.effect.target.classList.contains("chat-busy-c")).length,
      scene: document.querySelector(".chat-view .chat-sea").dataset.scene, on: document.querySelector(".sheet-chat-more") === document.activeElement,
    };
  });
  const h0 = await o.heights();
  await pick();
  const q = await look();
  check(q.vig && !q.strip && q.scene === "run" && q.parts === "vig-run", "the menu's Quiet sea shows the turn's scene, small, and no strip", q);
  check(q.left === 0 && q.gap === 10, "beside the word, at the row's start", q);
  check(q.outside === 0 && q.letters === 0, "and nothing moves but the scene", q);
  check(q.on, "the focus is back on the menu's button", q);
  await cheap(o, "quiet, Bash");
  check(JSON.stringify(await o.heights()) === JSON.stringify(h0), "it takes no room of its own", [h0, await o.heights()]);
  for (const [name, scene, parts] of [["Grep", "search", "vig-search"], ["Edit", "edit", "vig-edit"], ["Write", "write", "vig-write"], ["Read", "sail", "vig-boat"]]) {
    await o.tool(name);
    await o.scene(scene);
    await o.wait(600);
    const at = await look();
    check(at.parts === parts, `${name} shows ${parts} alone`, at);
    await cheap(o, `quiet, ${name}`);
  }
  // The next message leaves port: the boat slides off the sand, never jumps.
  await o.end();
  await o.scene("port", 400);
  await o.wait(1700);
  await o.send([{ kind: "sent", id: "next", text: "And the docs." }]);
  const slid = await page.evaluate(() => new Promise((res) => {
    const sea = document.querySelector(".chat-view .chat-sea");
    const boat = document.querySelector(".chat-view .vig-boat");
    const t0 = performance.now();
    const look = () => (sea.dataset.scene === "sail" ? res(boat.getAnimations().some((a) => a.transitionProperty === "transform")) : performance.now() - t0 > 3000 ? res(`no sail: ${sea.dataset.scene}`) : requestAnimationFrame(look));
    look();
  }));
  check(slid === true, "a turn begun in port slides the boat out", slid);
  await page.setViewportSize({ width: 1000, height: 900 });
  await o.wait(300);
  const slim = await page.evaluate(() => { const b = (s) => document.querySelector(`.chat-view ${s}`).getBoundingClientRect(); return { box: b(".chat-seabox").width, vig: b(".sea-vig").width, word: b(".chat-word:not(.gone)").right, gauges: b(".chat-gauges").left }; });
  check((slim.vig > 0) === (slim.box > 370) && slim.word <= slim.gauges, "in a slim pane the word keeps clear of the gauges", slim);
  await page.setViewportSize({ width: 1440, height: 900 });
  await o.wait(300);
  await pick();
  const back = await look();
  check(back.strip && !back.vig && back.scene === "sail", "picked again, the strip is back mid-turn", back);
  await pick();
  await page.reload();
  check(await page.evaluate(() => document.documentElement.dataset.sea === "quiet"), "the choice is kept");
  check(!o.errors.length, "no page errors", o.errors);
  await o.browser.close();
}

// ---- six seconds, then still ----
async function rests(quiet = false) {
  const o = await open({ quiet });
  const { page } = o;
  const how = quiet ? ", quiet" : "";
  const sea = page.locator(".chat-view .chat-sea").first();
  const moving = (within) => page.evaluate((w) => document.getAnimations().filter((a) => a.playState === "running" && a.effect?.target?.closest?.(w)).map((a) => `${a.animationName ?? a.transitionProperty} on ${a.effect.target.className?.baseVal ?? a.effect.target.className}`), within);
  const stills = (on, timeout = 9000) => page.locator(`.chat-view .chat-sea${on ? ".still" : ":not(.still)"}`).first().waitFor({ state: "attached", timeout }).then(() => true, () => false);
  await o.tool("Write");
  check(await o.scene("write"), `a new scene${how}`);
  const t0 = Date.now();
  check((await moving(".chat-seabox")).length > 0, `moves as it comes on${how}`);
  check((await stills(true)) && Date.now() - t0 < 7000, `and holds still about six seconds later${how}`, Date.now() - t0);
  const laid = await page.evaluate((q) => [...document.querySelectorAll(`.chat-view ${q ? "[class*=vig-board]" : ".sea-plank"}`)].map((e) => +getComputedStyle(e).opacity), quiet);
  check(laid.length >= 4 && laid.every((x) => x > 0.95), `with its planks laid${how}`, laid);
  await o.wait(3600);
  check((await moving(".chat-view")).length === 0, `then nothing in the chat moves${how}`, await moving(".chat-view"));
  const looks = await page.evaluate(() => {
    const op = (s, p) => { const e = document.querySelector(`.chat-view ${s}`); return e ? +getComputedStyle(e, p).opacity : null; };
    const ring = (s, p) => { const e = document.querySelector(`.chat-view ${s}`); return e ? getComputedStyle(e, p).outlineStyle : null; };
    return { halo: op(".lane-ring.running .lane-ring-halo"), glow: op(".chat-map-mark.run", "::before"), bead: op(".chat-map-mark.run > i"), dot: ring(".chat-act-dot"), word: document.querySelector(".chat-view .chat-word:not(.gone)").textContent };
  });
  check(looks.halo > 0.3 && looks.glow > 0.8 && looks.bead > 0.9 && looks.dot !== "none" && looks.word === "Laying planks…", `and what runs still shows it${how}`, looks);
  // A new word in the same scene, while it holds still: it must still fade in.
  await o.tool("Read");
  check((await o.scene("sail")) && (await stills(true)), `sailing rests too${how}`);
  await o.tool("");
  await o.send([{ kind: "text_delta", message_id: "tx", index: 0, text: "Well" }]);
  await o.wait(2600);
  const said = await page.evaluate(() => { const w = document.querySelector(".chat-view .chat-word:not(.gone)"); return { word: w.textContent, seen: +getComputedStyle(w).opacity }; });
  check(said.word !== "Reading the charts…" && said.seen === 1, `a new word shows while the strip rests${how}`, said);
  // Away and back: the loops start over, and do not hold their first frame.
  await page.evaluate(() => (document.querySelector(".chat-view").style.display = "none"));
  await o.wait(100);
  await page.evaluate(() => (document.querySelector(".chat-view").style.display = ""));
  check((await stills(false, 1000)) && (await moving(".chat-seabox")).length > 0, `shown again, it moves again${how}`);
  check(await stills(true), `and rests again${how}`);
  await o.tool("Grep");
  check(await o.scene("search", 1500), `at rest, the next scene comes on at once${how}`);
  check((await stills(false, 200)) && (await moving(".chat-seabox")).length > 0, `and moves${how}`, await sea.getAttribute("class"));
  // Another chat in the same scene, in the same view: it gets six seconds too, not no end.
  const swap = await page.evaluate(async () => {
    const { ChatSea } = await import("/chat_sea.ts");
    const sea = new ChatSea();
    document.querySelector(".chat-view .chat-seabox").append(sea.el, sea.lead);
    const state = { running: true, waiting: false, scene: "run", word: "Hauling anchor", mates: 0, buoy: false, ended: null };
    const held = () => sea.el.classList.contains("still");
    sea.update(state);
    await new Promise((r) => setTimeout(r, 3000));
    sea.swapped();
    sea.update(state);
    await new Promise((r) => setTimeout(r, 4500));
    const early = held();
    await new Promise((r) => setTimeout(r, 2200));
    const out = { early, late: held() };
    sea.el.remove();
    sea.lead.remove();
    return out;
  });
  check(!swap.early && swap.late, `a chat swapped in mid-scene moves for its own six seconds${how}`, swap);
  check(!o.errors.length, "no page errors", o.errors);
  await o.browser.close();
}

// ---- reduced motion: each scene a still picture ----
async function still(quiet = false) {
  const o = await open({ still: true, quiet });
  const { page } = o;
  const frozen = async (what) => {
    await o.wait(250);
    const clip = await page.locator(".chat-view .chat-seabox").first().boundingBox();
    const a = await page.screenshot({ clip });
    const n = await page.evaluate(() => document.getAnimations().filter((x) => x.effect?.target?.closest?.(".chat-seabox")).length);
    await o.wait(350);
    const b = await page.screenshot({ clip });
    // Chromium now and then draws the same picture a shade apart; motion would still differ.
    check(n === 0 && (a.equals(b) || b.equals(await page.screenshot({ clip }))), `still${quiet ? ", quiet" : ""}: ${what}`, { animations: n });
  };
  await frozen("run");
  for (const [t, s] of [["Grep", "search"], ["Edit", "edit"], ["Write", "write"], ["Read", "sail"]]) {
    await o.tool(t);
    await o.scene(s);
    await frozen(s);
  }
  await o.tool("");
  await o.send([{ kind: "thinking_delta", message_id: "th", index: 0, text: "hm" }]);
  await o.scene("think");
  await frozen("think");
  await o.end();
  await o.scene("port", 400);
  await o.wait(1700);
  await frozen("port");
  check(!o.errors.length, "no page errors", o.errors);
  await o.browser.close();
}

try {
  const parts = { moving, words, still, "still-quiet": () => still(true), quiet, rests, "rests-quiet": () => rests(true) };
  const only = process.argv.slice(2);
  const r = await Promise.allSettled(Object.entries(parts).filter(([k]) => !only.length || only.includes(k)).map(([, run]) => run()));
  for (const x of r) if (x.status === "rejected") check(false, "ran to its end", String(x.reason?.stack ?? x.reason));
} finally {
  await srv.close?.();
}
console.log(bad ? `sea probe: ${bad} FAILED` : "sea probe: all passed");
process.exit(bad ? 1 : 0);
