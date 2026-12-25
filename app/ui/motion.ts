// Motion a script starts. The stylesheet's reduced-motion net (index.html)
// stops transitions and animations; it can't stop a scroll a script asks to
// be smooth, so those ask here.

/** How a scripted scroll moves: smoothly, or at once under reduced motion. */
export const glide = (): ScrollBehavior => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
