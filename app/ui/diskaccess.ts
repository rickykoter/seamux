// The Full Disk Access card at the top of the Dock
// (crates/seamux-app/src/disk_access.rs).
//
// Without Full Disk Access, macOS asks folder by folder (Downloads,
// Documents, Photos, network volumes) for everything the app starts, and
// each prompt takes focus. macOS has no dialog for Full Disk Access itself,
// so the card opens the settings pane and asks again every two seconds
// until the access shows up. "Not now" is kept, and the card does not come
// back. While the card waits, the app's background work waits too.
import { invoke } from "@tauri-apps/api/core";

type State = { granted: boolean; ask: boolean };

/** How often the card asks again once the settings pane is open. */
const POLL_MS = 2000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A diamond, the card's mark. */
function mark(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("class", "fda-mark");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M8 1.5 14.5 8 8 14.5 1.5 8Z");
  p.setAttribute("fill", "currentColor");
  s.append(p);
  return s;
}

export class DiskAccessCard {
  readonly el = el("section", "fda");
  private say = el("p", "fda-say");
  private open = el("button", "sheet-btn fda-open", "Open System Settings");
  private later = el("button", "fda-later", "Not now");
  private timer = 0;

  constructor() {
    this.el.hidden = true;
    this.el.setAttribute("aria-label", "Full Disk Access");
    const head = el("h3", "fda-head");
    head.append(mark(), el("span", "", "Let Regatta read your files once"));
    const why = el(
      "p",
      "fda-why",
      "The tools Regatta starts, like shells and Claude sessions, need folders macOS guards. " +
        "Turn Regatta on under Full Disk Access and macOS stops asking folder by folder. " +
        "Regatta's background work waits until you choose.",
    );
    this.say.hidden = true;
    this.open.type = "button";
    this.later.type = "button";
    this.open.addEventListener("click", () => void this.openPane());
    this.later.addEventListener("click", () => void this.notNow());
    const acts = el("div", "fda-acts");
    acts.append(this.open, this.later);
    this.el.append(head, why, this.say, acts);
  }

  /** Ask once at launch; nothing shows when the app has access. When the
   *  app cannot say, the card shows: its buttons are the only way to start
   *  work the app may be holding back, so hiding it could leave that work
   *  waiting for good. */
  async start(): Promise<void> {
    const s = await this.state();
    this.el.hidden = s ? !s.ask : false;
  }

  private async state(): Promise<State | null> {
    try {
      return await invoke<State>("disk_access");
    } catch {
      return null;
    }
  }

  private async openPane(): Promise<void> {
    try {
      await invoke("disk_access_open");
    } catch (e) {
      this.tell(`System Settings did not open: ${String(e)}`);
      return;
    }
    this.tell("Turn on Regatta in the list. If macOS offers to quit and reopen Regatta, let it.");
    window.clearInterval(this.timer);
    this.timer = window.setInterval(() => void this.check(), POLL_MS);
  }

  private async check(): Promise<void> {
    const s = await this.state();
    if (s?.granted) this.done();
  }

  private async notNow(): Promise<void> {
    try {
      await invoke("disk_access_later");
    } catch (e) {
      this.tell(`Could not save that: ${String(e)}`);
      return;
    }
    this.done();
  }

  private done(): void {
    window.clearInterval(this.timer);
    this.el.hidden = true;
  }

  private tell(text: string): void {
    this.say.textContent = text;
    this.say.hidden = false;
  }
}
