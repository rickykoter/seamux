// The Connections page (More > Connections, plan voyage-connections): where a
// voyage can go, and the ticket links. Each row says how its connection
// stands and holds the one thing to do about it; a row with a field opens in
// place, one at a time.
//
// A row's elements live as long as the page. A fresh read of the settings
// only changes their words, so it never takes a typed address or the focus.
import { invoke } from "@tauri-apps/api/core";
import { acts, headline, saved, TICKETS, words, type Act, type Conn, type Kind } from "./connections_model";
import { onShown } from "./seen";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, on: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", `sheet-btn ${cls}`.trim(), label);
  b.type = "button";
  // Busy, not disabled: a disabled button would drop the keyboard's place.
  b.addEventListener("click", () => b.getAttribute("aria-disabled") !== "true" && on());
  return b;
}

const SVG = "http://www.w3.org/2000/svg";
/** Each connection's mark, drawn on a 20 grid with round 1.6 strokes. */
const MARKS: Record<string, string> = {
  claude: "M17.5 10a7.5 7.5 0 1 1-15 0a7.5 7.5 0 0 1 15 0M10 5v10M5.7 7.5l8.6 5M14.3 7.5l-8.6 5",
  jira: "M10 2.5l7.5 7.5-7.5 7.5L2.5 10zM10 7.5l2.5 2.5-2.5 2.5L7.5 10z",
  shortcut: "M5 3h10v14l-5-4-5 4z",
  github_issues: "M17.5 10a7.5 7.5 0 1 1-15 0a7.5 7.5 0 0 1 15 0M11.6 10a1.6 1.6 0 1 1-3.2 0a1.6 1.6 0 0 1 3.2 0",
  beads: "M7 10a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0M12.5 10a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0M18 10a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0",
};

function mark(id: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("cn-mark");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", MARKS[id] ?? "");
  svg.append(p);
  return svg;
}

/** The card every connection sits in: its name, how it stands, its buttons. */
function card(id: string, name: string): { root: HTMLElement; top: HTMLElement; said: HTMLElement; acts: HTMLElement } {
  const root = el("section", "cn-row");
  root.dataset.conn = id;
  root.setAttribute("aria-label", name);
  const top = el("div", "cn-top");
  const title = el("h4", "cn-name");
  title.append(mark(id), name);
  const said = el("p", "cn-said");
  const buttons = el("div", "cn-acts");
  top.append(title, said, buttons);
  root.append(top);
  return { root, top, said, acts: buttons };
}

function say(to: HTMLElement, state: string, tone: string, rest: string): void {
  to.replaceChildren(el("b", `cn-${tone}`, state), rest ? ` ${rest}` : "");
}

class TicketRow {
  readonly root: HTMLElement;
  private said: HTMLElement;
  private actsEl: HTMLElement;
  private buttons: HTMLButtonElement[] = [];
  private does: Act[] = [];
  private form: HTMLFormElement | null = null;
  private input: HTMLInputElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;
  private offBtn: HTMLButtonElement | null = null;
  private error = el("p", "cn-error");
  private conn: Conn | null = null;
  private busy = false;
  /** Typed and not saved, kept while another row is open. */
  private draft: string | null = null;

  constructor(readonly kind: Kind, private page: ConnectionsView) {
    const c = card(kind.id, kind.name);
    this.root = c.root;
    this.said = c.said;
    this.actsEl = c.acts;
    this.error.setAttribute("role", "alert");
    this.error.id = `cn-error-${kind.id}`;
    this.error.hidden = true;
    // Beside its field, or under a row that has none.
    this.root.append(kind.field ? this.editor() : this.error);
  }

  private editor(): HTMLFormElement {
    const f = this.kind.field!;
    const form = (this.form = el("form", "cn-more"));
    form.id = `cn-more-${this.kind.id}`;
    form.hidden = true;
    form.noValidate = true;
    const input = (this.input = el("input", "cn-input"));
    input.id = `cn-in-${this.kind.id}`;
    input.type = "text";
    input.placeholder = f.example;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("aria-describedby", `cn-hint-${this.kind.id} ${this.error.id}`);
    input.addEventListener("input", () => {
      this.draft = input.value;
      this.fail("");
    });
    const label = el("label", "cn-label", f.label);
    label.htmlFor = input.id;
    const hint = el("p", "cn-hint", f.hint);
    hint.id = `cn-hint-${this.kind.id}`;
    const row = el("div", "cn-foot");
    this.offBtn = button("Turn off", () => void this.save("", this.offBtn!));
    this.saveBtn = button("Save", () => form.requestSubmit(), "primary");
    row.append(this.offBtn, el("span", "cn-grow"), button("Cancel", () => this.close()), this.saveBtn);
    form.append(label, input, hint, this.error, row);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!input.value.trim()) {
        this.fail(f.blank);
        input.focus();
        return;
      }
      void this.save(input.value, this.saveBtn!);
    });
    form.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      this.close();
    });
    return form;
  }

  get open(): boolean {
    return !!this.form && !this.form.hidden;
  }

  /** The row's likely button: the last one. */
  focusMain(): boolean {
    const b = this.buttons[this.buttons.length - 1];
    b?.focus();
    return !!b && document.activeElement === b;
  }

  draw(c: Conn): void {
    this.conn = c;
    const w = words(this.kind, c);
    say(this.said, w.state, w.tone, w.rest);
    this.does = acts(this.kind, c);
    // The buttons there are keep their place; only their words change.
    const had = this.buttons.indexOf(document.activeElement as HTMLButtonElement);
    while (this.buttons.length > this.does.length) this.buttons.pop()!.remove();
    this.does.forEach((a, i) => {
      if (!this.buttons[i]) {
        const b = button("", () => this.press(i));
        this.buttons.push(b);
        this.actsEl.append(b);
      }
      const b = this.buttons[i];
      if (!this.busy) b.textContent = a.label;
      b.setAttribute("aria-label", `${a.label} ${this.kind.name}`);
      if (this.form) {
        b.setAttribute("aria-expanded", String(this.open));
        b.setAttribute("aria-controls", this.form.id);
      }
    });
    if (had >= this.buttons.length) this.focusMain();
    if (this.offBtn) {
      // About to go with the keyboard on it: hand the keys to the field.
      if (!c.on && document.activeElement === this.offBtn) this.input!.focus();
      this.offBtn.hidden = !c.on;
    }
    if (this.input && this.draft === null && !this.busy) this.input.value = c.value;
  }

  private press(i: number): void {
    const a = this.does[i];
    const b = this.buttons[i];
    if (a.does === "edit") return this.open ? this.close() : this.show();
    if (a.does === "check") return void this.wait(b, "Checking…", () => this.page.load());
    void this.save(a.value, b);
  }

  private show(): void {
    this.page.closeOthers(this);
    this.form!.hidden = false;
    this.root.classList.add("open");
    this.buttons[0].setAttribute("aria-expanded", "true");
    this.input!.focus();
    this.input!.select();
  }

  /** Put the field away. `keep` leaves what was typed for the next opening. */
  close(keep = false): void {
    if (!this.open || this.busy) return;
    const within = this.root.contains(document.activeElement);
    this.form!.hidden = true;
    this.root.classList.remove("open");
    this.buttons[0].setAttribute("aria-expanded", "false");
    if (!keep) {
      this.draft = null;
      this.input!.value = this.conn?.value ?? "";
    }
    this.fail("");
    if (within) this.focusMain();
  }

  private fail(text: string): void {
    this.error.textContent = text;
    this.error.hidden = !text;
    if (this.input) this.input.setAttribute("aria-invalid", String(!!text));
  }

  /** Run `job` with every control of the row held and `b` saying so. */
  private async wait(b: HTMLButtonElement, label: string, job: () => Promise<unknown>): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    this.fail("");
    const was = b.textContent;
    b.textContent = label;
    const held = [...this.root.querySelectorAll("button")];
    for (const h of held) h.setAttribute("aria-disabled", "true");
    if (this.input) this.input.readOnly = true;
    let error = "";
    try {
      await job();
    } catch (e) {
      error = String(e);
    }
    this.busy = false;
    b.textContent = was;
    for (const h of held) h.removeAttribute("aria-disabled");
    if (this.input) this.input.readOnly = false;
    if (this.conn) this.draw(this.conn);
    this.fail(error);
    return !error;
  }

  private async save(value: string, b: HTMLButtonElement): Promise<void> {
    const ok = await this.wait(b, value === "" || value === "false" ? "Turning off…" : value === "true" ? "Turning on…" : "Saving…", () => this.page.set(this.kind, value));
    if (ok) this.close();
    else if (this.open && this.root.contains(document.activeElement)) this.input!.focus();
  }
}

export class ConnectionsView {
  private line = el("span", "cn-headline");
  /** Said, not shown: the row itself shows it. */
  private live = el("p", "cn-live");
  private trouble = el("div", "cn-trouble");
  private tickets = el("div", "cn-group");
  private rows = TICKETS.map((k) => new TicketRow(k, this));
  private state: Conn[] = [];
  /** Saves so far: a read that began before one ended may be stale. */
  private saves = 0;
  private drawn = false;

  constructor(private root: HTMLElement) {
    root.classList.add("connections");
    const head = el("div", "cn-head");
    head.append(el("h2", "cn-title", "Connections"), this.line);
    this.live.setAttribute("role", "status");
    this.trouble.hidden = true;
    this.trouble.setAttribute("role", "alert");
    const places = el("div", "cn-group");
    const claude = card("claude", "claude.ai");
    say(claude.said, "Ready", "good", "built in");
    places.append(el("h3", "", "Where voyages can go"), claude.root);
    this.tickets.append(el("h3", "", "Ticket links"), ...this.rows.map((r) => r.root));
    this.tickets.hidden = true;
    const body = el("div", "cn-body");
    body.append(places, this.trouble, this.tickets);
    root.append(head, this.live, body);
    // Another window or /plugin may have changed them meanwhile.
    onShown(() => !this.root.hidden && this.shown());
  }

  /** The page was selected, or the window shows again: read them afresh. */
  shown(): void {
    void this.load().then(
      () => {
        const held = this.trouble.contains(document.activeElement);
        this.trouble.hidden = true;
        if (held) this.focusMain();
      },
      (e) => this.fail(String(e)),
    );
  }

  /** Keys go to the first row's button. False until the rows are drawn. */
  focusMain(): boolean {
    if (!this.trouble.hidden) {
      const b = this.trouble.querySelector("button");
      b?.focus();
      return !!b;
    }
    return this.drawn && this.rows[0].focusMain();
  }

  closeOthers(but: TicketRow): void {
    for (const r of this.rows) if (r !== but) r.close(true);
  }

  private fail(why: string): void {
    this.trouble.replaceChildren(el("p", "", `The settings couldn't be read. ${why}`), button("Try again", () => this.shown()));
    this.trouble.hidden = false;
  }

  async load(): Promise<void> {
    const at = this.saves;
    const state = await invoke<Conn[]>("connections_state");
    if (at === this.saves) this.draw(state);
  }

  async set(kind: Kind, value: string): Promise<void> {
    try {
      const all = await invoke<Conn[]>("connections_set", { id: kind.id, value });
      // Only this row's: another row's save may have ended since.
      const mine = all.find((c) => c.id === kind.id);
      if (!mine) return;
      this.draw(this.state.map((c) => (c.id === kind.id ? mine : c)));
      this.live.textContent = saved(kind, mine);
    } finally {
      this.saves++;
    }
  }

  private draw(state: Conn[]): void {
    this.state = state;
    this.line.textContent = headline(state);
    for (const r of this.rows) {
      const c = state.find((x) => x.id === r.kind.id);
      r.root.hidden = !c;
      if (c) r.draw(c);
    }
    this.tickets.hidden = false;
    this.drawn = true;
  }
}
