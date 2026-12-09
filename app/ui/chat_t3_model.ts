// chat-t3's extras as pure state: a turn's snapshots from its checkpoint
// events, the diff card's picker and the diffs it reads. chat_t3.ts draws
// them; chat_t3_probe.ts tests this module.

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
export function diffArgs(cwd: string, s: Snap, scope: Scope, commit: string): Record<string, unknown> | null {
  if (!cwd || !s.before) return null;
  if (scope === "turn") return { cwd, scope, before: s.before, after: s.after || null, commit: null };
  if (scope === "commit") return commit ? { cwd, scope, before: null, after: null, commit } : null;
  return { cwd, scope, before: null, after: null, commit: null };
}

export type FileStat = { path: string; from?: string; add: number; del: number; binary: boolean };
export type Commit = { sha: string; subject: string };
/** chat_diff's answer. */
export type DiffAnswer = { base: string; head: string; files: FileStat[]; patch: string; cut: boolean; commits: Commit[] };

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

export type PatchLine = { t: "hunk" | "ctx" | "add" | "del" | "meta"; s: string };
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
    } else if (line.startsWith("+")) cur.lines.push({ t: "add", s: line.slice(1) });
    else if (line.startsWith("-")) cur.lines.push({ t: "del", s: line.slice(1) });
    else if (line.startsWith(" ")) cur.lines.push({ t: "ctx", s: line.slice(1) });
    else if (line.startsWith("\\")) cur.lines.push({ t: "meta", s: line });
  }
  return out;
}

/** The most lines of one file a card draws; the rest are in lookout. */
export const FILE_LINES = 400;
