// A source pasted into the New workspace prompt: a GitHub issue, PR or
// Actions run link, a Jira browse link, or on its own a #42 or PROJ-9; or a
// bead, picked from the form's "Ready in Beads" list or typed with the repo's
// Beads prefix. The card only reads the text; the new session's first message
// asks deep-plan to run `deep-plan intake` on it, which does the fetching.
//
// The patterns mirror deep-plan's parseLink (deep-plan/lib/intake.mjs). Keep
// them in step: a link this accepts and intake refuses starts a session on
// an error.

export type SourceKind = "issue" | "pr" | "run" | "jira" | "bead";

export interface Source {
  kind: SourceKind;
  /** The issue, PR or run number, or the Jira key. */
  n: string;
  /** owner/name, or "" for a bare #42 (the current repo) and for Jira. */
  repo: string;
  /** What intake is given: the URL, or the bare #42 / PROJ-9. */
  link: string;
  /** What the card shows: "GitHub issue #42 · o/r". */
  label: string;
  /** The branch the placeholder suggests: fix-issue-42. */
  branch: string;
  /** The prompt without the link, trimmed. */
  rest: string;
  /** A bead's type, when the ready list knew it: only a bug takes the bug lane. */
  beadType?: string;
}

/** A ready bead, as new_ws_beads_ready lists it. */
export interface ReadyBead {
  id: string;
  title: string;
  priority: number | null;
  issueType: string;
}

/** The picked repo's Beads: its prefix and its ready beads. */
export interface Beads {
  prefix: string;
  items: ReadyBead[];
}

const GH = String.raw`^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)`;
const ISSUE = new RegExp(GH + String.raw`\/issues\/(\d+)`);
const PULL = new RegExp(GH + String.raw`\/pull\/(\d+)`);
const RUN = new RegExp(GH + String.raw`\/actions\/runs\/(\d+)(?:\/job\/(\d+))?`);
const JIRA_URL = /^https?:\/\/[^/\s]+\/browse\/([A-Z][A-Z0-9]+-\d+)/;
// The # is required here, though intake also takes a bare 42: a prompt of
// just "2024" is more likely prose than an issue.
const BARE_ISSUE = /^#(\d+)$/;
const BARE_JIRA = /^([A-Z][A-Z0-9]+-\d+)$/;

const URLS = /https?:\/\/\S+/g;
/** A markdown link, [label](url): it reads as its label plus the URL. */
const MD_LINK = /\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g;
/** Sentence punctuation stuck to the end of a pasted URL. */
const TAIL = /[)\]>.,;:!?'"]+$/;

/** A bead's branch words: "Fix the login!" -> "fix-the-login", at most five. */
function words(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .split("-").filter(Boolean).slice(0, 5).join("-").slice(0, 40).replace(/-+$/, "");
}

/** A bead as a source: its chip, a branch of <id>-<title words>, intake on its id. */
export function beadSource(id: string, title: string, issueType: string, rest: string): Source {
  const w = words(title);
  return { kind: "bead", n: id, repo: "", link: id, label: title ? `Bead ${id} · ${title}` : `Bead ${id}`,
    branch: w ? `${id}-${w}` : id, rest, beadType: issueType };
}

/**
 * A bead id at the start of the prompt, with the repo's own prefix (intake's
 * rule): the rest of the prompt rides along. Its title and type come from
 * the ready list when it is there. An id the list does not know counts only
 * alone on the first line (as a pick leaves it), so prose that opens with a
 * word like app-specific stays prose.
 */
function fromBead(s: string, beads: Beads | null): Source | null {
  if (!beads || !beads.prefix) return null;
  const m = /^(\S+)(?:([ \t]*\n|\s+)([\s\S]*))?$/.exec(s);
  if (!m) return null;
  const id = m[1];
  if (!id.startsWith(beads.prefix + "-") || !/^[a-z0-9]+(?:\.\d+)*$/.test(id.slice(beads.prefix.length + 1))) return null;
  const hit = beads.items.find((b) => b.id === id);
  if (!hit && m[2] && !m[2].includes("\n")) return null;
  return beadSource(id, hit?.title ?? "", hit?.issueType ?? "", (m[3] ?? "").trim());
}

function make(kind: SourceKind, n: string, repo: string, link: string, rest: string): Source {
  const where = repo || "this repo";
  const label =
    kind === "issue" ? `GitHub issue #${n} · ${where}` :
    kind === "pr" ? `GitHub PR #${n} · ${where}` :
    kind === "run" ? `GitHub Actions run ${n} · ${where}` :
    `Jira ${n}`;
  return { kind, n, repo, link, label, branch: `fix-${kind === "jira" ? n.toLowerCase() : `${kind}-${n}`}`, rest };
}

function fromUrl(url: string, rest: string): Source | null {
  let m: RegExpExecArray | null;
  if ((m = ISSUE.exec(url))) return make("issue", m[2], m[1], url, rest);
  if ((m = PULL.exec(url))) return make("pr", m[2], m[1], url, rest);
  if ((m = RUN.exec(url))) return make("run", m[2], m[1], url, rest);
  if ((m = JIRA_URL.exec(url))) return make("jira", m[1], "", url, rest);
  return null;
}

/**
 * The first source in the prompt, or null. A URL counts anywhere in the
 * text; a bare #42 or PROJ-9 only when it is the whole prompt, so prose that
 * mentions an issue stays prose.
 */
export function parseSource(text: string, beads: Beads | null = null): Source | null {
  const s = text.trim().replace(MD_LINK, "$1 $2");
  let m: RegExpExecArray | null;
  if ((m = BARE_ISSUE.exec(s))) return make("issue", m[1], "", s, "");
  const bead = fromBead(s, beads);
  if (bead) return bead;
  if ((m = BARE_JIRA.exec(s))) return make("jira", m[1], "", s, "");
  for (const hit of s.matchAll(URLS)) {
    const url = hit[0].replace(TAIL, "");
    const at = hit.index ?? 0;
    // The punctuation stuck to the link goes with it: "see <url>, it flakes" -> "see it flakes".
    const rest = (s.slice(0, at) + s.slice(at + hit[0].length)).replace(/[ \t]{2,}/g, " ").trim();
    const found = fromUrl(url, rest);
    if (found) return found;
  }
  return null;
}

/** The new session's first message: intake on the link (the bug lane for a
 *  bug or a bead of type bug; a bead of unknown type leaves it to intake),
 *  then the rest of the prompt. */
export function firstMessage(source: Source): string {
  const type = source.kind === "bead" ? source.beadType : "bug";
  const ask = type === "bug"
    ? `/deep-plan Run deep-plan intake on ${source.link} to gather the bug, then plan its fix in the bug lane.`
    : type
      ? `/deep-plan Run deep-plan intake on ${source.link} to gather the bead, then plan the work it describes.`
      : `/deep-plan Run deep-plan intake on ${source.link} to gather the bead, then plan the work it describes (in the bug lane if intake says it is a bug).`;
  return source.rest ? `${ask}\n\n${source.rest}` : ask;
}
