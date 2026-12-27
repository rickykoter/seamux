// The chat's file finder as pure state: what an @ word asks for, how a pick
// is written in the message, what the menu lists and in which order. No DOM,
// so chat_files_probe.ts checks it under node; the menu is chat_files.ts.
import type { Ref } from "./chat_turns_model";

/** Where @ searches: this chat's worktree, then every repo, then the Mac. */
export type Scope = "worktree" | "repos" | "mac";
export const FILE_SCOPES: { id: Scope; name: string; title: string }[] = [
  { id: "worktree", name: "This worktree", title: "Files in this chat's worktree" },
  { id: "repos", name: "All repos", title: "Every repo in your code folder, and each open worktree" },
  { id: "mac", name: "This Mac", title: "All repos, and files anywhere in your home folder" },
];

/** The next scope out, back to the worktree after the last. */
export function wider(s: Scope): Scope {
  const i = FILE_SCOPES.findIndex((x) => x.id === s);
  return FILE_SCOPES[(i + 1) % FILE_SCOPES.length].id;
}

/** One file or folder, as chat_files answers it: `at` marks the matched
 *  characters of `path`, and `insert` is the path a message carries. */
export type FileHit = {
  abs: string; path: string; insert: string; kind: "file" | "dir"; at: number[];
  status?: string; ignored?: boolean; why?: "picked" | "claude"; repo?: string;
};
export type FileAnswer = { hits: FileHit[]; total: number; files?: number; repos?: number; dir?: string; cut?: boolean; note?: string };

/** The lines a pick points at. */
export type Lines = { from: number; to: number };

/** An @ word as a search and the lines after it: "chat.ts:12-40" (or
 *  "#L12-40", as Claude Code writes them) asks for chat.ts. A colon with no
 *  number yet is on its way to one. */
export function wordOf(q: string): { q: string; lines: Lines | null } {
  const m = /^(.*?)(?::|#L?)(\d+)?(?:-L?(\d+)?)?$/i.exec(q);
  if (!m || !m[1]) return { q, lines: null };
  const from = Number(m[2] ?? 0);
  if (!from) return { q: m[1], lines: null };
  const to = Number(m[3] ?? 0);
  return { q: m[1], lines: { from: Math.min(from, to || from), to: Math.max(from, to || from) } };
}

/** Whether an @ word is a path to follow, which chat_files lists as typed. */
export function isPath(q: string): boolean {
  return /^(?:~|\.\.)$|^(?:~|\.{1,2})?\//.test(q);
}

/** A pick as the message carries it, which Claude Code reads as the file:
 *  quoted when the path has a space, or anything else but the plain letters
 *  and marks that both Claude Code and chat_paths.ts read bare. */
export function mention(insert: string, lines: Lines | null): string {
  const at = lines ? `#L${lines.from}${lines.to > lines.from ? `-${lines.to}` : ""}` : "";
  return /^(?:~?\/|\.{1,2}\/)?[\w.](?:[\w@.+/-]*[\w/])?$/.test(insert) ? `@${insert}${at}` : `@"${insert}${at}"`;
}

/** The box after a pick: the @ word replaced by `put` and one space, the
 *  caret after it. The rest of a path the caret was inside goes too. With
 *  `more`, another @ is ready for the next pick. */
export function putAt(value: string, from: number, caret: number, put: string, more = false): { value: string; caret: number } {
  const after = value.slice(caret);
  const rest = /^\S*/.exec(after)![0];
  const tail = after.slice(/[./]/.test(rest) ? rest.length : 0);
  const head = `${value.slice(0, from)}${put} ${more ? "@" : ""}`;
  return { value: head + (more && tail && !/^\s/.test(tail) ? ` ${tail}` : more ? tail : tail.replace(/^ /, "")), caret: head.length };
}

/** The box with the @ word opened to folder `insert` (ends in a slash). A
 *  path with a space cannot be typed on, so null: it is picked instead. */
export function intoDir(value: string, from: number, caret: number, insert: string): { value: string; caret: number } | null {
  if (/\s/.test(insert)) return null;
  const head = `${value.slice(0, from)}@${insert}`;
  return { value: head + value.slice(caret), caret: head.length };
}

// ---- what the menu lists ----

export type Row = { k: "file"; f: FileHit } | { k: "ref"; r: Ref };
export type Section = { title: string; rows: Row[]; more: number };

/** The most rows: files alone, files with refs below them (fewer for a bare
 *  @, so the plans and PRs show without scrolling far), and refs. */
export const FILES_BARE = 6;
export const FILES_ALONE = 40;
export const FILES_WITH = 10;
export const REFS_WITH = 5;

/** Whether `q` names a ref outright: its kind, or how its id or title starts. */
function names(r: Ref, q: string): boolean {
  const l = q.toLowerCase();
  return l.length > 1 && [r.kind, r.id, r.title, r.title.replace(/^#/, "")].some((w) => w.toLowerCase().startsWith(l));
}

/** The menu's sections for `q`: files, then `matching`, the plans, PRs and
 *  the rest that match it. They come first when one is named outright and no file's own name
 *  starts that way. Files found only by looking wider say so. */
export function sections(q: string, scope: Scope, files: FileAnswer | null, matching: Ref[], widened: boolean): Section[] {
  const found = isPath(q) || (scope !== "worktree" && q) ? [] : matching.slice(0, q ? REFS_WITH : undefined);
  const hits = files?.hits ?? [];
  const shown = hits.slice(0, !found.length ? FILES_ALONE : q ? FILES_WITH : FILES_BARE);
  const title = files?.dir ? files.dir : widened ? "Not in this worktree. In your other repos" : q ? "Files" : "Recent and changed files";
  const f: Section = { title, rows: shown.map((x) => ({ k: "file", f: x })), more: Math.max(0, (q ? files?.total ?? 0 : 0) - shown.length) };
  const r: Section = { title: "Plans, reviews, charts, PRs, sessions", rows: found.map((x) => ({ k: "ref", r: x })), more: 0 };
  const l = q.toLowerCase();
  const own = hits.some((h) => h.path.slice(h.path.lastIndexOf("/") + 1).toLowerCase().startsWith(l));
  const first = !!q && !own && found.some((x) => names(x, q));
  return (first ? [r, f] : [f, r]).filter((s) => s.rows.length);
}

/** `path` as its name and its folder, each cut into runs that matched and
 *  runs that did not. */
export type Run = { s: string; hit: boolean };
export function runs(path: string, at: number[]): { name: Run[]; dir: Run[] } {
  const cut = path.lastIndexOf("/") + 1;
  const on = new Set(at);
  const of = (from: number, to: number) => {
    const out: Run[] = [];
    for (let i = from; i < to; i++) {
      const hit = on.has(i);
      const last = out[out.length - 1];
      if (last && last.hit === hit) last.s += path[i];
      else out.push({ s: path[i], hit });
    }
    return out;
  };
  return { name: of(cut, path.length), dir: of(0, Math.max(0, cut - 1)) };
}

/** What kind of file a name is, for its icon. */
export function fileIcon(name: string, kind: "file" | "dir"): "dir" | "code" | "doc" | "data" | "image" | "file" {
  if (kind === "dir") return "dir";
  const e = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "";
  if (/^(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|rb|java|kt|swift|c|h|cc|cpp|hpp|m|mm|cs|php|sh|bash|zsh|lua|scala|ex|exs|sql|css|scss|less|html|vue|svelte)$/.test(e)) return "code";
  if (/^(?:md|mdx|txt|rst|pdf|docx?|pages|rtf)$/.test(e)) return "doc";
  if (/^(?:json|jsonl|ya?ml|toml|lock|csv|tsv|xml|ini|env|plist|xlsx?)$/.test(e)) return "data";
  if (/^(?:png|jpe?g|gif|webp|svg|heic|ico|icns|mp4|mov|webm)$/.test(e)) return "image";
  return "file";
}

/** What a badge says of a file: git's letter in words. */
export const STATUS: Record<string, string> = { M: "Changed", A: "New", R: "Renamed", C: "Copied", U: "In conflict" };

/** How many were found, for the menu's corner. */
export function countText(q: string, a: FileAnswer | null): string {
  if (!a) return "";
  const n = (x: number) => x.toLocaleString("en-US");
  if (a.dir) return `${n(a.total)} here`;
  const where = a.repos && a.repos > 1 ? ` in ${n(a.repos)} checkouts` : "";
  const files = (x: number) => `${n(x)} file${x === 1 ? "" : "s"}`;
  if (!q) return a.files === undefined ? "" : `${files(a.files)}${where}`;
  return `${n(a.total)}${a.cut ? "+" : ""} match${a.total === 1 ? "" : "es"}${where}`;
}

// ---- what is near ----

type AnyItem = { k: string; name?: string; input?: Record<string, unknown>; children?: unknown[] };
const FILE_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** The most files taken from the chat. */
export const NEAR_MAX = 30;

/** The files Claude read or changed in this chat, the newest first. */
export function claudeFiles(items: readonly AnyItem[]): string[] {
  const out = new Set<string>();
  const walk = (list: readonly AnyItem[]) => {
    for (let i = list.length - 1; i >= 0 && out.size < NEAR_MAX; i--) {
      const it = list[i];
      if (it.k !== "tool") continue;
      if (it.children?.length) walk(it.children as AnyItem[]);
      const p = it.input?.file_path ?? it.input?.notebook_path;
      if (FILE_TOOLS.has(it.name ?? "") && typeof p === "string" && p) out.add(p);
    }
  };
  walk(items);
  return [...out];
}

/** The paths picked before, per chat folder, the newest first. */
export type Picked = Record<string, string[]>;
export const PICKED_KEY = "regatta.chat.picked";
export const PICKED_EACH = 20;
export const PICKED_DIRS = 40;

export function readPicked(s: string | null): Picked {
  try {
    const v = JSON.parse(s ?? "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, l]) => Array.isArray(l) && l.every((p) => typeof p === "string"))) as Picked;
  } catch {
    return {};
  }
}

export function addPicked(p: Picked, cwd: string, abs: string): Picked {
  const mine = [abs, ...(p[cwd] ?? []).filter((x) => x !== abs)].slice(0, PICKED_EACH);
  const rest = Object.entries(p).filter(([k]) => k !== cwd).slice(0, PICKED_DIRS - 1);
  return Object.fromEntries([[cwd, mine], ...rest]);
}
