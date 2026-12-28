// What each row of the Connections page says and offers (connections.ts),
// from the app's connections_state. A pure module: connections_probe.ts runs
// it in Node.

/** One entry of `connections_state` (crates/seamux-app/src/connections.rs). */
export type Conn = { id: string; on: boolean; value: string; missing: string };

/** What a row's button does: open its field, or save this value at once. */
export type Act = { label: string; does: "edit" } | { label: string; does: "check" } | { label: string; does: "set"; value: string };

export type Tone = "good" | "ask" | "quiet";
export type Words = { state: string; tone: Tone; rest: string };

/** A row whose setting is typed: the field's label, its example and a hint. */
export type Field = { label: string; example: string; hint: string; blank: string };

export type Kind = { id: string; name: string; field?: Field; on: (value: string) => string; off: string };

export const TICKETS: Kind[] = [
  {
    id: "jira",
    name: "Jira",
    field: {
      label: "Jira address",
      example: "yourco.atlassian.net",
      hint: "Paste any link from your Jira. Keys like WEB-123 then link to their tickets.",
      blank: "Type your Jira address first.",
    },
    on: (v) => v,
    off: "Add your address to link WEB-123.",
  },
  {
    id: "shortcut",
    name: "Shortcut",
    field: {
      label: "Shortcut workspace",
      example: "yourco",
      hint: "Paste any link from Shortcut, or type the yourco in app.shortcut.com/yourco.",
      blank: "Type your Shortcut workspace first.",
    },
    on: (v) => v,
    off: "Add your workspace to link sc-1234.",
  },
  { id: "github_issues", name: "GitHub issues", on: () => "#123 links to the issue", off: "Turn it on to link #123 to its issue." },
  { id: "beads", name: "Beads", on: () => "branches and new workspaces show their beads", off: "Turn it on to show a repo's beads." },
];

export function words(k: Kind, c: Conn): Words {
  if (!c.on) return { state: "Off", tone: "quiet", rest: k.off };
  if (c.missing === "bd") return { state: "Needs the bd command", tone: "ask", rest: "skipped until it is installed" };
  return { state: "On", tone: "good", rest: k.on(c.value) };
}

/** The row's own buttons, the likely one last. */
export function acts(k: Kind, c: Conn): Act[] {
  if (k.field) return [{ label: c.on ? "Edit" : "Set up", does: "edit" }];
  if (!c.on) return [{ label: "Turn on", does: "set", value: "true" }];
  const off: Act = { label: "Turn off", does: "set", value: "false" };
  return c.missing ? [off, { label: "Check again", does: "check" }] : [off];
}

/** How many rows need a look, and the heading's words for it. */
export function needs(all: Conn[]): number {
  return all.filter((c) => c.on && c.missing).length;
}

export function headline(all: Conn[]): string {
  const n = needs(all);
  return n === 0 ? "" : n === 1 ? "1 needs a look" : `${n} need a look`;
}

/** Said to a screen reader once a change is saved. */
export function saved(k: Kind, c: Conn): string {
  return `${k.name} is ${c.on ? "on" : "off"}.`;
}
