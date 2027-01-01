// What a search off this machine has found, for every menu that offers one:
// the chat's @ menu (chat_files.ts) and ⌘K (palette_online.ts). One search runs at a
// time and an answer is kept a while, so words paid for in one menu show in
// the other for nothing. No drawing here (chat_online_view.ts), and nothing is
// sent but by searchOnline and searchHub, which only a press calls.
import { invoke, listen } from "./chat_transport";
import {
  artifactSections, githubMatches, githubSections, localMatches, ONLINE, ONLINE_MIN, paidText, slackSections, unfound, failText,
  type GithubFound, type GithubList, type Online, type OnlineAnswer, type PageRef, type Section,
} from "./chat_files_model";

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
const HUBS_KEPT = 8;

/** A search that is out, and the menu that asked. `called` is when the words
 *  left, in ms after it began: 0 until they do. */
export type Out = { id: string; by: object; place: Online; wide: boolean; q: string; from: number; warm: boolean; called: number };
/** What a menu hears: the clock of the search that is out, that it ended, that the
 *  sign-ins were looked at, or that GitHub answered. */
export type News = "clock" | "ended" | "signed" | "hub";
/** How an online place stands for what is typed. */
export type Ask = "short" | "ready" | "out" | "signin" | "failed" | "none";

const why = (e: unknown) => String(e instanceof Error ? e.message : e);
const tidy = (q: string) => q.trim().replace(/\s+/g, " ");
const keyOf = (p: Online, q: string, wide = false) => `${p}${wide ? " wide" : ""}\n${tidy(q)}`;

const ears = new Set<(n: News) => void>();
const tell = (n: News) => ears.forEach((f) => f(n));
/** Hear of every change, for as long as the page lives. */
export const hear = (f: (n: News) => void): void => void ears.add(f);

// ---- the online places ----

let out: Out | null = null;
let clock = 0;
/** What online searches answered, by place and words. */
const answers = new Map<string, { at: number; a: OnlineAnswer }>();
/** The places that need a sign-in, when that was last looked at, and whether
 *  a claude is up to search with. */
let signin = new Set<string>();
let lookedAt = 0;
let warm = false;
/** The artifacts published from this Mac, and when they were read. */
let local: { at: number; all: PageRef[] } = { at: 0, all: [] };

export const outNow = (): Out | null => out;
export const isWarm = (): boolean => warm;
export const needsSignIn = (p: Online): boolean => signin.has(p);

const keptOf = (key: string): OnlineAnswer | null => {
  const k = answers.get(key);
  return k && Date.now() - k.at < ONLINE_FOR_MS ? k.a : null;
};

/** What a search of `p` for `q` answered: the wider one's, if it was made. */
export function answerOf(p: Online, q: string): OnlineAnswer | null {
  const wide = keptOf(keyOf(p, q, true));
  const plain = keptOf(keyOf(p, q));
  return wide && (wide.hits || !plain?.hits?.length) ? wide : plain;
}

/** Read the artifacts published from this Mac: nothing is sent. */
export async function readLocal(say: (m: string) => void): Promise<void> {
  if (Date.now() - local.at < LOCAL_FOR_MS) return;
  const all = await invoke<PageRef[]>("chat_artifacts").catch((e) => {
    say(`Artifacts from this Mac: ${e}`);
    return [] as PageRef[];
  });
  local = { at: Date.now(), all };
}

/** Ask which places Claude is signed in to: no model, and none of the
 *  person's words. */
export async function lookSigned(again = false): Promise<void> {
  if (!again && Date.now() - lookedAt < SIGNED_FOR_MS) return;
  lookedAt = Date.now();
  const s = await invoke<{ signin: string[]; warm: boolean }>("chat_online_state").catch(() => null);
  // Not known: a search will say.
  if (!s) return;
  signin = new Set(s.signin);
  if (!out) warm = s.warm;
  tell("signed");
}

/** What `p` lists for `q` as it stands: nothing is sent. */
export function onlineSections(p: Online, q: string): Section[] {
  const here = out?.place === p;
  const got = here ? null : answerOf(p, q);
  if (p === "artifact") return artifactSections(q, local.all, got, here ? "out" : q.trim().length < ONLINE_MIN ? "short" : "ready", out ? ONLINE[out.place] : "");
  if (p === "slack") return slackSections(got);
  return got?.hits?.length ? [{ title: paidText(p, got), rows: got.hits.map((r) => ({ k: "page", r })), more: 0, paid: true }] : [];
}

/** How many `p` has for `q`, for its count: what was found, and what is here. */
export function onlineCount(p: Online, q: string): string {
  if (out?.place === p) return "";
  if (signin.has(p)) return "sign in";
  const hits = answerOf(p, q)?.hits;
  const here = p === "artifact" && q.trim() ? unfound(localMatches(local.all, q), hits ?? []).length : 0;
  return hits || here ? String((hits?.length ?? 0) + here) : "";
}

export const canSearch = (q: string): boolean => !out && q.trim().length >= ONLINE_MIN;
/** Whether the words' last search was of public channels alone, so the
 *  private ones can be searched yet. */
export const canWiden = (p: Online, q: string): boolean => p === "slack" && canSearch(q) && !answerOf("slack", q)?.wide;

/** What `p` has to say of `q` itself; null when its rows do. `rows`: it lists
 *  some, found here or online. */
export function askOf(p: Online, q: string, rows: boolean): Ask | null {
  if (out?.place === p) return "out";
  // What was found on this Mac has its own row to search from.
  if (rows) return null;
  if (signin.has(p)) return "signin";
  if (q.trim().length < ONLINE_MIN) return "short";
  const a = answerOf(p, q);
  return !a ? "ready" : a.hits ? "none" : "failed";
}

/** What Enter does where `a` is said, or ⌘↵ with `mod`: open the sign-in, or
 *  search, the private channels too when `wide`. Null when it does nothing. */
export function pressOf(a: Ask | null, p: Online, q: string, mod = false): "signin" | { wide: boolean } | null {
  if (a === "signin") return "signin";
  if (!canSearch(q)) return null;
  if (a === "none") return canWiden(p, q) ? { wide: true } : null;
  if (a !== "ready" && a !== "failed") return null;
  return mod && a === "ready" && !canWiden(p, q) ? null : { wide: !!answerOf(p, q)?.wide || (mod && canWiden(p, q)) };
}

/** Send the words: only ever from a press. `wide` has Slack's private
 *  channels and direct messages searched too. False when none was sent. */
export function searchOnline(by: object, p: Online, words: string, wide: boolean, say: (m: string) => void): boolean {
  if (!canSearch(words)) return false;
  const mine: Out = { id: crypto.randomUUID(), by, place: p, wide, q: words.trim(), from: performance.now(), warm, called: 0 };
  out = mine;
  const key = keyOf(p, mine.q, wide);
  if (!keptOf(key)?.hits) answers.delete(key);
  const off = listen<{ id: string; ms: number }>("chat:online", (e) => {
    if (out?.id !== e.payload.id || out.called) return;
    out.called = e.payload.ms;
    tell("clock");
  });
  clock = window.setInterval(() => tell("clock"), 100);
  void invoke<OnlineAnswer>("chat_online", { id: mine.id, place: wide ? `${p}-all` : p, q: mine.q })
    .catch((e): OnlineAnswer => ({ why: "said", said: why(e), ms: performance.now() - mine.from, cost: 0, sent: false }))
    .then((a) => {
      void off.then((f) => f(), () => null);
      if (out !== mine) return;
      endOut();
      if (a.why === "signin") {
        signin.add(p);
        warm = false;
        // The first search's results may still be shown.
        if (answerOf(p, mine.q)?.hits) say(`Claude is not signed in to ${ONLINE[p]}. Sign in from its connector settings.`);
      } else if (a.why !== "stopped") {
        if (a.hits) signin.delete(p);
        warm = !!a.hits;
        // A second search that fails leaves what the first one found.
        if (!a.hits && answerOf(p, mine.q)?.hits?.length) say(failText(p, a).head);
        else answers.set(key, { at: Date.now(), a: { ...a, wide } });
        if (answers.size > ONLINE_KEPT) answers.delete(answers.keys().next().value!);
      }
      // Another online place may have been waiting for its turn.
      tell("ended");
    });
  return true;
}

const endOut = () => {
  window.clearInterval(clock);
  out = null;
};

/** Stop the search that is out: any, or only the one `by` asked for. */
export function stopOut(by?: object): void {
  if (!out || (by && out.by !== by)) return;
  const { id } = out;
  endOut();
  // Its claude goes with it.
  warm = false;
  void invoke("chat_online_stop", { id }).catch(() => null);
}

export const signIn = (say: (m: string) => void): void => void invoke("open_url", { url: SIGN_IN }).catch((e) => say(`Couldn't open it: ${e}`));

// ---- GitHub ----

/** GitHub's list for a chat's folder ("" for none in particular), what its
 *  searches answered by folder and words, and the one that is out. */
const hubs = new Map<string, { at: number; list: GithubList }>();
const hubFound = new Map<string, { at: number; a: GithubFound }>();
/** The reads of GitHub that are out: letters typed meanwhile wait for them. */
const hubReads = new Map<string, Promise<string>>();
let hubOut = "";

/** Which repos are searched goes by the folder, so an answer is its own. */
const hubKey = (cwd: string, q: string) => `${cwd}\n${tidy(q)}`;

const hubAnswer = (cwd: string, q: string): GithubFound | null => {
  const k = hubFound.get(hubKey(cwd, q));
  return k && Date.now() - k.at < ONLINE_FOR_MS ? k.a : null;
};

const readHub = (cwd: string): Promise<string> => {
  const now = hubReads.get(cwd);
  if (now) return now;
  const done = invoke<GithubList>("chat_github", { cwd }).then(
    (list) => {
      hubs.delete(cwd);
      hubs.set(cwd, { at: Date.now(), list });
      if (hubs.size > HUBS_KEPT) hubs.delete(hubs.keys().next().value!);
      return "";
    },
    why,
  ).finally(() => hubReads.delete(cwd));
  hubReads.set(cwd, done);
  return done;
};

/** Have GitHub's recent ones to list: only the repos' names are sent. An
 *  older list stands until the new one is here, which is then news. Answers
 *  why there is none, or "". */
export async function needHub(cwd: string): Promise<string> {
  const hub = hubs.get(cwd);
  if (!hub) return readHub(cwd);
  if (Date.now() - hub.at > (hub.list.note ? HUB_RETRY_MS : HUB_FOR_MS)) void readHub(cwd).then((e) => !e && tell("hub"));
  return "";
}
export const hasHub = (cwd: string): boolean => hubs.has(cwd);

export function hubSections(cwd: string, q: string): Section[] {
  return githubSections(q, hubs.get(cwd)?.list ?? { items: [], branches: [], commits: [], repos: 0, note: "" }, hubAnswer(cwd, q), !!hubOut && hubOut === hubKey(cwd, q));
}
export const hubRepos = (cwd: string): number => hubs.get(cwd)?.list.repos ?? 0;

export function hubCount(cwd: string, q: string): string {
  const list = hubs.get(cwd)?.list;
  if (!list || !q.trim()) return "";
  const all = [...(hubAnswer(cwd, q)?.hits ?? []), ...githubMatches([...list.items, ...list.branches, ...list.commits], q)];
  return String(new Set(all.map((r) => r.id)).size);
}

/** Send the words to GitHub: only ever from a press. False when none was. */
export function searchHub(cwd: string, words: string): boolean {
  const q = tidy(words);
  const key = hubKey(cwd, q);
  if (q.length < ONLINE_MIN || hubOut === key) return false;
  hubOut = key;
  void invoke<PageRef[]>("chat_github_search", { cwd, q })
    .then((hits): GithubFound => ({ hits }), (e): GithubFound => ({ hits: [], error: why(e) }))
    .then((a) => {
      if (hubOut === key) hubOut = "";
      hubFound.delete(key);
      hubFound.set(key, { at: Date.now(), a });
      if (hubFound.size > ONLINE_KEPT) hubFound.delete(hubFound.keys().next().value!);
      tell("hub");
    });
  return true;
}
