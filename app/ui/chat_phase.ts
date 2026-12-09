// The phase surfaces the app draws itself in the Sheet's page tab, for the
// phases no plugin page covers (chat_rail.ts opens them as the phase moves):
// the plan before render, read from the chat's own events. deep-plan keeps
// no state until render; once rendered, the plan's review page takes over.
import { type Draft, type Fork } from "./chat_flow";
import "./chat_flow.css";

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
