// The Mac at the other end of the phone page, for /phone.html?demo: the
// phone's own link (app/ui/phone_ipc.ts) runs as it is, over a stand-in for
// its WebSocket that speaks the phone server's messages
// (crates/seamux-app/src/phone/ipc.rs) and answers from mock.js's handlers.
// The world is a phone's morning: one of each thing that can need a person.
//
// window.__seamuxDemo.mac drives it: away(true) drops the connection and
// refuses new ones, lose(cmd, ran) drops it during the next such command,
// before or after it ran, answer(name) answers a chat on the Mac, ask(name,
// questions) has one ask, and calls lists what the phone sent.
import { QUESTION, byKey } from "./world.mjs";

const MIN = 60_000;
/** A phone that was removed stays so when its page loads again. */
const GONE = "seamux-demo-phone-gone";
const copy = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

export function phoneMac({ handlers, chatOf, chatEmit }) {
  const open = new Set(), calls = [], losing = new Map();
  let away = false, paired = !sessionStorage.getItem(GONE);

  class Sock {
    onopen = null;
    onmessage = null;
    onclose = null;
    up = false;
    chats = new Set();
    constructor() {
      setTimeout(() => {
        if (away || !paired) return this.drop();
        this.up = true;
        open.add(this);
        this.onopen?.();
        this.say({ t: "hello" });
      }, 5);
    }
    say(m) {
      const data = JSON.stringify(m);
      setTimeout(() => this.up && this.onmessage?.({ data }), 5);
    }
    send(text) {
      const m = JSON.parse(text);
      if (m.t === "ping") this.say({ t: "pong" });
      if (m.t === "call") void this.run(m);
    }
    close() {
      this.up = false;
      open.delete(this);
      for (const id of this.chats) handlers.chat_detach({ id });
      this.chats.clear();
    }
    drop() {
      this.close();
      this.onclose?.();
    }
    async run({ n, cmd, args }) {
      calls.push({ cmd, args });
      const ran = losing.get(cmd);
      losing.delete(cmd);
      if (ran === false) return this.drop();
      const streams = Object.fromEntries(Object.entries(args).map(([k, v]) => {
        const c = /^__CHANNEL__:(\d+)$/.exec(v)?.[1];
        let i = 0;
        return [k, c ? { onmessage: (m) => this.say({ t: "chan", c: Number(c), i: i++, m }) } : v];
      }));
      try {
        const v = await handlers[cmd]?.(streams);
        if (cmd === "chat_attach") this.chats.add(v);
        if (ran) return this.drop();
        this.say({ t: "ok", n, v: copy(v) });
      } catch (e) {
        this.say({ t: "err", n, v: String(e?.message ?? e) });
      }
    }
  }

  // Vite's own socket stays real.
  window.WebSocket = new Proxy(window.WebSocket, {
    construct: (Real, a) => (String(a[0]).endsWith("/ws") ? new Sock() : new Real(...a)),
  });
  const real = window.fetch.bind(window);
  window.fetch = async (url, o) => {
    if (url !== "/api/me") return real(url, o);
    if (away) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ paired, name: "Pixel 9", pairing: false }));
  };

  // ---- the world ----
  const born = Date.now();
  const w = (key, more) => ({ id: byKey[key].id, name: byKey[key].title, color: byKey[key].color, branch: byKey[key].branch, kind: "quiet", badge: "idle", said: "", chips: [], ...more });
  const world = [
    w("checkout", { asks: 4, said: `${QUESTION.question} The {{plan}} leaves it open.` }),
    w("ui", { kind: "attend", badge: "your go", chips: ["go 1", "jump"], said: "Increment 1, {{Coupon field component}}, is planned and ready to start." }),
    { id: "F6B8D0EC-5A7C-4EB6-9F48-0BCDE6A8C916", name: "receipt-email", color: "#83c092", branch: "sam/receipt-email", kind: "quiet", badge: "idle", said: "", chips: [], asks: 2 },
    w("docs", { kind: "attend", badge: "asked you", said: "Which page should list the coupon codes?", terminal: 1 }),
    w("api", { kind: "running", badge: "working", said: "{{Apply the coupon at checkout}} in progress." }),
    { id: "A7C9E1FD-6B8D-4FC7-8059-1CDEF7B9DA27", name: "nightly-reindex", color: "#d699b6", branch: "sam/nightly-reindex", kind: "wilt", badge: "ci failed", said: "Checks are red on lint.", chips: ["prs", "jump"] },
    w("search", { kind: "done", badge: "merged", said: "Merged. The worktree can be reclaimed." }),
  ].map((r, i) => ({ ...r, surface: `D0E1F2A3-0000-4000-8000-00000000000${i}`, since: born - (r.asks ?? r.terminal ?? 5) * MIN }));
  const named = (name) => world.find((r) => r.name === name);
  const chatFor = (r) => chatOf(r.surface, `5e55f00e-0000-4000-8000-00000000000${world.indexOf(r)}`);
  const ask = (name, questions, id = `ask-${Date.now()}`) => {
    const r = named(name);
    r.asks = true;
    r.said ||= questions[0].question;
    chatEmit(chatFor(r), { kind: "question", request_id: id, questions, input: { questions } });
  };
  for (const r of world) if (r.asks) chatFor(r).pending.clear();
  ask("checkout-flow", [QUESTION], "ask-1");
  chatEmit(chatFor(named("receipt-email")), {
    kind: "permission", request_id: "ask-2", tool: "Bash", description: "Send one receipt to the test inbox",
    input: { command: "npm run build\nnode scripts/send-receipt.mjs --to test@example.com --order 1042", description: "Send one receipt to the test inbox" },
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "node scripts/send-receipt.mjs:*" }], behavior: "allow", destination: "localSettings" }],
  });
  named("receipt-email").said = "Wants to run a command: npm run build";

  // A chat that asks needs the person; one that was answered works on.
  const state = (r) => (!r.asks ? r : chatFor(r).pending.size ? { ...r, kind: "attend", badge: "asked you" } : { ...r, kind: "running", badge: "working", said: "" });
  handlers.board_state = () => ({ rows: world.map((x) => {
    const { asks: _a, terminal: _t, surface: _s, since, ...r } = state(x);
    return r.badge === "asked you" ? { ...r, since } : r;
  }), quiet: "", stale: false, notes: [] });
  const wall = () => ({ tiles: world.map((r) => ({
    surface: r.surface, workspace: r.id, workspace_title: r.name, agent: "claude", since: r.since, view: r.terminal ? null : "chat",
    state: r.terminal || (r.asks && chatFor(r).pending.size) ? "needs_input" : "idle",
  })), error: null });
  handlers.wall_frame = wall;
  handlers.board_act = ({ action, row, extra }) => {
    const r = world.find((x) => x.id === row);
    if (action !== "go" || !r?.chips.includes(`go ${extra}`)) return { ok: false, detail: "that increment is not waiting for a go" };
    Object.assign(r, { kind: "running", badge: "working", chips: ["jump"], said: `Increment ${extra} in progress.` });
    return { ok: true, detail: `authorized ${extra}` };
  };

  const emit = (event, payload) => {
    for (const s of open) s.say({ t: "event", event, payload: copy(payload) });
  };
  // The board follows a beat after what changed it, as the hub's does.
  const was = {};
  setInterval(() => {
    for (const [event, v] of [["wall:frame", wall()], ["hub:board", handlers.board_state()]]) {
      const now = JSON.stringify(v);
      if (was[event] !== undefined && was[event] !== now) emit(event, v);
      was[event] = now;
    }
  }, 400);

  return {
    calls, ask, emit,
    away(on) {
      away = on;
      if (on) for (const s of [...open]) s.drop();
    },
    unpair() {
      paired = false;
      sessionStorage.setItem(GONE, "1");
      for (const s of [...open]) s.drop();
    },
    lose: (cmd, ran) => void losing.set(cmd, ran),
    answer(name, label) {
      const r = named(name), [requestId, ev] = [...chatFor(r).pending][0];
      const response = ev.questions ? { behavior: "allow", updatedInput: { answers: { [ev.questions[0].question]: label } } } : { behavior: "allow" };
      handlers.chat_answer({ surfaceId: r.surface, requestId, response });
    },
    /** A workspace's row, changed from outside the phone. */
    set: (name, part) => void Object.assign(named(name), part),
  };
}
