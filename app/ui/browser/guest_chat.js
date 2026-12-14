// The app-guest-chat-browser check (plan chat-share): the guest page against
// guest_host.sh chat, a loopback share of a chat pane whose fake relay
// replays the ask-question fixture up to its question and leaves it waiting.
// ops.json in GUEST_DIR holds every op that reached the relay, rewritten
// every 100 ms.
const dir = env.GUEST_DIR.trim();
const host = JSON.parse(fs.readFileSync(`${dir}/host.json`, "utf8"));
const base = `http://127.0.0.1:${host.port}/`;
// The host renames a whole file into place, so a read is never torn; before
// its first write there is no file, and nothing has reached the relay.
const ops = () => (fs.existsSync(`${dir}/ops.json`) ? JSON.parse(fs.readFileSync(`${dir}/ops.json`, "utf8")) : []);
async function relayGets(what, test) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const hit = ops().find(test);
    if (hit) return hit;
    await sleep(150);
  }
  throw new Error(`the relay never got ${what}; it got ${JSON.stringify(ops())}`);
}
// Every console line and page error from either guest, to look for CSP.
const said = [];
const watch = (p, who) => {
  p.on("console", (m) => said.push(`${who} ${m.type()}: ${m.text()}`));
  p.on("pageerror", (e) => said.push(`${who} pageerror: ${e?.message || e}`));
};
async function join(link, name) {
  await page.goto(`${base}#join=${link}`);
  await page.getByPlaceholder("Your name").fill(name);
  await page.getByRole("button", { name: "Ask to join" }).click();
  await expect(page.locator("#badge")).toBeVisible();
}
const rw = page;
watch(rw, "rw");
try {
  await step("join read-write as Sam: the chat replaces the terminal", async () => {
    await join(host.rw, "Sam");
    await expect(page.locator(".guest-chat .chat-feed, .guest-chat [aria-label=Chat]").first()).toBeVisible();
    await expect(page.locator("#term")).not.toBeVisible();
  });
  await step("the replay draws: the question waits with its options", async () => {
    await expect(page.locator(".guest-chat").getByText("Which colour do you want?").first()).toBeVisible();
    await expect(page.locator(".chat-opt", { hasText: "Green" }).first()).toBeVisible();
  });
  await step("an unknown event shows as one quiet row, with no Show raw to open on nothing", async () => {
    await expect(page.locator(".guest-chat .chat-unknown").first()).toBeVisible();
    await expect(page.locator(".guest-chat .chat-unknown .chat-raw-link")).not.toBeVisible();
  });
  await step("a message sent from the composer reaches the relay with Sam's name", async () => {
    const box = page.getByLabel("Message Claude");
    await expect(box).toBeVisible();
    await box.click();
    await page.keyboard.type("hello from the guest");
    await page.keyboard.press("Enter");
    const op = await relayGets("Sam's send", (o) => o.op === "send" && o.text === "hello from the guest");
    if (op.sender?.name !== "Sam" || op.sender?.kind !== "guest") throw new Error(`the send's sender is ${JSON.stringify(op.sender)}`);
    await expect(page.locator(".guest-chat").getByText("hello from the guest").first()).toBeVisible();
  });
  await step("join read-only as Rae in a second tab: Rae watches", async () => {
    page = await rw.context().newPage();
    watch(page, "ro");
    await join(host.ro, "Rae");
    await expect(page.locator(".guest-chat").getByText("hello from the guest").first()).toBeVisible();
    await expect(page.locator(".guest-chat").getByText("Which colour do you want?").first()).toBeVisible();
  });
  await step("Rae has no composer, and the question's options don't take a click", async () => {
    await expect(page.locator(".guest-chat .chat-compose")).not.toBeVisible();
    await expect(page.locator(".guest-chat.guest-ro")).toHaveCount(1);
    const opt = page.locator(".chat-opt", { hasText: "Green" }).first();
    await expect(opt).toBeVisible();
    const pe = await opt.evaluate((b) => getComputedStyle(b).pointerEvents);
    if (pe !== "none") throw new Error(`a watcher's option takes clicks (pointer-events ${pe})`);
    await opt.click({ force: true }).catch(() => {});
    await sleep(500);
    if (ops().some((o) => o.op === "answer")) throw new Error("a read-only guest's click answered the question");
  });
  await step("Sam answers the question: the relay gets it by Sam", async () => {
    page = rw;
    await page.bringToFront();
    await page.locator(".chat-opt", { hasText: "Green" }).first().click();
    const op = await relayGets("Sam's answer", (o) => o.op === "answer");
    if (op.by !== "Sam") throw new Error(`the answer's by is ${JSON.stringify(op.by)}`);
    if (op.request_id !== "00000000-0000-4000-8000-000000000022") throw new Error(`the answer is for ${op.request_id}`);
    await expect(page.locator(".guest-chat").getByText("Answered by Sam: Green").first()).toBeVisible();
  });
  await step("Rae sees the card answered by Sam", async () => {
    page = rw.context().pages().find((p) => p !== rw) ?? page;
    await page.bringToFront();
    await expect(page.locator(".guest-chat").getByText("Answered by Sam: Green").first()).toBeVisible();
  });
  await step("no console line from either guest mentions a content security policy", async () => {
    const csp = said.filter((l) => /content security policy|\bCSP\b/i.test(l));
    if (csp.length) throw new Error(`CSP complaints:\n${csp.join("\n")}`);
  });
} finally {
  fs.writeFileSync(`${dir}/stop`, "");
}
