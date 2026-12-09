// A chat pane in the Sheet: its feed (markdown, folded thinking, tool cards
// with their diffs and output, hook chips), and a composer that sends, or
// queues while a turn runs. The relay's lines come through chat_app.rs's
// chat_attach; chat_model.ts makes the state they describe, and this file
// draws it. The Sheet mounts it in the pane's TermSlot (native.ts) when the
// pane's Tile has view "chat".
import { Channel, invoke } from "@tauri-apps/api/core";
import { mdBlocks, type Span } from "./bosun_model";
import { follow } from "./panelinks";
import "./chat.css";
import {
  apply, clipOutput, composerKey, endText, tokens, fresh, heldLine, noteText, toolDiff, toolState, toolSummary,
  type Chat, type Item, type Line, type Tool,
} from "./chat_model";

// A page that starts (or reloads) owns no chat yet: attachments its last
// life left would keep streaming to a page that is gone. As pty_reset does,
// this ends every attachment the app holds, a second window's too; the app
// has one Dock window, so that is this page's own.
void invoke("chat_reset").catch(() => {});

const SVG = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A small line icon, drawn in a 12×12 box. */
function icon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

/** Each tool's icon: a terminal, a page, a pencil, a lens, a globe, a branch. */
const ICONS: Record<string, string> = {
  Bash: "M2 3.5 4.5 6 2 8.5M6 9h4",
  Read: "M3 1.5h4l2 2v7H3zM5 6h2.5M5 8h2.5",
  Edit: "M2 10l.6-2.4L8 2.2 9.8 4 4.4 9.4zM7 3.2 8.8 5",
  MultiEdit: "M2 10l.6-2.4L8 2.2 9.8 4 4.4 9.4zM7 3.2 8.8 5",
  Write: "M3 1.5h4l2 2v7H3zM5 5v3M3.5 6.5h3",
  Grep: "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10",
  Glob: "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10",
  WebFetch: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM1.5 6h9M6 1.5c-2 2.5-2 6.5 0 9M6 1.5c2 2.5 2 6.5 0 9",
  WebSearch: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM1.5 6h9M6 1.5c-2 2.5-2 6.5 0 9M6 1.5c2 2.5 2 6.5 0 9",
  Agent: "M3 2v8M3 6h3.5a2 2 0 0 0 2-2V2.5M3 6h3.5a2 2 0 0 1 2 2v1.5",
  Task: "M3 2v8M3 6h3.5a2 2 0 0 0 2-2V2.5M3 6h3.5a2 2 0 0 1 2 2v1.5",
};
const TOOL_ICON = "M6.5 2.5 9.5 5.5 5 10 2 10 2 7zM5.5 3.5l3 3";

/** Inline marks as elements (never as HTML). */
function spansInto<T extends HTMLElement>(into: T, spans: Span[]): T {
  for (const s of spans) {
    if (s.t === "text") into.append(s.s);
    else if (s.t === "code") into.append(el("code", "", s.s));
    else if (s.t === "b") into.append(el("strong", "", s.s));
    else if (s.t === "i") into.append(el("em", "", s.s));
    else {
      const href = s.t === "link" ? s.href : s.s;
      const a = el("a", "chat-link", s.s);
      a.href = href;
      a.title = href;
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        void follow(href, null, ev);
      });
      into.append(a);
    }
  }
  return into;
}

/** Claude's markdown as plain elements: headings, paragraphs, lists, code,
 *  tables. */
function mdInto<T extends HTMLElement>(box: T, text: string): T {
  for (const b of mdBlocks(text)) {
    if (b.t === "h") box.append(spansInto(el(b.level <= 2 ? "h3" : "h4", "chat-md-h"), b.spans));
    else if (b.t === "p") box.append(spansInto(el("p"), b.spans));
    else if (b.t === "pre") box.append(el("pre", "chat-code", b.s));
    else if (b.t === "table") {
      const wrap = el("div", "chat-md-table");
      const table = el("table");
      const tr = el("tr");
      for (const c of b.head) tr.append(spansInto(el("th"), c));
      table.append(el("thead"), el("tbody"));
      table.tHead!.append(tr);
      for (const row of b.rows) {
        const r = el("tr");
        for (const c of row) r.append(spansInto(el("td"), c));
        table.tBodies[0].append(r);
      }
      wrap.append(table);
      box.append(wrap);
    } else {
      const list = el(b.t);
      for (const it of b.items) list.append(spansInto(el("li"), it));
      box.append(list);
    }
  }
  return box;
}

/** The least time between two redraws of one feed entry. */
const REDRAW_MS = 100;

/** How long a relay that went away is tried again after a Resume. */
const RETRY_MS = 1000;
const RETRY_FOR_MS = 30000;

export class ChatView {
  el = el("div", "chat-view");
  /** Something to say outside the feed (a refusal, a failed send). */
  onNote: (m: string) => void = () => {};
  private feed = el("div", "chat-feed");
  private dock = el("div", "chat-dock");
  private gone = el("div", "chat-gone");
  private held = el("p", "chat-held-line");
  private queueEl = el("div", "chat-queue");
  private statusEl = el("div", "chat-status");
  private box = el("textarea", "chat-input");
  private sendBtn = el("button", "chat-send");
  private hint = el("span", "chat-hint");
  private c: Chat = fresh();
  private surface = "";
  private cwd = "";
  private id: number | null = null;
  private gen = 0;
  /** Each top-level entry's element, by its key. */
  private nodes = new Map<string, HTMLElement>();
  /** Folds the person opened (thinking, tool cards), by key. */
  private opened = new Set<string>();
  /** Each chat's unsent draft and open folds, kept while another pane shows. */
  private drafts = new Map<string, string>();
  private folds = new Map<string, Set<string>>();
  /** A Resume is under way: its button waits. */
  private resuming = false;
  /** Entries and state to redraw on the next frame. */
  private dirty = new Set<string>();
  private dirtyState = false;
  private frame = 0;
  /** A redraw held back by REDRAW_MS, and when each entry last drew. */
  private later = 0;
  private drawnAt = new Map<string, number>();
  private retry = 0;
  private sending = false;

  constructor() {
    this.feed.setAttribute("role", "log");
    this.feed.setAttribute("aria-label", "Chat");
    this.feed.tabIndex = 0;
    this.gone.hidden = true;
    this.held.hidden = true;
    this.held.setAttribute("role", "status");
    this.statusEl.setAttribute("aria-live", "polite");
    const form = el("form", "chat-compose");
    this.box.rows = 1;
    this.box.placeholder = "Message Claude";
    this.box.setAttribute("aria-label", "Message Claude");
    this.box.addEventListener("input", () => this.grow());
    this.box.addEventListener("keydown", (e) => {
      const what = composerKey(e, this.box.value);
      if (what === "send") {
        e.preventDefault();
        void this.send();
      } else if (what === "blur") {
        // The first Escape leaves the box; the next is the Dock's (it hides
        // the window), as in the terminal.
        e.preventDefault();
        this.box.blur();
      }
    });
    this.sendBtn.type = "submit";
    this.sendBtn.append(icon("M6 10V2.5M2.5 6 6 2.5 9.5 6"));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.send();
    });
    const row = el("div", "chat-compose-row");
    row.append(this.box, this.sendBtn);
    form.append(row, this.hint);
    this.dock.append(this.gone, this.held, this.queueEl, this.statusEl, form);
    this.el.append(this.feed, this.dock);
    this.drawDock();
  }

  /** Show chat pane `surface` (its folder `cwd`, for a Resume). */
  show(surface: string, cwd: string): void {
    this.cwd = cwd;
    if (surface === this.surface) return;
    this.stop();
    this.surface = surface;
    this.box.value = this.drafts.get(surface) ?? "";
    this.opened = this.folds.get(surface) ?? new Set();
    this.grow();
    this.drawDock();
    this.attach();
  }

  stop(): void {
    this.gen++;
    this.detach();
    clearTimeout(this.retry);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    clearTimeout(this.later);
    this.later = 0;
    this.drawnAt.clear();
    this.c = fresh();
    this.nodes.clear();
    // What the person had going in this chat waits for its return.
    if (this.surface) {
      if (this.box.value) this.drafts.set(this.surface, this.box.value);
      else this.drafts.delete(this.surface);
      this.folds.set(this.surface, this.opened);
    }
    this.surface = "";
    this.opened = new Set();
    this.resuming = false;
    this.dirty.clear();
    this.feed.replaceChildren();
    this.box.value = "";
    this.drawDock();
  }

  focus(): void {
    if (!this.box.disabled) this.box.focus();
    else this.feed.focus();
  }

  /** Whether keys are in this chat. */
  has(e: Element | null): boolean {
    return !!e && this.el.contains(e);
  }

  private detach(): void {
    if (this.id !== null) void invoke("chat_detach", { id: this.id }).catch(() => {});
    this.id = null;
  }

  /** Attach to the pane's relay: its kept events, then live ones. A relay
   *  that does not answer reads as gone. */
  private attach(until = 0): void {
    const g = ++this.gen;
    const surface = this.surface;
    const ch = new Channel<unknown>((m) => g === this.gen && this.line(m));
    // A relay that went away and came back numbers from 0 again: all of it.
    const after = this.c.gone || this.c.last < 0 ? null : this.c.last;
    invoke<number>("chat_attach", { surfaceId: surface, after, onEvent: ch }).then(
      (id) => {
        if (g !== this.gen) void invoke("chat_detach", { id }).catch(() => {});
        else this.id = id;
      },
      (e) => {
        if (g !== this.gen) return;
        // Waiting on a Resume: try again for a while.
        if (until && Date.now() < until) {
          this.retry = window.setTimeout(() => g === this.gen && this.attach(until), RETRY_MS);
          return;
        }
        this.resuming = false;
        this.line({ op: "relay_gone" });
        if (until) this.onNote(String(e));
      },
    );
  }

  private line(m: unknown): void {
    let l: Line;
    try {
      l = (typeof m === "string" ? JSON.parse(m) : m) as Line;
    } catch {
      return;
    }
    if (!l || typeof l !== "object") return;
    if (l.op === "relay_gone") this.id = null;
    if (l.op === "hello") this.resuming = false;
    const ch = apply(this.c, l);
    for (const k of ch.items) this.dirty.add(k);
    if (ch.state) this.dirtyState = true;
    if ((this.dirty.size || this.dirtyState) && !this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  /** Draw what changed since the last frame, keeping the feed at its end
   *  when it was there. */
  private flush(): void {
    this.frame = 0;
    const f = this.feed;
    const atEnd = f.scrollTop + f.clientHeight >= f.scrollHeight - 48;
    // An entry already drawn redraws at most every REDRAW_MS: a long reply
    // streaming, or an open subagent card taking events, would otherwise
    // rebuild on every frame. Its last state is always drawn.
    const now = performance.now();
    let later = false;
    for (const key of [...this.dirty]) {
      const it = this.c.index.get(key)?.it;
      const was = this.nodes.get(key);
      if (!it) {
        this.dirty.delete(key);
        continue;
      }
      if (was && now - (this.drawnAt.get(key) ?? 0) < REDRAW_MS) {
        later = true;
        continue;
      }
      const node = this.item(it);
      if (was) was.replaceWith(node);
      else f.append(node);
      this.nodes.set(key, node);
      this.drawnAt.set(key, now);
      this.dirty.delete(key);
    }
    if (later && !this.later) {
      this.later = window.setTimeout(() => {
        this.later = 0;
        if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
      }, REDRAW_MS);
    }
    if (this.dirtyState) {
      this.dirtyState = false;
      this.drawDock();
    }
    if (atEnd) f.scrollTop = f.scrollHeight;
  }

  // ---- the feed ----

  private item(it: Item): HTMLElement {
    switch (it.k) {
      case "user": {
        const d = el("div", "chat-msg-u");
        if (it.sender !== "you") d.append(el("span", "chat-from", `from ${it.sender}`));
        d.append(el("div", "chat-bubble", it.text));
        return d;
      }
      case "text": {
        const d = mdInto(el("div", "chat-msg-a"), it.text);
        if (!it.done) d.classList.add("streaming");
        return d;
      }
      case "thinking":
        return this.fold(it.key, "chat-think", [el("span", "chat-think-t", it.done ? "Thinking" : "Thinking…")], () => [el("div", "chat-think-body", it.text)]);
      case "tool":
        return this.tool(it);
      case "hooks": {
        const d = el("div", "chat-hooks");
        for (const c of it.chips) {
          const ok = !c.outcome || c.outcome === "success";
          const chip = el("span", `chat-chip${ok ? "" : " bad"}`, `${c.event} · ${c.name}`);
          chip.title = `Hook ${c.name} on ${c.event}${c.outcome ? `: ${c.outcome}` : ": running"}`;
          d.append(chip);
        }
        return d;
      }
      case "note": {
        const t = noteText(it.text);
        const long = t.split("\n").length > 4 || t.length > 400;
        if (!long) return el("div", "chat-note", t);
        return this.fold(it.key, "chat-note-fold", [el("span", "", t.split("\n")[0].slice(0, 120))], () => [el("div", "chat-note", t)]);
      }
      case "compact":
        return el("div", "chat-sep", `Compacted${it.trigger === "auto" ? " automatically" : ""} · ${it.pre.toLocaleString()} tokens before`);
      case "card":
        return this.card(it);
      case "end":
        return el("div", `chat-end ${it.status === "interrupted" ? "stopped" : "bad"}`, endText(it.status, it.reason, it.result));
      case "resumed":
        return el("div", "chat-sep", "Resumed");
      case "gap":
        return el("div", "chat-sep", "Some events in between are no longer kept");
      case "raw":
        return el("pre", "chat-raw", it.line);
    }
  }

  /** A fold that keeps whether the person opened it across redraws; its
   *  body is drawn only while open. */
  private fold(key: string, cls: string, head: (Node | string)[], body: () => Node[]): HTMLDetailsElement {
    const d = el("details", cls);
    const s = el("summary");
    s.append(...head);
    d.append(s);
    d.open = this.opened.has(key);
    if (d.open) d.append(...body());
    d.addEventListener("toggle", () => {
      if (d.open) {
        this.opened.add(key);
        if (d.children.length === 1) d.append(...body());
      } else this.opened.delete(key);
    });
    return d;
  }

  private tool(t: Tool): HTMLElement {
    const st = toolState(t);
    const head: Node[] = [
      icon(ICONS[t.name] ?? TOOL_ICON),
      el("span", "chat-tool-name", t.name),
      el("code", "chat-tool-arg", toolSummary(t.name, t.input)),
      el("span", `chat-tool-st ${st.cls}`, st.word),
    ];
    return this.fold(t.key, `chat-tool ${st.cls}`, head, () => {
      const out: Node[] = [];
      if (t.hook) out.push(el("p", "chat-tool-hook", t.hook.reason || `A hook said ${t.hook.decision}.`));
      const d = toolDiff(t.name, t.input);
      if (d) {
        const pre = el("div", "chat-diff");
        for (const l of d.lines) pre.append(el("div", `d-${l.t}`, `${l.t === "add" ? "+" : l.t === "del" ? "−" : " "} ${l.s}`));
        if (d.more) pre.append(el("div", "d-more", `${d.more} more lines`));
        out.push(pre);
      } else if (t.name === "Bash") {
        out.push(el("pre", "chat-tool-cmd", String(t.input.command ?? "")));
      }
      if (t.children.length) {
        const kids = el("div", "chat-tool-kids");
        for (const k of t.children) kids.append(this.item(k));
        out.push(kids);
      }
      if (t.task?.summary) out.push(el("p", "chat-tool-sum", t.task.summary));
      // An edit's result says only that it was made; the diff said what. A
      // subagent's call returns a launch receipt; its summary says more.
      if (t.result && ((!d && !t.task) || t.result.error)) {
        const o = clipOutput(t.result.text);
        if (o.text) out.push(el("pre", `chat-tool-out${t.result.error ? " bad" : ""}`, o.text));
        if (o.more) out.push(el("p", "chat-tool-more", `${o.more} more lines`));
      }
      return out;
    });
  }

  /** A permission or question card. Answering it from here comes with the
   *  cards' own controls; until then it says what it waits on. */
  private card(it: Extract<Item, { k: "card" }>): HTMLElement {
    const e = it.ev;
    const d = el("div", `chat-card ${e.kind} ${it.state}`);
    if (e.kind === "permission") {
      const tool = String(e.tool ?? "");
      const input = (e.input ?? {}) as Record<string, unknown>;
      d.append(el("p", "chat-card-t", `Claude asks to use ${tool}`));
      const arg = toolSummary(tool, input);
      if (arg) d.append(el("code", "chat-card-arg", arg));
    } else {
      const qs = Array.isArray(e.questions) ? (e.questions as { question?: string; options?: { label?: string }[] }[]) : [];
      for (const q of qs) {
        d.append(el("p", "chat-card-t", q.question ?? "Claude asks a question"));
        const opts = el("div", "chat-card-opts");
        for (const o of q.options ?? []) opts.append(el("span", "chat-chip", o.label ?? ""));
        d.append(opts);
      }
    }
    const by = it.by ? ` by ${it.by}` : "";
    d.append(el("p", "chat-card-st", it.state === "waiting" ? "Waiting for an answer" : it.state === "answered" ? `Answered${by}` : "Withdrawn"));
    return d;
  }

  // ---- below the feed: gone, held, queue, status, composer ----

  private drawDock(): void {
    const c = this.c;
    // Gone: the chat has no claude until it is resumed.
    this.gone.hidden = !c.gone || !this.surface;
    if (!this.gone.hidden) {
      const b = el("button", "sheet-btn primary chat-resume", this.resuming ? "Resuming…" : "Resume");
      b.type = "button";
      b.disabled = this.resuming;
      b.title = c.session ? `claude --resume ${c.session}, in this pane` : "Start this chat's claude again";
      b.addEventListener("click", () => void this.resume());
      this.gone.replaceChildren(el("span", "", "This chat's claude has stopped."), b);
    }
    // The queue: each message waiting, with a way to take it out, and after
    // a Stop a way to send it.
    const line = heldLine(c.queue);
    this.held.hidden = !line;
    this.held.textContent = line;
    this.queueEl.hidden = !c.queue.length;
    this.queueEl.replaceChildren(
      ...c.queue.map((q) => {
        const chip = el("div", `chat-q${q.held ? " held" : ""}`);
        chip.dataset.id = q.id;
        chip.append(el("span", "chat-q-t", q.text));
        if (q.held) {
          const go = el("button", "chat-q-send", "Send");
          go.type = "button";
          go.title = "Send this message now";
          go.addEventListener("click", () => void this.op("chat_send_now", { id: q.id }));
          chip.append(go);
        }
        const x = el("button", "chat-q-x");
        x.type = "button";
        x.title = "Take this message out of the queue";
        x.setAttribute("aria-label", x.title);
        x.append(icon("M3 3l6 6M9 3 3 9"));
        x.addEventListener("click", () => void this.op("chat_cancel", { id: q.id }));
        chip.append(x);
        return chip;
      }),
    );
    // What the session is doing, the plugins' lines, and the last turn's use.
    const parts: HTMLElement[] = [];
    if (c.running) parts.push(el("span", "chat-busy", c.status === "compacting" ? "Compacting" : "Working"));
    for (const [p, t] of Object.entries(c.lines)) {
      const s = el("span", "chat-line", t);
      s.title = p;
      parts.push(s);
    }
    if (c.background) parts.push(el("span", "chat-line", `${c.background} in the background`));
    if (c.usage) {
      const u = el("span", "chat-line", `${tokens(c.usage.input)} in · ${tokens(c.usage.output)} out`);
      u.title = `The last turn: ${c.usage.input.toLocaleString()} tokens in, ${c.usage.output.toLocaleString()} out`;
      parts.push(u);
    }
    if (c.model) parts.push(el("span", "chat-line model", c.model));
    this.statusEl.replaceChildren(...parts);
    // The composer: off while the chat is gone; Enter queues while a turn runs.
    const off = c.gone || !this.surface;
    this.box.disabled = off;
    this.sendBtn.disabled = off || this.sending;
    const verb = c.running ? "Queue" : "Send";
    this.sendBtn.title = `${verb} (↵)`;
    this.sendBtn.setAttribute("aria-label", verb);
    this.hint.textContent = off ? "" : c.running ? "↵ queue for after this turn · ⇧↵ new line" : "↵ send · ⇧↵ new line";
  }

  private grow(): void {
    this.box.style.height = "auto";
    this.box.style.height = `${Math.min(this.box.scrollHeight, 200)}px`;
  }

  private async send(): Promise<void> {
    const text = this.box.value;
    if (!text.trim() || this.sending || this.box.disabled) return;
    this.sending = true;
    this.drawDock();
    try {
      await invoke("chat_send", { surfaceId: this.surface, text, sender: null });
      // Cleared only once the relay took it: a refusal keeps the text.
      // What was typed meanwhile stays: only the sent text leaves the box.
      if (this.box.value === text) this.box.value = "";
      else if (this.box.value.startsWith(text)) this.box.value = this.box.value.slice(text.length).replace(/^\s+/, "");
      this.grow();
    } catch (e) {
      this.onNote(String(e));
    }
    this.sending = false;
    this.drawDock();
  }

  private async op(cmd: string, args: Record<string, unknown>): Promise<void> {
    try {
      await invoke(cmd, { surfaceId: this.surface, ...args });
    } catch (e) {
      this.onNote(String(e));
    }
  }

  private async resume(): Promise<void> {
    if (this.resuming) return;
    this.resuming = true;
    this.drawDock();
    try {
      await invoke("chat_resume", { surfaceId: this.surface, cwd: this.cwd });
    } catch (e) {
      // A relay that answers after all, or a claude still starting in the
      // pane: attach to it.
      if (!/still run/.test(String(e))) {
        this.onNote(String(e));
        this.resuming = false;
        this.drawDock();
        return;
      }
    }
    this.attach(Date.now() + RETRY_FOR_MS);
  }
}
