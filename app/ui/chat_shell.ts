// The chat's command mode, read with no DOM (chat_shell_probe.ts checks it
// under node): which of Claude's suggestions are commands to run, how a
// command's output (its colours, its progress bars) reads as lines, and
// what goes to Claude when the person sends a run. chat.ts draws them;
// seamux-app's chat_shell runs the commands in the pane's companion shell.

/** Whether a word is a program on the person's PATH: true or false once
 *  the app has said, undefined while it has not. */
export type Known = (word: string) => boolean | undefined;

/** A fence's language that is a shell's. */
const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "shell-session", "shellsession", "terminal", "fish", "ksh"]);
/** Fences whose lines are a prompt and its output. */
const SESSION_LANGS = new Set(["console", "shell-session", "shellsession", "terminal"]);
/** A prompt before a command in a transcript. */
const PROMPT = /^\s*[$%❯›]\s+/;

/** A command's first word: a program, a path to one, or a builtin. An
 *  assignment (`FOO=1 cmd`) and `sudo`/`env` lead to the word after. */
export function firstWord(cmd: string): string {
  const words = cmd.trim().replace(PROMPT, "").split(/\s+/);
  for (const w of words) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
    if (w === "sudo" || w === "env" || w === "time" || w === "command") continue;
    return w;
  }
  return "";
}

/** A word that could start a command at all (not a sentence's word with
 *  punctuation, not a call like `fn()`). */
const WORDISH = /^(?:\.{0,2}\/|~\/)?[\w@+.-]+(?:\/[\w@+.-]+)*$/;

/** Whether `cmd` starts like a command: a path to a program (./x, ~/x),
 *  or a word `known` says is one. Undefined while `known` does not know. */
function startsLikeCommand(cmd: string, known: Known): boolean | undefined {
  const w = firstWord(cmd);
  if (!w || !WORDISH.test(w)) return false;
  if (/^(?:\.{1,2}|~)\//.test(w)) return true;
  if (w.includes("/")) return false;
  return known(w);
}

/** The words a recognition pass needs `known` to say about: each fence's
 *  and each inline code's first word. */
export function wordsToAsk(texts: string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    const w = firstWord(t.split("\n").find((l) => l.trim()) ?? "");
    if (w && WORDISH.test(w) && !w.includes("/")) out.add(w);
  }
  return [...out];
}

/** The script a code block runs, or null when it is not one. A shell
 *  fence runs whole; a transcript (console, or every line with a prompt)
 *  runs only its prompted lines; an untagged fence runs when its first
 *  line starts like a command. `known` undefined for the first word reads
 *  as not yet: the caller asks again once the app has said. */
export function fenceCommand(code: string, lang: string, known: Known): string | null | undefined {
  const l = lang.trim().toLowerCase();
  const lines = code.replace(/\s+$/, "").split("\n");
  if (!lines.some((x) => x.trim())) return null;
  if (l && !SHELL_LANGS.has(l)) return null;
  const prompted = lines.filter((x) => PROMPT.test(x));
  const session = SESSION_LANGS.has(l) || (prompted.length > 0 && prompted.length === lines.filter((x) => x.trim()).length);
  if (session || (prompted.length > 0 && /^\s*\$\s/.test(lines.find((x) => x.trim()) ?? ""))) {
    // A transcript: its commands, not the output shown under them.
    const cmds = lines.filter((x) => PROMPT.test(x)).map((x) => x.replace(PROMPT, ""));
    if (!cmds.length) return null;
    if (!l) {
      const s = startsLikeCommand(cmds[0], known);
      if (s !== true) return s === undefined ? undefined : null;
    }
    return cmds.join("\n");
  }
  if (l) return lines.join("\n").trim();
  // Untagged: only when it starts like a command, and is short.
  if (lines.length > 20) return null;
  const s = startsLikeCommand(lines.find((x) => x.trim())!, known);
  if (s !== true) return s === undefined ? undefined : null;
  return lines.join("\n").trim();
}

/** The command inline code names, or null. `! cmd` (Claude's bash-mode
 *  suggestion) always is one; `$ cmd` and plain code are when they start
 *  with a program and have more than that one word. */
export function inlineCommand(code: string, known: Known): string | null | undefined {
  const t = code.trim();
  if (!t || t.includes("\n")) return null;
  const bang = /^!\s*(\S.*)$/.exec(t);
  if (bang) return bang[1].trim();
  const cmd = t.replace(/^\$\s+/, "");
  if (cmd.split(/\s+/).length < 2) return null;
  // Not prose in backticks, a path with spaces, or code (a call, a block).
  if (/[{};]$|^\w+\(/.test(cmd) || /^[A-Z][a-z]+ [a-z]+ [a-z]+/.test(cmd)) return null;
  const s = startsLikeCommand(cmd, known);
  return s === true ? cmd : s === undefined ? undefined : null;
}

// ---- output as lines --------------------------------------------------------

/** One run of text in one style. `fg`/`bg` are an ANSI colour 0–15 as a
 *  number, or a CSS colour for 256-colour and true colour. */
export type Style = { fg?: number | string; bg?: number | string; b?: boolean; dim?: boolean; i?: boolean; u?: boolean; inv?: boolean };
export type Run = { text: string; style: Style };
export type OutLine = Run[];

type Cell = { ch: string; st: number };

/** The widest a line of output gets: a cursor move past it stops there. */
const MAX_COL = 2000;

/** The 256-colour palette's colour `n` (16 and up) as CSS. */
function color256(n: number): number | string {
  if (n < 16) return n;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const k = n - 16;
  const c = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${c(Math.floor(k / 36))},${c(Math.floor(k / 6) % 6)},${c(k % 6)})`;
}

/** Apply an SGR's parameters to `s`. */
function sgr(s: Style, params: number[]): Style {
  const out: Style = { ...s };
  if (!params.length) params = [0];
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) {
      for (const k of Object.keys(out)) delete (out as Record<string, unknown>)[k];
    } else if (p === 1) out.b = true;
    else if (p === 2) out.dim = true;
    else if (p === 3) out.i = true;
    else if (p === 4) out.u = true;
    else if (p === 7) out.inv = true;
    else if (p === 22) {
      delete out.b;
      delete out.dim;
    }
    else if (p === 23) delete out.i;
    else if (p === 24) delete out.u;
    else if (p === 27) delete out.inv;
    else if (p >= 30 && p <= 37) out.fg = p - 30;
    else if (p >= 90 && p <= 97) out.fg = p - 90 + 8;
    else if (p >= 40 && p <= 47) out.bg = p - 40;
    else if (p >= 100 && p <= 107) out.bg = p - 100 + 8;
    else if (p === 39) delete out.fg;
    else if (p === 49) delete out.bg;
    else if (p === 38 || p === 48) {
      const key = p === 38 ? "fg" : "bg";
      if (params[i + 1] === 5 && params[i + 2] !== undefined) {
        out[key] = color256(params[i + 2]);
        i += 2;
      } else if (params[i + 1] === 2 && params[i + 4] !== undefined) {
        out[key] = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
        i += 4;
      }
    }
  }
  return out;
}

/** A command's output as the lines a terminal would show: colours kept,
 *  a carriage return overwriting its line (a progress bar ends as its last
 *  state), erased lines erased, other cursor moves and titles dropped, and
 *  blank lines at the end left off. */
export function outputLines(text: string): OutLine[] {
  const styles: Style[] = [{}];
  const styleKey = new Map<string, number>([["{}", 0]]);
  const idOf = (s: Style) => {
    const k = JSON.stringify(s);
    let id = styleKey.get(k);
    if (id === undefined) {
      id = styles.length;
      styles.push(s);
      styleKey.set(k, id);
    }
    return id;
  };
  const lines: Cell[][] = [[]];
  let row = 0;
  let col = 0;
  let cur: Style = {};
  let st = 0;
  const put = (ch: string) => {
    const line = lines[row];
    while (line.length < col) line.push({ ch: " ", st: 0 });
    line[col] = { ch, st };
    col++;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\x1b") {
      const next = text[i + 1];
      if (next === "[") {
        // CSI: parameters, then a final byte.
        let j = i + 2;
        while (j < text.length && /[0-9;:?<=>]/.test(text[j])) j++;
        const fin = text[j];
        const raw = text.slice(i + 2, j);
        const params = raw.replace(/^[?<=>]/, "").split(/[;:]/).filter((x) => x !== "").map(Number);
        if (fin === "m") {
          cur = sgr(cur, params);
          st = idOf(cur);
        } else if (fin === "K") {
          const mode = params[0] ?? 0;
          if (mode === 2) lines[row] = [];
          else if (mode === 0) lines[row].length = Math.min(lines[row].length, col);
          else for (let k = 0; k < Math.min(col, lines[row].length); k++) lines[row][k] = { ch: " ", st: 0 };
        } else if (fin === "G") col = Math.min(MAX_COL, Math.max(0, (params[0] ?? 1) - 1));
        else if (fin === "C") col = Math.min(MAX_COL, col + (params[0] ?? 1));
        else if (fin === "D") col = Math.max(0, col - (params[0] ?? 1));
        else if (fin === "A") row = Math.max(0, row - (params[0] ?? 1));
        else if (fin === "J" && (params[0] ?? 0) >= 2) {
          lines.length = 0;
          lines.push([]);
          row = 0;
          col = 0;
        }
        i = j;
        continue;
      }
      if (next === "]") {
        // OSC: to BEL or ST.
        let j = i + 2;
        while (j < text.length && text[j] !== "\x07" && !(text[j] === "\x1b" && text[j + 1] === "\\")) j++;
        i = text[j] === "\x1b" ? j + 1 : j;
        continue;
      }
      // Another escape: it and its one byte.
      i++;
      continue;
    }
    if (ch === "\n") {
      row++;
      col = 0;
      while (lines.length <= row) lines.push([]);
      continue;
    }
    if (ch === "\r") {
      col = 0;
      continue;
    }
    if (ch === "\b") {
      col = Math.max(0, col - 1);
      continue;
    }
    if (ch === "\t") {
      const to = Math.min(MAX_COL, (Math.floor(col / 8) + 1) * 8);
      while (col < to) put(" ");
      continue;
    }
    if (ch < " " || ch === "\x7f") continue;
    put(ch);
  }
  // Trailing spaces, then blank lines at the end, left off.
  const out: OutLine[] = lines.map((cells) => {
    let end = cells.length;
    while (end > 0 && cells[end - 1].ch === " " && cells[end - 1].st === 0) end--;
    const runs: Run[] = [];
    for (let k = 0; k < end; k++) {
      const c = cells[k];
      const last = runs[runs.length - 1];
      if (last && styles[c.st] === last.style) last.text += c.ch;
      else runs.push({ text: c.ch, style: styles[c.st] });
    }
    return runs;
  });
  while (out.length && !out[out.length - 1].some((r) => r.text.trim())) out.pop();
  return out;
}

/** The output as plain text. */
export function plainOutput(text: string): string {
  return outputLines(text).map((l) => l.map((r) => r.text).join("")).join("\n");
}

/** What a run's card says of how it ended. */
export function endWord(state: string, code: number | null): { word: string; cls: "run" | "ok" | "bad" | "lost" } {
  if (state === "run") return { word: "running", cls: "run" };
  if (state === "lost") return { word: "end not seen", cls: "lost" };
  if (code === null) return { word: "ended", cls: "ok" };
  return code === 0 ? { word: "exit 0", cls: "ok" } : { word: `exit ${code}`, cls: "bad" };
}

/** A run's time, short. */
export function took(ms: number): string {
  if (!ms) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** The most output lines a run sent to Claude carries. */
export const SEND_LINES = 120;

/** What goes into the composer when the person sends a run to Claude: the
 *  command, how it ended, and its output's last lines, as a transcript. */
export function sendText(cmd: string, state: string, code: number | null, out: string, more = 0): string {
  const lines = plainOutput(out).split("\n");
  const cut = Math.max(0, lines.length - SEND_LINES) + more;
  const kept = lines.slice(-SEND_LINES).join("\n").replace(/```/g, "ˋˋˋ");
  const how = state === "lost" ? "its end was not seen: the shell closed, or it may still be running" : code === null ? "it ended" : `exit ${code}`;
  const cmdLines = cmd.replace(/```/g, "ˋˋˋ").split("\n").map((l, k) => `${k ? ">" : "$"} ${l}`).join("\n");
  return `I ran this in the chat's shell (${how}):\n\n\`\`\`console\n${cmdLines}\n${cut ? `[… ${cut} earlier lines]\n` : ""}${kept}\n\`\`\``;
}

/** Command history: the composer's ↑ and ↓ in command mode. */
export class History {
  private list: string[] = [];
  private at = -1;
  private draft = "";
  private max: number;
  constructor(max = 200) {
    this.max = max;
  }
  add(cmd: string): void {
    const c = cmd.trim();
    if (!c) return;
    this.list = this.list.filter((x) => x !== c);
    this.list.push(c);
    if (this.list.length > this.max) this.list.shift();
    this.at = -1;
  }
  /** The entry before (`dir` -1) or after (+1) the one shown, from `now`
   *  (what the box holds); null when there is none that way. */
  step(dir: -1 | 1, now: string): string | null {
    if (!this.list.length) return null;
    if (this.at === -1) {
      if (dir === 1) return null;
      this.draft = now;
      this.at = this.list.length - 1;
      return this.list[this.at];
    }
    const next = this.at + dir;
    if (next < 0) return null;
    if (next >= this.list.length) {
      this.at = -1;
      return this.draft;
    }
    this.at = next;
    return this.list[this.at];
  }
  reset(): void {
    this.at = -1;
  }
  all(): readonly string[] {
    return this.list;
  }
}
