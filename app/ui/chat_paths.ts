// Path-like text in a chat message, found with no DOM so chat_paths_probe.ts
// checks it under node. Only candidates that resolve on disk to a directory,
// image, or video become clickable chips (chat_refchip.ts asks the app).

export type PathCand = {
  /** Candidate passed to chat_resolve_paths. */
  raw: string;
  /** Exact slice of the message text to display. */
  label: string;
};

/** Image and video extensions the Sheet previews (matches wake_app::show_kind). */
export const MEDIA_EXT = /\.(?:png|jpe?g|gif|webp|svg|mp4|m4v|mov|webm)$/i;

/** A pure numeric ratio/date like "3/5" or "12/15/2026" is not a path. */
const NUMERIC_SLASH = /^\d+(?:\/\d+)+\/?$/;

// One pass over plain text for path candidates, after @ mentions:
// 1. Rooted/explicit paths: /foo/bar, ~/code/seamux, ./app/ui, ../docs/
// 2. Relative slash-containing paths: app/ui, docs/, out/demo.mp4
// 3. Bare media filenames: shot.png, demo.mp4, walk.webm
const PATH_RE = new RegExp(
  [
    // An @ mention, as the composer's finder writes it: any file, quoted when
    // its path has a space, with the lines it points at.
    String.raw`(?<![\w./~@+-])(@(?:"[^"\n]+"|(?:~?\/|\.{1,2}\/)?[\w.][\w@.+/-]*(?:#L\d+(?:-\d+)?)?))`,
    // Explicit prefix: ~/, ./, ../, or / followed by at least one path segment.
    String.raw`(?<![\w./~@+-])((?:~\/|\.{1,2}\/|\/)[\w@.+-]+(?:\/[\w@.+-]+)*\/?)`,
    // Relative path with a slash: either seg/seg... or seg/ (trailing slash dir).
    String.raw`(?<![\w./~@+-])([\w@+-][\w@.+-]*(?:\/[\w@.+-]+)+\/?|[\w@+-][\w@.+-]*\/)`,
    // Bare image or video filename without a slash.
    String.raw`(?<![\w./~@+-])([\w@+-][\w@.+-]*\.(?:png|jpe?g|gif|webp|svg|mp4|m4v|mov|webm))(?![\w.-])`,
  ].join("|"),
  "gi",
);

/** Strip trailing sentence punctuation that is not part of a path. */
function trimTrail(s: string): string {
  // Keep a single trailing slash (it marks a directory), strip trailing dots.
  return s.replace(/\.+$/, "");
}

/** `text` cut into plain runs and path candidates, in order. */
export function pathSplit(text: string): (string | PathCand)[] {
  const out: (string | PathCand)[] = [];
  let last = 0;
  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index!;
    const before = text.slice(0, start);
    // Skip URLs (https://host/path) and email-like prefixes.
    if (/:\/\/$/.test(before) || /https?:\/\/[^\s]*$/i.test(before)) continue;
    const raw0 = m[0];
    const label = trimTrail(raw0);
    if (!label || NUMERIC_SLASH.test(label)) continue;
    // Skip single-character bare slash or dot-only tokens.
    if (label === "/" || label === "./" || label === "../" || label === "~/") continue;
    // If the token immediately follows a word/colon without a separator (e.g. "foo:bar/baz"),
    // skip unless it starts with / or ~/.
    if (start > 0 && /[:=]/.test(text[start - 1]) && !label.startsWith("/") && !label.startsWith("~/")) continue;
    if (start > last) out.push(text.slice(last, start));
    out.push({ raw: label, label });
    last = start + label.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Whether an inline `<code>` span is a single path candidate (which may
 *  contain spaces when explicitly rooted with /, ~/, ./ or ../). */
export function codePathCandidate(code: string): string | null {
  const s = code.trim();
  if (!s || s.length > 512 || /[\r\n\0]/.test(s)) return null;
  // Reject shell pipelines, redirections, variables, or URLs.
  if (/[|;&><$`]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null;
  if (NUMERIC_SLASH.test(s)) return null;
  if (s === "/" || s === "./" || s === "../" || s === "~/") return null;
  if (/^(?:~\/|\.{1,2}\/|\/).+/.test(s)) return s;
  if (/\s/.test(s)) return null;
  if (s.includes("/") && !s.startsWith("-")) return s;
  if (MEDIA_EXT.test(s)) return s;
  return null;
}
