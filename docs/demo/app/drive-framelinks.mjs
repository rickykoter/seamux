#!/usr/bin/env node
// crew-board's inject/nav.js in a frame, in WebKit (the app's engine) and
// Chromium: a link to another seamux page (another plan, a review, an ask)
// is handed to the app ({ seamux: "open" }), which opens it as a tab or
// brings its open tab forward, and the frame stays where it is; a link
// within the page (an anchor, a query, the plan's own scenarios) moves in
// the frame; a web link and a link the page handles itself are left alone.
//
//   node docs/demo/app/drive-framelinks.mjs
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pw = createRequire(join(REPO, "docs", "demo", "reel", "package.json"))("playwright-core");
const NAV = readFileSync(join(REPO, "app/crates/crew-board/src/inject/nav.js"), "utf8");
const plan = (title) => `<!doctype html><body><h1>${title}</h1>
<a id="rv" href="/review/rv-1?t=abc">review</a>
<a id="pb" href="/plan/b">plan b</a>
<a id="sc" href="/plan/a/scenarios">scenarios</a>
<a id="hash" href="#inc-2">anchor</a>
<a id="q" href="/plan/a?view=md">query</a>
<a id="ext" href="https://example.com/">web</a>
<a id="own" href="/review/rv-2">handled by the page</a>
<a id="blank" href="/ask/ask-1" target="_blank">ask</a>
<a id="runs" href="/runs/">all runs</a>
<p id="inc-2" style="margin-top:2000px">inc 2</p>
<script>document.getElementById("own").addEventListener("click", e => { e.preventDefault(); document.title = "own"; });</script>
${NAV}</body>`;
const srv = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (p === "/parent") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<!doctype html><body><iframe id="f" src="/plan/a" style="width:800px;height:600px"></iframe>
<script>window.got = []; addEventListener("message", e => {
  // As the side column does: a framed page's first "at" is answered with "tabs".
  if (e.data && e.data.seamux === "at" && e.data.load && !/[?&]quiet/.test(location.search)) e.source.postMessage({ seamux: "tabs" }, e.origin);
  if (e.data && e.data.seamux === "open") window.got.push(e.data);
});</script></body>`);
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(plan(p));
}).listen(0);
const base = `http://127.0.0.1:${srv.address().port}`;
let bad = 0;
const ok = (c, what, got) => { if (!c) bad++; console.log(`${c ? "ok  " : "FAIL"} ${what}${c ? "" : ` :: ${JSON.stringify(got)}`}`); };
for (const engine of ["webkit", "chromium"]) {
  const b = await pw[engine].launch();
  const page = await (await b.newContext()).newPage();
  await page.goto(base + "/parent");
  const f = page.frameLocator("#f");
  await f.locator("#rv").waitFor();
  const frame = () => page.frames().find((x) => x !== page.mainFrame());
  const reset = async () => { await page.evaluate(() => (window.got = [])); };
  const click = async (id, mod) => { await reset(); await f.locator("#" + id).click({ modifiers: mod ? [mod] : [] }); await page.waitForTimeout(300); return { got: await page.evaluate(() => window.got), at: new URL(frame().url()).pathname + new URL(frame().url()).search + new URL(frame().url()).hash }; };
  let r = await click("rv");
  ok(r.got.length === 1 && r.got[0].url === base + "/review/rv-1?t=abc" && r.at === "/plan/a", `${engine}: a review link goes to the app, the plan stays`, r);
  r = await click("pb");
  ok(r.got.length === 1 && r.got[0].url === base + "/plan/b" && r.at === "/plan/a", `${engine}: another plan goes to the app`, r);
  r = await click("blank");
  ok(r.got.length === 1 && r.got[0].url === base + "/ask/ask-1", `${engine}: a target=_blank seamux link goes to the app`, r);
  r = await click("rv", "Meta");
  ok(r.got.length === 1 && r.got[0].meta === true, `${engine}: ⌘ is passed on (the app opens it elsewhere)`, r);
  r = await click("own");
  ok(r.got.length === 0 && r.at === "/plan/a", `${engine}: a link the page handles itself stays the page's`, r);
  r = await click("hash");
  ok(r.got.length === 0 && r.at === "/plan/a#inc-2", `${engine}: an anchor moves in the frame`, r);
  r = await click("q");
  ok(r.got.length === 0 && r.at === "/plan/a?view=md", `${engine}: the same page with a query moves in the frame`, r);
  r = await click("runs");
  ok(r.got.length === 0 && r.at === "/runs/", `${engine}: the runs list (no page id) moves in the frame`, r);
  await page.evaluate(() => (document.getElementById("f").src = "/plan/a"));
  await page.waitForTimeout(500);
  await f.locator("#sc").waitFor();
  r = await click("sc");
  ok(r.got.length === 0 && r.at === "/plan/a/scenarios", `${engine}: the plan's own scenarios move in the frame`, r);
  await page.evaluate(() => (document.getElementById("f").src = "/plan/a"));
  await page.waitForTimeout(500);
  await f.locator("#ext").waitFor();
  await reset();
  await f.locator("#ext").click({ noWaitAfter: true });
  await page.waitForTimeout(300);
  const g = await page.evaluate(() => window.got);
  ok(g.length === 0, `${engine}: a web link is not taken`, g);
  // A parent that never says it opens tabs (the guest page, a share page):
  // a link to another page moves the frame, as before.
  await page.goto(base + "/parent?quiet");
  await f.locator("#rv").waitFor();
  r = await click("rv");
  ok(r.got.length === 0 && r.at === "/review/rv-1?t=abc", `${engine}: under a parent that does not open tabs, a review link moves the frame`, r);
  await b.close();
}
srv.close();
console.log(`drive-framelinks: ${bad ? `${bad} failed` : "all ok"}`);
process.exit(bad ? 1 : 0);
