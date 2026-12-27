// native.ts WideFit tells the fit addon the terminal has no scrollback, to take
// back the strip the addon keeps for a scrollbar. An addon that stops asking
// would bring the strip back and say nothing: fail the build.
import fs from "node:fs";

const lib = fs.readFileSync(new URL("../node_modules/@xterm/addon-fit/lib/addon-fit.mjs", import.meta.url), "utf8");
if (!/\._terminal\.options\.scrollback===0\?0:/.test(lib)) {
  console.error("fit.check: addon-fit no longer keeps no strip for a terminal without scrollback. Rework WideFit in ui/native.ts.");
  process.exit(1);
}
