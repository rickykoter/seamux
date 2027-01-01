// node app/ui/seen_probe.ts: the timer that stops while the window is hidden (seen.ts).
import { mock } from "node:test";

let failed = 0;
let n = 0;
const ok = (name: string, pass: boolean) => {
  n++;
  if (!pass) failed++;
  console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`);
};

// The little of a page that seen.ts reads.
const doc = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} as Record<string, string> } });
const win = new EventTarget();
Object.assign(globalThis, { document: doc, window: win });
const host = (state: string) => {
  doc.documentElement.dataset.appState = state;
  win.dispatchEvent(new Event("seamux:app-activity"));
};
mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_400 });
const { everyShown } = await import("./seen.ts");

{
  const at: number[] = [];
  const stop = everyShown(() => at.push(Date.now()), 1000);
  mock.timers.tick(599);
  ok("nothing before the clock's next second", at.length === 0);
  mock.timers.tick(1);
  ok("the first tick is on the second", at.join() === "11000");
  const late: number[] = [];
  mock.timers.tick(300);
  const stopLate = everyShown(() => late.push(Date.now()), 1000);
  mock.timers.tick(700);
  ok("one started later ticks with it", at.at(-1) === 12_000 && late.join() === "12000");
  stopLate();

  host("inactive");
  mock.timers.tick(1000);
  ok("behind another app it still ticks: the window can be seen", at.at(-1) === 13_000);
  host("hidden");
  const before = at.length;
  mock.timers.tick(60_000);
  ok("hidden, it does not tick", at.length === before);
  mock.timers.tick(250);
  host("active");
  ok("shown again, it ticks at once", at.length === before + 1 && at.at(-1) === 73_250);
  mock.timers.tick(750);
  ok("and goes on, on the second", at.length === before + 2 && at.at(-1) === 74_000);

  stop();
  const end = at.length;
  mock.timers.tick(5000);
  host("hidden");
  host("active");
  ok("stopped, neither time nor the window brings it back", at.length === end);
}

{
  let times = 0;
  const stop = everyShown(() => {
    times++;
    stop();
  }, 1000);
  mock.timers.tick(5000);
  ok("a tick can stop its own timer", times === 1);
}

{
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  let times = 0;
  const stop = everyShown(() => times++, 1000);
  mock.timers.tick(5000);
  ok("started while hidden, it waits", times === 0);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  ok("and starts as the page shows", times === 1);
  stop();
}

console.log(failed ? `${failed} of ${n} failed` : `all ${n} ok`);
process.exit(failed ? 1 : 0);
