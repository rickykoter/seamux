// node app/ui/chat_flow_probe.ts — the chat's workflow model (chat_flow.ts):
// what each feed entry means to our tools, which phases a session entered
// and the page each shows, the plan's progress before render, and what a
// spike or a quick fix did. Each tell-tale string is a golden case copied
// from the tool that prints it. A pure module, which Node runs as TypeScript.
import { apply, fresh, toolDiff, type Chat, type Item, type Tool } from "./chat_model.ts";
import { chartRefIds, classify, draftOf, newestCharts, editCounts, railNote, targetFor, flowOf, peerOf, quickOf, remember, sameTarget, shellWords, spikeOf, type Phase, type WsView } from "./chat_flow.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

const CWD = "/work/repo";

/** A chat built from events, its cwd set by an init. */
function chat(build: (ev: (kind: string, x?: Record<string, unknown>) => void, call: (name: string, input: Record<string, unknown>, result?: string | null, opts?: { error?: boolean; hook?: string }) => string) => void): Chat {
  const c = fresh();
  let seq = 0;
  let n = 0;
  const ev = (kind: string, x: Record<string, unknown> = {}) => void apply(c, { op: "event", event: { seq: seq++, kind, ...x } });
  ev("init", { session_id: "s1", model: "opus", permission_mode: "default", cwd: CWD, claude_code_version: "2.1" });
  const call = (name: string, input: Record<string, unknown>, result: string | null = "ok", opts: { error?: boolean; hook?: string } = {}) => {
    const id = `t${n++}`;
    ev("tool_call", { id, name, input, message_id: `m${id}` });
    if (opts.hook) ev("hook_outcome", { tool_use_id: id, decision: "deny", reason: opts.hook });
    if (result !== null) ev("tool_result", { tool_use_id: id, content: result, is_error: !!opts.error || !!opts.hook });
    return id;
  };
  build(ev, call);
  return c;
}
const tool = (c: Chat, id: string): Tool => c.index.get(`tool:${id}`)!.it as Tool;
const NONE: WsView = { plan: null, reviews: [], pr: null };

// ---- golden strings, as their tools print them ----
// deep-plan/hooks/decide.mjs: the gate's refusal (its opening is a contract).
const GATE_TEXT =
  "PreToolUse:Edit hook error: deep-plan gate [coupons]: No increment is authorized — `deep-plan go` opens the next one.\n" +
  "Ask the human. Only once they answer go: deep-plan go coupons next   (or they press the board's \"go\" chip).\n";
const GATE_UNKNOWN = "deep-plan gate [?]: this command writes into deep-plan's own state; it changes only through the deep-plan CLI, the board or the plan pane. Ask the human.";
// bash-guard/hooks/guard_bash.sh: a block.
// As Claude Code writes a PreToolUse hook's refusal (fixtures/chat/hook-deny).
const GUARD_TEXT = "PreToolUse:Bash hook error: Blocked by bash-guard: git push --force\nCommand: git push --force origin main\nIf this is intentional, ask the user to run it manually.\n";
// crew-core/src/runs/launches.rs's transcript line for a peer's message.
const PEER_TEXT = 'Another Claude session sent a message:\n<agent-message from="a1">\nrebase onto my branch first\n</agent-message>';
const PEER_CROSS = '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="claude-chat-ui-b0" from-mode="prompting">\nquiz passed\n</cross-session-message>';
// deep_plan.mjs cmdNote, cmdRender; lookout.mjs cmdOpen; chartroom.mjs new and add.
const NOTED = "noted n6611f1a1 on coupons increment 2";
const RENDERED = "rendered coupons: /Users/x/.claude/plans/coupons.md, .review.html, .working.html\nphase: review — the alignment check gates everything.";
const LOOKOUT = "lookout coupons-inc2: Coupons, increment 2\n  3 file(s), +40 −2\n  page:  http://127.0.0.1:7345/review/coupons-inc2";
const MADE = "made guest-banner (ux) in .chartroom/guest-banner\nnext: write its panes as .html files, then chartroom add guest-banner <file>...";
const ADDED = "guest-banner v2: top (view), toast (view)";

// ---- shell words ----
ok("words: quotes come off, operators split", JSON.stringify(shellWords(`deep-plan note "flaky pty test" --plan x && echo 'a b'`)) === JSON.stringify(["deep-plan", "note", "flaky pty test", "--plan", "x", "&&", "echo", "a b"]), shellWords(`deep-plan note "flaky pty test" --plan x && echo 'a b'`));
ok("words: a pipe is a word of its own", shellWords("a|b").join(" ") === "a | b");

// ---- edit counts agree with the feed's own diff ----
for (const [name, input] of [
  ["Edit", { old_string: "a\nb\nc", new_string: "a\nB\nB2\nc" }],
  ["MultiEdit", { edits: [{ old_string: "a", new_string: "b" }, { old_string: "c\nd", new_string: "e" }] }],
  ["Write", { content: "x\ny\n" }],
] as [string, Record<string, unknown>][]) {
  const d = toolDiff(name, input, 1000)!;
  const e = editCounts(name, input);
  ok(`edit counts: ${name} matches toolDiff`, d.add === e.add && d.del === e.del, [d.add, d.del, e]);
}

// ---- classify: refusals ----
{
  const c = chat((_, call) => {
    call("Edit", { file_path: `${CWD}/share/server.rs`, old_string: "a", new_string: "b" }, GATE_TEXT, { hook: GATE_TEXT });
    call("Bash", { command: "cat > ~/.claude/deep-plan/state/x.json" }, GATE_UNKNOWN, { hook: GATE_UNKNOWN });
    call("Bash", { command: "git push --force origin main" }, GUARD_TEXT, { error: true });
    call("Bash", { command: "echo DENYME" }, "PreToolUse:Bash hook error: demo-guard: refused.", { hook: "PreToolUse:Bash hook error: demo-guard: refused." });
  });
  const g = classify(tool(c, "t0"));
  ok("gate: its plan, its reason and the file it refused", g?.kind === "gate" && g.slug === "coupons" && g.why.startsWith("No increment is authorized") && g.target === `${CWD}/share/server.rs` && g.tool === "Edit", g);
  const u = classify(tool(c, "t1"));
  ok("gate: an unknown plan reads as none", u?.kind === "gate" && u.slug === "" && u.target.startsWith("cat >"), u);
  const b = classify(tool(c, "t2"));
  ok("guard: its reasons and command", b?.kind === "guard" && b.reasons === "git push --force" && b.command === "git push --force origin main", b);
  ok("another hook's refusal means nothing to us", classify(tool(c, "t3")) === null);
  // A command that fails after printing a gate line is not a refusal.
  const fake = chat((_, call) => {
    call("Bash", { command: "cat log.txt; false" }, "deep-plan gate [coupons]: No increment is authorized\n", { error: true });
  });
  ok("a failed command's own output that names the gate is not a gate card", classify(tool(fake, "t0")) === null, classify(tool(fake, "t0")));
}

// ---- classify: peers ----
{
  const note = (text: string, origin?: string): Item => ({ k: "note", key: "n", text, ...(origin ? { origin } : {}) }) as Item;
  const p = peerOf(note(PEER_TEXT));
  ok("peer: by the prefix, its sender and words", p?.from === "a1" && p.text === "rebase onto my branch first", p);
  const x = peerOf(note(PEER_CROSS, "peer"));
  ok("peer: origin wins, and a cross-session tag's name", x?.from === "claude-chat-ui-b0" && x.text === "quiz passed", x);
  ok("peer: a plain note is not one", peerOf(note("Compacted")) === null);
  ok("peer: classify says peer", classify(note(PEER_TEXT))?.kind === "peer");
}

// ---- classify: our tools' commands ----
{
  const c = chat((_, call) => {
    call("Skill", { skill: "deep-plan:deep-plan", args: "coupons" });
    call("Bash", { command: 'deep-plan note "pty test flaky under load" --plan coupons --inc 2' }, NOTED);
    call("Bash", { command: "cd /work/repo && deep-plan check run coupons 2" }, "check app-rust: pass");
    call("Bash", { command: "deep-plan render /tmp/s/coupons.spec.json --root /work/repo" }, RENDERED);
    call("Bash", { command: "deep-plan grade coupons q1=a q2=c" }, "grade: pass");
    call("Bash", { command: "deep-plan done coupons 2" }, "done");
    call("Bash", { command: "node lookout/lookout.mjs open --plan coupons --inc 2 --link" }, LOOKOUT);
    call("Bash", { command: "chartroom new ux Guest banner" }, MADE);
    call("Bash", { command: "chartroom add guest-banner v2/top.html v2/toast.html" }, ADDED);
    call("Bash", { command: 'seamux bosun ask "does djai share the tunnel?" --timeout 2m' }, "No. djai runs its own wrapper (djai/src/share.ts:12).");
    call("Bash", { command: 'seamux bosun ask "still thinking?"' }, null);
    call("Bash", { command: "ls -la" });
  });
  const m = (id: string) => classify(tool(c, id));
  ok("skill: deep-plan started", m("t0")?.kind === "dp-skill");
  const n = m("t1");
  ok("note: its id, plan and words", n?.kind === "dp-note" && n.id === "n6611f1a1" && n.slug === "coupons" && n.text === "pty test flaky under load", n);
  const ch = m("t2");
  ok("check run: its plan and increment, past a cd", ch?.kind === "dp-check" && ch.slug === "coupons" && ch.n === 2, ch);
  const r = m("t3");
  ok("render: the slug from its output", r?.kind === "dp-render" && r.slug === "coupons", r);
  ok("grade and done", m("t4")?.kind === "dp-grade" && (m("t5") as { n?: number })?.n === 2);
  const lo = m("t6");
  ok("lookout open: the id it printed, through node", lo?.kind === "lookout-open" && lo.id === "coupons-inc2", lo);
  const mk = m("t7");
  ok("chartroom new: the chart it made", mk?.kind === "chart" && mk.id === "guest-banner" && mk.version === 0, mk);
  const ad = m("t8");
  ok("chartroom add: its id and version", ad?.kind === "chart" && ad.id === "guest-banner" && ad.version === 2, ad);
  const bo = m("t9");
  ok("bosun: the question and the answer", bo?.kind === "bosun" && bo.question === "does djai share the tunnel?" && bo.answer.startsWith("No. djai") && !bo.waiting, bo);
  const bw = m("t10");
  ok("bosun: still waiting", bw?.kind === "bosun" && bw.waiting && bw.answer === "", bw);
  ok("an ordinary command means nothing", m("t11") === null);
}

// ---- chartroom: Claude's thread replies and reads ----
// chartroom.mjs threadOp prints "<id> <t#>: replied|resolved|reopened".
{
  const c = chat((_, call) => {
    call("Bash", { command: 'chartroom reply checkout t3 "Moved Pay up in v2"' }, "checkout t3: replied");
    call("Bash", { command: "chartroom reply checkout t4 -- --compact is gone" }, "checkout t4: replied");
    call("Bash", { command: "chartroom resolve checkout t3" }, "checkout t3: resolved");
    call("Bash", { command: "node chartroom/chartroom.mjs reopen checkout t2 not yet" }, "checkout t2: reopened");
    call("Bash", { command: "chartroom show checkout --json" }, "{}");
    call("Bash", { command: "chartroom threads checkout --open" }, "t1 ...");
    call("Bash", { command: "chartroom reply checkout t9 x" }, "chartroom: no thread t9", { error: true });
    call("Bash", { command: "chartroom reply checkout" }, "usage");
    call("Bash", { command: "chartroom show ../etc" }, "no chart");
  });
  const m = (id: string) => classify(tool(c, id));
  const r = m("t0");
  ok("chartroom reply: its chart, thread and words", r?.kind === "chart-reply" && r.id === "checkout" && r.thread === "t3" && r.op === "reply" && r.text === "Moved Pay up in v2", r);
  const dd = m("t1");
  ok("chartroom reply: words after -- are kept, flags and all", dd?.kind === "chart-reply" && dd.thread === "t4" && dd.text === "--compact is gone", dd);
  const rs = m("t2");
  ok("chartroom resolve", rs?.kind === "chart-reply" && rs.op === "resolve" && rs.thread === "t3" && rs.text === "", rs);
  const ro = m("t3");
  ok("chartroom reopen through node, with its words", ro?.kind === "chart-reply" && ro.op === "reopen" && ro.thread === "t2" && ro.text === "not yet", ro);
  ok("chartroom show and threads: a read of the chart", m("t4")?.kind === "chart-read" && (m("t5") as { id?: string })?.id === "checkout");
  ok("a failed reply means nothing", m("t6") === null);
  ok("a reply without a thread means nothing", m("t7") === null);
  ok("a read of a path is no chart", m("t8") === null);
}

// ---- the chart ref sentence, and each chart's newest mention ----
{
  // chat_turns_app.rs chart_refs, word for word (a contract: the Rust test
  // checks its side, this the page's).
  const ref = (id: string, title: string) => `Chart ${id} (${title}): read it with \`chartroom show ${id}\` and its comments with \`chartroom threads ${id}\`.`;
  const sent = `${ref("checkout", "Checkout (v2): layout")}\nPlan coupons: read it.\n${ref("nav", "Nav")}\n${ref("checkout", "again")}\n\nwhich is better?`;
  ok("ref: the charts a message named, in order, once each", JSON.stringify(chartRefIds(sent)) === '["checkout","nav"]', chartRefIds(sent));
  ok("ref: a sentence that only looks like one is not", chartRefIds("Chart checkout (x): read it with `chartroom show nav` and its comments with `chartroom threads nav`.").length === 0);
  ok("ref: inside a line is not one", chartRefIds(`see ${ref("nav", "Nav")}`).length === 0);
  const c = chat((ev, call) => {
    call("Bash", { command: "chartroom new ux Checkout" }, "made checkout (ux) in .chartroom/checkout");
    call("Bash", { command: "chartroom add checkout a.html b.html" }, "checkout v1: a (option), b (option)");
    ev("sent", { id: "u1", text: `${ref("nav", "Nav")}\n\ncompare` });
    call("Bash", { command: "chartroom add checkout a.html" }, "checkout v2: a (option)");
    call("Bash", { command: "chartroom reply checkout t1 done" }, "checkout t1: replied");
    call("Bash", { command: "chartroom add checkout a.html" }, null);
    call("Bash", { command: "chartroom show checkout" }, "chartroom: no chart checkout here", { error: true });
  });
  const n = newestCharts(c.items);
  ok("newest: the last finished add of a chart", n.get("checkout") === c.index.get("tool:t2")!.it.key, [...n]);
  ok("newest: a chart the person named draws under their message", n.get("nav")?.startsWith("user:"), [...n]);
  ok("newest: a reply is no full card", n.size === 2);
  ok("newest: a failed show is no mention", n.get("checkout") === c.index.get("tool:t2")!.it.key);
}

// ---- a Bosun answer without the ask's own stderr lines ----
{
  const c = chat((_, call) => {
    call("Bash", { command: 'seamux bosun ask "is PROJ-311 blocked?"' }, "bosun ask b1: queued; waiting up to 120s for the answer\nYes. It waits on #815.\n\n- red CI");
  });
  const b = classify(tool(c, "t0"));
  ok("bosun: the queued line is not the answer", b?.kind === "bosun" && b.answer === "Yes. It waits on #815.\n\n- red CI", b);
  const cj = chat((_, call) => {
    call("Bash", { command: 'seamux bosun ask --json "is PROJ-311 blocked?"' }, 'bosun ask b1: queued; waiting up to 120s for the answer\n{"id":"b1","answer":"Yes, on #815."}\n');
  });
  const j = classify(tool(cj, "t0"));
  ok("bosun --json: the answer field", j?.kind === "bosun" && j.answer === "Yes, on #815." && j.question === "is PROJ-311 blocked?", j);
}

// ---- review fixes: new lines, note close, failures, an ended ask ----
{
  const c = chat((ev, call) => {
    call("Bash", { command: "echo start\ndeep-plan check run coupons 3" }, "ok");
    call("Bash", { command: "deep-plan note close n6611f1a1 \"fixed\"" }, "closed");
    call("Bash", { command: "deep-plan done coupons 2" }, "done refused: checks pending", { error: true });
    call("Bash", { command: "deep-plan check run coupons 2" }, "check run coupons 2: app-rust fail", { error: true });
    call("Bash", { command: 'seamux bosun ask "left hanging?"' }, null);
    ev("turn_end", { status: "interrupted", reason: "", duration_ms: 1, num_turns: 1 });
  });
  const m = (id: string) => classify(tool(c, id));
  const cont = classify(chat((_, call) => call("Bash", { command: "deep-plan check run \\\n  coupons 4" })).index.get("tool:t0")!.it as Tool);
  ok("a line continuation joins the command", (cont as { slug?: string })?.slug === "coupons" && (cont as { n?: number }).n === 4, cont);
  const redir = classify(chat((_, call) => call("Bash", { command: 'deep-plan note "pty flaky" --plan x 2>&1 | tail -1' }, NOTED)).index.get("tool:t0")!.it as Tool);
  ok("redirections stay out of a note's words", (redir as { text?: string })?.text === "pty flaky", redir);
  const quotedGt = classify(chat((_, call) => call("Bash", { command: 'deep-plan note ">" "<b> tag" --plan x' }, NOTED)).index.get("tool:t0")!.it as Tool);
  ok("a quoted > or <b> is an argument, not a redirection", (quotedGt as { text?: string })?.text === "> <b> tag", quotedGt);
  const words = (line: string) => {
    const t = classify(chat((_, call) => call("Bash", { command: line }, NOTED)).index.get("tool:t0")!.it as Tool);
    return (t as { text?: string } | null)?.text;
  };
  ok("a redirection touching a quote is dropped", words('deep-plan note "text">/dev/null') === "text" && words('deep-plan note "a b" 2>"$LOG"') === "a b" && words('deep-plan note x >"out.txt"') === "x", [words('deep-plan note "text">/dev/null'), words('deep-plan note "a b" 2>"$LOG"')]);
  ok("redirections in every common spelling", words("deep-plan note x >> out") === "x" && words("deep-plan note x &>out") === "x" && words("deep-plan note x >&2") === "x" && words("deep-plan note x 1>out 2>/dev/null") === "x", [words("deep-plan note x >> out"), words("deep-plan note x &>out")]);
  ok("a subshell, a group and a comment", words("(deep-plan note x)") === "x" && words("{ deep-plan note y; }") === "y" && words("deep-plan note z # why") === "z", [words("(deep-plan note x)"), words("{ deep-plan note y; }"), words("deep-plan note z # why")]);
  ok("a heredoc's marker, quoted or not", words("deep-plan note x <<'EOF'") === "x" && words("deep-plan note x <<EOF") === "x");
  ok("a quoted > then & is no redirection", JSON.stringify(shellWords('echo "a ->"& next')) === JSON.stringify(["echo", "a ->", "&", "next"]), shellWords('echo "a ->"& next'));
  ok("a new line splits commands", (m("t0") as { n?: number })?.n === 3, m("t0"));
  ok("note close files nothing", m("t1") === null, m("t1"));
  ok("a failed done means nothing", m("t2") === null, m("t2"));
  ok("a failed check run still shows its checks", m("t3")?.kind === "dp-check", m("t3"));
  const b = m("t4");
  ok("an ask whose turn ended no longer waits", b?.kind === "bosun" && !b.waiting, b);
}

// ---- phases: spike, quick fix ----
{
  const empty = chat(() => {});
  ok("nothing yet: no rail, no page", flowOf(empty, NONE).kind === "none" && flowOf(empty, NONE).target === null);
  const spike = chat((ev, call) => {
    call("Read", { file_path: `${CWD}/share/transcript.rs` }, "fn rows()");
    call("Bash", { command: "python3 measure.py" }, "p95 1.8 KB");
    call("Write", { file_path: "/tmp/scratch/rows-p95.txt", content: "1.8" });
    ev("text", { message_id: "a", index: 0, text: "Yes: feasible." });
  });
  const f = flowOf(spike, NONE);
  ok("spike: no rail, the spike page", f.kind === "spike" && f.entered.length === 0 && f.target?.kind === "spike", f);
  const s = spikeOf(spike);
  ok("spike: its answer, files read and scratch outside the repo", s.answer === "Yes: feasible." && s.reads.join() === "share/transcript.rs" && s.scratch.join() === "/tmp/scratch/rows-p95.txt" && s.ran === 1, s);

  const quick = chat((_, call) => {
    call("Read", { file_path: `${CWD}/app/ui/board.ts` });
    call("Edit", { file_path: `${CWD}/app/ui/board.ts`, old_string: "a", new_string: "b\nc" });
    call("Edit", { file_path: `${CWD}/app/ui/board.ts`, old_string: "x", new_string: "y" });
    call("Bash", { command: "node crew/board/board_probe.mjs --only snooze" }, "passed");
    call("Bash", { command: "false" }, "exit 1", { error: true });
  });
  const q = flowOf(quick, NONE);
  ok("quick fix: Build alone, no plan, the quick-fix page", q.kind === "quick" && q.entered.join() === "build" && q.now === "build" && q.target?.kind === "quick" && q.tags.includes("no plan"), q);
  const d = quickOf(quick);
  ok("quick fix: the file changed once, with its lines summed", d.changed.length === 1 && d.changed[0].path === "app/ui/board.ts" && d.changed[0].add === 3 && d.changed[0].del === 2, d.changed);
  ok("quick fix: the runs, passed and failed", d.ran.length === 2 && d.ran[0].ok && !d.ran[1].ok, d.ran);
  const refused = chat((_, call) => call("Edit", { file_path: `${CWD}/x.ts`, old_string: "a", new_string: "b" }, GATE_TEXT, { hook: GATE_TEXT }));
  ok("a refused edit is not a quick fix", flowOf(refused, NONE).kind === "spike");
  const outside = chat((_, call) => call("Write", { file_path: "/tmp/notes.md", content: "x" }));
  ok("a write outside the repo is not a quick fix", flowOf(outside, NONE).kind === "spike");
  const reviewed = flowOf(quick, { ...NONE, reviews: [{ id: "repo-branch", open: 2, addressed: 0, since: 5 }] });
  ok("quick fix: a review opens, Review joins and shows", reviewed.entered.join() === "build,review" && reviewed.now === "review" && sameTarget(reviewed.target, { kind: "page", path: "/review/repo-branch" }), reviewed);
  const shipped = flowOf(quick, { ...NONE, pr: { n: "352", state: "open", ci: "run" } });
  ok("quick fix: a PR, Ship joins and shows", shipped.entered.join() === "build,ship" && shipped.now === "ship" && shipped.target?.kind === "ship", shipped);
}

// ---- phases: a plan from Plan to Ship ----
{
  const c = chat((_, call) => call("Skill", { skill: "deep-plan" }));
  const draft = flowOf(c, NONE);
  ok("plan before render: Plan, the draft page", draft.kind === "plan" && draft.entered.join() === "plan" && draft.target?.kind === "draft", draft);
  const plan = (phase: string, open = false, n = 1) => ({ slug: "coupons", phase, n, open, done: 0, total: 3 });
  const inReview = flowOf(c, { ...NONE, plan: plan("review") });
  ok("plan in review: Plan, its review page", inReview.now === "plan" && sameTarget(inReview.target, { kind: "page", path: "/plan/coupons.review.html" }) && inReview.entered.join() === "plan", inReview);
  let seen = remember(new Set<Phase>(), inReview);
  const building = flowOf(c, { ...NONE, plan: plan("implementing", true) }, seen);
  ok("plan building: Plan and Build, the plan page", building.entered.join() === "plan,build" && building.now === "build" && sameTarget(building.target, { kind: "page", path: "/plan/coupons" }), building);
  seen = remember(seen, building);
  const rev = flowOf(c, { ...NONE, plan: plan("implementing", true), reviews: [{ id: "old", open: 0, addressed: 0, since: 1 }, { id: "coupons-inc1", open: 1, addressed: 1, since: 9 }] }, seen);
  ok("a review with open findings: Review, its page (a closed one is not)", rev.now === "review" && sameTarget(rev.target, { kind: "page", path: "/review/coupons-inc1" }) && rev.entered.join() === "plan,build,review", rev);
  seen = remember(seen, rev);
  const next = flowOf(c, { ...NONE, plan: plan("implementing", true, 2) }, seen);
  ok("the review closed, the next increment: Build again, Review stays on the rail", next.now === "build" && next.entered.join() === "plan,build,review", next);
  seen = remember(seen, next);
  const ship = flowOf(c, { ...NONE, plan: plan("delivery"), pr: { n: "352", state: "open", ci: "fail" } }, seen);
  ok("delivery with a PR: Ship, all four on the rail", ship.now === "ship" && ship.target?.kind === "ship" && ship.entered.join() === "plan,build,review,ship", ship);
  const tagged = flowOf(c, { ...NONE, plan: plan("implementing", true), lane: "bug", family: "parent" });
  ok("tags: the bug lane and a family parent", tagged.tags.join() === "bug,family parent", tagged.tags);
  const owned = flowOf(chat(() => {}), { ...NONE, plan: plan("implementing", true) });
  ok("a workspace's plan alone makes it a plan session", owned.kind === "plan" && owned.now === "build");
  const draftPr = flowOf(c, { ...NONE, pr: { n: "7", state: "open", ci: "" } });
  ok("a plan not known yet, but a PR open: Ship, not the draft", draftPr.now === "ship" && draftPr.target?.kind === "ship", draftPr);
  const draftRev = flowOf(c, { ...NONE, reviews: [{ id: "r", open: 1, addressed: 0, since: 1 }] });
  ok("a plan not known yet, but a review open: Review", draftRev.now === "review", draftRev);
  const deliveryReview = flowOf(c, { ...NONE, plan: plan("delivery"), reviews: [{ id: "coupons", open: 2, addressed: 0, since: 3 }], pr: { n: "352", state: "open", ci: "" } });
  ok("a delivered plan whose delivery review has findings open: Review", deliveryReview.now === "review" && sameTarget(deliveryReview.target, { kind: "page", path: "/review/coupons" }) && deliveryReview.entered.includes("ship"), deliveryReview);
  const closedPr = flowOf(c, { ...NONE, plan: plan("implementing", true), pr: { n: "9", state: "closed", ci: "" } });
  ok("a closed PR does not ship", closedPr.now === "build" && !closedPr.entered.includes("ship"), closedPr);
  const closedPlan = flowOf(c, { ...NONE, plan: plan("closed") });
  ok("a plan closed with no PR: its page, not the draft", closedPlan.now === "build" && sameTarget(closedPlan.target, { kind: "page", path: "/plan/coupons" }), closedPlan);
}

// ---- the rail: the phases entered, a step's page, its words ----
{
  const c = chat((_, call) => call("Skill", { skill: "deep-plan" }));
  const plan = (phase: string, open = false, n = 2) => ({ slug: "coupons", phase, n, open, done: 1, total: 3 });
  const ws: WsView = { ...NONE, plan: plan("implementing", true) };
  const f = flowOf(c, ws);
  ok("the rail's phases: a plan building has entered Plan and Build, nothing ahead", f.entered.join() === "plan,build", f.entered);
  const q = flowOf(chat((_, call) => call("Edit", { file_path: `${CWD}/a.ts`, old_string: "a", new_string: "b" })), NONE);
  ok("the rail's phases: a quick fix has entered Build only", q.entered.join() === "build", q.entered);
  ok("a step's page: Plan opens the plan page, Build too", sameTarget(targetFor("plan", f, ws), { kind: "page", path: "/plan/coupons" }) && sameTarget(targetFor("build", f, ws), { kind: "page", path: "/plan/coupons" }));
  ok("a step's page: Review with no review yet has none", targetFor("review", f, ws) === null);
  const ws2: WsView = { ...ws, reviews: [{ id: "coupons-inc1", open: 0, addressed: 0, since: 4 }] };
  ok("a step's page: Review opens the last review, closed or not", sameTarget(targetFor("review", f, ws2), { kind: "page", path: "/review/coupons-inc1" }));
  ok("a step's page: a quick fix's Build is its own page", targetFor("build", q, NONE)?.kind === "quick");
  ok("note: building, the increment", railNote(f, ws, null) === "inc 2 of 3", railNote(f, ws, null));
  ok("note: between increments, the next", railNote(flowOf(c, { ...NONE, plan: plan("implementing", false) }), { ...NONE, plan: plan("implementing", false) }, null) === "inc 2 of 3 next");
  ok("note: a quick fix", railNote(q, NONE, null) === "no plan");
  const rws: WsView = { ...ws, reviews: [{ id: "r", open: 1, addressed: 2, since: 1 }] };
  ok("note: a review's counts", railNote(flowOf(c, rws), rws, null) === "1 open, 2 to close", railNote(flowOf(c, rws), rws, null));
  const sws: WsView = { ...NONE, plan: plan("delivery"), pr: { n: "352", state: "open", ci: "fail" } };
  ok("note: shipping, the PR and its CI", railNote(flowOf(c, sws), sws, null) === "PR #352 · CI fail");
  const draft = { started: true, challenge: { question: "q", header: "", answer: "a", answered: true }, reads: 3, scouts: { started: 3, done: 2 }, forks: [{ question: "f", header: "", answer: "", answered: true }, { question: "g", header: "", answer: "", answered: false }], rendered: "" };
  ok("note: before render, the progress", railNote(flowOf(c, NONE), NONE, draft) === "Challenge ✓ · Survey ✓ · Scouts 2/3 · Forks 1/2", railNote(flowOf(c, NONE), NONE, draft));
}

// ---- the plan's progress before render ----
{
  const c = chat((_, call) => {
    call("Read", { file_path: `${CWD}/before.md` });
    call("Skill", { skill: "deep-plan:deep-plan" });
    call("AskUserQuestion", { questions: [{ question: "Is a reconnect worth it?", header: "Goal", options: [] }] }, 'User has answered your questions: "Is a reconnect worth it?"="yes, guests lose the page otherwise". You can now continue.');
    call("Grep", { pattern: "tunnel" });
    call("Read", { file_path: `${CWD}/share/tunnel.rs` });
    call("Agent", { description: "scout tunnel lifecycle" }, "done");
    call("Agent", { description: "scout invite URL" }, null);
    call("AskUserQuestion", { questions: [{ question: "Same invite URL after a reconnect?", header: "Invite URL", options: [] }] }, null);
  });
  const d = draftOf(c);
  ok("draft: started, the challenge and its answer", d.started && d.challenge?.question === "Is a reconnect worth it?" && d.challenge.answer === "yes, guests lose the page otherwise" && d.challenge.answered, d.challenge);
  ok("draft: reads since the skill only", d.reads === 2, d.reads);
  ok("draft: scouts started and done", d.scouts.started === 2 && d.scouts.done === 1, d.scouts);
  ok("draft: a fork still asked", d.forks.length === 1 && !d.forks[0].answered && d.forks[0].header === "Invite URL", d.forks);
  ok("draft: not rendered yet", d.rendered === "");
  ok("draft: nothing before the skill", !draftOf(chat((_, call) => call("Read", { file_path: "x" }))).started);
}

console.log(`chat flow probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
