// Workflow cards in the chat's feed (ChatView.decorate): what a deep-plan
// call means, with the buttons that act on it. The person's own levers
// (open the gate, run checks, grade the quiz) run here as the person, through
// chat_flow_app.rs; Claude's work (amend, note, done) goes into the composer
// as a message to edit and send. A card outlives the entry's redraws, so its
// state (answers picked, a run going) stays while the feed streams.
import { invoke } from "@tauri-apps/api/core";
import type { Item, Tool } from "./chat_model";
import { classify, type Meaning } from "./chat_flow";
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
class QuizCard implements Card {
  el = el("div", "chat-card flow-card flow-quiz");
  private body = el("div", "flow-quiz-qs");
  private say = el("div", "chat-card-st flow-quiz-said");
  private grade = button("Grade", "quiz-grade", "chat-choice primary");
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
    const btns = el("div", "chat-card-btns");
    btns.append(this.grade);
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
    this.ids = p.quiz.map((q) => q.id);
    if (!this.loaded) {
      this.loaded = true;
      this.body.replaceChildren(...p.quiz.map((q, i) => this.question(q, i)));
    }
    // Past review, the grade passed; a plan closed before it never was.
    if (p.phase === "closed") this.lock("This plan was closed.");
    else if (p.phase !== "review") this.lock("Graded: the plan is approved.");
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
      });
      opts.append(b);
    }
    box.append(opts);
    return box;
  }

  private lock(said: string): void {
    for (const b of this.el.querySelectorAll<HTMLButtonElement>("button")) b.disabled = true;
    this.say.textContent = said;
  }

  private async send(): Promise<void> {
    this.grade.disabled = true;
    this.say.textContent = "Grading…";
    try {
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

/** The feed's workflow cards, by entry. */
export class ChatCards {
  private cards = new Map<string, Card>();

  constructor(private draft: (text: string) => void) {}

  /** ChatView.decorate: an entry's node, with its card when it has one. */
  decorate(it: Item, node: HTMLElement): HTMLElement {
    if (it.k !== "tool") return node;
    const m = classify(it);
    if (!m) return node;
    let card = this.cards.get(it.id);
    if (!card) {
      card = this.make(m) ?? undefined;
      if (!card) return node;
      this.cards.set(it.id, card);
      if (this.cards.size > KEEP) this.cards.delete(this.cards.keys().next().value!);
    }
    card.update(it, m);
    // A gate refusal's buttons go inside the chat's own refusal card.
    if (m.kind === "gate") {
      node.append(card.el);
      return node;
    }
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
      default:
        return null;
    }
  }
}
