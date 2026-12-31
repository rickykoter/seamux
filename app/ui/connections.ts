// The Connections page (More > Connections, plan voyage-connections): where a
// voyage can go, and the ticket links. The list on the left says how each one
// stands; the right side holds the chosen one in full.
//
// Every side is drawn once and lives as long as the page. Choosing another
// only hides it, so what was typed waits there, and a fresh read of the
// settings changes words, never a field someone changed or the focus.
import { invoke } from "@tauri-apps/api/core";
import {
  CONTENTS, headline, notionError, notionShows, notionWords, pageWords, saved, searchedWords, TICKETS, untitled, words,
  type Conn, type Hit, type Kind, type Notion, type Searched, type Words,
} from "./connections_model";
import { onShown } from "./seen";
import { ago } from "./voyages_model";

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

function field(id: string, example: string): HTMLInputElement {
  const i = el("input", "cn-input");
  i.id = `cn-in-${id}`;
  i.type = "text";
  i.placeholder = example;
  i.autocomplete = "off";
  i.spellcheck = false;
  i.setAttribute("autocapitalize", "off");
  i.setAttribute("autocorrect", "off");
  return i;
}

const since = (iso: string) => ago(iso, Date.now());

const SVG = "http://www.w3.org/2000/svg";
/** Each connection's mark, drawn on a 20 grid with round 1.6 strokes. */
const MARKS: Record<string, string> = {
  claude: "M17.5 10a7.5 7.5 0 1 1-15 0a7.5 7.5 0 0 1 15 0M10 5v10M5.7 7.5l8.6 5M14.3 7.5l-8.6 5",
  notion: "M4.5 3h11a1.5 1.5 0 0 1 1.5 1.5v11a1.5 1.5 0 0 1-1.5 1.5h-11a1.5 1.5 0 0 1-1.5-1.5v-11a1.5 1.5 0 0 1 1.5-1.5M7.5 13.5v-7l5 7v-7",
  drive: "M7.5 3h5L18 12.5 15.5 17h-11L2 12.5zM7.5 3 13 12.5M12.5 3 4.5 17M2 12.5h16",
  slack: "M3 4h14v9.5H9.5L5.5 17v-3.5H3zM6.5 7.5h7M6.5 10.2h4.5",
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
  p.setAttribute("d", MARKS[id]);
  svg.append(p);
  return svg;
}

/** One connection: its place in the list, and its side. */
class Side {
  readonly item = el("button", "cn-item");
  readonly root = el("section", "cn-side");
  protected error = el("p", "cn-error");
  protected busy = false;
  private small = el("small");
  private said = el("p", "cn-said");

  constructor(readonly id: string, readonly name: string) {
    this.item.type = "button";
    this.item.dataset.conn = id;
    const text = el("span", "cn-who");
    text.append(el("span", "cn-name", name), this.small);
    this.item.append(mark(id), text);
    this.root.dataset.conn = id;
    this.root.hidden = true;
    this.root.setAttribute("aria-label", name);
    this.error.setAttribute("role", "alert");
    this.error.id = `cn-error-${id}`;
    this.error.hidden = true;
    this.root.append(el("h3", "", name), this.said);
  }

  protected say(w: Words): void {
    this.small.textContent = w.state;
    this.small.className = `cn-${w.tone}`;
    this.said.replaceChildren(el("b", `cn-${w.tone}`, w.state), w.rest ? ` ${w.rest}` : "");
  }

  protected fail(text: string): void {
    this.error.textContent = text;
    this.error.hidden = !text;
  }

  /** Run `job` with every control of the side held and `b` saying so. Null
   *  when it went well, else why not. */
  protected async hold(b: HTMLButtonElement, label: string, job: () => Promise<unknown>): Promise<string | null> {
    this.busy = true;
    this.fail("");
    const was = b.textContent;
    b.textContent = label;
    this.root.setAttribute("aria-busy", "true");
    const held = [...this.root.querySelectorAll<HTMLElement>("button, input[type=checkbox]")];
    for (const h of held) h.setAttribute("aria-disabled", "true");
    const typed = [...this.root.querySelectorAll<HTMLInputElement>("input[type=text]")];
    for (const t of typed) t.readOnly = true;
    let error: string | null = null;
    try {
      await job();
    } catch (e) {
      error = String(e);
    }
    this.busy = false;
    this.root.removeAttribute("aria-busy");
    // A draw meanwhile may have given it new words.
    if (b.textContent === label) b.textContent = was;
    for (const h of held) h.removeAttribute("aria-disabled");
    for (const t of typed) t.readOnly = false;
    return error;
  }
}

class ClaudeSide extends Side {
  constructor() {
    super("claude", "claude.ai");
    this.say({ state: "Ready", tone: "good", rest: "Built in" });
    this.root.append(el("p", "cn-about", "A voyage's living page is published here, from the voyage itself. There is nothing to set up."),
      el("p", "cn-about", "Chats can find your artifacts too: type @ and pick Artifacts."));
  }
}

class TicketSide extends Side {
  private conn: Conn | null = null;
  private input: HTMLInputElement | null = null;
  private form: HTMLFormElement | null = null;
  private saveBtn = button("Save", () => this.form!.requestSubmit(), "primary");
  /** Turn off, or for one with no field, on too. */
  private turn = button("", () => void this.save(this.conn?.on ? (this.kind.field ? "" : "false") : "true", this.turn));
  private again = button("Check again", () => void this.hold(this.again, "Checking…", () => this.page.load()).then((why) => why && this.fail(why)));
  /** Typed and not saved. */
  private dirty = false;

  constructor(readonly kind: Kind, private page: ConnectionsView) {
    super(kind.id, kind.name);
    this.root.append(el("p", "cn-about", kind.about));
    const acts = el("div", "cn-foot");
    acts.append(this.turn, this.again);
    if (!kind.field) {
      this.root.append(this.error, acts);
      return;
    }
    const f = kind.field;
    const form = (this.form = el("form", "cn-form"));
    form.noValidate = true;
    const input = (this.input = field(kind.id, f.example));
    input.setAttribute("aria-describedby", `cn-hint-${kind.id} ${this.error.id}`);
    input.addEventListener("input", () => {
      this.dirty = true;
      this.fail("");
    });
    const label = el("label", "cn-label", f.label);
    label.htmlFor = input.id;
    const hint = el("p", "cn-hint", f.hint);
    hint.id = `cn-hint-${kind.id}`;
    acts.append(this.saveBtn);
    form.append(label, input, hint, this.error, acts);
    this.root.append(form);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.busy) return;
      if (!input.value.trim()) {
        this.fail(f.blank);
        input.focus();
        return;
      }
      void this.save(input.value, this.saveBtn);
    });
    // Escape puts the saved value back.
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing || this.busy || !this.dirty) return;
      e.preventDefault();
      e.stopPropagation();
      this.dirty = false;
      this.fail("");
      if (this.conn) this.draw(this.conn);
    });
  }

  draw(c: Conn): void {
    this.conn = c;
    this.say(words(this.kind, c));
    if (!c.on && this.input && document.activeElement === this.turn) this.input.focus();
    if (!c.missing && document.activeElement === this.again) this.turn.focus();
    this.turn.textContent = c.on ? "Turn off" : "Turn on";
    this.turn.hidden = !!this.input && !c.on;
    this.again.hidden = !c.missing;
    if (this.input && !this.dirty) this.input.value = c.value;
  }

  protected fail(text: string): void {
    super.fail(text);
    this.input?.setAttribute("aria-invalid", String(!!text));
  }

  private async save(value: string, b: HTMLButtonElement): Promise<void> {
    if (this.busy) return;
    const label = value === "" || value === "false" ? "Turning off…" : value === "true" ? "Turning on…" : "Saving…";
    const why = await this.hold(b, label, async () => {
      const mine = await this.page.set(this.kind, value);
      this.dirty = false;
      if (mine) this.page.took(mine);
    });
    if (why === null) return;
    this.fail(why);
    if (this.root.contains(document.activeElement)) this.input?.focus();
  }
}

/** Where a person signs Claude in to a connector. */
const SIGN_IN = "https://claude.ai/settings/connectors";

/** Google Drive or Slack: only searched, from a chat's @ menu, so there is
 *  nothing to set up but Claude's own sign-in. */
class SearchedSide extends Side {
  private how: Searched = { is: "" };
  /** Sign in was pressed: coming back to the app checks again. */
  private signing = false;
  private signBtn = button("Sign in", () => {
    this.signing = true;
    void invoke("open_url", { url: SIGN_IN }).catch((e) => this.fail(String(e)));
  }, "primary");
  private checkBtn = button("Check", () => void this.check());

  constructor(id: "drive" | "slack", private place: string, private page: ConnectionsView, about: string[]) {
    super(id, place);
    const foot = el("div", "cn-foot");
    foot.append(this.checkBtn, this.signBtn);
    this.root.append(
      ...about.map((t) => el("p", "cn-about", t)),
      this.error, foot,
    );
    this.draw(this.how);
  }

  private draw(d: Searched): void {
    this.how = d;
    this.say(searchedWords(this.place, d));
    const had = document.activeElement === this.signBtn;
    this.signBtn.hidden = d.is !== "out";
    if (had && this.signBtn.hidden) this.checkBtn.focus();
  }

  /** Draw what a look found, for each of `sides`: one look answers for all. */
  static async look(sides: SearchedSide[], again = false): Promise<void> {
    const s = await invoke<{ signin: string[]; down: string[] }>("chat_online_state", { again }).then((v) => v, (e) => String(e));
    for (const x of sides) x.draw(typeof s === "string" ? { is: "error", why: s } : { is: s.signin.includes(x.id) ? "out" : s.down.includes(x.id) ? "down" : "in" });
  }

  back(): void {
    if (this.signing && !this.busy) void this.check();
  }

  private async check(): Promise<void> {
    this.signing = false;
    await this.hold(this.checkBtn, "Checking…", () => SearchedSide.look(this.page.searched, true));
    this.page.tell(`${this.place}: ${searchedWords(this.place, this.how).state}.`);
  }
}

/** Notion: the page new ones go under and what goes there, for every voyage. */
class NotionSide extends Side {
  private notion: Notion | null = null;
  /** Chosen, saved or not. */
  private parent: { id: string; title: string } | null = null;
  private dirty = false;
  /** Pick a page was pressed: the setup shows though its page is missing. */
  private picking = false;
  /** Sign in was pressed: coming back to the app checks again. */
  private signing = false;
  private form = el("form", "cn-form");
  private account = el("p", "cn-value");
  private chosen = el("div", "cn-chosen");
  private chosenName = el("span", "cn-page");
  private change = button("Change", () => this.finding(true));
  private finder = el("div");
  private input = field("notion", "Paste a Notion link, or type a page's name");
  private findBtn = button("Find", () => void this.find());
  private hits = el("ul", "cn-hits");
  private boxes = new Map<string, HTMLInputElement>();
  private pages = el("div", "cn-pages");
  private pagesAs = "";
  private offBtn = button("Disconnect", () => void this.disconnect());
  private checkBtn = button("Check", () => void this.check());
  private cancelBtn = button("Cancel", () => this.cancel());
  private saveBtn = button("Save", () => void this.save(), "primary");
  private fixBtn = button("", () => this.fix(), "primary");

  constructor(private page: ConnectionsView) {
    super("notion", "Notion");
    this.root.append(el("p", "cn-about", "Chats can search it too: type @ and pick Notion. That needs no setup here."));
    const { form, input } = this;
    form.noValidate = true;
    input.setAttribute("aria-describedby", this.error.id);
    input.addEventListener("input", () => this.touched());
    const label = el("label", "cn-label cn-up cn-field", "New pages go under");
    label.htmlFor = input.id;
    this.change.setAttribute("aria-label", "Change the page new pages go under");
    this.chosen.append(this.chosenName, this.change);
    this.hits.setAttribute("aria-label", "Pages found");
    const line = el("div", "cn-line");
    line.append(input, this.findBtn);
    this.finder.append(line, this.hits);
    const where = el("div");
    where.append(this.chosen, this.finder);

    const what = el("div");
    what.setAttribute("role", "group");
    what.setAttribute("aria-label", "What goes");
    for (const [id, name] of CONTENTS) {
      const l = el("label", "cn-check");
      const box = el("input");
      box.type = "checkbox";
      // Held like the buttons, without losing the keyboard's place.
      box.addEventListener("click", (e) => this.busy && e.preventDefault());
      box.addEventListener("change", () => this.touched());
      this.boxes.set(id, box);
      l.append(box, name);
      what.append(l);
    }
    what.append(el("p", "cn-hint", "Pictures and scenario text never go."));
    form.append(
      el("span", "cn-label", "Account"), this.account, label, where, el("span", "cn-label cn-up", "What goes"), what,
      el("p", "cn-note", "Regatta stores no Notion password or token. It writes only the pages it makes."),
    );
    const foot = el("div", "cn-foot");
    foot.append(this.offBtn, this.checkBtn, this.cancelBtn, this.saveBtn, this.fixBtn);
    this.root.append(form, this.error, this.pages, foot);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!this.busy) void (this.finder.hidden ? this.save() : this.find());
    });
    form.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing || this.busy || this.cancelBtn.hidden) return;
      e.preventDefault();
      e.stopPropagation();
      this.cancel();
    });
  }

  private touched(): void {
    this.dirty = true;
    this.fail("");
    this.show();
  }

  draw(n: Notion): void {
    this.notion = n;
    if (n.error !== "missing") this.picking = false;
    this.say(notionWords(n, since));
    this.account.textContent = n.setup?.account ? `Signed in through Claude to ${n.setup.account}` : "Through the Notion connector in Claude";
    if (!this.dirty && !this.picking) this.reset();
    this.drawPages(n);
    this.show();
  }

  /** What is on show, and which buttons. */
  private show(): void {
    const n = this.notion!;
    const shows = notionShows(n);
    const setup = shows === "setup" || this.picking;
    const had = document.activeElement;
    this.form.hidden = !setup;
    this.fixBtn.hidden = setup;
    if (shows !== "setup") this.fixBtn.textContent = shows === "sign-in" ? "Sign in" : "Pick a page";
    this.saveBtn.hidden = !setup;
    // Nothing to put back, nothing to cancel.
    this.cancelBtn.hidden = !setup || !(this.dirty || this.picking || (!!this.parent && !this.finder.hidden));
    this.offBtn.hidden = !n.setup;
    this.checkBtn.hidden = !n.setup && !n.error;
    if (had instanceof HTMLElement && this.root.contains(had) && !had.getClientRects().length) this.focusMain();
  }

  /** The side's likely control. */
  private focusMain(): void {
    if (!this.fixBtn.hidden) this.fixBtn.focus();
    else if (this.finder.hidden) this.change.focus();
    else this.input.focus();
  }

  private drawPages(n: Notion): void {
    // Drawn again only when it moved, so a link keeps the keyboard.
    const rows = n.pages.map((p) => ({ ...p, ...pageWords(p, since) }));
    const as = JSON.stringify(rows);
    if (as === this.pagesAs) return;
    this.pagesAs = as;
    this.pages.replaceChildren();
    if (!rows.length) return;
    const list = el("ul", "cn-made");
    for (const p of rows) {
      const li = el("li");
      const text = el("div", "cn-who");
      text.append(el("span", "cn-name", p.title), el("small", `cn-${p.tone}`, p.text));
      li.append(text);
      if (!p.gone) {
        const b = button("Open", () => void invoke("open_url", { url: p.url }).catch((e) => this.fail(String(e))));
        b.setAttribute("aria-label", `Open ${p.title} in Notion`);
        li.append(b);
      }
      list.append(li);
    }
    this.pages.append(el("h4", "", `Pages regatta made (${rows.length})`), list);
  }

  /** The setup as it was saved. */
  private reset(): void {
    const s = this.notion?.setup;
    this.dirty = false;
    this.parent = s ? { id: s.parent_id, title: s.parent_title } : null;
    for (const [id, box] of this.boxes) box.checked = !s || s.contents.includes(id);
    this.input.value = "";
    this.finding(false);
  }

  private cancel(): void {
    this.picking = false;
    this.fail("");
    this.reset();
    this.show();
    if (document.activeElement === document.body) this.focusMain();
  }

  /** Show the finder, or the page chosen. With none chosen, the finder. */
  private finding(on: boolean): void {
    const find = on || !this.parent;
    this.finder.hidden = !find;
    this.chosen.hidden = find;
    this.hits.replaceChildren();
    if (this.parent) this.chosenName.textContent = untitled(this.parent.title);
    if (!on) return;
    this.show();
    this.input.focus();
  }

  private fix(): void {
    if (notionShows(this.notion!) === "sign-in") {
      this.signing = true;
      void invoke("open_url", { url: SIGN_IN }).catch((e) => this.fail(String(e)));
      return;
    }
    this.picking = true;
    this.finding(true);
  }

  /** The app shows again: a person who went to sign in is back. */
  back(): void {
    if (this.signing && !this.busy) void this.check();
  }

  private async check(): Promise<void> {
    this.signing = false;
    const why = await this.hold(this.checkBtn, "Checking…", async () => this.page.notionIs(await invoke<Notion>("notion_check")));
    if (why !== null) return this.fail(notionError(why));
    this.page.tell(`Notion: ${notionWords(this.notion!, since).state}.`);
  }

  private async find(): Promise<void> {
    const text = this.input.value;
    if (!text.trim()) {
      this.fail("Type a page's name, or paste its link.");
      return this.input.focus();
    }
    let hits: Hit[] = [];
    this.hits.replaceChildren();
    const why = await this.hold(this.findBtn, "Finding…", async () => (hits = await invoke<Hit[]>("notion_find", { text })));
    if (why !== null) return this.refused(why);
    // A pasted link means its page.
    if (text.includes("://") && hits.length === 1) return this.choose(hits[0]);
    if (!hits.length) return this.fail("No page has that name. Try fewer words, or paste the page's link.");
    for (const h of hits) {
      const li = el("li");
      const b = button("", () => this.choose(h), "cn-hit");
      b.append(el("span", "", untitled(h.title)), el("small", "", h.edited ? `edited ${since(h.edited)}` : ""));
      li.append(b);
      this.hits.append(li);
    }
    this.page.tell(`${hits.length} ${hits.length === 1 ? "page" : "pages"} found.`);
    if (this.root.contains(document.activeElement)) this.hits.querySelector("button")!.focus();
  }

  /** A find or save that failed. Signed out has its own side. */
  private refused(why: string): void {
    if (why === "signed-out") return this.page.notionIs({ ...this.notion!, error: why });
    this.fail(notionError(why));
  }

  private choose(h: Hit): void {
    this.parent = { id: h.id, title: h.title };
    this.dirty = true;
    this.input.value = "";
    this.finding(false);
    this.show();
    this.change.focus();
  }

  private async save(): Promise<void> {
    const contents = CONTENTS.map(([id]) => id).filter((id) => this.boxes.get(id)!.checked);
    if (!this.parent || !this.finder.hidden) {
      this.fail(this.hits.childElementCount ? "Pick one of the pages found first." : "Find the page new pages go under first.");
      return this.input.focus();
    }
    if (!contents.length) {
      this.fail("Choose at least one thing to send.");
      return this.boxes.get(CONTENTS[0][0])!.focus();
    }
    const parent = this.parent.id;
    const why = await this.hold(this.saveBtn, "Opening the page…", async () => {
      const n = await invoke<Notion>("notion_save", { parent, contents });
      this.dirty = this.picking = false;
      this.page.notionIs(n);
    });
    if (why !== null) return this.refused(why);
    this.page.tell("Notion is ready.");
  }

  private async disconnect(): Promise<void> {
    const why = await this.hold(this.offBtn, "Disconnecting…", async () => {
      const n = await invoke<Notion>("notion_disconnect");
      this.dirty = this.picking = false;
      this.page.notionIs(n);
    });
    if (why !== null) return this.fail(notionError(why));
    this.page.tell("Notion is off. Its pages stay in Notion.");
  }
}

export class ConnectionsView {
  private line = el("span", "cn-headline");
  /** Said, not shown: the page itself shows it. */
  private live = el("p", "cn-live");
  private trouble = el("div", "cn-trouble");
  private split = el("div", "cn-split");
  private notionSide = new NotionSide(this);
  /** The places only a chat's @ menu searches. */
  readonly searched = [
    new SearchedSide("drive", "Google Drive", this, [
      "Type @ in a chat and pick Google Drive to find a file. Nothing is sent until you press Enter, and each search uses a little of your Claude usage.",
      "Regatta stores no Google password or token, and changes nothing in your Drive.",
    ]),
    new SearchedSide("slack", "Slack", this, [
      "Type @ in a chat and pick Slack to find a message. Nothing is sent until you press Enter, and each search uses a little of your Claude usage.",
      "Enter searches public channels. Your private channels and direct messages are searched only when you press the button for them.",
      "Regatta stores no Slack password or token, and posts nothing.",
    ]),
  ];
  private ticketSides = TICKETS.map((k) => new TicketSide(k, this));
  private sides: Side[] = [new ClaudeSide(), this.notionSide, ...this.searched, ...this.ticketSides];
  private chosen: Side = this.notionSide;
  private state: Conn[] = [];
  private notion: Notion | null = null;
  /** Saves so far: a read that began before one ended may be stale. */
  private saves = 0;

  constructor(private root: HTMLElement) {
    root.classList.add("connections");
    const head = el("div", "cn-head");
    head.append(el("h2", "cn-title", "Connections"), this.line);
    this.live.setAttribute("role", "status");
    this.trouble.hidden = true;
    this.trouble.setAttribute("role", "alert");
    const list = el("nav", "cn-list");
    list.setAttribute("aria-label", "Connections");
    const [claude, notion, drive, slack, ...tickets] = this.sides.map((s) => s.item);
    list.append(el("h3", "", "Where voyages can go"), claude, notion, el("h3", "", "Searched from chats"), drive, slack, el("h3", "", "Ticket links"), ...tickets);
    for (const s of this.sides) s.item.addEventListener("click", () => this.choose(s));
    list.addEventListener("keydown", (e) => {
      const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      const at = this.sides.findIndex((s) => s.item === document.activeElement);
      const to = this.sides[at + by];
      if (!by || at < 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      if (!to) return;
      this.choose(to);
      to.item.focus();
    });
    this.split.hidden = true;
    this.split.append(list, ...this.sides.map((s) => s.root));
    root.append(head, this.live, this.trouble, this.split);
    this.choose(this.chosen);
    // Another window or /plugin may have changed them meanwhile.
    onShown(() => {
      if (this.root.hidden) return;
      this.shown();
    });
    // The browser can open beside the app, which then never hides: coming
    // back from signing in only gives it the keys again.
    window.addEventListener("focus", () => {
      if (this.root.hidden) return;
      this.notionSide.back();
      for (const s of this.searched) s.back();
    });
  }

  /** Show one connection's side. */
  choose(side: Side | string): void {
    const s = typeof side === "string" ? this.sides.find((x) => x.id === side) : side;
    if (!s) return;
    this.chosen = s;
    for (const x of this.sides) {
      x.root.hidden = x !== s;
      if (x === s) x.item.setAttribute("aria-current", "true");
      else x.item.removeAttribute("aria-current");
    }
  }

  /** The page was selected, or the window shows again: read them afresh. */
  shown(): void {
    this.notionSide.back();
    for (const s of this.searched) s.back();
    // Apart from the rest: it takes a few seconds.
    void SearchedSide.look(this.searched);
    void this.load().then(
      () => {
        const held = this.trouble.contains(document.activeElement);
        this.trouble.hidden = true;
        if (held) this.focusMain();
      },
      (e) => this.fail(String(e)),
    );
  }

  /** Keys go to the chosen connection in the list. False until it is drawn. */
  focusMain(): boolean {
    if (!this.trouble.hidden) {
      const b = this.trouble.querySelector("button");
      b?.focus();
      return !!b;
    }
    if (this.split.hidden) return false;
    this.chosen.item.focus();
    return document.activeElement === this.chosen.item;
  }

  private fail(why: string): void {
    this.trouble.replaceChildren(el("p", "", `The settings couldn't be read. ${why}`), button("Try again", () => this.shown()));
    this.trouble.hidden = false;
  }

  async load(): Promise<void> {
    const at = this.saves;
    const [state, notion] = await Promise.all([invoke<Conn[]>("connections_state"), invoke<Notion>("notion_state")]);
    if (at !== this.saves) return;
    this.state = state;
    this.notion = notion;
    for (const t of this.ticketSides) {
      const c = state.find((x) => x.id === t.id);
      if (c) t.draw(c);
    }
    this.notionSide.draw(notion);
    this.split.hidden = false;
    this.count();
  }

  /** Save one ticket setting; answers how it now stands. */
  async set(kind: Kind, value: string): Promise<Conn | undefined> {
    try {
      const all = await invoke<Conn[]>("connections_set", { id: kind.id, value });
      // Only this one's: another's save may have ended since.
      return all.find((c) => c.id === kind.id);
    } finally {
      this.saves++;
    }
  }

  took(c: Conn): void {
    this.state = this.state.map((x) => (x.id === c.id ? c : x));
    const t = this.ticketSides.find((x) => x.id === c.id)!;
    t.draw(c);
    this.count();
    this.tell(saved(t.kind, c));
  }

  notionIs(n: Notion): void {
    this.saves++;
    this.notion = n;
    this.notionSide.draw(n);
    this.count();
  }

  /** Say something to a screen reader. */
  tell(text: string): void {
    this.live.textContent = text;
  }

  private count(): void {
    this.line.textContent = headline(this.state, this.notion);
  }
}
