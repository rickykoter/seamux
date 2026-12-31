// The page a phone opens (plan phone-access), served by the phone server
// (crates/seamux-app/src/phone/server.rs). A phone that is not paired gets
// this door: it asks to pair and shows a code, the person compares it with
// the Mac's and presses Allow there, and the server gives the phone its
// token in a cookie this page never sees. A paired one gets the app
// (phone_shell.ts) in place of the door.
import "./everforest.css";
import "./phone.css";
import { spaced } from "./phone_code";
import { install } from "./phone_ipc";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const [title, text, code, form, name, again] = [$("door-title"), $("door-text"), $<HTMLOutputElement>("door-code"), $<HTMLFormElement>("door-form"), $<HTMLInputElement>("door-name"), $<HTMLButtonElement>("door-again")];

/** How often a waiting phone asks how it stands. */
const POLL_MS = 1000;

type Door = { title: string; text: string; code?: string; ask?: boolean; again?: string };

function show(d: Door): void {
  const moved = title.textContent !== d.title;
  title.textContent = d.title;
  text.textContent = d.text;
  code.textContent = d.code ? spaced(d.code) : "";
  code.hidden = !d.code;
  form.hidden = !d.ask;
  again.hidden = !d.again;
  again.textContent = d.again ?? "";
  // What was pressed may be gone: the keyboard and the screen reader go to
  // the new title, not to nothing.
  if (moved) title.focus();
}

/** The Mac by its name, unless this page was opened by its address. */
const mac = location.hostname.endsWith(".local") ? location.hostname.slice(0, -".local".length) : "your Mac";
const PAIR: Door = { title: "Pair this phone", text: `Before you do, check that the certificate's fingerprint in Android's settings matches the one on ${mac}'s screen.`, ask: true };
const CLOSED: Door = { title: "Not paired yet", text: `On ${mac}, open Regatta and press the phone button at the top. Pairing works only while that sheet is open.`, again: "Try again" };
const LOST: Door = { title: "Can't reach your Mac", text: "Check that it is awake, that Regatta is running with phone access on, and that this phone is on the same network.", again: "Try again" };

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json()) as Record<string, unknown>;
}

async function look(news = ""): Promise<void> {
  try {
    const me = (await (await fetch("/api/me")).json()) as { paired: boolean; name: string; pairing: boolean };
    if (me.paired) return await enter(news);
    show(me.pairing ? PAIR : CLOSED);
  } catch {
    show(LOST);
  }
}

/** Paired: the app takes the door's place. Its modules load only now, with
 *  the link to the Mac already under them. */
async function enter(news: string): Promise<void> {
  const { openApp } = await import("./phone_shell");
  const link = install();
  link.watch((s) => {
    // Removed on the Mac: a fresh page, at the door.
    if (s !== "out") return;
    history.replaceState(null, "", location.pathname + location.search);
    location.reload();
  });
  $("door").hidden = true;
  await openApp($("app"), link, news);
}

const REFUSED: Record<string, Door> = {
  closed: CLOSED,
  slow: { title: "Too many tries", text: "Wait a minute, then try again.", again: "Try again" },
  busy: { title: "Other phones are waiting", text: `Answer them on ${mac} first, then try again.`, again: "Try again" },
};
const ENDED: Record<string, Door> = {
  denied: { title: "Your Mac said no", text: "If that was a mistake, ask again and compare the codes.", again: "Ask again" },
  gone: { title: "That request ended", text: "Nobody answered it, or the sheet on the Mac was closed.", again: "Ask again" },
  failed: { title: "Pairing didn't finish", text: "Your Mac could not save this phone. Regatta's phone sheet may say why.", again: "Try again" },
};

async function pair(): Promise<void> {
  try {
    const a = await post("/pair/ask", { name: name.value });
    if (typeof a.code !== "string") return show(REFUSED[String(a.error)] ?? LOST);
    show({ title: "Compare the code", text: `Regatta on ${mac} shows a code too. If it is the same, press Allow there.`, code: a.code });
    // The Mac drops an ask nobody answers, so this ends; a few lost polls
    // on the way (the phone changed networks) are not the end of it.
    for (let lost = 0; lost < 10; ) {
      await new Promise((ok) => setTimeout(ok, POLL_MS));
      const s = await post("/pair/wait", { ticket: a.ticket }).then((r) => String(r.state), () => "lost");
      if (s === "paired") return void (await look(`This phone is paired with ${mac}.`));
      if (ENDED[s]) return show(ENDED[s]);
      lost = s === "lost" ? lost + 1 : 0;
    }
    show(LOST);
  } catch {
    show(LOST);
  }
}

/** What the phone is, for the list on the Mac: Chrome gives its model. */
async function model(): Promise<string> {
  const ua = (navigator as { userAgentData?: { getHighEntropyValues(k: string[]): Promise<{ model?: string }> } }).userAgentData;
  return (await ua?.getHighEntropyValues(["model"]).catch(() => null))?.model || "My phone";
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  form.hidden = true;
  void pair();
});
again.addEventListener("click", () => {
  again.hidden = true;
  void look();
});
void model().then((m) => (name.value ||= m));
void look();
