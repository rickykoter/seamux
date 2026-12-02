// The board's page (crew/board/board.html), taken apart for a shadow root:
// its styles, with what they say of the page said of the shadow's host, and
// its body's markup. The page itself is left as it is, for a browser.

/** board.html's styles, for a shadow root whose body is `#board-body`.
 *  `:root` is the host (WebKit has no :host-context, so the app copies its
 *  data-theme onto the host); `html` and `body` are the host and the body
 *  wrapper; and the body fills its column, not the window. */
export function shadowCss(css: string): string {
  return css
    .replace(/:root:not\((\[[^\]]+\])\)/g, ":host(:not($1))")
    .replace(/:root(\[[^\]]+\])/g, ":host($1)")
    .replace(/:root\b/g, ":host")
    .replace(/(^|[\s,}])html\s*,\s*body\s*\{/g, "$1:host,#board-body{")
    .replace(/(^|[\s,}])html\s*\{/g, "$1:host{")
    .replace(/(^|[\s,}])body\s*\{/g, "$1#board-body{")
    .replace(/min-height:\s*100vh/g, "min-height:100%");
}

/** The styles and the body's markup of a page, as text. */
export function takeApart(html: string): { css: string; body: string } {
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
  const body = /<body[^>]*>([\s\S]*?)<\/body>/.exec(html)?.[1] ?? "";
  return { css, body };
}
