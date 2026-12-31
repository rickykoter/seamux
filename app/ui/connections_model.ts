// What the Connections page says and offers for each connection
// (connections.ts), from the app's connections_state and notion_state. A pure
// module: connections_probe.ts runs it in Node.

/** One entry of `connections_state` (crates/seamux-app/src/connections.rs). */
export type Conn = { id: string; on: boolean; value: string; missing: string };

/** `good` works, `ask` needs something from the person, `bad` is broken. */
export type Tone = "good" | "ask" | "bad" | "quiet";
/** How a connection stands: its state, as the list says it, and the rest. */
export type Words = { state: string; tone: Tone; rest: string };

/** A setting that is typed: the field's label, its example and a hint. */
export type Field = { label: string; example: string; hint: string; blank: string };

export type Kind = { id: string; name: string; about: string; field?: Field; on: (value: string) => string };

export const TICKETS: Kind[] = [
  {
    id: "jira",
    name: "Jira",
    about: "Keys like WEB-123 link to their tickets on the board and in chats.",
    field: {
      label: "Jira address",
      example: "yourco.atlassian.net",
      hint: "Paste any link from your Jira.",
      blank: "Type your Jira address first.",
    },
    on: (v) => v,
  },
  {
    id: "shortcut",
    name: "Shortcut",
    about: "Ids like sc-1234 link to their stories on the board and in chats.",
    field: {
      label: "Shortcut workspace",
      example: "yourco",
      hint: "Paste any link from Shortcut, or type the yourco in app.shortcut.com/yourco.",
      blank: "Type your Shortcut workspace first.",
    },
    on: (v) => v,
  },
  { id: "github_issues", name: "GitHub issues", about: "#123 links to the issue in its repo.", on: () => "" },
  { id: "beads", name: "Beads", about: "Branches and new workspaces show their beads, in repos that use them.", on: () => "" },
];

export function words(k: Kind, c: Conn): Words {
  if (!c.on) return { state: "Off", tone: "quiet", rest: "" };
  if (c.missing === "bd") return { state: "Needs the bd command", tone: "ask", rest: "Beads is skipped until it is installed." };
  return { state: "On", tone: "good", rest: k.on(c.value) };
}

/** Said to a screen reader once a change is saved. */
export function saved(k: Kind, c: Conn): string {
  return `${k.name} is ${c.on ? "on" : "off"}.`;
}

/** Notion's setup, the pages regatta made there, and what the last check
 *  found wrong: "", "signed-out", "missing" (the page new ones go under), or
 *  words (voyage_notion_app.rs). */
export type Notion = { setup: Setup | null; error: string; pages: Page[] };
export type Setup = { parent_id: string; parent_title: string; parent_url: string; contents: string[]; account: string; checked_at: string | null };
/** A voyage's page in Notion. */
export type Page = { slug: string; title: string; url: string; keep_sync: boolean; synced_at: string | null; sync_error: string; gone: boolean };
/** A page found in Notion. */
export type Hit = { id: string; title: string; url: string; kind: string; edited: string };

/** What of a voyage can go, in the app's order (crew_store::places::CONTENTS). */
export const CONTENTS: [string, string][] = [
  ["plans", "Plans and progress"],
  ["decisions", "Decisions"],
  ["pull_requests", "Pull requests"],
  ["reviews", "Reviews and proof links"],
];

export const untitled = (t: string): string => t.trim() || "Untitled page";

/** The voyages whose sync a problem holds up, in words, or "". */
function wait(pages: Page[]): string {
  const n = pages.filter((p) => p.keep_sync && !p.gone).length;
  return n === 0 ? "" : ` ${n === 1 ? "1 voyage waits" : `${n} voyages wait`}. Nothing is lost.`;
}

/** `ago` says how long since a time, in words. */
export function notionWords(n: Notion, ago: (iso: string) => string): Words {
  if (n.error === "signed-out") return { state: "Not signed in", tone: "ask", rest: `Claude isn't signed in to Notion. Sign in on claude.ai, then come back.${wait(n.pages)}` };
  if (n.error === "missing" && n.setup) return { state: "Page not found", tone: "bad", rest: `Notion can't open ${untitled(n.setup.parent_title)}. It was moved, deleted or closed to you.${wait(n.pages)}` };
  if (n.error) return { state: "Couldn't check", tone: "ask", rest: n.error };
  if (!n.setup) return { state: "Off", tone: "quiet", rest: "Voyages can each keep a page in Notion, for teammates who work there." };
  const when = n.setup.checked_at ? ago(n.setup.checked_at) : "";
  return { state: "Ready", tone: "good", rest: when ? `Checked ${when}` : "" };
}

/** What Notion's side shows: the setup, or the one fix for what is wrong. */
export function notionShows(n: Notion): "setup" | "sign-in" | "pick" {
  return n.error === "signed-out" ? "sign-in" : n.error === "missing" && n.setup ? "pick" : "setup";
}

/** A line on one of the pages regatta made. */
export function pageWords(p: Page, ago: (iso: string) => string): { text: string; tone: Tone } {
  if (p.gone) return { text: "Gone from Notion, so its sync stopped", tone: "bad" };
  if (p.sync_error) return { text: `The last sync failed: ${p.sync_error}`, tone: "ask" };
  if (!p.keep_sync) return { text: "Keep in sync is off", tone: "quiet" };
  return { text: p.synced_at ? `Synced ${ago(p.synced_at)}` : "Not synced yet", tone: "quiet" };
}

/** A failed find or save, in words. */
export function notionError(why: string): string {
  if (why === "signed-out") return "Claude isn't signed in to Notion.";
  if (why === "missing") return "Notion can't open that page. It was moved, deleted or closed to you.";
  return why;
}

/** Whether Claude is signed in to a place only the chat's @ menu searches:
 *  "" is not looked at yet, "error" with `why` could not be. */
export type Searched = { is: "" | "in" | "out" | "down" | "error"; why?: string };

export function searchedWords(name: string, d: Searched): Words {
  if (d.is === "in") return { state: "Ready", tone: "good", rest: "Signed in through Claude" };
  if (d.is === "out") return { state: "Not signed in", tone: "quiet", rest: `To search it from chats, sign Claude in to ${name} on claude.ai, then come back.` };
  if (d.is === "down") return { state: "Didn't connect", tone: "ask", rest: `Claude couldn't reach ${name}. Check again in a moment, or run /mcp in a Claude session to see why.` };
  if (d.is === "error") return { state: "Couldn't check", tone: "ask", rest: d.why ?? "" };
  return { state: "Checking…", tone: "quiet", rest: "" };
}

/** How many connections need a look, and the heading's words for it. */
export function needs(all: Conn[], notion: Notion | null): number {
  return all.filter((c) => c.on && c.missing).length + (notion?.setup && notion.error ? 1 : 0);
}

export function headline(all: Conn[], notion: Notion | null): string {
  const n = needs(all, notion);
  return n === 0 ? "" : n === 1 ? "1 needs a look" : `${n} need a look`;
}
