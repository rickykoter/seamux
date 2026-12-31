// node app/ui/phone_ipc_probe.ts
// Checks phone_ipc.ts: commands go in order and never twice, one whose answer
// was lost says so, and a chat carries on from the last line it had. It runs
// the real @tauri-apps/api over it, with a stand-in socket for the Mac.
import assert from "node:assert/strict";
import { Offline, PhoneLink, tauri, Unsure, type LinkState, type Socket } from "./phone_ipc.ts";

type Sent = { t: string; n: number; cmd: string; args: Record<string, unknown>; on: boolean };

class Mac implements Socket {
  binaryType = "";
  onopen = null;
  onmessage: Socket["onmessage"] = null;
  onclose: Socket["onclose"] = null;
  sent: Sent[] = [];
  closed = false;
  /** A connection that still looks open and carries nothing. */
  dead = false;
  send(text: string) { if (!this.dead) this.sent.push(JSON.parse(text)); if (!this.dead && this.sent.at(-1)!.t === "ping") this.say({ t: "pong" }); }
  close() { this.closed = true; }
  say(m: unknown) { this.onmessage?.({ data: m instanceof ArrayBuffer ? m : JSON.stringify(m) }); }
  drop() { this.onclose?.(); }
  calls(cmd?: string) { return this.sent.filter((s) => s.t === "call" && (!cmd || s.cmd === cmd)); }
  ok(s: Sent, v: unknown = null) { this.say({ t: "ok", n: s.n, v }); }
  chan(s: Sent) { return Number(/__CHANNEL__:(\d+)/.exec(JSON.stringify(s.args))![1]); }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, f: () => unknown) => {
  for (let i = 0; i < 400; i++) { if (f()) return; await tick(5); }
  assert.fail(`never: ${what}`);
};
const fails = (p: Promise<unknown>) => p.then(() => assert.fail("it worked"), (e: unknown) => e);

function setup(o: { paired?: () => Promise<boolean> } = {}) {
  const macs: Mac[] = [];
  const link = new PhoneLink({
    open: () => { const m = new Mac(); macs.push(m); return m; },
    paired: o.paired ?? (async () => true), waitMs: 60, retryMs: [5, 10], silentMs: 40,
  });
  const states: LinkState[] = [];
  link.watch((s) => states.push(s));
  const t = tauri(link);
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: t.internals, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: t.unregisterListener } } });
  link.start();
  return { link, macs, states, hello: () => macs.at(-1)!.say({ t: "hello" }) };
}
const { invoke, Channel } = await import("@tauri-apps/api/core");
const { listen, once } = await import("@tauri-apps/api/event");

// Commands: in order, those given before the connection first, answers by n.
{
  const { macs, hello, link } = setup();
  const got: unknown[] = [];
  const a = invoke("one", { x: 1 }), b = invoke("two");
  link.watch((s) => { if (s === "on") void invoke("three"); });
  assert.equal(macs[0].sent.length, 0, "nothing goes before the Mac says hello");
  hello();
  assert.deepEqual(macs[0].calls().map((c) => c.cmd), ["one", "two", "three"]);
  const [one, two] = macs[0].calls();
  void b.then((v) => got.push(v));
  macs[0].ok(two, "B");
  await tick();
  macs[0].ok(one, "A");
  assert.equal(await a, "A");
  assert.deepEqual(got, ["B"], "answers may come in any order");
  const e = invoke("four");
  macs[0].say({ t: "err", n: macs[0].calls("four")[0].n, v: "This works only on the Mac itself." });
  assert.equal(await fails(e), "This works only on the Mac itself.", "the app's own error, as it was");
  void invoke("bytes", { b: new Uint8Array([1, 2]), m: new Map([["k", 1]]) });
  assert.deepEqual(macs[0].calls("bytes")[0].args, { b: [1, 2], m: { k: 1 } });
}

// A lost connection: what was sent is unknown and is not sent again.
{
  const { macs, hello, states } = setup();
  hello();
  const sent = invoke("chat_send", { text: "go" });
  macs[0].drop();
  const e = await fails(sent);
  assert.ok(e instanceof Unsure);
  assert.equal(e.cmd, "chat_send", "the unknown one is named");
  const later = invoke("chat_answer");
  await until("a new connection", () => macs.length === 2);
  hello();
  assert.deepEqual(macs[1].calls().map((c) => c.cmd), ["chat_answer"], "only what was never sent");
  macs[1].ok(macs[1].calls()[0], 1);
  assert.equal(await later, 1);
  assert.deepEqual(states, ["connecting", "on", "off", "on"]);
}

// With no Mac a command waits a moment, fails, and is not sent afterwards.
{
  const { macs, hello } = setup();
  const e = await fails(invoke("chat_send"));
  assert.ok(e instanceof Offline);
  assert.ok((await fails(invoke("chat_attach", { c: new Channel() }))) instanceof Offline, "a chat that is opened then does too");
  hello();
  assert.equal(macs.at(-1)!.calls().length, 0);
}

// A connection that went quiet is found out by a ping, and replaced.
{
  const { link, macs, hello } = setup();
  hello();
  link.look(false);
  assert.deepEqual(macs[0].sent.at(-1), { t: "look", on: false });
  link.look(true);
  await tick(60);
  assert.equal(macs.length, 1, "it answered, so it stays");
  macs[0].dead = true;
  const e = fails(invoke("chat_send"));
  link.look(true);
  assert.ok((await e) instanceof Unsure);
  await until("a new connection", () => macs.length === 2);
  assert.ok(macs[0].closed);
  macs[0].say({ t: "hello" });
  assert.equal(link.state, "off", "the old socket is not heard");
}

// Removed on the Mac: it stops trying and says so.
{
  const { link, macs } = setup({ paired: async () => false });
  macs[0].drop();
  await until("out", () => link.state === "out");
  const n = macs.length;
  assert.ok((await fails(invoke("x"))) instanceof Offline);
  assert.ok((await fails(invoke("chat_attach", { c: new Channel() }))) instanceof Offline);
  await tick(40);
  assert.equal(macs.length, n);
}

// Events reach the page's listeners, and stop when they do.
{
  const { macs, hello } = setup();
  const got: unknown[] = [];
  const off = await listen("wall:frame", (e) => got.push(e.payload));
  await once("wall:frame", (e) => got.push(["once", e.payload]));
  hello();
  macs[0].say({ t: "event", event: "wall:frame", payload: 1 });
  macs[0].say({ t: "event", event: "other", payload: 9 });
  await off();
  macs[0].say({ t: "event", event: "wall:frame", payload: 2 });
  assert.deepEqual(got, [1, ["once", 1]]);
  assert.equal(macs[0].calls().length, 0, "listening is the page's own business");
}

// A terminal: bytes in order, and told it is over when the connection goes.
{
  const { macs, hello } = setup();
  hello();
  const got: unknown[] = [];
  void invoke("pty_attach", { onData: new Channel((m) => got.push(m)) }).catch(() => {});
  const s = macs[0].calls("pty_attach")[0];
  const bytes = (i: number, b: number) => { const v = new DataView(new ArrayBuffer(9)); v.setUint32(0, macs[0].chan(s)); v.setUint32(4, i); v.setUint8(8, b); return v.buffer; };
  macs[0].say(bytes(0, 65));
  macs[0].say(bytes(1, 66));
  macs[0].ok(s, 4);
  assert.deepEqual(got.map((g) => new Uint8Array(g as ArrayBuffer)[0]), [65, 66]);
  macs[0].drop();
  assert.deepEqual(got.at(-1), { exit: true });
  await until("a new connection", () => macs.length === 2);
  hello();
  assert.equal(macs[1].calls().length, 0, "a terminal is attached again by the page, not here");
}

// A chat: followed across connections from its last line, in one stream.
type Line = { op?: string; started?: number; event?: { seq: number } };
function chat() {
  const s = setup();
  s.hello();
  const got: Line[] = [];
  const id = invoke<number>("chat_attach", { ws: "w", after: null, onLine: new Channel<Line | Line[]>((m) => got.push(...(Array.isArray(m) ? m : [m]))) });
  const attach = (i = -1) => s.macs.at(-1)!.calls("chat_attach").at(i)!;
  const say = (a: Sent, i: number, m: unknown) => s.macs.at(-1)!.say({ t: "chan", c: s.macs.at(-1)!.chan(a), i, m });
  const again = async () => { const n = s.macs.length; s.macs.at(-1)!.drop(); await until("a new connection", () => s.macs.length > n); s.hello(); };
  return { ...s, got, id, attach, say, again, seqs: () => got.flatMap((l) => l.event ? [l.event.seq] : []) };
}
const line = (seq: number) => ({ event: { seq } });
// Followed from now on, with nothing said since: what comes while there is no
// connection is asked for after it.
for (const [next, after] of [[5, 4], [0, null]]) {
  const s = setup();
  s.hello();
  void invoke("chat_attach", { after: Number.MAX_SAFE_INTEGER, onLine: new Channel() });
  const a = s.macs[0].calls("chat_attach")[0];
  s.macs[0].say({ t: "chan", c: s.macs[0].chan(a), i: 0, m: { op: "hello", started: 1, next_seq: next } });
  s.macs[0].ok(a, 3);
  s.macs[0].drop();
  await until("a new connection", () => s.macs.length === 2);
  s.hello();
  assert.equal(s.macs[1].calls("chat_attach")[0].args.after, after);
}
{
  const c = chat();
  c.say(c.attach(), 0, { op: "hello", started: 1 });
  c.say(c.attach(), 1, [line(0), line(1)]);
  c.macs[0].ok(c.attach(), 41);
  const id = await c.id;
  await c.again();
  assert.deepEqual([c.attach().args.ws, c.attach().args.after], ["w", 1]);
  c.say(c.attach(), 0, { op: "hello", started: 1 });
  c.say(c.attach(), 1, line(2));
  c.macs[1].ok(c.attach(), 7);
  await tick();
  // Lost again before anything came, then on.
  await c.again();
  assert.equal(c.attach().args.after, 2);
  await c.again();
  c.say(c.attach(), 0, { op: "hello", started: 1 });
  c.say(c.attach(), 1, line(3));
  c.macs.at(-1)!.ok(c.attach(), 9);
  await tick();
  assert.deepEqual(c.seqs(), [0, 1, 2, 3], "each line once, in order");
  void invoke("chat_detach", { id });
  assert.deepEqual(c.macs.at(-1)!.calls("chat_detach")[0].args, { id: 9 }, "the Mac's id for the attachment it has now");
  await c.again();
  assert.equal(c.macs.at(-1)!.calls().length, 0, "let go, so not followed again");
}

// The chat's process was replaced meanwhile: it is read again from the start.
{
  const c = chat();
  c.say(c.attach(), 0, { op: "hello", started: 1 });
  c.say(c.attach(), 1, line(8));
  c.macs[0].ok(c.attach(), 1);
  await c.id;
  await c.again();
  const old = c.attach();
  c.say(old, 0, { op: "hello", started: 2 });
  assert.notEqual(c.attach(), old);
  assert.equal(c.attach().args.after, null);
  c.say(old, 1, line(9));
  c.say(c.attach(), 0, { op: "hello", started: 2 });
  c.say(c.attach(), 1, line(0));
  c.macs[1].ok(old, 5);
  await tick();
  assert.deepEqual(c.macs[1].calls("chat_detach")[0].args, { id: 5 }, "the first attachment is let go");
  c.macs[1].say({ t: "end", c: c.macs[1].chan(old), i: 2 });
  c.say(c.attach(), 2, line(1));
  assert.deepEqual(c.seqs(), [8, 0, 1]);
}

// Its process is gone after a reconnect: the page hears what it hears on the Mac.
{
  const c = chat();
  c.say(c.attach(), 0, { op: "hello", started: 1 });
  c.macs[0].ok(c.attach(), 1);
  await c.id;
  await c.again();
  c.macs[1].say({ t: "err", n: c.attach().n, v: "no chat here" });
  await tick();
  assert.deepEqual(c.got.at(-1), { op: "relay_gone" });
}
// And one that never worked fails as it does on the Mac.
{
  const c = chat();
  c.macs[0].say({ t: "err", n: c.attach().n, v: "no chat here" });
  assert.equal(await fails(c.id), "no chat here");
}

console.log("ok: phone_ipc");
process.exit(0);
