/** Call `fn` each time the window shows again. */
export function onShown(fn: () => void): void {
  document.addEventListener("visibilitychange", () => !document.hidden && fn());
}
