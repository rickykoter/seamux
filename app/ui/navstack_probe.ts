// node app/ui/navstack_probe.ts: back and forward (navstack.ts).
import { readFileSync } from "node:fs";
import { NavStack, pagePath, samePage, type Stop } from "./navstack.ts";

let failed = 0;
let n = 0;
const ok = (name: string, pass: boolean) => {
  n++;
  if (!pass) failed++;
  console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`);
};
const all = () => true;
const at = (s: NavStack<Stop>) => `${s.current()?.key}${s.current()?.path ?? ""}`;

{
  const s = new NavStack<Stop>();
  ok("empty: nowhere to go", !s.go(-1, all) && !s.go(1, all));
  s.visit({ key: "wake" });
  s.visit({ key: "plan", path: "/plan/x" });
  s.visit({ key: "plan", path: "/plan/x" });
  s.visit({ key: "plan", path: "/plan/x#risks" });
  ok("back: within the page first", s.go(-1, all)?.path === "/plan/x");
  ok("back: then the tab before; the same place twice was one stop", s.go(-1, all)?.key === "wake");
  ok("back: no further than the first", !s.go(-1, all) && at(s) === "wake");
  ok("forward again", s.go(1, all)?.path === "/plan/x" && s.go(1, all)?.path === "/plan/x#risks" && !s.go(1, all));
  s.go(-1, all);
  s.visit({ key: "review", path: "/review/r" });
  ok("a new place drops what was ahead", !s.peek(1, all) && s.peek(-1, all)?.path === "/plan/x");
}
{
  const s = new NavStack<Stop>();
  for (const key of ["a", "gone", "b"]) s.visit({ key });
  ok("a closed tab is stepped over", s.go(-1, (x) => x.key !== "gone")?.key === "a");
  ok("and peeking moves nothing", s.peek(1, all)?.key === "gone" && at(s) === "a");
}
{
  const s = new NavStack<Stop>();
  s.visit({ key: "r" });
  s.visit({ key: "r", path: "/review/r#overview" });
  ok("a page's first word of where it is fills its stop in", at(s) === "r/review/r#overview" && !s.peek(-1, all));
  s.amend("r", "/review/r#file=a");
  s.amend("other", "/x");
  ok("amend: only the stop it names", at(s) === "r/review/r#file=a");
  s.leave("r", 240);
  s.visit({ key: "r", path: "/review/r#file=b" });
  ok("the scroll a place was left at comes back with it", s.go(-1, all)?.y === 240);
  for (let i = 0; i < 100; i++) s.visit({ key: "k" + i });
  let back = 0;
  while (s.go(-1, all)) back++;
  ok("it keeps a bounded number of stops", back === 59);
}
{
  ok("paths: seamux's pages", pagePath("/plan/x?a=1#inc-2") !== null && pagePath("/runs/s-1") !== null);
  for (const bad of ["//evil.example/plan/x", "/plan-evidence/x/y", "https://evil.example/plan/x", "/plan//evil", "/plan/../do", "/open", "", 4, "/plan/\\evil"])
    ok(`paths: not ${JSON.stringify(bad)}`, pagePath(bad) === null);
  ok("samePage: only the # differs", samePage("/review/r?t=1#a", "/review/r?t=1#b") && !samePage("/plan/a", "/plan/b"));
}
{
  const shell = readFileSync(new URL("../crates/seamux-app/src/shell.rs", import.meta.url), "utf8");
  for (const [k, v] of [["BracketLeft", "back"], ["BracketRight", "forward"]])
    ok(`keys: ${k} is ${v}`, shell.includes(`("CmdOrCtrl+${k}", "${v}")`));
  ok("keys: ⌃Tab steps the tabs", shell.includes(`("Control+Tab", "next")`) && shell.includes(`("Control+Shift+Tab", "prev")`));
}
console.log(`navstack probe: ${n - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
