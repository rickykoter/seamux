// node app/ui/chat_paths_probe.ts — which path-like tokens in chat text and
// inline code become path candidates (chat_paths.ts), and which stay text.
import { codePathCandidate, pathSplit, type PathCand } from "./chat_paths.ts";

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

const cands = (text: string) =>
  pathSplit(text).filter((p): p is PathCand => typeof p !== "string").map((p) => p.raw);
const marked = (text: string) =>
  pathSplit(text).map((p) => (typeof p === "string" ? p : `[${p.label}]`)).join("");

// Rooted & explicit paths
eq("absolute directory", cands("See /Users/me/code/seamux."), ["/Users/me/code/seamux"]);
eq("home-relative directory", cands("Open ~/code/seamux for details"), ["~/code/seamux"]);
eq("dot-relative video", cands("Saved to ./out/demo.mp4!"), ["./out/demo.mp4"]);
eq("parent-relative image", cands("Compare ../shots/before.png and ../shots/after.webp"), ["../shots/before.png", "../shots/after.webp"]);
eq("trailing punctuation stays outside", marked("Look at /tmp/clip.mov."), "Look at [/tmp/clip.mov].");
eq("trailing slash preserved for dirs", cands("Files live in app/ui/ now"), ["app/ui/"]);

// Relative & bare media filenames
eq("relative dir without trailing slash", cands("Check app/crates/seamux-app"), ["app/crates/seamux-app"]);
eq("bare image filename", cands("Attached screenshot.PNG and diagram.svg"), ["screenshot.PNG", "diagram.svg"]);
eq("bare video filename", cands("Watch walkthrough.webm or take.m4v"), ["walkthrough.webm", "take.m4v"]);

// @ mentions, any file, with their lines
eq("mention: a file with lines", marked("Why does @app/ui/chat.ts#L4-12 redraw?"), "Why does [@app/ui/chat.ts#L4-12] redraw?");
eq("mention: a bare name, and its full stop outside", marked("See @README.md."), "See [@README.md].");
eq("mention: quoted, for a space", cands('Use @"my notes/to do.md#L2" and @~/code/x.rs'), ['@"my notes/to do.md#L2"', "@~/code/x.rs"]);
eq("mention: an email is none", cands("Mail sam@example.com"), []);

// Non-paths stay plain text
eq("URLs are not paths", cands("Visit https://github.com/octo/shop/tree/main"), []);
eq("numeric ratios and dates stay text", cands("Passed 3/5 checks on 12/15/2026"), []);
eq("plain prose stays text", cands("Open Finder or GitHub for directories"), []);
eq("non-media bare filename stays text", cands("Edit main.rs and chat.ts"), []);

// Inline code candidates
eq("code: rooted path with spaces", codePathCandidate("~/Desktop/Screen Recording 2026.mov"), "~/Desktop/Screen Recording 2026.mov");
eq("code: relative dir", codePathCandidate("app/ui"), "app/ui");
eq("code: bare media file", codePathCandidate("demo.mp4"), "demo.mp4");
eq("code: shell command rejected", codePathCandidate("ls -la /tmp && echo hi"), null);
eq("code: URL rejected", codePathCandidate("https://github.com/octo/shop"), null);
eq("code: non-media bare file rejected", codePathCandidate("chat.ts"), null);
eq("code: numeric ratio rejected", codePathCandidate("3/5"), null);
eq("code: bare root and dot prefixes rejected", [codePathCandidate("/"), codePathCandidate("./"), codePathCandidate("../"), codePathCandidate("~/")], [null, null, null, null]);

console.log(`chat_paths_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
