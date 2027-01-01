// Workflow cards in the chat's feed (ChatView.decorate): what a deep-plan
// call means, with the buttons that act on it. The person's own levers
// (open the gate, run checks, grade the quiz) run here as the person, through
// chat_flow_app.rs; Claude's work (amend, note, done) goes into the composer
// as a message to edit and send. A card outlives the entry's redraws, so its
// state (answers picked, a run going) stays while the feed streams.
import { convertFileSrc, invoke, listen, transport } from "./chat_transport";
import type { Item, Tool } from "./chat_model";
import { chartRefIds, classify, newestCharts, peerOf, type Meaning } from "./chat_flow";
import { visualHeight } from "./chat_turns_model";
import type { Entry } from "./bosun_model";
import { mdInto } from "./chat";
import { sourceChip } from "./chat_aside";
import { isWindowHidden } from "./seen";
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
  /** Hidden only while it loads what it shows: it will show. */
  coming?(): boolean;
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
      if (!this.el.isConnected || isWindowHidden()) return;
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
    if (this.el.classList.contains("waiting")) {
      queueMicrotask(() => {
        if (this.el.isConnected && this.el.classList.contains("waiting")) {
          this.el.closest(".chat-view")?.classList.add("has-quiz");
        }
      });
    }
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
    this.el.closest(".chat-view")?.classList.add("has-quiz");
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
      // A letter, not a key: no key press picks it.
      b.append(el("span", "flow-q-l", o.letter), el("span", "", o.text));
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
    const view = this.el.closest(".chat-view");
    if (view) view.classList.toggle("has-quiz", !!view.querySelector(".flow-quiz.waiting"));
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
  /** Say something outside the feed. */
  note?: (m: string) => void;
  /** The chat's entries now, so a card drawn before the next settle is
   *  shaped by them (whole or a line) rather than guessed. */
  items?: () => Item[];
  /** Draw the turns a chat just shown has not drawn yet. */
  whole?: () => void;
  /** Said after scrolling the feed to something in a card. */
  jumped?: () => void;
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

  coming(): boolean {
    return !!this.id;
  }

  /** Whether this card shows review `id`, and is on the page. */
  shows(id: string): boolean {
    return this.el.isConnected && (!id || id === this.id);
  }
}

/** A version's panes, as the card draws them (wake.rs panes_of). */
type ChartPanes = { n: number; panes: { key: string; label: string; role: string }[] };
/** A thread on a chart, as the card lists it; `waits` is chartroom's word. */
type ChartThread = {
  id: string;
  version: number;
  pane: string;
  pin: { text: string; path: string } | null;
  resolved: boolean;
  waits: "person" | "claude" | "";
  messages: { id: string; by: string; text: string; kind: string; to: string; at: string }[];
};

/** chat_flow_app.rs's flow_chart: the Wake's chart card, and its row. */
type ChartView = {
  id: string;
  room: string;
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
  latest: ChartPanes | null;
  previous: ChartPanes | null;
  threadList: ChartThread[];
};

/** flow_chart, shared as flow_plan is: the cards of one chart (a full one,
 *  its earlier mentions, Claude's reply lines) share one read in flight, and
 *  reuse it while it is fresh. hub:charts makes every next read fresh. */
const charts = new Map<string, { at: number; p: Promise<ChartView> }>();
function readChart(id: string, cwd: string, fresh = false): Promise<ChartView> {
  const k = `${cwd}\n${id}`;
  const had = charts.get(k);
  if (had && !fresh && (had.at === 0 || performance.now() - had.at < FRESH_MS)) return had.p;
  const entry = { at: 0, p: invoke<ChartView>("flow_chart", { id, cwd }) };
  charts.set(k, entry);
  entry.p.then(
    () => (entry.at = performance.now()),
    () => charts.get(k) === entry && charts.delete(k),
  );
  return entry.p;
}

/** The chart cards made, for the one hub:charts listener and the one
 *  message listener (their frames' heights, pins and keys). */
const chartCards = new Set<ChartCard>();
const replyLines = new Set<ChartReplyLine>();
let chartsHeard = false;
function hearCharts(): void {
  if (chartsHeard) return;
  chartsHeard = true;
  void listen("hub:charts", () => {
    // Whatever moved, the next read is fresh: a comment, a version, a pick.
    charts.clear();
    for (const c of chartCards) if (c.el.isConnected) void c.load();
    for (const r of replyLines) {
      if (r.el.isConnected) void r.load();
      else replyLines.delete(r);
    }
  });
  window.addEventListener("message", (e) => {
    for (const c of chartCards) if (c.el.isConnected && c.hear(e)) return;
  });
}

/** A chart pane's page, from the app's regattavisual: scheme (chat_turns_app.rs
 *  visual_page's chart/ route): the pane with chartroom's anchor and the
 *  height reporter. convertFileSrc encodes its argument whole, slashes
 *  included, so the route is joined after it. */
function paneUrl(room: string, id: string, n: number, key: string): string {
  const seg = [room, id, String(n), key].map(encodeURIComponent).join("/");
  return `${convertFileSrc("", "regattavisual")}chart/${seg}`;
}

/** A wheel turn the chart's frame handed over (it is as tall as its page,
 *  so it never scrolls): the stage takes what it can, and once it is at its
 *  end the rest goes on out to the scrollers around it, the chat's feed. */
export function wheelOut(from: HTMLElement, dx: number, dy: number): void {
  for (let n: HTMLElement | null = from; n && (dx || dy); n = n.parentElement) {
    const st = getComputedStyle(n);
    if (dy && /^(auto|scroll)$/.test(st.overflowY)) dy -= scrollPart(n, dy, true);
    if (dx && /^(auto|scroll)$/.test(st.overflowX)) dx -= scrollPart(n, dx, false);
  }
}

/** Scroll `n` by as much of `d` as it has room for; how much it took. */
function scrollPart(n: HTMLElement, d: number, vertical: boolean): number {
  const pos = vertical ? n.scrollTop : n.scrollLeft;
  const max = vertical ? n.scrollHeight - n.clientHeight : n.scrollWidth - n.clientWidth;
  const take = d < 0 ? Math.max(d, -pos) : Math.min(d, Math.max(0, max - pos));
  if (Math.abs(take) < 0.5) return 0;
  if (vertical) n.scrollTop = pos + take;
  else n.scrollLeft = pos + take;
  return take;
}

/** How many times, and how often, a card whose chart the Wake has not
 *  indexed yet looks again (Open in studio needs the row). */
const ROW_TRIES = 6;
const ROW_AGAIN_MS = 5000;

/** One frame on the stage: a version's pane, scaled to the card's width
 *  by the width the page was drawn for (anchor.js's ready). */
class PaneFrame {
  el = el("div", "flow-chart-sizer");
  frame = el("iframe", "flow-chart-frame");
  url = "";
  hashes: string[] = [];
  ready = false;
  private h = 160;
  private w = 0;

  constructor(title: string) {
    // Scripts run, but the page has an origin of its own: it cannot reach
    // the app, and its policy keeps it off the network.
    this.frame.setAttribute("sandbox", "allow-scripts");
    this.frame.setAttribute("referrerpolicy", "no-referrer");
    this.frame.title = title;
    this.el.append(this.frame);
  }

  load(url: string): void {
    if (url === this.url) return;
    this.url = url;
    this.ready = false;
    this.hashes = [];
    this.frame.src = url;
  }

  /** Let the page go (the card became a line): its scripts stop. */
  unload(): void {
    if (!this.url) return;
    this.url = "";
    this.ready = false;
    this.hashes = [];
    this.frame.src = "about:blank";
  }

  post(msg: Record<string, unknown>): void {
    this.frame.contentWindow?.postMessage({ chartroom: 1, ...msg }, "*");
  }

  height(h: number): void {
    this.h = h;
    this.fit();
  }

  width(w: number): void {
    this.w = w;
    this.fit();
  }

  /** Drawn at its page's own width, shrunk to the stage's. */
  fit(): void {
    const room = this.el.parentElement?.clientWidth ?? 0;
    const scale = this.w && room && this.w > room ? room / this.w : 1;
    this.frame.style.width = scale < 1 ? `${this.w}px` : "100%";
    this.frame.style.height = `${this.h}px`;
    this.frame.style.transform = scale < 1 ? `scale(${scale})` : "";
    this.el.style.height = `${Math.ceil(this.h * scale)}px`;
  }
}

/** A chart in the chat (Claude made, changed or read it, or the person
 *  @-named it). The newest mention draws it whole: the latest version's
 *  options or views in a frame, a tab each, hold to compare with the
 *  version before, the pins, and the threads with Reply and Resolve, all
 *  recorded as the person's through the studio's server. Comment pins the
 *  next click in the frame. Earlier mentions draw one line. Picking happens
 *  only in the studio. */
class ChartCard implements Card {
  el = el("div", "chat-card flow-card flow-chart");
  private full = el("div", "flow-chart-full");
  private line = el("button", "flow-chart-old");
  private title = el("span", "flow-chart-ttl");
  private meta = el("span", "flow-sum");
  private sub = el("p", "chat-card-d");
  private tabs = el("div", "flow-chart-tabs");
  private stage = el("div", "flow-chart-stage");
  private badge = el("p", "flow-chart-badge");
  private cur = new PaneFrame("Chart");
  private prev = new PaneFrame("Chart, the version before");
  private list = el("ul", "flow-threads");
  private done = el("details", "flow-threads-done");
  private doneList = el("ul", "flow-threads");
  private hint = el("span", "flow-sum");
  private count = el("span", "flow-sum flow-chart-count");
  private form = el("form", "flow-reply");
  private box = el("textarea", "flow-reply-in");
  private say = el("p", "chat-card-st");
  private err = el("p", "chat-card-st");
  private compare = button("Hold to compare", "ch-compare");
  private studio = button("Open in studio", "ch-studio");
  private comment = button("Comment", "ch-comment", "chat-choice primary");
  private rows = new Map<string, ThreadRow>();
  private c: ChartView | null = null;
  private pane = "";
  private reads = 0;
  private tries = 0;
  private holding = false;
  /** Comment mode: "" off, "pick" waiting for a click, "write" a pin placed. */
  private mode: "" | "pick" | "write" = "";
  /** The comment's pin, and the version it was picked on: a version that
   *  lands while the person writes never re-points it. */
  private draftPin: { path: string; dx: number; dy: number; text: string } | null = null;
  private draftOn = 0;
  private draftPane = "";
  /** An op in flight: a second send waits for it (a double submit posts once). */
  private busy = false;
  /** The tabs drawn, by their panes: redrawn only when those change, so a
   *  focused tab keeps its focus through a read. */
  private tabsSig = "";
  private focusN = 0;
  /** A thread to open once the chart is read. */
  private focusNext = "";
  id = "";
  /** The feed entry it draws under, for newestCharts. */
  key = "";
  private latest = true;

  constructor(private host: CardHost) {
    const head = el("div", "chat-card-t flow-card-t flow-chart-h");
    head.append(icon(ICON_CHART), this.title, this.meta, el("span", "flow-sp"), this.compare, this.studio);
    this.compare.title = "Shows the version before while held (or Space, on the preview); outlined where they differ";
    this.compare.hidden = true;
    this.studio.title = STUDIO_TIP;
    this.studio.disabled = true;
    this.studio.addEventListener("click", () => void this.openStudio());
    // Held: a pointer, or Space or Enter on the button. A pointer let go
    // over the frame is heard from inside it (anchor.js's release).
    this.compare.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.hold(true);
    });
    for (const t of ["pointerup", "pointercancel", "pointerleave"]) this.compare.addEventListener(t, () => this.hold(false));
    this.compare.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) {
        e.preventDefault();
        this.hold(true);
      }
    });
    this.compare.addEventListener("keyup", (e) => {
      if (e.key === " " || e.key === "Enter") this.hold(false);
    });
    this.compare.addEventListener("blur", () => this.hold(false));
    this.tabs.setAttribute("role", "tablist");
    this.stage.tabIndex = 0;
    this.stage.setAttribute("aria-label", "Chart preview: Space held compares with the version before");
    this.stage.addEventListener("keydown", (e) => this.stageKey(e.key, true, e));
    this.stage.addEventListener("keyup", (e) => this.stageKey(e.key, false, e));
    this.prev.el.classList.add("prev");
    this.stage.append(this.cur.el, this.prev.el, this.badge);
    this.badge.hidden = true;
    new ResizeObserver(() => {
      this.cur.fit();
      this.prev.fit();
    }).observe(this.stage);
    this.done.append(el("summary", ""), this.doneList);
    this.done.hidden = true;
    this.comment.title = "Then click the spot in the preview to pin it; recorded in the studio as yours";
    this.comment.addEventListener("click", () => (this.mode ? this.stopComment() : this.startComment()));
    this.box.rows = 2;
    this.box.placeholder = "Your comment, recorded in the studio as yours (⌘↵ sends, Esc stops)";
    this.box.dataset.k = "ch-comment-in";
    const send = button("Send comment", "ch-comment-send");
    send.type = "submit";
    this.form.append(this.box, send);
    this.form.hidden = true;
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.sendComment();
    });
    this.box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.sendComment();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.stopComment();
      }
    });
    const foot = el("div", "chat-card-btns flow-chart-foot");
    foot.append(this.comment, this.hint, el("span", "flow-sp"), this.count);
    this.full.append(head, this.sub, this.tabs, this.stage, this.list, this.done, foot, this.form, this.err, this.say);
    this.line.type = "button";
    this.line.dataset.k = "ch-old";
    this.line.title = "Draw this chart here too";
    this.line.addEventListener("click", () => this.setLatest(true, true));
    this.line.hidden = true;
    this.el.append(this.full, this.line);
    this.el.hidden = true;
    chartCards.add(this);
    hearCharts();
  }

  update(t: Tool, m: Meaning): void {
    if ((m.kind !== "chart" && m.kind !== "chart-read") || !m.id || !t.result || t.result.error) return;
    this.show(m.id, t.key);
  }

  coming(): boolean {
    return !!this.id;
  }

  /** Draw chart `id`, mentioned at feed entry `key`. */
  show(id: string, key: string): void {
    chartCards.add(this);
    this.key = key;
    if (id === this.id) return;
    this.id = id;
    void this.load();
  }

  /** Whether this card is the chart's newest mention (full), or an earlier
   *  one (a line). `asked`: the person opened the line. */
  setLatest(on: boolean, asked = false): void {
    if (asked) this.el.dataset.opened = "1";
    const full = on || this.el.dataset.opened === "1";
    if (full === this.latest) return;
    this.latest = full;
    this.drawShape();
  }

  private drawShape(): void {
    this.full.hidden = !this.latest;
    this.line.hidden = this.latest;
    this.el.classList.toggle("old", !this.latest);
    if (!this.latest) {
      this.stopComment();
      this.hold(false);
      // A line has no frames: they load again when the card draws whole.
      this.cur.unload();
      this.prev.unload();
    } else if (this.c) this.draw(this.c);
  }

  /** Read the chart again (hub:charts, an op, or the Wake's first index). */
  load = async (fresh = false): Promise<void> => {
    if (!this.id) return;
    // Reads can overlap: only the newest lands.
    const seq = ++this.reads;
    try {
      const c = await readChart(this.id, this.host.cwd(), fresh);
      if (seq !== this.reads) return;
      this.err.textContent = "";
      this.el.hidden = false;
      this.c = c;
      this.draw(c);
      if (this.focusNext) this.focusThread(this.focusNext);
      if (!c.row && this.tries < ROW_TRIES) {
        this.tries++;
        window.setTimeout(() => this.el.isConnected && !this.c?.row && void this.load(true), ROW_AGAIN_MS);
      }
    } catch (e) {
      if (seq !== this.reads) return;
      // A read much later is not what the person pressed Show for.
      this.focusNext = "";
      this.el.hidden = false;
      this.title.textContent = `Chart ${this.id}`;
      this.err.textContent = String(e);
    }
  };

  private draw(c: ChartView): void {
    const title = c.title || c.id;
    this.title.textContent = title;
    const v = c.latest;
    const panes = v?.panes ?? [];
    const views = (panes[0]?.role ?? c.role) === "view";
    const what = views ? "view" : "option";
    const mine = c.threadList.filter((t) => t.waits === "person").length;
    const theirs = c.threadList.filter((t) => t.waits === "claude").length;
    this.meta.textContent = [
      v ? `v${v.n}` : "",
      c.chosen ? `picked ${c.chosen.key}${c.chosen.label ? ` · ${c.chosen.label}` : ""}` : panes.length ? `${panes.length} ${what}${panes.length === 1 ? "" : "s"}` : "no panes yet",
      mine ? `${mine} wait${mine === 1 ? "s" : ""} on you` : "",
      theirs ? `${theirs} on Claude` : "",
    ].filter(Boolean).join(" · ");
    this.line.replaceChildren(icon(ICON_CHART), el("span", "", `${title}${v ? ` · v${v.n}` : ""}`), el("span", "flow-sum", " · newest card below"));
    this.sub.textContent = c.purpose;
    this.sub.hidden = !c.purpose;
    this.studio.disabled = !c.row;
    this.studio.title = c.row ? STUDIO_TIP : "The Wake has not indexed this chart yet";
    if (!this.latest) return;
    if (!panes.some((p) => p.key === this.pane)) this.pane = (c.chosen && c.chosen.version === v?.n ? c.chosen.key : "") || panes[0]?.key || "";
    const sig = JSON.stringify([views, panes.map((p) => [p.key, p.label])]);
    if (sig !== this.tabsSig) {
      this.tabsSig = sig;
      this.tabs.replaceChildren(
        ...panes.map((p, i) => {
          const b = button("", `ch-tab:${p.key}`, "flow-chart-tab");
          b.setAttribute("role", "tab");
          b.setAttribute("aria-selected", String(p.key === this.pane));
          b.append(el("span", "flow-chart-k", views ? String(i + 1) : p.key), document.createTextNode(p.label || p.key));
          b.addEventListener("click", () => {
            if (this.pane === p.key) return;
            this.pane = p.key;
            this.stopComment();
            if (this.c) this.draw(this.c);
          });
          return b;
        }),
      );
    }
    for (const b of this.tabs.querySelectorAll<HTMLButtonElement>(".flow-chart-tab")) b.setAttribute("aria-selected", String(b.dataset.k === `ch-tab:${this.pane}`));
    this.tabs.hidden = panes.length < 2;
    this.stage.hidden = !v || !this.pane;
    this.comment.disabled = !v || !this.pane;
    if (v && this.pane) this.cur.load(paneUrl(c.room, c.id, v.n, this.pane));
    // The version before, loaded out of sight, for the compare.
    const before = c.previous && c.previous.panes.some((p) => p.key === this.pane) ? c.previous : null;
    this.compare.hidden = !before;
    if (before) {
      this.compare.textContent = `Hold to compare v${before.n}`;
      this.prev.load(paneUrl(c.room, c.id, before.n, this.pane));
    }
    this.place();
    this.drawThreads(c);
    this.hint.textContent = this.mode === "pick" ? "click the spot in the preview to pin it · Esc stops" : this.mode === "write" ? "" : "then click the preview to pin it";
    // The chart's own counts: the list is its newest threads only.
    const shut = c.threads - c.open;
    this.count.textContent = c.threads ? `${c.threads} thread${c.threads === 1 ? "" : "s"}${shut ? `, ${shut} resolved` : ""}` : "no comments yet";
  }

  private drawThreads(c: ChartView): void {
    const row = (t: ChartThread) => {
      let r = this.rows.get(t.id);
      if (!r) {
        r = new ThreadRow(this, t.id);
        this.rows.set(t.id, r);
      }
      r.draw(t, c);
      return r.el;
    };
    // Open threads, the newest last as the studio lists them; resolved folded.
    const open = c.threadList.filter((t) => !t.resolved).map(row);
    const shut = c.threadList.filter((t) => t.resolved).map(row);
    keepOrder(this.list, open);
    keepOrder(this.doneList, shut);
    this.list.hidden = !open.length;
    this.done.hidden = !shut.length;
    this.done.querySelector("summary")!.textContent = `${shut.length} resolved`;
  }

  /** Pins on the frame: the open threads on this version's pane, and a
   *  comment's pin while one is being written. */
  private place(): void {
    const c = this.c;
    const v = c?.latest;
    if (!c || !v || !this.cur.ready) return;
    const pins: Record<string, unknown>[] = c.threadList
      .filter((t) => t.pin?.path && t.version === v.n && t.pane === this.pane)
      .map((t) => ({ n: Number(t.id.slice(1)) || 0, path: t.pin!.path, dx: 0, dy: 0, text: t.pin!.text, waits: t.waits === "person", resolved: t.resolved, focus: Number(t.id.slice(1)) === this.focusN }));
    if (this.draftPin && this.draftOn === v.n && this.draftPane === this.pane) pins.push({ n: 0, ...this.draftPin, draft: true });
    this.cur.post({ type: "place", pins });
  }

  /** A message from a window: true when it came from one of this card's frames. */
  hear(e: MessageEvent): boolean {
    const f = e.source === this.cur.frame.contentWindow ? this.cur : e.source === this.prev.frame.contentWindow ? this.prev : null;
    if (!f) return false;
    const h = visualHeight(e.data);
    if (h !== null) {
      f.height(h);
      return true;
    }
    const d = e.data as { chartroom?: unknown; type?: unknown } & Record<string, unknown>;
    if (!d || typeof d !== "object" || d.chartroom !== 1) return true;
    if (d.type === "ready") {
      f.ready = true;
      f.hashes = Array.isArray(d.hashes) ? d.hashes.filter((x): x is string => typeof x === "string") : [];
      f.width(typeof d.width === "number" ? d.width : 0);
      f.post({ type: "wheel", on: true });
      if (f === this.cur) {
        if (this.mode === "pick") this.cur.post({ type: "mode", pin: true });
        this.place();
      }
    } else if (d.type === "pin" && f === this.cur && this.mode === "pick") {
      const p = d.pin as { path?: unknown; dx?: unknown; dy?: unknown; text?: unknown } | null;
      if (!p || typeof p.path !== "string") return true;
      this.draftPin = { path: p.path, dx: Number(p.dx) || 0, dy: Number(p.dy) || 0, text: typeof p.text === "string" ? p.text.slice(0, 120) : "" };
      this.draftOn = this.c?.latest?.n ?? 0;
      this.draftPane = this.pane;
      this.mode = "write";
      this.cur.post({ type: "mode", pin: false });
      this.place();
      this.form.hidden = false;
      this.hint.textContent = this.draftPin.text ? `on "${this.draftPin.text}"` : "";
      this.box.focus();
    } else if (d.type === "focus" && f === this.cur) {
      this.focusThread(`t${Number(d.n) || 0}`);
    } else if (d.type === "release") {
      this.hold(false);
    } else if (d.type === "key" && typeof d.key === "string") {
      this.stageKey(d.key, d.down === true, null);
    } else if (d.type === "wheel") {
      const unit = d.mode === 1 ? 16 : d.mode === 2 ? this.stage.clientHeight : 1;
      wheelOut(this.stage, (Number(d.dx) || 0) * unit, (Number(d.dy) || 0) * unit);
    }
    return true;
  }

  /** A key on the stage, or pressed inside its frame. */
  private stageKey(key: string, down: boolean, e: KeyboardEvent | null): void {
    if (key === " " && !this.compare.hidden) {
      e?.preventDefault();
      if (!e?.repeat) this.hold(down);
    } else if (key === "Escape" && down && this.mode) {
      e?.preventDefault();
      e?.stopPropagation();
      this.stopComment();
    }
  }

  /** Show the version before while held, outlined where it differs. */
  private hold(on: boolean): void {
    if (on === this.holding || (on && (this.compare.hidden || !this.prev.ready))) return;
    this.holding = on;
    this.stage.classList.toggle("comparing", on);
    this.compare.setAttribute("aria-pressed", String(on));
    const v = this.c?.latest?.n ?? 0;
    const before = this.c?.previous?.n ?? 0;
    this.badge.textContent = `Showing v${before}, outlined where v${v} differs`;
    this.badge.hidden = !on;
    if (on) this.prev.post({ type: "outline", against: this.cur.hashes, hold: true });
    else {
      this.prev.post({ type: "unoutline" });
      // Let go: what is new in this version, outlined for a moment.
      this.cur.post({ type: "outline", against: this.prev.hashes });
    }
  }

  private startComment(): void {
    if (!this.cur.ready) {
      this.say.textContent = "The preview is still loading.";
      return;
    }
    this.mode = "pick";
    this.say.textContent = "";
    this.comment.textContent = "Stop";
    this.comment.setAttribute("aria-pressed", "true");
    this.hint.textContent = "click the spot in the preview to pin it · Esc stops";
    this.stage.classList.add("picking");
    this.cur.post({ type: "mode", pin: true });
    this.stage.focus();
  }

  private stopComment(): void {
    if (!this.mode) return;
    const had = this.draftPin;
    this.mode = "";
    this.draftPin = null;
    this.draftOn = 0;
    this.draftPane = "";
    this.form.hidden = true;
    this.comment.textContent = "Comment";
    this.comment.setAttribute("aria-pressed", "false");
    this.hint.textContent = "then click the preview to pin it";
    this.stage.classList.remove("picking");
    this.cur.post({ type: "mode", pin: false });
    if (had) this.place();
  }

  private async sendComment(): Promise<void> {
    const v = this.c?.latest;
    const text = this.box.value.trim();
    if (!text) {
      this.say.textContent = "Write the comment first.";
      this.box.focus();
      return;
    }
    if (!v || !this.draftPin || !this.draftOn || !this.draftPane) return;
    const ok = await this.op({ op: "comment", version: this.draftOn, pane: this.draftPane, pin: this.draftPin, text }, "Commenting…", "Commented, as yours.");
    if (ok) {
      this.box.value = "";
      this.stopComment();
    }
  }

  /** An op on the chart through the studio's server, as the person. */
  async op(op: Record<string, unknown>, doing: string, did: string, say = this.say): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    this.full.classList.add("busy");
    say.textContent = doing;
    try {
      await invoke("flow_chart_op", { id: this.id, cwd: this.host.cwd(), op });
      say.textContent = did;
      void this.load(true);
      return true;
    } catch (e) {
      say.textContent = String(e);
      return false;
    } finally {
      this.busy = false;
      this.full.classList.remove("busy");
    }
  }

  /** Open thread `id`'s row, show its pane and light its pin. */
  focusThread(id: string): void {
    this.focusNext = this.c ? "" : id;
    const r = this.rows.get(id);
    const t = this.c?.threadList.find((x) => x.id === id);
    if (!r || !t) return;
    if (t.resolved) this.done.open = true;
    if (this.c?.latest && t.version === this.c.latest.n && t.pane && t.pane !== this.pane) {
      this.pane = t.pane;
      this.draw(this.c);
    }
    this.focusN = Number(id.slice(1)) || 0;
    this.place();
    for (const x of this.rows.values()) x.el.classList.toggle("on", x === r);
    r.el.scrollIntoView({ block: "nearest" });
    this.host.jumped?.();
  }

  draftToClaude(text: string): void {
    this.host.draft(text);
  }

  private async openStudio(): Promise<void> {
    const row = this.c?.row;
    // The Mac opens a studio on its own screen; a phone has the room's page.
    if (this.c?.room && transport().kind === "phone") return this.host.openPage(`/room/${this.c.room}/#${this.id}`, this.title.textContent ?? "");
    if (!row) return;
    this.say.textContent = "Opening the studio…";
    try {
      const o = await invoke<{ sheet: string | null; web?: string | null; detail: string }>("wake_open", { id: row, sub: "studio", here: true });
      if (o.web) this.host.openWeb(o.web);
      else if (o.sheet) this.host.openPage(o.sheet, this.title.textContent ?? "");
      this.say.textContent = o.detail || "";
    } catch (e) {
      this.say.textContent = String(e);
    }
  }
}

/** `list`'s children as `items`, moving nothing when they are already a
 *  prefix (a reply being typed keeps its focus). */
function keepOrder(list: HTMLElement, items: HTMLElement[]): void {
  const kids = [...list.children];
  const prefix = kids.length <= items.length && kids.every((n, i) => items[i] === n);
  if (prefix) list.append(...items.slice(kids.length));
  else list.replaceChildren(...items);
}

/** Who said it, in the card's words. */
const whoSaid = (by: string) => (by === "human" ? "you" : by === "agent" ? "Claude" : by || "someone");

/** One thread on a chart card: where it is pinned, its messages, and
 *  Reply and Resolve (or Reopen), the person's through the studio. */
class ThreadRow {
  el = el("li", "flow-thread");
  private head = el("button", "flow-thread-h");
  private msgs = el("div", "flow-thread-m");
  private acts = el("div", "chat-card-btns");
  private reply = button("Reply", "th-reply");
  private shut = button("Resolve", "th-resolve");
  private form = el("form", "flow-reply");
  private box = el("textarea", "flow-reply-in");
  private say = el("p", "chat-card-st");
  private t: ChartThread | null = null;

  constructor(private card: ChartCard, id: string) {
    this.head.type = "button";
    this.head.dataset.k = `th:${id}`;
    this.head.title = "Show its pin in the preview";
    this.head.addEventListener("click", () => this.card.focusThread(id));
    this.reply.addEventListener("click", () => {
      this.form.hidden = !this.form.hidden;
      if (!this.form.hidden) this.box.focus();
    });
    this.shut.addEventListener("click", () => {
      const t = this.t;
      if (t) void this.card.op({ op: t.resolved ? "reopen" : "resolve", item: t.id }, t.resolved ? "Reopening…" : "Resolving…", t.resolved ? "Reopened, as yours." : "Resolved, as yours.", this.say);
    });
    this.acts.append(this.reply, this.shut);
    this.box.rows = 2;
    this.box.placeholder = "Your reply, recorded in the studio as yours (⌘↵ sends, Esc stops)";
    this.box.dataset.k = "th-reply-in";
    const send = button("Send reply", "th-reply-send");
    send.type = "submit";
    this.form.append(this.box, send);
    this.form.hidden = true;
    const go = async () => {
      const t = this.t;
      const text = this.box.value.trim();
      if (!t) return;
      if (!text) {
        this.say.textContent = "Write the reply first.";
        this.box.focus();
        return;
      }
      if (await this.card.op({ op: "reply", item: t.id, text }, "Sending…", "Replied, as yours.", this.say)) {
        this.box.value = "";
        this.form.hidden = true;
      }
    };
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void go();
    });
    this.box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void go();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.form.hidden = true;
        this.reply.focus();
      }
    });
    this.el.append(this.head, this.msgs, this.acts, this.form, this.say);
  }

  draw(t: ChartThread, c: ChartView): void {
    this.t = t;
    this.el.classList.toggle("waits", t.waits === "person");
    this.el.classList.toggle("closed", t.resolved);
    const pane = c.latest?.panes.find((p) => p.key === t.pane)?.label || t.pane;
    const where = [t.pin?.text ? `on "${t.pin.text}"` : "", `v${t.version}${pane ? ` ${pane}` : ""}`].filter(Boolean).join(" · ");
    const state = t.resolved ? el("span", "flow-thread-st", "resolved") : t.waits === "person" ? el("span", "chat-chip flow-thread-wait", "waits on you") : t.waits === "claude" ? el("span", "flow-thread-st", "waits on Claude") : null;
    this.head.replaceChildren(el("span", "flow-thread-n", t.id), el("span", "flow-thread-at", where), ...(state ? [state] : []));
    this.msgs.replaceChildren(
      ...t.messages
        .filter((m) => m.text || m.kind === "status")
        .map((m) => {
          const p = el("p", `flow-msg by-${m.by || "someone"}`);
          p.append(el("b", "", whoSaid(m.by)), document.createTextNode(m.kind === "status" ? ` ${m.to === "resolved" ? "resolved it" : m.to === "open" ? "reopened it" : "changed it"}${m.text ? `: ${m.text}` : ""}` : `: ${m.text}`));
          return p;
        }),
    );
    this.shut.textContent = t.resolved ? "Reopen" : "Resolve";
    this.shut.dataset.k = t.resolved ? "th-reopen" : "th-resolve";
    this.reply.hidden = t.resolved;
    if (t.resolved) this.form.hidden = true;
  }
}

/** Claude's answer in a chart's thread (chartroom reply, resolve, reopen):
 *  one line naming the thread and its pin, and Show, which opens the
 *  thread on the chart's newest card. */
class ChartReplyLine implements Card {
  el = el("div", "flow-chart-reply");
  private words = el("span", "flow-chart-reply-w");
  private m: Extract<Meaning, { kind: "chart-reply" }> | null = null;

  constructor(private host: CardHost) {
    const show = button("Show", "ch-reply-show", "flow-link");
    show.title = "Open the thread on the chart's card";
    show.addEventListener("click", () => {
      const m = this.m;
      if (!m) return;
      this.host.whole?.();
      // This feed's card: another chat on the page (the Bosun's) may show
      // the same chart.
      const feed = this.el.closest(".chat-feed");
      const card = [...chartCards].reverse().find((c) => c.el.isConnected && c.el.closest(".chat-feed") === feed && c.id === m.id && !c.el.classList.contains("old"));
      if (card) {
        card.el.scrollIntoView({ block: "nearest" });
        this.host.jumped?.();
        card.focusThread(m.thread);
      }
    });
    this.el.append(icon(ICON_CHART), this.words, show);
    this.el.hidden = true;
    replyLines.add(this);
    hearCharts();
  }

  update(t: Tool, m: Meaning): void {
    if (m.kind !== "chart-reply" || !t.result || t.result.error) return;
    const same = this.m && this.m.id === m.id && this.m.thread === m.thread;
    this.m = m;
    this.el.hidden = false;
    this.say("");
    if (!same) void this.load();
  }

  private say(pin: string): void {
    const m = this.m;
    if (!m) return;
    const did = m.op === "reply" ? "replied" : m.op === "resolve" ? "resolved it" : "reopened it";
    const on = pin ? ` on "${pin}"` : ` on ${m.id}`;
    this.words.replaceChildren(el("span", "flow-thread-n", m.thread), document.createTextNode(` Claude ${did}${on}${m.text ? ": " : ""}`), el("span", "flow-chart-reply-t", m.text));
  }

  /** The thread's pin text, from the chart. */
  load = async (): Promise<void> => {
    const m = this.m;
    if (!m) return;
    try {
      const c = await readChart(m.id, this.host.cwd());
      if (m !== this.m) return;
      this.say(c.threadList.find((t) => t.id === m.thread)?.pin?.text ?? "");
    } catch {
      // No chart to read here: the line stands on the command's words.
    }
  };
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

  constructor(private host: CardHost) {
    this.src.setAttribute("aria-label", "Sources");
    const head = el("p", "chat-card-t flow-card-t");
    head.append(icon(ICON_BOSUN), el("span", "", "Bosun"), el("span", "flow-by", "Claude asked"));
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
        ...e.sources.map((s) => sourceChip(s, (m) => this.host.note?.(m))),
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
  /** This feed's chart cards. The settle shapes only these: another chat
   *  on the page (the Bosun's, a guest's) has cards of its own, and shaping
   *  them by this chat's newest mentions flipped them between whole and a
   *  line, reloading their frames, each time either chat settled. */
  private charts = new Set<ChartCard>();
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
      } else if ((m.kind === "dp-render" && !!m.slug) || m.kind === "lookout-open" || m.kind === "chart" || m.kind === "chart-read" || m.kind === "chart-reply") {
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
    // Made now if the feed has not drawn it yet (the turn's summary asks
    // before its entries draw), and counted as shown while it loads: else
    // the turn drew its one-step row first, then dropped it on a later
    // redraw once the card had read its record, and the feed jumped.
    this.card(it);
    const c = this.cards.get(it.id);
    return !!c && (!c.el.hidden || !!c.coming?.());
  }

  private keepCard(id: string, card: Card): void {
    if (this.cards.size >= KEEP) {
      for (const [k, c] of this.cards) {
        if (!c.el.isConnected) {
          this.cards.delete(k);
          if (c instanceof ChartCard) {
            chartCards.delete(c);
            this.charts.delete(c);
          }
          if (c instanceof ChartReplyLine) replyLines.delete(c);
          if (this.cards.size < KEEP) break;
        }
      }
    }
    this.cards.set(id, card);
    if (card instanceof ChartCard) this.charts.add(card);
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
    if (c instanceof ChartCard) this.shape(c);
    return c.el;
  }

  /** For each chart, the entry of its newest mention (chat_flow's
   *  newestCharts), as of the last settle. */
  private newest = new Map<string, string>();
  /** The entries the last settle saw, subagents' steps included. */
  private known = new Set<string>();
  private settled = "";
  /** The entries the last read from host.items saw (their count and last key). */
  private looked = "";

  /** The feed settled (chat_rail, at most once a SETTLE_MS): the newest
   *  mention of each chart draws whole, the earlier ones a line. */
  settle(items: Item[], mark: string): void {
    if (mark === this.settled && !this.since.size) return;
    this.settled = mark;
    this.look(items);
    for (const c of this.charts) if (c.el.isConnected) this.shape(c);
  }

  /** Read which mention of each chart is the newest from `items`. */
  private look(items: Item[]): void {
    this.newest = newestCharts(items);
    const keys = (xs: Item[]): string[] => xs.flatMap((i) => (i.k === "tool" ? [i.key, ...keys(i.children)] : [i.key]));
    this.known = new Set(keys(items));
    this.since.clear();
  }

  /** Charts whose newest card was drawn since the last settle, by id. */
  private since = new Map<string, string>();

  private shape(c: ChartCard): void {
    // Drawn before a settle saw its entry (a chat just shown, or a new
    // mention): read the entries now, when the chat gives them, so the card
    // draws whole or a line once instead of whole first and a line at the
    // settle (its frame loaded, then let go). An earlier card of the same
    // chart turns to a line with it.
    const items = !this.known.has(c.key) ? this.host.items?.() : undefined;
    // Read once per change of the entries: many cards drawn in one flush
    // (a chat just shown) share one read.
    const mark = items ? `${items.length}\n${items[items.length - 1]?.key ?? ""}` : "";
    if (items && mark !== this.looked) {
      this.looked = mark;
      this.look(items);
      for (const x of this.charts) if (x !== c && x.id === c.id && x.el.isConnected) x.setLatest(this.newest.get(x.id) === x.key);
    }
    // Drawn since the last settle: newer than what it knew (the feed only
    // grows at its end). The next settle says for sure.
    if (!this.since.has(c.id) && !this.known.has(c.key) && this.newest.has(c.id)) {
      this.since.set(c.id, c.key);
      for (const x of this.charts) if (x !== c && x.id === c.id && x.el.isConnected) x.setLatest(false);
    }
    const at = this.since.get(c.id) ?? this.newest.get(c.id);
    // Not known yet (newer than the last settle): it is the newest.
    c.setLatest(!at || at === c.key);
  }

  /** Chart `id`'s card under feed entry `key` (a visual kept as a chart). */
  chartFor(id: string, key: string): HTMLElement {
    const k = `${key}#chart:${id}`;
    let c = this.cards.get(k);
    if (!(c instanceof ChartCard)) {
      c = new ChartCard(this.host);
      this.keepCard(k, c);
    }
    const card = c as ChartCard;
    card.show(id, key);
    this.shape(card);
    return card.el;
  }

  /** The cards under a message that @-named charts, one a chart. */
  private refCards(it: Extract<Item, { k: "user" }>): ChartCard[] {
    const out: ChartCard[] = [];
    for (const id of chartRefIds(it.text)) {
      const k = `${it.key}#chart:${id}`;
      let c = this.cards.get(k);
      if (!(c instanceof ChartCard)) {
        c = new ChartCard(this.host);
        this.keepCard(k, c);
      }
      const card = c as ChartCard;
      card.show(id, it.key);
      this.shape(card);
      out.push(card);
    }
    return out;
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
    // A message that @-named charts: their cards under it.
    if (it.k === "user") {
      const refs = this.refCards(it);
      if (!refs.length) return node;
      const parent = node.parentElement;
      if (parent?.classList.contains("flow-wrap") && refs.every((c) => c.el.parentElement === parent)) return parent;
      const wrap = el("div", "flow-wrap flow-wrap-u");
      wrap.append(node, ...refs.map((c) => c.el));
      return wrap;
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
    if (card instanceof ChartCard) this.shape(card);
    // A gate refusal's buttons go inside the chat's own refusal card.
    if (m.kind === "gate") {
      const into = node.querySelector<HTMLElement>(":scope > .chat-deny-body") ?? node;
      if (card.el.parentElement !== into) {
        const prev = into.querySelector<HTMLElement>(":scope > .flow-acts");
        if (prev) prev.replaceWith(card.el);
        else into.append(card.el);
        // Folded, the row says there is something to do about it.
        const by = node.querySelector<HTMLElement>(":scope > summary > .chat-deny-by");
        if (by && into !== node) by.textContent = "deep-plan gate · 3 options";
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
      case "chart-read":
        return new ChartCard(this.host);
      case "chart-reply":
        return new ChartReplyLine(this.host);
      case "bosun":
        return new BosunCard(this.host);
      default:
        return null;
    }
  }
}
