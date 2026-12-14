// node app/ui/chat_transport_probe.ts — the chat's modules reach Tauri only
// through chat_transport.ts (plan chat-share), so a shared chat's guest page
// can run them over its own transport. A new chat module joins CHAT below.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CHAT = ["chat.ts", "chat_cards.ts", "chat_turns.ts", "chat_lanes.ts", "chat_phase.ts", "chat_rail.ts", "chat_shell_view.ts"];

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL ${name}`, extra ?? "");
  }
}

/** Lines of `src` that reach Tauri: an import from @tauri-apps, a Channel,
 *  or a global Tauri handle. Comments do not count. */
export function tauriLines(src: string): string[] {
  return src
    .split("\n")
    .map((l, i) => [i + 1, l.replace(/\/\/.*$/, "")] as const)
    .filter(([, l]) => /@tauri-apps|\bnew Channel\b|__TAURI/.test(l))
    .map(([n, l]) => `${n}: ${l.trim()}`);
}

// The rule itself catches what it should, and skips comments.
ok("an import is caught", tauriLines('import { invoke } from "@tauri-apps/api/core";').length === 1);
ok("a Channel is caught", tauriLines("const ch = new Channel<unknown>(f);").length === 1);
ok("a comment is not", tauriLines("// was: new Channel from @tauri-apps").length === 0);

for (const f of CHAT) {
  const src = readFileSync(join(here, f), "utf8");
  const hits = tauriLines(src);
  ok(`${f} reaches Tauri only through chat_transport`, hits.length === 0, hits);
  ok(`${f} imports the transport`, /from "\.\/chat_transport"/.test(src));
}

// The transport is the one place Tauri is named.
const t = readFileSync(join(here, "chat_transport.ts"), "utf8");
ok("chat_transport.ts holds the Tauri transport", /@tauri-apps\/api\/core/.test(t) && /kind: "app"/.test(t));

console.log(`chat_transport_probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
