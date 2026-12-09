// What the host's share controls draw, from one ShareView (share_app.rs):
// the chip's label, the popover's status line, which join request the
// pane's banner shows, and the guest list's order. Pure, so share_probe.ts
// runs it under Node.

export type Level = "read-write" | "read-only";
export type Knock = { id: number; name: string; level: Level; waited_s: number };
export type Guest = { id: number; name: string; level: Level; typing: boolean };
export type Status = "off" | "starting" | "live" | "error";
/** A guest's whole prompt (plan multiplayer-prompts): waiting (queued or
 *  held), or finished (sent, dropped, failed). */
export type PromptState = "queued" | "held" | "sent" | "dropped" | "failed";
export type Prompt = { id: number; guest: number; name: string; text: string; state: PromptState; why: string; at: number };
export type ShareView = {
  status: Status;
  surface: string;
  message: string;
  url: string;
  linkRw: string;
  linkRo: string;
  expiresInS: number;
  knocks: Knock[];
  guests: Guest[];
  /** The host's switch: charts, pictures and recordings, evidence,
   *  scenarios and artifact links shown to guests. Off for each share. */
  extras: boolean;
  /** Guests' prompts: those waiting and the newest finished ones. */
  prompts: Prompt[];
  /** Why the prompt log isn't being written, if a write failed. */
  promptLogError: string;
  /** "live" when guests' prompts go through the pane's channel. */
  channel: "none" | "live";
  /** The guest holding the turn for raw keys, if one does. */
  turn: { id: number; name: string } | null;
};

export const OFF: ShareView = { status: "off", surface: "", message: "", url: "", linkRw: "", linkRo: "", expiresInS: 0, knocks: [], guests: [], extras: false, prompts: [], promptLogError: "", channel: "none", turn: null };

/** A view from the wire, with anything missing filled in. */
export function normalize(v: Partial<ShareView> | null | undefined): ShareView {
  const status: Status = v && ["off", "starting", "live", "error"].includes(v.status as string) ? (v.status as Status) : "off";
  return { ...OFF, ...(v ?? {}), status, knocks: v?.knocks ?? [], guests: v?.guests ?? [], extras: v?.extras === true, prompts: v?.prompts ?? [], promptLogError: v?.promptLogError ?? "", channel: v?.channel === "live" ? "live" : "none", turn: v?.turn ?? null };
}

/** Whether the share is running on `surface` (starting or live). */
export function sharedHere(v: ShareView, surface: string): boolean {
  return !!surface && v.surface === surface && (v.status === "starting" || v.status === "live");
}

/** Whether another pane holds the one share. */
export function sharedElsewhere(v: ShareView, surface: string): boolean {
  return !!v.surface && v.surface !== surface && (v.status === "starting" || v.status === "live");
}

/** The chip's text and hover title on `surface`. */
export function chip(v: ShareView, surface: string): { text: string; title: string; disabled: boolean } {
  if (sharedElsewhere(v, surface)) return { text: "Share", title: "Another pane is shared: stop that share first", disabled: true };
  if (sharedHere(v, surface)) return { text: "Sharing", title: "Links, guests, and Stop sharing", disabled: false };
  return { text: "Share", title: "Share this pane with people on other machines", disabled: false };
}

/** The LIVE pill's text on the shared pane, or "" anywhere else. */
export function pill(v: ShareView, surface: string): string {
  if (!sharedHere(v, surface)) return "";
  return v.status === "starting" ? "LIVE …" : `LIVE ${v.guests.length}`;
}

/** "11h 59m left", "4m left", "under a minute left". */
export function left(s: number): string {
  if (s < 60) return "under a minute left";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m left` : `${m}m left`;
}

/** The popover's status line on `surface`. */
export function statusLine(v: ShareView, surface: string): string {
  if (sharedElsewhere(v, surface)) return "Another pane is shared. Only one pane can be shared at a time.";
  switch (v.status) {
    case "starting":
      return "Starting a Cloudflare tunnel…";
    case "live":
      return `Live through Cloudflare · ${left(v.expiresInS)}`;
    case "error":
      return v.message || "The share stopped.";
    default:
      return "Not shared.";
  }
}

/** The join request the shared pane's banner shows: the one waiting
 *  longest (the lowest id). None off the shared pane. */
export function bannerKnock(v: ShareView, surface: string): Knock | null {
  if (!sharedHere(v, surface) || !v.knocks.length) return null;
  return v.knocks.reduce((a, b) => (b.id < a.id ? b : a));
}

/** Whether an answer to knock `id` would reach nobody: the request has gone
 *  (answered from a banner, timed out, or the guest left) since it was drawn. */
export function stale(v: ShareView, id: number): boolean {
  return !v.knocks.some((k) => k.id === id);
}

/** Guests as the popover lists them: read-write first (they can type into
 *  this pane), then by when they joined. Typing never reorders the list. */
export function ordered(guests: Guest[]): Guest[] {
  const rank = (g: Guest) => (g.level === "read-write" ? 0 : 1);
  return [...guests].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

/** A level as the host reads it. */
export function levelText(l: Level): string {
  return l === "read-write" ? "can type" : "watching";
}

/** The banner's line for a knock. */
export function knockText(k: Knock): string {
  return k.level === "read-write" ? `${k.name} wants to join and type in this pane` : `${k.name} wants to watch this pane`;
}

/** The switch for the pages behind it, as the popover draws it: its words,
 *  what a click does, and whether it shows at all (only on a live share). */
export function extrasSwitch(v: ShareView, surface: string): { show: boolean; on: boolean; label: string; title: string } {
  const on = v.extras;
  return {
    show: sharedHere(v, surface) && v.status === "live",
    on,
    label: "Show charts, pictures, evidence and scenarios",
    title: on
      ? "Guests see this workspace's charts, pictures and recordings, check evidence, full scenarios and artifact links. Click to hide them."
      : "Off: guests see the terminal, plan, reviews, Claude's question and the PR. Click to also show charts, pictures and recordings, evidence, full scenarios and artifact links.",
  };
}

// ------------------------------------------------------------ prompts
// Guests' whole prompts (plan multiplayer-prompts): the host sees each one
// waiting to reach this pane and can drop it, never edit it.

/** The prompts still waiting, in the order they will go. */
export function waiting(v: ShareView): Prompt[] {
  return v.prompts.filter((p) => p.state === "queued" || p.state === "held");
}

/** The count the chip shows on the shared pane: prompts waiting, or 0. */
export function chipCount(v: ShareView, surface: string): number {
  return sharedHere(v, surface) ? waiting(v).length : 0;
}

/** How many finished prompts the popover lists under the waiting ones. */
export const RECENT = 3;

/** The newest finished prompts, newest first. */
export function recent(v: ShareView): Prompt[] {
  return v.prompts.filter((p) => !(p.state === "queued" || p.state === "held")).slice(-RECENT).reverse();
}

/** Why a prompt is held, as the host reads it. */
export function heldText(why: string): string {
  switch (why) {
    case "asking":
      return "held: Claude is asking";
    case "host-typing":
      return "held: you're typing";
    case "not-claude":
      return "held: Claude isn't running";
    default:
      return why ? `held: ${why}` : "held";
  }
}

/** A prompt's first line, for a one-row list. */
export function firstLine(text: string): string {
  const line = text.split("\n")[0];
  return text.includes("\n") ? `${line} …` : line;
}

/** What a finished prompt's row says about it. */
export function doneText(p: Prompt): string {
  switch (p.state) {
    case "sent":
      return "sent";
    case "dropped":
      if (p.why === "host") return "you dropped it";
      if (p.why === "kicked") return "dropped: you removed them";
      if (p.why === "left") return "dropped: they left";
      return "dropped by its sender";
    case "failed":
      return "didn't send";
    default:
      return "";
  }
}

/** What the popover says about how guests' prompts reach Claude. */
export function deliveryNote(v: ShareView): string {
  return v.channel === "live" ? CHANNEL_NOTE : PASTE_NOTE;
}

export const CHANNEL_NOTE = "Guests' prompts reach Claude through a channel, tagged with their name, and run on your Claude plan.";

/** Whether the popover offers to restart the pane's Claude with a channel. */
export function canRestart(v: ShareView): boolean {
  return v.status === "live" && v.channel !== "live";
}

/** What the host reads before the restart. */
/** The popover's line about the turn for raw keys, or "" when nobody holds it. */
export function turnText(v: ShareView): string {
  return v.turn ? `${v.turn.name} has the keys` : "";
}

export const RESTART_ASK =
  "Claude exits and resumes this conversation with a channel, so guests' prompts stop being pasted. Claude Code shows a development-channels warning in the terminal: pick \"I am using this for local development\". Until the channel answers, prompts are still pasted.";

export const PASTE_NOTE = "Guests' prompts are pasted into this terminal as \"[Name] …\" and run on your Claude plan.";
