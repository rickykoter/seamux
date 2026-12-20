// node app/crates/seamux-app/tests/voyage_page_probe.mjs — a voyage's living
// page (voyage_page.html, the page a voyage publishes to claude.ai) in
// headless Chromium with a fake claude.use("db"): every section draws from
// the rows, a row moving redraws live, other people's text stays text and
// only https links are links, and the empty, absent and silent database
// states each say so. No network: the page is a file and the db is fake.
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { launch } from "../../../../docs/demo/app/shoot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = pathToFileURL(join(HERE, "..", "src", "voyage_page.html")).href;
const checks = [];
const ok = (name, cond, detail = "") => checks.push([name, !!cond, detail]);

const EVIL = `<img src=x onerror="window.__pwned=1">`;
const ROWS = {
  "meta/page": { shape: 1, title: `Chat search ${EVIL}`, about: "Find anything in a chat", summary: "Search shipped behind a flag; the layout pick is open.",
    at: new Date(Date.now() - 120000).toISOString(),
    strip: { plans: [{ title: "Add chat search", done: 2, total: 4, phase: "implementing" }], prs: { open: [421], merged: [400] } },
    counts: { decide: 1, settled: 1, review: 2, check: 1 } },
  "meta/activity": { shape: 1, items: [{ at: new Date().toISOString(), text: `Bar position picked: Top ${EVIL}` }] },
  rows: [
    { id: "decision-chart-room-layout", kind: "decision", order: 1, title: "Search layout", purpose: "Pick the layout", options: ["Docked bar", `Overlay ${EVIL}`], threads: 2, url: "javascript:window.__pwned=2" },
    { id: "settled-chart-room-bar", kind: "settled", order: 2, title: "Bar position", picked: "Top", decision: "Top, under the title", url: "https://claude.ai/artifact/chart1" },
    { id: "review-x", kind: "review", order: 3, title: "chat-search · increment 2", open: 1, files: 3, pr: { number: 421, state: "open", url: "https://github.com/o/r/pull/421" } },
    { id: "page-x", kind: "page", order: 4, title: "Search brief", url: "https://claude.ai/artifact/a1" },
    { id: "plan-x", kind: "plan", order: 5, title: "Add chat search", slug: "chat-search", phase: "implementing", done: 2, total: 4, next: "Waypoints",
      scenarios: { pass: 1, total: 2 }, prs: [{ number: 421, state: "open", url: "https://github.com/o/r/pull/421" }],
      proof: [{ label: "PR", url: "https://github.com/o/r/pull/421#user-content-proof-add-chat-search" }, { label: "Jira", url: "data:text/html,hi" }] },
    { id: "quiz-x", kind: "quiz", order: 6, plan: "Add chat search", n: 1, of: 1, prompt: "Where does the bar dock?", options: ["top", "bottom"] },
  ],
};

// The fake runtime: claude.use("db") answers a db whose doc and collection
// snapshots the probe can push again (window.__push).
function fake({ mode, data }) {
  window.VOYAGE_PAGE_WAIT_MS = 600;
  const subs = [];
  const snapDoc = (d) => ({ exists: !!d, data: () => Object.freeze({ ...d }) });
  const snapCol = (list) => ({ docs: list.map((d) => ({ id: d.id, data: () => Object.freeze({ ...d }) })) });
  let state = data;
  const db = {
    doc: (path) => ({ onSnapshot: (cb) => { const f = () => cb(snapDoc(state && state[path])); subs.push(f); setTimeout(f, 20); return () => {}; } }),
    collection: (name) => ({ onSnapshot: (cb) => { const f = () => cb(snapCol((state && state[name]) || [])); subs.push(f); setTimeout(f, 20); return () => {}; } }),
  };
  window.__push = (next) => { state = next; subs.forEach((f) => f()); };
  window.claude = { use: (n) => mode === "null" ? Promise.resolve(null) : mode === "silent" ? new Promise(() => {}) : Promise.resolve(n === "db" ? db : null) };
}

async function open(mode, data) {
  const run = await launch({ dark: false });
  await run.page.addInitScript(fake, { mode, data });
  await run.page.goto(PAGE);
  return run;
}
const text = (p, sel) => p.$eval(sel, (e) => e.textContent).catch(() => "");
const shown = (p, sel) => p.$eval(sel, (e) => !e.hidden && e.offsetParent !== null).catch(() => false);

try {
  // Rows: every section draws, as text.
  {
    const { browser, page, errors } = await open("db", ROWS);
    await page.waitForSelector("#body:not([hidden])", { timeout: 5000 });
    ok("title is text", (await text(page, "#title")).includes("<img"));
    ok("summary shows with its byline", (await text(page, "#summary")).includes("layout pick is open") && (await shown(page, "#summary-by")));
    ok("live chip says synced", /Live · synced 2 min ago/.test(await text(page, "#live")), await text(page, "#live"));
    ok("strip shows plan progress and PRs", /Add chat search/.test(await text(page, "#strip")) && /#421 open/.test(await text(page, "#strip")) && /#400 merged/.test(await text(page, "#strip")));
    ok("decide lists options", (await page.$$eval("#decide .opt", (e) => e.map((x) => x.textContent))).length === 2);
    ok("review lists the review and the page", (await page.$$("#review .item")).length === 2);
    ok("quiz shows its question", (await text(page, "#check")).includes("Where does the bar dock?"));
    ok("plan shows scenarios passing", (await text(page, "#plans")).includes("1 of 2 scenarios passing"));
    ok("settled shows the pick", (await text(page, "#settled")).includes("Picked: Top"));
    ok("activity line", (await text(page, "#activity")).includes("Bar position picked"));
    ok("for-you line", /For you: 1 decision, 2 things to review, 1 question to check/.test(await text(page, "#for-you")), await text(page, "#for-you"));
    const hrefs = await page.$$eval("a", (as) => as.map((a) => a.getAttribute("href")));
    ok("only https links", hrefs.length > 0 && hrefs.every((h) => /^https:\/\//.test(h)), hrefs.join(" "));
    ok("proof link to the PR heading", hrefs.includes("https://github.com/o/r/pull/421#user-content-proof-add-chat-search"));
    ok("links open away from the page", await page.$$eval("a", (as) => as.every((a) => a.target === "_blank" && /noopener/.test(a.rel))));
    ok("no injected element ran", (await page.evaluate(() => window.__pwned)) === undefined && (await page.$$("img")).length === 0);
    // Live: a pick moves the decision to Settled.
    await page.evaluate((r) => {
      const next = structuredClone(r);
      next.rows = next.rows.filter((x) => x.kind !== "decision");
      next.rows.push({ id: "settled-chart-room-layout", kind: "settled", order: 1, title: "Search layout", picked: "Docked bar" });
      window.__push(next);
    }, ROWS);
    await page.waitForFunction(() => document.querySelector("#settled").textContent.includes("Docked bar"), null, { timeout: 3000 }).catch(() => {});
    ok("a pick redraws live", (await text(page, "#settled")).includes("Picked: Docked bar") && (await page.$eval("#decide", (e) => e.hidden)));
    ok("no page errors", errors.length === 0, errors.join("; "));
    await browser.close();
  }
  // Empty database: says nothing has synced.
  {
    const { browser, page } = await open("db", {});
    await page.waitForFunction(() => /Nothing synced yet/.test(document.querySelector("#state").textContent), null, { timeout: 3000 }).catch(() => {});
    ok("empty db says nothing synced", /Nothing synced yet/.test(await text(page, "#state")), await text(page, "#state"));
    ok("empty db hides the sections", !(await shown(page, "#body")));
    await browser.close();
  }
  // No database in this view.
  {
    const { browser, page } = await open("null", null);
    await page.waitForFunction(() => /isn't available/.test(document.querySelector("#state").textContent), null, { timeout: 3000 }).catch(() => {});
    ok("absent db says to open it on claude.ai", /isn't available in this view/.test(await text(page, "#state")), await text(page, "#state"));
    await browser.close();
  }
  // A db that never answers: the wait gives up and says so.
  {
    const { browser, page } = await open("silent", null);
    await page.waitForFunction(() => /hasn't arrived yet/.test(document.querySelector("#state").textContent), null, { timeout: 3000 }).catch(() => {});
    ok("a silent db times out with a line", /hasn't arrived yet/.test(await text(page, "#state")), await text(page, "#state"));
    await browser.close();
  }
  // A newer shape than this page knows.
  {
    const { browser, page } = await open("db", { ...ROWS, "meta/page": { ...ROWS["meta/page"], shape: 99 } });
    await page.waitForFunction(() => /older than the data/.test(document.querySelector("#state").textContent), null, { timeout: 3000 }).catch(() => {});
    ok("a newer shape asks for a republish", /older than the data/.test(await text(page, "#state")));
    await browser.close();
  }
} catch (e) {
  ok("probe ran", false, String(e && e.stack || e));
}

let bad = 0;
for (const [name, pass, detail] of checks) {
  if (!pass) bad++;
  console.log(`${pass ? "ok  " : "FAIL"} ${name}${!pass && detail ? ` — ${detail}` : ""}`);
}
console.log(`${checks.length - bad}/${checks.length} voyage page checks`);
process.exit(bad ? 1 : 0);
