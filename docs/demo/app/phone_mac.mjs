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
    ptys = new Set();
    constructor() {
      setTimeout(() => {
        if (away || !paired) return this.drop();
        this.up = true;
        open.add(this);
        this.onopen?.();
        this.say({ t: "hello", pages: window.__SEAMUX_DEMO__.intentPort });
      }, 5);
    }
    say(m) {
      const data = JSON.stringify(m);
      setTimeout(() => this.up && this.onmessage?.({ data }), 5);
    }
    bytes(c, i, m) {
      const b = new Uint8Array(8 + m.length), v = new DataView(b.buffer);
      v.setUint32(0, c);
      v.setUint32(4, i);
      b.set(m, 8);
      setTimeout(() => this.up && this.onmessage?.({ data: b.buffer }), 5);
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
      for (const id of this.ptys) handlers.pty_detach({ id });
      this.ptys.clear();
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
        return [k, c ? { onmessage: (m) => (m instanceof Uint8Array ? this.bytes(Number(c), i++, m) : this.say({ t: "chan", c: Number(c), i: i++, m })) } : v];
      }));
      try {
        const v = await handlers[cmd]?.(streams);
        if (cmd === "chat_attach") this.chats.add(v);
        if (cmd === "pty_attach") this.ptys.add(v);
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
    if (url !== "/api/me" && url !== "/api/unpair") return real(url, o);
    if (away) throw new TypeError("Failed to fetch");
    if (url === "/api/unpair") {
      unpair();
      return new Response('{"ok":true}');
    }
    return new Response(JSON.stringify({ paired, name: "Pixel 9", pairedAt: Date.UTC(2026, 11, 28, 12) / 1000, pairing: false }));
  };
  const unpair = () => {
    paired = false;
    sessionStorage.setItem(GONE, "1");
    for (const s of [...open]) s.drop();
  };

  // ---- terminals ----
  // A small shell per pane, drawn at the window's size as tmux draws one: the
  // Mac's, until a phone fits it.
  const MAC = [118, 36], enc = new TextEncoder(), shells = new Map(), ptys = new Map();
  let pty = 900;
  const shellOf = (surface) => {
    if (!shells.has(surface)) shells.set(surface, { size: MAC, fit: null, text: [], line: "", got: "", held: null });
    return shells.get(surface);
  };
  const paint = (surface) => {
    const sh = shellOf(surface), [cols, rows] = sh.fit ?? sh.size;
    const lines = [...sh.text, `\x1b[32m$\x1b[0m ${sh.line}`].slice(-rows);
    for (const p of ptys.values()) if (p.surface === surface) p.out.onmessage(enc.encode(`\x1b[H\x1b[2J${lines.map((l) => (l === "-" ? "─".repeat(cols) : l)).join("\r\n")}`));
  };
  const typed = (sh, data) => {
    sh.got += data;
    for (const c of data.replace(/\x1b(\[[0-9;]*[A-Za-z~]|O[A-D])?/g, "")) {
      if (c === "\r") {
        sh.text.push(`\x1b[32m$\x1b[0m ${sh.line}`, ...(sh.line ? [`ran: ${sh.line}`] : []));
        sh.line = "";
      } else if (c === "\x03") {
        sh.text.push(`\x1b[32m$\x1b[0m ${sh.line}^C`);
        sh.line = "";
      } else if (c === "\x7f") sh.line = sh.line.slice(0, -1);
      else if (c >= " ") sh.line += c;
    }
  };
  const ptyOf = (id) => {
    const p = ptys.get(id);
    if (!p) throw `no terminal ${id}`;
    return p;
  };
  const leave = (id) => {
    const p = ptys.get(id);
    ptys.delete(id);
    if (p) shellOf(p.surface).fit = null;
  };
  Object.assign(handlers, {
    pty_attach({ surfaceId, onData }) {
      ptys.set(++pty, { surface: surfaceId, out: onData });
      setTimeout(() => paint(surfaceId), 0);
      return pty;
    },
    pty_detach: ({ id }) => leave(id),
    pty_fit({ id, cols, rows }) {
      const p = ptyOf(id), sh = shellOf(p.surface), was = String(sh.fit ?? sh.size);
      sh.fit = cols ? [cols, rows] : null;
      if (String(sh.fit ?? sh.size) !== was) setTimeout(() => paint(p.surface), 0);
      return sh.fit ?? sh.size;
    },
    pty_write({ id, data }) {
      const p = ptyOf(id);
      // Scrolled back, tmux takes the keys for itself.
      if (shellOf(p.surface).back) return;
      typed(shellOf(p.surface), data);
      setTimeout(() => paint(p.surface), 0);
    },
    pty_history: ({ id }) => (ptyOf(id), Array.from({ length: 60 }, (_, i) => `\x1b[2mearlier line ${i + 1}\x1b[0m`).join("\r\n")),
    pty_leave_scroll({ id }) {
      shellOf(ptyOf(id).surface).back = false;
    },
    pty_seen: () => null,
    pane_held: ({ surface }) => shellOf(surface).held,
    held_act({ surface }) {
      shellOf(surface).held = null;
      return true;
    },
  });

  // ---- the world ----
  const born = Date.now();
  const w = (key, more) => ({ id: byKey[key].id, name: byKey[key].title, color: byKey[key].color, branch: byKey[key].branch, kind: "quiet", badge: "idle", said: "", chips: [], ...more });
  const world = [
    w("checkout", { asks: 4, said: `${QUESTION.question} The {{plan}} leaves it open.` }),
    w("ui", { slug: "coupons-ui", kind: "attend", badge: "your go", chips: ["go 1", "jump"], said: "Increment 1, {{Coupon field component}}, is planned and ready to start." }),
    { id: "F6B8D0EC-5A7C-4EB6-9F48-0BCDE6A8C916", name: "receipt-email", color: "#83c092", branch: "sam/receipt-email", kind: "quiet", badge: "idle", said: "", chips: [], asks: 2 },
    w("docs", { kind: "attend", badge: "asked you", said: "Which page should list the coupon codes?", terminal: 1 }),
    w("api", { kind: "running", badge: "working", said: "{{Apply the coupon at checkout}} in progress." }),
    { id: "A7C9E1FD-6B8D-4FC7-8059-1CDEF7B9DA27", name: "nightly-reindex", color: "#d699b6", branch: "sam/nightly-reindex", kind: "wilt", badge: "ci failed", said: "Checks are red on lint.", chips: ["prs", "jump"] },
    w("search", { kind: "done", badge: "merged", said: "Merged. The worktree can be reclaimed." }),
  ].map((r, i) => ({ ...r, surface: `D0E1F2A3-0000-4000-8000-00000000000${i}`, since: born - (r.asks ?? r.terminal ?? 5) * MIN }));
  /** Panes beside each workspace's own: another chat, a shell. */
  const more = [];
  const named = (name) => world.find((r) => r.name === name);
  const chatFor = (r) => {
    const c = chatOf(r.surface, `5e55f00e-0000-4000-8000-00000000000${world.indexOf(r)}`);
    // Counted as opened, so a first message plays the demo's first turn.
    c.turns ||= 1;
    return c;
  };
  const ask = (name, questions, id = `ask-${Date.now()}`) => {
    const r = named(name);
    r.asks = true;
    r.said ||= questions[0].question;
    chatEmit(chatFor(r), { kind: "question", request_id: id, questions, input: { questions } });
  };
  const docs = shellOf(named("docs-copy").surface);
  docs.text = [
    "\x1b[1mdocs-copy\x1b[0m  the coupons page is drafted; two pages could list the codes, and each has a cost that the other does not",
    "", "Which page should list the coupon codes?", "", "\x1b[36m❯ 1. Pricing\x1b[0m", "  2. Help, under Orders", "", "Enter to select · ↑/↓ to move · Esc to cancel",
  ];
  for (const r of world) if (r.asks) chatFor(r).pending.clear();
  ask("checkout-flow", [QUESTION], "ask-1");
  chatEmit(chatFor(named("receipt-email")), {
    kind: "permission", request_id: "ask-2", tool: "Bash", description: "Send one receipt to the test inbox",
    input: { command: "npm run build\nnode scripts/send-receipt.mjs --to test@example.com --order 1042", description: "Send one receipt to the test inbox" },
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "node scripts/send-receipt.mjs:*" }], behavior: "allow", destination: "localSettings" }],
  });
  named("receipt-email").said = "Wants to run a command: npm run build";

  // A chat that asks needs the person; one that was answered works on.
  const asking = (r) => chatFor(r).pending.size + more.filter((p) => p.asks && p.workspace === r.id && chatOf(p.surface).pending.size).length;
  const state = (r) => (!r.asks ? r : asking(r) ? { ...r, kind: "attend", badge: "asked you" } : { ...r, kind: "running", badge: "working", said: "" });
  handlers.board_state = () => ({ rows: world.map((x) => {
    const { asks: _a, terminal: _t, surface: _s, since, ...r } = state(x);
    return r.badge === "asked you" ? { ...r, since } : r;
  }), quiet: "", stale: false, notes: [] });
  // A turn from before: the working chat is not a blank one.
  const past = chatFor(named("coupons-api"));
  const told = past.log.length > 0;
  for (const e of [
    { kind: "history", phase: "start", session_id: past.session, turns: 1 },
    { kind: "sent", id: "p1", text: "Apply the coupon at checkout", sender: { name: "you" } },
    { kind: "text", message_id: "p1a", index: 0, text: "The price now takes the coupon first, then tax.\n\n```js\nconst total = withTax(applyCoupon(cart.subtotal, coupon), cart.region);\n```\n\n| Case | Before | After |\n|---|---|---|\n| SAVE10 on $40.00 | $43.20 | $38.88 |\n| Expired code | 500 | 422 |\n\nSee [the plan](http://127.0.0.1:7433/plan/coupons-api) and [Stripe's rounding rules](https://docs.stripe.com/currencies)." },
    { kind: "turn_end", status: "completed", reason: "history", duration_ms: 0, num_turns: 0 },
    { kind: "history", phase: "end", session_id: past.session, turns: 1 },
    { kind: "init", session_id: past.session, model: "claude-opus-5-5", cwd: "~/code/coupons-api", permission_mode: "auto" },
  ]) if (!told) chatEmit(past, e);
  const beside = (name, label, chat) => {
    const r = named(name), surface = `D0E1F2A3-0000-4000-9000-00000000000${more.length}`;
    more.push({ surface, workspace: r.id, workspace_title: r.name, label, cwd: `~/code/${r.name}`, agent: chat ? "claude" : null, since: Date.now(), view: chat ? "chat" : null, state: chat ? "idle" : "shell" });
    return surface;
  };
  handlers.chat_start = ({ workspaceId }) => {
    const surface = beside(world.find((r) => r.id === workspaceId).name, "Chat", true);
    chatOf(surface, `5e55f00e-0000-4000-9000-00000000000${more.length}`).turns = 1;
    return surface;
  };
  const make = handlers.new_ws_create;
  handlers.new_ws_create = async (a) => {
    const made = await make(a), name = made.branch.split("/").pop();
    world.push({ id: made.workspaceId, name, color: "#a7c080", branch: made.branch, kind: "running", badge: "working", said: "", chips: [], surface: `D0E1F2A3-0000-4000-A000-00000000000${world.length}`, since: Date.now() });
    return made;
  };
  handlers.workspace_rename = ({ ws, title }) => (world.find((r) => r.id === ws).name = title);
  handlers.tuck_set = () => "";
  const wall = () => ({ tiles: [...world.map((r) => ({
    surface: r.surface, workspace: r.id, workspace_title: r.name, label: "", cwd: `~/code/${r.name}`, agent: "claude", since: r.since, view: r.terminal ? null : "chat",
    state: r.terminal || (r.asks && chatFor(r).pending.size) ? "needs_input" : state(r).kind === "running" ? "working" : "idle",
  })), ...more.map(({ asks, ...p }) => (asks && chatOf(p.surface).pending.size ? { ...p, state: "needs_input" } : p))], error: null });
  handlers.wall_frame = wall;
  // ---- its pages ----
  const wake = handlers.wake_data, frame = handlers.views_frame;
  handlers.wake_data = (a) => {
    const id = world.find((r) => `~/code/${r.name}` === a.ws)?.id, dir = frame().pages.find((p) => p.ws === id)?.root;
    // The Mac answers with the folder's real path, not the pane's words for it.
    const real = a.ws.replace("~", "/Users/demo");
    return { ...wake(a), ws: real, rows: dir ? wake({ ...a, ws: dir }).rows.map((r) => ({ ...r, ws: real })) : [] };
  };
  const plan = handlers.flow_plan;
  handlers.flow_plan = async (a) => {
    const p = await plan(a), r = world.find((x) => x.slug === a.slug);
    if (r) {
      const first = p.increments[0], went = !r.chips.includes("go 1");
      Object.assign(p, { phase: "implementing", quiz: [] });
      Object.assign(first, { status: went ? "working" : "pending" });
    }
    return p;
  };
  handlers.board_act = ({ action, row, extra }) => {
    const r = world.find((x) => x.id === row);
    if (action !== "go" || !r?.chips.includes(`go ${extra}`)) return { ok: false, detail: "that increment is not waiting for a go" };
    Object.assign(r, { kind: "running", badge: "working", chips: ["jump"], said: `Increment ${extra} in progress.` });
    setTimeout(() => emit("views:frame", frame()), 200);
    return { ok: true, detail: `authorized ${extra}` };
  };

  const emit = (event, payload) => {
    for (const s of open) s.say({ t: "event", event, payload: copy(payload) });
  };
  // The board follows a beat after what changed it, as the hub's does.
  const frames = () => [["wall:frame", wall()], ["hub:board", handlers.board_state()]];
  const was = Object.fromEntries(frames().map(([event, v]) => [event, JSON.stringify(v)]));
  setInterval(() => {
    for (const [event, v] of frames()) {
      const now = JSON.stringify(v);
      if (was[event] !== now) emit(event, v);
      was[event] = now;
    }
  }, 400);

  return {
    calls, ask, emit,
    away(on) {
      away = on;
      if (on) for (const s of [...open]) s.drop();
    },
    unpair,
    lose: (cmd, ran) => void losing.set(cmd, ran),
    answer(name, label) {
      const r = named(name), [requestId, ev] = [...chatFor(r).pending][0];
      const response = ev.questions ? { behavior: "allow", updatedInput: { answers: { [ev.questions[0].question]: label } } } : { behavior: "allow" };
      handlers.chat_answer({ surfaceId: r.surface, requestId, response });
    },
    /** A workspace's row, changed from outside the phone. */
    set: (name, part) => void Object.assign(named(name), part),
    /** Another pane in a workspace: a chat, or a shell. */
    beside,
    /** A second chat in a workspace asks to run a command, under an id that
     *  its first chat uses too: an id is a chat's own. */
    rival(name, command, id, suggestions = []) {
      const surface = beside(name, "Chat", true);
      more.at(-1).asks = true;
      const c = chatOf(surface, `5e55f00e-0000-4000-B000-00000000000${more.length}`);
      c.turns = chatFor(named(name)).turns; // the demo's ids end in it
      chatEmit(c, { kind: "permission", request_id: id, tool: "Bash", description: "", input: { command }, suggestions });
      return { surface, ids: [chatFor(named(name)), c].map((x) => [...x.pending.keys()][0]) };
    },
    /** A chat's relay restarts: its lines and its asks count from the start. */
    restart(name) {
      const c = chatFor(named(name));
      Object.assign(c, { log: [], next: 0, started: (c.started ?? 1) + 1 });
      c.pending.clear();
    },
    /** docs-copy's terminal: its size, whether a phone fits it, what it got. */
    shell(name) {
      const { size, fit, got, line } = shellOf(named(name).surface);
      return { size, fit, got, line };
    },
    /** The Mac's own window on it changes size. */
    resize(name, cols, rows) {
      const { surface } = named(name);
      shellOf(surface).size = [cols, rows];
      paint(surface);
    },
    /** The Mac scrolls it back, into tmux's copy mode. */
    scroll: (name) => void (shellOf(named(name).surface).back = true),
    /** bash-guard holds a command in its terminal, under Claude's prompt. */
    hold(name, command) {
      const { surface } = named(name), sh = shellOf(surface);
      sh.text = ["Claude wants to publish.", "", "-", "❯ ", "-"];
      sh.held = { pane: surface, reason: "publishing reaches everyone", kind: "run", command, cwd: `~/code/${name}`, truncated: false, branch: null, at: 7, run: true, chat: false, allow: null, lines: 1, idle: true, effect: null };
      paint(surface);
      emit("hub:panes", null);
    },
    /** The workspace is closed on the Mac. */
    shut: (name) => void world.splice(world.indexOf(named(name)), 1),
  };
}
