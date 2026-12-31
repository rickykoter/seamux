#!/usr/bin/env node
// Probe the board's render path without a terminal, a browser, or a Dock.
//
//   node board/board_probe.mjs
//
// The render path is the riskiest untested piece: a JS error there produces a *blank
// surface*, not an error message, and the daemon would keep pushing happily into it. So
// the script is pulled out of board.html, run against a minimal DOM stub, and asserted.
// The board's own tools and server run too, on the seamux app's tmux backend with
// a throwaway registry and tmux server (TmuxMachine).
//
// The last check is the important one. `said` can carry raw terminal text read
// from a pane's screen, which means agent output reaches innerHTML. It must be escaped.

import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { createContext, runInContext } from "node:vm";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// The seamux app's tmux panes set these for the session running the probe;
// every case builds its env from process.env, so they go before any does.
for (const k of ["SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "TMUX", "TMUX_PANE"]) delete process.env[k];
// The cases run on the seamux app's tmux backend, but never the person's own:
// TmuxMachine below gives each a registry and a tmux server of its own. The
// probe-wide one, empty unless a case seeds it, stands behind every case that
// sets nothing else, so no case reads or prunes ~/.local/state/seamux.
// XDG_CACHE_HOME is cleared so crew's pane files follow each case's HOME,
// where the board reads them.
delete process.env.XDG_CACHE_HOME;
// Every crew tool here runs as this branch's `seamux <name>`; one seamux does
// not register throws NotPorted.
const crewImpl = await import("../tools/crew_impl.mjs");
const crewTool = (name, args, opts = {}) => {
  const [cmd, ...pre] = crewImpl.argv(name);
  return execFileSync(cmd, [...pre, ...args],
    { encoding: "utf8", ...opts, env: crewImpl.env(opts.env || process.env) });
};
// The argv that runs one board tool, as [cmd, ...args]: the one place this
// probe names crew-board, crew-board-intent, judgments and sprites.
// Through crew_impl, as `seamux <basename>`.
const tool = (name) => crewImpl.argv(name.replace(/\.py$/, ""));
// The env any board tool or the server it starts runs in.
const toolEnv = (base = process.env) => crewImpl.env(base);
const runTool = (name, args, opts = {}) => {
  const [cmd, ...pre] = tool(name);
  return execFileSync(cmd, [...pre, ...args], { encoding: "utf8", ...opts, env: toolEnv(opts.env || process.env) });
};
// crew-board's ranking over a fixture: {plans: {root: plan}, workspaces: [...]}
// in place of deep-plan and the registry; no workspaces is the plans-only path. Returns
// the state, whose rows are rank()'s rows followed by its quiet ones.
const stateFrom = (fx) => {
  const dir = mkdtempSync(join(tmpdir(), "board-probe-fx-"));
  try {
    writeFileSync(join(dir, "fx.json"), JSON.stringify(fx));
    return JSON.parse(runTool("crew-board", ["state", "--json", "--fixture", join(dir, "fx.json")]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
// ---- TmuxMachine: the seamux app's tmux backend as a throwaway machine -----
// The node twin of crew/tools/tmux_fixture.py: a registry under
// <root>/state/seamux/workspaces.json, a real tmux server on that folder's
// own socket with a session seamux-<pane> (running sleep 600) per live pane,
// and a stub ps (CREW_PS) that says what runs on each pane's terminal
// ("claude" in jobs makes it a Claude; the last job is the foreground). The
// root is under /tmp: a unix socket's path has a length limit that macOS's
// own temp folder comes close to. Every server is killed at exit.
const TMUX_BIN = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]
  .concat((process.env.PATH || "").split(":").map((d) => join(d, "tmux")))
  .find((p) => { try { return statSync(p).isFile(); } catch { return false; } }) || "";
const PS_STUB = `#!/usr/bin/env python3
# A stub ps for the board probe's TmuxMachine: answers \`ps -t <tty> -o <fmt>\` from the map.
import json, os, sys
a = sys.argv[1:]
tty = a[a.index("-t") + 1] if "-t" in a else ""
fmt = a[a.index("-o") + 1] if "-o" in a else "comm="
try:
    jobs = json.load(open(os.environ["CREW_PS_MAP"])).get(tty.replace("/dev/", ""), [])
except (OSError, ValueError, KeyError):
    jobs = []
for i, j in enumerate(jobs):
    pid = 100 + i
    fg = i == len(jobs) - 1
    if fmt.replace(" ", "") == "comm=":
        print(j)
    else:
        print(f" {pid} {pid if fg else 1} {pid if fg else 0} {j}")
`;
const MACHINES = [];
class TmuxMachine {
  constructor(tag = "m") {
    if (!TMUX_BIN) throw new Error("the board probe needs tmux on PATH");
    this.root = mkdtempSync(`/tmp/bp-${tag}-`);
    this.state = join(this.root, "state");
    this.dir = join(this.state, "seamux");
    mkdirSync(this.dir, { recursive: true });
    this.sock = join(this.dir, "tmux.sock");
    this.regPath = join(this.dir, "workspaces.json");
    this.ps = join(this.root, "ps-stub");
    this.psMap = join(this.root, "ps-map.json");
    writeFileSync(this.ps, PS_STUB, { mode: 0o755 });
    this._ps = {};
    writeFileSync(this.psMap, "{}");
    this._write({ version: 1, workspaces: [], panes: [] });
    MACHINES.push(this);
  }
  /** What a tool needs to find this machine (and nothing of the person's). */
  env() {
    return { XDG_STATE_HOME: this.state, SEAMUX_BACKEND: "tmux", CREW_PS: this.ps, CREW_PS_MAP: this.psMap };
  }
  registry() {
    try { return JSON.parse(readFileSync(this.regPath, "utf8")); } catch { return { version: 1, workspaces: [], panes: [] }; }
  }
  _write(reg) {
    writeFileSync(this.regPath + ".tmp", JSON.stringify(reg));
    renameSync(this.regPath + ".tmp", this.regPath);
  }
  _t(...args) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k === "TMUX" || k === "TMUX_PANE") delete env[k];
    return execFileSync(TMUX_BIN, ["-S", this.sock, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  }
  /** A workspace record; extra fields (description, pr, ...) go in as given. */
  workspace(id, title = "", cwd = "", extra = {}) {
    const reg = this.registry();
    reg.workspaces = (reg.workspaces || []).filter((w) => w.id !== id)
      .concat([{ id, title, cwd, created: Math.floor(Date.now() / 1000), ...extra }]);
    this._write(reg);
    return id;
  }
  /** A pane in `ws`: a live tmux session seamux-<id> (unless live is false)
   *  and its registry record, with `jobs` on its terminal. */
  pane(id, ws, cwd = "", { jobs = ["zsh"], live = true } = {}) {
    const name = `seamux-${id}`;
    if (live) {
      mkdirSync(cwd || this.root, { recursive: true });
      this._t("new-session", "-d", "-s", name, "-c", cwd || this.root, "-x", "120", "-y", "40",
        "-e", `SEAMUX_WORKSPACE_ID=${ws}`, "-e", `SEAMUX_PANE_ID=${id}`, "-e", "SEAMUX_BACKEND=tmux", "sleep 600");
      this.setJobs(id, jobs);
    }
    const reg = this.registry();
    reg.panes = (reg.panes || []).filter((p) => p.id !== id)
      .concat([{ id, ws, session: name, cwd, created: Math.floor(Date.now() / 1000) }]);
    this._write(reg);
    return id;
  }
  setJobs(id, jobs) {
    const tty = this._t("display-message", "-p", "-t", `=seamux-${id}:`, "#{pane_tty}").trim().replace("/dev/", "");
    this._ps[tty] = jobs;
    writeFileSync(this.psMap, JSON.stringify(this._ps));
  }
  alive(id) {
    try { this._t("has-session", "-t", `=seamux-${id}`); return true; } catch { return false; }
  }
  close() {
    try { this._t("kill-server"); } catch { /* none ran */ }
    rmSync(this.root, { recursive: true, force: true });
  }
}
/** crew's pane file for `pane`, where the board reads it: HOME/.cache/cmux-crew
 *  (its `at` in ms, as crew's hooks write it). */
const paneFile = (home, pane, ws, state, session = "") => {
  const d = join(home, ".cache", "cmux-crew");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `pane-${pane}.json`),
    JSON.stringify({ ws, surface: pane, session, state, at: Date.now() }));
};
process.on("exit", () => { for (const m of MACHINES) m.close(); });
// The probe-wide machine: every case that names no other runs against it.
const MACHINE = new TmuxMachine("all");
Object.assign(process.env, MACHINE.env());

// render.js, not an inline script in the page: the renderer is pushed with each update
// because a page-resident entry point was not reachable, and because a wrong BOARD_HTML
// path once loaded a nonexistent file and the failure was indistinguishable.
const script = readFileSync(join(HERE, "render.js"), "utf8");

const els = {};
const mk = (id) => (els[id] = {
  id, innerHTML: "", textContent: "", className: "", attrs: {},
  getAttribute(k) { return this.attrs[k] ?? null; },
  setAttribute(k, v) { this.attrs[k] = String(v); },
  removeAttribute(k) { delete this.attrs[k]; },
});
["need", "rows", "quiet", "src", "stamp", "cat", "says", "tally", "foldall"].forEach(mk);

// The stub grew a query path because the reorder animation needs one. render.js
// measures each row's offsetTop BEFORE it replaces innerHTML -- that is the only
// moment the old geometry exists -- so `querySelectorAll` here parses whatever is
// currently in els.rows.innerHTML, which at call time is still the PREVIOUS
// render. That makes the stub faithful to the real sequence rather than merely
// non-throwing, and it means the enter/up/down logic is tested, not skipped.
const ANIMS = [];      // every .animate() call render.js makes, in order
const ADDED = [];      // every classList.add() it makes: [id, class]
// Geometry for the tests that need it: each query render.js makes takes the
// next id -> offsetTop map off this queue -- the first is where rows were
// before the push, the second where they are after it. Empty: uniform rows.
const STUB_GEO = [];
function synthRows() {
  const html = els.rows.innerHTML;
  const out = [];
  const geo = STUB_GEO.length ? STUB_GEO.shift() : {};
  const re = /class="row ([^"]*)"\s+data-id="([^"]+)"([^>]*)>/g;
  let m, i = 0;
  while ((m = re.exec(html))) {
    const id = m[2];
    const inCard = (/data-in="([^"]+)"/.exec(m[3]) || [])[1] || null;
    out.push({
      // Rows are uniform-height in the stub; only the ORDER matters to a FLIP.
      offsetTop: id in geo ? geo[id] : i * 50,
      _i: i++,
      getAttribute: (k) => (k === "data-id" ? id : k === "data-in" ? inCard : null),
      classList: { add: (c) => ADDED.push([id, c]) },
      animate: (frames, opts) => { ANIMS.push({ id, frames, opts }); return {}; },
    });
  }
  return out;
}
const sandbox = {
  document: {
    getElementById: (id) => els[id] || mk(id),
    querySelectorAll: (sel) => (/\.row\[data-id\]/.test(sel) ? synthRows() : []),
    // Not reduced: the probe must exercise the motion path, not the bypass.
    defaultView: { matchMedia: () => ({ matches: false }) },
  },
  JSON, Math,
};
sandbox.window = sandbox;
createContext(sandbox);
runInContext(script, sandbox);
const render = sandbox.__boardRender;
if (typeof render !== "function") {
  console.log("  FAIL render.js does not define __boardRender");
  process.exit(1);
}

// The fixture is ALWAYS what the structural assertions below run against.
//
// This used to try live state first and fall back to the fixture "so the probe is
// deterministic on a fresh machine" -- which inverted it. Three of the assertions are
// fixture-specific: they need an `attend` row, a {{subject}} to bold, and a non-zero dial.
// A machine WITH live state guarantees none of those, so the probe failed 3/14 against a
// single idle workspace. Determinism comes from the fixture, not from the absence of work.
const FIXTURE = {
  rows: [
    { id: "a", name: "fixture-attend", kind: "attend", badge: "gate shut",
      said: "{{Inc 2}} needs your go-ahead.", chips: ["go 2", "plan"], frac: 0.25, meta: "1/4",
      cost: 4.2, issue: "#87", issue_url: "https://github.com/x/y/issues/87" },
    { id: "b", name: "fixture-run", kind: "running", badge: "working",
      said: "{{Inc 3}} in progress.", chips: ["diff"], frac: 0.5, meta: "2/4",
      cost: 0.31 },
    { id: "c", name: "fixture-done", kind: "done", badge: "merged",
      said: "Merged.", chips: [], frac: 1, meta: "4/4" },
  ], quiet: "3 quiet", stamp: "00:00:00", src: "fixture",
};
const state = FIXTURE;
render(state);

const out = els.rows.innerHTML;
const checks = [
  ["rows rendered", out.length > 200],
  ["one .row per state row", (out.match(/class="row /g) || []).length === state.rows.length],
  ["attend carries its class", out.includes('class="row attend')],
  ["{{subject}} became <b>", out.includes("<b>") && !out.includes("{{")],
  ["SVG dial present", out.includes('<svg class="dial"')],
  // The ring is too small to read a number in: the arc is the reading, and
  // its tooltip says how far in words, from the row's meta.
  ["dial: no number inside the ring, its tooltip says how far", !/<text/.test(out) &&
    /<svg class="dial"[^>]*><title>1 of 4 increments<\/title>/.test(out) && /<title>2 of 4 increments<\/title>/.test(out)],
  ["header counts need-you", /need(s)? you|all clear/.test(els.need.textContent)],
  ["no undefined leaked", !out.includes("undefined")],
];

// A plan with no increments must show a dot, not a lying 0%.
render({ rows: [{ id: "n", name: "no-increments", kind: "attend", badge: "review",
  said: "x", chips: [], frac: null, meta: "" }], quiet: "" });
checks.push(["null progress renders a dot, not 0%", !/<text/.test(els.rows.innerHTML)]);

// Today's $: a card says it in its header's tooltip, never as a footer fact
// (at rail width it wrapped onto a line of its own), and says nothing when the
// field is missing (the CI/no-ccusage path sends rows without it).
checks.push(["cost is in the card's header tooltip", /title="[^"]*\$4\.20 today/.test(out) && /title="[^"]*\$0\.31 today/.test(out)]);
checks.push(["a card draws no cost fact", !/class="cost/.test(out)]);
// Linked-issue chip: rendered when the collector supplied it (integration
// enabled), absent otherwise — the un-enabled row must show none.
checks.push(["issue chip renders as its own target",
  /class="issue" data-a="issue"[^>]*>#87</.test(out)]);
checks.push(["rows without an issue field show no issue chip",
  (out.match(/class="issue"/g) || []).length === 1]);
checks.push(["a row without cost shows no dollar figure", (out.match(/ today"/g) || []).length === 2]);

// The one that matters: agent output must not become markup.
render({ rows: [{ id: "x", name: "<img src=x onerror=1>", kind: "attend",
  badge: "b", said: "<script>alert(1)</script> {{safe}}", chips: ["<b>c</b>"],
  frac: 0.5, meta: "m" }], quiet: "" });
const esc = els.rows.innerHTML;
checks.push(["agent text escaped, not executed",
  !esc.includes("<img") && !esc.includes("<script>") && esc.includes("&lt;img")]);
// Names land in double-quoted attributes too (title=, data-id=), and git allows a quote
// in a branch name: it must not close the attribute and open a handler.
render({ rows: [{ id: 'q"', name: 'x" onmouseover="alert(1)', kind: "attend", badge: "b",
  said: "", chips: [], frac: 0.5, meta: "m" }], quiet: "" });
const escq = els.rows.innerHTML;
checks.push(["a quote cannot break out of an attribute",
  !escq.includes('" onmouseover=') && escq.includes("x&quot; onmouseover=")]);

// The page must have no script of its own: that dependency is what broke.
const pageHtml = readFileSync(join(HERE, "board.html"), "utf8");
checks.push(["board.html carries no <script>", !pageHtml.includes("<script")]);
checks.push(["board.html has the render targets",
  ["rows", "need", "quiet", "src", "stamp", "cat"].every((id) => pageHtml.includes('id="' + id + '"'))]);
// The cat is static art in the page, and render.js only ever sets its mood class.
// If the sprite's geometry ever migrates into the pushed script, this fails --
// which is the point: render.js is re-sent on every push and the cat never changes.
checks.push(["cat lives in the page, not in the push",
  pageHtml.includes('id="cat"') && !script.includes("<svg id=")]);

// Cross-push memory lives on the DOM, so a success ripple fires once and not every push.
render({ rows: [{ id: "r", name: "r", kind: "running", badge: "b", said: "", chips: [], frac: 0.5, meta: "" }], quiet: "" });
render({ rows: [{ id: "r", name: "r", kind: "done", badge: "b", said: "", chips: [], frac: 1, meta: "" }], quiet: "" });
const rippled = els.rows.innerHTML.includes("ripple");
render({ rows: [{ id: "r", name: "r", kind: "done", badge: "b", said: "", chips: [], frac: 1, meta: "" }], quiet: "" });
const settled = !els.rows.innerHTML.includes("ripple");
checks.push(["success ripples on transition", rippled]);
checks.push(["and not on the next push", settled]);

// --- the facts line, the signals strip, and the identity colour -----------
// These are the Swift row's click targets, restored. The branch one is the whole
// point: it opens the worktree in VS Code, and it spent a while folded into the
// grey meta string where it was neither clickable nor legible.
render({ rows: [{
  id: "f", name: "facts", kind: "wilt", badge: "ci failed", said: "",
  chips: ["diff"], frac: null, meta: "2/4 increments",
  branch: "dev/PROJ-1039-prelim-invoice-dedupe-match-process", dirty: true,
  pr: "#51852", pr_state: "open", color: "#1565C0",
  // A real row always has a workspace ref; without one it also renders .inert,
  // which is correct but not what this block is about.
  ref: "workspace:9", cwd: "/tmp/wt", slug: "",
  signals: [{ t: "✗ CI", c: "#F97066", h: "Open the failing checks", a: "checks" },
            { t: "draft", c: "#859289", h: "The PR is still a draft" },
            { t: "⊙ PROJ-1039", c: "#F5A524", h: "Jira: In Review — open PROJ-1039 in Jira",
              a: "jira", x: "PROJ-1039" },
            { t: "go 5", c: "#F5A524", h: "Authorize increment 5", a: "go", x: "5" }],
}], quiet: "" });
const f = els.rows.innerHTML;
checks.push(["the branch is a click target that opens VS Code",
  /<span class="branch" data-a="code"/.test(f)]);
checks.push(["the branch is clipped from the head, keeping the distinctive tail",
  f.includes("…") && f.includes("prelim-invoice-dedupe-match-process") &&
  !f.includes(">dev/PROJ-1039")]);
checks.push(["the whole branch survives in the tooltip",
  /title="Open this worktree in VS Code — dev\/PROJ-1039-prelim/.test(f)]);
checks.push(["the PR number is its own target", /class="pr open" data-a="pr"/.test(f)]);
checks.push(["uncommitted work is marked", f.includes('class="dirty"')]);

// A worktree with many PRs (rank.rs `prs`): pills in place of the one PR
// chip, each opening the Wake on its group; red only where a check failed.
render({ rows: [{
  id: "m", name: "many", kind: "wilt", badge: "ci failed", said: "Checks are red on #233.", chips: ["prs"], frac: null, meta: "",
  branch: "dev/x", dirty: false, pr: "#231", pr_state: "open", color: "", ref: "workspace:7", cwd: "/tmp/m", slug: "",
  prs: { open: { n: 3, nums: [231, 228, 225], fail: 0, worst: "pass" }, draft: { n: 2, nums: [233, 230], fail: 1, worst: "fail" },
         people: { n: 1, nums: [228], fail: 0, worst: "pass" }, merged: { n: 9, nums: [1, 2, 3, 4, 5, 6, 7, 8, 9], fail: 0, worst: "" },
         closed: { n: 2, nums: [10, 11], fail: 0, worst: "" }, failing: [233], pills: true },
  signals: [],
}], quiet: "" });
const mp = els.rows.innerHTML;
const mFoot = (mp.match(/<div class="foot( one)?">.*?<\/div>/) || [""])[0];
checks.push(["many PRs: pills replace the one PR chip", !/class="pr( open)?" data-a="pr"/.test(mFoot) && /class="prp open"/.test(mFoot)]);
checks.push(["many PRs: open pill counts and shows green when none fail",
  /<span class="prp open" data-a="prs" data-x="open"[^>]*>open 3 <span class="ok">\u2713<\/span><\/span>/.test(mFoot), mFoot]);
checks.push(["many PRs: a draft pill is red with its failing count",
  /<span class="prp draft" data-a="prs" data-x="draft"[^>]*>draft 2 <span class="x">\u27171<\/span><\/span>/.test(mFoot)]);
checks.push(["many PRs: waiting on people is its own amber pill, never red",
  /<span class="prp people" data-a="prs" data-x="people" title="1 waiting on a review or an approval: #228">\u29d7 1<\/span>/.test(mFoot)]);
checks.push(["many PRs: merged is a plain count whose hover names the closed ones",
  /<span class="prp done" data-a="prs" data-x="done" title="9 merged, 2 closed: #1 [^"]*#11">\u00b7 9 merged<\/span>/.test(mFoot)]);
checks.push(["many PRs: the pill's styles are in the page", /\.foot>\.prp\.draft\{border-style:dashed\}/.test(readFileSync(join(HERE, "board.html"), "utf8"))]);
// The mark is a hollow ring drawn by CSS, not a "●" glyph: beside a signal's
// dot it read as two states, and its amber was "needs you"'s. Round 12: the
// ring alone was cryptic, so the footer says the word beside it.
const fFoot0 = (f.match(/<div class="foot( one)?">.*?<\/div>/) || [""])[0];
checks.push(["the uncommitted mark is a ring and the word, with a tooltip, not a dot",
  /<span class="dirty" title="This worktree has changes not yet committed">uncommitted<\/span>/.test(fFoot0) &&
  !fFoot0.includes("\u25cf")]);
// The word is wider than the ring was: a footer carrying it may wrap, rather
// than clip the branch on a one-line footer.
render({ rows: [{ id: "dw", name: "dw", kind: "running", badge: "b", said: "", chips: [], frac: 0.5,
  meta: "1/4 increments", branch: "sam/checkout-flow", dirty: true, ref: "workspace:3" }], quiet: "" });
checks.push(["a footer with uncommitted work wraps rather than clip its branch",
  /<div class="foot"><span class="branch"[^>]*>sam\/checkout-flow<\/span><span class="dirty"/.test(els.rows.innerHTML)]);
// The ring carries the count: a card whose dial shows progress drops it from
// the footer, and the dial's tooltip and the header's still say it.
{
  const dw = els.rows.innerHTML;
  const dwFoot = (dw.match(/<div class="foot( one)?">.*?<\/div>/) || [""])[0];
  checks.push(["a ringed card's footer drops the increments count; the dial and header tooltips keep it",
    !/increments/.test(dwFoot) && /<title>1 of 4 increments<\/title>/.test(dw) &&
    /class="top[^"]*"[^>]*title="[^"]*1\/4 increments/.test(dw), dwFoot]);
}
// The session's task list (crew-sync's todo fact on the app's tmux): under the
// footer's facts on an open card, one line a task, capped with a count.
{
  const todo = [{ text: "Read the spec", state: "completed" }, { text: "Port <the> writer", state: "in-progress" },
    { text: "c", state: "pending" }, { text: "d", state: "pending" }, { text: "e", state: "pending" },
    { text: "f", state: "pending" }, { text: "g", state: "pending" }, { text: "", state: "pending" }];
  render({ rows: [{ id: "td", name: "td", kind: "running", badge: "b", said: "", chips: [], branch: "sam/x",
    ref: "workspace:3", todo }], quiet: "" });
  const td = els.rows.innerHTML;
  checks.push(["an open card lists its session's tasks under the facts: done struck, the one in flight marked, text escaped",
    /<div class="foot"><span class="branch"[^]*<ol class="todo" title="1 of 7 tasks done"><li class="done">Read the spec<\/li><li class="now">Port &lt;the&gt; writer<\/li><li class="wait">c<\/li>/.test(td), td]);
  checks.push(["...six at most, then a count of the rest; an empty task is skipped",
    (td.match(/<li class="(done|now|wait)">/g) || []).length === 6 && /<li class="more">1 more<\/li><\/ol>/.test(td)]);
  render({ rows: [{ id: "tn", name: "tn", kind: "running", badge: "b", said: "", chips: [], branch: "sam/x", ref: "workspace:3", todo: [] }], quiet: "" });
  checks.push(["...and a card with no tasks draws no list", !/class="todo"/.test(els.rows.innerHTML)]);
  checks.push(["the task list's styles are in the page",
    /\.todo>li\.now::before\{/.test(readFileSync(join(HERE, "board.html"), "utf8"))]);
}
render({ rows: [{ id: "hb", name: "hb", kind: "running", badge: "b", said: "", chips: [], frac: 0.5,
  meta: "2/4 increments \u00b7 held 3: waits on api", branch: "sam/x", ref: "workspace:3" }], quiet: "" });
checks.push(["...and keeps the rest of its meta (a parent's hold)",
  /<span class="meta">held 3: waits on api<\/span>/.test(els.rows.innerHTML)]);
checks.push(["a card with a dot for a ring (no progress) keeps the increments count in its footer, after the branch",
  fFoot0.indexOf('class="branch"') < fFoot0.indexOf('class="meta"') && !/class="foot one"/.test(fFoot0)]);
render({ rows: [{ id: "lk", name: "lk", kind: "running", badge: "b", said: "", chips: [], frac: 0.33,
  meta: "1/3 increments", branch: "sam/coupons-api", dirty: true, ref: "workspace:3", cwd: "/tmp/wt",
  signals: [{ t: "\u25cf lookout", c: "#F5A524", h: "A lookout review of this branch is running" },
            { t: "\u2713 approved", c: "#4ADE80", h: "A reviewer approved this PR" }] }], quiet: "" });
{
  const lk = (els.rows.innerHTML.match(/<div class="foot( one)?">.*?<\/div>/) || [""])[0];
  // Round 12: the collector's amber is attend's, and lookout running asks
// nothing of you, so an amber signal wears the link colour (.sig.acc).
checks.push(["a status signal reads as its word in its colour, with no bare dot before it, and amber reads as the link colour",
    /class="sig acc" title="A lookout review[^"]*">lookout<\/span>/.test(lk) &&
    !lk.includes("\u25cf") && />\u2713 approved<\/span>/.test(lk), lk]);
}
checks.push(["branch and PR are no longer buried in meta",
  /<span class="meta">2\/4 increments<\/span>/.test(f)]);
// Actionable signals are buttons in the button row; status signals are text in
// the footer. Both wear the collector's colour, lifted until it reads on a card.
const fChips = (f.match(/<div class="chips">.*?<\/div>/) || [""])[0];
const fFoot = (f.match(/<div class="foot( one)?">.*?<\/div>/) || [""])[0];
checks.push(["an actionable signal is a button, a status signal is footer text",
  /class="chip sig" style="--sg:#[0-9a-f]{6};--sgl:#[0-9a-f]{6}" data-a="checks"/.test(fChips) &&
  /class="sig" style="--sg:#[0-9a-f]{6};--sgl:#[0-9a-f]{6}"[^>]*>draft</.test(fFoot) &&
  !/data-a=/.test(fFoot.replace(/class="(branch|pr[^"]*|issue)" data-a="[^"]+"/g, ""))]);
checks.push(["a signal can carry an argument", /data-a="go" data-x="5"/.test(f)]);
// A linked Jira chip is just a signal wearing the ticket key: actionable,
// state-colored, carrying the key as its argument for the server to resolve.
checks.push(["a jira ticket chip is an actionable, state-colored signal",
  /data-a="jira" data-x="PROJ-1039"/.test(f) && f.includes("⊙ PROJ-1039")]);
// Where you are standing, marked but not reordered.
render({ rows: [
  { id: "h", name: "here", kind: "running", badge: "b", said: "", chips: [], frac: null,
    meta: "", branch: "", dirty: false, pr: "", pr_state: "", color: "#7D6608",
    signals: [], selected: true, ref: "workspace:1", cwd: "/tmp" },
  { id: "t", name: "there", kind: "running", badge: "b", said: "", chips: [], frac: null,
    meta: "", branch: "", dirty: false, pr: "", pr_state: "", color: "#1565C0",
    signals: [], selected: false, ref: "workspace:2", cwd: "/tmp" },
], quiet: "" });
const h = els.rows.innerHTML;
// h is Amber, so its card is also .near (a double ring, intent.js); t is
// Blue, which is not.
checks.push(["the current workspace's card is marked, and an amber-ish colour is .near",
  /class="row running here owned near fl\d" data-id="h"/.test(h) &&
  /class="row running owned fl\d" data-id="t"/.test(h)]);
checks.push(["exactly one card is marked", (h.match(/ here /g) || []).length === 1]);

// Every card folds. Unfolded to start: the tiers that ask something of you.
// Folded, a loud card keeps its first chip, filled, on its header line.
render({ rows: ["attend", "wilt", "running", "done"].map((k) => ({
  id: k, name: k, kind: k, badge: "b", said: "said", chips: ["first", "jump"], frac: null, meta: "", ref: "workspace:1" })),
  quiet: "" });
const fo = els.rows.innerHTML;
checks.push(["fold: waiting and broken cards start unfolded; working and done start folded",
  /class="row attend fd open" data-id="attend" data-k="attend"/.test(fo) && /class="row wilt fd open" data-id="wilt"/.test(fo) &&
  /class="row running fd" data-id="running"/.test(fo) && /class="row done fd" data-id="done"/.test(fo)]);
checks.push(["fold: the header jumps, the caret folds, and the body is what folds away",
  /data-id="running"[^>]*><div class="top jumps" data-a="jump" title="running · Switch to this workspace"><button type="button" class="caret" data-a="fold"[^>]*><\/button>[^]*?<span class="badge">b<\/span><\/div><div class="fold"><p class="said">/.test(fo) &&
  !fo.includes('class="jmp"')]);
// A folded card shows no footer, so its header's tooltip carries the footer's
// facts (branch, progress, spend); the footer itself is inside .fold, in the
// card's flow, never hung over the next row.
{
  render({ rows: [{ id: "hf", name: "hf", kind: "running", badge: "b", said: "s", chips: ["jump"], frac: null,
    meta: "2/4 increments", branch: "dev/hover-facts", cost: 3.5, ref: "workspace:9" },
  { id: "hn", name: "hn", kind: "running", badge: "b", said: "s", chips: [], frac: null, meta: "1/2 increments", branch: "dev/no-ref" }], quiet: "" });
  const hh = els.rows.innerHTML;
  checks.push(["fold: a card's header tooltip names its branch, progress and spend, on a line after the name and the jump",
    hh.includes('<div class="top jumps" data-a="jump" title="hf \u00b7 Switch to this workspace\ndev/hover-facts \u00b7 2/4 increments \u00b7 $3.50 today">') &&
    hh.includes('<div class="top" data-a="fold" title="hn\ndev/no-ref \u00b7 1/2 increments">'), hh.slice(0, 700)]);
  checks.push(["fold: the footer is inside the folding body, in the card's flow, after its said line, with no hover-only class",
    /data-id="hf"[^]*?<div class="fold"><p class="said">[^]*?<div class="foot one">[^]*?<span class="branch"[^]*?<\/div><\/div><\/div>/.test(hh) &&
    !/foot hov/.test(hh)]);
}
// No arrow at the header's end: the header is the jump, and its hover ground says so.
checks.push(["fold: no arrow on the header; its hover lifts its ground instead",
  !/class="go"/.test(fo)]);
checks.push(["fold: a loud card carries its first chip on the header for when it is folded",
  /data-id="wilt"[^]*?<div class="top loud jumps" data-a="jump"[^>]*>[^]*?<span class="chip pri fq"[^>]*>first<\/span><\/div>/.test(fo) &&
  !/data-id="running"[^]*?class="chip pri fq/.test(fo.split('data-id="done"')[0])]);
els.rows.attrs["data-fold"] = JSON.stringify({ running: [1, "running"], attend: [0, "attend"] });
render({ rows: [{ id: "running", name: "r", kind: "running", said: "s", chips: [], ref: "w" },
  { id: "attend", name: "a", kind: "attend", said: "s", chips: [], ref: "w" }], quiet: "" });
checks.push(["fold: a choice made by hand holds across a push, either way",
  /class="row running fd open"/.test(els.rows.innerHTML) && /class="row attend fd"/.test(els.rows.innerHTML)]);
// A choice made by hand outlives a tier change: the card you folded while it
// was running stays folded once it waits on you (its loud chip says so).
els.rows.attrs["data-fold"] = JSON.stringify({ attend: [0, "running"] });
render({ rows: [{ id: "attend", name: "a", kind: "attend", said: "s", chips: ["first"], ref: "w" }], quiet: "" });
checks.push(["fold: a card folded by hand stays folded when it starts waiting on you, its first chip on the header",
  /class="row attend fd" data-id="attend"/.test(els.rows.innerHTML) && /class="chip pri fq"/.test(els.rows.innerHTML)]);
// A page that just loaded (no data-fold yet) reads the browser's copy, and
// every push writes it back: a summon or a server restart loses nothing.
{
  const store = {};
  sandbox.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  store["crew.board.fold"] = JSON.stringify({ running: [1, "running", Date.now()], gone: [0, "attend", Date.now()],
    old: [1, "attend", Date.now() - 8 * 86400000] });
  delete els.rows.attrs["data-fold"];
  render({ rows: [{ id: "running", name: "r", kind: "running", said: "s", chips: [], ref: "w" }], quiet: "" });
  const kept = JSON.parse(store["crew.board.fold"]);
  checks.push(["fold: a freshly loaded page takes its folds from localStorage",
    /class="row running fd open"/.test(els.rows.innerHTML)]);
  checks.push(["fold: an id off the board keeps its choice for a week, then goes",
    "gone" in kept && !("old" in kept) && "running" in kept, JSON.stringify(kept)]);
  // ⌘. visiting a folded card opens it on every push, and never saves it.
  els.rows.attrs["data-fold"] = JSON.stringify({ running: [0, "running", Date.now()] });
  els.rows.attrs["data-peek"] = "running";
  render({ rows: [{ id: "running", name: "r", kind: "running", said: "s", chips: [], ref: "w" }], quiet: "" });
  checks.push(["fold: a card ⌘. is visiting renders open, and its saved choice stays folded",
    /class="row running fd open"/.test(els.rows.innerHTML) && JSON.parse(store["crew.board.fold"]).running[0] === 0]);
  delete els.rows.attrs["data-peek"];
  // Two board pages on one origin (a browser tab and the app's): a choice the
  // other page made later wins here, and this page's older one does not
  // overwrite it in the shared copy.
  els.rows.attrs["data-fold"] = JSON.stringify({ running: [1, "running", Date.now(), 1000] });
  store["crew.board.fold"] = JSON.stringify({ running: [0, "running", Date.now(), 2000] });
  render({ rows: [{ id: "running", name: "r", kind: "running", said: "s", chips: [], ref: "w" }], quiet: "" });
  checks.push(["fold: a newer choice from another board page wins, here and in the shared copy",
    /class="row running fd"/.test(els.rows.innerHTML) && !/class="row running fd open"/.test(els.rows.innerHTML) &&
      JSON.parse(store["crew.board.fold"]).running[0] === 0, store["crew.board.fold"]]);
  delete sandbox.localStorage;
}
els.rows.attrs["data-fold"] = "{}";

// The flag's pattern is the name's hash, the same one the app's flagOf
// (app/ui/tiles.ts) takes, so a worktree flies one flag everywhere.
{
  const hashOf = (n) => { let x = 0; for (let i = 0; i < n.length; i++) x = (x * 31 + n.charCodeAt(i)) % 100003; return x % 4; };
  const tiles = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui", "tiles.ts"), "utf8");
  const names = ["checkout-flow", "coupons-api", "search-index", "docs-copy"];
  render({ rows: names.map((n, i) => ({ id: "f" + i, name: n, kind: "running", said: "", chips: [], color: "#1565C0", ref: "w" + i })), quiet: "" });
  const fr = els.rows.innerHTML;
  checks.push(["a card's flag pattern is its name's hash, as the app's flagOf takes it",
    names.every((n, i) => new RegExp('class="row running owned fl' + hashOf(n) + '[^"]*" data-id="f' + i + '"').test(fr)) &&
    /s = \(s \* 31 \+ name\.charCodeAt\(i\)\) % 100003;\s*return s % 4;/.test(tiles)]);
}
// The board's copy of crew-color's palette and its six safe colours
// (render.js PALETTE, SAFE) holds to color.rs's, so the colour row offers
// what crew-color set takes and strikes what allocation skips.
{
  const rs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "crates", "crew-cli", "src", "color.rs"), "utf8");
  const pal = [...(rs.match(/pub const PALETTE[^=]*= \[([^\]]*)\];/) || ["", ""])[1].matchAll(/\("(\w+)", "(#[0-9A-F]{6})"\)/g)].map((m) => m[1] + m[2]).sort();
  const safe = [...(rs.match(/pub const SAFE[^=]*= \[([^\]]*)\];/) || ["", ""])[1].matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
  const jsPal = [...(script.match(/var PALETTE = \[([\s\S]*?)\];/) || ["", ""])[1].matchAll(/\["(\w+)", "(#[0-9A-F]{6})"\]/g)].map((m) => m[1] + m[2]).sort();
  const jsSafe = [...(script.match(/var SAFE = \{([^}]*)\}/) || ["", ""])[1].matchAll(/(\w+): 1/g)].map((m) => m[1]).sort();
  checks.push(["the board's palette and safe colours are crew-color's",
    pal.length === 16 && JSON.stringify(pal) === JSON.stringify(jsPal) && safe.length > 0 && JSON.stringify(safe) === JSON.stringify(jsSafe),
    JSON.stringify({ pal, jsPal, safe, jsSafe })]);
}
checks.push(["the worktree's Peacock colour rides on the row",
  /class="row wilt owned fl\d( fd open)?"/.test(f) && f.includes('style="--own:#1565C0"')]);

// A row with none of these must not emit empty containers.
render({ rows: [{ id: "b", name: "bare", kind: "running", badge: "", said: "",
  chips: [], frac: null, meta: "", branch: "", dirty: false, pr: "", pr_state: "",
  color: "", signals: [], ref: "workspace:1" }], quiet: "" });
checks.push(["a bare row emits no empty button row, footer or badge",
  !/class="(chips|foot|said|badge)"/.test(els.rows.innerHTML)]);

// --- the tidy card -------------------------------------------------------
// Readability and clickability were the point of the redesign, so both are
// measured here rather than eyeballed: a later palette tweak or a "slightly
// smaller" button fails the probe instead of quietly shipping.
//
// Contrast. Every `color:` in board.html's stylesheet is resolved through the
// :root tokens and measured against every ground a card can sit on. A filled
// button's text is measured against the tier colours instead, which are its
// ground.
const hexRgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const lumOf = (h) => {
  const v = hexRgb(h).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
};
const ratio = (a, b) => { const x = lumOf(a), y = lumOf(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const css = (pageHtml.match(/<style>([\s\S]*?)<\/style>/) || ["", ""])[1].replace(/\/\*[\s\S]*?\*\//g, "");
// The generated block: each sprite's sheet and the sp-* timelines.
const spritesCss = (pageHtml.match(/<style id="sprites">([\s\S]*?)<\/style>/) || ["", ""])[1];
// Every :root block: the palette's (theme/everforest.css, synced in) and the
// board's own names, which are hex or var(--ef-…) pointing into it. Plain
// :root is dark; :root[data-theme="light"] holds what light changes (the
// @media blocks repeat it, and theme_sync.py and the probe below hold the two
// copies to one).
const tokensOf = (blocks) => {
  const hex = {}, ref = {};
  for (const b of blocks) {
    for (const m of b.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)) { hex[m[1]] = m[2]; delete ref[m[1]]; }
    for (const m of b.matchAll(/--([\w-]+):\s*var\(--([\w-]+)\)/g)) { ref[m[1]] = m[2]; delete hex[m[1]]; }
  }
  for (let pass = 0; pass < 4; pass++) for (const [k, v] of Object.entries(ref)) if (hex[v]) hex[k] = hex[v];
  return hex;
};
const darkBlocks = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]);
const lightBlocks = [...css.matchAll(/:root\[data-theme="light"\]\s*\{([^}]*)\}/g)].map((m) => m[1]);
const lightMedia = [...css.matchAll(/:root:not\(\[data-theme="dark"\]\)\s*\{([^}]*)\}/g)].map((m) => m[1]);
const TOK = tokensOf(darkBlocks);
const TOKL = tokensOf(darkBlocks.concat(lightBlocks));
checks.push(["light: the board has a light palette, and its OS-light copy matches its data-theme copy",
  lightBlocks.length >= 2 && lightMedia.length === lightBlocks.length &&
  lightMedia.every((b, i) => b.replace(/\s+/g, "") === lightBlocks[i].replace(/\s+/g, ""))]);
const lows = [];
let measured = 0;
for (const [mode, T] of [["dark", TOK], ["light", TOKL]]) {
  const GROUNDS = ["bg", "bg1", "bg-attend", "bg-kids"].map((k) => T[k]);
  const FILLS = ["pri"].map((k) => T[k]);
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = rule[1].trim();
    if (sel.startsWith(":root") || /^(from|to|\d)/.test(sel)) continue;     // tokens, keyframes
    // The sprite's z's are drawn on the shelf, never on a card ground: they
    // were SVG fill until the sprites became sheets, and are decoration.
    if (/^#cat \.zz$/.test(sel)) continue;
    for (const d of rule[2].matchAll(/(?:^|[;{\s])color:\s*([^;]+)/g)) {
      const v = d[1].trim();
      // A signal's own colour, lifted per mode by render.js: measured below.
      if (/^var\(--sgl?\)$/.test(v)) continue;
      const tok = /^var\(--([\w-]+)\)$/.exec(v);
      const hex = tok ? T[tok[1]] : (/^#[0-9a-fA-F]{6}$/.test(v) ? v : null);
      if (!hex) {
        if (!/^(currentColor|inherit)$/.test(v)) lows.push(`${sel}: ${v} is not a measurable colour`);
        continue;
      }
      measured++;
      for (const g of /\.pri\b/.test(sel) ? FILLS : GROUNDS) {
        const r = ratio(hex, g);
        if (r < 4.5) lows.push(`${mode} ${sel}: ${v} on ${g} is ${r.toFixed(2)}:1`);
      }
    }
  }
}
checks.push([`every text colour reads at 4.5:1 on every ground, dark and light (${measured} measured)`,
  measured > 40 && lows.length === 0]);
if (lows.length) console.log("    " + lows.join("\n    "));
// The rail follows the app's appearance, so nothing in its renderer or page
// may assume a dark ground: each colour that did is a token now. Hex is
// allowed only in a :root token block, the sprites' own pixel art, and the
// worktree and signal colours the collector sends.
{
  const DARK_ONLY = ["#2f3639", "#dfa000", "#323b40", "#374145", "#1e2326", "#171c1f", "#13181c",
    "#8BA3C7", "#F5A524", "#F5F5F7", "#a7c080", "#e67e80", "#7fbbb3", "#5c6a72", "#3a2a2c", "#f2d4d4",
    "#4f585e", "#9da9a0", "#dbbc7f", "rgba(255,255,255", "rgba(0,0,0", "rgba(167,192,128", "rgba(223,160,0",
    "rgba(211,198,170"];
  const rjs = readFileSync(join(HERE, "render.js"), "utf8").replace(/\/\/.*$/gm, "");
  const ijs = readFileSync(join(HERE, "intent.js"), "utf8").replace(/\/\/.*$/gm, "");
  // The page's rules outside :root, and its markup minus the generated sprite sheets.
  const rules = css.replace(/:root[^{]*\{[^}]*\}/g, "");
  const markup = pageHtml.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<!-- SPRITES:BEGIN[\s\S]*?<!-- SPRITES:END -->/, "");
  const hits = [];
  for (const [name, text] of [["render.js", rjs], ["intent.js", ijs], ["board.html rules", rules], ["board.html markup", markup]])
    for (const lit of DARK_ONLY) if (text.toLowerCase().includes(lit.toLowerCase())) hits.push(name + ": " + lit);
  checks.push(["light: render.js, intent.js and board.html carry no dark-only colour literal", hits.length === 0, hits.join(", ")]);
}
// Opacity was how the old board dimmed quiet rows and small costs, and it is
// invisible to the measurement above, so it is not allowed on text at all.
// Round 11. The dial's track is a graphic: it has to be seen on a card in dark
// too (it was 1.1:1), yet stay under every tier's arc.
{
  const arcs = ["attend", "running", "wilt", "done"];
  const trackOk = (T) => ratio(T.track, T.bg1) >= 2.4 && ratio(T.track, T.bg) >= 2.9 &&
    arcs.every((k) => ratio(T[k], T.bg1) > ratio(T.track, T.bg1) && ratio(T[k], T.track) >= 1.5);
  checks.push(["dark: the dial's track reads on a card (about 3:1) and stays under every arc",
    trackOk(TOK), `${ratio(TOK.track, TOK.bg1).toFixed(2)}:1 on a card`]);
  checks.push(["light: the dial's track still sits under every arc",
    arcs.every((k) => ratio(TOKL[k], TOKL.bg1) > ratio(TOKL.track, TOKL.bg1))]);
}
// The board's tiers, words, link and focus are the colour roles, so a
// change to what a state looks like lands in theme/everforest.css alone: a
// name here points at its role in dark and light alike, and no light block
// gives a tier a hex of its own.
{
  const root = darkBlocks.join(";");
  const ROLE_OF = { attend: "attend", running: "working", wilt: "broken", done: "done",
    "attend-t": "attend-t", "running-t": "working-t", "wilt-tx": "broken-t", "done-t": "done-t",
    fg: "text", fg2: "text-quiet", link: "link", focus: "focus", pri: "primary", ink: "on-primary" };
  const off = Object.entries(ROLE_OF).filter(([k, r]) =>
    !new RegExp(`--${k}:\\s*var\\(--role-${r}\\)`).test(root) ||
    lightBlocks.concat(lightMedia).some((b) => new RegExp(`--${k}:`).test(b)) ||
    !TOK[k] || TOK[k] !== TOK["role-" + r] || TOKL[k] !== TOKL["role-" + r]);
  checks.push(["the board's tiers, words, link, focus and button are the colour roles in both modes",
    off.length === 0, off.map(([k]) => k).join(", ")]);
}
// The footer's own colours point into the palette, and the uncommitted mark is
// a neutral, never attend's amber.
{
  const rb = (sel) => { for (const [, x, b] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (x.trim() === sel) return b; return ""; };
  const root = darkBlocks.join(";");
  checks.push(["--pr-open and --dirty are palette tokens, the same names in both modes",
    /--pr-open:\s*var\(--ef-[\w-]+\)/.test(root) && /--dirty:\s*var\(--ef-[\w-]+\)/.test(root) &&
    !lightBlocks.concat(lightMedia).some((b) => /--(pr-open|dirty):/.test(b))]);
  checks.push(["the uncommitted mark is a neutral, not attend's amber, in either mode",
    TOK.dirty && TOK.dirty !== TOK.attend && TOKL.dirty !== TOKL.attend &&
    !["#F5A524", "#dfa000", "#dbbc7f"].includes(TOK.dirty.toLowerCase()) &&
    /border:[^;]*currentColor/.test(rb(".dirty::before")) && /border-radius:50%/.test(rb(".dirty::before"))]);
  checks.push(["the footer's words (signals, increments) are in the sans; the branch stays mono",
    /sans-serif/.test(rb(".foot>.meta,.foot>.sig")) && /monospace/.test(rb(".foot"))]);
  const rawPx = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , b]) =>
    /(?:^|;)font-size:\s*\d/.test(b) || /(?:^|;)font:[^;]*\b\d+(?:\.\d+)?px/.test(b)).map(([, sel]) => sel.trim());
  checks.push(["every font size in board.html is on the --fs-* scale (11px is the floor)",
    rawPx.length === 0, rawPx.join(", ")]);
}
checks.push(["nothing dims text with opacity",
  ![...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, sel, body]) =>
    /(^|;)opacity:\s*\.\d/.test(body) && !/#cat|\.zz|@keyframes|^\s*(\d|from|to)/.test(sel))]);

// The collector's signal colours are the Swift sidebar's. render.js lifts each
// one until it reads on the lightest card; every colour the collector can send
// is pushed through here.
const SIGCOLS = ["#4ADE80", "#60A5FA", "#859289", "#8E8E93", "#A78BFA", "#F5A524", "#F97066"];
render({ rows: [{ id: "s", name: "s", kind: "attend", badge: "b", said: "", chips: ["jump"],
  frac: null, meta: "", ref: "workspace:1",
  signals: SIGCOLS.flatMap((c, i) => [{ t: "a" + i, c, h: "", a: "checks" }, { t: "s" + i, c, h: "" }]
    ).concat([{ t: "bad", c: "red;background:url(x)", h: "", a: "checks" }]) }], quiet: "" });
const sigOut = els.rows.innerHTML;
const liftedPairs = [...sigOut.matchAll(/style="--sg:(#[0-9a-f]{6});--sgl:(#[0-9a-f]{6})"/g)];
const lifted = liftedPairs.map((m) => m[1]), liftedL = liftedPairs.map((m) => m[2]);
const cardsOf = (T) => ["bg", "bg1", "bg-attend", "bg-kids", "bg-hover", "bg-kid-hover"].map((k) => T[k]);
checks.push(["every collector signal colour but amber is lifted to 4.5:1 on a card, dark and light",
  lifted.length === (SIGCOLS.length - 1) * 2 &&
  lifted.every((c) => cardsOf(TOK).every((g) => ratio(c, g) >= 4.5)) &&
  liftedL.every((c) => cardsOf(TOKL).every((g) => ratio(c, g) >= 4.5))]);
checks.push(["...and a bright one comes back unchanged", lifted.includes("#4ade80")]);
// Amber is "needs you" on the board: a signal in it, chip or footer word,
// wears the link colour instead, which is not amber in either mode.
checks.push(["an amber signal is never drawn amber: it wears --link, as a chip and as a footer word",
  (sigOut.match(/class="chip sig acc"/g) || []).length === 1 && (sigOut.match(/class="sig acc"/g) || []).length === 1 &&
  !/F5A524|f5a524/.test(sigOut) && /\.sig\.acc\{color:var\(--link\)\}/.test(css) &&
  TOK.link && TOK.link !== TOK.attend && TOKL.link !== TOKL.attend]);
// ...except one that asks something of you: a plan's "go N", its gated
// "◈ N/M" and "read it →" keep the amber, as "needs you" does.
render({ rows: [{ id: "g", name: "g", kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "",
  signals: [{ t: "go 2", c: "#F5A524", h: "Authorize increment 2", a: "go", x: "2" },
            { t: "read it \u2192", c: "#F5A524", h: "Too long", a: "jump" },
            { t: "\u25c8 1/3", c: "#F5A524", h: "Increments done" },
            { t: "\u25cf CI", c: "#F5A524", h: "Open the running checks", a: "checks" }] }], quiet: "" });
{
  const ga = els.rows.innerHTML;
  checks.push(["an amber signal that asks something of you (go, read it, a gated plan) stays amber; a running CI does not",
    /class="chip sig" style="--sg:[^"]*"[^>]*data-a="go"/.test(ga) && /class="chip sig" style="--sg:[^"]*"[^>]*data-a="jump"/.test(ga) &&
    /class="sig" style="--sg:[^"]*"[^>]*>\u25c8 1\/3</.test(ga) && /class="chip sig acc"[^>]*data-a="checks"/.test(ga), ga.slice(0, 900)]);
}
// The limit pill's colour is a colour, not the signal table (a second var
// AMBER once replaced it with an object: color:[object Object]).
render({ rows: [{ id: "l", name: "l", kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "",
  limited: { error: "rate_limit", window: "five_hour", label: "5h limit", resets_at: Date.now() + 3600e3, next_try: null, tries: 0, usage: false } }], quiet: "" });
checks.push(["the limit pill and its said line wear the attend colour (words in its word twin), never an object",
  /class="badge lim" style="color:var\(--attend-t\);border-color:var\(--attend\)"/.test(els.rows.innerHTML) &&
  /class="lim" style="color:var\(--attend-t\)"/.test(els.rows.innerHTML) &&
  !els.rows.innerHTML.includes("[object"), els.rows.innerHTML.slice(0, 600)]);
checks.push(["a signal colour that is not a hex never reaches a style attribute",
  !sigOut.includes("url(") && /class="chip sig" data-a="checks"[^>]*>bad</.test(sigOut)]);
render({ rows: [{ id: "c", name: "c", kind: "running", badge: "b", said: "", chips: [], frac: null,
  meta: "", ref: "workspace:1", color: "red;background:url(x)" }], quiet: "" });
checks.push(["a worktree colour that is not a hex never reaches a style attribute",
  !els.rows.innerHTML.includes("url(") && !els.rows.innerHTML.includes("owned")]);

// One filled button, and only on a card that needs you: attend, and a broken
// card whose first verb fixes something. A merged card's reclaim and a broken
// card whose first chip is only "jump" are outlined, so nothing competes with
// the needs-you card's button.
const tiers = ["attend", "wilt", "done", "running"].map((kind) => ({
  id: kind, name: kind, kind, badge: "b", said: "", chips: ["first", "second"], frac: 0.5,
  meta: "", ref: "workspace:1" })).concat([
  { id: "merged", name: "merged", kind: "done", badge: "merged", said: "", chips: ["reclaim", "jump"], frac: 1, meta: "", ref: "workspace:2" },
  { id: "stuck", name: "stuck", kind: "wilt", badge: "stuck", said: "", chips: ["jump", "diff"], frac: null, meta: "", ref: "workspace:3" }]);
render({ rows: tiers, quiet: "" });
const pri = els.rows.innerHTML;
const priOf = (id) => {
  const card = pri.split('data-id="' + id + '"')[1].split('<div class="row ')[0];
  return (card.match(/class="chip pri"[^>]*>(\w+)</g) || []).map((m) => m.replace(/.*>/, "").replace("<", ""));
};
checks.push(["attend and a broken card with a fix-it verb fill their first button, and only that one",
  ["attend", "wilt"].every((k) => priOf(k).join() === "first")]);
checks.push(["a working card's and a done card's buttons are all outlined",
  priOf("running").length === 0 && priOf("done").length === 0]);
checks.push(["a merged card's reclaim is outlined, not a second filled button beside jump",
  priOf("merged").length === 0 && /data-id="merged"[^]*?<span class="chip" title="Dry-run[^"]*">reclaim</.test(pri)]);
checks.push(["a broken card whose first chip is only jump fills nothing, folded or open",
  !/chip pri/.test(pri.split('data-id="stuck"')[1] || "chip pri")]);
// Round 12: one primary style across the app. The filled button is the
// primary role, a neutral, with its ink, never the tier's colour: the needs-
// you card spent amber on its tally, ring, badge, frame AND button.
{
  const rb = (sel) => { for (const [, x, b] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (x.trim() === sel) return b; return ""; };
  const ok = (T) => T.pri && T.pri === T["role-primary"] && T.ink === T["role-on-primary"] && ratio(T.ink, T.pri) >= 4.5 &&
    !["attend", "running", "wilt", "done"].some((k) => T[k] === T.pri);
  checks.push(["every filled button is the one neutral primary (--pri, the primary role) with --ink on it, in both modes",
    /background:var\(--pri\)/.test(rb(".chip.pri")) && /border-color:var\(--pri\)/.test(rb(".chip.pri")) &&
    /color:var\(--ink\)/.test(rb(".chip.pri")) && !/var\(--c\)|--attend/.test(rb(".chip.pri")) && ok(TOK) && ok(TOKL),
    `dark ${ratio(TOK.ink, TOK.pri).toFixed(2)}:1, light ${ratio(TOKL.ink, TOKL.pri).toFixed(2)}:1`]);
  checks.push(["...and no rule paints a button in a tier colour or breathes amber round it",
    ![...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, sel, b]) => /\.chip/.test(sel) && /background:var\(--(c|attend|running|wilt|done)\)/.test(b)) &&
    /var\(--pri\)/.test(rb(".row.attend .chip.pri::after")) && !/--attend/.test(rb(".row.attend .chip.pri::after"))]);
  // An endless animation of anything else repaints the page on every frame.
  const frames = (n) => (css.match(new RegExp("@keyframes " + n + "\\{((?:[^{}]*\\{[^}]*\\})*)\\}")) || [])[1] || "";
  // A keyframe's own easing (the dial's stroke) is timing, not a property that moves.
  const moves = (n) => [...new Set([...frames(n).matchAll(/([\w-]+):/g)].map((m) => m[1]).filter((p) => p !== "animation-timing-function"))].join();
  checks.push(["the halo and the working dial move only by opacity and transform, on a layer of their own",
    moves("breathe") === "opacity" && moves("sweep") === "transform" &&
    /will-change:opacity/.test(rb(".row.attend .chip.pri::after")) &&
    /animation:sweep/.test(rb(".row.running>.top>.dial.pending"))]);
}

// A quiet row is one line: dot, name, badge if it has one. No dial, no said,
// no buttons, no footer -- the row is the target.
render({ rows: [
  { id: "q1", name: "q-with", kind: "quiet", badge: "pr open", said: "", chips: ["jump", "pr"],
    frac: 0.3, meta: "1/3 increments", branch: "dev/q", pr: "#9", color: "#7fbbb3", ref: "workspace:1" },
  { id: "q2", name: "q-bare", kind: "quiet", badge: "", said: "", chips: ["jump"], frac: null,
    meta: "", ref: "workspace:2" },
], quiet: "" });
const qo = els.rows.innerHTML;
// Its footer is there, folded: unfolding a quiet row shows its branch and PR.
// One with no footer has nothing to fold, and its line selects it.
checks.push(["a quiet row is one line: no dial, said, or footer until unfolded",
  !/class="(dial|said|feed)/.test(qo) && (qo.match(/class="top jumps"/g) || []).length === 2 &&
  !/<div class="chips">/.test(qo) && !/ open"/.test(qo) &&
  /class="row quiet owned fl\d fd"[^]*<div class="top jumps" data-a="jump"[^>]*><button type="button" class="caret" data-a="fold"[^]*<div class="fold"><div class="foot( one)?"><span class="branch"/.test(qo) &&
  !/class="cost|class="wk/.test((qo.match(/<div class="fold">[^]*?<\/div><\/div>/) || [""])[0]) &&
  /class="row quiet" data-id="q2"[^]*?<div class="top jumps" data-a="jump"/.test(qo) && !qo.split('data-id="q2"')[1].includes("fold")]);
// Its chips stay, as ghosts on that line -- except jump, which the row itself
// does. Buttons say what the badge would, so the badge steps aside for them.
const q1 = qo.split('data-id="q2"')[0];
function q1head(h) { return h.split('<div class="fold">')[0] + '</div><div class="fold">'; }
checks.push(["a quiet row keeps its chips as ghost buttons on its one line",
  /<div class="top[^"]*"[^>]*>.*<span class="chips"><span class="chip"[^>]*>pr<\/span><\/span>/.test(q1) &&
  !/>jump</.test(qo) && !/chip pri/.test(qo)]);
checks.push(["...with the badge only when there are none, and no empty badge",
  !q1.includes('class="badge"') && (qo.match(/class="badge"/g) || []).length === 0]);
render({ rows: [{ id: "q3", name: "q-idle", kind: "quiet", badge: "idle", said: "", chips: ["jump"],
  frac: null, meta: "", ref: "workspace:3" }], quiet: "" });
checks.push(["...and an idle quiet row shows its badge", els.rows.innerHTML.includes('class="badge">idle<')]);
render({ rows: [
  { id: "q4", name: "q-idle-wake", kind: "quiet", badge: "idle", said: "", chips: ["jump", "wake"], frac: null, meta: "", ref: "workspace:4" },
  { id: "q5", name: "q-pr-wake", kind: "quiet", badge: "pr open", said: "", chips: ["jump", "pr", "wake"], frac: null, meta: "", ref: "workspace:5", cost: 2.5 },
  { id: "c6", name: "c-wake", kind: "running", badge: "working", said: "", chips: ["diff", "wake"], frac: null, meta: "", ref: "workspace:6", cost: 4.12, branch: "dev/x" },
  { id: "c7", name: "c-bare", kind: "running", badge: "working", said: "", chips: ["wake"], frac: null, meta: "", ref: "workspace:7" },
  { id: "c8", name: "c-none", kind: "running", badge: "working", said: "", chips: ["diff"], frac: null, meta: "", ref: "workspace:8" },
], quiet: "" });
{
  const h = els.rows.innerHTML;
  const [w4, rest] = h.split('data-id="q5"');
  const [w5, rest2] = rest.split('data-id="c6"');
  const [w6, rest3] = rest2.split('data-id="c7"');
  const [w7, w8] = rest3.split('data-id="c8"');
  // No row draws the Wake: jump, then ⌘E opens it. The collector's "wake" chip
  // is dropped, never shown as a text chip either.
  checks.push(["wake: no row draws a Wake icon or a wake chip, though the collector lists one",
    !h.includes('class="wk"') && !/>wake<\/span>/.test(h) && !/class="chip"[^>]*>wake</.test(h)]);
  checks.push(["wake: an idle quiet row with only the Wake chip still says idle",
    w4.includes('class="badge">idle<')]);
  checks.push(["wake: a card's footer carries no spend; its header tooltip does",
    !/class="end"|class="cost/.test(w6) && /\$4\.12 today/.test(w6)]);
  void w5; void w7; void w8;
}

// A family card holds rows of other tiers, so a tier rule that reaches its
// badge or quiet line through a DESCENDANT selector paints the children too:
// an attend child's badge came out the working parent's teal.
checks.push(["tier rules style a row's own head, never its children's",
  !/\.(attend|running|wilt|done|quiet) \.(badge|top|nm|cost|chips|dial)\b/.test(css)]);

// No edge stripe and no dot: a dot beside the name or the branch read as one
// more state. The worktree colour is a small flag before the name on every
// card it owns (the Dock sweep's one status voice: no wash across the card in
// a status hue); the row you stand in wears the focus ring, the same on every card.
checks.push(["the worktree colour draws no dot, stripe or wash: a flag before the name; the row you stand in wears the focus ring",
  !/class="own"/.test(qo) && !/\.own\{/.test(css) &&
  !/inset\s+\d+px\s+0\s+0\s+0\s+var\(--own\)/.test(css) &&
  !/\.row\.owned,[^{]*\{[^}]*radial-gradient/.test(css) &&
  /\.row\.owned>\.top>\.nm::before[^{]*\{[^}]*background:var\(--own-r\);\s*clip-path:polygon\(/.test(css) &&
  /\.row\.here\{box-shadow:0 0 0 2px var\(--focus\)\}/.test(css)]);
// A workspace that arrives after the first push blooms its colour once; the
// first push marks nothing fresh, nor a family's child or a card the page has
// drawn before, and reduced motion stops the bloom.
checks.push(["a new card blooms its colour once, never on the first push, and never under reduced motion",
  /if \(!first && !seen\[id\] && !el\.getAttribute\("data-in"\)\) el\.classList\.add\("fresh"\)/.test(script) &&
  /\.row\.owned\.fresh::after\{[^}]*animation:bloom/.test(css) &&
  /prefers-reduced-motion:reduce\)\{[\s\S]*\.row\.owned\.fresh::after,[^{]*\{animation:none\}/.test(css)]);
// ...and its wake: the two lines of a boat's wake cross it once, as they do a
// card that turns done, only under motion.
checks.push(["a new or finished card's wake crosses it once, and never under reduced motion",
  /prefers-reduced-motion:no-preference\)\{\s*\.row\.fresh,\.row\.ripple\{isolation:isolate\}/.test(css) &&
  /\.row\.fresh::before,\.row\.ripple::before\{[^}]*animation:wake [^}]* 1 /.test(css) &&
  /prefers-reduced-motion:reduce\)\{[\s\S]*\.row\.fresh::before,\.row\.ripple::before[^{]*\{animation:none\}/.test(css)]);
// The header is the jump with no arrow: its ground lifts on hover.
checks.push(["no arrow on any header, and no rule for one; the hover ground is the cue",
  !/\.go\b/.test(css) && /\.top\.jumps:hover\{background:/.test(css)]);

// Targets. The sizes live in CSS, so the CSS is what is asserted.
const ruleBody = (sel) => {
  for (const [, s, b] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (s.trim() === sel) return b;
  return "";
};
const px = (body, prop) => Number((new RegExp("(?:^|;)" + prop + ":(\\d+(?:\\.\\d+)?)px").exec(body) || [])[1] || 0);
checks.push(["every button is at least 24px tall", px(ruleBody(".chip"), "min-height") >= 24]);
checks.push(["a footer item that runs long ends in an ellipsis, not past the card",
  /text-overflow:ellipsis/.test(ruleBody(".foot>span")) && /max-width:100%/.test(ruleBody(".foot>span"))]);
checks.push(["every footer link is at least 24px tall",
  px(ruleBody(".foot>span"), "min-height") >= 24 && px(ruleBody(".foot>span"), "line-height") >= 24]);
checks.push(["body text is the body size (--fs-3)", /font:var\(--fs-3\)\//.test(ruleBody("body")) && /font-size:var\(--fs-3\)/.test(ruleBody(".said"))]);

// The header: the tally shares the headline's line, and the caption is a
// sentence at full strength, not 9px at half opacity.
checks.push(["the tally folds into the headline's line",
  /<div class="hud">\s*<span id="need">[^<]*<\/span>\s*<span id="tally">/.test(pageHtml)]);
checks.push(["the cat's caption is legible", /font:italic var\(--fs-[1-6]\)/.test(ruleBody("#says"))]);

// --- motion ---------------------------------------------------------------
// Whimsy's rule is that motion means something, so each of these asserts that a
// specific animation happens for a specific reason -- and, just as importantly,
// that it does NOT happen when nothing moved.
const twoRows = (order) => ({
  rows: order.map((id, i) => ({
    id, name: id, kind: id === "hot" ? "attend" : "running", badge: "b",
    said: "", chips: ["go 1"], frac: 0.5, meta: "",
  })), quiet: "",
});

ANIMS.length = 0; ADDED.length = 0;
render(twoRows(["cool", "hot"]));          // first sight of both rows
const entered = ADDED.filter(([, c]) => c === "enter").map(([id]) => id).sort();
checks.push(["a row seen for the first time animates in",
  entered.join(",") === "cool,hot" && ANIMS.length === 2]);

ANIMS.length = 0; ADDED.length = 0;
render(twoRows(["cool", "hot"]));          // identical order
checks.push(["an unchanged order animates nothing", ANIMS.length === 0 && ADDED.length === 0]);

ANIMS.length = 0; ADDED.length = 0;
render(twoRows(["hot", "cool"]));          // swapped
const up = ADDED.filter(([, c]) => c === "up").map(([id]) => id);
const down = ADDED.filter(([, c]) => c === "down").map(([id]) => id);
checks.push(["a reorder slides both rows", ANIMS.length === 2]);
checks.push(["the row that climbed is marked up, the other down",
  up.join() === "hot" && down.join() === "cool"]);
// A FLIP starts the element where it USED to be, or it just teleports.
const hotAnim = ANIMS.find((a) => a.id === "hot");
checks.push(["the climb starts from the old position, not the new one",
  /translateY\(50px\)/.test(JSON.stringify(hotAnim.frames[0])) &&
  /none/.test(JSON.stringify(hotAnim.frames[1]))]);

// The distinction the first version got wrong: a row can move on the PAGE
// without moving in the RANKING. Insert a row at the top and everything below it
// shifts down a slot in pixels while keeping its rank -- those rows should glide,
// and none of them should claim to have climbed.
ANIMS.length = 0; ADDED.length = 0;
render({ rows: ["new", "hot", "cool"].map((id) => ({
  id, name: id, kind: "running", badge: "b", said: "", chips: [], frac: 0.5, meta: "" })),
  quiet: "" });
const shifted = ADDED.filter(([, c]) => c === "up" || c === "down");
checks.push(["a row displaced by an insertion still slides",
  ANIMS.filter((a) => a.id !== "new").length === 2]);
checks.push(["...but is not credited with a climb",
  shifted.filter(([id]) => id !== "new").length === 0]);

// The cat says, in one word, what the board says in fourteen rows.
const moodFor = (kinds) => {
  render({ rows: kinds.map((k, i) => ({ id: "m" + i, name: "m", kind: k, badge: "b",
    said: "", chips: [], frac: null, meta: "" })), quiet: "" });
  // Read the ATTRIBUTE, not a .className property. #cat is an <svg>, where
  // className is a read-only SVGAnimatedString -- the stub happily accepted a
  // .className assignment that the real element silently ignored, so this probe
  // passed while the cat never once changed mood.
  // The mood is the first class; a reaction may follow it (see below).
  return (els.cat.attrs.class || "").split(" ")[0];
};
checks.push(["cat swats when a human is waited on", moodFor(["running", "attend"]) === "swat"]);
checks.push(["cat paces over work in progress", moodFor(["running"]) === "pace"]);
checks.push(["cat paces over a broken build too, as the sidebar's does",
  moodFor(["wilt"]) === "pace"]);
checks.push(["cat naps when the board is clear", moodFor(["quiet"]) === "nap"]);
checks.push(["and it has something to say about each",
  ["off duty", "nothing needs you", "all quiet. nap time.", "zzz", "dreaming of green checks"]
    .includes(els.says.textContent)]);

// Reactions: this push against the last, one at a time, each for one push.
{
  const P = (rows, stamp = "00:00:01") => { render({ rows, quiet: "", stamp }); return els.cat.attrs.class; };
  const Rw = (id, kind, name = id) => ({ id, name, kind, badge: "b", said: "", chips: [], frac: null, meta: "", ref: "w" });
  els.rows.attrs["data-prev"] = "{}";
  delete els.rows.attrs["data-pushed"];
  checks.push(["cat: the first push of a page is not a reaction", P([Rw("a", "attend"), Rw("r", "running")]) === "swat"]);
  checks.push(["cat: nothing changed, no reaction", P([Rw("a", "attend"), Rw("r", "running")]) === "swat"]);
  checks.push(["cat: a row newly needing you perks its ears, and says nothing (the headline and card say it)",
    P([Rw("a", "attend"), Rw("b", "attend", "billing-ledger"), Rw("r", "running")]) === "swat perk" &&
    els.says.textContent === ""]);
  checks.push(["cat: ...for that push only", P([Rw("a", "attend"), Rw("b", "attend"), Rw("r", "running")]) === "swat"]);
  {
    const caps = new Set();
    for (let i = 0; i < 20; i++) {
      P([Rw("a", "attend", "gate-row"), Rw("r", "running")], "14:00:" + String(i).padStart(2, "0"));
      caps.add(els.cat.attrs.class + "|" + els.says.textContent);
    }
    checks.push(["cat: while a row needs you the caption is blank, whatever the push, and the cat still swats",
      [...caps].every((c) => c === "swat|"), JSON.stringify([...caps])]);
  }
  checks.push(["cat: the last thing needing you going away is a stretch",
    P([Rw("r", "running")]) === "pace stretch"]);
  checks.push(["cat: a row turning done is a hop, and it names the row",
    P([Rw("r", "done", "login-copy")]) === "nap hop" && els.says.textContent.includes("login-copy")]);
  P([Rw("a", "attend"), Rw("r", "running")]);
  checks.push(["cat: a hop outranks a stretch when both happen at once",
    P([Rw("r", "done")]) === "nap hop"]);
  // The same reaction two pushes running: the class has to come off and go
  // back on, with a style flush between, or CSS does not replay it.
  const seen = [];
  const realSet = els.cat.setAttribute;
  els.cat.setAttribute = function (k, v) { seen.push(v); return realSet.call(this, k, v); };
  els.cat.getBoundingClientRect = () => { seen.push("flush"); return {}; };
  P([Rw("a", "attend")]);
  seen.length = 0;
  P([Rw("a", "attend"), Rw("b", "attend")]);
  checks.push(["cat: a second perk in a row replays: off, flush, on",
    seen.join() === "swat,flush,swat perk"]);
  els.cat.setAttribute = realSet;
  delete els.cat.getBoundingClientRect;
  // A board that was empty a moment ago has an empty data-prev too; its first
  // waiting row is still news.
  P([]);
  checks.push(["cat: a row needing you right after an empty board still perks",
    P([Rw("z", "attend")]) === "swat perk"]);
  P([Rw("x", "running")]);
  // ---- celebrations ------------------------------------------------------
  const R4 = (id, kind, extra = {}) => ({ id, name: id, kind, badge: "b", said: "", chips: [], frac: null, meta: "", ref: "w", ...extra });
  P([R4("c1", "running")]);
  render({ rows: [R4("c1", "done")], quiet: "", stamp: "1" });
  const conf1 = els.rows.innerHTML;
  checks.push(["confetti: a card that turns done throws a handful of pixel bits",
    /class="row done ripple[^"]*"[^>]*><span class="confetti" aria-hidden="true">(<i style="[^"]+"><\/i>){12}<\/span>/.test(conf1)]);
  els.rows.attrs["data-prev"] = JSON.stringify({ c1: "running" });
  render({ rows: [R4("c1", "done")], quiet: "", stamp: "1" });
  checks.push(["confetti: ...the same handful every time, from the row id", els.rows.innerHTML === conf1]);
  // In the app the card is the way in, so it carries no verb buttons; the page keeps them.
  {
    const A = R4("a1", "attend", { chips: ["jump", "reclaim"], signals: [{ a: "pr", t: "checks failed", c: "wilt", h: "h" }] });
    render({ rows: [A], quiet: "", stamp: "9" });
    const page = els.rows.innerHTML;
    render({ rows: [A], quiet: "", stamp: "9" }, { app: true });
    const app = els.rows.innerHTML;
    render({ rows: [A], quiet: "", stamp: "9" });
    checks.push(["chips: the page's card keeps its buttons; the app's card drops them",
      /class="chip pri"[^>]*>jump</.test(page) && /checks failed/.test(page) && !/class="chip/.test(app), app]);
    checks.push(["chips: in the app the verbs move to the card's ⋯ menu, all but jump (the card is that)",
      /<span class="tkm"><span class="tkh" role="presentation">a1<\/span><span class="tki" role="menuitem" tabindex="0" data-v="reclaim" title="[^"]*">Reclaim<\/span><span class="tki" role="menuitem" tabindex="0" data-a="pr"[^>]*>checks failed<\/span>/.test(app) &&
      /<span class="tk tkv" data-a="tk" role="button" tabindex="0"/.test(app) && !/>jump</.test(app), app]);
    // A plan's raised findings (crew-board raised.rs) are a status signal, so
    // the app's bare card still draws them in its footer.
    const RZ = R4("rz", "running", { signals: [{ t: "⚑ 1 raised", c: "#F5A524", h: "1 finding the agent was unsure of and raised for you" }] });
    render({ rows: [RZ], quiet: "", stamp: "9" }, { app: true });
    const rz = els.rows.innerHTML;
    render({ rows: [RZ], quiet: "", stamp: "9" });
    checks.push(["chips: the raised mark, a status signal, shows on the app's bare card with its tooltip",
      /<span class="sig[^"]*"[^>]* title="1 finding the agent was unsure of and raised for you">⚑ 1 raised<\/span>/.test(rz), rz]);
  }
  render({ rows: [R4("c1", "done")], quiet: "", stamp: "2" });
  checks.push(["confetti: ...and only on the push it turned done", !els.rows.innerHTML.includes("confetti")]);

  const famRows = (k1, k2) => [R4("FP", "running", { family: "F4", famrole: "parent", famkid: false }),
    R4("F1", k1, { family: "F4", famrole: "child", famkid: true }),
    R4("F2", k2, { family: "F4", famrole: "child", famkid: true })];
  render({ rows: famRows("done", "running"), quiet: "" });
  checks.push(["pips: one kitten head per child, in its tier, most urgent first",
    /<span class="pips"><svg class="pip running"[^>]*><title>F2 · b<\/title>[^]*?<\/svg><svg class="pip done"[^>]*><title>F1 · b/.test(els.rows.innerHTML) &&
    (els.rows.innerHTML.match(/class="pip /g) || []).length === 2]);
  checks.push(["family: not complete while a child is still working", !els.rows.innerHTML.includes("famdone")]);
  render({ rows: famRows("done", "done"), quiet: "" });
  const fd = els.rows.innerHTML;
  checks.push(["family: the push its last child turns done, the whole card celebrates",
    /class="row running fam famdone fd"[^>]*data-id="FP"[^>]*><span class="confetti" aria-hidden="true">(<i [^>]+><\/i>){22}/.test(fd)]);
  render({ rows: famRows("done", "done"), quiet: "" });
  checks.push(["family: ...once", !els.rows.innerHTML.includes("famdone")]);
  render({ rows: [R4("S1", "done", { family: "S", famrole: "child", famkid: true, famlabel: "S" }),
    R4("S2", "done", { family: "S", famrole: "child", famkid: true })], quiet: "" });
  checks.push(["family: a shell whose children are all done says so",
    els.rows.innerHTML.includes('<span class="badge roll done">all 2 done</span>')]);

  // A big family: five pips, then a count, so the name keeps its room.
  render({ rows: [R4("BP", "running", { family: "B", famrole: "parent", famkid: false }),
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => R4("B" + i, i === 6 ? "attend" : "quiet", { family: "B", famrole: "child", famkid: true }))], quiet: "" });
  checks.push(["pips: a big family shows five, the most urgent among them, then +N",
    (els.rows.innerHTML.match(/class="pip /g) || []).length === 5 &&
    /<span class="pips"><svg class="pip attend"/.test(els.rows.innerHTML) &&
    els.rows.innerHTML.includes('<span class="pipmore">+3</span>')]);
  // A limit's pill holds the badge slot: the pips beside it only cut the
  // name, so they step off that header and its tooltip names the children.
  {
    const limF = { error: "rate_limit", window: "five_hour", label: "5h limit", resets_at: Date.now() + 3600e3, next_try: null, tries: 0, usage: false };
    render({ rows: [R4("LP", "attend", { family: "L", famrole: "parent", famkid: false, limited: limF, armed: false }),
      R4("L1", "running", { family: "L", famrole: "child", famkid: true, badge: "working" })], quiet: "" });
    const lh = els.rows.innerHTML, head = lh.slice(lh.indexOf('data-id="LP"'), lh.indexOf('<div class="fold">'));
    checks.push(["pips: a family card whose slot holds a limit's pill draws no pips; its header tooltip names the children",
      /class="badge lim"/.test(head) && !/class="pips"/.test(head) && /<div class="top[^"]*"[^>]*title="LP[^"]*\nplans: L1 · working"/.test(head), head.slice(0, 700)]);
    render({ rows: [R4("LP", "running", { family: "L", famrole: "parent", famkid: false, limited: limF, armed: false }),
      R4("L1", "attend", { family: "L", famrole: "child", famkid: true })], quiet: "" });
    const rh = els.rows.innerHTML;
    checks.push(["pips: ...but a rollup in the slot keeps them, and no limit line in the tooltip",
      /<span class="pips">/.test(rh) && /class="badge roll attend" title="L1 needs you">L1 needs you</.test(rh) && !/plans: /.test(rh)]);
  }
  checks.push(["family: a card that climbs on the push it turns done keeps its ring",
    /\.row\.up\.ripple\{animation:ripple/.test(css) && /\.row\.up\.famdone\{animation:famdone/.test(css) &&
    css.indexOf(".row.up.ripple{") > css.indexOf(".row.up{")]);

  // ---- the sky ------------------------------------------------------------
  // The context's own Date is shadowed for one render by a sandbox property,
  // then the property goes and the builtin is back.
  const skyAt = (h) => {
    sandbox.Date = class extends Date { getHours() { return h; } };
    render({ rows: [], quiet: "" });
    delete sandbox.Date;
    return els.shelf.attrs["data-sky"];
  };
  delete (els.shelf || mk("shelf")).attrs["data-sky"];
  const firstSky = skyAt(6);
  checks.push(["sky: a page's first push shows its sky at once", els.shelf.attrs["data-sky-first"] === "1"]);
  checks.push(["sky: dawn, day, dusk and night follow the local hour",
    firstSky === "dawn" && skyAt(12) === "day" && skyAt(19) === "dusk" && skyAt(23) === "night" &&
    skyAt(3) === "night" && skyAt(5) === "dawn" && skyAt(8) === "day" && skyAt(21) === "night"]);
  checks.push(["sky: ...and fades between them after that", !("data-sky-first" in els.shelf.attrs)]);
  checks.push(["sky: every sky keeps the shelf's bottom edge",
    /#shelf \.sky\{[^}]*box-shadow:inset 0 -1px 0 0 var\(--shelf-edge\)/.test(css)]);
  checks.push(["sky: every hour's layer is in the page and is shown by its data-sky",
    ["dawn", "day", "dusk", "night"].every((k) => pageHtml.includes('<div class="sky ' + k + '">') &&
      css.includes("#shelf[data-sky=" + k + "] .sky." + k))]);

  // ---- the nap, idling ------------------------------------------------------
  // One timeline for all of it: a peek and a flick on cycles of their own
  // drifted into each other and drew two poses at once. So the nap's breath,
  // its peeks and its flick are one generated keyframes rule, sp-nap, on one
  // element; a frame can only be one frame.
  {
    const kf = (name) => (new RegExp("@keyframes " + name + "\\{([\\s\\S]*?)\\}\\}").exec(spritesCss) || ["", ""])[1];
    const frameAt = (k) => (k === 0 ? "0 0" : "-" + k * 48 + "px 0");
    const nap = kf("sp-nap");
    checks.push(["nap: breathes, peeks and flicks on one long timeline",
      /#cat\.nap \.body\{animation:sp-nap (\d+)s steps\(1,end\) infinite\}/.test(css) && +RegExp.$1 >= 30 &&
      [3, 4, 5, 6].every((k) => nap.includes("background-position:" + frameAt(k)))]);
    checks.push(["pace: walks in bursts, its four walk frames then a sit, on one timeline",
      [7, 8, 9, 10, 0].every((k) => kf("sp-pace").includes("background-position:" + frameAt(k))) &&
      /#cat\.pace\{animation:sp-travel 60s/.test(css) && /#cat\.pace \.body\{animation:sp-pace 10s/.test(css)]);
  }

  P([Rw("x", "running")]);
  checks.push(["cat: a $ in a row's name reaches the caption as written",
    P([Rw("x", "done", "fix-$&-and-$$")]) === "nap hop" && els.says.textContent.includes("fix-$&-and-$$")]);

  // The caption: still within a push, moving across pushes, naming the top row.
  const said = (stamp, rows) => { render({ rows, quiet: "", stamp }); return els.says.textContent; };
  const busy = [Rw("w", "running", "search-index")];
  const lines = new Set();
  for (let i = 0; i < 40; i++) lines.add(said("12:00:" + String(i).padStart(2, "0"), busy));
  checks.push(["cat: the caption rotates across pushes", lines.size >= 3]);
  checks.push(["cat: ...holds still for the same push", said("12:00:07", busy) === said("12:00:07", busy)]);
  checks.push(["cat: ...and can name the row it is watching",
    [...lines].some((l) => l.includes("search-index"))]);
  const idle = new Set();
  for (let i = 0; i < 40; i++) idle.add(said("13:00:" + String(i).padStart(2, "0"), [Rw("q", "quiet")]));
  checks.push(["cat: a line about a row is never used with no row to name",
    ![...idle].some((l) => /^\s|\s$|  |\{top\}/.test(l))]);
  els.rows.attrs["data-prev"] = "{}";
}

// The fold-all button: "Collapse all" while a card is open, "Expand all"
// while cards fold but none is open, and hidden when no card folds.
{
  els.rows.attrs["data-fold"] = "{}";
  render({ rows: [{ id: "o", name: "o", kind: "attend", badge: "asked you", said: "Which env?", chips: [], frac: null, meta: "" }], quiet: "" });
  const collapse = els.foldall.hidden === false && els.foldall.attrs["data-mode"] === "collapse";
  render({ rows: [{ id: "f", name: "f", kind: "running", badge: "working", said: "Reading the route.", chips: [], frac: null, meta: "" }], quiet: "" });
  const expand = els.foldall.hidden === false && els.foldall.attrs["data-mode"] === "expand";
  render({ rows: [{ id: "w", name: "w", kind: "running", badge: "working", said: "", chips: [], frac: null, meta: "" }], quiet: "" });
  checks.push(["fold all: collapse while a card is open, expand while cards fold but none is open, hidden when none folds",
    collapse && expand && els.foldall.hidden === true]);
  const intent = readFileSync(join(HERE, "intent.js"), "utf8"), page = readFileSync(join(HERE, "board.html"), "utf8");
  checks.push(["fold all: the header carries both words; a click folds every open card, or opens every top-level one, as remembered choices",
    page.includes('<button type="button" id="foldall" data-mode="collapse" hidden><span class="fa-c">Collapse all</span><span class="fa-e">Expand all</span></button>') &&
    /var open = host\.querySelectorAll\("\.row\.fd\.open"\);\s*for \(var i = 0; i < open\.length; i\+\+\) foldNow\(open\[i\]/.test(intent) &&
    /if \(!open\.length\) \{\s*var shut = host\.querySelectorAll\("\.row\.fd:not\(\.open\):not\(\.kid\)"\)/.test(intent) &&
    /function showFoldAll\(\) \{[\s\S]*?\.row\.fd\.open/.test(intent)]);
}

// The tally counts every tier, in the ranking's own order, and says nothing about
// the tiers that are empty.
render({ rows: [
  { id: "a", name: "a", kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "" },
  { id: "b", name: "b", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "" },
  { id: "c", name: "c", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "" },
  { id: "d", name: "d", kind: "quiet", badge: "b", said: "", chips: [], frac: null, meta: "" },
], quiet: "" });
const tal = els.tally.innerHTML;
// Attend is the headline's number and quiet is the divider's, so the tally
// that shares the headline's line counts neither.
checks.push(["the tally counts the tiers between the headline and the divider",
  /class="tl wilt"><b>2<\/b> broken/.test(tal) && !/need you|quiet/.test(tal)]);
checks.push(["...omits the empty ones", !tal.includes("working") && !tal.includes("done")]);
render({ rows: [
  { id: "d", name: "d", kind: "done", badge: "merged", said: "", chips: [], frac: 1, meta: "" },
  { id: "d2", name: "d2", kind: "done", badge: "plan done", said: "", chips: [], frac: 1, meta: "" },
  { id: "r", name: "r", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "" },
  { id: "w", name: "w", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "" },
], quiet: "" });
const tal2 = els.tally.innerHTML;
checks.push(["...in the ranking's order",
  tal2.indexOf("broken") < tal2.indexOf("working") && tal2.indexOf("working") < tal2.indexOf("done")]);
checks.push(["...and done rows with different badges are counted as done", /<b>2<\/b> done</.test(tal2), tal2]);
render({ rows: [
  { id: "d", name: "d", kind: "done", badge: "merged", said: "", chips: [], frac: 1, meta: "" },
  { id: "d2", name: "d2", kind: "done", badge: "merged", said: "", chips: [], frac: 1, meta: "" },
], quiet: "" });
checks.push(["...but when every done row wears one badge, the tally says it (2 merged)",
  /class="tl done"><b>2<\/b> merged</.test(els.tally.innerHTML) && !/ done</.test(els.tally.innerHTML), els.tally.innerHTML]);
// The headline already says "needs you": a row's "asked you" badge reads as its reason.
// The headline says "needs you", and so does every attend card's badge: one
// word for one state. Why it needs you opens its said line, unless the line
// already says it. Every other tier keeps its reason on the badge.
render({ rows: [{ id: "q", name: "q", kind: "attend", badge: "asked you", said: "", chips: [], frac: null, meta: "" }], quiet: "" });
checks.push(["an attend row's badge reads 'needs you', the headline's words, with no said line it says 'Question'",
  /<span class="badge">needs you<\/span>/.test(els.rows.innerHTML) && !/>asked you<|>question</.test(els.rows.innerHTML) &&
  /<p class="said"><span class="rsn">Question<\/span><\/p>/.test(els.rows.innerHTML), els.rows.innerHTML]);
render({ rows: [
  { id: "a", name: "a", kind: "attend", badge: "asked you", said: "Waiting on an answer.", chips: [], frac: null, meta: "" },
  { id: "g", name: "g", kind: "attend", badge: "gate shut", said: "{{Wire it}} needs your go-ahead.", chips: [], frac: null, meta: "" },
  { id: "v", name: "v", kind: "attend", badge: "needs a value", said: "{{Increment 2's check `qa` asks: Which env?}}", chips: [], frac: null, meta: "" },
  { id: "rv", name: "rv", kind: "attend", badge: "review", said: "{{Alignment check not taken.}} 4 increments are locked.", chips: [], frac: null, meta: "" },
  { id: "q2", name: "q2", kind: "attend", badge: "asked you", said: "Question from Claude: which env?", chips: [], frac: null, meta: "" },
  { id: "c", name: "c", kind: "wilt", badge: "ci failed", said: "Checks are red.", chips: [], frac: null, meta: "" },
  { id: "w", name: "w", kind: "running", badge: "working", said: "On it.", chips: [], frac: null, meta: "" },
], quiet: "" });
{
  const h = els.rows.innerHTML;
  const cut = (id) => { const i = h.indexOf('data-id="' + id + '"'), j = h.indexOf('<div class="row ', i + 1); return h.slice(i, j > 0 ? j : undefined); };
  checks.push(["an attend card's reason opens its said line (Question:, Gate shut:, Needs a value:, Review:), and none where the line starts with it",
    /<p class="said"><span class="rsn">Question:<\/span> Waiting on an answer\.<\/p>/.test(cut("a")) &&
    /<p class="said"><span class="rsn">Gate shut:<\/span> <b>Wire it<\/b> needs your go-ahead\.<\/p>/.test(cut("g")) &&
    /<span class="rsn">Needs a value:<\/span>/.test(cut("v")) && /<span class="rsn">Review:<\/span>/.test(cut("rv")) &&
    !/rsn/.test(cut("q2")) &&
    ["a", "g", "v", "rv", "q2"].every((id) => /<span class="badge">needs you<\/span>/.test(cut(id))), h.slice(0, 1200)]);
  checks.push(["other tiers keep their reason on the badge, and no reason in their said line",
    /<span class="badge">ci failed<\/span>/.test(cut("c")) && /<span class="badge">working<\/span>/.test(cut("w")) &&
    !/rsn/.test(cut("c") + cut("w"))]);
}
// Round 12: it counts the cards you see. A family's child sits folded in its
// parent's card, so "2 working" over one working card was a miscount; the
// child is named in the tooltip instead.
render({ rows: [
  { id: "P", name: "coupons-api", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "", family: "F", famrole: "parent", famkid: false },
  { id: "K", name: "coupons-ui", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "", family: "F", famrole: "child", famkid: true },
  { id: "X", name: "x", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "" },
], quiet: "" });
checks.push(["the tally counts top-level cards, with a family's children in its tooltip",
  /class="tl running" title="1 more working inside coupons-api"><b>1<\/b> working</.test(els.tally.innerHTML) &&
  /class="tl wilt"><b>1<\/b> broken</.test(els.tally.innerHTML), els.tally.innerHTML]);
render({ rows: [
  { id: "P", name: "auth-api", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "", family: "F", famrole: "parent", famkid: false },
  { id: "K", name: "auth-ui", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "", family: "F", famrole: "child", famkid: true },
], quiet: "" });
checks.push(["...and a tier only a child wears still shows, at the child's count, saying where",
  /class="tl wilt" title="broken inside auth-api"><b>1<\/b> broken</.test(els.tally.innerHTML) &&
  /class="tl running"><b>1<\/b> working</.test(els.tally.innerHTML), els.tally.innerHTML]);
render({ rows: [], quiet: "" });
checks.push(["...and disappears when there is nothing", els.tally.innerHTML === ""]);
// The headline counts one tier, so it must not speak for the others.
render({ rows: [
  { id: "w", name: "w", kind: "wilt", badge: "b", said: "", chips: [], frac: null, meta: "" },
], quiet: "" });
checks.push(["the headline never says all-clear over a broken board",
  !/all clear/i.test(els.need.textContent) && /nothing needs you/i.test(els.need.textContent)]);

// The sprites are generated from crew/board/sprites/*.json, into this page and
// into the app's sprites.gen.ts: both must be what the JSON says.
checks.push(["the sprites are in sync with their JSON (seamux sprites --check)",
  (() => { try { runTool("sprites", ["--check"], { encoding: "utf8" }); return true; } catch { return false; } })()]);
{
  // Every reaction plays after the mood's own timeline, in every mood, so it
  // wins while it runs and the mood is back when it ends.
  const MOODS = { nap: "sp-nap 48s", pace: "sp-pace 10s", swat: "sp-swat 6s" };
  const RX = { hop: "sp-hop 1.6s", perk: "sp-perk 1.2s", stretch: "sp-stretch 2.4s" };
  checks.push(["every reaction plays once after the mood's timeline, in every mood",
    Object.entries(MOODS).every(([m, mt]) => Object.entries(RX).every(([r, rt]) =>
      css.includes("#cat." + m + "." + r + " .body{animation:" + mt + " steps(1,end) infinite," + rt + " steps(1,end) 1}"))) &&
    /#cat\.hop \.heart\{animation:heart/.test(css)]);
  // Reduced motion stops EVERYTHING, and names each rule by its OWN selector. A
  // broader selector loses on specificity: the mood's frames stayed hidden for
  // a reaction's length while the reaction's poses were stopped, and the cat
  // vanished. So every selector of every rule that starts an animation has to
  // appear, verbatim, in the reduce block's animation:none list. One
  // exception: the reply window's bar, which is not decoration -- it is the
  // only thing on the page that says how long is left to answer.
  const reduce = (css.match(/@media \(prefers-reduced-motion:reduce\)\{([\s\S]*?)\}\s*\}/) || ["", ""])[1];
  const stopped = new Set(((reduce.match(/([^{}]+)\{animation:none\}/) || ["", ""])[1]).split(",").map((x) => x.trim()));
  const outside = css.replace(/@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\}\s*\}/, "");
  const rxSels = [];
  for (const [, sel, body] of outside.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/(^|;)\s*animation(-name)?\s*:/.test(body) || /animation:\s*none/.test(body) ||
        /^@keyframes|^\d|^from|^to/.test(sel.trim())) continue;
    for (const one of sel.split(",").map((x) => x.trim())) {
      if (one !== ".feedbar") rxSels.push(one);
    }
  }
  const missing = rxSels.filter((x) => !stopped.has(x));
  checks.push([`reduced motion stops every animation by its own selector (${rxSels.length})`,
    rxSels.length >= 25 && missing.length === 0]);
  checks.push(["...and, stopped, each mood holds its resting frame instead of vanishing",
    /#cat \.body\{background-position:-144px 0\}/.test(css) && /#cat\.pace \.body\{background-position:-336px 0\}/.test(css) &&
    /#cat\.swat \.body\{background-position:-528px 0\}/.test(css)]);
  checks.push(["...and the sky changes without fading", /#shelf \.sky,#shelf \.orb\{transition:none\b/.test(reduce)]);
  if (missing.length) console.log("    not stopped: " + missing.join(" | "));
}
// Round 12: a square amber sun read as one more status dot beside "needs
// you". The sun is round and pale, its colours far from attend's amber.
{
  const orbRule = (css.match(/(?:^|\})\s*\.orb\{([^}]*)\}/) || ["", ""])[1];
  const hue = (h) => { const [r, g, b] = hexRgb(h).map((x) => x / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (!d) return { h: 0, s: 0 };
    const hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: (hh * 60 + 360) % 360, s: d }; };   // s is chroma: a pale tint has little
  const notAmber = (T) => ["orb-dawn", "orb-day", "orb-dusk"].every((k) => {
    const o = hue(T[k]), a = hue(T.attend);
    return T[k] !== T.attend && (o.s < 0.35 || Math.abs(o.h - a.h) > 25) && o.s < a.s / 2; });
  checks.push(["the sun is a round, soft disc, never attend's amber, dark and light",
    /border-radius:50%/.test(orbRule) && notAmber(TOK) && notAmber(TOKL) &&
    /#shelf\[data-sky=day\] \.orb\{[^}]*box-shadow/.test(css)]);
}

// Every sprite in crew/board/sprites has its sheet in the page; the tuxedo's is
// the unqualified rule, so a board no app has told shows it. The seven data:
// sheets are most of the page's weight, so they have a budget: about 23 KB a
// sprite, with room for one more.
{
  const ids = readdirSync(join(HERE, "sprites")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
  checks.push(["every sprite has its sheet in the page, and the tuxedo is the default",
    ids.length >= 5 && ids.includes("tuxedo") && spritesCss.includes("#cat .body,#cat .heart{background-image:url(") &&
    ids.filter((i) => i !== "tuxedo").every((i) => spritesCss.includes("#cat[data-sprite=" + i + "] .body"))]);
  checks.push(["the sprite sheets stay under 200 KB", spritesCss.length < 200_000, String(spritesCss.length)]);
}

// An indeterminate dial is the only one allowed to spin; one with a number is not.
render({ rows: [{ id: "p", name: "p", kind: "running", badge: "b", said: "",
  chips: [], frac: null, meta: "" }], quiet: "" });
checks.push(["a dial with no number is marked pending", els.rows.innerHTML.includes('class="dial pending"')]);
render({ rows: [{ id: "p", name: "p", kind: "running", badge: "b", said: "",
  chips: [], frac: 0.5, meta: "" }], quiet: "" });
checks.push(["a dial with a number is not", !els.rows.innerHTML.includes("pending")]);

// A stationary arc reads as a stalled spinner, so only a working row gets one.
render({ rows: [{ id: "w", name: "w", kind: "wilt", badge: "b", said: "",
  chips: [], frac: null, meta: "" }], quiet: "" });
checks.push(["a broken row gets a bare dot, not a frozen arc",
  !els.rows.innerHTML.includes('class="arc"')]);

// The empty state says it once. It used to say it twice: once in .empty and again
// in #quiet, which only became visible when quiet workspaces moved into rows.
render({ rows: [], quiet: "nothing else in flight" });
checks.push(["an empty board does not say the same thing twice",
  els.rows.innerHTML.includes("nothing else in flight") && els.quiet.textContent === ""]);

// Live state still gets exercised -- which is what the old code was reaching for --
// built end to end from a tmux machine of its own (never the person's registry):
// that it renders, that nothing leaks, and that the rows and panes are the
// registry's and the pane files'.
{
  const m = new TmuxMachine("live");
  const home = join(m.root, "home");
  const [WA, WB, WC] = ["7A1E0C3B-1111-4C11-8111-0000000000A1", "7A1E0C3B-2222-4C22-8222-0000000000B2", "7A1E0C3B-3333-4C33-8333-0000000000C3"];
  const [PA, PB, PC] = ["5E1F0000-AAAA-4AAA-8AAA-0000000000A1", "5E1F0000-BBBB-4BBB-8BBB-0000000000B2", "5E1F0000-CCCC-4CCC-8CCC-0000000000C3"];
  const wt = join(m.root, "wt");
  mkdirSync(wt, { recursive: true });
  m.workspace(WA, "asks", wt);
  m.workspace(WB, "busy", wt, { description: "ci:pass", pr: { n: 41, state: "OPEN", url: "https://github.com/o/r/pull/41" } });
  m.workspace(WC, "still", wt);
  m.pane(PA, WA, wt, { jobs: ["zsh", "claude"] });
  m.pane(PB, WB, wt, { jobs: ["zsh", "claude"] });
  // A record whose session ended outside the app: dropped when read.
  m.pane(PC, WC, wt, { live: false });
  paneFile(home, PA, WA, "needs_input", "sess-a");
  paneFile(home, PB, WB, "working", "sess-b");
  let live = null;
  try {
    live = JSON.parse(runTool("crew-board", ["state", "--json"], { env: { ...process.env, HOME: home, ...m.env() } }));
  } catch (e) { console.log("  --   tmux state build failed: " + String(e.message).split("\n")[0]); }
  const rows = (live && live.rows) || [];
  render(live || { rows: [] });
  const lout = els.rows.innerHTML;
  checks.push([`live state (tmux machine) renders (${rows.length} row(s))`,
    rows.length === 3 && (lout.match(/class="row /g) || []).length === rows.length, JSON.stringify(live).slice(0, 400)]);
  checks.push(["live state (tmux machine) leaks no undefined", !lout.includes("undefined")]);
  const row = (id) => rows.find((r) => r.id === id) || {};
  const panes = (id) => (row(id).panes || []).map((p) => `${p.surface}:${p.state}`).join(",");
  checks.push(["live state (tmux machine): each registry workspace is a row, its pane's state from crew's pane file",
    live?.stale === false && panes(WA) === `${PA}:needs_input` && panes(WB) === `${PB}:working` &&
    row(WB).kind === "running" && row(WA).name === "asks", JSON.stringify(rows.map((r) => [r.id, r.kind, r.badge, r.panes]))]);
  checks.push(["live state (tmux machine): a PR crew-sync published to the registry reaches the row",
    row(WB).pr_url === "https://github.com/o/r/pull/41", JSON.stringify(row(WB))]);
  checks.push(["live state (tmux machine): a pane whose session ended is dropped from the registry when read, and lists nowhere",
    !(m.registry().panes || []).some((p) => p.id === PC) && !row(WC).panes && m.alive(PA), JSON.stringify(m.registry())]);
}

// ---- costs.py attribution: pure, fixture-driven, no ccusage needed --------
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "costs-probe-"));
  const fixture = join(tmp, "fx.json");
  // Two real-shaped cwds that collide after munging: dots and slashes both
  // become dashes. First claim wins; the point is a stable, non-crashing pick.
  const A = "/code/app.worktrees/x", B = "/code/app-worktrees/x", C = "/code/other";
  fs.writeFileSync(fixture, JSON.stringify({
    today: "2026-09-13",
    projects: {
      "-code-app-worktrees-x": [
        { date: "2026-09-13", totalCost: 1.5 }, { date: "2026-09-12", totalCost: 2.0 }],
      "-code-other": [{ date: "2026-09-12", totalCost: 0.25 }],
      "-code-unknown": [{ date: "2026-09-13", totalCost: 99 }],
    },
  }));
  const runAttr = (...cwds) => JSON.parse(crewTool("costs",
    ["--attribute", fixture, ...cwds]));
  const r1 = runAttr(A, B, C);
  checks.push(["costs: today/week split by date", r1[A]?.today === 1.5 && r1[A]?.week === 3.5]);
  checks.push(["costs: munge collision resolves to the first claim, once",
    r1[A] !== undefined && r1[B] === undefined]);
  checks.push(["costs: a dir matching no known cwd is dropped, not guessed",
    !JSON.stringify(r1).includes("99")]);
  checks.push(["costs: week-only workspace has a zero today", r1[C]?.today === 0 && r1[C]?.week === 0.25]);
  // The CI path: no ccusage on PATH -> {} and exit 0, never a traceback.
  const r2 = crewTool("costs", [A],
    { env: { ...process.env, PATH: "/usr/bin:/bin", CREW_COSTS_TTL: "0", HOME: tmp } });
  checks.push(["costs: missing ccusage degrades to {}", r2.trim() === "{}"]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- pricing overrides + unpriced usage, through a fake ccusage -------------
// The fake records its argv and answers with output recorded from ccusage
// 20.0.23 against a transcript fixture holding one model it cannot price
// (claude-test-9-9): `missingPricing` on that breakdown, $0 for its tokens.
// So nothing here needs ccusage, the network or this machine's transcripts.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "pricing-probe-"));
  const PRICING = join(HERE, "pricing.py");
  const d = new Date();
  const TODAY = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const sonnet = { modelName: "claude-sonnet-5-5", cost: 0.1145, inputTokens: 1000,
    outputTokens: 1000, cacheCreationTokens: 1000, cacheReadTokens: 1000000 };
  const unknown = { modelName: "claude-test-9-9", cost: 0, missingPricing: true,
    inputTokens: 5000, outputTokens: 5000, cacheCreationTokens: 0, cacheReadTokens: 0 };
  const row = (extra) => ({ totalCost: 0.1145, totalTokens: 1013000,
    modelsUsed: ["claude-sonnet-5-5", "claude-test-9-9"], modelBreakdowns: [sonnet, unknown], ...extra });
  const CWD = "/tmp/fx/ws", OTHER = "/tmp/fx/priced";
  fs.writeFileSync(join(tmp, "daily.json"), JSON.stringify({
    projects: {
      "-tmp-fx-ws": [row({ date: TODAY, project: "-tmp-fx-ws" })],
      "-tmp-fx-priced": [{ date: TODAY, totalCost: 2, modelBreakdowns: [{ ...sonnet, cost: 2 }] }],
    },
    totals: { totalCost: 2.1145, unpricedModels: ["claude-test-9-9"] },
  }));
  fs.writeFileSync(join(tmp, "monthly.json"), JSON.stringify({
    monthly: [row({ period: TODAY.slice(0, 7) })],
    totals: { totalCost: 0.1145, unpricedModels: ["claude-test-9-9"] },
  }));
  // The unified (all-agent) reports /usage reads: rows keyed by `period`.
  fs.writeFileSync(join(tmp, "unified-daily.json"), JSON.stringify({
    daily: [row({ period: TODAY, agent: "claude" })] }));
  fs.writeFileSync(join(tmp, "weekly.json"), JSON.stringify({
    weekly: [row({ period: TODAY, agent: "claude" })] }));
  fs.writeFileSync(join(tmp, "blocks.json"), JSON.stringify({ blocks: [] }));
  const bin = join(tmp, "bin"), log = join(tmp, "argv.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(join(bin, "ccusage"),
    `#!/bin/sh\necho "$*" >> "${log}"\ncase " $* " in\n` +
    `  *" --instances "*) cat "${join(tmp, "daily.json")}" ;;\n` +
    `  *" monthly "*) cat "${join(tmp, "monthly.json")}" ;;\n` +
    `  *" weekly "*) cat "${join(tmp, "weekly.json")}" ;;\n` +
    `  *" blocks "*) cat "${join(tmp, "blocks.json")}" ;;\n` +
    `  *) cat "${join(tmp, "unified-daily.json")}" ;;\nesac\n`, { mode: 0o755 });
  const local = join(tmp, "crew-local"), home = join(tmp, "home"), claudeDir = join(tmp, "claude");
  fs.mkdirSync(local); fs.mkdirSync(home); fs.mkdirSync(claudeDir);
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: home, CREW_LOCAL: local,
    CREW_COSTS_TTL: "0", CLAUDE_CONFIG_DIR: claudeDir, CREW_BILLING: "usage" };
  // pricing, costs and the status line, as seamux tools named by their old file.
  // The status line runs with no workspace id, so it never looks up a colour.
  const STATUSLINE = join(HERE, "..", "claude", "statusline.py");
  const PORTED = { [PRICING]: "pricing", [join(HERE, "costs.py")]: "costs", [STATUSLINE]: "statusline" };
  const py = (args, opts = {}) => crewTool(PORTED[args[0]], args.slice(1), { env, ...opts });
  const args = () => JSON.parse(py([PRICING, "--args"]));
  const lastArgv = () => fs.readFileSync(log, "utf8").trim().split("\n").pop();

  // No local file: only the shipped set. While that is empty (the normal
  // state) there is no --config at all, so ccusage still discovers the user's
  // own config exactly as it did before. Asked of the shipped file rather than
  // assumed, so adding a real shipped entry does not break the probe.
  const shipped = JSON.parse(fs.readFileSync(join(HERE, "..", "config", "ccusage-pricing.json"), "utf8"));
  const shippedEmpty = !Object.keys(shipped.defaults?.pricingOverrides || {}).length;
  const base = args();
  checks.push([shippedEmpty ? "pricing: nothing to override means no --config"
                            : "pricing: the shipped overrides alone give a --config",
    shippedEmpty ? base.length === 0 : base[0] === "--config"]);
  py([join(HERE, "costs.py"), CWD]);
  checks.push(["pricing: ...and costs.py runs ccusage accordingly",
    shippedEmpty ? !lastArgv().includes("--config") : lastArgv().includes(`--config ${base[1]}`)]);

  // A local override: --config, pointing at a generated file holding only what
  // ccusage accepts (a provenance key passes through crew's file, not ccusage's).
  fs.writeFileSync(join(local, "ccusage-pricing.json"), JSON.stringify({ defaults: { pricingOverrides: {
    "claude-test-9-9": { inputCostPerToken: 1e-6, source: "probe" } } } }));
  // The user's own ccusage.json, which a bare --config would silently replace.
  fs.writeFileSync(join(claudeDir, "ccusage.json"), JSON.stringify({ defaults: { timezone: "UTC",
    pricingOverrides: { "claude-test-9-9": { outputCostPerToken: 5e-6, inputCostPerToken: 9 } } } }));
  const a2 = args();
  let gen = {};
  try { gen = JSON.parse(fs.readFileSync(a2[1], "utf8")); } catch { /* checked below */ }
  const ent = gen.defaults?.pricingOverrides?.["claude-test-9-9"] || {};
  checks.push(["pricing: an override file means --config <generated file>",
    a2[0] === "--config" && a2[1].startsWith(home)]);
  checks.push(["pricing: crew's field wins over the user's for the same model",
    ent.inputCostPerToken === 1e-6]);
  checks.push(["pricing: ...and the user's config survives underneath it",
    ent.outputCostPerToken === 5e-6 && gen.defaults?.timezone === "UTC"]);
  checks.push(["pricing: provenance keys never reach ccusage", !("source" in ent)]);
  py([join(HERE, "costs.py"), CWD]);
  checks.push(["pricing: costs.py passes the same --config", lastArgv().includes(`--config ${a2[1]}`)]);
  py([STATUSLINE], { input: "{}", env: { ...env, SEAMUX_WORKSPACE_ID: "" } });
  checks.push(["pricing: the status line passes it too", lastArgv().includes("--config")]);

  // A broken local file degrades to what there was without it, never an error.
  // The user's ccusage.json is moved aside first: with it present, the
  // generated file's name would differ from `base` even for the same overrides.
  fs.rmSync(join(claudeDir, "ccusage.json"));
  const same = (x) => JSON.stringify(x) === JSON.stringify(base);
  fs.writeFileSync(join(local, "ccusage-pricing.json"), "{ not json");
  checks.push(["pricing: an unreadable local file is ignored, not an error", same(args())]);
  // ...and so is a value ccusage would choke on (it drops the WHOLE config).
  fs.writeFileSync(join(local, "ccusage-pricing.json"), JSON.stringify({ defaults: { pricingOverrides: {
    "claude-test-9-9": { inputCostPerToken: "cheap" } } } }));
  checks.push(["pricing: a non-numeric price is dropped, not passed on", same(args())]);
  fs.rmSync(join(local, "ccusage-pricing.json"));

  // Local entries win over shipped ones, per model and wholesale.
  const shippedF = join(tmp, "shipped.json"), localF = join(tmp, "local.json");
  fs.writeFileSync(shippedF, JSON.stringify({ defaults: { pricingOverrides: {
    "m-a": { inputCostPerToken: 1e-6, outputCostPerToken: 5e-6 }, "m-b": { inputCostPerToken: 2e-6 } } } }));
  fs.writeFileSync(localF, JSON.stringify({ defaults: { pricingOverrides: {
    "m-a": { cacheReadInputTokenCost: 1e-7 } } } }));
  const merged = JSON.parse(py([PRICING, "--merge", shippedF, localF]));
  checks.push(["pricing: a local entry replaces the shipped one for its model",
    JSON.stringify(merged["m-a"]) === JSON.stringify({ cacheReadInputTokenCost: 1e-7 })]);
  checks.push(["pricing: ...and shipped entries for other models remain", merged["m-b"]?.inputCostPerToken === 2e-6]);
  const mergedNoLocal = JSON.parse(py([PRICING, "--merge", shippedF, join(tmp, "absent.json")]));
  checks.push(["pricing: a missing local file leaves the shipped set as is",
    Object.keys(mergedNoLocal).sort().join() === "m-a,m-b"]);

  // Doctor's comparison, pure: the override against upstream's cached entry.
  const ovF = join(tmp, "ov.json"), upF = join(tmp, "up.json");
  fs.writeFileSync(ovF, JSON.stringify({
    "m-same": { cacheReadInputTokenCost: 1e-7 },
    "m-diff": { cacheReadInputTokenCost: 2e-7 },
    "m-gap": { inputCostPerToken: 1e-6 },
  }));
  fs.writeFileSync(upF, JSON.stringify({
    "m-same": { cache_read_input_token_cost: 1e-7, input_cost_per_token: 2e-6 },
    "m-diff": { cache_read_input_token_cost: 1e-7 },
  }));
  const cmp = JSON.parse(py([PRICING, "--compare", ovF, upF]));
  const said = (lvl, re) => cmp.some(([l, m]) => l === lvl && re.test(m));
  checks.push(["doctor: an override equal to upstream says remove it",
    said("warn", /override for m-same now matches upstream — remove it/)]);
  checks.push(["doctor: a differing override quotes both values",
    said("note", /m-diff.*2e-07.*upstream 1e-07/)]);
  checks.push(["doctor: no upstream entry means the override fills a gap",
    said("warn", /m-gap: upstream has no entry — the override is filling a gap.*outputCostPerToken/)]);
  const noCache = JSON.parse(py([PRICING, "--compare", ovF, "-"]));
  checks.push(["doctor: no price cache skips with a note",
    noCache.length === 1 && noCache[0][0] === "note" && /skipped/.test(noCache[0][1])]);
  fs.writeFileSync(ovF, "{}");
  checks.push(["doctor: no overrides says nothing about upstream",
    JSON.parse(py([PRICING, "--compare", ovF, upF])).length === 0]);

  // Unpriced usage, end to end: ccusage output -> costs.py -> board row render.
  const cm = JSON.parse(py([join(HERE, "costs.py"), CWD, OTHER]));
  checks.push(["unpriced: costs.py names the model ccusage could not price",
    JSON.stringify(cm[CWD]?.unpricedToday) === '["claude-test-9-9"]' &&
    JSON.stringify(cm[CWD]?.unpriced) === '["claude-test-9-9"]']);
  checks.push(["unpriced: a fully priced workspace carries none",
    cm[OTHER]?.today === 2 && cm[OTHER]?.unpricedToday?.length === 0]);
  render({ rows: [
    { id: "u", name: "unpriced", kind: "running", badge: "b", said: "", chips: [], frac: 0.5, meta: "",
      cost: cm[CWD].today, cost_unpriced: cm[CWD].unpricedToday },
    { id: "p", name: "priced", kind: "running", badge: "b", said: "", chips: [], frac: 0.5, meta: "",
      cost: cm[OTHER].today, cost_unpriced: cm[OTHER].unpricedToday },
    { id: "z", name: "only-unpriced", kind: "running", badge: "b", said: "", chips: [], frac: 0.5, meta: "",
      cost: 0, cost_unpriced: ["claude-test-9-9"] },
  ], quiet: "" });
  const uout = els.rows.innerHTML;
  checks.push(["unpriced: the card's dollars carry a + marker", uout.includes("$0.11+ today")]);
  checks.push(["unpriced: a priced card has no marker", uout.includes("$2.00 today")]);
  checks.push(["unpriced: $0 of only-unpriced usage still shows, as a floor", uout.includes("$0.00+ today")]);
  // A quiet row still draws the figure, and its title names the model.
  render({ rows: [{ id: "q", name: "q-unpriced", kind: "quiet", badge: "idle", said: "", chips: [], frac: null, meta: "",
    cost: 0, cost_unpriced: ["claude-test-9-9"] }], quiet: "" });
  checks.push(["unpriced: a quiet row's figure has a title naming the model",
    /class="cost"[^>]*title="[^"]*no price for claude-test-9-9[^"]*">\$0\.00\+</.test(els.rows.innerHTML), els.rows.innerHTML.slice(0, 600)]);

  // The status line, on usage billing, where it shows dollars.
  // The whole line: on usage billing it is the month line, then any cache segment.
  const sl = py([STATUSLINE], { input: "{}", env: { ...env, SEAMUX_WORKSPACE_ID: "" } });
  checks.push(["unpriced: the status line's month figure carries a +", /\$0\.11\+ this month/.test(sl)]);

  // /usage: every dollar figure in usage_data carries its own list, and all
  // five of its ccusage calls (four reports plus costs.py) get the override.
  // (The fake answers the same either way; it is the argv being checked.)
  fs.writeFileSync(join(local, "ccusage-pricing.json"), JSON.stringify({ defaults: { pricingOverrides: {
    "claude-test-9-9": { inputCostPerToken: 1e-6 } } } }));
  fs.mkdirSync(join(home, ".cache", "cmux-crew"), { recursive: true });
  fs.writeFileSync(join(home, ".cache", "cmux-crew", "board-targets.json"),
    JSON.stringify({ w1: { cwd: CWD, name: "fx-ws" } }));
  let ud = {};
  try {
    ud = JSON.parse(runTool("crew-board-intent", ["--usage-json"], { env }));
  } catch (e) { console.log("  --   usage_data run failed: " + String(e.message).split("\n")[0]); }
  const U = '["claude-test-9-9"]';
  checks.push(["unpriced: /usage day, week and month each name the model",
    JSON.stringify(ud.daily?.[0]?.unpriced) === U && JSON.stringify(ud.week?.unpriced) === U &&
    JSON.stringify(ud.month?.unpriced) === U]);
  checks.push(["unpriced: ...and so does the per-workspace card",
    JSON.stringify(ud.costs?.[0]?.unpricedToday) === U]);
  checks.push(["pricing: /usage passes the --config to every ccusage call", (() => {
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").slice(-5);
    return ["blocks", "daily", "weekly", "monthly", "--instances"].every((c) =>
      lines.some((l) => l.includes(c) && l.includes("--config")));
  })()]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- the Wake's page: store text reaches the DOM escaped -------------------
// artifacts.tmpl.html's script, run against a stub DOM and a stub fetch whose
// rows carry markup in every free-text field. What reaches innerHTML must be
// text. Also: one header per prompt, states on rows, open by id, no emoji.
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(join(HERE, "artifacts.tmpl.html"), "utf8");
  const script = (html.match(/<script>\n([\s\S]*?)<\/script>\s*<\/body>/) || [])[1] || "";
  const els = {};
  const el = id => els[id] || (els[id] = {
    id, innerHTML: "", value: "", hidden: true, attrs: {},
    textContent: id === "boot" ? JSON.stringify({ t: "tok", ws: "/w/a" }) : "",
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    addEventListener() {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    focus() {}, blur() {}, select() {} });
  const evil = "</span><img src=x onerror=alert(1)>";
  const now = new Date().toISOString();
  const row = (o) => ({ id: 1, kind: "temp", title: "t", path: "", was_path: "", url: "", sha: "", created_at: now,
    session_id: "s1", branch: "main", prompt: "p", source: "", locator: "", state: "ok", published: false, ws: "/w/a", ...o });
  const rows = [
    row({ id: 1, title: evil, path: "/tmp/" + evil, branch: evil, prompt: evil + " first", state: "risk" }),
    row({ id: 2, title: "b.txt", path: "/tmp/b.txt", prompt: evil + " first", state: "gone" }),
    row({ id: 3, kind: "doc", title: "c.md", path: "/w/a/c.md", prompt: "second", state: "kept", was_path: "/tmp/" + evil }),
  ];
  const fetched = [];
  const ctx = createContext({
    document: { getElementById: el, addEventListener() {}, title: "", activeElement: null, visibilityState: "visible",
                querySelectorAll: () => [], body: { appendChild() {}, removeChild() {} } },
    fetch: u => { fetched.push(u); return Promise.resolve({ json: () => Promise.resolve(
      { ws: "/w/a", rows, workspaces: [{ ws: "/w/a", n: 3, last: now, name: "a", here: true }] }) }); },
    setInterval() {}, setTimeout, clearTimeout, history: { replaceState() {} }, navigator: {} });
  let ran = true;
  try { runInContext(script, ctx); } catch (e) { ran = false; console.log("  --   wake page script threw: " + e.message); }
  await new Promise(r => setTimeout(r, 30));
  const all = Object.values(els).map(e => e.innerHTML).join("\n");
  checks.push(["wake page: the script runs and asks for rows with its token and workspace",
    ran && (fetched[0] || "").startsWith("/artifacts/data?t=tok&ws=%2Fw%2Fa")]);
  checks.push(["wake page: titles, paths, prompts and branches reach the DOM as text",
    all.includes("&lt;img src=x") && !/<img\b/.test(all) && !all.includes("</span><img")]);
  checks.push(["wake page: a prompt is said once for the rows it produced",
    (els.list.innerHTML.match(/class="ph"/g) || []).length === 2]);
  checks.push(["wake page: rows carry their state, and a kept row says where it was",
    /class="row risk/.test(els.list.innerHTML) && /class="row gone/.test(els.list.innerHTML) &&
    /class="row kept/.test(els.list.innerHTML) && els.list.innerHTML.includes("<i>was</i><span><bdi>/tmp/&lt;/span&gt;")]);
  checks.push(["wake page: open sends a row id and never a path",
    /"\/artifacts\/open\?t=" \+ encodeURIComponent\(T\) \+ "&id=" \+ r\.id/.test(html) && !/[?&]path=/.test(html)]);
  checks.push(["wake page: an at-risk row offers Keep, and keep all counts them",
    /data-act="keep"/.test(els.list.innerHTML) && els.keepall.hidden === false && els.keepall.textContent === "keep all 1"]);
  checks.push(["wake page: keep posts a row id or the workspace, never a path",
    html.includes('post("/artifacts/keep", {id: r.id})') && html.includes('post("/artifacts/keep", {ws: WS, all: true})')]);
  checks.push(["wake page: publish asks first, naming the file, then posts the row id",
    html.includes('"send " + r.path.split("/").pop() + " to claude.ai?"') && html.includes('post("/artifacts/publish", {id: r.id})')]);
  checks.push(["wake page: every icon is an inline SVG, no emoji",
    !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html)]);
  checks.push(["wake page: reduced motion stills the crab",
    /@media \(prefers-reduced-motion: reduce\)\{\s*\.crab \*/.test(html)]);
}

// ---- judgments.py: turn-end TypeSafe policy, pure, no network -------------
// The policy the board actually applies: stuck>=threshold flags wilt, urgency
// is the within-tier sort key, and anything missing or stale answers exactly
// like a machine that never heard of TypeSafe (false / 0).
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "judg-probe-"));
  const NOW = 1_800_000_000;
  const fixture = join(tmp, "fx.json");
  fs.writeFileSync(fixture, JSON.stringify({
    now: NOW, threshold: 0.8,
    workspaces: [
      { cwd: "/w/stuck", running: false },
      { cwd: "/w/typing", running: true },     // same judgment, but mid-turn
      { cwd: "/w/old", running: false },
      { cwd: "/w/mild", running: false },
      { cwd: "/w/unjudged", running: false },
    ],
    cache: {
      "/w/stuck":  { at: NOW - 60,     stuck: 0.93, urgency: 2.8 },
      "/w/typing": { at: NOW - 60,     stuck: 0.93, urgency: 2.8 },
      "/w/old":    { at: NOW - 100000, stuck: 0.99, urgency: 3.0 }, // > TTL
      "/w/mild":   { at: NOW - 60,     stuck: 0.42, urgency: 1.2 },
    },
  }));
  const env = { ...process.env, CREW_JUDGMENTS_FILE: join(tmp, "j.json") };
  const r = JSON.parse(runTool("judgments.py", ["--apply", fixture], { env }));
  checks.push(["judgments: fresh + over threshold reads stuck",
    r["/w/stuck"]?.stuck === true && r["/w/stuck"]?.urgency === 2.8]);
  checks.push(["judgments: a mid-turn row is never stuck — the turn it judged is over",
    r["/w/typing"]?.stuck === false]);
  checks.push(["judgments: past TTL answers like no judgment at all",
    r["/w/old"]?.stuck === false && r["/w/old"]?.urgency === 0]);
  checks.push(["judgments: under threshold stays un-flagged but keeps its order key",
    r["/w/mild"]?.stuck === false && r["/w/mild"]?.urgency === 1.2]);
  checks.push(["judgments: no cache entry means false/0, not an error",
    r["/w/unjudged"]?.stuck === false && r["/w/unjudged"]?.urgency === 0]);

  // The writer half: --record merges one cwd without blanking the others and
  // folds the blocked arg in beside the stdin values.
  runTool("judgments.py", ["--record", "/w/a", "111", "0.9"], { env, input: JSON.stringify({ stuck: 0.7, urgency: 2.0 }) });
  runTool("judgments.py", ["--record", "/w/b", "222"], { env, input: JSON.stringify({ stuck: 0.1, urgency: 0.5 }) });
  const cache = JSON.parse(fs.readFileSync(join(tmp, "j.json"), "utf8"));
  checks.push(["judgments: record keeps other worktrees' entries",
    cache["/w/a"]?.stuck === 0.7 && cache["/w/b"]?.urgency === 0.5]);
  checks.push(["judgments: blocked rides as an arg, size as an int",
    cache["/w/a"]?.blocked === 0.9 && cache["/w/a"]?.transcript_size === 111]);
  // Turn-ends in the same instant: each writer must see the others' entries.
  // Sixteen writers started together, each its own process as asked.sh runs it.
  const { spawn: spawnJ } = await import("node:child_process");
  const [jcmd, ...jpre] = tool("judgments.py");
  await Promise.all([...Array(16).keys()].map(i => new Promise(res => {
    const c = spawnJ(jcmd, [...jpre, "--record", "/w/r" + i, String(i)], { env: toolEnv(env), stdio: ["pipe", "ignore", "ignore"] });
    c.on("exit", res);
    c.stdin.end(JSON.stringify({ stuck: 0.1 }));
  })));
  const raced = String(Object.keys(JSON.parse(fs.readFileSync(join(tmp, "j.json"), "utf8")))
    .filter(k => k.startsWith("/w/r")).length);
  checks.push(["judgments: concurrent records all survive", raced === "16"]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- crew-overlay: the machine-local config merge -------------------------
// The overlay is how a real install keeps its company-shaped answers out of the
// public repo. Two properties are load-bearing and both fail silently if broken:
// a machine WITHOUT an overlay must get byte-identical output, and a BROKEN
// overlay must refuse rather than ship an unmerged config.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const OV = join(HERE, "..", "bin", "crew-overlay");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "overlay-probe-"));
  // Returns null instead of throwing: a crew-overlay that dies should fail the
  // assertion that cares, not abort the probe and hide every check after it.
  const run = (tmplText, ovText) => {
    const ov = join(tmp, "ov.json");
    fs.writeFileSync(ov, ovText);
    try {
      return crewTool("crew-overlay", [ov],
        { input: tmplText, stdio: ["pipe", "pipe", "pipe"] });
    } catch { return null; }
  };
  const runJson = (tmplText, ovText) => {
    const out = run(tmplText, ovText);
    try { return out === null ? null : JSON.parse(out); } catch { return null; }
  };

  // Comments, and a "https://" inside a string value: every regex-based comment
  // stripper that looked right also ate the // in the URL.
  const tmpl = `{
  // a leading comment
  "a": 1,
  "url": "https://example.com/x", // trailing comment
  "nest": { "keep": true, "over": "base" },
  "list": [1, 2],
  "controls": [ { "id": "one", "h": 1 }, { "id": "two", "h": 2 } ]
}`;
  const merged = runJson(tmpl, JSON.stringify({
    nest: { over: "winner" },
    list: [9],
    controls: [{ id: "two", h: 22 }, { id: "three", h: 3 }],
  })) ?? {};
  checks.push(["overlay: a // inside a string value survives comment stripping",
    merged.url === "https://example.com/x"]);
  checks.push(["overlay: untouched keys survive", merged.a === 1 && merged.nest?.keep === true]);
  checks.push(["overlay: scalars replace", merged.nest?.over === "winner"]);
  checks.push(["overlay: plain lists replace wholesale",
    Array.isArray(merged.list) && merged.list.length === 1 && merged.list[0] === 9]);
  checks.push(["overlay: controls merge by id, order kept, extras appended",
    (merged.controls ?? []).map(c => c.id).join(",") === "one,two,three"]);
  checks.push(["overlay: an amended control keeps its other fields and takes the new one",
    merged.controls?.[1]?.h === 22 && merged.controls?.[0]?.h === 1]);

  // A broken overlay must produce nothing on stdout and a non-zero exit, and
  // must name the file. Shipping a half-merged config would be worse than
  // failing, because it looks like the overlay was simply ignored.
  let refused = false, named = false, wrote = "x";
  try {
    const ov = join(tmp, "broken.json");
    fs.writeFileSync(ov, "{ not json");
    wrote = crewTool("crew-overlay", [ov, "/my/real/path.json"],
      { input: tmpl, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) {
    refused = e.status !== 0;
    wrote = e.stdout ?? "";
    named = /\/my\/real\/path\.json/.test(String(e.stderr ?? ""));
  }
  checks.push(["overlay: invalid JSON refuses and writes nothing", refused && wrote === ""]);
  checks.push(["overlay: the error names the real overlay path, not /dev/fd/N", named]);

  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- intent.js: what a click on a family child sends ----------------------
// intent.js runs against a small fake DOM shaped like render.js's family card:
// a parent row holding two children, one with an inline filled button. Every
// fetch it makes is recorded, which is the whole of what a click does.
{
  const mkEl = (tag, attrs = {}, kids = [], text = "") => {
    const el = {
      tagName: tag.toUpperCase(), attrs: { ...attrs }, children: [], parentElement: null, text,
      listeners: [],
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      hasAttribute(k) { return k in this.attrs; },
      get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); },
      set textContent(v) { this.text = v; this.children = []; },
      get classList() {
        const self = this;
        const list = () => (self.attrs.class || "").split(/\s+/).filter(Boolean);
        return {
          contains: (c) => list().includes(c),
          add: (c) => { if (!list().includes(c)) self.attrs.class = [...list(), c].join(" "); },
          remove: (c) => { self.attrs.class = list().filter((x) => x !== c).join(" "); },
        };
      },
      matches(sel) {
        return sel.split(",").map((x) => x.trim()).some((one) =>
          one.startsWith(".") ? this.classList.contains(one.slice(1)) :
          one.startsWith("[") ? this.hasAttribute(one.slice(1, -1)) :
          one.startsWith("#") ? this.attrs.id === one.slice(1) : this.tagName === one.toUpperCase());
      },
      closest(sel) { for (let e = this; e; e = e.parentElement) if (e.matches(sel)) return e; return null; },
      addEventListener(type, fn) { this.listeners.push(fn); },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    };
    kids.forEach((k) => el.appendChild(k));
    return el;
  };
  const span = (cls, text = "", attrs = {}) => mkEl("span", { class: cls, ...attrs }, [], text);
  // A header with a workspace is the jump and ends in the arrow; its caret, a
  // button of its own, folds. With no workspace the header folds instead.
  const caretOf = () => mkEl("button", { class: "caret", "data-a": "fold" });
  const goArrow = () => mkEl("span", { class: "go" }, [mkEl("svg")]);
  const goA = span("chip pri", "go 2");
  const caretA = caretOf(), arrowA = goArrow();
  const hdA = mkEl("div", { class: "top kidhd loud jumps", "data-a": "jump" }, [caretA, span("nm", "A"), goA, arrowA]);
  const diffA = span("chip", "diff");
  const saidA = mkEl("p", { class: "said" }, [], "Inc 2 needs you");
  // A delegated child's go, as crew-board labels it: still a go a person can press.
  const ownA = span("chip", "parent goes \u00b7 inc 3", { title: "parent goes \u00b7 inc 3" });
  const bodyA = mkEl("div", { class: "kbody" }, [saidA, mkEl("div", { class: "chips" }, [span("chip pri", "go 2"), diffA, ownA])]);
  const kidA = mkEl("div", { class: "row attend fam kid fd", "data-id": "A", "data-k": "attend", "data-in": "P" }, [hdA, bodyA]);
  const caretW = caretOf();
  const hdW = mkEl("div", { class: "top kidhd jumps", "data-a": "jump" }, [caretW, span("nm", "W"), goArrow()]);
  // A plan child with no workspace: nothing to jump to, so its header folds.
  const caretN = caretOf();
  const hdN = mkEl("div", { class: "top kidhd", "data-a": "fold" }, [caretN, span("nm", "N")]);
  const kidN = mkEl("div", { class: "row quiet fam kid fd", "data-id": "N", "data-k": "quiet", "data-in": "P" }, [hdN]);
  const kidW = mkEl("div", { class: "row running fam kid fd", "data-id": "W", "data-k": "running", "data-in": "P" }, [hdW]);
  const jumpP = span("chip", "jump");
  // The Wake's icon, as render.js draws it: the click lands on the svg inside.
  const wakeSvg = mkEl("svg", { "aria-hidden": "true" });
  const wakeP = mkEl("span", { class: "wk", "data-a": "wake" }, [wakeSvg]);
  const caretP = caretOf();
  // An open ⋯ menu lives inside the header: its padding must not jump.
  const tkiP = span("tki", "Mute", { "data-a": "tuck", "data-x": "mute" });
  const tkmP = mkEl("span", { class: "tkm" }, [tkiP]);
  const hdP = mkEl("div", { class: "top jumps", "data-a": "jump" }, [caretP, span("nm", "P"), goArrow(), tkmP]);
  const saidP = mkEl("p", { class: "said" }, [], "Mid-turn.");
  const card = mkEl("div", { class: "row running fam fd open", "data-id": "P", "data-k": "running" },
    [hdP, mkEl("div", { class: "fold" }, [saidP, mkEl("div", { class: "chips" }, [jumpP]),
     mkEl("div", { class: "foot" }, [wakeP]), mkEl("div", { class: "kids" }, [kidA, kidW, kidN])])]);
  const host = mkEl("div", { id: "rows", "data-fold": "{}" }, [card]);
  const oldCss = mkEl("style", { id: "intent-css" }, [], ".chip{cursor:pointer}");
  const head = mkEl("head", {}, [oldCss]);
  // A page an older handler already wired: its stamp listener has no version
  // check, so it will act on every click whatever version is installed.
  const stampEl = mkEl("span", { id: "stamp", "data-intent": "3" });
  stampEl.listeners.push(() => fetched.push("http://127.0.0.1:4242/do?t=t&a=sync&r=-&x="));
  const byId = { rows: host, "intent-css": oldCss, stamp: stampEl };
  const fetched = [];
  const doc = {
    head,
    getElementById: (id) => byId[id] || null,
    createElement: (tag) => mkEl(tag),
  };
  const box = {
    document: doc, JSON, Math, encodeURIComponent,
    setTimeout: () => 0,
    fetch: (url) => { fetched.push(url); return Promise.resolve({ json: () => ({ ok: true }) }); },
  };
  createContext(box);
  runInContext(readFileSync(join(HERE, "intent.js"), "utf8"), box);
  box.__boardIntent({ port: 4242, token: "t" });
  box.__boardIntent({ port: 4242, token: "t" });     // a second push: still one listener acting
  const click = (el) => {
    const ev = { target: el, preventDefault() {}, stopPropagation() {} };
    host.listeners.forEach((fn) => fn(ev));
  };
  const q = (u) => Object.fromEntries(new URL(u).searchParams);
  const last = () => q(fetched[fetched.length - 1]);

  checks.push(["intent: an older page's click CSS is replaced on upgrade",
    oldCss.getAttribute("data-v") === /var V = "(\d+)"/.exec(readFileSync(join(HERE, "intent.js"), "utf8"))[1] && oldCss.textContent.includes(".kids>.row.kid:not(.inert):hover")]);
  checks.push(["intent: a delegated child's go chip is muted, never filled or breathing",
    /\.row \.chip\.chip\[title\^="parent goes"\]\{[^}]*background:transparent[^}]*animation:none/.test(oldCss.textContent)]);
  const fold = () => JSON.parse(host.getAttribute("data-fold"));

  click(caretA);
  checks.push(["intent: a child's caret unfolds it in place, and sends nothing",
    fetched.length === 0 && kidA.classList.contains("open") && JSON.stringify(fold().A.slice(0, 2)) === '[1,"attend"]' && typeof fold().A[2] === "number"]);
  click(caretA);
  checks.push(["intent: ...and folds it again, remembering the choice and its tier",
    fetched.length === 0 && !kidA.classList.contains("open") && JSON.stringify(fold().A.slice(0, 2)) === '[0,"attend"]' && Object.keys(fold()).join() === "A"]);
  click(goA);
  checks.push(["intent: a child's inline button fires its own verb for the child, not the fold",
    fetched.length === 1 && last().a === "go" && last().x === "2" && last().r === "A" &&
    !kidA.classList.contains("open")]);
  click(hdA.children[1]);                            // the name, inside the header
  checks.push(["intent: the header jumps to the child's workspace, folded",
    fetched.length === 2 && last().a === "jump" && last().r === "A" && !kidA.classList.contains("open")]);
  click(kidA);
  checks.push(["intent: a click anywhere on a folded child unfolds it",
    fetched.length === 2 && kidA.classList.contains("open")]);
  click(saidA);
  checks.push(["intent: a click on an unfolded child's body selects its workspace",
    fetched.length === 3 && last().a === "row" && last().r === "A"]);
  click(arrowA.children[0]);                         // the arrow's svg, at the header's end
  checks.push(["intent: ...and the header still jumps, unfolded",
    fetched.length === 4 && last().a === "jump" && last().r === "A" && kidA.classList.contains("open")]);
  click(diffA);
  checks.push(["intent: a chip inside an opened child fires with the child's row id",
    fetched.length === 5 && last().a === "diff" && last().r === "A"]);
  click(ownA);
  checks.push(["intent: 'parent goes · inc N' is still a go a person can give, for the child",
    fetched.length === 6 && last().a === "go" && last().x === "3" && last().r === "A"]);
  fetched.pop();
  click(jumpP);
  checks.push(["intent: the parent's own chips still fire for the parent",
    fetched.length === 6 && last().a === "jump" && last().r === "P"]);
  click(wakeSvg);
  checks.push(["wake: a click on the icon sends a=wake for its row",
    fetched.length === 7 && last().a === "wake" && last().r === "P"]);
  click(saidP);
  checks.push(["intent: an unfolded card's body selects its workspace",
    fetched.length === 8 && last().a === "row" && last().r === "P"]);
  click(caretP);
  checks.push(["intent: a card's caret folds it, and sends nothing",
    fetched.length === 8 && !card.classList.contains("open") && fold().P[0] === 0]);
  click(saidP);
  checks.push(["intent: a click on a folded card unfolds it instead of selecting",
    fetched.length === 8 && card.classList.contains("open") && fold().P[0] === 1]);
  click(caretW);
  checks.push(["intent: two children can be open at once",
    kidA.classList.contains("open") && kidW.classList.contains("open") && fold().W[0] === 1]);
  const n0 = fetched.length;
  click(hdN.children[1]);
  checks.push(["intent: a child with no workspace folds from its header, and sends nothing",
    fetched.length === n0 && kidN.classList.contains("open")]);
  click(caretN);
  checks.push(["intent: ...and from its caret",
    fetched.length === n0 && !kidN.classList.contains("open")]);
  click(hdP.children[1]);
  checks.push(["intent: a card's header jumps to its workspace",
    fetched.length === n0 + 1 && last().a === "jump" && last().r === "P"]);
  fetched.pop();
  click(tkmP);
  checks.push(["intent: a click on the open ⋯ menu's padding, inside the header, does not jump",
    fetched.length === n0]);
  stampEl.listeners.forEach((fn) => fn({}));
  checks.push(["intent: an upgrade does not add a second sync listener to the stamp",
    stampEl.listeners.length === 1 && fetched.length === n0 + 1]);
  checks.push(["intent: an inert row keeps its card ground (a shell card is inert)",
    !/\.row\.inert[^{]*\{[^}]*background/.test(oldCss.textContent) && /\.row:not\(\.inert\):hover/.test(oldCss.textContent)]);
}

// ---- intent.js, framed by the app: reclaim goes to the app's wizard -------
// Only once the app says it can (its "selected" message carries can: [...]);
// before that, and in a plain browser, the chip goes to the server's /do.
{
  const mk = (tag, attrs = {}, kids = [], text = "") => {
    const el = {
      tagName: tag.toUpperCase(), attrs: { ...attrs }, children: [], parentElement: null, text, listeners: [],
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); },
      set textContent(v) { this.text = String(v); this.children = []; },
      get classList() {
        const self = this, list = () => (self.attrs.class || "").split(/\s+/).filter(Boolean);
        return { contains: (c) => list().includes(c), add: (c) => { if (!list().includes(c)) self.attrs.class = [...list(), c].join(" "); },
          remove: (c) => { self.attrs.class = list().filter((x) => x !== c).join(" "); } };
      },
      matches(sel) {
        return sel.split(",").map((x) => x.trim()).some((one) =>
          one.startsWith(".") ? this.classList.contains(one.slice(1)) :
          one.startsWith("[") ? this.hasAttribute(one.slice(1, -1)) : this.tagName === one.toUpperCase());
      },
      closest(sel) { for (let e = this; e; e = e.parentElement) if (e.matches(sel)) return e; return null; },
      querySelector(sel) { for (const c of this.children) { if (c.matches(sel)) return c; const f = c.querySelector(sel); if (f) return f; } return null; },
      addEventListener(type, fn) { this.listeners.push(fn); },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    };
    kids.forEach((k) => el.appendChild(k));
    return el;
  };
  const chip = mk("span", { class: "chip" }, [], "reclaim");
  const diffChip = mk("span", { class: "chip" }, [], "diff");
  const row = mk("div", { class: "row done open", "data-id": "WS-1" }, [mk("span", { class: "nm" }, [], "shipped-one"), mk("div", { class: "chips" }, [chip, diffChip])]);
  const host = mk("div", { id: "rows", "data-fold": "{}" }, [row]);
  const fetched = [], posted = [], winListeners = [], timers = [];
  // Each post as [message, targetOrigin]: nothing that names a workspace may go to "*".
  const parent = { postMessage: (m, o) => posted.push([m, o]) };
  const win = { parent, addEventListener: (t, fn) => winListeners.push(fn) };
  const body = mk("body");
  const byId = {};
  body.appendChild = (c) => { byId[c.id] = c; c.parentElement = body; body.children.push(c); return c; };
  let answer = () => Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true }) });
  const box = {
    window: win, JSON, Math, encodeURIComponent, setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
    document: { head: mk("head"), body, getElementById: (id) => (id === "rows" ? host : byId[id] || null), createElement: (t) => mk(t) },
    fetch: (url) => { fetched.push(url); return answer(); },
  };
  const APP = "tauri://localhost";
  byId.news = mk("details", { id: "news" });
  byId.news.parentElement = body;
  byId.shelf = mk("div", { id: "shelf" });
  byId.shelf.on = {};
  byId.shelf.addEventListener = (type, fn) => { (byId.shelf.on[type] ||= []).push(fn); };
  byId.cat = mk("div", { id: "cat", class: "nap" });
  createContext(box);
  runInContext(readFileSync(join(HERE, "intent.js"), "utf8"), box);
  box.__boardIntent({ port: 4242, token: "t", parents: [APP, "http://tauri.localhost"] });
  const click = (el) => host.listeners.forEach((fn) => fn({ target: el, preventDefault() {}, stopPropagation() {} }));
  checks.push(["intent: framed, the ready ask goes to each allowed app origin, never to \"*\"",
    posted.length === 2 && posted.every(([m, o]) => m.crew === "ready" && o !== "*") &&
    posted.map((p) => p[1]).join(" ") === APP + " http://tauri.localhost", JSON.stringify(posted)]);
  click(chip);
  checks.push(["intent: framed by an app that has not said it can, reclaim still goes to the server",
    fetched.length === 1 && /a=reclaim/.test(fetched[0]) && !posted.some(([m]) => m.crew === "reclaim")]);
  // A row click before the app's origin is known waits for it: never to "*",
  // and not sent to the server instead.
  const nf = fetched.length, np = posted.length;
  click(row.children[0]);
  checks.push(["intent: framed, a select before the app's origin is known is held, not sent to the server",
    fetched.length === nf && posted.length === np && /"select"/.test(host.getAttribute("data-app-pending") || "")]);
  // A page that is not the app (another origin, even as the parent) is not heard.
  winListeners.forEach((fn) => fn({ source: parent, origin: "https://evil.example", data: { crew: "selected", ws: "", can: ["reclaim"] } }));
  click(chip);
  checks.push(["intent: a selected message from an origin that is not the app's is ignored",
    fetched.length === 2 && !posted.some(([m]) => m.crew === "reclaim") && host.getAttribute("data-app-can") === null]);
  winListeners.forEach((fn) => fn({ source: parent, origin: APP, data: { crew: "selected", ws: "", can: ["reclaim"] } }));
  const held = posted.slice(np).find(([x]) => x.crew === "select");
  checks.push(["intent: ...and goes to the app's origin once the app names it",
    !!held && held[0].ws === "WS-1" && held[1] === APP && !host.getAttribute("data-app-pending")]);
  click(chip);
  const m = posted.find(([x]) => x.crew === "reclaim");
  checks.push(["intent: once the app says can: [reclaim], the chip asks the app's wizard instead, naming the row",
    fetched.length === 2 && m && m[0].ws === "WS-1" && m[0].name === "shipped-one"]);
  checks.push(["intent: what names a workspace goes to the app's origin only",
    !!m && m[1] === APP && posted.every(([, o]) => o !== "*")]);
  // The diff chip (plan board-tmux-chips): the server's until the app says it
  // can diff, then the app's, naming the row, to the app's origin only.
  const nDiff = fetched.length;
  click(diffChip);
  checks.push(["intent: framed by an app that can reclaim but not diff, the diff chip still asks the server",
    fetched.length === nDiff + 1 && /a=diff/.test(fetched[fetched.length - 1]) && !posted.some(([x]) => x.crew === "diff")]);
  winListeners.forEach((fn) => fn({ source: parent, origin: APP, data: { crew: "selected", ws: "", can: ["reclaim", "diff"] } }));
  click(diffChip);
  const dm = posted.find(([x]) => x.crew === "diff");
  checks.push(["intent: once the app says can: [diff], the diff chip goes to the app, naming the row, and not to the server",
    fetched.length === nDiff + 1 && !!dm && dm[0].ws === "WS-1" && dm[0].name === "shipped-one" && dm[1] === APP]);
  // The shelf: a button for the app's Tray only once the app says it can pick
  // sprites, and the sprite the app's selected message names goes on #cat.
  {
    const shelf = byId.shelf, cat = byId.cat;
    const press = (type, ev = {}) => (shelf.on[type] || []).forEach((fn) => fn({ type, preventDefault() {}, ...ev }));
    const asks = () => posted.filter(([x]) => x.crew === "sprites");
    press("click");
    checks.push(["shelf: framed by an app that has not said it can pick sprites, the shelf is no button",
      !shelf.hasAttribute("data-pick") && asks().length === 0 && !cat.hasAttribute("data-sprite")]);
    const say = (data) => winListeners.forEach((fn) => fn({ source: parent, origin: APP, data: { crew: "selected", ws: "", ...data } }));
    say({ can: ["reclaim", "sprites"], sprite: "owl" });
    checks.push(["shelf: once the app can, the selected message's sprite goes on #cat and the shelf is a button",
      cat.getAttribute("data-sprite") === "owl" && shelf.getAttribute("data-pick") === "1" &&
      shelf.getAttribute("role") === "button" && shelf.getAttribute("tabindex") === "0"]);
    press("click");
    press("keydown", { key: "Enter" });
    press("keydown", { key: "a" });
    checks.push(["shelf: a click or Enter asks the app for its Tray, at the app's origin only",
      asks().length === 2 && asks().every(([, o]) => o === APP), JSON.stringify(asks())]);
    say({ can: ["reclaim", "sprites"], sprite: "<img onerror=x>" });
    say({ can: ["reclaim", "sprites"] });
    checks.push(["shelf: a sprite name that is not a plain id, or none, leaves #cat as it was",
      cat.getAttribute("data-sprite") === "owl"]);
    say({ can: ["reclaim", "sprites"], sprite: "robot" });
    checks.push(["shelf: a new choice in the app changes #cat", cat.getAttribute("data-sprite") === "robot"]);
  }
  // ⌘. in the app (selected with peek): the folded card opens for the visit,
  // and goes back to folded when the app shows something else.
  {
    host.querySelectorAll = () => [row];
    row.attrs.class = "row done fd";
    const say = (ws, peek) => winListeners.forEach((fn) => fn({ source: parent, origin: APP, data: { crew: "selected", ws, can: ["reclaim"], peek } }));
    say("WS-1", true);
    const opened = row.classList.contains("open") && host.getAttribute("data-peek") === "WS-1";
    say("WS-2", false);
    checks.push(["intent: a ⌘. visit opens a folded card, and the next selection folds it again",
      opened && !row.classList.contains("open") && host.getAttribute("data-peek") === "", row.attrs.class]);
    row.attrs.class = "row done fd open";
    say("WS-1", true);
    say("", false);
    checks.push(["intent: a card that was open before the visit stays open after it",
      row.classList.contains("open"), row.attrs.class]);
    row.attrs.class = "row done open";
    delete host.querySelectorAll;
  }
  // A pane row, framed: the app shows that workspace with the pane's terminal
  // up, and the server is not asked to focus anything.
  const pn = mk("div", { class: "pn agent work", "data-a": "pane", "data-x": "S-PANE-B" }, [mk("span", { class: "pk" }, [], "Claude")]);
  row.appendChild(pn);
  const nf2 = fetched.length;
  click(pn.children[0]);
  const ps = posted.filter(([x]) => x.crew === "select").pop();
  checks.push(["intent: framed, a pane row asks the app to show its workspace with that pane up, not the server",
    fetched.length === nf2 && !!ps && ps[0].ws === "WS-1" && ps[0].pane === "S-PANE-B" && ps[1] === APP, JSON.stringify(ps)]);
  // A notification in the footer, framed: the app shows its workspace with its pane.
  {
    const ni = mk("p", { class: "ni attend", "data-ws": "WS-9", "data-pane": "S-PANE-9" }, [mk("b", {}, [], "api · needs you")]);
    const bare = mk("p", { class: "ni done" }, [], "no workspace");
    const newsEl = byId.news;
    newsEl.appendChild(ni);
    newsEl.appendChild(bare);
    const nf4 = fetched.length, np4 = posted.length;
    newsEl.listeners.forEach((fn) => fn({ target: ni.children[0] }));
    const sel = posted.slice(np4).find(([x]) => x.crew === "select");
    checks.push(["intent: framed, a footer notification asks the app to show its workspace and pane",
      fetched.length === nf4 && !!sel && sel[0].ws === "WS-9" && sel[0].pane === "S-PANE-9" && sel[1] === APP, JSON.stringify(sel)]);
    const np5 = posted.length;
    newsEl.listeners.forEach((fn) => fn({ target: bare }));
    checks.push(["intent: a footer entry with no workspace does nothing", posted.length === np5 && fetched.length === nf4]);
  }
  // The armed chip's ×, and the ⋯ menu's Resume at reset: the app keeps resume.json.
  const armedEl = mk("span", { class: "chip sig armed", "data-a": "resume", "data-x": "off" }, [], "resumes 3:04 PM \u00d7");
  const armItem = mk("span", { class: "tki", "data-a": "resume", "data-x": "on" }, [], "Resume at reset");
  row.children[1].appendChild(armedEl);
  row.children[1].appendChild(armItem);
  const nf3 = fetched.length;
  click(armedEl);
  const off = posted.filter(([x]) => x.crew === "resume").pop();
  click(armItem);
  const on = posted.filter(([x]) => x.crew === "resume").pop();
  checks.push(["intent: framed, the armed chip disarms and the menu item arms, in the app, never through the server",
    fetched.length === nf3 && !!off && off[0].on === false && off[0].ws === "WS-1" && off[0].name === "shipped-one" &&
    off[1] === APP && !!on && on[0].on === true, JSON.stringify([off, on])]);
  // A failed click says why: the detail on the element and in a toast; and a
  // server that does not answer at all is said to be not reachable.
  const settle = () => new Promise((r) => setImmediate(r));
  const chip2 = mk("span", { class: "chip" }, [], "pr");
  row.children[1].appendChild(chip2);
  answer = () => Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, detail: "no PR on this row" }) });
  click(chip2);
  await settle(); await settle();
  const toast = byId["intent-toast"];
  checks.push(["intent: a refused click shows its detail on the chip and in a toast",
    chip2.title === "no PR on this row" && !!toast && toast.text === "no PR on this row" && toast.hidden === false &&
    chip2.classList.contains("bad"), JSON.stringify({ title: chip2.title, toast: toast && toast.text })]);
  answer = () => Promise.reject(new Error("connection refused"));
  click(chip2);
  await settle(); await settle();
  checks.push(["intent: a click the server never answers says the server is not reachable",
    chip2.title === "server not reachable" && toast.text === "server not reachable", chip2.title]);
  // The 4s restores: the title from before both failures, not the first one's.
  timers.splice(0).forEach((fn) => fn());
  checks.push(["intent: after two failures, the chip's title goes back to what it was before either",
    chip2.title === "" && chip2.getAttribute("data-why") === null, chip2.title]);
  // An app that never names its origin: after a while the held message is
  // dropped, and the toast says so.
  {
    const row3 = mk("div", { class: "row done open", "data-id": "WS-3" }, [mk("span", { class: "nm" }, [], "three")]);
    const host3 = mk("div", { id: "rows", "data-fold": "{}" }, [row3]);
    const t3 = [], b3 = mk("body"), ids3 = {};
    b3.appendChild = (c) => { ids3[c.id] = c; return c; };
    const box3 = {
      window: { parent: { postMessage: () => {} }, addEventListener: () => {} }, JSON, Math, encodeURIComponent, Promise,
      setTimeout: (fn, ms) => { t3.push([fn, ms]); return t3.length; }, clearTimeout: () => {},
      document: { head: mk("head"), body: b3, getElementById: (id) => (id === "rows" ? host3 : ids3[id] || null), createElement: (t) => mk(t) },
      fetch: () => Promise.reject(new Error("unused")),
    };
    createContext(box3);
    runInContext(readFileSync(join(HERE, "intent.js"), "utf8"), box3);
    box3.__boardIntent({ port: 4242, token: "t", parents: [APP] });
    host3.listeners.forEach((fn) => fn({ target: row3.children[0], preventDefault() {}, stopPropagation() {} }));
    const held3 = !!host3.getAttribute("data-app-pending");
    t3.filter(([, ms]) => ms === 3000).forEach(([fn]) => fn());
    checks.push(["intent: a held message the app never collects is dropped after 3s, with a toast saying so",
      held3 && !host3.getAttribute("data-app-pending") && ids3["intent-toast"]?.text === "the app didn't answer"]);
  }
}

// ---- deep-plan families: grouped, ordered by the most urgent member --------
{
  const R = (id, kind, extra = {}) => ({ id, name: id, kind, badge: "b", said: "", chips: [], frac: null, meta: "", ...extra });
  const grouped = (rows, quiet) => JSON.parse(crewTool("families", [],
    { input: JSON.stringify({ rows, quiet }) }));
  const plain = { rows: [R("a", "attend"), R("r", "running")], quiet: [R("q", "quiet")] };
  const same = grouped(plain.rows, plain.quiet);
  checks.push(["families: a board with no family comes back unchanged",
    JSON.stringify(same) === JSON.stringify(plain)]);
  const g = grouped([
    R("a1", "attend"),
    R("k2", "attend", { family: "F", famrole: "child", urgency: 1 }),
    R("r1", "running"),
    R("p", "done", { family: "F", famrole: "parent" }),
  ], [
    R("q1", "quiet"),
    R("k3", "quiet", { family: "F", famrole: "child" }),
    R("g1", "quiet", { family: "G", famrole: "child" }),
    R("g2", "quiet", { family: "G", famrole: "child" }),
  ]);
  const ids = g.rows.map(r => r.id);
  const fi = ids.indexOf("p");
  checks.push(["families: members sit together, the parent first",
    fi >= 0 && ids.slice(fi, fi + 3).join() === "p,k2,k3"]);
  checks.push(["families: the family sorts at its most urgent member's tier",
    fi < ids.indexOf("r1") && g.rows.find(r => r.id === "p").famtier === "attend"]);
  checks.push(["families: a quiet member is pulled up into its family",
    ids.includes("k3") && !g.quiet.some(r => r.id === "k3")]);
  checks.push(["families: children are marked to indent; the parent is not",
    g.rows.find(r => r.id === "k2").famkid === true && g.rows.find(r => r.id === "p").famkid === false]);
  checks.push(["families: an all-quiet family stays quiet, grouped, under its label",
    g.quiet.map(r => r.id).join() === "q1,g1,g2" && g.quiet[1].famlabel === "G" && !g.quiet[2].famlabel]);
  checks.push(["families: other rows keep their order", ids.indexOf("a1") < ids.indexOf("r1")]);

  // crew-board itself, on the plans-only path: plan rows carry the
  // family and come back grouped.
  const P = (s, ph, allow, fam) => ({ slug: s, root: "/w/" + s, phase: ph, gate: { allow, why: "" },
    progress: { total: 2, done: 0, blocked: [], open: [], next: { n: 1, title: "t" } }, ...(fam ? { family: fam } : {}) });
  const po = stateFrom({ plans: { "/w/x": P("x", "implementing", true),
    "/w/par": P("par", "implementing", true, { parent: "par", role: "parent" }),
    "/w/kid": P("kid", "review", false, { parent: "par", role: "child" }) } })
    .rows.map(r => [r.id, r.kind, r.famtier ?? ""]);
  checks.push(["families: crew-board with no workspaces groups plan rows at the family's tier",
    JSON.stringify(po) === JSON.stringify([["par", "running", "attend"], ["kid", "attend", "attend"], ["x", "running", ""]])]);

  render({ rows: [...g.rows, ...g.quiet], quietCount: g.quiet.length, quiet: "" });
  const html = els.rows.innerHTML;
  // The card that holds a family runs from its opening tag to the next card at
  // the top level; sub-rows are .row too, so "next card" is the next row not
  // marked kid.
  const cardOf = (h, id) => {
    const at = h.indexOf('data-id="' + id + '"');
    const start = h.lastIndexOf('<div class="row ', at);
    const rest = h.slice(at);
    const end = rest.search(/<div class="sect">|<div class="row (?![^"]*\bkid\b)/);
    return h.slice(start, end < 0 ? h.length : at + end);
  };
  const pc = cardOf(html, "p");
  checks.push(["families: the children sit inside the parent's card, each its own .row",
    /class="row done[^"]* fam fd open"[^>]*data-id="p" data-k="attend"/.test(html) &&
    /<div class="fold">[^]*<div class="kids">/.test(pc) &&
    /class="row attend[^"]* fam kid fd"[^>]*data-id="k2" data-k="attend" title="k2" data-in="p"/.test(pc) &&
    /class="row quiet[^"]* fam kid fd"[^>]*data-id="k3"[^>]*data-in="p"/.test(pc)]);
  checks.push(["families: the parent's badge rolls up its children, naming the one that needs you",
    /<span class="badge roll attend" title="k2 needs you">k2 needs you<\/span>/.test(pc)]);
  checks.push(["families: the quiet divider counts only rows below it",
    /<div class="sect">idle · 3<\/div>/.test(html) && html.indexOf('class="sect"') > html.indexOf('data-id="k3"')]);
  const gc = cardOf(html, "fam:G");
  checks.push(["families: a family with no parent row gets a shell card named by its label",
    /<div class="row quiet fam shell inert fd" data-id="fam:G" data-k="quiet" title="G"><div class="top" data-a="fold"><button type="button" class="caret" data-a="fold"[^>]*><\/button><span class="nm">G<\/span><span class="pips">.*?<\/span><span class="badge">2 plans<\/span>/.test(html) &&
    /data-id="g1"[^>]*data-in="fam:G"/.test(gc) && /data-id="g2"[^>]*data-in="fam:G"/.test(gc)]);

  // A child is one line until opened. One that needs you or is broken also
  // shows what it said and its first chip, filled, without being opened.
  const fr = (extra = {}) => [
    R("P", "running", { family: "F", famrole: "parent", famkid: false, ref: "w:p", chips: ["diff", "jump"] }),
    R("A", "attend", { family: "F", famrole: "child", famkid: true, ref: "w:a", said: "{{Inc 2}} needs your go-ahead.", chips: ["go 2", "diff", "jump"], branch: "dev/a" }),
    R("W", "running", { family: "F", famrole: "child", famkid: true, ref: "w:w", said: "Mid-turn.", chips: ["diff", "jump"] }),
  ];
  els.rows.attrs["data-fold"] = "{}";
  // A family card folds by the family's tier: a working parent holding a
  // child that needs you starts open, and keys its fold on that tier.
  render({ rows: fr().map((r) => ({ ...r, famtier: "attend" })), quiet: "" });
  checks.push(["fold: a working family card with a child waiting on you starts open",
    /class="row running[^"]* fam fd open"[^>]*data-id="P" data-k="attend"/.test(els.rows.innerHTML)]);
  render({ rows: fr(), quiet: "" });
  const fh = els.rows.innerHTML;
  const kA = cardOf(fh, "A").split('data-id="W"')[0], kW = cardOf(fh, "W");
  checks.push(["families: a child's header is its jump, and its caret the fold",
    /<div class="top kidhd loud jumps" data-a="jump"[^>]*><button type="button" class="caret" data-a="fold"/.test(kA) &&
    /<div class="top kidhd jumps" data-a="jump"[^>]*><button type="button" class="caret" data-a="fold"/.test(kW) &&
    !/data-x="select"/.test(fh) && !fh.includes('class="jmp"')]);
  checks.push(["families: a child that needs you shows its line and its filled button inline",
    /<div class="top kidhd loud[^"]*"[^]*<span class="chip pri"[^>]*>go 2<\/span><\/div><p class="said nest" data-a="fold">/.test(kA)]);
  checks.push(["families: a working child is one line: no inline button, no line",
    !/kidhd[^]*chip[^]*<\/div><div class="kbody"/.test(kW.split('<div class="kbody">')[0] + '<div class="kbody">') &&
    !kW.includes("said nest")]);
  checks.push(["families: every child carries its full card, closed",
    /<div class="kbody"><p class="said">/.test(kA) && /class="chip pri"[^>]*>go 2<\/span><span class="chip"/.test(kA.split('<div class="kbody">')[1]) &&
    /class="branch" data-a="code"/.test(kA) && !/ open"/.test(fh)]);
  // What was folded by hand survives a push. An id off the board keeps its
  // choice for a week (a workspace that drops out of one push), then goes.
  els.rows.attrs["data-fold"] = JSON.stringify({ W: [1, "running"], gone: [1, "quiet", Date.now()], old: [1, "quiet", Date.now() - 8 * 86400000] });
  render({ rows: fr(), quiet: "" });
  checks.push(["families: an opened child is still open after the next push",
    /class="row running[^"]* fam kid fd open"[^>]*data-id="W"/.test(els.rows.innerHTML) &&
    !/kid fd open"[^>]*data-id="A"/.test(els.rows.innerHTML)]);
  {
    const kept = JSON.parse(els.rows.attrs["data-fold"]);
    checks.push(["families: ...and the fold map keeps an id off the board for a week, then forgets it",
      Object.keys(kept).sort().join() === "W,gone" && kept.W[0] === 1, els.rows.attrs["data-fold"]]);
  }
  // A choice made by hand holds across a tier change: W folded while
  // running stays folded once it is broken, though broken opens by default.
  els.rows.attrs["data-fold"] = JSON.stringify({ W: [0, "running", Date.now()] });
  render({ rows: fr().map((r) => r.id === "W" ? { ...r, kind: "wilt" } : r), quiet: "" });
  checks.push(["fold: a card folded by hand stays folded when it changes tier",
    /kid fd"[^>]*data-id="W"/.test(els.rows.innerHTML) && JSON.parse(els.rows.attrs["data-fold"]).W[0] === 0]);
  els.rows.attrs["data-fold"] = "{}";
  render({ rows: [R("P2", "running", { family: "H", famrole: "parent", famkid: false, ref: "w" }),
    R("X", "wilt", { family: "H", famrole: "child", famkid: true, ref: "x", chips: ["checks"] }),
    R("Y", "wilt", { family: "H", famrole: "child", famkid: true, ref: "y", chips: ["jump"] })], quiet: "" });
  checks.push(["families: with nothing waiting, the rollup counts the broken",
    els.rows.innerHTML.includes('<span class="badge roll wilt">2 broken</span>')]);
  render({ rows: [R("P3", "running", { family: "J", famrole: "parent", famkid: false, ref: "w", badge: "working" }),
    R("Z", "running", { family: "J", famrole: "child", famkid: true, ref: "z" })], quiet: "" });
  render({ rows: [R("P4", "attend", { family: "K", famrole: "parent", famkid: false, ref: "w", badge: "gate shut" }),
    R("V", "wilt", { family: "K", famrole: "child", famkid: true, ref: "v" })], quiet: "" });
  checks.push(["families: a parent that needs you keeps saying so over a broken child",
    /data-id="P4"[^]*?<span class="badge">needs you<\/span>/.test(els.rows.innerHTML) && !els.rows.innerHTML.includes("roll")]);
  render({ rows: [R("P5", "running", { family: "L", famrole: "parent", famkid: false, ref: "w" }),
    R("NR", "quiet", { family: "L", famrole: "child", famkid: true, slug: "nr" })], quiet: "" });
  checks.push(["families: a child with no workspace ref folds from its header, with no arrow",
    /data-id="NR"[^>]*><div class="top kidhd" data-a="fold"><button type="button" class="caret" data-a="fold"/.test(els.rows.innerHTML) &&
    !/data-id="NR"[^>]*><div class="top kidhd" data-a="fold">(?:(?!<\/div>)[^])*class="go"/.test(els.rows.innerHTML)]);
  render({ rows: [R("P3", "running", { family: "J", famrole: "parent", famkid: false, ref: "w", badge: "working" }),
    R("Z", "running", { family: "J", famrole: "child", famkid: true, ref: "z" })], quiet: "" });
  checks.push(["families: with nothing to report, the parent keeps its own badge",
    /data-id="P3"[^]*?<span class="badge">working<\/span>/.test(els.rows.innerHTML) && !els.rows.innerHTML.includes("roll")]);

  // The FLIP on nested rows. A whole family climbs: the card slides, and its
  // child -- carried by the card -- must not slide the same distance again.
  // Then the child moves inside a card that stayed put: only the child slides.
  const fam2 = (order) => ({ rows: order.map((id) => id === "P"
    ? R("P", "running", { family: "F", famrole: "parent", famkid: false, ref: "w:p" })
    : id === "K" ? R("K", "running", { family: "F", famrole: "child", famkid: true, ref: "w:k" })
    : R(id, "running", { ref: "w:" + id })), quiet: "" });
  render(fam2(["o", "P", "K"]));
  STUB_GEO.push({ o: 0, P: 100, K: 140 }, { P: 0, K: 40, o: 200 });
  ANIMS.length = 0;
  render(fam2(["P", "K", "o"]));
  const slid = (id) => ANIMS.filter((a) => a.id === id).map((a) => JSON.stringify(a.frames[0]));
  checks.push(["families: a climbing family slides its card, not its child a second time",
    /translateY\(100px\)/.test(slid("P").join()) && slid("K").length === 0]);
  STUB_GEO.push({ P: 0, K: 40, o: 200 }, { P: 0, K: 70, o: 200 });
  ANIMS.length = 0;
  render(fam2(["P", "K", "o"]));
  checks.push(["families: a child that moved inside a still card slides by its own distance",
    slid("P").length === 0 && /translateY\(-30px\)/.test(slid("K").join())]);
  STUB_GEO.length = 0;
}

// tidy/adopt and crew-board-diag have no check here: both were Python only,
// for the Dock board the Rust retired (state.rs).

// ---- crew-color: a family's shades, and the colors from before ------------
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "crew-color-fam-"));
  const env = { ...process.env, XDG_CACHE_HOME: join(tmp, "cache") };
  const [P, A, B] = ["p", "a", "b"].map(n => { const d = join(tmp, n); fs.mkdirSync(d); return d; });
  const cc = (...a) => crewTool("crew-color", a, { env });
  // Not trim(): a member restored to no color ends its line in a bare tab.
  const lines = out => Object.fromEntries(out.split("\n").filter(Boolean).map(l => l.split("\t")));
  cc("assign", A);
  const before = cc("peek", A).trim();
  const fam = lines(cc("family", P, A, B));
  checks.push(["crew-color: a family's children take shades, distinct from the parent and each other",
    /^#[0-9A-F]{6}$/.test(fam[A]) && /^#[0-9A-F]{6}$/.test(fam[B]) &&
    new Set([fam[P], fam[A], fam[B]]).size === 3 && fam[A] !== before]);
  checks.push(["crew-color: forming a family again changes nothing",
    JSON.stringify(lines(cc("family", P, A, B))) === JSON.stringify(fam)]);
  const back = lines(cc("unfamily", "--stale"));
  checks.push(["crew-color: a closed family gives each member its color from before",
    back[A] === before && back[B] === "" && cc("peek", A).trim() === before && cc("peek", B).trim() === ""]);
  checks.push(["crew-color: --stale spares a family still named",
    (cc("family", P, A, B), cc("unfamily", "--stale", P).trim() === "")]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- a fast build agrees with a full one -----------------------------------
// If they disagree, the board quietly shows the wrong branch. Compared on a
// fixed machine, not the live one: two live builds seconds apart race every
// agent and plan that moves between them. A fast build reads the same
// registry, and must agree.
{
  const m = new TmuxMachine("fast");
  const home = join(m.root, "home"), wt = join(m.root, "wt");
  mkdirSync(wt, { recursive: true });
  const [WA, WB, WC] = ["FA570000-AAAA-4AAA-8AAA-0000000000A1", "FA570000-BBBB-4BBB-8BBB-0000000000B2", "FA570000-CCCC-4CCC-8CCC-0000000000C3"];
  const PA = "FA57FA57-AAAA-4AAA-8AAA-0000000000A1";
  m.workspace(WA, "busy", wt, { description: "ci:pass", pr: { n: 41, state: "OPEN", url: "https://github.com/o/r/pull/41" } });
  m.workspace(WB, "merged", wt, { description: "gone:merged" });
  m.workspace(WC, "idle", wt);
  m.pane(PA, WA, wt, { jobs: ["zsh", "claude"] });
  paneFile(home, PA, WA, "working", "sess-a");
  const env = { ...process.env, HOME: home, ...m.env(), PATH: "/usr/bin:/bin:" + dirname(process.execPath) };
  const build = (...a) => JSON.parse(runTool("crew-board", ["state", "--json", ...a], { env }));
  const full = build(), fast = build("--fast");
  const key = (d) => JSON.stringify((d.rows || []).map((r) =>
    [r.id, r.kind, r.branch, r.pr, r.pr_url, r.dirty, r.meta, r.chips, (r.panes || []).map((p) => p.state)]));
  const a = (full.rows || []).find((r) => r.id === WA) || {};
  checks.push(["a fast build agrees with a full build (tmux)", key(fast) === key(full) && full.rows.length === 3 &&
    a.kind === "running" && a.pr_url === "https://github.com/o/r/pull/41", key(full) + "\n" + key(fast)]);
  checks.push(["a fast build carries the same notifications as a full build (tmux)", JSON.stringify(fast.notes) === JSON.stringify(full.notes)]);
}
// ---- goldens: judgments print the bytes they always have ------------------
// Fixtures through odd types and non-ASCII, held to golden files recorded from crew's retired Python
// (crew/tools/golden/README.md).
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "board-parity-"));
  const golden = await import("../tools/golden.mjs");
  const golds = [];
  const gold = (name, text) => golds.push([name, golden.expect(name, text)[0]]);
  const one = (name, args, opts = {}) => runTool(name + ".py", args, opts);
  const NOW = 1790000000.25;
  const jfx = join(tmp, "j.json");
  fs.writeFileSync(jfx, JSON.stringify({ now: NOW, threshold: 0.5,
    workspaces: [{ cwd: "/w/a" }, { cwd: "/w/b", running: true }, { cwd: "/w/c" }, { cwd: "/w/d" }, { cwd: "/w/e" }, {}],
    cache: { "/w/a": { at: NOW - 10, stuck: 0.5, urgency: 2 }, "/w/b": { at: NOW - 10, stuck: 0.9 },
      "/w/c": { at: NOW - 999999, stuck: 1 }, "/w/d": { at: String(NOW), stuck: "0.75", urgency: "1e1" },
      "/w/e": { at: NOW, stuck: "nope", urgency: [] } } }));
  gold("board/judgments-apply.txt", one("judgments", ["--apply", jfx]));
  // The writer: the records into a cache, read back as bytes (times aside).
  const rec = (file) => {
    const env = { ...process.env, CREW_JUDGMENTS_FILE: file };
    for (const [cwd, size, extra, vals] of [["/w/a", "12", "0.4", { stuck: 0.25, urgency: "3" }], ["/w/b", "", null, {}],
      ["/w/ü", "7", "x", { blocked: 1, stuck: true }]]) {
      const args = ["--record", cwd, size, ...(extra == null ? [] : [extra])];
      runTool("judgments.py", args, { input: JSON.stringify(vals), env });
    }
    return fs.readFileSync(file, "utf8").replace(/"at": [0-9.e+]+/g, '"at": T');
  };
  gold("board/judgments-record.json", rec(join(tmp, "jr.json")));
  checks.push(["golden: judgments --apply and --record print their goldens' bytes", golds.every(([, ok]) => ok),
    golds.filter(([, ok]) => !ok).map(([n]) => n).join(", ")]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- goldens: the ranking ---------------------------------------------------
// One fixture through every tier (asked, review, gate shut, ci failed, check
// failed, blocked, working, merged, plan done, quiet), signals, a family, and
// the plans-only path without workspaces, JSON and text, held to goldens
// with the clock line set aside. They were recorded from crew's retired
// Python; the Feed's fields and the plans-only line were recorded again when
// the cmux backend went.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(join(os.tmpdir(), "board-rank-parity-"));
  const FX = {"plans": {"/w/f": {"slug": "f", "root": "/w/f", "phase": "implementing", "gate": {"allow": true, "why": ""}, "progress": {"total": 3, "done": 1, "blocked": [], "open": [{"n": 2, "title": "t"}], "next": null}, "checksOutstanding": [{"n": 2, "id": "test-a", "kind": "test", "status": "fail"}]}, "/w/g": {"slug": "g", "root": "/w/g", "phase": "implementing", "gate": {"allow": false, "why": "Alignment check not taken."}, "progress": {"total": 4, "done": 2, "blocked": [], "open": [], "next": {"n": 3, "title": "Gate me"}}, "family": {"parent": "g", "role": "parent", "go": "human", "holds": {"k": "wait for the schema", "b": "a second"}}}, "/w/k": {"slug": "k", "root": "/w/k", "phase": "implementing", "gate": {"allow": false, "why": "Its go is the parent's to give (g)."}, "progress": {"total": 2, "done": 0, "blocked": [], "open": [], "next": {"n": 1, "title": "Owned"}}, "family": {"parent": "g", "role": "child", "go": "parent", "holds": {}}}, "/w/r": {"slug": "r", "root": "/w/r", "phase": "review", "gate": {"allow": false, "why": ""}, "progress": {"total": 0, "done": 0, "blocked": [], "open": [], "next": null}}, "/w/b": {"slug": "b", "root": "/w/b", "phase": "implementing", "gate": {"allow": true, "why": ""}, "progress": {"total": 2, "done": 0, "blocked": [{"title": "Blk", "note": null}], "open": [], "next": null}, "family": {"parent": "g", "role": "child"}}, "/w/d": {"slug": "d", "root": "/w/d", "phase": "done", "gate": {"allow": true, "why": ""}, "progress": {"total": 2, "done": 2, "blocked": [], "open": [], "next": null}}}, "workspaces": [{"id": "f", "title": "f PROJ-12", "cwd": "/w/f", "desc": "ci:pass review:approved planinc:1/3 plannext:2 planpath:x", "running": true, "branch": "dev/f", "pr": "#5", "dirty": false, "commits": [{"at": 1, "s": "x"}], "pr_url": "https://x/pull/5"}, {"id": "g", "title": "g", "cwd": "/w/g", "desc": "pr:draft jira:in-review", "running": false, "branch": "none", "pr": "none", "dirty": true}, {"id": "r", "title": "r", "cwd": "/w/r", "desc": "phase:waiting", "running": false, "branch": "", "pr": "none", "dirty": false}, {"id": "b", "title": "b", "cwd": "/w/b", "desc": "", "running": false, "branch": "b", "pr": "none", "dirty": false}, {"id": "c", "title": "c", "cwd": "/w/c", "desc": "ci:fail stack:ready sandbox:running", "running": false, "branch": "none", "pr": "#9", "dirty": false}, {"id": "m", "title": "m", "cwd": "/w/m", "desc": "gone:merged", "running": false, "branch": "m", "pr": "none", "dirty": false}, {"id": "d", "title": "d", "cwd": "/w/d", "desc": "", "running": false, "branch": "d", "pr": "none", "dirty": false}, {"id": "k", "title": "k", "cwd": "/w/k", "desc": "plannext:1", "running": false, "branch": "k", "pr": "none", "dirty": false}, {"id": "q", "title": "quiet one", "cwd": "/w/q", "desc": "", "running": false, "branch": "q", "pr": "#3", "dirty": true, "pr_state": "open", "color": "#123456", "selected": true}]};
  const noPlans = { plans: FX.plans };
  const out = (fx, json) => {
    const f = join(tmp, "fx.json");
    fs.writeFileSync(f, JSON.stringify(fx));
    const args = ["state", ...(json ? ["--json"] : []), "--fixture", f];
    return runTool("crew-board", args)
      .replace(/"stamp": "[0-9:]+"/, '"stamp": "T"').replace(/^\d\d:\d\d:\d\d · /, "T · ");
  };
  {
    const f = join(tmp, "fx-tmux.json");
    fs.writeFileSync(f, JSON.stringify(noPlans));
    const d = JSON.parse(runTool("crew-board", ["state", "--json", "--fixture", f]));
    checks.push(["the plans-only path says the app's tmux has no workspaces yet, and ranks the plans' rows",
      d.stale === true && d.quiet === "no workspaces on the app's tmux yet — plan state only" &&
      d.rows.length === Object.keys(noPlans.plans).length, d.quiet]);
  }
  const golden = await import("../tools/golden.mjs");
  const golds = [];
  const same = (fx, json) => {
    const name = `board/rank-${fx === FX ? "full" : "plans-only"}.${json ? "json" : "txt"}`;
    const [ok, want] = golden.expect(name, out(fx, json));
    if (!ok) console.log(`  --   rank golden ${name}\n       want ${want.slice(0, 400)}`);
    golds.push([name, ok]);
    return ok; };
  checks.push(["golden: state --json ranks every tier", same(FX, true)]);
  checks.push(["golden: ...and the plans-only path, from plans alone", same(noPlans, true)]);
  checks.push(["golden: ...and the text listing", same(FX, false) && same(noPlans, false)]);
  // An unknown subcommand prints the docstring and exits 2.
  const ur = (() => { const [cmd, ...pre] = tool("crew-board");
    try { execFileSync(cmd, [...pre, "bogus"], { encoding: "utf8", env: toolEnv(process.env) });
      return "exit 0"; } catch (e) { return `exit ${e.status}\n${e.stdout}`; } })();
  checks.push(["golden: an unknown subcommand prints the usage and exits 2", ur.startsWith("exit 2\n")]);
  golds.push(["board/usage.txt", golden.expect("board/usage.txt", ur)[0]]);
  checks.push(["golden: ranking, the plans-only path, the text listing and usage match their goldens",
    golds.every(([, ok]) => ok), golds.filter(([, ok]) => !ok).map(([n]) => n).join(", ")]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- a delegated child: who goes, on both rank paths ------------------------
// status --json's family.go says whose go a child's is. Delegated to the
// parent, the gate-shut chip reads 'parent goes · inc N' and the sentence names
// the parent; anyone else keeps `go N`. A parent row lists its written holds.
{
  const P = (s, allow, fam) => ({ slug: s, root: "/w/" + s, phase: "implementing",
    gate: { allow, why: allow ? "" : "No increment is authorized." },
    progress: { total: 3, done: 1, blocked: [], open: allow ? [{ n: 2, title: "t" }] : [], next: { n: 2, title: "Wire it" } },
    family: { parent: "par", holds: {}, ...fam } });
  const pb = { "/w/par": P("par", true, { role: "parent", go: "human", holds: { kid: "wait for the schema" } }),
    "/w/kid": P("kid", false, { role: "child", go: "parent" }),
    "/w/own": P("own", false, { role: "child", go: "human" }) };
  const W = (s, desc = "") => ({ id: s, title: s, cwd: "/w/" + s, desc, running: false,
    branch: "none", pr: "none", dirty: false });
  const live = Object.fromEntries(stateFrom({ plans: pb, workspaces: [W("par"), W("kid", "plannext:2"), W("own")] })
    .rows.map(r => [r.id, r]));
  const off = Object.fromEntries(stateFrom({ plans: pb }).rows.map(r => [r.id, r]));
  for (const [path, rows] of [["", live], [" (plans only)", off]]) {
    checks.push(["delegated: a child whose go is the parent's offers 'parent goes · inc 2'" + path,
      rows.kid.chips[0] === "parent goes \u00b7 inc 2" && rows.kid.badge === "gate shut"]);
    checks.push(["delegated: ...and says the parent is expected to give it, and you still can" + path,
      rows.kid.said === "{{Wire it}} waits on its go from the parent, par. You can still give it."]);
    checks.push(["delegated: a child whose go is a person's keeps `go 2`" + path,
      rows.own.chips[0] === "go 2" && rows.own.said.startsWith("{{Wire it}} needs your go-ahead.")]);
    checks.push(["delegated: the parent row shows the hold it wrote" + path,
      rows.par.meta.includes("held kid: wait for the schema") && !rows.kid.meta.includes("held")]);
  }
  checks.push(["delegated: the plannext signal does not repeat the owner chip as a second go",
    !(live.kid.signals || []).some(e => e.a === "go")]);
  render({ rows: [live.kid], quiet: "" });
  checks.push(["delegated: the chip renders titled by its label, which is what mutes it",
    els.rows.innerHTML.includes('title="parent goes \u00b7 inc 2">parent goes \u00b7 inc 2</span>')]);
}

// ---- failed validation ranks wilt, on both rank paths ----------------------
{
  const P = (s, ph, chk) => ({ slug: s, root: "/w/" + s, phase: ph, gate: { allow: true, why: "" },
    progress: { total: 3, done: 1, blocked: [], open: [{ n: 2, title: "t" }], next: null },
    checksOutstanding: chk });
  const pb = { "/w/f": P("f", "implementing", [{ n: 2, id: "test-a", kind: "test", status: "fail" }]),
    "/w/l": P("l", "implementing", [{ n: 2, id: "e2e-b", kind: "e2e", status: "lost" }]),
    "/w/p": P("p", "implementing", [{ n: 2, id: "test-c", kind: "test", status: "pending" }]),
    "/w/d": P("d", "done", [{ n: 3, id: "test-d", kind: "test", status: "fail" }]) };
  const W = (s, running) => ({ id: s, title: s, cwd: "/w/" + s, desc: "", running,
    branch: "none", pr: "none", dirty: false });
  const all = stateFrom({ plans: pb, workspaces: [W("f", true), W("l", false), W("p", true), W("d", false), W("q", false)] }).rows;
  const po = stateFrom({ plans: pb }).rows;
  const out = {
    rank: Object.fromEntries(all.map(r => [r.id, [r.kind, r.badge, r.said]])),
    plans: Object.fromEntries(po.map(r => [r.id, [r.kind, r.badge]])),
    keys: Object.keys(all.find(r => r.id === "f")),
    chips: Object.fromEntries(all.map(r => [r.id, r.chips])),
  };
  checks.push(["checks: a failed check ranks wilt even mid-turn, naming it",
    out.rank.f[0] === "wilt" && out.rank.f[1] === "check failed" && out.rank.f[2].includes("`test-a`")]);
  checks.push(["checks: a lost runner ranks wilt too", out.rank.l[0] === "wilt" && out.rank.l[1] === "check failed"]);
  checks.push(["checks: a pending check leaves the row working", out.rank.p[1] === "working"]);
  checks.push(["checks: a done plan never climbs back to wilt", out.rank.d[0] === "done"]);
  checks.push(["checks: the plans-only path agrees",
    out.plans.f[1] === "check failed" && out.plans.l[1] === "check failed" && out.plans.p[1] === "working" && out.plans.d[0] === "done"]);
  checks.push(["wake: every row, tiered and quiet, ends with the wake chip",
    Object.keys(out.chips).length === 5 && Object.values(out.chips).every(c => c[c.length - 1] === "wake") &&
    out.chips.q[0] === "jump" && out.chips.f[0] !== "wake"]);
  checks.push(["rank: a row carries no commits or subject (they fed only the retired news)",
    !out.keys.includes("commits") && !out.keys.includes("subject"), out.keys.join(",")]);
}

// ---- browser and claiming checks: a card for a person's answer, a thumbnail for a failure ----
{
  const P = (s, chk, incChecks) => ({ slug: s, root: "/w/" + s, phase: "implementing", gate: { allow: true, why: "" },
    progress: { total: 3, done: 1, blocked: [], open: [{ n: 2, title: "t" }], next: null },
    checksOutstanding: chk, increments: [{ n: 2, title: "t", status: "working", checks: incChecks }] });
  const pb = {
    "/w/a": P("a", [{ n: 2, id: "qa", kind: "e2e", status: "needs-value" }],
      [{ id: "qa", kind: "e2e", status: "needs-value", ask: { question: "Which QA env?", name: "QA_ENV", choices: ["qa-1"] } }]),
    "/w/r": P("r", [{ n: 2, id: "qa", kind: "e2e", status: "running" }],
      [{ id: "qa", kind: "e2e", status: "running", ask: { question: "Pick a variant", name: "V", choices: [] } }]),
    "/w/b": P("b", [{ n: 2, id: "flow", kind: "browser", status: "fail" }],
      [{ id: "flow", kind: "browser", status: "fail", evidence: { dir: "inc2-flow-17", latest: "frame-0004.png", frames: 4 } }]),
    "/w/t": P("t", [{ n: 2, id: "unit", kind: "test", status: "fail" }], [{ id: "unit", kind: "test", status: "fail" }]),
  };
  const W = s => ({ id: s, title: s, cwd: "/w/" + s, desc: "", running: true, branch: "none", pr: "none", dirty: false });
  const live = Object.fromEntries(stateFrom({ plans: pb, workspaces: ["a", "r", "b", "t"].map(W) }).rows.map(r => [r.id, r]));
  const off = Object.fromEntries(stateFrom({ plans: pb }).rows.map(r => [r.id, r]));
  for (const [path, rows] of [["", live], [" (plans only)", off]]) {
    checks.push(["claims: a check parked on a person's answer is an attend card naming its question" + path,
      rows.a.kind === "attend" && rows.a.badge === "needs a value" &&
      rows.a.said.startsWith("{{Increment 2's check `qa` asks: Which QA env?}}") && rows.a.chips[0] === "plan"]);
    checks.push(["claims: so is a running claim with its question open" + path,
      rows.r.badge === "needs a value" && /asks: Pick a variant/.test(rows.r.said)]);
    checks.push(["browser: a failed browser check keeps its card and carries its last frame" + path,
      rows.b.badge === "check failed" && rows.b.thumb === "/plan-evidence/b/inc2-flow-17/frame-0004.png"]);
    checks.push(["browser: a failed check with no frames carries no thumbnail" + path,
      rows.t.badge === "check failed" && !("thumb" in rows.t)]);
  }
  render({ rows: [live.b], quiet: "" });
  checks.push(["browser: the card draws the frame from the intent server",
    els.rows.innerHTML.includes('<img class="thumb"') && els.rows.innerHTML.includes('src="/plan-evidence/b/inc2-flow-17/frame-0004.png"')]);
  render({ rows: [{ ...live.b, thumb: "javascript:alert(1)" }], quiet: "" });
  checks.push(["browser: a thumb that is not an evidence path is not drawn", !els.rows.innerHTML.includes('<img class="thumb"')]);
}

// ---- a card's panes: two Claudes and a terminal ----------------------------
{
  const ago4 = Date.now() - 4 * 60 * 1000 - 5000;
  const panes = [
    { surface: "S-A", kind: "claude", state: "needs_input", since: ago4, asked: false, what: "Claude Code", plan: "pl" },
    { surface: "S-B", kind: "claude", state: "working", since: Date.now() - 1000, asked: false, what: "Claude Code" },
    { surface: "S-T", kind: "term", state: "shell", since: 0, asked: false, what: "cargo <test>", outside: true },
  ];
  const R = (id, extra) => ({ id, name: id, kind: "attend", badge: "asked you", said: "Waiting on an answer.",
    chips: ["jump", "plan"], frac: null, meta: "", ref: "workspace:1", cwd: "/w/" + id, panes, ...extra });
  render({ rows: [R("pc"), R("pm", { kind: "running", tuck: "mute" }), R("pq", { kind: "quiet", chips: ["jump"] })], quiet: "" });
  const h = els.rows.innerHTML;
  const cardOf = (id) => { const at = h.indexOf('data-id="' + id + '"'), nx = h.indexOf('<div class="row ', at + 1);
    return h.slice(at, nx > 0 ? nx : undefined); };
  const pc = cardOf("pc"), pm = cardOf("pm"), pq = cardOf("pq");
  const rowsOf = (c) => [...c.matchAll(/<div class="pn ([^"]*)" data-a="pane" data-x="([^"]*)"[^>]*>(.*?)<\/div>/g)];
  const pr = rowsOf(pc);
  checks.push(["panes: a card lists every pane as a thin row, in the order given, each focusing its own surface",
    pr.length === 3 && pr.map((m) => m[2]).join() === "S-A,S-B,S-T", pc.slice(0, 900)]);
  checks.push(["panes: a waiting Claude says so and for how long; a working one says working, with no clock",
    /^agent wait$/.test(pr[0][1]) && />Claude<\/span><span class="pw">needs you · 4m</.test(pr[0][3]) &&
    /^agent work$/.test(pr[1][1]) && />working</.test(pr[1][3]) && !/\dm</.test(pr[1][3]), pr.map((m) => m[0]).join("\n")]);
  checks.push(["panes: a terminal shows what it is running, escaped, behind a chevron",
    /^term sh$/.test(pr[2][1]) && /<svg class="pg"/.test(pr[2][3]) && /cargo &lt;test&gt;/.test(pr[2][3])]);
  checks.push(["panes: [plan] and [outside] sit on their own pane, not in the button row",
    /class="ptag plan"/.test(pr[0][3]) && !/ptag/.test(pr[1][3]) && /class="ptag outside"/.test(pr[2][3]) &&
    !/chip pane/.test(pc)]);
  checks.push(["panes: the list sits between what was said and the buttons",
    pc.indexOf('class="said"') < pc.indexOf('class="pns"') && pc.indexOf('class="pns"') < pc.indexOf('class="chips"')]);
  checks.push(["panes: a muted card keeps its compact look: no list, its tags as chips",
    !/class="pns"/.test(pm) && /chip pane plan" data-a="pane" data-x="S-A"/.test(pm) &&
    /chip pane outside" data-a="pane" data-x="S-T"/.test(pm), pm.slice(0, 900)]);
  checks.push(["panes: a quiet row stays one line, with no pane list", !/class="pns"|chip pane/.test(pq)]);
  render({ rows: [R("pa", { panes: [{ surface: "S-Q", kind: "claude", state: "idle", since: ago4, asked: true, what: "" }] })], quiet: "" });
  checks.push(["panes: a Claude that asked you at turn end reads as waiting",
    /class="pn agent wait"[^>]*>.*?asked you · 4m</.test(els.rows.innerHTML), els.rows.innerHTML.slice(0, 900)]);
}
// ---- a pane's vendor glyph: other harnesses and profiles ---------------------
{
  const panes = [
    { surface: "S-C", kind: "claude", state: "idle", since: 0, asked: false, what: "" },
    { surface: "S-G", kind: "agy", state: "working", since: 0, asked: false, what: "", model: "gemini-4-neon", ungated: true },
    { surface: "S-R", kind: "claude", state: "needs_input", since: 0, asked: false, what: "", model: "opus", profile: "lab", slots: "opus → <qwen>" },
    { surface: "S-O", kind: "opencode", state: "idle", since: 0, asked: false, what: "", model: "openai/gpt-6-mini" },
    { surface: "S-X", kind: "opencode", state: "idle", since: 0, asked: false, what: "", model: "opencode/big-pickle-free" },
    { surface: "S-N", kind: "aider", state: "idle", since: 0, asked: false, what: "" },
  ];
  render({ rows: [{ id: "vg", name: "vg", kind: "attend", badge: "", said: "", chips: ["jump"], frac: null, meta: "", ref: "workspace:1", cwd: "/w", panes }], quiet: "" });
  const h = els.rows.innerHTML;
  const row = (s) => (h.match(new RegExp('<div class="pn ([^"]*)" data-a="pane" data-x="' + s + '" title="([^"]*)">(.*?)</div>')) || []);
  checks.push(["glyphs: plain Claude keeps its state dot and no glyph",
    /<span class="pg"><\/span>/.test(row("S-C")[3] || "") && !/class="pv/.test(row("S-C")[3] || ""), row("S-C")[0]]);
  checks.push(["glyphs: agy wears the google glyph in the dot's place, its model in the tooltip, and an ungated mark",
    /^<svg class="pv google"/.test(row("S-G")[3] || "") && /gemini-4-neon/.test(row("S-G")[2] || "") &&
    /class="pu"/.test(row("S-G")[3] || "") && /ungated/.test(row("S-G")[2] || ""), row("S-G")[0]]);
  checks.push(["glyphs: a profile pane wears the router glyph, its tooltip naming the profile and its slot map, escaped",
    /^<svg class="pv router"/.test(row("S-R")[3] || "") && /profile lab \(opus → &lt;qwen&gt;\)/.test(row("S-R")[2] || "") &&
    !/class="pu"/.test(row("S-R")[3] || ""), row("S-R")[0]]);
  checks.push(["glyphs: OpenCode names its provider by model prefix, else its own glyph; an unknown harness gets the generic one",
    /^<svg class="pv openai"/.test(row("S-O")[3] || "") && /^<svg class="pv opencode"/.test(row("S-X")[3] || "") &&
    /^<svg class="pv agent"/.test(row("S-N")[3] || "") && />aider</.test(row("S-N")[3] || ""), [row("S-O")[0], row("S-X")[0], row("S-N")[0]].join("\n")]);
}
// ---- a pane's background sub-agents and runs ------------------------------
{
  const start = Date.now() - 7 * 60 * 1000;
  const panes = [
    { surface: "S-A", kind: "claude", state: "working", since: start, asked: false, what: "" },
    { surface: "S-B", kind: "claude", state: "idle", since: start, asked: false, what: "" },
  ];
  const ag = (id, extra) => ({ surface: "S-A", session: "sess-1", id, kind: "agent", label: id, state: "running", start, end: null, ...extra });
  const agents = [
    ag("a1", { label: "Lookout <review>", model: "sonnet" }),
    ag("wf_1", { kind: "workflow", label: "review-changes", phase: "Verify", k: 3, n: 8 }),
    ag("a2", { surface: "s-b", label: "judge", state: "done", end: start + 90 * 1000, badge: "8" }),
    ag("a3", { label: "gone quiet", state: "unknown" }),
  ];
  const shellRow = ag("b3", { kind: "shell", label: "sleep 20" });
  const R = (id, extra) => ({ id, name: id, kind: "running", badge: "working", said: "Mid-turn.", chips: ["jump"],
    frac: null, meta: "", ref: "workspace:1", cwd: "/w/" + id, panes, agents, ...extra });
  render({ rows: [R("ag", { agentsMore: 2, agentNotices: [{ surface: "S-B", kind: "missing", taskType: "teammate", text: "2 background tasks from teammate: no adapter" }] })], quiet: "" });
  const h = els.rows.innerHTML;
  const rowsOf = [...h.matchAll(/<div class="ag ([^"]*)"( data-a="(agent|run)" data-x="([^"]*)" data-path="([^"]*)")?[^>]*>(.*?)<\/div>/g)];
  const byId = (x) => rowsOf.find((m) => m[4] === x) || [];
  checks.push(["agents: each sub-agent and run is a row under the pane that started them, in the order given",
    h.indexOf('data-x="S-A"') < h.indexOf('data-x="a1"') && h.indexOf('data-x="a1"') < h.indexOf('data-x="wf_1"') &&
    h.indexOf('data-x="wf_1"') < h.indexOf('data-x="S-B"') && h.indexOf('data-x="S-B"') < h.indexOf('data-x="a2"'), h.slice(0, 1500)]);
  checks.push(["agents: a label is escaped, and a lone agent shows its model and opens its transcript",
    /Lookout &lt;review&gt;/.test(byId("a1")[6] || "") && /class="aw">sonnet</.test(byId("a1")[6] || "") &&
    byId("a1")[3] === "agent" && byId("a1")[5] === "/agent/sess-1/a1" && !/<review>/.test(h)]);
  checks.push(["agents: a run shows its phase and k/n, its ring drawn to k of n, and opens the run page",
    byId("wf_1")[3] === "run" && byId("wf_1")[5] === "/run/sess-1/wf_1" && /class="aw">Verify · 3\/8</.test(byId("wf_1")[6] || "") &&
    /class="at0"/.test(byId("wf_1")[6] || "") && /stroke-dasharray="10\.60 28\.27"/.test(byId("wf_1")[6] || ""), byId("wf_1")[6]]);
  checks.push(["agents: running rows tick their own elapsed time; a finished one shows how long it ran and its badge",
    /class="aw at" data-t0="\d+">7m</.test(byId("a1")[6] || "") && /data-t1="\d+">1m</.test(byId("a2")[6] || "") &&
    /class="ab">8</.test(byId("a2")[6] || "") && /^ok/.test(byId("a2")[1] || ""), byId("a2")[6]]);
  checks.push(["agents: a run with no word is dashed, not running", /^unk/.test(byId("a3")[1] || "") && /stroke-dasharray="2 2"/.test(byId("a3")[6] || "")]);
  checks.push(["agents: past four rows the card says +N more, and a notice row says what no adapter reads",
    /class="ag more"><span class="aw">\+2 more</.test(h) && /class="ag note"[^>]*><svg[^]*?2 background tasks from teammate: no adapter/.test(h)]);
  checks.push(["agents: a notice row offers Create adapter, named by its task type",
    /<span class="ptag mk" data-a="adapter" data-x="teammate"[^>]*>Create adapter</.test(h), h.slice(h.indexOf('class="ag note'), h.indexOf('class="ag note') + 500)]);
  render({ rows: [R("ag", { agents })], quiet: "" });
  checks.push(["agents: pushing the same rows again draws no arrival animation", !/class="ag [^"]*\bnew\b/.test(els.rows.innerHTML)]);
  render({ rows: [R("ag", { agents: agents.concat([ag("a9", { label: "late" })]) })], quiet: "" });
  const h2 = els.rows.innerHTML;
  checks.push(["agents: only a row that just arrived animates in",
    /class="ag run new" data-a="agent" data-x="a9"/.test(h2) && /class="ag run" data-a="agent" data-x="a1"/.test(h2), h2.slice(0, 1200)]);
  render({ rows: [R("ag", { kind: "wilt", agents: [shellRow] })], quiet: "" });
  checks.push(["agents: a shell a sub-agent left running is a row with no link",
    /class="ag run (new )?sh" data-a="none" title="A command a sub-agent left running: sleep 20"/.test(els.rows.innerHTML) && !/data-x="b3"/.test(els.rows.innerHTML), els.rows.innerHTML.slice(els.rows.innerHTML.indexOf('class="ag'), els.rows.innerHTML.indexOf('class="ag') + 300)]);
  render({ rows: [R("ag", { kind: "attend", agents: [ag("a1", { label: "Lookout review", needsYou: true, model: "sonnet" })] })], quiet: "" });
  checks.push(["agents: an agent stopped on a permission prompt is an amber row that says so",
    /class="ag need( new)?" data-a="agent" data-x="a1"[^>]*>[^]*?<span class="aw nd">needs you</.test(els.rows.innerHTML), els.rows.innerHTML.slice(els.rows.innerHTML.indexOf('class="ag'), els.rows.innerHTML.indexOf('class="ag') + 300)]);
  render({ rows: [R("am", { tuck: "mute" })], quiet: "" });
  checks.push(["agents: a muted card draws no rows", !/class="ag /.test(els.rows.innerHTML)]);
  render({ rows: [R("as", { agentsMore: 3, agentsMoreSession: "sess-1",
    agentSessions: [{ surface: "S-A", session: "sess-1" }, { surface: "S-B", session: "../x" }] })], quiet: "" });
  const hs = els.rows.innerHTML;
  const allRows = [...hs.matchAll(/class="ag all" data-a="runs" data-x="([^"]*)" data-path="([^"]*)"/g)];
  checks.push(["agents: a pane with rows ends on All agents, which opens its session page; a session that is not a plain id gets none",
    allRows.length === 1 && allRows[0][1] === "sess-1" && allRows[0][2] === "/runs/sess-1" &&
    hs.indexOf('data-x="a3"') < hs.indexOf('class="ag all"') && hs.indexOf('class="ag all"') < hs.indexOf('data-x="S-B"'), hs.slice(0, 2000)]);
  checks.push(["agents: +N more opens the session of the first row it hides",
    /class="ag more ln" data-a="runs" data-x="sess-1" data-path="\/runs\/sess-1"[^>]*><span class="aw">\+3 more</.test(hs), hs.slice(hs.indexOf('ag more'), hs.indexOf('ag more') + 200)]);
}
// ---- the way back to the session page from a transcript or a run page ------
{
  const agentHtml = readFileSync(join(HERE, "agent.html"), "utf8"), runJs = readFileSync(join(HERE, "run.js"), "utf8");
  const runHtml = readFileSync(join(HERE, "run.html"), "utf8");
  const toRun = new RegExp(agentHtml.match(/backToRun = \/(.+)\/\.test\(back\)/)[1]);
  const toRunsA = new RegExp(agentHtml.match(/\|\| \/(\^\\\/runs\\\/.+?)\/\.test\(back\)/)[1]);
  const toRunsR = new RegExp(runJs.match(/if \(!\/(\^\\\/runs\\\/.+?)\/\.test\(back\)\)/)[1]);
  // What a run page opened from the session page hands its transcript link.
  const chained = "/run/s-1/wf_1?back=" + encodeURIComponent("/runs/s-1");
  checks.push(["back links: a transcript goes back to the session page, a run page, or a run page that goes back to the session page",
    toRunsA.test("/runs/s-1") && toRun.test("/run/s-1/wf_1") && toRun.test(chained) &&
    !toRun.test("/run/s-1/wf_1?back=https%3A%2F%2Fx") && !toRunsA.test("https://x/runs/s") && !toRunsA.test("/runs/../x/y")]);
  checks.push(["back links: a run page goes back to the session page and passes it on to a transcript",
    toRunsR.test("/runs/s-1") && !toRunsR.test("//x/runs/s") && /<a class="back" id="back" hidden><\/a>/.test(runHtml) &&
    /location\.pathname \+ \(back \? "\?back=" \+ encodeURIComponent\(back\) : ""\)/.test(runJs)]);
}
// ---- the session page's model (runs.js, with no page) -----------------------
{
  const box = createContext({});
  runInContext(readFileSync(join(HERE, "runs.js"), "utf8"), box);
  const M = box.__runsPage;
  const g = (id, label, at, kind) => ({ id, label, at, kind: kind || "prompt" });
  const r = (id, start, extra) => ({ id, name: id, kind: "agent", status: "done", start, end: start + 10,
    agents: [{ id, state: "done", transcript: true }], ...extra });
  const runs = [
    r("a1", 100, { group: g("p1", "review the branch", 90) }),
    r("a2", 300, { group: g("p2", "plan the page", 290) }),
    r("c1", 320, { group: g("p2", "plan the page", 290), parent: "a3" }),
    r("a3", 310, { group: g("p2", "plan the page", 290) }),
    r("s1", 200, { group: g("plan-x", "Scouts for x", 0, "plan") }),
    r("o1", 50),
  ];
  const gs = M.groups(runs);
  checks.push(["session page: groups go newest first by their time or newest run, runs with no group last",
    gs.map((x) => x.label).join("|") === "plan the page|Scouts for x|review the branch|" + M.OTHER, gs.map((x) => x.label).join("|")]);
  checks.push(["session page: a group's runs go in launch order, a child right under its parent",
    gs[0].rows.map((x) => x.run.id + ":" + x.depth).join() === "a2:0,a3:0,c1:1", JSON.stringify(gs[0].rows.map((x) => [x.run.id, x.depth]))]);
  const cross = M.groups([r("p", 10, { group: g("plan-x", "Scouts for x", 5, "plan") }), r("k", 20, { parent: "p", group: g("p9", "a prompt", 15) })]);
  checks.push(["session page: a child the host filed under its own prompt sits under its parent, in the parent's group",
    cross.length === 1 && cross[0].label === "Scouts for x" && cross[0].rows.map((x) => x.run.id + ":" + x.depth).join() === "p:0,k:1",
    JSON.stringify(cross.map((x) => [x.label, x.rows.map((y) => y.run.id)]))]);
  const loop = M.nest([r("x", 1, { parent: "y" }), r("y", 2, { parent: "x" })]);
  const loopG = M.groups([r("x", 1, { parent: "y" }), r("y", 2, { parent: "x" })]);
  checks.push(["session page: a loop of parents still groups every run", loopG.reduce((n, x) => n + x.rows.length, 0) === 2, JSON.stringify(loopG)]);
  checks.push(["session page: a loop of parents still shows every run", loop.length === 2, JSON.stringify(loop)]);
  const need = { id: "w", kind: "workflow", status: "running", agents: [{ id: "q", state: "running", needsYou: true }, { id: "z", state: "done" }] };
  checks.push(["session page: a run is needs you while one of its agents waits, else its status",
    M.stateOf(need) === "need" && M.stateOf({ status: "cancelled", agents: [] }) === "failed" && M.stateOf({ status: "odd" }) === "unknown"]);
  const c = M.counts([need, r("d", 1, { totals: { tokens: 1500 } }), { id: "f", status: "failed", totals: { tokens: 500 } }]);
  checks.push(["session page: the header counts needs you, done and failed, and sums tokens",
    c.need === 1 && c.done === 1 && c.failed === 1 && c.tokens === 2000, JSON.stringify(c)]);
  checks.push(["session page: a lone agent opens its transcript, a workflow its run page, a bad id or no transcript nothing",
    M.pageOf(r("a1", 1), "s-1") === "/agent/s-1/a1" && M.pageOf(need, "s-1") === "/run/s-1/w" &&
    M.pageOf(r("a1", 1, { agents: [{ id: "a1", state: "done", transcript: false }] }), "s-1") === "" &&
    M.pageOf({ id: "../x", kind: "workflow", agents: [] }, "s-1") === "" && M.pageOf(r("a1", 1), "../s") === ""]);
  const ph = M.phases({ phases: ["Review", "Verify"], agents: [{ phase: "Review", state: "done" }, { phase: "Verify", state: "running" }, { phase: "Sum", state: "queued" }] });
  checks.push(["session page: a workflow's phase strip is done, running or to come, in its order",
    ph.map((p) => p.name + "=" + p.state).join() === "Review=done,Verify=running,Sum=todo", JSON.stringify(ph)]);
  checks.push(["session page: a lone agent's badge is its result's",
    M.badgeOf(r("b", 1, { agents: [{ id: "b", state: "done", result: { badge: "14 files" } }] })) === "14 files" && M.badgeOf(need) === ""]);
}
// ---- the run page's model (run.js, with no page) ----------------------------
{
  const box = createContext({});
  runInContext(readFileSync(join(HERE, "run.js"), "utf8"), box);
  const M = box.__runPage;
  const a = (id, start, end, state, extra) => ({ id, label: id, start, end, state, ...extra });
  checks.push(["run page: an agent is queued, then running or needing you, then what it ended as, by t",
    M.stateAt(a("x", 100, 200, "done"), 50) === "queued" && M.stateAt(a("x", 100, 200, "done"), 150) === "running" &&
    M.stateAt(a("x", 100, 200, "failed"), 250) === "failed" && M.stateAt(a("x", 100, 0, "running", { needsYou: true }), 150) === "need" &&
    M.stateAt(a("x", 0, 0, "queued"), 999) === "queued"]);
  const ags = [a("p", 0, 500, "done"), a("q", 100, 300, "done"), a("r", 350, 0, "running"), a("s", 600, 900, "done"), a("z", 0, 0, "queued")];
  ags[0].start = 10;
  const slots = M.pack(ags, {}, 1000);
  checks.push(["run page: agents pack into the first free slot, a running one holds its slot, a queued one has none",
    slots.p === 0 && slots.q === 1 && slots.r === 1 && slots.s === 0 && !("z" in slots), JSON.stringify(slots)]);
  const kept = M.pack(ags.concat([a("t", 950, 0, "running")]), { p: 0, q: 1, r: 1, s: 0 }, 1000);
  checks.push(["run page: a slot once given is kept as the run goes on", kept.r === 1 && kept.s === 0 && kept.t === 0, JSON.stringify(kept)]);
  const cc = M.concurrency([a("p", 10, 500, "done"), a("r", 350, 0, "running")], 0, 1000);
  checks.push(["run page: the cap strip counts one still running at the end", cc[cc.length - 1][1] === 1 && Math.max(...cc.map((x) => x[1])) === 2, JSON.stringify(cc)]);
  const where = M.place([{ id: "long", label: "verify:f1-with-a-long-name", badge: "", left: 0, width: 40 },
    { id: "roomy", label: "short", badge: "", left: 300, width: 20 }, { id: "wide", label: "fits", badge: "8", left: 330, width: 200 }]);
  checks.push(["run page: a label sits in its bar when it fits, right of it when there is room before the next bar, else cut short in the bar",
    where.long === "out" && where.roomy === "cut" && where.wide === "in", JSON.stringify(where)]);
  const where2 = M.place([{ id: "a", label: "verify:f1", badge: "", left: 0, width: 30 }, { id: "b", label: "x", badge: "", left: 60, width: 200 }]);
  checks.push(["run page: a label never covers the next bar", where2.a === "cut", JSON.stringify(where2)]);
  const run = { status: "done", start: 0, end: 1000, phases: ["Review", "Verify"], agents: [a("p", 10, 500, "done", { phase: "Review" }),
    a("q", 100, 300, "failed", { phase: "Review" }), a("r", 600, 900, "done", { phase: "Verify" }), a("w", 0, 0, "queued", { phase: "Extra" })] };
  const pc = M.phaseCounts(run, 400);
  checks.push(["run page: phase bars count each phase at t, the run's phases first, then any an agent names",
    pc.map((p) => p.name).join() === "Review,Verify,Extra" && pc[0].running === 1 && pc[0].failed === 1 && pc[1].queued === 1, JSON.stringify(pc)]);
  const sp = M.span({ status: "running", start: 1, agents: [] }, 5000);
  checks.push(["run page: a running run's span ends now, a finished one's at its end",
    sp[1] === 5000 && M.span({ status: "done", start: 1, end: 5000, agents: [] }, 99999)[1] === 5000, JSON.stringify(sp)]);
}
// The Rust board lists them from the backend's pane list and crew's pane files.
{
  const t = (s, label, agents) => ({ kind: "terminal", lifecycle: "running", cwd: "/w/a", label, agents,
    projections: [{ workspace_id: "W-A", panel_id: s }] });
  const st = stateFrom({ plans: {}, workspaces: [{ id: "W-A", title: "a", cwd: "/w/a", desc: "", running: true,
      branch: "a", pr: "none", dirty: false }],
    current: { items: [t("S-T", "cargo test", []), t("S-1", "Claude Code", [{ kind: "claude", state: "working" }]),
      t("S-2", "Claude Code", [{ kind: "claude", state: "idle" }])] },
    pane_files: [{ ws: "W-A", surface: "S-2", state: "needs_input", at: 1000 }] });
  const ps = (st.rows.find((r) => r.id === "W-A") || {}).panes || [];
  checks.push(["panes (rust): two Claudes and a terminal, the one that asked first, its state from crew's pane file",
    ps.map((p) => p.surface + ":" + p.kind + ":" + p.state).join() === "S-2:claude:needs_input,S-1:claude:working,S-T:term:shell" &&
    ps[0].since === 1000 && ps[2].what === "cargo test", JSON.stringify(ps)]);
}

// ---- muted and tucked (the app's tucked.json, marked by crew-board) -------
{
  const rowsT = [
    { id: "ma", name: "ma", kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "", cwd: "/w/ma", tuck: "mute" },
    { id: "mr", name: "mr", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "", cwd: "/w/mr", tuck: "mute" },
    { id: "ta", name: "ta", kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "", cwd: "/w/ta", tuck: "tuck" },
    { id: "tq", name: "tq", kind: "quiet", badge: "idle", said: "", chips: ["jump"], frac: null, meta: "", cwd: "/w/tq", tuck: "tuck" },
    { id: "pl", name: "pl", kind: "running", badge: "b", said: "", chips: [], frac: null, meta: "" },
  ];
  els.rows.attrs["data-hidden-open"] = "0";
  render({ rows: rowsT, quiet: "" });
  const h = els.rows.innerHTML;
  const tuckAt = h.indexOf('<details class="away"');
  checks.push(["tuck: tucked rows leave the list for a collapsed 'hidden · 2' shelf at the end",
    tuckAt > h.indexOf('data-id="pl"') && /<details class="away"><summary class="sect">hidden · 2<\/summary>/.test(h) &&
    h.indexOf('data-id="ta"') > tuckAt && h.indexOf('data-id="tq"') > tuckAt]);
  // Two rows wait on you (ma, muted; ta, tucked): only the muted one counts.
  const need = String(els.need.textContent || "") + " " + String(els.need.innerHTML || "");
  checks.push([`tuck: a tucked row counts toward nothing above the section (${need.trim()})`,
    /\b1\b/.test(need) && !/\b2\b/.test(need)]);
  checks.push(["tuck: a muted row is greyed until it needs you",
    /class="row running[^"]* muted/.test(h) && !/class="row attend[^"]* muted/.test(h)]);
  checks.push(["tuck: a muted row's tooltip and aria say it is hidden until it needs you; a muted row that needs you does not",
    /data-id="mr"[^>]*title="mr · hidden until it needs you" aria-description="hidden until it needs you"/.test(h) &&
    /data-id="ma"[^>]*title="ma"[^>]*>/.test(h) && !/data-id="ma"[^>]*aria-description/.test(h)]);
  checks.push(["tuck: unframed (a plain browser) there is no ⋯ menu", !/data-a="tk"/.test(h)]);
  els.rows.attrs["data-hidden-open"] = "1";
  sandbox.parent = { postMessage() {} };
  render({ rows: rowsT, quiet: "" });
  const hf = els.rows.innerHTML;
  delete sandbox.parent;
  checks.push(["tuck: framed by the app, a workspace row has the ⋯ menu, set by its level",
    /data-id="mr"[^]*?data-a="tk"[^]*?data-x="none"[^>]*>Show again<[^]*?data-x="tuck"[^>]*>Hide until you bring it back</.test(hf) &&
    /data-id="tq"[^]*?data-x="mute"[^>]*>Hide until it needs you<[^]*?data-x="none"[^>]*>Show again</.test(hf)]);
  const plAt = hf.indexOf('data-id="pl"');
  const plCard = hf.slice(plAt, hf.indexOf('<div class="row ', plAt) > 0 ? hf.indexOf('<div class="row ', plAt) : hf.indexOf("<details", plAt));
  checks.push(["tuck: a plan row with no workspace has no menu", plAt > 0 && plCard.length > 0 && !/data-a="tk"/.test(plCard)]);
  checks.push(["tuck: the shelf stays open across a push when it was open (data-hidden-open)", /<details class="away" open>/.test(hf)]);
  els.rows.attrs["data-hidden-open"] = "0";
}

// ---- snoozed and settled shelves (crew-board marks tuck "snooze" + until, settled) ----
{
  const R = (id, extra) => ({ id, name: id, kind: "quiet", badge: "idle", said: "", chips: ["jump"], frac: null, meta: "", cwd: "/w/" + id, ...extra });
  const soon = Date.now() + 3600000;
  const rowsS = [
    R("live", { kind: "running", badge: "b", chips: [] }),
    R("brk", { kind: "wilt", badge: "red", chips: [], tuck: "snooze", until: soon }),
    R("zq", { tuck: "snooze", until: soon }),
    R("mg", { kind: "done", badge: "merged", chips: ["reclaim"], settled: true }),
    R("mg2", { kind: "done", badge: "merged", chips: ["reclaim"] }),
    R("tq", { tuck: "tuck" }),
    R("q", {}),
  ];
  els.rows.attrs["data-hidden-open"] = "0";
  render({ rows: rowsS, quiet: "" });
  const h = els.rows.innerHTML;
  const at = (s) => h.indexOf(s);
  const shAt = at('<details class="away">');
  const why = (id) => { const i = at('data-id="' + id + '"'), j = h.indexOf('<div class="row ', i + 1);
    return (/<span class="why[^"]*"[^>]*>([^<]*)</.exec(h.slice(i, j > 0 ? j : undefined)) || [])[1]; };
  checks.push(["shelf: one collapsed 'hidden · 4' shelf after the rows holds snoozed, settled and tucked rows",
    shAt > at('data-id="q"') && (h.match(/<details/g) || []).length === 1 && (h.match(/<summary/g) || []).length === 1 &&
    /<summary class="sect">hidden · 4</.test(h) && !/hidden for now|<summary class="sect">merged and idle/.test(h) &&
    ["brk", "zq", "mg", "tq"].every((id) => at('data-id="' + id + '"') > shAt)]);
  checks.push(["shelf: each row says why it is there, in muted words: until <time>, merged and idle, until you bring it back",
    /^until \S/.test(why("brk") || "") && /^until \S/.test(why("zq") || "") && why("mg") === "merged and idle \u00b7 " &&
    why("tq") === "until you bring it back" && /class="why wakes"/.test(h) && !/badge wakes/.test(h) && why("q") === undefined,
    [why("brk"), why("mg"), why("tq")].join(" | ")]);
  // Every shelf row has one shape: name, why. No badge: "idle" or "merged"
  // beside "merged and idle" said the state twice. A settled row's reclaim
  // is a link in its why, not a chip on the line.
  {
    const cutS = (id) => { const i = at('data-id="' + id + '"'), j = h.indexOf('<div class="row ', i + 1); return h.slice(i, j > 0 ? j : undefined); };
    const shape = (id) => cutS(id).split('<div class="fold">')[0].match(/class="(nm|badge|why|chip)\b/g).join(" ");
    checks.push(["shelf: every row is one shape, name and why, with no badge; reclaim is a link in the settled row's why",
      ["brk", "zq", "mg", "tq"].every((id) => shape(id) === 'class="nm class="why') &&
      /<span class="why">merged and idle \u00b7 <span class="rcl" data-a="reclaim" title="[^"]+">reclaim<\/span><\/span>/.test(cutS("mg")) &&
      !/class="chip/.test(cutS("mg")), ["brk", "zq", "mg", "tq"].map(shape).join(" | ")]);
  }
  // Merged: a settled row GitHub's record backs moves to a shelf of its own.
  {
    const R2 = rowsS.concat([R("mb", { kind: "done", badge: "merged", chips: ["reclaim"], settled: true, merged: "/w/mb" })]);
    const draw = (merged, rs = R2) => (render({ rows: rs, quiet: "", merged }), els.rows.innerHTML);
    const m = draw({ n: 5, none: 3 }), shelf = m.slice(m.indexOf('<div class="mrg">'), m.indexOf("hidden \u00b7"));
    checks.push(["merged shelf: one shut section above the hidden shelf, counting every landed worktree, listing the rows it has",
      /<div class="mrg"><details class="away"><summary class="sect">Merged \u00b7 5<\/summary>/.test(m) && /data-id="mb"/.test(shelf) && !/data-id="mg"/.test(shelf) &&
      />hidden \u00b7 4</.test(m) && m.indexOf('data-id="mg"') > m.indexOf("hidden \u00b7"), shelf]);
    checks.push(["merged shelf: a row is its name and reclaim, without saying merged again", /<span class="why"><span class="rcl" data-a="reclaim"/.test(shelf), shelf]);
    checks.push(["merged shelf: it says where the rest are: no workspace, or a card still on the board",
      shelf.includes(">3 more have no workspace<") && shelf.includes(">1 more still has its card on the board<"), shelf]);
    const lone = draw({ n: 1, none: 1 }, [R("q", {})]);
    checks.push(["merged shelf: with no row of its own it still shows, in the singular", />Merged \u00b7 1</.test(lone) && lone.includes(">1 has no workspace<"), lone]);
    checks.push(["merged shelf: none, or a crew that does not say, draws no shelf and leaves settled rows on the hidden one",
      !/class="mrg"/.test(draw({ n: 0, none: 0 })) && !/class="mrg"/.test(draw(undefined)) && />hidden \u00b7 5</.test(els.rows.innerHTML)]);
    checks.push(["merged shelf: a plain browser gets no Reclaim button", !/data-a="reclaims"/.test(m)]);
    render({ rows: rowsS, quiet: "" });
  }
  // A shelf row is a plain line: no border or card ground, name left, why
  // pushed right; its header's hover ground and jump are any row's.
  {
    const shelfRule = ruleBody("#rows details.away>.row");
    checks.push(["shelf: rows are borderless single lines, the why at the right, the line lifting on hover, the header still the jump",
      /(^|;)border:0(;|$)/.test(shelfRule) && /background:transparent/.test(shelfRule) &&
      /margin-left:auto/.test(ruleBody("details.away>.row>.top>.why")) && /background:var\(--hover-a\)/.test(ruleBody("#rows details.away>.row:hover")) &&
      (render({ rows: [R("tj", { tuck: "tuck", ref: "w" })], quiet: "" }), /data-id="tj"[^>]*><div class="top jumps" data-a="jump"/.test(els.rows.innerHTML)), shelfRule]);
    render({ rows: rowsS, quiet: "" });
  }
  checks.push(["shelf: snoozed rows first, then settled, then tucked",
    at('data-id="brk"') < at('data-id="mg"') && at('data-id="zq"') < at('data-id="mg"') && at('data-id="mg"') < at('data-id="tq"')]);
  checks.push(["snooze: a snoozed row sits on the shelf even when broken; a merged one not yet idle stays in the list",
    at('data-id="brk"') > shAt && at('data-id="mg2"') < shAt]);
  checks.push(["shelf: idle stays its own section, and its count leaves the shelf out", /<div class="sect">idle · 1</.test(h)]);
  const tl = String(els.tally ? els.tally.innerHTML : "");
  checks.push([`snooze: the tally leaves snoozed and settled rows out, and counts done rows by their one badge (${tl})`,
    !/broken/.test(tl) && /<b>1<\/b> merged/.test(tl) && !/ done</.test(tl) && /<b>1<\/b> working/.test(tl)]);
  // One time format on the whole board, clockOf's: "1:31 AM" today, "Sat 1:31 AM"
  // within the week. The shelf's "until" and a limit's "back" read alike.
  {
    const tom = new Date(); tom.setDate(tom.getDate() + 1); tom.setHours(13, 5, 0, 0);
    render({ rows: [R("t1", { tuck: "snooze", until: tom.getTime() }),
      R("t2", { kind: "attend", badge: "b", cwd: "/w/t2", limited: { error: "rate_limit", window: "five_hour", label: "5h limit",
        resets_at: tom.getTime(), next_try: null, tries: 0, usage: false } })], quiet: "" });
    const ht = els.rows.innerHTML, day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][tom.getDay()];
    checks.push(["times: the shelf and a limit's pill say a time in one format, \"" + day + " 1:05 PM\"",
      ht.includes(">until " + day + " 1:05 PM<") && ht.includes(">back " + day + " 1:05 PM<") &&
      !/\d(am|pm)\b/.test(ht), ht.slice(0, 900)]);
    checks.push(["times: the render keeps no locale clock of its own (toLocaleTimeString, toTimeString) or a lower-case am/pm",
      !/toLocaleTimeString|toLocaleDateString|toTimeString/.test(readFileSync(join(HERE, "render.js"), "utf8")) &&
      !/"am"|"pm"|\d(am|pm)"/.test(readFileSync(join(HERE, "render.js"), "utf8"))]);
  }
  // Snoozed rows on the shelf come back soonest first, whatever order they came in.
  render({ rows: [R("late", { tuck: "snooze", until: soon + 7200000 }), R("early", { tuck: "snooze", until: soon })], quiet: "" });
  checks.push(["shelf: snoozed rows sort by when they come back",
    els.rows.innerHTML.indexOf('data-id="early"') < els.rows.innerHTML.indexOf('data-id="late"')]);
  els.rows.attrs["data-hidden-open"] = "1";
  sandbox.parent = { postMessage() {} };
  render({ rows: rowsS, quiet: "" });
  const hf = els.rows.innerHTML;
  delete sandbox.parent;
  // The menu reads as one verb: Hide, then until when; the presets sit
  // between dividers; whatever hid the row reads Show again.
  const T = (x, label) => '<span class="tki" data-a="tuck" data-x="' + x + '" role="menuitem" tabindex="0">' + label + "</span>";
  const SEP = '<span class="tks" role="separator"></span>';
  const PK = '<span class="tki" data-a="tuck" data-x="park" title="Close its terminal and Claude (when the turn ends, if one is running). ' +
    'Bringing it back resumes the session." role="menuitem" tabindex="0">Park: close it, resume on return</span>';
  checks.push(["menu: framed by the app, one Hide verb with its until, the presets grouped by dividers, Park beside the tuck, and no resume on a row no limit stopped",
    hf.includes(T("mute", "Hide until it needs you") + SEP + T("snooze:1h", "Hide for 1 hour") + T("snooze:3h", "Hide for 3 hours") +
      T("snooze:tomorrow", "Hide until tomorrow 9 AM") + T("snooze:monday", "Hide until Monday 9 AM") + SEP +
      T("tuck", "Hide until you bring it back") + PK + "</span>") && !/data-a="resume"/.test(hf) &&
    /title="Hide" aria-label="Hide or show again"/.test(hf) && !/Mute|Snooze|Tuck away|Unmute|Wake now|Bring back/.test(hf)]);
  checks.push(["snooze: framed by the app, the ⋯ menu offers the four presets, or Show again on a snoozed row",
    /data-id="q"[^]*?data-x="snooze:1h"[^>]*>Hide for 1 hour<[^]*?data-x="tuck"[^>]*>Hide until you bring it back</.test(hf) &&
    /data-id="zq"[^]*?data-x="none"[^>]*>Show again<[^]*?data-x="tuck"[^>]*>Hide until you bring it back</.test(hf) &&
    !hf.slice(hf.indexOf('data-id="zq"'), hf.indexOf('<div class="row ', hf.indexOf('data-id="zq"'))).includes("snooze:1h")]);
  checks.push(["shelf: it stays open across a push when it was open", /<details class="away" open>/.test(hf)]);
  // A parked row: closing (pending) keeps the usual menu less Park; closed,
  // its one item brings it back resumed, and its why says so.
  {
    sandbox.parent = { postMessage() {} };
    render({ rows: [R("pp", { tuck: "tuck", parked: "pending" }), R("pc", { tuck: "tuck", parked: "closed", chips: [], badge: "parked" }), R("pt", { tuck: "tuck" })], quiet: "" });
    const hp = els.rows.innerHTML;
    delete sandbox.parent;
    const cutP = (id) => { const i = hp.indexOf('data-id="' + id + '"'), j = hp.indexOf('<div class="row ', i + 1); return hp.slice(i, j > 0 ? j : hp.indexOf("</details>", i)); };
    const whyP = (id) => (/<span class="why[^"]*"[^>]*>([^<]*)</.exec(cutP(id)) || [])[1];
    checks.push(["park: a parked row says it resumes when you bring it back, one closing says it parks at the turn's end, a plain tuck is unchanged",
      whyP("pc") === "parked, resumes when you bring it back" && whyP("pp") === "parking when the turn ends" && whyP("pt") === "until you bring it back",
      [whyP("pc"), whyP("pp"), whyP("pt")].join(" | ")]);
    checks.push(["park: a closed park's menu is one item, Bring back and resume; a closing one offers Show again and no second Park; a plain tuck offers Park",
      /<span class="tkm"><span class="tkh" role="presentation">pc<\/span><span class="tki" data-a="tuck" data-x="none" role="menuitem" tabindex="0">Bring back and resume<\/span><\/span>/.test(cutP("pc")) &&
      !/data-x="(mute|snooze|park)/.test(cutP("pc")) &&
      /data-x="none"[^>]*>Show again</.test(cutP("pp")) && !/data-x="park"/.test(cutP("pp")) && /data-x="park"/.test(cutP("pt")), cutP("pc")]);
  }
  // The ⋯ waits for a pointer or focus on its row (or its own open menu);
  // a touch screen, with no hover, always shows it.
  const hovBlocks = [...css.matchAll(/@media \(hover:hover\)\{([^]*?)\}\s*\}/g)].map((m) => m[1]).join("\n");
  checks.push(["menu: the row's ⋯ shows only on hover, focus within, or while its menu is open, under (hover:hover)",
    /\.row:not\(:hover\):not\(:focus-within\):not\(\.tkopen\) \.tk\{opacity:0/.test(hovBlocks) &&
    !/(^|\})\s*\.tk\{[^}]*(opacity:0|display:none|visibility:hidden)/.test(css.replace(/@media \(hover:hover\)\{[^]*?\}\s*\}/g, ""))]);
  // An open menu is over the rows after its own: a muted row's filter or a new
  // row's isolation makes a stacking context that would hold the menu under
  // the next row, so the open row (and a child's parent) is lifted, under the
  // sticky header and news (5). A muted row drops its filter while open:
  // WebKit does not paint the menu of a filtered row with a z-index.
  checks.push(["menu: the row whose menu is open, and a child row's parent, sit above the rows after it, under the header and news; a muted one drops its filter",
    /\.row\.tkopen,\.row:has\(\.row\.tkopen\)\{z-index:4\}/.test(css) && /\.row\.muted\.tkopen,\.row\.muted:has\(\.row\.tkopen\)\{filter:none\}/.test(css) && /header\{position:sticky;top:0;z-index:5/.test(css) && /#news\{position:sticky;bottom:0;z-index:5/.test(css)]);
  // The ⋯ comes after the badge in the line, never over it: the badge and a
  // limit's pill read in full while you point at them. At rest it takes no
  // width; while it shows, the name gives the room by its ellipsis.
  checks.push(["menu: the ⋯ follows the badge in the line, in flow, never absolute over it; at rest it takes no width",
    /data-id="q"[^]*?<span class="bs"><span class="badge">idle<\/span><span class="tk" data-a="tk"/.test(hf) &&
    !/position:absolute/.test(ruleBody(".bs>.tk") || "") && !/\.bs\{[^}]*position:relative/.test(css) &&
    !/\.bs>\.tk\{[^}]*position:absolute/.test(css) && !/(^|\})\s*\.tk\{[^}]*position:absolute/.test(css) &&
    /\.row:not\(:hover\):not\(:focus-within\):not\(\.tkopen\) \.tk\{[^}]*width:0/.test(hovBlocks) &&
    /\.nm\{[^}]*flex:1[^}]*text-overflow:ellipsis/.test(css) && /\.badge\{[^}]*flex:none/.test(css)]);
  // Hover moves nothing and covers nothing: an open card shows its footer at
  // rest, in its own flow, and no rule hides, reveals or lifts it on hover. A
  // folded card has none: its .fold is gone, and its header's tooltip names
  // the facts instead.
  checks.push(["footer: shown at rest in the open card's flow; no hover rule hides, reveals or positions it; none on a folded card",
    !/\.foot\.hov|foot hov/.test(css + hf) && !/\.foot[^{]*\{[^}]*position:absolute/.test(css) &&
    !/:not\(:hover\)[^{]*\.foot/.test(css) && !/:hover[^{,]*\.foot[^{]*\{/.test(css.replace(/\.foot>\.end>\.wk|\.wk:hover[^{]*/g, "")) &&
    /\.row\.fd:not\(\.open\)>\.fold\{display:none\}/.test(css) && /\.foot\.one\{flex-wrap:nowrap\}/.test(css)]);
  els.rows.attrs["data-hidden-open"] = "0";
  // intent.js keeps the one shelf's open state in data-hidden-open.
  const isrc = readFileSync(join(HERE, "intent.js"), "utf8");
  checks.push(["shelf: intent.js remembers the shelf open or shut in data-hidden-open",
    /closest\("details\.away > summary"\)/.test(isrc) && /setAttribute\("data-hidden-open"/.test(isrc) &&
    !/data-snooze-open|data-settle-open|data-tuck-open/.test(isrc)]);
  // The end each preset sends, from intent.js's own snoozeUntil.
  const src = readFileSync(join(HERE, "intent.js"), "utf8");
  const fn = /function snoozeUntil\(key, now\) \{[^]*?\n  \}/.exec(src);
  const sbox = { Date };
  createContext(sbox);
  if (fn) runInContext(fn[0] + "; this.snoozeUntil = snoozeUntil;", sbox);
  const su = sbox.snoozeUntil;
  const wed = new Date(2026, 10, 4, 15, 30), mon = new Date(2026, 10, 2, 8, 0), sun = new Date(2026, 10, 8, 20, 0);
  const local = (t) => { const d = new Date(t); return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()].join("-"); };
  checks.push(["snooze: intent.js turns each preset into an end time: +1h, +3h, tomorrow 9am, the next Monday 9am",
    !!su && su("1h", wed) === wed.getTime() + 3600000 && su("3h", wed) === wed.getTime() + 3 * 3600000 &&
    local(su("tomorrow", wed)) === "2026-10-5-9-0" && local(su("monday", wed)) === "2026-10-9-9-0" &&
    local(su("monday", mon)) === "2026-10-9-9-0" && local(su("monday", sun)) === "2026-10-9-9-0"]);
  checks.push(["snooze: intent.js sends a snooze preset as level snooze with its until",
    /msg\.level = "snooze";\s*msg\.until = snoozeUntil\(t\.x\.slice\(7\), new Date\(\)\)/.test(src)]);
}

// A tucked workstream stays with its family: its card is not missing a member.
{
  const R = (id, extra) => ({ id, name: id, kind: "attend", badge: "b", said: "", chips: [], frac: null, meta: "", cwd: "/w/" + id, ...extra });
  els.rows.attrs["data-hidden-open"] = "0";
  render({ rows: [
    R("par", { family: "F", famrole: "parent", famtier: "attend", famkid: false }),
    R("kidA", { family: "F", famrole: "child", famtier: "attend", famkid: true }),
    R("kidT", { family: "F", famrole: "child", famtier: "attend", famkid: true, kind: "quiet", tuck: "tuck" }),
    R("solo", { kind: "quiet", tuck: "tuck" }),
  ], quiet: "" });
  const h = els.rows.innerHTML, tuckAt = h.indexOf('<details class="away"');
  checks.push(["tuck: a tucked family member stays in its family; a tucked loner still leaves",
    h.indexOf('data-id="kidT"') > 0 && h.indexOf('data-id="kidT"') < tuckAt && />hidden · 1</.test(h) && h.indexOf('data-id="solo"') > tuckAt]);
}

// ---- limit stops (the Rust board's limited and armed) ----------------------
// A turn a usage limit stopped: an amber pill naming the limit, the said line
// saying when it can go again, and on an armed row a teal chip whose × disarms.
{
  const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.getTime(); };
  const reset = at(23, 4), lim = (extra) => ({ error: "rate_limit", window: "five_hour", label: "5h limit",
    resets_at: reset, next_try: null, tries: 0, usage: false, ...extra });
  const R = (id, extra) => ({ id, name: id, kind: "attend", badge: "b", said: "Working on it", chips: ["jump"], frac: null,
    meta: "", cwd: "/w/" + id, ...extra });
  const rowsL = [
    R("un", { limited: lim(), armed: false }),
    R("ar", { kind: "quiet", badge: "idle", said: "", limited: lim({ window: "seven_day", label: "weekly limit" }), armed: true }),
    R("ok", { kind: "running" }),
  ];
  render({ rows: rowsL, quiet: "" });
  const h = els.rows.innerHTML;
  const cut = (id) => { const i = h.indexOf('data-id="' + id + '"'), j = h.indexOf('<div class="row ', i + 1); return h.slice(i, j > 0 ? j : undefined); };
  const un = cut("un"), ar = cut("ar");
  checks.push(["limits: a stopped row wears an amber pill saying when it is back (which limit in its tooltip), or the limit with no time",
    /class="badge lim"[^>]*>back 11:04 PM</.test(un) && /class="badge lim"[^>]*title="[^"]*weekly limit[^"]*">back 11:04 PM</.test(ar) &&
    /class="badge lim"[^>]*>rate limited</.test((render({ rows: [R("x", { limited: lim({ resets_at: null, label: "rate limited", window: null }) })], quiet: "" }), els.rows.innerHTML)), un.slice(0, 600)]);
  // The limit is why the row needs you: it takes the badge's place, so the
  // name keeps its room.
  checks.push(["limits: the limit pill replaces the badge, never sits beside it",
    !/<span class="badge">/.test(un) && !/<span class="badge">/.test(ar) && (un.match(/class="badge/g) || []).length === 1]);
  checks.push(["limits: its said line says it stopped and when it resets, in place of what it said",
    /class="said"><span class="lim"[^>]*>stopped: 5h limit \u00b7 resets 11:04 PM</.test(un) && !/Working on it/.test(un), un]);
  checks.push(["limits: an unarmed row has no armed chip; an armed quiet row has it, drawn clock and all",
    !/chip sig armed/.test(un) && /class="chip sig armed" data-a="resume" data-x="off"[^>]*><svg[^]*?resumes 11:04 PM \u00d7</.test(ar), ar]);
  checks.push(["limits: unframed (a plain browser), no ⋯ menu offers to arm", !/data-a="tk"/.test(h)]);
  sandbox.parent = { postMessage() {} };
  render({ rows: rowsL, quiet: "" });
  const hf = els.rows.innerHTML;
  delete sandbox.parent;
  const cutF = (id) => { const i = hf.indexOf('data-id="' + id + '"'), j = hf.indexOf('<div class="row ', i + 1); return hf.slice(i, j > 0 ? j : undefined); };
  const SEPL = '<span class="tks" role="separator"></span>';
  checks.push(["limits: framed, a stopped row's ⋯ menu offers to resume when the limit resets, below the Hide group, or on an armed row its undoing",
    cutF("un").includes('>Park: close it, resume on return</span>' + SEPL + '<span class="tki tkr" data-a="resume" data-x="on"') &&
    /data-a="resume" data-x="on"[^>]*>Resume when the limit resets<\/span><\/span>/.test(cutF("un")) &&
    /data-a="resume" data-x="off"[^>]*>Don\u2019t resume when the limit resets</.test(cutF("ar")) &&
    !/Resume at reset|resume at reset/.test(hf), hf.slice(0, 1500)]);
  checks.push(["limits: a row no limit stopped offers no resume", !/data-a="resume"/.test(cutF("ok"))]);
  // Usage billing: the next try, the give-up, and a spend limit that is never retried.
  const said = (l, armed) => { render({ rows: [R("u", { limited: l, armed })], quiet: "" }); return els.rows.innerHTML; };
  const u = { window: null, label: "rate limited", usage: true, resets_at: null };
  checks.push(["limits: on usage billing an armed rate limit names its next try",
    /stopped: rate limited \u00b7 next try 11:06 PM/.test(said(lim({ ...u, next_try: at(23, 6), tries: 1 }), true)) &&
    /resumes 11:06 PM/.test(els.rows.innerHTML)]);
  checks.push(["limits: ...and once the app gave up, says why and that it waits for you",
    /stopped: rate limited \u00b7 didn\u2019t resume: three tries did not get through/.test(
      said(lim({ ...u, tries: 3, gave_up: "three tries did not get through" }), true)) && /armed \u00b7 gave up/.test(els.rows.innerHTML)]);
  checks.push(["limits: unarmed, it says only that it is rate limited",
    />stopped: rate limited</.test(said(lim(u), false))]);
  checks.push(["limits: a spend limit says so, and armed it is never retried",
    /stopped: spend limit reached</.test(said(lim({ ...u, error: "billing_error", label: "spend limit" }), true)) &&
    /a spend limit is not retried/.test(els.rows.innerHTML)]);
  checks.push(["limits: a subscription stop with no reset time says it is unknown",
    /stopped: usage limit \u00b7 reset time unknown/.test(said(lim({ window: null, label: "usage limit", resets_at: null }), false))]);
  // The cat: every live session stopped on a limit, and it naps till the soonest reset.
  render({ rows: [R("a1", { limited: lim() }), R("a2", { kind: "quiet", limited: lim({ resets_at: at(23, 30) }), armed: true })], quiet: "" });
  checks.push(["limits: with every live session stopped, the cat is out of treats till the soonest reset",
    els.says.textContent === "out of treats till 11:04 PM", els.says.textContent]);
  render({ rows: rowsL, quiet: "" });
  checks.push(["limits: ...but not while another one works", !/out of treats/.test(els.says.textContent), els.says.textContent]);
}
// The Rust board lifts an unarmed stopped row to attend, from crew's pane files.
{
  const W = (id) => ({ id, title: id, cwd: "/w/" + id, desc: "", running: false, branch: "none", pr: "none", dirty: false });
  const t = (ws, s) => ({ kind: "terminal", lifecycle: "running", cwd: "/w/" + ws.toLowerCase(), label: "Claude Code",
    agents: [{ kind: "claude", state: "idle" }], projections: [{ workspace_id: ws, panel_id: s }] });
  const st = stateFrom({ plans: {}, workspaces: [W("W-Q"), W("W-S")],
    current: { items: [t("W-Q", "S-Q"), t("W-S", "S-S")] },
    pane_files: [{ ws: "W-Q", surface: "S-Q", state: "idle", at: 1000 },
      { ws: "W-S", surface: "S-S", state: "idle", at: 1000, limited: { error: "rate_limit", session: "s", at: 1000,
        window: "five_hour", resets_at: 9e12, tries: 0, next_try: null } }] });
  const r = Object.fromEntries(st.rows.map((x) => [x.id, x]));
  checks.push(["limits (rust): an unarmed stopped row is lifted to attend, its jump first; the other stays quiet",
    r["W-S"]?.kind === "attend" && r["W-S"]?.chips?.[0] === "jump" && r["W-S"]?.limited?.label === "5h limit" &&
    r["W-S"]?.armed === false && r["W-Q"]?.kind === "quiet" && st.rows[0].id === "W-S", JSON.stringify(st.rows.map((x) => [x.id, x.kind]))]);
}

// ---- the archive chip: on a quiet row, never on a working one -------------
// (What the server does with a press is checked against the running server,
// with the review routes below.)
{
  const W = (s, running) => ({ id: s, title: s, cwd: "/w/" + s, desc: "", running,
    branch: "none", pr: "none", dirty: false });
  const out = Object.fromEntries(stateFrom({ plans: {}, workspaces: [W("idle", false), W("busy", true)] })
    .rows.map(r => [r.id, [r.kind, r.chips]]));
  checks.push(["archive: a quiet row offers the archive chip",
    out.idle[0] === "quiet" && out.idle[1].includes("archive")]);
  checks.push(["archive: a working row does not", out.busy[0] === "running" && !out.busy[1].includes("archive")]);
  const intent = readFileSync(join(HERE, "intent.js"), "utf8"), rjs = readFileSync(join(HERE, "render.js"), "utf8");
  checks.push(["archive: the chip is clickable and has a tooltip",
    /"archive": "archive"/.test(intent) && /"archive": "Close this workspace/.test(rjs)]);
}

// ---- the notifications footer: escaped, keeps its open state, hides when empty ----
{
  const NOW = Date.now();
  const NOTES = [
    { at: NOW - 120000, ws: "W-1", pane: "P-1", kind: "waiting", title: "api · needs you", body: "Merge <img src=x onerror=1>?", shown: true, why: "", source: "app" },
    { at: NOW - 600000, ws: "W-2", pane: "P-2", kind: "finished", title: "docs · done", body: "Finished its turn", shown: false, why: "on screen", source: "app" },
    { at: NOW - 900000, ws: "", pane: "", kind: "\"><script>", title: "odd {{kind}} `x`", body: "", shown: true, why: "", source: "hook" },
  ];
  els.news = mk("news");
  els.news.setAttribute("open", "");
  render({ rows: [], quiet: "", notes: NOTES });
  const body = els["news-body"].innerHTML, lede = els["news-lede"].innerHTML;
  checks.push(["notes: the footer shows when the log has entries", els.news.hidden === false]);
  checks.push(["notes: the title is a bell named Notifications, not a word",
    /<span id="news-ttl" role="img" aria-label="Notifications"[^>]*><svg[^>]*aria-hidden="true"/.test(pageHtml)]);
  checks.push(["notes: the collapsed line is the newest entry", lede.startsWith("<b>api · needs you</b>") && els["news-lede"].className === ""]);
  // The app has W-1 open: its note gives way on the collapsed line, and
  // comes back when the selection moves on.
  els.rows.attrs["data-app-sel"] = "W-1";
  els.news.__lede();
  const skipped = els["news-lede"].innerHTML;
  els.rows.attrs["data-app-sel"] = "";
  els.news.__lede();
  checks.push(["notes: the collapsed line skips a note about the open workspace, and the list keeps it",
    skipped.startsWith("<b>docs · done</b>") && els["news-lede"].innerHTML.startsWith("<b>api · needs you</b>") &&
    els["news-body"].innerHTML.includes("api · needs you"), skipped]);
  // A newer finish doesn't push an older call on you off the line.
  render({ rows: [], quiet: "", notes: [{ ...NOTES[1], at: NOW, title: "web · done", shown: true }, ...NOTES] });
  checks.push(["notes: the collapsed line puts a call on you before a newer finish, its text in its own span",
    els["news-lede"].innerHTML.startsWith("<b>api · needs you</b><br><span class=\"nb\">"), els["news-lede"].innerHTML]);
  // Leave no wave behind for the checks below.
  for (const a of ["data-wave-at", "data-new", "data-wave-tier", "data-top-at"]) delete els.news.attrs[a];
  render({ rows: [], quiet: "", notes: NOTES });
  checks.push(["notes: one paragraph per entry, newest first, coloured by kind",
    (body.match(/<p class="ni /g) || []).length === 3 && body.indexOf("api ·") < body.indexOf("docs ·") &&
    body.includes('class="ni attend"') && body.includes('class="ni done skip"'), body]);
  checks.push(["notes: a skipped banner is greyed and says not shown, and why", /class="ni done skip"[^>]*title="not shown: on screen"/.test(body) &&
    body.includes('<span class="nskip">not shown</span>'), body]);
  // The board's one format (clockOf): "1:05 PM" today, "Nov 5 11:40 PM" on another day.
  render({ rows: [], quiet: "", notes: [{ ...NOTES[0], at: NOW - 2 * 864e5 }] });
  const oldAt = (/<span class="nago">([^<]*)<\/span>/.exec(els["news-body"].innerHTML) || [])[1] || "";
  const ages = [...body.matchAll(/<span class="nago">([^<]*)<\/span>/g)].map((m) => m[1]);
  checks.push(["notes: each entry says the time it came, in the board's one format, which a quiet board cannot freeze",
    ages.length === 3 && ages.every((a) => /^(?:[A-Z][a-z]{2} \d{1,2} )?\d{1,2}:\d{2} [AP]M$/.test(a)) &&
    /^[A-Z][a-z]{2} \d{1,2} \d{1,2}:\d{2} [AP]M$/.test(oldAt), ages.join(" | ") + " / " + oldAt]);
  render({ rows: [], quiet: "", notes: NOTES });
  checks.push(["notes: an entry carries its workspace and pane for the click, one without carries none",
    body.includes('data-ws="W-1" data-pane="P-1"') && !/data-ws=""/.test(body), body]);
  checks.push(["notes: text is plain: escaped, with no affordances",
    !body.includes("<img") && !lede.includes("<img") && body.includes("odd {{kind}} `x`") && !body.includes("<code>")]);
  checks.push(["notes: an unknown kind cannot reach the class attribute",
    body.includes('class="ni quiet"') && !body.includes("<script")]);
  render({ rows: [], quiet: "", notes: NOTES.slice(1) });
  checks.push(["notes: a newest entry that was not shown greys the collapsed line too",
    els["news-lede"].className === "skip" && els["news-lede"].innerHTML.startsWith("<b>docs · done</b>")]);
  render({ rows: [], quiet: "", notes: NOTES });
  checks.push(["notes: the <details> keeps its open state across a push", els.news.getAttribute("open") === ""]);
  render({ rows: [], quiet: "", notes: [] });
  checks.push(["notes: an empty log hides the footer", els.news.hidden === true]);
  render({ rows: [], quiet: "" });
  checks.push(["notes: a push without notes (an old collector) hides it too", els.news.hidden === true]);
  // The wave: a note newer than the last push's newest waves the closed line
  // once; notes in one push or close pushes share one wave and are counted.
  {
    mk("news-new");
    els.news = mk("news");
    render({ rows: [], quiet: "", notes: NOTES });
    const firstWave = els["news-lede"].className;
    const later1 = { ...NOTES[0], at: NOW + 1000, title: "web · done", kind: "finished" };
    const later2 = { ...NOTES[0], at: NOW + 2000, title: "api · needs you" };
    render({ rows: [], quiet: "", notes: [later1, ...NOTES] });
    const one = els["news-lede"].className, oneN = els["news-new"].textContent;
    render({ rows: [], quiet: "", notes: [later2, later1, ...NOTES] });
    const two = els["news-lede"].className, twoN = els["news-new"].textContent, waveAt = els.news.getAttribute("data-wave-at");
    render({ rows: [], quiet: "", notes: NOTES });
    const back = els["news-new"].textContent;
    checks.push(["notes: the first push does not wave (a reload is not news)", !/wave/.test(firstWave), firstWave]);
    checks.push(["notes: a newer note waves the closed line once, in working's colour", /\bwave\b/.test(one) && !/w-attend/.test(one) && oneN === "", one + " / " + oneN]);
    checks.push(["notes: a second note close behind joins the same wave and is counted; a call on you waves amber",
      /\bwave\b/.test(two) && /w-attend/.test(two) && twoN === "2 new" && waveAt === els.news.getAttribute("data-wave-at"), two + " / " + twoN]);
    checks.push(["notes: a log that lost its newest entries is not news", back === "2 new" && els.news.getAttribute("data-new") === "2"]);
    checks.push(["board.html: the closed line shows two lines of the newest note, and the wave stops under reduced motion",
      /#news-lede\{[^}]*-webkit-line-clamp:2/.test(pageHtml) && /prefers-reduced-motion:no-preference\)\{\s*#news-lede\{position:relative[^}]*\}[\s\S]*#news-lede\.wave::after\{[^}]*animation:wake-line/.test(pageHtml)]);
  }
  // Daylight, the app's cream light: the board carries its own tokens for it,
  // and each page the app frames listens for the app saying it is on.
  checks.push(["board.html: Daylight's own tokens come last, after the light palette",
    pageHtml.lastIndexOf(":root[data-daylight]{") > pageHtml.lastIndexOf(':root[data-theme="light"]{')]);
  for (const f of ["agent.html", "run.html", "runs.html", "usage.tmpl.html", "artifacts.tmpl.html"]) {
    checks.push([`${f}: listens for the app's Daylight`,
      /addEventListener\("message",function\(e\)\{if\(e\.source!==parent[^}]*regattaDaylight/.test(readFileSync(join(HERE, f), "utf8"))]);
  }
  checks.push(["board.html has the footer's targets inside a <details>",
    /<details id="news"[^>]*>[\s\S]*id="news-ttl"[\s\S]*id="news-lede"[\s\S]*id="news-body"[\s\S]*<\/details>/.test(pageHtml)]);
}

// A stand-in for lookout's engine at `dir`: each run appends {argv, ws, host}
// to `log` (ws from SEAMUX_WORKSPACE_ID), and while
// `slow` exists it takes a second over it.
const fakeLookout = (dir, log, slow) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lookout.mjs"), `import fs from "node:fs";
if (fs.existsSync(${JSON.stringify(slow)})) await new Promise(r => setTimeout(r, 1000));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2),
  ws: process.env.SEAMUX_WORKSPACE_ID || "", host: process.env.SEAMUX_HOST || "" }) + "\\n");\n`);
};
const jsonlOf = (f) => {
  try { return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

// ---------------------------------------------------------------------------
// The intent server's review routes, against the real server booted under a
// temp HOME (its PLANS and token files resolve from HOME at import), on a
// port of its own so a running board is never touched, and on the tmux
// backend with a machine of its own (IM below).
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const net = await import("node:net");
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const HOME = fs.mkdtempSync(join(os.tmpdir(), "board-probe-intent-"));
  const reviews = join(HOME, ".claude", "plans", "reviews");
  fs.mkdirSync(reviews, { recursive: true });
  // A token file left world-readable: the server must discard it and tighten the file.
  fs.mkdirSync(join(HOME, ".cache", "cmux-crew"), { recursive: true });
  fs.writeFileSync(join(HOME, ".cache", "cmux-crew", "board-intent.token"), "loose", { mode: 0o644 });
  fs.chmodSync(join(HOME, ".cache", "cmux-crew", "board-intent.token"), 0o644);
  const review = {
    id: "demo", title: "demo", updatedAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "a.js" }],
    findings: [{ id: "f1", file: "a.js", line: 2, severity: "major", status: "open", thread: [] }],
    threads: [],
  };
  // The Rust server forwards /review/ to lookout's own server, found through
  // lookout's engine pointer: point it at this checkout's lookout.
  fs.mkdirSync(join(HOME, ".claude", "lookout"), { recursive: true });
  fs.writeFileSync(join(HOME, ".claude", "lookout", "engine.json"),
    JSON.stringify({ root: join(HERE, "..", "..", "lookout"), version: "probe" }, null, 2) + "\n");
  fs.mkdirSync(join(HOME, ".claude", "deep-plan"), { recursive: true });
  fs.writeFileSync(join(HOME, ".claude", "deep-plan", "engine.json"),
    JSON.stringify({ root: join(HERE, "..", "..", "deep-plan"), version: "probe" }, null, 2) + "\n");
  fs.writeFileSync(join(reviews, "demo.json"), JSON.stringify(review));
  fs.writeFileSync(join(reviews, "demo.html"), "<!doctype html><html><body><p>page</p></body></html>");
  // A review with the ownership quiz on: two notes with questions, answered
  // through op answer and graded against the stored answer.
  const q = (prompt, answer) => ({ prompt, options: ["one", "two", "three"], answer, why: "because" });
  fs.writeFileSync(join(reviews, "quiz.json"), JSON.stringify({
    id: "quiz", title: "quiz", updatedAt: "2026-01-01T00:00:00.000Z", policy: { quiz: true },
    files: [{ path: "a.js" }], findings: [], threads: [],
    notes: [{ id: "n1", files: ["a.js"], quiz: q("first?", 1) }, { id: "n2", files: ["a.js"], quiz: q("second?", 2) },
            { id: "n3", files: ["a.js"] }],
  }));
  const pinned = await new Promise(res => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
  // A stand-in for VS Code's `code`: it records what it was asked to open.
  const fakeCode = join(HOME, "fake-code");
  fs.writeFileSync(fakeCode, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${join(HOME, "fake-code.log")}"\n`, { mode: 0o755 });
  // The server runs on the tmux backend, on a machine of its own: the board
  // feed below ranks that machine's registry. A stand-in `open` first on
  // PATH records every page, URL or file the server would hand macOS, so a
  // click never reaches the person's browser.
  const IM = new TmuxMachine("intent");
  const stubBin = join(HOME, "stub-bin"), openLog = join(HOME, "open.log");
  fs.mkdirSync(stubBin);
  fs.writeFileSync(join(stubBin, "open"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${openLog}"\n`, { mode: 0o755 });
  const opened = () => fs.existsSync(openLog) ? fs.readFileSync(openLog, "utf8") : "";
  const ienv = { ...process.env, HOME, XDG_CACHE_HOME: join(HOME, ".cache"), ...IM.env(), PATH: `${stubBin}:${process.env.PATH}`,
    CREW_INTENT_PORT: String(pinned), PYTHONFAULTHANDLER: "1", CREW_CODE_BIN: fakeCode, CREW_BOARD_HEARTBEAT: "1" };
  const [icmd, ...ipre] = tool("crew-board-intent");
  const srv = spawn(icmd, ipre, { env: toolEnv(ienv), stdio: ["ignore", "pipe", "pipe"] });
  // Kept, not discarded: when the server does not come up on a runner, its
  // own output and log are the only account of why, and HOME is gone after.
  let srvOut = "", srvExit = null;
  const keep = c => { srvOut = (srvOut + c).slice(-4000); };
  srv.stdout.on("data", keep);
  srv.stderr.on("data", keep);
  srv.on("exit", (code, sig) => { srvExit = sig || code; });
  const tokenFile = join(HOME, ".cache", "cmux-crew", "board-intent.token");
  const portFile = join(HOME, ".cache", "cmux-crew", "board-intent.port");
  const logFile = join(HOME, ".cache", "cmux-crew", "board-intent.log");
  const why = () => {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").slice(-2000) : "(no board-intent.log)";
    return `server ${srvExit === null ? "still running" : "exited " + srvExit}; ` +
      `port file ${fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").trim() : "missing"}, ` +
      `token file ${fs.existsSync(tokenFile) ? "present" : "missing"}\n--- output ---\n${srvOut.trim() || "(none)"}\n--- log ---\n${log.trim()}`;
  };
  // Up when it answers, on the port it wrote: the pin is a preference the
  // server may fall back from, and a cold start on a CI runner can take
  // seconds to start. Never a fixed sleep.
  let port = 0;
  const ping = p => new Promise(res => {
    const r = http.request({ host: "127.0.0.1", port: p, method: "GET", path: "/health" }, resp => { resp.resume(); res(true); });
    r.on("error", () => res(false));
    r.setTimeout(1000, () => { r.destroy(); res(false); });
    r.end();
  });
  for (const deadline = Date.now() + 20000; Date.now() < deadline && srvExit === null; await new Promise(r => setTimeout(r, 100))) {
    const p = fs.existsSync(portFile) ? parseInt(fs.readFileSync(portFile, "utf8"), 10) : 0;
    if (p && fs.existsSync(tokenFile) && await ping(p)) { port = p; break; }
  }
  const token = port && fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
  const ORIGIN = `http://127.0.0.1:${port}`;
  const req = (method, path, { headers = {}, body = null } = {}) => new Promise(res => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, resp => {
      let d = ""; resp.on("data", c => (d += c)); resp.on("end", () => res({ status: resp.statusCode, headers: resp.headers, body: d }));
    });
    r.on("error", e => res({ status: 0, headers: {}, body: String(e) }));
    if (body != null) r.write(body);
    r.end();
  });
  const post = (obj, { origin = ORIGIN, type = "application/json", path = "/review/demo", raw = null } = {}) => {
    const body = raw ?? JSON.stringify(obj);
    const headers = { "Content-Type": type, "Content-Length": Buffer.byteLength(body) };
    if (origin) headers.Origin = origin;
    return req("POST", path, { headers, body });
  };
  const store = () => JSON.parse(fs.readFileSync(join(reviews, "demo.json"), "utf8"));
  try {
    checks.push(["review route: the server came up under the temp HOME", !!token]);
    if (!token) {
      // Still running but never listening: abort it, and faulthandler
      // (PYTHONFAULTHANDLER) prints the stack it was stuck in.
      if (srvExit === null) {
        srv.kill("SIGABRT");
        for (let i = 0; i < 30 && srvExit === null; i++) await new Promise(r => setTimeout(r, 100));
      }
      throw new Error("the intent server never answered; the review route checks are skipped\n" + why());
    }
    checks.push(["intent token: a loose token file is replaced and made 0600",
      token !== "loose" && (fs.statSync(tokenFile).mode & 0o777) === 0o600]);
    const page = await req("GET", "/review/demo");
    // The token the page carries is lookout's, behind the server's proxy.
    // The page's calls use it.
    const rtoken = (page.body.match(/window\.lookout\.serve\(\{ token: "([^"]+)", id: "demo" \}\)/) || [])[1] || "";
    checks.push(["review route: the page is served with its token script before </body>",
      page.status === 200 && !!rtoken &&
      page.body.indexOf("window.lookout.serve") < page.body.indexOf("</body>"), page.status + " " + page.body.slice(0, 200)]);
    // The plan routes answer alike from either server (the Rust one forwards
    // them to deep-plan's): a missing plan, and an act without its token.
    const nope = await req("GET", "/plan/no-such-plan");
    const badInc = await req("GET", "/inc?t=wrong&slug=x&n=1&a=go");
    checks.push(["plan routes: a missing plan is 404, and /inc refuses a bad token",
      nope.status === 404 && /no such plan page/.test(nope.body) && badInc.status === 403 && /bad token/.test(badInc.body),
      nope.status + " " + nope.body + " | " + badInc.status + " " + badInc.body]);
    const noTok = await req("GET", "/review/demo.json");
    const withTok = await req("GET", `/review/demo.json?t=${encodeURIComponent(rtoken)}`);
    checks.push(["review route: the record needs the token, and opens to no other origin",
      noTok.status === 403 && withTok.status === 200 && JSON.parse(withTok.body).id === "demo" &&
      !("access-control-allow-origin" in withTok.headers)]);
    checks.push(["review route: an id that is not a slug is not a file",
      (await req("GET", "/review/..%2Fdemo")).status === 404 && (await req("GET", "/review/nope")).status === 404]);
    // DNS rebinding: the page is reached at 127.0.0.1, but the browser names the attacker's host.
    const rebound = await req("GET", "/review/demo", { headers: { Host: `evil.example:${port}` } });
    const localhost = await req("GET", "/health", { headers: { Host: `localhost:${port}` } });
    checks.push(["intent server: a foreign Host is refused, localhost on its port is not",
      rebound.status === 403 && !rebound.body.includes(token) && localhost.status === 200 &&
      (await req("GET", "/health", { headers: { Host: "127.0.0.1:1" } })).status === 403]);

    {
      // /health names the server, so a client can tell it from whatever else
      // holds a recorded port.
      const h = await req("GET", "/health");
      let hj = {}; try { hj = JSON.parse(h.body); } catch {}
      checks.push(["intent server: /health names it, with its pid",
        h.status === 200 && hj.ok === true && hj.server === "crew-board-intent" && Number.isInteger(hj.pid),
        h.body]);
      // Every page says who may frame it: itself and the app, not any site.
      const fa = r => String(r.headers["content-security-policy"] || "");
      const framed = r => /frame-ancestors /.test(fa(r)) && fa(r).includes("'self'") && fa(r).includes("tauri://localhost") &&
        !/\*/.test(fa(r)) && !/https?:\/\/evil/.test(fa(r));
      const rv = await req("GET", "/review/demo");
      checks.push(["intent server: a review page passed through says frame-ancestors (the app and itself)",
        rv.status === 200 && framed(rv), fa(rv)]);
      checks.push(["intent server: a JSON answer carries no page policy",
        !("content-security-policy" in (await req("GET", "/health")).headers)]);
    }

    // The Wake's routes, against a store seeded under the temp HOME. The page
    // names row ids; nothing it sends is a path.
    const kept = join(HOME, "notes.md");
    fs.writeFileSync(kept, "# notes\n");
    // seamux makes the store with its own schema (any read opens it), then
    // plain sqlite3 adds the rows: the schema's triggers index them.
    runTool("crew-artifacts", ["search"], { env: { ...process.env, HOME } });
    execFileSync("python3", ["-c", [
      "import os, sqlite3, sys",
      "db = sqlite3.connect(os.path.join(os.environ['HOME'], '.claude', 'crew', 'artifacts.db'))",
      "rows = [('file', sys.argv[1], sys.argv[1], 'notes.md', 'write the notes'),",
      "        ('temp', '/private/tmp/wake-gone.txt', '/private/tmp/wake-gone.txt', 'gone.txt', ''),",
      "        ('plan', 'wake-plan', '', 'a plan', '')]",
      "db.executemany(\"INSERT INTO artifacts(ws, kind, locator, path, title, prompt) VALUES ('/w/wake', ?, ?, ?, ?, ?)\", rows)",
      "db.commit()"].join("\n"), kept], { env: { ...process.env, HOME } });
    const tq = `t=${encodeURIComponent(token)}`;
    const wp = await req("GET", "/artifacts?ws=" + encodeURIComponent("</script><b>x"));
    checks.push(["wake: the page carries its token, and a ws cannot close the boot block",
      wp.status === 200 && wp.body.includes(`"t": "${token}"`) && wp.body.includes("\\u003c/script\\u003e") &&
      !wp.body.includes("</script><b>x")]);
    const wd0 = await req("GET", "/artifacts/data?ws=%2Fw%2Fwake");
    const wd = await req("GET", `/artifacts/data?${tq}&ws=%2Fw%2Fwake`);
    let wj = {};
    try { wj = JSON.parse(wd.body); } catch {}
    const byTitle = t => (wj.rows || []).find(r => r.title === t) || {};
    checks.push(["wake: rows need the token, and open to no other origin",
      wd0.status === 403 && wd.status === 200 && !("access-control-allow-origin" in wd.headers) &&
      (wj.rows || []).length === 3]);
    checks.push(["wake: a missing file is gone, a present one is not",
      byTitle("gone.txt").state === "gone" && ["ok", "risk"].includes(byTitle("notes.md").state)]);
    checks.push(["wake: search goes through the prompt", await (async () => {
      const r = await req("GET", `/artifacts/data?${tq}&ws=%2Fw%2Fwake&q=notes+write`);
      try { return JSON.parse(r.body).rows.map(x => x.title).join() === "notes.md"; } catch { return false; }
    })()]);
    const wo = async q => { const r = await req("GET", `/artifacts/open?${tq}&${q}`); try { return JSON.parse(r.body); } catch { return {}; } };
    checks.push(["wake: open needs the token", (await req("GET", `/artifacts/open?id=${byTitle("gone.txt").id}`)).status === 403]);
    checks.push(["wake: open takes a row id, not a path",
      (await wo("path=" + encodeURIComponent(kept))).detail === "bad id" && (await wo("id=99999")).detail === "no such row"]);
    checks.push(["wake: a gone row says so instead of opening",
      /^gone: /.test((await wo("id=" + byTitle("gone.txt").id)).detail || "")]);
    const kp = (obj, o = {}) => post({ t: token, ...obj }, { path: "/artifacts/keep", ...o });
    checks.push(["wake keep: the POST guards hold (Origin, JSON, token)",
      (await kp({ id: byTitle("notes.md").id }, { origin: "" })).status === 403 &&
      (await kp({ id: byTitle("notes.md").id }, { origin: "https://evil.example" })).status === 403 &&
      (await kp({ id: byTitle("notes.md").id }, { type: "text/plain" })).status === 415 &&
      (await kp({ id: byTitle("notes.md").id, t: "nope" })).status === 403]);
    checks.push(["wake keep: a path in the body is not an id",
      JSON.parse((await kp({ path: kept })).body).error === "bad id" &&
      JSON.parse((await kp({ id: String(byTitle("notes.md").id) })).body).error === "bad id"]);
    checks.push(["wake keep: a gone file is refused with its reason",
      JSON.parse((await kp({ id: byTitle("gone.txt").id })).body).why === "the file is gone"]);
    const kr = await kp({ id: byTitle("notes.md").id });
    let kj = {};
    try { kj = JSON.parse(kr.body); } catch {}
    // notes.md sits under the temp HOME, itself in a temp root on every runner.
    checks.push(["wake keep: an at-risk file is copied into kept/ and the row repointed",
      kr.status === 200 && kj.ok && kj.path.startsWith(join(HOME, ".claude", "crew", "kept") + "/") &&
      fs.readFileSync(kj.path, "utf8") === "# notes\n" && kj.was === kept]);
    const pp = (obj, o = {}) => post({ t: token, ...obj }, { path: "/artifacts/publish", ...o });
    checks.push(["wake publish: the POST guards hold, and it takes an id",
      (await pp({ id: byTitle("gone.txt").id }, { origin: "https://evil.example" })).status === 403 &&
      (await pp({ id: byTitle("gone.txt").id, t: "nope" })).status === 403 &&
      JSON.parse((await pp({ path: kept })).body).error === "bad id"]);
    checks.push(["wake publish: a gone or non-page file is refused before any terminal opens",
      /only a present HTML/.test(JSON.parse((await pp({ id: byTitle("gone.txt").id })).body).detail) &&
      /only a present HTML/.test(JSON.parse((await pp({ id: byTitle("a plan").id })).body).detail)]);
    checks.push(["wake publish: the row says whether it can be published",
      byTitle("notes.md").publishable === true && byTitle("gone.txt").publishable === false]);
    // The kept copy sits in ~/.claude/crew/kept, outside any repo, where
    // crew-code-open exits 1 by design: the Wake falls through to the editor.
    const ed = await wo("id=" + byTitle("notes.md").id);
    const edLog = fs.existsSync(join(HOME, "fake-code.log")) ? fs.readFileSync(join(HOME, "fake-code.log"), "utf8") : "";
    checks.push(["wake open: a file outside any repo still opens in the editor",
      ed.ok === true && edLog.includes(kj.path), JSON.stringify(ed) + " " + edLog]);
    const ka = await kp({ ws: "/w/wake", all: true });
    checks.push(["wake keep: keep all answers per row", ka.status === 200 && Array.isArray(JSON.parse(ka.body).results)]);
    checks.push(["wake: a plan surface is one of three names",
      (await wo(`id=${byTitle("a plan").id}&s=..%2F..%2Fetc`)).detail === "unknown plan surface"]);

    const ok = { op: "comment", t: rtoken, file: "a.js", line: 1, side: "new", text: "why?" };
    checks.push(["review POST: no Origin is refused", (await post(ok, { origin: "" })).status === 403]);
    checks.push(["review POST: another origin is refused", (await post(ok, { origin: "https://evil.example" })).status === 403]);
    checks.push(["review POST: only JSON", (await post(ok, { type: "text/plain" })).status === 415]);
    checks.push(["review POST: over 64KB is refused", (await post({ ...ok, text: "x".repeat(70 * 1024) })).status === 413]);
    checks.push(["review POST: a wrong token is refused", (await post({ ...ok, t: "nope" })).status === 403]);
    checks.push(["review POST: an unknown op is refused", (await post({ ...ok, op: "delete" })).status === 400]);
    checks.push(["review POST: an unknown review is 404", (await post(ok, { path: "/review/nope" })).status === 404]);
    checks.push(["review POST: a file outside the review is refused", (await post({ ...ok, file: "zzz.js" })).status === 400]);
    checks.push(["review store untouched by every refusal", store().threads.length === 0 && store().updatedAt === review.updatedAt]);

    const c = await post(ok);
    const s1 = store();
    checks.push(["review POST comment: a new thread, written as the human",
      c.status === 200 && JSON.parse(c.body).item === "t1" && s1.threads[0].messages[0].by === "human" &&
      s1.threads[0].messages[0].text === "why?" && s1.updatedAt !== review.updatedAt]);
    await post({ op: "comment", t: rtoken, item: "f1", text: "is this real?" });
    await post({ op: "resolve", t: rtoken, item: "f1", text: "fixed, thanks" });
    const s2 = store();
    const f1 = s2.findings[0];
    checks.push(["review POST: a reply and a resolve on a finding, both the human's",
      f1.thread.length === 2 && f1.thread[0].text === "is this real?" && f1.status === "resolved" &&
      f1.statusBy === "human" && f1.thread[1].kind === "status" && f1.thread[1].to === "resolved"]);
    await post({ op: "reopen", t: rtoken, item: "f1" });
    await post({ op: "dismiss", t: rtoken, item: "t1" });
    const s3 = store();
    checks.push(["review POST: reopen; and a comment thread is resolved, never dismissed",
      s3.findings[0].status === "open" && s3.threads[0].status === "resolved"]);
    // Each POST also starts a detached `lookout sync` (review_sync), which
    // rewrites the same review under its own lock and temp file. A slow CI
    // runner can still be inside one when the last POST returns, so give the
    // in-flight writes up to 10s to finish; a temp or lock file still there
    // after that was left behind.
    const transient = () => fs.readdirSync(reviews).filter(n => n.includes(".tmp-") || n.endsWith(".lock") || n.endsWith(".lock-break"));
    for (let i = 0; i < 100 && transient().length; i++) await new Promise(r => setTimeout(r, 100));
    checks.push(["review POST: writes are atomic (no temp files left)", !transient().length]);
    // The quiz's answer op: refused without a quiz, a question or a usable
    // pick; graded and recorded once, as the human's.
    const qstore = () => JSON.parse(fs.readFileSync(join(reviews, "quiz.json"), "utf8"));
    const ans = (o, path = "/review/quiz") => post({ op: "answer", t: rtoken, ...o }, { path });
    checks.push(["review POST answer: a review without the quiz refuses it",
      (await ans({ item: "f1", pick: 0 }, "/review/demo")).status === 400]);
    checks.push(["review POST answer: a note without a question, or no such note, is 404",
      (await ans({ item: "n3", pick: 0 })).status === 404 && (await ans({ item: "n9", pick: 0 })).status === 404]);
    checks.push(["review POST answer: the pick is an index as written (not a bool, a string, or off the end)",
      (await ans({ item: "n1", pick: true })).status === 400 && (await ans({ item: "n1", pick: "1" })).status === 400 &&
      (await ans({ item: "n1", pick: 3 })).status === 400 && (await ans({ item: "n1", pick: -1 })).status === 400 &&
      !qstore().notes[0].quiz.answered]);
    const wrong = await ans({ item: "n1", pick: 2 });
    const a1 = qstore().notes[0].quiz.answered;
    checks.push(["review POST answer: a wrong pick is graded and recorded as the human's",
      wrong.status === 200 && a1 && a1.pick === 2 && a1.correct === false && a1.by === "human" && !!a1.at &&
      JSON.parse(wrong.body).review.notes[0].quiz.answered.pick === 2]);
    const again = await ans({ item: "n1", pick: 1 });
    checks.push(["review POST answer: recorded once (a second answer is refused, the first kept)",
      again.status === 409 && qstore().notes[0].quiz.answered.pick === 2]);
    checks.push(["review POST answer: a right pick is graded right",
      (await ans({ item: "n2", pick: 2 })).status === 200 && qstore().notes[1].quiz.answered.correct === true]);
    // A lock left by a crashed writer is broken once stale. Its own try: a
    // failure here must not skip the button and feed checks below.
    try {
      const lock = join(reviews, "demo.lock");
      // Each write above starts a detached `lookout sync`, which takes this
      // same lock for a moment: wait for it to go before planting one, or
      // mkdir meets the sync's lock (EEXIST).
      const gone = async () => {
        for (const t = Date.now() + 5000; Date.now() < t;) {
          if (!fs.existsSync(lock) && !fs.existsSync(lock + "-break")) return true;
          await new Promise(r => setTimeout(r, 50));
        }
        return false;
      };
      let planted = false;
      for (let i = 0; i < 20 && !planted; i++) {
        await gone();
        try { fs.mkdirSync(lock); planted = true; } catch (e) { if (e.code !== "EEXIST") throw e; }
      }
      const old = new Date(Date.now() - 60000);
      if (planted) fs.utimesSync(lock, old, old);
      // The 200 is the proof: a lock that was waited on rather than broken would
      // time the write out. The lock is then checked gone, after a wait for the
      // sync this write starts.
      const after = await post({ op: "comment", t: rtoken, item: "t1", text: "after a crash" });
      const clear = await gone();
      checks.push(["review POST: a stale lock is broken, not waited on", planted && after.status === 200 && clear,
        JSON.stringify({ planted, status: after.status, clear })]);
    } catch (e) {
      checks.push(["review POST stale-lock check ran to the end: " + e.message, false]);
    }
    // Done with lookout's server (the Rust proxy's): stop it, and let the
    // syncs its writes started finish, since each lookout run rewrites the
    // engine pointer the button checks below replace with a fake.
    try { process.kill(JSON.parse(fs.readFileSync(join(HOME, ".claude", "lookout", "serve.json"), "utf8")).pid); } catch { /* none */ }
    await new Promise(r => setTimeout(r, 1500));

    // ---- row buttons, through /do (tmux) -----------------------------------
    // What the server does for a row's buttons on the app's tmux: lookout's
    // diff, its one-build-at-a-time guard, and its refusals. The collector
    // writes the click table; lookout is a stand-in that logs each run and,
    // while `slow` exists, takes a second over it.
    const U = "8B5F643D-E94F-41B8-945C-EBCB4DF64FB1";
    runTool("crew-board", ["write-targets"], { env: ienv, input: JSON.stringify({ rows: [
      { id: U, ref: U, cwd: HERE, name: "n", slug: "s",
        panes: [{ surface: "S-PANE-A", kind: "claude" }, { surface: "S-PANE-T", kind: "term" }],
        agents: [{ surface: "S-PANE-A", session: "sess-1", id: "a1", kind: "agent" }, { surface: "S-PANE-A", session: "sess-1", id: "wf_1", kind: "workflow" }] }] }) });
    const LK = join(HOME, "fake-lookout"), lkLog = join(HOME, "lookout.jsonl"), slow = join(HOME, "slow");
    fakeLookout(LK, lkLog, slow);
    fs.mkdirSync(join(HOME, ".claude", "lookout"), { recursive: true });
    fs.writeFileSync(join(HOME, ".claude", "lookout", "engine.json"), JSON.stringify({ root: LK }));
    const press = async (a, r = U, x = "") => {
      for (const f of [openLog, lkLog]) fs.rmSync(f, { force: true });
      const res = await req("GET", `/do?a=${encodeURIComponent(a)}&r=${encodeURIComponent(r)}&x=${x}&t=${encodeURIComponent(token)}`);
      return { status: res.status, res: JSON.parse(res.body || "{}"), opened: opened(), lookout: jsonlOf(lkLog) };
    };
    const diff = await press("diff");
    checks.push(["buttons (tmux): diff makes the branch's review in lookout, for the row's workspace, and says the app's Dock lists it",
      diff.res.ok === true && diff.lookout.length === 1 && diff.lookout[0].ws === U && diff.lookout[0].host === "seamux" &&
      JSON.stringify(diff.lookout[0].argv) === JSON.stringify(["open", "--view-only", "--at", HERE]) &&
      /Dock/.test(diff.res.detail || "") && diff.opened === "", JSON.stringify(diff)]);
    // Two presses while the first build runs: one build. (Both answers read
    // "review made", the busy one too.)
    fs.writeFileSync(slow, "");
    fs.rmSync(lkLog, { force: true });
    const both = await Promise.all([1, 2].map(() =>
      req("GET", `/do?a=diff&r=${U}&t=${encodeURIComponent(token)}`).then(r => JSON.parse(r.body))));
    fs.rmSync(slow);
    const builds = jsonlOf(lkLog).length;
    const third = await press("diff");
    checks.push(["buttons (tmux): a diff pressed while its lookout build runs does not start another",
      builds === 1 && both.every((b) => b.ok === true) && third.lookout.length === 1,
      JSON.stringify({ both, builds, third: third.lookout.length })]);
    // Only a pane the row lists is focused, and only one the app can show
    // (a seamux:// link names UUIDs): neither press opens anything.
    {
      const stray = await press("pane", U, "S-ELSEWHERE"), odd = await press("pane", U, "S-PANE-T");
      checks.push(["panes (tmux): one the row does not list is refused, and a listed one that is no pane id makes no link; nothing opens",
        stray.res.ok === false && /not this row's/.test(stray.res.detail) && odd.res.ok === false &&
        /not a pane the app can show/.test(odd.res.detail) && stray.opened === "" && odd.opened === "", JSON.stringify({ stray, odd })]);
    }
    // A sub-agent or run row opens only an id the row lists, as the kind it is.
    {
      const notice = await press("adapter", U, "workflow");
      checks.push(["agents (tmux): Create adapter for a notice the row does not carry is refused, nothing opened",
        notice.res.ok === false && notice.opened === "", JSON.stringify(notice)]);
      const stray = await press("agent", U, "a-elsewhere"), wrong = await press("run", U, "a1");
      checks.push(["agents (tmux): an agent the row does not list, or a lone agent asked for as a run, is refused, nothing opened",
        stray.res.ok === false && wrong.res.ok === false && stray.opened === "" && wrong.opened === "",
        JSON.stringify({ stray, wrong })]);
    }
    // Reclaim says where it lives instead; the Feed's chips are gone.
    {
      const rc = await press("reclaim"), fd = await press("feed-deny");
      checks.push(["buttons (tmux): reclaim points at the app's wizard and a Feed verb is refused, neither acting",
        rc.res.ok === false && /wizard/.test(rc.res.detail) && fd.status === 400 &&
        rc.opened === "" && fd.opened === "", JSON.stringify({ rc, fd })]);
    }
    const unk = await req("GET", `/do?a=rm&r=${U}&t=${encodeURIComponent(token)}`);
    // archive is in the allowlist: on tmux it reaches the guarded archive,
    // which finds no such workspace on this machine's registry.
    const arch = await press("archive");
    checks.push(["buttons (tmux): an action outside the allowlist is refused, and archive is in it",
      unk.status === 400 && arch.status !== 400 && arch.res.ok === false && /no longer open/.test(arch.res.detail || ""),
      JSON.stringify({ unk: unk.status, arch })]);
    fs.rmSync(join(HOME, ".claude", "lookout"), { recursive: true, force: true });

    // ---- a sub-agent's transcript page: /agent/<session>/<id> --------------
    // Served only for an agent an adapter lists, from a file under the
    // projects folder: the fixture session is a background agent's real files.
    {
      const proj = join(HOME, ".claude", "projects", "-w-repo");
      fs.mkdirSync(proj, { recursive: true });
      fs.cpSync(join(HERE, "..", "..", "app", "crates", "crew-core", "tests", "fixtures", "runs", "projects", "-w-repo", "s-done"),
        join(proj, "s-done"), { recursive: true });
      // and the session's own transcript, which says what prompt launched each.
      fs.copyFileSync(join(HERE, "..", "..", "app", "crates", "crew-core", "tests", "fixtures", "runs", "projects", "-w-repo", "s-done.jsonl"),
        join(proj, "s-done.jsonl"));
      const A = "afbf7fe6ed7060d9e";
      const page = await req("GET", `/agent/s-done/${A}`);
      const data = await req("GET", `/agent/s-done/${A}/data?t=${encodeURIComponent(token)}`);
      const v = (() => { try { return JSON.parse(data.body); } catch (e) { return {}; } })();
      checks.push(["agent page: a listed agent's page carries the token and its ids, framed like the board",
        page.status === 200 && page.body.includes('"t": "' + token + '"') && page.body.includes('"id": "' + A + '"') &&
        /^frame-ancestors 'self' /.test(String(page.headers["content-security-policy"] || "")), page.status + " " + page.body.slice(0, 300)]);
      checks.push(["agent page: its data is the prompt, the steps with each tool's result, and the answer",
        data.status === 200 && v.format === "claude-jsonl" && /sleep 15/.test(v.prompt || "") && v.lastText === "done" &&
        (v.steps || []).some((x) => x.kind === "tool" && x.name === "Bash" && x.result === "(Bash completed with no output)") &&
        v.agent && v.agent.state === "done" && v.agent.transcript === null, data.body.slice(0, 400)]);
      const noTok = await req("GET", `/agent/s-done/${A}/data`), stray = await req("GET", "/agent/s-done/not-listed/data?t=" + encodeURIComponent(token));
      const climb = await req("GET", "/agent/..%2F..%2Fetc/hosts"), deep = await req("GET", "/agent/s-done/x/../../y");
      const fg = await req("GET", "/agent/s-done/f0f0f0f0f0f0f0f0f");
      checks.push(["agent page: no token, an unlisted id, a foreground agent no adapter reports, and a path are refused",
        noTok.status === 403 && stray.status === 404 && fg.status === 404 && [404, 400].includes(climb.status) && [404, 400].includes(deep.status),
        JSON.stringify([noTok.status, stray.status, fg.status, climb.status, deep.status])]);
    }

    // ---- a run's page: /run/<session>/<id>, its data and its events ---------
    {
      const R = "wf_f7b371f3-6f2", q = "?t=" + encodeURIComponent(token);
      const page = await req("GET", `/run/s-done/${R}`), data = await req("GET", `/run/s-done/${R}/data${q}`);
      const v = (() => { try { return JSON.parse(data.body); } catch (e) { return {}; } })();
      checks.push(["run page: the page inlines run.js with the token and its ids, framed like the board",
        page.status === 200 && page.body.includes("root.__runPage = model") && page.body.includes('"id": "' + R + '"') &&
        page.body.includes('"t": "' + token + '"') && !page.body.includes("/*__RUN_JS__*/") &&
        /^frame-ancestors 'self' /.test(String(page.headers["content-security-policy"] || "")), page.body.slice(0, 200)]);
      checks.push(["run page: its data is the run model, with whether each agent has a transcript and never its path",
        data.status === 200 && v.name === "spike-wf" && v.status === "done" && (v.agents || []).length === 2 &&
        v.agents.every((x) => x.transcript === true) && !data.body.includes(".jsonl") && v.agents[0].result.badge === "7", data.body.slice(0, 300)]);
      const noTok = await req("GET", `/run/s-done/${R}/data`), stray = await req("GET", `/run/s-done/wf_nope/data${q}`), evNoTok = await req("GET", `/run/s-done/${R}/events`);
      checks.push(["run page: no token, a run no adapter reports, and the event feed without a token are refused",
        noTok.status === 403 && stray.status === 404 && evNoTok.status === 403, JSON.stringify([noTok.status, stray.status, evNoTok.status])]);
      // The feed's first event is the run.
      const first = await new Promise((res) => {
        let buf = "";
        const r = http.request({ host: "127.0.0.1", port, method: "GET", path: `/run/s-done/${R}/events${q}` }, (resp) => {
          resp.on("data", (c) => { buf += c; if (/event: run\ndata: .*\n\n/.test(buf)) { r.destroy(); res(buf); } });
        });
        r.on("error", () => res(buf));
        setTimeout(() => { r.destroy(); res(buf); }, 5000);
        r.end();
      });
      checks.push(["run page: the event feed sends the run as its first event", /event: run\ndata: \{"id": ?"wf_f7b371f3-6f2"/.test(first), first.slice(0, 200)]);
    }

    // ---- a session's page: /runs/<session>, its data and its events ---------
    {
      const q = "?t=" + encodeURIComponent(token);
      const page = await req("GET", "/runs/s-done"), data = await req("GET", "/runs/s-done/data" + q);
      const v = (() => { try { return JSON.parse(data.body); } catch (e) { return {}; } })();
      checks.push(["session page: the page inlines runs.js with the token and the session, framed like the board",
        page.status === 200 && page.body.includes("root.__runsPage = model") && page.body.includes('"session": "s-done"') &&
        page.body.includes('"t": "' + token + '"') && !page.body.includes("/*__RUNS_JS__*/") &&
        /^frame-ancestors 'self' /.test(String(page.headers["content-security-policy"] || "")), page.body.slice(0, 200)]);
      const by = (k) => (v.runs || []).find((x) => x.kind === k) || {};
      checks.push(["session page: its data is every run, each under the prompt that launched it, and never a transcript path",
        data.status === 200 && (v.runs || []).length === 2 && (by("agent").group || {}).label === "start a background sleeper" &&
        (by("workflow").group || {}).label === "now run the spike workflow" && !data.body.includes(".jsonl") &&
        Array.isArray(v.summaries) && Array.isArray(v.notices), data.body.slice(0, 400)]);
      const noTok = await req("GET", "/runs/s-done/data"), evNoTok = await req("GET", "/runs/s-done/events"), stray = await req("GET", "/runs/s-nope/data" + q);
      const climb = await req("GET", "/runs/..%2Fetc");
      checks.push(["session page: no token, the feed without a token, an unknown session and a path are refused",
        noTok.status === 403 && evNoTok.status === 403 && stray.status === 404 && [404, 400].includes(climb.status),
        JSON.stringify([noTok.status, evNoTok.status, stray.status, climb.status])]);
      // A link opens a file in the session's worktree, at its line, in VS Code
      // (the fake code logs its arguments), and nothing outside it.
      const proj = join(HOME, ".claude", "projects", "-w-repo");
      const wt = join(HOME, "wt");
      fs.mkdirSync(join(wt, "src"), { recursive: true });
      fs.writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
      fs.writeFileSync(join(wt, "src", "a.rs"), "x\n");
      fs.writeFileSync(join(HOME, "outside.txt"), "x\n");
      fs.mkdirSync(join(proj, "s-open"), { recursive: true });
      fs.writeFileSync(join(proj, "s-open.jsonl"), JSON.stringify({ type: "user", cwd: wt, promptId: "p1", message: { content: "open things" } }) + "\n");
      const ad = join(HOME, ".config", "seamux", "adapters", "linker");
      fs.mkdirSync(ad, { recursive: true });
      fs.writeFileSync(join(ad, "adapter.json"), JSON.stringify({ schema: "seamux.adapter/1", name: "linker", recognizes: ["teammate"], command: ["sh", "run.sh"] }));
      const doc = { schema: "seamux.run/1", runs: [{ id: "r1", status: "done", links: [
        { file: join(wt, "src", "a.rs"), line: 7 }, { file: join(HOME, "outside.txt") }, { url: "https://example.test/x" }] }] };
      fs.writeFileSync(join(ad, "run.sh"), "cat > /dev/null\nprintf '%s' '" + JSON.stringify(doc) + "'\n");
      const od = await req("GET", "/runs/s-open/data" + q);
      const ov = (() => { try { return JSON.parse(od.body); } catch (e) { return {}; } })();
      const r1 = (ov.runs || []).find((x) => x.id === "r1") || {};
      checks.push(["session page: each link says whether it opens: a file in the worktree and a web page yes, a file outside no",
        JSON.stringify((r1.links || []).map((l) => l.opens)) === "[true,false,true]", od.body.slice(0, 400)]);
      const shownOf = (i) => ((r1.links || [])[i] || {}).shown || "";
      const op = (link, o) => post({ t: token, run: "r1", link, shown: shownOf(link) }, { path: "/runs/s-open/open", ...o });
      const logBefore = fs.existsSync(join(HOME, "fake-code.log")) ? fs.readFileSync(join(HOME, "fake-code.log"), "utf8").length : 0;
      const ok0 = await op(0), out1 = await op(1), none = await op(9), noT = await post({ run: "r1", link: 0 }, { path: "/runs/s-open/open" });
      const cross = await op(0, { origin: "http://evil.test" });
      const stale = await post({ t: token, run: "r1", link: 0, shown: "/elsewhere/b.rs:1" }, { path: "/runs/s-open/open" });
      const logged = fs.existsSync(join(HOME, "fake-code.log")) ? fs.readFileSync(join(HOME, "fake-code.log"), "utf8").slice(logBefore) : "";
      checks.push(["session page: opening a link runs VS Code on the worktree at the file's line",
        ok0.status === 200 && logged.includes("--goto") && logged.includes(join("src", "a.rs") + ":7") && logged.split("\n")[0].endsWith("wt"), ok0.body + " :: " + logged]);
      checks.push(["session page: a file outside the worktree, a link no adapter lists, a link that changed since it was shown, no token and another origin are refused",
        out1.status === 400 && /outside this session's worktree/.test(out1.body) && none.status === 404 && stale.status === 409 &&
        noT.status === 403 && cross.status === 403,
        JSON.stringify([out1.status, out1.body, none.status, stale.status, noT.status, cross.status])]);
    }

    // ---- the served board: /board and its /board/events feed ---------------
    // Last in this server's life: once a page subscribes, the feed rebuilds on
    // every heartbeat (1s here). It ranks the server's own tmux machine: a
    // workspace whose one pane (a live tmux session running Claude) asked.
    const [WF1, WF2] = ["FEEDFEED-1111-4111-8111-000000000001", "FEEDFEED-2222-4222-8222-000000000002"];
    const PF1 = "FEEDFEED-AAAA-4AAA-8AAA-0000000000A1";
    IM.workspace(WF1, "feed one", HOME, { pr: { n: 7, state: "OPEN", url: "https://github.com/o/r/pull/7" } });
    IM.pane(PF1, WF1, HOME, { jobs: ["zsh", "claude"] });
    paneFile(HOME, PF1, WF1, "needs_input", "sess-feed");
    const bp = await req("GET", "/board");
    {
      // The served board page.
      const fa = String(bp.headers["content-security-policy"] || "");
      checks.push(["board page: frame-ancestors lets the app and this server frame it, and nothing else",
        /^frame-ancestors 'self' http:\/\/127\.0\.0\.1:\d+ http:\/\/localhost:\d+ tauri:\/\/localhost tauri: /.test(fa) &&
        // The dev server's port as a whole port: a random server port such as
        // 51737 contains "5173" too.
        !fa.includes("*") && !/:5173\b/.test(fa), fa]);
    }
    // The server tells intent.js who may frame it:
    // without the list, a framed board ignores every message from the app.
    checks.push(["board page: intent.js is told the app origins it may post to",
      /PARENTS = \["tauri:\/\/localhost",/.test(bp.body) && bp.body.includes("parents: PARENTS")]);
    checks.push(["board page: board.html with the renderer, the click targets and the feed, before </body>",
      bp.status === 200 && bp.body.includes('id="rows"') && bp.body.includes("function __boardRender") &&
      bp.body.includes("function __boardIntent") && bp.body.includes(`new EventSource("/board/events?t=" + encodeURIComponent(T))`) &&
      (bp.body.includes(`var T = "${token}", PORT = ${port};`) || bp.body.includes(`var T = "${token}", PORT = ${port}, PARENTS = `)) &&
      bp.body.lastIndexOf("EventSource") < bp.body.lastIndexOf("</body>")]);
    checks.push(["board page: the feed needs the token", (await req("GET", "/board/events")).status === 403 &&
      (await req("GET", "/board/events?t=nope")).status === 403]);
    // Read `state` events off the stream until `want` holds for one, or time runs out.
    const states = (want, ms) => new Promise(res => {
      let buf = "", done = false;
      const r = http.request({ host: "127.0.0.1", port, method: "GET", path: `/board/events?t=${encodeURIComponent(token)}` }, resp => {
        if (resp.headers["content-type"] !== "text/event-stream") { done = true; r.destroy(); return res(null); }
        resp.on("data", c => {
          buf += c;
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!/^event: state$/m.test(block)) continue;
            let d = null;
            try { d = JSON.parse((block.match(/^data: (.*)$/m) || [])[1]); } catch {}
            if (d && want(d) && !done) { done = true; r.destroy(); res(d); }
          }
        });
      });
      r.on("error", () => { if (!done) { done = true; res(null); } });
      setTimeout(() => { if (!done) { done = true; r.destroy(); res(null); } }, ms);
      r.end();
    });
    const ids = d => (d.rows || []).map(x => x.id);
    // The notification log under the server's HOME: one line now, one later.
    const notesDir = join(HOME, ".claude", "crew", "notifications");
    fs.mkdirSync(notesDir, { recursive: true });
    const noteDay = join(notesDir, new Date().toISOString().slice(0, 10) + ".jsonl");
    const noteLine = (title) => JSON.stringify({ at: Date.now(), ws: WF1, pane: "P-FEED", kind: "waiting",
      title, body: "b", shown: true, why: "", source: "app" }) + "\n";
    fs.appendFileSync(noteDay, noteLine("feed · needs you"));
    const first = await states(() => true, 30000);
    const fed = (first && first.rows || []).find((r) => r.id === WF1) || {};
    checks.push(["board feed: the first state arrives on connect, ranked from the tmux registry, its pane asking",
      !!first && ids(first).includes(WF1) && typeof first.stamp === "string" && Array.isArray(first.notes) && first.stale === false &&
      (fed.panes || []).map((p) => `${p.surface}:${p.state}`).join() === `${PF1}:needs_input` && fed.kind === "attend",
      JSON.stringify(first).slice(0, 600)]);
    checks.push(["board feed: its notes are the log's last hours, from ~/.claude/crew/notifications",
      !!first && first.notes.length === 1 && first.notes[0].title === "feed · needs you" && first.notes[0].pane === "P-FEED",
      JSON.stringify(first && first.notes)]);
    const nextNotes = states(d => (d.notes || []).length === 2, 15000);
    fs.appendFileSync(noteDay, noteLine("feed · done"));
    const noted = await nextNotes;
    checks.push(["board feed: a line appended to the log is pushed, newest first",
      !!noted && noted.notes[0].title === "feed · done", JSON.stringify(noted && noted.notes)]);
    const tgt = JSON.parse(fs.readFileSync(join(HOME, ".cache", "cmux-crew", "board-targets.json"), "utf8"));
    checks.push(["board feed: each build writes the click table, so /do knows the rows shown",
      tgt[WF1]?.ref === WF1 && tgt[WF1]?.cwd === HOME && tgt[WF1]?.pr_url === "https://github.com/o/r/pull/7", JSON.stringify(tgt)]);
    // A click the click table resolves: the PR chip, which hands the row's
    // PR to macOS (the stand-in open, here).
    fs.rmSync(openLog, { force: true });
    const clk = await req("GET", `/do?a=pr&r=${WF1}&t=${encodeURIComponent(token)}`);
    checks.push(["board feed: a click on a fed row acts", clk.status === 200 && JSON.parse(clk.body).ok === true &&
      opened().trim() === "https://github.com/o/r/pull/7", clk.body + " :: " + opened()]);
    IM.workspace(WF2, "feed two", HOME);
    const second = await states(d => ids(d).includes(WF2), 30000);
    checks.push(["board feed: a workspace added to the registry reaches an open page as a new state event", !!second && ids(second).includes(WF1)]);
  } catch (e) {
    checks.push(["review routes ran to the end: " + e.message, false]);
  } finally {
    srv.kill();
    IM.close();
    // The lookout server the proxy started under this HOME, if any.
    for (const plug of ["lookout", "deep-plan"])
      try { process.kill(JSON.parse(fs.readFileSync(join(HOME, ".claude", plug, "serve.json"), "utf8")).pid); } catch { /* none */ }
    fs.rmSync(HOME, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Another program on the recorded port is not the intent server: --status
// says not running, and serve binds afresh (and says why) instead of leaving
// the other program to be sent the board's clicks. The Rust server only.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const http = await import("node:http");
  const net = await import("node:net");
  const { spawn } = await import("node:child_process");
  const H = fs.mkdtempSync(join(os.tmpdir(), "board-probe-squat-"));
  const SD = join(H, ".cache", "cmux-crew");
  fs.mkdirSync(SD, { recursive: true });
  const other = http.createServer((q, r) => { r.writeHead(200, { "Content-Type": "application/json", Server: "someone-else" }); r.end('{"ok":true}'); });
  await new Promise(r => other.listen(0, "127.0.0.1", r));
  const squat = other.address().port;
  fs.writeFileSync(join(SD, "board-intent.port"), String(squat));
  fs.writeFileSync(join(SD, "board-intent.token"), "tok", { mode: 0o600 });
  const free = await new Promise(res => { const v = net.createServer(); v.listen(0, "127.0.0.1", () => { const p = v.address().port; v.close(() => res(p)); }); });
  // On the probe-wide tmux machine (process.env): no backend is read here.
  const env = toolEnv({ ...process.env, HOME: H, CREW_INTENT_PORT: String(free) });
  const [cmd, ...pre] = tool("crew-board-intent");
  let srv = null;
  try {
    const st = JSON.parse(await new Promise(res => {
      let o = ""; const c = spawn(cmd, [...pre, "--status"], { env, stdio: ["ignore", "pipe", "ignore"] });
      c.stdout.on("data", d => (o += d)); c.on("exit", () => res(o || "{}"));
    }));
    checks.push(["intent server: --status does not take another program on the recorded port for it",
      st.running === false && st.port === null, JSON.stringify(st)]);
    srv = spawn(cmd, pre, { env, stdio: ["ignore", "ignore", "ignore"] });
    let port = 0;
    for (const t = Date.now() + 10000; Date.now() < t && !port; await new Promise(r => setTimeout(r, 100))) {
      const p = parseInt(fs.readFileSync(join(SD, "board-intent.port"), "utf8"), 10);
      if (p && p !== squat) port = p;
    }
    const log = fs.existsSync(join(SD, "board-intent.log")) ? fs.readFileSync(join(SD, "board-intent.log"), "utf8") : "";
    checks.push(["intent server: serve binds afresh past a port another program holds, and logs why",
      port === free && /names \d+, but port \d+ is held by something else.*binding afresh/.test(log), log.slice(-400)]);
  } catch (e) {
    checks.push(["intent server squatter checks ran to the end: " + e.message, false]);
  } finally {
    srv?.kill();
    other.close();
    fs.rmSync(H, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// An install replaces the server's binary: it hands over to the new one on the
// same port and leaves; a new binary that will not start leaves it serving.
// On a copy of seamux in a temp HOME, so the real binary is never touched.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const http = await import("node:http");
  const net = await import("node:net");
  const { spawn } = await import("node:child_process");
  const H = fs.mkdtempSync(join(os.tmpdir(), "board-probe-upgrade-"));
  const SD = join(H, ".cache", "cmux-crew");
  const BIN = join(H, "bin", "seamux");
  fs.mkdirSync(join(H, "bin"), { recursive: true });
  fs.copyFileSync(crewImpl.seamuxBin(), BIN);
  fs.chmodSync(BIN, 0o755);
  const free = await new Promise(res => { const v = net.createServer(); v.listen(0, "127.0.0.1", () => { const p = v.address().port; v.close(() => res(p)); }); });
  // On the probe-wide tmux machine (process.env): no backend is read here.
  const env = toolEnv({ ...process.env, HOME: H, CREW_INTENT_PORT: String(free), CREW_INTENT_UPGRADE_CHECK: "0.3" });
  const health = () => new Promise(res => {
    const r = http.request({ host: "127.0.0.1", port: free, path: "/health" }, resp => {
      let d = ""; resp.on("data", c => (d += c)); resp.on("end", () => { try { res(JSON.parse(d)); } catch { res(null); } });
    });
    r.on("error", () => res(null)); r.setTimeout(1000, () => { r.destroy(); res(null); }); r.end();
  });
  const until = async (f, ms) => { for (const t = Date.now() + ms; Date.now() < t; await new Promise(r => setTimeout(r, 100))) { const v = await f(); if (v) return v; } return null; };
  const pids = [];
  const logOf = () => fs.existsSync(join(SD, "board-intent.log")) ? fs.readFileSync(join(SD, "board-intent.log"), "utf8") : "";
  try {
    const first = spawn(BIN, ["crew-board-intent"], { env, stdio: "ignore", detached: true });
    pids.push(first.pid);
    const h1 = await until(async () => { const h = await health(); return h && h.pid === first.pid && h; }, 10000);
    // "Install" a new binary: a fresh file renamed over the old (as an install does).
    const fresh = BIN + ".new";
    fs.copyFileSync(crewImpl.seamuxBin(), fresh); fs.chmodSync(fresh, 0o755); fs.renameSync(fresh, BIN);
    const h2 = await until(async () => { const h = await health(); return h && h.pid !== first.pid && h; }, 15000);
    if (h2) pids.push(h2.pid);
    let gone = false;
    try { process.kill(first.pid, 0); } catch { gone = true; }
    checks.push(["intent server: on an upgrade the new binary takes over on the same port, and the old one leaves",
      !!h1 && !!h2 && gone && /pid \d+ took over; exiting/.test(logOf()), logOf().slice(-500)]);
    // A new binary that will not start: the server keeps serving, and says why.
    fs.writeFileSync(fresh, "#!/bin/sh\nexit 3\n", { mode: 0o755 }); fs.renameSync(fresh, BIN);
    const said = await until(() => /did not take over \(it exited.*trying again in 60s/.test(logOf()), 15000);
    const h3 = await health();
    checks.push(["intent server: a new binary that will not start leaves the old one serving, and logged",
      !!said && !!h2 && h3?.pid === h2.pid, logOf().slice(-500)]);
  } catch (e) {
    checks.push(["intent server upgrade checks ran to the end: " + e.message, false]);
  } finally {
    for (const p of pids) try { process.kill(p); } catch { /* gone */ }
    fs.rmSync(H, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The review lock's two twins, review_lock here and withLock in lookout's
// store, against each other: the file contract they share (<id>.lock, broken
// through <id>.lock-break) has to hold from both sides. Each case runs in a
// child with a hard timeout, because the failure being guarded against is a
// writer that never comes back.
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { spawn } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const DIR = fs.mkdtempSync(join(os.tmpdir(), "board-probe-lock-"));
  const STORE = pathToFileURL(join(HERE, "..", "..", "lookout", "lib", "store.mjs")).href;
  const env = toolEnv({ ...process.env, LOOKOUT_REVIEWS_DIR: DIR });
  // One lock attempt, or (with a count) that many counter increments under the
  // lock, 2ms apart. Prints {took, err, s}; null when the child had to be killed.
  // Counting writers are also given an unlucky scheduler: a pause of up to 2ms
  // after every stat. Two breakers race only in the gap between "I saw it
  // stale" and "I removed it", which on an idle machine is a microsecond or
  // two; the pause widens it, without touching the lock code, so the race
  // shows in a second instead of a day.
  const JS = `
const fs = (await import("node:fs")).default, stat = fs.statSync;
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const [rid, n] = [process.argv[2], +process.argv[3]];
if (n) fs.statSync = (...a) => { const r = stat(...a); nap(Math.random() * 2); return r; };
const S = await import(process.argv[1]);
const t = Date.now();
try {
  for (let i = 0; i < Math.max(n, 1); i++)
    if (n) { S.update(rid, r => ({ ...r, n: r.n + 1 })); nap(2); } else S.withLock(rid, () => {});
  console.log(JSON.stringify({ took: true, s: (Date.now() - t) / 1000 }));
} catch (e) { console.log(JSON.stringify({ took: false, err: e.message, s: (Date.now() - t) / 1000 })); }
`;
  const run = (cmd, args, ms) => new Promise(res => {
    const c = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", d => (out += d));
    const kill = setTimeout(() => c.kill("SIGKILL"), ms);
    c.on("exit", () => { clearTimeout(kill); try { res(JSON.parse(out.trim().split("\n").pop())); } catch { res(null); } });
  });
  // The other writer is seamux crew-board-intent's own --lock-test, which takes the
  // lock N times (jittering every os.stat when counting) from the command line.
  const [lcmd, ...lpre] = tool("crew-board-intent");
  const py = (rid, n = 0, ms = 10000) =>
    run(lcmd, [...lpre, "--lock-test", rid, String(n), ...(n ? ["--jitter"] : [])], ms);
  const js = (rid, n = 0, ms = 10000) => run(process.execPath, ["--input-type=module", "-e", JS, STORE, rid, String(n)], ms);
  const old = new Date(Date.now() - 60000);
  const plant = (p, stale) => { fs.mkdirSync(p); if (stale) fs.utimesSync(p, old, old); };
  const lk = rid => join(DIR, rid + ".lock");
  let planter = null;
  const timedOut = r => r && r.took === false && /locked by another writer/.test(r.err) && r.s >= 4.5 && r.s < 8;
  try {
    // guard: a stale lock with a breaker at work on it (a fresh guard) is not
    // broken a second time; the writer waits it out and gives up as normal.
    // A guard left by a crashed breaker is itself stale and is broken.
    // spin: a stale lock that will not go (rmdir gets ENOTEMPTY) is a timeout,
    // not a writer stuck in a loop.
    for (const s of ["p", "n"]) {
      plant(lk("guard" + s), true); plant(lk("guard" + s) + "-break", false);
      plant(lk("crash" + s), true); plant(lk("crash" + s) + "-break", true);
      plant(lk("spin" + s), true); fs.writeFileSync(join(lk("spin" + s), "x"), "");
      fs.utimesSync(lk("spin" + s), old, old);
    }
    const [gp, gn, cp, cn, sp, sn] = await Promise.all([
      py("guardp"), js("guardn"), py("crashp"), js("crashn"), py("spinp"), js("spinn")]);
    checks.push(["review lock (seamux): a stale lock under a fresh break guard is waited out, not broken",
      timedOut(gp) && fs.existsSync(lk("guardp")) && fs.existsSync(lk("guardp") + "-break")]);
    checks.push(["review lock (node): a stale lock under a fresh break guard is waited out, not broken",
      timedOut(gn) && fs.existsSync(lk("guardn")) && fs.existsSync(lk("guardn") + "-break")]);
    checks.push(["review lock (seamux): a crashed breaker's stale guard is cleared, then the lock is broken",
      cp?.took === true && !fs.existsSync(lk("crashp")) && !fs.existsSync(lk("crashp") + "-break")]);
    checks.push(["review lock (node): a crashed breaker's stale guard is cleared, then the lock is broken",
      cn?.took === true && !fs.existsSync(lk("crashn")) && !fs.existsSync(lk("crashn") + "-break")]);
    checks.push(["review lock (seamux): a stale lock that will not go is a timeout, not a hang",
      timedOut(sp) && !fs.existsSync(lk("spinp") + "-break")]);
    checks.push(["review lock (node): a stale lock that will not go is a timeout, not a hang",
      timedOut(sn) && !fs.existsSync(lk("spinn") + "-break")]);

    // stress: seamux and node writers increment one counter while stale locks
    // keep appearing (a writer crashing every 5ms, whenever the lock is free).
    // Two writers that both break the same stale lock must not both end up
    // holding it. The planter tries once per beat and never spins: a planter
    // that pounced on every freed lock would starve the writers, not test them.
    fs.writeFileSync(join(DIR, "stress.json"), JSON.stringify({ id: "stress", n: 0 }));
    planter = spawn(process.execPath, ["-e", `
const fs = require("fs"), p = process.argv[1], old = new Date(Date.now() - 60000);
setInterval(() => { try { fs.mkdirSync(p); fs.utimesSync(p, old, old); } catch {} }, 5);`, lk("stress")],
      { stdio: "ignore" });
    const N = 40, W = 3;
    const t0 = Date.now();
    const rs = await Promise.all([...Array(W)].flatMap(() => [py("stress", N, 20000), js("stress", N, 20000)]));
    const n = JSON.parse(fs.readFileSync(join(DIR, "stress.json"), "utf8")).n;
    checks.push([`review lock: ${W} seamux and ${W} node writers under planted stale locks lose no increment ` +
      `(${n}/${2 * W * N}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`,
      rs.every(r => r?.took === true) && n === 2 * W * N]);
  } catch (e) {
    checks.push(["review lock checks ran to the end: " + e.message, false]);
  } finally {
    planter?.kill("SIGKILL");
    fs.rmSync(DIR, { recursive: true, force: true });
  }
}

// ---- a command bash-guard held (rank.rs held_row, render.js heldOf) -------
{
  const held = { pane: "P-1", at: 42, reason: "git reset --hard", kind: "run", command: "git reset --hard <HEAD~1>\ngit status",
                 clipped: false, lines: 2, run: true, chat: false };
  const R = (id, extra) => ({ id, name: id, kind: "attend", badge: "held", said: "bash-guard held a command: {{git reset --hard}}.",
    chips: ["run held", "copy held", "dismiss held", "jump"], frac: null, meta: "", ref: "workspace:1", cwd: "/w/" + id, held, ...extra });
  render({ rows: [R("hw")], quiet: "" });
  const h = els.rows.innerHTML;
  checks.push(["held: the card shows the command, escaped, on a line that opens on a click",
    /<div class="held" data-a="heldfold" data-x="P-1:42" title="Show the whole command"><code class="hc">git reset --hard &lt;HEAD~1&gt;\ngit status<\/code><\/div>/.test(h) &&
    !/<HEAD~1>/.test(h), h.slice(0, 1200)]);
  checks.push(["held: run, copy and dismiss name the pane and the record's time, never the command",
    /data-a="held" data-x="run\|P-1\|42"[^>]*>run held</.test(h) && /data-a="held" data-x="copy\|P-1\|42"[^>]*>copy held</.test(h) &&
    /data-a="held" data-x="dismiss\|P-1\|42"[^>]*>dismiss held</.test(h) && !/data-x="[^"]*reset/.test(h), h.slice(0, 2000)]);
  // Opened (#rows, render.js's host, remembers which), it stays open across
  // a push, and a clipped command says where the rest is.
  els.rows.setAttribute("data-held-open", "P-1:42");
  render({ rows: [R("hw", { held: { ...held, clipped: true } })], quiet: "" });
  const o = els.rows.innerHTML;
  checks.push(["held: an open line stays open on the next push, and a clipped one points at the pane",
    /<div class="held open" data-a="heldfold" data-x="P-1:42"/.test(o) && /the pane shows the rest/.test(o), o.slice(0, 1200)]);
  // What it would have done (bash-guard's effect): the summary under the
  // command, escaped; the files, the rest's count and the note once opened.
  const effect = { summary: "discard uncommitted changes in 12 files", lines: [" M <a>.ts", "M  b.ts"], more: 10,
                   note: "Nothing brings them back." };
  render({ rows: [R("hw", { held: { ...held, effect } })], quiet: "" });
  const e = els.rows.innerHTML;
  checks.push(["held: an open row shows the effect's summary, its files with the rest counted, and the note",
    /<span class="he">Would discard uncommitted changes in 12 files<\/span><code class="hel"> M &lt;a&gt;\.ts\nM  b\.ts\n\+ 10 more<\/code><span class="hn">Nothing brings them back\.<\/span>/.test(e) &&
    !/<a>/.test(e), e.slice(0, 1400)]);
  els.rows.removeAttribute("data-held-open");
  render({ rows: [R("hw", { held: { ...held, effect } })], quiet: "" });
  const f = els.rows.innerHTML;
  // Folded, the files and note are drawn but hidden (board.html shows them
  // on .open), so a click's class toggle opens them with no new draw.
  checks.push(["held: a folded row draws the files and note for its open state, and board.html shows them only then",
    /<div class="held" data-a="heldfold"[^>]*><code class="hc">[^<]*<\/code><span class="he">Would discard uncommitted changes in 12 files<\/span><code class="hel">/.test(f) &&
    /\.held \.hel\{display:none/.test(pageHtml) && /\.held \.hn\{display:none/.test(pageHtml) &&
    /\.held\.open \.hel,\.held\.open \.hn\{display:block\}/.test(pageHtml),
    f.slice(0, 1400)]);
  // Several commands refused: the summary names the one measured.
  render({ rows: [R("hw", { held: { ...held, effect: { ...effect, summary: "git reset --hard: discard uncommitted changes in 12 files" } } })], quiet: "" });
  checks.push(["held: a summary that names its command is not prefixed",
    /<span class="he">git reset --hard: discard uncommitted changes in 12 files<\/span>/.test(els.rows.innerHTML), els.rows.innerHTML.slice(0, 1400)]);
  // No effect (nothing measured, or an older bash-guard): the row as before.
  render({ rows: [R("hw", { held: { ...held, effect: null } })], quiet: "" });
  checks.push(["held: a record with no effect draws no effect line", !/class="he"/.test(els.rows.innerHTML), els.rows.innerHTML.slice(0, 1200)]);
}

// ---- unanswered, Also, ages and Next up (rank.rs also/since/unanswered) ------
{
  const NOW = Date.now(), H = 3600e3;
  const app = (rows, env = {}) => { render({ rows, quiet: "", stamp: "9" }, { app: true, pins: [], ...env }); return els.rows.innerHTML; };
  const R = (id, kind, extra = {}) => ({ id, name: id, kind, badge: "working", said: "", chips: [], frac: null, meta: "", ref: "w:" + id, cwd: "/w/" + id, ...extra });
  const hold = (pane, h, reason = "git <push>") => ({ pane, at: NOW - h * H, reason, kind: "run", command: "git <push> " + pane, lines: 1, run: true });
  const un = (id, h, extra = {}) => R(id, "quiet", { badge: "idle", unanswered: true, held: hold("P-" + id, h), since: NOW - h * H, active: NOW - 9 * H, ...extra });
  const order = (h) => [...h.matchAll(/data-id="([^"]+)"/g)].map((x) => x[1]);
  const board = () => [R("ask", "attend", { badge: "asked you", since: NOW - 19 * H - 5e3 }), R("busy", "running"),
    un("old", 72), un("new", 5, { kind: "done", badge: "merged", chips: ["reclaim"] }), R("fin", "done", { badge: "merged" }),
    R("still", "quiet", { badge: "idle", active: NOW - 50 * H })];
  const h = app(board());
  checks.push(["unanswered: a section of its own, newest first, between work going on and work done",
    order(h).join() === "ask,busy,new,old,fin,still" && /<summary class="sect">Unanswered \u00b7 2<\/summary>/.test(h), order(h).join()]);
  checks.push(["unanswered: it is no part of the headline, the tally or the idle count",
    els.need.textContent === "1 needs you" && /<b>1<\/b> merged/.test(els.tally.innerHTML) && /idle · 1</.test(h), els.tally.innerHTML]);
  checks.push(["unanswered: shut until opened, and open across a push once it is",
    /class="unans"><details><summary/.test(h) && (() => { els.rows.setAttribute("data-unans-open", "1"); const o = app(board()); els.rows.removeAttribute("data-unans-open"); return /class="unans"><details open>/.test(o); })()]);
  const at = (h2) => NOW - h2 * H;
  checks.push(["unanswered: dismiss names the pane and the record's time; Dismiss all names every one, and sits outside the summary",
    h.includes(`class="lg" data-a="letgo" data-x="P-new|${at(5)}"`) && h.includes(`</details><button type="button" class="lg all" data-a="letgo" data-x="P-new|${at(5)},P-old|${at(72)}"`), h.slice(0, 3000)]);
  checks.push(["unanswered: its reason and command are escaped", h.includes("<code title=\"git &lt;push&gt; P-new\">git &lt;push&gt;</code>") && !h.includes("<push>")]);
  checks.push(["unanswered: a plain browser, which can't dismiss, offers no button",
    (() => { render({ rows: board(), quiet: "" }); return !/data-a="letgo"/.test(els.rows.innerHTML) && /Unanswered \u00b7 2/.test(els.rows.innerHTML); })()]);
  checks.push(["unanswered: a family's member stays in its card, badged held",
    (() => { const f = app([R("p", "running", { family: "F", famrole: "parent", famkid: false }), un("k", 5, { family: "F", famrole: "child", famkid: true, famtier: "running" })]);
      return !/class="unans"/.test(f) && /<span class="badge">held<span class="age"/.test(f); })()]);
  checks.push(["unanswered: a merged card whose hold grew old does not celebrate",
    (() => { app([R("m", "attend", { badge: "held" })]); const m2 = app([un("m", 3, { kind: "done", badge: "merged" })]); return !/ripple|confetti/.test(m2) && !/\bhop\b/.test(els.cat.attrs.class || ""); })()]);

  checks.push(["ages: a badge says how long, and carries its time for the ticker",
    h.includes(`needs you<span class="age" data-since="${NOW - 19 * H - 5e3}"`) && /> \u00b7 19h<\/span>/.test(h) && />idle<span class="age"[^>]*> \u00b7 2d</.test(h) && />held<span class="age"[^>]*> \u00b7 5h</.test(h), h.slice(0, 1500)]);
  checks.push(["ages: none where the time is not known, or on what just landed",
    !/class="age"/.test(app([R("a", "attend", { badge: "review" }), R("l", "quiet", { badge: "live \u2713", active: NOW - H }), R("w", "running")]))]);

  const landing = { merge: "a".repeat(40), recipe: "app", status: "failed" };
  const al = app([R("q", "attend", { badge: "asked you", held: hold("P9", 3), landing, also: [
    { kind: "attend", badge: "landing failed", said: "#490's {{app}} failed at {{<install>}}.", chips: ["retry land", "land log"] },
    { kind: "wilt", badge: "ci failed", said: "Checks are red.", chips: ["checks"] },
    { kind: "attend", badge: "held", said: "bash-guard held a command: {{git push}}.", chips: ["copy held"] }] })]);
  checks.push(["also: every other reason is a line, escaped, with the buttons that answer it",
    (al.match(/class="also /g) || []).length === 3 && al.includes("Also: <b>landing failed</b> \u00b7 #490&#39;s <b>app</b> failed at <b>&lt;install&gt;</b>.") &&
    al.includes(`data-a="land" data-x="retry|${landing.merge}|app|/w/q"`) && /data-a="held" data-x="copy\|P9\|/.test(al) && />checks<\/span>/.test(al), al.slice(0, 2500)]);
  checks.push(["also: the held command sits under the line that names it", al.indexOf('class="held') > al.lastIndexOf('class="also ')]);

  const rows = board();
  const pn = app(rows, { pins: ["still", "ask"] });
  checks.push(["pins: pinned cards lead in the person's order, once each, numbered",
    order(pn).join() === "still,ask,busy,new,old,fin" && /class="next"><div class="sect">Next up<\/div>/.test(pn) &&
    /aria-label="Pinned 1">1<\/span>/.test(pn) && /aria-label="Pinned 2: fold or unfold">2<\/button>/.test(pn), order(pn).join()]);
  checks.push(["pins: a pinned card starts folded and still counts", !/data-id="ask"[^>]*open/.test(pn) && !/class="row attend[^"]* open/.test(pn) && els.need.textContent === "1 needs you"]);
  checks.push(["pins: an unanswered row that is pinned leaves the section", /Unanswered \u00b7 1</.test(app(rows, { pins: ["new"] }))]);
  const menu = (html, id) => html.slice(html.indexOf(`data-id="${id}"`)).split('class="tkm"')[1].split('data-a="rename"')[0];
  checks.push(["pins: the menu pins, unpins and moves, and offers no move past an end",
    /data-x="pin"[^>]*>Pin to top/.test(menu(pn, "busy")) && /data-x="unpin"/.test(menu(pn, "still")) && !/data-x="up"/.test(menu(pn, "still")) &&
    /data-x="down"/.test(menu(pn, "still")) && /data-x="up"/.test(menu(pn, "ask")) && !/data-x="down"/.test(menu(pn, "ask"))]);
  checks.push(["pins: a full list says so in place of the verb",
    /aria-disabled="true" title="3 are pinned: unpin one first"/.test(menu(app(rows, { pins: ["still", "ask", "busy"] }), "fin"))]);
  const hid = app(rows.map((r) => (r.id === "still" ? { ...r, tuck: "snooze" } : r)), { pins: ["still", "ask", "busy"] });
  checks.push(["pins: a hidden one leaves the numbers, keeps its Unpin and still counts to three",
    /aria-label="Pinned 1: fold or unfold">1<\/button>/.test(hid) && !/Pinned 3/.test(hid) && !/data-x="up"/.test(menu(hid, "ask")) && /data-x="unpin"/.test(menu(hid, "still")) &&
    !/data-x="(up|down)"/.test(menu(hid, "still")) && /aria-disabled="true"/.test(menu(hid, "fin")), order(hid).join()]);
  checks.push(["unanswered: a workspace with two panes' holds says so, and dismiss names both",
    (() => { const t = app([un("two", 5, { holds: [hold("PA", 5), hold("PB", 6)] })]);
      return (t.match(new RegExp(`data-x="PA\\|${at(5)},PB\\|${at(6)}"`, "g")) || []).length === 2 && / \+1 more<\/code>/.test(t); })()]);
  checks.push(["pins: a page the app does not draw has none", !/Pin to top/.test((render({ rows, quiet: "" }), els.rows.innerHTML))]);
}

// The same from the files up: a record as bash-guard writes it (milliseconds),
// its pane idle, through the board's own build.
{
  const m = new TmuxMachine("holds");
  const home = join(m.root, "home"), at = Date.now();
  const id = (n) => `401D0000-AAAA-4AAA-8AAA-00000000000${n}`;
  const rows = [["fresh", 1, "idle"], ["old", 3, "idle"], ["midturn", 3, "working"]];
  rows.forEach(([name, h, state], i) => {
    const wt = join(m.root, name), pane = id(i + 4);
    mkdirSync(wt, { recursive: true });
    m.workspace(id(i + 1), name, wt);
    m.pane(pane, id(i + 1), wt, { jobs: ["zsh", "claude"] });
    paneFile(home, pane, id(i + 1), state, "s" + i);
    writeFileSync(join(home, ".cache", "cmux-crew", `held-${pane}.json`), JSON.stringify({ pane, workspace: id(i + 1), session: "s" + i, cwd: wt,
      reason: "git reset --hard", kind: "run", command: "git reset --hard", truncated: false, branch: null, pr: null, effect: null, at: at - h * 3600e3 }));
  });
  const env = { ...process.env, HOME: home, ...m.env(), CREW_HISTORY_DIR: join(m.root, "history"), PATH: "/usr/bin:/bin:" + dirname(process.execPath) };
  const d = JSON.parse(runTool("crew-board", ["state", "--json"], { env }));
  const r = Object.fromEntries(d.rows.map((x) => [x.name, [x.kind, !!x.unanswered, x.since]]));
  checks.push(["unanswered: from bash-guard's record, a hold needs you for two hours and until its turn ends, then waits in its section",
    JSON.stringify(r.fresh) === JSON.stringify(["attend", false, at - 3600e3]) && JSON.stringify(r.old) === JSON.stringify(["quiet", true, at - 3 * 3600e3]) &&
    r.midturn?.[0] === "attend", JSON.stringify(r)]);
}

// ---- a landing (rank.rs landing, render.js heldAttrs/LAND_ACT) -------------
{
  const merge = "a".repeat(40);
  const landing = { status: "awaiting", stage: "notebook", recipe: "seamux@app", merge, pr: 231, live: false };
  render({ rows: [{ id: "lw", name: "lw", kind: "attend", badge: "landing needs you", said: "#231's {{seamux}} waits at {{notebook}}.",
    chips: ["approve land", "skip land", "land log"], frac: null, meta: "", ref: "workspace:1", cwd: "/w/lw", landing }], quiet: "" });
  const h = els.rows.innerHTML;
  checks.push(["land: approve, skip and log carry the act, the merge, the recipe and the card's worktree",
    h.includes(`data-a="land" data-x="approve|${merge}|seamux@app|/w/lw"`) && h.includes(`data-a="land" data-x="skip|${merge}|seamux@app|/w/lw"`) &&
    h.includes(`data-a="land" data-x="log|${merge}|seamux@app|/w/lw"`), h.slice(0, 1500)]);
  checks.push(["land: the chips say what they do", /title="Approve this recipe&#39;s writing steps/.test(h)]);
}

let bad = 0;
for (const [n, ok, extra] of checks) { if (!ok) bad++; console.log(`  ${ok ? "ok  " : "FAIL"} ${n}${!ok && extra !== undefined ? "  :: " + String(extra).slice(0, 600) : ""}`); }
console.log(`\n${bad ? "\x1b[31m" : "\x1b[32m"}board probe: ${checks.length - bad} passed, ${bad} failed\x1b[0m`);
process.exit(bad ? 1 : 0);
