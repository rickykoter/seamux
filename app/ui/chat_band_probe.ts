// node app/ui/chat_band_probe.ts — the band a mod draws above a chat's
// composer (chat_band.ts): which Buttons a tree holds and which a hotkey
// presses, the colors a tree may name, its words, and how the chat model
// keeps the band from the relay's hello and band events.
import { bandButtons, bandColor, bandText, hotkeyButton, pressOf } from "./chat_band.ts";
import { apply, fresh } from "./chat_model.ts";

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

// A note as "You should know" draws one: a title, its text, three choices.
const btn = (key: string, label: string, hotkey: string, handle: number, extra: Record<string, unknown> = {}) =>
  ({ type: "Button", props: { key, label, hotkey, plain: true, ...extra }, press: { plugin: "cc-plugin-you-should-know", handle } });
const note = {
  type: "Box",
  props: { flexDirection: "column", borderStyle: "round", borderColor: "permission" },
  children: [
    { type: "Text", props: { bold: true }, children: ["You should know: ", { type: "Text", props: { color: "claude" }, children: ["the cache is per folder"] }] },
    { type: "Markdown", props: { text: "Each folder keeps **its own** cache." } },
    { type: "Box", props: { gap: 2 }, children: [btn("learn", "Learn more", "1", 1), btn("known", "Know this already", "2", 2), btn("dismiss", "Dismiss", "0", 3, { role: "dismiss" })] },
    { type: "Box", props: { display: "none" }, children: [btn("hidden", "Hidden", "9", 9)] },
    { type: "engine", ref: 3 },
  ],
};

eq("buttons: in order, hidden ones left out", bandButtons(note).map((b) => [b.key, b.hotkey, b.handle, b.dismiss]), [
  ["learn", "1", 1, false],
  ["known", "2", 2, false],
  ["dismiss", "0", 3, true],
]);
eq("hotkey: a digit presses its button", hotkeyButton(note, "2")?.key, "known");
eq("hotkey: 0 dismisses", hotkeyButton(note, "0")?.key, "dismiss");
eq("hotkey: a hidden button's key presses nothing", hotkeyButton(note, "9"), null);
eq("hotkey: no button on it", hotkeyButton(note, "5"), null);
eq("hotkey: not a hotkey", hotkeyButton(note, "Enter"), null);
const twice = { type: "Box", children: [btn("a", "A", "w", 1), btn("b", "B", "w", 2)] };
eq("hotkey: the later of two wins, as on the terminal", hotkeyButton(twice, "W")?.key, "b");
eq("hotkey: an empty band", hotkeyButton(null, "1"), null);

eq("press: a well-formed handler", pressOf(btn("a", "A", "", 4)), { plugin: "cc-plugin-you-should-know", handle: 4 });
eq("press: no plugin", pressOf({ press: { handle: 4 } }), null);
eq("press: a handle that is not a whole number", pressOf({ press: { plugin: "p", handle: 1.5 } }), null);
eq("buttons: one without a handler is not pressable", bandButtons({ type: "Button", props: { label: "X", hotkey: "1" } }), []);

eq("text: the words a screen reader hears", bandText(note), "You should know: the cache is per folder Each folder keeps **its own** cache. Learn more Know this already Dismiss");

eq("color: a theme key", bandColor("claude"), "var(--ef-text-orange)");
eq("color: an Ink name, bright", bandColor("redBright"), "var(--ef-text-red)");
eq("color: an ansi name", bandColor("ansi:green"), "var(--ef-text-green)");
eq("color: hex", bandColor("#a0b1c2"), "#a0b1c2");
eq("color: rgb", bandColor("rgb(10, 20, 30)"), "rgb(10, 20, 30)");
eq("color: a background tint", bandColor("error", true), "var(--ef-bg-red)");
eq("color: nothing it does not know", bandColor("url(x)"), null);
eq("color: no style injection", bandColor("red; background: url(x)"), null);
eq("color: not an object key", bandColor("constructor"), null);
eq("color: not a string", bandColor(7), null);

// The model: the band from hello, then from band events; gone with the relay.
const c = fresh();
apply(c, { op: "hello", next_seq: 0, protocol: 3, band: note });
eq("model: hello brings the band", (c.band as { type?: string } | null)?.type, "Box");
apply(c, { op: "event", event: { seq: 0, kind: "band", tree: null } });
eq("model: a band event empties it", c.band, null);
apply(c, { op: "event", event: { seq: 1, kind: "band", tree: note } });
eq("model: a band event draws it", c.band !== null, true);
apply(c, { op: "event", event: { seq: 1, kind: "band", tree: null } });
eq("model: a replayed event changes nothing", c.band !== null, true);
apply(c, { op: "event", event: { seq: 2, kind: "band", tree: ["not", "a", "tree"] } });
eq("model: only an object is a tree", c.band, null);
apply(c, { op: "event", event: { seq: 3, kind: "band", tree: note } });
apply(c, { op: "relay_gone" });
eq("model: the band goes with the relay", c.band, null);
const h = fresh();
apply(h, { op: "hello", next_seq: 0, protocol: 3 });
eq("model: an older relay's hello has no band", h.band, null);

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
