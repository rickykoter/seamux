// Checks pins.ts with no page: node app/ui/pins_probe.ts
import { act, onBoard, parse, type Pin } from "./pins.ts";

let bad = 0;
const is = (name: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` :: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const rows = ["a", "b", "c", "d"].map((id) => ({ id, cwd: `/w/${id}` }));
const ids = (p: Pin[]): string => p.map((x) => x.id).join("");
const pin = (...xs: string[]): Pin[] => xs.map((id) => ({ id, cwd: `/w/${id}` }));

is("what does not read is no pins", [parse(null), parse("{"), parse('{"a":1}'), parse('[1,{"id":""}]')], [[], [], [], []]);
is("a kept list reads back", parse(JSON.stringify(pin("a", "b"))), pin("a", "b"));
is("a pin goes last", ids(act(pin("a"), rows, "b", "pin")), "ab");
is("a fourth pin is refused", ids(act(pin("a", "b", "c"), rows, "d", "pin")), "abc");
is("pinning twice changes nothing", ids(act(pin("a", "b"), rows, "a", "pin")), "ab");
is("a gone workspace gives its place to a new pin", ids(act(pin("a", "gone", "b"), rows, "c", "pin")), "abc");
is("until then its pin is kept", ids(act(pin("a", "gone"), rows, "d", "stay")), "agone");
is("unpin", ids(act(pin("a", "b"), rows, "a", "unpin")), "b");
is("up, down and to a place", [ids(act(pin("a", "b", "c"), rows, "c", "up")), ids(act(pin("a", "b", "c"), rows, "a", "down")), ids(act(pin("a", "b", "c"), rows, "a", "to", 2))], ["acb", "bac", "bca"]);
is("past either end stays put", [ids(act(pin("a", "b"), rows, "a", "up")), ids(act(pin("a", "b"), rows, "b", "down")), ids(act(pin("a", "b"), rows, "a", "to", 9))], ["ab", "ab", "ab"]);
const snoozed = rows.map((r) => (r.id === "a" ? { ...r, tuck: "snooze" } : r));
is("with the first one hidden, moves count the cards shown and it keeps its slot", [ids(act(pin("a", "b", "c"), snoozed, "b", "to", 1)), ids(act(pin("a", "b", "c"), snoozed, "c", "up")), ids(act(pin("a", "b", "c"), snoozed, "b", "up"))], ["acb", "acb", "abc"]);
is("a hidden one can be unpinned and still counts to three", [ids(act(pin("a", "b"), snoozed, "a", "unpin")), ids(act(pin("a", "b", "c"), snoozed, "d", "pin"))], ["b", "abc"]);
is("a workspace back under a new id keeps its pin", onBoard(pin("a"), [{ id: "new", cwd: "/w/a" }]), [{ id: "new", cwd: "/w/a" }]);
is("a second workspace in the same worktree does not take it", ids(onBoard(pin("a"), [{ id: "x", cwd: "/w/a" }, { id: "a", cwd: "/w/a" }])), "a");
is("a family's child is not pinned apart from it", [ids(act([], [{ id: "k", cwd: "/w/k", famkid: true } as never], "k", "pin"))], [""]);
console.log(bad ? `${bad} failed` : "all ok");
process.exit(bad ? 1 : 0);
