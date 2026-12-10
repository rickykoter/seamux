// The phase surfaces the app draws itself in the Sheet's page tab, for the
// phases no plugin page covers (chat_rail.ts opens them as the phase moves):
// the plan before render, read from the chat's own events. deep-plan keeps
// no state until render; once rendered, the plan's review page takes over.
import { invoke } from "@tauri-apps/api/core";
import { type Draft, type Fork, type Quick, type Spike } from "./chat_flow";
import { watchCard, type ShipView } from "./release";
import { mdInto } from "./chat";
import "./chat_flow.css";

/** Puts a message to Claude in the chat's composer, to edit and send. */
export type DraftTo = (text: string) => void;

/** A row of buttons, each filling the composer with its message. Never
 *  sends: the person edits and sends it. */
function asks(draft: DraftTo, items: [label: string, key: string, text: string][]): HTMLElement {
  const row = el("div", "flow-acts");
  for (const [label, key, text] of items) {
    const b = el("button", "chat-choice", label);
    b.type = "button";
    b.dataset.k = key;
    b.title = "Puts a message to Claude in the composer, to edit and send";
    b.addEventListener("click", () => draft(text));
    row.append(b);
  }
  return row;
}

/** A list of paths, or a line saying there are none. */
function paths(list: string[], none: string, max = 12): HTMLElement[] {
  if (!list.length) return [el("p", "flow-none", none)];
  const ul = el("ul", "flow-paths");
  for (const p of list.slice(0, max)) ul.append(el("li", "", p));
  const rest = list.length > max ? [el("p", "flow-none", `and ${list.length - max} more`)] : [];
  return [ul, ...rest];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A section: its heading and its rows. */
function section(title: string, ...rows: Node[]): HTMLElement {
  const s = el("section", "flow-sec");
  s.append(el("h3", "flow-h", title), ...rows);
  return s;
}

/** One question asked and how it stands: the answer, or that it waits. */
function forkRow(f: Fork): HTMLElement {
  const r = el("div", `flow-fork${f.answered ? "" : " waits"}`);
  if (f.header) r.append(el("span", "flow-chip", f.header));
  r.append(el("p", "flow-q", f.question || "A question"));
  r.append(el("p", "flow-a", f.answered ? f.answer || "Answered" : "Waiting for your answer"));
  return r;
}

/** The plan as it is being drafted: the goal as challenged, the survey, the
 *  scouts and the forks asked so far. */
export class DraftSurface {
  el = el("div", "flow-surface flow-draft");
  private sig = "";

  constructor() {
    this.el.setAttribute("aria-label", "The plan, before it is rendered");
  }

  update(d: Draft): void {
    const sig = JSON.stringify(d);
    if (sig === this.sig) return;
    this.sig = sig;
    const head = el("header", "flow-head");
    head.append(el("h2", "flow-title", d.rendered ? `Plan ${d.rendered}` : "Planning"));
    head.append(el("p", "flow-sub", d.rendered ? "Rendered: its review page has the spec and the alignment check." : "deep-plan keeps nothing until it renders the spec, so this reads the chat."));
    const goal = d.challenge ? forkRow(d.challenge) : el("p", "flow-none", "Not challenged yet.");
    const survey = el("p", "flow-line", d.reads ? `${d.reads} file${d.reads === 1 ? "" : "s"} read or searched` : "Nothing read yet.");
    const scouts = el("p", "flow-line", d.scouts.started ? `${d.scouts.done} of ${d.scouts.started} back` : "None sent.");
    const forks = d.forks.length ? d.forks.map(forkRow) : [el("p", "flow-none", "No forks asked yet.")];
    this.el.replaceChildren(head, section("Goal, as challenged", goal), section("Survey", survey), section("Scouts", scouts), section("Forks", ...forks));
  }
}

/** A read-only session so far: the answer (its last reply), the files it
 *  read, the scratch files it wrote outside the repo, and what to do next. */
export class SpikeSurface {
  el = el("div", "flow-surface flow-spike");
  private sig = "";

  constructor(private draft: DraftTo) {
    this.el.setAttribute("aria-label", "A spike: what this session has found");
  }

  update(s: Spike): void {
    const sig = JSON.stringify(s);
    if (sig === this.sig) return;
    this.sig = sig;
    const head = el("header", "flow-head");
    head.append(el("h2", "flow-title", "Spike"));
    // Edits are what make it a quick fix; a command could still change files.
    head.append(el("p", "flow-sub", s.ran
      ? `No file edits so far · ${s.ran} command${s.ran === 1 ? "" : "s"} run, which may have changed files.`
      : "Read-only so far: no file edits, no commands."));
    // Claude's markdown, drawn as the feed draws it.
    const answer = s.answer ? mdInto(el("div", "flow-answer chat-msg-a"), s.answer) : el("p", "flow-none", "No answer yet.");
    const next = asks(this.draft, [
      ["Plan it", "sp-plan", "deep plan: turn what this spike found into a plan."],
      ["File a note", "sp-note", "File what this spike found as a deep-plan note, in a sentence or two."],
      ["Write it up", "sp-write", "Write up what this spike found: the question, the answer, and the evidence for it."],
      ["Ask the Bosun", "sp-bosun", "Ask the Bosun with seamux bosun ask: "],
    ]);
    this.el.replaceChildren(head, section("The answer so far", answer), section("Files read", ...paths(s.reads, "None yet.")),
      section("Scratch files, outside the repo", ...paths(s.scratch, "None.")), section("Next", next));
  }
}

/** Edits without a plan: the files changed, the commands run and whether
 *  they passed, and what to do next. */
export class QuickSurface {
  el = el("div", "flow-surface flow-quick");
  private sig = "";

  constructor(private draft: DraftTo) {
    this.el.setAttribute("aria-label", "A quick fix: what this session has changed");
  }

  update(q: Quick): void {
    const sig = JSON.stringify(q);
    if (sig === this.sig) return;
    this.sig = sig;
    const head = el("header", "flow-head");
    head.append(el("h2", "flow-title", "Quick fix"));
    head.append(el("p", "flow-sub", "Edits without a plan. Review, commit and the PR are yours to ask for."));
    let files: HTMLElement = el("p", "flow-none", "Nothing changed yet.");
    if (q.changed.length) {
      files = el("ul", "flow-paths");
      for (const c of q.changed) {
        const li = el("li", "");
        li.append(el("span", "", c.path), el("span", "flow-add", ` +${c.add}`), el("span", "flow-del", ` −${c.del}`));
        files.append(li);
      }
    }
    let ran: HTMLElement = el("p", "flow-none", "No commands run yet.");
    if (q.ran.length) {
      ran = el("ul", "flow-checks");
      for (const r of q.ran) {
        const st = r.running ? "run" : r.ok ? "ok" : "bad";
        const li = el("li", `flow-check ${st}`);
        const cmd = el("code", "flow-check-n flow-cmd", r.command);
        cmd.title = r.command;
        li.append(el("i"), cmd, el("span", "flow-check-v", r.running ? "running" : r.ok ? "passed" : "failed"));
        ran.append(li);
      }
    }
    const next = asks(this.draft, [
      ["Review with lookout", "qf-review", "Review this change with lookout before we go on."],
      ["Commit", "qf-commit", "Commit these changes, with a message that says what and why."],
      ["Open a PR", "qf-pr", "Open a pull request for this change."],
      ["Plan the rest", "qf-plan", "deep plan: plan the rest of this change from here."],
    ]);
    this.el.replaceChildren(head, section("Files changed", files), section("Commands run", ran), section("Next", next));
  }
}

/** The workspace's PR as views:frame carries it (views.rs PrBrief). */
export type PrBrief = { n: string; state: string; ci: string };

/** How long Ship's view of deep-plan ship stays fresh: each read runs node. */
const SHIP_FRESH_MS = 120_000;

/** Ship: the workspace's PR and its CI (views:frame), and the plan's watch
 *  (deep-plan ship's verdict, ship_view): its rounds, retries and last act.
 *  The merge is the person's: its button opens Lookout's Merge stage, where
 *  Ship it lives. */
export class ShipSurface {
  el = el("div", "flow-surface flow-ship");
  private sig = "";
  private cwd = "";
  private pr: PrBrief | null = null;
  private view: ShipView | null = null;
  private err = "";
  private at = 0;
  private reading = false;

  constructor() {
    this.el.setAttribute("aria-label", "Ship: the pull request and its watch");
  }

  update(pr: PrBrief | null, cwd: string): void {
    const moved = cwd !== this.cwd || JSON.stringify(pr) !== JSON.stringify(this.pr);
    if (cwd !== this.cwd) {
      this.view = null;
      this.err = "";
    }
    this.cwd = cwd;
    this.pr = pr;
    if (cwd && (moved || performance.now() - this.at > SHIP_FRESH_MS)) void this.read();
    this.draw();
  }

  private async read(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    const cwd = this.cwd;
    this.at = performance.now();
    try {
      const v = await invoke<ShipView>("ship_view", { cwd });
      if (cwd === this.cwd) {
        this.view = v;
        this.err = "";
      }
    } catch (e) {
      if (cwd === this.cwd) this.err = String(e);
    } finally {
      this.reading = false;
      this.draw();
      // Another pane's folder came while this read ran: read that one now.
      if (cwd !== this.cwd && this.cwd) void this.read();
    }
  }

  private draw(): void {
    const pr = this.pr;
    const v = this.view;
    const n = pr?.n ? Number(pr.n) : v?.pr?.number ?? null;
    // views.rs says "merged"; deep-plan ship says GitHub's "MERGED".
    const ghState = (v?.pr?.state ?? "").toLowerCase();
    const merged = pr?.state === "merged" || ghState === "merged";
    const w = watchCard(v, n, merged);
    const url = v?.pr?.url ?? "";
    const sig = JSON.stringify([pr, n, merged, w, url, this.err, !!v]);
    if (sig === this.sig) return;
    this.sig = sig;
    const head = el("header", "flow-head");
    head.append(el("h2", "flow-title", "Ship"));
    head.append(el("p", "flow-sub", "The pull request, its checks and the plan's watch. The merge is yours."));
    const prRow = n
      ? el("p", "flow-line", `PR #${n} · ${pr?.state || ghState || "open"} · ${pr?.ci ? `CI ${pr.ci}` : "CI not read yet"}`)
      : el("p", "flow-none", "No pull request yet.");
    const watch: HTMLElement[] = [];
    if (w) {
      const t = el("p", `flow-line flow-watch${w.running ? " on" : ""}`);
      t.append(el("b", "", w.word), document.createTextNode(` ${w.title}`));
      watch.push(t, ...w.lines.map((l) => el("p", "flow-line", l)));
      if (w.refused) watch.push(el("p", "flow-line flow-bad", w.refused.summary));
    } else watch.push(el("p", "flow-none", this.err ? `deep-plan ship could not be read: ${this.err}` : v ? "No watch on this pull request." : "Reading deep-plan ship…"));
    const merge = el("button", "chat-choice", "Merge in Lookout");
    merge.type = "button";
    merge.dataset.k = "ship-merge";
    merge.disabled = !url;
    merge.title = url ? "Opens this pull request at Lookout's Merge stage, where Ship it is" : "No pull request to merge yet";
    merge.addEventListener("click", () => {
      window.dispatchEvent(new CustomEvent("seamux:pr-open", { detail: { cwd: this.cwd, url, stage: "merge" } }));
    });
    const acts = el("div", "flow-acts");
    acts.append(merge);
    this.el.replaceChildren(head, section("Pull request", prRow), section("Watch", ...watch),
      section("Merge", el("p", "flow-line", "Merging is yours: Lookout's Merge stage has Ship it."), acts));
  }
}
