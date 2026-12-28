// Ticket and pull request refs in a chat reply, found in its plain text and
// its links, so chat.ts can draw each as a chip: a GitHub #412 (or
// owner/repo#412), a Shortcut sc-1234, a Jira ABC-123. No DOM, so
// chat_refs_probe.ts checks it under node.
//
// A bare #412 needs the chat's repo, and a Jira key or a Shortcut story needs
// its site, so each kind is found only when the chat knows where it goes
// (RefCtx, from the app's chat_ticket_refs). A key that only looks like Jira's
// (UTF-8, SHA-256, ISO-8601) stays text.

/** Where the chat's refs go: its GitHub repo (owner/name), the Jira site
 *  (yourco.atlassian.net) and the Shortcut workspace slug. "" for unknown.
 *  A repo of null is the chat's own, known only once the chip is on the
 *  page: a bare #412 is then a ref with repo "" and no href yet. */
export type RefCtx = { repo: string | null; jira: string; shortcut: string };

/** A ref found: its kind, the text the chip shows, and where it goes. A
 *  GitHub ref also carries its repo and number: repo "" (and href "") for a
 *  bare #412 in a chat whose repo is not known yet. */
export type Ref =
  | { kind: "sc" | "jira"; label: string; href: string }
  | { kind: "gh"; label: string; href: string; repo: string; n: string };

/** A GitHub ref's page: /issues/N, which GitHub sends on to /pull/N for a pull request. */
export const ghHref = (repo: string, n: string): string => `https://github.com/${repo}/issues/${n}`;

/** Words shaped like a Jira key that are not tickets: standards, hashes,
 *  encodings and versions. */
const NOT_JIRA = new Set([
  "AES", "ARM", "BASE", "CRC", "CSS", "CVE", "CWE", "DDR", "ECMA", "ES", "FIPS", "GPT", "GZIP", "HTML", "HTTP", "IEC", "IEEE", "IPV", "ISO",
  "LTS", "MD", "MP", "OWASP", "PEP", "PHP", "RFC", "RSA", "SHA", "SQL", "TLS", "SSL", "UTF", "UCS", "USB", "WCAG", "WIN", "X",
]);

const SLUG = /^[\w.-]+\/[\w.-]+$/;

/** The Jira site as a bare host: "https://yourco.atlassian.net/" -> "yourco.atlassian.net". */
function host(site: string): string {
  return site.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
}

/** A GitHub ref's chip text: #412 in the chat's own repo, owner/repo#412 elsewhere. */
export function ghLabel(repo: string, n: string, own: string | null): string {
  return !repo || repo.toLowerCase() === own?.toLowerCase() ? `#${n}` : `${repo}#${n}`;
}

// One pass over the text for every kind. Each alternative stops at a word
// edge on both sides, so a path (a/b#1 inside a URL), an anchor (#L12), a
// colour (#fff) or a word with a dash in it (my-sc-1) stays text.
const RE = new RegExp(
  [
    // owner/repo#412, or a bare #412: not after a word, /, #, &, a dot or a dash.
    String.raw`(?<![\w/#&.-])(?:([A-Za-z0-9][\w.-]*\/[\w.-]+))?#(\d{1,7})(?![\w-])`,
    // sc-1234 (Shortcut's branch and commit form), any case.
    String.raw`(?<![\w/.-])[Ss][Cc]-(\d{1,8})(?![\w-])`,
    // ABC-123: two to ten capitals or digits, starting with a capital. A key
    // with one letter (Q4-2025, H1-2) is a quarter or a half, not a project.
    String.raw`(?<![\w/.-])([A-Z][A-Z0-9]{1,9})-(\d{1,7})(?![\w-]|\.\d)`,
    // An @ mention of a path, taken whole so that nothing in it is a ref.
    String.raw`(?<![\w./~@+-])@(?:"[^"\n]+"|[\w@.+~-]*\/[\w@.+/-]*)`,
  ].join("|"),
  "g",
);

/** `text` cut into plain runs and refs, in order. A ref whose kind the chat
 *  has no place for stays in the plain run. */
export function refSplit(text: string, ctx: RefCtx): (string | Ref)[] {
  const out: (string | Ref)[] = [];
  const jira = host(ctx.jira);
  const sc = ctx.shortcut.trim();
  let last = 0;
  for (const m of text.matchAll(RE)) {
    let ref: Ref | null = null;
    if (m[0].startsWith("@")) continue;
    if (m[2] !== undefined) {
      const repo = m[1] ?? ctx.repo;
      // A bare #1 to #9 is more often a list's "option #2" than an issue.
      if (repo === "" || (repo && !SLUG.test(repo)) || (!m[1] && m[2].length < 2)) ref = null;
      else ref = { kind: "gh", label: ghLabel(repo ?? "", m[2], ctx.repo), href: repo ? ghHref(repo, m[2]) : "", repo: repo ?? "", n: m[2] };
    } else if (m[3] !== undefined) {
      if (sc) ref = { kind: "sc", label: `sc-${m[3]}`, href: `https://app.shortcut.com/${sc}/story/${m[3]}` };
      // With no Shortcut, an upper-case SC-12 can be a Jira project's.
      else if (jira && m[0].startsWith("SC-")) ref = { kind: "jira", label: m[0], href: `https://${jira}/browse/${m[0]}` };
    } else if (jira && !NOT_JIRA.has(m[4]) && /[A-Z].*[A-Z]/.test(m[4])) {
      const key = `${m[4]}-${m[5]}`;
      ref = { kind: "jira", label: key, href: `https://${jira}/browse/${key}` };
    }
    if (!ref) continue;
    if (m.index! > last) out.push(text.slice(last, m.index));
    out.push(ref);
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const GH_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)\/?(?:[?#].*)?$/;
const SC_URL = /^https:\/\/app\.shortcut\.com\/[\w.-]+\/story\/(\d+)(?:\/[\w-]*)?\/?(?:[?#].*)?$/;
const JIRA_URL = /^https:\/\/([\w.-]+)\/browse\/([A-Z][A-Z0-9]{1,9}-\d+)\/?(?:[?#].*)?$/;

/** A link that is itself a pull request, issue, story or ticket, as a chip:
 *  the whole page, not a file or a comment under it (those stay links). A
 *  Jira link counts on the chat's own site. */
export function urlRef(url: string, ctx: RefCtx): Ref | null {
  let m: RegExpExecArray | null;
  if ((m = GH_URL.exec(url))) return { kind: "gh", label: ghLabel(m[1], m[3], ctx.repo), href: url, repo: m[1], n: m[3] };
  if ((m = SC_URL.exec(url))) return { kind: "sc", label: `sc-${m[1]}`, href: url };
  if ((m = JIRA_URL.exec(url)) && host(ctx.jira) && m[1].toLowerCase() === host(ctx.jira).toLowerCase()) {
    return { kind: "jira", label: m[2], href: url };
  }
  return null;
}

/** A markdown link drawn as a chip: when its text only names the ref
 *  ([#412](…), [PR #412](…), [ABC-123](…), or the URL again). Other text
 *  ("the fix") stays a link, since it says more than the number. */
export function linkRef(text: string, href: string, ctx: RefCtx): Ref | null {
  const r = urlRef(href, ctx);
  if (!r) return null;
  const t = text.trim().replace(/^(?:PR|pull request|issue|story|ticket)\s*/i, "");
  const num = /\d+$/.exec(r.label)![0];
  const names = t === href || t === r.label || t === `#${num}` || t === num || t.toLowerCase() === r.label.toLowerCase();
  return names ? r : null;
}
