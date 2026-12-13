// The keys sheet (ui/keys.ts) lists every window shortcut shell.rs registers
// (sheet_keys), under the keys it really is. A shortcut added, moved or
// dropped there without the sheet fails the build, so the sheet cannot go
// stale.
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const shell = read("../crates/seamux-app/src/shell.rs");
const sheet = read("../ui/keys.ts");

const body = /fn sheet_keys\(\)[^{]*\{([\s\S]*?)\n\}/.exec(shell)?.[1];
if (!body) {
  console.error("keys.check: no fn sheet_keys in shell.rs. Point this check at where the window's shortcuts live now.");
  process.exit(1);
}
const registered = [...body.matchAll(/\("([^"]+)",\s*"([^"]+)"\)/g)].map((m) => ({ accel: m[1], name: m[2] }));
const listed = new Map([...sheet.matchAll(/keys:\s*"([^"]+)",\s*what:\s*"[^"]*",\s*sheet:\s*"([^"]+)"/g)].map((m) => [m[2], m[1]]));

const MOD = { CmdOrCtrl: "⌘", Command: "⌘", Cmd: "⌘", Control: "⌃", Ctrl: "⌃", Shift: "⇧", Alt: "⌥", Option: "⌥" };
const KEY = { BracketRight: "]", BracketLeft: "[", Period: ".", Slash: "/", Comma: ",", Semicolon: ";", Quote: "'", Backquote: "`", Minus: "-", Equal: "=", Tab: "Tab", Space: "Space", Escape: "Esc", Enter: "Enter" };
/** An accelerator or a sheet's label, as its modifiers (sorted) and its key. */
const fromAccel = (a) => {
  const parts = a.split("+");
  const key = parts.pop();
  const k = KEY[key] ?? (/^Key([A-Z])$/.exec(key)?.[1] ?? /^Digit(\d)$/.exec(key)?.[1] ?? key);
  return [...parts.map((p) => MOD[p] ?? `?${p}`)].sort().join("") + k;
};
const fromLabel = (l) => [...l.replace(/[^⌘⌃⇧⌥]/g, "")].sort().join("") + l.replace(/[⌘⌃⇧⌥]/g, "");

const wrong = [];
for (const { accel, name } of registered) {
  const label = listed.get(name);
  if (!label) wrong.push(`${accel} ("${name}") is not on the sheet`);
  else if (fromLabel(label) !== fromAccel(accel)) wrong.push(`"${name}" is ${accel} in shell.rs but ${label} on the sheet`);
}
for (const name of listed.keys()) if (!registered.some((r) => r.name === name)) wrong.push(`the sheet lists "${name}", which shell.rs no longer registers`);
if (!registered.length) wrong.push("sheet_keys lists no shortcuts this check can read");
if (wrong.length) {
  console.error(`keys.check: ${wrong.join("; ")}. Bring SHEET in ui/keys.ts in line with sheet_keys in crates/seamux-app/src/shell.rs.`);
  process.exit(1);
}
