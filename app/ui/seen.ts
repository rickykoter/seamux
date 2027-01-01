/** Whether the host window is currently hidden (either page visibility or
 *  host `app:activity` state from the native NSPanel shell). */
export function isWindowHidden(): boolean {
  return document.hidden || document.documentElement.dataset.appState === "hidden";
}

/** Call `fn(hidden)` whenever visibility or host activity changes. */
export function onActivity(fn: (hidden: boolean) => void): () => void {
  let last = isWindowHidden();
  const check = () => {
    const now = isWindowHidden();
    if (now === last) return;
    last = now;
    fn(now);
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("seamux:app-activity", check);
  return () => {
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("seamux:app-activity", check);
  };
}

/** Call `fn` each time the window shows again. */
export function onShown(fn: () => void): void {
  onActivity((hidden) => {
    if (!hidden) fn();
  });
}

/** Call `fn` every `ms` while the window shows; hidden, no timer is left, and
 *  coming back calls it at once. Returns what stops it.
 *
 *  Ticks fall on whole multiples of `ms` on the clock, so tickers of one pace
 *  change the page in the same frame: WebKit keeps its display link awake for
 *  about half a second after any change (docs/PERF.md). */
export function everyShown(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    timer = setTimeout(() => {
      // Set before `fn`, so `fn` may stop it, and one that throws does not.
      next();
      fn();
    }, ms - (Date.now() % ms));
  };
  const off = onActivity((hidden) => {
    clearTimeout(timer);
    if (hidden) return;
    next();
    fn();
  });
  if (!isWindowHidden()) next();
  return () => {
    clearTimeout(timer);
    off();
  };
}
