// node app/ui/chat_transport_probe.ts — the chat's modules reach Tauri and
// the app only through the transport (plan chat-share), so a shared chat's
// guest page can load them over its own. It walks every module chat.ts and
// chat_cards.ts import, as the guest page's bundle does, and fails on any
// that names Tauri, a Channel, or the app's panelinks or sheet.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = ["chat.ts", "chat_cards.ts", "guest_chat_transport.ts"];

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}`, extra ?? "");
  }
}

/** Lines of `src` that reach Tauri or the app: an import from @tauri-apps,
 *  panelinks or sheet, a Channel, or a global Tauri handle. Comments and
 *  type-only imports do not count. */
export function tauriLines(src: string): string[] {
  return src
    .split("\n")
    .map((l, i) => [i + 1, l.replace(/\/\/.*$/, "")] as const)
    .filter(([, l]) => !/^\s*import type /.test(l))
    .filter(([, l]) => /@tauri-apps|\bnew Channel\b|__TAURI|from "\.\/(panelinks|sheet)"/.test(l))
    .map(([n, l]) => `${n}: ${l.trim()}`);
}

/** The local modules `src` imports for their code (not type-only). */
function localImports(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^import (?!type )[^;]*?from "\.\/([\w.]+)";|^import "\.\/([\w.]+)";/gm)) {
    const name = m[1] ?? m[2];
    if (name.endsWith(".css")) continue;
    out.push(name.endsWith(".ts") ? name : `${name}.ts`);
  }
  return out;
}

// The rule catches what it should, and skips comments and types.
ok("an import is caught", tauriLines('import { invoke } from "@tauri-apps/api/core";').length === 1);
ok("a Channel is caught", tauriLines("const ch = new Channel<unknown>(f);").length === 1);
ok("the Sheet is caught", tauriLines('import { linkSheet } from "./sheet";').length === 1);
ok("a comment is not", tauriLines("// was: new Channel from @tauri-apps").length === 0);
ok("a type-only import is not", tauriLines('import type { Sheet } from "./sheet";').length === 0);

// Everything the guest page's chat loads, root to leaf.
const seen = new Set<string>();
const todo = ROOTS.filter((r) => existsSync(join(here, r)));
while (todo.length) {
  const f = todo.pop()!;
  if (seen.has(f)) continue;
  seen.add(f);
  const src = readFileSync(join(here, f), "utf8");
  const hits = tauriLines(src);
  ok(`${f} reaches Tauri and the app only through the transport`, hits.length === 0, hits);
  for (const d of localImports(src)) if (existsSync(join(here, d))) todo.push(d);
}
ok("the walk reached the chat's modules", ["chat.ts", "chat_turns.ts", "chat_lanes.ts", "chat_shell_view.ts", "chat_cards.ts", "chat_transport.ts"].every((f) => seen.has(f)), [...seen]);

// The app's transport is where Tauri and the Sheet are named, and main.ts
// loads it first.
const app = readFileSync(join(here, "chat_transport_app.ts"), "utf8");
ok("chat_transport_app.ts holds the Tauri transport and sets it", /@tauri-apps\/api\/core/.test(app) && /setTransport\(appTransport\)/.test(app));
const main = readFileSync(join(here, "main.ts"), "utf8");
ok("main.ts imports the app's transport before anything else", /^(\/\/[^\n]*\n)*import "\.\/chat_transport_app";/.test(main));

console.log(`chat_transport_probe: ${pass} passed, ${fail} failed (${seen.size} modules walked)`);
if (fail) process.exit(1);
