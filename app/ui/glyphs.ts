// Vendor glyphs for a pane that isn't plain Claude: the Dock tab's mark in
// place of its state dot. Custom line marks (not vendor logos), 10×10, drawn
// in currentColor so the tab's state colour still shows. crew/board/render.js
// keeps the same paths for the board's pane rows.

export type Vendor = "claude" | "openai" | "opencode" | "google" | "router" | "agent";

export const GLYPH: Record<Vendor, string> = {
  claude: "M5 1v8M1 5h8M2.2 2.2l5.6 5.6M7.8 2.2 2.2 7.8",
  openai: "M5 1 8.5 3v4L5 9 1.5 7V3Z",
  opencode: "M3 1.5H1.5v7H3M7 1.5h1.5v7H7",
  google: "M5 1C5.4 3.6 6.4 4.6 9 5 6.4 5.4 5.4 6.4 5 9 4.6 6.4 3.6 5.4 1 5 3.6 4.6 4.6 3.6 5 1Z",
  router: "M1 5h3M4 5l4.5-3M4 5l4.5 3M7 1.6l1.5.4-.4 1.5M7 8.4l1.5-.4-.4-1.5",
  agent: "M5 1.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7Z",
};

/** The outlined warning mark an ungated pane wears beside its name. */
export const UNGATED = "M5 1.2 9 8.6H1ZM5 4v2.2M5 7.4v.1";

/** Which glyph a pane wears, or null for plain Claude (it keeps the dot).
 *  A profile is a router; OpenCode's model prefix names its provider. */
export function vendorOf(agent: string | null, model?: string | null, profile?: string | null): Vendor | null {
  if (profile) return "router";
  const a = agent || "claude";
  if (a === "claude") return null;
  if (a === "agy") return "google";
  if (a === "opencode") {
    const m = (model || "").toLowerCase();
    if (m.startsWith("openai/")) return "openai";
    if (m.startsWith("google/")) return "google";
    if (m.startsWith("anthropic/")) return "claude";
    return "opencode";
  }
  return "agent";
}

/** The tooltip's vendor part: " · model · profile name (slots) · ungated". */
export function vendorTip(model?: string | null, profile?: string | null, slots?: string | null, ungated?: boolean): string {
  return (model ? ` · ${model}` : "") + (profile ? ` · profile ${profile}${slots ? ` (${slots})` : ""}` : "") +
    (ungated ? " · ungated: runs without the plan gate's hooks" : "");
}

/** An inline SVG for a glyph path, sized by CSS. */
export function glyphSvg(path: string, cls: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", path);
  svg.append(p);
  return svg;
}
