// node app/ui/connections_probe.ts — what the Connections page's rows say and
// offer (connections_model.ts), a pure module, which Node runs as TypeScript.
import { acts, headline, needs, saved, TICKETS, words, type Conn } from "./connections_model.ts";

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
const labels = (c: Conn) => acts(kind(c.id), c).map((a) => a.label).join();

ok("the four settings, in the app's order", TICKETS.map((k) => k.id).join() === "jira,shortcut,github_issues,beads");

const jira = conn("jira", true, "acme.atlassian.net");
ok("Jira on says its address", words(kind("jira"), jira).state === "On" && words(kind("jira"), jira).rest === "acme.atlassian.net");
ok("and offers Edit", labels(jira) === "Edit");
const sc = conn("shortcut", false);
ok("Shortcut off says what it would link", words(kind("shortcut"), sc).state === "Off" && /sc-1234/.test(words(kind("shortcut"), sc).rest));
ok("and offers Set up", labels(sc) === "Set up");
ok("only typed settings have a field", TICKETS.filter((k) => k.field).map((k) => k.id).join() === "jira,shortcut");

const gh = (on: boolean) => acts(kind("github_issues"), conn("github_issues", on))[0];
ok("GitHub issues turns off from its row", JSON.stringify(gh(true)) === JSON.stringify({ label: "Turn off", does: "set", value: "false" }), gh(true));
ok("and on", JSON.stringify(gh(false)) === JSON.stringify({ label: "Turn on", does: "set", value: "true" }), gh(false));

const noBd = conn("beads", true, "", "bd");
ok("Beads says bd is missing", words(kind("beads"), noBd).state === "Needs the bd command" && words(kind("beads"), noBd).tone === "ask");
ok("and can be checked again or turned off", labels(noBd) === "Turn off,Check again", labels(noBd));
ok("Beads off is plain off, bd or not", words(kind("beads"), conn("beads", false)).state === "Off");

ok("nothing to look at says nothing", headline([jira, sc]) === "" && needs([jira, sc]) === 0);
ok("one", headline([jira, noBd]) === "1 needs a look");
ok("two", headline([noBd, conn("notion", true, "", "page")]) === "2 need a look");
ok("a connection turned off needs nothing", needs([conn("beads", false, "", "bd")]) === 0);
ok("a save is said", saved(kind("jira"), jira) === "Jira is on." && saved(kind("shortcut"), sc) === "Shortcut is off.");

console.log(`connections_probe: ${pass} ok, ${fail} failed`);
process.exit(fail ? 1 : 0);
