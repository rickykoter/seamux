/** Run `fn` every `ms` while the window shows. Nothing ticks while it is
 *  hidden (the Mac's other apps in front, the overlay put away), and `fn`
 *  runs once as soon as it shows again, so what it reads is never stale for
 *  long. Returns a stop. */
export function whileSeen(ms: number, fn: () => void): () => void {
  let timer = 0;
  const arm = () => {
    clearInterval(timer);
    timer = document.hidden ? 0 : window.setInterval(fn, ms);
  };
  const changed = () => {
    if (!document.hidden) fn();
    arm();
  };
  document.addEventListener("visibilitychange", changed);
  arm();
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", changed);
  };
}

/** Call `fn` each time the window shows again. */
export function onShown(fn: () => void): void {
  document.addEventListener("visibilitychange", () => !document.hidden && fn());
}
