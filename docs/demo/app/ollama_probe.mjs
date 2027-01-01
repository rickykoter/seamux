#!/usr/bin/env node
// Chats on Ollama's models, on the demo (mock.js): the pane menu's New local
// chat opens its models in place and starts the one pressed, lean unless Full
// setup is ticked; it says why when Ollama doesn't answer; and the New
// workspace form offers the same models, asking before edits.
//
//   node docs/demo/app/ollama_probe.mjs [--shots DIR]
import { join } from "node:path";
import { launch, openApp, startServer } from "./shoot.mjs";

const at = process.argv.indexOf("--shots");
const shots = at > 0 ? process.argv[at + 1] : "";
const srv = await startServer();
const { browser, page, errors } = await launch();
let bad = 0;
const check = (ok, what, extra) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`);
  if (!ok) bad++;
};
const shot = (name) => (shots ? page.screenshot({ path: join(shots, `${name}.png`) }) : null);

/** Keep what each call to `cmd` was given, and answer as before. */
const spy = (cmd) => page.evaluate((c) => {
  const h = window.__seamuxDemo.handlers, was = h[c];
  window.__calls = [];
  h[c] = (a) => (window.__calls.push(a), was(a));
}, cmd);
const calls = () => page.evaluate(() => window.__calls);

try {
  await openApp(page, "dock", { url: srv.url });
  await spy("chat_start");
  const menu = page.locator(".sheet-chat-more-menu");
  const local = menu.getByRole("menuitem", { name: "New local chat" });
  await page.locator(".sheet-chat-more").first().click();
  check((await local.getAttribute("aria-expanded")) === "false" && !(await menu.locator(".sheet-local").count()), "the models stay folded until asked for");
  await local.focus();
  await page.keyboard.press("Enter");
  await menu.getByText("qwen3:8b").waitFor({ timeout: 3000 });
  check((await menu.locator(".sheet-local-size").allTextContents()).join() === "18.6 GB,5.2 GB", "each model shows its size", await menu.locator(".sheet-local-size").allTextContents());
  check(await local.evaluate((e) => e === document.activeElement), "the keyboard stays on the item that opened them");
  const box = await menu.boundingBox();
  check(box.x >= 0 && box.x + box.width <= 1440 && box.y + box.height <= 900, "the open menu fits the window", box);
  await shot("menu");
  await menu.getByRole("menuitemcheckbox", { name: /Full setup/ }).click();
  check((await menu.getByRole("menuitemcheckbox", { name: /Full setup/ }).getAttribute("aria-checked")) === "true", "Full setup ticks without closing the menu");
  await menu.getByText("qwen3:8b").click();
  check((await calls())[0]?.profile === "ollama-full:qwen3:8b", "a press starts that model, with the full setup", await calls());

  await openApp(page, "dock", { url: srv.url });
  await spy("chat_start");
  await page.locator(".sheet-chat-more").first().click();
  await local.click();
  await menu.getByText("qwen3-coder:30b").click();
  check((await calls())[0]?.profile === "ollama:qwen3-coder:30b", "lean is the default", await calls());

  await openApp(page, "dock", { url: srv.url });
  await page.evaluate(() => (window.__seamuxDemo.handlers.ollama_models = () => { throw "Ollama doesn't answer at http://127.0.0.1:11434: open the Ollama app or run `ollama serve`"; }));
  await page.locator(".sheet-chat-more").first().click();
  await local.click();
  await menu.locator(".sheet-local-say", { hasText: "doesn't answer" }).waitFor({ timeout: 3000 });
  check(!(await menu.getByText("Full setup").count()), "with Ollama off it says so, and offers nothing to start");
  await shot("off");
  await page.evaluate(() => (window.__seamuxDemo.handlers.ollama_models = async () => [{ tag: "late:1b", bytes: 1e9, window: 32768, heavy: false }]));
  await page.locator(".sheet-chat-more").first().click();
  await page.locator(".sheet-chat-more").first().click();
  await local.click();
  await menu.getByText("late:1b").waitFor({ timeout: 3000 });
  check(!(await menu.locator(".sheet-local-say").count()), "opening the menu again asks Ollama again");

  await openApp(page, "dock", { url: srv.url });
  await spy("new_ws_create");
  await page.locator(".dock-new").click();
  const form = page.locator(".newws-card");
  const model = form.locator(".newws-model");
  await model.locator('option[value="profile:ollama:qwen3-coder:30b"]').waitFor({ state: "attached" });
  await form.locator(".newws-more").evaluate((e) => (e.open = true));
  await form.locator(".newws-mode").selectOption("plan");
  const full = form.getByText("Load plugins, skills and MCP servers");
  check(!(await full.isVisible()), "Claude's own row has no Full setup");
  await model.selectOption("profile:ollama:qwen3-coder:30b");
  check((await full.isVisible()) && /more than half this Mac's memory/.test(await form.locator(".newws-model-why").textContent()), "a big local model offers Full setup and warns about memory");
  check((await form.locator(".newws-mode").inputValue()) === "default", "a local chat asks before edits, whatever Claude's mode was");
  await model.selectOption("");
  check((await form.locator(".newws-mode").inputValue()) === "plan", "Claude keeps its own");
  await model.selectOption("profile:ollama:qwen3-coder:30b");
  await shot("form");
  await form.locator(".newws-full input").check();
  await form.locator(".newws-name").fill("local try");
  await form.locator(".newws-go").click();
  await page.waitForFunction(() => window.__calls.length, null, { timeout: 5000 });
  const made = (await calls())[0].form;
  check(made.profile === "ollama-full:qwen3-coder:30b" && made.mode === "default" && made.harness === null, "the form sends the full profile", made);
  check(!errors.length, "no page errors", errors);
} finally {
  await browser.close();
  await srv.close();
}
console.log(bad ? `${bad} failed` : "all passed");
process.exit(bad ? 1 : 0);
