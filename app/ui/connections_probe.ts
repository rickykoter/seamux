// node app/ui/connections_probe.ts — what the Connections page says and
// offers (connections_model.ts), a pure module, which Node runs as TypeScript.
import { CONTENTS, headline, needs, notionError, notionShows, notionWords, pageWords, saved, searchedWords, TICKETS, words, type Conn, type Notion, type Page } from "./connections_model.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}
const kind = (id: string) => TICKETS.find((k) => k.id === id)!;
const conn = (id: string, on: boolean, value = "", missing = ""): Conn => ({ id, on, value, missing });
const said = (c: Conn) => words(kind(c.id), c);

ok("the four settings, in the app's order", TICKETS.map((k) => k.id).join() === "jira,shortcut,github_issues,beads");
ok("only typed settings have a field", TICKETS.filter((k) => k.field).map((k) => k.id).join() === "jira,shortcut");
const jira = conn("jira", true, "acme.atlassian.net");
ok("Jira on says its address", said(jira).state === "On" && said(jira).rest === "acme.atlassian.net" && said(jira).tone === "good");
const sc = conn("shortcut", false);
ok("Shortcut off is plain off", said(sc).state === "Off" && said(sc).tone === "quiet");
const noBd = conn("beads", true, "", "bd");
ok("Beads says bd is missing", said(noBd).state === "Needs the bd command" && said(noBd).tone === "ask");
ok("Beads off is plain off, bd or not", said(conn("beads", false, "", "bd")).state === "Off");
ok("a save is said", saved(kind("jira"), jira) === "Jira is on." && saved(kind("shortcut"), sc) === "Shortcut is off.");

const ago = (iso: string) => `(${iso})`;
const page = (o: Partial<Page> = {}): Page => ({ slug: "a", title: "A", url: "u", keep_sync: true, synced_at: "t1", sync_error: "", gone: false, ...o });
const notion = (o: Partial<Notion> = {}, title = "Eng / Voyages"): Notion => ({
  setup: { parent_id: "p", parent_title: title, parent_url: "u", contents: ["plans"], account: "Acme", checked_at: "t0" }, error: "", pages: [], ...o,
});
const w = (n: Notion) => notionWords(n, ago);
ok("Notion set up says when it was checked", w(notion()).state === "Ready" && w(notion()).rest === "Checked (t0)");
ok("not set up is off, and nothing to look at", w(notion({ setup: null })).state === "Off" && needs([], notion({ setup: null, error: "signed-out" })) === 0);
const out = notion({ error: "signed-out", pages: [page(), page({ keep_sync: false }), page({ gone: true })] });
ok("signed out says so, and how many wait", w(out).state === "Not signed in" && /1 voyage waits\. Nothing is lost\.$/.test(w(out).rest), w(out));
ok("and shows Sign in", notionShows(out) === "sign-in");
const gone = notion({ error: "missing", pages: [page(), page()] });
ok("a missing page is named", w(gone).tone === "bad" && w(gone).rest.startsWith("Notion can't open Eng / Voyages.") && /2 voyages wait/.test(w(gone).rest), w(gone));
ok("and shows Pick a page", notionShows(gone) === "pick");
ok("a page with no title has a name", /open Untitled page\./.test(w(notion({ error: "missing" }, " ")).rest));
ok("any other trouble keeps its words and the setup", w(notion({ error: "no answer" })).rest === "no answer" && notionShows(notion({ error: "no answer" })) === "setup");
ok("signed out before any setup shows Sign in too", notionShows(notion({ setup: null, error: "signed-out" })) === "sign-in");
ok("codes become words", !/signed-out|missing/.test(notionError("signed-out") + notionError("missing")) && notionError("x") === "x");
ok("what goes, in the store's order", CONTENTS.map(([id]) => id).join() === "plans,decisions,pull_requests,reviews");

const p = (o: Partial<Page>) => pageWords(page(o), ago);
ok("a page says when it synced", p({}).text === "Synced (t1)" && p({ synced_at: null }).text === "Not synced yet");
ok("or that it doesn't", p({ keep_sync: false }).text === "Keep in sync is off");
ok("or what went wrong, the worst first", p({ sync_error: "slow", keep_sync: false }).tone === "ask" && p({ gone: true, sync_error: "slow" }).tone === "bad");

ok("a searched place says how it stands, and signed out is no trouble", (["", "in", "out", "down", "error"] as const).map((is) => `${searchedWords("Google Drive", { is }).state}/${searchedWords("Google Drive", { is }).tone}`).join() === "Checking…/quiet,Ready/good,Not signed in/quiet,Didn't connect/ask,Couldn't check/ask");
ok("and by its own name", (["out", "down"] as const).every((is) => /\bSlack\b/.test(searchedWords("Slack", { is }).rest) && !/Drive/.test(searchedWords("Slack", { is }).rest)));
ok("nothing to look at says nothing", headline([jira, sc], notion()) === "" && headline([], null) === "");
ok("one", headline([jira, noBd], notion()) === "1 needs a look");
ok("two, Notion's too", headline([noBd], gone) === "2 need a look");

console.log(`connections_probe: ${pass} ok, ${fail} failed`);
process.exit(fail ? 1 : 0);
