// Art whose moving parts are boxes of their own.
//
// A transform or an opacity on a box is animated by the window server: the
// page draws the part once and does nothing more. The same animation on a
// part inside an SVG, or one of a clip, a mask or a dash, makes the page
// restyle and repaint on every frame, whatever its size (about a fifth of a
// core each for the page and the GPU process, measured in WebKit).
//
// So the art stays written as one SVG, and `data-m` marks what moves:
// `layered` draws the still parts as they are and each marked part in a box
// of its own over the same ground, in the same order. `data-o="x y"` is the
// point a part turns or grows around, in the SVG's own units (0 0 without).
// The SVG's units are its pixels, so a keyframe reads the same in both.

const SVG = "http://www.w3.org/2000/svg";

/** `translate(7 -5) rotate(3)` as CSS writes it. */
function cssTransform(t: string): string {
  return t.replace(/(\w+)\(([^)]*)\)/g, (_, f: string, args: string) => {
    const n = args.trim().split(/[\s,]+/);
    return `${f}(${(f === "translate" ? n.map((x) => `${x}px`) : f === "rotate" ? n.map((x) => `${x}deg`) : n).join(", ")})`;
  });
}

/** Take `svg` apart: a box of its size, holding its still runs and its moving parts. */
function split(svg: SVGSVGElement): HTMLElement {
  const [vx, vy] = svg.getAttribute("viewBox")!.split(/\s+/).map(Number);
  const [w, h] = [svg.getAttribute("width")!, svg.getAttribute("height")!];
  const plate = () => {
    const s = document.createElementNS(SVG, "svg");
    for (const a of ["viewBox", "width", "height"]) s.setAttribute(a, svg.getAttribute(a)!);
    return s;
  };
  const fill = (box: HTMLElement, from: Element[]) => {
    let run: SVGSVGElement | null = null;
    for (const e of from) {
      if (!e.matches("[data-m]") && !e.querySelector("[data-m]")) {
        if (!run) box.append((run = plate()));
        run.append(e);
        continue;
      }
      run = null;
      const part = document.createElement("span");
      part.className = `layer ${e.getAttribute("class") ?? ""}`;
      const [ox, oy] = (e.getAttribute("data-o") ?? "0 0").split(" ").map(Number);
      part.style.setProperty("--o", `${ox - vx}px ${oy - vy}px`);
      if (e.tagName === "g") {
        // What a group's children inherit, they inherit from its box.
        for (const a of ["fill", "stroke", "stroke-width", "stroke-linecap"]) if (e.hasAttribute(a)) part.style.setProperty(a, e.getAttribute(a));
        if (e.hasAttribute("transform")) part.style.transform = cssTransform(e.getAttribute("transform")!);
        fill(part, [...e.children]);
      } else {
        e.removeAttribute("class");
        e.removeAttribute("data-m");
        const s = plate();
        s.append(e);
        part.append(s);
      }
      box.append(part);
    }
  };
  const box = document.createElement("div");
  box.className = `layers ${svg.getAttribute("class") ?? ""}`;
  box.style.width = `${w}px`;
  box.style.height = `${h}px`;
  fill(box, [...svg.children]);
  return box;
}

/** Every SVG under `root` with a part marked `data-m`, taken apart in place. */
export function layered(root: HTMLElement): void {
  for (const s of root.querySelectorAll("svg")) if (s.querySelector("[data-m]")) s.replaceWith(split(s));
}
