// The app's chat transport (plan chat-share): Tauri for calls, streams, hub
// topics and the regattavisual scheme, and the Sheet for links and pages.
// main.ts imports this first, so it is set before any chat module runs its
// first call. The guest page never loads it.
import { Channel, convertFileSrc as tauriSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { follow as followLink, openPage as openSheetPage } from "./panelinks";
import { linkSheet } from "./sheet";
import { setTransport, type ChatTransport, type DropEvent } from "./chat_transport";

export const appTransport: ChatTransport = {
  kind: "app",
  call: (cmd, args) => tauriInvoke(cmd, args),
  stream: (cmd, args, key, onLine) => tauriInvoke(cmd, { ...args, [key]: new Channel<unknown>(onLine) }),
  listen: (topic, fn) => tauriListen(topic, fn),
  assetUrl: (path, scheme) => tauriSrc(path, scheme),
  follow: (href, e) => followLink(href, null, e),
  openPage: (path, title) => openSheetPage(path, title),
  openVisual: (url, title) => {
    const to = linkSheet({});
    if (!to) return false;
    // Sandboxed as the card's frame is: scripts, nothing else.
    to.sheet.openWeb(url, to.place, title, "allow-scripts");
    return true;
  },
  openMedia: async (path, _kind, e) => {
    if (e?.shiftKey || e?.metaKey) {
      await tauriInvoke("open_in_finder", { path });
      return;
    }
    const m = await tauriInvoke<{ kind: "image" | "video"; title: string; token: string }>("link_media", { path });
    const url = tauriSrc(m.token, "linkmedia");
    const to = linkSheet({}, { file: path });
    if (!to) {
      await tauriInvoke("open_in_finder", { path });
      return;
    }
    to.sheet.show({ kind: m.kind, title: m.title, data: url }, { kind: "file", path }, to.place);
  },
  onDrop: (fn) =>
    getCurrentWebview().onDragDropEvent((ev) => {
      const p = ev.payload;
      const dpr = devicePixelRatio || 1;
      let mapped: DropEvent;
      if (p.type === "enter") mapped = { type: "enter", x: p.position.x / dpr, y: p.position.y / dpr, paths: p.paths };
      else if (p.type === "over") mapped = { type: "over", x: p.position.x / dpr, y: p.position.y / dpr };
      else if (p.type === "drop") mapped = { type: "drop", x: p.position.x / dpr, y: p.position.y / dpr, paths: p.paths };
      else mapped = { type: "leave" };
      fn(mapped);
    }),
};

setTransport(appTransport);
