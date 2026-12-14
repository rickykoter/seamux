// A menu's nub: a small point on the edge that faces what opened it, so a
// menu always says where it came from. The menus that scroll (History, a
// tab list) clip anything drawn outside their box, so the nub is a sibling
// laid over the menu's edge, not a pseudo-element of it. It is placed from
// the layout (offsetLeft, the style's px), never from a box mid-animation.

const NUB = 14;
const INSET = 16;

/** Point `menu` at `trigger`: a nub on its top edge, or its bottom when it
 *  opens upward. Any nub left from an earlier draw goes first. `fixed`: the
 *  menu is position: fixed (its left and top are viewport px). */
export function pointNub(menu: HTMLElement, trigger: HTMLElement | null, fixed = false): void {
  const old = menu.nextElementSibling;
  if (old?.classList.contains("menu-nub")) old.remove();
  if (!trigger || menu.hidden || !menu.isConnected) return;
  const t = trigger.getBoundingClientRect();
  let left: number;
  let top: number;
  let originX: number;
  let originY: number;
  if (fixed) {
    left = parseFloat(menu.style.left) || 0;
    top = parseFloat(menu.style.top) || 0;
    originX = 0;
    originY = 0;
  } else {
    const op = menu.offsetParent as HTMLElement | null;
    if (!op) return;
    const o = op.getBoundingClientRect();
    left = menu.offsetLeft;
    top = menu.offsetTop;
    originX = o.left - op.scrollLeft;
    originY = o.top - op.scrollTop;
  }
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  if (w < NUB + 2 * INSET) return;
  // Under the trigger's middle, kept off the menu's rounded corners.
  const mid = t.left + t.width / 2 - originX;
  const x = Math.max(left + INSET, Math.min(left + w - INSET, mid)) - NUB / 2;
  const up = t.top - originY >= top + h / 2;
  const nub = document.createElement("span");
  nub.className = "menu-nub" + (up ? " up" : "") + (fixed ? " fixed" : "");
  nub.setAttribute("aria-hidden", "true");
  nub.style.left = `${x}px`;
  // Over the menu's 1px border, so the edge runs into the point unbroken.
  nub.style.top = up ? `${top + h - 1}px` : `${top - 7 + 1}px`;
  menu.after(nub);
}
