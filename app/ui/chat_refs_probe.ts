// node app/ui/chat_refs_probe.ts — which words in a chat reply become ref
// chips (chat_refs.ts), and which stay text.
import { linkRef, refSplit, urlRef, type Ref, type RefCtx } from "./chat_refs.ts";

let pass = 0;
let fail = 0;
function eq(name: string, got: unknown, want: unknown): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}\n  got  ${a}\n  want ${b}`);
  }
}

const ALL: RefCtx = { repo: "octo/shop", jira: "https://acme.atlassian.net/", shortcut: "acme" };
const NONE: RefCtx = { repo: "", jira: "", shortcut: "" };
/** The refs alone, as label → href. */
const refs = (text: string, ctx: RefCtx = ALL) =>
  refSplit(text, ctx).filter((p): p is Ref => typeof p !== "string").map((r) => `${r.label} ${r.href}`);
/** The text with each ref in [brackets], to check what is left around it. */
const marked = (text: string, ctx: RefCtx = ALL) =>
  refSplit(text, ctx).map((p) => (typeof p === "string" ? p : `[${p.label}]`)).join("");

// GitHub
eq("bare #412 in the chat's repo", refs("Fixed in #412."), ["#412 https://github.com/octo/shop/issues/412"]);
eq("owner/repo#9 elsewhere", refs("see cli/cli#9876"), ["cli/cli#9876 https://github.com/cli/cli/issues/9876"]);
eq("own repo written out shows short", refs("octo/shop#77"), ["#77 https://github.com/octo/shop/issues/77"]);
eq("text around stays", marked("(#412, #413)"), "([#412], [#413])");
eq("a bare one-digit # is a list's, not an issue", refs("option #2 is better"), []);
eq("an explicit one-digit ref still counts", refs("octo/shop#2"), ["#2 https://github.com/octo/shop/issues/2"]);
eq("no repo: bare # stays text", refs("#412", NONE), []);
eq("no repo: explicit repo still counts", refs("cli/cli#12", NONE), ["cli/cli#12 https://github.com/cli/cli/issues/12"]);
for (const s of ['see @"notes #412/PROJ-12 x.md" now', "see @PROJ-12/a.md now", "see @docs/PROJ-12.md"]) eq(`an @ path is not cut up: ${s}`, refSplit(s, ALL), [s]);
eq("repo later: a bare ref waits for it", refSplit("#412", { ...NONE, repo: null }), [{ kind: "gh", label: "#412", href: "", repo: "", n: "412" }]);
eq("anchor, colour, C#, word#1 stay text", refs("#L12 #fff C#10 word#12 a&#123;"), []);
eq("a URL's fragment stays text", refs("https://x.io/a#123"), []);
eq("a hex-ish #12ab stays text", refs("#12ab"), []);

// Shortcut
eq("sc-1234", refs("tracked in sc-1234"), ["sc-1234 https://app.shortcut.com/acme/story/1234"]);
eq("SC-1234 is Shortcut's when Shortcut is on", refs("SC-1234"), ["sc-1234 https://app.shortcut.com/acme/story/1234"]);
eq("inside a branch name stays text", refs("dev/sc-1234-fix my-sc-12"), []);
eq("no workspace: sc- stays text", refs("sc-1234", { ...ALL, shortcut: "" }), []);
eq("no workspace: SC-12 can be Jira's", refs("SC-12", { ...ALL, shortcut: "" }), ["SC-12 https://acme.atlassian.net/browse/SC-12"]);

// Jira
eq("ABC-123", refs("see ABC-123."), ["ABC-123 https://acme.atlassian.net/browse/ABC-123"]);
eq("digits in the key", refs("P2P-9"), ["P2P-9 https://acme.atlassian.net/browse/P2P-9"]);
eq("standards stay text", refs("UTF-8 SHA-256 ISO-8601 CVE-2024-1234 RFC-9110 TLS-13"), []);
eq("lower case and one letter stay text", refs("abc-123 X-12 A-1"), []);
eq("a quarter, a half and CSS-3 stay text", refs("Q4-2025 H1-2 CSS-3 HTML-5"), []);
eq("a version stays text", refs("NODE-20.1"), []);
eq("in a path stays text", refs("src/ABC-123/x"), []);
eq("no site: stays text", refs("ABC-123", { ...ALL, jira: "" }), []);

// Links that are themselves a ref
eq("PR URL in own repo", urlRef("https://github.com/octo/shop/pull/412", ALL)?.label, "#412");
eq("issue URL elsewhere", urlRef("https://github.com/cli/cli/issues/9", ALL)?.label, "cli/cli#9");
eq("a PR's files page stays a link", urlRef("https://github.com/octo/shop/pull/412/files", ALL), null);
eq("a comment anchor still names the PR", urlRef("https://github.com/octo/shop/pull/412#issuecomment-1", ALL)?.label, "#412");
eq("Shortcut story URL", urlRef("https://app.shortcut.com/acme/story/1234/fix-the-thing", ALL)?.label, "sc-1234");
eq("Jira URL on the site", urlRef("https://acme.atlassian.net/browse/ABC-123", ALL)?.label, "ABC-123");
eq("Jira URL elsewhere stays a link", urlRef("https://other.atlassian.net/browse/ABC-123", ALL), null);
eq("[#412](pull url) is a chip", linkRef("#412", "https://github.com/octo/shop/pull/412", ALL)?.label, "#412");
eq("[PR #412](…) is a chip", linkRef("PR #412", "https://github.com/octo/shop/pull/412", ALL)?.label, "#412");
eq("[the fix](…) stays a link", linkRef("the fix", "https://github.com/octo/shop/pull/412", ALL), null);
eq("[ABC-123](…) is a chip", linkRef("ABC-123", "https://acme.atlassian.net/browse/ABC-123", ALL)?.label, "ABC-123");

console.log(`chat_refs_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
