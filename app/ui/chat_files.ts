// The composer's @ menu: places to search down its side (this chat's
// worktree, every repo, the whole Mac, the sessions, GitHub, then Notion, Google
// Drive, Slack and claude.ai's artifacts), what the one shown found, and a look at the picked row. A file goes
// into the sentence as @path (Claude Code reads it, lines and all); a plan, a
// PR, a session or an online page becomes a chip. What to list is
// chat_files_model.ts's; the searches are chat_files_app.rs's,
// chat_sessions_app.rs's, chat_github_app.rs's and chat_online_app.rs's. An online one sends the
// words off the machine and uses Claude, so it runs only when pressed.
import { follow, invoke, listen, transport } from "./chat_transport";
import type { ChatHost } from "./chat";
import { atQuery, dropAt, refMatches, REF_KINDS, sizeText, type Ref } from "./chat_turns_model";
import {
  addPicked, artifactSections, centsText, claudeFiles, countText, estimate, failText, fileIcon, githubMatches, githubSections, homeOf, intoDir, isOnline, isPath, localMatches, mention, MORE, ONLINE, ONLINE_MIN, ONLINE_Q_MAX, pageSays, paidText, PICKED_KEY, PLACES, putAt, readPicked, runs, secsText,
  sections, sessionSays, sessionSections, sessionWord, SLACK_WIDE, slackSections, STATUS, step, stillWords, unfound, whenText, wordOf, wordRuns, wordy,
  type FileAnswer, type FileHit, type GithubFound, type GithubList, type Lines, type Online, type OnlineAnswer, type PageRef, type Place, type Row, type Run, type Scope, type Section, type SessAnswer, type SessRef,
} from "./chat_files_model";
import "./chat_files.css";

const SVG = "http://www.w3.org/2000/svg";
const ICONS: Record<ReturnType<typeof fileIcon>, string> = {
  dir: "M1.5 3h3l1 1.2h5v5.3h-9z",
  code: "M4 3.5 1.5 6 4 8.5M8 3.5 10.5 6 8 8.5",
  doc: "M3 1.5h6v9H3zM4.8 4h2.4M4.8 6h2.4M4.8 8h1.4",
  data: "M4.5 2C3 2 3.5 5 2 6c1.5 1 1 4 2.5 4M7.5 2C9 2 8.5 5 10 6c-1.5 1-1 4-2.5 4",
  image: "M1.5 2.5h9v7h-9zM1.5 8l3-3 2.5 2.5L8.5 6l2 2M8 4.2h.01",
  file: "M3 1.5h4l2 2v7H3zM7 1.5v2h2",
};
/** A session with someone to ask, and a past one. */
const TALK = "M1.5 2.5h9v6H6L3.5 10.5v-2h-2z";
const PAST = "M6 1.5a4.5 4.5 0 1 0 .1 0M6 3.5V6l2 1";
/** A pull request, and an issue. */
const PULL = "M3 4.4v3.2M3 4.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M3 10.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M9 7.6V5c0-1.3-.7-2-2-2H6M7.4 1.6 6 3l1.4 1.4M9 10.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8";
const ISSUE = "M6 1.5a4.5 4.5 0 1 0 .01 0M6 5.2a.8.8 0 1 0 .01 0";
/** Each place's icon. */
const PLACE_ICONS: Record<Exclude<Place, Online>, string> = {
  worktree: "M3.5 1.5v6.2M3.5 10.5a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M8.5 4.3a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8M8.5 4.3c0 2.2-5 1.4-5 3.4",
  repos: "M1.5 3h3l1 1.2h5v5.3h-9z",
  mac: "M1.5 2.5h9v5.5h-9zM4.5 10h3M6 8v2",
  sessions: TALK,
  github: PULL,
};
/** Goes out through Claude: its sparkle, and an arrow leaving. 16 wide. */
const OUT_SPARK = "M6 4.2C6.5 7.6 7.9 9 11.3 9.5 7.9 10 6.5 11.4 6 14.8 5.5 11.4 4.1 10 .7 9.5 4.1 9 5.5 7.6 6 4.2z";
const OUT_ARROW = "M10 6L14.6 1.4M10.8 1.4h3.8v3.8";
/** Where a person signs Claude in to a connector. */
const SIGN_IN = "https://claude.ai/settings/connectors";
/** How long an online answer is kept, how many, and how often the sign-ins
 *  are looked at. */
const ONLINE_FOR_MS = 600_000;
const ONLINE_KEPT = 30;
const SIGNED_FOR_MS = 60_000;
/** How long the artifacts published from this Mac are kept before they are
 *  read again. */
const LOCAL_FOR_MS = 30_000;
/** How long GitHub's list is kept: the app keeps it a minute itself. */
const HUB_FOR_MS = 60_000;
const HUB_RETRY_MS = 15_000;
/** How long typing must rest before the other places are counted. */
const COUNT_MS = 300;
/** How long the list of plans and PRs is kept before it is asked for again. */
const REFS_FOR_MS = 30_000;
/** How long a search may run before the menu says it is looking. */
const SLOW_MS = 180;
/** How long a row must be the picked one before its file is looked at. */
const PEEK_MS = 70;
/** How long a look is kept, and how many. */
const PEEK_FOR_MS = 15_000;
const PEEKS_KEPT = 40;
/** The list and the look are this wide together before they sit side by
 *  side, which leaves a guest's menu, with no places in it, room; else the look is below, in a window at least this tall. */
const PEEK_BESIDE = 620;
const PEEK_BELOW = 620;
/** A menu narrower than this has its places in a row on top. */
const RAIL_FROM = 480;

type Peek =
  | { kind: "text"; from: number; lines: string[]; size: number }
  | { kind: "image"; size: number; data: string }
  | { kind: "dir"; names: [string, boolean][]; more: number }
  | { kind: "binary" | "away"; size: number };

type Menu = {
  from: number; q: string; lines: Lines | null; place: Place;
  files: FileAnswer | null; refs: Ref[]; widened: boolean;
  secs: Section[];
  /** What each place found, as its count says it, for `q`. */
  counts: Partial<Record<Place, { n: string; of: string }>>;
  /** The rows across the sections, and the picked one: -1 for none yet. */
  rows: Row[]; at: number;
  /** A search for what is typed now is still out. */
  busy: boolean; error: string;
  /** The rows are for what is typed now, with more to come (the Mac's). */
  part: boolean;
  /** The person went to this place for the words as they are: say that it
   *  has none, where words typed on are taken for the sentence. */
  fresh: boolean;
  /** No match for words with spaces: only the places show, Enter sends. */
  idle: boolean;
  /** What is listed was found online, and paid for. */
  paid: boolean;
  /** The online pages this @ word added, by id: it goes when the menu does. */
  added: Set<string>;
};

/** An online search that is out. */
type Out = {
  id: string; place: Online; wide: boolean; q: string; from: number; warm: boolean;
  /** When the words left, in ms after it began: 0 until they do. */
  called: number;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function icon(d: string, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `chat-ico ${cls}`);
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

function outIcon(): SVGSVGElement {
  const svg = icon(OUT_SPARK, "at-i at-out");
  svg.setAttribute("viewBox", "0 0 16 16");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", OUT_ARROW);
  svg.append(p);
  return svg;
}

const marked = (into: HTMLElement, list: Run[]) => {
  for (const r of list) into.append(r.hit ? el("mark", "", r.s) : r.s);
  return into;
};

export type AtMenu = {
  /** The menu's element, for the composer to place. */
  el: HTMLElement;
  /** The box changed: open, follow or close. */
  input(): void;
  /** A key while the menu is open: true when the menu took it. */
  key(e: KeyboardEvent): boolean;
  close(): void;
  /** The message went or another chat shows: an @ closed with Escape is no
   *  longer the one being typed. */
  forget(): void;
};

export function atMenu(host: ChatHost, addRef: (r: Ref) => void, say: (m: string) => void): AtMenu {
  const root = el("div", "at-menu");
  root.hidden = true;
  const list = el("div", "at-list");
  list.id = "at-list";
  list.setAttribute("role", "listbox");
  const look = el("div", "at-look");
  look.setAttribute("aria-hidden", "true");
  const rail = el("div", "at-rail");
  rail.setAttribute("role", "group");
  rail.setAttribute("aria-label", "Where to search");
  const head = el("div", "at-head");
  const foot = el("div", "at-foot");
  const said = el("div", "at-said");
  said.setAttribute("role", "status");
  const body = el("div", "at-body");
  /** An online place before its results: what a search sends and costs, how
   *  far it is, or why it failed. */
  const pane = el("div", "at-ask");
  pane.hidden = true;
  body.append(pane, list, look);
  const mid = el("div", "at-mid");
  mid.append(rail, body);
  root.append(head, mid, foot, said);

  let m: Menu | null = null;
  /** The newest search: an older one's answer is dropped. */
  let turn = 0;
  let slow = 0;
  /** Enter or Tab pressed before its search answered: done once it has. */
  let after: "" | "take" | "more" | "tab" | "open" = "";
  /** An @ word closed with Escape stays closed while it is typed on. */
  let dropped = -1;
  let count = 0;
  const refsOf = new Map<string, { at: number; refs: Promise<Ref[]> }>();
  const peeks = new Map<string, { at: number; peek: Promise<Peek> }>();
  let peekLater = 0;
  let peekFor = "";
  /** The online search that is out, one at a time, and its clock. */
  let out: Out | null = null;
  let clock = 0;
  /** What online searches answered, by place and words. */
  const answers = new Map<string, { at: number; a: OnlineAnswer }>();
  /** The online places that need a sign-in, when that was last looked at,
   *  and whether a claude is up to search with. */
  let signin = new Set<string>();
  let lookedAt = 0;
  /** The artifacts published from this Mac, and when they were read. */
  let local: { at: number; all: PageRef[] } = { at: 0, all: [] };
  let warm = false;
  /** GitHub's list for a chat's folder, what its searches answered by their
   *  words, and the words of the one that is out. */
  let hub: { at: number; cwd: string; list: GithubList } | null = null;
  const hubFound = new Map<string, { at: number; a: GithubFound }>();
  let hubOut = "";

  const app = () => transport().kind === "app";
  const caretAt = () => host.box.selectionStart ?? host.box.value.length;
  /** The @ word being typed. Its spaces are part of it while the menu is open
   *  and it still reads as words to search for. */
  const word = (): { from: number; q: string } | null => {
    const box = host.box;
    if (document.activeElement !== box) return null;
    const next = atQuery(box.value, caretAt());
    if (!m || next) return next;
    const online = isOnline(m.place) || m.place === "github";
    const q = sessionWord(box.value, m.from, caretAt(), online ? ONLINE_Q_MAX : undefined);
    return q !== null && (online || stillWords(q, m.place !== "sessions")) ? { from: m.from, q } : null;
  };
  /** A typed path lists its folder, whichever file place is on. */
  const typed = () => !!m && !wordy(m.place) && isPath(m.q);

  const close = () => {
    turn++;
    after = "";
    window.clearTimeout(slow);
    window.clearTimeout(count);
    window.clearTimeout(peekLater);
    peekFor = "";
    // A search nobody sees any more sends nothing more.
    stopOut();
    if (!m) return;
    m = null;
    list.setAttribute("aria-busy", "false");
    root.hidden = true;
    list.replaceChildren();
    look.replaceChildren();
    said.textContent = "";
    host.box.removeAttribute("aria-activedescendant");
    host.box.removeAttribute("aria-controls");
  };

  /** Close it as the person does, by Escape or by leaving the box. Words that
   *  were for finding what is now chips are no part of the message. */
  const leave = (): boolean => {
    const was = m;
    close();
    const { box } = host;
    const end = was ? was.from + 1 + was.q.length : 0;
    if (!was?.added.size || box.value.slice(was.from, end) !== `@${was.q}`) return false;
    const v = dropAt(box.value, was.from, end);
    box.value = v.value;
    box.setSelectionRange(v.caret, v.caret);
    box.dispatchEvent(new Event("input"));
    return true;
  };

  const refsFor = (cwd: string): Promise<Ref[]> => {
    const kept = refsOf.get(cwd);
    if (kept && Date.now() - kept.at < REFS_FOR_MS) return kept.refs;
    const refs = invoke<Ref[]>("chat_refs", { cwd }).catch((e) => {
      say(`@ list: ${e}`);
      refsOf.delete(cwd);
      return [] as Ref[];
    });
    refsOf.set(cwd, { at: Date.now(), refs });
    return refs;
  };

  const picked = () => readPicked(localStorage.getItem(PICKED_KEY));

  const input = () => {
    const w = word();
    if (!w || w.from !== dropped) dropped = -1;
    // A shell command's @ is the command's.
    if (!w || !host.chat().cwd || host.cmd() || dropped === w.from) return close();
    const same = m && m.from === w.from ? m : null;
    // Emptied, or a new @: it starts over from here.
    const place = same?.place ?? "worktree";
    const { q, lines } = wordy(place) ? { q: w.q, lines: null } : wordOf(w.q);
    // The two places counted as you type keep theirs until the new ones.
    const { worktree, sessions } = same?.counts ?? {};
    m = {
      from: w.from, q, lines, place, secs: same?.secs ?? [], counts: same?.q === q ? same.counts : q ? { worktree, sessions } : {},
      files: same?.files ?? null, refs: same?.refs ?? [], widened: same?.widened ?? false,
      rows: same?.rows ?? [], at: same?.at ?? 0, busy: false, error: "", part: false,
      fresh: false, idle: same?.idle ?? false, paid: same?.paid ?? false, added: same?.added ?? new Set(),
    };
    // Only the lines moved: the same files, another place in them.
    if (same && same.q === q && !same.busy) {
      paintFoot();
      paintLook();
      return;
    }
    void search();
  };

  const search = async () => {
    const now = m;
    const cwd = host.chat().cwd;
    if (!now || !cwd) return;
    const mine = ++turn;
    const { q, place } = now;
    now.busy = true;
    now.part = false;
    now.error = "";
    now.paid = false;
    list.setAttribute("aria-busy", "true");
    window.clearTimeout(slow);
    slow = window.setTimeout(() => m?.busy && paint(), SLOW_MS);
    window.clearTimeout(count);
    moved = false;
    if (place === "sessions") return searchSessions(cwd, q, mine);
    if (place === "github") return searchGithub(cwd, mine);
    if (isOnline(place)) {
      // Enter before what is here is listed sends nothing: it is for a match.
      if (place === "artifact") await readLocal();
      if (mine !== turn || !m) return;
      showOnline(place);
      countOthers(cwd, mine);
      return;
    }
    const scope = place;
    const near = { picked: picked()[cwd] ?? [], claude: claudeFiles(host.chat().items as never[]) };
    const ask = (s: Scope) => invoke<FileAnswer>("chat_files", { cwd, q, scope: s, ...near });
    const show = (files: FileAnswer | null, refs: Ref[], widened: boolean, busy: boolean, error = "") => {
      if (mine !== turn || !m) return false;
      const keep = busy ? undefined : m.rows[m.at];
      const fresh = m.files === null || !m.busy;
      m.files = files;
      m.refs = refs;
      m.widened = widened;
      m.busy = busy;
      m.part = busy;
      list.setAttribute("aria-busy", String(busy));
      m.error = error;
      m.secs = sections(q, scope, files, refMatches(refs, q), widened);
      m.rows = m.secs.flatMap((s) => s.rows);
      // A path typed out in full, and a space after it: that word is done.
      if (/\s$/.test(q) && files?.hits.some((h) => h.insert === q.trim())) {
        done();
        return false;
      }
      if (!busy && goneOn()) return false;
      if (!busy && files) {
        tally(scope, widened ? { hits: [], total: 0 } : files);
        if (widened) tally("repos", files);
      }
      // The Mac's answers join the repos' already shown: a row the person
      // moved to stays the picked one.
      const was = !fresh && moved && keep ? m.rows.findIndex((r) => idOf(r) === idOf(keep)) : -1;
      m.at = was >= 0 ? was : widened ? -1 : 0;
      paint();
      return true;
    };
    try {
      const refs = scope === "worktree" ? refsFor(cwd) : Promise.resolve([] as Ref[]);
      if (scope === "mac" && q && !isPath(q)) {
        // Spotlight takes a second: the repos answer first.
        const some = await ask("repos");
        if (!show(some, [], false, true)) return;
        // Enter pressed before these means the first of them.
        if (after && m?.rows.length) return settle();
      }
      const [files, r] = await Promise.all([ask(scope), refs]);
      if (mine !== turn) return;
      let out = files;
      let widened = false;
      // Nothing here: the other repos may have it.
      if (app() && scope === "worktree" && q.length > 1 && !files.hits.length && !isPath(q)) {
        const all = await ask("repos").catch(() => null);
        if (all?.hits.length) {
          out = all;
          widened = true;
        }
      }
      if (!show(out, r, widened, false)) return;
    } catch (e) {
      // The plans and PRs still answer when the files cannot.
      const refs = scope === "worktree" ? await refsFor(cwd) : [];
      if (!show(null, refs, false, false, String(e instanceof Error ? e.message : e))) return;
    }
    settle();
    countOthers(cwd, mine);
  };

  /** Words with spaces that match nothing may be the sentence going on: only
   *  the places stay, to search one of them, and Enter sends. A guest has no
   *  other place, so theirs closes: true then. */
  const goneOn = (): boolean => {
    if (!m) return true;
    m.idle = false;
    if (m.rows.length || m.error || m.fresh || !/\S\s+\S/.test(m.q)) return false;
    if (app()) {
      m.idle = true;
      return false;
    }
    done();
    return true;
  };
  /** The word is over: close, and send if Enter was pressed meanwhile. */
  const done = () => {
    const send = after === "take";
    close();
    if (send) host.box.form?.requestSubmit();
  };

  const searchSessions = async (cwd: string, q: string, mine: number) => {
    let found: SessAnswer = { open: [], past: [], total: 0 };
    let error = "";
    try {
      found = await invoke<SessAnswer>("chat_sessions", { cwd, pane: host.surface(), q });
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    }
    if (mine !== turn || !m) return;
    m.files = null;
    m.widened = m.busy = m.part = false;
    m.error = error;
    m.secs = sessionSections(found);
    m.rows = m.secs.flatMap((s) => s.rows);
    m.at = 0;
    if (goneOn()) return;
    list.setAttribute("aria-busy", "false");
    if (!error) tally("sessions", found);
    paint();
    settle();
    countOthers(cwd, mine);
  };

  // ---- GitHub ----

  const hubKey = (q: string) => q.trim().replace(/\s+/g, " ");
  const hubAnswer = (q: string): GithubFound | null => {
    const k = hubFound.get(hubKey(q));
    return k && Date.now() - k.at < ONLINE_FOR_MS ? k.a : null;
  };

  /** The read of GitHub that is out: letters typed meanwhile wait for it. */
  let hubRead: { cwd: string; done: Promise<string> } | null = null;
  const readGithub = (cwd: string): Promise<string> => {
    if (hubRead?.cwd === cwd) return hubRead.done;
    const done = invoke<GithubList>("chat_github", { cwd }).then(
      (l) => {
        hub = { at: Date.now(), cwd, list: l };
        return "";
      },
      (e) => String(e instanceof Error ? e.message : e),
    ).finally(() => {
      if (hubRead?.done === done) hubRead = null;
    });
    hubRead = { cwd, done };
    return done;
  };

  /** List GitHub's recent ones: only the repos' names are sent. */
  const searchGithub = async (cwd: string, mine: number) => {
    let error = "";
    if (hub?.cwd !== cwd) error = await readGithub(cwd);
    else if (Date.now() - hub.at > (hub.list.note ? HUB_RETRY_MS : HUB_FOR_MS)) {
      // The older list shows until the new one is here.
      void readGithub(cwd).then((e) => !e && m?.place === "github" && !m.busy && showGithub());
    }
    if (mine !== turn || !m) return;
    showGithub(error);
    // Enter before the list was here is for a match: it sends nothing.
    if (m.rows.every((r) => r.k === "ask")) after = "";
    settle();
    countOthers(cwd, mine);
  };

  const showGithub = (error = "") => {
    if (!m) return;
    const keep = moved ? m.rows[m.at] : undefined;
    const now = hub?.cwd === host.chat().cwd ? hub.list : { items: [], branches: [], repos: 0, note: "" };
    Object.assign(m, { files: null, refs: [], widened: false, busy: false, part: false, error, idle: false, paid: false });
    m.secs = error ? [] : githubSections(m.q, now, hubAnswer(m.q), !!hubOut && hubOut === hubKey(m.q));
    m.rows = m.secs.flatMap((s) => s.rows);
    m.at = keep ? Math.max(0, m.rows.findIndex((r) => idOf(r) === idOf(keep))) : 0;
    if (!now.repos && !error && !m.secs.length) m.error = "No repo in your code folder is on GitHub";
    list.setAttribute("aria-busy", "false");
    paint();
  };

  /** Send the words to GitHub: only ever from a press. */
  const searchHub = () => {
    const cwd = host.chat().cwd;
    if (!m || m.place !== "github" || !cwd) return;
    const q = hubKey(m.q);
    if (q.length < ONLINE_MIN || hubOut === q) return;
    hubOut = q;
    // What it finds comes first, and is what Enter means then.
    moved = false;
    showGithub();
    void invoke<PageRef[]>("chat_github_search", { cwd, q })
      .then((hits): GithubFound => ({ hits }), (e): GithubFound => ({ hits: [], error: String(e instanceof Error ? e.message : e) }))
      .then((a) => {
        if (hubOut === q) hubOut = "";
        hubFound.delete(q);
        hubFound.set(q, { at: Date.now(), a });
        if (hubFound.size > ONLINE_KEPT) hubFound.delete(hubFound.keys().next().value!);
        if (m?.place === "github" && !m.busy && hubKey(m.q) === q) showGithub();
      });
  };

  // ---- the online places ----

  const keyOf = (p: Online, q: string, wide = false) => `${p}${wide ? " wide" : ""}\n${q.trim().replace(/\s+/g, " ")}`;
  const keptOf = (key: string): OnlineAnswer | null => {
    const k = answers.get(key);
    return k && Date.now() - k.at < ONLINE_FOR_MS ? k.a : null;
  };
  /** What a search of `p` for `q` answered: the wider one's, if it was made. */
  const answerOf = (p: Online, q: string): OnlineAnswer | null => {
    const wide = keptOf(keyOf(p, q, true));
    const plain = keptOf(keyOf(p, q));
    return wide && (wide.hits || !plain?.hits?.length) ? wide : plain;
  };

  /** Read the artifacts published from this Mac: nothing is sent. */
  const readLocal = async () => {
    if (Date.now() - local.at < LOCAL_FOR_MS) return;
    const all = await invoke<PageRef[]>("chat_artifacts").catch((e) => {
      say(`Artifacts from this Mac: ${e}`);
      return [] as PageRef[];
    });
    local = { at: Date.now(), all };
  };

  /** The place as it stands for what is typed: nothing is sent. */
  const showOnline = (p: Online) => {
    if (!m) return;
    // A row the person moved to stays the picked one as others come in.
    const keep = moved ? m.rows[m.at] : undefined;
    const got = out?.place === p ? null : answerOf(p, m.q);
    Object.assign(m, { files: null, refs: [], widened: false, busy: false, part: false, error: "", idle: false, paid: !!got?.hits?.length });
    m.secs = p === "artifact" ? artifactSections(m.q, local.all, got, out?.place === p ? "out" : m.q.trim().length < ONLINE_MIN ? "short" : "ready", out ? ONLINE[out.place] : "")
      : p === "slack" ? slackSections(got)
      : got?.hits?.length ? [{ title: paidText(p, got), rows: got.hits.map((r) => ({ k: "page", r })), more: 0, paid: true }] : [];
    m.rows = m.secs.flatMap((s) => s.rows);
    m.at = keep ? Math.max(0, m.rows.findIndex((r) => idOf(r) === idOf(keep))) : 0;
    after = "";
    list.setAttribute("aria-busy", "false");
    void lookSigned();
    paint();
  };

  /** Ask which places Claude is signed in to: no model, and none of the
   *  person's words. */
  const lookSigned = async (again = false) => {
    if (!again && Date.now() - lookedAt < SIGNED_FOR_MS) return;
    lookedAt = Date.now();
    const s = await invoke<{ signin: string[]; warm: boolean }>("chat_online_state").catch(() => null);
    // Not known: a search will say.
    if (!s) return;
    signin = new Set(s.signin);
    if (!out) warm = s.warm;
    if (m && isOnline(m.place) && (!m.rows.length || m.rows.at(-1)!.k === "ask")) paint();
    else paintRail();
  };

  const canSearch = () => !!m && isOnline(m.place) && !out && m.q.trim().length >= ONLINE_MIN;

  /** Send the words: only ever from a press. `wide` has Slack's private
   *  channels and direct messages searched too. */
  const searchOnline = (wide = false) => {
    if (!m || !isOnline(m.place) || !canSearch()) return;
    const mine: Out = { id: crypto.randomUUID(), place: m.place, wide, q: m.q.trim(), from: performance.now(), warm, called: 0 };
    out = mine;
    const key = keyOf(mine.place, mine.q, wide);
    if (!keptOf(key)?.hits) answers.delete(key);
    const off = listen<{ id: string; ms: number }>("chat:online", (e) => {
      if (out?.id !== e.payload.id || out.called) return;
      out.called = e.payload.ms;
      paintClock();
    });
    clock = window.setInterval(paintClock, 100);
    showOnline(mine.place);
    void invoke<OnlineAnswer>("chat_online", { id: mine.id, place: wide ? `${mine.place}-all` : mine.place, q: mine.q })
      .catch((e): OnlineAnswer => ({ why: "said", said: String(e instanceof Error ? e.message : e), ms: performance.now() - mine.from, cost: 0, sent: false }))
      .then((a) => {
        void off.then((f) => f(), () => null);
        if (out !== mine) return;
        endOut();
        if (a.why === "signin") {
          signin.add(mine.place);
          warm = false;
          // The first search's results may still be shown.
          if (answerOf(mine.place, mine.q)?.hits) say(`Claude is not signed in to ${ONLINE[mine.place]}. Sign in from its connector settings.`);
        } else if (a.why !== "stopped") {
          if (a.hits) signin.delete(mine.place);
          warm = !!a.hits;
          // A second search that fails leaves what the first one found.
          if (!a.hits && answerOf(mine.place, mine.q)?.hits?.length) say(failText(mine.place, a).head);
          else answers.set(key, { at: Date.now(), a: { ...a, wide } });
          if (answers.size > ONLINE_KEPT) answers.delete(answers.keys().next().value!);
        }
        // Another online place was waiting for its turn.
        if (m && isOnline(m.place)) showOnline(m.place);
        else paintRail();
      });
  };

  const endOut = () => {
    window.clearInterval(clock);
    out = null;
  };

  const stopOut = () => {
    if (!out) return;
    const { id } = out;
    endOut();
    // Its claude goes with it.
    warm = false;
    void invoke("chat_online_stop", { id }).catch(() => null);
  };

  const signIn = () => void invoke("open_url", { url: SIGN_IN }).catch((e) => say(`Couldn't open it: ${e}`));
  // Back from signing in, perhaps.
  window.addEventListener("focus", () => m && isOnline(m.place) && signin.has(m.place) && void lookSigned(true));

  type Ask = "short" | "ready" | "out" | "signin" | "failed" | "none";
  const askOf = (): Ask | null => {
    if (!m || !isOnline(m.place) || m.paid || m.busy) return null;
    if (out?.place === m.place) return "out";
    // What was found on this Mac has its own row to search from.
    if (m.rows.length) return null;
    if (signin.has(m.place)) return "signin";
    if (m.q.trim().length < ONLINE_MIN) return "short";
    const a = answerOf(m.place, m.q);
    return !a ? "ready" : a.hits ? "none" : "failed";
  };

  /** Whether the words' last search was of public channels alone, so the
   *  private ones can be searched yet. */
  const canWiden = () => m?.place === "slack" && canSearch() && !answerOf("slack", m.q)?.wide;

  /** What Enter does in the pane, or ⌘↵ with `mod`; null when it does nothing. */
  const pressOf = (mod = false): (() => void) | null => {
    const a = askOf();
    if (a === "signin") return signIn;
    if (!m || !isOnline(m.place) || !canSearch()) return null;
    if (a === "none") return canWiden() ? () => searchOnline(true) : null;
    if (a !== "ready" && a !== "failed") return null;
    const wide = !!answerOf(m.place, m.q)?.wide;
    return mod && a === "ready" && !canWiden() ? null : () => searchOnline(wide || (mod && canWiden()));
  };

  const pressButton = (label: string, key: string, does: () => void, cls = "") => {
    const b = el("button", `at-press ${cls}`.trim(), label);
    b.type = "button";
    b.tabIndex = -1;
    b.dataset.k = "at-press";
    b.append(el("kbd", "", key));
    b.addEventListener("click", does);
    return b;
  };

  /** The parts of the pane the clock moves. */
  let ticks: { one: HTMLElement; two: HTMLElement; bar: HTMLElement } | null = null;

  const paintAsk = () => {
    const a = askOf();
    pane.hidden = !a;
    list.hidden = !!a && !m?.rows.length;
    root.classList.toggle("both", !!a && !list.hidden);
    ticks = null;
    pane.className = `at-ask ${a ?? ""}`;
    if (!a || !m || !isOnline(m.place)) return pane.replaceChildren();
    const p = m.place;
    const name = ONLINE[p];
    const q = m.q.trim();
    const est = estimate(warm);
    const cost = `${est.cost} of Claude usage, about ${est.secs} seconds`;
    const press = (label: string, does: () => void, note = "", key = "↵", cls = "") => {
      const row = el("div", "at-ask-do");
      row.append(pressButton(label, key, does, cls), el("span", "", note));
      return row;
    };
    const parts: Node[] = [];
    if (a === "short") parts.push(el("b", "", p === "artifact" ? "Search your artifacts" : `Search ${name}`), el("p", "", "Type what to look for. Nothing is sent until you press Enter."));
    if (a === "ready") {
      parts.push(el("b", "", `Search ${name} for “${q}”?`), el("p", "", `Claude sends these words to ${name}. Nothing has been sent yet.${p === "artifact" ? " It looks in the titles and descriptions of your artifacts and those shared with you." : ""}`));
      if (out) parts.push(el("p", "", `${ONLINE[out.place]} is still being searched. One search runs at a time.`));
      else if (p === "slack") parts.push(press("Search public channels", () => searchOnline(), cost), press("Private channels and DMs too", () => searchOnline(true), "Claude sees the messages it finds", "⌘↵", "quiet"));
      else parts.push(press(`Search ${name}`, () => searchOnline(), cost));
    }
    if (a === "signin") {
      parts.push(el("b", "", `Claude is not signed in to ${name}`), el("p", "", `Sign in once in Claude’s connector settings. Then you can search ${name} here.`), press("Open connector settings", signIn));
    }
    if (a === "failed") {
      const f = failText(p, answerOf(p, q)!);
      parts.push(el("b", "", f.head), el("p", "", f.rest));
      if (!out) parts.push(press("Try again", () => searchOnline(!!answerOf(p, q)?.wide), cost));
    }
    if (a === "none") {
      const got = answerOf(p, q)!;
      parts.push(el("b", "", got.more ? `Found nothing for “${q}”` : `${p === "slack" && !got.wide ? "Slack’s public channels have" : `${name} has`} nothing for “${q}”`), el("p", "", [`Searched in ${secsText(got.ms)}`, got.cost === null ? "" : `used ${centsText(got.cost)}`].filter(Boolean).join(" · ")), el("p", "", got.more ? MORE : p === "slack" ? "Every word has to be in the message. from:name, in:channel and after:2026-12-01 narrow it." : "Change the words to search again."));
      if (canWiden()) parts.push(press(SLACK_WIDE, () => searchOnline(true), cost));
    }
    if (a === "out" && out) {
      const one = el("div", "at-step");
      const two = el("div", "at-step");
      const bar = el("i");
      const track = el("div", "at-bar");
      track.append(bar);
      const row = el("div", "at-ask-do");
      const first = estimate(out.warm);
      row.append(pressButton("Stop", "esc", halt, "quiet"), el("span", "", out.warm ? `About ${first.secs} seconds` : `Claude has to start first, so about ${first.secs} seconds`));
      parts.push(one, two, track, row);
      ticks = { one, two, bar };
    }
    pane.replaceChildren(...parts);
    paintClock();
  };

  const paintClock = () => {
    if (!out || !ticks) return;
    const ms = performance.now() - out.from;
    const step = (into: HTMLElement, state: "done" | "now" | "next", text: string, t: string) => {
      into.className = `at-step ${state}`;
      into.replaceChildren(el("i"), el("span", "", text), el("small", "", t));
    };
    const { called } = out;
    step(ticks.one, called ? "done" : "now", called ? "Claude is ready" : out.warm ? "Claude is getting ready" : "Starting Claude", secsText(called || ms));
    step(ticks.two, called ? "now" : "next", `Searching ${ONLINE[out.place]} for “${out.q}”`, called ? secsText(Math.max(0, ms - called)) : "");
    ticks.bar.style.width = `${Math.min(95, (ms / (estimate(out.warm).secs * 1000)) * 90)}%`;
  };

  /** The person stopped the search that is out. */
  const halt = () => {
    stopOut();
    if (m && isOnline(m.place)) showOnline(m.place);
  };

  /** Keep how many a place found for what is typed; nothing typed has none. */
  const tally = (p: Place, a: FileAnswer | SessAnswer) => {
    if (!m) return;
    const files = "hits" in a ? a : null;
    if (!m.q || typed()) m.counts = {};
    else m.counts[p] = { n: `${a.total.toLocaleString("en-US")}${files?.cut ? "+" : ""}`, of: files ? countText(m.q, files) : "" };
  };

  /** Typing rested: count the quick places that are not shown. Every repo and
   *  the Mac are counted only when searched, since each is a long read. */
  const countOthers = (cwd: string, mine: number) => {
    if (!app() || mine !== turn || typed()) return;
    count = window.setTimeout(() => {
      const now = m;
      if (!now || mine !== turn) return;
      const { q } = now;
      const put = (p: Place, a: FileAnswer | SessAnswer) => {
        if (mine !== turn || m !== now) return;
        tally(p, a);
        paintRail();
      };
      // A bare @ asks too: the first answer reads every transcript's ends, so
      // it is ready before the place is opened.
      if (now.place !== "sessions") void invoke<SessAnswer>("chat_sessions", { cwd, pane: host.surface(), q }).then((a) => put("sessions", a), () => null);
      if (now.place !== "artifact" && q) void readLocal().then(() => m === now && mine === turn && paintRail());
      if (now.place !== "worktree" && q) void invoke<FileAnswer>("chat_files", { cwd, q: wordOf(q).q, scope: "worktree", picked: [], claude: [] }).then((a) => put("worktree", a), () => null);
    }, COUNT_MS);
  };

  /** What Enter or Tab asked for before the answer, done now. */
  const settle = () => {
    const next = after;
    after = "";
    if (!next || !m) return;
    if (!m.rows.length || m.at < 0) {
      if (next === "take") {
        close();
        host.box.form?.requestSubmit();
      }
    } else if (next === "tab") tab();
    else if (next === "open") intoFolder(m.at);
    else take(m.at, next === "more");
  };

  const idOf = (r: Row): string => (r.k === "file" ? r.f.abs : r.k === "ask" ? "ask" : `${r.r.kind}:${r.r.id}`);
  /** The person moved off the first row since the last search. */
  let moved = false;

  // ---- drawing ----

  const paint = () => {
    if (!m) return;
    root.hidden = false;
    root.classList.toggle("busy", m.busy);
    root.classList.toggle("places", app());
    root.classList.toggle("idle", m.idle);
    paintRail();
    paintList();
    paintAsk();
    paintFoot();
    mark();
  };

  /** The places, made once, so a click on one is never lost to a redraw. */
  const places = PLACES.map((p) => {
    const b = el("button", "at-place");
    b.type = "button";
    b.tabIndex = -1;
    b.dataset.k = `at-place:${p.id}`;
    const n = el("small");
    if (p.id === "github") rail.append(el("hr", "at-line"));
    b.append(isOnline(p.id) ? outIcon() : icon(PLACE_ICONS[p.id], "at-i"), el("span", "", p.name), n);
    b.addEventListener("click", () => setPlace(p.id));
    rail.append(b);
    return { ...p, b, n };
  });

  /** Where the search is; a guest, who has one place, sees only its count. */
  const paintRail = () => {
    if (!m) return;
    head.hidden = app();
    rail.hidden = !app();
    if (!app()) head.replaceChildren(el("span", "at-count", m.busy && !m.files ? "Looking…" : countText(m.q, m.files)));
    for (const p of places) {
      const c = m.counts[p.id];
      // A typed path goes where it says, whichever file place is on.
      p.b.setAttribute("aria-pressed", String(!typed() && p.id === m.place));
      p.b.title = c?.of ? `${p.title}: ${c.of}` : p.title;
      p.n.textContent = c?.n ?? "";
      if (p.id === "github" && hub?.cwd === host.chat().cwd && m.q.trim()) {
        const all = [...(hubAnswer(m.q)?.hits ?? []), ...githubMatches([...hub.list.items, ...hub.list.branches], m.q)];
        p.n.textContent = String(new Set(all.map((r) => r.id)).size);
      }
      if (isOnline(p.id)) {
        const hits = answerOf(p.id, m.q)?.hits;
        p.b.classList.toggle("out", out?.place === p.id);
        const here = p.id === "artifact" && m.q.trim() ? unfound(localMatches(local.all, m.q), hits ?? []).length : 0;
        p.n.textContent = out?.place === p.id ? "" : signin.has(p.id) ? "sign in" : hits || here ? String((hits?.length ?? 0) + here) : "";
      }
    }
  };

  const fileRow = (f: FileHit): Node[] => {
    const { name, dir } = runs(f.path, f.at);
    const base = f.path.slice(f.path.lastIndexOf("/") + 1);
    const ico = fileIcon(base, f.kind);
    const out: Node[] = [icon(ICONS[ico], `at-i ${ico}`), marked(el("span", "at-name"), name)];
    if (f.kind === "dir") (out[1] as HTMLElement).append("/");
    out.push(marked(el("span", "at-dir"), dir));
    if (f.repo) out.push(el("span", "at-tag repo", f.repo));
    if (f.why === "claude") out.push(el("span", "at-tag", "Claude used"));
    if (f.why === "picked") out.push(el("span", "at-tag", "You picked"));
    if (f.ignored) out.push(el("span", "at-tag", "ignored"));
    if (f.status) {
      const s = el("span", `at-st s-${f.status}`, f.status);
      s.title = STATUS[f.status] ?? "Changed";
      out.push(s);
    }
    return out;
  };

  const refRow = (r: Ref): Node[] => {
    const kind = el("span", "at-kind", REF_KINDS[r.kind] ?? r.kind);
    kind.dataset.kind = r.kind;
    return [kind, el("span", "at-name", r.title), el("span", "at-dir", r.detail)];
  };

  const sessionRow = (r: SessRef): Node[] => {
    const past = r.state === "past";
    return [
      icon(past ? PAST : TALK, `at-i s-${r.state}`), marked(el("span", "at-name"), wordRuns(r.title, m?.q ?? "")),
      el("span", "at-dir", sessionSays(r, Date.now())),
    ];
  };

  const pageRow = (r: PageRef): Node[] => [
    icon(r.kind === "slack" ? TALK : r.kind === "github" ? (r.url.includes("/pull/") ? PULL : r.url.includes("/issues/") ? ISSUE : PLACE_ICONS.worktree) : ICONS[r.detail === "Folder" ? "dir" : /^(?:Sheet|Database)$/.test(r.detail) ? "data" : r.detail === "Image" ? "image" : "doc"], "at-i"),
    marked(el("span", "at-name"), wordRuns(r.title, m?.q ?? "")),
    el("span", "at-dir", r.detail),
    el("span", "at-tag", whenText(Date.parse(r.edited) || 0, Date.now())),
    ...(m?.added.has(r.id) ? [el("span", "at-tag", "added")] : []),
  ];

  const askRow = ({ title, free }: Row & { k: "ask" }): Node[] => {
    if (free) return [icon(PULL, "at-i"), el("span", "at-name", title), el("span", "at-dir", "free")];
    const est = estimate(warm);
    return [outIcon(), el("span", "at-name", title), el("span", "at-dir", `${est.cost} · ${est.secs} s`)];
  };

  /** What a screen reader hears of an online place: not its clock. */
  const saysAsk = (): string => {
    if (!m || !isOnline(m.place)) return "";
    const a = askOf();
    return a === "out" ? `Searching ${ONLINE[m.place]}` : [...pane.children].filter((e) => /^(?:B|P)$/.test(e.tagName)).map((e) => e.textContent).join(". ");
  };

  const none = (): string => {
    if (!m) return "";
    if (m.busy) return m.place === "github" ? "Reading GitHub…" : "Looking…";
    if (m.error) return m.error;
    if (typed()) return "Nothing here by that name";
    if (m.place === "sessions") return m.q ? `No session matches “${m.q}”` : "No other sessions yet";
    if (m.place === "github") return "No pull requests, issues or branches here yet";
    if (!m.q) return "No files, plans, PRs or sessions here yet";
    if (m.place === "worktree") return app() ? `Nothing matches “${m.q}” in your repos. ⇥ twice searches this Mac` : `Nothing here matches “${m.q}”`;
    return m.place === "repos" ? `No repo has “${m.q}”. ⇥ searches this Mac` : `Nothing on this Mac matches “${m.q}”`;
  };

  const paintList = () => {
    if (!m) return;
    const secs = m.secs;
    list.setAttribute("aria-label", m.place === "sessions" ? "Sessions" : m.place === "artifact" ? "Artifacts" : m.place === "github" ? "Pull requests, issues and branches" : isOnline(m.place) ? `Results from ${ONLINE[m.place]}` : "Files, plans, reviews, charts, PRs and sessions");
    const parts: Node[] = [];
    let i = 0;
    for (const s of secs) {
      const g = el("div", "at-sec");
      g.setAttribute("role", "group");
      g.setAttribute("aria-label", s.title);
      const h = el("div", "at-h", s.title);
      h.setAttribute("aria-hidden", "true");
      if (s.paid) {
        const again = el("button", "at-again", "Search again");
        again.type = "button";
        again.tabIndex = -1;
        again.dataset.k = "at-again";
        again.title = `Sends the words again, ${estimate(warm).cost} of Claude usage`;
        again.disabled = !!out;
        const { place, q } = m;
        again.addEventListener("click", () => searchOnline(isOnline(place) && !!answerOf(place, q)?.wide));
        h.append(again);
      }
      g.append(h);
      for (const r of s.rows) {
        const n = i++;
        const row = el("div", "at-row");
        row.id = `at-${n}`;
        row.setAttribute("role", "option");
        row.dataset.k = `at:${idOf(r)}`;
        row.title = r.k === "file" ? r.f.abs : r.k === "ask" ? r.title : r.r.title;
        row.append(...(r.k === "file" ? fileRow(r.f) : r.k === "session" ? sessionRow(r.r) : r.k === "page" ? pageRow(r.r) : r.k === "ask" ? askRow(r) : refRow(r.r)));
        // Moved, not just under a resting pointer as the list scrolls.
        row.addEventListener("mousemove", () => m && m.at !== n && go(n, false));
        row.addEventListener("click", (e) => (e.altKey ? openHit(n) : take(n, e.metaKey || e.ctrlKey)));
        g.append(row);
      }
      if (s.more) g.append(el("div", "at-more", `${s.more.toLocaleString("en-US")} more: type on to narrow them`));
      if (s.note) g.append(el("div", "at-more", s.note));
      parts.push(g);
    }
    if (!parts.length) parts.push(el("div", "at-none", none()));
    else if (m.files?.note) parts.push(el("div", "at-more", m.files.note));
    list.replaceChildren(...parts);
    list.scrollTop = 0;
    if (isOnline(m.place) && !m.rows.length) return;
    const listed = m.rows.filter((r) => r.k !== "ask").length;
    said.textContent = m.busy ? "" : listed ? [`${listed} listed`, ...m.secs.flatMap((s) => (s.note ? [s.rows[0]?.k !== "page" ? `${s.title}. ${s.note}` : s.note] : []))].join(". ") : none();
  };

  const paintFoot = () => {
    if (!m) return;
    if (m.idle) {
      foot.replaceChildren(...[["⇥", "search another place"], ["↵", "send"], ["esc", "close"]].map(([k, what]) => {
        const s = el("span", "at-key");
        s.append(el("kbd", "", k), what);
        return s;
      }), el("span", "at-tip", `Nothing matches “${m.q.trim()}”`));
      return;
    }
    const r = m.rows[m.at] ?? m.rows[0];
    const file = r?.k === "file" ? r.f : null;
    const keys: [string, string, (() => void)?][] = [];
    const asks = askOf();
    if (asks) said.textContent = saysAsk();
    if (pressOf()) keys.push(["↵", asks === "signin" ? "open the settings" : asks === "failed" ? "try again" : "search"]);
    const on = r && m.at >= 0;
    const inPlaces = app() && !typed();
    if (r?.k === "ask") keys.push(["↵", "search"]);
    else if (r) keys.push(m.at < 0 ? ["↓", "pick the first"] : ["↵", m.lines && file?.kind === "file" ? `add lines ${m.lines.from}${m.lines.to > m.lines.from ? `–${m.lines.to}` : ""}` : "add"]);
    if (on && r.k !== "ask") keys.push(["⌘↵", "add and pick another"]);
    if (on && opens(r)) keys.push([inPlaces ? "→" : "⇥", "open folder"]);
    const i = m.at;
    if (on && file && app()) keys.push(["⌥↵", file.kind === "dir" ? "show in Finder" : "open", () => openHit(i)]);
    if (on && r.k === "session" && r.r.state !== "past") keys.push(["⌥↵", "go to it", () => openHit(i)]);
    if (on && r.k === "page") keys.push(["⌥↵", "open in browser", () => openHit(i)]);
    if (inPlaces) keys.push(["⇥", "next place"]);
    keys.push(asks === "out" ? ["esc", "stop"] : ["esc", "close"]);
    const tip = file?.kind === "file" && !m.lines && on ? "name:12-40 adds lines" : !m.q && inPlaces && !wordy(m.place) ? "~/ or ../ goes to any folder" : "";
    foot.replaceChildren(...keys.map(([k, what, does]) => {
      const s = el(does ? "button" : "span", "at-key");
      s.append(el("kbd", "", k), what);
      if (does) {
        (s as HTMLButtonElement).type = "button";
        s.tabIndex = -1;
        s.addEventListener("click", does);
      }
      return s;
    }), ...(tip ? [el("span", "at-tip", tip)] : []));
  };

  /** The picked row, marked and in view, with its look. */
  const mark = (scroll = true) => {
    if (!m) return;
    list.querySelectorAll<HTMLElement>(".at-row").forEach((r, i) => {
      r.classList.toggle("on", i === m!.at);
      r.setAttribute("aria-selected", String(i === m!.at));
    });
    host.box.setAttribute("aria-controls", list.id);
    if (m.at >= 0 && m.rows.length) host.box.setAttribute("aria-activedescendant", `at-${m.at}`);
    else host.box.removeAttribute("aria-activedescendant");
    if (scroll && m.at > 0) list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    if (scroll && m.at === 0) list.scrollTop = 0;
    paintLook();
  };

  const go = (i: number, scroll = true) => {
    if (!m) return;
    m.at = i;
    moved = true;
    mark(scroll);
    paintFoot();
  };

  // ---- the look ----

  const peekOf = (f: FileHit, line: number | null): Promise<Peek> => {
    const key = `${f.abs}\n${line ?? ""}`;
    const kept = peeks.get(key);
    if (kept && Date.now() - kept.at < PEEK_FOR_MS) return kept.peek;
    const peek = invoke<Peek>("chat_file_peek", { cwd: host.chat().cwd, path: f.abs, line });
    peek.catch(() => peeks.delete(key));
    peeks.delete(key);
    peeks.set(key, { at: Date.now(), peek });
    if (peeks.size > PEEKS_KEPT) peeks.delete(peeks.keys().next().value!);
    return peek;
  };

  const paintLook = () => {
    const r = m?.rows[Math.max(0, m.at)];
    root.classList.toggle("row", !!m?.idle || root.clientWidth < RAIL_FROM);
    const beside = body.clientWidth >= PEEK_BESIDE;
    const fits = beside || window.innerHeight >= PEEK_BELOW;
    root.classList.toggle("looks", fits && !!r);
    root.classList.toggle("beside", beside);
    if (!m || !r || !fits) {
      window.clearTimeout(peekLater);
      peekFor = "";
      look.replaceChildren();
      return;
    }
    if (r.k !== "file") {
      window.clearTimeout(peekLater);
      peekFor = "";
      const h = el("div", "at-look-h");
      if (r.k === "ask") {
        h.append(el("b", "", r.title));
        if (r.free) {
          look.replaceChildren(h, el("p", "at-look-gives", "Your gh sends these words to GitHub. Nothing has been sent yet."), el("p", "at-look-say", "It looks in the titles, text and comments of every pull request and issue of the same owners. No Claude runs, so it costs nothing. is:open, author:name and repo:owner/name narrow it."));
          return;
        }
        if (r.wide) {
          look.replaceChildren(h, el("p", "at-look-gives", "Only public channels were searched. Nothing has been sent for the private ones yet."), el("p", "at-look-say", `Claude sees the messages it finds. Only one you pick goes into this chat. It uses ${estimate(warm).cost} of Claude usage.`));
          return;
        }
        look.replaceChildren(h, el("p", "at-look-gives", "Claude sends these words to claude.ai. Nothing has been sent yet."), el("p", "at-look-say", `It looks in the titles and descriptions of all your artifacts, and those shared with you. It uses ${estimate(warm).cost} of Claude usage.`));
        return;
      }
      h.append(el("b", "", r.r.title));
      if (r.k === "ref") {
        look.replaceChildren(h, el("p", "at-look-say", r.r.detail), el("p", "at-look-say", r.r.text));
        return;
      }
      if (r.k === "page") {
        const at = m.at;
        h.append(pressButton(`Open in ${homeOf(r.r.kind)}`, "⌥↵", () => openHit(at), "quiet"));
        look.replaceChildren(h, el("p", "at-look-by", pageSays(r.r, Date.now())), ...(r.r.snippet ? [marked(el("p", "at-look-said"), wordRuns(r.r.snippet, m.q))] : []));
        look.scrollTop = 0;
        return;
      }
      const s = r.r;
      const when = whenText(s.at, Date.now());
      if (when) h.append(el("span", "", when));
      const reads = "Claude gets where its transcript is, and reads what it needs from it.";
      const gives = { past: reads, asleep: `Asleep, so it can't be messaged. ${reads}` }[s.state as string] ?? "Claude can send this session a message.";
      look.replaceChildren(h, el("p", "at-look-gives", gives), ...(s.said ? [el("p", "at-look-by", "Last said"), el("p", "at-look-said", s.said)] : []));
      look.scrollTop = 0;
      return;
    }
    const f = r.f;
    const lines = f.kind === "file" ? m.lines : null;
    const key = `${f.abs}\n${lines?.from ?? ""}-${lines?.to ?? ""}`;
    // Already shown, or on its way: a redraw leaves it be.
    if (key === peekFor) return;
    window.clearTimeout(peekLater);
    peekFor = key;
    peekLater = window.setTimeout(async () => {
      const p = await peekOf(f, lines?.from ?? null).catch((e) => String(e instanceof Error ? e.message : e));
      if (peekFor !== key || !m) return;
      look.replaceChildren(...drawPeek(f, p, lines));
      look.scrollTop = 0;
    }, PEEK_MS);
  };

  const drawPeek = (f: FileHit, p: Peek | string, lines: Lines | null): Node[] => {
    const h = el("div", "at-look-h");
    h.append(el("b", "", f.insert));
    const size = typeof p === "object" && "size" in p ? sizeText(p.size) : "";
    h.append(el("span", "", [f.status ? STATUS[f.status] : "", size].filter(Boolean).join(" · ")));
    if (typeof p === "string") return [h, el("p", "at-look-say", p)];
    if (p.kind === "image") {
      const im = el("img", "at-look-img");
      im.src = p.data;
      im.alt = "";
      return [h, im];
    }
    if (p.kind === "dir") {
      const ul = el("div", "at-look-dir");
      for (const [n, d] of p.names) {
        const one = el("span");
        const ico = fileIcon(n, d ? "dir" : "file");
        one.append(icon(ICONS[ico], `at-i ${ico}`), d ? `${n}/` : n);
        ul.append(one);
      }
      return [h, p.names.length ? ul : el("p", "at-look-say", "An empty folder"), ...(p.more ? [el("p", "at-look-say", `and ${p.more} more`)] : [])];
    }
    if (p.kind === "away") return [h, el("p", "at-look-say", "In iCloud, not on this Mac yet. Claude reading it downloads it.")];
    if (p.kind !== "text") return [h, el("p", "at-look-say", "Not a text file, so there is nothing to show here. Claude still gets its path.")];
    if (!p.lines.length) return [h, el("p", "at-look-say", lines ? `It has no line ${lines.from}` : "An empty file")];
    const pre = el("div", "at-code");
    p.lines.forEach((s, i) => {
      const n = p.from + i;
      const row = el("div", lines && n >= lines.from && n <= lines.to ? "on" : "");
      row.append(el("i", "", String(n)), el("span", "", s || " "));
      pre.append(row);
    });
    return [h, pre];
  };

  // ---- what a pick does ----

  const setBox = (v: { value: string; caret: number }) => {
    const box = host.box;
    box.value = v.value;
    box.focus();
    box.setSelectionRange(v.caret, v.caret);
    box.dispatchEvent(new Event("input"));
  };

  const take = (i: number, more = false) => {
    const now = m;
    const r = now?.rows[i];
    if (!now || !r) return;
    if (r.k === "ask" && r.free) return searchHub();
    if (r.k === "ask") return void ((more && !r.wide) || searchOnline(!!r.wide));
    const box = host.box;
    const caret = caretAt();
    const { place } = now;
    // The next pick searches where this one did.
    const again = () => {
      const next = m as Menu | null;
      if (!more || !next || place === "worktree") return;
      next.place = place;
      void search();
    };
    if (r.k === "page" && more) {
      // The results were paid for: they stay for the next pick, and the word
      // goes when the menu does.
      const { kind, id, title, detail, text, url } = r.r;
      now.added.add(id);
      addRef({ kind, id, title, detail, text, url });
      paintList();
      mark(false);
      return;
    }
    if (r.k !== "file") {
      close();
      const { value, caret: c } = dropAt(box.value, now.from, caret);
      const tail = value.slice(c);
      const { kind, id, title, detail, text } = r.r;
      setBox(more ? { value: `${value.slice(0, c)}@${tail && ` ${tail}`}`, caret: c + 1 } : { value, caret: c });
      addRef({ kind, id, title, detail, text, ...(r.k === "page" ? { url: r.r.url } : {}) });
      again();
      return;
    }
    const cwd = host.chat().cwd;
    if (cwd) localStorage.setItem(PICKED_KEY, JSON.stringify(addPicked(picked(), cwd, r.f.abs)));
    close();
    setBox(putAt(box.value, now.from, caret, mention(r.f.insert, r.f.kind === "file" ? now.lines : null), more));
    again();
  };

  /** Whether `r` opens in place: a folder, unless it is one a guest cannot
   *  name, or its path has a space and so cannot be typed on. */
  const opens = (r: Row): r is Row & { k: "file" } => r.k === "file" && r.f.kind === "dir" && !/\s/.test(r.f.insert) && (app() || !isPath(r.f.insert));

  /** List folder row `i` in place; false when it is none, or has a space. */
  const intoFolder = (i: number): boolean => {
    const r = m?.rows[i];
    if (!m || !r || !opens(r)) return false;
    const to = intoDir(host.box.value, m.from, caretAt(), typed() && !/^[.~/]/.test(r.f.insert) ? `./${r.f.insert}` : r.f.insert);
    if (!to) return false;
    // A folder named from the chat's own is searched there. A typed path
    // lists the same in every place, so it leaves the place be.
    if (!typed() && !isPath(r.f.insert)) m.place = "worktree";
    setBox(to);
    return true;
  };

  /** Tab on a typed path, or a guest's: into a folder, or take what is picked. */
  const tab = () => {
    const i = Math.max(0, m?.at ?? 0);
    if (!intoFolder(i)) take(i);
  };

  const openHit = (i: number) => {
    const r = m?.rows[i];
    if (!r || !app()) return;
    if (r.k === "session" && r.r.state !== "past") {
      window.dispatchEvent(new CustomEvent("seamux:go-workspace", { detail: { ws: r.r.id } }));
      return;
    }
    if (r.k === "page") return void invoke("open_url", { url: r.r.url }).catch((e) => say(`Couldn't open it: ${e}`));
    if (r.k !== "file") return;
    const { abs, kind } = r.f;
    const line = m?.lines?.from;
    const go = kind === "dir" ? invoke("open_in_finder", { path: abs })
      : line ? invoke("open_in_editor", { path: abs, line, col: null })
      : follow(`file://${abs.split("/").map(encodeURIComponent).join("/")}`);
    void go.catch((e) => say(`Couldn't open it: ${e}`));
  };

  const setPlace = (p: Place) => {
    if (!m || (m.place === p && !typed())) return;
    host.box.focus();
    m.place = p;
    // In a narrow menu's row it may be out of sight.
    places.find((x) => x.id === p)?.b.scrollIntoView({ block: "nearest", inline: "nearest" });
    // The word as this place reads it: a session's name may hold a colon.
    const w = host.box.value.slice(m.from + 1, caretAt());
    Object.assign(m, wordy(p) ? { q: w, lines: null } : wordOf(w));
    // The last place's rows are not this one's.
    Object.assign(m, { files: null, refs: [], secs: [], rows: [], at: 0, widened: false, busy: true, paid: false, idle: false, fresh: true });
    after = "";
    paintRail();
    void search();
  };

  /** The caret is at the end of the @ word, with nothing selected. */
  const atEnd = () => host.box.selectionStart === host.box.selectionEnd && !/^\S/.test(host.box.value.slice(caretAt()));

  const key = (e: KeyboardEvent): boolean => {
    if (e.isComposing) return false;
    if (m && host.cmd()) close();
    if (!m) {
      // Enter sends, so the next @ is a new one.
      if (e.key === "Enter" && !e.shiftKey) dropped = -1;
      return false;
    }
    if (m.idle && !m.busy && e.key !== "Tab" && e.key !== "Escape") {
      // The sentence goes on: these are the box's.
      if (e.key === "Enter" && !e.shiftKey) close();
      return false;
    }
    const n = m.rows.length;
    const mod = e.metaKey || e.ctrlKey;
    const enter = e.key === "Enter" && !e.shiftKey;
    const plain = !mod && !e.altKey && !e.shiftKey;
    const wait = m.busy && !(m.part && n);
    if (e.key === "Escape") {
      const { from } = m;
      if (askOf() === "out") halt();
      else dropped = leave() ? -1 : from;
    } else if (enter && !e.altKey && !n && askOf()) {
      pressOf(mod)?.();
    } else if (e.key === "Tab" && app() && !mod && !e.altKey && !(typed() && !e.shiftKey)) {
      // With no match here, every repo was looked in too.
      const from = m.idle && !e.shiftKey && m.place === "worktree" ? "repos" : m.place;
      if (!typed()) setPlace(step(from, e.shiftKey ? -1 : 1));
    } else if (e.key === "ArrowRight" && plain && app() && atEnd() && (wait || (m.at >= 0 && n && opens(m.rows[m.at])))) {
      if (wait) after = "open";
      else if (!intoFolder(m.at)) return false;
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && plain) {
      if (n) go(e.key === "ArrowDown" ? (m.at + 1) % n : (Math.max(m.at, 0) + n - 1) % n);
    } else if ((e.key === "PageDown" || e.key === "PageUp") && n) go(Math.max(0, Math.min(n - 1, m.at + (e.key === "PageDown" ? 8 : -8))));
    else if ((enter || (e.key === "Tab" && !e.shiftKey)) && wait) {
      // Typed faster than the search: what it finds is what is meant.
      after = e.key === "Tab" ? "tab" : mod ? "more" : "take";
    } else if (enter && e.altKey && !mod && n && m.at >= 0) openHit(m.at);
    else if (enter && !e.altKey && n && m.at >= 0) take(m.at, mod);
    else if (e.key === "Tab" && !e.shiftKey && !mod && !e.altKey && n) tab();
    else return false;
    e.preventDefault();
    return true;
  };

  // A row or a place takes a click without the box losing focus first.
  root.addEventListener("mousedown", (e) => e.preventDefault());
  new ResizeObserver(() => m && !root.hidden && paintLook()).observe(root);

  return { el: root, input, key, close: () => void leave(), forget: () => {
    dropped = -1;
  } };
}
