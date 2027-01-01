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
