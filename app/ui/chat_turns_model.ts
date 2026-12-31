// a chat pane's turn extras as pure state: a turn's snapshots from its checkpoint
// events, the diff card's picker and the diffs it reads. chat_turns.ts draws
// them; chat_turns_probe.ts tests this module.

import type { Ev } from "./chat_model";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A turn's snapshots, as its checkpoint events said them. `after` is ""
 *  when claude died in the turn: the card then compares with the worktree. */
export type Snap = { turn: string; sentId: string; before: string; after: string; error: string };

export function snapOf(evs: Ev[]): Snap {
  const s: Snap = { turn: "", sentId: "", before: "", after: "", error: "" };
  for (const e of evs) {
    s.turn ||= str(e.turn);
    s.sentId ||= str(e.sent_id);
    if (str(e.phase) === "before") s.before = str(e.commit);
    if (str(e.phase) === "after") s.after = str(e.commit);
    if (e.error) s.error ||= str(e.error);
  }
  return s;
}

/** What a snapshot failure says on the card: nothing outside git (a chat
 *  in a plain folder has no diff to show), else the error. */
export function snapNote(s: Snap): string {
  if (s.before) return "";
  if (!s.error || /not a git repository/i.test(s.error)) return "";
  return `No snapshot of this turn: ${s.error}`;
}

export type Scope = "turn" | "uncommitted" | "branch" | "commit";

/** The picker's scopes, in its order. */
export const SCOPES: { id: Scope; label: string; title: string }[] = [
  { id: "turn", label: "This turn", title: "What this turn changed" },
  { id: "uncommitted", label: "Uncommitted", title: "Everything not committed yet, against HEAD" },
  { id: "branch", label: "Branch", title: "The branch since it left main" },
  { id: "commit", label: "Commit", title: "One commit" },
];

/** chat_diff's arguments for a card, or null when it cannot ask (no
 *  folder, no snapshot, a commit scope with no commit picked). */
export function diffArgs(cwd: string, s: Snap, scope: Scope, commit: string, session = ""): Record<string, unknown> | null {
  if (!cwd || !s.before) return null;
  // The session and turn let the answer say whether the turn was reverted.
  if (scope === "turn") return { cwd, scope, before: s.before, after: s.after || null, commit: null, session: session || null, turn: session ? s.turn : null };
  if (scope === "commit") return commit ? { cwd, scope, before: null, after: null, commit } : null;
  return { cwd, scope, before: null, after: null, commit: null };
}

export type FileStat = { path: string; from?: string; add: number; del: number; binary: boolean };
export type Commit = { sha: string; subject: string };
/** chat_diff's answer. */
export type DiffAnswer = { base: string; head: string; files: FileStat[]; patch: string; cut: boolean; commits: Commit[]; reverted?: boolean };

/** A card's files in a line: "3 files · +12 −4". */
export function statLine(files: FileStat[]): string {
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  return `${files.length} file${files.length === 1 ? "" : "s"} · +${add} −${del}`;
}

/** The lookout review's title for a card's scope. */
export function reviewTitle(scope: Scope, s: Snap, commit: Commit | undefined): string {
  if (scope === "commit" && commit) return `Commit ${commit.sha.slice(0, 8)}: ${commit.subject}`.slice(0, 120);
  if (scope === "turn") {
    // A turn's key starts with when it started, in ms.
    const ms = Number(s.turn.split("-")[0]);
    return ms > 0 ? `Chat turn, ${new Date(ms).toLocaleString()}` : "Chat turn";
  }
  return scope === "uncommitted" ? "Uncommitted changes" : "This branch";
}

/** A line of a file's diff, with its numbers in the old file (o) and the
 *  new one (n) where it has them. */
export type PatchLine = { t: "hunk" | "ctx" | "add" | "del" | "meta"; s: string; o?: number; n?: number };
/** One file's part of a unified diff. */
export type FilePatch = { path: string; from: string; binary: boolean; lines: PatchLine[] };

/** A name git quoted (one with a tab, a quote, a backslash or a control
 *  character, even with core.quotePath off): its C escapes undone. */
export function unquote(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      bytes.push(...enc.encode(ch));
      continue;
    }
    const n = body[++i];
    const oct = /^[0-7]{3}/.exec(body.slice(i));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 2;
    } else bytes.push(({ t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11 } as Record<string, number>)[n] ?? n.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A "diff --git" line's two names, either of them quoted or not. */
const HEAD = /^diff --git (?:"a\/((?:[^"\\]|\\.)*)"|a\/(.*?)) (?:"b\/((?:[^"\\]|\\.)*)"|b\/(.*))$/;

function headNames(line: string): [string, string] | null {
  if (!line.startsWith("diff --git ")) return null;
  // Both unquoted and the same (any change but a rename): split in the
  // middle, so a name holding " b/" stays whole.
  const rest = line.slice("diff --git ".length);
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.startsWith("a/") && rest.slice(half + 1).startsWith("b/") && rest.slice(2, half) === rest.slice(half + 3)) {
    const n = rest.slice(2, half);
    return [n, n];
  }
  const m = HEAD.exec(line);
  if (!m) return null;
  return [m[1] !== undefined ? unquote(`"${m[1]}"`) : m[2], m[3] !== undefined ? unquote(`"${m[3]}"`) : m[4]];
}

/** A unified diff (git diff's) split by file. */
export function parsePatch(patch: string): FilePatch[] {
  const out: FilePatch[] = [];
  let cur: FilePatch | null = null;
  let inHunk = false;
  let o = 0;
  let n = 0;
  for (const line of patch.replace(/\r\n?/g, "\n").split("\n")) {
    const m = headNames(line);
    if (m) {
      cur = { path: m[1], from: m[0] === m[1] ? "" : m[0], binary: false, lines: [] };
      out.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) {
      inHunk = true;
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      o = h ? Number(h[1]) : 0;
      n = h ? Number(h[2]) : 0;
      cur.lines.push({ t: "hunk", s: line });
    } else if (!inHunk) {
      // The header: names, modes, index lines. Only a binary marker counts.
      if (/^Binary files .* differ$/.test(line)) cur.binary = true;
      const to = /^\+\+\+ (?:b\/(.*)|"b\/(.*)")$/.exec(line);
      // A rename says both names whole, quoted or not.
      const rn = /^rename (from|to) (.*)$/.exec(line);
      if (rn) {
        if (rn[1] === "to") cur.path = unquote(rn[2]);
        else cur.from = unquote(rn[2]);
      }
      // git ends this line with a tab when the name has a space.
      if (to) cur.path = to[1] !== undefined ? to[1].replace(/\t$/, "") : unquote(`"${to[2]}"`);
    } else if (line.startsWith("+")) cur.lines.push({ t: "add", s: line.slice(1), n: n++ });
    else if (line.startsWith("-")) cur.lines.push({ t: "del", s: line.slice(1), o: o++ });
    else if (line.startsWith(" ")) cur.lines.push({ t: "ctx", s: line.slice(1), o: o++, n: n++ });
    else if (line.startsWith("\\")) cur.lines.push({ t: "meta", s: line });
  }
  return out;
}

/** The most lines of one file a card draws; the rest are in lookout. */
export const FILE_LINES = 400;

// ---- comments on diff lines, and the chips that carry them ----

/** A comment on lines of a file's diff: the new file's line numbers when
 *  the lines have them, else the old file's (removed lines). */
export type Comment = { path: string; side: "new" | "old"; from: number; to: number; lines: PatchLine[]; text: string };

/** What waits in the composer to go with the next message. */
export type Chip =
  | { id: string; k: "comment"; c: Comment }
  | { id: string; k: "revert"; files: string[]; removed: string[]; undone: boolean }
  | { id: string; k: "ref"; r: Ref }
  | { id: string; k: "video"; path: string; name: string; size: number; duration_s?: number; width?: number; height?: number };

/** An @ menu entry, as chat_refs gives it: text is the line that tells
 *  Claude how to read it. */
export type Ref = { kind: "plan" | "review" | "chart" | "pr" | "session" | "notion" | "drive" | "slack" | "artifact" | "github"; id: string; title: string; detail: string; text: string; url?: string };

/** Lines i..j of a file's diff (either order) as a comment's range, or
 *  null when they hold no code line (a hunk header alone). */
export function commentOn(path: string, lines: PatchLine[], i: number, j: number, text: string): Comment | null {
  const pick = lines.slice(Math.min(i, j), Math.max(i, j) + 1).filter((l) => l.t === "add" || l.t === "del" || l.t === "ctx");
  if (!pick.length) return null;
  const news = pick.map((l) => l.n).filter((x): x is number => typeof x === "number");
  const olds = pick.map((l) => l.o).filter((x): x is number => typeof x === "number");
  const side = news.length ? "new" : "old";
  const nums = side === "new" ? news : olds;
  return { path, side, from: Math.min(...nums), to: Math.max(...nums), lines: pick, text: text.trim() };
}

/** A range as people write it: "12" or "12–14", and "old" for removed
 *  lines. */
export function rangeText(c: Comment): string {
  const r = c.from === c.to ? `${c.from}` : `${c.from}–${c.to}`;
  return c.side === "old" ? `${r} (old)` : r;
}

function durationText(s?: number): string {
  if (!s || !Number.isFinite(s) || s <= 0) return "";
  const total = Math.round(s);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

/** A chip's words in the composer. */
export function chipLabel(ch: Chip): string {
  if (ch.k === "comment") return `${ch.c.path}:${rangeText(ch.c)}`;
  if (ch.k === "ref") return `@${REF_KINDS[ch.r.kind] ?? ch.r.kind} ${ch.r.title}`;
  if (ch.k === "video") {
    const dur = durationText(ch.duration_s);
    return dur ? `${ch.name} · ${dur} · ${sizeText(ch.size)}` : `${ch.name} · ${sizeText(ch.size)}`;
  }
  // Its files by name, two at most, so the chip says what was reverted.
  const names = ch.files.map((f) => f.split("/").pop() || f);
  const shown = names.length <= 2 ? names.join(", ") : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
  return `${ch.undone ? "Undid revert of" : "Reverted"} ${shown}`;
}

/** The text the chips add before the person's message: each comment's
 *  path, lines, the selected lines and the comment, then a revert's
 *  files. Plain text, which Claude reads. Empty without chips. */
export function chipBlock(chips: Chip[]): string {
  const parts: string[] = [];
  const comments = chips.filter((c): c is Extract<Chip, { k: "comment" }> => c.k === "comment");
  if (comments.length) {
    parts.push(comments.length === 1 ? "A comment on the changes:" : `${comments.length} comments on the changes:`);
    for (const { c } of comments) {
      const fence = "`".repeat(Math.max(3, ...c.lines.map((l) => Math.max(0, ...(l.s.match(/`+/g) ?? []).map((r) => r.length + 1)))));
      const mark = (l: PatchLine) => (l.t === "add" ? "+" : l.t === "del" ? "-" : " ");
      parts.push(`${c.path} line${c.from === c.to ? "" : "s"} ${rangeText(c)}:\n${fence}\n${c.lines.map((l) => mark(l) + l.s).join("\n")}\n${fence}\n${c.text}`);
    }
  }
  const refs = chips.filter((c): c is Extract<Chip, { k: "ref" }> => c.k === "ref");
  if (refs.length) parts.push(refs.map((c) => c.r.text).join("\n"));
  const videos = chips.filter((c): c is Extract<Chip, { k: "video" }> => c.k === "video");
  if (videos.length) {
    parts.push(
      videos
        .map((v) => {
          const meta = [durationText(v.duration_s), v.width && v.height ? `${v.width}x${v.height}` : "", sizeText(v.size)].filter(Boolean).join(", ");
          return meta ? `Attached video: ${v.path} (${meta})` : `Attached video: ${v.path}`;
        })
        .join("\n"),
    );
  }
  for (const r of chips) {
    if (r.k !== "revert") continue;
    const list = r.files.join(", ");
    parts.push(
      r.undone
        ? `I undid my revert: these files are as your turn left them again: ${list}.`
        : `I reverted your changes to these files, which are back as they were before that turn (the conversation itself is not rewound): ${list}.` +
            (r.removed.length ? ` The files your turn created are gone: ${r.removed.join(", ")}.` : ""),
    );
  }
  return parts.join("\n\n");
}

// ---- charts the person named, and their news ----

/** chartroom news --json, as chat_chart_news gives it. */
export type ChartNews = { total: number; charts: { id: string; title: string; count: number }[]; text?: string };

/** The Send to Claude chip's line: how much is new, and on which charts.
 *  Empty when nothing is. */
export function chartNewsLine(n: ChartNews | null): string {
  if (!n || !n.total || !n.charts.length) return "";
  const what = `${n.total} new from you in the studio`;
  const names = n.charts.map((c) => c.title || c.id);
  if (names.length === 1) return `${what}: ${names[0]}`;
  if (names.length === 2) return `${what}: ${names[0]} and ${names[1]}`;
  return `${what}: ${names[0]} and ${names.length - 1} other charts`;
}

/** The message as sent: the chips' block, then what the person wrote. */
export function withChips(chips: Chip[], text: string): string {
  const b = chipBlock(chips);
  return b ? (text.trim() ? `${b}\n\n${text}` : b) : text;
}

// ---- steer, the stash, images and effort (increment 4) ----

/** What Cmd+Enter does: steer the running turn, or send as Enter does. */
export function steerKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }, running: boolean): "steer" | "send" | null {
  if (e.isComposing || e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return null;
  return running ? "steer" : "send";
}

/** Cmd+S (Ctrl+S): stash the draft, or list the stash. */
export function stashKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }): boolean {
  return !e.isComposing && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s";
}

/** A stashed draft, newest first in the list. */
export type Stashed = { text: string; at: number };
/** The most drafts the stash keeps. */
export const STASH_MAX = 20;
export const STASH_KEY = "regatta.chat.stash";

/** The stash with `text` on top: the same draft once, at most STASH_MAX. */
export function stashPush(list: Stashed[], text: string, at: number): Stashed[] {
  if (!text.trim()) return list;
  return [{ text, at }, ...list.filter((s) => s.text !== text)].slice(0, STASH_MAX);
}

/** The stash read back from storage: anything else is an empty stash. */
export function stashRead(raw: string | null): Stashed[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((s) => s && typeof s.text === "string" && typeof s.at === "number").slice(0, STASH_MAX) : [];
  } catch {
    return [];
  }
}

/** A stashed draft's line in the list: its first line, and how long ago. */
export function stashLabel(s: Stashed, now: number): { text: string; age: string } {
  const first = s.text.trim().split("\n")[0];
  const text = first.length > 70 ? `${first.slice(0, 69)}…` : first;
  const m = Math.max(0, Math.round((now - s.at) / 60000));
  const age = m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 60 * 24 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  return { text, age };
}

/** The image types, size and count the relay takes (chat::turns). */
export const IMAGE_TYPES = ["image/gif", "image/jpeg", "image/png", "image/webp"];
export const IMAGE_MAX = 5 * 1024 * 1024;
export const IMAGES_MAX = 20;

/** Why an image cannot go, or "" when it can, `have` being how many wait. */
export function imageWhyNot(type: string, size: number, have: number): string {
  if (type.startsWith("video/")) return "Video files aren't supported yet — attach PNG, JPEG, GIF or WebP images";
  if (!IMAGE_TYPES.includes(type)) return `${type || "That file"} is not an image Claude takes: PNG, JPEG, GIF or WebP`;
  if (size > IMAGE_MAX) return `${sizeText(size)}: an image is at most 5 MB`;
  if (size === 0) return "That image is empty";
  if (have >= IMAGES_MAX) return `At most ${IMAGES_MAX} images go with one message`;
  return "";
}

/** Whether a paste event in the desktop app should read the native pasteboard
 *  via clip_read (files, images, or an empty text payload like a macOS TIFF
 *  screenshot) rather than letting the textarea paste plain text natively. */
export function pasteNeedsClip(types: readonly string[], items: readonly { kind: string; type: string }[], hasPlainText: boolean): boolean {
  if (types.includes("Files")) return true;
  if (items.some((i) => i.kind === "file" || i.type.startsWith("image/"))) return true;
  return !hasPlainText;
}

/** Whether clip_read should prefer PNG/TIFF image data over plain text when
 *  both exist on the pasteboard: true for Copy Image from browsers/Slack,
 *  false for spreadsheet cells (tab-separated text or HTML tables). */
export function pastePrefersImage(plainText: string, htmlText: string): boolean {
  if (plainText.includes("\t")) return false;
  if (/<table\b/i.test(htmlText)) return false;
  return true;
}

/** A size as people read it. */
export function sizeText(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** What a sent message's images say under it. */
export function imagesLine(images: { name?: string; size: number }[]): string {
  if (!images.length) return "";
  const names = images.map((i) => i.name || "image");
  return images.length === 1 ? `With ${names[0]}` : `With ${images.length} images: ${names.join(", ")}`;
}

/** The effort levels, and their words on the pill. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export function effortName(e: string): string {
  return e === "xhigh" ? "Extra high effort" : e ? `${e[0].toUpperCase()}${e.slice(1)} effort` : "Default effort";
}

// ---- the suggestion, the @ menu and the usage chip (increment 5) ----

/** What a key does to claude's suggested next prompt: take it into the box
 *  (Tab or the right arrow, on an empty box) or drop it (Escape). */
export function suggestKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }, boxEmpty: boolean, shown: boolean): "take" | "drop" | null {
  if (!shown || !boxEmpty || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return null;
  if (e.key === "Tab" || e.key === "ArrowRight") return "take";
  if (e.key === "Escape") return "drop";
  return null;
}

/** The kinds' names in the menu and on chips. */
export const REF_KINDS: Record<string, string> = { plan: "plan", review: "review", chart: "chart", pr: "PR", session: "session", notion: "Notion", drive: "Drive", slack: "Slack", artifact: "artifact", github: "GitHub" };

/** The @ word the caret is in: "@" at the start or after a space, then no
 *  space up to the caret. Its start and what follows the @, or null. */
export function atQuery(value: string, caret: number): { from: number; q: string } | null {
  const before = value.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return null;
  const q = before.slice(at + 1);
  return /\s/.test(q) ? null : { from: at, q };
}

/** The most rows the @ menu shows. */
export const REFS_SHOWN = 8;

/** The entries a query matches: each word of it in the kind, id or title
 *  (case aside); an entry whose title or id starts with the query first. */
export function refMatches(refs: Ref[], q: string): Ref[] {
  const words = q.toLowerCase().split(/[\s/]+/).filter(Boolean);
  const hay = (r: Ref) => `${REF_KINDS[r.kind] ?? r.kind} ${r.id} ${r.title}`.toLowerCase();
  const lq = q.toLowerCase();
  const lead = (r: Ref) => (lq && (r.title.toLowerCase().startsWith(lq) || r.id.toLowerCase().startsWith(lq)) ? 0 : 1);
  return refs
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => words.every((w) => hay(r).includes(w)))
    .sort((a, b) => lead(a.r) - lead(b.r) || a.i - b.i)
    .map((x) => x.r)
    .slice(0, REFS_SHOWN);
}

/** The box after a pick: the @ word gone, one space where it was after
 *  text (so typing goes on), and the caret there. */
export function dropAt(value: string, from: number, caret: number): { value: string; caret: number } {
  const head = value.slice(0, from).replace(/\s+$/, "");
  const tail = value.slice(caret).replace(/^\s+/, "");
  const lead = head ? `${head} ` : "";
  return { value: lead + tail, caret: lead.length };
}

/** The five-hour window: its used percent (0-100) and reset (s). */
export type Usage = { pct: number; resets: number };

/** The five-hour window from a rate_limit event's info, or null. */
export function usageOfEvent(info: unknown): Usage | null {
  const w = (info as { unifiedWindows?: { five_hour?: { utilization?: unknown; resetsAt?: unknown } } } | null)?.unifiedWindows?.five_hour;
  if (!w || typeof w.utilization !== "number" || typeof w.resetsAt !== "number") return null;
  return { pct: w.utilization * 100, resets: w.resetsAt };
}

/** The five-hour window from chat_usage (crew's limits.json), or null. */
export function usageOfLimits(v: unknown): Usage | null {
  const w = v as { used_percentage?: unknown; resets_at?: unknown } | null;
  if (!w || typeof w.used_percentage !== "number" || typeof w.resets_at !== "number") return null;
  return { pct: w.used_percentage, resets: w.resets_at };
}

/** At this share the chip turns amber. */
export const USAGE_WARN = 80;

/** The pie's reading: the percent used (kept within 0-100) and the time to
 *  the reset ("2h 10m"), or null once the reset has passed (the window
 *  started over and nothing newer is known). */
export function usageParts(u: Usage, nowS: number): { pct: number; left: string } | null {
  const secs = Math.round(u.resets - nowS);
  if (secs <= 0) return null;
  const mins = Math.max(1, Math.ceil(secs / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return { pct: Math.min(100, Math.max(0, Math.round(u.pct))), left: h ? `${h}h ${m}m` : `${m}m` };
}

// ---- visual replies (seamux chat-visual's show tool) ----

/** The show tool, as a tool_use block names it. */
export const VISUAL_TOOL = "mcp__regatta_visual__show";
/** The most characters of HTML one visual takes (HTML_MAX in visual.rs). */
export const VISUAL_MAX = 512_000;
/** A visual's frame is kept between these heights, in pixels. */
export const VISUAL_MIN_H = 80;
export const VISUAL_MAX_H = 2000;
/** The height before the visual says its own (and when it asks for none). */
export const VISUAL_DEFAULT_H = 320;

/** A show call as the card draws it: "drawing" until claude has the
 *  tool's answer, "refused" when the tool or the page turned it down. */
export type Visual = { html: string; title: string; height: number; state: "drawing" | "shown" | "refused"; why: string };

/** A height kept between VISUAL_MIN_H and VISUAL_MAX_H; anything that is
 *  not a number gets the default. */
export function clampHeight(h: unknown): number {
  if (typeof h !== "number" || !Number.isFinite(h)) return VISUAL_DEFAULT_H;
  return Math.round(Math.min(VISUAL_MAX_H, Math.max(VISUAL_MIN_H, h)));
}

/** The visual a tool call is, or null for any other tool. */
export function visualOf(t: { name: string; input: Record<string, unknown>; result: { text: string; error: boolean } | null }): Visual | null {
  if (t.name !== VISUAL_TOOL) return null;
  const html = str(t.input.html);
  const title = str(t.input.title).trim().slice(0, 120) || "Visual";
  const height = clampHeight(t.input.height);
  const v: Visual = { html, title, height, state: "drawing", why: "" };
  // The page refuses what the tool would: a replayed or forged call is
  // checked here too, before anything is drawn.
  if (!html.trim()) return { ...v, state: "refused", why: "The call carried no HTML." };
  // UTF-16 units are never fewer than characters: count only a long one.
  if (html.length > VISUAL_MAX && [...html].length > VISUAL_MAX) return { ...v, html: "", state: "refused", why: `The HTML is over ${VISUAL_MAX.toLocaleString("en-US")} characters, so it is not drawn.` };
  if (t.result?.error) return { ...v, state: "refused", why: t.result.text.trim() || "The tool refused it." };
  return t.result ? { ...v, state: "shown" } : v;
}

/** A title as a path segment, so the Sheet's tab for a visual is named:
 *  lower case, words joined by "-", at most 48 characters. */
export function visualSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "visual";
}

// ---- subagent tabs ----

const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const AGENT_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** The page of the subagent an Agent (or Task) call started, as crew
 *  serves it (/agent/<session>/<task id>), or "" while the chat has no
 *  session or no task names this call. `tasks` maps task ids to the tool
 *  calls that started them (the chat model's Chat.tasks). */
export function agentPath(session: string, tasks: Record<string, string>, t: { name: string; id: string }): string {
  if ((t.name !== "Agent" && t.name !== "Task") || !t.id || !SESSION_ID.test(session)) return "";
  const tid = Object.keys(tasks).find((k) => tasks[k] === t.id) ?? "";
  if (!tid || tid.length > 128 || !AGENT_ID.test(tid)) return "";
  return `/agent/${session}/${tid}`;
}

/** Whether a visual's frame said the app no longer keeps its page. */
export function visualGone(data: unknown): boolean {
  const d = data as { regattaVisual?: unknown; gone?: unknown } | null;
  return !!d && typeof d === "object" && d.regattaVisual === 1 && d.gone === true;
}

/** The height a visual's frame posted ({regattaVisual: 1, h}), clamped, or
 *  null for any other message. */
export function visualHeight(data: unknown): number | null {
  const d = data as { regattaVisual?: unknown; h?: unknown } | null;
  if (!d || typeof d !== "object" || d.regattaVisual !== 1 || typeof d.h !== "number") return null;
  return clampHeight(d.h);
}
