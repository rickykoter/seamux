// Checks reclaim_many_model.ts with no page: node app/ui/reclaim_many_probe.ts
import { bytes, copyAt, human, judge, sum, unknown, type Outcome, type Row } from "./reclaim_many_model.ts";

let bad = 0;
const is = (name: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` :: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const fail = (text: string, forceable: string | null) => ({ kind: "fail" as const, text, hint: null, forceable });
const report = (checks: ReturnType<typeof fail>[], blockers = checks.length) => ({
  worktree: "/w/a", branch: "dev/a", size: "1.5G", base: "origin/main", workspace: null, plan: null, sandbox: null, remove: [], blockers,
  checks: [{ kind: "pass" as const, text: "clean", hint: null }, ...checks],
});

is("no blocker is ready, with its size", judge(report([]), "dev/a"), { ready: true, why: [], force: null, keeps: [], bytes: 1.5 * 1024 ** 3 });
const all = judge(report([fail("2 commit(s) not in origin/main — not merged", "merged"), fail("1 uncommitted change(s)", "dirty"), fail("3 ignored file(s) would be deleted with it: .env", "ignored"),
  fail("plan one is delivery", "plan:one"), fail("plan two is implementing; two is a workstream of the fam family, which is not done", "plan:two")]), "dev/a");
is("every guard it can get past is named, each plan by its own", all.force, ["merged", "dirty", "ignored", "plan:one", "plan:two"]);
is("and the confirm says what each keeps, and names each plan and family", all.keeps, [
  "the branch dev/a is kept, with 2 commits not on the base", "1 uncommitted change goes into a git stash", "3 ignored files move to ~/.claude/crew/reclaimed",
  "overrides a plan that is not done: plan one is delivery",
  "overrides a plan that is not done: plan two is implementing; two is a workstream of the fam family, which is not done"]);
const stuck = judge(report([fail("1 uncommitted change(s)", "dirty"), fail("an agent is mid-turn in a", null)]), "dev/a");
is("one guard nothing gets past and it cannot be forced", [stuck.ready, stuck.force, stuck.keeps, stuck.why.length], [false, null, [], 2]);
is("a guard from an older crew, with no forceable, neither", judge(report([{ kind: "fail", text: "x", hint: null } as never]), "dev/a").force, null);
is("a count with no failed check is not ready", judge(report([], 1), "dev/a").ready, false);
const other = judge(report([]), "dev/landed");
is("one switched to another branch since, clean or not, is neither ready nor forced", [other.ready, other.force, other.why], [false, null, ["It is on dev/a now, not the branch that merged"]]);
is("no report is not ready and cannot be forced", [unknown("gone").ready, unknown("gone").force, unknown("gone").why], [false, null, ["Couldn't check it: gone"]]);
is("du's sizes read", ["0B", " 12K", "184M", "2.1G", null, "?"].map(bytes), [0, 12288, 184 * 1024 ** 2, 2.1 * 1024 ** 3, 0, 0]);
is("and sums say themselves short", [0, 900, 12288, 184 * 1024 ** 2, 1000 * 1024 ** 2, 61.4 * 1024 ** 3].map(human), ["0 B", "900 B", "12 KB", "184 MB", "1 GB", "61 GB"]);

const row = (branch: string): Row => ({ path: `/w/${branch}`, branch, pr: 1, repo: "/r", ws: null, name: null });
const went = (branch: string, ok: boolean, ...steps: [string, string][]): Outcome => ({ row: row(branch), ok, bytes: 100, moved: branch === "b", steps: steps.map(([kind, text]) => ({ kind: kind as "done", text })) });
const s = sum([went("a", true, ["done", "removed worktree /w/a"]), went("b", true, ["done", "what was kept is listed in /h/.claude/crew/reclaimed/b-1/manifest.json"]),
  went("c", false, ["note", "1 blocker(s)"], ["error", "an agent is mid-turn in c"]), went("d", false)]);
is("the end counts what went and the space, of those that went", [s.went, s.bytes], [2, 200]);
is("and says when some of it only moved", [s.moved, sum([went("a", true)]).moved], [true, false]);
is("says where the copies are", s.copies, [{ branch: "b", at: "/h/.claude/crew/reclaimed/b-1" }]);
is("and why each other one stayed", s.stayed, [{ branch: "c", why: "an agent is mid-turn in c" }, { branch: "d", why: "crew-reclaim stopped without saying why" }]);
is("a run that kept nothing has no copy", copyAt([{ kind: "done", text: "reclaimed 2G" }]), null);
console.log(bad ? `${bad} failed` : "all ok");
process.exit(bad ? 1 : 0);
