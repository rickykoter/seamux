// One resize handle, used everywhere a panel resizes: the sheet's chat
// divider, the wall's agent list, a Desk card's terminal.
//
// The pointer is captured for the whole drag and framed pages stop taking
// pointer events meanwhile, so a drag across a page never drops. One range
// clamps both the drag and what is read back. The arrow keys nudge it, a
// double-click puts it back, and each zone is kept under seamux.split.<zone>.
// A scroll along the handle's axis moves it too: a touch panel's one-finger
// stroke (mactouch) and a trackpad's two-finger one arrive as wheel events,
// all aimed where the stroke began, so a stroke on the grip resizes at once.
//
// A zone may name one size worth stopping at (snap). The handle catches there
// and holds until the pointer has pulled a little past, then catches up: a
// detent, felt from both sides. A size left on it is kept as "snapped", not as
// a number, so the caller's CSS can hold it while the window resizes.

export type Split = {
  /** The zone's name: kept as seamux.split.<zone>. */
  zone: string;
  /** A key the zone was kept under before, read when the new one is empty. */
  legacyKey?: string;
  /** "x" drags left and right, "y" up and down. */
  axis: "x" | "y";
  /** The value from a pointer position (clientX or clientY). A drag moves the
   *  value by the difference, from where the pointer took hold. */
  from: (at: number) => number;
  min: number;
  /** Bounds are fixed numbers: a hidden panel measures 0, so a measured
   *  bound would clamp a kept value away. Cap by layout in CSS instead. */
  max: number;
  initial: number;
  /** One arrow-key nudge. */
  step: number;
  apply: (v: number, snapped: boolean) => void;
  label: string;
  /** The size the layout gives now, when CSS can cap it below the kept
   *  value: a drag starts from what is on screen. */
  measure?: () => number;
  /** A size to catch on: where it is, and how far the pointer pulls before it
   *  lets go, both in the value's own units. Asked as the handle moves, since
   *  a share of a window moves with it; null while there is none. */
  snap?: () => { at: number; hold: number } | null;
};

/** Where a pointer at `raw` puts the handle, with a detent at `at`: still for
 *  `hold` either side, then twice the pointer's pace for another `hold` until
 *  it has caught up, so nothing jumps. */
export function detent(raw: number, at: number, hold: number): number {
  const d = raw - at;
  const far = Math.abs(d);
  if (far <= hold) return at;
  if (far >= 2 * hold) return raw;
  return at + Math.sign(d) * 2 * (far - hold);
}

/** The pointer place that shows the handle at `shown`: detent, backwards. A
 *  drag that begins beside the detent starts from here, so it never jumps. */
export function undetent(shown: number, at: number, hold: number): number {
  const d = shown - at;
  const far = Math.abs(d);
  if (far === 0 || far >= 2 * hold) return shown;
  return at + Math.sign(d) * (hold + far / 2);
}

const KEY = (zone: string) => `seamux.split.${zone}`;
const SNAP_KEY = (zone: string) => `${KEY(zone)}.snapped`;

function read(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === "") return null;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null; // a private window: the size is only for now
  }
}

function write(key: string, v: number): void {
  try {
    localStorage.setItem(key, String(v));
  } catch {
    /* a private window: the size is only for now */
  }
}

/** Make `handle` resize by `s`, and apply the kept (or initial) value now. */
export function splitter(handle: HTMLElement, s: Split): { value: () => number } {
  const lo = () => s.min;
  const hi = () => s.max;
  const clamp = (v: number) => Math.min(hi(), Math.max(lo(), v));
  let value = clamp(read(KEY(s.zone)) ?? (s.legacyKey ? read(s.legacyKey) : null) ?? s.initial);

  // On the detent. What is on screen is then the caller's CSS, so every move
  // starts from the detent as it is now, not from the kept number.
  let snapped = !!s.snap && read(SNAP_KEY(s.zone)) === 1;
  const snapAt = () => {
    const p = s.snap?.() ?? null;
    return p && p.at > lo() && p.at < hi() ? p : null;
  };
  const pulled = (raw: number) => {
    const p = snapAt();
    return p ? detent(raw, p.at, p.hold) : raw;
  };
  /** The pointer place that shows the handle at `v` (undetent). */
  const placeOf = (v: number) => {
    const p = snapAt();
    return p ? undetent(v, p.at, p.hold) : v;
  };
  /** Where a drag or a stroke begins, in the pointer's terms. */
  const grasp = () => placeOf(from());
  /** What a move starts from: the size on screen, or the kept one. */
  const from = () => {
    if (snapped) {
      const p = snapAt();
      if (p) return p.at;
    }
    const shown = s.measure?.();
    return shown !== undefined && shown > 0 ? clamp(shown) : value;
  };

  handle.classList.add("split-handle", s.axis === "x" ? "split-x" : "split-y");
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", s.axis === "x" ? "vertical" : "horizontal");
  handle.setAttribute("aria-label", `${s.label}: drag, or use the arrow keys; double-click resets`);
  handle.title = `${s.label} (double-click resets)`;
  handle.tabIndex = 0;

  const save = () => {
    write(KEY(s.zone), value);
    if (s.snap) write(SNAP_KEY(s.zone), snapped ? 1 : 0);
  };
  const draw = () => {
    s.apply(value, snapped);
    handle.classList.toggle("snapped", snapped);
    handle.setAttribute("aria-valuenow", String(Math.round(value * 100) / 100));
    handle.setAttribute("aria-valuemin", String(lo()));
    handle.setAttribute("aria-valuemax", String(hi()));
  };
  const set = (v: number, keep: boolean) => {
    value = clamp(v);
    snapped = value === snapAt()?.at;
    draw();
    if (keep) save();
  };
  // As kept: the panel may have no width yet to find the detent in.
  draw();

  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("splitting", s.axis === "x" ? "splitting-x" : "splitting-y");
    // By the pointer's travel from where it took hold, so grabbing never jumps.
    const at = (m: PointerEvent) => (s.axis === "x" ? m.clientX : m.clientY);
    // Start from what is on screen: a CSS cap (85vh, 60%) may hold it below the kept value.
    const start = grasp();
    const from0 = s.from(at(e));
    const move = (m: PointerEvent) => set(pulled(start + s.from(at(m)) - from0), false);
    const done = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", done);
      handle.removeEventListener("lostpointercapture", done);
      document.body.classList.remove("splitting", "splitting-x", "splitting-y");
      save();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", done);
    handle.addEventListener("lostpointercapture", done);
  });
  handle.addEventListener("dblclick", () => set(s.initial, true));
  // A stroke: the handle follows the fingers, whose way is the wheel's
  // opposite (natural scrolling). A scroll mostly across the axis is not
  // for the handle, and is left to whatever scrolls under it. An up-and-down
  // handle takes the wheel only at Touch (density.ts): elsewhere a mouse's
  // wheel over it is a scroll of what lies under it, as it always was.
  let keepTimer = 0;
  let stroke = false;
  // Where the stroke alone would have put it: the detent holds the handle
  // back, and the stroke still adds up to pull it off.
  let raw = 0;
  handle.addEventListener(
    "wheel",
    (e) => {
      const k = e.deltaMode === 1 ? 16 : 1;
      const along = (s.axis === "x" ? e.deltaX : e.deltaY) * k;
      const across = (s.axis === "x" ? e.deltaY : e.deltaX) * k;
      if (!along || Math.abs(across) > Math.abs(along)) return;
      if (s.axis === "y" && document.documentElement.dataset.density !== "touch") return;
      e.preventDefault();
      // The first event of a stroke starts from what is on screen, as a drag does.
      if (!stroke) raw = grasp();
      stroke = true;
      const r = handle.getBoundingClientRect();
      const at = s.axis === "x" ? r.left + r.width / 2 : r.top + r.height / 2;
      // Bounded in the pointer's terms too: beside a detent they lie past min and max.
      raw = Math.min(placeOf(hi()), Math.max(placeOf(lo()), raw + s.from(at - along) - s.from(at)));
      set(pulled(raw), false);
      window.clearTimeout(keepTimer);
      keepTimer = window.setTimeout(() => {
        stroke = false;
        save();
      }, 200);
    },
    { passive: false },
  );
  handle.addEventListener("keydown", (e) => {
    const back = s.axis === "x" ? "ArrowLeft" : "ArrowUp";
    const fwd = s.axis === "x" ? "ArrowRight" : "ArrowDown";
    if (e.key !== back && e.key !== fwd) return;
    e.preventDefault();
    e.stopPropagation(); // the views' own arrow keys stay out of it
    // A press that would pass the detent stops on it; the next one leaves.
    const was = snapped ? from() : value;
    const to = was + (e.key === fwd ? 1 : -1) * s.step * (e.shiftKey ? 4 : 1);
    const stop = snapAt()?.at;
    const passes = stop !== undefined && (was - stop) * (to - stop) < 0;
    set(passes ? stop : to, true);
  });
  return { value: () => value };
}
