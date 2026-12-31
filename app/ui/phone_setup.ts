// Your own phone, set up from the Mac (plan phone-access): the button in the
// top bar and the sheet it opens. The sheet has the switch, the address to
// open on the phone as a QR code, the certificate's fingerprint, a phone
// that is asking to pair with its code, and the phones already paired. All
// of it draws from phone_app.rs's View, sent as `phone:state`.
//
// Pairing is open only while this sheet is (ADR 0161): it says so when it
// opens, again every minute, and when it closes.
//
// Every part is made once and changed in place, so news from a phone never
// takes the keyboard from what the person is on.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { spaced } from "./phone_code";
import "./phone_setup.css";

type Ask = { id: number; code: string; name: string; address: string; waitedS: number };
type Row = { id: string; name: string; pairedAt: number; seenAt: number; online: boolean };
type Link = { url: string; qr: string[] };
export type View = {
  on: boolean;
  status: "off" | "starting" | "on" | "error";
  message: string;
  url: string;
  setup: Link[];
  fingerprint: string;
  outdated: boolean;
  asks: Ask[];
  phones: Row[];
};

const OFF: View = { on: false, status: "off", message: "", url: "", setup: [], fingerprint: "", outdated: false, asks: [], phones: [] };

/** How often the open sheet says it is still open. Pairing closes by itself
 *  three minutes after it last did (phone/mod.rs, SETUP_LEASE). */
const RENEW_MS = 60_000;

const PHONE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="4.2" y="1.7" width="7.6" height="12.6" rx="1.8"/><path d="M7 12h2"/></svg>';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Set a text only when it changed: a live region says each set aloud. */
function put(e: HTMLElement, text: string): void {
  if (e.textContent !== text) e.textContent = text;
}

/** The fingerprint in rows of eight, to hold against a phone's screen. */
export const rows = (print: string): string[] => print.match(/.{1,23}(?::|$)/g)?.map((r) => r.replace(/:$/, "")) ?? [];

/** When a phone was last here, from seconds since 1970. */
export function seen(p: Row, now: number): string {
  if (p.online) return "Connected now";
  const m = Math.floor((now / 1000 - p.seenAt) / 60);
  if (m < 10) return "Seen a few minutes ago";
  const [n, unit] = m < 60 ? [m, "minute"] : m < 1440 ? [Math.floor(m / 60), "hour"] : [Math.floor(m / 1440), "day"];
  return `Seen ${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** A QR code, dark on white in every theme: a camera needs the contrast. */
function draw(svg: SVGSVGElement, qr: string[]): void {
  const key = qr.join("");
  if (svg.dataset.of === key) return;
  svg.dataset.of = key;
  const quiet = 4;
  const size = qr.length + 2 * quiet;
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  const d = qr.flatMap((r, y) => [...r].map((c, x) => (c === "1" ? `M${x + quiet} ${y + quiet}h1v1h-1z` : ""))).join("");
  svg.innerHTML = `<path fill="#fff" d="M0 0h${size}v${size}h-${size}z"/><path fill="#000" shape-rendering="crispEdges" d="${d}"/>`;
}

class PhoneSheet {
  private view = OFF;
  private busy = false;
  private why = "";
  private renew = 0;
  /** Which of the setup addresses the code shows: the name, or the number. */
  private byAddress = false;
  private readonly box = el("dialog", "phone-sheet");
  private readonly toggle = el("button", "phone-switch");
  private readonly note = el("p", "phone-note");
  private readonly error = el("p", "phone-error");
  private readonly asks = el("div", "phone-asks");
  private readonly phones = el("ul", "phone-list");
  private readonly paired = el("section");
  private readonly outdated = el("section", "phone-outdated");
  private readonly outdatedWhy = el("p");
  private readonly add = el("details", "phone-add");
  private readonly addTitle = el("summary");
  private readonly code = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private readonly address = el("code", "phone-url");
  private readonly other = el("button", "phone-quiet");
  private readonly print = el("code", "phone-print");
  private readonly askRows = new Map<number, HTMLElement>();
  private readonly phoneRows = new Map<string, { li: HTMLElement; seen: HTMLElement }>();

  constructor(private readonly onView: (v: View) => void) {
    const { box } = this;
    box.setAttribute("aria-labelledby", "phone-title");
    const head = el("header");
    const h = el("h2", "", "Regatta on your phone");
    h.id = "phone-title";
    const x = this.button("phone-quiet", "Close", () => box.close());
    head.append(h, x);

    const row = el("div", "phone-row");
    const label = el("span", "phone-label", "Phone access");
    label.id = "phone-switch-label";
    this.toggle.type = "button";
    this.toggle.setAttribute("role", "switch");
    this.toggle.setAttribute("aria-labelledby", label.id);
    this.toggle.addEventListener("click", () => void this.act("phone_on", { on: !this.view.on }));
    row.append(label, this.toggle);
    this.note.setAttribute("aria-live", "polite");
    this.error.setAttribute("role", "alert");
    this.asks.setAttribute("aria-live", "assertive");

    this.paired.append(el("h3", "", "Your phones"), this.phones);
    this.outdated.append(
      this.outdatedWhy,
      this.button("", "Make a new certificate", () => void this.act("phone_new_certificate")),
    );

    box.append(head, row, this.note, this.error, this.asks, this.outdated, this.paired, this.steps());
    document.body.append(box);

    // main.ts hides the window on an Escape nobody took: this one is taken.
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      box.close();
    });
    box.addEventListener("click", (e) => {
      if (e.target === box) box.close();
    });
    box.addEventListener("close", () => {
      window.clearInterval(this.renew);
      this.fail("");
      void invoke("phone_setup", { open: false }).catch(() => {});
    });
    void listen<View>("phone:state", (e) => this.take(e.payload));
    void invoke<View>("phone_state").then((v) => this.take(v), () => {});
  }

  open(): void {
    if (this.box.open) return;
    this.byAddress = false;
    this.add.open = !this.view.phones.length;
    this.box.showModal();
    this.toggle.focus();
    const say = () => void invoke<View>("phone_setup", { open: true }).then((v) => this.take(v), (e) => this.fail(String(e)));
    say();
    this.renew = window.setInterval(say, RENEW_MS);
  }

  private button(cls: string, text: string, on: () => void): HTMLButtonElement {
    const b = el("button", cls, text);
    b.type = "button";
    b.addEventListener("click", on);
    return b;
  }

  private steps(): HTMLElement {
    this.code.classList.add("phone-qr");
    this.code.setAttribute("role", "img");
    this.other.type = "button";
    this.other.addEventListener("click", () => {
      this.byAddress = !this.byAddress;
      this.draw();
    });
    const scan = el("div", "phone-scan");
    scan.append(this.code, this.address, this.other);
    const ol = el("ol");
    const step = (title: string, ...rest: (string | HTMLElement)[]) => {
      const li = el("li");
      li.append(el("strong", "", title), ...rest.map((r) => (typeof r === "string" ? el("p", "", r) : r)));
      ol.append(li);
    };
    step("Scan the code with your phone's camera.", "The phone has to be on the same network as this Mac.");
    step("Install the certificate it offers.", "The page on the phone shows where. You do this once for each phone.");
    step("Compare the fingerprint.", "Android shows the certificate's SHA-256 fingerprint under Trusted credentials, User. It has to be this one. If it differs, remove the certificate and stop.", this.print);
    step("Open Regatta on the phone.", "It shows a code. The same code appears here, and you press Allow.");
    const body = el("div", "phone-body");
    body.append(scan, ol);
    this.add.append(this.addTitle, body);
    return this.add;
  }

  private async act(cmd: string, args: Record<string, unknown> = {}): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.fail("");
    this.draw();
    try {
      let v = await invoke<View>(cmd, args);
      // A server that has just started does not know the sheet is open.
      if (this.box.open && v.status === "on" && !v.setup.length) v = await invoke<View>("phone_setup", { open: true });
      this.view = v;
    } catch (e) {
      this.fail(String(e));
      const now = await invoke<View>("phone_state").catch(() => null);
      if (now) this.view = now;
    }
    this.busy = false;
    this.take(this.view);
  }

  private fail(why: string): void {
    this.why = why;
    this.drawError();
  }

  /** What was just pressed and failed, else what the server has to say. */
  private drawError(): void {
    put(this.error, this.why || (this.view.status === "on" ? this.view.message : ""));
  }

  private take(v: View): void {
    // The first phone just paired: what was the way to add one folds away.
    if (!this.view.phones.length && v.phones.length) this.add.open = false;
    this.view = v;
    this.onView(v);
    this.draw();
  }

  private draw(): void {
    const v = this.view;
    const live = v.status === "on";
    this.toggle.setAttribute("aria-checked", String(v.on));
    // Not `disabled`: that would drop the keyboard from it.
    this.toggle.setAttribute("aria-disabled", String(this.busy));
    put(
      this.note,
      v.status === "starting"
        ? "Starting. macOS may ask for your login password so Regatta can read its certificate. Choose Always Allow."
        : live
          ? `On this network, paired phones open Regatta at ${v.url}`
          : v.status === "error"
            ? v.message
            : "Use all of Regatta from your own phone, on the same network as this Mac. A paired phone can do anything you can do here, terminals included.",
    );
    this.note.classList.toggle("bad", v.status === "error");
    this.drawError();
    this.outdated.hidden = !v.outdated;
    put(this.outdatedWhy, `${live ? "This Mac's name changed, or its certificate is about to end. " : ""}Make a new certificate, then install it on each phone again.`);
    this.paired.hidden = !v.phones.length;
    this.add.hidden = !live;
    this.addTitle.hidden = !v.phones.length;
    put(this.addTitle, "Add another phone");
    if (!v.phones.length) this.add.open = true;

    const link = v.setup[this.byAddress ? 1 : 0] ?? v.setup[0];
    if (link) {
      draw(this.code, link.qr);
      this.code.setAttribute("aria-label", `QR code for ${link.url}`);
      put(this.address, link.url);
    }
    this.other.hidden = v.setup.length < 2;
    put(this.other, this.byAddress ? "Use this Mac's name instead" : "Page won't open? Use this Mac's address");
    const print = rows(v.fingerprint).join("\n");
    put(this.print, print);
    this.drawAsks();
    this.drawPhones();
  }

  private drawAsks(): void {
    const now = new Set(this.view.asks.map((a) => a.id));
    for (const [id, e] of this.askRows) {
      if (now.has(id)) continue;
      const had = e.contains(document.activeElement);
      e.remove();
      this.askRows.delete(id);
      if (had) this.toggle.focus();
    }
    for (const a of this.view.asks) {
      if (this.askRows.has(a.id)) continue;
      const card = el("section", "phone-ask");
      const words = el("div");
      words.append(el("strong", "", `${a.name} wants to pair`), el("p", "", `From ${a.address}. Allow it only if your phone shows this code:`));
      const say = (allow: boolean) => () => void this.act("phone_answer", { id: a.id, allow });
      const buttons = el("div", "phone-answers");
      buttons.append(this.button("primary", "Allow", say(true)), this.button("", "Deny", say(false)));
      card.append(words, el("output", "phone-code", spaced(a.code)), buttons);
      this.askRows.set(a.id, card);
      this.asks.append(card);
    }
  }

  private drawPhones(): void {
    const now = new Set(this.view.phones.map((p) => p.id));
    for (const [id, r] of this.phoneRows) {
      if (now.has(id)) continue;
      const had = r.li.contains(document.activeElement);
      r.li.remove();
      this.phoneRows.delete(id);
      if (had) this.toggle.focus();
    }
    for (const p of this.view.phones) {
      let r = this.phoneRows.get(p.id);
      if (!r) {
        const li = el("li");
        const words = el("div");
        const when = el("p");
        words.append(el("strong", "", p.name), when);
        // The first press asks and the second removes: it cuts the phone off
        // at once, whatever is being typed on it.
        let sure = false;
        const ask = (on: boolean) => {
          sure = on;
          put(remove, on ? "Remove for good?" : "Remove");
          remove.setAttribute("aria-label", on ? `Remove ${p.name} for good?` : `Remove ${p.name}`);
        };
        const remove = this.button("", "", () => (sure ? void this.act("phone_remove", { id: p.id }) : ask(true)));
        remove.addEventListener("blur", () => ask(false));
        ask(false);
        li.append(words, remove);
        r = { li, seen: when };
        this.phoneRows.set(p.id, r);
        this.phones.append(li);
      }
      put(r.seen, seen(p, Date.now()));
      r.li.classList.toggle("online", p.online);
    }
  }
}

/** The top bar's button for the sheet. */
export function phoneButton(): HTMLButtonElement {
  const b = el("button");
  b.type = "button";
  b.id = "phone";
  b.innerHTML = PHONE;
  const said = (v: View) => {
    const n = v.phones.filter((p) => p.online).length;
    b.title = v.status === "error" ? "Regatta on your phone: not running" : n ? `Regatta on your phone: ${n} connected` : v.on ? "Regatta on your phone: on" : "Regatta on your phone";
    b.setAttribute("aria-label", b.title);
    b.classList.toggle("on", n > 0);
    b.classList.toggle("bad", v.status === "error");
  };
  said(OFF);
  const sheet = new PhoneSheet(said);
  b.addEventListener("click", () => sheet.open());
  return b;
}
