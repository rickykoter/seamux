// How the chat's modules reach the chat (plan chat-share): every call, event
// stream, hub topic and asset URL goes through the transport set here. The
// app's is Tauri's, the default. A shared chat's guest page sets its own,
// over the share WebSocket, before it mounts the chat, so the same chat code
// runs in both places. No other chat module imports @tauri-apps
// (chat_transport_probe.ts holds them to it).
import { Channel, convertFileSrc as tauriSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

/** A hub topic's message, shaped as Tauri's events are. */
export type Heard<T> = { payload: T };

export interface ChatTransport {
  /** Who runs the chat: the app, or a share's guest page. */
  readonly kind: "app" | "guest";
  /** One command and its answer. A command the transport refuses rejects,
   *  with why, as a failed command does. */
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  /** A command that streams lines back: `onLine` hears each one, and the
   *  stream travels in `args[key]` (Tauri's Channel). Answers the command's
   *  own answer. */
  stream<T>(cmd: string, args: Record<string, unknown>, key: string, onLine: (m: unknown) => void): Promise<T>;
  /** Hear a hub topic until the answered function is called. */
  listen<T>(topic: string, fn: (e: Heard<T>) => void): Promise<() => void>;
  /** The URL of `path` on the app's custom `scheme` (regattavisual). */
  assetUrl(path: string, scheme: string): string;
}

const tauri: ChatTransport = {
  kind: "app",
  call: (cmd, args) => tauriInvoke(cmd, args),
  stream: (cmd, args, key, onLine) => tauriInvoke(cmd, { ...args, [key]: new Channel<unknown>(onLine) }),
  listen: (topic, fn) => tauriListen(topic, fn),
  assetUrl: (path, scheme) => tauriSrc(path, scheme),
};

let now: ChatTransport = tauri;

/** Use `t` for every chat call from here on. The guest page calls it once,
 *  before anything else of the chat's loads. */
export function setTransport(t: ChatTransport): void {
  now = t;
}

export function transport(): ChatTransport {
  return now;
}

// The calls the chat modules make, named as Tauri's are, so a call site
// reads as it did.
export function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return now.call<T>(cmd, args);
}

export function stream<T = unknown>(cmd: string, args: Record<string, unknown>, key: string, onLine: (m: unknown) => void): Promise<T> {
  return now.stream<T>(cmd, args, key, onLine);
}

export function listen<T = unknown>(topic: string, fn: (e: Heard<T>) => void): Promise<() => void> {
  return now.listen<T>(topic, fn);
}

export function convertFileSrc(path: string, scheme: string): string {
  return now.assetUrl(path, scheme);
}
