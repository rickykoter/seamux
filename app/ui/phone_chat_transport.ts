// The phone's chat transport (plan phone-access): the app's own chat code,
// its calls going over the phone's link. The person is at their phone, so
// what the app opens on the Mac (a page in the Dock, a file in Finder) opens
// here, or says why it can't.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ChatTransport } from "./chat_transport";
import { say } from "./tuck";

/** The app's commands fail with words; the link's own failures are Errors. */
const inWords = (e: unknown): never => {
  throw e instanceof Error ? e.message : e;
};

const LOCAL = /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i;

export const phoneTransport: ChatTransport = {
  kind: "phone",
  // The chat asks for a clean slate when its page loads. Here the board
  // follows chats too, and a new connection starts clean.
  call: <T>(cmd: string, args?: Record<string, unknown>) => (cmd === "chat_reset" ? Promise.resolve(null as T) : invoke<T>(cmd, args).catch(inWords)),
  stream: <T>(cmd: string, args: Record<string, unknown>, key: string, onLine: (m: unknown) => void) =>
    invoke<T>(cmd, { ...args, [key]: new Channel<unknown>(onLine) }).catch(inWords),
  listen: (topic, fn) => listen(topic, fn),
  assetUrl: () => "",
  async follow(href) {
    if (LOCAL.test(href)) say("That address is your Mac's own. Open it there.");
    else if (/^https?:\/\//i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
    else say("That opens on your Mac only.");
  },
  async openPage() {
    say("This page isn't on the phone yet. Open it on your Mac.");
  },
  openVisual: () => false,
  async openMedia() {
    say("This file isn't on the phone yet. Open it on your Mac.");
  },
  onDrop: () => Promise.resolve(() => {}),
};
