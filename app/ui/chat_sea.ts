// The sea behind a chat's status row: one boat, at one place, all turn, whose
// crew does what Claude does (chat_sea_model.ts picks the scene). It takes
// the row's own room, so nothing moves when it comes or goes, and it is
// decoration: the row's words say the same thing, and it never takes a click.
//
// The art is built once and kept: a redraw only changes `data-scene` and a
// few classes, so nothing restarts. A change of scene never snaps: what a
// scene was moving is carried to where the next one has it.
//
// A scene moves for about six seconds and then holds still until the next
// (REST_MS): the strip being there, and its word, say that Claude works.
import "./chat_sea.css";
import "./chat_sea_quiet.css";
import "./layers.css";
import { PaneCat } from "./panecat";
import type { Chat } from "./chat_model";
import { quietSea } from "./chat_sea_look";
import { MAX_MATES, PORT_MS, Pacer, REST_MS, portWord, skyAt, type Cue, type Scene } from "./chat_sea_model";
import { vignette } from "./chat_sea_quiet";
import { layered } from "./layers";

/** What the chat is doing, as chat.ts reads it at each dock redraw. */
export type SeaState = {
  /** A turn runs. */
  running: boolean;
  /** A card waits for the person. */
  waiting: boolean;
  scene: Scene;
  word: string;
  mates: number;
  buoy: boolean;
  /** How the last turn that ended did (chat_model's lastEnd, the object
   *  itself: a new one means a turn has ended since). */
  ended: Chat["lastEnd"];
};

/** One swell, in seconds (chat.css --sea-t); chat.ts's words ride the same. */
export const SEA_S = 3.2;
/** A negative animation delay that puts a new animation at the phase the
 *  page clock is at, so a word drawn now moves in step with the boat drawn
 *  earlier. `behind` is how long that boat has held still since, ms. */
export function seaPhase(behind = 0): string {
  return `${(-(((performance.now() - behind) / 1000) % SEA_S)).toFixed(3)}s`;
}

/** A word's letters, each riding the swell a beat after the one before. */
export function seaLetters(word: string): HTMLElement[] {
  return [...word].map((ch, i) => {
    const l = document.createElement("span");
    l.className = "chat-busy-c";
    l.textContent = ch;
    l.style.setProperty("--i", String(i));
    return l;
  });
}

/** A scene's parts fade over this long; their own motion runs on until then. */
const LINGER_MS = 640;
/** The crew walks back to its place over this long. */
const CARRY_MS = 600;
/** The boat reaches the jetty this long after the turn ends; the cat hops then. */
const LAND_MS = 1500;
const OUT_MS = 220;

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- the art: viewBox units are the strip's own pixels ----
//
// `data-m` marks a part that moves, which layers.ts gives a box of its own.

const COURSE = "M14 18 L112 7 L206 17 L318 8 L432 15";

const chart = `<svg class="sea-map" viewBox="0 0 560 25" width="560" height="25">
<g class="sea-grid">${[40, 110, 180, 250, 320, 390, 460, 530].map((x) => `<path d="M${x} 0V25"/>`).join("")}<path d="M0 8.5H560M0 17H560"/></g>
<path class="sea-coast" d="M76 25q8-7 24-6t26-3 22 5 14 4zM352 0q6 5 20 4t18 3 16-3 4-4z"/><path class="sea-coast" d="M462 25q2-8 14-11t16-9 24-5h44v25z"/>
<g class="sea-depths">${[[62, 7, 12], [170, 7, 9], [252, 7, 15], [284, 22, 7], [378, 22, 11]].map(([x, y, n]) => `<text x="${x}" y="${y}">${n}</text>`).join("")}</g>
<g data-m class="sea-plot"><g data-m class="sea-plot-in"><path class="sea-course" d="${COURSE}"/></g></g>
${[[14, 18], [112, 7], [206, 17], [318, 8]].map(([x, y], i) => `<circle data-m data-o="${x} ${y}" class="sea-wpt sea-wpt${i}" cx="${x}" cy="${y}" r="2.4"/>`).join("")}<path data-m data-o="432 15" class="sea-wpt sea-wpt4" d="M428.5 11.5l7 7m0-7l-7 7"/>
<g data-m class="sea-pen"><path d="M0 0 2.5-5.5 9-14l3 2.3L5-3.5z" fill="#dbbc7f"/><path d="M0 0 2.5-5.5 5-3.5z" fill="#d3c6aa"/></g></svg>`;

const glint = (x: number, y: number, i: number) => `<path data-m data-o="${x} ${y + 3.5}" class="sea-glint sea-glint${i}" d="M${x} ${y}l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z"/>`;
const light = (id: string) => `<div class="sea-light"><svg viewBox="-300 0 420 25" width="420" height="25"><defs><linearGradient id="${id}-beam" x1="0" x2="1"><stop class="sea-beam-a" offset="0"/><stop class="sea-beam-b" offset=".45"/><stop class="sea-beam-c" offset="1"/></linearGradient><radialGradient id="${id}-flare"><stop class="sea-beam-a" offset=".2"/><stop class="sea-beam-c" offset="1"/></radialGradient></defs>
<g transform="translate(0 6)"><path data-m class="sea-beam" d="M0-1 280-6V17L0 1z" fill="url(#${id}-beam)"/></g>${glint(-88, 8.5, 0)}${glint(-158, 12.5, 1)}${glint(-226, 7.5, 2)}
<path d="M-14 25q3-5 8-5.5h12q6 1 9 5.5z" fill="#5c6a72"/><path d="M-3.2 8.5h6.4L4.6 21h-9.2z" fill="#e3dac2"/><path d="M-3.6 12h7.2l.4 3.3h-8zM-4.3 18.3h8.6l.3 2.7h-9.2z" fill="#e67e80"/><path d="M-4.2 7.8h8.4V9h-8.4z" fill="#859289"/><path d="M-2.4 4.2h4.8v3.6h-4.8z" fill="#ffe9a8"/><path d="M-3.2 4.3 0 1.3l3.2 3z" fill="#e67e80"/><circle data-m data-o="0 6" class="sea-flare" cy="6" r="8" fill="url(#${id}-flare)"/></svg></div>`;

const HULL = "M2 15.5H92Q102 14.5 110 9.5Q106 20 97 25H11Q4 22 2 15.5z";
/** The side's planks, low row stem to stern and the high row back again. */
const PLANKS = Array.from({ length: 8 }, (_, i) => {
  const c = i < 4 ? i : 7 - i;
  const x = c * 24 + (c ? 2 : -2);
  const [y, h, w] = [i < 4 ? 19.4 : 15.5, i < 4 ? 5.6 : 3.8, (c === 3 ? 36 : c ? 24 : 28) - 0.5];
  const nail = (dx: number) => `<circle cx="${x + dx}" cy="${y + 1.9}" r=".6" fill="#2f2820"/>`;
  return `<g data-m class="sea-plank sea-plank${i}"><path d="M${x} ${y}h${w}v${h}h-${w}z" fill="${["#8f7049", "#a3835a", "#997a51"][i % 3]}"/>${i === 4 ? `<path d="M90 15.6Q102 14.5 111 9V19.3H90z" fill="#a3835a"/>` : ""}${nail(5)}${nail(20)}</g>`;
}).join("");

const CURL = `<path d="M0 0q-1-5-5-4t-2.5 4 3.2.8-.4-2" class="sea-shaving" stroke-width="1.4" stroke-linecap="round"/>`;
const TOOLS = `<g data-m data-o="4 -7" class="sea-arm sea-arm-flag"><path d="M1-8.6 6-8"/><path d="M5-4.5 8.5-14.2" stroke="#c9ab7c" stroke-width="1.2"/><path class="sea-flag" d="M8.5-14.2q4-1.8 6.5 0t6 .2l-2 6.2q-3 .8-5.5-.6t-7 .4z"/></g><path class="sea-arm sea-arm-push" d="M1-8.6 6.5-4.2"/><g data-m data-o="1 -8.6" class="sea-arm sea-arm-mallet"><path d="M1-8.6 7-8.2"/><path d="M6-8.2 14-9.5" stroke="#dbbc7f" stroke-width="1.3"/><path d="M12.3-12.3l3.2-.5.9 5.8-3.2.5z" fill="#dbbc7f" stroke="#5a3d28" stroke-width=".6"/></g>`;
const PLANE = `<g class="sea-plane"><g transform="translate(7 -5)">${[0, 1, 2].map((i) => `<g data-m data-o="-3.95 -1.22" class="sea-curl sea-curl${i}">${CURL}</g>`).join("")}</g><path d="M5-.5V-3.6q0-1.2 1.2-1.2H18q3 0 4 4.3z" fill="#c98d5c" stroke="#5a3d28" stroke-width=".7"/><path d="M12.5-.3 15.5-7h1.7L14.5-.3z" fill="#dfe5e2"/></g>`;
const sailor = (n: 0 | 1, shirt: string) => `<g data-m class="sea-hand sea-hand${n}"><g data-m class="sea-lean"><path d="M1-5-1 0M1-5 4 0" stroke="#44525f" stroke-width="1.7" stroke-linecap="round"/><path d="M1-5V-9.3" stroke="${shirt}" stroke-width="3.1" stroke-linecap="round"/><circle cx="1.2" cy="-12.2" r="1.9" fill="#e8cfa8"/><path d="M-.9-12.5a2.1 2.1 0 0 1 4.2 0z" fill="#f2efdf"/><path class="sea-arm sea-arm-rope" d="M1-8.7 7-7.2"/>${n ? "" : TOOLS}</g>${n ? "" : PLANE}</g>`;

/** The rail before the plane has been over it: a rough edge, the same each time. */
const ROUGH = [13, 13.4, 13.9, 12.8, 12.8, 12.3, 11.8, 11.9, 11.3, 13.4, 12.2, 12.5, 13.4, 14, 12.6, 12.7, 13.4, 13.4, 13.5, 12.1, 12.2, 11.4, 14, 12.5, 13, 11.6, 12.5].map((y, i) => `L${i * 3} ${y}`).join("");

const ship = `<div class="sea-ship"><div class="sea-squall"><div class="sea-ride"><svg viewBox="0 0 136 25" width="136" height="25">
<path d="M62-16V16" stroke="#c9ab7c" stroke-width="1.6"/><path class="sea-sail" d="M61-17V13H37Q50 2 61-17z"/><path class="sea-sail sea-jib" d="M63.4-14V13H87Q71 4 63.4-14z"/><path d="M36 13.7H61" stroke="#c9ab7c" stroke-width="1.2"/>
<path d="${HULL}" fill="#3a3129"/><g stroke="#8b7355" stroke-width="1.6">${[8, 19, 30, 41, 52, 63, 74, 85, 96].map((x) => `<path d="M${x} 15.5V25"/>`).join("")}</g><g data-m class="sea-hull">${PLANKS}</g><path data-m class="sea-rail" d="M2 15.5H92Q102 14.5 110 9.5" stroke="#e0c592" stroke-width="1.3" fill="none"/></svg>
<div class="sea-rough"><div class="sea-rough-in"><svg viewBox="0 0 78 25" width="78" height="25"><path d="M0 16.5${ROUGH}V16.5z" fill="#6a5744"/></svg></div></div>
<svg viewBox="0 0 136 25" width="136" height="25">
<g class="sea-gear"><path d="M105 12 111.5 4" stroke="#c9ab7c" stroke-width="1.8"/><g data-m class="sea-under"><g transform="translate(-20 -4.8)"><g data-m class="sea-anchor"><path class="sea-rope" d="M139 9V-30"/><circle cx="139" cy="10.3" r="1.7" class="sea-iron" stroke-width="1.4"/><path d="M139 12V22M135 14.2h8M131.5 17.5q1 5 7.5 5t7.5-5M131.5 17.5l-1.4 2.6M131.5 17.5l2.5 1.5M146.5 17.5l1.4 2.6M146.5 17.5l-2.5 1.5" class="sea-iron" stroke-width="2.1" stroke-linecap="round"/></g></g></g>${[0, 1, 2].map((i) => `<g data-m class="sea-hawser sea-hawser${i}"><g data-m class="sea-hawser-in"><path class="sea-rope" d="M0 1.5H100"/></g></g>`).join("")}<path class="sea-rope" d="M111 1.9Q119 .5 119 4"/><circle cx="112" cy="4" r="2.3" fill="#3d484d" stroke="#d3c6aa" stroke-width="1.1"/><g data-m data-o="119 19.72" class="sea-splash"><ellipse cx="119" cy="19" rx="9" ry="1.8"/><path d="M111 17l-3-4M119 15v-5M127 17l3-4"/></g></g>${sailor(1, "#7fbbb3")}${sailor(0, "#e67e80")}</svg></div></div></div>`;

const land = `<div class="sea-land"><svg viewBox="0 0 230 25" width="230" height="25"><path d="M30 25Q44 11 72 9.5T128 8q34-1 60 9l42 8z" fill="#5f7a4f"/><path d="M8 25Q22 19.5 40 17.5T96 15.5q50 0 134 9.5z" fill="#d9bf8c"/><path d="M0 16.5H27" stroke="#a3835a" stroke-width="2.4"/><path d="M5 17V25M14 17V25M23 17V22" stroke="#7b613f" stroke-width="1.8"/><path d="M44 18.5Q45.5 11 50 5.5" stroke="#8f7049" stroke-width="2" fill="none" stroke-linecap="round"/><g data-m data-o="50 10.5" class="sea-frond" stroke="#8fb06a" stroke-width="1.9" fill="none" stroke-linecap="round"><path d="M50 5.5q-5-4-10 0M50 5.5q-3-5-8-4M50 5.5q5-4.5 10 .5M50 5.5q2-5 7-4.5M50 5.5q3 1 4 5"/></g><path d="M72 8.5h17v8H72z" fill="#a3835a"/><path d="M69.5 9 80.5 2.5 91.5 9z" fill="#e67e80"/><path d="M78 11h4.5v5.5H78z" fill="#ffe9a8"/></svg></div>`;

const mate = (n: number) => `<div class="sea-mate sea-mate${n}"><svg viewBox="0 0 22 14" width="20" height="13"><path d="M11 1.5v7.5" class="sea-mate-mast"/><path d="M11 2 16 8h-5z" class="sea-mate-sail"/><path d="M10.4 3.5 6.5 8h3.9z" class="sea-mate-jib"/><path d="M5 9.5h12l-2 2.5H7z" fill="#a3835a"/></svg></div>`;

let made = 0;

export class ChatSea {
  /** The strip, behind the status row. */
  el = document.createElement("div");
  /** What the row says: words for the eye, and one plain line for a reader. */
  lead = document.createElement("span");
  /** The Dock's cat, at the composer's edge. */
  cat = new PaneCat();
  private words = document.createElement("span");
  private said = document.createElement("span");
  private word: HTMLElement | null = null;
  private crew: HTMLElement[] = [];
  private mates: HTMLElement[] = [];
  private buoy: HTMLElement;
  private pace = new Pacer();
  private turn = 0;
  private rest = 0;
  private hide = 0;
  private hop = 0;
  /** Until what moves holds still. */
  private calm = 0;
  /** When it began to hold still (0 while it moves), and for how long it has
   *  in all since its loops began: they are that far behind the page clock. */
  private heldAt = 0;
  private behind = 0;
  private linger = new Map<Scene, number>();
  /** The state as of the last update; null before one (a chat just shown). */
  private was: { running: boolean; ended: SeaState["ended"] } | null = null;

  constructor() {
    const id = `chat-sea-${++made}`;
    this.el.className = "chat-sea";
    this.el.hidden = true;
    this.el.setAttribute("aria-hidden", "true");
    this.el.dataset.scene = "";
    this.el.innerHTML = `<div class="sea-stage"><i class="sea-orb"></i><i class="sea-star sea-star0"></i><i class="sea-star sea-star1"></i><i class="sea-star sea-star2"></i></div><div class="sea-wave sea-wave1"><i></i></div><div class="sea-stage"><div class="sea-buoy"></div>${Array.from({ length: MAX_MATES }, (_, i) => mate(i)).join("")}${land}${ship}${light(id)}</div><div class="sea-wave sea-wave2"><i></i></div><div class="sea-rain"></div><div class="sea-stage sea-stage-map">${chart}</div>${vignette(id)}`;
    layered(this.el);
    this.crew = [...this.el.querySelectorAll<HTMLElement>(".sea-hand, .sea-lean, .sea-plank, .sea-rail")];
    this.mates = [...this.el.querySelectorAll<HTMLElement>(".sea-mate")];
    this.buoy = this.el.querySelector<HTMLElement>(".sea-buoy")!;
    this.lead.className = "chat-lead";
    this.words.className = "chat-words";
    this.words.setAttribute("aria-hidden", "true");
    this.said.className = "chat-sr";
    this.lead.append(this.words, this.said);
    // Shown again (its pane was hidden, or the look was switched), every loop
    // starts over, the water's with them, and so do the six seconds: one that
    // starts held would show its first frame.
    this.el.addEventListener("animationstart", (e) => {
      if (!e.animationName.endsWith("-drift")) return;
      this.move(this.el.dataset.scene as Scene);
      this.behind = 0;
      for (const x of [this.el, this.word]) x?.style.setProperty("--sea", seaPhase());
    });
  }

  /** What moves for `scene` moves from now, and then holds still. */
  private move(scene: Scene): void {
    clearTimeout(this.calm);
    this.calm = 0;
    this.hold(false);
    if (scene) this.calm = window.setTimeout(() => this.hold(true), REST_MS[scene]);
  }

  private hold(on: boolean): void {
    const now = performance.now();
    if (on && !this.heldAt) this.heldAt = now;
    if (!on && this.heldAt) {
      this.behind += now - this.heldAt;
      this.heldAt = 0;
    }
    this.el.classList.toggle("still", on);
    this.lead.classList.toggle("still", on);
  }

  /** Another chat is about to show in this view: forget the last one's turn. */
  swapped(): void {
    this.was = null;
    this.pace.reset();
    for (const t of [this.turn, this.rest, this.hop]) clearTimeout(t);
    this.turn = this.rest = this.hop = 0;
    // The next chat may be in the same scene, which then plays on: for its own six seconds.
    this.move(this.el.dataset.scene as Scene);
    this.cat.reset();
  }

  /** Whether the strip shows anything. */
  busy(): boolean {
    return !this.el.hidden;
  }

  update(s: SeaState): void {
    const first = this.was === null;
    // The turn that ran came in well. One that stopped with no end of its own
    // (claude died) leaves the end of the turn before it.
    const landed = this.was?.running && !s.running && s.ended !== this.was.ended && s.ended?.ok ? s.ended : null;
    this.was = { running: s.running, ended: s.ended };
    this.mates.forEach((m, i) => m.classList.toggle("out", s.running && i < s.mates));
    this.buoy.classList.toggle("out", s.running && s.buoy);
    // A screen reader hears the state once, not every change of word.
    const said = s.waiting ? "Waiting for you" : s.running ? "Working" : "";
    if (this.said.textContent !== said) this.said.textContent = said;
    this.lead.title = s.waiting || !s.running ? "" : s.scene === "squall" || s.word === "Compacting" ? s.word : `Working: ${s.word.toLowerCase()}`;
    if (s.waiting) this.want({ scene: "needs", word: "Waiting for you" }, first);
    else if (s.running) this.want({ scene: s.scene, word: `${s.word}…`, steady: s.word === "Compacting" }, first);
    else if (landed) this.want({ scene: "port", word: portWord(landed.ms) }, false);
    else if (this.pace.cur.scene !== "port" || first) this.want({ scene: "", word: "" }, first);
    // The cat: up while Claude asks, a hop when a long turn comes in.
    if (s.waiting) this.catTo("needs_input", 0);
    else if (s.running) this.catTo("working", 0);
    else if (landed) {
      const ms = landed.ms;
      // A card answered as the turn ended: down first, then the hop.
      this.catTo("working", 0);
      this.hop = window.setTimeout(() => this.catTo("idle", ms), still() ? 0 : LAND_MS);
    } else if (!this.hop) this.catTo("idle", 0);
  }

  private catTo(state: string, worked: number): void {
    clearTimeout(this.hop);
    this.hop = 0;
    this.cat.update(state, 0, worked);
  }

  /** `cue` is what Claude does now: shown now, or when the pacer says. */
  private want(cue: Cue, first: boolean): void {
    this.pace.ask(cue, performance.now());
    if (first) {
      clearTimeout(this.turn);
      this.turn = 0;
      this.show(cue, true);
    } else this.step();
  }

  private step(): void {
    clearTimeout(this.turn);
    this.turn = 0;
    const due = this.pace.due(performance.now());
    if (!due) return;
    if ("cue" in due) {
      this.show(due.cue, false);
      // A quick call's scene came late: what Claude does by now is next.
      this.step();
    } else this.turn = window.setTimeout(() => this.step(), due.wait);
  }

  private show(cue: Cue, first: boolean): void {
    const was = this.pace.cur;
    this.pace.shown(cue, performance.now());
    if (was.scene === cue.scene && was.word === cue.word) return;
    clearTimeout(this.rest);
    this.rest = 0;
    if (was.word !== cue.word) this.say(cue, first);
    if (was.scene !== cue.scene) this.play(cue.scene, first);
    if (cue.scene === "port") this.rest = window.setTimeout(() => this.want({ scene: "", word: "" }, false), PORT_MS);
  }

  /** The new word fades in as the old one fades out, in the same place. */
  private say(cue: Cue, first: boolean): void {
    const old = this.word;
    this.word = null;
    if (cue.word) {
      const w = document.createElement("span");
      const plain = cue.scene === "needs" || cue.scene === "port";
      w.className = `chat-word ${cue.scene === "needs" ? "chat-wait-st" : cue.scene === "port" ? "chat-port-st" : "chat-busy-w"}`;
      w.style.setProperty("--sea", seaPhase(this.behind + (this.heldAt ? performance.now() - this.heldAt : 0)));
      if (plain) w.textContent = cue.word;
      else w.append(...seaLetters(cue.word));
      if (first) w.classList.add("now");
      this.word = w;
      this.words.append(w);
    }
    for (const c of [...this.words.children]) {
      if (c === this.word) continue;
      if (first || still() || c !== old) c.remove();
      else {
        c.classList.add("gone");
        window.setTimeout(() => c.remove(), 200);
      }
    }
  }

  private play(scene: Scene, first: boolean): void {
    const el = this.el;
    clearTimeout(this.hide);
    this.hide = 0;
    if (!scene) {
      // The last scene stays as it was while the strip fades.
      el.classList.remove("in");
      this.syncSeaIn(false);
      const done = () => {
        this.hide = 0;
        el.hidden = true;
        el.dataset.scene = "";
        for (const t of this.linger.values()) clearTimeout(t);
        this.linger.clear();
        el.className = "chat-sea";
        this.move("");
        this.syncSeaIn(false);
      };
      if (first || still()) done();
      else this.hide = window.setTimeout(done, OUT_MS);
      return;
    }
    this.move(scene);
    el.dataset.sky = skyAt(new Date().getHours());
    const fresh = el.hidden;
    if (fresh) {
      el.hidden = false;
      this.behind = 0;
      el.style.setProperty("--sea", seaPhase());
    }
    const old = el.dataset.scene as Scene;
    const change = () => {
      el.dataset.scene = scene;
      this.stage(scene, old);
    };
    if (fresh || first) {
      // Set out where it belongs, with nothing sliding into place; only the
      // strip itself fades in, and in a chat just shown not even that.
      el.classList.add("set");
      if (first) {
        el.classList.add("in");
        this.syncSeaIn(true);
      }
      change();
      void el.offsetWidth;
      el.classList.remove("set");
    } else this.carry(change);
    el.classList.add("in");
    this.syncSeaIn(true);
  }

  private syncSeaIn(on: boolean): void {
    this.el.parentElement?.classList.toggle("sea-in", on);
    this.el.closest(".chat-dock")?.classList.toggle("sea-in", on);
  }

  /** Mark `scene` as the one in motion; the one before moves on until its
   *  parts have faded, or it would jump to its start as it goes. */
  private stage(scene: Scene, old: Scene): void {
    clearTimeout(this.linger.get(scene));
    this.linger.delete(scene);
    this.el.classList.add(`on-${scene}`);
    if (!old || old === scene) return;
    clearTimeout(this.linger.get(old));
    this.linger.set(old, window.setTimeout(() => {
      this.linger.delete(old);
      this.el.classList.remove(`on-${old}`);
    }, LINGER_MS));
  }

  /** Make `change`, then take the crew and the planks from where they were
   *  to where they are now: a CSS animation taken off would drop them there. */
  private carry(change: () => void): void {
    if (still() || quietSea()) return change();
    const read = (e: Element) => {
      const { transform, rotate, opacity } = getComputedStyle(e);
      return { transform, rotate, opacity };
    };
    const from = this.crew.map(read);
    change();
    const to = this.crew.map(read);
    this.crew.forEach((e, i) => {
      let [a, b] = [from[i], to[i]];
      // A plank fades where it lies: it is the one end you can see that says where.
      if (e.classList.contains("sea-plank")) {
        const { transform } = +a.opacity > +b.opacity ? a : b;
        [a, b] = [{ ...a, transform }, { ...b, transform }];
      }
      if (a.transform === b.transform && a.rotate === b.rotate && a.opacity === b.opacity) return;
      e.animate([a, b], { duration: CARRY_MS, easing: "cubic-bezier(0.45, 0, 0.2, 1)" });
    });
  }
}
