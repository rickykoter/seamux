// The Dock's New workspace form: a repo, a branch and Claude's first
// message, made with no terminal (newws_app.rs). The steps show as they run;
// the new workspace opens in the Dock when it is up.
import { Channel, invoke } from "@tauri-apps/api/core";
import { firstMessage, parseSource, type Beads, type Source } from "./source";

type Repo = { name: string; path: string; base: string };
type Options = { repos: Repo[]; prefix: string; remote: boolean; sandbox: boolean; chat?: boolean };
type StepMsg = { step: string; phase: "start" | "done" | "warn" | "failed"; detail: string };
type Made = { path: string; branch: string; workspaceRef: string; workspaceId: string | null };
/** One choice in the Model row (newws_app.rs ModelRow). */
type ModelRow = { value: string; label: string; slots: string | null; claude: boolean; chat: boolean; routed: boolean; local: boolean; heavy: boolean };
const CLAUDE: ModelRow = { value: "", label: "Claude Opus (your login)", slots: null, claude: true, chat: true, routed: false, local: false, heavy: false };

const STEPS: Record<string, string> = {
  fetch: "Fetch origin",
  worktree: "Add the worktree",
  fixups: "Get it ready to commit",
  sandbox: "Start the sandbox",
  workspace: "Open the workspace",
};

const LAST_REPO = "seamux.newws.repo";
/** The Model row's last pick, per repo: `seamux.newws.model.<repo>`. */
const LAST_MODEL = "seamux.newws.model.";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const SVG = "http://www.w3.org/2000/svg";
/** A step's mark: a turning arc, a check, a bang or a cross. */
function mark(phase: StepMsg["phase"] | "wait"): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("class", `newws-mark ${phase}`);
  const p = document.createElementNS(SVG, "path");
  p.setAttribute(
    "d",
    {
      wait: "M6 1.5a4.5 4.5 0 1 1-4.5 4.5",
      start: "M6 1.5a4.5 4.5 0 1 1-4.5 4.5",
      done: "M2.5 6.2 5 8.5l4.5-5",
      warn: "M6 2.5v4.5M6 9.2v.3",
      failed: "M3 3l6 6M9 3 3 9",
    }[phase],
  );
  s.append(p);
  return s;
}

/** A small SVG from one path, for the source chip. */
function icon(cls: string, d: string): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("class", cls);
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}

/** A branch name out of a sentence: "Fix the login bug!" -> "fix-the-login-bug". */
export function slug(text: string): string {
  return text
    .replace(/['’]/g, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 6)
    .join("-")
    .slice(0, 48)
    .replace(/-+$/, "")
    .replace(TRAILING, "");
}

/** Small words a cut-off name should not end on ("…-loop-on"). */
const TRAILING = /(-(a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|with))+$/;

function remembered(): string {
  try {
    return localStorage.getItem(LAST_REPO) ?? "";
  } catch {
    return "";
  }
}

function remember(repo: string): void {
  try {
    localStorage.setItem(LAST_REPO, repo);
  } catch {
    /* a private store: the first repo is the default next time */
  }
}

/** The repo's last pick ("" is Claude), or null when it has none. */
function rememberedModel(repo: string): string | null {
  try {
    return localStorage.getItem(LAST_MODEL + repo);
  } catch {
    return null;
  }
}

function rememberModel(repo: string, value: string): void {
  try {
    localStorage.setItem(LAST_MODEL + repo, value);
  } catch {
    /* a private store: Claude is the default next time */
  }
}

/** What a pick turns off, and why, in one line; "" when nothing. */
export function modelNote(m: ModelRow, sandboxOffered: boolean): string {
  if (m.local) return `Runs on this Mac through Ollama.${m.heavy ? " It takes more than half this Mac's memory while loaded, so other apps may slow down." : ""} Remote Control${sandboxOffered ? " and the sandbox are" : " is"} off.`;
  if (!m.claude) return `${m.label} runs without Remote Control${sandboxOffered ? " or the sandbox" : ""}: both start Claude Code.`;
  if (m.routed) return `Remote Control is off: Claude Code refuses it when ANTHROPIC_BASE_URL isn't Anthropic's.${sandboxOffered ? " The sandbox runs plain Claude, so it's off too." : ""}`;
  if (m.value && sandboxOffered) return "The sandbox runs plain Claude, without a profile's env, so it's off.";
  return "";
}

/** The Model pick's profile name, or null. An Ollama row names its lean
 *  profile; `full` asks for the one that loads your whole setup. */
export function profileOf(m: Pick<ModelRow, "value" | "local">, full: boolean): string | null {
  if (!m.value.startsWith("profile:")) return null;
  const name = m.value.slice("profile:".length);
  return m.local && full ? name.replace(/^ollama:/, "ollama-full:") : name;
}

/** A button's words, then its key as a keycap. */
function keyed(b: HTMLButtonElement, words: string, key: string): void {
  b.replaceChildren(words, el("kbd", "newws-key", key));
}

export class NewWorkspace {
  /** Called with the new workspace's UUID once it is open. */
  onMade: (ws: string) => void = () => {};
  /** The form closed, made or not. */
  onClose: () => void = () => {};
  private el = el("div", "newws");
  private card = el("form", "newws-card");
  private repo = el("select", "newws-repo");
  /** Sticky workspace name (what the work is about, independent of branch). */
  private name = el("input", "newws-name");
  private prefix = el("span", "newws-prefix");
  private branch = el("input", "newws-branch");
  private prompt = el("textarea", "newws-prompt");
  /** The bug source found in the prompt, under it. */
  private sourceRow = el("div", "newws-row newws-sourcerow");
  private sourceName = el("b");
  private sourceDrop = el("button", "newws-source-x");
  private sourceHow = el("span", "", "Claude gathers it with deep-plan intake, then plans the bug");
  /** The Model row: Claude, a profile or another harness (D7). */
  private model = el("select", "newws-model");
  /** Under it: a profile's slot map, and what the pick turns off. */
  private modelNote = el("div", "newws-row newws-modelnote");
  /** An Ollama model's: load your plugins, skills and MCP servers too. */
  private full = el("input");
  private fullRow = el("label", "newws-row");
  private modelSlots = el("span", "newws-model-slots");
  private modelWhy = el("span", "newws-model-why");
  private models: ModelRow[] = [CLAUDE];
  /** Counts model lists asked for, so a late one for another repo is dropped. */
  private modelAsk = 0;
  private source: Source | null = null;
  /** The picked repo's ready beads (new_ws_beads_ready): none with the
   *  beads option off, no bd, or a repo without Beads, and then no row. */
  private beads: Beads | null = null;
  private beadsRow = el("div", "newws-row newws-top newws-beadsrow");
  private beadsList = el("div", "newws-beads");
  private beadsRefresh = el("button", "newws-beads-refresh");
  /** Counts ready lists asked for, so a late one for another repo is dropped. */
  private beadsAsk = 0;
  /** The link the person dismissed: it stays plain text until the link changes. */
  private dismissed = "";
  private more = el("details", "newws-more");
  private moreSum = el("summary");
  private base = el("input", "newws-base");
  private remote = el("input");
  /** Remote Control as the person last set it: a pick that greys it out
   *  unticks the box, and picking Claude again puts this back. */
  private remoteWanted = false;
  /** Open the session as a chat: the setting, which a change here sets. */
  private chat = el("input");
  /** A chat's first permission mode: auto unless picked. */
  private mode = el("select", "newws-mode");
  /** The mode picked for Claude, kept between openings, and for a local
   *  model, which asks first each time: auto's check would be its own to make. */
  private modes = { claude: "auto", local: "default" };
  private modeRow = el("label", "newws-row");
  private sandbox = el("select", "newws-sandbox");
  private sandboxRow = el("label", "newws-row");
  private steps = el("ol", "newws-steps");
  private say = el("p", "newws-say");
  private cancel = el("button", "sheet-btn", "Cancel");
  private create = el("button", "sheet-btn newws-go", "Create");
  private opts: Options | null = null;
  private busy = false;
  /** Made this opening, though not yet listed: Create (⌘↵, Enter) is done. */
  private made = false;
  /** The person changed the repo this opening: a late list must not undo it. */
  private chosen = false;
  /** Counts openings, so a list asked for by an earlier one is dropped. */
  private opening = 0;

  constructor() {
    this.el.hidden = true;
    this.card.setAttribute("role", "dialog");
    this.card.setAttribute("aria-label", "New workspace");
    this.card.noValidate = true;

    const head = el("header", "newws-head");
    head.append(el("b", "", "New workspace"), el("span", "newws-hint", "a worktree, a workspace, Claude running"));

    this.repo.setAttribute("aria-label", "Repo");
    this.repo.addEventListener("change", () => {
      this.chosen = true;
      this.drawMore();
      void this.loadModels();
      // The old repo's beads and prefix go now, not when the new list answers.
      this.beads = null;
      this.drawBeads();
      this.drawBranch();
      void this.loadBeads();
    });
    this.model.setAttribute("aria-label", "Model");
    this.model.addEventListener("change", () => {
      this.mode.value = this.modes[this.picked().local ? "local" : "claude"];
      this.drawMore();
    });
    this.full.type = "checkbox";
    this.full.title = "Off, it gets the file and shell tools only, and answers much sooner. Your hooks run either way.";
    const fullBox = el("span", "newws-full");
    fullBox.append(this.full, el("span", "", "Load plugins, skills and MCP servers (slower)"));
    this.fullRow.append(el("span", "newws-label", "Full setup"), fullBox);
    this.fullRow.hidden = true;
    const noteText = el("span", "newws-model-text");
    noteText.append(this.modelSlots, this.modelWhy);
    this.modelNote.append(el("span"), noteText);
    this.modelNote.hidden = true;
    this.fillModels("");
    this.name.type = "text";
    this.name.autocomplete = "off";
    this.name.setAttribute("aria-label", "Workspace name");
    this.name.addEventListener("input", () => this.drawBranch());
    this.branch.type = "text";
    this.branch.spellcheck = false;
    this.branch.autocomplete = "off";
    this.branch.setAttribute("aria-label", "Starting branch");
    this.branch.addEventListener("input", () => this.drawBranch());
    const branchBox = el("span", "newws-branchbox");
    branchBox.append(this.prefix, this.branch);

    this.prompt.rows = 4;
    this.prompt.placeholder = "What should Claude start on? (optional)";
    this.prompt.setAttribute("aria-label", "First prompt");
    this.prompt.addEventListener("input", () => this.drawBranch());

    // A pasted issue, PR, run or Jira link: the session starts on deep-plan
    // intake with it. The x keeps the prompt as plain text.
    const chip = el("div", "newws-source");
    const words = el("span", "newws-source-text");
    words.append(this.sourceName, this.sourceHow);
    this.sourceDrop.type = "button";
    this.sourceDrop.title = "Send the prompt as plain text";
    this.sourceDrop.setAttribute("aria-label", "Send the prompt as plain text");
    this.sourceDrop.append(icon("", "M3 3l6 6M9 3 3 9"));
    this.sourceDrop.addEventListener("click", () => {
      if (this.source) this.dismissed = this.source.link;
      this.drawBranch();
      this.prompt.focus();
    });
    chip.append(icon("newws-source-mark", "M6 1.5v5.5M3.8 4.8 6 7l2.2-2.2M1.5 7.5v3h9v-3"), words, this.sourceDrop);
    this.sourceRow.append(el("span"), chip);
    this.sourceRow.hidden = true;

    // Ready in Beads: bd ready in the picked repo. A pick puts the bead's id
    // at the start of the prompt, which makes it the source.
    this.beadsRefresh.type = "button";
    this.beadsRefresh.title = "List the ready beads again";
    this.beadsRefresh.setAttribute("aria-label", "List the ready beads again");
    this.beadsRefresh.append(icon("", "M10 6a4 4 0 1 1-1.2-2.85M10 1.8v2.4H7.6"));
    this.beadsRefresh.addEventListener("click", () => void this.loadBeads());
    const beadsHead = el("span", "newws-label newws-beads-head");
    beadsHead.append(el("span", "", "Ready in Beads"), this.beadsRefresh);
    this.beadsList.setAttribute("role", "list");
    this.beadsRow.append(beadsHead, this.beadsList);
    this.beadsRow.hidden = true;

    this.base.type = "text";
    this.base.spellcheck = false;
    this.base.setAttribute("aria-label", "Base branch");
    this.base.addEventListener("input", () => this.drawMore());
    this.chat.type = "checkbox";
    this.chat.title = "Open the session as a chat pane; untick for a terminal. New sessions remember it.";
    this.chat.addEventListener("change", () => {
      void invoke("new_session_view_set", { view: this.chat.checked ? "chat" : "terminal" }).catch(() => {});
      this.drawMore();
    });
    for (const [v, t] of [
      ["auto", "Auto: a classifier decides"],
      ["default", "Ask before edits"],
      ["acceptEdits", "Accept edits"],
      ["plan", "Plan only"],
    ]) {
      const o = el("option", "", t);
      o.value = v;
      this.mode.append(o);
    }
    this.mode.value = "auto";
    this.mode.setAttribute("aria-label", "Permission mode");
    this.mode.title = "What the chat's Claude may do without asking, from its first turn; the chat's pill changes it later";
    this.mode.addEventListener("change", () => {
      this.modes[this.picked().local ? "local" : "claude"] = this.mode.value;
      this.drawMore();
    });
    this.modeRow.append(el("span", "newws-label", "Mode"), this.mode);
    this.remote.type = "checkbox";
    this.remote.addEventListener("change", () => {
      this.remoteWanted = this.remote.checked;
      this.drawMore();
    });
    for (const [v, t] of [
      ["", "off"],
      ["link", "linked: your Claude setup, read-only"],
      ["isolated", "isolated: a clean Claude"],
    ]) {
      const o = el("option", "", t);
      o.value = v;
      this.sandbox.append(o);
    }
    this.sandbox.setAttribute("aria-label", "Sandbox");
    this.sandbox.addEventListener("change", () => this.drawMore());
    this.more.append(
      this.moreSum,
      this.row("Branch", branchBox),
      this.row("Base", this.base),
      this.row("Open as chat", this.chat, "newws-check"),
      this.modeRow,
      this.row("Remote Control", this.remote, "newws-check"),
      this.sandboxRow,
    );
    this.sandboxRow.append(el("span", "newws-label", "Sandbox"), this.sandbox);

    // Each button wears its key (no hint line to repeat them), as search's footer does.
    keyed(this.cancel, "Cancel", "esc");
    keyed(this.create, "Create", "⌘↵");
    this.cancel.type = "button";
    this.cancel.title = "esc";
    this.cancel.addEventListener("click", () => this.close());
    this.create.type = "submit";
    this.create.title = "⌘↵";
    const foot = el("footer", "newws-foot");
    foot.append(this.cancel, this.create);

    this.steps.hidden = true;
    this.say.hidden = true;
    this.card.append(
      head,
      this.row("Repo", this.repo),
      this.row("Name", this.name),
      this.row("Prompt", this.prompt, "newws-top"),
      this.sourceRow,
      this.beadsRow,
      this.row("Model", this.model),
      this.modelNote,
      this.fullRow,
      this.more,
      this.steps,
      this.say,
      foot,
    );
    // The views' keys (⌘1…⌘9 and the rest) stay out of the form's fields.
    this.card.addEventListener("keydown", (e) => e.stopPropagation());
    this.card.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.go();
    });
    this.el.append(this.card);
    // A click outside closes it, but never mid-make: the steps are the news.
    this.el.addEventListener("click", (e) => e.target === this.el && !this.busy && this.close());
    document.body.append(this.el);

    // While open the form has every key; ⌘N opens it from the app's own views.
    document.addEventListener(
      "keydown",
      (e) => {
        if (!this.el.hidden) {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!this.busy) this.close();
          } else if (e.key === "Enter" && e.metaKey) {
            e.preventDefault();
            e.stopImmediatePropagation();
            void this.go();
          } else if (!this.card.contains(e.target as Node)) {
            e.stopImmediatePropagation();
          }
          return;
        }
        if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
          e.preventDefault();
          e.stopImmediatePropagation();
          void this.open();
        }
      },
      true,
    );
  }

  private row(label: string, field: HTMLElement, cls = ""): HTMLLabelElement {
    const r = el("label", `newws-row ${cls}`.trim());
    r.append(el("span", "newws-label", label), field);
    return r;
  }

  /** The repo picked, or `want` when it is one of them. */
  private pick(want = ""): void {
    const repos = this.opts?.repos ?? [];
    this.repo.replaceChildren(
      ...repos.map((r) => {
        const o = el("option", "", r.name);
        o.value = r.name;
        return o;
      }),
    );
    const keep = repos.find((r) => r.name === want) ?? repos.find((r) => r.name === remembered()) ?? repos[0];
    if (keep) this.repo.value = keep.name;
  }

  /** The Model row's options, `want` picked when it is one of them. */
  private fillModels(want: string): void {
    this.model.replaceChildren(
      ...this.models.map((m) => {
        const o = el("option", "", m.label);
        o.value = m.value;
        return o;
      }),
    );
    this.model.value = this.models.some((m) => m.value === want) ? want : "";
  }

  /** The picked repo's models (its models file layered under yours), with
   *  the last pick for that repo. Claude alone until they answer. */
  private async loadModels(): Promise<void> {
    const ask = ++this.modelAsk;
    const repo = this.opts?.repos.find((r) => r.name === this.repo.value);
    const keep = this.model.value;
    let rows: ModelRow[] = [CLAUDE];
    try {
      if (repo) rows = await invoke<ModelRow[]>("new_ws_models", { path: repo.path });
    } catch (e) {
      if (ask === this.modelAsk) this.tell(`Could not read the models files: ${String(e)}`, true);
    }
    if (ask !== this.modelAsk) return;
    this.models = rows.length ? rows : [CLAUDE];
    this.fillModels(rememberedModel(this.repo.value) ?? keep);
    this.mode.value = this.modes[this.picked().local ? "local" : "claude"];
    this.drawMore();
  }

  private picked(): ModelRow {
    return this.models.find((m) => m.value === this.model.value) ?? CLAUDE;
  }

  /** Open the form, `repo` picked when given. */
  async open(repo = ""): Promise<void> {
    if (!this.el.hidden) return;
    this.el.hidden = false;
    this.say.hidden = true;
    this.steps.hidden = true;
    this.made = false;
    this.chosen = false;
    const opening = ++this.opening;
    this.setBusy(false);
    // Listing the repos runs git in each, which takes a moment. Until it
    // answers, show no repos at all: last opening's list was usable, and a
    // repo picked from it was then swapped for the remembered one.
    this.opts = null;
    const loading = el("option", "", "Listing repos…");
    loading.value = "";
    this.repo.replaceChildren(loading);
    this.repo.disabled = true;
    this.create.disabled = true;
    // Focus lands now, not after git answers: ⌘N then typing at once used to
    // lose its first keys to the capture listener above.
    this.name.focus();
    let opts: Options;
    try {
      opts = await invoke<Options>("new_ws_options");
    } catch (e) {
      if (opening !== this.opening) return;
      this.pick();
      this.tell(`Could not list the repos: ${String(e)}`, true);
      return;
    }
    if (opening !== this.opening) return;
    this.opts = opts;
    this.repo.disabled = false;
    this.create.disabled = false;
    if (!this.opts.repos.length) {
      this.tell("No git checkouts under your code root (CREW_CODE_ROOT, else ~/code).", true);
    }
    this.pick(this.chosen ? this.repo.value : repo);
    this.prefix.textContent = this.opts.prefix;
    this.remote.checked = this.remoteWanted = this.opts.remote;
    this.chat.checked = this.opts.chat !== false;
    this.sandboxRow.hidden = !this.opts.sandbox;
    this.sandbox.value = "";
    this.base.value = "";
    this.models = [CLAUDE];
    this.fillModels("");
    this.drawBranch();
    this.drawMore();
    void this.loadModels();
    void this.loadBeads();
    // Still on Name unless the person has moved on while the list loaded.
    if (!this.card.contains(document.activeElement)) this.name.focus();
  }

  close(): void {
    this.el.hidden = true;
    this.name.value = "";
    this.branch.value = "";
    this.prompt.value = "";
    this.modes.local = "default";
    this.full.checked = false;
    this.dismissed = "";
    this.beads = null;
    this.beadsRow.hidden = true;
    this.drawSource();
    this.steps.replaceChildren();
    this.onClose();
  }

  /** The workspace's sticky name: what was typed, else the source's or one from the prompt/branch. */
  private workspaceName(): string {
    return this.name.value.trim() || this.source?.label || slug(this.prompt.value) || this.branch.value.trim();
  }

  /** The starting branch: what was typed in More, else derived from Name, source, or prompt. */
  private branchName(): string {
    return this.branch.value.trim() || slug(this.name.value) || this.source?.branch || slug(this.prompt.value);
  }

  /** The picked repo's ready beads; the row stays hidden until they answer. */
  private async loadBeads(): Promise<void> {
    const ask = ++this.beadsAsk;
    const repo = this.opts?.repos.find((r) => r.name === this.repo.value);
    let got: Beads | null = null;
    try {
      if (repo) got = await invoke<Beads | null>("new_ws_beads_ready", { path: repo.path });
    } catch {
      got = null;
    }
    if (ask !== this.beadsAsk) return;
    this.beads = got;
    this.drawBeads();
    this.drawBranch();
  }

  private drawBeads(): void {
    const b = this.beads;
    this.beadsRow.hidden = !b;
    if (!b) return;
    if (!b.items.length) {
      this.beadsList.replaceChildren(el("span", "newws-beads-none", "Nothing ready"));
      return;
    }
    const on = this.source?.kind === "bead" ? this.source.n : "";
    this.beadsList.replaceChildren(
      ...b.items.slice(0, 8).map((it) => {
        const row = el("button", "newws-bead");
        row.type = "button";
        row.setAttribute("role", "listitem");
        row.setAttribute("aria-pressed", String(it.id === on));
        row.title = `Start on ${it.id}: deep-plan intake reads it`;
        const meta = [it.priority != null ? `P${it.priority}` : "", it.issueType].filter(Boolean).join(" · ");
        row.append(el("code", "newws-bead-id", it.id), el("span", "newws-bead-title", it.title || it.id), el("span", "newws-bead-meta", meta));
        row.addEventListener("click", () => this.pickBead(it.id));
        return row;
      }),
    );
  }

  /** A picked bead leads the prompt; what else was typed stays after it. */
  private pickBead(id: string): void {
    const now = parseSource(this.prompt.value, this.beads);
    const rest = now?.kind === "bead" ? now.rest : this.prompt.value.trim();
    this.prompt.value = rest ? `${id}\n\n${rest}` : id;
    this.dismissed = "";
    this.drawBranch();
    this.prompt.focus();
  }

  /** The source in the prompt, unless dismissed or the workspace is sandboxed. */
  private drawSource(): void {
    const found = parseSource(this.prompt.value, this.beads);
    if (found?.link !== this.dismissed) this.dismissed = "";
    this.source = found && !this.dismissed && this.sandbox.value === "" ? found : null;
    this.sourceRow.hidden = !this.source;
    this.sourceName.textContent = this.source?.label ?? "";
    const type = this.source?.kind === "bead" ? this.source.beadType : "bug";
    this.sourceHow.textContent =
      type === "bug" ? "Claude gathers it with deep-plan intake, then plans the bug"
      : type ? "Claude gathers it with deep-plan intake, then plans it"
      : "Claude gathers it with deep-plan intake, then plans it (in the bug lane if it is a bug)";
    if (!this.beadsRow.hidden) {
      const on = this.source?.kind === "bead" ? this.source.n : "";
      for (const b of this.beadsList.querySelectorAll<HTMLElement>(".newws-bead"))
        b.setAttribute("aria-pressed", String(b.querySelector(".newws-bead-id")?.textContent === on));
    }
    this.sourceDrop.disabled = this.busy;
  }

  private drawBranch(): void {
    this.drawSource();
    const typedName = this.name.value.trim();
    this.name.placeholder = this.source?.label || slug(this.prompt.value) || "workspace name";
    const typedBranch = this.branch.value.trim();
    this.prefix.hidden = typedBranch.includes("/");
    this.branch.placeholder = slug(typedName) || this.source?.branch || slug(this.prompt.value) || "branch-name";
    this.drawMoreSummary();
  }

  private drawMoreSummary(): void {
    const asChat = this.chat.checked && !this.chat.disabled;
    const sandboxed = this.sandbox.value !== "";
    const br = this.branchName();
    const fullBr = br ? (br.includes("/") ? br : `${this.opts?.prefix ?? ""}${br}`) : "";
    const bits: string[] = [];
    if (fullBr) bits.push(`branch ${fullBr}`);
    bits.push(`base ${this.base.value.trim() || this.base.placeholder}`);
    if (sandboxed) bits.push(`sandbox ${this.sandbox.value}`);
    else bits.push(`${asChat ? `chat · ${this.mode.selectedOptions[0]?.textContent?.split(":")[0].toLowerCase() ?? "auto"}` : "terminal"} · Remote Control ${this.remote.checked ? "on" : "off"}`);
    this.moreSum.textContent = `More · ${bits.join(" · ")}`;
  }

  private drawMore(): void {
    const repo = this.opts?.repos.find((r) => r.name === this.repo.value);
    this.base.placeholder = repo?.base ?? "origin/main";
    // A profile or another harness: no sandbox (it starts plain Claude), and
    // no Remote Control for a router or a non-Claude CLI. Greyed, with why.
    const m = this.picked();
    const noSandbox = m.value !== "";
    // A chat runs Claude headless: no sandbox yet. Its relay turns Remote
    // Control on as a terminal's flag does.
    const sandboxedNow = this.sandbox.value !== "";
    this.chat.disabled = !m.chat || sandboxedNow || this.busy;
    const asChat = this.chat.checked && !this.chat.disabled;
    this.modeRow.hidden = !asChat;
    this.mode.disabled = this.busy;
    const noRemote = !m.claude || m.routed;
    if (noSandbox) this.sandbox.value = "";
    this.sandbox.disabled = noSandbox || this.busy;
    this.remote.checked = noRemote ? false : this.remoteWanted;
    const sandboxed = this.sandbox.value !== "";
    this.model.disabled = sandboxed || this.busy;
    this.fullRow.hidden = !m.local;
    this.full.disabled = this.busy;
    this.modelSlots.textContent = m.slots ? `${m.label.replace(/ \(profile\)$/, "")}: ${m.slots}` : "";
    const why = modelNote(m, !this.sandboxRow.hidden);
    this.modelWhy.textContent = why;
    this.modelNote.hidden = !m.slots && !why;
    const who = m.value ? m.label.replace(/ \((profile|Ollama, [^)]*)\)$/, "") : "Claude";
    this.prompt.disabled = sandboxed || this.busy;
    this.prompt.placeholder = sandboxed ? "A sandboxed workspace can't take a first prompt yet" : `What should ${who} start on? (optional)`;
    this.remote.disabled = sandboxed || noRemote || this.busy;
    this.drawBranch();
  }

  private setBusy(on: boolean): void {
    this.busy = on;
    for (const f of [this.repo, this.name, this.branch, this.base, this.sandbox, this.model, this.cancel, this.create]) f.disabled = on;
    if (on) this.create.textContent = "Creating…";
    else keyed(this.create, "Create", "⌘↵");
    this.drawMore();
  }

  private tell(text: string, bad = false): void {
    this.say.hidden = !text;
    this.say.textContent = text;
    this.say.classList.toggle("bad", bad);
  }

  /** The step list, every step waiting, sandbox only when asked. */
  private drawSteps(sandboxed: boolean): Map<string, HTMLLIElement> {
    const rows = new Map<string, HTMLLIElement>();
    this.steps.replaceChildren();
    for (const [key, label] of Object.entries(STEPS)) {
      if (key === "sandbox" && !sandboxed) continue;
      const li = el("li", "newws-step wait");
      li.append(mark("wait"), el("span", "newws-step-name", label), el("span", "newws-step-detail"));
      rows.set(key, li);
      this.steps.append(li);
    }
    this.steps.hidden = false;
    return rows;
  }

  private async go(): Promise<void> {
    if (this.busy || this.made || !this.opts) return;
    const name = this.workspaceName();
    const branch = this.branchName();
    if (!this.repo.value) return this.tell("Pick a repo.", true);
    if (!branch) {
      this.name.focus();
      return this.tell("Name the workspace, or write a prompt to name it from.", true);
    }
    const sandbox = this.sandbox.value || null;
    // Read before setBusy greys the box out.
    const chat = this.chat.checked && !this.chat.disabled;
    const rows = this.drawSteps(!!sandbox);
    this.tell("");
    this.setBusy(true);
    const ch = new Channel<StepMsg>();
    ch.onmessage = (m) => {
      const li = rows.get(m.step);
      if (!li) return;
      li.className = `newws-step ${m.phase}`;
      li.firstElementChild?.replaceWith(mark(m.phase));
      const detail = li.querySelector(".newws-step-detail");
      if (detail) detail.textContent = m.detail;
    };
    try {
      const made = await invoke<Made>("new_ws_create", {
        form: {
          repo: this.repo.value,
          name: name || null,
          branch,
          base: this.base.value.trim() || null,
          prompt: sandbox ? null : this.source ? firstMessage(this.source) : this.prompt.value.trim() || null,
          sandbox,
          remote: this.remote.checked,
          harness: this.model.value.startsWith("harness:") ? this.model.value.slice(8) : null,
          profile: profileOf(this.picked(), this.full.checked),
          chat,
          mode: chat ? this.mode.value : null,
        },
        onStep: ch,
      });
      remember(this.repo.value);
      rememberModel(this.repo.value, this.model.value);
      this.setBusy(false);
      if (made.workspaceId) {
        this.close();
        this.onMade(made.workspaceId);
      } else {
        // Made, but the lists did not name it yet: say where it is.
        this.tell(`${made.branch} is open as ${made.workspaceRef || "a new workspace"}; pick it in the Dock when it shows.`);
        this.made = true;
        this.create.textContent = "Done";
        this.create.disabled = true;
      }
    } catch (e) {
      this.setBusy(false);
      // A step that failed already says why, beside it.
      const said = [...rows.values()].some((li) => li.classList.contains("failed"));
      if (!said) this.tell(String(e), true);
    }
  }
}
