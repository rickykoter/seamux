// node app/ui/chat_shell_probe.ts — the chat's command mode with no DOM
// (chat_shell.ts): which suggestions of Claude's are commands, how a
// command's output reads as lines, what is sent to Claude, and the
// composer's history. Node runs this file as TypeScript.
import { apply, fresh, groupTurns, localShell, RELAY_PROTOCOL } from "./chat_model.ts";
import { endWord, fenceCommand, firstWord, History, inlineCommand, outputLines, plainOutput, sendText, took, wordsToAsk } from "./chat_shell.ts";

const checks: [string, boolean, string?][] = [];
const ok = (name: string, cond: boolean, detail = "") => checks.push([name, cond, detail]);
const PATH = new Set(["git", "cargo", "npm", "gh", "ls", "make", "python3", "cd", "echo"]);
const known = (w: string) => PATH.has(w);
const unsure = () => undefined;

// ---- code fences ------------------------------------------------------------
ok("fence: a bash block runs whole", fenceCommand("cargo build\ncargo test\n", "bash", known) === "cargo build\ncargo test");
ok("fence: sh, zsh and shell are shells too", ["sh", "zsh", "shell", "Shell"].every((l) => fenceCommand("ls", l, known) === "ls"));
ok("fence: another language is not run", fenceCommand("print(1)", "python", known) === null && fenceCommand("ls", "json", known) === null);
{
  const t = "$ git status\nOn branch main\n$ git log -1\ncommit abc";
  ok("fence: a console transcript runs its prompted lines only", fenceCommand(t, "console", known) === "git status\ngit log -1", String(fenceCommand(t, "console", known)));
  ok("fence: a bash block that is a transcript runs its commands", fenceCommand(t, "bash", known) === "git status\ngit log -1");
}
ok("fence: an untagged block runs when it starts with a program", fenceCommand("npm install\nnpm test", "", known) === "npm install\nnpm test");
ok("fence: an untagged block of prose or code is not run", fenceCommand("Hello there", "", known) === null && fenceCommand("fn main() {}", "", known) === null);
ok("fence: an untagged ./script runs", fenceCommand("./install.sh --check", "", known) === "./install.sh --check");
ok("fence: an untagged block waits while the program is not known yet", fenceCommand("npm install", "", unsure) === undefined);
ok("fence: a tagged block does not wait on PATH", fenceCommand("weird-tool --x", "bash", unsure) === "weird-tool --x");
ok("fence: an untagged transcript runs its commands", fenceCommand("$ make\n$ make test", "", known) === "make\nmake test");
ok("fence: a bash block of comments runs as itself, not as a transcript", fenceCommand("# Step 1: install\n# Step 2: build", "bash", known) === "# Step 1: install\n# Step 2: build");
ok("fence: an untagged block of comments is not run", fenceCommand("# Step 1\n# Step 2", "", known) === null);
ok("output: a huge cursor move stops at the widest line", outputLines("\x1b[99999999999Cx")[0].reduce((n, r) => n + r.text.length, 0) <= 2001);
ok("send: a fence in the command does not end the block", sendText("cat <<E\n```\nE", "done", 0, "").split("```").length === 3);
ok("fence: an empty block is not run", fenceCommand("  \n", "bash", known) === null);

// ---- inline code -----------------------------------------------------------------
ok("inline: `! cmd` is always a command", inlineCommand("! gh auth login", known) === "gh auth login" && inlineCommand("!weird --x", unsure) === "weird --x");
ok("inline: a program with arguments is", inlineCommand("git status", known) === "git status");
ok("inline: a $ prompt is left off", inlineCommand("$ cargo test -p x", known) === "cargo test -p x");
ok("inline: a lone program name is not", inlineCommand("git", known) === null);
ok("inline: a path, a call and an unknown word are not", inlineCommand("src/chat.ts line", known) === null && inlineCommand("make(x, y)", known) === null && inlineCommand("frobnicate the thing", known) === null);
ok("inline: not known yet waits", inlineCommand("npm run build", unsure) === undefined);
ok("inline: two lines are not", inlineCommand("ls\nls", known) === null);
ok("inline: an env assignment leads to the program", inlineCommand("FOO=1 cargo test", known) === "FOO=1 cargo test");
ok("words: each block's first program word, once", wordsToAsk(["git status", "$ npm i", "git log", "./x.sh", "\n\ncargo b"]).join() === "git,npm,cargo", wordsToAsk(["git status", "$ npm i", "git log", "./x.sh", "\n\ncargo b"]).join());
ok("words: sudo and env lead on", firstWord("sudo -E make") === "-E" || firstWord("sudo make") === "make");

// ---- output --------------------------------------------------------------------
{
  const l = outputLines("a\x1b[31mred\x1b[0m b\n");
  ok("output: a colour is kept as a run", l.length === 1 && l[0].length === 3 && l[0][1].text === "red" && l[0][1].style.fg === 1, JSON.stringify(l));
}
ok("output: a carriage return overwrites (a progress bar ends as its last state)", plainOutput("10%\r50%\r100%\ndone") === "100%\ndone", JSON.stringify(plainOutput("10%\r50%\r100%\ndone")));
ok("output: \\r\\n line ends read as one", plainOutput("a\r\nb\r\n") === "a\nb");
ok("output: an erased line is gone", plainOutput("working…\r\x1b[2Kdone") === "done");
ok("output: erase to end keeps the start", plainOutput("abcdef\r\x1b[3C\x1b[K") === "abc");
ok("output: titles and cursor queries are dropped", plainOutput("\x1b]0;title\x07x\x1b[?25ly") === "xy");
{
  // zsh's PROMPT_SP: a reverse % and spaces, overwritten.
  const zsh = "out\n\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" + " ".repeat(79) + "\r \r";
  ok("output: zsh's partial-line mark at the end is left off", plainOutput(zsh) === "out", JSON.stringify(plainOutput(zsh)));
}
{
  const l = outputLines("\x1b[38;5;196mx\x1b[48;2;1;2;3my");
  ok("output: 256 and true colours become CSS", typeof l[0][0].style.fg === "string" && l[0][1].style.bg === "rgb(1,2,3)", JSON.stringify(l));
}
ok("output: a tab goes to the next stop", plainOutput("a\tb") === "a       b");
ok("output: bold and bright", outputLines("\x1b[1;92mok")[0][0].style.b === true && outputLines("\x1b[1;92mok")[0][0].style.fg === 10);

// ---- the card and what Claude gets ---------------------------------------------------
ok("end: words for each way a run ends", endWord("run", null).cls === "run" && endWord("done", 0).word === "exit 0" && endWord("done", 2).cls === "bad" && endWord("lost", null).cls === "lost" && endWord("lost", null).word === "end not seen");
ok("took: short times", took(0) === "" && took(420) === "420ms" && took(4200) === "4.2s" && took(75_000) === "1m 15s");
{
  const s = sendText("cargo test", "done", 101, "\x1b[31merror\x1b[0m: 2 failed\n");
  ok("send: a transcript with the exit status and plain output", s.includes("(exit 101)") && s.includes("$ cargo test\nerror: 2 failed\n```"), s);
  const long = Array.from({ length: 300 }, (_, k) => `l${k}`).join("\n");
  const t = sendText("x", "done", 0, long, 50);
  ok("send: a long output keeps its last lines and says how many went", t.includes("[… 230 earlier lines]") && t.includes("l299") && !t.includes("l179\n"), t.slice(0, 200));
  ok("send: a fence in the output does not end the block", !sendText("x", "done", 0, "```\nhi").slice(0, -3).includes("```\nhi"));
}

// ---- history -----------------------------------------------------------------
{
  const h = new History();
  h.add("ls");
  h.add("git status");
  h.add("ls");
  ok("history: a repeat moves to the end", h.all().join() === "git status,ls");
  ok("history: up from the draft, then down back to it", h.step(-1, "dr") === "ls" && h.step(-1, "ls") === "git status" && h.step(-1, "git status") === null && h.step(1, "") === "ls" && h.step(1, "") === "dr");
  ok("history: down with nothing shown is nothing", h.step(1, "x") === null);
}

// ---- the feed's shell entries (chat_model.ts) ---------------------------------
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  let seq = 0;
  const ev = (kind: string, f: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, kind, ...f } });
  ev("sent", { text: "hi", sender: null });
  ev("text", { message_id: "m1", index: 0, text: "Run the tests." });
  ev("turn_end", { status: "completed" });
  ev("shell", { id: "s1", cmd: "cargo test", state: "run", cwd: "/w" });
  const run = c.items.find((i) => i.k === "shell");
  ok("feed: a run's start places one entry", !!run && run.k === "shell" && run.state === "run" && run.cwd === "/w", JSON.stringify(run));
  const ch = ev("shell", { id: "s1", cmd: "cargo test", state: "done", code: 101, out: "2 failed", more: 4, ms: 900 });
  const done = c.items.filter((i) => i.k === "shell");
  ok("feed: its end updates the same entry", done.length === 1 && done[0].k === "shell" && done[0].state === "done" && done[0].code === 101 && done[0].out === "2 failed" && done[0].more === 4 && ch.items.has("shell:s1"), JSON.stringify(done));
  const units = groupTurns(c.items, { breaks: c.turnBreaks });
  const last = units[units.length - 1];
  ok("feed: a run after a finished turn starts its own unit, outside the reply's", last.k === "turn" && !last.user && last.body.some((x) => x.k === "shell") && units.length === 2, JSON.stringify(units.map((u) => u.k)));
  ok("feed: a run never folds into Claude's activity", !units.some((u) => u.k === "turn" && u.activity.some((x) => x.k === "shell")));
  ev("shell", { id: "s2", cmd: "ls", state: "lost" });
  const lost = c.items.find((i) => i.k === "shell" && i.id === "s2");
  ok("feed: a run the shell lost reads as lost", !!lost && lost.k === "shell" && lost.state === "lost" && lost.code === null);
  // An older relay: the page keeps the run itself.
  const k = localShell(c, { id: "s3", cmd: "pwd", cwd: "/w", state: "run", code: null, out: "", more: 0, ms: 0 });
  localShell(c, { id: "s3", cmd: "pwd", cwd: "/w", state: "done", code: 0, out: "/w", more: 0, ms: 5 });
  const mine = c.items.filter((i) => i.k === "shell" && i.id === "s3");
  ok("feed: a run the page keeps is placed once and updated", k === "shell:s3" && mine.length === 1 && mine[0].k === "shell" && mine[0].local === true && mine[0].state === "done" && mine[0].out === "/w", JSON.stringify(mine));
}

const bad = checks.filter(([, c]) => !c);
for (const [n, c, d] of checks) console.log(`${c ? "ok  " : "FAIL"} ${n}${!c && d ? `\n      ${d}` : ""}`);
console.log(`\n${checks.length - bad.length}/${checks.length} passed`);
if (bad.length) process.exit(1);
