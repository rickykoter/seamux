// How the chat's modules reach the chat (plan chat-share): every call, event
// stream, hub topic, asset URL and link goes through the transport set here.
// The app's (chat_transport_app.ts, Tauri and the Sheet) is set by main.ts
// before anything else loads; a shared chat's guest page sets its own
// (guest_chat_transport.ts), over the share WebSocket, before it mounts the
// chat, and a paired phone its own (phone_chat_transport.ts). So the same chat code runs in both places, and this module imports
// neither Tauri nor the app: the guest page's bundle never loads them. No
// chat module imports @tauri-apps, panelinks or sheet (chat_transport_probe.ts
// holds them to it).

/** A hub topic's message, shaped as Tauri's events are. */
export type Heard<T> = { payload: T };

/** A native OS file drag-and-drop event over the app window (CSS pixels). */
export type DropEvent =
  | { type: "enter"; x: number; y: number; paths: string[] }
  | { type: "over"; x: number; y: number }
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

export interface ChatTransport {
  /** Who runs the chat: the app, the person's own phone (phone access), or a
   *  share's guest page. */
  readonly kind: "app" | "phone" | "guest" | "none";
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
  /** A link in a message was clicked. */
  follow(href: string, e?: MouseEvent): Promise<void>;
  /** Show a served page (/review/<id>, a plan) as the person's pick. */
  openPage(path: string, title: string): Promise<void>;
  /** Show a kept visual's page full size: false when there is nowhere to. */
  openVisual(url: string, title: string): boolean;
  /** Preview a local image or video in the Sheet (Shift/⌘ reveals in Finder). */
  openMedia(path: string, kind: "image" | "video", e?: MouseEvent): Promise<void>;
  /** Listen for native OS file drag-and-drop events over the window. */
  onDrop(fn: (ev: DropEvent) => void): Promise<() => void>;
}

/** Before a transport is set: nothing reaches a chat. */
const none: ChatTransport = {
  kind: "none",
  call: (cmd) => Promise.reject(new Error(`no chat transport for ${cmd}`)),
  stream: (cmd) => Promise.reject(new Error(`no chat transport for ${cmd}`)),
  listen: () => Promise.resolve(() => {}),
  assetUrl: () => "",
  follow: () => Promise.resolve(),
  openPage: () => Promise.resolve(),
  openVisual: () => false,
  openMedia: () => Promise.resolve(),
  onDrop: () => Promise.resolve(() => {}),
};

let now: ChatTransport = none;

/** Use `t` for every chat call from here on. */
export function setTransport(t: ChatTransport): void {
  now = t;
}

export function transport(): ChatTransport {
  return now;
}

/** The person's own chat, in the app or on their phone: everything the app
 *  can do is theirs. What only the Mac's window has (its clipboard) asks for
 *  the kind "app". */
export function own(): boolean {
  return now.kind === "app" || now.kind === "phone";
}

// The calls the chat modules make, named as Tauri's and the app's are, so a
// call site reads as it did.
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

export function follow(href: string, e?: MouseEvent): Promise<void> {
  return now.follow(href, e);
}

export function openPage(path: string, title: string): Promise<void> {
  return now.openPage(path, title);
}

export function openVisual(url: string, title: string): boolean {
  return now.openVisual(url, title);
}

export function openMedia(path: string, kind: "image" | "video", e?: MouseEvent): Promise<void> {
  return now.openMedia(path, kind, e);
}

export function onDrop(fn: (ev: DropEvent) => void): Promise<() => void> {
  return now.onDrop(fn);
}
