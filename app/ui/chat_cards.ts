// Workflow cards in the chat's feed (ChatView.decorate): what a deep-plan
// call means, with the buttons that act on it. The person's own levers
// (open the gate, run checks, grade the quiz) run here as the person, through
// chat_flow_app.rs; Claude's work (amend, note, done) goes into the composer
// as a message to edit and send. A card outlives the entry's redraws, so its
// state (answers picked, a run going) stays while the feed streams.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Item, Tool } from "./chat_model";
import { classify, peerOf, type Meaning } from "./chat_flow";
import type { Entry } from "./bosun_model";
import { mdInto } from "./chat";
import "./chat_flow.css";

/** chat_flow_app.rs's flow_plan. */
export type PlanView = {
  slug: string;
  title: string;
  phase: string;
  gate: { allow: boolean; why: string } | null;
  increments: { n: number; title: string; status: string; checks: { id: string; kind: string; name: string; status: string; note: string }[] }[];
  quiz: { id: string; prompt: string; options: { letter: string; text: string }[] }[];
};

/** How often a check card reads the plan while its run goes. */
const RUN_POLL_MS = 2000;
/** Cards kept for entries no longer drawn (another chat's), at most. */
const KEEP = 200;
/** How long a plan read serves every card that asks for it. */
const FRESH_MS = 3000;

/** flow_plan, shared: each run of deep-plan starts node and reads every
 *  plan's state, so the cards of one plan (a chat's history can hold dozens)
 *  share one read in flight and reuse it while it is fresh. `fresh` skips a
 *  kept answer (a run or a grade just changed the plan). */
const plans = new Map<string, { at: number; p: Promise<PlanView> }>();
function readPlan(slug: string, fresh = false): Promise<PlanView> {
  const had = plans.get(slug);
  // A fresh read never joins one in flight: that one may have started
  // before the change (a run ending) it is asked after.
  if (had && !fresh && (had.at === 0 || performance.now() - had.at < FRESH_MS)) return had.p;
  const entry = { at: 0, p: invoke<PlanView>("flow_plan", { slug }) };
  plans.set(slug, entry);
  entry.p.then(
    () => (entry.at = performance.now()),
    () => plans.get(slug) === entry && plans.delete(slug),
  );
  return entry.p;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, k: string, cls = "chat-choice"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.dataset.k = k;
  return b;
}

const SVG = "http://www.w3.org/2000/svg";
/** A 12px line icon, drawn from one path. */
function icon(d: string): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("width", "12");
  s.setAttribute("height", "12");
  s.setAttribute("aria-hidden", "true");
  s.classList.add("flow-ic");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}
const ICON_CHECKS = "M2 3.5h1.5M2 6h1.5M2 8.5h1.5M5 3.5h5M5 6h5M5 8.5h5";
const ICON_QUIZ = "M4.2 4.3a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.6-.8 1.1v.4M6 9.3v.2";
const ICON_NOTE = "M3 1.8h4.5L9.5 4v6.2H3zM7.5 1.8V4h2";

/** A check's verdict as a word and a class. */
function verdict(status: string): { word: string; cls: string } {
  if (status === "pass") return { word: "passed", cls: "ok" };
  if (status === "fail" || status === "stale") return { word: status === "fail" ? "failed" : "stale", cls: "bad" };
  if (status === "running") return { word: "running", cls: "run" };
  return { word: status || "pending", cls: "" };
}

/** One card's controller: its element, and what to do as its entry redraws. */
interface Card {
  el: HTMLElement;
  /** The entry drew again (its result came, its state moved). */
  update(t: Tool, m: Meaning): void;
}

/** The buttons a deep-plan gate refusal gets, inside the chat's refusal card. */
class GateCard implements Card {
  el = el("div", "flow-acts");
  private say = el("p", "chat-card-st");
  private open = button("Open the gate", "gate-open");

  constructor(private m: Extract<Meaning, { kind: "gate" }>, private draft: (t: string) => void) {
    const where = m.target ? ` ${m.target}` : "";
    const amend = button("Amend the plan…", "gate-amend");
    amend.title = "Puts a message to Claude in the composer, to edit and send";
    amend.addEventListener("click", () =>
      this.draft(`The deep-plan gate refused ${m.tool}${where}${m.slug ? ` (plan ${m.slug})` : ""}: ${m.why}. Amend the plan to cover it: edit the spec and run deep-plan amend with the why.`),
    );
    const note = button("File a note", "gate-note");
    note.title = "Puts a message to Claude in the composer, to edit and send";
    note.addEventListener("click", () =>
      this.draft(`File a deep-plan note for what the refused ${m.tool}${where} was after, and leave it out of this increment.`),
    );
    this.open.title = m.slug ? `deep-plan open-gate ${m.slug}: your lever, logged as yours` : "The refusal names no plan";
    this.open.disabled = !m.slug;
    this.open.addEventListener("click", () => void this.openGate());
    const btns = el("div", "chat-card-btns");
    btns.append(amend, note, this.open);
    this.el.append(btns, this.say);
  }

  private async openGate(): Promise<void> {
    this.open.disabled = true;
    this.say.textContent = "Opening the gate…";
    try {
      await invoke<string>("flow_open_gate", { slug: this.m.slug });
      this.say.textContent = `The gate is open for ${this.m.slug}, logged in the plan as your lever. deep-plan shut-gate ${this.m.slug} closes it again.`;
    } catch (e) {
      this.say.textContent = String(e);
      this.open.disabled = false;
    }
  }

  update(): void {}
}

/** A deep-plan check run: the increment's checks, live, with Run checks and Done. */
class CheckCard implements Card {
  el = el("div", "chat-card flow-card");
  private list = el("ul", "flow-checks");
  private sum = el("span", "flow-sum");
  private say = el("p", "chat-card-st");
  private run = button("Run checks", "chk-run");
  private done = button("Done…", "chk-done", "chat-choice primary");
  private running = false;
  /** Whether its call had a result when last drawn; null before the first. */
  private hadResult: boolean | null = null;
  private poll = 0;

  constructor(private m: Extract<Meaning, { kind: "dp-check" }>, private draft: (t: string) => void) {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_CHECKS), document.createTextNode(`Increment ${m.n}'s checks`), this.sum);
    this.run.title = `deep-plan check run ${m.slug} ${m.n}, as you`;
    this.run.addEventListener("click", () => void this.runChecks());
    this.done.title = "Puts a message to Claude in the composer: commit, then deep-plan done";
    this.done.disabled = true;
    this.done.addEventListener("click", () =>
      this.draft(`Every check of increment ${m.n} passes. Commit the increment, then run deep-plan done ${m.slug} ${m.n}.`),
    );
    const btns = el("div", "chat-card-btns");
    btns.append(this.run, this.done);
    this.el.append(head, this.list, btns, this.say);
  }

  update(t: Tool): void {
    // First drawn: read the plan (shared with its other cards). Its own run
    // finishing later: read it afresh, as the checks moved.
    const has = !!t.result;
    if (this.hadResult === null) void this.load();
    else if (has && !this.hadResult) void this.load(true);
    this.hadResult = has;
  }

  private async load(fresh = false): Promise<void> {
    try {
      this.draw(await readPlan(this.m.slug, fresh));
    } catch (e) {
      this.say.textContent = String(e);
    }
  }

  private draw(p: PlanView): void {
    const inc = p.increments.find((i) => i.n === this.m.n);
    if (!inc) {
      this.say.textContent = `${p.slug} has no increment ${this.m.n}.`;
      return;
    }
    const rows = inc.checks.map((c) => {
      const v = verdict(c.status);
      const r = el("li", `flow-check ${v.cls}`);
      r.append(el("i"), el("span", "flow-check-n", c.name || c.id), el("span", "flow-check-v", v.word));
      if (c.note) r.title = c.note;
      return r;
    });
    this.list.replaceChildren(...rows);
    const passed = inc.checks.filter((c) => c.status === "pass").length;
    this.sum.textContent = ` · ${passed} of ${inc.checks.length} passed`;
    const all = inc.checks.length > 0 && passed === inc.checks.length;
    this.done.disabled = !all || inc.status === "done";
    this.el.classList.toggle("passed", all);
    if (inc.status === "done") this.say.textContent = "This increment is done.";
  }

  private async runChecks(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.run.disabled = true;
    this.say.textContent = "Running the checks as you…";
    // While it runs, read the list now and then (never from the feed's redraws).
    this.poll = window.setInterval(() => {
      if (!this.el.isConnected) return;
      void this.load(true);
    }, RUN_POLL_MS);
    // A first read soon after it starts, so the list shows it running.
    window.setTimeout(() => this.running && void this.load(true), 400);
    try {
      const r = await invoke<{ ok: boolean; said: string }>("flow_check_run", { slug: this.m.slug, n: this.m.n });
      this.say.textContent = r.said || (r.ok ? "The checks ran." : "A check did not pass.");
    } catch (e) {
      this.say.textContent = String(e);
    } finally {
      window.clearInterval(this.poll);
      this.running = false;
      this.run.disabled = false;
      await this.load(true);
    }
  }
}

/** The quiz a render left, as cards answered by clicks, with Grade. */
const quizSig = (quiz: PlanView["quiz"]): string =>
  JSON.stringify(quiz.map((q) => [q.id, q.prompt, q.options.map((o) => [o.letter, o.text])]));

class QuizCard implements Card {
  el = el("div", "chat-card flow-card flow-quiz");
  private body = el("div", "flow-quiz-qs");
  private say = el("div", "chat-card-st flow-quiz-said");
  private grade = button("Grade", "quiz-grade", "chat-choice primary");
  /** How many questions have a pick, beside Grade. */
  private count = el("span", "flow-quiz-count");
  private picked = new Map<string, string>();
  private ids: string[] = [];
  private resultSeen = false;
  private loaded = false;

  constructor(private m: Extract<Meaning, { kind: "dp-render" }>) {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_QUIZ), document.createTextNode(`The alignment check for ${m.slug}`));
    this.grade.title = `deep-plan grade ${m.slug}, as you`;
    this.grade.disabled = true;
    this.grade.addEventListener("click", () => void this.send());
    // Grade stays at the feed's foot while the questions scroll past it.
    const btns = el("div", "chat-card-btns flow-quiz-foot");
    btns.append(this.grade, this.count);
    this.el.append(head, this.body, btns, this.say);
    this.el.hidden = true;
  }

  update(t: Tool): void {
    if (t.result && !t.result.error && !this.resultSeen) {
      this.resultSeen = true;
      void this.load();
    }
  }

  private async load(): Promise<void> {
    let p: PlanView;
    try {
      p = await readPlan(this.m.slug, true);
    } catch (e) {
      this.el.hidden = false;
      this.say.textContent = String(e);
      return;
    }
    if (!p.quiz.length) return;
    this.el.hidden = false;
    // Waiting on the person, as a permission card does, until it is graded.
    this.el.classList.add("waiting");
    if (!this.loaded) {
      this.loaded = true;
      this.draw(p.quiz);
    }
    // Past review, the grade passed. (A closed plan is not read: flow_plan
    // refuses it, and the card says so above.)
    if (p.phase !== "review") this.lock("Graded: the plan is approved.");
  }

  /** The quiz as drawn: its questions and each option's letter and words.
   *  An amend can re-render it, with other letters. */
  private sig = "";
  private draw(quiz: PlanView["quiz"]): void {
    this.ids = quiz.map((q) => q.id);
    this.sig = quizSig(quiz);
    this.picked.clear();
    this.grade.disabled = true;
    this.counted();
    this.body.replaceChildren(...quiz.map((q, i) => this.question(q, i)));
  }

  private question(q: PlanView["quiz"][number], i: number): HTMLElement {
    const box = el("fieldset", "flow-q-box");
    box.append(el("legend", "flow-q-p", `${i + 1}. ${q.prompt}`));
    const opts = el("div", "chat-card-opts");
    for (const o of q.options) {
      const b = button("", `quiz-${q.id}-${o.letter}`, "chat-opt");
      b.setAttribute("aria-pressed", "false");
      b.append(el("kbd", "", o.letter), el("span", "", o.text));
      b.addEventListener("click", () => {
        this.picked.set(q.id, o.letter);
        for (const x of opts.querySelectorAll<HTMLButtonElement>("button")) {
          const on = x === b;
          x.classList.toggle("on", on);
          x.setAttribute("aria-pressed", String(on));
        }
        this.grade.disabled = this.picked.size < this.ids.length;
        this.counted();
      });
      opts.append(b);
    }
    box.append(opts);
    return box;
  }

  private counted(): void {
    this.count.textContent = `${this.picked.size} of ${this.ids.length} answered`;
  }

  private lock(said: string): void {
    this.el.classList.remove("waiting");
    this.count.textContent = "";
    for (const b of this.el.querySelectorAll<HTMLButtonElement>("button")) b.disabled = true;
    this.say.textContent = said;
  }

  private async send(): Promise<void> {
    this.grade.disabled = true;
    this.say.textContent = "Grading…";
    try {
      // The quiz as it stands now: an amend since this card drew it can have
      // moved the letters, so the picks would grade other answers.
      const now = await readPlan(this.m.slug, true);
      if (quizSig(now.quiz) !== this.sig) {
        this.draw(now.quiz);
        this.say.textContent = "The plan changed since this card read its quiz: pick your answers again.";
        return;
      }
      const answers = this.ids.map((id) => `${id}=${this.picked.get(id)}`);
      const r = await invoke<{ passed: boolean; lines: string[] }>("flow_grade", { slug: this.m.slug, answers });
      if (r.passed) return this.lock("The alignment check passed: the plan is approved.");
      // The engine names the decisions to reopen: the plan or your model of it is off.
      const pre = el("pre", "flow-quiz-out", r.lines.join("\n"));
      this.say.replaceChildren(el("span", "", "Not yet: either the plan or the answers are off."), pre);
      this.grade.disabled = this.picked.size < this.ids.length;
    } catch (e) {
      this.say.textContent = String(e);
      this.grade.disabled = false;
    }
  }
}

/** A deep-plan note, as a chip: its id once the call's output names it. */
class NoteCard implements Card {
  el = el("div", "flow-note");
  private chip = el("span", "chat-chip flow-note-chip");
  private label = document.createTextNode("");
  constructor() {
    this.chip.append(icon(ICON_NOTE), this.label);
    this.el.append(this.chip);
  }
  update(_: Tool, m: Meaning): void {
    if (m.kind !== "dp-note") return;
    this.label.textContent = m.id ? `note ${m.id}${m.slug ? ` · ${m.slug}` : ""}` : "filing a note…";
    this.chip.title = m.text || (m.id ? `deep-plan note ${m.id}` : "deep-plan note");
  }
}

/** What the cards reach outside the feed (chat_rail.ts gives it). */
export type CardHost = {
  /** Put a message to Claude in the composer, to edit and send. */
  draft: (text: string) => void;
  /** Show a page in the Sheet, as the person's pick. */
  openPage: (path: string, title: string) => void;
  /** Show a local web page (a chart's studio) in the Sheet. */
  openWeb: (url: string) => void;
  /** The chat's working folder. */
  cwd: () => string;
};

/** chat_flow_app.rs's flow_review. */
type Finding = {
  id: string;
  severity: string;
  file: string;
  line: number;
  summary: string;
  short: string;
  status: string;
  statusBy: string;
  thread: { by: string; text: string; kind: string; to: string }[];
};
type ReviewView = { id: string; title: string; findings: Finding[] };

const ICON_REVIEW = "M1.5 6s1.7-3.5 4.5-3.5S10.5 6 10.5 6 8.8 9.5 6 9.5 1.5 6 1.5 6zM6 4.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z";
const ICON_CHART = "M2 10V6.5M5 10V3M8 10V5M10.5 10H1.5";
const CLOSED = new Set(["resolved", "dismissed"]);
/** How often a chart card on the page reads its chart again. */
const CHART_EVERY_MS = 15_000;
const STUDIO_TIP = "The chart's studio, in the Dock: compare, comment, pick";

/** The review cards made, for the one hub:reviews listener: each reads its
 *  review again while it is on the page; one off it leaves the set. */
const reviewCards = new Set<ReviewCard>();
let reviewsHeard = false;
function hearReviews(c: ReviewCard): void {
  reviewCards.add(c);
  if (reviewsHeard) return;
  reviewsHeard = true;
  void listen("hub:reviews", () => {
    for (const x of reviewCards) {
      if (x.shows("")) void x.load();
      else reviewCards.delete(x);
    }
  });
}

/** One finding on a review card: severity, where, what, its thread, and
 *  Reply, Close (the person's, through lookout's page op) and Ask Claude
 *  to fix (a message in the composer). */
class FindingRow {
  el = el("li", "flow-finding");
  private head = el("div", "flow-finding-h");
  private sum = el("p", "flow-finding-s");
  private thread = el("details", "flow-finding-th");
  private acts = el("div", "chat-card-btns");
  private say = el("p", "chat-card-st");
  private form = el("form", "flow-reply");
  private box = el("textarea", "flow-reply-in");
  private f: Finding | null = null;

  constructor(private review: string, private host: CardHost, private refresh: () => void) {
    const reply = button("Reply", "f-reply");
    reply.addEventListener("click", () => {
      this.form.hidden = !this.form.hidden;
      if (!this.form.hidden) this.box.focus();
    });
    const close = button("Close", "f-close");
    close.title = "Resolve it in lookout, recorded as yours";
    close.addEventListener("click", () => void this.op("resolve", ""));
    const fix = button("Ask Claude to fix", "f-fix");
    fix.title = "Puts a message to Claude in the composer, to edit and send";
    fix.addEventListener("click", () => {
      const f = this.f;
      if (f) this.host.draft(`Fix lookout finding ${f.id} in review ${this.review} (${f.file}${f.line ? `:${f.line}` : ""}): ${f.summary} Then reply on it and address it.`);
    });
    this.acts.append(reply, close, fix);
    this.box.rows = 2;
    this.box.placeholder = "Your reply, recorded in lookout as yours";
    this.box.dataset.k = "f-reply-in";
    const send = button("Send reply", "f-reply-send");
    send.type = "submit";
    this.form.append(this.box, send);
    this.form.hidden = true;
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!this.box.value.trim()) {
        this.say.textContent = "Write the reply first.";
        this.box.focus();
        return;
      }
      void this.op("comment", this.box.value);
    });
    this.el.append(this.head, this.sum, this.thread, this.acts, this.form, this.say);
  }

  draw(f: Finding): void {
    this.f = f;
    const closed = CLOSED.has(f.status);
    this.el.className = `flow-finding sev-${f.severity || "minor"}${closed ? " closed" : ""}`;
    const where = el("code", "flow-finding-at", `${f.file}${f.line ? `:${f.line}` : ""}`);
    const status = el("span", "flow-finding-st", f.status + (f.statusBy === "human" && closed ? " by you" : ""));
    this.head.replaceChildren(el("span", "chat-chip flow-sev", f.severity || "finding"), el("span", "flow-finding-id", f.id), where, status);
    this.sum.textContent = f.summary || f.short;
    const msgs = f.thread.filter((m) => m.text || m.kind === "status");
    this.thread.hidden = !msgs.length;
    if (msgs.length) {
      const open = this.thread.open;
      const items = msgs.map((m) => {
        const p = el("p", `flow-msg by-${m.by || "reviewer"}`);
        p.append(el("b", "", m.by === "human" ? "you" : m.by || "reviewer"), document.createTextNode(m.kind === "status" ? ` ${m.to ? `marked it ${m.to}` : "changed its status"}${m.text ? `: ${m.text}` : ""}` : `: ${m.text}`));
        return p;
      });
      this.thread.replaceChildren(el("summary", "", `Thread · ${msgs.length}`), ...items);
      this.thread.open = open;
    }
    this.acts.hidden = closed;
    if (closed) this.form.hidden = true;
  }

  private async op(op: "comment" | "resolve", text: string): Promise<void> {
    const f = this.f;
    if (!f) return;
    for (const b of this.el.querySelectorAll<HTMLButtonElement>("button")) b.disabled = true;
    this.say.textContent = op === "resolve" ? "Closing…" : "Sending…";
    try {
      await invoke("flow_finding_op", { id: this.review, item: f.id, op, text });
      this.say.textContent = op === "resolve" ? "Closed, as yours." : "Replied, as yours.";
      if (op === "comment") {
        this.box.value = "";
        this.form.hidden = true;
      }
      this.refresh();
    } catch (e) {
      const why = String(e);
      // lookout's server refused or is away (every such error names it): its
      // page does the same, there. The app's own checks only say why.
      if (why.startsWith("lookout")) {
        this.say.textContent = `${why} · opening the review at ${f.id}`;
        this.host.openPage(`/review/${this.review}#${f.id}`, this.review);
      } else this.say.textContent = why;
    } finally {
      for (const b of this.el.querySelectorAll<HTMLButtonElement>("button")) b.disabled = false;
    }
  }
}

/** A lookout review the chat opened: its findings as rows, kept up to date
 *  as lookout writes the record (hub:reviews). */
class ReviewCard implements Card {
  el = el("div", "chat-card flow-card flow-review");
  private title = el("span", "");
  private sum = el("span", "flow-sum");
  private list = el("ul", "flow-findings");
  private say = el("p", "chat-card-st");
  private rows = new Map<string, FindingRow>();
  private id = "";
  private reading = false;
  private again = false;

  constructor(private host: CardHost) {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_REVIEW), this.title, this.sum);
    const page = button("Open the review", "rv-page");
    page.addEventListener("click", () => this.id && this.host.openPage(`/review/${this.id}`, this.id));
    const btns = el("div", "chat-card-btns");
    btns.append(page);
    this.el.append(head, this.list, btns, this.say);
    this.el.hidden = true;
  }

  update(t: Tool, m: Meaning): void {
    // Its id can be known (from --plan and --inc) before lookout has written
    // the record: read it once the command has answered.
    if (m.kind !== "lookout-open" || !m.id || !t.result || m.id === this.id) return;
    this.id = m.id;
    this.title.textContent = `Review ${m.id}`;
    void this.load();
  }

  /** Read the record again (hub:reviews, or after an op). */
  load = async (): Promise<void> => {
    if (!this.id) return;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      this.draw(await invoke<ReviewView>("flow_review", { id: this.id }));
      this.say.textContent = "";
    } catch (e) {
      this.el.hidden = false;
      this.say.textContent = String(e);
    } finally {
      this.reading = false;
      if (this.again) {
        this.again = false;
        void this.load();
      }
    }
  };

  private draw(r: ReviewView): void {
    this.el.hidden = false;
    const open = r.findings.filter((f) => !CLOSED.has(f.status));
    const addressed = open.filter((f) => f.status === "addressed").length;
    this.sum.textContent = r.findings.length
      ? ` · ${open.length - addressed} open${addressed ? `, ${addressed} addressed` : ""} of ${r.findings.length}`
      : " · no findings yet";
    // In lookout's own order: a status change never moves a row (a reply
    // being typed keeps its focus), and a new finding joins at the end.
    const items = r.findings.map((f) => {
      let row = this.rows.get(f.id);
      if (!row) {
        row = new FindingRow(r.id, this.host, () => void this.load());
        this.rows.set(f.id, row);
      }
      row.draw(f);
      return row.el;
    });
    // Moving a row that holds focus (a reply being typed) would drop it.
    const kids = [...this.list.children];
    const prefix = kids.length <= items.length && kids.every((n, i) => items[i] === n);
    if (prefix) this.list.append(...items.slice(kids.length));
    else this.list.replaceChildren(...items);
  }

  /** Whether this card shows review `id`, and is on the page. */
  shows(id: string): boolean {
    return this.el.isConnected && (!id || id === this.id);
  }
}

/** chat_flow_app.rs's flow_chart: the Wake's chart card, and its row. */
type ChartView = {
  id: string;
  title: string;
  purpose: string;
  kind: string;
  status: string;
  decision: string;
  chosen: { version: number; key: string; label: string } | null;
  versions: number;
  panes: number;
  role: string;
  open: number;
  waiting: number;
  threads: number;
  row: number;
};

/** A chart Claude made or updated: title, the latest version's views, open
 *  comments and any pick, and Open in studio (the Wake's route). Picking
 *  happens only in the studio. */
class ChartCard implements Card {
  el = el("div", "chat-card flow-card flow-chart");
  private title = el("span", "");
  private sub = el("p", "chat-card-d");
  private line = el("p", "flow-chart-line");
  private say = el("p", "chat-card-st");
  private studio = button("Open in studio", "ch-studio");
  private timer = 0;
  private reads = 0;
  /** Why the last read failed, apart from `say` (the studio's messages). */
  private err = el("p", "chat-card-st");
  private id = "";
  private row = 0;

  constructor(private host: CardHost) {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_CHART), this.title);
    this.studio.title = STUDIO_TIP;
    this.studio.disabled = true;
    this.studio.addEventListener("click", () => void this.openStudio());
    const btns = el("div", "chat-card-btns");
    btns.append(this.studio);
    this.el.append(head, this.sub, this.line, btns, this.err, this.say);
    this.el.hidden = true;
  }

  update(t: Tool, m: Meaning): void {
    if (m.kind !== "chart" || !m.id || !t.result) return;
    if (m.id !== this.id) {
      this.id = m.id;
      void this.load();
    }
    // Its comments and pick move in the studio, and the Wake indexes it a
    // little later: read it again now and then while it is on the page. Off
    // the page the timer stops; drawn again, it starts again.
    if (this.timer) return;
    this.timer = window.setInterval(() => {
      if (!this.el.isConnected) {
        window.clearInterval(this.timer);
        this.timer = 0;
      } else if (!document.hidden) void this.load();
    }, CHART_EVERY_MS);
  }

  private async load(): Promise<void> {
    // Reads can overlap (a slow one, then the timer's): only the newest lands.
    const seq = ++this.reads;
    try {
      const c = await invoke<ChartView>("flow_chart", { id: this.id, cwd: this.host.cwd() });
      if (seq !== this.reads) return;
      // A read that failed before (chartroom had not listed the room yet) is over.
      this.err.textContent = "";
      this.el.hidden = false;
      this.title.textContent = c.title || c.id;
      this.sub.textContent = c.purpose;
      this.sub.hidden = !c.purpose;
      const what = c.role === "view" ? "view" : "option";
      const first = c.chosen ? `picked ${c.chosen.key}${c.chosen.label ? ` · ${c.chosen.label}` : ""}` : c.panes ? `${c.panes} ${what}${c.panes === 1 ? "" : "s"}` : "no panes yet";
      const talk = c.open ? `${c.open} open comment${c.open === 1 ? "" : "s"}${c.waiting ? `, ${c.waiting} waiting on Claude` : ""}` : c.threads ? "every comment resolved" : "no comments yet";
      this.line.textContent = [c.versions ? `v${c.versions}` : "", first, talk].filter(Boolean).join(" · ");
      this.row = c.row;
      this.studio.disabled = !c.row;
      this.studio.title = c.row ? STUDIO_TIP : "The Wake has not indexed this chart yet";
    } catch (e) {
      if (seq !== this.reads) return;
      this.el.hidden = false;
      this.title.textContent = `Chart ${this.id}`;
      this.err.textContent = String(e);
    }
  }

  private async openStudio(): Promise<void> {
    this.say.textContent = "Opening the studio…";
    try {
      const o = await invoke<{ sheet: string | null; web?: string | null; detail: string }>("wake_open", { id: this.row, sub: "studio", here: true });
      if (o.web) this.host.openWeb(o.web);
      else if (o.sheet) this.host.openPage(o.sheet, this.title.textContent ?? "");
      this.say.textContent = o.detail || "";
    } catch (e) {
      this.say.textContent = String(e);
    }
  }
}

/** How often, and how many times, a Bosun card looks for its log entry. */
const SOURCE_AGAIN_MS = 4000;
const SOURCE_TRIES = 8;

const ICON_PEER = "M2 4.5h5.5a1.5 1.5 0 0 1 1.5 1.5v3.5L7.5 8H2zM4 4.5V3h6v4";
const ICON_BOSUN = "M6 1.5v9M3 4.5h6M2 8a4 4 0 0 0 8 0";

/** A message another Claude session sent this chat: kept apart from the
 *  person's, with who sent it and that it came from another session. Its
 *  words are data: drawn as text, never acted on. Reply only puts a message
 *  to Claude in the composer, for the person to edit and send. */
class PeerCard {
  el = el("div", "chat-card flow-card flow-peer");
  private title = el("span", "");
  private body = el("div", "flow-peer-b");
  private from = "";

  constructor(draft: (text: string) => void) {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_PEER), this.title);
    const note = el("p", "flow-peer-n", "From another Claude session, not from you");
    const reply = button("Reply", "peer-reply");
    reply.title = "Puts a message to Claude in the composer, to edit and send";
    reply.addEventListener("click", () => draft(`Reply to ${this.from} with SendMessage: `));
    const btns = el("div", "chat-card-btns");
    btns.append(reply);
    this.el.append(head, note, this.body, btns);
  }

  update(p: { from: string; text: string }): void {
    this.from = p.from;
    this.title.textContent = p.from;
    this.body.textContent = p.text;
  }
}

/** bosun_model's log entry: what bosun_log gives for a day. */
type BosunDay = { day: string; days: string[]; entries: Entry[] };

/** A question this chat asked the Bosun (seamux bosun ask): the question,
 *  and the answer from the call's result as markdown, with its sources when
 *  the Bosun's log has them under the ask's id. */
class BosunCard implements Card {
  el = el("div", "chat-card flow-card flow-bosun");
  private q = el("p", "flow-bosun-q");
  private answer = el("div", "flow-bosun-a");
  private src = el("p", "flow-bosun-src");
  private drawn = "";
  private looked = "";
  private question = "";

  constructor() {
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_BOSUN), el("span", "", "Asked the Bosun"));
    this.src.hidden = true;
    this.el.append(head, this.q, this.answer, this.src);
  }

  update(t: Tool, m: Meaning): void {
    if (m.kind !== "bosun") return;
    this.q.textContent = m.question;
    this.q.hidden = !m.question;
    const said = m.waiting ? "\u0000waiting" : m.answer ? m.answer : "\u0000none";
    if (said !== this.drawn) {
      this.drawn = said;
      if (m.waiting) this.answer.replaceChildren(el("p", "chat-card-st", "Waiting for the Bosun's answer…"));
      else if (m.answer) this.answer.replaceChildren(...mdInto(el("div"), m.answer).childNodes);
      else this.answer.replaceChildren(el("p", "chat-card-st", t.result?.error ? "No answer: the ask failed or timed out." : "No answer."));
    }
    this.question = m.question;
    // The ask's id, or (none printed) its question: what the lookup goes by.
    const id = askId(t) || (m.question ? `q:${m.question}` : "");
    if (m.answer && id && id !== this.looked) {
      this.looked = id;
      // Another ask's sources never stay under this one.
      this.src.replaceChildren();
      this.src.hidden = true;
      void this.sources(id);
    }
  }

  /** The log entry for this ask, today or the day before: the one with the
   *  ask's id, else, on the last look, the newest whose question is the
   *  ask's word for word. Only the Bosun's prompt has it log the id
   *  (crew-core bosun/queue.rs ask_prompt). It answers first and logs after,
   *  so a miss looks again a few times while the card is on the page. The
   *  question waits for the last look: before then, the same question asked
   *  earlier would match while this ask's entry is not written yet. */
  private async sources(id: string, tries = 0): Promise<void> {
    const same = (a: string) => a.replace(/\s+/g, " ").trim();
    const q = tries >= SOURCE_TRIES ? same(this.question) : "";
    const pick = (es: Entry[]): Entry | undefined =>
      (id.startsWith("q:") ? undefined : es.find((x) => x.id === id)) ??
      (q ? es.filter((x) => same(x.question) === q).sort((a, b) => b.at - a.at)[0] : undefined);
    try {
      const today = await invoke<BosunDay>("bosun_log", { day: null });
      let e = pick(today.entries);
      const before = today.days.filter((d) => d < today.day).sort().pop();
      if (!e && before) e = pick((await invoke<BosunDay>("bosun_log", { day: before })).entries);
      if (!e) {
        if (tries < SOURCE_TRIES && id === this.looked)
          window.setTimeout(() => {
            if (id !== this.looked) return;
            if (this.el.isConnected) void this.sources(id, tries + 1);
            // Off the page (another chat shown): the next draw looks afresh.
            else this.looked = "";
          }, SOURCE_AGAIN_MS);
        return;
      }
      if (!e.sources.length || id !== this.looked) return;
      this.src.replaceChildren(
        el("b", "", `Sources (${e.sources.length}) `),
        ...e.sources.map((s) => el("span", "chat-chip flow-src", s.label || s.ref || s.kind)),
      );
      this.src.hidden = false;
    } catch {
      // No Bosun log here: the answer stands without its sources.
    }
  }
}

/** The ask's id: --id, its stderr line, or --json's {id}. */
function askId(t: Tool): string {
  const cmd = typeof t.input.command === "string" ? t.input.command : "";
  const flag = /--id[= ]+([A-Za-z0-9._-]+)/.exec(cmd)?.[1];
  if (flag) return flag;
  const out = t.result?.text ?? "";
  return /bosun ask ([A-Za-z0-9._-]+): /.exec(out)?.[1] ?? /"id"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(out)?.[1] ?? "";
}

/** The feed's workflow cards, by entry. */
export class ChatCards {
  private cards = new Map<string, Card>();
  private peers = new Map<string, PeerCard>();
  /** Cached hasCard/syncVisible classification per tool snapshot, so streaming
   *  flushes do not re-parse historical Bash commands on every frame. */
  private classified = new WeakMap<Tool, { r: Tool["result"]; h: Tool["hook"]; e: boolean; has: boolean; syncVis: boolean }>();
  private draft: (text: string) => void;

  constructor(private host: CardHost) {
    this.draft = host.draft;
  }

  private info(t: Tool): { has: boolean; syncVis: boolean } {
    const prev = this.classified.get(t);
    if (prev && prev.r === t.result && prev.h === t.hook && prev.e === t.ended) {
      return { has: prev.has, syncVis: prev.syncVis };
    }
    const m = classify(t);
    let has = false;
    let syncVis = false;
    if (m && m.kind !== "gate") {
      if ((m.kind === "dp-check" && !!m.slug && !!m.n) || m.kind === "dp-note" || m.kind === "bosun") {
        has = true;
        syncVis = true;
      } else if ((m.kind === "dp-render" && !!m.slug) || m.kind === "lookout-open" || m.kind === "chart") {
        has = true;
      }
    }
    this.classified.set(t, { r: t.result, h: t.hook, e: t.ended, has, syncVis });
    return { has, syncVis };
  }

  /** Whether an activity tool call produces a workflow card that stays outside
   *  the turn's folded activity row while the raw tool row folds inside it. */
  hasCard(it: Item): boolean {
    if (it.k !== "tool") return false;
    return this.info(it).has;
  }

  /** Whether the promoted workflow card for `it` is visible (not hidden waiting
   *  on an async load or an empty quiz/id). Used to avoid suppressing a single
   *  activity row when the card itself stays hidden. */
  cardVisible(it: Tool): boolean {
    const inf = this.info(it);
    if (!inf.has) return false;
    if (inf.syncVis) return true;
    const c = this.cards.get(it.id);
    return !!c && !c.el.hidden;
  }

  private keepCard(id: string, card: Card): void {
    if (this.cards.size >= KEEP) {
      for (const [k, c] of this.cards) {
        if (!c.el.isConnected) {
          this.cards.delete(k);
          if (this.cards.size < KEEP) break;
        }
      }
    }
    this.cards.set(id, card);
  }

  /** Return and update the standalone workflow card element for an activity
   *  tool call, without wrapping the raw tool row above it. */
  card(it: Item): HTMLElement | null {
    if (it.k !== "tool") return null;
    const m = classify(it);
    if (!m || m.kind === "gate") return null;
    let c = this.cards.get(it.id);
    if (!c) {
      c = this.make(m) ?? undefined;
      if (!c) return null;
      this.keepCard(it.id, c);
    }
    c.update(it, m);
    if (c instanceof ReviewCard) hearReviews(c);
    return c.el;
  }

  /** ChatView.decorate: an entry's node, with its card when it has one. */
  decorate(it: Item, node: HTMLElement): HTMLElement {
    // A peer's message is drawn as its own card, in place of the note.
    if (it.k === "note") {
      const p = peerOf(it);
      if (!p) return node;
      let card = this.peers.get(it.key);
      if (!card) {
        card = new PeerCard(this.draft);
        this.peers.set(it.key, card);
        if (this.peers.size > KEEP) this.peers.delete(this.peers.keys().next().value!);
      }
      card.update(p);
      return card.el;
    }
    if (it.k !== "tool") return node;
    const m = classify(it);
    if (!m) return node;
    let card = this.cards.get(it.id);
    if (!card) {
      card = this.make(m) ?? undefined;
      if (!card) return node;
      this.keepCard(it.id, card);
    }
    card.update(it, m);
    if (card instanceof ReviewCard) hearReviews(card);
    // A gate refusal's buttons go inside the chat's own refusal card.
    if (m.kind === "gate") {
      if (card.el.parentElement !== node) {
        const prev = node.querySelector<HTMLElement>(":scope > .flow-acts");
        if (prev) prev.replaceWith(card.el);
        else node.append(card.el);
      }
      return node;
    }
    // Patched in place: keep the existing wrapper so node and card stay put.
    const parent = node.parentElement;
    if (parent?.classList.contains("flow-wrap") && card.el.parentElement === parent) return parent;
    const wrap = el("div", "flow-wrap");
    wrap.append(node, card.el);
    return wrap;
  }

  private make(m: Meaning): Card | null {
    switch (m.kind) {
      case "gate":
        return new GateCard(m, this.draft);
      case "dp-check":
        return m.slug && m.n ? new CheckCard(m, this.draft) : null;
      case "dp-render":
        return m.slug ? new QuizCard(m) : null;
      case "dp-note":
        return new NoteCard();
      case "lookout-open":
        return new ReviewCard(this.host);
      case "chart":
        return new ChartCard(this.host);
      case "bosun":
        return new BosunCard();
      default:
        return null;
    }
  }
}
