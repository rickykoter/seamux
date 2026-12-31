// node app/ui/phone_board_probe.ts
// Checks phone_board_model.ts: how the board is sorted for a phone, and what
// became of each answer when the Mac, the phone or the connection was first.
import assert from "node:assert/strict";
import { ago, agoWords, answerOf, Asks, blank, find, goOf, overWords, panesOf, pick, rowsOf, sections, sinceOf, title, worksSince } from "./phone_board_model.ts";

const MIN = 60_000;
const rows = rowsOf({
  rows: [
    { id: "a", name: "api", kind: "attend", badge: "your go", said: "{{Increment 2}} is ready.", chips: ["go 2", "jump"] },
    { id: "b", name: "web", kind: "attend", badge: "asked you", since: 50 * MIN, chips: ["jump"] },
    { id: "c", name: "docs", kind: "attend", badge: "asked you", chips: [] },
    { id: "d", name: "lint", kind: "wilt", badge: "ci failed", chips: [] },
    { id: "e", name: "cart", kind: "running", badge: "working", branch: "sam/cart-total", chips: ["parent goes 1"] },
    { id: "f", name: "old", kind: "done", badge: "merged", chips: [] },
    null,
  ],
  quiet: [{ id: "g", name: "notes", kind: "quiet" }],
});
const panes = panesOf({ tiles: [
  { surface: "s1", workspace: "c", view: "chat", state: "needs_input", since: 40 * MIN },
  { surface: "s2", workspace: "c", view: null, state: "working", since: 10 * MIN },
] });

// ---- the board ----
{
  const s = sections(rows, panes, () => false);
  assert.deepEqual(s.need.map((r) => r.id), ["c", "b", "a"], "the longest wait first, one with no known start last");
  assert.deepEqual([s.broken, s.working, s.rest].map((l) => l.map((r) => r.id).join()), ["d", "e", "f,g"]);
  assert.equal(sinceOf(rows[2], panes), 40 * MIN, "a row with no start of its own takes its asking pane's");
  assert.equal(sinceOf(rows[0], panes), 0);
  const at = (state: string, since: number) => ({ surface: `${state}${since}`, workspace: rows[0].id, state, since });
  assert.equal(worksSince(rows[0], panesOf({ tiles: [at("idle", 5), at("working", 90), at("working", 70)] })), 70, "it works since its longest turn began");
  assert.equal(worksSince(rows[0], panesOf({ tiles: [at("idle", 5)] })), 0);
  assert.equal(rows[0].said, "Increment 2 is ready.");
  const after = sections(rows, panes, (r) => r.id === "c");
  assert.deepEqual([after.need.map((r) => r.id).join(), after.working.map((r) => r.id).join()], ["b,a", "c,e"], "an answered one stops asking before the board says so");
  assert.equal(goOf(rows[0]), "2");
  assert.equal(goOf(rows[4]), "", "a go that is the parent plan's is not offered");
  assert.deepEqual(find(rows, " CART total").map((r) => r.id), ["e"], "every word counts, in the branch too");
  assert.deepEqual([rowsOf(null), rowsOf({ rows: "x", quiet: "" }), panesOf(null)], [[], [], []], "a board that says nothing is an empty one");
  assert.deepEqual([title(0), title(1), title(3)], ["Nothing needs you", "1 needs you", "3 need you"]);
  assert.deepEqual([ago(-5), ago(4 * MIN), ago(130 * MIN), ago(3000 * MIN)], ["now", "4m", "2h", "2d"]);
  assert.deepEqual([agoWords(5), agoWords(MIN), agoWords(125 * MIN)], ["from moments ago", "from 1 minute ago", "from 2 hours ago"]);
}

// ---- answers ----
const q = (question: string, multiSelect = false) => ({ question, header: "", multiSelect, options: [{ label: "Red", description: "" }, { label: "Green", description: "" }] });
const ev = (id: string, questions = [q("Which?")]) => ({ kind: "question", seq: 1, request_id: id, questions, input: { questions } });
const said = (id: string, by?: string) => ({ op: "event", event: { kind: "answered", seq: 2, request_id: id, answer: { answers: { "Which?": "Green" } }, by } });
const hello = (...pending: unknown[]) => ({ op: "hello", pending });
const started = () => {
  const a = new Asks();
  a.hear(hello(ev("1")));
  return a;
};
{
  const a = started();
  a.hear([{ op: "event", event: ev("2") }]);
  assert.equal(a.first()![0], "1", "the oldest is asked first");
  a.sending("1", "Green");
  assert.equal(a.sent.get("1")!.state, "sending");
  a.delivered("1");
  a.hear(said("1", "phone"));
  assert.deepEqual([a.over.get("1"), a.sent.size, a.first()![0]], [{ words: "Green", by: "phone" }, 0, "2"]);
  assert.equal(a.hear({ op: "event", event: ev("1") }), false, "a replayed question that is over does not ask again");
}
{
  // Its line came before the command's own answer.
  const a = started();
  a.sending("1", "Green");
  a.hear(said("1", "phone"));
  a.delivered("1");
  a.failed("1", "late", true);
  assert.deepEqual([a.over.get("1")!.by, a.sent.size], ["phone", 0]);
}
{
  // The Mac was first: once by its line, once by the refusal.
  const a = started();
  a.hear(said("1"));
  assert.equal(overWords("web", a.over.get("1")!), "web was answered on your Mac: Green");
  const b = started();
  b.sending("1", "Red");
  b.failed("1", "already answered", false);
  assert.equal(overWords("web", b.over.get("1")!), "web was answered on your Mac");
  b.hear(said("1"));
  assert.equal(overWords("web", b.over.get("1")!), "web was answered on your Mac: Green", "its line adds what was answered");
}
{
  // The connection went while it was sent. Nobody knows, until the hello.
  const a = started();
  a.sending("1", "Red");
  a.failed("1", "lost", true);
  assert.equal(a.sent.get("1")!.state, "lost");
  a.hear(hello(ev("1")));
  assert.equal(a.sent.get("1")!.state, "missed", "it still asks, so the answer never came");
  const b = started();
  b.sending("1", "Green");
  b.failed("1", "lost", true);
  b.hear([hello(), said("1", "phone")]);
  assert.deepEqual([b.first(), b.over.get("1")], [null, { words: "Green", by: "phone" }], "it had arrived");
  // Or the Mac answered it with something else in the meantime.
  const c = started();
  c.sending("1", "Red");
  c.failed("1", "lost", true);
  c.hear([hello(), said("1")]);
  assert.deepEqual(c.over.get("1"), { words: "Green", by: "mac" });
}
{
  const a = started();
  a.sending("1", "Red");
  a.failed("1", "no such pane", false);
  assert.deepEqual([a.sent.get("1")!.state, a.first()![0]], ["failed", "1"], "a refused answer can be given again");
  a.hear({ op: "event", event: { kind: "cancelled", seq: 3, request_id: "1" } });
  assert.equal(overWords("web", a.over.get("1")!), "web: Claude withdrew the question");
  const b = started();
  assert.equal(b.hear({ op: "relay_gone" }), true);
  assert.equal(b.first(), null, "a chat that is gone asks nothing");
}

// ---- drafts ----
{
  const e = ev("1", [q("One?"), q("Many?", true)]), [one, many] = [{ question: "One?", multi: false }, { question: "Many?", multi: true }];
  const d = blank();
  pick(d, one, "Red");
  assert.equal(answerOf(e, d), null, "every question needs an answer");
  pick(d, many, "Red");
  pick(d, many, "Green");
  pick(d, many, "Red");
  d.own["Many?"] = " blue ";
  const a = answerOf(e, d)!;
  assert.deepEqual((a.response as { updatedInput: { answers: unknown } }).updatedInput.answers, { "One?": "Red", "Many?": "Green, blue" });
  d.own["One?"] = "mauve";
  assert.match(answerOf(e, d)!.words, /^mauve; /, "words of one's own replace a single pick");
  pick(d, one, "Green");
  assert.match(answerOf(e, d)!.words, /^Green; /, "and a pick replaces them");
}
{
  const e = { kind: "permission", seq: 1, request_id: "p", tool: "Bash", input: { command: "ls" }, suggestions: [] };
  const d = blank();
  assert.equal(answerOf(e, d), null, "nothing is allowed until something is chosen");
  d.choice = 0;
  assert.deepEqual(answerOf(e, d), { response: { behavior: "allow", updatedInput: { command: "ls" } }, words: "Allowed" });
  d.choice = 1;
  d.reason = "use rg";
  assert.deepEqual(answerOf(e, d), { response: { behavior: "deny", message: "use rg" }, words: "Denied, “use rg”" });
}
{
  const a = new Asks();
  a.hear(hello({ kind: "permission", seq: 1, request_id: "p", tool: "Bash", input: { command: "ls" } }));
  a.sending("p", "Allowed");
  a.delivered("p");
  assert.equal(overWords("web", a.over.get("p")!), "web: Allowed");
  a.hear({ op: "event", event: { kind: "answered", seq: 2, request_id: "p", answer: { behavior: "allow" }, by: "phone" } });
  assert.equal(overWords("web", a.over.get("p")!), "web: Allowed");
}
console.log("phone_board_probe: all ok");
