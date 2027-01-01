// node app/ui-checks/shim.check.mjs: how the Mac shell hands things to the
// page (macos/WebShell.swift). Payloads travel as data, never inside a script,
// whose text WebKit keeps; and the page's side takes them in order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const swift = readFileSync(new URL("../macos/WebShell.swift", import.meta.url), "utf8");
assert.ok(!/evaluateJavaScript/.test(swift), "WebShell.swift hands payloads over with hand(), not inside a script: WebKit keeps the text of every script it runs");

const from = swift.indexOf('ipcShimJS: String = """');
const shim = swift.slice(swift.indexOf("\n", from), swift.indexOf('"""', swift.indexOf("\n", from)));
assert.ok(from > 0 && !/\\\(/.test(shim), "the shim is a plain string");

const posted = [];
const thrown = [];
const window = { webkit: { messageHandlers: { regatta: { postMessage: (m) => posted.push(m) } } } };
const document = { addEventListener() {} };
vm.runInNewContext(shim, { window, document, atob, queueMicrotask: (f) => { try { f(); } catch (e) { thrown.push(String(e)); } } });
const tauri = window.__TAURI_INTERNALS__;
const take = (...m) => window.__REGATTA_TAKE__(m);
const same = (a, b, why) => assert.equal(JSON.stringify(a), JSON.stringify(b), why);

const heard = [];
const ch = tauri.transformCallback((m) => heard.push(m));
const text = "é 漢 🙂 \u2028 \" \\ </script>";
take(["json", ch, JSON.stringify({ text })], ["binary", ch, btoa("\x00\x01\xff")], ["json", ch, "{not json"], ["json", ch, "3"], ["end", ch]);
same(heard.map((m) => m.index), [0, 1, 2, 3], "a channel counts what it took");
assert.equal(heard[0].message.text, text, "text arrives as it was");
same([...new Uint8Array(heard[1].message)], [0, 1, 255], "bytes arrive as they were");
assert.ok(heard[2].message === 3 && heard[3].end === true, "one unreadable message does not lose the ones after it");
assert.equal(thrown.length, 1, "and it is reported");

const events = [];
await tauri.invoke("plugin:event|listen", { event: "hub:x", handler: tauri.transformCallback((e) => events.push(e)) });
take(["event", "hub:x", '{"a":1}'], ["event", "hub:other", "2"]);
same(events.map((e) => [e.event, e.payload]), [["hub:x", { a: 1 }]], "an event reaches its listeners only");

const good = tauri.invoke("a", {});
const bad = tauri.invoke("b", {});
const broken = tauri.invoke("c", {});
take(["reply", posted[1].id, false, '"no"'], ["reply", posted[0].id, true, '{"v":[1]}'], ["reply", posted[2].id, true, ""]);
same(await good, { v: [1] }, "a reply answers its own call");
assert.equal(await bad.catch((e) => e), "no", "a refusal rejects");
assert.match(await broken.catch((e) => e), /not JSON/, "an unreadable reply fails its call instead of leaving it waiting");

console.log("shim check: payloads are data, and the page takes them in order");
