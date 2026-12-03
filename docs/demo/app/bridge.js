// The app's pages on the real backend: every Tauri invoke goes to the
// seamux bridge (app/crates/seamux-app/src/bridge.rs, the dev-only bridge
// feature) through vite's /__bridge proxy, and the events the bridge streams
// reach the page's listeners. Loaded by vite.config.mjs instead of mock.js
// when DEMO_SHIM=bridge (the app-real harness, docs/demo/app-real).
//
// Tauri's own mocks library stands in for the window's IPC, as in mock.js:
// mockWindows names the window, and mockIPC with shouldMockEvents keeps
// listen, unlisten and emit in the page (transformCallback,
// unregisterCallback, metadata and convertFileSrc come with it). What the
// bridge sends on /__bridge/events is emitted here, so a listener hears it as
// it would from the app.
//
// window.__seamuxBridge counts what came over: events by name (and the last
// payload of each, in `last`), invokes by command, and failures, for a judge
// or the smoke to read.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const BASE = "/__bridge";
const seen = { events: {}, last: {}, invokes: {}, failed: {}, connected: false };
window.__seamuxBridge = seen;

mockWindows("main");

mockIPC(
  async (cmd, args) => {
    // The window and webview plugins (drag-and-drop, window state) have no
    // window to act on; the bridge has no plugins either.
    if (cmd.startsWith("plugin:")) return null;
    seen.invokes[cmd] = (seen.invokes[cmd] || 0) + 1;
    const r = await fetch(`${BASE}/invoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd, args: args ?? {} }),
    });
    const text = await r.text();
    let v = null;
    try { v = text ? JSON.parse(text) : null; } catch { v = text; }
    if (!r.ok) {
      seen.failed[cmd] = (seen.failed[cmd] || 0) + 1;
      // Tauri rejects an invoke with the command's error value itself.
      throw v && typeof v === "object" && "error" in v ? v.error : v;
    }
    return v;
  },
  { shouldMockEvents: true },
);

// One stream for every event the pages listen to; EventSource reconnects by
// itself if the bridge restarts.
const es = new EventSource(`${BASE}/events`);
es.onopen = () => { seen.connected = true; };
es.onerror = () => { seen.connected = false; };
es.onmessage = (m) => {
  let e;
  try { e = JSON.parse(m.data); } catch { return; }
  if (!e || typeof e.event !== "string") return;
  seen.events[e.event] = (seen.events[e.event] || 0) + 1;
  seen.last[e.event] = e.payload;
  window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: e.event, payload: e.payload });
};
