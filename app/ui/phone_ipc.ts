// The phone page's way to the app (plan phone-access, ADR 0162): the
// interface Tauri gives a page, over one WebSocket to the Mac. The app's
// modules import @tauri-apps/api as they do in the Mac's window, and
// `install` puts this under it. The messages are listed in
// crates/seamux-app/src/phone/ipc.rs.
//
// A phone loses its connection all the time: the screen goes off, or it
// changes networks. So:
//  - A command is sent once. When the connection goes before its answer
//    came, nobody knows whether it ran, and it fails as `Unsure`.
//  - A command given while there is no connection waits a moment for one,
//    and then fails as `Offline`. It was never sent.
//  - A chat that was being followed is followed again from the last line it
//    had. Other streams end, as they did on the Mac.
//
// Only `install` touches the page, so phone_ipc_probe.ts runs the link in Node
// with a stand-in socket.

/** It may have run: the connection went before the answer. */
export class Unsure extends Error {
  override name = "Unsure";
  readonly cmd: string;
  constructor(cmd: string) {
    super("Your Mac didn't confirm this. Check before you try again.");
    this.cmd = cmd;
  }
}

/** It was not sent. */
export class Offline extends Error {
  override name = "Offline";
  constructor() {
    super("Your Mac can't be reached. This was not sent.");
  }
}

/** "out": this phone is no longer paired. */
export type LinkState = "connecting" | "on" | "off" | "out";

export interface Socket {
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  send(text: string): void;
  close(): void;
}

export type LinkOptions = {
  /** A new socket to the Mac. */
  open: () => Socket;
  /** Whether this phone is still paired; rejects when the Mac is away. */
  paired: () => Promise<boolean>;
  /** How long a command waits for a connection before it is Offline. */
  waitMs?: number;
  /** The pauses between tries to connect; the last one repeats. */
  retryMs?: number[];
  /** How long a connection may be silent after a ping, or while it opens. */
  silentMs?: number;
};

type Raw = { index: number; message?: unknown; end?: boolean };
type Call = { cmd: string; ok: (v: unknown) => void; no: (e: unknown) => void };
type Waiting = { cmd: string; args: unknown; ok: (v: unknown) => void; no: (e: unknown) => void; timer: ReturnType<typeof setTimeout> };

/** A chat this page follows, across connections. */
type Follow = {
  args: Record<string, unknown>;
  /** The page's id for the stream, and this attachment's own on the wire. A
   *  new attachment gets a new one, so an old one's last lines are not
   *  taken for its. */
  chan: number;
  wire: number;
  /** The Mac's id for the attachment, while there is one. */
  id: number | null;
  /** The last line's seq, and which relay counted it. */
  last: number | null;
  started: unknown;
  /** The first messages of a new attachment follow on from this many. */
  base: number;
  seen: number;
  dropped: boolean;
  /** Gives up on a first attachment that finds no connection. */
  timer?: ReturnType<typeof setTimeout>;
  /** Settles the page's own chat_attach, the first time it works. */
  ok: ((id: number) => void) | null;
  no: ((e: unknown) => void) | null;
};

/** Wire ids start above any the page counts up to. */
const WIRE = 1e9;

/** Arguments as JSON, the way Tauri writes them. */
function pack(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (x instanceof Map) return Object.fromEntries(x);
    if (x instanceof Uint8Array) return Array.from(x);
    if (x instanceof ArrayBuffer) return Array.from(new Uint8Array(x));
    return x;
  });
}

/** The ids of the streams named in `args`. */
function channels(args: unknown): number[] {
  return [...pack(args ?? {}).matchAll(/"__CHANNEL__:(\d+)"/g)].map((m) => Number(m[1]));
}

export class PhoneLink {
  state: LinkState = "connecting";
  /** What this page does itself in place of a command that acts on the Mac's
   *  own screen or clipboard (phone_shell.ts). */
  readonly here: Record<string, (args: Record<string, unknown>) => unknown> = {};
  /** The port of the Mac's framed pages (phone_pages.ts), once it said so. */
  pages = 0;
  /** When the Mac was last heard, for "Showing 2 minutes ago". */
  heardAt = 0;
  private sock: Socket | null = null;
  private up = false;
  private n = 0;
  private tries = 0;
  private looks = true;
  private begun = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private silence: ReturnType<typeof setTimeout> | undefined;
  private readonly calls = new Map<number, Call>();
  private waiting: Waiting[] = [];
  /** The other open streams: what opened each, and its next message's index. */
  private readonly streams = new Map<number, { cmd: string; next: number }>();
  private readonly follows = new Map<number, Follow>();
  private follown = 0;
  private wires = WIRE;
  private readonly states = new Set<(s: LinkState) => void>();
  /** Set by `install`: an event for the page's listeners, a stream's message. */
  onEvent: (event: string, payload: unknown) => void = () => {};
  onStream: (chan: number, m: Raw) => void = () => {};
  private readonly o: Required<LinkOptions>;

  constructor(o: LinkOptions) {
    this.o = { waitMs: 3000, retryMs: [300, 1000, 2000, 4000, 8000], silentMs: 5000, ...o };
  }

  /** Hear each change of state, and the state now. Answers how to stop. */
  watch(fn: (s: LinkState) => void): () => void {
    this.states.add(fn);
    fn(this.state);
    return () => void this.states.delete(fn);
  }

  start(): void {
    this.begun = true;
    this.connect();
  }

  /** The page came to the front or went from it. In front, a connection that
   *  died while the phone slept is found out at once. */
  look(on: boolean): void {
    this.looks = on;
    if (this.up) this.send({ t: "look", on });
    if (on && this.begun) this.poke();
  }

  /** Is the Mac there? Asks on an open connection, or tries now for one. */
  poke(): void {
    if (this.state === "out") return;
    if (this.up) {
      this.expect();
      this.send({ t: "ping" });
    } else if (!this.sock) {
      this.tries = 0;
      this.connect();
    }
  }

  call(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
    if (cmd === "chat_attach") return this.follow(args ?? {});
    if (cmd === "chat_detach") return this.unfollow(Number(args?.id));
    return this.ask(cmd, args);
  }

  /** Send a command when there is a connection, or within waitMs of now. */
  private ask(cmd: string, args: unknown): Promise<unknown> {
    return new Promise((ok, no) => {
      if (this.up) return this.put(cmd, args, ok, no);
      if (this.state === "out") return no(new Offline());
      const w: Waiting = {
        cmd, args, ok, no,
        timer: setTimeout(() => {
          this.waiting = this.waiting.filter((x) => x !== w);
          no(new Offline());
        }, this.o.waitMs),
      };
      this.waiting.push(w);
    });
  }

  private put(cmd: string, args: unknown, ok: (v: unknown) => void, no: (e: unknown) => void): void {
    const n = ++this.n;
    if (cmd !== "chat_attach") for (const c of channels(args)) this.streams.set(c, { cmd, next: 0 });
    this.calls.set(n, { cmd, ok, no });
    this.sock!.send(`{"t":"call","n":${n},"cmd":${JSON.stringify(cmd)},"args":${pack(args ?? {})}}`);
  }

  private send(m: Record<string, unknown>): void {
    this.sock?.send(JSON.stringify(m));
  }

  /** The connection is gone unless something is heard soon. */
  private expect(): void {
    if (this.silence !== undefined) return;
    const s = this.sock;
    this.silence = setTimeout(() => {
      this.silence = undefined;
      if (s && s === this.sock) this.lost(s);
    }, this.o.silentMs);
  }

  private heard(): void {
    clearTimeout(this.silence);
    this.silence = undefined;
    this.heardAt = Date.now();
  }

  private set(s: LinkState): void {
    if (this.state === s) return;
    this.state = s;
    for (const f of [...this.states]) f(s);
  }

  private connect(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    const s = this.o.open();
    this.sock = s;
    s.binaryType = "arraybuffer";
    // What an older socket still says is not heard.
    s.onmessage = (e) => s === this.sock && this.take(e.data);
    s.onclose = () => s === this.sock && this.lost(s);
    this.expect();
  }

  private lost(s: Socket): void {
    const was = this.up;
    this.sock = null;
    this.up = false;
    clearTimeout(this.silence);
    this.silence = undefined;
    s.onopen = s.onmessage = s.onclose = null;
    s.close();
    const calls = [...this.calls.values()];
    this.calls.clear();
    const streams = [...this.streams];
    this.streams.clear();
    for (const [k, f] of this.follows) {
      f.id = null;
      if (f.no && was) this.giveUp(k, f);
    }
    this.set("off");
    for (const c of calls) c.no(new Unsure(c.cmd));
    // The Mac ended these with the connection: say so, as it would have.
    for (const [c, { cmd, next }] of streams) {
      if (cmd === "pty_attach") this.onStream(c, { index: next, message: { exit: true } });
      this.onStream(c, { index: cmd === "pty_attach" ? next + 1 : next, end: true });
    }
    const wait = this.o.retryMs[Math.min(this.tries++, this.o.retryMs.length - 1)];
    this.retry = setTimeout(() => this.connect(), was ? 0 : wait);
    // A socket that never opened does not say why. Was this phone removed?
    if (!was) {
      this.o.paired().then((yes) => {
        if (yes || this.up) return;
        clearTimeout(this.retry);
        this.sock = null;
        this.set("out");
        for (const w of this.waiting.splice(0)) {
          clearTimeout(w.timer);
          w.no(new Offline());
        }
        for (const f of this.follows.values()) {
          clearTimeout(f.timer);
          f.no?.(new Offline());
        }
        this.follows.clear();
      }, () => {});
    }
  }

  private take(data: unknown): void {
    this.heard();
    if (data instanceof ArrayBuffer) {
      const v = new DataView(data);
      return this.streamed(v.getUint32(0), v.getUint32(4), data.slice(8));
    }
    const m = JSON.parse(String(data)) as { t: string; n: number; v: unknown; event: string; payload: unknown; c: number; i: number; m: unknown; pages?: number };
    switch (m.t) {
      case "hello":
        this.pages = m.pages ?? 0;
        return this.greeted();
      case "ok":
      case "err": {
        const c = this.calls.get(m.n);
        this.calls.delete(m.n);
        return m.t === "ok" ? c?.ok(m.v) : c?.no(m.v);
      }
      case "event":
        return this.onEvent(m.event, m.payload);
      case "chan": {
        if (m.c < WIRE) return this.streamed(m.c, m.i, m.m);
        const f = [...this.follows.values()].find((f) => f.wire === m.c);
        return f && this.line(f, m.i, m.m);
      }
      case "end":
        // A chat's ends when its relay went, which its last line said, or
        // when this attachment was let go.
        for (const [k, f] of this.follows) {
          if (f.wire !== m.c) continue;
          this.follows.delete(k);
          this.onStream(f.chan, { index: f.base + m.i, end: true });
        }
        if (m.c >= WIRE) return;
        this.streams.delete(m.c);
        return this.onStream(m.c, { index: m.i, end: true });
    }
  }

  private streamed(c: number, index: number, message: unknown): void {
    const s = this.streams.get(c);
    if (!s) return;
    s.next = Math.max(s.next, index + 1);
    this.onStream(c, { index, message });
  }

  private greeted(): void {
    this.up = true;
    this.tries = 0;
    if (!this.looks) this.send({ t: "look", on: false });
    for (const [k, f] of this.follows) this.attach(k, f);
    for (const w of this.waiting.splice(0)) {
      clearTimeout(w.timer);
      this.put(w.cmd, w.args, w.ok, w.no);
    }
    // Last, so what a listener sends goes after what was waiting.
    this.set("on");
  }

  // ---- chats, followed across connections ----

  private follow(args: Record<string, unknown>): Promise<number> {
    const [chan] = channels(args);
    const k = ++this.follown;
    return new Promise((ok, no) => {
      if (this.state === "out") return no(new Offline());
      const f: Follow = { args, chan, wire: 0, id: null, last: typeof args.after === "number" ? args.after : null, started: undefined, base: 0, seen: 0, dropped: false, ok, no };
      this.follows.set(k, f);
      if (this.up) this.attach(k, f);
      else this.giveUp(k, f);
    });
  }

  /** Fail the page's chat_attach as any command, unless a connection comes. */
  private giveUp(k: number, f: Follow): void {
    f.timer = setTimeout(() => {
      this.follows.delete(k);
      f.no?.(new Offline());
    }, this.o.waitMs);
  }

  private attach(k: number, f: Follow): void {
    clearTimeout(f.timer);
    f.base = f.seen;
    f.wire = ++this.wires;
    const args = JSON.parse(pack(f.args).replace(`"__CHANNEL__:${f.chan}"`, `"__CHANNEL__:${f.wire}"`)) as object;
    this.put("chat_attach", { ...args, after: f.last }, (id) => {
      if (f.dropped) return void this.ask("chat_detach", { id }).catch(() => {});
      f.id = Number(id);
      f.ok?.(k);
      f.ok = f.no = null;
    }, (e) => {
      // The connection went: greeted() follows it again.
      if (e instanceof Unsure || f.dropped) return;
      this.follows.delete(k);
      if (f.no) return f.no(e);
      // It was followed before, and its relay is not there now.
      this.onStream(f.chan, { index: f.seen, message: { op: "relay_gone" } });
      this.onStream(f.chan, { index: f.seen + 1, end: true });
    });
  }

  private line(f: Follow, i: number, m: unknown): void {
    if (f.dropped) return;
    const lines = (Array.isArray(m) ? m : [m]) as { op?: string; started?: unknown; next_seq?: unknown; event?: { seq?: unknown } }[];
    for (const l of lines) {
      if (l?.op === "hello") {
        // Another relay counts its lines from 0, so "after" asked it for the
        // wrong ones. The chat itself starts over at such a hello; ask again
        // for all of them.
        if (f.started !== undefined && l.started !== f.started && f.last !== null) {
          const [k] = [...this.follows].find(([, x]) => x === f)!;
          f.last = null;
          f.started = l.started;
          return this.again(k, f);
        }
        f.started = l.started;
        // Followed from now on: "now" is this line, not wherever the chat is
        // when the connection is back.
        const next = l.next_seq;
        if (typeof next === "number" && f.last !== null && f.last >= next) f.last = next > 0 ? next - 1 : null;
      }
      if (typeof l?.event?.seq === "number") f.last = l.event.seq;
    }
    f.seen = Math.max(f.seen, f.base + i + 1);
    this.onStream(f.chan, { index: f.base + i, message: m });
  }

  /** Follow the same chat from its start, in place of this attachment. */
  private again(k: number, f: Follow): void {
    const next: Follow = { ...f, id: null };
    f.dropped = true;
    if (f.id !== null) void this.ask("chat_detach", { id: f.id }).catch(() => {});
    f.ok = f.no = null;
    this.follows.set(k, next);
    this.attach(k, next);
  }

  private unfollow(k: number): Promise<unknown> {
    const f = this.follows.get(k);
    if (!f) return Promise.resolve(null);
    f.dropped = true;
    this.follows.delete(k);
    // With no connection the Mac has ended it already, and it ends it when
    // the connection goes before it answered.
    if (f.id === null || !this.up) return Promise.resolve(null);
    return this.ask("chat_detach", { id: f.id }).catch((e: unknown) => {
      if (!(e instanceof Unsure)) throw e;
      return null;
    });
  }
}

// ---- the page ----

type Internals = {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  transformCallback(fn?: (v: unknown) => void, once?: boolean): number;
  unregisterCallback(id: number): void;
  runCallback(id: number, v: unknown): void;
  convertFileSrc(path: string): string;
  metadata: { currentWindow: { label: string }; currentWebview: { windowLabel: string; label: string } };
};

/** What @tauri-apps/api looks for on the page, over `link`. */
export function tauri(link: PhoneLink): { internals: Internals; unregisterListener: (event: string, id: number) => void } {
  const calls = new Map<number, (v: unknown) => void>();
  const listeners = new Map<number, { event: string; handler: number }>();
  let n = 0;
  const run = (id: number, v: unknown) => calls.get(id)?.(v);
  const tell = (event: string, payload: unknown) => {
    for (const [id, l] of [...listeners]) if (l.event === event) run(l.handler, { event, id, payload });
  };
  const unregisterListener = (_event: string, id: number) => {
    const l = listeners.get(id);
    if (l) calls.delete(l.handler);
    listeners.delete(id);
  };
  link.onEvent = tell;
  link.onStream = run;
  const internals: Internals = {
    async invoke(cmd, args) {
      if (Object.hasOwn(link.here, cmd)) return link.here[cmd](args ?? {});
      if (!cmd.startsWith("plugin:")) return link.call(cmd, args);
      // The Mac sends every event a phone may hear, and the page picks.
      if (cmd === "plugin:event|listen") {
        listeners.set(++n, { event: String(args!.event), handler: Number(args!.handler) });
        return n;
      }
      if (cmd === "plugin:event|unlisten") unregisterListener(String(args!.event), Number(args!.eventId));
      if (cmd === "plugin:event|emit") tell(String(args!.event), args!.payload);
      // The rest are about the Mac's window, which a phone has none of.
      return null;
    },
    transformCallback(fn, once = false) {
      const id = ++n;
      calls.set(id, (v) => {
        if (once) calls.delete(id);
        fn?.(v);
      });
      return id;
    },
    unregisterCallback: (id) => void calls.delete(id),
    runCallback: run,
    // A file on the Mac has no address here.
    convertFileSrc: () => "",
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
  };
  return { internals, unregisterListener };
}

/** Put the link under @tauri-apps/api and connect. Run it before any module
 *  that calls the app. */
export function install(): PhoneLink {
  const link = new PhoneLink({
    open: () => new WebSocket(`wss://${location.host}/ws`) as unknown as Socket,
    paired: async () => ((await (await fetch("/api/me", { cache: "no-store" })).json()) as { paired: boolean }).paired,
  });
  const t = tauri(link);
  Object.assign(window, {
    __TAURI_INTERNALS__: t.internals,
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: t.unregisterListener },
  });
  const shows = () => document.visibilityState === "visible";
  document.addEventListener("visibilitychange", () => link.look(shows()));
  window.addEventListener("online", () => link.poke());
  // A phone that changed networks is told nothing: its old connection just
  // goes quiet.
  setInterval(() => shows() && link.state === "on" && link.poke(), 20_000);
  link.look(shows());
  link.start();
  return link;
}
