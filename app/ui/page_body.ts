// What a side column shows inside a tab: a local web page, a file, or one of
// seamux's own pages, framed. The Dock's column (sheet.ts) and the Bosun's
// (bosun_side.ts) both draw with these, so a frame's sandbox is set once.
import { invoke } from "@tauri-apps/api/core";
import { drawBpmn, xmlOf } from "./bpmnview";
import type { Shown } from "./sheet";

export type IntentServer = { origin: string | null; up: boolean; reason: string | null };

/** A frame shows once its page has loaded (or is slow to): until then the
 *  column's own ground does. In dark, WebKit paints a frame white before the
 *  first paint of a page that declares no color-scheme. A color-scheme on the
 *  frame would stop that, but the page would then read as light. */
export function fadeIn(f: HTMLIFrameElement): void {
  const show = () => f.classList.remove("coming");
  f.classList.add("coming");
  f.addEventListener("load", show, { once: true });
  window.setTimeout(show, 2000);
}

/** A local web page's tab label: its host and path. */
export function webLabel(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url; // shown as written
  }
}

/** A local web page (a dev server), with Reload and a way to the browser. */
export function webBody(box: HTMLElement, url: string, title: string, sandbox?: string): void {
  const bar = document.createElement("div");
  bar.className = "sheet-webbar";
  const where = document.createElement("span");
  where.className = "sheet-weburl";
  where.textContent = url;
  where.title = url;
  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "sheet-btn";
  reload.textContent = "Reload";
  const out = document.createElement("button");
  out.type = "button";
  out.className = "sheet-btn";
  out.textContent = "Open in browser";
  out.addEventListener("click", () => void invoke("open_url", { url }).catch(() => {}));
  bar.append(where, reload, out);
  const frame = document.createElement("iframe");
  frame.title = title;
  // A dev server's page runs its scripts and forms in its own origin, but
  // never navigates the app's window or reaches past its frame.
  // An opener's own sandbox (a chat visual's) is kept as it set it.
  frame.setAttribute("sandbox", sandbox ?? "allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.src = url;
  reload.addEventListener("click", () => (frame.src = url));
  box.classList.add("web");
  box.append(bar, frame);
}

/** A file the column shows itself: an image, a recording, a diagram, a
 *  sandboxed HTML page or a PDF. */
export function fileBody(box: HTMLElement, s: Shown): void {
  if (s.kind === "image") {
    const img = document.createElement("img");
    img.className = "sheet-img";
    img.alt = s.title;
    img.src = s.data;
    const ib = document.createElement("div");
    ib.className = "sheet-imgbox";
    ib.append(img);
    box.append(ib);
  } else if (s.kind === "video") {
    const v = document.createElement("video");
    v.className = "sheet-img";
    v.controls = true;
    v.preload = "metadata";
    v.src = s.data;
    const ib = document.createElement("div");
    ib.className = "sheet-imgbox";
    ib.append(v);
    box.append(ib);
  } else if (s.kind === "bpmn") {
    const bb = document.createElement("div");
    bb.className = "sheet-bpmn";
    box.append(bb);
    drawBpmn(bb, xmlOf(s.data)).catch((e) => {
      const n = document.createElement("p");
      n.className = "note";
      n.textContent = `${s.title} is not a diagram bpmn-js can draw (${e instanceof Error ? e.message : String(e)}).`;
      bb.replaceChildren(n);
    });
  } else {
    const frame = document.createElement("iframe");
    frame.title = s.title;
    if (s.kind === "html") {
      // No scripts, no forms, no top navigation: a page to look at.
      frame.setAttribute("sandbox", "");
      const bin = atob(s.data.slice(s.data.indexOf(",") + 1));
      frame.srcdoc = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } else frame.src = s.data;
    fadeIn(frame);
    box.append(frame);
  }
}

/** One of seamux's own pages, from the intent server: `path` with its query,
 *  `key` its bare path. `retry` builds it again after a failure. */
export function pageBody(box: HTMLElement, path: string, key: string, title: string, retry: () => void): void {
  // Asked each time a page is framed: the server can come back on a new port.
  const down = (why: string, text?: string) => {
    const n = document.createElement("p");
    n.className = "note";
    n.textContent = text ?? `The intent server is down (${why}), so this page can't be shown here. `;
    const again = document.createElement("button");
    again.type = "button";
    again.className = "sheet-btn";
    again.textContent = "Retry";
    again.addEventListener("click", retry);
    n.append(again);
    box.replaceChildren(n);
    box.dataset.failed = "1";
  };
  invoke<IntentServer>("intent_server").then(async (server) => {
    if (!server.up || !server.origin) return down(server.reason ?? "no answer");
    let src = server.origin + path;
    // A plan's scenarios page asks for its key, which only the app reads
    // (shell.rs scenarios_key): the intent server never hands it out.
    const scn = /^\/scenarios\/([a-z0-9][a-z0-9._-]*)$/.exec(key);
    if (scn) {
      try {
        src += "?k=" + encodeURIComponent(await invoke<string>("scenarios_key", { slug: scn[1] }));
      } catch (e) {
        return down(String(e), `This plan's scenarios page can't be opened: ${String(e)}. `);
      }
    }
    const f = document.createElement("iframe");
    f.src = src;
    f.title = title;
    fadeIn(f);
    box.append(f);
  }, (e) => down(String(e)));
}
