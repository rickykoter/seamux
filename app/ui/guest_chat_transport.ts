// A shared chat's transport on the guest page (plan chat-share): the chat's
// own code (chat.ts and its modules) runs here as in the app, its calls going
// over the share's WebSocket instead of Tauri.
//
// Up: chat-attach {after, ref} for the chat's stream, chat-detach, and
// chat-op {cmd, args, ref} for a command. Down: chat-attached {ref, id |
// error}, chat {id, line} (the relay's lines, raw stripped by the server),
// and chat-ok {ref, result} / chat-refused {ref, why}. The server decides
// what a guest may run (share/chat.rs); what it refuses rejects here with
// the reason, which the chat shows as it shows any failed command.
import type { ChatTransport, Heard } from "./chat_transport";

type Pending = { ok: (v: unknown) => void; no: (e: Error) => void };

/** The commands that only make sense in the app and never go up: the
 *  chat's reset of the app's attachments, and its hub topics' reads. */
const LOCAL: Record<string, unknown> = { chat_reset: null, views_frame: null };

export class GuestChatTransport implements ChatTransport {
  readonly kind = "guest" as const;
  private nextRef = 1;
  private waiting = new Map<number, Pending>();
  /** The attach a ref asked for, until chat-attached answers it. */
  private attaching = new Map<number, { onLine: (m: unknown) => void; ok: (id: number) => void; no: (e: Error) => void }>();
  /** Whose lines `chat {id}` carries: the newest attach only. */
  private live: { id: number; onLine: (m: unknown) => void } | null = null;
  /** The ref of the newest attach asked for: an older one's answer never
   *  goes live. */
  private newest = 0;

  /** `send` puts a message on the share's socket (false when it is not
   *  open); `pageKey` is this guest's key to the share's pages. */
  constructor(
    private send: (msg: object) => boolean,
    private pageKey: () => string,
  ) {}

  /** A message from the share for the chat: true when it was one. */
  take(msg: { t?: unknown } & Record<string, unknown>): boolean {
    const ref = Number(msg.ref);
    switch (msg.t) {
      case "chat": {
        if (this.live && Number(msg.id) === this.live.id) this.live.onLine(msg.line);
        return true;
      }
      case "chat-attached": {
        const a = this.attaching.get(ref);
        this.attaching.delete(ref);
        if (!a) return true;
        if (typeof msg.error === "string") a.no(new Error(msg.error));
        else {
          const id = Number(msg.id);
          if (ref === this.newest) this.live = { id, onLine: a.onLine };
          a.ok(id);
        }
        return true;
      }
      case "chat-ok":
      case "chat-refused": {
        const p = this.waiting.get(ref);
        this.waiting.delete(ref);
        if (p) msg.t === "chat-ok" ? p.ok(msg.result ?? null) : p.no(new Error(String(msg.why ?? "The host's chat refused it")));
        return true;
      }
    }
    return false;
  }

  /** The socket closed: every call still waiting fails, and the chat
   *  hears its relay is gone. */
  closed(): void {
    const gone = new Error("The connection to the shared chat closed");
    for (const p of this.waiting.values()) p.no(gone);
    for (const a of this.attaching.values()) a.no(gone);
    this.waiting.clear();
    this.attaching.clear();
    this.live?.onLine({ op: "relay_gone" });
    this.live = null;
  }

  call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    if (cmd in LOCAL) return Promise.resolve(LOCAL[cmd] as T);
    if (cmd === "chat_detach") {
      // Only the attach it names: a stale one's detach leaves the newest.
      const id = Number(args.id);
      if (this.live?.id === id) this.live = null;
      this.send({ t: "chat-detach", id });
      return Promise.resolve(null as T);
    }
    const ref = this.nextRef++;
    return new Promise<T>((ok, no) => {
      this.waiting.set(ref, { ok: ok as (v: unknown) => void, no });
      if (!this.send({ t: "chat-op", ref, cmd, args })) {
        this.waiting.delete(ref);
        no(new Error("The connection to the shared chat is closed"));
      }
    });
  }

  stream<T>(cmd: string, args: Record<string, unknown>, _key: string, onLine: (m: unknown) => void): Promise<T> {
    if (cmd !== "chat_attach") return Promise.reject(new Error("Only the host can do that in a shared chat."));
    const ref = this.nextRef++;
    this.newest = ref;
    return new Promise<T>((ok, no) => {
      this.attaching.set(ref, { onLine, ok: ok as (id: number) => void, no });
      if (!this.send({ t: "chat-attach", ref, after: args.after ?? null })) {
        this.attaching.delete(ref);
        no(new Error("The connection to the shared chat is closed"));
      }
    });
  }

  /** No hub reaches a guest: cards read again when they are drawn. */
  listen<T>(_topic: string, _fn: (e: Heard<T>) => void): Promise<() => void> {
    return Promise.resolve(() => {});
  }

  /** The app's regattavisual pages, from the share's own visual route. */
  assetUrl(path: string, scheme: string): string {
    if (scheme !== "regattavisual") return "";
    const p = path.split("/").map(encodeURIComponent).join("/");
    return `/chat/${encodeURIComponent(this.pageKey())}/visual/${p}`;
  }

  /** A link in the chat: a web link opens in a tab of its own; anything
   *  on the host's machine (a file, a Dock page) has nowhere to open here. */
  follow(href: string): Promise<void> {
    if (/^https?:\/\//i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
    return Promise.resolve();
  }

  /** A page of the host's: the guest reads the workspace's pages in the
   *  column beside the chat instead. */
  openPage(): Promise<void> {
    return Promise.reject(new Error("Open it from the pages beside the chat"));
  }

  /** A visual full size: its sandboxed page, in a tab of its own. */
  openVisual(url: string): boolean {
    // With noopener the new tab is not handed back, so there is nothing to
    // check: a blocked pop-up is the browser's to say.
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }

  /** Local host files cannot be previewed on a guest page. */
  openMedia(): Promise<void> {
    return Promise.resolve();
  }

  /** Guest pages use standard browser drag-and-drop events. */
  onDrop(): Promise<() => void> {
    return Promise.resolve(() => {});
  }
}
