// The ‹ › buttons a pane's row starts with, and moving a framed seamux page
// to a place it has been (crew-board's inject/nav.js answers).
import { samePage } from "./navstack";

const SVG = "http://www.w3.org/2000/svg";

export class NavBar {
  el = document.createElement("span");
  private back: HTMLButtonElement;
  private fwd: HTMLButtonElement;

  constructor(travel: (by: 1 | -1) => void) {
    this.el.className = "navbar";
    const make = (d: string, label: string, by: 1 | -1) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "navbar-btn";
      b.title = label;
      b.setAttribute("aria-label", label);
      const svg = document.createElementNS(SVG, "svg");
      svg.setAttribute("viewBox", "0 0 10 10");
      svg.setAttribute("aria-hidden", "true");
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      svg.append(p);
      b.append(svg);
      b.disabled = true;
      b.addEventListener("click", () => travel(by));
      return b;
    };
    this.back = make("M6.5 2 3.5 5l3 3", "Back (⌘[)", -1);
    this.fwd = make("M3.5 2l3 3-3 3", "Forward (⌘])", 1);
    this.el.append(this.back, this.fwd);
  }

  show(back: boolean, fwd: boolean): void {
    this.back.disabled = !back;
    this.fwd.disabled = !fwd;
  }
}

/** Move `f`, now at `from`, to `to`: within its page when only the # differs,
 *  else by loading it. Says whether it loads (its scroll comes after that). */
export function moveFrame(f: HTMLIFrameElement, from: string | undefined, to: string, y?: number): "moved" | "loads" {
  if (from !== undefined && samePage(from, to)) {
    sendTo(f, to, y);
    return "moved";
  }
  f.src = new URL(f.src).origin + to;
  return "loads";
}

/** Tell `f`'s page to go to `to`'s # and scroll. */
export function sendTo(f: HTMLIFrameElement, to: string, y?: number): void {
  const at = to.indexOf("#");
  f.contentWindow?.postMessage({ seamux: "go", hash: at < 0 ? "" : to.slice(at), y }, new URL(f.src).origin);
}
