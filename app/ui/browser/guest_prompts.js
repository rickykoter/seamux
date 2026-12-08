// The app-guest-browser check (plan multiplayer-prompts): the guest page
// against guest_host.sh's loopback share of a temp tmux session running sh.
// Each increment adds its steps. pane.txt and prompts.json in GUEST_DIR are
// the host's view, rewritten every 100 ms.
const dir = env.GUEST_DIR.trim();
const host = JSON.parse(fs.readFileSync(`${dir}/host.json`, "utf8"));
const base = `http://127.0.0.1:${host.port}/`;
const read = (f) => {
  try {
    return fs.readFileSync(`${dir}/${f}`, "utf8");
  } catch {
    return "";
  }
};
/** The guest page's mark of how it draws the terminal's cursor: "dim"
 *  without the keys, "full" with them. */
async function cursorIs(want) {
  const end = Date.now() + 3000;
  let got = "";
  while (Date.now() < end) {
    got = await page.locator("#term").getAttribute("data-cursor");
    if (got === want) return;
    await sleep(100);
  }
  throw new Error(`the cursor is ${got}, not ${want}`);
}
async function hostSees(what, test) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (test()) return;
    await sleep(150);
  }
  throw new Error(`the host never saw ${what}`);
}
try {
  await step("open the read-write link", async () => {
    await page.goto(`${base}#join=${host.rw}`);
    await expect(page.getByPlaceholder("Your name")).toBeVisible();
  });
  await step("join as Sam and get in", async () => {
    await page.getByPlaceholder("Your name").fill("Sam");
    await page.getByRole("button", { name: "Ask to join" }).click();
    await expect(page.locator("#badge")).toBeVisible();
  });
  await step("the composer is under the terminal, and the terminal has the keys", async () => {
    await expect(page.getByLabel("A prompt for Claude")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
    await expect(page.locator(".page-tab", { hasText: "Prompts" })).toHaveCount(0);
  });
  await step("write a two-line prompt: Shift+Enter is a new line", async () => {
    const box = page.getByLabel("A prompt for Claude");
    await box.click();
    await page.keyboard.type("echo browser-$((6*7))");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("echo second-line");
    await expect(box).toHaveValue("echo browser-$((6*7))\necho second-line");
  });
  await step("Enter sends it whole, and the box empties", async () => {
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("A prompt for Claude")).toHaveValue("");
  });
  await step("it reaches the pane with Sam's name, and the host's log has it sent", async () => {
    await hostSees("[Sam] in the pane", () => read("pane.txt").includes("[Sam] echo browser-$((6*7))"));
    await hostSees("the prompt sent in the log", () => read("prompts.json").includes('"state":"sent"'));
  });
  await step("the Prompts tab shows who sent what", async () => {
    const tab = page.locator(".page-tab", { hasText: "Prompts" });
    await expect(tab).toBeVisible();
    await tab.click();
    const row = page.locator(".p-row").first();
    await expect(row).toContainText("Sam (you)");
    await expect(row).toContainText("echo second-line");
    await expect(row).toContainText("sent");
  });
  await step("Escape in the box gives the keys back to the terminal", async () => {
    await page.getByLabel("A prompt for Claude").click();
    await page.keyboard.press("Escape");
    const inTerm = await page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false);
    if (!inTerm) throw new Error("Escape left the keyboard in the composer");
  });
  await step("without the keys, typing in the terminal lands nowhere and says why", async () => {
    await expect(page.locator("#turn")).toHaveText("Take the keys");
    await cursorIs("dim");
    await page.keyboard.type("echo noturn-$((7*6))\r");
    await expect(page.locator("#turn-note")).toContainText("Take the keys to type");
    await sleep(600);
    if (read("pane.txt").includes("noturn-42")) throw new Error("a key without the turn reached the pane");
  });
  await step("Take the keys, type, and it lands", async () => {
    // The cursor is drawn by WebGL: compare what's on screen, not classes.
    await sleep(300);
    const before = await page.locator("#term").screenshot();
    await page.locator("#turn").click();
    await expect(page.locator("#turn")).toHaveText("Release");
    await cursorIs("full");
    await sleep(300);
    const after = await page.locator("#term").screenshot();
    if (before.equals(after)) throw new Error("the terminal looks the same with and without the keys: the cursor isn't dimmed");
    await page.locator("#term").click();
    await page.keyboard.type("echo typed-$((7*6))\r");
    await hostSees("the terminal's own keys", () => read("pane.txt").includes("typed-42"));
  });
  await step("Release gives the keys back, and the box still sends", async () => {
    await page.locator("#turn").click();
    await expect(page.locator("#turn")).toHaveText("Take the keys");
    const box = page.getByLabel("A prompt for Claude");
    await box.click();
    await box.fill("echo after-release");
    await page.keyboard.press("Enter");
    await hostSees("a prompt sent without the keys", () => read("pane.txt").includes("after-release"));
  });
  await step("an empty prompt is not sent", async () => {
    await page.getByLabel("A prompt for Claude").click();
    await page.keyboard.press("Enter");
    await expect(page.locator("#compose-note")).toHaveText("Write something first.");
  });
  await step("a prompt over 8 KB stays whole in the box, says why, and isn't sent", async () => {
    const box = page.getByLabel("A prompt for Claude");
    await box.fill("echo long-" + "x".repeat(9000));
    if ((await box.inputValue()).length < 9000) throw new Error("the box cut the paste short");
    await expect(page.locator("#compose-note")).toContainText("too long: 8 KB at most");
    await page.keyboard.press("Enter");
    await sleep(600);
    if (read("pane.txt").includes("long-xxxx")) throw new Error("an over-long prompt reached the pane");
    await box.fill("");
  });
} finally {
  fs.writeFileSync(`${dir}/stop`, "");
}
