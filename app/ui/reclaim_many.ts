// The window that reclaims many worktrees: everything the Dock's merged shelf
// counts, each checked by crew-reclaim (six at a time, the repos fetched once
// first), ready ones ticked, the rest under "Needs a look" with why. Reclaim
// takes the ticked ready ones, one after another. Force… is for ticked ones
// that need a look: a confirm first says what is kept of each and which plan
// it overrides. A name opens the wizard (reclaim.ts) for that one.
// crew-reclaim does every check and every removal, and checks again before
// each; this only shows and asks.
import { invoke } from "@tauri-apps/api/core";
import { button, el, mark, tidy, type Ran, type ReclaimWizard, type Report } from "./reclaim";
import { human, judge, sum, unknown, type Outcome, type Row, type Verdict } from "./reclaim_many_model";

/** Checks at once: each reads its worktree's size and files. */
const AT_ONCE = 6;

type Item = { row: Row; v: Verdict | null; box: HTMLInputElement; li: HTMLLIElement };
/** One the person chose, with the checks they chose it by: a check that ends
 *  later changes neither what is asked nor what is done. */
type Pick = { row: Row; v: Verdict };
type Stage = "list" | "confirm" | "run" | "done";

const branches = (n: number): string => `${n} worktree${n === 1 ? "" : "s"}`;

export class ReclaimMany {
  el = el("div", "reclaim many");
  /** Workspace `ws` went with its worktree. */
  onReclaimed: (ws: string) => void = () => {};
  private card = el("div", "reclaim-card");
  private stage: Stage = "list";
  /** Bumped when what is under way is dropped: a check for an older one ends. */
  private seq = 0;
  private home = "";
  private items: Item[] = [];
  /** The list's own parts, kept so a tick or an answer redraws little. */
  private ready = el("ul", "rcm-list");
  private look = el("ul", "rcm-list");
  private paint: () => void = () => {};
  /** What Ready's own box says: a worktree found ready takes it. */
  private all = true;
  private stop = false;
  /** A repo could not be fetched: said above the list. */
  private stale = false;
  /** What had the focus before it opened. */
  private from: HTMLElement | null = null;

  constructor(private wizard: ReclaimWizard) {
    this.el.hidden = true;
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-modal", "true");
    this.el.append(this.card);
    this.el.addEventListener("mousedown", (e) => e.target === this.el && this.back());
    this.card.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Tab") this.wrap(e);
    });
    // After the wizard's own (it was made first): an Esc that closed it is spent.
    window.addEventListener(
      "keydown",
      (e) => {
        if (this.el.hidden || !this.wizard.el.hidden || e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        this.back();
      },
      true,
    );
    document.body.append(this.el);
    void invoke<string>("home_dir").then((h) => (this.home = h), () => {});
  }

  /** Tab stays in the card. */
  private wrap(e: KeyboardEvent): void {
    const all = [...this.card.querySelectorAll<HTMLElement>("button, input")].filter((x) => !(x as HTMLButtonElement).disabled && x.offsetParent);
    const edge = e.shiftKey ? all[0] : all[all.length - 1];
    if (!all.length || document.activeElement !== edge) return;
    e.preventDefault();
    all[e.shiftKey ? all.length - 1 : 0].focus();
  }

  /** Esc, Cancel or a click outside: out of the confirm, or out of the
   *  window. Never mid-run: "Stop after this one" is there for that. */
  private back(): void {
    if (this.stage === "run") return;
    if (this.stage === "confirm") this.list();
    else this.close();
  }

  close(): void {
    if (this.stage === "run") return;
    this.seq++;
    this.el.hidden = true;
    this.from?.focus();
    this.from = null;
  }

  private frame(stage: Stage, title: string): HTMLElement {
    this.stage = stage;
    this.paint = () => {};
    const head = el("div", "rc-head");
    head.append(el("b", "", title), el("span", "rcm-at"));
    const body = el("div", "rc-body");
    this.card.replaceChildren(head, body);
    this.card.setAttribute("aria-label", title);
    return body;
  }
  private foot(note: HTMLElement | null, ...buttons: HTMLButtonElement[]): void {
    const f = el("div", "rc-foot");
    if (note) f.append(note);
    f.append(...buttons);
    this.card.append(f);
  }
  private busy(text: string): HTMLElement {
    const b = el("div", "rc-busy");
    b.append(el("span", "rc-spin"), el("span", "", text));
    return b;
  }
  private bar(): { el: HTMLElement; set: (n: number, of: number) => void } {
    const b = el("div", "rcm-bar"), fill = el("i");
    b.append(fill);
    b.setAttribute("role", "progressbar");
    b.setAttribute("aria-label", "Progress");
    b.setAttribute("aria-valuemin", "0");
    return {
      el: b,
      set: (n, of) => {
        fill.style.transform = `scaleX(${of ? n / of : 0})`;
        b.setAttribute("aria-valuenow", String(n));
        b.setAttribute("aria-valuemax", String(of));
      },
    };
  }

  /** List them, then check each. */
  async open(): Promise<void> {
    if (!this.el.hidden && this.stage === "run") return;
    if (this.el.hidden) this.from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const seq = ++this.seq;
    this.items = [];
    this.all = true;
    this.stale = false;
    this.ready.replaceChildren();
    this.look.replaceChildren();
    this.el.hidden = false;
    const body = this.frame("list", "Reclaim merged worktrees");
    body.append(this.busy("Listing the merged worktrees."));
    const cancel = button("Cancel", "", () => this.close());
    this.foot(null, cancel);
    cancel.focus();
    let rows: Row[];
    try {
      rows = await invoke<Row[]>("reclaims_list");
    } catch (e) {
      if (seq !== this.seq) return;
      body.replaceChildren(el("p", "rc-error", `Couldn't list them: ${e}`));
      const again = button("Try again", "", () => void this.open());
      this.card.querySelector(".rc-foot")!.append(again);
      return;
    }
    if (seq !== this.seq) return;
    this.items = rows.map((row) => this.item(row));
    this.list();
    let unfetched: string[] = [];
    if (rows.length) unfetched = await invoke<string[]>("reclaims_fetch", { repos: [...new Set(rows.map((r) => r.repo))] }).catch(() => ["?"]);
    if (seq !== this.seq) return;
    this.stale = unfetched.length > 0;
    this.paint();
    const queue = [...this.items];
    const work = async (): Promise<void> => {
      for (let it = queue.shift(); it && seq === this.seq; it = queue.shift()) await this.check(it, seq);
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
  }

  private async check(it: Item, seq: number): Promise<void> {
    let v: Verdict;
    try {
      v = judge(await invoke<Report>("reclaim_check", { ws: it.row.ws ?? "", path: it.row.path, quick: true }), it.row.branch);
    } catch (e) {
      v = unknown(e);
    }
    if (seq !== this.seq || !this.items.includes(it)) return;
    const was = it.v;
    it.v = v;
    this.fill(it);
    // One looked at again keeps its tick only where it still means the same.
    it.box.checked = v.ready ? (was?.ready ? it.box.checked : this.all) : !!was && !was.ready && it.box.checked && !!v.force;
    this.paint();
  }

  private item(row: Row): Item {
    const li = el("li", "rcm-row"), box = el("input");
    box.type = "checkbox";
    box.addEventListener("change", () => this.paint());
    return { row, v: null, box, li };
  }

  /** Draw a checked worktree's row, in the section it belongs to. */
  private fill(it: Item): void {
    const { row, li, box } = it, v = it.v!;
    const pick = el("label", "rcm-pick");
    pick.append(box);
    box.disabled = !v.ready && !v.force;
    box.setAttribute("aria-label", v.ready ? `Reclaim ${row.branch}` : box.disabled ? `${row.branch} can't be forced` : `Force ${row.branch}`);
    const text = el("div", "rcm-text"), top = el("div", "rcm-top");
    const name = el("button", "rcm-name mono", row.branch);
    name.type = "button";
    name.title = `${tidy(row.path, this.home)}\nOpen its checks`;
    name.addEventListener("click", () => this.one(it, name));
    top.append(name, el("span", "rcm-size", v.bytes ? human(v.bytes) : ""));
    text.append(top, el("div", "rc-hint", `PR #${row.pr} · ${row.name ? `workspace ${row.name}` : "no workspace"}`));
    if (!v.ready) {
      const why = el("ul", "rcm-why");
      why.append(...v.why.map((w) => el("li", "", w)));
      text.append(why);
      if (box.disabled) text.append(el("div", "rc-hint", "Can't be forced. Its name opens what can clear it."));
    }
    li.replaceChildren(pick, text);
    const into = v.ready ? this.ready : this.look;
    if (li.parentElement !== into) into.append(li);
  }

  /** The wizard for one, over this window; then it is checked again. */
  private one(it: Item, name: HTMLElement): void {
    this.wizard.onClosed = (went) => {
      this.wizard.onClosed = () => {};
      if (went) {
        this.items = this.items.filter((x) => x !== it);
        it.li.remove();
        this.paint();
        this.card.querySelector<HTMLElement>(".rc-foot button")?.focus();
        return;
      }
      name.focus();
      void this.check(it, this.seq).then(() => {
        if (document.activeElement === document.body) it.li.querySelector<HTMLElement>(".rcm-name")?.focus();
      });
    };
    this.wizard.open(it.row.ws ?? "", it.row.branch, it.row.path);
  }

  private ticked(ready: boolean): Pick[] {
    return this.items.flatMap(({ row, v, box }) => (v && v.ready === ready && box.checked && !box.disabled ? [{ row, v }] : []));
  }

  /** The list, as far as the checks have come. */
  private list(): void {
    const body = this.frame("list", "Reclaim merged worktrees");
    if (!this.items.length) {
      body.append(el("p", "rcm-none", "No merged worktrees are waiting. One in use in the last two hours, or put away, is left out."));
      const ok = button("Close", "rc-primary", () => this.close());
      this.foot(null, ok);
      ok.focus();
      return;
    }
    const at = this.card.querySelector<HTMLElement>(".rcm-at")!, bar = this.bar();
    at.setAttribute("role", "status");
    const readyHead = el("label", "rcm-sect"), allBox = el("input"), readyText = el("span");
    allBox.type = "checkbox";
    allBox.addEventListener("change", () => {
      this.all = allBox.checked;
      for (const i of this.items) if (i.v?.ready) i.box.checked = this.all;
      this.paint();
    });
    readyHead.append(allBox, readyText);
    const lookHead = el("div", "rcm-sect"), lookText = el("span");
    lookHead.append(lookText);
    const old = el("p", "rc-hint", "Couldn't fetch from GitHub, so these checks go by what is on this Mac.");
    body.append(old, bar.el, readyHead, this.ready, lookHead, this.look);
    const note = el("span", "rcm-note");
    const cancel = button("Cancel", "", () => this.close());
    const force = button("Force…", "rc-danger", () => this.confirm(this.ticked(false)));
    force.title = "For the ticked ones under Needs a look. Says what is kept of each, and asks first.";
    const go = button("Reclaim", "rc-danger", () => void this.run(this.ticked(true), false));
    this.foot(note, cancel, force, go);
    this.paint = () => {
      const done = this.items.filter((i) => i.v), ready = done.filter((i) => i.v!.ready), left = this.items.length - done.length;
      const on = this.ticked(true), forced = this.ticked(false);
      at.textContent = left ? `Checked ${done.length} of ${this.items.length}` : `${branches(this.items.length)} checked`;
      // Said once, at the end: not a number at a time.
      at.setAttribute("aria-live", left ? "off" : "polite");
      bar.set(done.length, this.items.length);
      bar.el.hidden = !left;
      old.hidden = !this.stale;
      readyText.textContent = `Ready · ${ready.length}`;
      lookText.textContent = `Needs a look · ${done.length - ready.length}`;
      readyHead.hidden = !ready.length;
      lookHead.hidden = done.length === ready.length;
      allBox.checked = !!ready.length && on.length === ready.length;
      allBox.indeterminate = on.length > 0 && on.length < ready.length;
      allBox.setAttribute("aria-label", `Tick all ${ready.length} ready`);
      go.textContent = on.length ? `Reclaim ${on.length}` : "Reclaim";
      go.disabled = !on.length;
      force.disabled = !forced.length;
      const size = human(on.reduce((n, i) => n + i.v.bytes, 0));
      note.textContent = [on.length ? `${on.length} ready, ${size}` : "", forced.length ? `${forced.length} to force` : ""].filter(Boolean).join(" · ") || (left ? "Checking…" : "Nothing ticked");
    };
    this.paint();
    cancel.focus();
  }

  /** What forcing each would keep and override, and a yes. */
  private confirm(items: Pick[]): void {
    if (!items.length) return;
    const body = this.frame("confirm", `Force ${branches(items.length)}?`);
    body.append(el("p", "rcm-say", "Each one goes, folder and workspace. This is what is kept of it, and what it overrides:"));
    const ul = el("ul", "rcm-list");
    for (const { row, v } of items) {
      const li = el("li", "rcm-ask"), keeps = el("ul", "rcm-why");
      keeps.append(...v.keeps.map((k) => el("li", "", k)));
      li.append(el("b", "mono", row.branch), keeps);
      ul.append(li);
    }
    body.append(ul);
    const ready = this.ticked(true).length;
    if (ready) body.append(el("p", "rc-hint", `The ${ready} ready one${ready === 1 ? " is" : "s are"} not part of this. Reclaim takes ${ready === 1 ? "it" : "them"}.`));
    const cancel = button("Cancel", "", () => this.list());
    this.foot(null, cancel, button(`Force ${items.length}`, "rc-danger", () => void this.run(items, true)));
    cancel.focus();
  }

  /** One after another, so one that fails says so and the next still goes. */
  private async run(items: Pick[], forced: boolean): Promise<void> {
    if (!items.length) return;
    this.seq++; // checks still going are dropped
    this.stop = false;
    const body = this.frame("run", `Reclaiming ${branches(items.length)}`);
    const at = this.card.querySelector<HTMLElement>(".rcm-at")!, bar = this.bar(), now = this.busy(""), log = el("ul", "rc-checks");
    // Its height is set, so Stop stays under the pointer as the log grows.
    body.classList.add("rcm-run");
    log.hidden = true;
    body.append(bar.el, now, log);
    const stop = button("Stop after this one", "", () => {
      this.stop = true;
      stop.disabled = true;
      stop.textContent = "Stopping after this one…";
    });
    this.foot(null, stop);
    stop.focus();
    const out: Outcome[] = [];
    for (const { row, v } of items) {
      if (this.stop) break;
      at.textContent = `${out.length + 1} of ${items.length}`;
      bar.set(out.length, items.length);
      now.lastElementChild!.textContent = row.branch;
      let r: Ran;
      try {
        r = await invoke<Ran>("reclaim_run", { ws: row.ws ?? "", path: row.path, branch: row.branch, force: forced ? v.force : [], quick: true });
      } catch (e) {
        r = { ok: false, steps: [{ kind: "error", text: String(e) }] };
      }
      out.push({ row, ok: r.ok, bytes: v.bytes, steps: r.steps, moved: forced && !!v.force?.includes("ignored") });
      const li = el("li", `rc-check ${r.ok ? "done" : "error"}`);
      li.append(mark(r.ok ? "done" : "error"), el("span", "", r.ok ? row.branch : `${row.branch} stayed`));
      log.hidden = false;
      log.prepend(li);
      if (r.ok && row.ws) this.onReclaimed(row.ws);
    }
    this.end(out, items.length - out.length);
  }

  /** How many went, the space, where the copies are, why any stayed. */
  private end(out: Outcome[], left: number): void {
    const s = sum(out);
    const body = this.frame("done", s.went ? `Reclaimed ${branches(s.went)}` : "Nothing was reclaimed");
    const lines: string[] = [];
    if (s.bytes) lines.push(`About ${human(s.bytes)} came back${s.moved ? ", less the ignored files that were moved" : ""}.`);
    if (left) lines.push(`You stopped it: ${left} ${left === 1 ? "was" : "were"} not started.`);
    if (lines.length) body.append(el("p", "rcm-say", lines.join(" ")));
    const part = (title: string, rows: { branch: string; text: string; mono: boolean }[]): void => {
      if (!rows.length) return;
      const ul = el("ul", "rcm-list");
      ul.append(...rows.map((r) => {
        const li = el("li", "rcm-ask");
        li.append(el("b", "mono", r.branch), el("div", r.mono ? "rcm-copy mono" : "rcm-copy", r.text));
        return li;
      }));
      body.append(el("div", "rcm-sect", `${title} · ${rows.length}`), ul);
    };
    part("Stayed", s.stayed.map((x) => ({ branch: x.branch, text: x.why, mono: false })));
    part("Copies kept", s.copies.map((x) => ({ branch: x.branch, text: tidy(x.at, this.home), mono: true })));
    const again = button("Check what is left", "", () => void this.open());
    const ok = button("Done", "rc-primary", () => this.close());
    this.foot(null, again, ok);
    ok.focus();
  }
}
