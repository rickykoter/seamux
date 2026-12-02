// node app/ui/boardcss_probe.ts: the board's styles for a shadow root (boardcss.ts).
import { readFileSync } from "node:fs";
import { shadowCss, takeApart } from "./boardcss.ts";

let failed = 0;
let n = 0;
const ok = (name: string, pass: boolean, got?: unknown) => {
  n++;
  if (!pass) failed++;
  console.log(`  ${pass ? "ok  " : "FAIL"} ${name}${pass || got === undefined ? "" : `: ${JSON.stringify(got)}`}`);
};

{
  const out = shadowCss(':root { --a: 1 }\n:root:not([data-theme="dark"]) { --b: 2 }\n:root[data-theme="light"] .x{c:1}\n@media (x){:root:not([data-theme="dark"]) .sig{d:1}}');
  ok("every :root form is the host", !out.includes(":root"), out);
  ok("the theme as the host's own attribute", out.includes(':host(:not([data-theme="dark"]))') && out.includes(':host([data-theme="light"]) .x'), out);
}
{
  const out = shadowCss("*{box-sizing:border-box}\nhtml,body{margin:0}\nhtml{overscroll-behavior:none}\nbody{display:flex;min-height:100vh;\n  padding:0}\n.body{x:1}\n.row .body{y:1}");
  ok("html and body are the host and the body wrapper", out.includes(":host,#board-body{margin:0}") && out.includes(":host{overscroll") && out.includes("#board-body{display:flex"), out);
  ok("a column, not the window", out.includes("min-height:100%") && !out.includes("100vh"), out);
  ok("a class named body is left alone", out.includes(".body{x:1}") && out.includes(".row .body{y:1}"), out);
}
{
  // The real page: nothing of the page is left, and its markup comes out whole.
  const page = readFileSync(new URL("../../crew/board/board.html", import.meta.url), "utf8");
  const { css, body } = takeApart(page);
  // Comments are prose ("the body, a wash over"): only the rules count.
  const out = shadowCss(css).replace(/\/\*[\s\S]*?\*\//g, "");
  ok("board.html has styles and a body", css.length > 10_000 && body.includes('id="rows"') && body.includes('id="shelf"'));
  ok("no :root, html{ or body{ is left in it", !/:root|(^|[\s,}])(html|body)\s*[,{]/.test(out), out.match(/.{40}(:root|[\s,}](html|body)\s*[,{]).{20}/)?.[0]);
  ok("the sprites' keyframes come along", out.includes("@keyframes sp-perk"));
}

console.log(`boardcss probe: ${n - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
