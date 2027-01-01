// The chat's @ menu as pure state: where it searches, what an @ word asks for,
// how a pick is written in the message, what is listed and in which order. No DOM,
// so chat_files_probe.ts checks it under node; the menu is chat_files.ts.
import type { Ref } from "./chat_turns_model";

/** Where @ searches: this chat's worktree, then every repo, then the Mac. */
export type Scope = "worktree" | "repos" | "mac";
export const FILE_SCOPES: { id: Scope; name: string; title: string }[] = [
  { id: "worktree", name: "This worktree", title: "Files in this chat's worktree" },
  { id: "repos", name: "All repos", title: "Every repo in your code folder, and each open worktree" },
  { id: "mac", name: "This Mac", title: "All repos, and files anywhere in your home folder" },
];

/** A place that is off this machine: Claude searches it, which costs usage,
 *  so only a press sends anything there. By the name of what answers. */
export type Online = "notion" | "drive" | "slack" | "artifact";
export const ONLINE: Record<Online, string> = { notion: "Notion", drive: "Google Drive", slack: "Slack", artifact: "claude.ai" };
/** What a page of `kind` opens in. */
export const homeOf = (kind: string): string => (kind === "github" ? "GitHub" : ONLINE[kind as Online] ?? "your browser");
export const isOnline = (p: Place): p is Online => p in ONLINE;

/** Every place the menu lists down its side: the files', the sessions,
 *  GitHub, which costs nothing, then the online ones. */
export type Place = Scope | "sessions" | "github" | Online;
export const PLACES: { id: Place; name: string; title: string }[] = [
  ...FILE_SCOPES,
  { id: "sessions", name: "Sessions", title: "Sessions open in other workspaces, and past ones by their titles and prompts" },
  { id: "github", name: "GitHub", title: "Pull requests, issues, branches and commits of the repos in your code folder, through gh, for free" },
  { id: "notion", name: ONLINE.notion, title: "Searches online through Claude" },
  { id: "drive", name: ONLINE.drive, title: "Searches online through Claude" },
  { id: "slack", name: ONLINE.slack, title: "Searches Slack messages through Claude: public channels, and the private ones when you ask" },
  { id: "artifact", name: "Artifacts", title: "Artifacts published from this Mac, and the rest of yours on claude.ai, searched through Claude" },
];
/** Whether a search in `p` reads the words after the @, spaces and all. */
export const wordy = (p: Place): boolean => p === "sessions" || p === "github" || isOnline(p);

/** The place after `p`, or before it, around the ends. */
export function step(p: Place, by: 1 | -1): Place {
  const i = PLACES.findIndex((x) => x.id === p);
  return PLACES[(i + by + PLACES.length) % PLACES.length].id;
}

/** The most a search with spaces in it reads after its @. */
const SESSION_Q_MAX = 80;
/** The same for an online one: online.rs sends no more. */
export const ONLINE_Q_MAX = 200;

/** The most words a search of files or sessions has: more is a sentence. */
export const WORDS_MAX = 5;

/** Whether `q`, with its spaces, may still be words to search files or
 *  sessions for, and not the sentence going on: a few words, with no mark that
 *  ends a clause, and no finished path or line number before a space. */
export function stillWords(q: string, files: boolean): boolean {
  const words = q.trim().split(/\s+/);
  if (words.length > WORDS_MAX || /[.,;:!?)]\s/.test(q)) return false;
  return !files || (!isPath(q) && !(/\s$/.test(q) ? words : words.slice(0, -1)).some((w) => wordOf(w).lines));
}

/** What a sessions or online search asks for: all from the @ at `from` to
 *  the caret, spaces too, since a session's name has them. Null once the caret is
 *  elsewhere, or a space right after the @ or a new line ends it. */
export function sessionWord(value: string, from: number, caret: number, max = SESSION_Q_MAX): string | null {
  if (value[from] !== "@" || caret <= from) return null;
  const q = value.slice(from + 1, caret);
  return q.length > max || /^\s|[\n\r]/.test(q) ? null : q;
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

/** A session as chat_sessions gives it: a ref, with what it is doing, when it
 *  last changed (ms, 0 when unknown) and the end of Claude's last reply. */
export type SessRef = Ref & { state: "working" | "waiting" | "idle" | "asleep" | "past"; at: number; said: string };
export type SessAnswer = { open: SessRef[]; past: SessRef[]; total: number };

/** A page found online, as chat_online gives it: a ref with its link, when it
 *  was last edited (as the place says it) and the words around the match. */
export type PageRef = Ref & { url: string; edited: string; snippet: string; slug?: string };
/** How an online search ended: what it found, or why not. `cost` is in US
 *  dollars, null when nobody can say; `sent`, whether the words may have left;
 *  `more`, whether the place has more than was looked through; `wide`, that
 *  Slack's private channels and direct messages were searched too. */
export type OnlineAnswer = { hits?: PageRef[]; why?: "signin" | "slow" | "stopped" | "said"; said?: string; ms: number; cost: number | null; sent: boolean; more?: boolean; wide?: boolean };

/** `ask` is the row that sends an online search, below what was found here;
 *  `wide` is Slack's search of private messages too, and `free` GitHub's, which
 *  no Claude makes. */
export type Row = { k: "file"; f: FileHit } | { k: "ref"; r: Ref } | { k: "session"; r: SessRef } | { k: "page"; r: PageRef } | { k: "ask"; title: string; wide?: boolean; free?: boolean };
/** `paid` is what an online search found, `note` a line under the rows. */
export type Section = { title: string; rows: Row[]; more: number; paid?: boolean; note?: string };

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

/** The menu's sections for the sessions found. */
export function sessionSections(a: SessAnswer): Section[] {
  const rows = (l: SessRef[]): Row[] => l.map((r) => ({ k: "session", r }));
  const more = Math.max(0, a.total - a.open.length - a.past.length);
  return [
    { title: "Open sessions", rows: rows(a.open), more: 0 },
    { title: "Past sessions", rows: rows(a.past), more },
  ].filter((s) => s.rows.length);
}

/** The shortest search sent online. */
export const ONLINE_MIN = 2;

/** What a search used, in cents: "0.7¢". */
export function centsText(usd: number | null): string {
  if (usd === null) return "";
  const c = usd * 100;
  return c === 0 ? "nothing" : c < 0.05 ? "under 0.1¢" : c < 10 ? `${c.toFixed(1)}¢` : `${Math.round(c)}¢`;
}
export const secsText = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** About what a search takes, said before it is pressed: more when Claude
 *  has to start first. In whole seconds, and words for the cost. */
export function estimate(warm: boolean): { secs: number; cost: string } {
  return warm ? { secs: 3, cost: "under 1¢" } : { secs: 5, cost: "about 1¢" };
}

/** The most artifacts listed from this Mac: a few when nothing is typed. */
export const LOCAL_BARE = 8;
export const LOCAL_MAX = 20;

/** The artifacts of `all` whose titles have every word of `q`. */
export function localMatches(all: PageRef[], q: string): PageRef[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((r) => words.every((w) => r.title.toLowerCase().includes(w)));
}

/** Those of `here` that a search on claude.ai did not find too. A link made
 *  long ago ends in the artifact's other id. */
export const unfound = (here: PageRef[], paid: PageRef[]): PageRef[] => here.filter((r) => !paid.some((h) => h.id === r.id || h.slug === r.id));

/** What a search that stopped short says of itself. */
export const MORE = "This search may not have seen all of them. More of the title's words may find it.";

/** The Artifacts place's sections: what a search on claude.ai found, then
 *  those published from this Mac that it left out, which cost nothing to
 *  list, then the row that searches claude.ai. That row is never the first,
 *  so an Enter meant for a match sends nothing. With no match here, `ready`
 *  and the rest are the pane's to say, so there are no sections.
 *  `state` is how the search of these words stands; `busy` names another
 *  place still being searched. */
export function artifactSections(q: string, all: PageRef[], a: OnlineAnswer | null, state: "short" | "ready" | "out", busy = ""): Section[] {
  const paid = a?.hits ?? [];
  const here = unfound(localMatches(all, q), paid);
  const rows = (l: PageRef[]): Row[] => l.map((r) => ({ k: "page", r }));
  const shown = here.slice(0, q.trim() ? LOCAL_MAX : LOCAL_BARE);
  const out: Section[] = [];
  if (paid.length) out.push({ title: paidText("artifact", a!), rows: rows(paid), more: 0, paid: true, ...(a!.more ? { note: MORE } : {}) });
  if (shown.length) out.push({ title: "Published from this Mac", rows: rows(shown), more: q.trim() ? here.length - shown.length : 0 });
  if (!out.length || paid.length || state !== "ready") return out;
  if (a?.hits) out[0].note = `${a.more ? "None found" : "claude.ai has none"} for “${q.trim()}” · ${paidText("artifact", a).split(" · ").slice(1).join(" · ")}${a.more ? `. ${MORE}` : ""}`;
  else if (busy) out[0].note = `${busy} is still being searched. One search runs at a time.`;
  else {
    const f = a && failText("artifact", a);
    out.push({ title: f ? f.head : "The rest of your artifacts", rows: [{ k: "ask", title: f ? "Try again" : `Search claude.ai for “${q.trim()}”` }], more: 0, ...(f ? { note: f.rest } : {}) });
  }
  return out;
}

/** Slack's sections: what was found, then, when only the public channels were
 *  searched, the row that searches the private ones too. */
export function slackSections(a: OnlineAnswer | null): Section[] {
  if (!a?.hits?.length) return [];
  const found: Section = { title: paidText("slack", a), rows: a.hits.map((r) => ({ k: "page", r })), more: 0, paid: true };
  return a.wide ? [found] : [found, { title: "Not searched yet", rows: [{ k: "ask", title: SLACK_WIDE, wide: true }], more: 0 }];
}
export const SLACK_WIDE = "Search private channels and DMs too";

// ---- GitHub ----

/** What chat_github lists: `note` says why GitHub's own part, or some of it,
 *  is missing. */
export type GithubList = { items: PageRef[]; branches: PageRef[]; commits: PageRef[]; repos: number; note: string };
/** What a search of GitHub answered, or why it did not. */
export type GithubFound = { hits: PageRef[]; error?: string };
const HUB_BARE = [8, 4, 4];
const HUB_MAX = [20, 10, 10];
/** As much of a commit's sha as names it. */
const SHA = /^[0-9a-f]{7,40}$/;

/** Those of `all` with every word of `q` in their number, title, repo, state,
 *  author or branch. One whose number is `q` comes first. A commit's sha is
 *  matched only by its start: any digits are somewhere in one. */
export function githubMatches(all: PageRef[], q: string): PageRef[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = all.filter((r) => {
    const sha = /\/commit\/([0-9a-f]+)$/.exec(r.url)?.[1];
    const hay = `${sha ? r.id.split("@")[0] : r.id} ${r.title} ${sha ? r.detail.replace(sha.slice(0, 9), "") : r.detail} ${r.snippet}`.toLowerCase();
    return words.every((w) => hay.includes(w) || (sha && SHA.test(w) && sha.startsWith(w)));
  });
  const n = /^#?(\d+)$/.exec(q.trim())?.[1];
  return n ? [...hit].sort((a, b) => Number(b.id.endsWith(`#${n}`)) - Number(a.id.endsWith(`#${n}`))) : hit;
}

/** GitHub's sections: what a search found, then the recent pull requests and
 *  issues, then the branches and commits, then the row that searches all of GitHub's. */
export function githubSections(q: string, l: GithubList, found: GithubFound | null, out: boolean): Section[] {
  const rows = (list: PageRef[]): Row[] => list.map((r) => ({ k: "page", r }));
  const words = q.trim();
  // The menu says there is none, unless the words name one to search.
  if (!l.repos && !/(?:^|\s)(?:repo|user|org):\S/i.test(words)) return [];
  const secs: Section[] = [];
  const list = (title: string, all: PageRef[], i: 0 | 1 | 2) => {
    const here = githubMatches(all, words).filter((r) => !found?.hits.some((h) => h.id === r.id));
    const shown = here.slice(0, (words ? HUB_MAX : HUB_BARE)[i]);
    if (shown.length) secs.push({ title, rows: rows(shown), more: words ? here.length - shown.length : 0 });
  };
  if (l.note) secs.push({ title: `${l.items.length ? "Some repos’ pull requests and issues are missing" : "Only branches and commits are listed"}`, rows: [], more: 0, note: `gh said: ${l.note}` });
  if (found?.hits.length) secs.push({ title: `${found.hits.length} found by searching GitHub`, rows: rows(found.hits), more: 0 });
  list("Recent pull requests and issues", l.items, 0);
  list("Branches, as last fetched", l.branches, 1);
  list("Commits, as last fetched", l.commits, 2);
  if (words.length < ONLINE_MIN) return secs;
  if (out) secs.push({ title: `Searching GitHub for “${words}”…`, rows: [], more: 0 });
  else if (!found || found.error) secs.push({ title: found?.error ?? "Older ones, and your other repos", rows: [{ k: "ask", title: found ? "Try again" : `Search GitHub for “${words}”`, free: true }], more: 0 });
  else if (!found.hits.length) secs.push({ title: `GitHub's search found nothing for “${words}”`, rows: [], more: 0 });
  return secs;
}

/** What an online search came to, for the line over its results. */
export function paidText(p: Online, a: OnlineAnswer): string {
  const n = a.hits?.length ?? 0;
  const used = a.cost === null ? "" : `used ${centsText(a.cost)}`;
  const where = p !== "slack" ? ONLINE[p] : a.wide ? "all of your Slack" : "Slack’s public channels";
  return [`${n} result${n === 1 ? "" : "s"} from ${where}`, secsText(a.ms), used].filter(Boolean).join(" · ");
}

/** A failed online search in words: what happened, then what it means. */
export function failText(p: Online, a: OnlineAnswer): { head: string; rest: string } {
  const used = a.cost === null ? "What it used is not known, likely under 1¢." : a.cost ? `It used ${centsText(a.cost)}.` : "It used nothing.";
  const head = a.why === "slow" ? `${ONLINE[p]} did not answer in ${Math.round(a.ms / 1000)} seconds` : a.said || "The search failed";
  return { head, rest: `The search stopped. ${used} It will not try again by itself.` };
}

/** Where a page is and when it was last edited, for its row. */
export function pageSays(r: PageRef, now: number): string {
  return [r.detail, whenText(Date.parse(r.edited) || 0, now)].filter(Boolean).join(" · ");
}

/** When something last changed, in a word or two: "4 min", "3 h",
 *  "yesterday", then its date. */
export function whenText(at: number, now: number): string {
  if (!at) return "";
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const [d, n] = [new Date(at), new Date(now)];
  const days = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (days < 1) return `${Math.floor(min / 60)} h`;
  if (days === 1) return "yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getFullYear() !== n.getFullYear() ? { year: "numeric" } : {}) });
}

/** Where a session is and what it is doing, for its row. */
export function sessionSays(r: SessRef, now: number): string {
  const when = whenText(r.at, now);
  const does = { working: "working now", waiting: ["waiting for you", when].filter(Boolean).join(", "), idle: ["idle", when].filter(Boolean).join(", "), asleep: ["asleep", when].filter(Boolean).join(", "), past: when }[r.state];
  return [r.detail, does].filter(Boolean).join(" · ");
}

/** `text` cut into runs, those that match a word of `q` marked. */
export function wordRuns(text: string, q: string): Run[] {
  const low = text.toLowerCase();
  const at: number[] = [];
  // A letter whose lower case is longer would shift every mark after it.
  if (low.length === text.length) {
    for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
      for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) for (let k = 0; k < w.length; k++) at.push(i + k);
    }
  }
  return cutRuns(text, new Set(at), 0, text.length);
}

/** `path` as its name and its folder, each cut into runs that matched and
 *  runs that did not. */
export type Run = { s: string; hit: boolean };
export function runs(path: string, at: number[]): { name: Run[]; dir: Run[] } {
  const cut = path.lastIndexOf("/") + 1;
  const on = new Set(at);
  return { name: cutRuns(path, on, cut, path.length), dir: cutRuns(path, on, 0, Math.max(0, cut - 1)) };
}

function cutRuns(s: string, on: Set<number>, from: number, to: number): Run[] {
  const out: Run[] = [];
  for (let i = from; i < to; i++) {
    const hit = on.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.s += s[i];
    else out.push({ s: s[i], hit });
  }
  return out;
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
