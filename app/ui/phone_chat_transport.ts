// The phone's chat transport (plan phone-access): the app's own chat code,
// its calls going over the phone's link. The person is at their phone, so
// what the app opens on the Mac (a page in the Dock, a file in Finder) opens
// here, or says why it can't.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ChatTransport } from "./chat_transport";
import { route } from "./linkroute";
import { pages, pageUrl, titleOf } from "./phone_pages";
import { say } from "./tuck";

/** The app's commands fail with words; the link's own failures are Errors. */
const inWords = (e: unknown): never => {
  throw e instanceof Error ? e.message : e;
};

const LOCAL = /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i;
const MEDIA = /\.(png|jpe?g|gif|webp|svg|mp4|m4v|mov|webm)$/i;
/** A chart room, as `chartroom open` prints its address. */
const ROOM = /^\/room\/[0-9a-f]{12}\//;

export const phoneTransport: ChatTransport = {
  kind: "phone",
  // The chat asks for a clean slate when its page loads. Here the board
  // follows chats too, and a new connection starts clean.
  call: <T>(cmd: string, args?: Record<string, unknown>) => (cmd === "chat_reset" ? Promise.resolve(null as T) : invoke<T>(cmd, args).catch(inWords)),
  stream: <T>(cmd: string, args: Record<string, unknown>, key: string, onLine: (m: unknown) => void) =>
    invoke<T>(cmd, { ...args, [key]: new Channel<unknown>(onLine) }).catch(inWords),
  listen: (topic, fn) => listen(topic, fn),
  assetUrl: (path, scheme) => (scheme === "regattavisual" ? pageUrl(`/visual/${encodeURIComponent(path)}`) : ""),
  async follow(href) {
    if (href.startsWith("file://")) {
      const path = decodeURIComponent(new URL(href).pathname);
      if (MEDIA.test(path)) return this.openMedia(path, /\.(mp4|m4v|mov|webm)$/i.test(path) ? "video" : "image").catch((e: unknown) => say(`It did not open: ${String(e)}`, undefined, true));
      return say("That opens on your Mac only.");
    }
    if (!LOCAL.test(href)) {
      if (/^https?:\/\//i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
      else say("That opens on your Mac only.");
      return;
    }
    const u = new URL(href), at = await invoke<{ origin: string | null }>("intent_server").catch(() => null);
    // One of regatta's pages, or something else that runs on the Mac.
    if (ROOM.test(u.pathname) || route(href, at?.origin ?? null) === "page") return this.openPage(u.pathname + u.search + u.hash, titleOf(u.pathname));
    say("That address is your Mac's own. Open it there.");
  },
  async openPage(path, title) {
    pages.open({ kind: "page", path, title });
  },
  openVisual(url, title) {
    if (!pages.origin || !url.startsWith(`${pages.origin}/`)) return false;
    pages.open({ kind: "visual", path: url.slice(pages.origin.length), title });
    return true;
  },
  async openMedia(path) {
    const m = await invoke<{ kind: "image" | "video"; title: string; token: string }>("link_media", { path }).catch(inWords);
    pages.open({ kind: m.kind, path: `/media/${m.token}`, title: m.title });
  },
  onDrop: () => Promise.resolve(() => {}),
};
