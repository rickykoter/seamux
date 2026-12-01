// native.ts WideFit sets viewport.scrollBarWidth, which xterm's typings do not
// have, to take back the strip the fit addon keeps for a scrollbar. An upgrade
// that moves it would bring the strip back and say nothing: fail the build.
import fs from "node:fs";

const lib = (p) => fs.readFileSync(new URL(`../node_modules/@xterm/${p}`, import.meta.url), "utf8");
const gone = [];
if (!/\.viewport\.scrollBarWidth/.test(lib("addon-fit/lib/addon-fit.js"))) gone.push("addon-fit no longer reads viewport.scrollBarWidth");
if (!/this\.scrollBarWidth=/.test(lib("xterm/lib/xterm.js"))) gone.push("xterm's viewport no longer has scrollBarWidth");
if (gone.length) {
  console.error(`fit.check: ${gone.join("; ")}. Rework WideFit in ui/native.ts.`);
  process.exit(1);
}
