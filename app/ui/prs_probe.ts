// node app/ui/prs_probe.ts — the Wake's PR grouping (prs.ts), a
// pure module, which Node runs as TypeScript.
import { age, badgeOf, byUrl, groupOf, type Pr } from "./prs.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

const pr = (n: number, state: string, c: [number, number, number, number] | null, extra: Partial<Pr> = {}): Pr => ({
  n, url: `https://github.com/o/r/pull/${n}`, title: `pr ${n}`, state,
  checks: c && { fail: c[0], run: c[1], pass: c[2], gate: c[3], unseen: 0 }, ...extra,
});

ok("an open red PR needs you", groupOf(pr(1, "open", [1, 0, 3, 0])) === "you");
ok("changes requested needs you", groupOf(pr(2, "open", [0, 0, 3, 0], { review: "CHANGES_REQUESTED" })) === "you");
ok("a conflict needs you", groupOf(pr(3, "open", [0, 0, 1, 0], { conflict: true })) === "you");
ok("a gate check needs people", groupOf(pr(4, "open", [0, 0, 3, 1])) === "people");
ok("a required review needs people", groupOf(pr(5, "open", [0, 0, 3, 0], { review: "REVIEW_REQUIRED" })) === "people");
ok("a red draft stays a draft", groupOf(pr(6, "draft", [2, 0, 0, 0])) === "draft");
ok("a draft waits on review without being people", groupOf(pr(7, "draft", [0, 1, 1, 0], { review: "REVIEW_REQUIRED" })) === "draft");
ok("a draft's gate check is people", groupOf(pr(8, "draft", [0, 0, 1, 1])) === "people");
ok("crew-sync's group wins over the local copy of the rule", groupOf(pr(13, "open", [1, 0, 0, 0], { group: "people" })) === "people" &&
  groupOf(pr(14, "open", [1, 0, 0, 0], { group: "nonsense" })) === "you");
ok("merged and closed are done", groupOf(pr(9, "merged", null)) === "done" && groupOf(pr(10, "closed", null)) === "done");

const all = [pr(1, "open", [1, 0, 3, 0]), pr(4, "open", [0, 0, 3, 1]), pr(6, "draft", [2, 0, 0, 0]), pr(11, "open", [0, 0, 2, 0], { review: "APPROVED" }),
  pr(9, "merged", null), pr(12, "merged", null), pr(10, "closed", null)];
const now = Date.parse("2026-11-12T12:00:00Z");
ok("age reads minutes, hours, days", age("2026-11-12T11:55:00Z", now) === "5m" && age("2026-11-12T10:00:00Z", now) === "2h" && age("2026-11-09T12:00:00Z", now) === "3d" && age("", now) === "");
const map = byUrl(all);
ok("a Wake row finds its PR by URL", map.get("https://github.com/o/r/pull/4")?.n === 4 && map.size === all.length);
ok("a row badge says the state, red only when a check failed",
  badgeOf(pr(1, "open", [1, 0, 3, 0])).cls === "bad" && badgeOf(pr(4, "open", [0, 0, 3, 1])).cls === "wait" &&
  badgeOf(pr(9, "merged", null)).text === "merged" && badgeOf(pr(11, "open", [0, 0, 2, 0])).cls === "ok");

console.log(`prs probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
